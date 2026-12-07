// A routine's move to another machine (`ama routine move NAME --to
// MACHINE`). One machine at most runs the routine at any time. Only the
// dashboard reaches both machines, so it drives the move with three
// machine commands (src/server/routines.ts, moveRoutine):
//
// 1. `move-out NAME --to TARGET` on the source refuses as a removal does,
//    counts the newest run, writes the mark "out" (moves.ts), which holds
//    the routine, stops its listener, and prints the bundle.
// 2. `move-in NAME --from SOURCE` on the target takes the bundle on stdin,
//    checks it, and checks that this machine can run the routine, with one
//    run of its watch script on a throwaway copy. Then it writes the mark
//    "in", fetches the history, commits the folder with its SANDBOX.yaml
//    entry, writes the record and the journal's lines, and removes the mark.
// 3. `move-out NAME --to TARGET --done` on the source ends as a removal
//    does, with TARGET in the record that lies aside. When the target
//    refuses, `move-out --undo` drops the mark instead, and the routine runs
//    on the source again.
//
// Each step looks first whether it is done, so the same move again
// finishes one that a crash cut.

import { existsSync } from "node:fs";
import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { readConfig } from "../../server/config.ts";
import { errorMessage } from "../../shared/errors.ts";
import {
  DEFAULT_SANDBOX,
  type RoutineRecord,
  type RoutineSettings,
  type SandboxEntry,
} from "../../view/routines.ts";
import { configFile, type Env, sessionPaths } from "../paths.ts";
import { withRoutineProfile } from "../profiles.ts";
import { writeWhole } from "../record.ts";
import { stopListener } from "../units.ts";
import { failureText, runCheck } from "./check.ts";
import {
  atHead,
  ensureRepo,
  parseSandbox,
  readRoutineAtHead,
  SANDBOX_FILE,
  sandboxEntryText,
  scriptCopy,
  WATCH,
  withAddedEntry,
} from "./files.ts";
import { commitApart, git, withRepo } from "./git.ts";
import { testHarnessRefusal } from "./limits.ts";
import { addJournal, isJournalLine, journalOf } from "./messages.ts";
import {
  finish,
  inHead,
  listRemoved,
  logOnce,
  MOVE,
  markText,
  pendingMoves,
  readMove,
  refuseMissing,
  refuseMove,
  refuseMoving,
} from "./moves.ts";
import { ACTIONS } from "./once.ts";
import { harnessRefusal, runStart, secretCache } from "./sandbox.ts";
import {
  CHANGES,
  CHECKS,
  EVENTS,
  INBOX,
  LOG,
  noRecord,
  RECORD,
  RUNS,
  readRoutineRecord,
  readRun,
  routineStateDir,
  SEEN,
  TAKEN,
  USAGE,
  withLock,
  writeRoutineRecord,
} from "./store.ts";
import { type Machine, routineContext } from "./tick.ts";
import { countRun, machineSnapshot } from "./usage.ts";
import { SECRET_FILE } from "./webhook.ts";

/**
 * The most characters of a bundle's JSON. Robert's routines' records with
 * their repo's history held under 1 MB on 2026-12-07.
 */
export const MOST_BUNDLE = 32 * 1024 * 1024;

/** What the source prints for the target: the routine as it stands. */
export interface Bundle {
  name: string;
  /** The time of the source's mark, which names the move. */
  at: number;
  /** The source repo's last commit, whose tree holds the routine's folder. */
  head: string;
  /** The source repo's history up to `head`, as a git bundle in base64. */
  history: string;
  /** The routine's own lines of the source's SANDBOX.yaml, or null for none. */
  sandbox: string | null;
  /** ama's record of the routine: each file's path in the record's folder, and its bytes in base64. */
  record: Record<string, string>;
  /** The routine's lines of the source's journal of messages (journalOf). */
  journal: unknown[];
}

/**
 * The files of ama's record that a move takes, at the top of its folder
 * and in its folders. Not the copies of the scripts, the locks, the mark,
 * the tick's problems, or the listener's log and unit, which are the
 * machine's.
 */
