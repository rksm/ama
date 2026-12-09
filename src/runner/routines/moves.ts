// A routine's rename and removal (`ama routine rename OLD NEW`, `ama routine
// remove NAME`). Each is one commit in the machine's repo, of the routine's
// folder and its entry in SANDBOX.yaml, and one move of ama's record of the
// routine: to the new name, or aside into routines/.removed/<name>.<time>,
// so that the name is free again. A renamed record keeps its former names
// (RoutineRecord.formerNames), since the agents of its past runs and its
// old keeper keep their IDs; a removed one keeps the time of its removal.
//
// The order, under the routine's lock and the repo's lock, after every
// refusal and before anything changes:
//
// 1. stop the routine's listener, by its unit's exact name
// 2. write the mark (MOVE) into the record's folder
// 3. rename: move the record's folder to the new name, and drop its copies
//    of the scripts, whose link to state/ names the old folder
// 4. commit the folder's move or deletion with the SANDBOX.yaml entry, then
//    move or delete the working folder, and fix the working SANDBOX.yaml
// 5. write the record and the log book's line
// 6. remove: move the record's folder aside
// 7. remove the mark
//
// Each step looks first whether it is done, so a second call, or the next
// tick (finishMove), finishes a move that a crash cut. While the mark
// stands, the tick and the pages see one routine, or none for a removal
// (hiddenByMoves), never a new one beside a broken one.
//
// A move to another machine (machine-move.ts) has a mark on each side: the
// source holds the routine under its mark "out" until the target has it,
// and the target under its mark "in" until its record is whole. The tick
// leaves both alone. Once the target has it, the source's mark is done, and
// the source ends as a removal does, with the target's name in the record
// that lies aside.

import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rename, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import {
  keeperId,
  type LogEntry,
  type RoutineRecord,
  runAgentId,
} from "../../view/routines.ts";
import { type Env, sessionPaths } from "../paths.ts";
import { writeWhole } from "../record.ts";
import { shownRecord, stopListener } from "../units.ts";
import {
  atHead,
  parseSandbox,
  SANDBOX_FILE,
  withSandboxEntry,
} from "./files.ts";
import { commitApart, git, withRepo } from "./git.ts";
import {
  addLog,
  LOG,
  noRecord,
  REMOVED,
  readLines,
  readRoutineRecord,
  routineStateDir,
  routinesStateDir,
  withLock,
  writeRoutineRecord,
} from "./store.ts";

/** The file of a move's mark in the record's folder: written first, removed last. */
export const MOVE = "move.json";

/** A move that a mark names. */
export type Move =
  | { kind: "rename"; from: string; to: string }
  | { kind: "remove"; name: string; at: number }
  /** The source of a move to the machine `to`; done once `to` has the routine. */
  | { kind: "out"; name: string; to: string; at: number; done?: boolean }
  /** The target of a move from the machine `from`, while its record is not whole. */
  | { kind: "in"; name: string; from: string; at: number };

/** A machine's session and its repo of routines (tick.ts, Machine). */
interface Machine {
  session: string;
  repo: string;
  env: Env;
}

/** What a move did, for the command's output. */
export interface Moved {
  /** The commit of the folder's move or deletion, or null when an earlier call made it. */
  commit: string | null;
  /** The record's folder now. */
  record: string;
  /** The IDs of the routine's runs from before the move. */
  runs: string[];
  /** Its keeper of the old name, when that agent exists. */
  keeper: string | null;
}

/**
 * Renames the routine `from` to `to`, or finishes such a rename that a
 * crash cut. Throws a plain text for each refusal, before anything changes.
 */
export async function renameRoutine(
  m: Machine,
  from: string,
  to: string,
): Promise<Moved> {
  if (from === to) throw new Error(`${from} has that name already`);
  const plan: Move = { kind: "rename", from, to };
  // After step 3 the record, its lock, and the mark are under the new name.
  const cut = (await pendingMoves(m.session, m.env)).find(
    (p) => p.move.kind === "rename" && p.move.from === from,
  );
  if (cut && !sameMove(cut.move, plan)) throw new Error(markText(cut.move));
  const dir = cut?.dir ?? routineStateDir(m.session, from, m.env);
  if (!cut) {
    await refuseMoving(m.session, m.env, from);
    await refuseMoving(m.session, m.env, to);
    // Before the lock, whose file would make a folder under the name.
    await refuseMissing(m, from);
  }
  return withLock(dir, () =>
    withRepo(m.repo, async () => {
      const mark = await readMove(dir);
      if (!mark) {
        await refuseMove(m, from, to);
        await refuseTaken(m, to);
        await begin(m, from, plan);
      } else if (!sameMove(mark, plan)) throw new Error(markText(mark));
      return finish(m, dir, plan);
    }),
  );
}

