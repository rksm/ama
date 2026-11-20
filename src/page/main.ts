// The dashboard page. It keeps a copy of the server's state, updated over
// Server-Sent Events, and renders the view of src/view/view.ts with the
// filters of the one-off page. The filters also live in the page's URL.

import type { PendingQuestion } from "../conversation/question.ts";
import type {
  AgentView,
  Change,
  ManualStatus,
  Progress,
  Settings,
  State,
  TargetInfo,
  WorkspaceView,
} from "../server/state.ts";
import {
  ALL_STATUSES,
  age,
  aiOnly,
  buildView,
  canMarkUnread,
  countLabels,
  countStatuses,
  countUnread,
  DEFAULT_FILTERS,
  EXCLUDE,
  type Filters,
  filtersQuery,
  findMachine,
  findWorkspace,
  type Group,
  isUnread,
  labelError,
  MANUAL_STATUSES,
  NO_LABEL,
  PRESETS,
  type Preset,
  parseFilters,
  presetOf,
  type Row,
  type RowGroup,
  readLabelTerm,
  type Sort,
  STATUS,
  type Status,
  shortFolder,
  shortSession,
  statusOf,
  tasksLine,
  when,
  workspaceFilterStands,
} from "../view/view.ts";
import {
  act,
  agentUrl,
  createAgentPanel,
  post,
  postJson,
} from "./agent-panel.ts";
import { soloChip, toggleGroup } from "./clicks.ts";
import { askClose, cancelCleanup, closeDialogKey } from "./close-dialog.ts";
import {
  type CompletionSettings,
  completeFolders,
  DEFAULT_COMPLETION,
} from "./completion.ts";
import { askFork, forkDialogKey } from "./fork-dialog.ts";
import {
  badge,
  CLEANUP_TITLE,
  cleanupLabel,
  esc,
  fmt,
  herdrTag,
  ICONS,
  iconButton,
  labelChip,
  labelHue,
  noteHtml,
  setByHand,
  workLink,
} from "./html.ts";
import {
  bindKeys,
  cancel,
  echo,
  moveSelection,
  openLinks,
  type Run,
  recenter,
  restoreDialog,
  select,
  selectedItem,
  shownItems,
  startKeys,
  updateSelection,
} from "./keyboard.ts";
import { type KeyConfig, type KeySection, move, OVERVIEW } from "./keys.ts";
import { editLabels, removeLabel, renameLabel } from "./labels.ts";
import { moves } from "./motion.ts";
import { openActions, openPalette, type PaletteEntry } from "./palette.ts";
import { restored, savedPart, saveOnReload } from "./reload.ts";
import { openResume, resumeCommand } from "./resume.ts";
import {
  moveAgent,
  moveWorkspace,
  renameAgent,
  renameWorkspace,
  restartAgent,
  resumeAfterRestart,
  switchMode,
} from "./runner-actions.ts";
import { showInSidePanel } from "./side-panel.ts";
import {
  DEFAULT_PROMPT_HEIGHT,
  type MaxWidth,
  type PromptHeight,
  refuseFrame,
  SAVED_VIEW,
  savedKeys,
  showEmacsSelection,
  showMaxWidth,
  showTheme,
} from "./start.ts";
import { openStream } from "./stream.ts";

refuseFrame();

// ---------------------------------------------------------------------------
// Live state

let staleDays = 7;
/** The server's switches. While "Show sub-agents" is off, the server sends no sub-agents. */
let settings: Settings = { showSubAgents: false, autoSummaries: false };
const targets = new Map<
  string,
  { info: TargetInfo; agents: Map<string, AgentView> }
>();
let serverDown = false;
/** Why the server refused config.yaml, if it did. */
let configError: string | null = null;
/** The problem of each snippet file that the server skipped, as the server words it. */
let snippetProblems: string[] = [];
/** config.yaml's meta-repo: with it, the palette offers "Start meta agent". */
let metaRepo: string | null = null;

function apply(change: Change): void {
  if (change.type === "state") {
    staleDays = change.state.staleDays;
    const { showSubAgents, autoSummaries } = change.state;
    settings = { showSubAgents, autoSummaries };
    targets.clear();
    for (const { agents, ...info } of change.state.targets) {
      targets.set(info.id, {
        info,
        agents: new Map(agents.map((a) => [a.record.id, a])),
      });
    }
  } else if (change.type === "target") {
    const target = targets.get(change.target.id);
    if (target) target.info = change.target;
  } else if (change.type === "settings") {
    const { showSubAgents, autoSummaries } = change;
    settings = { showSubAgents, autoSummaries };
  } else if (change.type === "config") {
    view.maxWidth = change.config.maxWidth;
    view.promptHeight = change.config.promptHeight;
    agentPanel.setHeight(view.promptHeight);
    view.keys = change.config.keys;
    bindKeys(change.config.keys.overview, change.config.keys.palette);
    view.openFiles = change.config.openFiles;
    view.openLinks = change.config.openLinks;
    view.filtersPerTab = change.config.filtersPerTab;
    view.completion = change.config.completion;
    view.emacsSelection = change.config.emacsSelection;
    showProfiles(change.config.profiles, change.config.defaultAgent);
    metaRepo = change.config.metaRepo;
    configError = change.error;
  } else if (change.type === "snippets") {
    snippetProblems = change.problems;
  } else {
    const target = targets.get(change.target);
    if (!target) return;
    for (const agent of change.upsert)
      target.agents.set(agent.record.id, agent);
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
    ...settings,
    targets: [...targets.values()].map(({ info, agents }) => ({
      ...info,
      agents: [...agents.values()],
    })),
  };
}

// The stream comes back by itself, and the server then sends the full state again.
openStream("/api/events", {
  message: (e) => {
    const change = JSON.parse(e.data) as Change;
    apply(change);
    scheduleRender();
    if (change.type === "state") void restoreOnce().finally(restored);
  },
  state: (up) => {
    serverDown = !up;
    scheduleRender();
  },
  live: () => ({ view, settings, targets }),
});

// ---------------------------------------------------------------------------
// View settings: the filters, kept in the URL, in the tab's sessionStorage,
// and in localStorage, and the page's own settings, kept in localStorage only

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
  /**
   * config.yaml's max-width, as the server last sent it, or null before it
   * did. Kept here, so the next load and the other pages start with it
   * instead of jumping.
   */
  maxWidth: MaxWidth | null;
  /** config.yaml's prompt-min-height and prompt-max-height, as the server last sent them. Kept here for the next load and the conversation page. */
  promptHeight: PromptHeight;
  /**
   * config.yaml's keys, as the server last sent them. Kept here, so the next
   * load and the other pages start with them (see savedKeys).
   */
  keys: Record<KeySection, KeyConfig> | null;
  /** config.yaml's open-files, as the server last sent it. Kept here for the other pages (see savedOpenFiles). */
  openFiles: boolean;
  /** config.yaml's open-links, as the server last sent it. Kept here for every page (see savedLinksOnDesktop). */
  openLinks: string;
  /** config.yaml's filters-per-tab, as the server last sent it. Kept here, since a load needs it before the server answers. */
  filtersPerTab: boolean;
  /** config.yaml's completion section, as the server last sent it. Kept here for the conversation page (see savedCompletion). */
  completion: CompletionSettings;
  /** One line per agent row, for small screens and long lists. */
  compact: boolean;
  /** config.yaml's emacs-selection, as the server last sent it. Kept here for every page with a panel (see savedEmacsSelection). */
  emacsSelection: boolean;
}

const DEFAULTS: View = {
  ...DEFAULT_FILTERS,
  theme: "auto",
  collapsed: [],
  hiddenWarnings: [],
  maxWidth: null,
  promptHeight: DEFAULT_PROMPT_HEIGHT,
  keys: null,
  openFiles: true,
  openLinks: "browser",
  filtersPerTab: true,
  completion: DEFAULT_COMPLETION,
  compact: false,
  emacsSelection: false,
};
let view: View = { ...DEFAULTS };
try {
  const saved = JSON.parse(localStorage.getItem(SAVED_VIEW) ?? "null");
  if (saved) view = { ...DEFAULTS, ...saved, search: "" };
} catch {
  // Storage is unavailable: use the defaults.
}
/**
 * The saved view's fields as JSON, as this tab last read or wrote them. Every
 * tab saves at each render, so save writes only the fields that the tab
 * changed since: a tab that sat open undoes no other tab's theme or hidden
 * warnings.
 */
const tabSaved = new Map(
  Object.entries(view).map(([key, value]) => [key, JSON.stringify(value)]),
);
/**
 * The sessionStorage keys of the tab's last query, collapsed groups, and
 * compact switch. With filters-per-tab, each tab keeps its own filters, folds,
 * and rows, so "/", as from a conversation page's "All agents", shows the
 * tab's view, not the one that another tab saved last.
 */
const TAB_QUERY = "herdr-dashboard-tab-query";
const TAB_COLLAPSED = "herdr-dashboard-tab-collapsed";
const TAB_COMPACT = "herdr-dashboard-tab-compact";

