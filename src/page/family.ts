// The family of a conversation on the page (BRIEF.org, "The family"): the
// answer of GET /api/branches (src/view/branches.ts), which the tab keeps
// once per family for every buffer that needs it, the log and the
// conversations of its branches.
//
// A buffer watches the family of its agent until its signal aborts. The tab
// asks the server when the first buffer watches, and again, at most once a
// second, when the store says that the family changed: an agent of the
// family took a turn (its seq grew), rewound, got its conversation, as a new
// branch does a moment after it appears, opened, or closed, or an agent
// appeared whose branch names one of the family as its parent. The frame calls
// familiesChanged after each change of the store, which also asks again
// after a failed ask. The answer reads transcripts, so the tab asks no more
// often than that.
//
// The families live at module level, as side.ts's side chats do, since the
// buffers of all windows share them. Two watches of one family before its
// first answer make two, which the first answer joins into one. A family
// goes, with the ask that runs, when its last watcher's signal aborts.

import { errorMessage } from "../shared/errors.ts";
import { branchesApiPath, type FamilyJson } from "../view/branches.ts";
import { findMachine } from "../view/view.ts";
import { store } from "./store.ts";

/** What a watcher hears: the family as the server answered it last, or why the last ask failed. */
export interface FamilyState {
  family: FamilyJson | null;
  error: string | null;
}

/** A family that buffers watch. */
interface Family extends FamilyState {
  /** The machine's label, or its name as the first watcher gave it while the store lists no such machine. */
  machine: string;
  /** The IDs of the family's agents, open and closed, or the first watcher's agent before the first answer. */
  agents: Set<string>;
  watchers: Set<(state: FamilyState) => void>;
  /** The store's agents of the family at the last ask (digestOf), or null after a failed ask. */
  digest: string | null;
  /** The ask that runs, or null. */
  asking: AbortController | null;
  /** When the last ask started, in ms. */
  asked: number;
  /** The timer of the next ask, or undefined. */
  timer: ReturnType<typeof setTimeout> | undefined;
  /**
   * Whether the next ask reads every member's transcript again, as after a
   * change that the store may not show (askFamilyOf). The server otherwise
   * keeps the turns of a member whose record and last activity did not
   * change; the last activity follows a transcript within seconds.
   */
  fresh: boolean;
}

/** The least time between two asks of a family, in ms. */
const PAUSE = 1_000;

const families = new Set<Family>();

/** The machine of the store that `name` names, by its ID or its label. */
const machineOf = (name: string) =>
  findMachine(
    [...store.targets.values()].map((target) => target.info),
    name,
  );

/**
 * What the store holds of the family: each of its agents that is open,
 * with its seq, its conversation, and the rewind that no turn followed
 * yet, and each open agent whose branch names one of the family. A change
 * of it is a change of the family.
 */
function digestOf(family: Family): string {
  const machine = machineOf(family.machine);
  const agents = machine ? store.targets.get(machine.id)?.agents : undefined;
  const parts: string[] = [];
  for (const agent of agents?.values() ?? []) {
    const { id, seq, name, runner, conversation } = agent.record;
    const parent = runner.branch?.parent;
    if (family.agents.has(id) || (parent && family.agents.has(parent)))
      parts.push(
        `${id}.${seq}.${conversation?.value ?? ""}.${runner.rewindBytes ?? ""}.${runner.rewind ?? ""}.${name ?? ""}`,
      );
  }
  return parts.sort().join(" ");
}

function tell(family: Family): void {
  for (const heard of family.watchers)
    heard({ family: family.family, error: family.error });
}

