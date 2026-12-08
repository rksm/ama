// The watch: `ama agent watch`, `ama agent list`, and `ama agent closed`.
// They read the session's folder and write nothing. BRIEF.org, "The
// machine commands", is the spec.
//
// The watch prints JSON lines: first a snapshot of the open agents and of
// the workspaces, then one line for each change:
//
//   {"type":"snapshot","proto":1,"session":…,"agents":[…],"workspaces":[…],
//    "unreadable":[{"id":…,"reason":…}]}
//   {"type":"agent","agent":{…}}         a new record, one that shows closed,
//                                        or one whose waits changed
//   {"type":"unreadable","id":…,"reason":…}  a record that it cannot use
//   {"type":"agent-gone","id":…}         a forgotten agent
//   {"type":"workspace","workspace":{…}}
//   {"type":"workspace-gone","id":…}
//
// It looks at the folder twice a second, so it needs no file notifications
// and cannot miss a change between its snapshot and its first look. A
// runner that dies writes nothing, so the watch asks whether each open
// agent's runner lives at its start and every 30 s. Each record that it
// prints holds the agent's waits (src/runner/waits.ts), from the session's
// folder of waits, which it looks at as often.

import { type Stats, statSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { errorMessage } from "../shared/errors.ts";
import type { Wait } from "../view/waits.ts";
import { type Env, sessionPaths } from "./paths.ts";
import {
  type AgentRecord,
  PROTO,
  RECORD,
  readRecord,
  readWorkspaces,
  shareable,
  type Workspace,
} from "./record.ts";
import { asDead, runnerLives, shownRecord } from "./units.ts";
import { readWaits, type StoredWait, shownWait, waitsDir } from "./waits.ts";

/** The lines that the watch prints. */
export type WatchLine =
  | {
      type: "snapshot";
      proto: number;
      session: string;
      agents: AgentRecord[];
      workspaces: Workspace[];
      /** The records that it cannot use. An older ama sends none. */
      unreadable?: Unreadable[];
    }
  | { type: "agent"; agent: AgentRecord }
  | ({ type: "unreadable" } & Unreadable)
  | { type: "agent-gone"; id: string }
  | { type: "workspace"; workspace: Workspace }
  | { type: "workspace-gone"; id: string };

/**
 * A record that the watch cannot use, such as one of a newer runner that
 * this ama does not know, with why. Its agent shows again once a write
 * makes the record readable.
 */
export interface Unreadable {
  id: string;
  reason: string;
}

/**
 * How often the watch looks at the folder, and checks that the runners live.
 * AMA_WATCH_MS and AMA_LIVES_MS take their places, so that a test need not
 * wait for them.
 */
const LOOK_MS = 500;
const LIVES_MS = 30_000;

/** An agent as the watch last saw it. */
interface Seen {
  /** The record file's inode, time, and size: a write changes them. */
  file: string;
  record: AgentRecord;
  lastWrite: number;
  /** Its record is open, but its runner died. */
  dead: boolean;
}

/**
 * Prints the snapshot, and with `follow` each change after it, until stdin
 * closes. So a watch that an SSH connection started ends with it.
 */
export async function watch(
  session: string,
  env: Env,
  follow: boolean,
): Promise<void> {
  const paths = sessionPaths(session, env);
  const agents = new Map<string, Seen>();
  /** The records that it cannot use, by ID, with the file that it read. */
  const unreadable = new Map<string, { file: string; reason: string }>();
  const workspaces = new Map<string, string>();

  /** Reads the records that changed, and returns the IDs of those and of the agents that went. */
  async function lookAtAgents(): Promise<{
    changed: string[];
    gone: string[];
  }> {
    const ids = await readdir(paths.agents).catch((): string[] => []);
    const changed: string[] = [];
    for (const id of ids) {
      const dir = join(paths.agents, id);
      // The folder keeps every closed agent, 1,900 on storm. An awaited stat
      // of each record, twice a second, kept the watch at 13% of a core; a
      // synchronous one keeps it at 4%. The watch has nothing else to do.
      let info: Stats;
      try {
        info = statSync(join(dir, RECORD));
      } catch {
        continue; // a folder without a record is an agent that is still starting
      }
      const file = `${info.ino}:${info.mtimeMs}:${info.size}`;
      const seen = agents.get(id);
      if (seen?.file === file || unreadable.get(id)?.file === file) continue;
      // A reader skips a record that it cannot use, says which, and stops
      // nothing.
      let record: AgentRecord | null;
      try {
        record = await readRecord(dir);
      } catch (err) {
        agents.delete(id);
        unreadable.set(id, { file, reason: errorMessage(err) });
        changed.push(id);
        continue;
      }
      if (!record) continue;
      unreadable.delete(id);
      const lastWrite = info.mtimeMs;
      if (seen?.record.rev === record.rev) {
        seen.file = file;
        continue;
      }
      // A runner wrote it, so it lives.
      agents.set(id, { file, record, lastWrite, dead: false });
      changed.push(id);
    }
    const present = new Set(ids);
    const known = new Set([...agents.keys(), ...unreadable.keys()]);
    const gone = [...known].filter((id) => !present.has(id));
    for (const id of gone) {
      agents.delete(id);
      unreadable.delete(id);
    }
    return { changed, gone };
  }

  /** Asks whether each open agent's runner lives, and returns those that changed. */
  async function checkLives(): Promise<string[]> {
    const changed: string[] = [];
    for (const [id, seen] of agents) {
      if (seen.record.closed) continue;
      const dead = !(await runnerLives(session, id, env));
      if (dead !== seen.dead) changed.push(id);
      seen.dead = dead;
    }
    return changed;
  }

  /** Reads the workspace files, and returns those that changed and the IDs of those that went. */
  async function lookAtWorkspaces(): Promise<{
    changed: Workspace[];
    gone: string[];
  }> {
    const all = await readWorkspaces(paths.workspaces);
    const changed = all.filter(
      (w) => workspaces.get(w.id) !== JSON.stringify(w),
    );
    for (const w of changed) workspaces.set(w.id, JSON.stringify(w));
    const gone = [...workspaces.keys()].filter(
      (id) => !all.some((w) => w.id === id),
    );
    for (const id of gone) workspaces.delete(id);
    return { changed, gone };
  }

  /** The waits of each agent that has one, as JSON, and the folder's time when it read them. */
  let waits = new Map<string, Wait[]>();
  let waitsFolder = "";
  /** Reads the waits when their folder changed, and returns the agents whose waits changed. */
  async function lookAtWaits(): Promise<string[]> {
    let folder = "none";
    try {
      const info = statSync(waitsDir(session, env));
      folder = `${info.ino}:${info.mtimeMs}`;
    } catch {
      // No wait was ever set.
    }
    if (folder === waitsFolder) return [];
    waitsFolder = folder;
    const next = waitsByAgent(await readWaits(session, env));
    const changed = [...new Set([...waits.keys(), ...next.keys()])].filter(
      (id) => JSON.stringify(waits.get(id)) !== JSON.stringify(next.get(id)),
    );
    waits = next;
    return changed;
  }

  const shown = (seen: Seen) =>
    withWaits(
      shareable(
        seen.dead ? asDead(seen.record, seen.lastWrite, env) : seen.record,
      ),
      waits,
    );

  await lookAtAgents();
  await lookAtWaits();
  await checkLives();
  const { changed: all } = await lookAtWorkspaces();
  print({
    type: "snapshot",
    proto: PROTO,
    session,
    agents: [...agents.values()].map(shown).filter((r) => !r.closed),
    workspaces: all.toSorted((a, b) => a.order - b.order),
    unreadable: [...unreadable].map(([id, { reason }]) => ({ id, reason })),
  });
  if (!follow) return;

  let ended = false;
  void (async () => {
    for await (const _ of Bun.stdin.stream());
    ended = true;
  })();
  let checked = Date.now();
  while (!ended) {
    await Bun.sleep(Number(env.AMA_WATCH_MS) || LOOK_MS);
    // The check of the runners first: a runner writes its close before it
    // removes its socket, so the look after it reads that close, and the
    // agent shows closed with its true reason, not as a runner that died.
    let died: string[] = [];
    if (Date.now() - checked >= (Number(env.AMA_LIVES_MS) || LIVES_MS)) {
      died = await checkLives();
      checked = Date.now();
    }
    // The waits first: the tick resumes an agent before it removes the
    // wait, so a wait that went never shows with the record of before, as
    // closed without waits (which would remove a scratch agent's folder).
    const waited = await lookAtWaits();
    const { changed, gone } = await lookAtAgents();
    for (const id of new Set([...died, ...changed, ...waited])) {
      const seen = agents.get(id);
      const bad = unreadable.get(id);
      if (seen) print({ type: "agent", agent: shown(seen) });
      else if (bad) print({ type: "unreadable", id, reason: bad.reason });
    }
    for (const id of gone) print({ type: "agent-gone", id });
    const spaces = await lookAtWorkspaces();
    for (const workspace of spaces.changed) {
      print({ type: "workspace", workspace });
    }
    for (const id of spaces.gone) print({ type: "workspace-gone", id });
  }
}

/** The closed agents of the session that closed at `since` or later, newest first. */
export async function closedAgents(
  session: string,
  since: number,
  env: Env,
): Promise<AgentRecord[]> {
  const ids = await readdir(sessionPaths(session, env).agents).catch(
    (): string[] => [],
  );
  const waits = waitsByAgent(await readWaits(session, env));
  const closed: AgentRecord[] = [];
  for (const id of ids) {
    const record = await shownRecord(session, id, env).catch(() => null);
    if (record?.closed && record.closed.at >= since) {
      closed.push(withWaits(shareable(record), waits));
    }
  }
  return closed.sort((a, b) => (b.closed?.at ?? 0) - (a.closed?.at ?? 0));
}

/** The waits of each agent that has one, as the watch shows them. */
function waitsByAgent(all: StoredWait[]): Map<string, Wait[]> {
  const by = new Map<string, Wait[]>();
  for (const wait of all)
    by.set(wait.agent, [...(by.get(wait.agent) ?? []), shownWait(wait)]);
  return by;
}

/** The record with the agent's waits, as the watch shows it. */
function withWaits(
  record: AgentRecord,
  waits: Map<string, Wait[]>,
): AgentRecord {
  const own = waits.get(record.id);
  return own ? { ...record, waits: own } : record;
}

function print(line: WatchLine): void {
  process.stdout.write(`${JSON.stringify(line)}\n`);
}