const RECORD_FILES = [
  RECORD,
  SEEN,
  INBOX,
  TAKEN,
  EVENTS,
  CHECKS,
  LOG,
  USAGE,
  ACTIONS,
  // The webhook's path stays, so only its machine's address changes.
  SECRET_FILE,
];
const RECORD_FOLDERS = [RUNS, CHANGES, "state"];

/** Why `path` is no file of a record that a move takes (RECORD_FILES), or null. */
export function recordPathError(path: string): string | null {
  const parts = path.split("/");
  const plain = parts.every(
    (p) => p !== "" && p !== "." && p !== ".." && !p.includes("\0"),
  );
  const [top = ""] = parts;
  const ok =
    plain &&
    (parts.length === 1
      ? RECORD_FILES.includes(top)
      : RECORD_FOLDERS.includes(top));
  return ok ? null : `${JSON.stringify(path)} is no file of a routine's record`;
}

// ---------------------------------------------------------------------------
// The source

/**
 * Starts the move of `name` to the machine `to`, or takes up one that is
 * not done, and returns the bundle as JSON; or null when the move is done
 * already. Throws a plain text for each refusal: a run cannot be cut, and
 * nothing may be lost, as for a removal (refuseMove).
 */
export async function moveOut(
  m: Machine,
  name: string,
  to: string,
): Promise<string | null> {
  const dir = routineStateDir(m.session, name, m.env);
  const own = (await pendingMoves(m.session, m.env)).find(
    (p) => p.move.kind === "out" && p.move.name === name && p.move.to === to,
  );
  if (own?.move.kind === "out" && own.move.done) {
    await moveOutDone(m, name, to);
    return null;
  }
  if (!own) {
    if (await movedTo(m, name, to)) return null;
    await refuseMoving(m.session, m.env, name);
    await refuseMissing(m, name);
  }
  return withLock(dir, () =>
    withRepo(m.repo, async () => {
      let mark = await readMove(dir);
      const began = !mark;
      if (!mark) {
        await refuseMove(m, name, null, "move");
        // So the target needs none of this machine's agents to price it.
        const record = await readRoutineRecord(dir);
        const newest =
          record && record.runs > 0 ? await readRun(dir, record.runs) : null;
        if (newest)
          await countRun(
            routineContext(m, name),
            newest,
            await machineSnapshot(m.session, m.env),
          );
        mark = { kind: "out", name, to, at: Date.now() };
        await writeWhole(join(dir, MOVE), mark);
      } else if (mark.kind !== "out" || mark.to !== to || mark.done)
        throw new Error(markText(mark));
      await stopListener(m.session, name, dir, m.env);
      const bundle = await makeBundle(m, name, dir, mark.at);
      if (bundle.length > MOST_BUNDLE) {
        if (began) await rm(join(dir, MOVE), { force: true });
        throw new Error(
          `${name} with its record and its repo's history takes ${megabytes(bundle.length)}, more than a move takes (${megabytes(MOST_BUNDLE)})`,
        );
      }
      return bundle;
    }),
  );
}

/**
 * Ends the move on the source once the target has the routine: one commit
 * deletes its folder and its SANDBOX.yaml entry, and its record goes aside
 * with the target's name in it (moves.ts, finish). A move that is done
 * already is fine.
 */
export async function moveOutDone(
  m: Machine,
  name: string,
  to: string,
): Promise<{ commit: string | null; record: string }> {
  const own = (await pendingMoves(m.session, m.env)).find(
    (p) => p.move.kind === "out" && p.move.name === name && p.move.to === to,
  );
  if (!own) {
    const gone = await movedTo(m, name, to);
    if (gone)
      return { commit: gone.record?.removed?.commit ?? null, record: gone.dir };
    throw new Error(`${name} is not moving to ${to}`);
  }
  return withLock(own.dir, () =>
    withRepo(m.repo, async () => {
      const mark = await readMove(own.dir);
      if (mark?.kind !== "out" || mark.to !== to)
        throw new Error(mark ? markText(mark) : `${name} moved meanwhile`);
      const done = { ...mark, done: true };
      if (!mark.done) await writeWhole(join(own.dir, MOVE), done);
      const { commit, record } = await finish(m, own.dir, done);
      return { commit, record };
    }),
  );
}

