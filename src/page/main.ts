// The dashboard page. It keeps a copy of the server's state, updated over
// Server-Sent Events, and renders it with the filters of the one-off page.

import type { AgentView, Change, TargetInfo } from "../server/state.ts";

type Status =
  | "blocked"
  | "working"
  | "needs_you"
  | "in_progress"
  | "done"
  | "unsummarized";

const STATUS: Record<Status, { label: string; order: number }> = {
  blocked: { label: "Blocked", order: 0 },
  working: { label: "Working", order: 1 },
  needs_you: { label: "Needs you", order: 2 },
  in_progress: { label: "In progress", order: 3 },
  done: { label: "Done", order: 4 },
  unsummarized: { label: "Not summarized", order: 5 },
};
const ALL_STATUSES = Object.keys(STATUS) as Status[];

const PRESETS: Record<string, Status[]> = {
  all: ALL_STATUSES,
  open: ["blocked", "working", "needs_you", "in_progress", "unsummarized"],
  done: ["done"],
  you: ["blocked", "needs_you"],
};

/** Herdr's state wins while it is blocked or working. Otherwise the AI status shows. */
function statusOf(agent: AgentView): Status {
  const herdrStatus = agent.herdr.agent_status;
  if (herdrStatus === "blocked" || herdrStatus === "working")
    return herdrStatus;
  return agent.summary?.status ?? "unsummarized";
}

// ---------------------------------------------------------------------------
// Live state

let staleDays = 7;
const targets = new Map<
  string,
  { info: TargetInfo; agents: Map<string, AgentView> }
>();
let serverDown = false;

function apply(change: Change): void {
  if (change.type === "state") {
    staleDays = change.state.staleDays;
    targets.clear();
    for (const { agents, ...info } of change.state.targets) {
      targets.set(info.id, {
        info,
        agents: new Map(agents.map((a) => [a.herdr.pane_id, a])),
      });
    }
    // A saved filter for a machine that is gone would hide every agent.
    if (!targets.has(view.machine)) view.machine = "all";
  } else if (change.type === "target") {
    const target = targets.get(change.target.id);
    if (target) target.info = change.target;
  } else {
    const target = targets.get(change.target);
    if (!target) return;
    for (const agent of change.upsert)
      target.agents.set(agent.herdr.pane_id, agent);
    for (const paneId of change.remove) target.agents.delete(paneId);
  }
}

const events = new EventSource("/api/events");
events.onmessage = (e) => {
  serverDown = false;
  apply(JSON.parse(e.data) as Change);
  scheduleRender();
};
// EventSource reconnects by itself. On reconnect, the server sends the full state again.
events.onerror = () => {
  serverDown = true;
  scheduleRender();
};

// ---------------------------------------------------------------------------
// View settings, kept in localStorage

type Sort = "date-desc" | "date-asc" | "status" | "workspace";
type Group = "workspace" | "status" | "machine" | "none";
interface View {
  statuses: Status[];
  group: Group;
  sort: Sort;
  machine: string;
  hideStale: boolean;
  theme: "auto" | "light" | "dark";
}

const STORAGE_KEY = "herdr-dashboard-view";
const DEFAULTS: View = {
  statuses: ALL_STATUSES,
  group: "workspace",
  sort: "date-desc",
  machine: "all",
  hideStale: false,
  theme: "auto",
};
let view: View = { ...DEFAULTS };
try {
  const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "null");
  if (saved) view = { ...DEFAULTS, ...saved };
} catch {
  // Storage is unavailable: use the defaults.
}
let statuses = new Set(view.statuses);
let query = "";

function save(): void {
  view.statuses = [...statuses];
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(view));
  } catch {
    // Storage is unavailable: the settings last until the page reloads.
  }
}

// ---------------------------------------------------------------------------
// Rendering

interface Row {
  target: TargetInfo;
  agent: AgentView;
  status: Status;
  workspace: string;
  /** Last activity in ms since the epoch, or null when unknown. */
  date: number | null;
}

