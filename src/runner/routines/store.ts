// ama's record of a routine, in the session's state folder next to agents/
// (ROUTINES.org, "The repo and a routine's folder"): routines/<name>/ holds
//
// - routine.json: the record (RoutineRecord), written whole
// - seen: the seen-list (P4), one event ID per line
// - inbox.jsonl: pushed events that wait for the next tick (P22), and
//   inbox.taken.jsonl: those that a tick took and has not yet put through
//   the gate
// - events.jsonl: each new event with what the gate made of it
// - checks.jsonl: one line per check
// - runs/<n>.json: one file per run, written whole, and runs/<n>/outbox/
// - changes/<id>.json: one file per script change (P18, P25), written whole
// - log.jsonl: the log book's entries
// - copy/<key>/: the copy of the scripts of the last commit (P27), and
//   state/: the scripts' own notes, which the copy links as ./state
// - move.json: the mark of a rename or a removal that is not done (moves.ts)
//
// A removed routine's record lies aside in routines/.removed/<name>.<time>/.
//
// Several short processes write here: the tick, a run's commands, and
// Robert's. Each takes the routine's lock first (withLock), and writes a
// file whole or adds a line. The inbox has a short lock of its own, so a
// pushed event never waits for a whole tick.

import { existsSync } from "node:fs";
import {
  appendFile,
  mkdir,
  open,
  readdir,
  readFile,
  rm,
  stat,
} from "node:fs/promises";
import { basename, join } from "node:path";
import {
  type CheckLine,
  type EventLine,
  type LogEntry,
  type RoutineEvent,
  type RoutineRecord,
  type RoutineRun,
  routineNameError,
  type ScriptChange,
  wasNamed,
} from "../../view/routines.ts";
import { checkName, type Env, sessionsDir } from "../paths.ts";
import { writeWhole } from "../record.ts";

export const RECORD = "routine.json";
export const SEEN = "seen";
export const INBOX = "inbox.jsonl";
export const TAKEN = "inbox.taken.jsonl";
const INBOX_LOCK = "inbox.lock";
export const EVENTS = "events.jsonl";
export const CHECKS = "checks.jsonl";
export const LOG = "log.jsonl";
/** What the routine's model calls used (usage.ts). */
export const USAGE = "usage.jsonl";
export const RUNS = "runs";
export const CHANGES = "changes";

/** The files of the record that "o" on the pages offers, in its order. */
const OFFERED = [LOG, EVENTS, CHECKS, USAGE, RECORD, RUNS];

/**
 * The files and folders of a routine that exist, for "o" on the pages:
 * the top level of its folder, the repo's sandbox file, and its record's
 * folder with the files of OFFERED in it. A folder's path ends with "/".
 * It walks into no subfolder, so the list stays small.
 */
export async function routineFiles(
  folder: string,
  sandbox: string,
  state: string,
): Promise<string[]> {
  const top = async (dir: string) => {
    try {
      const entries = await readdir(dir, { withFileTypes: true });
      return new Map(entries.map((e) => [e.name, e.isDirectory()]));
    } catch {
      return new Map<string, boolean>();
    }
  };
  const path = (dir: string, name: string, isDir: boolean) =>
    `${join(dir, name)}${isDir ? "/" : ""}`;
  const own = await top(folder);
  const record = await top(state);
  return [
    ...[...own].map(([name, isDir]) => path(folder, name, isDir)),
    ...(existsSync(sandbox) ? [sandbox] : []),
    ...(existsSync(state) ? [`${state}/`] : []),
    ...OFFERED.flatMap((name) => {
      const isDir = record.get(name);
      return isDir === undefined ? [] : [path(state, name, isDir)];
    }),
  ];
}

/** The folder of a routine's record in the session. */
export function routineStateDir(
  session: string,
  name: string,
  env: Env,
): string {
  checkName("session name", session);
  const error = routineNameError(name);
  if (error) throw new Error(error);
  return join(sessionsDir(env), session, "routines", name);
}

/** The folder of all routines' records in the session. */
export function routinesStateDir(session: string, env: Env): string {
  checkName("session name", session);
  return join(sessionsDir(env), session, "routines");
}

/**
 * Runs `work` while it holds the routine's lock. A flock child holds the
 * lock and lives until its stdin closes, so the kernel frees the lock also
 * when this process dies (as src/live/apply.ts's lock).
 */
export async function withLock<T>(
  dir: string,
  work: () => Promise<T>,
  lock = "lock",
): Promise<T> {
  await mkdir(dir, { recursive: true });
  const file = join(dir, lock);
  await appendFile(file, "");
  const before = (await stat(file)).ino;
  const holder = Bun.spawn(
    ["flock", file, "sh", "-c", "echo locked; exec cat"],
    { stdin: "pipe", stdout: "pipe", stderr: "inherit" },
  );
  try {
    const { value } = await holder.stdout.getReader().read();
    if (!value) throw new Error(`flock could not take the lock of ${dir}`);
    // A rename or a removal of the routine moved the folder with its lock
    // while this waited: what this would do belongs to no routine now.
    if ((await stat(file).catch(() => null))?.ino !== before)
      throw new Error(
        `${dir} moved while this waited for its lock: run it again`,
      );
    return await work();
  } finally {
    holder.stdin.end();
  }
}