/**
 * Keeps the routine on the source: drops the mark of a move to `to` that
 * the target does not have, and the next tick runs the routine and starts
 * its listener again. `why` goes into the log book.
 */
export async function moveOutUndo(
  m: Machine,
  name: string,
  to: string,
  why: string | null,
): Promise<void> {
  const dir = routineStateDir(m.session, name, m.env);
  await withLock(dir, async () => {
    const mark = await readMove(dir);
    if (!mark) return;
    if (mark.kind !== "out" || mark.to !== to || mark.done)
      throw new Error(markText(mark));
    await logOnce(dir, {
      at: Date.now(),
      routine: name,
      kind: "you",
      action: "move",
      text: `Stays here: the move to ${to} did not happen${why ? `: ${why}` : ""}.`,
    });
    await rm(join(dir, MOVE), { force: true });
  });
}

/** The record that a finished move of `name` to `to` left aside, or null. */
async function movedTo(m: Machine, name: string, to: string) {
  if (existsSync(join(m.repo, name))) return null;
  const gone = (await listRemoved(m.session, m.env)).findLast(
    (r) => r.name === name,
  );
  return gone?.record?.removed?.to === to ? gone : null;
}

/** The bundle of the routine `name` as JSON, whose move's mark has the time `at`. */
async function makeBundle(
  m: Machine,
  name: string,
  dir: string,
  at: number,
): Promise<string> {
  const head = (await git(m.repo, ["rev-parse", "HEAD"], m.env)).trim();
  const temporary = await mkdtemp(join(tmpdir(), "ama-move-"));
  let history: string;
  try {
    const file = join(temporary, "history.bundle");
    await git(m.repo, ["bundle", "create", file, "HEAD"], m.env);
    history = (await readFile(file)).toString("base64");
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
  const sandbox = await atHead(m.repo, SANDBOX_FILE, m.env);
  const record: Record<string, string> = {};
  for (const path of await recordFiles(dir))
    record[path] = (await readFile(join(dir, path))).toString("base64");
  const named = { ...(await readRoutineRecord(dir)), name };
  const bundle: Bundle = {
    name,
    at,
    head,
    history,
    sandbox: sandbox === null ? null : sandboxEntryText(sandbox, name),
    record,
    journal: await journalOf(m.session, m.env, named),
  };
  return JSON.stringify(bundle);
}

/**
 * The paths of the record's files that a move takes, from its folder.
 * lessismore: a link in state/ stays behind, as do files that are no
 * regular files. Revisit when a routine's script keeps a link there.
 */
async function recordFiles(dir: string): Promise<string[]> {
  const files: string[] = [];
  const walk = async (path: string): Promise<void> => {
    const stat = await lstat(join(dir, path)).catch(() => null);
    if (stat?.isFile()) files.push(path);
    else if (stat?.isDirectory())
      for (const entry of (await readdir(join(dir, path))).sort())
        await walk(`${path}/${entry}`);
  };
  for (const name of RECORD_FILES) {
    const stat = await lstat(join(dir, name)).catch(() => null);
    if (stat?.isFile()) files.push(name);
  }
  for (const name of RECORD_FOLDERS) await walk(name);
  return files;
}

// ---------------------------------------------------------------------------
// The target

/** What move-in did: took the routine, or found it taken by an earlier call. */
export type MovedIn = { commit: string | null; already: boolean };

/** A move-in that began to write: the same move finishes it (exit code 3). */
export class CutMove extends Error {}

/**
 * Takes the routine of `bundle` from the machine `from`, or finishes such
 * a move that a crash cut. Throws a plain text for each refusal before it
 * writes anything, and CutMove for a failure after.
 */
export async function moveIn(
  m: Machine,
  from: string,
  bundle: Bundle,
  seams: { check: typeof runCheck } = { check: runCheck },
): Promise<MovedIn> {
  const { name } = bundle;
  const dir = routineStateDir(m.session, name, m.env);
  return withLock(dir, async () => {
    const mark = await readMove(dir);
    const ours =
      mark?.kind === "in" && mark.from === from && mark.at === bundle.at;
    if (mark && !ours) throw new Error(markText(mark));
    if (!mark) {
      // The mark goes before the ref and comes off last.
      if (await hasRef(m, bundle)) return { commit: null, already: true };
      await refuseTaken(m, bundle);
      await withHistory(bundle, m.env, (history) =>
        checkHere(m, bundle, history, seams),
      );
      await writeWhole(join(dir, MOVE), {
        kind: "in",
        name,
        from,
        at: bundle.at,
      });
    }
    try {
      return { commit: await takeIn(m, from, bundle, dir), already: false };
    } catch (err) {
      throw new CutMove(errorMessage(err));
    }
  });
}

/**
 * Reads a bundle from its text, which comes from outside: throws a plain
 * text for each thing that is wrong. `name` is the routine that the
 * command names.
 */
export function readBundle(text: string, name: string): Bundle {
  if (text.length > MOST_BUNDLE)
    throw new Error(`the bundle is larger than ${megabytes(MOST_BUNDLE)}`);
  let data: Record<string, unknown>;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error("the bundle is no JSON");
  }
  const base64 = (v: unknown) =>
    typeof v === "string" && /^[A-Za-z0-9+/]*={0,2}$/.test(v);
  if (typeof data !== "object" || data === null || Array.isArray(data))
    throw new Error("the bundle is no JSON object");
  if (data.name !== name)
    throw new Error(
      `the bundle holds ${JSON.stringify(data.name)}, not ${name}`,
    );
  if (!Number.isSafeInteger(data.at) || (data.at as number) <= 0)
    throw new Error("the bundle's time is no time");
  if (typeof data.head !== "string" || !/^[0-9a-f]{40,64}$/.test(data.head))
    throw new Error("the bundle's head is no commit");
  if (!base64(data.history) || !data.history)
    throw new Error("the bundle's history is no base64");
  if (data.sandbox !== null) {
    if (typeof data.sandbox !== "string")
      throw new Error("the bundle's sandbox entry is no text");
    const keys = Object.keys(parseSandbox(data.sandbox));
    if (keys.join() !== name)
      throw new Error(`the bundle's sandbox entry is not ${name}'s alone`);
  }
  const record = data.record as Record<string, unknown> | null;
  if (typeof record !== "object" || record === null || Array.isArray(record))
    throw new Error("the bundle's record is no object");
  for (const [path, bytes] of Object.entries(record)) {
    const bad = recordPathError(path);
    if (bad) throw new Error(bad);
    if (!base64(bytes)) throw new Error(`${path} is no base64`);
  }
  if (record[RECORD] !== undefined) {
    let own: Partial<RoutineRecord> | null = null;
    try {
      own = JSON.parse(decode(record[RECORD] as string));
    } catch {}
    if (own?.name !== name || own.openRun !== null)
      throw new Error(
        `the bundle's ${RECORD} is no record of ${name} without an open run`,
      );
  }
  if (!Array.isArray(data.journal) || !data.journal.every(isJournalLine))
    throw new Error("the bundle's journal is no list of a journal's lines");
  return data as unknown as Bundle;
}

