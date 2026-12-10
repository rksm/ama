// The buffer menu, as Emacs's switch-to-buffer with Helm (BRIEF.org,
// "Frame and buffers"): the palette's list of the buffers that a window can show.
// It lists the overview, the Recently closed page, every open agent, the
// agents closed in the last 7 days, each Claude subagent that a window of
// the tab showed while its agent is open, and each routine editor that a
// window of the tab showed, in buffers.ts's rankBuffers
// order, and in sections, as Helm's helm-multi-files: Recent holds the
// buffers shown before, and the others go into their kind's section. The
// frame opens it for C-x b and C-x 4 b, and shows the pick. It opens at
// once, and the closed agents join it when the server lists them. s-R
// opens it again, with the tab's buffers then. The prompt box's C-x i
// lists the agents with the same entries (agentEntries).

import { errorMessage } from "../shared/errors.ts";
import type { ClosedAgentJson, ClosedAgentsJson } from "../view/closed.ts";
import {
  ALL_STATUSES,
  aiOnly,
  buildView,
  conversationAddress,
  DEFAULT_FILTERS,
  isUnread,
  type Row,
  STATUS,
  shortAge,
} from "../view/view.ts";
import { logSpecOfBufferPath, logTargetLabel } from "./agent-links.ts";
import {
  type BufferKind,
  bufferKind,
  closedRecently,
  conversationAgent,
  rankBuffers,
} from "./buffers.ts";
import { echo } from "./keyboard.ts";
import { openPalette, type ShownEntry, updatePalette } from "./palette.ts";
import { storeState } from "./store.ts";

/** An entry's line: what a "·" joins of `parts` that are there. */
export const line = (...parts: (string | false | null | undefined)[]) =>
  parts.filter(Boolean).join(" · ");

/** The sections in their order: Recent, and then one per kind of buffer. */
const SECTIONS = ["Recent", "Agents", "Pages", "Closed", "Subagents", "Logs"];
const KIND_SECTION: Record<BufferKind, string> = {
  agent: "Agents",
  overview: "Pages",
  "recently-closed": "Pages",
  stats: "Pages",
  quota: "Pages",
  routines: "Pages",
  "routines-timeline": "Pages",
  routine: "Pages",
  "routine-new": "Pages",
  "routine-edit": "Pages",
  search: "Pages",
  notes: "Pages",
  status: "Pages",
  "status-log": "Logs",
  "closed-agent": "Closed",
  subagent: "Subagents",
};

/**
 * Opens the buffer menu, and calls `pick` with the address of the buffer
 * that Robert picks. `recent` is the tab's recent order, and `shown` the
 * buffers that a window shows. `resume` opens the menu again for
 * resume-list, as the frame's command does.
 */
export function openBufferMenu(
  placeholder: string,
  recent: readonly string[],
  shown: ReadonlySet<string>,
  pick: (address: string) => void,
  resume: () => void,
): void {
  const now = Date.now();
  const page = { text: "Page" };
  const entries = new Map<string, ShownEntry>([
    ["/", { label: "Overview", detail: "All agents", chip: page }],
    [
      "/closed",
      {
        label: "Recently closed",
        detail: "The agents that closed",
        chip: page,
      },
    ],
    [
      "/stats",
      { label: "Stats", detail: "Numbers about the agents", chip: page },
    ],
    [
      "/quota",
      {
        label: "Quota",
        detail: "How much of the model accounts' limits is used",
        chip: page,
      },
    ],
    [
      "/routines",
      {
        label: "Routines",
        detail: "The routines' Ledger and their log book",
        chip: page,
      },
    ],
    [
      "/routines/timeline",
      {
        label: "Routines timeline",
        detail: "Past activations, watch checks, and upcoming schedules",
        chip: page,
      },
    ],
    [
      "/search",
      {
        label: "Search",
        detail: "The text of all sessions, open, closed, and outside ama",
        chip: page,
      },
    ],
    [
      "/notes",
      {
        label: "Notes",
        detail: "The org files of the notes folder, as a tree beside a file",
        chip: page,
      },
    ],
    [
      "/status",
      {
        label: "Status",
        detail: "Runtime components, health, and logs",
        chip: page,
      },
    ],
  ]);

  const open: string[] = [];
  for (const { address, entry } of openAgentEntries(now)) {
    open.push(address);
    entries.set(address, entry);
  }

  // A subagent's conversation, named after its agent, standalone log
  // buffers, and the routine editors.
  for (const address of recent) {
    const kind = bufferKind(address);
    if (kind === "subagent") {
      const [agent, id] = address.split("/subagents/");
      const parent = entries.get(agent ?? "");
      if (parent)
        entries.set(address, {
          label: line(parent.label, `subagent ${id}`),
          chip: { text: "Subagent" },
          aside: conversationAgent(address)?.machine,
        });
    } else if (kind === "status-log") {
      const spec = logSpecOfBufferPath(address);
      if (spec)
        entries.set(address, {
          label: `Log: ${logTargetLabel(spec)}`,
          chip: { text: "Log" },
          aside: "machine" in spec ? spec.machine : undefined,
        });
    } else if (kind === "routine-new") {
      entries.set(address, { label: "New routine", chip: { text: "Routine" } });
    } else if (kind === "routine-edit") {
      const [, , machine = "", name = ""] = address
        .split("/")
        .map(decodeURIComponent);
      entries.set(address, {
        label: `Edit ${name}`,
        chip: { text: "Routine" },
        aside: machine,
      });
    }
  }

  // A buffer shown before is in Recent, and the buffers that a window shows
  // go last there, as rankBuffers puts them.
  const before = new Set([...recent, ...shown]);
  const sectionOf = (address: string) =>
    before.has(address)
      ? "Recent"
      : KIND_SECTION[bufferKind(address) ?? "overview"];
  const closed: string[] = [];
  const list = () => {
    const ranked = rankBuffers({ recent, shown, open, closed });
    return SECTIONS.flatMap((section) =>
      ranked
        .filter((address) => sectionOf(address) === section)
        .map((address) => ({
          ...(entries.get(address) ?? { label: address }),
          section,
          tag: shown.has(address) ? "shown" : undefined,
          run: () => pick(address),
        })),
    );
  };
  // lessismore: a resume finds its active entry only among the entries at
  // the open, so a closed agent, which comes late, gives the first entry.
  // Revisit when Robert resumes onto closed agents.
  const menu = openPalette(list(), placeholder, { resume });
  closedAgentEntries(now, true).then(
    (agents) => {
      for (const { address, entry } of agents) {
        closed.push(address);
        entries.set(address, entry);
      }
      updatePalette(menu, list());
    },
    (err) => {
      if (updatePalette(menu))
        echo(`The menu lists no closed agents: ${errorMessage(err)}`);
    },
  );
}