function allRows(): Row[] {
  const rows: Row[] = [];
  for (const { info, agents } of targets.values()) {
    for (const agent of agents.values()) {
      const workspace =
        info.workspaces.find((w) => w.id === agent.herdr.workspace_id)?.label ??
        agent.herdr.workspace_id;
      rows.push({
        target: info,
        agent,
        status: statusOf(agent),
        workspace,
        date: agent.lastActivity,
      });
    }
  }
  return rows;
}

const isStale = (row: Row) =>
  row.date !== null && (Date.now() - row.date) / 86_400_000 > staleDays;

/** Newest first; unknown dates last. */
const byDateDesc = (a: Row, b: Row) =>
  (b.date ?? -Infinity) - (a.date ?? -Infinity);

const COMPARE: Record<Sort, (a: Row, b: Row) => number> = {
  "date-desc": byDateDesc,
  "date-asc": (a, b) => (a.date ?? Infinity) - (b.date ?? Infinity),
  status: (a, b) =>
    STATUS[a.status].order - STATUS[b.status].order || byDateDesc(a, b),
  workspace: (a, b) =>
    a.target.label.localeCompare(b.target.label) ||
    a.workspace.localeCompare(b.workspace) ||
    byDateDesc(a, b),
};

const GROUP_KEY: Record<Exclude<Group, "none">, (row: Row) => string> = {
  workspace: (row) => `${row.target.label} · ${row.workspace}`,
  status: (row) => STATUS[row.status].label,
  machine: (row) => row.target.label,
};

function visible(rows: Row[]): Row[] {
  const q = query.trim().toLowerCase();
  return rows.filter(
    (row) =>
      statuses.has(row.status) &&
      (view.machine === "all" || row.target.id === view.machine) &&
      !(view.hideStale && isStale(row)) &&
      (!q || searchText(row).includes(q)),
  );
}

function searchText({ agent, workspace }: Row): string {
  const { herdr, summary } = agent;
  return [
    workspace,
    herdr.pane_id,
    herdr.name,
    herdr.agent,
    herdr.terminal_title_stripped,
    herdr.cwd,
    summary?.work,
    summary?.next,
  ]
    .join(" ")
    .toLowerCase();
}

const esc = (s: unknown) =>
  String(s).replace(
    /[&<>"]/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c] ?? c,
  );
/** Escapes text and shows `backticks` as code, as the one-off page did. */
const fmt = (s: string) => esc(s).replace(/`([^`]+)`/g, "<code>$1</code>");
const when = (ms: number) =>
  new Date(ms).toLocaleString("en-GB", {
    weekday: "short",
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });

function age(ms: number): string {
  const minutes = (Date.now() - ms) / 60_000;
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${Math.round(minutes)} min ago`;
  if (minutes < 24 * 60) return `${Math.round(minutes / 60)} h ago`;
  return `${Math.round(minutes / (24 * 60))} d ago`;
}

function badge(status: Status): string {
  return `<span class="badge s-${status}">${STATUS[status].label}</span>`;
}

