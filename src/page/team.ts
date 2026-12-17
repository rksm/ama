// The lead's workers are agents with their own conversations. Harness
// subagents belong to the separate subagents menu.
import { agentName, agentParts } from "../view/agent-links.ts";
import type { CitedText } from "../view/meta.ts";
import type { TeamMember } from "../view/team.ts";
import type { TeamSource } from "../view/team-digest.ts";
import { agentAge, closedAddress, conversationAddress } from "../view/view.ts";
import { esc, fmt } from "./html.ts";

export function workerId(text: string): string | undefined {
  const value = text.trim().replace(/^\[.*\]\((ama:[^)]+)\)$/, "$1");
  const name = agentName(value.startsWith("ama:") ? value : `ama:${value}`);
  return name?.includes(":") ? name.split("#")[0] : undefined;
}

/** The frame resolves the agent again on click, even after a close or resume. */
export function workerSource({ worker, block }: TeamSource) {
  const agent = agentParts(worker);
  return {
    name: `${worker}#${block}`,
    href: `${conversationAddress(agent.machine, agent.id)}?worker=1#block=${encodeURIComponent(block)}`,
  };
}

function rename(topic: string): string {
  return topic
    ? `<button type="button" data-rename="${esc(topic)}" aria-label="Rename topic ${esc(topic)}">Rename</button>`
    : "";
}

function row(worker: TeamMember, now: number, attention = false): string {
  const { id, name, state, topic, at, work, next, result, request, followUp } =
    worker;
  const agent = agentParts(id);
  const href = worker.closed
    ? closedAddress(agent.machine, agent.id)
    : `${conversationAddress(agent.machine, agent.id)}?worker=1`;
  const evidence = (citation: CitedText) =>
    `<a href="${esc(href)}#block=${encodeURIComponent(citation.block)}">${fmt(citation.text)}</a>`;
  const resultLine =
    result && result.block !== followUp?.block
      ? `<p>Result · ${evidence(result)}</p>`
      : "";
  const button = (action: string, label: string) =>
    `<button type="button" data-team="${action}" aria-label="${label} · ${esc(name || id)}">${label}</button>`;
  return `<div data-worker="${esc(id)}">
    <details>
      <summary><span class="worker-line">
        <a href="${esc(href)}" title="${esc(id)}">${esc(name || id)}</a>
        <span class="${worker.active ? "worker-active" : ""}">${esc(state)}</span>
        <span class="worker-work">${esc(work || result?.text || next || "")}</span>
        <span>${at ? esc(agentAge(at, now)) : ""}</span>
      </span></summary>
      <div class="worker-info">
        ${work ? `<p>${fmt(work)}</p>` : ""}
        ${next ? `<p>Next · ${fmt(next)}</p>` : ""}
        ${attention ? "" : resultLine}
        <div>${esc(id)} · ${esc(topic || "Unassigned")} ${attention ? rename(topic) : ""}
          ${button("move", "Move to topic")} ${worker.linked ? button("remove", "Remove link") : ""}
        </div>
      </div>
    </details>
    ${request ? `<p class="worker-request">${fmt(request)}</p>` : ""}
    ${attention ? resultLine : ""}
    ${followUp ? `<p>Follow up · ${evidence(followUp)} ${button("dismiss", "Dismiss")}</p>` : ""}
  </div>`;
}

export function workerList(team: TeamMember[], now: number) {
  const attention: TeamMember[] = [];
  const recent: TeamMember[] = [];
  const quiet: TeamMember[] = [];
  for (const member of team.toSorted((a, b) => a.id.localeCompare(b.id))) {
    if (member.request || member.followUp || member.state === "Blocked")
      attention.push(member);
    else if (member.closed || (!member.active && now - member.at >= 86_400_000))
      quiet.push(member);
    else recent.push(member);
  }
  function topics(members: TeamMember[]) {
    const groups = Map.groupBy(members, (m) => m.topic);
    return [...groups]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(
        ([topic, group]) =>
          `<h3>${esc(topic || "Unassigned")} ${rename(topic)}</h3>${group.map((m) => row(m, now)).join("")}`,
      )
      .join("");
  }
  const first = attention.length
    ? `<h3 class="worker-request">Attention</h3>${attention.map((m) => row(m, now, true)).join("")}`
    : "";
  const last = quiet.length
    ? `<details class="worker-quiet"><summary>Quiet or closed · ${quiet.length}</summary>${topics(quiet)}</details>`
    : "";
  return {
    count: `${team.length}${attention.length ? ` · Attention ${attention.length}` : ""}`,
    html: first + topics(recent) + last,
  };
}

/** Keep the view's folds while the live stream updates a worker or moves it to Attention. */
export function workerPanel(section: HTMLDetailsElement) {
  const list = section.querySelector(".worker-list") as HTMLElement;
  const summary = section.querySelector("summary") as HTMLElement;
  let previous = "";
  return (team: TeamMember[]) => {
    const { count, html } = workerList(team, Date.now());
    summary.textContent = `Workers · ${count}`;
    if (previous === html) return;
    previous = html;
    const open = new Set(
      [
        ...list.querySelectorAll<HTMLElement>(
          "[data-worker]:has(> details[open])",
        ),
      ].map((node) => node.dataset.worker),
    );
    const quiet = list.querySelector(".worker-quiet[open]");
    const focused = list.querySelector<HTMLElement>(":focus");
    const id = focused?.closest<HTMLElement>("[data-worker]")?.dataset.worker;
    list.innerHTML = html;
    if (quiet) list.querySelector(".worker-quiet")?.setAttribute("open", "");
    for (const node of list.querySelectorAll<HTMLElement>("[data-worker]")) {
      if (open.has(node.dataset.worker))
        node.querySelector("details")?.setAttribute("open", "");
      if (focused && id === node.dataset.worker) {
        const match = [
          ...node.querySelectorAll<HTMLElement>("summary,button,a"),
        ].find((el) => el.isEqualNode(focused));
        (match ?? node.querySelector("summary"))?.focus({
          preventScroll: true,
        });
      }
    }
  };
}