/**
 * Removes the routine `name`: its folder in one commit, and its record
 * aside. Finishes a removal that a crash cut while the record was still
 * under the name; one whose record lies aside, the tick ends (finishMove).
 */
export async function removeRoutine(m: Machine, name: string): Promise<Moved> {
  const cut = (await pendingMoves(m.session, m.env)).find(
    (p) =>
      (p.move.kind === "remove" && basename(p.dir) === name) ||
      (p.move.kind === "rename" && [p.move.from, p.move.to].includes(name)),
  );
  if (cut?.move.kind === "rename") throw new Error(markText(cut.move));
  const dir = cut?.dir ?? routineStateDir(m.session, name, m.env);
  // A routine whose folder Robert deleted by hand keeps its record, which
  // the removal moves aside.
  if (!cut && (await noRecord(dir))) await refuseMissing(m, name);
  return withLock(dir, () =>
    withRepo(m.repo, async () => {
      let mark = await readMove(dir);
      if (!mark) {
        await refuseMove(m, name, null);
        mark = { kind: "remove", name, at: Date.now() };
        await begin(m, name, mark);
      } else if (mark.kind !== "remove") throw new Error(markText(mark));
      return finish(m, dir, mark);
    }),
  );
}

/**
 * The moves whose mark still stands: in a routine's record folder, or in
 * one that lies aside, with the folder that holds each.
 */
export async function pendingMoves(
  session: string,
  env: Env,
): Promise<{ dir: string; move: Move }[]> {
  const top = routinesStateDir(session, env);
  const dirs = [
    ...(await readdir(top).catch(() => [])).map((n) => join(top, n)),
    ...(await readdir(join(top, REMOVED)).catch(() => [])).map((n) =>
      join(top, REMOVED, n),
    ),
  ];
  const found: { dir: string; move: Move }[] = [];
  for (const dir of dirs) {
    const move = await readMove(dir).catch(() => null);
    if (move) found.push({ dir, move });
  }
  return found;
}

/**
 * Refuses a name that a move names while its mark stands: either name of a
 * rename, and a removed routine's while its record is still under it. A
 * command on such a name would act on half a move, such as a commit that
 * brings the folder back beside its new name.
 */
export async function refuseMoving(
  session: string,
  env: Env,
  name: string,
): Promise<void> {
  for (const { dir, move } of await pendingMoves(session, env)) {
    const names =
      move.kind === "rename"
        ? [move.from, move.to]
        : basename(dir) === move.name
          ? [move.name]
          : [];
    if (names.includes(name)) throw new Error(markText(move));
  }
}

/**
 * The names that the tick and the pages leave out while a move's mark
 * stands: a rename's other name, and a removed routine's.
 */
export function hiddenByMoves(
  pending: { dir: string; move: Move }[],
): Set<string> {
  const hidden = new Set<string>();
  for (const { dir, move } of pending) {
    if (move.kind === "rename")
      hidden.add(basename(dir) === move.to ? move.from : move.to);
    // A record that lies aside lacks only the end of its mark. A move to
    // another machine shows, held, until the target has it.
    else if (move.kind === "remove" || (move.kind === "out" && move.done)) {
      if (basename(dir) === move.name) hidden.add(move.name);
    }
  }
  return hidden;
}

/** Finishes the move whose mark lies in `dir`, as the tick does at its start. */
export async function finishMove(m: Machine, dir: string): Promise<void> {
  await withLock(dir, async () => {
    const mark = await readMove(dir);
    // A call of the command finished it meanwhile. A move to another
    // machine waits for the dashboard, which reaches both machines.
    if (!mark || mark.kind === "in" || (mark.kind === "out" && !mark.done))
      return;
    await withRepo(m.repo, () => finish(m, dir, mark));
  });
}

/**
 * The removed routines whose records lie aside, oldest first: each with
 * its folder, its name, when Robert removed it, and its record, which a
 * routine that was never on lacks.
 */
export async function listRemoved(
  session: string,
  env: Env,
): Promise<
  { dir: string; name: string; at: number; record: RoutineRecord | null }[]
> {
  const top = join(routinesStateDir(session, env), REMOVED);
  const found = [];
  for (const entry of await readdir(top).catch(() => [])) {
    const parts = /^(.+)\.(\d+)$/.exec(entry);
    if (!parts?.[1] || !parts[2]) continue;
    const dir = join(top, entry);
    const record = await readRoutineRecord(dir).catch(() => null);
    found.push({ dir, name: parts[1], at: Number(parts[2]), record });
  }
  return found.sort((a, b) => a.at - b.at);
}

