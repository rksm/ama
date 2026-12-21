import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  appendFile,
  chmod,
  mkdir,
  mkdtemp,
  rename,
  rm,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  checkLogCursor,
  countServiceLogErrors,
  countUnitErrors,
  countUnitErrorsBatch,
  findServiceChildPid,
  followMergedRunnerLog,
  followRunnerLog,
  followUnitJournal,
  inferLogLevel,
  journalEntryLevel,
  type LogEntry,
  parseLogLine,
  probeMachineStatus,
  probeProcessMetrics,
  readMergedRunnerLog,
  readRunnerLog,
  readServiceLog,
  readUnitJournal,
} from "./logs.ts";
import type { Env } from "./paths.ts";
import { type AgentRecord, PROTO, RECORD } from "./record.ts";
import { LOG } from "./runner.ts";
import { checkUnitName, LAUNCHD, runnerJobLog, unitName } from "./units.ts";

let root: string;
let env: Env;
const session = "ama-test-logs";

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "ama-logs-"));
  env = {
    AMA_STATE_DIR: join(root, "state"),
    AMA_RUNTIME_DIR: join(root, "run"),
    HOME: root,
    PATH: "",
  };
  await mkdir(join(root, "state"), { recursive: true });
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

/** Writes an executable script into a test bin folder and returns the bin dir. */
async function installFakeBin(name: string, body: string): Promise<string> {
  const bin = join(root, "bin");
  await mkdir(bin, { recursive: true });
  const file = join(bin, name);
  await writeFile(file, body, "utf8");
  await chmod(file, 0o755);
  return bin;
}

function fakeRecord(
  id: string,
  overrides: Partial<AgentRecord> = {},
): AgentRecord {
  const now = Date.now();
  return {
    proto: PROTO,
    rev: 1,
    id,
    session,
    harness: "fake",
    profile: { name: "fake", command: "fake", args: [], env: {} },
    cwd: root,
    name: id,
    workspace: { id: "ws1", name: "ws1", folder: root },
    parent: null,
    createdAt: now,
    model: null,
    effort: null,
    permissionMode: null,
    conversation: null,
    activity: "idle",
    requests: [],
    turns: 0,
    readTurns: 0,
    seq: 1,
    queue: [],
    handled: [],
    context: null,
    notes: [],
    run: {
      pid: process.pid,
      version: "test",
      startedAt: now,
      bootId: "boot-1",
    },
    closed: null,
    ...overrides,
  };
}

test("checkLogCursor and checkUnitName enforce SSH-safe grammars", () => {
  expect(checkLogCursor("0")).toBe("0");
  expect(checkLogCursor("123456")).toBe("123456");
  expect(checkLogCursor("j_YWJj")).toBe("j_YWJj");
  expect(checkLogCursor("ji_YWJj")).toBe("ji_YWJj");
  expect(checkLogCursor("m_eyJyIjoiMCIsInUiOm51bGx9")).toBe(
    "m_eyJyIjoiMCIsInUiOm51bGx9",
  );
  for (const bad of [
    "",
    "-1",
    "s=abc;i=1;b=2",
    "j_abc;id",
    "m_abc def",
    "$(id)",
  ]) {
    expect(() => checkLogCursor(bad)).toThrow();
  }

  expect(checkUnitName("all-my-agents.service")).toBe("all-my-agents.service");
  expect(checkUnitName("org.nix-community.home.all-my-agents")).toBe(
    "org.nix-community.home.all-my-agents",
  );
  expect(checkUnitName("ama@1:2_3.service")).toBe("ama@1:2_3.service");
  for (const bad of ["", "-flag", "a;id", "a b", "unit$(id)", "../foo"]) {
    expect(() => checkUnitName(bad)).toThrow();
  }
});