// A URL with a query names the whole view, so a bookmark shows what it
// showed. A URL without one shows the filters that any tab saved last,
// without their search, unless config.yaml's filters-per-tab has the tab
// show its own last view.
let query = location.search.slice(1);
try {
  if (view.filtersPerTab) {
    query ||= sessionStorage.getItem(TAB_QUERY) ?? "";
    const collapsed = JSON.parse(
      sessionStorage.getItem(TAB_COLLAPSED) ?? "null",
    );
    if (Array.isArray(collapsed)) view.collapsed = collapsed;
    const compact = sessionStorage.getItem(TAB_COMPACT);
    if (compact) view.compact = compact === "true";
  }
} catch {
  // Storage is unavailable: the saved filters, folds, and rows.
}
const urlParams = new URLSearchParams(query);
if (urlParams.size) {
  const { filters, errors } = parseFilters(urlParams);
  view = { ...view, ...filters };
  if (errors.length)
    byId("notice").textContent = `Ignored in the URL: ${errors.join("; ")}.`;
}
byId<HTMLInputElement>("q").value = view.search;

/** Saves the settings, and puts the filters into the URL and the tab's storage. */
function save(): void {
  // A new tab starts without a search. The tab's own query keeps it.
  const { search: _, ...fields } = view;
  const query = filtersQuery(view);
  try {
    const changed = Object.entries(fields).filter(
      ([key, value]) => JSON.stringify(value) !== tabSaved.get(key),
    );
    if (changed.length) {
      const saved = JSON.parse(localStorage.getItem(SAVED_VIEW) ?? "null");
      localStorage.setItem(
        SAVED_VIEW,
        JSON.stringify({ ...saved, ...Object.fromEntries(changed) }),
      );
      for (const [key, value] of changed) {
        tabSaved.set(key, JSON.stringify(value));
      }
    }
    sessionStorage.setItem(TAB_QUERY, query);
    sessionStorage.setItem(TAB_COLLAPSED, JSON.stringify(view.collapsed));
    sessionStorage.setItem(TAB_COMPACT, String(view.compact));
  } catch {
    // Storage is unavailable: the settings last until the page reloads.
  }
  if (query !== location.search.slice(1)) {
    history.replaceState(null, "", query ? `?${query}` : location.pathname);
  }
}

// ---------------------------------------------------------------------------
// Rendering

/** An agent row's data-key. It names the row across renders. */
const agentKey = (row: Row) => `agent ${row.target.id}/${row.agent.record.id}`;

/**
 * The question that a blocked agent waits on, in one line, such as "Asks:
 * Which auth method should the API use? (1 more question)".
 */
function asks({ questions }: Pick<PendingQuestion, "questions">): string {
  const more = questions.length - 1;
  const rest =
    more === 0 ? "" : ` (${more} more question${more === 1 ? "" : "s"})`;
  return `Asks: ${questions[0]?.question ?? ""}${rest}`;
}