/** What a move's mark says to whoever meets it. */
export function markText(move: Move): string {
  switch (move.kind) {
    case "rename":
      return `the rename of ${move.from} to ${move.to} is not done: ama routine rename ${move.from} ${move.to}, or the next tick, finishes it`;
    case "remove":
      return `the removal of ${move.name} is not done: ama routine remove ${move.name}, or the next tick, finishes it`;
    case "out":
      return move.done
        ? `${move.name} moved to ${move.to}, and is not gone here yet: ama routine move-out ${move.name} --to ${move.to} --done, or the next tick, finishes it`
        : `${move.name} is held, moving to ${move.to}: ama routine move ${move.name} --to ${move.to} finishes the move`;
    case "in":
      return `${move.name} is held, moving in from ${move.from}: ama routine move ${move.name} --to this machine, run again on ${move.from}'s routine, finishes the move`;
  }
}

export async function readMove(dir: string): Promise<Move | null> {
  const text = await readFile(join(dir, MOVE), "utf8").catch(() => null);
  return text === null ? null : (JSON.parse(text) as Move);
}

const sameMove = (a: Move | null, b: Move) =>
  a?.kind === "rename" &&
  b.kind === "rename" &&
  a.from === b.from &&
  a.to === b.to;

/** Refuses a name without a folder in the repo. */
export async function refuseMissing(m: Machine, name: string): Promise<void> {
  if (!existsSync(join(m.repo, name)))
    throw new Error(`no routine ${name} in ${m.repo}`);
}

/**
 * Refuses to move the routine `name` while something of it would be lost
 * or cut: an open run, an open keeper, or changes that are not committed.
 * `to` is a rename's new name, whose SANDBOX.yaml entry ama must be able to
 * write; null for a removal and a move to another machine, whose word is
 * `what`.
 */
export async function refuseMove(
  m: Machine,
  name: string,
  to: string | null,
  what = to === null ? "remove" : "rename",
): Promise<void> {
  const record = await readRoutineRecord(
    routineStateDir(m.session, name, m.env),
  );
  // The run writes the folder, and its agent names the folder and its
  // outbox under the old name.
  if (record?.openRun)
    throw new Error(
      `run ${record.openRun} of ${name} is open: ${what} it after the run's end`,
    );
  // An open keeper works in the folder, which the rename or move takes away.
  const keeper = await shownRecord(m.session, keeperId(name), m.env);
  if (keeper && !keeper.closed)
    throw new Error(
      `its keeper ${keeperId(name)} is open: ${what} it once the keeper is closed`,
    );
  // A folder that Robert deleted by hand holds nothing to lose: its
  // removal commits the deletion, if the last commit still has it.
  const gone = to === null && !existsSync(join(m.repo, name));
  if (!gone && !(await inHead(m, name)))
    throw new Error(
      `${name} has no committed folder: commit it first with ama routine commit ${name}`,
    );
  const changed = await git(
    m.repo,
    [
      "status",
      "--porcelain",
      "-z",
      "--untracked-files=all",
      "--",
      ...(gone ? [] : [name]),
      SANDBOX_FILE,
    ],
    m.env,
  );
  if (changed)
    throw new Error(
      `${name}'s folder or ${SANDBOX_FILE} has changes that are not committed: commit them with ama routine commit ${name} --sandbox, or take them back, first`,
    );
  // Throws for an entry that ama cannot edit.
  withSandboxEntry((await atHead(m.repo, SANDBOX_FILE, m.env)) ?? "", name, to);
}

/**
 * Refuses the name `to` for a routine that a rename or a move from another
 * machine brings, when the name is taken: by a folder of the repo, a
 * record, an entry of SANDBOX.yaml, or an agent whose ID the routine's
 * keeper or next runs would take. A moved routine's runs up to `runs` ran
 * on its old machine.
 */
