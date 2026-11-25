// `ama watch`: watches a group of agents through the dashboard, for an
// agent's background monitor, such as Claude Code's Monitor (CLIPPY.org,
// "The group watch"). Each line that it prints is one event: an agent that
// needs Robert, finishes, closes, or cannot be seen. Once every agent of the
// group finished or closed, it prints one line for the whole group and ends.
//
// Each agent keeps what the watch told about it apart from what the watch
// sees now. A line prints only when what it sees differs from what it told,
// so a state that stays prints nothing again, also after an outage of the
// dashboard or of the agent's machine.
//
// The runner's facts come first: a request that waits for an answer, a
// turn that runs, a prompt in the queue, and what the harness runs in the
// background. An idle agent with none of these needs Robert when the
// dashboard shows it as Needs you, by hand or by a summary of its last
// turn, as when it asks in its reply which option to take. Otherwise it
// finished, as for `ama agent wait`, once a second poll still sees it so,
// and while the "auto" switch is on, once its summary came or a while
// passed.
//
// A monitor ends after a while, Claude Code's after 30 minutes at most, and
// the agent starts the watch again. So the watch keeps what it told in a
// file of the runtime folder, by the agent that runs it and the group
// (fileMemory), and a new watch of the same group starts from it. Only what
// the watch told goes there: the new watch looks at each agent afresh. The
// file goes when the group ends, and with the runtime folder at the latest.