test("parseLogLine and journalEntryLevel handle timestamps, ANSI, and systemd lifecycle lines", () => {
  const info = parseLogLine(
    "2026-12-05T14:22:32.454Z holder: 12345 holds the agent",
    "runner",
  );
  expect(info).toEqual({
    ts: Date.parse("2026-12-05T14:22:32.454Z"),
    level: "info",
    source: "runner",
    text: "holder: 12345 holds the agent",
  });

  const colored =
    "2026-12-05T14:22:33.000Z \x1b[31merror:\x1b[0m failed to start harness";
  const withAnsi = parseLogLine(colored, "runner", true);
  expect(withAnsi.level).toBe("error");
  expect(withAnsi.text).toBe("\x1b[31merror:\x1b[0m failed to start harness");

  const stripped = parseLogLine(colored, "runner", false);
  expect(stripped.level).toBe("error");
  expect(stripped.text).toBe("error: failed to start harness");

  const noTs = parseLogLine("    at startHarness (runner.ts:12:3)", "runner");
  expect(noTs.ts).toBeNull();
  expect(noTs.level).toBe("info");
  expect(noTs.text).toBe("    at startHarness (runner.ts:12:3)");

  expect(inferLogLevel("harness exited with code 1")).toBe("error");
  expect(inferLogLevel("harness exited with code 0")).toBe("info");
  expect(
    inferLogLevel("Main process exited, code=exited, status=0/SUCCESS"),
  ).toBe("info");
  expect(
    inferLogLevel("Sent signal SIGKILL to main process 123 on client request."),
  ).toBe("info");
  expect(inferLogLevel("FATAL: out of memory")).toBe("error");
  expect(inferLogLevel("WARN: slow reply")).toBe("warn");
  expect(inferLogLevel("⚠ quota low")).toBe("warn");
  expect(inferLogLevel("holder: fallback to last-good")).toBe("warn");
  expect(inferLogLevel("runner: needs a Restart")).toBe("warn");
  expect(inferLogLevel("logic: attached")).toBe("info");
  // Explicit structured log levels take precedence over keywords in the body.
  expect(
    inferLogLevel(
      'codex: 2026-11-26T19:44:05.959524Z  INFO codex_app_server: processor task exited exit_reason="stdio_connection_closed"',
    ),
  ).toBe("info");
  expect(
    inferLogLevel(
      "codex: 2026-11-26T19:42:17.868392Z  INFO codex_core_plugins::manager: completed sync failed_remote_plugin_ids=[]",
    ),
  ).toBe("info");
  expect(inferLogLevel("[INFO] worker exited cleanly")).toBe("info");
  expect(
    inferLogLevel(
      "codex: 2026-12-05T10:55:57.487005Z ERROR codex_core: fallback failed",
    ),
  ).toBe("error");
  expect(
    inferLogLevel(
      "codex: 2026-11-28T23:54:41.008672Z  WARN codex_core::shell_snapshot: Failed to delete snapshot",
    ),
  ).toBe("warn");
  // Clean host shutdown closes stay info even though they mention SIGTERM or exited.
  expect(
    inferLogLevel(
      "closed by shutdown: SIGTERM while the user's systemd was stopping",
    ),
  ).toBe("info");
  expect(inferLogLevel("closed by error: harness exited with code 1")).toBe(
    "error",
  );

  // Systemd journal entries: lifecycle info stays info, stdout crashes count as error.
  expect(
    journalEntryLevel(
      "6",
      "journal",
      "Main process exited, code=exited, status=0/SUCCESS",
    ),
  ).toBe("info");
  expect(
    journalEntryLevel(
      "6",
      "journal",
      "Sent signal SIGKILL to main process 123 on client request.",
    ),
  ).toBe("info");
  expect(journalEntryLevel("6", "journal", "Killed unit cgroup.")).toBe("info");
  expect(journalEntryLevel("6", "stdout", "fatal: harness failed")).toBe(
    "error",
  );
  expect(
    journalEntryLevel("4", "journal", "Failed with result 'exit-code'."),
  ).toBe("error");
  expect(journalEntryLevel("4", "journal", "Unit took a while to stop")).toBe(
    "warn",
  );
  expect(journalEntryLevel("3", "journal", "Failed to start unit")).toBe(
    "error",
  );
  // The routines' tick writes at notice: its words are no level.
  expect(
    journalEntryLevel("5", "stdout", "bike-watch: check failed: timeout"),
  ).toBe("info");
});