/**
 * The folder in the session's routines/ where the records of removed
 * routines lie, each as <name>.<time of removal>. A routine's name holds
 * no ".", so neither the folder nor one in it is any routine's record.
 */
export const REMOVED = ".removed";

/** The lock files that withLock leaves in a record's folder. */
const LOCKS = ["lock", INBOX_LOCK];

/**
 * Whether the folder holds no record: it is missing, or holds only the
 * files of locks, such as a process that waited for the lock of a routine
 * that a rename or a removal moved meanwhile leaves.
 */
export async function noRecord(dir: string): Promise<boolean> {
  const names = await readdir(dir).catch(() => []);
  return names.every((n) => LOCKS.includes(n));
}

/**
 * When another routine last gave the name `name` up, by its removal or its
 * rename, or null when none had it: a new routine's record starts its
 * name's window there (RoutineRecord.namedSince), so that the older
 * routine's lines under the name stay that one's.
 */
export async function nameFreedAt(
  session: string,
  name: string,
  env: Env,
): Promise<number | null> {
  const top = routinesStateDir(session, env);
  const aside = (await readdir(join(top, REMOVED)).catch(() => [])).map((n) =>
    join(REMOVED, n),
  );
  const times: number[] = [];
  for (const entry of [...(await listRecords(session, env)), ...aside]) {
    const removed = basename(entry).startsWith(`${name}.`)
      ? Number(basename(entry).slice(name.length + 1))
      : NaN;
    if (Number.isSafeInteger(removed)) times.push(removed);
    const record = await readRoutineRecord(join(top, entry)).catch(() => null);
    for (const f of record?.formerNames ?? [])
      if (f.name === name) times.push(f.until);
  }
  return times.length ? Math.max(...times) : null;
}

/**
 * The record folder of the routine that had the name `name` at the time
 * `at`, also under a former name (wasNamed), or null when no routine of
 * the session had it then, such as a removed one.
 */
export async function recordDirOf(
  session: string,
  name: string,
  at: number,
  env: Env,
): Promise<string | null> {
  for (const own of await listRecords(session, env)) {
    const dir = routineStateDir(session, own, env);
    const record = await readRoutineRecord(dir).catch(() => null);
    if (record && wasNamed({ ...record, name: own }, name, at)) return dir;
  }
  return null;
}

/** The names of the session's routines that have a record. */
export async function listRecords(
  session: string,
  env: Env,
): Promise<string[]> {
  try {
    const names = await readdir(routinesStateDir(session, env));
    return names.filter((n) =>
      existsSync(join(routinesStateDir(session, env), n, RECORD)),
    );
  } catch {
    return [];
  }
}

export async function readRoutineRecord(
  dir: string,
): Promise<RoutineRecord | null> {
  return readJson<RoutineRecord>(join(dir, RECORD));
}

export async function writeRoutineRecord(
  dir: string,
  record: RoutineRecord,
): Promise<void> {
  await mkdir(dir, { recursive: true });
  await writeWhole(join(dir, RECORD), record);
}

export async function readRun(
  dir: string,
  n: number,
): Promise<RoutineRun | null> {
  return readJson<RoutineRun>(join(dir, RUNS, `${n}.json`));
}

export async function writeRun(dir: string, run: RoutineRun): Promise<void> {
  await mkdir(join(dir, RUNS), { recursive: true });
  await writeWhole(join(dir, RUNS, `${run.n}.json`), run);
}

/** The newest `limit` runs, oldest first. */
export async function readRuns(
  dir: string,
  limit: number,
): Promise<RoutineRun[]> {
  let names: string[] = [];
  try {
    names = await readdir(join(dir, RUNS));
  } catch {
    return [];
  }
  const numbers = names
    .map((n) => /^(\d+)\.json$/.exec(n)?.[1])
    .filter((n): n is string => n !== undefined)
    .map(Number)
    .sort((a, b) => a - b)
    .slice(-limit);
  const runs = await Promise.all(numbers.map((n) => readRun(dir, n)));
  return runs.filter((r): r is RoutineRun => r !== null);
}

/** Adds one JSON line per value to the file. */
export async function addLines(
  dir: string,
  file: string,
  values: unknown[],
): Promise<void> {
  if (values.length === 0) return;
  await mkdir(dir, { recursive: true });
  await appendText(
    join(dir, file),
    values.map((v) => `${JSON.stringify(v)}\n`).join(""),
  );
}

/**
 * Adds lines to a file. A line that a crash cut short gets its end first,
 * so that the next line does not join it.
 */