import { createHash } from "node:crypto";
import { mkdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { runtimeDir } from "./runner/paths.ts";
import { writeWhole } from "./runner/record.ts";
import {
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

/** What the watch told about an agent, which the memory keeps. */
export interface Told {
  /**
   * The last event: a need by its key, so that the next need prints, or the
   * agent's end. Null before the first, and once the agent works again.
   */
  event: { need: string } | "finished" | "closed" | null;
  /** The watch told that it cannot see the agent, and has not seen it since. */
  unreachable: boolean;
}

/** What one poll shows of an agent. */
type Look =
  /** Its machine connects, as after a restart of the dashboard: the view knows nothing yet. */
  | { kind: "unknown" }
  | { kind: "unreachable"; why: string }
  | { kind: "needs-you"; need: string; asks: string }
  /** A turn runs, a prompt waits in the queue, or a task in the background. */
  | { kind: "busy" }
  /** Idle with nothing left: `ready` once a summary that may say Needs you can no longer come. */
  | { kind: "idle"; ready: boolean }
  | { kind: "closed" };

/** A watched agent, by its dashboard name, "<machine label>:<agent ID>". */
interface Watched {
  name: string;
  machine: string;
  id: string;
  /** The agent's name for its link, or its ID. */
  title: string;
  /** This watch or an earlier one saw the agent, so a lookup that finds none means a close. */
  known: boolean;
  told: Told;
  /** Since when this watch sees the agent idle with nothing left, or null. */
  idleSince: number | null;
  /** This watch saw the agent end: closed, or idle at a second look with no summary to come. */
  ended: boolean;
}

export interface WatchIo {
  /** GET /api/agents for every agent. Throws when the dashboard fails. */
  view(): Promise<AgentsJson>;
  /** Where the dashboard shows the agent (GET …/address), or null when no machine has it. */
  address(machine: string, id: string): Promise<string | null>;
  print(line: string): void;
  sleep(ms: number): Promise<void>;
  now(): number;
  /** What an earlier watch of the group told, by agent. */
  recall(group: readonly string[]): Promise<Record<string, Told>>;
  /** Keeps what the watch told, or forgets it with null. */
  remember(
    group: readonly string[],
    told: Record<string, Told> | null,
  ): Promise<void>;
}

/** A name that fits no agent, which exits with 2. */
export class WatchError extends Error {}

/** Why a name of `ama watch` cannot name an agent, or null. The dashboard checks the rest. */
export function nameError(name: string): string | null {
  return splitName(name)
    ? null
    : `watch takes MACHINE:ID, such as storm:quiet-otter-k7m2x, not "${name}"`;
}

/**
 * Watches the agents of `names`, each "<machine>:<agent ID>", until all of
 * them finished or closed. Throws a WatchError for a name that fits no
 * agent, as soon as the dashboard can tell.
 */
export async function watchGroup(
  names: readonly string[],
  io: WatchIo,
): Promise<void> {
  let group: Watched[] | null = null;
  let kept = "";
  let downSince: number | null = null;
  let toldDown = false;
  for (let first = true; ; first = false) {
    if (!first) await io.sleep(POLL_MS);
    // A poll counts only as a whole: when the view or a lookup fails,
    // every agent keeps its state, as across a restart of the server.
    let looks: Look[];
    try {
      const view = await io.view();
      if (!group) {
        group = resolve(names, view);
        const told = await io.recall(group.map((a) => a.name));
        for (const agent of group) {
          const before = told[agent.name];
          if (before) Object.assign(agent, { told: before, known: true });
        }
        kept = JSON.stringify(told);
      }
      looks = [];
      for (const agent of group) looks.push(await look(agent, view, io));
    } catch (err) {
      if (err instanceof WatchError) throw err;
      downSince ??= io.now();
      if (!toldDown && io.now() - downSince >= DOWN_MS) {
        io.print(
          `The dashboard does not answer: ${(err as Error).message.split("\n")[0]} The watch tries again.`,
        );
        toldDown = true;
      }
      continue;
    }
    downSince = null;
    toldDown = false;
    const agents = group;
    const progress = () => {
      const ended = agents.filter((a) => a.ended).length;
      return `${ended} of ${agents.length} done`;
    };
    for (const [i, agent] of agents.entries()) {
      const line = tell(agent, looks[i] as Look, io.now(), progress);
      if (line) io.print(line);
    }
    const groupNames = agents.map((a) => a.name);
    const told = Object.fromEntries(agents.map((a) => [a.name, a.told]));
    if (JSON.stringify(told) !== kept) {
      await io.remember(groupNames, told);
      kept = JSON.stringify(told);
    }
    if (agents.every((a) => a.ended)) {
      const all =
        agents.length === 1
          ? "the watched agent"
          : `all ${agents.length} watched agents`;
      io.print(
        `Done: ${all} ended: ${agents.map((a) => `${link(a)} ${a.told.event}`).join(", ")}.`,
      );
      await io.remember(groupNames, null);
      return;
    }
  }
}

/** The group's agents under their dashboard names. */
function resolve(names: readonly string[], view: AgentsJson): Watched[] {
  const listed = agentsOf(view);
  const group: Watched[] = [];
  for (const given of names) {
    const [machineName = "", id = ""] = splitName(given) ?? [];
    const machine = findMachine(view.machines, machineName);
    if (!machine) throw new WatchError(`no machine "${machineName}"`);
    const name = `${machine.label}:${id}`;
    if (group.some((a) => a.name === name)) continue;
    const agent = listed.get(name);
    group.push({
      name,
      machine: machine.label,
      id,
      title: agent?.name ?? id,
      known: agent !== undefined,
      told: { event: null, unreachable: false },
      idleSince: null,
      ended: false,
    });
  }
  return group;
}

/** What the view says about the agent now. Throws a WatchError for an agent that no machine has, nor ever had. */
async function look(
  agent: Watched,
  view: AgentsJson,
  io: WatchIo,
): Promise<Look> {
  const machine = view.machines.find((m) => m.label === agent.machine);
  if (machine?.status === "connecting") return { kind: "unknown" };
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
    if (agent.told.event === "closed") return { kind: "closed" };
    // A record that the machine cannot read leaves the list too, and the
    // machine names it in its error.
    if (machine.error)
      return {
        kind: "unreachable",
        why: `${agent.machine} reports: ${machine.error}`,
      };
    // A closed worker leaves no entry on the Recently closed page, so only
    // an agent that its machine still lists is open.
    const address = await io.address(agent.machine, agent.id);
    if (address?.startsWith("/agents/")) {
      if (!agent.known)
        throw new WatchError(
          `${agent.name} is a sub-agent, which the dashboard hides while "Show sub-agents" is off`,
        );
      return {
        kind: "unreachable",
        why: `the dashboard hides it as a sub-agent while "Show sub-agents" is off`,
      };
    }
    if (address === null && !agent.known)
      throw new WatchError(`no agent ${agent.name}`);
    agent.known = true;
    return { kind: "closed" };
  }
  agent.known = true;
  if (listed.question)
    return {
      kind: "needs-you",
      need: `request ${listed.question.callId}`,
      asks: `asks: ${askText(listed.question)}`,
    };
  if (
    listed.state !== "idle" ||
    listed.queued > 0 ||
    listed.background.length > 0
  )
    return { kind: "busy" };
  // A summary from before the agent's last turn says nothing of it, but a
  // status set by hand holds until the next summary, as on the page. The
  // record's count names the turn, also across a restart of the server.
  if (
    listed.status === "needs_you" &&
    (listed.manualStatus === "needs_you" || !listed.outdated)
  )
    return {
      kind: "needs-you",
      need: `status ${listed.seq}`,
      asks: listed.next ? `says: ${listed.next}` : "shows Needs you",
    };
  const summaryComes =
    listed.progress !== null ||
    (view.autoSummaries &&
      listed.error === null &&
      (listed.outdated || listed.summarizedAt === null));
  const since = agent.idleSince ?? io.now();
  return {
    kind: "idle",
    ready: !summaryComes || io.now() - since >= SUMMARY_WAIT_MS,
  };
}

/** Takes what the poll shows of the agent, and returns the line that tells Robert of a change, or null. */
function tell(
  agent: Watched,
  seen: Look,
  now: number,
  progress: () => string,
): string | null {
  if (seen.kind === "unknown") return null;
  const told = agent.told;
  if (seen.kind !== "idle") agent.idleSince = null;
  agent.ended = seen.kind === "closed";
  if (seen.kind === "unreachable") {
    if (told.unreachable) return null;
    told.unreachable = true;
    return `Unreachable: ${link(agent)}: ${seen.why}.`;
  }
  told.unreachable = false;
  switch (seen.kind) {
    case "needs-you":
      if (typeof told.event === "object" && told.event?.need === seen.need)
        return null;
      told.event = { need: seen.need };
      return `Needs you: ${link(agent)} ${seen.asks}`;
    case "busy":
      // The next end is a new one, and prints again.
      told.event = null;
      return null;
    case "closed":
      if (told.event === "closed") return null;
      told.event = "closed";
      return `Closed: ${link(agent)} (${progress()}).`;
    case "idle": {
      // Claude can name a background task as ended a moment before the
      // turn that its notice starts, so an idle agent ends at the second
      // look.
      agent.ended = agent.idleSince !== null && seen.ready;
      agent.idleSince ??= now;
      if (!agent.ended || told.event === "finished") return null;
      told.event = "finished";
      return `Finished: ${link(agent)} ended its turn, with nothing queued or in the background (${progress()}).`;
    }
  }
}

/** The agent as an agent link, which the dashboard follows (BRIEF.org, "Agent links"). */
const link = (agent: Watched) =>
  `[${agent.title.replace(/[[\]]/g, "")}](ama:${agent.name})`;

function agentsOf(view: AgentsJson) {
  return new Map(
    view.groups.flatMap((g) => g.agents).map((a) => [a.id, a] as const),
  );
}

/**
 * What a group's watch told, in a file of the runtime folder, by the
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
    async remember(group, told) {
      const path = file(group);
      if (!path) return;
      if (told === null) return rm(path, { force: true });
      await mkdir(join(path, ".."), { recursive: true, mode: 0o700 });
      // The monitor can kill the watch in the middle of a write.
      await writeWhole(path, told);
    },
  };
}
