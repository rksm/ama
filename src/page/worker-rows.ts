import { agentName } from "../view/agent-links.ts";
import type { TeamMember } from "../view/team.ts";
import { agentAge } from "../view/view.ts";
import { esc } from "./html.ts";

export function workerId(text: string): string | undefined {
  const value = text.trim().replace(/^\[.*\]\((ama:[^)]+)\)$/, "$1");
  const name = agentName(value.startsWith("ama:") ? value : `ama:${value}`);
  return name?.includes(":") ? name.split("#")[0] : undefined;
}

export interface WorkerView {
  filter: string;
  folded: string[];
  expanded: string[];
}

function groupOf(worker: TeamMember, now: number): string {
  if (worker.request || worker.followUp || worker.state === "Blocked")
    return "attention";
  if (worker.closed || (!worker.active && now - worker.at >= 86_400_000))
    return "quiet";
  return `topic ${worker.topic}`;
}

/** Searching looks through folds. Clearing the filter restores the previous folds. */
export function workerRows(
  team: TeamMember[],
  view: WorkerView,
  current: string,
  now: number,
) {
  const query = view.filter.trim().toLowerCase();
  const matches = !query
    ? team
    : team.filter((m) =>
        [
          m.name,
          m.id,
          m.topic,
          m.work,
          m.state,
          m.next,
          m.request,
          m.result?.text,
          m.followUp?.text,
        ].some((value) => value?.toLowerCase().includes(query)),
      );
  const groups = Map.groupBy(matches, (m) => groupOf(m, now));
  const order = [...groups.keys()]
    .filter((key) => key.startsWith("topic "))
    .sort((a, b) => a.localeCompare(b));
  const rows = [];
  for (const key of ["attention", ...order, "quiet"]) {
    const group = groups.get(key);
    if (!group) continue;
    const topic = key.startsWith("topic ") ? key.slice(6) : "";
    const title =
      key === "attention"
        ? "Attention"
        : key === "quiet"
          ? "Quiet or closed"
          : topic || "Unassigned";
    const open = !view.folded.includes(query ? `filter ${key}` : key);
    const heading = esc(key);
    rows.push(`<div class="topic${key === "attention" ? " urgent" : ""}" data-header data-key="${heading}" data-group="${heading}">
      <button type="button" data-fold aria-expanded="${open}" aria-label="Fold or expand ${esc(title)}"></button><strong>${esc(title)}</strong><span class="count">${group.length}</span>${topic ? '<button type="button" class="link action" data-command="rename-topic">Rename</button>' : ""}</div>`);
    if (!open) continue;
    // Leave the roster in a stable order as work begins and ends.
    for (const worker of group.sort(
      (a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id),
    )) {
      const { id, name, state, at, work, next, request, result, followUp } =
        worker;
      const expanded = view.expanded.includes(id);
      const summary = work || result?.text || next;
      const preview =
        !expanded && summary && summary !== followUp?.text
          ? ` <span class="work">${esc(summary)}</span>`
          : "";
      const detail = (label: string, text?: string) =>
        text
          ? `<div class="detail"><span>${label}</span> ${esc(text)}</div>`
          : "";
      const report = (label: string, item: NonNullable<typeof result>) =>
        `<div class="detail" data-block="${esc(item.block)}"><button type="button" class="link" data-report="${esc(item.block)}">${label} ↗</button> ${esc(item.text)}</div>`;
      rows.push(`<div class="member${current === id ? " viewing" : ""}" data-key="${esc(id)}" data-group="${heading}" title="${esc(id)}">
        <div class="worker-line"><button type="button" data-fold aria-expanded="${expanded}" aria-label="Details for ${esc(name || id)}"></button><span class="description"><strong>${esc(name || id)}</strong>${preview}</span><span class="state${worker.active ? " running" : ""}">${esc(state)}</span><span class="age">${at ? esc(agentAge(at, now)) : ""}</span></div>
        ${request ? `<div class="detail urgent">${esc(request)}</div>` : ""}
        ${followUp ? report("Follow up", followUp) : ""}
        ${
          expanded
            ? detail("Work", work) +
              detail("Next", next) +
              (result && result.block !== followUp?.block
                ? report("Result", result)
                : "") +
              detail(worker.topic || "Unassigned", id)
            : ""
        }
        ${
          expanded
            ? `<div class="actions">
          <button type="button" class="link" data-command="visit-worker">Open</button>
          <button type="button" class="link" data-command="move-worker">Move</button>
          ${worker.linked ? '<button type="button" class="link" data-command="unlink-worker">Unlink</button>' : ""}
          ${followUp ? '<button type="button" class="link" data-command="dismiss-report">Dismiss</button>' : ""}
        </div>`
            : ""
        }
      </div>`);
    }
  }
  return { count: matches.length, html: rows.join("") };
}
