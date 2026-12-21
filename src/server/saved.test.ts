import { expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadSaved, savedFile, saver } from "./saved.ts";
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
  clippy: { target: "local", agent: work },
});

test("a missing file means default settings", async () => {
  await withDir(async (dir) => {
    expect(await loadSaved(savedFile(dir))).toEqual({});
  });
});

test("migrates an existing summaries.json to dashboard.json on load", async () => {
  await withDir(async (dir) => {
    await Bun.write(
      join(dir, "summaries.json"),
      JSON.stringify({
        autoSummaries: true,
        staleDaysOverride: 4,
        clippy: { target: "local", agent: "clippy-1" },
      }),
    );
    const file = savedFile(dir);
    expect(await loadSaved(file)).toEqual({
      autoSummaries: true,
      staleDaysOverride: 4,
      clippy: { target: "local", agent: "clippy-1" },
    });
    expect(readdirSync(dir)).toEqual(["dashboard.json"]);
  });
});

test("saves write the newest data, one write at a time", async () => {
  await withDir(async (dir) => {
    const file = join(dir, "state", "dashboard.json");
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
    expect(readdirSync(join(dir, "state"))).toEqual(["dashboard.json"]);
  });
});

test("an unreadable file is moved aside, not overwritten", async () => {
  await withDir(async (dir) => {
    const file = join(dir, "dashboard.json");
    await Bun.write(file, '{"autoSummaries": {"half');
    expect(await loadSaved(file)).toEqual({});
    const names = readdirSync(dir);
    expect(names).toHaveLength(1);
    expect(names[0]).toStartWith("dashboard.json.corrupt-");
  });
});

test("a file that cannot be read stops the server instead of being replaced", async () => {
  await withDir(async (dir) => {
    // A folder where the file should be gives a read error other than "missing".
    const file = join(dir, "dashboard.json");
    await Bun.write(join(file, "x"), "");
    await expect(loadSaved(file)).rejects.toThrow();
  });
});

test("only dashboard settings survive a read of a file with extra keys", async () => {
  await withDir(async (dir) => {
    const file = join(dir, "dashboard.json");
    await Bun.write(
      file,
      JSON.stringify({
        autoSummaries: false,
        staleDaysOverride: -1,
        labels: { "local a": ["old"] },
        summaries: {},
        lines: {},
        cleanups: [null],
      }),
    );
    expect(await loadSaved(file)).toEqual({
      autoSummaries: false,
      cleanups: [],
    });
  });
});
test("the auto switch and the pending cleanups load, without the cleanups of the wrong shape", async () => {
  await withDir(async (dir) => {
    const file = join(dir, "dashboard.json");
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
    const file = join(dir, "dashboard.json");
    const clippy = { target: "local", agent: "clippy-k7m2x" };
    await Bun.write(file, JSON.stringify({ clippy }));
    expect((await loadSaved(file)).clippy).toEqual(clippy);
    await Bun.write(file, JSON.stringify({ clippy: { agent: 3 } }));
    expect((await loadSaved(file)).clippy).toBeUndefined();
  });
});

test("staleDaysOverride loads when positive and ignores invalid values", async () => {
  await withDir(async (dir) => {
    const file = join(dir, "dashboard.json");
    await Bun.write(file, JSON.stringify({ staleDaysOverride: 2.5 }));
    expect((await loadSaved(file)).staleDaysOverride).toBe(2.5);
    for (const bad of [0, -1, "2", null]) {
      await Bun.write(file, JSON.stringify({ staleDaysOverride: bad }));
      expect((await loadSaved(file)).staleDaysOverride).toBeUndefined();
    }
  });
});
