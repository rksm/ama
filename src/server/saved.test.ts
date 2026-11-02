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
});

test("a missing file means no summaries", async () => {
  await withDir(async (dir) => {
    expect(await loadSaved(join(dir, "summaries.json"))).toEqual({
      summaries: {},
      lines: {},
    });
  });
});

test("saves write the newest data, one write at a time", async () => {
  await withDir(async (dir) => {
    const file = join(dir, "state", "summaries.json");
    let data = saved("first");
    const save = saver(file, () => data);
    save();
    data = saved("second");
    save();
    data = saved("third");
    save();
    for (let i = 0; i < 50 && !(await Bun.file(file).exists()); i++) {
      await Bun.sleep(5);
    }
    await Bun.sleep(50);
    expect(await loadSaved(file)).toEqual(saved("third"));
    // No temporary file stays behind.
    expect(readdirSync(join(dir, "state"))).toEqual(["summaries.json"]);
  });
});

test("an unreadable file is moved aside, not overwritten", async () => {
  await withDir(async (dir) => {
    const file = join(dir, "summaries.json");
    await Bun.write(file, '{"summaries": {"half');
    expect(await loadSaved(file)).toEqual({ summaries: {}, lines: {} });
    const names = readdirSync(dir);
    expect(names).toHaveLength(1);
    expect(names[0]).toStartWith("summaries.json.corrupt-");
  });
});
