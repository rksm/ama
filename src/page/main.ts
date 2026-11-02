// The dashboard page. It keeps a copy of the server's state, updated over
// Server-Sent Events, and renders it with the filters of the one-off page.

import type {
  AgentView,
  Change,
  Progress,
  TargetInfo,
} from "../server/state.ts";

// Another site could load the dashboard in an invisible frame and trick
// Robert into clicking its buttons; the framed page's requests would pass
// the server's Origin check. So the page refuses to run in a frame. Every
// action needs this script, and a sandboxed frame sends `Origin: null`,
// which the server refuses.
if (window.top !== window.self) {
  document.body.textContent = `The dashboard does not run inside a frame. Open ${location.href} directly.`;
  throw new Error("the dashboard refuses to run inside a frame");
}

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
  return agent.summary?.summary.status ?? "unsummarized";
}

// ---------------------------------------------------------------------------
// Live state

let staleDays = 7;
/** The server's "Show sub-agents" switch. While it is off, the server sends no sub-agents. */
let showSubAgents = false;
const targets = new Map<
  string,
  { info: TargetInfo; agents: Map<string, AgentView> }
>();
let serverDown = false;

function apply(change: Change): void {
  if (change.type === "state") {
    staleDays = change.state.staleDays;
    showSubAgents = change.state.showSubAgents;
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
  } else if (change.type === "settings") {
    showSubAgents = change.showSubAgents;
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

/** Groups by ID, so two workspaces with the same label stay apart; the label is the header. */
const GROUP: Record<
  Exclude<Group, "none">,
  (row: Row) => { id: string; label: string }
> = {
  workspace: (row) => ({
    id: `${row.target.id} ${row.agent.herdr.workspace_id}`,
    label: `${row.target.label} · ${row.workspace}`,
  }),
  status: (row) => ({ id: row.status, label: STATUS[row.status].label }),
  machine: (row) => ({ id: row.target.id, label: row.target.label }),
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
  const { herdr } = agent;
  const summary = agent.summary?.summary;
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
  const { herdr, progress, error, outdated } = row.agent;
  const stored = row.agent.summary;
  const summary = stored?.summary;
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
    // The space lets a long list of links wrap between links.
    .join(" ");
  // Without a summary, the terminal title is the best hint: Claude sets it to the session's topic.
  const work = summary
    ? fmt(summary.work)
    : `<span class="muted">${esc(herdr.terminal_title_stripped || "—")}</span>`;
  const note = summary
    ? `${fmt(summary.next || "—")}${links ? `<div class="links">${links}</div>` : ""}`
    : `<span class="muted">not summarized</span>`;
  const ran = stored
    ? `<div class="ran">summarized ${age(stored.ranAt)} in ${(stored.runMs / 1000).toFixed(1)} s${outdated ? `<span class="tag" title="The agent did something after this summary.">outdated</span>` : ""}</div>`
    : "";
  const failed = error
    ? `<div class="error">Refresh failed: ${esc(error)}</div>`
    : "";
  const date =
    row.date === null
      ? `<span class="muted">—</span>`
      : `${when(row.date)}<br><span class="age">${age(row.date)}</span>`;
  const ids = `data-id="${esc(`${row.target.id}/${herdr.pane_id}`)}" data-machine="${esc(row.target.id)}" data-pane="${esc(herdr.pane_id)}"`;
  const answerOrPrompt = herdr.agent_status === "blocked" ? "Answer" : "Prompt";
  return `<tr class="${classes}">
    <td data-label="Status">${badge(row.status)}<span class="tag" title="Herdr state">${esc(herdr.agent_status)}</span>${progressMark(progress)}</td>
    <td data-label="Workspace">${esc(row.workspace)}${row.target.id !== "local" ? `<span class="tag">${esc(row.target.label)}</span>` : ""}</td>
    <td data-label="Pane" class="pane"><code>${esc(herdr.pane_id)}</code>${herdr.agent && herdr.agent !== "claude" ? `<span class="tag">${esc(herdr.agent)}</span>` : ""}${herdr.name ? `<span class="name">${esc(herdr.name)}</span>` : ""}</td>
    <td data-label="What it works on">${work}</td>
    <td data-label="Last activity" class="when">${date}${stale ? `<span class="tag">stale</span>` : ""}</td>
    <td data-label="State and next step" class="note">${note}${ran}${failed}</td>
    <td data-label="Actions" class="actions"><button type="button" data-act="focus" ${ids}>Focus</button> <button type="button" data-act="open" ${ids}>${answerOrPrompt}</button> <button type="button" data-act="refresh" ${ids}${progress ? " disabled" : ""}>Refresh</button></td>
  </tr>`;
}

function groupHtml(key: string, rows: Row[]): string {
  const counts = ALL_STATUSES.map(
    (s) => [s, rows.filter((r) => r.status === s).length] as const,
  )
    .filter(([, n]) => n)
    .map(([s, n]) => `${n} ${STATUS[s].label.toLowerCase()}`)
    .join(", ");
  return `<tr class="group"><td colspan="7">${esc(key)}<span class="meta">${counts}</span>${view.group === "workspace" ? workspaceHtml(rows[0]) : ""}</td></tr>`;
}

/** The workspace's AI line and its Refresh button, in its group header. */
function workspaceHtml(row: Row | undefined): string {
  if (!row) return "";
  const id = row.agent.herdr.workspace_id;
  const workspace = row.target.workspaces.find((w) => w.id === id);
  const ids = `data-id="${esc(`${row.target.id}/${id}`)}" data-machine="${esc(row.target.id)}" data-workspace="${esc(id)}"`;
  const line = workspace?.line
    ? `<div class="ws-line">${fmt(workspace.line.line)}</div>`
    : "";
  const failed = workspace?.error
    ? `<div class="error">Refresh failed: ${esc(workspace.error)}</div>`
    : "";
  return ` <button type="button" class="group-refresh" data-act="refresh-workspace" ${ids}${workspace?.progress ? " disabled" : ""}>Refresh</button>${progressMark(workspace?.progress)}${line}${failed}`;
}

function progressMark(progress: Progress | null | undefined): string {
  if (!progress) return "";
  return `<span class="progress">${progress === "running" ? "refreshing…" : "queued"}</span>`;
}

function bodyHtml(rows: Row[]): string {
  if (!rows.length)
    return `<tr><td colspan="7" class="empty">No agents match these filters.</td></tr>`;
  if (view.group === "none") return rows.map(rowHtml).join("");
  // Groups keep the order of their first row, so they follow the chosen sort.
  const groups = new Map<string, { label: string; rows: Row[] }>();
  for (const row of rows) {
    const { id, label } = GROUP[view.group](row);
    const group = groups.get(id) ?? { label, rows: [] };
    group.rows.push(row);
    groups.set(id, group);
  }
  return [...groups.values()]
    .map(
      ({ label, rows }) => groupHtml(label, rows) + rows.map(rowHtml).join(""),
    )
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
  const sub = `Live: ${parts.join(", ")}. Last activity is the newest message of each transcript, or the last status change this server saw.`;
  return { sub, banners: banners.join("") };
}

let shownMachineOptions = "";

function render(): void {
  const rows = allRows();
  const shown = visible(rows).sort(COMPARE[view.sort]);
  // The table is rebuilt, so put the keyboard focus back on the same row button.
  const focused = byId("rows").contains(document.activeElement)
    ? (document.activeElement as HTMLElement).dataset
    : undefined;
  byId("rows").innerHTML = bodyHtml(shown);
  if (focused?.act && focused.id) {
    const selector = `button[data-act="${CSS.escape(focused.act)}"][data-id="${CSS.escape(focused.id)}"]`;
    byId("rows").querySelector<HTMLElement>(selector)?.focus();
  }
  updatePanel();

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
  byId<HTMLInputElement>("showSubAgents").checked = showSubAgents;
  byId("staleDays").textContent = String(staleDays);
  if (view.theme === "auto") delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = view.theme;

  const running = rows.filter((r) => r.agent.progress === "running").length;
  const queued = rows.filter((r) => r.agent.progress === "queued").length;
  byId("refreshing").textContent =
    running || queued ? `Refreshing ${running}, ${queued} queued` : "";

  const header = headerHtml();
  byId("sub").innerHTML = header.sub;
  byId("banners").innerHTML = header.banners;
  byId("footer").textContent =
    `Showing ${shown.length} of ${rows.length} agents.`;
  save();
}

// Every change rebuilds the whole table. Nothing in it holds typed text: that
// lives in the agent panel below, outside the table.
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
// The server owns this switch, so the checkbox follows what the server says.
byId<HTMLInputElement>("showSubAgents").addEventListener(
  "change",
  async (e) => {
    const show = (e.target as HTMLInputElement).checked;
    (e.target as HTMLInputElement).checked = showSubAgents;
    try {
      const res = await fetch("/api/settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ showSubAgents: show }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
    } catch (err) {
      byId("notice").textContent = `Could not change the setting: ${err}`;
    }
  },
);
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

// ---------------------------------------------------------------------------
// Agent actions and the agent panel

/** The agent the panel shows. `blocked` remembers its last state, to load the screen when it becomes blocked. */
let panel: { machine: string; pane: string; blocked: boolean } | null = null;
/** Unsent prompts, per agent. */
const drafts = new Map<string, string>();
/** Agents with a prompt on its way. A prompt runs code, so their Send button waits until it arrives. */
const sending = new Set<string>();
/** Counts screen reads. Over SSH their replies can arrive out of order. */
let screenReads = 0;

const panelKey = () => (panel ? `${panel.machine}/${panel.pane}` : "");

function agentUrl(machine: string, pane: string, action: string): string {
  return `/api/agents/${encodeURIComponent(machine)}/${encodeURIComponent(pane)}/${action}`;
}

/** Sends an action. Returns the error, or undefined when it worked. */
async function act(
  machine: string,
  pane: string,
  action: "prompt" | "keys" | "focus",
  body: object = {},
): Promise<string | undefined> {
  try {
    const res = await fetch(agentUrl(machine, pane, action), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (res.ok) return undefined;
    const reply = await res.json().catch(() => undefined);
    return reply?.error ?? `HTTP ${res.status}`;
  } catch (err) {
    return String(err);
  }
}

function openPanel(machine: string, pane: string): void {
  panel = { machine, pane, blocked: false };
  byId<HTMLTextAreaElement>("panel-prompt").value =
    drafts.get(panelKey()) ?? "";
  byId<HTMLInputElement>("panel-keys").value = "";
  byId("panel-screen").textContent = "";
  byId("panel-result").textContent = "";
  byId<HTMLDialogElement>("panel").show();
  updatePanel();
  const blocked = panel.blocked;
  byId(blocked ? "panel-keys" : "panel-prompt").focus();
}

function closePanel(): void {
  panel = null;
  byId<HTMLDialogElement>("panel").close();
}

/** Shows the panel's agent as it is now. Runs on every render. */
function updatePanel(): void {
  if (!panel) return;
  byId<HTMLButtonElement>("panel-send").disabled = sending.has(panelKey());
  const target = targets.get(panel.machine);
  const agent = target?.agents.get(panel.pane);
  const workspace = target?.info.workspaces.find(
    (w) => w.id === agent?.herdr.workspace_id,
  );
  const name = agent?.herdr.name ? ` (${agent.herdr.name})` : "";
  byId("panel-title").textContent =
    `${workspace?.label ?? target?.info.label ?? ""} · ${panel.pane}${name}`;
  byId("panel-sub").innerHTML = agent
    ? `${badge(statusOf(agent))}<span class="tag">${esc(agent.herdr.agent_status)}</span> ${esc(target?.info.label)}`
    : "This agent is gone.";
  const blocked = agent?.herdr.agent_status === "blocked";
  byId("panel-answer").hidden = !blocked;
  byId("panel-prompt-form").hidden = !agent || blocked;
  if (blocked && !panel.blocked) loadScreen();
  panel.blocked = blocked;
}

async function loadScreen(): Promise<void> {
  if (!panel) return;
  const read = ++screenReads;
  const key = panelKey();
  const { machine, pane } = panel;
  let text: string;
  try {
    const res = await fetch(agentUrl(machine, pane, "screen"));
    const reply = await res.json();
    text = res.ok ? reply.text : `Could not read the screen: ${reply.error}`;
  } catch (err) {
    text = `Could not read the screen: ${err}`;
  }
  if (read === screenReads && panelKey() === key) {
    byId("panel-screen").textContent = text;
  }
}

/** Shows a send's result in its agent's panel. If the panel has moved on, a failure shows above the table. */
function showResult(
  key: string,
  pane: string,
  error: string | undefined,
  sent: string,
): void {
  if (panelKey() === key) byId("panel-result").textContent = error ?? sent;
  else if (error)
    byId("notice").textContent = `Sending to ${pane} failed: ${error}`;
}

async function sendKeys(keys: string[]): Promise<void> {
  if (!panel) return;
  const key = panelKey();
  const { machine, pane } = panel;
  const error = await act(machine, pane, "keys", { keys });
  showResult(key, pane, error, `Sent ${keys.join(" ")}.`);
  // Give the agent a moment to redraw before reading its screen again.
  if (panelKey() === key) setTimeout(loadScreen, 500);
}

byId("rows").addEventListener("click", async (e) => {
  const button = (e.target as HTMLElement).closest<HTMLElement>(
    "button[data-act]",
  );
  const { act: action, machine, pane, workspace } = button?.dataset ?? {};
  if (!machine) return;
  if (action === "refresh-workspace" && workspace) {
    return refresh({ scope: "workspace", machine, workspace_id: workspace });
  }
  if (!pane) return;
  if (action === "open") return openPanel(machine, pane);
  if (action === "refresh") {
    return refresh({ scope: "agent", machine, pane_id: pane });
  }
  const error = await act(machine, pane, "focus");
  // A success leaves the notice alone: it may hold a failed send that Robert has not read yet.
  if (error) byId("notice").textContent = `Focus failed: ${error}`;
});

byId("refresh-all").addEventListener("click", () => refresh({ scope: "all" }));

/** Asks the server for summaries. The SSE stream then shows their progress. */
async function refresh(request: object): Promise<void> {
  const force = byId<HTMLInputElement>("force").checked;
  try {
    const res = await fetch("/api/refresh", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...request, force }),
    });
    const reply = await res.json().catch(() => undefined);
    if (!res.ok) throw new Error(reply?.error ?? `HTTP ${res.status}`);
  } catch (err) {
    byId("notice").textContent = `Refresh failed: ${err}`;
  }
}

byId("panel-close").addEventListener("click", closePanel);
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && panel) closePanel();
});
byId("panel-reload").addEventListener("click", loadScreen);
byId("panel-keybuttons").addEventListener("click", (e) => {
  const key = (e.target as HTMLElement).closest<HTMLElement>("button")?.dataset
    .key;
  if (key) sendKeys([key]);
});
byId("panel-keys-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const input = byId<HTMLInputElement>("panel-keys");
  const keys = input.value.trim().split(/\s+/).filter(Boolean);
  if (!keys.length) return;
  input.value = "";
  sendKeys(keys);
});

const promptBox = byId<HTMLTextAreaElement>("panel-prompt");
promptBox.addEventListener("input", () => {
  if (panel) drafts.set(panelKey(), promptBox.value);
});
promptBox.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
    e.preventDefault();
    byId<HTMLFormElement>("panel-prompt-form").requestSubmit();
  }
});
byId("panel-prompt-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const key = panelKey();
  if (!panel || sending.has(key) || !promptBox.value.trim()) return;
  const { machine, pane } = panel;
  const text = promptBox.value;
  sending.add(key);
  updatePanel();
  const error = await act(machine, pane, "prompt", { text });
  sending.delete(key);
  updatePanel();
  // Keep anything typed while the prompt was on its way.
  if (!error && drafts.get(key) === text) drafts.delete(key);
  if (!error && panelKey() === key && promptBox.value === text) {
    promptBox.value = "";
  }
  showResult(key, pane, error, "Sent.");
});

render();
