// The rehearsal on a made-up routine: the gate on recorded events, on one
// check of the working folder, and on test events, with a stand-in triage.
// It starts no agent and leaves the routine's record and notes alone.

import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { QuotaSnapshot } from "../../view/quota.ts";
import type { RoutineSettings } from "../../view/routines.ts";
import { routineCommand } from "./commands.ts";
import { createRoutine } from "./files.ts";
import {
  estimateCost,
  rehearsalText,
  rehearse,
  TEST_EVENTS,
} from "./rehearse.ts";
import { SEAMS, type Seams } from "./seams.ts";
import { readSeen } from "./store.ts";
import { type Machine, routineContext, tickRoutine } from "./tick.ts";

let dir = "";
let m: Machine;
let asked: string[] = [];
// The triage's label is the event's own field kind.
const seams: Seams = {
  ...SEAMS,
  async triage(_ctx, _triage, event) {
    asked.push(event.id);
    return typeof event.line.kind === "string" ? event.line.kind : "none";
  },
  async ensureListener() {
    return "runs";
  },
};

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "ama-routines-rehearse-"));
  const env = {
    ...process.env,
    AMA_STATE_DIR: join(dir, "state"),
    AMA_RUNTIME_DIR: join(dir, "run"),
    AMA_CONFIG: join(dir, "config.yaml"),
    AMA_ROUTINES_DIR: join(dir, "repo"),
    AMA_SESSION: `ama-test-${process.pid}-1`,
  };
  m = { session: env.AMA_SESSION, repo: env.AMA_ROUTINES_DIR, env };
  asked = [];
  // A snapshot without prices: the tick's limits let the triage ask, and
  // the cost's prices are unknown.
  await mkdir(join(dir, "run"));
  await writeFile(
    join(dir, "run", "quota.json"),
    JSON.stringify({
      quota: { fetchedAt: 1, accounts: [], pools: [], history: [] },
      error: null,
    }),
  );
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const EVENTS = `echo '{"id":"a","title":"Cube","kind":"bike"}'
echo '{"id":"b","drop":"too dear"}'
echo '{"id":"c","title":"Sofa","kind":"sofa"}'`;

test("a rehearsal runs the gate on recorded, new, and test events, and changes nothing", async () => {
  const folder = await createRoutine(m.repo, "bikes", m.env);
  await writeFile(
    join(folder, "ROUTINE.md"),
    "---\nevery: 5m\ntrigger:\n  triage:\n    ask: Is it a bike?\n    wake-on: [bike]\ngate:\n  batch: 1h\nbudget:\n  runs-per-day: 3\n  dollars-per-week: 2\n  dollars-per-run: 1\nrun:\n  max-minutes: 5\n---\nWatch for bikes.\n",
  );
  const watch = join(folder, "trigger");
  await writeFile(watch, `#!/bin/sh\necho x >> ./state/n\n${EVENTS}\n`);
  await chmod(watch, 0o755);
  expect(await routineCommand(["resume", "bikes"], m.env)).toBe(0);
  await tickRoutine(m, "bikes", seams);
  const ctx = routineContext(m, "bikes");
  const seen = await readSeen(ctx.state);
  const notes = join(ctx.state, "state", "n");
  expect(await readFile(notes, "utf8")).toBe("x\n");

  // A change that is not committed: the rehearsal runs it.
  await writeFile(
    watch,
    `#!/bin/sh\necho x >> ./state/n\n${EVENTS}\necho '{"id":"d","title":"Bianchi","kind":"bike"}'\n`,
  );
  await writeFile(
    join(folder, TEST_EVENTS),
    [
      '{"id":"t1","kind":"bike","wake":true}',
      '{"id":"t2","kind":"sofa","wake":true}',
      '{"id":"t3","drop":"spam","wake":false}',
    ].join("\n"),
  );
  asked = [];
  const r = await rehearse(ctx, seams);

  expect(r.check).toEqual({ events: 4, failure: null });
  expect(r.recorded.events).toBe(3);
  expect(r.funnel).toEqual({
    events: 7,
    seen: 3,
    dropped: { "too dear": 1 },
    triaged: { sofa: 1 },
    unasked: 0,
    failed: 0,
    wakes: 2,
  });
  expect(r.wakes.map((w) => [w.id, w.label])).toEqual([
    ["a", "bike"],
    ["d", "bike"],
  ]);
  expect(r.tests.map((t) => [t.id, t.expected, t.woke])).toEqual([
    ["t3", false, false],
    ["t1", true, true],
    ["t2", true, false],
  ]);
  expect(asked.sort()).toEqual(["a", "c", "d", "t1", "t2"]);
  // One day of records: one run of the recorded wake, and two triage calls.
  expect(r.cost.runsPerWeek).toBe(7);
  expect(r.cost.triagePerWeek).toBe(14);

  // The routine's notes, its seen-list, and its folder stay as they were.
  expect(await readFile(notes, "utf8")).toBe("x\n");
  expect(await readSeen(ctx.state)).toEqual(seen);
  expect(await Bun.file(join(folder, "state")).exists()).toBe(false);
});