async function appendText(file: string, text: string): Promise<void> {
  let cut = false;
  try {
    const handle = await open(file, "r");
    try {
      const { size } = await handle.stat();
      const last = Buffer.alloc(1);
      if (size > 0) await handle.read(last, 0, 1, size - 1);
      cut = size > 0 && last[0] !== 0x0a;
    } finally {
      await handle.close();
    }
  } catch {
    // No file yet.
  }
  await appendFile(file, cut ? `\n${text}` : text);
}

/**
 * The JSON lines of the file, the newest `limit` of them, oldest first. A
 * line that a crash cut short is skipped.
 */
export async function readLines<T>(
  dir: string,
  file: string,
  limit = Infinity,
): Promise<T[]> {
  let text = "";
  try {
    text = await readFile(join(dir, file), "utf8");
  } catch {
    return [];
  }
  // From the end, so that only the lines returned are parsed: events.jsonl
  // holds whole mails, and grows for good.
  const values: T[] = [];
  const lines = text.split("\n");
  for (let i = lines.length - 1; i >= 0 && values.length < limit; i--) {
    const line = lines[i];
    if (!line) continue;
    try {
      values.push(JSON.parse(line));
    } catch {
      // A line that a crash cut short.
    }
  }
  return values.reverse();
}

/** Puts pushed events into the inbox, under the inbox's own lock. */
export function addInbox(dir: string, lines: EventLine[]): Promise<void> {
  return withLock(dir, () => addLines(dir, INBOX, lines), INBOX_LOCK);
}

/**
 * Takes the inbox's events: they move to inbox.taken.jsonl under the
 * inbox's lock, and stay there until the tick, which holds the routine's
 * lock, has put them through the gate and calls dropTaken. Returns them
 * with any that a cut tick left there.
 */
export async function takeInbox(dir: string): Promise<EventLine[]> {
  await withLock(
    dir,
    async () => {
      const text = await readFile(join(dir, INBOX), "utf8").catch(() => "");
      if (!text) return;
      await appendText(join(dir, TAKEN), text);
      await rm(join(dir, INBOX), { force: true });
    },
    INBOX_LOCK,
  );
  return readLines<EventLine>(dir, TAKEN);
}

export async function dropTaken(dir: string): Promise<void> {
  await rm(join(dir, TAKEN), { force: true });
}

/** Writes a script change, whole, as changes/<id>.json. */
export async function writeChange(
  dir: string,
  change: ScriptChange,
): Promise<void> {
  await mkdir(join(dir, CHANGES), { recursive: true });
  await writeWhole(join(dir, CHANGES, `${change.id}.json`), change);
}

/**
 * The routine's script changes, oldest first: all of them, or with `others`
 * those that wait for Robert and the newest `others` of the rest, as a
 * list for the pages moves few diffs.
 */
export async function readChanges(
  dir: string,
  others = Number.POSITIVE_INFINITY,
): Promise<ScriptChange[]> {
  const names = await readdir(join(dir, CHANGES)).catch(() => []);
  const changes = (
    await Promise.all(
      names
        .filter((n) => n.endsWith(".json"))
        .map(async (n) => {
          const change = await readJson<ScriptChange>(join(dir, CHANGES, n));
          // writeChange writes a change by its ID: one whose ID names
          // another file, such as from a moved routine's bundle, is none.
          return change && `${change.id}.json` === n ? change : null;
        }),
    )
  )
    .filter((c): c is ScriptChange => c !== null)
    .sort((a, b) => a.at - b.at);
  const newest = changes.filter((c) => c.state !== "asks").slice(-others);
  return changes.filter((c) => c.state === "asks" || newest.includes(c));
}

export const addLog = (dir: string, entries: LogEntry[]) =>
  addLines(dir, LOG, entries);
export const addCheck = (dir: string, check: CheckLine) =>
  addLines(dir, CHECKS, [check]);
export const addEvents = (dir: string, events: RoutineEvent[]) =>
  addLines(dir, EVENTS, events);

/** The seen-list (P4). */
export async function readSeen(dir: string): Promise<Set<string>> {
  let text = "";
  try {
    text = await readFile(join(dir, SEEN), "utf8");
  } catch {
    return new Set();
  }
  return new Set(text.split("\n").filter(Boolean));
}

// lessismore: the seen-list and events.jsonl grow for good, by one line per
// new event. Revisit when a routine's files pass a few MB.
export async function addSeen(dir: string, ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  await mkdir(dir, { recursive: true });
  // An ID is one line: the trigger script's IDs hold no line breaks (gate.ts).
  await appendText(join(dir, SEEN), ids.map((id) => `${id}\n`).join(""));
}

async function readJson<T>(file: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(file, "utf8")) as T;
  } catch (err) {
    if ((err as { code?: string }).code === "ENOENT") return null;
    throw new Error(`${file}: ${(err as Error).message}`);
  }
}

/**
 * Ends the process at the named point of the tick when AMA_TICK_CRASH names
 * it, so that the crash check (test/routines.ts) cuts the tick at each step.
 */
export function crashPoint(env: Env, point: string): void {
  if (env.AMA_TICK_CRASH === point) process.exit(137);
}
