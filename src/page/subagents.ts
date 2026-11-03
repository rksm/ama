// The order of the Subagents list on the conversation page. The server lists
// an agent's subagents oldest first, and a nested one names the subagent
// that started it. The list shows each subagent right after the one that
// started it, one level further in.

import type { Subagent } from "../conversation/subagents.ts";

export interface SubagentRow {
  subagent: Subagent;
  /** 0 for a subagent of the agent, 1 for one that a subagent started, and so on. */
  level: number;
}

/** The subagents in list order, each followed by the ones it started. */
export function subagentRows(list: Subagent[]): SubagentRow[] {
  const listed = new Set(list.map((s) => s.id));
  const rows: SubagentRow[] = [];
  const placed = new Set<string>();
  const place = (subagent: Subagent, level: number) => {
    if (placed.has(subagent.id)) return;
    placed.add(subagent.id);
    rows.push({ subagent, level });
    for (const child of list) {
      if (child.parent === subagent.id) place(child, level + 1);
    }
  };
  for (const s of list) {
    if (s.parent === null || !listed.has(s.parent)) place(s, 0);
  }
  // Records that name each other as parents have no first one. They go last.
  for (const s of list) place(s, 0);
  return rows;
}