/** Asks the server for the family, now or once the pause after the last ask ended. */
function ask(family: Family): void {
  if (family.asking || family.timer !== undefined) return;
  const wait = family.asked + PAUSE - Date.now();
  if (wait > 0) {
    family.timer = setTimeout(() => {
      family.timer = undefined;
      ask(family);
    }, wait);
    return;
  }
  const asking = new AbortController();
  family.asking = asking;
  family.asked = Date.now();
  family.digest = digestOf(family);
  const fresh = family.fresh;
  family.fresh = false;
  const [asked = ""] = family.agents;
  void (async () => {
    try {
      const path = branchesApiPath(`${family.machine}:${asked}`, fresh);
      const res = await fetch(path, { signal: asking.signal });
      const body = (await res.json().catch(() => ({}))) as FamilyJson & {
        error?: string;
        errors?: string[];
      };
      if (!res.ok)
        throw new Error(
          body.error ?? body.errors?.join("; ") ?? `HTTP ${res.status}`,
        );
      family.family = body;
      family.error = null;
      family.machine = body.machine;
      // The asked agent stays first, and the next ask names it again.
      family.agents = new Set([
        asked,
        ...body.branches.flatMap((branch) => (branch.agent ? [branch.id] : [])),
      ]);
      // A family that another watch made before this answer joins this
      // one, unless that one joined this one first.
      if (families.has(family))
        for (const other of families)
          if (
            other !== family &&
            other.machine === family.machine &&
            [...other.agents].some((id) => family.agents.has(id))
          ) {
            for (const heard of other.watchers) family.watchers.add(heard);
            drop(other);
          }
    } catch (err) {
      if (fresh) family.fresh = true;
      // Another ask took this one's place (askFamilyWithout).
      if (family.asking !== asking) return;
      family.error = errorMessage(err);
      family.digest = null;
    }
    family.asking = null;
    if (!families.has(family)) return;
    tell(family);
    // The family changed while the ask ran. After a failure, the next
    // change of the store asks again (familiesChanged).
    if (family.digest !== null && digestOf(family) !== family.digest)
      ask(family);
  })();
}

/** Ends a family and the ask that runs for it. */
function drop(family: Family): void {
  clearTimeout(family.timer);
  family.asking?.abort();
  families.delete(family);
}

/**
 * Calls `heard` with the family of the agent `agent`, "<machine>:<agent
 * ID>", now when the tab knows it, and at each new answer, until `signal`
 * aborts. Every buffer of the tab that watches an agent of the same family
 * shares one family and its asks.
 */
export function watchFamily(
  agent: string,
  signal: AbortSignal,
  heard: (state: FamilyState) => void,
): void {
  if (signal.aborted) return;
  const at = agent.indexOf(":");
  const name = agent.slice(0, at);
  const id = agent.slice(at + 1);
  const machine = machineOf(name)?.label ?? name;
  let family = [...families].find(
    (f) => f.machine === machine && f.agents.has(id),
  );
  if (!family) {
    family = {
      machine,
      agents: new Set([id]),
      watchers: new Set(),
      family: null,
      error: null,
      digest: "",
      asking: null,
      asked: 0,
      timer: undefined,
      fresh: false,
    };
    families.add(family);
    ask(family);
  }
  family.watchers.add(heard);
  if (family.family || family.error) heard(family);
  // The family that the watcher is in then, after a join.
  signal.addEventListener("abort", () => {
    for (const watched of families)
      if (watched.watchers.delete(heard) && !watched.watchers.size)
        drop(watched);
  });
}

/**
 * Asks again for the family of the agent, after a change that the store may
 * not show: only Claude's and Antigravity's rewinds reach the record, and
 * the others change the transcript alone.
 */
export function askFamilyOf(machine: string, agent: string): void {
  const label = machineOf(machine)?.label ?? machine;
  for (const family of families)
    if (family.machine === label && family.agents.has(agent)) {
      // No digest of an open agent is empty, so an ask that runs asks again.
      family.digest = "";
      family.fresh = true;
      if (!family.asking) ask(family);
    }
}

/**
 * Asks again for the family of an agent that the server forgot. The ask
 * names another agent of the family, since the server no longer knows the
 * forgotten one, and it takes the place of an ask that runs, whose answer
 * could still hold that agent.
 */
export function askFamilyWithout(machine: string, agent: string): void {
  const label = machineOf(machine)?.label ?? machine;
  for (const family of families)
    if (family.machine === label && family.agents.has(agent)) {
      if (family.agents.size > 1) family.agents.delete(agent);
      family.asking?.abort();
      family.asking = null;
      family.fresh = true;
      ask(family);
    }
}

/** Asks again for each family whose agents changed in the store. The frame calls it after each change of the store. */
export function familiesChanged(): void {
  for (const family of families)
    if (!family.asking && digestOf(family) !== family.digest) ask(family);
}