test("readRunnerLog handles missing, empty, paginated, and >64 KiB UTF-8 files", async () => {
  const file = join(root, LOG);
  const missing = await readRunnerLog(file);
  expect(missing).toEqual({
    entries: [],
    hasMore: false,
    nextBefore: null,
    tailCursor: "0",
  });

  await writeFile(file, "", "utf8");
  expect(await readRunnerLog(file)).toEqual({
    entries: [],
    hasMore: false,
    nextBefore: null,
    tailCursor: "0",
  });

  // 10 lines, paginated 3 at a time -> 3, 3, 3, 1.
  const lines = Array.from(
    { length: 10 },
    (_, i) =>
      `2026-12-05T14:00:${String(i).padStart(2, "0")}.000Z line-${i + 1} \x1b[32mok\x1b[0m`,
  );
  await writeFile(file, `${lines.join("\n")}\n`, "utf8");

  const collected: LogEntry[] = [];
  let before: string | null = null;
  let pages = 0;
  let tailCursor: string | null = null;
  for (;;) {
    const chunk = await readRunnerLog(file, { lines: 3, before, ansi: false });
    pages++;
    if (tailCursor === null) tailCursor = chunk.tailCursor;
    collected.unshift(...chunk.entries);
    if (!chunk.hasMore) {
      expect(chunk.nextBefore).toBeNull();
      break;
    }
    expect(chunk.nextBefore).toMatch(/^\d+$/);
    before = chunk.nextBefore;
    if (pages > 10) throw new Error("too many pages");
  }
  expect(pages).toBe(4);
  expect(collected.map((e) => e.text)).toEqual(
    Array.from({ length: 10 }, (_, i) => `line-${i + 1} ok`),
  );
  expect(Number(tailCursor)).toBe(Buffer.byteLength(`${lines.join("\n")}\n`));

  // Multi-chunk (>64 KiB) file with multibyte UTF-8 characters.
  const bigFile = join(root, "big.log");
  const pad = "ü".repeat(600); // 1200 bytes per line -> 120 lines > 144 KiB
  const bigLines = Array.from(
    { length: 120 },
    (_, i) => `2026-12-05T15:00:00.${String(i).padStart(3, "0")}Z #${i} ${pad}`,
  );
  await writeFile(bigFile, `${bigLines.join("\n")}\n`, "utf8");

  const p1 = await readRunnerLog(bigFile, { lines: 70 });
  expect(p1.entries).toHaveLength(70);
  expect(p1.hasMore).toBe(true);
  expect(p1.entries[0]?.text.startsWith("#50 ")).toBe(true);
  expect(p1.entries.at(-1)?.text.startsWith("#119 ")).toBe(true);

  const p2 = await readRunnerLog(bigFile, { lines: 70, before: p1.nextBefore });
  expect(p2.entries).toHaveLength(50);
  expect(p2.hasMore).toBe(false);
  expect(p2.nextBefore).toBeNull();
  expect(p2.entries[0]?.text.startsWith("#0 ")).toBe(true);
  expect(p2.entries.at(-1)?.text.startsWith("#49 ")).toBe(true);
});

test("followRunnerLog streams appended lines, handles rotation, propagates errors, and stops on abort", async () => {
  const file = join(root, LOG);
  await writeFile(file, "2026-12-05T14:00:00.000Z initial\n", "utf8");
  const initial = await readRunnerLog(file);

  const received: LogEntry[] = [];
  const ac = new AbortController();
  const done = followRunnerLog(
    file,
    { after: initial.tailCursor, ansi: false },
    (entry) => received.push(entry),
    ac.signal,
  );

  await Bun.sleep(40);
  await appendFile(
    file,
    "2026-12-05T14:00:01.000Z \x1b[33mWARN:\x1b[0m second\n",
    "utf8",
  );
  await appendFile(file, "2026-12-05T14:00:02.000Z third\n", "utf8");

  const waitFor = async (count: number) => {
    const deadline = Date.now() + 3000;
    while (received.length < count && Date.now() < deadline) {
      await Bun.sleep(25);
    }
  };

  await waitFor(2);
  expect(received.map((e) => [e.level, e.text])).toEqual([
    ["warn", "WARN: second"],
    ["info", "third"],
  ]);

  // Simulate log rotation via atomic rename of a smaller file.
  const rotated = join(root, `${LOG}.new`);
  await writeFile(rotated, "2026-12-05T14:00:03.000Z after-rotate\n", "utf8");
  await rename(rotated, file);
  await waitFor(3);
  expect(received[2]?.text).toBe("after-rotate");

  ac.abort();
  await done;

  // Appends after abort emit nothing.
  await appendFile(file, "2026-12-05T14:00:04.000Z ignored\n", "utf8");
  await Bun.sleep(80);
  expect(received).toHaveLength(3);

  // An error thrown by onEntry rejects followRunnerLog cleanly (no unhandled rejection).
  const errAc = new AbortController();
  const errPromise = followRunnerLog(
    file,
    { after: null },
    () => {
      throw new Error("sink closed");
    },
    errAc.signal,
  );
  await Bun.sleep(40);
  await appendFile(file, "2026-12-05T14:00:05.000Z trigger-error\n", "utf8");
  await expect(errPromise).rejects.toThrow("sink closed");

  // Unfinished last line without trailing LF sets tailCursor to its start so
  // follow re-emits the complete line once finished instead of a bare fragment.
  const partialFile = join(root, "partial.log");
  await writeFile(partialFile, "2026-12-05T14:00:00.000Z hel", "utf8");
  const partial = await readRunnerLog(partialFile);
  expect(partial.entries.map((e) => e.text)).toEqual(["hel"]);
  expect(partial.tailCursor).toBe("0");
  const completed: LogEntry[] = [];
  const pAc = new AbortController();
  const pDone = followRunnerLog(
    partialFile,
    { after: partial.tailCursor },
    (entry) => {
      completed.push(entry);
      pAc.abort();
    },
    pAc.signal,
  );
  await Bun.sleep(40);
  await appendFile(partialFile, "lo\n", "utf8");
  await pDone;
  expect(completed).toEqual([
    {
      ts: Date.parse("2026-12-05T14:00:00.000Z"),
      level: "info",
      source: "runner",
      text: "hello",
    },
  ]);

  // Permission error (EACCES) rejects followRunnerLog instead of polling silently.
  if (process.getuid?.() !== 0) {
    const locked = join(root, "locked");
    await mkdir(locked);
    await writeFile(join(locked, LOG), "2026-12-05T14:00:00.000Z ok\n");
    await chmod(locked, 0o000);
    try {
      await expect(
        followRunnerLog(
          join(locked, LOG),
          {},
          () => {},
          new AbortController().signal,
        ),
      ).rejects.toThrow();
    } finally {
      await chmod(locked, 0o700);
    }
  }
});

