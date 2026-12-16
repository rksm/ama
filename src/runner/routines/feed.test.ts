import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { chmod, mkdir, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type RoutineFeedRow,
  type RoutineRecord,
  type RoutineRow,
  removedFeedKey,
  routineRowFromView,
  routineRowState,
} from "../../view/routines.ts";
import { groupDigests, rowTag } from "../../view/table.ts";
import { type FeedLine, feed, rowChange } from "../feed.ts";
import { type Env, quotaFile } from "../paths.ts";
import { SELF } from "../units.ts";
import { routineView } from "./commands.ts";
import { routinesLook } from "./feed.ts";
import { ensureRepo } from "./files.ts";
import { commitStaged, git } from "./git.ts";
import { removeRoutine } from "./moves.ts";
import { SEAMS } from "./seams.ts";
import {
  addCheck,
  RECORD,
  routineStateDir,
  writeRoutineRecord,
} from "./store.ts";
import { type Machine, tickRoutine } from "./tick.ts";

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

  // Older dashboard (no routines in have): no routines lines at all.
  const older = await runFeedOnce(
    {
      feed: 1,
      groups: { agents: {}, workspaces: {}, unreadable: {}, facts: {} },
    },
    (lines) =>
      lines.some((l) => l.type === "ready" && l.tables.includes("facts")),
  );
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

test("a routines look failure emits routines-error, logs to stderr, and never ends the agents or facts feed", async () => {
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
  expect(
    out.some(
      (l) =>
        l.type === "routines-error" && l.error.includes("AMA_ROUTINES_DIR"),
    ),
  ).toBe(true);
  expect(stderr).toContain("ama agent feed: the routines:");
});

