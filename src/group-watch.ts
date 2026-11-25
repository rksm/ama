// `ama watch`: watches a group of agents through the dashboard, for an
// agent's background monitor, such as Claude Code's Monitor (CLIPPY.org,
// "The group watch"). Each line that it prints is one event: an agent that
// needs Robert, ends its turn, closes, or cannot be seen. A state that
// stays prints nothing again. Once every agent of the group finished or
// closed, it prints one line for the whole group and ends.
//
// A monitor ends after a while, Claude Code's after 30 minutes at most, and
// the agent starts the watch again. So that the new watch tells no state
// twice, the watch keeps the states that it told in a file of the runtime
// folder, by the agent that runs it and the group (fileMemory), and a
// watch of the same group by the same agent starts from them. The file
// goes when the group ends, and with the runtime folder at the latest.
//
// The runner's facts come first: a request that waits for an answer, a
// turn that runs, a prompt in the queue, and what the harness runs in the
// background. An idle agent with none of these needs Robert when the
// dashboard shows it as Needs you, by hand or by a summary of its last
// turn, as when it asks in its reply which option to take. Otherwise it
// finished, as for `ama agent wait`, once a second poll still sees it so,
// and while the "auto" switch is on, once its summary came or a while
// passed.

import { createHash } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { runtimeDir } from "./runner/paths.ts";
import {
  type AgentJson,
  type AgentsJson,
  askText,
  findMachine,
  splitName,
} from "./view/view.ts";

/** How often the watch asks the dashboard. */
export const POLL_MS = 2000;
/**
 * How long an idle agent waits for its summary while the "auto" switch is
 * on: the switch's delay, 30 s by default, and the Codex call. A summary
 * that never comes, as with summaries.provider none, holds no watch for good.
 */
export const SUMMARY_WAIT_MS = 3 * 60_000;
/** How long the dashboard may fail to answer before the watch says so, as across a restart of the server. */
export const DOWN_MS = 30_000;

/** An agent's state, as the watch tells it apart. */
export type Seen =
  | { kind: "working" }
  | { kind: "background"; tasks: string[] }
  /** `need` tells one need from the next: a request's ID, or the turn's end that the status is about. */
  | { kind: "needs-you"; need: string; asks: string }
  /** Idle with nothing left, seen first at `since`: a later poll tells whether it finished. */
  | { kind: "idle"; since: number }
  | { kind: "finished" }
  | { kind: "closed" }
  | { kind: "unreachable"; why: string };

/** A watched agent, by its dashboard name, "<machine label>:<agent ID>". */
interface Watched {
  name: string;
  machine: string;
  id: string;
  /** The agent's name for its link, or its ID. */
  title: string;
  seen: Seen | null;
}

export interface WatchIo {
  /** GET /api/agents for every agent. Throws when the dashboard fails. */
  view(): Promise<AgentsJson>;
  /** Where the dashboard shows the agent (GET …/address), or null when no machine has it. */
  address(machine: string, id: string): Promise<string | null>;
  print(line: string): void;
  sleep(ms: number): Promise<void>;
  now(): number;
  /** The states that an earlier watch of the group told, by agent. */
  recall(group: readonly string[]): Promise<Record<string, Seen>>;
  /** Keeps the states that the watch told, or forgets them with null. */
  remember(
    group: readonly string[],
    states: Record<string, Seen> | null,
  ): Promise<void>;
}

/** A bad name, which exits with 2. */
export class WatchError extends Error {}

/**
 * Watches the agents of `names`, each "<machine>:<agent ID>", until all of
 * them finished or closed. Throws a WatchError for a name that names no
 * agent, and the dashboard's error when its first view fails.
 */