test("readMergedRunnerLog handles interleaving, out-of-order timestamps, and appends without loss or duplicates", async () => {
  const id = "a1";
  const dir = join(root, "state", "sessions", session, "agents", id);
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, LOG),
    [
      "2026-12-05T14:00:01.000Z runner-1",
      "2026-12-05T14:00:03.000Z runner-3",
      "2026-12-05T14:00:05.000Z runner-5",
      "",
    ].join("\n"),
    "utf8",
  );

  const journalDataFile = join(root, "journal-data.json");
  let testEnv = env;
  if (LAUNCHD) {
    await writeFile(
      runnerJobLog(session, id, env),
      [
        "2026-12-05T14:00:02.000Z unit-2",
        "2026-12-05T14:00:04.000Z error: unit-4 failed",
        "",
      ].join("\n"),
      "utf8",
    );
  } else {
    const uName = unitName(session, id);
    await writeFile(
      journalDataFile,
      JSON.stringify([
        {
          __CURSOR: "c-2",
          __REALTIME_TIMESTAMP: String(
            Date.parse("2026-12-05T14:00:02.000Z") * 1000,
          ),
          PRIORITY: "6",
          _TRANSPORT: "journal",
          USER_UNIT: uName,
          MESSAGE: "unit-2",
        },
        {
          __CURSOR: "c-4",
          __REALTIME_TIMESTAMP: String(
            Date.parse("2026-12-05T14:00:04.000Z") * 1000,
          ),
          PRIORITY: "6",
          _TRANSPORT: "stdout",
          _SYSTEMD_USER_UNIT: uName,
          MESSAGE: Array.from(new TextEncoder().encode("fatal: unit-4 failed")),
        },
      ]),
    );
    const bin = await installFakeBin(
      "journalctl",
      `#!${process.execPath}
import { readFileSync } from "node:fs";
const args = process.argv.slice(2);
const entries = JSON.parse(readFileSync(${JSON.stringify(journalDataFile)}, "utf8"));
if (args.includes("-f")) {
  if (process.env.FAKE_JOURNAL_FAIL) {
    console.error("journal stream broken");
    process.exit(1);
  }
  console.log(JSON.stringify({
    __CURSOR: "c-6",
    __REALTIME_TIMESTAMP: String(Date.parse("2026-12-05T14:00:06.000Z") * 1000),
    PRIORITY: "4",
    _TRANSPORT: "journal",
    MESSAGE: "unit-live-warn",
  }));
  await new Promise(() => {});
}
const reverse = args.includes("-r");
const afterArg = args.find((a) => a.startsWith("--after-cursor="));
const atArg = args.find((a) => a.startsWith("--cursor="));
const nIdx = args.indexOf("-n");
const limit = nIdx >= 0 ? Number(args[nIdx + 1]) : entries.length;
const units = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] === "-u" && args[i + 1]) units.push(args[i + 1]);
}
let list = entries.slice();
if (units.length > 0) {
  list = list.filter(
    (e) =>
      (!e.USER_UNIT && !e._SYSTEMD_USER_UNIT) ||
      units.includes(e.USER_UNIT) ||
      units.includes(e._SYSTEMD_USER_UNIT),
  );
}
if (reverse) {
  list.reverse();
  if (afterArg) {
    const cursor = afterArg.slice("--after-cursor=".length);
    const idx = list.findIndex((e) => e.__CURSOR === cursor);
    list = idx >= 0 ? list.slice(idx + 1) : [];
  } else if (atArg) {
    const cursor = atArg.slice("--cursor=".length);
    const idx = list.findIndex((e) => e.__CURSOR === cursor);
    list = idx >= 0 ? list.slice(idx) : [];
  }
  list = list.slice(0, limit);
} else {
  list = list.slice(-limit);
}
for (const item of list) console.log(JSON.stringify(item));
`,
    );
    testEnv = { ...env, PATH: bin };
  }

  // Unit journal read & error count (including PRIORITY=6 stdout crash).
  const unitChunk = await readUnitJournal(session, id, testEnv);
  expect(unitChunk.entries.map((e) => [e.source, e.level])).toEqual([
    ["unit", "info"],
    ["unit", "error"],
  ]);
  expect(await countUnitErrors(session, id, testEnv)).toBe(1);
  expect(await countUnitErrorsBatch(session, [id, "other"], testEnv)).toEqual({
    [id]: 1,
  });

  // Raw journal cursors are rejected.
  await expect(
    readUnitJournal(session, id, testEnv, { before: "s=abc;i=1" }),
  ).rejects.toThrow("invalid log cursor");

  // Service log read (same journalctl on Linux).
  if (!LAUNCHD) {
    const svc = await readServiceLog(unitName(session, id), testEnv);
    expect(svc.entries.map((e) => e.source)).toEqual(["journal", "journal"]);
  }

  // Merged chronological pagination: 2 lines per page across 5 total entries -> 2, 2, 1.
  const page1 = await readMergedRunnerLog(session, id, testEnv, { lines: 2 });
  expect(page1.entries).toHaveLength(2);
  expect(page1.entries[1]?.text).toBe("runner-5");
  expect(page1.hasMore).toBe(true);
  expect(page1.nextBefore).toMatch(/^m_[A-Za-z0-9_-]+$/);

  const page2 = await readMergedRunnerLog(session, id, testEnv, {
    lines: 2,
    before: page1.nextBefore,
  });
  expect(page2.entries.map((e) => `${e.source}:${e.text}`)).toEqual([
    "unit:unit-2",
    "runner:runner-3",
  ]);
  expect(page2.hasMore).toBe(true);

  const page3 = await readMergedRunnerLog(session, id, testEnv, {
    lines: 2,
    before: page2.nextBefore,
  });
  expect(page3.entries.map((e) => `${e.source}:${e.text}`)).toEqual([
    "runner:runner-1",
  ]);
  expect(page3.hasMore).toBe(false);
  expect(page3.nextBefore).toBeNull();

  // Regression 1: out-of-order timestamps in runner.log (A@03 then B@01) + unit C@02.
  const oooId = "ooo-1";
  const oooDir = join(root, "state", "sessions", session, "agents", oooId);
  await mkdir(oooDir, { recursive: true });
  await writeFile(
    join(oooDir, LOG),
    [
      "2026-12-05T14:00:03.000Z A-at-03",
      "2026-12-05T14:00:01.000Z B-at-01",
      "",
    ].join("\n"),
    "utf8",
  );
  if (LAUNCHD) {
    await writeFile(
      runnerJobLog(session, oooId, env),
      "2026-12-05T14:00:02.000Z C-at-02\n",
      "utf8",
    );
  } else {
    await writeFile(
      journalDataFile,
      JSON.stringify([
        {
          __CURSOR: "c-ooo",
          __REALTIME_TIMESTAMP: String(
            Date.parse("2026-12-05T14:00:02.000Z") * 1000,
          ),
          PRIORITY: "6",
          _TRANSPORT: "journal",
          MESSAGE: "C-at-02",
        },
      ]),
    );
  }
  const ooo1 = await readMergedRunnerLog(session, oooId, testEnv, { lines: 2 });
  expect(ooo1.hasMore).toBe(true);
  const ooo2 = await readMergedRunnerLog(session, oooId, testEnv, {
    lines: 2,
    before: ooo1.nextBefore,
  });
  expect(ooo2.hasMore).toBe(false);
  const allOoo = [...ooo2.entries, ...ooo1.entries].map((e) => e.text).sort();
  expect(allOoo).toEqual(["A-at-03", "B-at-01", "C-at-02"]);

  // Regression 2: source contributing 0 lines on page 1 stays bounded when new
  // lines are appended before page 2.
  const boundId = "bound-1";
  const boundDir = join(root, "state", "sessions", session, "agents", boundId);
  await mkdir(boundDir, { recursive: true });
  await writeFile(
    join(boundDir, LOG),
    ["2026-12-05T14:00:10.000Z R1", "2026-12-05T14:00:11.000Z R2", ""].join(
      "\n",
    ),
    "utf8",
  );
  if (LAUNCHD) {
    await writeFile(
      runnerJobLog(session, boundId, env),
      "2026-12-05T14:00:05.000Z U1-old\n",
      "utf8",
    );
  } else {
    await writeFile(
      journalDataFile,
      JSON.stringify([
        {
          __CURSOR: "c-u1",
          __REALTIME_TIMESTAMP: String(
            Date.parse("2026-12-05T14:00:05.000Z") * 1000,
          ),
          PRIORITY: "6",
          _TRANSPORT: "journal",
          MESSAGE: "U1-old",
        },
      ]),
    );
  }
  const b1 = await readMergedRunnerLog(session, boundId, testEnv, { lines: 2 });
  expect(b1.entries.map((e) => e.text)).toEqual(["R1", "R2"]);
  expect(b1.hasMore).toBe(true);
  // Append a newer unit line after page 1.
  if (LAUNCHD) {
    await appendFile(
      runnerJobLog(session, boundId, env),
      "2026-12-05T14:00:15.000Z U2-future\n",
      "utf8",
    );
  } else {
    await writeFile(
      journalDataFile,
      JSON.stringify([
        {
          __CURSOR: "c-u1",
          __REALTIME_TIMESTAMP: String(
            Date.parse("2026-12-05T14:00:05.000Z") * 1000,
          ),
          PRIORITY: "6",
          _TRANSPORT: "journal",
          MESSAGE: "U1-old",
        },
        {
          __CURSOR: "c-u2",
          __REALTIME_TIMESTAMP: String(
            Date.parse("2026-12-05T14:00:15.000Z") * 1000,
          ),
          PRIORITY: "6",
          _TRANSPORT: "journal",
          MESSAGE: "U2-future",
        },
      ]),
    );
  }
  const b2 = await readMergedRunnerLog(session, boundId, testEnv, {
    lines: 2,
    before: b1.nextBefore,
  });
  expect(b2.entries.map((e) => e.text)).toEqual(["U1-old"]);
  expect(b2.hasMore).toBe(false);

  // Regression 3: unfinished last line in runner.log is NOT lost when unit
  // takes the only slot on page 1.
  const unfId = "unf-1";
  const unfDir = join(root, "state", "sessions", session, "agents", unfId);
  await mkdir(unfDir, { recursive: true });
  await writeFile(join(unfDir, LOG), "2026-12-05T14:00:01.000Z hel", "utf8");
  if (LAUNCHD) {
    await writeFile(
      runnerJobLog(session, unfId, env),
      "2026-12-05T14:00:05.000Z U-newer\n",
      "utf8",
    );
  } else {
    await writeFile(
      journalDataFile,
      JSON.stringify([
        {
          __CURSOR: "c-unf",
          __REALTIME_TIMESTAMP: String(
            Date.parse("2026-12-05T14:00:05.000Z") * 1000,
          ),
          PRIORITY: "6",
          _TRANSPORT: "journal",
          MESSAGE: "U-newer",
        },
      ]),
    );
  }
  const u1 = await readMergedRunnerLog(session, unfId, testEnv, { lines: 1 });
  expect(u1.entries.map((e) => e.text)).toEqual(["U-newer"]);
  expect(u1.hasMore).toBe(true);
  const u2 = await readMergedRunnerLog(session, unfId, testEnv, {
    lines: 1,
    before: u1.nextBefore,
  });
  expect(u2.entries.map((e) => e.text)).toEqual(["hel"]);
  expect(u2.hasMore).toBe(false);

  // followMergedRunnerLog rejects non-m_ cursors.
  await expect(
    followMergedRunnerLog(
      session,
      id,
      testEnv,
      { after: "123" },
      () => {},
      new AbortController().signal,
    ),
  ).rejects.toThrow("invalid merged log cursor");

  // followMergedRunnerLog still follows runner.log when journalctl is unavailable.
  if (!LAUNCHD) {
    const noJournalLive: LogEntry[] = [];
    const njAc = new AbortController();
    const njDone = followMergedRunnerLog(
      session,
      id,
      env,
      {},
      (entry) => {
        noJournalLive.push(entry);
        njAc.abort();
      },
      njAc.signal,
    );
    await Bun.sleep(40);
    await appendFile(
      join(dir, LOG),
      "2026-12-05T14:00:09.000Z runner-only-live\n",
      "utf8",
    );
    await njDone;
    expect(noJournalLive.map((e) => [e.source, e.text])).toEqual([
      ["runner", "runner-only-live"],
    ]);
  }

  // Live follow unit journal kills subprocess on abort and throws on non-zero exit (Linux).
  if (!LAUNCHD) {
    const live: LogEntry[] = [];
    const ac = new AbortController();
    await followUnitJournal(
      session,
      id,
      testEnv,
      {},
      (entry) => {
        live.push(entry);
        ac.abort();
      },
      ac.signal,
    );
    expect(live).toHaveLength(1);
    expect(live[0]?.level).toBe("warn");
    expect(live[0]?.text).toBe("unit-live-warn");

    await expect(
      followUnitJournal(
        session,
        id,
        { ...testEnv, FAKE_JOURNAL_FAIL: "1" },
        {},
        () => {},
        new AbortController().signal,
      ),
    ).rejects.toThrow("journal stream broken");
  }
});