function rowHtml(row: Row): string {
  const { herdr, summary } = row.agent;
  const stale = isStale(row);
  const classes = [
    "agent",
    stale ? "stale" : "",
    row.target.status === "offline" ? "offline" : "",
  ].join(" ");
  const links = (summary?.links ?? [])
    .filter((l) => /^https?:\/\//.test(l.url))
    .map(
      (l) =>
        `<a href="${esc(l.url)}" target="_blank" rel="noopener">${esc(l.label)}</a>`,
    )
    .join("");
  // Without a summary, the terminal title is the best hint: Claude sets it to the session's topic.
  const work = summary
    ? fmt(summary.work)
    : `<span class="muted">${esc(herdr.terminal_title_stripped || "—")}</span>`;
  const note = summary
    ? `${fmt(summary.next || "—")}${links ? `<div class="links">${links}</div>` : ""}`
    : `<span class="muted">not summarized</span>`;
  const date =
    row.date === null
      ? `<span class="muted">—</span>`
      : `${when(row.date)}<br><span class="age">${age(row.date)}</span>`;
  // Step 5 adds the progress mark, the "outdated" tag, and the Refresh button per row; step 6 adds the actions.
  return `<tr class="${classes}">
    <td data-label="Status">${badge(row.status)}<span class="tag" title="Herdr state">${esc(herdr.agent_status)}</span></td>
    <td data-label="Workspace">${esc(row.workspace)}${row.target.id !== "local" ? `<span class="tag">${esc(row.target.label)}</span>` : ""}</td>
    <td data-label="Pane" class="pane"><code>${esc(herdr.pane_id)}</code>${herdr.agent && herdr.agent !== "claude" ? `<span class="tag">${esc(herdr.agent)}</span>` : ""}${herdr.name ? `<span class="name">${esc(herdr.name)}</span>` : ""}</td>
    <td data-label="What it works on">${work}</td>
    <td data-label="Last activity" class="when">${date}${stale ? `<span class="tag">stale</span>` : ""}</td>
    <td data-label="State and next step" class="note">${note}</td>
  </tr>`;
}

function groupHtml(key: string, rows: Row[]): string {
  const counts = ALL_STATUSES.map(
    (s) => [s, rows.filter((r) => r.status === s).length] as const,
  )
    .filter(([, n]) => n)
    .map(([s, n]) => `${n} ${STATUS[s].label.toLowerCase()}`)
    .join(", ");
  // Step 5 adds the workspace's AI line and its Refresh button here.
  return `<tr class="group"><td colspan="6">${esc(key)}<span class="meta">${counts}</span></td></tr>`;
}

function bodyHtml(rows: Row[]): string {
  if (!rows.length)
    return `<tr><td colspan="6" class="empty">No agents match these filters.</td></tr>`;
  if (view.group === "none") return rows.map(rowHtml).join("");
  // Groups keep the order of their first row, so they follow the chosen sort.
  const groups = new Map<string, Row[]>();
  for (const row of rows) {
    const key = GROUP_KEY[view.group](row);
    groups.set(key, [...(groups.get(key) ?? []), row]);
  }
  return [...groups]
    .map(([key, items]) => groupHtml(key, items) + items.map(rowHtml).join(""))
    .join("");
}

function headerHtml(): { sub: string; banners: string } {
  if (serverDown) {
    return {
      sub: "Not connected.",
      banners: `<div class="banner">The dashboard server is unreachable. Retrying…</div>`,
    };
  }
  if (targets.size === 0) return { sub: "Connecting…", banners: "" };
  const parts: string[] = [];
  const banners: string[] = [];
  for (const { info, agents } of targets.values()) {
    if (info.status === "connecting")
      parts.push(`connecting to ${esc(info.label)}`);
    else if (info.status === "offline" && agents.size === 0)
      parts.push(`${esc(info.label)} unreachable`);
    else
      parts.push(
        `${agents.size} ${agents.size === 1 ? "agent" : "agents"} on ${esc(info.label)}`,
      );
    if (info.status === "offline") {
      const retry =
        info.retryAt && info.retryAt > Date.now()
          ? ` Retrying at ${new Date(info.retryAt).toLocaleTimeString("en-GB")}.`
          : " Retrying now.";
      banners.push(
        `<div class="banner"><strong>${esc(info.label)}</strong> is unreachable: ${esc(info.error ?? "unknown error")}.${retry}</div>`,
      );
    }
  }
  const sub = `Live: ${parts.join(", ")}. Last activity is the last status change this server saw.`;
  return { sub, banners: banners.join("") };
}

let shownMachineOptions = "";

function render(): void {
  const rows = allRows();
  const shown = visible(rows).sort(COMPARE[view.sort]);
  byId("rows").innerHTML = bodyHtml(shown);

  byId("chips").innerHTML = ALL_STATUSES.map(
    (s) =>
      `<button type="button" class="chip s-${s}" data-status="${s}" aria-pressed="${statuses.has(s)}">${STATUS[s].label} ${rows.filter((r) => r.status === s).length}</button>`,
  ).join("");
  for (const button of document.querySelectorAll<HTMLElement>(
    "#preset button",
  )) {
    const preset = PRESETS[button.dataset.preset ?? ""] ?? [];
    button.setAttribute(
      "aria-pressed",
      String(
        preset.length === statuses.size && preset.every((s) => statuses.has(s)),
      ),
    );
  }
  for (const th of document.querySelectorAll<HTMLElement>("th.sortable")) {
    const key = th.dataset.sort;
    const active =
      key === "date" ? view.sort.startsWith("date") : view.sort === key;
    th.querySelector(".arrow")?.remove();
    if (active)
      th.insertAdjacentHTML(
        "beforeend",
        `<span class="arrow">${view.sort === "date-asc" ? "↑" : "↓"}</span>`,
      );
  }

  const machine = byId<HTMLSelectElement>("machine");
  const machineOptions = [`<option value="all">All</option>`]
    .concat(
      [...targets.values()].map(
        ({ info }) =>
          `<option value="${esc(info.id)}">${esc(info.label)}</option>`,
      ),
    )
    .join("");
  // Rebuilding the options would close the list while it is open.
  if (machineOptions !== shownMachineOptions) {
    machine.innerHTML = machineOptions;
    shownMachineOptions = machineOptions;
  }
  machine.value = targets.has(view.machine) ? view.machine : "all";
  byId<HTMLSelectElement>("group").value = view.group;
  byId<HTMLSelectElement>("sort").value = view.sort;
  byId<HTMLSelectElement>("theme").value = view.theme;
  byId<HTMLInputElement>("hideStale").checked = view.hideStale;
  byId("staleDays").textContent = String(staleDays);
  if (view.theme === "auto") delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = view.theme;

  const header = headerHtml();
  byId("sub").innerHTML = header.sub;
  byId("banners").innerHTML = header.banners;
  byId("footer").textContent =
    `Showing ${shown.length} of ${rows.length} agents.`;
  save();
}

// lessismore: every change re-renders the whole table. Revisit when rows get inputs (step 6), since a re-render loses typed text.
let renderQueued = false;
function scheduleRender(): void {
  if (renderQueued) return;
  renderQueued = true;
  requestAnimationFrame(() => {
    renderQueued = false;
    render();
  });
}
// Keeps the ages ("5 min ago") current.
setInterval(scheduleRender, 60_000);

function byId<T extends HTMLElement = HTMLElement>(id: string): T {
  return document.getElementById(id) as T;
}

// ---------------------------------------------------------------------------
// Controls

byId("chips").addEventListener("click", (e) => {
  const status = (e.target as HTMLElement).closest<HTMLElement>(".chip")
    ?.dataset.status as Status | undefined;
  if (!status) return;
  if (statuses.has(status)) statuses.delete(status);
  else statuses.add(status);
  render();
});
byId("preset").addEventListener("click", (e) => {
  const preset =
    PRESETS[
      (e.target as HTMLElement).closest<HTMLElement>("button")?.dataset
        .preset ?? ""
    ];
  if (!preset) return;
  statuses = new Set(preset);
  render();
});
byId<HTMLSelectElement>("group").addEventListener("change", (e) => {
  view.group = (e.target as HTMLSelectElement).value as Group;
  render();
});
byId<HTMLSelectElement>("sort").addEventListener("change", (e) => {
  view.sort = (e.target as HTMLSelectElement).value as Sort;
  render();
});
byId<HTMLSelectElement>("machine").addEventListener("change", (e) => {
  view.machine = (e.target as HTMLSelectElement).value;
  render();
});
byId<HTMLSelectElement>("theme").addEventListener("change", (e) => {
  view.theme = (e.target as HTMLSelectElement).value as View["theme"];
  render();
});
byId<HTMLInputElement>("hideStale").addEventListener("change", (e) => {
  view.hideStale = (e.target as HTMLInputElement).checked;
  render();
});
byId<HTMLInputElement>("q").addEventListener("input", (e) => {
  query = (e.target as HTMLInputElement).value;
  render();
});
for (const th of document.querySelectorAll<HTMLElement>("th.sortable")) {
  th.addEventListener("click", () => {
    const key = th.dataset.sort;
    view.sort =
      key === "date"
        ? view.sort === "date-desc"
          ? "date-asc"
          : "date-desc"
        : (key as Sort);
    render();
  });
}

render();
