// The family of a conversation on the page (BRANCHES.org, "The log"): the
// answer of GET /api/branches (src/view/branches.ts), which the tab keeps
// once per family for every buffer that needs it, the log and the
// conversations of its branches.
//
// A buffer watches the family of its agent until its signal aborts. The tab
// asks the server when the first buffer watches, and again, at most once a
// second, when the store says that the family changed: an agent of the
// family took a turn (its seq grew), opened, or closed, or an agent appeared
// whose branch names one of the family as its parent. The frame calls
// familiesChanged after each change of the store. The answer reads
// transcripts, so the tab asks no more often than that.
//
// The families live at module level, as side.ts's side chats do, since the
// buffers of all windows share them. A family goes when its last watcher's
// signal aborts.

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
  /** The store's agents of the family at the last ask (digestOf). */
  digest: string;
  /** Whether an ask runs. */
  asking: boolean;
  /** When the last ask started, in ms. */
  asked: number;
  /** The timer of the next ask, or undefined. */
  timer: ReturnType<typeof setTimeout> | undefined;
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
 * with its seq, and each open agent whose branch names one of the family.
 * A change of it is a change of the family.
 */
function digestOf(family: Family): string {
  const machine = machineOf(family.machine);
  const agents = machine ? store.targets.get(machine.id)?.agents : undefined;
  const parts: string[] = [];
  for (const agent of agents?.values() ?? []) {
    const { id, seq, runner } = agent.record;
    const parent = runner.branch?.parent;
    if (family.agents.has(id) || (parent && family.agents.has(parent)))
      parts.push(`${id}.${seq}`);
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
  family.asking = true;
  family.asked = Date.now();
  family.digest = digestOf(family);
  const [asked = ""] = family.agents;
  void (async () => {
    try {
      const res = await fetch(branchesApiPath(`${family.machine}:${asked}`));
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
    } catch (err) {
      family.error = errorMessage(err);
    }
    family.asking = false;
    if (!families.has(family)) return;
    tell(family);
    // The family changed while the ask ran.
    if (digestOf(family) !== family.digest) ask(family);
  })();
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
      asking: false,
      asked: 0,
      timer: undefined,
    };
    families.add(family);
    ask(family);
  }
  const watched = family;
  watched.watchers.add(heard);
  if (watched.family || watched.error) heard(watched);
  signal.addEventListener("abort", () => {
    watched.watchers.delete(heard);
    if (watched.watchers.size) return;
    clearTimeout(watched.timer);
    families.delete(watched);
  });
}

/** Asks again for each family whose agents changed in the store. The frame calls it after each change of the store. */
export function familiesChanged(): void {
  for (const family of families)
    if (!family.asking && digestOf(family) !== family.digest) ask(family);
}
