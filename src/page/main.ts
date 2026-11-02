// The dashboard page. It keeps a copy of the server's state, updated over
// Server-Sent Events, and renders the view of src/view/view.ts with the
// filters of the one-off page. The filters also live in the page's URL.

import type { ClosePlan } from "../server/actions.ts";
import type {
  AgentView,
  Change,
  Progress,
  State,
  TargetInfo,
} from "../server/state.ts";
import {
  ALL_STATUSES,
  age,
  buildView,
  countStatuses,
  DEFAULT_FILTERS,
  type Filters,
  filtersQuery,
  findMachine,
  findWorkspace,
  type Group,
  MANUAL_STATUSES,
  PRESETS,
  parseFilters,
  presetOf,
  type Row,
  type RowGroup,
  type Sort,
  STATUS,
  type Status,
  shortSession,
  statusOf,
  webLinks,
  when,
  workspaceFilterStands,
} from "../view/view.ts";
import { soloChip, toggleGroup } from "./clicks.ts";
import { moves } from "./motion.ts";

// Another site could load the dashboard in an invisible frame and trick
// Robert into clicking its buttons; the framed page's requests would pass
// the server's Origin check. So the page refuses to run in a frame. Every
// action needs this script, and a sandboxed frame sends `Origin: null`,
// which the server refuses.
if (window.top !== window.self) {
  document.body.textContent = `The dashboard does not run inside a frame. Open ${location.href} directly.`;
  throw new Error("the dashboard refuses to run inside a frame");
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
  // A saved filter for a machine or workspace that is gone would hide every
  // agent. A machine's workspaces come with its first snapshot, after the state.
  const infos = [...targets.values()].map((t) => t.info);
  if (view.machine !== "all" && !findMachine(infos, view.machine))
    view.machine = "all";
  if (!workspaceFilterStands(infos, view.workspace)) view.workspace = "all";
}

/** The page's copy of the server's state, in the shape the view takes. */
function currentState(): State {
  return {
    staleDays,
    showSubAgents,
    targets: [...targets.values()].map(({ info, agents }) => ({
      ...info,
      agents: [...agents.values()],
    })),
  };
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
// View settings: the filters, kept in the URL and in localStorage, and the
// page's own settings, kept in localStorage only

interface View extends Filters {
  theme: "auto" | "light" | "dark";
  /**
   * Collapsed groups, keyed by grouping and group ID, such as "status done".
   * lessismore: keys of closed workspaces stay in the list. Revisit when the
   * list grows large or a new workspace starts out collapsed.
   */
  collapsed: string[];
  /** Machines whose "unreachable" banner Robert hid. */
  hiddenWarnings: string[];
}

const STORAGE_KEY = "herdr-dashboard-view";
const DEFAULTS: View = {
  ...DEFAULT_FILTERS,
  theme: "auto",
  collapsed: [],
  hiddenWarnings: [],
};
let view: View = { ...DEFAULTS };
try {
  const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "null");
  if (saved) view = { ...DEFAULTS, ...saved, search: "" };
} catch {
  // Storage is unavailable: use the defaults.
}
// A URL with a query names the whole view, so a bookmark shows what it
// showed. A URL without one shows the saved filters.
const urlParams = new URLSearchParams(location.search);
if (urlParams.size) {
  const { filters, errors } = parseFilters(urlParams);
  view = { ...view, ...filters };
  if (errors.length)
    byId("notice").textContent = `Ignored in the URL: ${errors.join("; ")}.`;
}
byId<HTMLInputElement>("q").value = view.search;

/** Saves the settings, and puts the filters into the URL. */
function save(): void {
  // A new visit starts without a search. The URL keeps it.
  const { search: _, ...saved } = view;
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(saved));
  } catch {
    // Storage is unavailable: the settings last until the page reloads.
  }
  const query = filtersQuery(view);
  if (query !== location.search.slice(1)) {
    history.replaceState(null, "", query ? `?${query}` : location.pathname);
  }
}

// ---------------------------------------------------------------------------
// Rendering