test("probeProcessMetrics reads current process and skips missing PIDs", async () => {
  const metrics = await probeProcessMetrics([process.pid, 999_999_999]);
  const self = metrics[process.pid];
  expect(self).toBeDefined();
  expect(typeof self?.cpuPct).toBe("number");
  expect(self?.rssBytes).toBeGreaterThan(0);
  expect(metrics[999_999_999]).toBeUndefined();
  expect(await probeProcessMetrics([])).toEqual({});
});

test("probeMachineStatus inspects temp state dir and finds old open runners without runtime dir", async () => {
  // Set live pointers in temp state dir.
  const code = join(root, "state", "code");
  await mkdir(code, { recursive: true });
  await symlink("aaaa1111", join(code, "current"));
  await symlink("bbbb2222", join(code, "last-good"));

  // Create a 3-day-old idle open runner (using process.pid) and a 10-day-old closed runner.
  const agentsDir = join(root, "state", "sessions", session, "agents");
  const openDir = join(agentsDir, "open-old");
  const closedDir = join(agentsDir, "closed-old");
  await mkdir(openDir, { recursive: true });
  await mkdir(closedDir, { recursive: true });

  await writeFile(
    join(openDir, RECORD),
    JSON.stringify(fakeRecord("open-old")),
  );
  const threeDaysAgo = Math.floor(
    (Date.now() - 3 * 24 * 60 * 60 * 1000) / 1000,
  );
  await utimes(join(openDir, RECORD), threeDaysAgo, threeDaysAgo);

  const oldTime = Date.now() - 10 * 24 * 60 * 60 * 1000;
  await writeFile(
    join(closedDir, RECORD),
    JSON.stringify(
      fakeRecord("closed-old", {
        activity: "closed",
        closed: {
          at: oldTime,
          by: "request",
          reason: "done",
          turn: false,
          call: null,
        },
      }),
    ),
  );
  const oldSec = Math.floor(oldTime / 1000);
  await utimes(join(closedDir, RECORD), oldSec, oldSec);

  // Without XDG_RUNTIME_DIR or AMA_RUNTIME_DIR, the 3-day-old open runner is still found.
  const probe = await probeMachineStatus(session, {
    AMA_STATE_DIR: join(root, "state"),
    PATH: process.platform === "linux" ? "" : (process.env.PATH ?? ""),
  });
  expect(probe.platform).toBe(process.platform);
  expect(probe.load).toHaveLength(3);
  expect(probe.diskFreeBytes).toBeGreaterThan(0);
  expect(probe.diskTotalBytes).toBeGreaterThan(0);
  expect(probe.liveCurrent).toBe("aaaa1111");
  expect(probe.liveLastGood).toBe("bbbb2222");
  expect(probe.service).toBeNull();
  expect(probe.processes[process.pid]?.rssBytes).toBeGreaterThan(0);
  expect(probe.runnerUnitErrors).toEqual({});
});