export async function refuseTaken(
  m: Machine,
  to: string,
  runs = 0,
): Promise<void> {
  if (existsSync(join(m.repo, to)) || (await inHead(m, to)))
    throw new Error(`the repo has a folder ${to}`);
  const state = routineStateDir(m.session, to, m.env);
  if (!(await noRecord(state)))
    throw new Error(
      `ama keeps the record of an old routine ${to} in ${state}: remove it first`,
    );
  // The working file is the last commit's, and parses (refuseMove).
  const sandbox = (await atHead(m.repo, SANDBOX_FILE, m.env)) ?? "";
  if (Object.hasOwn(parseSandbox(sandbox), to))
    throw new Error(`${SANDBOX_FILE} has an entry ${to}`);
  const agents = (
    await readdir(sessionPaths(m.session, m.env).agents).catch(() => [])
  ).filter(
    (id) =>
      id === keeperId(to) ||
      Number(new RegExp(`^${to}-r(\\d+)$`).exec(id)?.[1] ?? 0) > runs,
  );
  if (agents.length > 0)
    throw new Error(
      `the agents ${agents.join(", ")} exist: forget them first with ama agent forget, or pick another name`,
    );
}

/** Whether the repo's last commit has the folder `name`. */
export async function inHead(m: Machine, name: string): Promise<boolean> {
  return git(
    m.repo,
    ["rev-parse", "--verify", "--quiet", `HEAD:${name}`],
    m.env,
  ).then(
    () => true,
    () => false,
  );
}

/** Steps 1 and 2: stops the listener, and writes the mark. */
async function begin(m: Machine, name: string, move: Move): Promise<void> {
  const dir = routineStateDir(m.session, name, m.env);
  await stopListener(m.session, name, dir, m.env);
  await writeWhole(join(dir, MOVE), move);
}

/**
 * Steps 3 to 7, each when it is not done yet, of a rename, a removal, or a
 * move out that the target confirmed. Call it under both locks.
 */
export async function finish(
  m: Machine,
  dir: string,
  move: Exclude<Move, { kind: "in" }>,
): Promise<Moved> {
  const now = Date.now();
  if (move.kind === "rename") {
    const { from, to } = move;
    const target = routineStateDir(m.session, to, m.env);
    if (dir !== target) {
      // A folder of lock files only, from a process that waited for a lock
      // under this name, holds nothing.
      if (!(await noRecord(target)))
        throw new Error(`ama keeps a record of ${to} in ${target} already`);
      await rm(target, { recursive: true, force: true });
      await rename(dir, target);
    }
    // Each copy's state links to the old folder's state/ (scriptCopy). No
    // listener runs from them, and the tick makes a new one.
    await rm(join(target, "copy"), { recursive: true, force: true });
    const commit = await commitMove(m, from, to);
    if (existsSync(join(m.repo, from)) && !existsSync(join(m.repo, to)))
      await rename(join(m.repo, from), join(m.repo, to));
    await fixWorking(m, from, to);
    const record = await readRoutineRecord(target);
    const agents = await oldAgents(m, record, from);
    if (record && record.name !== to) {
      record.formerNames = [
        ...(record.formerNames ?? []),
        { name: from, runs: record.runs, since: record.namedSince, until: now },
      ];
      record.name = to;
      record.namedSince = now;
      // "Talk to it" starts the keeper of the new name; the old keeper's
      // conversation stays as it is.
      record.keeper = null;
      record.keeperTold = null;
      await writeRoutineRecord(target, record);
    }
    await logOnce(target, {
      at: now,
      routine: to,
      kind: "you",
      action: "rename",
      text: `Renamed from ${from} to ${to}.`,
    });
    await rm(join(target, MOVE), { force: true });
    return { commit, record: target, ...agents };
  }

  const { name, at } = move;
  const to = move.kind === "out" ? move.to : null;
  const aside = join(
    routinesStateDir(m.session, m.env),
    REMOVED,
    `${name}.${at}`,
  );
  // A removal whose record lies aside lacks only the end of its mark.
  if (dir !== aside) {
    const commit =
      (await commitMove(
        m,
        name,
        null,
        to && `Move the routine ${name} to ${to}`,
      )) ?? (await lastCommit(m, name));
    await rm(join(m.repo, name), { recursive: true, force: true });
    await fixWorking(m, name, null);
    const record = await readRoutineRecord(dir);
    if (record && !record.removed) {
      record.removed = { at, commit, ...(to && { to }) };
      await writeRoutineRecord(dir, record);
    }
    const commitText = commit ? ` in ${commit}` : "";
    await logOnce(dir, {
      at,
      routine: name,
      kind: "you",
      action: to ? "move" : "remove",
      text: to
        ? `Moved ${name} to ${to}${commitText}.`
        : `Removed ${name}${commitText}.`,
    });
    // Nothing runs the copies of its scripts again.
    await rm(join(dir, "copy"), { recursive: true, force: true });
    await mkdir(dirname(aside), { recursive: true });
    await rename(dir, aside);
  }
  await rm(join(aside, MOVE), { force: true });
  const record = await readRoutineRecord(aside);
  return {
    commit: record?.removed?.commit ?? (await lastCommit(m, name)),
    record: aside,
    ...(await oldAgents(m, record, name)),
  };
}

