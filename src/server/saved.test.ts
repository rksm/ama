import { expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadSaved, saver } from "./saved.ts";
import type { Saved } from "./state.ts";

async function withDir(run: (dir: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "herdr-dashboard-test-"));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const saved = (work: string): Saved => ({
  summaries: {
    "local pane w1:p1": {
      summary: { work, status: "done", next: "n", links: [] },
      ranAt: 1,
      lastActivity: null,
      stateChangeSeq: 1,
      effort: "low",
      runMs: 1,
    },
  },
  lines: {},
  manualStatuses: { "local pane w1:p1": "needs_you" },
  silences: { "local pane w1:p1": { at: 5, stateChangeSeq: 2 } },
  labels: { "local pane w1:p1": ["herdr"], "local workspace w1": ["urgent"] },
  removedLabels: { "local pane w1:p1": ["today"] },
  pins: {
    "local pane w1:p1": [
      { block: "81234.0.mif3k2l9", name: "The plan" },
      { block: "90000.2.mif3k2la", name: null },
    ],
  },
});

test("a missing file means no summaries", async () => {
  await withDir(async (dir) => {
    expect(await loadSaved(join(dir, "summaries.json"))).toEqual({
      summaries: {},
      lines: {},
      manualStatuses: {},
      silences: {},
      labels: {},
      removedLabels: {},
      pins: {},
    });
  });
});

test("saves write the newest data, one write at a time", async () => {
  await withDir(async (dir) => {
    const file = join(dir, "state", "summaries.json");
    let data = saved("first");
    const { save, flushed } = saver(file, () => data);
    save();
    data = saved("second");
    save();
    data = saved("third");
    save();
    await flushed();
    expect(await loadSaved(file)).toEqual(saved("third"));
    // No temporary file stays behind.
    expect(readdirSync(join(dir, "state"))).toEqual(["summaries.json"]);
  });
});

test("an unreadable file is moved aside, not overwritten", async () => {
  await withDir(async (dir) => {
    const file = join(dir, "summaries.json");
    await Bun.write(file, '{"summaries": {"half');
    expect(await loadSaved(file)).toEqual({
      summaries: {},
      lines: {},
      manualStatuses: {},
      silences: {},
      labels: {},
      removedLabels: {},
      pins: {},
    });
    const names = readdirSync(dir);
    expect(names).toHaveLength(1);
    expect(names[0]).toStartWith("summaries.json.corrupt-");
  });
});

test("a file that cannot be read stops the server instead of being replaced", async () => {
  await withDir(async (dir) => {
    // A folder where the file should be gives a read error other than "missing".
    const file = join(dir, "summaries.json");
    await Bun.write(join(file, "x"), "");
    await expect(loadSaved(file)).rejects.toThrow();
  });
});

test("entries of the wrong shape are dropped", async () => {
  await withDir(async (dir) => {
    const file = join(dir, "summaries.json");
    const good = saved("good").summaries;
    await Bun.write(
      file,
      JSON.stringify({
        summaries: {
          ...good,
          "local pane w1:p2": { ranAt: 1 },
          "local pane w1:p3": {
            ...Object.values(good)[0],
            summary: { work: "w", next: "n", status: "maybe", links: [] },
          },
          "local pane w1:p4": { ...Object.values(good)[0], ranAt: 1e100 },
          "local pane w1:p5": { ...Object.values(good)[0], ranAt: 1.5 },
        },
        lines: {
          "local workspace w1": { line: 1, ranAt: 1 },
          "local workspace w2": { line: "l", ranAt: -1e300 },
        },
        manualStatuses: {
          "local pane w1:p1": "done",
          "local pane w1:p2": "working",
        },
        silences: {
          "local pane w1:p1": { at: 5, stateChangeSeq: 2 },
          "local pane w1:p2": { at: 5.5, stateChangeSeq: 2 },
          "local pane w1:p3": { at: 5 },
        },
        labels: {
          "local pane w1:p1": ["herdr"],
          "local pane w1:p2": ["Herdr"],
          "local pane w1:p3": [],
          "local pane w1:p4": "herdr",
        },
      }),
    );
    expect(await loadSaved(file)).toEqual({
      summaries: good,
      lines: {},
      manualStatuses: { "local pane w1:p1": "done" },
      silences: { "local pane w1:p1": { at: 5, stateChangeSeq: 2 } },
      labels: { "local pane w1:p1": ["herdr"] },
      removedLabels: {},
      pins: {},
    });
  });
});

test("a file from before manual statuses loads", async () => {
  await withDir(async (dir) => {
    const file = join(dir, "summaries.json");
    const { summaries } = saved("old");
    await Bun.write(file, JSON.stringify({ summaries, lines: {} }));
    expect(await loadSaved(file)).toEqual({
      summaries,
      lines: {},
      manualStatuses: {},
      silences: {},
      labels: {},
      removedLabels: {},
      pins: {},
    });
  });
});

test("the auto switch and the pending cleanups load, without the cleanups of the wrong shape", async () => {
  await withDir(async (dir) => {
    const file = join(dir, "summaries.json");
    const { summaries } = saved("now");
    const cleanup = {
      target: "local",
      pane: "a1",
      key: "local a1",
      request: "r1",
      turns: 2,
      session: null,
      check: true,
    };
    await Bun.write(
      file,
      JSON.stringify({
        summaries,
        lines: {},
        autoSummaries: true,
        cleanups: [cleanup, { ...cleanup, turns: "2" }, "a1"],
      }),
    );
    expect(await loadSaved(file)).toMatchObject({
      autoSummaries: true,
      cleanups: [cleanup],
    });
  });
});

test("Clippy's mark loads, and a mark of the wrong shape counts as none", async () => {
  await withDir(async (dir) => {
    const file = join(dir, "summaries.json");
    const { summaries } = saved("now");
    const clippy = { target: "local", agent: "clippy-k7m2x" };
    await Bun.write(file, JSON.stringify({ summaries, lines: {}, clippy }));
    expect((await loadSaved(file)).clippy).toEqual(clippy);
    await Bun.write(
      file,
      JSON.stringify({ summaries, lines: {}, clippy: { agent: 3 } }),
    );
    expect((await loadSaved(file)).clippy).toBeUndefined();
  });
});

test("staleDaysOverride loads when positive and ignores invalid values", async () => {
  await withDir(async (dir) => {
    const file = join(dir, "summaries.json");
    const { summaries } = saved("now");
    await Bun.write(
      file,
      JSON.stringify({ summaries, lines: {}, staleDaysOverride: 2.5 }),
    );
    expect((await loadSaved(file)).staleDaysOverride).toBe(2.5);
    for (const bad of [0, -1, "2", null]) {
      await Bun.write(
        file,
        JSON.stringify({ summaries, lines: {}, staleDaysOverride: bad }),
      );
      expect((await loadSaved(file)).staleDaysOverride).toBeUndefined();
    }
  });
});