test("a new routine rehearses with ./state/ and its seen-list, and counts a failed triage as not judged", async () => {
  const folder = await createRoutine(m.repo, "fresh", m.env);
  await writeFile(
    join(folder, "ROUTINE.md"),
    "---\nevery: 5m\ntrigger:\n  triage:\n    ask: Is it a bike?\n    wake-on: [bike]\n---\nWatch.\n",
  );
  const watch = join(folder, "trigger");
  await writeFile(
    watch,
    `#!/bin/sh\nset -e\ndate > ./state/last\necho '{"id":"old","kind":"bike"}'\necho '{"id":"new","kind":"bike"}'\n`,
  );
  await chmod(watch, 0o755);
  const ctx = routineContext(m, "fresh");
  // An ID that ama saw long ago, past the recorded events' two weeks.
  await mkdir(ctx.state, { recursive: true });
  await writeFile(join(ctx.state, "seen"), "old\n");
  await writeFile(
    join(folder, TEST_EVENTS),
    '{"id":"t1","kind":"fail","wake":false}\n',
  );
  const failing: Seams = {
    ...seams,
    async triage(c, t, event) {
      if (event.line.kind === "fail") throw new Error("the model is down");
      return seams.triage(c, t, event);
    },
  };
  const r = await rehearse(ctx, failing);
  expect(r.check).toEqual({ events: 2, failure: null });
  expect(r.funnel.seen).toBe(1);
  expect(r.wakes.map((w) => w.id)).toEqual(["new"]);
  expect(r.tests.map((t) => [t.id, t.woke])).toEqual([["t1", null]]);
  expect(r.cost.runsPerWeek).toBeNull();

  await writeFile(
    join(folder, TEST_EVENTS),
    '{"id":"t1","wake":true}\n{"id":"t1","wake":false}\n',
  );
  await expect(rehearse(ctx, failing)).rejects.toThrow("of an earlier one");
});

