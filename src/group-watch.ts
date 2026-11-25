// `ama watch`: watches a group of agents through the dashboard, for an
// agent's background monitor, such as Claude Code's Monitor (CLIPPY.org,
// "The group watch"). Each line that it prints is one event: an agent that
// needs Robert, ends its turn, closes, or cannot be seen. A state that
// stays prints nothing again. Once every agent of the group finished or
// closed, it prints one line for the whole group and ends. The watch keeps
// nothing: it ends with the process that runs it.
//
// The runner's facts come first: a request that waits for an answer, a
// turn that runs, a prompt in the queue, and what the harness runs in the
// background. An idle agent with none of these needs Robert when the
// dashboard shows it as Needs you, by hand or by a summary of its last
// turn, as when it asks in its reply which option to take. Otherwise it
// finished, as for `ama agent wait`, once a second poll still sees it so,
// and while the "auto" switch is on, once its summary came or a while
// passed.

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
  io.print(
    `Watching ${group.length === 1 ? "1 agent" : `${group.length} agents`}: ${group.map(link).join(", ")}.`,
  );
  let view: AgentsJson | null = first;
  let downSince: number | null = null;
  let toldDown = false;
  for (;;) {
    if (view) {
      for (const agent of group) {
        const seen = await observe(agent, view, io);
        const line = change(agent, seen, group);
        agent.seen = seen;
        if (line) io.print(line);
      }
      if (group.every((a) => isDone(a.seen))) {
        const all =
          group.length === 1
            ? "the watched agent"
            : `all ${group.length} watched agents`;
        io.print(
          `Done: ${all} ended: ${group.map((a) => `${link(a)} ${a.seen?.kind}`).join(", ")}.`,
        );
        return;
      }
    }
    await io.sleep(POLL_MS);
    try {
      view = await io.view();
      if (toldDown) io.print("The dashboard answers again.");
      downSince = null;
      toldDown = false;
    } catch (err) {
      view = null;
      downSince ??= io.now();
      if (!toldDown && io.now() - downSince >= DOWN_MS) {
        io.print(
          `The dashboard does not answer: ${(err as Error).message.split("\n")[0]} The watch tries again.`,
        );
        toldDown = true;
      }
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