/**
 * An agent as the buffer menu and the prompt box's C-x i list it: the
 * address of its page, its name in an agent link (agent-links.ts), as
 * "machine:ID", and its entry. Both lists show an agent alike.
 */
export interface AgentEntry {
  address: string;
  name: string;
  entry: ShownEntry;
}

/**
 * The open agents in the overview's default order, of every status. The
 * store holds no sub-agent while "Show sub-agents" is off, since the server
 * then tracks none, so the lists hold them only while it is on.
 * lessismore: the overview's default sort and grouping, not the ones that
 * Robert picked there. Revisit when the two orders confuse him.
 */
export function openAgentEntries(now: number): AgentEntry[] {
  const view = buildView(
    storeState(),
    { ...DEFAULT_FILTERS, statuses: ALL_STATUSES },
    now,
  );
  return view.groups
    .flatMap((group) => group.rows)
    .map((row) => ({
      address: conversationAddress(row.target.label, row.agent.record.id),
      name: `${row.target.label}:${row.agent.record.id}`,
      entry: agentEntry(row, now),
    }));
}

/**
 * An open agent's entry, as the buffer menu, C-x i, and the overview's M-j
 * show it: its status as the chip, its workspace and name, its labels, its
 * machine and age, and under it the summary's work.
 */
export function agentEntry(row: Row, now: number): ShownEntry {
  const { record } = row.agent;
  return {
    label: line(row.workspaceLabel, record.name || record.id),
    chip: { text: STATUS[row.status].label, status: row.status },
    unread: isUnread(row.agent),
    labels: row.labels.map((name) => ({
      name,
      ai: aiOnly(row.agent, row.workspace).includes(name),
    })),
    aside: line(row.target.label, row.date !== null && shortAge(row.date, now)),
    detail: row.agent.summary?.summary?.work,
  };
}

/**
 * The closed agents with a conversation, newest first: with `recent`, those
 * that closedRecently names, or else all that the server lists. GET
 * /api/closed gives 100 per page, so it asks for the next page while a page
 * holds only agents that it keeps.
 */
export async function closedAgentEntries(
  now: number,
  recent: boolean,
): Promise<AgentEntry[]> {
  const found: ClosedAgentJson[] = [];
  let before: string | null = "";
  while (before !== null) {
    const query = before ? `?${new URLSearchParams({ before })}` : "";
    const res = await fetch(`/api/closed${query}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const page = (await res.json()) as ClosedAgentsJson;
    const kept = page.entries.filter(
      (agent) => !recent || closedRecently(Date.parse(agent.closedAt), now),
    );
    found.push(...kept);
    before = kept.length === page.entries.length ? page.before : null;
  }
  return found.flatMap((agent) =>
    agent.conversation
      ? [
          {
            address: agent.conversation,
            name: `${agent.machine}:${agent.agentId}`,
            entry: {
              label: line(agent.workspaceLabel, agent.name || agent.agentId),
              chip: { text: "Closed" },
              labels: agent.labels.map((name) => ({ name, ai: false })),
              aside: line(
                agent.machine,
                shortAge(Date.parse(agent.closedAt), now),
              ),
              detail: agent.work ?? undefined,
            },
          },
        ]
      : [],
  );
}