const decode = (base64: string) => Buffer.from(base64, "base64").toString();

const megabytes = (n: number) => `${(n / 1024 / 1024).toFixed(1)} MB`;

/** The ref that keeps the moved history in the target's repo, also after a later move. */
const movedRef = (b: Bundle) => `refs/ama-moves/${b.name}/${b.at}`;

/** Whether the repo has the ref of the bundle's move, which only a move-in writes. */
async function hasRef(m: Machine, b: Bundle): Promise<boolean> {
  if (!existsSync(join(m.repo, ".git"))) return false;
  return git(m.repo, ["rev-parse", "--verify", "--quiet", movedRef(b)], m.env)
    .then(() => true)
    .catch(() => false);
}

/**
 * Refuses a name that this machine has taken: a folder of its repo, a
 * record, an entry of SANDBOX.yaml, a move's mark, or an agent of a run
 * that the routine's next runs would start.
 */
async function refuseTaken(m: Machine, b: Bundle): Promise<void> {
  const { name } = b;
  await refuseMoving(m.session, m.env, name);
  if (
    existsSync(join(m.repo, name)) ||
    (await inHead(m, name).catch(() => false))
  )
    throw new Error(`this machine's repo has a routine ${name}`);
  const state = routineStateDir(m.session, name, m.env);
  // The lock of this command made the folder.
  if (!(await noRecord(state)))
    throw new Error(
      `ama keeps the record of an old routine ${name} here in ${state}: remove it first`,
    );
  const sandbox = existsSync(join(m.repo, ".git"))
    ? await atHead(m.repo, SANDBOX_FILE, m.env)
    : null;
  if (sandbox !== null && Object.hasOwn(parseSandbox(sandbox), name))
    throw new Error(`this machine's ${SANDBOX_FILE} has an entry ${name}`);
  const runs = movedRecord(b)?.runs ?? 0;
  const taken = (
    await readdir(sessionPaths(m.session, m.env).agents).catch(() => [])
  ).filter((id) => {
    const n = new RegExp(`^${name}-r(\\d+)$`).exec(id)?.[1];
    return n !== undefined && Number(n) > runs;
  });
  if (taken.length > 0)
    throw new Error(
      `the agents ${taken.join(", ")} exist here, whose IDs the routine's next runs would take: forget them first with ama agent forget`,
    );
}