export async function watchGroup(
  names: readonly string[],
  io: WatchIo,
): Promise<void> {
  const first = await io.view();
  const group = await resolve(names, first, io);
  const groupNames = group.map((a) => a.name);
  const told = await io.recall(groupNames);
  for (const agent of group) agent.seen = told[agent.name] ?? null;
  let kept = JSON.stringify(told);
  /** The view of the next poll, which the first poll already has. */
  let given: AgentsJson | null = first;
  let downSince: number | null = null;
  let toldDown = false;
  for (; ; given = null) {
    if (given === null) await io.sleep(POLL_MS);
    // A poll counts only as a whole: when the view or a lookup of an agent
    // that left it fails, every agent keeps its state, as across a restart
    // of the server.
    let seen: Seen[];
    try {
      const view = given ?? (await io.view());
      seen = [];
      for (const agent of group) seen.push(await observe(agent, view, io));
    } catch (err) {
      downSince ??= io.now();
      if (!toldDown && io.now() - downSince >= DOWN_MS) {
        io.print(
          `The dashboard does not answer: ${(err as Error).message.split("\n")[0]} The watch tries again.`,
        );
        toldDown = true;
      }
      continue;
    }
    if (toldDown) io.print("The dashboard answers again.");
    downSince = null;
    toldDown = false;
    for (const [i, agent] of group.entries()) {
      const now = seen[i] as Seen;
      const line = change(agent, now, group);
      agent.seen = now;
      if (line) io.print(line);
    }
    const states = Object.fromEntries(
      group.flatMap((a) => (a.seen ? [[a.name, a.seen] as const] : [])),
    );
    if (JSON.stringify(states) !== kept) {
      await io.remember(groupNames, states);
      kept = JSON.stringify(states);
    }
    if (group.every((a) => isDone(a.seen))) {
      const all =
        group.length === 1
          ? "the watched agent"
          : `all ${group.length} watched agents`;
      io.print(
        `Done: ${all} ended: ${group.map((a) => `${link(a)} ${a.seen?.kind}`).join(", ")}.`,
      );
      await io.remember(groupNames, null);
      return;
    }
  }
}

/** The group's agents under their dashboard names, or a WatchError for the first name that fits no agent. */
async function resolve(
  names: readonly string[],
  view: AgentsJson,
  io: WatchIo,
): Promise<Watched[]> {
  if (!names.length) throw new WatchError("watch takes one or more agents");
  const group: Watched[] = [];
  for (const given of names) {
    const [machineName, id] = splitName(given) ?? [];
    if (!machineName || !id)
      throw new WatchError(
        `watch takes MACHINE:ID, such as storm:quiet-otter-k7m2x, not "${given}"`,
      );
    const machine = findMachine(view.machines, machineName);
    if (!machine) throw new WatchError(`no machine "${machineName}"`);
    const name = `${machine.label}:${id}`;
    if (group.some((a) => a.name === name)) continue;
    const listed = agentsOf(view).get(name);
    // An agent that the dashboard does not list may have closed, or be a
    // sub-agent that it hides. While its machine is offline, nobody knows.
    if (!listed && machine.status === "online") {
      const address = await io.address(machine.label, id);
      if (address === null) throw new WatchError(`no agent ${name}`);
      if (!address.startsWith("/closed/"))
        throw new WatchError(
          `${name} is a sub-agent, which the dashboard hides while "Show sub-agents" is off`,
        );
    }
    group.push({
      name,
      machine: machine.label,
      id,
      title: listed?.name ?? id,
      seen: null,
    });
  }
  return group;
}

/** What the view says about the agent now. */
async function observe(
  agent: Watched,
  view: AgentsJson,
  io: WatchIo,
): Promise<Seen> {
  const machine = view.machines.find((m) => m.label === agent.machine);
  if (machine?.status !== "online") {
    // The dashboard keeps an offline machine's last records, which may no
    // longer be true.
    return {
      kind: "unreachable",
      why: `${agent.machine} is ${machine ? machine.status : "gone from the dashboard"}${machine?.error ? `: ${machine.error}` : ""}`,
    };
  }
  const listed = agentsOf(view).get(agent.name);
  if (!listed) {
    if (agent.seen?.kind === "closed") return agent.seen;
    // A closed worker leaves no entry on the Recently closed page, so only
    // an agent that its machine still lists is open.
    const address = await io.address(agent.machine, agent.id);
    return address?.startsWith("/agents/")
      ? {
          kind: "unreachable",
          why: `the dashboard hides it as a sub-agent while "Show sub-agents" is off`,
        }
      : { kind: "closed" };
  }
  if (listed.question)
    return {
      kind: "needs-you",
      need: `request ${listed.question.callId}`,
      asks: `asks: ${askText(listed.question)}`,
    };
  if (listed.state !== "idle" || listed.queued > 0) return { kind: "working" };
  if (listed.background.length)
    return { kind: "background", tasks: listed.background };
  // A summary from before the agent's last turn says nothing of it, but a
  // status set by hand holds until the next summary, as on the page.
  if (
    listed.status === "needs_you" &&
    (listed.manualStatus === "needs_you" || !listed.outdated)
  )
    return {
      kind: "needs-you",
      need: `turn ${listed.lastActivity}`,
      asks: listed.next ? `says: ${listed.next}` : "shows Needs you",
    };
  const before = agent.seen;
  const since = before?.kind === "idle" ? before.since : io.now();
  // The summary of the turn may still say that the agent needs Robert.
  const summaryComes =
    listed.progress !== null ||
    (view.autoSummaries &&
      listed.error === null &&
      (listed.outdated || listed.summarizedAt === null));
  // Claude can name a background task as ended a moment before the turn
  // that its notice starts, so an idle agent finishes at the second look.
  const finished =
    before?.kind === "finished" ||
    (before?.kind === "idle" &&
      (!summaryComes || io.now() - since >= SUMMARY_WAIT_MS));
  return finished ? { kind: "finished" } : { kind: "idle", since };
}