test("the triage's cap leaves the weekly rate only when it cut recorded events", async () => {
  const folder = await createRoutine(m.repo, "busy", m.env);
  await writeFile(
    join(folder, "ROUTINE.md"),
    "---\nevery: 5m\ntrigger:\n  triage:\n    ask: Is it a bike?\n    wake-on: [bike]\ngate:\n  batch: 1h\nbudget:\n  runs-per-day: 3\n  dollars-per-week: 2\n  dollars-per-run: 1\nrun:\n  max-minutes: 5\n---\nWatch.\n",
  );
  // A backlog of 60 new events at the check now.
  const watch = join(folder, "trigger");
  await writeFile(
    watch,
    `#!/bin/sh\nfor i in $(seq 60); do echo "{\\"id\\":\\"new$i\\",\\"kind\\":\\"bike\\"}"; done\n`,
  );
  await chmod(watch, 0o755);
  expect(await routineCommand(["resume", "busy"], m.env)).toBe(0);
  const ctx = routineContext(m, "busy");
  const recorded = (n: number) =>
    Array.from({ length: n }, (_, i) =>
      JSON.stringify({
        id: `old${i}`,
        title: `old${i}`,
        urgent: false,
        source: "watch",
        at: Date.now() - 1000,
        planned: Date.now() - 1000,
        line: { id: `old${i}`, kind: "bike" },
        fate: { kind: "waits", label: "bike" },
      }),
    ).join("\n");

  await writeFile(join(ctx.state, "events.jsonl"), `${recorded(3)}\n`);
  let r = await rehearse(ctx, seams);
  expect(r.funnel.unasked).toBe(13);
  expect(r.recorded.unjudged).toBe(0);
  expect(r.cost.runsPerWeek).not.toBeNull();

  await writeFile(join(ctx.state, "events.jsonl"), `${recorded(60)}\n`);
  r = await rehearse(ctx, seams);
  expect(r.recorded.unjudged).toBe(10);
  expect(r.cost.runsPerWeek).toBeNull();
});

test("a failed triage call of a recorded event leaves no weekly rate", async () => {
  const folder = await createRoutine(m.repo, "down", m.env);
  await writeFile(
    join(folder, "ROUTINE.md"),
    "---\nevery: 5m\ntrigger:\n  triage:\n    ask: Is it a bike?\n    wake-on: [bike]\ngate:\n  batch: 1h\nbudget:\n  runs-per-day: 3\n  dollars-per-week: 2\n  dollars-per-run: 1\nrun:\n  max-minutes: 5\n---\nWatch.\n",
  );
  expect(await routineCommand(["resume", "down"], m.env)).toBe(0);
  const ctx = routineContext(m, "down");
  const line = { id: "old", kind: "bike" };
  await writeFile(
    join(ctx.state, "events.jsonl"),
    `${JSON.stringify({ id: "old", title: "old", urgent: false, source: "watch", at: Date.now(), planned: Date.now(), line, fate: { kind: "waits", label: "bike" } })}\n`,
  );
  const down: Seams = {
    ...seams,
    async triage() {
      throw new Error("the model is down");
    },
  };
  const r = await rehearse(ctx, down);
  expect(r.funnel.failed).toBe(1);
  expect(r.recorded.unjudged).toBe(1);
  expect(r.cost.runsPerWeek).toBeNull();
});

const PRICE = { input: 1, cacheRead: 0.1, cacheWrite: 1.25, output: 5 };
const SNAPSHOT: QuotaSnapshot = {
  quota: null,
  error: null,
  prices: {
    "anthropic/claude-haiku-4.5": { ...PRICE, input: 9 },
    "anthropic/claude-haiku-5.5": PRICE,
    "openai/gpt-6-luna": PRICE,
  },
};
const HAIKU = {
  gate: { triage: { ask: "A bill?", wakeOn: ["bill"] }, batch: 0 },
  run: { model: "haiku", effort: null, maxMinutes: 5, profile: "routine" },
  budget: { runsPerDay: null },
} as unknown as RoutineSettings;
const line = (run: number | null, model: string, input: number) => ({
  at: 1,
  run,
  model,
  input,
  cacheRead: 0,
  cacheWrite: 0,
  output: 0,
});