function rowHtml(row: Row, group: string): string {
  const { record, progress, error, outdated } = row.agent;
  const stored = row.agent.summary;
  const summary = stored?.summary;
  const stale = row.stale;
  const classes = [
    "agent",
    stale ? "stale" : "",
    row.target.status === "offline" ? "offline" : "",
  ].join(" ");
  // Without a summary, the terminal title is the best hint: Claude sets it to the session's topic.
  const work = summary
    ? fmt(summary.work)
    : `<span class="muted">${esc(record.title || "—")}</span>`;
  const note = stored
    ? noteHtml(
        stored.summary.next,
        stored.summary.links,
        `summarized ${age(stored.ranAt, Date.now())} in ${(stored.runMs / 1000).toFixed(1)} s`,
        outdated,
      )
    : `<span class="muted">not summarized</span>`;
  const { question, cleanup } = row.agent;
  // A runner's plan is long Markdown, which the form shows.
  const asked = question
    ? `<div>${"kind" in question && question.kind === "plan" ? "Asks to approve its plan." : fmt(asks(question))}</div>`
    : "";
  // A runner's newest note, such as a request that it declined.
  const told = record.runner?.notes.at(-1);
  const runnerNote = told
    ? `<div class="muted">Note, ${esc(age(told.at, Date.now()))}: ${esc(told.text)}</div>`
    : "";
  // A runner's agent whose permission mode may stop it for a permission.
  const mode = record.runner?.asks
    ? (record.runner.permissionMode ?? "default")
    : null;
  const modeTag = mode
    ? `<span class="tag" title="The permission mode ${esc(mode)} may stop the agent to ask for a permission">${esc(mode)} mode</span>`
    : "";
  const open = tasksLine(row.agent.tasks);
  const tasks = open ? `<div class="tasks">${esc(open)}</div>` : "";
  const failed = `${error ? `<div class="error">Refresh failed: ${esc(error)}</div>` : ""}${cleanup?.error ? `<div class="error">Cleanup check failed: ${esc(cleanup.error)}</div>` : ""}`;
  const cleaning = cleanup
    ? `<span class="tag" title="${CLEANUP_TITLE}">${cleanupLabel(cleanup)}</span>`
    : "";
  const date =
    row.date === null
      ? `<span class="muted">—</span>`
      : `${when(row.date)}<br><span class="age">${age(row.date, Date.now())}</span>`;
  const ids = `data-id="${esc(`${row.target.id}/${record.id}`)}" data-machine="${esc(row.target.id)}" data-pane="${esc(record.id)}"`;
  // A runner that was too old for an action, or did not answer.
  const restart = row.agent.restart
    ? `<div class="error">${esc(row.agent.restart)} <button type="button" class="button" data-act="restart" ${ids}>Restart</button></div>`
    : "";
  const answerOrPrompt =
    record.status === "blocked"
      ? "Answer this agent's question"
      : "Prompt this agent";
  const id = `${row.target.id}/${record.id}`;
  const session = record.conversation;
  // The session reference names the agent program, so the tag next to the pane ID shows only without one.
  const sessionRef = session
    ? `<span class="session">${copyButton("copy-session", id, `Copy session ${session.kind === "path" ? "file" : "ID"}\n${session.value}`, session.value, `${esc(session.agent)} ${esc(shortSession(session))}`)}</span>`
    : record.harness && record.harness !== "claude"
      ? `<span class="tag">${esc(record.harness)}</span>`
      : "";
  // In the workspace grouping, the group header names the workspace and its
  // machine. So the row leaves out the Workspace column, and the Pane column
  // shows the tab first and the folder last.
  const tab = row.agent.tabLabel
    ? `<span class="tab" title="Tab">${esc(row.agent.tabLabel)}</span>`
    : "";
  // A path breaks only after a slash.
  const folder = record.cwd
    ? `<span class="folder">${copyButton("copy-folder", id, `Copy the working directory\n${record.cwd}`, record.cwd, esc(shortFolder(record.cwd)).replaceAll("/", "/<wbr>"))}</span>`
    : "";
  // A workspace's header shows the labels that all its agents have.
  const byWorkspace = view.group === "workspace";
  const ownLabels = byWorkspace
    ? row.labels.filter((l) => !row.workspaceLabels.includes(l))
    : row.labels;
  const fromAi = aiOnly(row.agent, row.workspace);
  const labels = ownLabels.length
    ? `<span class="labels">${ownLabels.map((l) => labelChip(l, fromAi.includes(l))).join(" ")}</span>`
    : "";
  // N and P jump between the agents that wait for Robert: those of the preset "Needs you".
  const you: readonly Status[] = PRESETS.you;
  const waiting = you.includes(row.status) ? " data-waiting" : "";
  // The compact row: a dot in the status's color, the name and the work in
  // one link to the conversation, and the age.
  if (view.compact) {
    const name = byWorkspace
      ? row.agent.tabLabel || record.id
      : `${row.workspaceLabel}${row.agent.tabLabel ? ` · ${row.agent.tabLabel}` : ""}`;
    const label = STATUS[row.status].label;
    const ago =
      row.date === null
        ? ""
        : `<span title="${esc(when(row.date))}">${shortAge(row.date)}</span>`;
    return `<tr class="${classes} compact${isUnread(row.agent) ? " unread" : ""}" data-key="${esc(agentKey(row))}" data-group="${esc(group)}"${waiting}><td colspan="${columnCount()}"><div class="line"><button type="button" class="dot s-${row.status}" title="${label}. Set the status by hand, until the next summary." aria-label="${label}" popovertarget="status-menu" data-act="status" ${ids}></button>${workLink(conversationUrl(row), `<span class="who">${esc(name)}</span><span class="what">${work}</span>`, `data-act="conversation" data-id="${esc(id)}"`)}<span class="age">${progressMark(progress)}${ago}</span></div></td></tr>`;
  }
  return `<tr class="${classes}" data-key="${esc(agentKey(row))}" data-group="${esc(group)}"${waiting}>
    <td data-label="Status"><button type="button" class="badge s-${row.status}" title="Set the status by hand, until the next summary" popovertarget="status-menu" data-act="status" ${ids}>${STATUS[row.status].label}</button>${herdrTag(row.agent)}${modeTag}${row.agent.manualStatus && !row.agent.silenced ? setByHand("The next summary replaces it") : ""}${cleaning}${progressMark(progress)}${labels}</td>
    ${byWorkspace ? "" : `<td data-label="Workspace">${esc(row.workspaceLabel)}${row.target.id !== "local" ? `<span class="tag">${esc(row.target.label)}</span>` : ""}${tab}${folder}</td>`}
    <td data-label="Pane" class="pane">${byWorkspace ? tab : ""}${copyButton("copy-pane", id, "Copy pane ID", record.id, `<code>${esc(record.id)}</code>`)} ${sessionRef}${record.name ? `<span class="name">${esc(record.name)}</span>` : ""}${byWorkspace ? folder : ""}</td>
    <td data-label="What it works on">${workLink(conversationUrl(row), work, `data-act="conversation" data-id="${esc(id)}"`)}</td>
    <td data-label="Last activity" class="when">${date}${stale ? `<span class="tag">stale</span>` : ""}</td>
    <td data-label="State and next step" class="note">${asked}${runnerNote}${restart}${tasks}${note}${failed}</td>
    <td data-label="Actions" class="actions">${iconButton("prompt", answerOrPrompt, `data-act="open" ${ids}`)} ${iconButton("silence", "Silence this agent until it does something", `data-act="silence" ${ids}`)} ${iconButton("power", "Close this agent", `data-act="close" ${ids}`)}</td>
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
function groupHtml(
  { key, label, rows, date }: RowGroup,
  open: boolean,
): string {
  // Herdr's states that want a look, as badges in Herdr's colors right after
  // the group's name, so a folded group shows them too. Each counts the
  // group's agents in that state. The gray counts leave out Blocked and
  // Working, which the badges show.
  const inHerdr = (state: string) =>
    rows.filter((r) => r.agent.record.status === state).length;
  const herdrStates = [
    ["blocked", inHerdr("blocked"), "waits for an answer"],
    ["working", inHerdr("working"), "runs a turn"],
    ["unread", countUnread(rows), "finished a turn that nobody has read since"],
  ] as const;
  const herdrBadge = (
    [state, count, what]: (typeof herdrStates)[number],
    text: string,
  ) =>
    count
      ? `<span class="tag ${state}" title="${count === 1 ? "An agent" : `${count} agents`} of this group ${what}">${text}</span>`
      : "";
  // The group's first status in the status order colors the bar on its left.
  const first = rows.reduce(
    (a, r) => (STATUS[r.status].order < STATUS[a].order ? r.status : a),
    rows[0]?.status ?? "unsummarized",
  );
  const workspace = view.group === "workspace" ? rows[0] : undefined;
  // A compact header leaves out the name of this machine.
  const name =
    view.compact && workspace?.target.id === "local"
      ? workspace.workspaceLabel
      : label;
  const toggle = `<button type="button" class="group-toggle" data-act="toggle" data-id="${esc(key)}" aria-expanded="${open}" title="Collapse or expand. Alt-click: all groups.">${esc(name)}</button>`;
  const { buttons, progress, line, failed } = workspaceParts(workspace);
  const start = `<tr class="group${view.compact ? " compact" : ""}" data-group="${esc(key)}" data-key="${esc(`group ${key}`)}" data-header><td colspan="${columnCount()}"><span class="mark s-${first}" aria-hidden="true"></span>`;

  // The compact header: one line with the name, a count per status in the
  // status's color, the unread count, the workspace's buttons, and the age,
  // and under it the workspace's AI line, cut to one line.
  if (view.compact) {
    const counts = Object.entries(countStatuses(rows))
      .filter(([, n]) => n)
      .map(
        ([s, n]) =>
          `<span class="count s-${s}" title="${n} ${STATUS[s as Status].label.toLowerCase()}">${n}</span>`,
      )
      .join("");
    const unread = herdrStates[2];
    const last =
      date === null
        ? ""
        : `<span class="age" title="last activity ${esc(when(date))}">${shortAge(date)}</span>`;
    return `${start}<div class="head">${toggle}<span class="counts">${counts}${herdrBadge(unread, String(unread[1]))}</span>${progress}${buttons}${last}</div>${line}${failed}</td></tr>`;
  }

  const badges = herdrStates
    .map((state) => herdrBadge(state, `${state[1]} ${state[0]}`))
    .join("");
  const counts = Object.entries(countStatuses(rows))
    .filter(([s, n]) => n && s !== "blocked" && s !== "working")
    .map(([s, n]) => `${n} ${STATUS[s as Status].label.toLowerCase()}`)
    .join(", ");
  const last =
    date === null
      ? ""
      : `<span title="${esc(when(date))}">last activity ${age(date, Date.now())}</span>`;
  const meta = [counts, last].filter(Boolean).join(" · ");
  const labels = (workspace?.workspaceLabels ?? [])
    .map((l) => ` ${labelChip(l)}`)
    .join("");
  return `${start}${toggle}${labels}${badges}<span class="meta">${meta}</span>${workspace ? ` ${buttons}${progress}${line}${failed}` : ""}</td></tr>`;
}

/**
 * The parts of a workspace's group header: the buttons New agent and
 * Silence, the progress mark, the AI line, and a failed refresh. Empty
 * without a workspace.
 */
function workspaceParts(row: Row | undefined) {
  if (!row) return { buttons: "", progress: "", line: "", failed: "" };
  const id = row.agent.record.workspaceId;
  const { workspace } = row;
  const ids = `data-id="${esc(`${row.target.id}/${id}`)}" data-machine="${esc(row.target.id)}" data-workspace="${esc(id)}"`;
  return {
    buttons: `${iconButton("plus", "Start an agent in a new tab of this workspace", `data-act="new-agent" ${ids}`)} ${iconButton("silence", "Silence this workspace's agents until they do something", `data-act="silence-workspace" ${ids}`)}`,
    progress: progressMark(workspace?.progress),
    line: workspace?.line
      ? `<div class="ws-line">${fmt(workspace.line.line)}</div>`
      : "",
    failed: workspace?.error
      ? `<div class="error">Refresh failed: ${esc(workspace.error)}</div>`
      : "",
  };
}

/** An age without "ago", such as "3 h" or "now", for the compact view. */
function shortAge(ms: number): string {
  return age(ms, Date.now()).replace(" ago", "").replace("just now", "now");
}

function conversationUrl(row: Row): string {
  return `/agents/${encodeURIComponent(row.target.label)}/${encodeURIComponent(row.agent.record.id)}`;
}

/**
 * The mark of a summary that waits or runs: the Refresh icon, which turns
 * while the summary runs. It is not a button: agents and workspaces refresh
 * through the auto summaries and the r key.
 */
function progressMark(progress: Progress | null | undefined): string {
  if (!progress) return "";
  const label =
    progress === "running" ? "Summarizing…" : "Waiting to summarize";
  return `<span class="progress-mark" role="img" data-progress="${progress}" title="${label}" aria-label="${label}"><svg viewBox="0 0 24 24" aria-hidden="true">${ICONS.refresh}</svg></span>`;
}

/** The table's columns: the workspace grouping leaves out the Workspace column (see rowHtml). */
function columnCount(): number {
  return view.group === "workspace" ? 6 : 7;
}

function bodyHtml(groups: RowGroup[]): string {
  if (!groups.length)
    return `<tr><td colspan="${columnCount()}" class="empty">No agents match these filters.</td></tr>`;
  return groups
    .map((group) => {
      const rows = () =>
        group.rows.map((row) => rowHtml(row, group.key)).join("");
      // The one group of the grouping "none" has no header.
      if (group.label === null) return rows();
      const open = !view.collapsed.includes(group.key);
      return groupHtml(group, open) + (open ? rows() : "");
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
    } else if (info.status === "online" && info.error) {
      // An online machine of runners says what is wrong with it, such as an
      // ama that needs a deploy (records.ts).
      banners.push(
        `<div class="banner"><span><strong>${esc(info.label)}</strong> ${esc(info.error)}.</span></div>`,
      );
    }
  }
  if (configError) {
    banners.push(
      `<div class="banner"><span>${esc(configError)}. The dashboard keeps the settings it had before.</span></div>`,
    );
  }
  for (const problem of snippetProblems) {
    banners.push(`<div class="banner"><span>${esc(problem)}.</span></div>`);
  }
  if (hidden) {
    banners.push(
      `<button type="button" class="show-warnings" title="Show the hidden warnings again">${hidden} hidden ${hidden === 1 ? "warning" : "warnings"}</button>`,
    );
  }
  const sub = `Live: ${parts.join(", ")}. Last activity is the newest message of each transcript, or, without one, the last status change this server saw.`;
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
  updateSelection();
  shownGroups = table.groups;
  listedRows = table.rows;
  updatePanel();
  // The toolbar's button does what S-TAB does, for a phone without keys.
  const fold = foldState();
  const foldButton = byId("fold-all");
  foldButton.hidden = !fold.groups.length;
  foldButton.textContent = fold.allFolded ? "Expand all" : "Collapse all";

  const counts = countStatuses(table.rows);
  byId("chips").innerHTML = ALL_STATUSES.map(
    (s) =>
      `<button type="button" class="chip s-${s}" data-status="${s}" aria-pressed="${view.statuses.includes(s)}" title="Ctrl-click: only this status, or all again">${STATUS[s].label} ${counts[s]}</button>`,
  ).join("");
  // The label chips, absent while no agent has a label and the filter names none.
  const counted = countLabels(table.rows, view.labels);
  const labelChips = byId("label-chips");
  labelChips.hidden = !counted.labels.length && !view.labels.length;
  // An excluded label's chip shows a minus and strikes its text through.
  const labelChip = (
    label: string,
    text: string,
    kind: string,
    style: string,
    title: string,
  ) => {
    const choice = labelChoice(label);
    const excluded = choice === "exclude";
    return `<button type="button" class="chip ${kind}${excluded ? " excluded" : ""}" style="${style}" title="${title}" data-label="${esc(label)}" aria-pressed="${choice !== "off"}">${excluded ? "−" : ""}${text}</button>`;
  };
  labelChips.innerHTML = [
    ...counted.labels.map(([label, count]) =>
      labelChip(
        label,
        `${esc(label)} ${count}`,
        "label-chip",
        labelHue(label),
        "Click: only the agents with this label, then all but those, then all again",
      ),
    ),
    labelChip(
      NO_LABEL,
      `No label ${counted.none}`,
      "s-unsummarized",
      "",
      "Click: only the agents without a label, then only those with one, then all again",
    ),
  ].join("");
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
    if (key === "workspace") th.hidden = view.group === "workspace";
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
  byId<HTMLInputElement>("unreadOnly").checked = view.unreadOnly;
  byId<HTMLInputElement>("compact").checked = view.compact;
  document.body.classList.toggle("compact", view.compact);
  byId("unreadCount").textContent = String(countUnread(table.rows));
  byId<HTMLInputElement>("showSubAgents").checked = settings.showSubAgents;
  byId<HTMLInputElement>("autoSummaries").checked = settings.autoSummaries;
  byId("staleDays").textContent = String(staleDays);
  showTheme(view.theme);
  showMaxWidth(view.maxWidth?.overview);
  showEmacsSelection(view.emacsSelection);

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
  openStarted(table.rows, table.groups);
  selectClosedIn(state, table.groups);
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

/** Turns a status chip on or off. `solo` selects only that chip, or the chips of "All" again. */
function toggleChip(status: Status, solo: boolean): void {
  if (solo) view.statuses = soloChip(view.statuses, status, PRESETS.all);
  else if (view.statuses.includes(status))
    view.statuses = view.statuses.filter((s) => s !== status);
  else view.statuses = [...view.statuses, status];
  render();
}

/** What the label filter does with a label, or with NO_LABEL: show only the agents with it, hide them, or neither. */
type LabelChoice = "off" | "include" | "exclude";

function labelChoice(label: string): LabelChoice {
  if (view.labels.includes(label)) return "include";
  return view.labels.includes(EXCLUDE + label) ? "exclude" : "off";
}

/**
 * Sets what the label filter does with a label. Including "No label" turns
 * the other included labels off, and including any of them turns "No label"
 * off. Excluded labels stay.
 */
function setLabel(label: string, choice: LabelChoice): void {
  const others = view.labels.filter((t) => {
    const term = readLabelTerm(t);
    const clashes =
      choice === "include" &&
      !term.excluded &&
      (label === NO_LABEL || term.label === NO_LABEL);
    return term.label !== label && !clashes;
  });
  if (choice === "include") others.push(label);
  if (choice === "exclude") others.push(EXCLUDE + label);
  view.labels = others.sort();
  render();
}

/** A click on a label chip: off, then include, then exclude, then off again. */
const NEXT_CHOICE: Record<LabelChoice, LabelChoice> = {
  off: "include",
  include: "exclude",
  exclude: "off",
};

function showPreset(name: Preset): void {
  view.statuses = [...PRESETS[name]];
  render();
}

byId("chips").addEventListener("click", (e) => {
  const status = (e.target as HTMLElement).closest<HTMLElement>(".chip")
    ?.dataset.status as Status | undefined;
  // Cmd-click on macOS, where ctrl-click opens the context menu.
  if (status) toggleChip(status, e.ctrlKey || e.metaKey);
});
byId("label-chips").addEventListener("click", (e) => {
  const label = (e.target as HTMLElement).closest<HTMLElement>(".chip")?.dataset
    .label;
  if (label) setLabel(label, NEXT_CHOICE[labelChoice(label)]);
});
byId("preset").addEventListener("click", (e) => {
  const name = (e.target as HTMLElement).closest<HTMLElement>("button")?.dataset
    .preset;
  if (name && name in PRESETS) showPreset(name as Preset);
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
byId<HTMLInputElement>("compact").addEventListener("change", (e) => {
  view.compact = (e.target as HTMLInputElement).checked;
  render();
});
byId<HTMLInputElement>("unreadOnly").addEventListener("change", (e) => {
  view.unreadOnly = (e.target as HTMLInputElement).checked;
  render();
});
// The server owns these switches, so each checkbox follows what the server says.
for (const name of ["showSubAgents", "autoSummaries"] as const) {
  byId<HTMLInputElement>(name).addEventListener("change", async (e) => {
    const on = (e.target as HTMLInputElement).checked;
    (e.target as HTMLInputElement).checked = settings[name];
    try {
      await postJson("/api/settings", { [name]: on });
    } catch (err) {
      byId("notice").textContent = `Could not change the setting: ${err}`;
    }
  });
}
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

/** The agent the panel shows. */
let panel: { machine: string; pane: string } | null = null;
/** The panel's prompt form and answer view, shared with the conversation page. */
const agentPanel = createAgentPanel({
  notice: (text) => {
    byId("notice").textContent = text;
  },
  height: view.promptHeight,
  completion: () => view.completion,
  resume: openResume,
});
byId("panel").append(agentPanel.node);
/** The copy button that just copied, as "<data-act> <data-id>". Renders keep its "Copied" mark. */
let copiedButton: string | null = null;
let copiedTimer: ReturnType<typeof setTimeout> | undefined;

function openPanel(machine: string, pane: string): void {
  panel = { machine, pane };
  // The conversation page names the machine by its label, as in its URL.
  const label = targets.get(machine)?.info.label ?? machine;
  agentPanel.open({ machine: label, pane });
  byId<HTMLDialogElement>("panel").show();
  updatePanel();
  agentPanel.focus();
}

// A reload for new code keeps the open panel (reload.ts).
saveOnReload("overview", () => panel);
let restoring: Promise<void> | undefined;
/**
 * Opens what the last reload found open, once the page shows the first
 * state. Later calls wait for the first.
 */
function restoreOnce(): Promise<void> {
  restoring ??= restore();
  return restoring;
}
async function restore(): Promise<void> {
  render(false);
  const saved = savedPart<typeof panel>("overview");
  if (saved) openPanel(saved.machine, saved.pane);
  await restoreDialog();
}

function closePanel(): void {
  panel = null;
  agentPanel.open(null);
  byId<HTMLDialogElement>("panel").close();
}

/** Shows the panel's agent as it is now. Runs on every render. */
function updatePanel(): void {
  if (!panel) return;
  const target = targets.get(panel.machine);
  const agent = target?.agents.get(panel.pane);
  const workspace = target?.info.workspaces.find(
    (w) => w.id === agent?.record.workspaceId,
  );
  const name = agent?.record.name ? ` (${agent.record.name})` : "";
  byId("panel-title").textContent =
    `${workspace?.label ?? target?.info.label ?? ""} · ${panel.pane}${name}`;
  byId("panel-sub").innerHTML = agent
    ? `${badge(statusOf(agent))}${herdrTag(agent)} ${esc(target?.info.label)}`
    : "This agent is gone.";
  agentPanel.update(
    agent?.record.status ?? null,
    agent?.question ?? null,
    agent?.record.harness,
    agent?.record.runner?.queue ?? [],
  );
}

byId("rows").addEventListener("click", (e) => {
  const target = e.target as Element;
  const button = target.closest<HTMLElement>("button[data-act]");
  const { act: action, machine, pane, workspace } = button?.dataset ?? {};
  // A click anywhere on a group header, except on its buttons, collapses or expands the group.
  const group = target.closest<HTMLElement>("tr.group")?.dataset.group;
  if (group && (!button || action === "toggle")) {
    const shown = [
      ...byId("rows").querySelectorAll<HTMLElement>("tr.group"),
    ].map((tr) => tr.dataset.group ?? "");
    view.collapsed = toggleGroup(view.collapsed, group, shown, e.altKey);
    return render();
  }
  if (button?.dataset.copy !== undefined) {
    return copy(button.dataset.copy, button);
  }
  if (!machine) return;
  if (action === "silence-workspace" && workspace) {
    return setStatus(workspaceStatusUrl(machine, workspace), "silenced");
  }
  // The button sits in the header of its workspace's group.
  const first = shownGroups.find((g) => g.key === group)?.rows[0];
  if (action === "new-agent" && first) return askNewAgent(first);
  if (!pane) return;
  if (action === "open") return openPanel(machine, pane);
  if (action === "close") {
    const label = targets.get(machine)?.info.label ?? machine;
    return askClose(machine, pane, "close", label);
  }
  if (action === "silence") {
    return setStatus(agentUrl(machine, pane, "status"), "silenced");
  }
  if (action === "status") return aimStatusMenu(machine, pane);
  if (action === "restart") {
    const agent = targets.get(machine)?.agents.get(pane);
    return agent && restartAgent(machine, agent);
  }
});

/** Copies a value. A copy button (see copyButton) then says "Copied" for a second. */
async function copy(value: string, button?: HTMLElement | null): Promise<void> {
  try {
    await navigator.clipboard.writeText(value);
  } catch (err) {
    byId("notice").textContent = `Could not copy ${value}: ${err}`;
    return;
  }
  echo(`Copied ${value}`);
  if (!button) return;
  copiedButton = `${button.dataset.act} ${button.dataset.id}`;
  clearTimeout(copiedTimer);
  copiedTimer = setTimeout(() => {
    copiedButton = null;
    render();
  }, 1000);
  render();
}

byId("refresh-all").addEventListener("click", () => refreshShown());
byId("fold-all").addEventListener("click", foldAll);
byId("new-workspace").addEventListener("click", () => askNewWorkspace());

// ---------------------------------------------------------------------------
// Setting a status by hand. A click on a row's status badge opens a menu of
// the statuses the AI gives, and Silenced. The badge is the menu's
// popovertarget, so the browser opens and closes the menu. The menu lives
// outside the table, like the panel, so a live update does not close it;
// each render moves it under its agent's new badge. The keys S y, S i, S d,
// and S s set a status without the menu, also for a whole workspace. The
// Silence buttons of an agent row and a workspace header silence the agent
// or the workspace. The menu's Mark unread entry, and S u, mark the agent
// unread. While the agent works, its last entry, and C-c C-k, stop
// its turn in the agent panel.

const statusMenu = byId("status-menu");
const statusEntries = MANUAL_STATUSES.map(
  (s) =>
    `<button type="button" class="badge s-${s}" data-status="${s}">${STATUS[s].label}</button>`,
).join("");
statusMenu.innerHTML = `${statusEntries}<button type="button" class="badge mark-unread" data-unread title="Only an idle agent can be marked unread">Mark unread</button><button type="button" class="badge stop-turn" data-stop title="Stop the agent's turn">Stop</button>`;
const unreadEntry = statusMenu.querySelector(
  "[data-unread]",
) as HTMLButtonElement;
const stopEntry = statusMenu.querySelector("[data-stop]") as HTMLButtonElement;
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
  const agent = targets.get(statusFor.machine)?.agents.get(statusFor.pane);
  unreadEntry.disabled = !agent || !canMarkUnread(agent);
  stopEntry.hidden = agent?.record.status !== "working";
  const rect = badge.getBoundingClientRect();
  statusMenu.style.top = `${rect.bottom + scrollY + 4}px`;
  statusMenu.style.left = `${rect.left + scrollX}px`;
}

statusMenu.addEventListener("toggle", (e) => {
  if ((e as ToggleEvent).newState === "closed") statusFor = null;
  // A render puts the focus on a new badge, so keyboard users start in the menu.
  else statusMenu.querySelector("button")?.focus();
});

statusMenu.addEventListener("click", (e) => {
  const button = (e.target as Element).closest<HTMLElement>("button");
  if (!button || !statusFor) return;
  const { machine, pane } = statusFor;
  statusMenu.hidePopover();
  if (button.dataset.unread !== undefined) return markUnread(machine, pane);
  if (button.dataset.stop !== undefined) return stopAgent(machine, pane);
  setStatus(
    agentUrl(machine, pane, "status"),
    button.dataset.status as ManualStatus | "silenced",
  );
});

/**
 * Stops an agent's turn in the agent panel, which shows how the stop goes
 * and takes the text from the program's prompt box.
 */
function stopAgent(machine: string, pane: string): void {
  if (panel?.machine !== machine || panel.pane !== pane)
    openPanel(machine, pane);
  agentPanel.stop();
}

/** Marks an idle agent unread. */
async function markUnread(machine: string, pane: string): Promise<void> {
  const error = await act(machine, pane, "unread");
  if (error) byId("notice").textContent = `Marking unread failed: ${error}`;
  else echo(`Marked ${pane} unread`);
}

function workspaceStatusUrl(machine: string, workspace: string): string {
  return `/api/workspaces/${encodeURIComponent(machine)}/${encodeURIComponent(workspace)}/status`;
}

/** Sets the status by hand at `url`: an agent's, or a workspace's for all its agents. */
async function setStatus(
  url: string,
  status: ManualStatus | "silenced",
): Promise<void> {
  const error = await post(url, { status });
  if (error) byId("notice").textContent = `Setting the status failed: ${error}`;
  else echo(`Status set to ${STATUS[status].label}`);
}

/** Ends every silence, on every machine. The palette offers it while an agent is silenced. */
async function unsilenceAll(): Promise<void> {
  const error = await post("/api/unsilence", {});
  if (error) byId("notice").textContent = `Unsilencing failed: ${error}`;
  else echo("Unsilenced all agents");
}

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

// ---------------------------------------------------------------------------
// Starting an agent: in a new tab of a workspace (a workspace header's +
// button, or a on its rows), or in a new workspace (the toolbar's New
// workspace button, or A). The dialog asks for the agent's name and its
// profile, and for a new workspace its name and folder. It also asks for
// labels: a new workspace gets them, and in a new tab the agent. The server
// starts the agent with that profile of config.yaml (start.ts), and the
// page opens the agent's conversation once its row shows.

const startDialog = byId<HTMLDialogElement>("start-dialog");
const workspaceField = byId<HTMLInputElement>("start-workspace");
const tabField = byId<HTMLInputElement>("start-tab");
const folderField = byId<HTMLInputElement>("start-folder");
const folderList = completeFolders(folderField);
const labelsField = byId<HTMLInputElement>("start-labels");

/** The label names typed in the Start dialog, with spaces or commas between them. */
function typedLabels(): string[] {
  const names = labelsField.value.toLowerCase().split(/[\s,]+/);
  return [...new Set(names.filter(Boolean))];
}

// A name that is no label keeps the form from starting an agent, and the
// browser shows why at the field.
labelsField.addEventListener("input", () => {
  const error = typedLabels()
    .map(labelError)
    .find((e) => e !== null);
  labelsField.setCustomValidity(error ?? "");
});
/** The keys that the dialog's buttons had before profiles: a profile under a harness's name keeps its harness's key. */
const HARNESS_KEYS: Record<string, string> = {
  claude: "c",
  codex: "x",
  pi: "p",
};

/**
 * Makes one button per profile of config.yaml, with config.yaml's
 * default-agent first. The first submit button is the form's default, so
 * RET in a text field starts that profile. A button's key is the first
 * letter of its profile's name that no profile before it in config.yaml
 * took, so a key does not change with the default.
 */
function showProfiles(
  profiles: Record<string, { harness: string }>,
  defaultAgent: string,
): void {
  const taken = new Set<string>();
  const buttons = Object.entries(profiles).map(([name, { harness }]) => {
    const key = [HARNESS_KEYS[name], ...name.toLowerCase()].find(
      (k) => k !== undefined && /^[a-z]$/.test(k) && !taken.has(k),
    );
    if (key) taken.add(key);
    const keyHtml = key ? ` <kbd>${key}</kbd>` : "";
    return {
      name,
      html: `<button type="submit" value="${esc(name)}" title="${esc(`A ${harness} agent`)}"${key ? ` data-key="${key}"` : ""}>${esc(name)}${keyHtml}</button>`,
    };
  });
  buttons.sort(
    (a, b) => Number(b.name === defaultAgent) - Number(a.name === defaultAgent),
  );
  byId("start-profiles").innerHTML = buttons.map((b) => b.html).join("");
}

/** The data-key of the agent that the last start began, until its conversation opens, for a minute at most. */
let started: { key: string; until: number } | null = null;
/**
 * Where the open Start dialog starts its agent: in a workspace, or in a new
 * workspace after `after`. The IDs of the agent and of a new workspace come
 * with the dialog, so a start that is sent twice starts one agent.
 */
let starting:
  | { machine: string; workspace: string; id: string }
  | { machine: string; after: string | null; id: string; workspaceId: string }
  | null = null;

/** A new ID for an agent or a workspace, as newId in src/runner/paths.ts makes it, which the page cannot import. */
const newId = () => crypto.randomUUID().replaceAll("-", "").slice(0, 12);

/**
 * Opens the Start dialog with empty names, no labels, and the given folder.
 * For a new workspace, it asks for the workspace's name too. The first
 * field has the focus: the workspace's name, or for a new tab the tab's.
 */
function askStart(
  start:
    | { machine: string; workspace: string }
    | { machine: string; after: string | null },
  title: string,
  where: string,
  folder: string,
): void {
  starting =
    "workspace" in start
      ? { ...start, id: newId() }
      : { ...start, id: newId(), workspaceId: newId() };
  byId("start-title").textContent = title;
  byId("start-where").textContent = where;
  byId("start-workspace-field").hidden = "workspace" in start;
  byId("start-labels-of").textContent =
    "workspace" in start ? "of the agent" : "of the workspace";
  workspaceField.value = "";
  tabField.value = "";
  folderField.value = folder;
  folderList.load(start.machine);
  labelsField.value = "";
  labelsField.setCustomValidity("");
  startDialog.showModal();
}

/** The new tab goes in the row's workspace, and starts in its agent's folder. */
function askNewAgent(row: Row): void {
  askStart(
    { machine: row.target.id, workspace: row.agent.record.workspaceId },
    "Start an agent in a new tab",
    `In workspace "${row.workspaceLabel}" on ${row.target.label}.`,
    row.agent.record.cwd ?? "~",
  );
}

/**
 * The new workspace goes on the selected row's machine, after its
 * workspace, and starts in its agent's folder. Without such a row, it goes
 * on this machine, at the end, and starts in the home folder.
 */
function askNewWorkspace(): void {
  const row = selectedAgent() ?? selectedWorkspaceHeader();
  const machine = row?.target ?? targets.get("local")?.info;
  // This machine is always a target, once the state has arrived.
  if (!machine) {
    echo("The dashboard has no state yet");
    return;
  }
  askStart(
    { machine: machine.id, after: row?.agent.record.workspaceId ?? null },
    "Start an agent in a new workspace",
    row
      ? `On ${machine.label}, after workspace "${row.workspaceLabel}".`
      : `On ${machine.label}, at the end.`,
    row?.agent.record.cwd ?? "~",
  );
}

// An agent's button submits the form, and so does RET in a text field, with
// the first agent, config.yaml's default-agent. The submit comes at once.
// The dialog's close event comes later, possibly after a quick key opened
// the dialog again.
startDialog.querySelector("form")?.addEventListener("submit", async (e) => {
  const agent = (e.submitter as HTMLButtonElement | null)?.value;
  const start = starting;
  if (!start || !agent || agent === "cancel") return;
  const machine = encodeURIComponent(start.machine);
  const folder = folderField.value.trim();
  const labels = typedLabels();
  const [url, body] =
    "workspace" in start
      ? [
          `/api/workspaces/${machine}/${encodeURIComponent(start.workspace)}/agents`,
          {
            profile: agent,
            id: start.id,
            folder,
            tabLabel: tabField.value,
            labels,
          },
        ]
      : [
          `/api/workspaces/${machine}`,
          {
            profile: agent,
            id: start.id,
            workspaceId: start.workspaceId,
            folder,
            after: start.after,
            workspaceLabel: workspaceField.value,
            tabLabel: tabField.value,
            labels,
          },
        ];
  echo(`Starting ${agent}…`);
  try {
    const { pane } = await postJson<{ pane: string }>(url, body);
    started = {
      key: `agent ${start.machine}/${pane}`,
      until: Date.now() + 60_000,
    };
    echo(`Started ${agent}. Its conversation opens once its row shows.`);
    // The row may have come before the answer.
    scheduleRender();
  } catch (err) {
    byId("notice").textContent =
      `Starting ${agent} failed: ${(err as Error).message}`;
  }
});

/**
 * Starts a meta agent on this machine, in a worktree of config.yaml's
 * meta-repo and a new workspace at the end (src/server/meta.ts), and opens
 * its conversation as the Start dialog does.
 */
async function startMetaAgent(): Promise<void> {
  echo("Starting a meta agent…");
  try {
    const body = { id: newId(), workspaceId: newId() };
    const { pane } = await postJson<{ pane: string }>("/api/meta-agents", body);
    started = { key: `agent local/${pane}`, until: Date.now() + 60_000 };
    echo("Started a meta agent. Its conversation opens once its row shows.");
    scheduleRender();
  } catch (err) {
    byId("notice").textContent =
      `Starting a meta agent failed: ${(err as Error).message}`;
  }
}

/**
 * After a render: once the watch shows the started agent, selects its row,
 * unfolds its group, and opens its conversation page. The overview saves
 * the selection when it goes, so Back returns to the row. Filters that hide
 * the row leave the selection alone.
 */
function openStarted(rows: Row[], groups: RowGroup[]): void {
  if (!started) return;
  const { key, until } = started;
  const row = rows.find((r) => agentKey(r) === key);
  if (!row && Date.now() < until) return;
  started = null;
  if (!row) return;
  const group = groups.find((g) => g.rows.includes(row));
  if (group) {
    if (view.collapsed.includes(group.key)) {
      view.collapsed = view.collapsed.filter((g) => g !== group.key);
      render();
    }
    select(key, true);
  }
  location.assign(conversationUrl(row));
}

/**
 * The workspace of the agent that a conversation page closed, as
 * "<machine>:<workspace ID>". That page returns to the overview with it in
 * the URL's hash (leaveWhenClosed in conversation.ts).
 */
let closedIn = new URLSearchParams(location.hash.slice(1)).get("workspace");
// A reload or a copied link would select the workspace again.
if (location.hash)
  history.replaceState(null, "", location.pathname + location.search);

/**
 * After the first render with the state: selects the header of the
 * workspace in closedIn, and scrolls to it. When the workspace closed with
 * its last agent, the filters hide it, or the view does not group by
 * workspace, the selection stays as the page keeps it.
 */
function selectClosedIn(state: State, groups: RowGroup[]): void {
  if (closedIn === null || !state.targets.length) return;
  const found = findWorkspace(state.targets, closedIn);
  closedIn = null;
  if (!found || view.group !== "workspace") return;
  const group = groups.find((g) =>
    g.rows.some(
      (r) =>
        r.target.id === found.target.id &&
        r.agent.record.workspaceId === found.workspace.id,
    ),
  );
  if (group) select(`group ${group.key}`, true);
}

/** Asks the server for summaries of the agents that the filters show. */
const refreshShown = (force = false) =>
  refresh({ scope: "all" }, force, `?${filtersQuery(view)}`);

/**
 * Asks the server for summaries. The SSE stream then shows their progress.
 * `force` forces this request also while the force switch is off.
 */
async function refresh(
  request: object,
  force = false,
  query = "",
): Promise<void> {
  try {
    await postJson(`/api/refresh${query}`, {
      ...request,
      force: force || byId<HTMLInputElement>("force").checked,
    });
  } catch (err) {
    byId("notice").textContent = `Refresh failed: ${err}`;
  }
}

byId("panel-close").addEventListener("click", closePanel);

// ---------------------------------------------------------------------------
// Keys. keys.ts holds the binding table OVERVIEW, keyboard.ts runs the keys
// and the selection, and this part runs the overview's commands. The selected
// item is a row: an agent or a group header.

/** The groups of the last render. */
let shownGroups: RowGroup[] = [];
/** All listed agents of the last render, also those that the filters hide. */
let listedRows: Row[] = [];

/** The labels that a listed agent has, in the order of their names. */
const labelsInUse = () => countLabels(listedRows).labels.map(([l]) => l);

/**
 * t l: the label chips in the palette. RET shows only the agents with the
 * selected label, or turns that off, and exclude-entry (M-RET) hides them,
 * or turns that off. The list stays open.
 */
function filterByLabel(start = 0): void {
  const { labels, none } = countLabels(listedRows, view.labels);
  const chips: [string, string][] = [
    ...labels.map(([l, n]): [string, string] => [l, `${l} · ${n}`]),
    [NO_LABEL, `No label · ${none}`],
  ];
  const entries = chips.map(([name, label], i) => {
    const choice = labelChoice(name);
    return {
      name,
      i,
      label,
      // Without the count, which changes with the filter, so that resume-list finds the entry again.
      match: name === NO_LABEL ? "No label" : name,
      checked: choice === "exclude" ? ("excluded" as const) : choice !== "off",
    };
  });
  // Each chosen label flips on its own. The list opens again where it was.
  const flip = (choice: LabelChoice) => (chosen: typeof entries) => {
    for (const { name } of chosen)
      setLabel(name, labelChoice(name) === choice ? "off" : choice);
    filterByLabel(chosen[0]?.i);
  };
  openActions(
    entries,
    "Filter by label",
    [
      {
        label: "Show only the agents with the label, or turn that off",
        run: flip("include"),
      },
      {
        label: "Hide the agents with the label, or turn that off",
        command: "exclude-entry",
        run: flip("exclude"),
      },
    ],
    { start, resume: () => filterByLabel() },
  );
}

/** After a rename, or a removal with `to` null: the label filter follows. */
function fixLabelFilter(from: string, to: string | null): void {
  const choice = labelChoice(from);
  if (choice === "off") return;
  view.labels = view.labels.filter((t) => {
    const { label } = readLabelTerm(t);
    return label !== from && label !== to;
  });
  if (to === null) render();
  else setLabel(to, choice);
}

function selectedAgent(): Row | undefined {
  return shownGroups
    .flatMap((g) => g.rows)
    .find((r) => agentKey(r) === selectedItem()?.key);
}

/** For a selected workspace header, the first agent of its workspace. */
function selectedWorkspaceHeader(): Row | undefined {
  const row = selectedItem();
  if (!row?.header || view.group !== "workspace") return undefined;
  return shownGroups.find((g) => g.key === row.group)?.rows[0];
}

/**
 * Runs an action on the workspace of the selected agent or workspace
 * header, with its machine's workspaces in their order, or says why not.
 */
function withWorkspace(
  action: (
    machine: string,
    workspace: WorkspaceView,
    all: WorkspaceView[],
  ) => void,
): void {
  const row = selectedAgent() ?? selectedWorkspaceHeader();
  const all = row ? (targets.get(row.target.id)?.info.workspaces ?? []) : [];
  const workspace = all.find((w) => w.id === row?.agent.record.workspaceId);
  if (row && workspace) action(row.target.id, workspace, all);
  else echo("Select an agent or a workspace header first");
}

/** Runs an action on the selected agent, or says why not. */
function withAgent(action: (row: Row) => void): void {
  const row = selectedAgent();
  if (row) action(row);
  else echo("No agent selected");
}

/** Sets the status by hand of the selected agent, or of every agent of the selected workspace header. */
function setSelectedStatus(status: ManualStatus | "silenced"): void {
  const agent = selectedAgent();
  const workspace = selectedWorkspaceHeader();
  if (agent) {
    setStatus(
      agentUrl(agent.target.id, agent.agent.record.id, "status"),
      status,
    );
  } else if (workspace) {
    setStatus(
      workspaceStatusUrl(
        workspace.target.id,
        workspace.agent.record.workspaceId,
      ),
      status,
    );
  } else if (selectedItem())
    echo("Only agents and workspace headers take a status");
  else echo("No row selected");
}

/**
 * Folds (true), unfolds (false), or toggles (undefined) the selected row's
 * group, and selects the group's header.
 */
function foldGroup(fold?: boolean): void {
  const row = selectedItem();
  const header = shownItems().find((r) => r.header && r.group === row?.group);
  if (!header) {
    echo(row ? "This view has no groups" : "No row selected");
    return;
  }
  select(header.key, true);
  if (fold === view.collapsed.includes(header.group)) return;
  view.collapsed = toggleGroup(view.collapsed, header.group, [], false);
  render();
}

/** The keys of the shown groups with a header, and whether all of them are folded. */
function foldState(): { groups: string[]; allFolded: boolean } {
  const groups = shownGroups.filter((g) => g.label !== null).map((g) => g.key);
  return { groups, allFolded: groups.every((g) => view.collapsed.includes(g)) };
}

/** Folds every shown group, or unfolds them all when all are folded. */
function foldAll(): void {
  const { groups, allFolded } = foldState();
  if (!groups.length) {
    echo("This view has no groups");
    return;
  }
  const others = view.collapsed.filter((g) => !groups.includes(g));
  view.collapsed = allFolded ? others : [...others, ...groups];
  render();
}

/**
 * M-n and M-p in the panel: show the next or previous agent of the list in
 * the panel, and select its row.
 */
function stepPanel(how: "next-agent" | "previous-agent"): void {
  if (!panel) {
    echo("No agent panel");
    return;
  }
  const from = `agent ${panel.machine}/${panel.pane}`;
  const to = move(shownItems(), from, how, 1);
  if (!shownItems().some((r) => r.key === from))
    echo("The panel's agent is not in the list");
  else if (to === from)
    echo(how === "next-agent" ? "No next agent" : "No previous agent");
  else {
    select(to, true);
    withAgent((r) => openPanel(r.target.id, r.agent.record.id));
  }
}

/**
 * M-j: lists the group headers and agents that the filters show in the
 * palette, as Emacs's imenu does, and selects the picked one. The list holds
 * the agents of folded groups too, and picking one unfolds its group. The
 * palette starts on the selected row.
 */
function jump(): void {
  const targets = shownGroups.flatMap((group) => [
    ...(group.label === null
      ? []
      : [{ key: `group ${group.key}`, label: group.label, group: null }]),
    ...group.rows.map((row) => {
      const { record, summary } = row.agent;
      const where = [
        STATUS[row.status].label,
        row.target.label,
        row.workspaceLabel,
        row.agent.tabLabel,
        record.id,
      ];
      return {
        key: agentKey(row),
        label: summary?.summary.work || record.title || record.id,
        detail: where.filter(Boolean).join(" · "),
        group: group.key,
      };
    }),
  ]);
  if (!targets.length) {
    echo("No agents match these filters");
    return;
  }
  const entries = targets.map(({ key, group, ...shown }) => ({
    ...shown,
    run: () => {
      if (group !== null && view.collapsed.includes(group)) {
        view.collapsed = view.collapsed.filter((g) => g !== group);
        render();
      }
      select(key, true);
    },
  }));
  const start = targets.findIndex((t) => t.key === selectedItem()?.key);
  openPalette(entries, "Jump to a workspace or an agent", {
    start: Math.max(0, start),
    resume: jump,
  });
}

/** What each of the overview's commands does. `arg` is the prefix argument C-u. */
const RUN: Run<typeof OVERVIEW> = {
  "next-row": () => moveSelection("next-row"),
  "previous-row": () => moveSelection("previous-row"),
  "next-group": () => moveSelection("next-group"),
  "previous-group": () => moveSelection("previous-group"),
  "group-header": () => moveSelection("group-header"),
  "next-waiting": () => moveSelection("next-waiting"),
  "previous-waiting": () => moveSelection("previous-waiting"),
  "first-row": () => moveSelection("first-row"),
  "last-row": () => moveSelection("last-row"),
  "page-down": () => moveSelection("page-down"),
  "page-up": () => moveSelection("page-up"),
  recenter,
  jump,

  "toggle-fold": () => foldGroup(),
  "toggle-fold-all": () => foldAll(),
  fold: () => {
    // On an agent, ← goes to its group header, as in a tree.
    if (selectedItem()?.header === false) moveSelection("group-header");
    else foldGroup(true);
  },
  unfold: () => {
    // On an agent, → does nothing.
    if (selectedItem()?.header !== false) foldGroup(false);
  },

  open: () => {
    if (selectedItem()?.header) foldGroup();
    else withAgent((r) => openPanel(r.target.id, r.agent.record.id));
  },
  refresh: (force) => {
    const agent = selectedAgent();
    const workspace = selectedWorkspaceHeader();
    if (agent) {
      const pane_id = agent.agent.record.id;
      refresh({ scope: "agent", machine: agent.target.id, pane_id }, force);
    } else if (workspace) {
      const workspace_id = workspace.agent.record.workspaceId;
      refresh(
        { scope: "workspace", machine: workspace.target.id, workspace_id },
        force,
      );
    } else if (selectedItem())
      echo("Only agents and workspace headers refresh");
    else echo("No row selected");
  },
  "status-needs_you": () => setSelectedStatus("needs_you"),
  "status-in_progress": () => setSelectedStatus("in_progress"),
  "status-done": () => setSelectedStatus("done"),
  "status-silenced": () => setSelectedStatus("silenced"),
  "mark-unread": () =>
    withAgent((r) => markUnread(r.target.id, r.agent.record.id)),
  "edit-labels": () => {
    const agent = selectedAgent();
    const row = agent ?? selectedWorkspaceHeader();
    if (!row) return echo("Select an agent or a workspace header first");
    const inWorkspace = (r: Row) =>
      r.target.id === row.target.id &&
      r.agent.record.workspaceId === row.agent.record.workspaceId;
    editLabels(
      row,
      agent ? null : listedRows.filter(inWorkspace),
      labelsInUse(),
    );
  },
  "new-agent": () => {
    const row = selectedAgent() ?? selectedWorkspaceHeader();
    if (!row) return echo("Select an agent or a workspace header first");
    askNewAgent(row);
  },
  "new-workspace": () => askNewWorkspace(),
  close: () =>
    withAgent((r) =>
      askClose(r.target.id, r.agent.record.id, "close", r.target.label),
    ),
  // The panel's agent while the focus is in the panel, else the selected one.
  stop: () => {
    if (byId("panel").contains(document.activeElement)) agentPanel.stop();
    else withAgent((r) => stopAgent(r.target.id, r.agent.record.id));
  },
  fork: () =>
    withAgent((r) =>
      askFork(
        r.target.id,
        r.agent.record,
        r.agent.tabLabel,
        `In workspace "${r.workspaceLabel}" on ${r.target.label}.`,
      ),
    ),
  resume: () =>
    withAgent((r) =>
      resumeCommand(r.target.id, r.agent.record.id, r.agent.record.harness),
    ),
  restart: () => withAgent((r) => restartAgent(r.target.id, r.agent)),
  "rename-agent": () => withAgent((r) => renameAgent(r.target.id, r.agent)),
  "move-agent": () => withAgent((r) => moveAgent(r.target.id, r.agent)),
  "permission-mode": () => withAgent((r) => switchMode(r.target.id, r.agent)),
  "rename-workspace": () =>
    withWorkspace((machine, w) => renameWorkspace(machine, w)),
  "move-workspace": () =>
    withWorkspace((machine, w, all) => moveWorkspace(machine, w, all)),
  "resume-after-restart": resumeAfterRestart,
  "close-and-cleanup": () =>
    withAgent((r) =>
      r.agent.cleanup
        ? cancelCleanup(r.target.id, r.agent.record.id)
        : askClose(r.target.id, r.agent.record.id, "cleanup", r.target.label),
    ),
  "copy-pane": () =>
    withAgent((r) => copy(r.agent.record.id, copyButtonOf("copy-pane"))),
  "copy-session": () =>
    withAgent((r) => {
      const session = r.agent.record.conversation;
      if (session) copy(session.value, copyButtonOf("copy-session"));
      else echo("This agent has no session");
    }),
  "copy-folder": () =>
    withAgent((r) => {
      const { cwd } = r.agent.record;
      if (cwd) copy(cwd, copyButtonOf("copy-folder"));
      else echo("Herdr names no working directory for this agent");
    }),
  "open-link": () =>
    withAgent((r) => {
      const summary = r.agent.summary?.summary;
      const files = view.openFiles ? (summary?.files ?? []) : [];
      const cwd = view.openFiles ? r.agent.record.cwd : null;
      openLinks(summary?.links ?? [], files, cwd, r.target.label);
    }),
  conversation: () => withAgent((r) => location.assign(conversationUrl(r))),
  narrow: () => {
    const row = selectedAgent() ?? selectedWorkspaceHeader();
    if (!row) return echo("Select an agent or a workspace header first");
    view.workspace = `${row.target.label}:${row.agent.record.workspaceId}`;
    render();
  },
  widen: () => {
    view.machine = "all";
    view.workspace = "all";
    view.search = "";
    byId<HTMLInputElement>("q").value = "";
    render();
  },
  "reset-filters": () => {
    view = { ...view, ...DEFAULT_FILTERS };
    byId<HTMLInputElement>("q").value = "";
    render();
  },

  "refresh-all": (force) => refreshShown(force),
  "show-all": () => showPreset("all"),
  "show-open": () => showPreset("open"),
  "show-turn": () => showPreset("turn"),
  "show-done": () => showPreset("done"),
  "show-you": () => showPreset("you"),
  "chip-blocked": (solo) => toggleChip("blocked", solo),
  "chip-working": (solo) => toggleChip("working", solo),
  "chip-needs_you": (solo) => toggleChip("needs_you", solo),
  "chip-in_progress": (solo) => toggleChip("in_progress", solo),
  "chip-done": (solo) => toggleChip("done", solo),
  "chip-unsummarized": (solo) => toggleChip("unsummarized", solo),
  "chip-silenced": (solo) => toggleChip("silenced", solo),
  "unread-only": () => {
    view.unreadOnly = !view.unreadOnly;
    render();
  },
  compact: () => {
    view.compact = !view.compact;
    render();
  },
  "filter-label": () => filterByLabel(),
  "group-by": () => pickOption("group", "Group by"),
  "sort-by": () => pickOption("sort", "Sort by"),
  search: () => byId<HTMLInputElement>("q").select(),
  "recently-closed": () => location.assign("/closed"),

  send: () => agentPanel.send(),
  steer: () => agentPanel.steer(),
  "answer-question": () => agentPanel.answerQuestion(),
  newline: () => agentPanel.newline(),
  ...agentPanel.immediateSend,
  // C-g opens the prompt in the editor, or cancels as elsewhere.
  edit: () => {
    if (!agentPanel.edit()) cancel();
  },
  "search-prompts": () => agentPanel.searchPrompts(),
  "stage-prompt": () => agentPanel.stagePrompt(),
  "pop-staged-prompt": () => agentPanel.popStagedPrompt(),
  "take-out-queued": () => agentPanel.takeOutQueued(),
  "complete-word": () => agentPanel.completeWord(),
  ...agentPanel.copilot,
  "insert-snippet": () => agentPanel.insertSnippet(),
  "new-snippet": () => agentPanel.newSnippet(),
  "insert-date": () => agentPanel.insertDate(),
  indent: () => agentPanel.shiftLines("in"),
  outdent: () => agentPanel.shiftLines("out"),
  "next-agent": () => stepPanel("next-agent"),
  "previous-agent": () => stepPanel("previous-agent"),
};

/**
 * Lists the options of the toolbar's select `id` in the palette, with the
 * current one checked. A pick works as if Robert made it in the select.
 */
function pickOption(id: string, placeholder: string): void {
  const field = byId<HTMLSelectElement>(id);
  const entries = [...field.options].map((option) => ({
    label: option.text,
    checked: option.selected,
    run: () => {
      field.value = option.value;
      field.dispatchEvent(new Event("change"));
    },
  }));
  openPalette(entries, placeholder, {
    start: field.selectedIndex,
    resume: () => pickOption(id, placeholder),
  });
}

/** The selected row's copy button, which then says "Copied". */
const copyButtonOf = (act: "copy-pane" | "copy-session" | "copy-folder") =>
  byId("rows").querySelector<HTMLElement>(`tr.selected [data-act="${act}"]`);

/**
 * The palette's entries after the commands: one per choice of the settings
 * without keys of their own.
 */
function paletteEntries(): PaletteEntry[] {
  const entries: PaletteEntry[] = [];
  // The toolbar's selects and switches. A choice works as if Robert made it
  // there. Names keep their case; the other choices read as plain words, such
  // as "Group by status" and "Theme: dark".
  const selects = {
    group: "Group by ",
    sort: "Sort by ",
    machine: "Machine: ",
    workspace: "Workspace: ",
    theme: "Theme: ",
  };
  for (const [id, setting] of Object.entries(selects)) {
    const field = byId<HTMLSelectElement>(id);
    const names = id === "machine" || id === "workspace";
    for (const option of field.options) {
      entries.push({
        label: setting + (names ? option.text : option.text.toLowerCase()),
        run: () => {
          field.value = option.value;
          field.dispatchEvent(new Event("change"));
        },
      });
    }
  }
  const switches = {
    force: "Force refresh",
    hideStale: "Hide stale agents",
    showSubAgents: "Show sub-agents",
    autoSummaries: "Auto summaries",
  };
  for (const [id, setting] of Object.entries(switches)) {
    const box = byId<HTMLInputElement>(id);
    for (const on of [true, false]) {
      entries.push({
        label: `${setting}: ${on ? "on" : "off"}`,
        run: () => {
          if (box.checked !== on) box.click();
        },
      });
    }
  }
  if (view.hiddenWarnings.length) {
    entries.push({
      label: "Show the hidden warnings",
      run: () => {
        view.hiddenWarnings = [];
        render();
      },
    });
  }
  const silenced = [...targets.values()].some((t) =>
    [...t.agents.values()].some((a) => a.silenced),
  );
  if (silenced) entries.push({ label: "Unsilence all", run: unsilenceAll });
  if (metaRepo) {
    entries.push({ label: "Start meta agent", run: startMetaAgent });
  }
  // The side panel's agent (side-panel.ts): each meta agent, and the
  // selected agent.
  const side = (row: Row) => {
    const title = `${row.workspaceLabel} · ${row.agent.tabLabel || row.agent.record.id}`;
    entries.push({
      label: `Show in the side panel: ${title}`,
      run: () => showInSidePanel(conversationUrl(row), title),
    });
  };
  const selected = selectedAgent();
  if (selected) side(selected);
  for (const row of shownGroups.flatMap((g) => g.rows))
    if (
      row.agent.record.runner?.profile === "meta" &&
      row.agent.record.runner.parent === null &&
      row !== selected
    )
      side(row);
  entries.push(
    {
      label: "Rename a label",
      run: () => renameLabel(labelsInUse(), fixLabelFilter),
    },
    {
      label: "Remove a label everywhere",
      run: () => removeLabel(labelsInUse(), (l) => fixLabelFilter(l, null)),
    },
    { label: "Copy the view link", run: () => copy(location.href) },
  );
  return entries;
}

startKeys({
  table: OVERVIEW,
  run: RUN,
  items: "#rows tr[data-key]",
  panel: byId("panel"),
  closePanel: () => {
    if (!panel) return false;
    closePanel();
    return true;
  },
  // The Start dialog: an agent button's key presses it, but not in a text
  // field, where letters type. C-g cancels.
  // The Close dialog: y confirms, n and C-g cancel. The Fork dialog: C-g
  // cancels.
  dialogKey: (name) => {
    if (startDialog.open) {
      const typing = document.activeElement instanceof HTMLInputElement;
      const button = typing
        ? null
        : startDialog.querySelector<HTMLButtonElement>(
            `button[data-key="${CSS.escape(name)}"]`,
          );
      if (button) button.click();
      else if (name === "C-g") startDialog.close();
      return !!button || name === "C-g";
    }
    return forkDialogKey(name) || closeDialogKey(name);
  },
  paletteEntries,
  helpNote:
    "In the Close dialog, y confirms and n cancels. In the Start dialog, each profile's key starts it outside the text fields, and RET in a text field starts the first one, config.yaml's default-agent.",
});
// The keys of the last load, until the server sends config.yaml's.
bindKeys(savedKeys("overview"), savedKeys("palette"));

render();