/** The line for the agent's change to `seen`, or null when Robert need not hear of it. */
function change(
  agent: Watched,
  seen: Seen,
  group: readonly Watched[],
): string | null {
  const before = agent.seen;
  if (before?.kind === seen.kind) {
    return seen.kind === "needs-you" &&
      before.kind === "needs-you" &&
      seen.need !== before.need
      ? `Needs you: ${link(agent)} ${seen.asks}`
      : null;
  }
  const done = () => {
    const count = group.filter((a) =>
      isDone(a === agent ? seen : a.seen),
    ).length;
    return `${count} of ${group.length} done`;
  };
  switch (seen.kind) {
    case "needs-you":
      return `Needs you: ${link(agent)} ${seen.asks}`;
    case "finished":
      return `Finished: ${link(agent)} ended its turn, with nothing queued or in the background (${done()}).`;
    case "closed":
      return `Closed: ${link(agent)} (${done()}).`;
    case "unreachable":
      return `Unreachable: ${link(agent)}: ${seen.why}.`;
    case "working":
    case "background":
      return before?.kind === "unreachable"
        ? `Reachable again: ${link(agent)} ${seen.kind === "working" ? "works" : "waits on its background tasks"}.`
        : null;
    case "idle":
      return null;
  }
}

const isDone = (seen: Seen | null) =>
  seen?.kind === "finished" || seen?.kind === "closed";

/** The agent as an agent link, which the dashboard follows (BRIEF.org, "Agent links"). */
const link = (agent: Watched) =>
  `[${agent.title.replace(/[[\]]/g, "")}](ama:${agent.name})`;

function agentsOf(view: AgentsJson): Map<string, AgentJson> {
  return new Map(
    view.groups.flatMap((g) => g.agents).map((a) => [a.id, a] as const),
  );
}

/**
 * The states of a group's watch in a file of the runtime folder, by the
 * session and the agent that run the watch, and the group's names. A watch
 * outside an agent, as from Robert's shell, keeps nothing.
 */
export function fileMemory(
  env: Record<string, string | undefined>,
): Pick<WatchIo, "recall" | "remember"> {
  const file = (group: readonly string[]) => {
    const { AMA_SESSION: session, AMA_AGENT: agent } = env;
    if (!session || !agent) return null;
    const names = createHash("sha256")
      .update([...group].sort().join("\n"))
      .digest("hex")
      .slice(0, 16);
    return join(runtimeDir(env), "watch", `${session}-${agent}-${names}.json`);
  };
  return {
    async recall(group) {
      const path = file(group);
      if (!path) return {};
      try {
        return JSON.parse(await readFile(path, "utf8"));
      } catch {
        // No earlier watch, or a file that the watch cannot read: tell all.
        return {};
      }
    },
    async remember(group, states) {
      const path = file(group);
      if (!path) return;
      if (states === null) return rm(path, { force: true });
      await mkdir(join(path, ".."), { recursive: true, mode: 0o700 });
      await writeFile(path, JSON.stringify(states));
    },
  };
}