test("the cost: the routine's own runs and triage calls on average, else ama's measurement, and no dollars without a price", () => {
  const seen = { days: 7, triageCalls: 14, runs: 7 };
  // Two runs, one of them with two models, and two triage calls.
  const own = estimateCost(
    HAIKU,
    seen,
    [
      line(1, "claude-haiku-5-5", 1_000_000),
      line(1, "gpt-6-luna", 2_000_000),
      line(2, "claude-haiku-5-5", 3_000_000),
      line(null, "gpt-6-luna", 10_000),
      line(null, "gpt-6-luna", 30_000),
    ],
    SNAPSHOT,
    "gpt-6-luna",
  );
  expect(own.perRun).toEqual({
    use: [
      {
        model: "claude-haiku-5-5",
        input: 2_000_000,
        cacheRead: 0,
        cacheWrite: 0,
        output: 0,
      },
      {
        model: "gpt-6-luna",
        input: 1_000_000,
        cacheRead: 0,
        cacheWrite: 0,
        output: 0,
      },
    ],
    dollars: 3,
    from: "own",
  });
  expect(own.perTriage).toMatchObject({ dollars: 0.02, from: "own" });
  expect(own.perWeek).toBeCloseTo(7 * 3 + 14 * 0.02);

  // None of its own: the measurement, on the newest Haiku's price.
  const measured = estimateCost(HAIKU, seen, [], SNAPSHOT, "gpt-6-luna");
  expect(measured.perRun.from).toBe("measured");
  expect(measured.perRun.use.map((u) => u.model)).toEqual([
    "anthropic/claude-haiku-5.5",
  ]);
  expect(measured.perRun.dollars).toBeCloseTo(
    (10 + 78_500 * 0.1 + 10_100 * 1.25 + 1_000 * 5) / 1e6,
  );
  expect(measured.perTriage?.use[0]?.model).toBe("gpt-6-luna");

  // Without a snapshot the tokens stay, and no dollars.
  const unknown = estimateCost(HAIKU, seen, [], null, "gpt-6-luna");
  expect(unknown.perRun).toMatchObject({ dollars: null, from: "measured" });
  expect(unknown.perRun.use[0]?.cacheRead).toBe(78_500);
  expect(unknown.perWeek).toBeNull();
  expect(unknown.runsPerWeek).toBe(7);
  const text = rehearsalText({
    name: "bike-watch",
    check: null,
    recorded: { events: 3, days: 7, unjudged: 0 },
    funnel: {
      events: 0,
      seen: 0,
      dropped: {},
      triaged: {},
      unasked: 0,
      failed: 0,
      wakes: 0,
    },
    wakes: [],
    tests: [],
    cost: unknown,
  });
  expect(text).toContain(
    "Cost: 7.0 runs and 14 triage calls a week, at a price that ama does not know.",
  );
  expect(text).toContain(
    "A run: price unknown: no quota snapshot, or no price for the model (ama's measurement, as the routine has none of its own yet; haiku: 10 input, 78500 cache read, 10100 cache write, 1000 output tokens).",
  );

  // A routine without a triage has no triage calls to price.
  const alone = estimateCost(
    { ...HAIKU, gate: { triage: null, batch: 0 } },
    { ...seen, triageCalls: 0 },
    [],
    SNAPSHOT,
    "gpt-6-luna",
  );
  expect(alone.perTriage).toBeNull();
  expect(alone.perWeek).toBeCloseTo(7 * (alone.perRun.dollars ?? 0));
  const quiet = rehearsalText({
    name: "file-notes",
    check: null,
    recorded: { events: 3, days: 7, unjudged: 0 },
    funnel: {
      events: 0,
      seen: 0,
      dropped: {},
      triaged: {},
      unasked: 0,
      failed: 0,
      wakes: 0,
    },
    wakes: [],
    tests: [],
    cost: alone,
  });
  expect(quiet).toContain(": 7.0 runs.");
  expect(quiet).not.toContain("triage call");
});

test("a link in the routine's folder's place is refused, and its target stays as it was", async () => {
  await createRoutine(m.repo, "real", m.env);
  const elsewhere = join(dir, "elsewhere");
  await mkdir(elsewhere);
  await writeFile(
    join(elsewhere, "ROUTINE.md"),
    "---\nevery: 5m\n---\nWatch.\n",
  );
  await writeFile(join(elsewhere, "trigger"), "#!/bin/sh\n");
  await chmod(join(elsewhere, "trigger"), 0o755);
  await symlink(elsewhere, join(m.repo, "linked"));
  const ctx = routineContext(m, "linked");
  await expect(rehearse(ctx, seams)).rejects.toThrow("is no folder");
  expect((await readdir(elsewhere)).sort()).toEqual(["ROUTINE.md", "trigger"]);
});
