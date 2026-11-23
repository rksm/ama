// The buffer menu, as Emacs's switch-to-buffer with Helm (WINDOWS.org,
// "Decisions"): the palette's list of the buffers that a window can show.
// It lists the overview, the Recently closed page, every open agent, the
// agents closed in the last 7 days, and each Claude subagent that a window
// of the tab showed while its agent is open, in buffers.ts's rankBuffers
// order. The frame opens it for C-x b and C-x 4 b, and shows the pick. It
// opens at once, and the closed agents join it when the server lists them.

import { errorMessage } from "../shared/errors.ts";
import type { ClosedAgentJson, ClosedAgentsJson } from "../view/closed.ts";
import {
  ALL_STATUSES,
  buildView,
  conversationAddress,
  DEFAULT_FILTERS,
  STATUS,
} from "../view/view.ts";
import { bufferKind, closedRecently, rankBuffers } from "./buffers.ts";
import { echo } from "./keyboard.ts";
import { openPalette, type ShownEntry, updatePalette } from "./palette.ts";
import { storeState } from "./store.ts";

/** An entry's line: what a "·" joins of `parts` that are there. */
const line = (...parts: (string | null | undefined)[]) =>
  parts.filter(Boolean).join(" · ");

/**
 * Opens the buffer menu, and calls `pick` with the address of the buffer
 * that Robert picks. `recent` is the tab's recent order, and `shown` the
 * buffers that a window shows.
 */
export function openBufferMenu(
  placeholder: string,
  recent: readonly string[],
  shown: ReadonlySet<string>,
  pick: (address: string) => void,
): void {
  const now = Date.now();
  const entries = new Map<string, ShownEntry>([
    ["/", { label: "Overview", detail: "All agents" }],
    ["/closed", { label: "Recently closed", detail: "The agents that closed" }],
  ]);

  // The open agents in the overview's default order, of every status. The
  // store holds no sub-agent while "Show sub-agents" is off, since the
  // server then tracks none, so the menu lists them only while it is on.
  // lessismore: the overview's default sort and grouping, not the ones that
  // Robert picked there. Revisit when the two orders confuse him.
  const view = buildView(
    storeState(),
    { ...DEFAULT_FILTERS, statuses: ALL_STATUSES },
    now,
  );
  const open: string[] = [];
  for (const row of view.groups.flatMap((group) => group.rows)) {
    const { record } = row.agent;
    const address = conversationAddress(row.target.label, record.id);
    open.push(address);
    entries.set(address, {
      label: line(row.workspaceLabel, record.name || record.id),
      detail: line(
        STATUS[row.status].label,
        row.target.label,
        row.agent.summary?.summary?.work,
      ),
    });
  }

  // A subagent's conversation, named after its agent.
  for (const address of recent) {
    if (bufferKind(address) !== "subagent") continue;
    const [agent, id] = address.split("/subagents/");
    const parent = entries.get(agent ?? "");
    if (parent)
      entries.set(address, { label: line(parent.label, `subagent ${id}`) });
  }

  const closed: string[] = [];
  const list = () =>
    rankBuffers({ recent, shown, open, closed }).map((address) => ({
      ...(entries.get(address) ?? { label: address }),
      run: () => pick(address),
    }));
  const menu = openPalette(list(), placeholder);
  closedSince(now).then(
    (agents) => {
      for (const agent of agents) {
        if (!agent.conversation) continue;
        closed.push(agent.conversation);
        entries.set(agent.conversation, {
          label: line(agent.workspaceLabel, agent.name || agent.id),
          detail: line("Closed", agent.machine, agent.work),
        });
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
 * The agents that closedRecently lists, newest first. GET /api/closed gives
 * 100 per page, so it asks for the next page while a page holds only
 * recent ones.
 */
async function closedSince(now: number): Promise<ClosedAgentJson[]> {
  const found: ClosedAgentJson[] = [];
  let before: string | null = "";
  while (before !== null) {
    const query = before ? `?${new URLSearchParams({ before })}` : "";
    const res = await fetch(`/api/closed${query}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const page = (await res.json()) as ClosedAgentsJson;
    const recent = page.entries.filter((agent) =>
      closedRecently(Date.parse(agent.closedAt), now),
    );
    found.push(...recent);
    before = recent.length === page.entries.length ? page.before : null;
  }
  return found;
}