test("an unreadable routines folder emits routines-error, while a missing folder reaches ready empty", async () => {
  const { m, session, env } = makeEnv();
  // Missing repo and state dir (machine without routines enabled): reaches ready with 0 rows.
  const emptyLook = routinesLook(session, env);
  expect((await emptyLook.first()).size).toBe(0);

  // Unreadable repo folder (chmod 000): first() rejects and feed emits routines-error.
  await mkdir(m.repo, { recursive: true });
  await chmod(m.repo, 0o000);
  const child = Bun.spawn([...SELF, "agent", "feed", "--session", session], {
    env: env as Record<string, string>,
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
  try {
    while (
      !out.some((l) => l.type === "routines-error") &&
      !out.some((l) => l.type === "ready" && l.tables.includes("routines"))
    ) {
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
    await chmod(m.repo, 0o755);
  }
  expect(
    out.some((l) => l.type === "ready" && l.tables.includes("routines")),
  ).toBe(false);
  expect(
    out.some((l) => l.type === "routines-error" && l.error.length > 0),
  ).toBe(true);
});

test("corrupt per-routine JSON emits an error row without killing the table", async () => {
  const { m, session, env } = makeEnv();
  const clock = Date.UTC(2026, 11, 16, 12, 0);
  const goodState = await seedRoutine(m, "good");
  await writeRoutineRecord(goodState, baseRecord("good", clock));
  const badState = await seedRoutine(m, "bad");
  await writeFile(join(badState, RECORD), "{not-json");

  const look = routinesLook(session, env, () => clock);
  const first = await look.first();
  const good = first.get("good") as RoutineRow;
  const bad = first.get("bad") as RoutineRow;
  expect(good.error).toBeNull();
  expect(good.record?.name).toBe("good");
  expect(bad.error).toBeTruthy();
  expect(bad.record).toBeNull();
  expect(routineRowState(bad, clock)).toBe("broken");

  // ama routine list --json also isolates the corrupt routine and emits both views.
  const listChild = Bun.spawn(
    [...SELF, "routine", "list", "--json", "--session", session],
    { env: env as Record<string, string>, stdout: "pipe", stderr: "pipe" },
  );
  const [listOut, listCode] = await Promise.all([
    new Response(listChild.stdout).text(),
    listChild.exited,
  ]);
  expect(listCode).toBe(0);
  const listed = listOut
    .trim()
    .split("\n")
    .filter(Boolean)
    .map(
      (l) =>
        JSON.parse(l) as {
          name: string;
          state: string;
          error: string | null;
          indicator?: unknown;
        },
    );
  expect(listed.map((v) => v.name)).toEqual(["bad", "good"]);
  expect(listed[0]?.state).toBe("broken");
  expect(listed[0]?.error).toBeTruthy();
  expect(listed[0]?.indicator).toBeUndefined();
  expect(listed[1]?.error).toBeNull();

  // Fixing the corrupt routine.json recovers the row on the next look.
  await writeRoutineRecord(badState, baseRecord("bad", clock));
  const afterFix = await look.next();
  expect(afterFix.changed.map(([k]) => k)).toEqual(["bad"]);
  const fixed = afterFix.changed[0]?.[1] as RoutineRow;
  expect(fixed.error).toBeNull();
  expect(fixed.record?.name).toBe("bad");
});

test("nested file edits in a routine folder are detected, and a quota push rebuilds once", async () => {
  const { m, session, env } = makeEnv();
  const clock = Date.UTC(2026, 11, 16, 12, 0);
  const state = await seedRoutine(m, "nested");
  await writeRoutineRecord(state, baseRecord("nested", clock));
  await mkdir(join(m.repo, "nested", "scripts"), { recursive: true });
  const script = join(m.repo, "nested", "scripts", "check.py");
  await writeFile(script, "print('v1')\n");
  await git(m.repo, ["add", "-A", "--", "nested"], m.env);
  await commitStaged(m.repo, ["nested"], "add script", m.env);

  const look = routinesLook(session, env, () => clock);
  const first = await look.first();
  expect((first.get("nested") as RoutineRow).changed).toEqual([]);
  expect(await look.next()).toEqual({ changed: [], gone: [] });

  // Edit a file inside a subdirectory: dirTreeStamp must notice it.
  await writeFile(script, "print('v2')\n");
  const afterEdit = await look.next();
  expect(afterEdit.changed.map(([k]) => k)).toEqual(["nested"]);
  const editedRow = afterEdit.changed[0]?.[1] as RoutineRow | undefined;
  expect(editedRow?.changed).toEqual(["nested/scripts/check.py"]);
  expect(await look.next()).toEqual({ changed: [], gone: [] });

  // Pushing a quota snapshot rebuilds once, not twice.
  await mkdir(join(env.AMA_RUNTIME_DIR ?? ""), { recursive: true });
  await writeFile(
    quotaFile(env),
    JSON.stringify({
      fetchedAt: clock,
      quota: {
        fetchedAt: clock,
        providers: [],
      },
      prices: { haiku: { input: 1, output: 5 } },
    }),
  );
  const afterQuota = await look.next();
  expect(afterQuota.changed.map(([k]) => k)).toEqual(["nested"]);
  // Second look sees no change because stateRoot/quota.json was already stamped.
  expect(await look.next()).toEqual({ changed: [], gone: [] });
});

test("an idle tick leaves routine.json untouched so routinesLook rebuilds nothing", async () => {
  const { m, session, env } = makeEnv();
  const now = Date.now();
  const state = await seedRoutine(m, "quiet");
  const rec = baseRecord("quiet", now);
  rec.nextCheck = now + 60 * 60_000;
  await writeRoutineRecord(state, rec);

  const quietSeams = {
    ...SEAMS,
    async tell() {},
    async ensureListener() {
      return "runs" as const;
    },
    async stopListener() {},
  };
  // First tick settles plannedFor / over on disk.
  await tickRoutine(m, "quiet", quietSeams);
  const look = routinesLook(session, env);
  await look.first();
  const before = await stat(join(state, RECORD));

  // Second (idle) tick must not rewrite routine.json or trigger a feed rebuild.
  await Bun.sleep(15);
  await tickRoutine(m, "quiet", quietSeams);
  const after = await stat(join(state, RECORD));
  expect(after.ino).toBe(before.ino);
  expect(after.mtimeMs).toBe(before.mtimeMs);
  expect(await look.next()).toEqual({ changed: [], gone: [] });
});

test("a routines look next() failure after ready logs once per distinct message, keeps the feed alive, and recovers", async () => {
  const { m, session, env } = makeEnv();
  const now = Date.UTC(2026, 11, 16, 12, 0);
  const state = await seedRoutine(m, "alpha");
  await writeRoutineRecord(state, baseRecord("alpha", now));
  const row1 = routineRowFromView(await routineView(m, "alpha", now), now);
  const row2: RoutineRow = { ...row1, nextCheck: now + 90 * 60_000 };

  let nextCalls = 0;
  let inFlight = 0;
  let maxInFlight = 0;
  const fakeLook: typeof routinesLook = () => ({
    async first() {
      return new Map<string, RoutineFeedRow>([["alpha", row1]]);
    },
    async next() {
      nextCalls++;
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        await Bun.sleep(15);
        if (nextCalls <= 2) throw new Error("transient io error");
        if (nextCalls === 3) throw new Error("different error");
        if (nextCalls === 4) {
          return { changed: [["alpha", row2]], gone: [] };
        }
        return { changed: [], gone: [] };
      } finally {
        inFlight--;
      }
    },
  });

  const lines: FeedLine[] = [];
  const errors: string[] = [];
  const writeSpy = spyOn(process.stdout, "write").mockImplementation(((
    chunk: string | Uint8Array,
  ) => {
    const text =
      typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk);
    for (const line of text.split("\n")) {
      if (line.trim()) lines.push(JSON.parse(line) as FeedLine);
    }
    return true;
  }) as typeof process.stdout.write);
  const errSpy = spyOn(console, "error").mockImplementation((...args) => {
    errors.push(args.map(String).join(" "));
  });

  let closeStdin = () => {};
  const rest: AsyncIterable<string> = {
    async *[Symbol.asyncIterator]() {
      await new Promise<void>((resolve) => {
        closeStdin = resolve;
      });
    },
  };

  try {
    const running = feed(
      session,
      env,
      { agents: {}, workspaces: {}, unreadable: {}, facts: {}, routines: {} },
      rest,
      fakeLook,
    );
    const deadline = Date.now() + 4000;
    while (
      Date.now() < deadline &&
      !lines.some(
        (l) =>
          l.type === "set" &&
          l.table === "routines" &&
          l.key === "alpha" &&
          l.fields.nextCheck === row2.nextCheck,
      )
    ) {
      await Bun.sleep(20);
    }
    closeStdin();
    await running;
  } finally {
    writeSpy.mockRestore();
    errSpy.mockRestore();
  }

  expect(
    lines.some((l) => l.type === "ready" && l.tables.includes("routines")),
  ).toBe(true);
  expect(
    lines.some(
      (l) =>
        l.type === "set" &&
        l.table === "routines" &&
        l.key === "alpha" &&
        l.fields.nextCheck === row2.nextCheck,
    ),
  ).toBe(true);
  // Same error twice logged once; distinct error logged once.
  expect(errors).toEqual([
    "ama agent feed: the routines: transient io error",
    "ama agent feed: the routines: different error",
  ]);
  expect(maxInFlight).toBe(1);
});