/** The agents of the routine's runs under the name `name`, and its keeper of that name if it exists. */
async function oldAgents(
  m: Machine,
  record: RoutineRecord | null,
  name: string,
): Promise<{ runs: string[]; keeper: string | null }> {
  const runs = Array.from({ length: record?.runs ?? 0 }, (_, i) =>
    runAgentId(record as RoutineRecord, i + 1),
  ).filter((id) => id.startsWith(`${name}-r`));
  const keeper = keeperId(name);
  const exists = await shownRecord(m.session, keeper, m.env);
  return { runs, keeper: exists ? keeper : null };
}

/** The newest commit that touched `path`, such as a removal's, or null. */
async function lastCommit(m: Machine, path: string): Promise<string | null> {
  const out = await git(
    m.repo,
    ["log", "-1", "--format=%h", "--", path],
    m.env,
  ).catch(() => "");
  return out.trim() || null;
}

/**
 * Commits the move of the folder `from` to `to`, or its deletion with `to`
 * null, with its SANDBOX.yaml entry, when the last commit still has it.
 * The commit takes the last commit's tree, not the working files, so a
 * file that git ignores goes nowhere near it. `message` names a move to
 * another machine. Returns the short commit, or null when an earlier call
 * made it.
 */
async function commitMove(
  m: Machine,
  from: string,
  to: string | null,
  message: string | null = null,
): Promise<string | null> {
  const tracked = await inHead(m, from);
  const sandbox = await atHead(m.repo, SANDBOX_FILE, m.env);
  const text = sandbox === null ? null : withSandboxEntry(sandbox, from, to);
  if (!tracked && text === sandbox) return null;
  return commitApart(
    m.repo,
    [from, ...(to ? [to] : []), SANDBOX_FILE],
    message ??
      (to === null
        ? `Remove the routine ${from}`
        : `Rename the routine ${from} to ${to}`),
    m.env,
    async (own) => {
      if (to)
        await git(
          m.repo,
          ["read-tree", `--prefix=${to}/`, `HEAD:${from}`],
          m.env,
          own,
        );
      // A removed folder that a commit deleted before leaves its entry.
      if (tracked)
        await git(
          m.repo,
          ["rm", "-r", "--cached", "--quiet", "--", from],
          m.env,
          own,
        );
      if (text === null || text === sandbox) return;
      const blob = await git(m.repo, ["hash-object", "-w", "--stdin"], m.env, {
        input: text,
      });
      const mode =
        (
          await git(m.repo, ["ls-tree", "HEAD", "--", SANDBOX_FILE], m.env)
        ).split(" ")[0] || "100644";
      await git(
        m.repo,
        [
          "update-index",
          "--cacheinfo",
          `${mode},${blob.trim()},${SANDBOX_FILE}`,
        ],
        m.env,
        own,
      );
    },
  );
}

/**
 * Brings the working SANDBOX.yaml to the last commit's, when it differs
 * only by the move's entry: the move refused other changes, and a crash
 * after the commit leaves the file as it was. The repo's index then takes
 * the move's paths from the last commit.
 */
async function fixWorking(
  m: Machine,
  from: string,
  to: string | null,
): Promise<void> {
  const file = join(m.repo, SANDBOX_FILE);
  const head = await atHead(m.repo, SANDBOX_FILE, m.env);
  const working = await Bun.file(file)
    .text()
    .catch(() => null);
  if (head !== null && working !== null && working !== head) {
    let moved: string | null = null;
    try {
      moved = withSandboxEntry(working, from, to);
    } catch {
      // Robert changed the file meanwhile: it stays as he left it.
    }
    if (moved === head) await Bun.write(file, head);
  }
  await git(
    m.repo,
    ["reset", "--quiet", "--", from, ...(to ? [to] : []), SANDBOX_FILE],
    m.env,
  ).catch(() => {
    // A path that neither the index nor the last commit has.
  });
}

/** Adds Robert's line to the log book, unless a cut call of the move added it. */
export async function logOnce(dir: string, entry: LogEntry): Promise<void> {
  const [last] = await readLines<LogEntry>(dir, LOG, 1);
  if (
    last?.kind === "you" &&
    entry.kind === "you" &&
    last.action === entry.action &&
    last.text === entry.text
  )
    return;
  await addLog(dir, [entry]);
}