test("findServiceChildPid resolves launchd-serve wrapper to bun serve child and ignores agent watch", () => {
  const psOutput = [
    "86589     1 /nix/store/bash/bin/bash /nix/store/ama/libexec/all-my-agents/.launchd-serve-wrapped /nix/store/ama/bin/ama serve --session=airy",
    "86592 86589 /nix/store/bun/bin/bun /Users/sample/.local/state/all-my-agents/code/abc/src/main.ts serve --session=airy",
    "86594 86592 /nix/store/bun/bin/bun /Users/sample/.local/state/all-my-agents/code/abc/src/main.ts agent watch --session airy",
    "90000     1 /nix/store/bun/bin/bun /Users/sample/.local/state/all-my-agents/code/abc/src/main.ts agent watch --session other",
  ].join("\n");
  expect(findServiceChildPid(psOutput, 86589)).toBe(86592);
  // Falls back to rootPid when no matching child exists.
  expect(findServiceChildPid(psOutput, 99999)).toBe(99999);
});

test("countServiceLogErrors scopes to current run on running services and last run when stopped", () => {
  const startedAt = Date.parse("2026-12-05T21:54:02.000Z");
  const entries: LogEntry[] = [
    {
      ts: null,
      level: "error",
      source: "journal",
      text: "old error before upgrade",
    },
    {
      ts: startedAt - 60_000,
      level: "error",
      source: "journal",
      text: "error from previous run",
    },
    {
      ts: startedAt,
      level: "info",
      source: "journal",
      text: "ama: http://127.0.0.1:4781/ (airy, storm)",
    },
    {
      ts: startedAt + 5_000,
      level: "warn",
      source: "journal",
      text: "ama: warning only",
    },
    {
      ts: startedAt + 10_000,
      level: "error",
      source: "journal",
      text: "ama: real server error",
    },
  ];
  expect(countServiceLogErrors(entries, { running: true, startedAt })).toBe(1);
  // When running and no errors occurred after the startup line: 0.
  expect(
    countServiceLogErrors(entries.slice(0, 4), { running: true, startedAt }),
  ).toBe(0);
  // When stopped, counts errors from the last run after the startup line.
  expect(
    countServiceLogErrors(entries, { running: false, startedAt: null }),
  ).toBe(1);
});

