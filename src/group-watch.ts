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
  conversationAddress,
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
   * The last event, null before the first: a need by its key, an end of a
   * turn by the record's seq, or the close. So the next need and the next
   * end print, also when no poll saw the turn between them.
   */
  event: { need: string } | { finished: number } | "closed" | null;
  /** The watch told that it cannot see the agent, and has not seen it since. */
  unreachable: boolean;
  /** A watch saw the agent, so a lookup that finds none means a close. */
  known: boolean;
  /** The watch told the Needs you set by hand that stands now. */
  mark: boolean;
}

/** What one poll shows of an agent. */
type Look =
  /** Its machine connects, as after a restart of the dashboard: the view knows nothing yet. */
  | { kind: "unknown" }
  | { kind: "unreachable"; why: string }
  | ({ kind: "needs-you"; need: string; asks: string } & Listed)
  /** Robert set Needs you by hand, which holds until the next summary. */
  | ({ kind: "marked" } & Listed)
  /** A turn runs, a prompt waits in the queue, or a task in the background. */
  | ({ kind: "busy" } & Listed)
  /** Idle with nothing left: `ready` once a summary that may say Needs you can no longer come. */
  | ({ kind: "idle"; seq: number; ready: boolean } & Listed)
  | { kind: "closed" };

/** A look of an agent that the view lists: whether a Needs you set by hand stands. */
type Listed = { marked: boolean };

/** A watched agent, by its dashboard name, "<machine label>:<agent ID>". */
interface Watched {
  name: string;
  machine: string;
  id: string;
  /** The agent's name for its link, or its ID. */
  title: string;
  told: Told;
  /** Since when this watch sees the agent idle with nothing left, after which turn, or null. */
  idle: { since: number; seq: number } | null;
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
          if (before) agent.told = before;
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
          `${(err as Error).message.split("\n")[0]?.replace(/\.$/, "")}. The watch tries again.`,
        );
        toldDown = true;
      }
      continue;
    }
    downSince = null;
    toldDown = false;
    const agents = group;
    for (const [i, agent] of agents.entries()) {
      const line = tell(agent, looks[i] as Look, io.now());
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
        `Done: ${all} ended: ${agents.map((a) => `${link(a)} ${a.told.event === "closed" ? "closed" : "finished"}`).join(", ")}.`,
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
      told: {
        event: null,
        unreachable: false,
        known: agent !== undefined,
        mark: false,
      },
      idle: null,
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
  const listed = agentsOf(view).get(agent.name);
  const told = agent.told;
  // A close holds until a poll sees the agent again, as after a resume,
  // also while its machine is away.
  if (!listed && told.event === "closed") return { kind: "closed" };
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
  if (!listed) {
    const found = await io.address(agent.machine, agent.id);
    // The route also finds an agent of the same ID on another machine.
    const open = conversationAddress(agent.machine, agent.id);
    const address =
      found?.startsWith("/agents/") && found !== open ? null : found;
    if (address === open) {
      if (!told.known)
        throw new WatchError(
          `${agent.name} is a sub-agent, which the dashboard hides while "Show sub-agents" is off`,
        );
      return {
        kind: "unreachable",
        why: `the dashboard hides it as a sub-agent while "Show sub-agents" is off`,
      };
    }
    if (address === null) {
      // A record that the machine cannot read leaves the list too, and the
      // machine's error names it (followMachine in src/server/records.ts).
      if (
        machine.error?.includes(
          `cannot read the record of the agent ${agent.id}:`,
        )
      )
        return {
          kind: "unreachable",
          why: `${agent.machine} reports: ${machine.error}`,
        };
      // A closed worker leaves no entry on the Recently closed page, so
      // only an agent that a watch saw closed.
      if (!told.known) throw new WatchError(`no agent ${agent.name}`);
    }
    return { kind: "closed" };
  }
  const marked =
    listed.status === "needs_you" && listed.manualStatus === "needs_you";
  if (listed.question)
    return {
      kind: "needs-you",
      need: `request ${listed.question.callId}`,
      asks: `asks: ${askText(listed.question)}`,
      marked,
    };
  if (
    listed.state !== "idle" ||
    listed.queued > 0 ||
    listed.background.length > 0
  )
    return { kind: "busy", marked };
  // A status set by hand holds until the next summary, as on the page, also
  // over the agent's turns.
  if (marked) return { kind: "marked", marked };
  // A summary from before the agent's last turn says nothing of it. The
  // record's count names the turn, also across a restart of the server.
  const need = `status ${listed.seq}`;
  if (
    listed.status === "needs_you" &&
    !listed.outdated &&
    // Right after a restart, the server knows no last activity yet, and
    // cannot tell a summary from before the agent's last activity. A need
    // that the watch told for this turn holds meanwhile.
    (listed.lastActivity !== null ||
      JSON.stringify(told.event) === JSON.stringify({ need }))
  )
    return {
      kind: "needs-you",
      need,
      asks: listed.next ? `says: ${listed.next}` : "shows Needs you",
      marked,
    };
  // A summary that may say Needs you can still come, or the server cannot
  // tell yet whether the one it has says so.
  const summaryComes =
    listed.progress !== null ||
    (listed.status === "needs_you" && listed.lastActivity === null) ||
    (view.autoSummaries &&
      listed.error === null &&
      (listed.outdated || listed.summarizedAt === null));
  // A turn that no poll saw starts a new idle spell.
  const since = agent.idle?.seq === listed.seq ? agent.idle.since : io.now();
  return {
    kind: "idle",
    marked,
    seq: listed.seq,
    ready: !summaryComes || io.now() - since >= SUMMARY_WAIT_MS,
  };
}

/** Takes what the poll shows of the agent, and returns the line that tells Robert of a change, or null. */
function tell(agent: Watched, seen: Look, now: number): string | null {
  const told = agent.told;
  if (seen.kind !== "idle") agent.idle = null;
  agent.ended = seen.kind === "closed";
  if (seen.kind === "unknown") return null;
  if (seen.kind === "unreachable") {
    if (told.unreachable) return null;
    told.unreachable = true;
    return `Unreachable: ${link(agent)}: ${seen.why}.`;
  }
  told.unreachable = false;
  if (seen.kind !== "closed") {
    // The machine lists the agent, as after a resume.
    told.known = true;
    if (told.event === "closed") told.event = null;
    if (!seen.marked) told.mark = false;
  }
  let event: Told["event"];
  let line: string;
  if (seen.kind === "busy") return null;
  if (seen.kind === "marked") {
    // A mark is told once while it stands, apart from the other events.
    if (told.mark) return null;
    told.mark = true;
    return `Needs you: ${link(agent)} shows Needs you, set by hand`;
  }
  if (seen.kind === "needs-you") {
    event = { need: seen.need };
    line = `Needs you: ${link(agent)} ${seen.asks}`;
  } else if (seen.kind === "closed") {
    event = "closed";
    line = `Closed: ${link(agent)}.`;
  } else {
    // Claude can name a background task as ended a moment before the turn
    // that its notice starts, so an idle agent ends at the second look.
    agent.ended = agent.idle?.seq === seen.seq && seen.ready;
    if (agent.idle?.seq !== seen.seq)
      agent.idle = { since: now, seq: seen.seq };
    if (!agent.ended) return null;
    event = { finished: seen.seq };
    line = `Finished: ${link(agent)} ended its turn, with nothing queued or in the background.`;
  }
  if (JSON.stringify(event) === JSON.stringify(told.event)) return null;
  told.event = event;
  return line;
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
