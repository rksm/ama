import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type CheckLine,
  isRemovedFeedRow,
  type LogEntry,
  type RoutineEvent,
  type RoutineRecord,
  type RoutineRow,
  type RoutineRun,
  removedFeedKey,
  routineRowFromView,
  type ScriptChange,
} from "../../view/routines.ts";
import { groupDigests, rowTag } from "../../view/table.ts";
import { type FeedLine, rowChange } from "../feed.ts";
import type { Env } from "../paths.ts";
import { SELF } from "../units.ts";
import { routineView } from "./commands.ts";
import { readRoutineRow, routinesLook } from "./feed.ts";
import { ensureRepo } from "./files.ts";
import { commitStaged, git } from "./git.ts";
import { removeRoutine } from "./moves.ts";
import { ACTIONS, type ActionLine } from "./once.ts";
import {
  addCheck,
  addEvents,
  addLines,
  addLog,
  routineStateDir,
  writeChange,
  writeRoutineRecord,
  writeRun,
} from "./store.ts";
import type { Machine } from "./tick.ts";
import { machineSnapshot, USAGE, type UsageLine } from "./usage.ts";

const WEEK = 7 * 24 * 60 * 60_000;
const temps: string[] = [];

afterEach(() => {
  for (const dir of temps.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

function makeEnv(): { dir: string; session: string; env: Env; m: Machine } {
  const dir = mkdtempSync(join(tmpdir(), "ama-routines-feed-"));
  temps.push(dir);
  const session = "ama-test-routines-feed";
  const repo = join(dir, "repo");
  const env: Env = {
    ...process.env,
    AMA_STATE_DIR: join(dir, "state"),
    AMA_RUNTIME_DIR: join(dir, "runtime"),
    AMA_ROUTINES_DIR: repo,
    AMA_WATCH_MS: "25",
    AMA_ROUTINES_LOOK_MS: "25",
  };
  return { dir, session, env, m: { session, repo, env } };
}

async function seedRoutine(
  m: Machine,
  name: string,
  routineMd: string,
  files: Record<string, string> = {},
): Promise<string> {
  await ensureRepo(m.repo, m.env);
  const folder = join(m.repo, name);
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, "ROUTINE.md"), routineMd);
  for (const [file, text] of Object.entries(files)) {
    await writeFile(join(folder, file), text);
  }
  await git(m.repo, ["add", "-A", "--", name], m.env);
  await commitStaged(m.repo, [name], `add ${name}`, m.env);
  const state = routineStateDir(m.session, name, m.env);
  await mkdir(state, { recursive: true });
  return state;
}

const CRON_ROUTINE = `---
cron: "0 9 * * *"
tz: Europe/Berlin
budget:
  runs-per-day: 4
  dollars-per-week: 2
  dollars-per-run: 0.25
run:
  model: haiku
  max-minutes: 5
---
Morning digest.
`;

function baseRecord(name: string, now: number): RoutineRecord {
  return {
    name,
    createdAt: now - 3 * 24 * 60 * 60_000,
    trial: { since: now - 3 * 24 * 60 * 60_000 },
    paused: null,
    nextCheck: now + 30 * 60_000,
    lastCheck: now - 30 * 60_000,
    failures: 0,
    broken: null,
    waiting: [],
    pending: [],
    unseen: [],
    openRun: null,
    runs: 1,
    keeper: null,
    keeperTold: null,
    use: { day: "2026-12-16", runs: 1, week: "2026-12-14", dollars: 0.12 },
    readUntil: now - 60 * 60_000,
    limit: null,
  };
}

test("readRoutineRow matches routineRowFromView(routineView) across routine states", async () => {
  const { m } = makeEnv();
  const now = Date.UTC(2026, 11, 16, 12, 0);

  // 1. Active routine with checks, events, open needs-you run, log, usage, memory, script change, and unknown action.
  const s1 = await seedRoutine(m, "mail-watch", CRON_ROUTINE, {
    "memory.md": "- remembered note\n",
    trigger: "#!/bin/sh\n",
  });
  const waitEvent: RoutineEvent = {
    id: "ev-wait",
    title: "Pending alert",
    urgent: false,
    source: "watch",
    at: now - 10 * 60_000,
    planned: now - 10 * 60_000,
    line: { id: "ev-wait", title: "Pending alert", body: "x".repeat(2000) },
    fate: { kind: "waits", label: null },
  };
  const rec1: RoutineRecord = {
    ...baseRecord("mail-watch", now),
    openRun: 1,
    waiting: [waitEvent],
  };
  await writeRoutineRecord(s1, rec1);
  const run1: RoutineRun = {
    n: 1,
    agent: "mail-watch-r1",
    events: [waitEvent],
    planned: now - 30 * 60_000,
    checked: now - 30 * 60_000,
    startedAt: now - 25 * 60_000,
    workSince: now - 25 * 60_000,
    endedAt: null,
    commitError: null,
    verdict: "needs-you",
    line: "Approve send?",
    dollars: 0.12,
    resumes: 0,
    reminded: null,
    askedSeq: 2,
    commit: null,
    forgotten: null,
  };
  await writeRun(s1, run1);
  const check1: CheckLine = {
    at: now - 20 * 60_000,
    planned: now - 20 * 60_000,
    ms: 120,
    outcome: "ok",
    events: 5,
    seen: 2,
    dropped: { noise: 1 },
    triaged: { low: 1 },
    triageFailed: 0,
    passed: 1,
    urgent: 0,
    woke: 1,
  };
  await addCheck(s1, check1);
  await addEvents(s1, [
    {
      id: "ev-decided",
      title: "Old item",
      urgent: false,
      source: "watch",
      at: now - 2 * 60 * 60_000,
      planned: now - 2 * 60 * 60_000,
      line: { id: "ev-decided", body: "large payload" },
      fate: { kind: "dropped", reason: "noise" },
    },
  ]);
  const logEntries: LogEntry[] = [
    {
      at: now - 24 * 60_000,
      routine: "mail-watch",
      kind: "run",
      run: 1,
      verdict: "needs-you",
      line: "Approve send?",
      dollars: 0.12,
    },
    {
      at: now - 15 * 60_000,
      routine: "mail-watch",
      kind: "run",
      run: 0,
      verdict: "done",
      line: "Unread summary",
      dollars: 0.05,
    },
  ];
  await addLog(s1, logEntries);
  const change1: ScriptChange = {
    id: "chg-1",
    run: 1,
    file: "trigger",
    reason: "fix filter",
    diff: "--- a/trigger\n+++ b/trigger\n",
    at: now - 5 * 60_000,
    approver: null,
    state: "asks",
    commit: null,
  };
  await writeChange(s1, change1);
  const action1: ActionLine = {
    kind: "intent",
    key: "send-1",
    run: 0,
    command: ["send-mail"],
    at: now - 40 * 60_000,
  };
  await addLines(s1, ACTIONS, [action1]);
  const usage1: UsageLine = {
    at: now - 20 * 60_000,
    run: 1,
    model: "claude-haiku-4-5",
    input: 1000,
    output: 200,
    cacheRead: 0,
    cacheWrite: 0,
  };
  await addLines(s1, USAGE, [usage1]);

  // 2. Off routine (no record, broken ROUTINE.md).
  await seedRoutine(m, "broken-draft", "---\nevery: nope\n---\nBad.\n");

  // 3. Routine with valid settings and uncommitted edit.
  const s3 = await seedRoutine(
    m,
    "clean-one",
    `---
every: 1h
workspace: ops
budget:
  runs-per-day: 12
  dollars-per-week: 5
  dollars-per-run: 0.25
run:
  model: sonnet
  max-minutes: 10
---
Run checks.
`,
  );
  await writeRoutineRecord(s3, baseRecord("clean-one", now));
  await writeFile(join(m.repo, "clean-one", "notes.txt"), "uncommitted\n");

  const snapshot = await machineSnapshot(m.session, m.env);
  for (const name of ["mail-watch", "broken-draft", "clean-one"]) {
    const view = await routineView(m, name, now);
    const { row } = await readRoutineRow(m, name, now, snapshot);
    expect(row).toEqual(routineRowFromView(view, now));
  }
});

test("routinesLook detects file changes, quiet-check nextCheck diff, 7-day expiry, and removals", async () => {
  const { m, session, env } = makeEnv();
  let clock = Date.UTC(2026, 11, 16, 12, 0);
  const state = await seedRoutine(m, "inbox", CRON_ROUTINE);
  const rec = baseRecord("inbox", clock);
  await writeRoutineRecord(state, rec);
  await addCheck(state, {
    at: clock - 10 * 60_000,
    planned: clock - 10 * 60_000,
    ms: 50,
    outcome: "ok",
    events: 3,
    seen: 1,
    dropped: {},
    triaged: {},
    triageFailed: 0,
    passed: 2,
    urgent: 0,
    woke: null,
  });

  const look = routinesLook(session, env, () => clock);
  const first = await look.first();
  expect([...first.keys()]).toEqual(["inbox"]);
  const firstRow = first.get("inbox") as RoutineRow;
  expect(firstRow.funnel).toEqual({ fresh: 2, passed: 2, dropped: 0, runs: 0 });

  // Idle look: nothing changed, zero updates.
  expect(await look.next()).toEqual({ changed: [], gone: [] });

  // Quiet check updates only nextCheck on the wire.
  await writeRoutineRecord(state, {
    ...rec,
    lastCheck: clock,
    nextCheck: clock + 60 * 60_000,
  });
  const afterQuiet = await look.next();
  expect(afterQuiet.gone).toEqual([]);
  expect(afterQuiet.changed.map(([k]) => k)).toEqual(["inbox"]);
  const quietRow = afterQuiet.changed[0]?.[1] as RoutineRow;
  const setLine = rowChange("routines", "inbox", firstRow, quietRow);
  expect(setLine).toEqual({
    type: "set",
    table: "routines",
    key: "inbox",
    fields: { nextCheck: clock + 60 * 60_000 },
    unset: [],
  });
  expect(Buffer.byteLength(JSON.stringify(setLine))).toBeLessThan(120);

  // Advancing the clock past 7 days ages out the old check without any file write.
  clock += WEEK;
  const afterExpiry = await look.next();
  expect(afterExpiry.changed.map(([k]) => k)).toEqual(["inbox"]);
  const expiredRow = afterExpiry.changed[0]?.[1] as RoutineRow;
  expect(expiredRow.funnel).toEqual({
    fresh: 0,
    passed: 0,
    dropped: 0,
    runs: 0,
  });

  // Removing the routine drops its active key and adds its .removed key.
  await removeRoutine(m, "inbox");
  const afterRemove = await look.next();
  expect(afterRemove.gone).toEqual(["inbox"]);
  expect(afterRemove.changed.length).toBe(1);
  const [remKey, remVal] = afterRemove.changed[0] as [string, unknown];
  expect(isRemovedFeedRow(remVal as never)).toBe(true);
  expect(remKey).toBe(
    removedFeedKey(
      (remVal as { removed: { name: string; at: number } }).removed,
    ),
  );
});

test("ama agent feed sends routines only when have requests them, and reconciles digests on reconnect", async () => {
  const { m, session, env } = makeEnv();
  const now = Date.UTC(2026, 11, 16, 12, 0);
  const state = await seedRoutine(m, "alpha", CRON_ROUTINE);
  await writeRoutineRecord(state, baseRecord("alpha", now));

  async function runFeedOnce(
    have: object,
    until: (lines: FeedLine[]) => boolean,
  ): Promise<FeedLine[]> {
    const child = Bun.spawn([...SELF, "agent", "feed", "--session", session], {
      env: env as Record<string, string>,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    child.stdin.write(`${JSON.stringify(have)}\n`);
    child.stdin.flush();
    const out: FeedLine[] = [];
    const reader = child.stdout.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    try {
      while (!until(out)) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        for (;;) {
          const nl = buf.indexOf("\n");
          if (nl === -1) break;
          const line = buf.slice(0, nl);
          buf = buf.slice(nl + 1);
          if (line) out.push(JSON.parse(line) as FeedLine);
        }
      }
    } finally {
      child.stdin.end();
      reader.releaseLock();
      child.kill();
      await child.exited;
    }
    return out;
  }

  // Older dashboard (no routines in have): no routines field on hello, no routines lines.
  const older = await runFeedOnce(
    {
      feed: 1,
      groups: { agents: {}, workspaces: {}, unreadable: {}, facts: {} },
    },
    (lines) =>
      lines.some((l) => l.type === "ready" && l.tables.includes("facts")),
  );
  const olderHello = older.find((l) => l.type === "hello");
  expect(olderHello).toBeDefined();
  expect(olderHello && "routines" in olderHello).toBe(false);
  expect(
    older.some(
      (l) =>
        ("table" in l && l.table === "routines") ||
        (l.type === "ready" && l.tables.includes("routines")),
    ),
  ).toBe(false);

  // Newer dashboard (routines in have): hello has routines: true, receives alpha group + ready.
  const newer = await runFeedOnce(
    {
      feed: 1,
      groups: {
        agents: {},
        workspaces: {},
        unreadable: {},
        facts: {},
        routines: {},
      },
    },
    (lines) =>
      lines.some((l) => l.type === "ready" && l.tables.includes("routines")),
  );
  expect(newer.find((l) => l.type === "hello")).toMatchObject({
    type: "hello",
    routines: true,
  });
  const groupLines = newer.filter(
    (l) => l.type === "group" && l.table === "routines",
  );
  expect(groupLines.length).toBe(1);
  const alpha = (groupLines[0] as Extract<FeedLine, { type: "group" }>).rows
    .alpha as RoutineRow;
  expect(alpha.name).toBe("alpha");

  // Reconnect with matching digest sends ZERO routine group lines.
  const digests = groupDigests([["alpha", rowTag(alpha)]]);
  const reconnect = await runFeedOnce(
    {
      feed: 1,
      groups: {
        agents: {},
        workspaces: {},
        unreadable: {},
        facts: {},
        routines: digests,
      },
    },
    (lines) =>
      lines.some((l) => l.type === "ready" && l.tables.includes("routines")),
  );
  expect(
    reconnect.filter((l) => l.type === "group" && l.table === "routines"),
  ).toEqual([]);
});