test("systemd-coredump renders readable warn text and unit errors scope to current boot and latest invocation with timestamps", async () => {
  if (LAUNCHD) return;
  const id = "coredump-runner";
  const uName = unitName(session, id);
  const oldErrTs = Date.parse("2026-12-04T10:00:00.000Z");
  const coredumpTs = Date.parse("2026-12-05T14:00:01.000Z");
  const newErrTs = Date.parse("2026-12-05T14:05:00.000Z");
  const journalFile = join(root, "coredump-journal.json");
  await writeFile(
    journalFile,
    JSON.stringify([
      // Entry from a previous boot (should be excluded by -b).
      {
        __CURSOR: "b0",
        __REALTIME_TIMESTAMP: String(oldErrTs * 1000),
        _BOOT_ID: "boot-old",
        PRIORITY: "3",
        _TRANSPORT: "journal",
        USER_UNIT: uName,
        USER_INVOCATION_ID: "inv-0",
        MESSAGE: "old boot failure",
      },
      // Entry from an earlier invocation in the current boot (should be excluded once restarted).
      {
        __CURSOR: "b1-inv1",
        __REALTIME_TIMESTAMP: String((coredumpTs - 60_000) * 1000),
        _BOOT_ID: "boot-now",
        PRIORITY: "3",
        _TRANSPORT: "stdout",
        _SYSTEMD_USER_UNIT: uName,
        _SYSTEMD_INVOCATION_ID: "inv-1",
        MESSAGE: "previous invocation crash",
      },
      // Restart into inv-2.
      {
        __CURSOR: "b1-inv2-start",
        __REALTIME_TIMESTAMP: String((coredumpTs - 10_000) * 1000),
        _BOOT_ID: "boot-now",
        PRIORITY: "6",
        _TRANSPORT: "journal",
        SYSLOG_IDENTIFIER: "systemd",
        USER_UNIT: uName,
        USER_INVOCATION_ID: "inv-2",
        MESSAGE: `Started ${uName}.`,
      },
      // Child test binary coredump inside the cgroup: MESSAGE is null, PRIORITY is 2.
      {
        __CURSOR: "b1-cd",
        __REALTIME_TIMESTAMP: String(coredumpTs * 1000),
        _BOOT_ID: "boot-now",
        PRIORITY: "2",
        _TRANSPORT: "journal",
        SYSLOG_IDENTIFIER: "systemd-coredump",
        COREDUMP_COMM: "hyper_video_app",
        COREDUMP_PID: "2298004",
        COREDUMP_SIGNAL_NAME: "SIGABRT",
        COREDUMP_USER_UNIT: uName,
        _SYSTEMD_INVOCATION_ID: "coredump-svc-inv",
        MESSAGE: null,
      },
      // Genuine runner error in inv-2.
      {
        __CURSOR: "b1-inv2-err",
        __REALTIME_TIMESTAMP: String(newErrTs * 1000),
        _BOOT_ID: "boot-now",
        PRIORITY: "6",
        _TRANSPORT: "stdout",
        _SYSTEMD_USER_UNIT: uName,
        _SYSTEMD_INVOCATION_ID: "inv-2",
        MESSAGE: "fatal: runner failed",
      },
    ]),
  );

  const bin = await installFakeBin(
    "journalctl",
    `#!${process.execPath}
import { readFileSync } from "node:fs";
const args = process.argv.slice(2);
const entries = JSON.parse(readFileSync(${JSON.stringify(journalFile)}, "utf8"));
let list = entries.slice();
if (args.includes("-b")) {
  list = list.filter((e) => e._BOOT_ID === "boot-now");
}
for (const item of list) console.log(JSON.stringify(item));
`,
  );
  const testEnv: Env = { ...env, PATH: bin };

  // Unit journal read renders the coredump as readable WARN text (never blank ERROR).
  const chunk = await readUnitJournal(session, id, testEnv);
  const cd = chunk.entries.find((e) => e.ts === coredumpTs);
  expect(cd).toEqual({
    ts: coredumpTs,
    level: "warn",
    source: "unit",
    text: "Process 2298004 (hyper_video_app) dumped core (SIGABRT)",
  });

  // Only the genuine inv-2 error in the current boot is counted (not old boot, not inv-1, not coredump).
  expect(await countUnitErrors(session, id, testEnv)).toBe(1);

  // probeMachineStatus captures runnerUnitErrorAt for the newest counted error.
  const dir = join(root, "state", "sessions", session, "agents", id);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, RECORD), JSON.stringify(fakeRecord(id)));
  const probe = await probeMachineStatus(session, testEnv, {
    runnerIds: [id],
    skipServiceErrors: true,
  });
  expect(probe.runnerUnitErrors).toEqual({ [id]: 1 });
  expect(probe.runnerUnitErrorAt).toEqual({ [id]: newErrTs });
  expect(probe.serviceErrors).toBeUndefined();
});
