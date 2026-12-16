import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type RoutineFeedRow,
  type RoutineRecord,
  type RoutineRow,
  removedFeedKey,
  routineRowFromView,
} from "../../view/routines.ts";
import { groupDigests, rowTag } from "../../view/table.ts";
import { type FeedLine, rowChange } from "../feed.ts";
import type { Env } from "../paths.ts";
import { SELF } from "../units.ts";
import { routineView } from "./commands.ts";
import { routinesLook } from "./feed.ts";
import { ensureRepo } from "./files.ts";
import { commitStaged, git } from "./git.ts";
import { removeRoutine } from "./moves.ts";
import { addCheck, routineStateDir, writeRoutineRecord } from "./store.ts";
import type { Machine } from "./tick.ts";

const WEEK = 7 * 24 * 60 * 60_000;
const temps: string[] = [];

afterEach(() => {
  for (const dir of temps.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

function makeEnv(): { session: string; env: Env; m: Machine } {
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
  return { session, env, m: { session, repo, env } };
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

async function seedRoutine(m: Machine, name: string): Promise<string> {
  await ensureRepo(m.repo, m.env);
  const folder = join(m.repo, name);
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, "ROUTINE.md"), CRON_ROUTINE);
  await git(m.repo, ["add", "-A", "--", name], m.env);
  await commitStaged(m.repo, [name], `add ${name}`, m.env);
  const state = routineStateDir(m.session, name, m.env);
  await mkdir(state, { recursive: true });
  return state;
}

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

test("routinesLook matches routineView, detects quiet checks and rolling expiry, and tracks removals", async () => {
  const { m, session, env } = makeEnv();
  let clock = Date.UTC(2026, 11, 16, 12, 0);
  const state = await seedRoutine(m, "inbox");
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
  expect(firstRow).toEqual(
    routineRowFromView(await routineView(m, "inbox", clock), clock),
  );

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
  const setLine = rowChange(
    "routines",
    "inbox",
    firstRow,
    afterQuiet.changed[0]?.[1] as RoutineRow,
  );
  expect(setLine).toEqual({
    type: "set",
    table: "routines",
    key: "inbox",
    fields: { nextCheck: clock + 60 * 60_000 },
    unset: [],
  });
  expect(Buffer.byteLength(JSON.stringify(setLine))).toBeLessThan(120);

  // Advancing past 7 days re-reads on the hourly rolling refresh and drops the old check.
  clock += WEEK;
  const afterExpiry = await look.next();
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
  const [remKey, remVal] = afterRemove.changed[0] as [string, RoutineFeedRow];
  expect("removed" in remVal).toBe(true);
  if ("removed" in remVal) {
    expect(remKey).toBe(removedFeedKey(remVal.removed));
  }
});

test("ama agent feed sends routines only when have requests them, and reconciles digests on reconnect", async () => {
  const { m, session, env } = makeEnv();
  const now = Date.UTC(2026, 11, 16, 12, 0);
  const state = await seedRoutine(m, "alpha");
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
  expect(olderHello && "routines" in olderHello).toBe(false);
  expect(
    older.some(
      (l) =>
        ("table" in l && l.table === "routines") ||
        (l.type === "ready" && l.tables.includes("routines")),
    ),
  ).toBe(false);

  // Newer dashboard (routines in have): receives alpha group + ready for routines.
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
    feed: 1,
  });
  const groupLines = newer.filter(
    (l) => l.type === "group" && l.table === "routines",
  );
  expect(groupLines.length).toBe(1);
  const alpha = (groupLines[0] as Extract<FeedLine, { type: "group" }>).rows
    .alpha as RoutineRow;
  expect(alpha.name).toBe("alpha");

  // Reconnect with matching digest sends ZERO routine group lines.
  const reconnect = await runFeedOnce(
    {
      feed: 1,
      groups: {
        agents: {},
        workspaces: {},
        unreadable: {},
        facts: {},
        routines: groupDigests([["alpha", rowTag(alpha)]]),
      },
    },
    (lines) =>
      lines.some((l) => l.type === "ready" && l.tables.includes("routines")),
  );
  expect(
    reconnect.filter((l) => l.type === "group" && l.table === "routines"),
  ).toEqual([]);
});

test("a routines look failure logs to stderr and never ends the agents or facts feed", async () => {
  const { session, env } = makeEnv();
  // Drop AMA_ROUTINES_DIR: repoDir refuses an ama-test session without it.
  const { AMA_ROUTINES_DIR: _, ...noRoutinesDir } = env;
  const child = Bun.spawn([...SELF, "agent", "feed", "--session", session], {
    env: noRoutinesDir as Record<string, string>,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  child.stdin.write(
    `${JSON.stringify({
      feed: 1,
      groups: {
        agents: {},
        workspaces: {},
        unreadable: {},
        facts: {},
        routines: {},
      },
    })}\n`,
  );
  child.stdin.flush();
  const out: FeedLine[] = [];
  const reader = child.stdout.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  let stderr = "";
  try {
    while (!out.some((l) => l.type === "ready" && l.tables.includes("facts"))) {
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
    // Give the process a brief moment to ensure no routines ready line follows.
    await Bun.sleep(80);
  } finally {
    child.stdin.end();
    reader.releaseLock();
    child.kill();
    stderr = await new Response(child.stderr).text();
    await child.exited;
  }
  expect(
    out.some((l) => l.type === "ready" && l.tables.includes("agents")),
  ).toBe(true);
  expect(
    out.some((l) => l.type === "ready" && l.tables.includes("facts")),
  ).toBe(true);
  expect(
    out.some((l) => l.type === "ready" && l.tables.includes("routines")),
  ).toBe(false);
  expect(stderr).toContain("ama agent feed: the routines:");
});