const esc = (s: unknown) =>
  String(s).replace(
    /[&<>"]/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c] ?? c,
  );
/** Escapes text and shows `backticks` as code, as the one-off page did. */
const fmt = (s: string) => esc(s).replace(/`([^`]+)`/g, "<code>$1</code>");

function badge(status: Status): string {
  return `<span class="badge s-${status}">${STATUS[status].label}</span>`;
}

function rowHtml(row: Row): string {
  const { herdr, progress, error, outdated } = row.agent;
  const stored = row.agent.summary;
  const summary = stored?.summary;
  const stale = row.stale;
  const classes = [
    "agent",
    stale ? "stale" : "",
    row.target.status === "offline" ? "offline" : "",
  ].join(" ");
  const links = webLinks(summary?.links ?? [])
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
    ? `<div class="ran">summarized ${age(stored.ranAt, Date.now())} in ${(stored.runMs / 1000).toFixed(1)} s${outdated ? `<span class="tag" title="The agent did something after this summary.">outdated</span>` : ""}</div>`
    : "";
  const failed = error
    ? `<div class="error">Refresh failed: ${esc(error)}</div>`
    : "";
  const date =
    row.date === null
      ? `<span class="muted">—</span>`
      : `${when(row.date)}<br><span class="age">${age(row.date, Date.now())}</span>`;
  const ids = `data-id="${esc(`${row.target.id}/${herdr.pane_id}`)}" data-machine="${esc(row.target.id)}" data-pane="${esc(herdr.pane_id)}"`;
  const answerOrPrompt =
    herdr.agent_status === "blocked"
      ? "Answer this agent's question"
      : "Prompt this agent";
  const id = `${row.target.id}/${herdr.pane_id}`;
  const session = herdr.agent_session;
  // The session line names the agent program, so the tag next to the pane ID shows only without one.
  const sessionLine = session
    ? `<span class="session">${copyButton("copy-session", id, `Copy session ${session.kind === "path" ? "file" : "ID"}\n${session.value}`, session.value, `${esc(session.agent)} ${esc(shortSession(session))}`)}</span>`
    : herdr.agent && herdr.agent !== "claude"
      ? `<span class="tag">${esc(herdr.agent)}</span>`
      : "";
  return `<tr class="${classes}" data-key="${esc(`agent ${id}`)}">
    <td data-label="Status"><button type="button" class="badge s-${row.status}" title="Set the status by hand, until the next summary" popovertarget="status-menu" data-act="status" ${ids}>${STATUS[row.status].label}</button><span class="tag" title="Herdr state">${esc(herdr.agent_status)}</span>${row.agent.manualStatus ? `<span class="tag" title="The next summary replaces it">set by hand</span>` : ""}</td>
    <td data-label="Workspace">${esc(row.workspaceLabel)}${row.target.id !== "local" ? `<span class="tag">${esc(row.target.label)}</span>` : ""}${row.agent.tabLabel ? `<span class="tab" title="Tab">${esc(row.agent.tabLabel)}</span>` : ""}</td>
    <td data-label="Pane" class="pane">${copyButton("copy-pane", id, "Copy pane ID", herdr.pane_id, `<code>${esc(herdr.pane_id)}</code>`)}${sessionLine}${herdr.name ? `<span class="name">${esc(herdr.name)}</span>` : ""}</td>
    <td data-label="What it works on">${work}</td>
    <td data-label="Last activity" class="when">${date}${stale ? `<span class="tag">stale</span>` : ""}</td>
    <td data-label="State and next step" class="note">${note}${ran}${failed}</td>
    <td data-label="Actions" class="actions">${conversationLink(row)} ${iconButton("focus", "Focus this agent in Herdr", `data-act="focus" ${ids}`)} ${iconButton("prompt", answerOrPrompt, `data-act="open" ${ids}`)} ${refreshButton("Refresh this agent's summary", progress, `data-act="refresh" ${ids}`)} ${iconButton("power", "Close this agent", `data-act="close" ${ids}`)}</td>
  </tr>`;
}

/**
 * A button that copies `value` and shows `content`, such as the pane ID. For
 * a second after a copy, it says "Copied"; renders keep that mark.
 */
function copyButton(
  act: string,
  id: string,
  title: string,
  value: string,
  content: string,
): string {
  const copied = copiedButton === `${act} ${id}`;
  return `<button type="button" class="copy" data-act="${act}" data-id="${esc(id)}" data-copy="${esc(value)}" title="${esc(copied ? "Copied" : title)}"${copied ? " data-copied" : ""}>${content}</button>`;
}

/** A group's header. The whole header collapses or expands the group; its button makes that reachable by keyboard. */
function groupHtml({ key, label, rows }: RowGroup, open: boolean): string {
  const counts = Object.entries(countStatuses(rows))
    .filter(([, n]) => n)
    .map(([s, n]) => `${n} ${STATUS[s as Status].label.toLowerCase()}`)
    .join(", ");
  // The group's first status in the status order colors the bar on its left.
  const first = rows.reduce(
    (a, r) => (STATUS[r.status].order < STATUS[a].order ? r.status : a),
    rows[0]?.status ?? "unsummarized",
  );
  const toggle = `<button type="button" class="group-toggle" data-act="toggle" data-id="${esc(key)}" aria-expanded="${open}" title="Collapse or expand. Alt-click: all groups.">${esc(label)}</button>`;
  return `<tr class="group" data-group="${esc(key)}" data-key="${esc(`group ${key}`)}"><td colspan="7"><span class="mark s-${first}" aria-hidden="true"></span>${toggle}<span class="meta">${counts}</span>${view.group === "workspace" ? workspaceHtml(rows[0]) : ""}</td></tr>`;
}

/** The workspace's AI line and its Refresh button, in its group header. */
function workspaceHtml(row: Row | undefined): string {
  if (!row) return "";
  const id = row.agent.herdr.workspace_id;
  const { workspace } = row;
  const ids = `data-id="${esc(`${row.target.id}/${id}`)}" data-machine="${esc(row.target.id)}" data-workspace="${esc(id)}"`;
  const line = workspace?.line
    ? `<div class="ws-line">${fmt(workspace.line.line)}</div>`
    : "";
  const failed = workspace?.error
    ? `<div class="error">Refresh failed: ${esc(workspace.error)}</div>`
    : "";
  return ` ${refreshButton("Refresh this workspace's summaries", workspace?.progress, `data-act="refresh-workspace" ${ids}`)}${line}${failed}`;
}

// Line icons drawn in the text color, so they follow the theme. style.css sizes and strokes them.
const ICONS = {
  refresh: `<path d="M20 12a8 8 0 1 1-2.34-5.66L20 9"/><path d="M20 4v5h-5"/>`,
  focus: `<circle cx="12" cy="12" r="7"/><path d="M12 2v4M12 18v4M2 12h4M18 12h4"/>`,
  prompt: `<path d="M4 5h16v11H9l-5 4z"/>`,
  close: `<path d="M6 6l12 12M18 6 6 18"/>`,
  // Ends a process, unlike the X, which only hides something.
  power: `<path d="M12 3v8"/><path d="M6.34 6.34a8 8 0 1 0 11.32 0"/>`,
  // A page with lines: the agent's conversation.
  page: `<path d="M14 3H6v18h12V7z"/><path d="M14 3v4h4"/><path d="M9 12h6M9 16h6"/>`,
};

/** A button that shows only an icon. Its label is both the tooltip and the name for screen readers. */
function iconButton(
  icon: keyof typeof ICONS,
  label: string,
  attrs: string,
): string {
  return `<button type="button" class="icon" title="${esc(label)}" aria-label="${esc(label)}" ${attrs}><svg viewBox="0 0 24 24" aria-hidden="true">${ICONS[icon]}</svg></button>`;
}

/**
 * The link to the agent's conversation page. It is a real link, so a middle
 * click opens it in a new tab. Its data-act and data-id let a render put the
 * focus back on it.
 */
function conversationLink(row: Row): string {
  const { label } = row.target;
  const pane = row.agent.herdr.pane_id;
  const href = `/agents/${encodeURIComponent(label)}/${encodeURIComponent(pane)}`;
  const title = "Open the conversation";
  return `<a class="icon" href="${esc(href)}" title="${title}" aria-label="${title}" data-act="conversation" data-id="${esc(`${row.target.id}/${pane}`)}"><svg viewBox="0 0 24 24" aria-hidden="true">${ICONS.page}</svg></a>`;
}

/** A Refresh button. It is off while its summary waits or runs, and its icon spins while the summary runs. */
function refreshButton(
  label: string,
  progress: Progress | null | undefined,
  attrs: string,
): string {
  if (!progress) return iconButton("refresh", label, attrs);
  const state =
    progress === "running" ? "Summarizing…" : "Waiting to summarize";
  return iconButton(
    "refresh",
    state,
    `${attrs} data-progress="${progress}" disabled`,
  );
}

function bodyHtml(groups: RowGroup[]): string {
  if (!groups.length)
    return `<tr><td colspan="7" class="empty">No agents match these filters.</td></tr>`;
  return groups
    .map((group) => {
      // The one group of the grouping "none" has no header.
      if (group.label === null) return group.rows.map(rowHtml).join("");
      const open = !view.collapsed.includes(group.key);
      return (
        groupHtml(group, open) + (open ? group.rows.map(rowHtml).join("") : "")
      );
    })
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
  let hidden = 0;
  for (const { info, agents } of targets.values()) {
    if (info.status === "connecting")
      parts.push(`connecting to ${esc(info.label)}`);
    else if (info.status === "offline" && agents.size === 0)
      parts.push(`${esc(info.label)} unreachable`);
    else
      parts.push(
        `${agents.size} ${agents.size === 1 ? "agent" : "agents"} on ${esc(info.label)}`,
      );
    if (info.status === "offline" && view.hiddenWarnings.includes(info.id)) {
      hidden++;
    } else if (info.status === "offline") {
      const retry =
        info.retryAt && info.retryAt > Date.now()
          ? ` Retrying at ${new Date(info.retryAt).toLocaleTimeString("en-GB")}.`
          : " Retrying now.";
      banners.push(
        `<div class="banner"><span><strong>${esc(info.label)}</strong> is unreachable: ${esc(info.error ?? "unknown error")}.${retry}</span>${iconButton("close", "Hide this warning", `data-hide="${esc(info.id)}"`)}</div>`,
      );
    }
  }
  if (hidden) {
    banners.push(
      `<button type="button" class="show-warnings" title="Show the hidden warnings again">${hidden} hidden ${hidden === 1 ? "warning" : "warnings"}</button>`,
    );
  }
  const sub = `Live: ${parts.join(", ")}. Last activity is the newest message of each transcript, or the last status change this server saw.`;
  return { sub, banners: banners.join("") };
}

/** The options each select shows now. Rebuilding the options would close an open list. */
const shownOptions = new Map<string, string>();

function setOptions(id: string, options: [value: string, text: string][]) {
  const select = byId<HTMLSelectElement>(id);
  const html = options
    .map(
      ([value, text]) => `<option value="${esc(value)}">${esc(text)}</option>`,
    )
    .join("");
  if (shownOptions.get(id) !== html) {
    select.innerHTML = html;
    shownOptions.set(id, html);
  }
}

const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");

/** The top edge of each table row, by its data-key. */
function rowTops(): Map<string, number> {
  const tops = new Map<string, number>();
  for (const tr of byId("rows").querySelectorAll<HTMLElement>("tr[data-key]"))
    tops.set(tr.dataset.key ?? "", tr.getBoundingClientRect().top);
  return tops;
}

/**
 * Slides each moved row from its old place to its new one, and fades new rows
 * in. The old places include a running slide, so a quick next update starts
 * from where the eye is. Gone rows vanish at once.
 */
function animateMoves(before: Map<string, number>): void {
  const plan = moves(before, rowTops());
  for (const tr of byId("rows").querySelectorAll<HTMLElement>("tr[data-key]")) {
    const move = plan.get(tr.dataset.key ?? "");
    if (move === undefined) continue;
    tr.animate(
      move === "new"
        ? [{ opacity: 0 }, { opacity: 1 }]
        : [{ transform: `translateY(${move}px)` }, { transform: "none" }],
      { duration: 250, easing: "ease-out" },
    );
  }
}

/**
 * Renders the page. Only live updates animate (see scheduleRender): Robert's
 * own changes to filters, grouping, or collapsed groups switch at once.
 */
function render(animate = false): void {
  const state = currentState();
  const table = buildView(state, view, Date.now());
  // The table is rebuilt, so put the keyboard focus back on the same row button.
  const focused = byId("rows").contains(document.activeElement)
    ? (document.activeElement as HTMLElement).dataset
    : undefined;
  const before =
    animate && !reducedMotion.matches ? rowTops() : new Map<string, number>();
  byId("rows").innerHTML = bodyHtml(table.groups);
  if (before.size) animateMoves(before);
  if (focused?.act && focused.id) {
    const selector = `[data-act="${CSS.escape(focused.act)}"][data-id="${CSS.escape(focused.id)}"]`;
    byId("rows").querySelector<HTMLElement>(selector)?.focus();
  }
  placeStatusMenu();
  updatePanel();

  const counts = countStatuses(table.rows);
  byId("chips").innerHTML = ALL_STATUSES.map(
    (s) =>
      `<button type="button" class="chip s-${s}" data-status="${s}" aria-pressed="${view.statuses.includes(s)}" title="Ctrl-click: only this status, or all again">${STATUS[s].label} ${counts[s]}</button>`,
  ).join("");
  for (const button of document.querySelectorAll<HTMLElement>(
    "#preset button",
  )) {
    button.setAttribute(
      "aria-pressed",
      String(button.dataset.preset === presetOf(view.statuses)),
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

  // The selects name machines by label, as the URL does.
  setOptions("machine", [
    ["all", "All"],
    ...state.targets.map((t): [string, string] => [t.label, t.label]),
  ]);
  byId<HTMLSelectElement>("machine").value =
    findMachine(state.targets, view.machine)?.label ?? "all";
  // A filter can name a workspace that its machine has not listed yet. The
  // select shows it, so the filter in effect is visible and "All" clears it.
  const workspace = findWorkspace(state.targets, view.workspace);
  const workspaceOptions: [string, string][] = [["all", "All"]];
  for (const t of state.targets) {
    for (const w of t.workspaces)
      workspaceOptions.push([`${t.label}:${w.id}`, `${t.label} · ${w.label}`]);
  }
  if (view.workspace !== "all" && !workspace)
    workspaceOptions.push([view.workspace, `${view.workspace} (not listed)`]);
  setOptions("workspace", workspaceOptions);
  byId<HTMLSelectElement>("workspace").value = workspace
    ? `${workspace.target.label}:${workspace.workspace.id}`
    : view.workspace;
  byId<HTMLSelectElement>("group").value = view.group;
  byId<HTMLSelectElement>("sort").value = view.sort;
  byId<HTMLSelectElement>("theme").value = view.theme;
  byId<HTMLInputElement>("hideStale").checked = view.hideStale;
  byId<HTMLInputElement>("showSubAgents").checked = showSubAgents;
  byId("staleDays").textContent = String(staleDays);
  if (view.theme === "auto") delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = view.theme;

  const running = table.rows.filter(
    (r) => r.agent.progress === "running",
  ).length;
  const queued = table.rows.filter((r) => r.agent.progress === "queued").length;
  byId("refreshing").textContent =
    running || queued ? `Refreshing ${running}, ${queued} queued` : "";

  const header = headerHtml();
  byId("sub").innerHTML = header.sub;
  byId("banners").innerHTML = header.banners;
  byId("footer").textContent =
    `Showing ${table.shown.length} of ${table.rows.length} agents.`;
  save();
}

// Every change rebuilds the whole table. Nothing in it holds typed text: that
// lives in the agent panel below, outside the table. Live updates come this
// way, so their moves animate.
let renderQueued = false;
function scheduleRender(): void {
  if (renderQueued) return;
  renderQueued = true;
  requestAnimationFrame(() => {
    renderQueued = false;
    render(true);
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
  // Cmd-click on macOS, where ctrl-click opens the context menu.
  if (e.ctrlKey || e.metaKey)
    view.statuses = soloChip(view.statuses, status, ALL_STATUSES);
  else if (view.statuses.includes(status))
    view.statuses = view.statuses.filter((s) => s !== status);
  else view.statuses = [...view.statuses, status];
  render();
});
byId("preset").addEventListener("click", (e) => {
  const name = (e.target as HTMLElement).closest<HTMLElement>("button")?.dataset
    .preset as keyof typeof PRESETS | undefined;
  const preset: Status[] | undefined = name && PRESETS[name];
  if (!preset) return;
  view.statuses = [...preset];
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
byId<HTMLSelectElement>("workspace").addEventListener("change", (e) => {
  view.workspace = (e.target as HTMLSelectElement).value;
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
  view.search = (e.target as HTMLInputElement).value;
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
/** The copy button that just copied, as "<data-act> <data-id>". Renders keep its "Copied" mark. */
let copiedButton: string | null = null;
let copiedTimer: ReturnType<typeof setTimeout> | undefined;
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
  action: "prompt" | "keys" | "focus" | "close" | "status",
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
  const target = e.target as Element;
  const button = target.closest<HTMLElement>("button[data-act]");
  const { act: action, machine, pane, workspace } = button?.dataset ?? {};
  // A click anywhere on a group header, except on its Refresh button, collapses or expands the group.
  const group = target.closest<HTMLElement>("tr.group")?.dataset.group;
  if (group && (!button || action === "toggle")) {
    const shown = [
      ...byId("rows").querySelectorAll<HTMLElement>("tr.group"),
    ].map((tr) => tr.dataset.group ?? "");
    view.collapsed = toggleGroup(view.collapsed, group, shown, e.altKey);
    return render();
  }
  if (button && (action === "copy-pane" || action === "copy-session")) {
    return copy(button);
  }
  if (!machine) return;
  if (action === "refresh-workspace" && workspace) {
    return refresh({ scope: "workspace", machine, workspace_id: workspace });
  }
  if (!pane) return;
  if (action === "open") return openPanel(machine, pane);
  if (action === "close") return askClose(machine, pane);
  if (action === "refresh") {
    return refresh({ scope: "agent", machine, pane_id: pane });
  }
  if (action === "status") return aimStatusMenu(machine, pane);
  const error = await act(machine, pane, "focus");
  // A success leaves the notice alone: it may hold a failed send that Robert has not read yet.
  if (error) byId("notice").textContent = `Focus failed: ${error}`;
});

/** Runs a copy button (see copyButton). */
async function copy(button: HTMLElement): Promise<void> {
  const { act, id, copy: value = "" } = button.dataset;
  try {
    await navigator.clipboard.writeText(value);
  } catch (err) {
    byId("notice").textContent = `Could not copy ${value}: ${err}`;
    return;
  }
  copiedButton = `${act} ${id}`;
  clearTimeout(copiedTimer);
  copiedTimer = setTimeout(() => {
    copiedButton = null;
    render();
  }, 1000);
  render();
}

byId("refresh-all").addEventListener("click", () => refresh({ scope: "all" }));

// ---------------------------------------------------------------------------
// Setting a status by hand. A click on a row's status badge opens a menu of
// the statuses the AI gives. The badge is the menu's popovertarget, so the
// browser opens and closes the menu. The menu lives outside the table, like
// the panel, so a live update does not close it; each render moves it under
// its agent's new badge.

const statusMenu = byId("status-menu");
statusMenu.innerHTML = MANUAL_STATUSES.map(
  (s) =>
    `<button type="button" class="badge s-${s}" data-status="${s}">${STATUS[s].label}</button>`,
).join("");
/** The agent whose status the open menu sets. */
let statusFor: { machine: string; pane: string } | null = null;

/**
 * Runs on a badge click, before the browser toggles the menu. A click while
 * the menu is open only closes it, as with a select.
 */
function aimStatusMenu(machine: string, pane: string): void {
  if (statusMenu.matches(":popover-open")) return;
  statusFor = { machine, pane };
  placeStatusMenu();
}

/** Puts the open menu under its agent's badge, or closes it when the badge is gone. */
function placeStatusMenu(): void {
  if (!statusFor) return;
  const id = `${statusFor.machine}/${statusFor.pane}`;
  const badge = byId("rows").querySelector(
    `[data-act="status"][data-id="${CSS.escape(id)}"]`,
  );
  if (!badge) {
    statusMenu.hidePopover();
    return;
  }
  const rect = badge.getBoundingClientRect();
  statusMenu.style.top = `${rect.bottom + scrollY + 4}px`;
  statusMenu.style.left = `${rect.left + scrollX}px`;
}

statusMenu.addEventListener("toggle", (e) => {
  if ((e as ToggleEvent).newState === "closed") statusFor = null;
  // A render puts the focus on a new badge, so keyboard users start in the menu.
  else statusMenu.querySelector("button")?.focus();
});

statusMenu.addEventListener("click", async (e) => {
  const status = (e.target as Element).closest<HTMLElement>("button")?.dataset
    .status;
  if (!status || !statusFor) return;
  const { machine, pane } = statusFor;
  statusMenu.hidePopover();
  const error = await act(machine, pane, "status", { status });
  if (error) byId("notice").textContent = `Setting the status failed: ${error}`;
});

// ---------------------------------------------------------------------------
// Closing an agent ends its process, so a click only asks. The dialog names
// what goes, and the server closes the pane only while it holds that agent.

const closeDialog = byId<HTMLDialogElement>("close-dialog");
/** The agent the open close dialog asks about. */
let closing: { machine: string; pane: string; plan: ClosePlan } | null = null;
/** Counts close requests. A slow answer for an earlier click opens no dialog. */
let closeAsks = 0;

async function askClose(machine: string, pane: string): Promise<void> {
  const ask = ++closeAsks;
  let plan: ClosePlan | undefined;
  let error: string | undefined;
  try {
    const res = await fetch(agentUrl(machine, pane, "close"));
    const reply = await res.json();
    if (res.ok) plan = reply;
    else error = reply.error ?? `HTTP ${res.status}`;
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
  }
  if (ask !== closeAsks || closeDialog.open) return;
  if (!plan) {
    byId("notice").textContent = `Close failed: ${error}`;
    return;
  }
  closing = { machine, pane, plan };
  // On storm nearly every agent is "claude", so the dialog names the agent
  // by its work, its workspace, and its tab, as the row shows them.
  const target = targets.get(machine);
  const who = `${plan.agent ?? "unknown"} agent${plan.name ? ` "${plan.name}"` : ""}`;
  byId("close-work").textContent = plan.work ?? plan.title ?? "";
  byId("close-where").textContent =
    `The ${who} in workspace "${plan.workspaceLabel ?? "?"}", tab "${plan.tabLabel ?? "?"}", pane ${plan.pane} on ${target?.info.label ?? machine}.`;
  const items = [`its pane ${plan.pane}`];
  if (plan.tab)
    items.push(`tab "${plan.tabLabel}", since the pane is its only pane`);
  if (plan.workspace)
    items.push(
      `workspace "${plan.workspaceLabel}", since the tab is its last tab`,
    );
  byId("close-items").innerHTML = items
    .map((item) => `<li>${esc(item)}</li>`)
    .join("");
  closeDialog.returnValue = "";
  closeDialog.showModal();
}

// The dialog's form closes it with the button's value: "close" from Close,
// "cancel" from Cancel. Escape leaves the "" set above.
closeDialog.addEventListener("close", async () => {
  const asked = closing;
  closing = null;
  if (!asked || closeDialog.returnValue !== "close") return;
  const { machine, pane, plan } = asked;
  // What the dialog named. The server closes only while this still holds.
  const { agent, session, tab, workspace } = plan;
  const error = await act(machine, pane, "close", {
    agent,
    session,
    tab,
    workspace,
  });
  if (error) byId("notice").textContent = `Closing ${pane} failed: ${error}`;
});

// Hiding a banner only hides the banner. The machine's agents and the machine filter stay.
byId("banners").addEventListener("click", (e) => {
  const button = (e.target as Element).closest<HTMLElement>("button");
  if (button?.dataset.hide) {
    view.hiddenWarnings = [...view.hiddenWarnings, button.dataset.hide];
  } else if (button?.classList.contains("show-warnings")) {
    view.hiddenWarnings = [];
  } else {
    return;
  }
  render();
});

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
  // Escape in the close dialog or the status menu closes only that.
  if (
    e.key === "Escape" &&
    panel &&
    !closeDialog.open &&
    !statusMenu.matches(":popover-open")
  )
    closePanel();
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