/** The routine's record in the bundle, or null for a routine that is off. */
function movedRecord(b: Bundle): RoutineRecord | null {
  const text = b.record[RECORD];
  return text === undefined ? null : JSON.parse(decode(text));
}

/** Runs `work` with the bundle's history in a bare repo of its own, whose HEAD is the bundle's head. */
async function withHistory<T>(
  b: Bundle,
  env: Env,
  work: (repo: string) => Promise<T>,
): Promise<T> {
  const temporary = await mkdtemp(join(tmpdir(), "ama-move-"));
  try {
    const repo = join(temporary, "repo.git");
    await mkdir(repo);
    await git(
      repo,
      ["init", "--quiet", "--bare", "--initial-branch=moved"],
      env,
    );
    await fetchHistory(repo, b, "refs/heads/moved", temporary, env);
    return await work(repo);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

/**
 * Fetches the bundle's history into `repo` under `ref`, with git's checks
 * of each object, and checks that it ends at the bundle's head.
 */
async function fetchHistory(
  repo: string,
  b: Bundle,
  ref: string,
  temporary: string,
  env: Env,
): Promise<void> {
  const file = join(temporary, "history.bundle");
  await writeFile(file, Buffer.from(b.history, "base64"));
  await git(
    repo,
    ["-c", "fetch.fsckObjects=true", "fetch", "--quiet", file, `+HEAD:${ref}`],
    env,
  );
  const got = (await git(repo, ["rev-parse", ref], env)).trim();
  if (got !== b.head)
    throw new Error(`the bundle's history ends at ${got}, not at ${b.head}`);
}

/**
 * Refuses the move when this machine cannot run the routine: every reason
 * of the machine's for which its tick would hold or fail the routine
 * (machineRefusals), and its watch script, which runs once as the tick
 * runs it, on a throwaway copy of the folder and of state/, so no cursor
 * there moves and no event is lost. A failed check names the end of the
 * script's stderr. `history` is a bare repo whose HEAD is the bundle's.
 *
 * lessismore: the script runs in this command's environment, which the
 * dashboard's call gives, as `ama routine rehearse` runs it, not in the
 * timer unit's. Revisit when a move passes its check and the tick's check
 * then fails.
 */
async function checkHere(
  m: Machine,
  b: Bundle,
  history: string,
  seams: { check: typeof runCheck },
): Promise<void> {
  const { name } = b;
  const read = await readRoutineAtHead(history, name, m.env);
  // A file that does not parse breaks the routine on either machine.
  if (!read.settings) return;
  const entry =
    b.sandbox === null
      ? DEFAULT_SANDBOX
      : (parseSandbox(b.sandbox)[name] ?? DEFAULT_SANDBOX);
  const reasons = await machineRefusals(m, name, read.settings, entry);
  if (reasons.length > 0)
    throw new Error(`this machine cannot run ${name}: ${reasons.join("; ")}`);
  const work = dirname(history);
  // As the tick runs it: from a copy of the scripts, whose ./state links to
  // the record's state/, with the routine's folder in AMA_ROUTINE_FOLDER.
  const record = join(work, "record");
  for (const [path, bytes] of Object.entries(b.record))
    if (path.startsWith("state/")) {
      await mkdir(dirname(join(record, path)), { recursive: true });
      await writeFile(join(record, path), Buffer.from(bytes, "base64"));
    }
  const copy = await scriptCopy(history, name, record, m.env);
  if (!copy || read.settings.every === null || !existsSync(join(copy, WATCH)))
    return;
  const folder = join(work, "folder");
  await mkdir(folder);
  const tarball = join(work, "folder.tar");
  await git(
    history,
    ["archive", "--format=tar", "-o", tarball, `HEAD:${name}`],
    m.env,
  );
  const tar = Bun.spawnSync(["tar", "-x", "-f", tarball, "-C", folder], {
    stderr: "pipe",
  });
  if (tar.exitCode !== 0)
    throw new Error(`tar: ${tar.stderr.toString().trim()}`);
  const result = await seams.check(join(copy, WATCH), copy, {
    ...m.env,
    AMA_ROUTINE_FOLDER: folder,
  });
  if (!result.ok)
    throw new Error(
      `${name}'s watch script fails on this machine: ${failureText(result)}`,
    );
}

/**
 * Why this machine's tick would hold or fail the routine, for reasons of
 * the machine's, or an empty list: its config, the profile of the runs and
 * its program, the sandbox that the profile's harness and this machine can
 * give, the machine's share and its quota snapshot (limits.ts), and its
 * bot for messages (messages.ts).
 */
export async function machineRefusals(
  m: Machine,
  name: string,
  settings: RoutineSettings,
  entry: SandboxEntry,
): Promise<string[]> {
  const file = configFile(m.env);
  let config: ReturnType<typeof readConfig>;
  try {
    config = readConfig(file);
  } catch (err) {
    return [`${file}: ${errorMessage(err)}`];
  }
  const reasons: string[] = [];
  const profile = withRoutineProfile(config.profiles)[settings.run.profile];
  if (!profile) reasons.push(`no profile ${settings.run.profile} for its runs`);
  else {
    if (!Bun.which(profile.command, { PATH: m.env.PATH ?? "" }))
      reasons.push(
        `the program ${profile.command} of the profile ${settings.run.profile} is not installed`,
      );
    const refused = harnessRefusal(entry, profile.harness);
    if (refused) reasons.push(refused);
    try {
      runStart(
        {
          folder: join(m.repo, name),
          entries: [],
          outbox: join(routineStateDir(m.session, name, m.env), "outbox"),
          agentDir: sessionPaths(m.session, m.env).agents,
          home: m.env.HOME ?? "",
          secretCache: secretCache(m.env),
        },
        entry,
        settings,
        false,
        profile.harness,
      );
    } catch (err) {
      reasons.push(errorMessage(err));
    }
  }
  const testRefusal = testHarnessRefusal(m.session, m.env, settings);
  if (testRefusal) reasons.push(testRefusal);
  if (config.routines.share <= 0)
    reasons.push("the machine's share for routines is 0%");
  if (!(await machineSnapshot(m.session, m.env)))
    reasons.push(
      "no quota snapshot yet: no dashboard sent this machine its prices and rates",
    );
  const { tokenFile, chat } = config.routines.telegram;
  const token = tokenFile?.replace(/^~(?=\/)/, m.env.HOME ?? "");
  if (!token || chat === null || !existsSync(token))
    reasons.push(
      "no way to send a message: config.yaml names no Telegram bot whose token file exists",
    );
  return reasons;
}

/**
 * Takes the routine in, each step again, as the mark "in" stands: the
 * history under a ref of its own, one commit of the folder and the
 * SANDBOX.yaml entry, the record, the journal's lines, and the log book's
 * line. Removes the mark last, and returns the commit.
 */
async function takeIn(
  m: Machine,
  from: string,
  b: Bundle,
  dir: string,
): Promise<string | null> {
  const { name } = b;
  // Before the repo's lock, whose folder is in .git.
  await ensureRepo(m.repo, m.env);
  const commit = await withRepo(m.repo, async () => {
    const temporary = await mkdtemp(join(tmpdir(), "ama-move-"));
    try {
      await fetchHistory(m.repo, b, movedRef(b), temporary, m.env);
    } finally {
      await rm(temporary, { recursive: true, force: true });
    }
    const before = await atHead(m.repo, SANDBOX_FILE, m.env);
    const sandbox =
      b.sandbox !== null && !Object.hasOwn(parseSandbox(before ?? ""), name)
        ? withAddedEntry(before ?? "", name, b.sandbox)
        : null;
    const commit = (await inHead(m, name))
      ? null
      : await commitApart(
          m.repo,
          [name, SANDBOX_FILE],
          `Move the routine ${name} in from ${from}`,
          m.env,
          async (own) => {
            await git(
              m.repo,
              ["read-tree", `--prefix=${name}/`, `${b.head}:${name}`],
              m.env,
              own,
            );
            if (sandbox === null) return;
            const blob = await git(
              m.repo,
              ["hash-object", "-w", "--stdin"],
              m.env,
              { input: sandbox },
            );
            await git(
              m.repo,
              [
                "update-index",
                "--add",
                "--cacheinfo",
                `100644,${blob.trim()},${SANDBOX_FILE}`,
              ],
              m.env,
              own,
            );
          },
        );
    await git(m.repo, ["checkout", "HEAD", "--", name], m.env);
    // Robert's changes of the working file that he did not commit stay,
    // and one that does not parse stays as he left it.
    const file = join(m.repo, SANDBOX_FILE);
    const working = await Bun.file(file)
      .text()
      .catch(() => null);
    if (b.sandbox !== null)
      try {
        if (!Object.hasOwn(parseSandbox(working ?? ""), name))
          await Bun.write(file, withAddedEntry(working ?? "", name, b.sandbox));
      } catch {}
    return (
      commit ??
      ((
        await git(m.repo, ["log", "-1", "--format=%h", "--", name], m.env)
      ).trim() ||
        null)
    );
  });
  for (const [path, bytes] of Object.entries(b.record)) {
    if (path === RECORD) continue;
    await mkdir(dirname(join(dir, path)), { recursive: true });
    await writeFile(join(dir, path), Buffer.from(bytes, "base64"));
  }
  const record = movedRecord(b);
  if (record) {
    record.formerNames = [
      ...(record.formerNames ?? []),
      {
        name,
        runs: record.runs,
        since: record.namedSince,
        until: b.at,
        machine: from,
      },
    ];
    record.namedSince = b.at;
    // "Talk to it" starts a keeper here; the old one stays on its machine.
    record.keeper = null;
    record.keeperTold = null;
    await writeRoutineRecord(dir, record);
  }
  await addJournal(m.session, m.env, b.journal);
  await logOnce(dir, {
    at: Date.now(),
    routine: name,
    kind: "you",
    action: "move",
    text: `Moved in from ${from}${commit ? ` in ${commit}` : ""}.`,
  });
  await rm(join(dir, MOVE), { force: true });
  return commit;
}
