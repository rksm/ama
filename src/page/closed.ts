// The Recently closed page, the frame's buffer at /closed (frame.ts). It
// shows the answers of GET /api/closed (src/view/closed.ts), grouped by day,
// week, or workspace, and does not update live. The search box, machine select,
// routine runs toggle, and grouping live in the address's query, as on the
// overview; filter
// changes fetch the first page again. Keys drive it as BRIEF.org's "Keyboard"
// says; the selected item is an entry or a group header.
//
// It is a page module as frame.ts says. openClosed opens the tab's one
// buffer of the page, which holds what every window on it shares: the
// filters, the loaded entries, the forgotten ones, and the requests that
// run. Each window that shows the buffer builds a view of it, which holds
// the DOM, the selection and the scroll, the keys, the search box, and the
// menus, and renders from the buffer's state whenever it changes
// (see frame.ts and BRIEF.org, "Frame and buffers").

import type { Change } from "../server/state.ts";
import { errorMessage } from "../shared/errors.ts";
import {
  CLOSED_GROUPS,
  type ClosedAgentJson,
  type ClosedAgentsJson,
  type ClosedGroup,
  closedApiPath,
  dayGroups,
  type TimeClosedGroup,
  type WorkspaceClosedGroup,
  weekGroups,
  workspaceGroups,
} from "../view/closed.ts";
import { searchQueryParams } from "../view/search.ts";
import { age, shortSession, when } from "../view/view.ts";
import { waitLine, waitTitle } from "../view/waits.ts";
import { logBufferPath } from "./agent-links.ts";
import { agentStartEntries } from "./agent-starts.ts";
import { toggleGroup } from "./clicks.ts";
import { commandSlug } from "./commands.ts";
import { envrcDialogKey } from "./envrc-dialog.ts";
import {
  type BufferHandle,
  displayOtherWindow,
  go,
  openAllNotes,
  openAllPins,
  setAddress,
  type ViewStart,
} from "./frame.ts";
import {
  badge,
  bindReferences,
  esc,
  fmt,
  iconButton,
  labelChip,
  noteHtml,
  setByHand,
  workLink,
} from "./html.ts";
import {
  copyToClipboard,
  echo,
  openLinks,
  type Run,
  registerKeys,
  restoreDialog,
} from "./keyboard.ts";
import { CLOSED, type PrefixArg } from "./keys.ts";
import { closeMenu, type MenuItem, menuAnchor, showMenu } from "./menu.ts";
import { openPalette, type PaletteEntry } from "./palette.ts";
import { askFolder, askResumeFolder, resumeClosed } from "./resume.ts";
import {
  savedFiltersPerTab,
  savedKeys,
  savedOpenFiles,
  showSavedMaxWidth,
} from "./start.ts";

// The buffer's markup. It lives here, next to the code that fills it, and
// goes into the script's bundle, so that a change to it reaches an open
// page with the next live reload.
const MARKUP = `
<!-- The mode line and the chip line (BRIEF.org, "Recently closed agents"): back, the page's name,
     and the machine filter, then the search and the page's commands. The view fills the machine's segment. -->
<header class="top">
  <nav class="mode-line" aria-label="Recently closed agents">
    <span class="zone">
      <a href="/" class="segment back" title="All agents (q)">◀ <span class="roomy">All agents</span></a>
      <h1 class="segment title">Recently closed</h1>
    </span>
    <span class="spacer"></span>
    <span class="zone quiet">
      <button type="button" class="segment toggle" id="runs" aria-pressed="false" title="List the agents of routines' runs too (t r)">routine runs</button>
      <button type="button" class="segment" id="machine" aria-haspopup="menu" aria-expanded="false" title="Show the agents of one machine"></button>
    </span>
  </nav>
  <search class="chip-line">
    <span class="filter-chip">
      <button type="button" id="group" aria-haspopup="menu" aria-expanded="false" title="Group by (t g)"></button>
    </span>
    <input type="search" id="q" class="filter-text" aria-label="Search"
      placeholder="search work, next step, title, name, workspace, tab, folder"
      spellcheck="false" autocomplete="off" />
    <span class="tools">
      <button type="button" class="tool" id="search-transcripts" title="Search the full text of all sessions' transcripts for this text" hidden>Search transcripts</button>
      <button type="button" class="tool" id="fold-all" data-command="toggle-fold-all" title="Fold all groups, or unfold all when all are folded"><span id="fold-all-label">Collapse all</span> <kbd data-key="toggle-fold-all"></kbd></button>
      <button type="button" class="tool" data-command="palette" title="The command palette">Commands <kbd data-key="palette"></kbd></button>
      <button type="button" class="tool" data-command="help" title="All keys of this page">Keys <kbd data-key="help"></kbd></button>
    </span>
  </search>
</header>
<main>
  <p class="sub">
    Closed agents, newest first, with what the dashboard knew about them then. New ones
    show after a reload.
  </p>
  <p id="notice" class="notice" role="status"></p>
  <table id="closed">
    <thead>
      <tr>
        <th>Closed</th>
        <th data-col="workspace">Workspace</th>
        <th>Agent</th>
        <th>What it worked on</th>
        <th>State and next step</th>
        <th class="when">Last activity</th>
        <th>Actions</th>
      </tr>
    </thead>
    <tbody id="rows"></tbody>
  </table>
  <footer>
    <span id="count"></span>
    <button type="button" class="button" id="older" hidden>Load older</button>
  </footer>
</main>`;

const GROUP_NAMES: Record<ClosedGroup, string> = {
  day: "Day",
  week: "Week",
  workspace: "Workspace",
};

function isClosedGroup(value: string | null): value is ClosedGroup {
  return CLOSED_GROUPS.includes(value as ClosedGroup);
}

const SAVED_CLOSED_COLLAPSED = "ama-closed-collapsed";
const TAB_CLOSED_COLLAPSED = "ama-closed-tab-collapsed";
const SAVED_CLOSED_GROUP = "ama-closed-group";
const TAB_CLOSED_GROUP = "ama-closed-tab-group";

function readStringList(storage: Storage, key: string): string[] | null {
  try {
    const parsed = JSON.parse(storage.getItem(key) ?? "null");
    if (Array.isArray(parsed))
      return parsed.filter((g): g is string => typeof g === "string");
  } catch {
    // Storage is unavailable or corrupt.
  }
  return null;
}

function readClosedGroup(address: URL): ClosedGroup {
  if (address.searchParams.has("group")) {
    const param = address.searchParams.get("group");
    return isClosedGroup(param) ? param : "day";
  }
  // A bare /closed (such as from q on a closed agent's page) keeps the last grouping.
  if (address.search === "") {
    try {
      const saved =
        (savedFiltersPerTab()
          ? sessionStorage.getItem(TAB_CLOSED_GROUP)
          : null) ?? localStorage.getItem(SAVED_CLOSED_GROUP);
      if (isClosedGroup(saved)) return saved;
    } catch {
      // Storage is unavailable.
    }
  }
  return "day";
}

function readClosedCollapsed(saved: unknown): string[] {
  const fromReload = (saved as SavedBuffer | undefined)?.collapsed;
  if (Array.isArray(fromReload))
    return fromReload.filter((g): g is string => typeof g === "string");
  let list = readStringList(localStorage, SAVED_CLOSED_COLLAPSED) ?? [];
  if (savedFiltersPerTab()) {
    const tab = readStringList(sessionStorage, TAB_CLOSED_COLLAPSED);
    if (tab) list = tab;
  }
  return list;
}

/** What a reload keeps of the buffer: how many entries it loaded, and its folded groups. */
interface SavedBuffer {
  count: number;
  collapsed?: string[];
}

/** What a reload keeps of a view: its scroll position. */
interface SavedView {
  scrollY: number;
}

/** Escapes a text, such as a folder or a close reason that names one, so that its paths break only after a slash. */
function breakPaths(text: string): string {
  return esc(text).replaceAll("/", "/<wbr>");
}

/** An entry's row. A button whose request runs, `resuming` or `forgetting`, waits disabled. */
function rowHtml(
  e: ClosedAgentJson,
  now: number,
  resuming: boolean,
  forgetting: boolean,
  groupKey: string,
  group: ClosedGroup,
): string {
  const closedAt = Date.parse(e.closedAt);
  const closed =
    group === "day"
      ? new Date(closedAt).toLocaleTimeString("en-GB", {
          hour: "2-digit",
          minute: "2-digit",
        })
      : when(closedAt);
  const how = `<span class="detail" title="Why the agent closed.">${breakPaths(e.reason)}</span>`;
  const agent = [
    esc(e.agent ?? "—"),
    e.name ? `<span class="detail">${esc(e.name)}</span>` : "",
    e.model
      ? `<span class="detail" title="The model and effort when the agent closed.">${esc([e.model.model, e.model.effort].filter(Boolean).join(" "))}</span>`
      : "",
    e.session
      ? `<span class="detail" title="${esc(`Session ${e.session.kind === "path" ? "file" : "ID"}: ${e.session.value}`)}">session ${esc(shortSession(e.session))}</span>`
      : "",
    e.cwd ? `<span class="detail">${breakPaths(e.cwd)}</span>` : "",
    // Under the working directory, as on the overview.
    e.labels.length
      ? `<span class="detail">${e.labels.map((l) => labelChip(l)).join(" ")}</span>`
      : "",
  ].join("");
  const workText = e.work ? fmt(e.work) : `<span class="muted">—</span>`;
  const work =
    e.conversation && !e.transcriptDeleted
      ? workLink(e.conversation, workText)
      : workText;
  const last = e.lastActivity
    ? `${when(Date.parse(e.lastActivity))}<br><span class="age">${age(Date.parse(e.lastActivity), now)}</span>`
    : `<span class="muted">—</span>`;
  // A status set by hand shows in place of the summary's, as on the overview.
  const status = `${badge(e.status ?? "unsummarized")}${e.manualStatus ? setByHand("Set by hand before the agent closed") : ""}`;
  // A closed agent's waits stay: one that fires resumes it (src/view/waits.ts).
  const waits = (e.waits ?? [])
    .map(
      (w) =>
        `<div class="meta wait" title="${esc(waitTitle(w, now))}">${esc(waitLine(w, now))}</div>`,
    )
    .join("");
  const note = `${
    e.summarizedAt
      ? `${status} ${noteHtml(e.next ?? "", e.links, `summarized ${age(Date.parse(e.summarizedAt), now)}`, e.outdated)}`
      : status
  }${waits}`;
  const id = `data-id="${esc(e.id)}"`;
  const resume = e.resumable
    ? iconButton(
        "resume",
        "Resume the agent",
        `data-act="resume" ${id}${resuming ? " disabled" : ""}`,
      )
    : "";
  // A runner's agent resumes also without a command for a terminal, as
  // before its first prompt.
  const reopen = e.transcriptDeleted
    ? `<span class="muted">transcript deleted</span>`
    : `${resume}${
        e.resume
          ? ` ${iconButton(
              "copy",
              `Copy the resume command\n${e.resume}`,
              `data-act="copy" ${id}`,
            )}`
          : ""
      }`;
  const forgetTitle =
    e.agent === "antigravity" && e.session && !e.resume
      ? "Forget this agent and delete its conversation"
      : "Forget this agent";
  const groupAttr = ` data-group="${esc(groupKey)}"`;
  const workspaceCell =
    group === "workspace"
      ? ""
      : `\n    <td data-label="Workspace">${esc(e.workspaceLabel ?? "—")}<span class="tag">${esc(e.machine)}</span></td>`;
  return `<tr class="agent" data-key="${esc(e.id)}"${groupAttr}>
    <td data-label="Closed" class="closed">${closed}<br><span class="age">${age(closedAt, now)}</span>${how}</td>${workspaceCell}
    <td data-label="Agent" class="pane">${agent}</td>
    <td data-label="What it worked on" class="work">${work}</td>
    <td data-label="State and next step" class="note">${note}</td>
    <td data-label="Last activity" class="when">${last}</td>
    <td data-label="Actions" class="actions">${reopen} ${iconButton("close", forgetTitle, `data-act="forget" ${id}${forgetting ? " disabled" : ""}`)}</td>
  </tr>`;
}

/** A day or week group's heading, matching the workspace headers. */
function timeHeaderHtml(
  group: TimeClosedGroup<ClosedAgentJson>,
  open: boolean,
  cols: number,
): string {
  const count = `${group.entries.length} ${group.entries.length === 1 ? "agent" : "agents"}`;
  const toggle = `<button type="button" class="segment group-toggle" data-act="toggle" data-group="${esc(group.key)}" aria-expanded="${open}" title="Fold or unfold. Alt-click: all groups."><span class="fold-mark" aria-hidden="true">${open ? "▼" : "▶"}</span><span class="title clip" title="${esc(group.label)}">${esc(group.label)}</span></button>`;
  return `<tr class="group${open ? "" : " folded"}" data-group="${esc(group.key)}" data-key="${esc(`group ${group.key}`)}" data-header><td colspan="${cols}"><div class="mode-line heading head">${toggle}<span class="segment counts">${count}</span><span class="spacer"></span></div></td></tr>`;
}

/** A workspace group's heading, matching the overview's workspace headers. */
function workspaceHeaderHtml(
  group: WorkspaceClosedGroup<ClosedAgentJson>,
  open: boolean,
  now: number,
  resumingAny: boolean,
): string {
  const closedAt = Date.parse(group.closedAt);
  const count = `${group.entries.length} ${group.entries.length === 1 ? "agent" : "agents"}`;
  const hasResumable = group.entries.some((e) => e.resumable);
  const toggle = `<button type="button" class="segment group-toggle" data-act="toggle" data-group="${esc(group.key)}" aria-expanded="${open}" title="Fold or unfold. Alt-click: all groups."><span class="fold-mark" aria-hidden="true">${open ? "▼" : "▶"}</span><span class="title clip" title="${esc(group.label)}">${esc(group.label)}</span> <span class="machine">${esc(group.machine)}</span></button>`;
  const last = `<span class="segment when" title="last closed ${esc(age(closedAt, now))}">${when(closedAt)}</span>`;
  const resume = hasResumable
    ? `<button type="button" class="segment" data-act="resume-workspace" data-group="${esc(group.key)}" title="Resume all resumable agents in this workspace (R)"${resumingAny ? " disabled" : ""}>resume</button>`
    : "";
  return `<tr class="group${open ? "" : " folded"}" data-group="${esc(group.key)}" data-key="${esc(`group ${group.key}`)}" data-header><td colspan="6"><div class="mode-line heading head">${toggle}<span class="segment counts">${count}</span><span class="spacer"></span>${last}${resume}</div></td></tr>`;
}

/** Opens the Recently closed buffer, with the filters of the address's query (frame.ts, Open). */
export function openClosed(
  address: URL,
  signal: AbortSignal,
  saved: unknown,
): BufferHandle {
  // -------------------------------------------------------------------------
  // The buffer's state. Only the buffer's functions change it, and then call
  // update(), which renders every view.

  /** The filters, under the names that the address and GET /api/closed use. */
  const filters: {
    machine: string;
    search: string;
    runs: boolean;
    group: ClosedGroup;
  } = {
    machine: address.searchParams.get("machine") ?? "all",
    search: address.searchParams.get("search") ?? "",
    runs: address.searchParams.get("runs") === "1",
    group: readClosedGroup(address),
  };
  /** Folded group keys across day, week, and workspace groupings. */
  let collapsed: string[] = readClosedCollapsed(saved);
  /** The entries the buffer loaded, newest first. */
  let entries: ClosedAgentJson[] = [];
  /** The labels of the machines that the server lists. */
  let machines: string[] = [];
  /** The cursor of the next older page, or null after the last. */
  let before: string | null = null;
  let loading = false;
  /**
   * The entries that Forget removed. An answer to a request from before the
   * Forget can still hold them, so the buffer drops them from every answer.
   */
  const forgotten = new Set<string>();
  /** Counts requests. An answer that arrives after a newer request is dropped. */
  let requests = 0;
  /** The entries whose Resume, Forget, or summary runs. Their buttons wait, and a second request waits for the first. */
  const resuming = new Set<string>();
  const forgetting = new Set<string>();
  const refreshing = new Set<string>();
  /** The notice above the list, which every view shows, such as a failed load, plus an optional runner log link. */
  let notice = "";
  let noticeLogUrl: string | null = null;

  /** The views, one per window that shows the buffer. */
  const views = new Set<{
    render(): void;
    changed(change?: Change): void;
  }>();
  const update = () => {
    for (const view of views) view.render();
  };

  const say = (text: string, logUrl: string | null = null) => {
    notice = text;
    noticeLogUrl = text ? logUrl : null;
    update();
  };

  /** The filters sent to GET /api/closed, without defaults. */
  function apiQuery(): URLSearchParams {
    const query = new URLSearchParams();
    if (filters.machine !== "all") query.set("machine", filters.machine);
    if (filters.search) query.set("search", filters.search);
    if (filters.runs) query.set("runs", "1");
    return query;
  }

  /** The page's URL query, including grouping when not the default. */
  function pageQuery(): URLSearchParams {
    const query = apiQuery();
    if (filters.group !== "day") query.set("group", filters.group);
    return query;
  }

  /** Sets a filter and fetches the first page again. Each view puts the filters into its window's address. */
  function setFilter(name: "machine" | "search", value: string): void {
    filters[name] = value;
    void load(false);
  }

  /** Lists the agents of routines' runs too, or leaves them out again. */
  function toggleRuns(): void {
    filters.runs = !filters.runs;
    void load(false);
  }

  /** Sets the grouping, persists it, and re-renders without fetching again. */
  function setGroup(group: ClosedGroup): void {
    if (filters.group === group) return;
    filters.group = group;
    try {
      localStorage.setItem(SAVED_CLOSED_GROUP, group);
      sessionStorage.setItem(TAB_CLOSED_GROUP, group);
    } catch {
      // Storage is unavailable: the grouping lasts until the buffer closes.
    }
    update();
  }

  /** Updates the collapsed groups, persists them, and re-renders every view. */
  function setCollapsed(next: string[]): void {
    collapsed = next;
    try {
      const json = JSON.stringify(collapsed);
      localStorage.setItem(SAVED_CLOSED_COLLAPSED, json);
      sessionStorage.setItem(TAB_CLOSED_COLLAPSED, json);
    } catch {
      // Storage is unavailable: the folds last until the buffer closes.
    }
    update();
  }

  /** Fetches the first page, or with `older`, the page after the loaded entries. */
  async function load(older: boolean): Promise<void> {
    const request = ++requests;
    const query = apiQuery();
    if (older && before) query.set("before", before);
    loading = true;
    update();
    let answer: ClosedAgentsJson | undefined;
    let error: string | undefined;
    try {
      const res = await fetch(`/api/closed?${query}`, { signal });
      const reply = await res.json();
      if (res.ok) answer = reply;
      else error = reply.error ?? `HTTP ${res.status}`;
    } catch (err) {
      error = errorMessage(err);
    }
    if (signal.aborted || request !== requests) return;
    loading = false;
    if (answer) {
      const kept = answer.entries.filter((e) => !forgotten.has(e.id));
      entries = older ? [...entries, ...kept] : kept;
      machines = answer.machines;
      before = answer.before;
    } else if (!older) {
      // The old entries do not match the new filters.
      entries = [];
      before = null;
    }
    say(error ? `Could not load the closed agents: ${error}` : "");
  }

  /** Loads the next 100 entries, unless there are none or a load runs. */
  function loadOlder(): void {
    if (before !== null && !loading) void load(true);
  }

  /** The machine filter's choices: all machines, then each that the server lists, and the filter's own. */
  function machineChoices(): { label: string; machine: string }[] {
    // A filter for a machine that the server does not list still shows, so "All machines" can clear it.
    const names = ["all", ...machines];
    if (!names.includes(filters.machine)) names.push(filters.machine);
    return names.map((machine) => ({
      machine,
      label: machine === "all" ? "All machines" : machine,
    }));
  }

  /** POSTs an empty body to one of an entry's routes, until the buffer goes. */
  const post = (route: string) =>
    fetch(route, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
      signal,
    });

  /**
   * Starts the agent again, in its workspace, in `folder` or else its own.
   * Returns the server's answer, unless it failed.
   */
  async function resumeAgent(
    entry: ClosedAgentJson,
    folder: string | undefined,
  ): Promise<Awaited<ReturnType<typeof resumeClosed>> | undefined> {
    if (resuming.has(entry.id)) return;
    resuming.add(entry.id);
    update();
    echo(`Resuming ${entry.agent ?? "the agent"} in ${folder ?? entry.cwd}…`);
    try {
      const answer = await resumeClosed(entry, folder, signal);
      echo("");
      // A runner's agent that closed again at once has no page.
      if (!answer.conversation && !answer.folderGone && !answer.canceled) {
        notice = "The agent closed again at once. Its runner's log says why.";
        noticeLogUrl = logBufferPath({
          kind: "runner",
          machine: entry.machine,
          id: entry.agentId,
          source: "merged",
        });
        void load(false);
      }
      return answer;
    } catch (err) {
      if (signal.aborted) return;
      echo("");
      notice = `Could not resume the agent: ${errorMessage(err)}`;
      noticeLogUrl = logBufferPath({
        kind: "runner",
        machine: entry.machine,
        id: entry.agentId,
        source: "merged",
      });
    } finally {
      resuming.delete(entry.id);
      update();
    }
  }

  /** Summarizes the agent again from its transcript and shows the new summary. */
  async function refresh(entry: ClosedAgentJson): Promise<void> {
    if (refreshing.has(entry.id)) {
      echo("The summary runs already");
      return;
    }
    refreshing.add(entry.id);
    echo(`Summarizing ${entry.agent ?? "the agent"}…`);
    try {
      const res = await post(
        closedApiPath(entry.machine, entry.agentId, "refresh"),
      );
      const reply = await res.json().catch(() => undefined);
      if (!res.ok) throw new Error(reply?.error ?? `HTTP ${res.status}`);
      // A reload or a Forget in the meantime may have dropped the entry.
      entries = entries.map((e) => (e.id === entry.id ? reply : e));
      update();
      echo("Summarized");
    } catch (err) {
      if (signal.aborted) return;
      echo("");
      say(`Could not summarize the agent: ${errorMessage(err)}`);
    } finally {
      refreshing.delete(entry.id);
    }
  }

  /** Removes the entry for good, without a confirmation. Returns whether it went. */
  async function forgetEntry(id: string): Promise<boolean> {
    if (forgetting.has(id)) return false;
    const entry = entries.find((e) => e.id === id);
    if (!entry) return false;
    forgetting.add(id);
    update();
    let error: string | undefined;
    try {
      const res = await post(
        closedApiPath(entry.machine, entry.agentId, "forget"),
      );
      // A 404 means that the entry is gone already, as after a Forget in
      // another tab, so it counts as done.
      if (!res.ok && res.status !== 404) {
        const reply = await res.json().catch(() => undefined);
        error = reply?.error ?? `HTTP ${res.status}`;
      }
    } catch (err) {
      error = errorMessage(err);
    }
    forgetting.delete(id);
    if (signal.aborted) return false;
    if (error) {
      say(`Could not forget the agent: ${error}`);
      return false;
    }
    forgotten.add(id);
    entries = entries.filter((e) => e.id !== id);
    update();
    return true;
  }

  /** Loads the first page, and after a reload for new code as many older pages as the reload had. */
  async function restore(): Promise<void> {
    await load(false);
    const count = (saved as SavedBuffer | undefined)?.count;
    if (typeof count !== "number") return;
    let loaded = 0;
    while (
      !signal.aborted &&
      entries.length < count &&
      before &&
      entries.length > loaded
    ) {
      loaded = entries.length;
      await load(true);
    }
  }
  const restoring = restore();

  // -------------------------------------------------------------------------
  // A view of the buffer in a window's root. Its `signal` is the view's, which
  // aborts when the window leaves the buffer.

  function view(
    root: HTMLElement,
    signal: AbortSignal,
    start: ViewStart,
  ): { snapshot(): SavedView; restored: Promise<void> } {
    root.classList.add("recently-closed");
    root.innerHTML = MARKUP;
    bindReferences(root);
    showSavedMaxWidth(root, "overview");

    const find = <T extends HTMLElement = HTMLElement>(id: string) =>
      root.querySelector(`#${id}`) as T;
    const searchBox = find<HTMLInputElement>("q");
    const machineButton = find<HTMLButtonElement>("machine");
    const runsButton = find<HTMLButtonElement>("runs");
    const groupButton = find<HTMLButtonElement>("group");
    const foldAllButton = find<HTMLButtonElement>("fold-all");
    const foldAllLabel = find("fold-all-label");
    const olderButton = find<HTMLButtonElement>("older");
    const transcriptsButton = find<HTMLButtonElement>("search-transcripts");
    const rowsBody = find("rows");
    const workspaceCol = root.querySelector<HTMLElement>(
      'th[data-col="workspace"]',
    );
    /** The keys of the groups shown in the last render. */
    let shownGroupKeys: string[] = [];
    /** The workspace groups shown in the last render (empty when grouped by day or week). */
    let shownWorkspaces: WorkspaceClosedGroup<ClosedAgentJson>[] = [];

    function render(): void {
      const now = Date.now();
      const byWorkspace = filters.group === "workspace";
      const cols = byWorkspace ? 6 : 7;
      if (workspaceCol) workspaceCol.hidden = byWorkspace;
      // Forget can empty the loaded entries while older ones remain.
      const empty = loading
        ? "Loading…"
        : before !== null
          ? "No entries left here. Load older shows more."
          : "No closed agents match these filters.";
      // The rows are rebuilt, so the focus goes back to the same button.
      const focused = rowsBody.contains(document.activeElement)
        ? (document.activeElement as HTMLElement).dataset
        : undefined;
      if (byWorkspace) {
        shownWorkspaces = entries.length ? workspaceGroups(entries) : [];
        shownGroupKeys = shownWorkspaces.map((g) => g.key);
      } else {
        shownWorkspaces = [];
      }
      const timeGroups =
        !byWorkspace && entries.length
          ? filters.group === "week"
            ? weekGroups(entries, now)
            : dayGroups(entries, now)
          : [];
      if (!byWorkspace) shownGroupKeys = timeGroups.map((g) => g.key);
      rowsBody.innerHTML = entries.length
        ? byWorkspace
          ? shownWorkspaces
              .map((group) => {
                const open = !collapsed.includes(group.key);
                const resumingAny = group.entries.some((e) =>
                  resuming.has(e.id),
                );
                return (
                  workspaceHeaderHtml(group, open, now, resumingAny) +
                  (open
                    ? group.entries
                        .map((e) =>
                          rowHtml(
                            e,
                            now,
                            resuming.has(e.id),
                            forgetting.has(e.id),
                            group.key,
                            filters.group,
                          ),
                        )
                        .join("")
                    : "")
                );
              })
              .join("")
          : timeGroups
              .map((group) => {
                const open = !collapsed.includes(group.key);
                return (
                  timeHeaderHtml(group, open, cols) +
                  (open
                    ? group.entries
                        .map((e) =>
                          rowHtml(
                            e,
                            now,
                            resuming.has(e.id),
                            forgetting.has(e.id),
                            group.key,
                            filters.group,
                          ),
                        )
                        .join("")
                    : "")
                );
              })
              .join("")
        : `<tr><td colspan="${cols}" class="empty">${empty}</td></tr>`;
      if (focused?.act && focused.id)
        buttonOf(focused.id, focused.act)?.focus();
      else if (focused?.act && focused.group)
        rowsBody
          .querySelector<HTMLButtonElement>(
            `button[data-act="${CSS.escape(focused.act)}"][data-group="${CSS.escape(focused.group)}"]`,
          )
          ?.focus();
      runsButton.setAttribute("aria-pressed", String(filters.runs));
      machineButton.innerHTML = `${filters.machine === "all" ? "all machines" : `${esc(filters.machine)} only`} <span class="drop">▾</span>`;
      groupButton.innerHTML = `<span class="word">group:</span>${esc(filters.group)} <span class="drop">▾</span>`;
      const fold = foldState();
      foldAllButton.disabled = !fold.groups.length;
      foldAllLabel.textContent =
        fold.groups.length && fold.allFolded ? "Expand all" : "Collapse all";
      find("count").textContent =
        `Showing ${entries.length} closed ${entries.length === 1 ? "agent" : "agents"}.`;
      olderButton.hidden = before === null;
      olderButton.disabled = loading;
      const noticeEl = find("notice");
      noticeEl.replaceChildren();
      if (notice) {
        noticeEl.append(notice);
        if (noticeLogUrl) {
          noticeEl.append(" ");
          const link = document.createElement("a");
          link.href = noticeLogUrl;
          link.className = "notice-log-link";
          link.textContent = "View runner log";
          noticeEl.append(link);
        }
      }
      // The box shows what Robert types into it, and else the buffer's search.
      if (document.activeElement !== searchBox)
        searchBox.value = filters.search;
      transcriptsButton.hidden = !searchBox.value.trim();
      const query = pageQuery();
      setAddress(root, `${address.pathname}${query.size ? `?${query}` : ""}`);
      updateSelection();
    }

    // -----------------------------------------------------------------------
    // Controls and actions

    /** The keys of the shown groups, and whether all of them are folded. */
    function foldState(): { groups: string[]; allFolded: boolean } {
      return {
        groups: shownGroupKeys,
        allFolded: shownGroupKeys.every((g) => collapsed.includes(g)),
      };
    }

    /** Folds (true), unfolds (false), or toggles (undefined) the selected item's group. */
    function foldGroup(fold?: boolean): void {
      const group = selectedItem()?.group;
      if (!group) return;
      if (fold === collapsed.includes(group)) return;
      setCollapsed(toggleGroup(collapsed, group, [], false));
    }

    /** Folds every shown group, or unfolds them all when all are folded. */
    function foldAll(): void {
      const { groups, allFolded } = foldState();
      if (!groups.length) return;
      const others = collapsed.filter((g) => !groups.includes(g));
      setCollapsed(allFolded ? others : [...others, ...groups]);
    }

    /** The group chip's menu: Day, Week, Workspace, and Collapse all or Expand all. */
    function groupItems(): MenuItem[] {
      const fold = foldState();
      return [
        ...CLOSED_GROUPS.map((group) => ({
          label: GROUP_NAMES[group],
          checked: filters.group === group,
          run: () => setGroup(group),
        })),
        {
          label:
            fold.groups.length && fold.allFolded
              ? "Expand all"
              : "Collapse all",
          key: keyOf("toggle-fold-all"),
          disabled: !fold.groups.length,
          run: foldAll,
        },
      ];
    }

    let searchTimer: ReturnType<typeof setTimeout> | undefined;
    signal.addEventListener("abort", () => clearTimeout(searchTimer));
    searchBox.addEventListener(
      "input",
      () => {
        clearTimeout(searchTimer);
        const search = searchBox.value;
        transcriptsButton.hidden = !search.trim();
        searchTimer = setTimeout(() => setFilter("search", search), 250);
      },
      { signal },
    );

    runsButton.addEventListener("click", toggleRuns, { signal });
    machineButton.addEventListener(
      "click",
      () => {
        if (menuAnchor() === machineButton) return closeMenu();
        showMenu(
          machineButton,
          machineChoices().map(({ label, machine }) => ({
            label,
            checked: machine === filters.machine,
            run: () => setFilter("machine", machine),
          })),
        );
      },
      { signal },
    );
    groupButton.addEventListener(
      "click",
      () => {
        if (menuAnchor() === groupButton) return closeMenu();
        showMenu(groupButton, groupItems());
      },
      { signal },
    );
    // The menu hangs from the document, so it goes with the view.
    signal.addEventListener("abort", () => {
      if (menuAnchor() === machineButton || menuAnchor() === groupButton)
        closeMenu(false);
    });
    olderButton.addEventListener("click", loadOlder, { signal });
    transcriptsButton.addEventListener("click", searchTranscripts, { signal });

    /** Hands the search box's text over to the search of all sessions' transcripts, on the same machines. */
    function searchTranscripts() {
      const q = searchBox.value.trim();
      if (!q) return echo("Type the text to find first");
      const params = searchQueryParams({ q, machine: filters.machine });
      go(root, `/search?${params}`);
    }

    rowsBody.addEventListener(
      "click",
      (event) => {
        const target = event.target as Element;
        const button = target.closest<HTMLButtonElement>("button[data-act]");
        if (
          button?.dataset.act === "resume-workspace" &&
          button.dataset.group
        ) {
          const group = shownWorkspaces.find(
            (g) => g.key === button.dataset.group,
          );
          if (group) void resumeWorkspace(group);
          return;
        }
        if (button?.dataset.act && button.dataset.id) {
          const entry = entries.find((e) => e.id === button.dataset.id);
          if (!entry) return;
          if (button.dataset.act === "copy")
            copy(entry.resume ?? "", "resume command", button);
          else if (button.dataset.act === "resume") resume(entry);
          else forget(entry.id);
          return;
        }
        const header = target.closest<HTMLElement>("tr.group");
        if (header?.dataset.group) {
          setCollapsed(
            toggleGroup(
              collapsed,
              header.dataset.group,
              shownGroupKeys,
              event.altKey,
            ),
          );
        }
      },
      { signal },
    );

    /**
     * Resumes the agent and opens its conversation in this window. When its
     * folder is gone, the palette asks for another one.
     */
    async function resume(
      entry: ClosedAgentJson,
      folder?: string,
    ): Promise<void> {
      const answer = await resumeAgent(entry, folder);
      if (answer?.folderGone)
        void askResumeFolder(entry, signal, (f) => void resume(entry, f));
      else if (answer?.conversation) go(root, answer.conversation);
    }

    /** Navigates to the overview with the resurrected workspace selected and open. */
    function openResumedWorkspace(
      group: WorkspaceClosedGroup<ClosedAgentJson>,
    ): void {
      const hash = new URLSearchParams({
        workspace: `${group.machine}:${group.workspaceId}`,
        open: "1",
      });
      go(root, `/#${hash}`);
    }

    /**
     * Resumes all resumable agents of a workspace group, then opens the
     * overview with that workspace selected and open instead of focusing one
     * agent. When a folder is gone, asks once for a replacement folder and
     * applies it to every agent in the workspace that shared that folder.
     */
    async function resumeWorkspace(
      group: WorkspaceClosedGroup<ClosedAgentJson>,
      folders: ReadonlyMap<string, string> = new Map(),
      remaining?: ClosedAgentJson[],
      priorResumed = 0,
    ): Promise<void> {
      const candidates = remaining ?? group.entries;
      const resumable = candidates.filter((e) => e.resumable);
      if (!resumable.length) {
        if (priorResumed > 0) {
          openResumedWorkspace(group);
          return;
        }
        echo(
          candidates.length && candidates.every((e) => e.transcriptDeleted)
            ? "The transcripts were deleted"
            : "No resumable agents in this workspace",
        );
        return;
      }
      if (resumable.some((e) => resuming.has(e.id))) return;
      for (const e of resumable) resuming.add(e.id);
      update();
      const total = resumable.length + priorResumed;
      echo(
        `Resuming ${group.label} (${resumable.length} ${resumable.length === 1 ? "agent" : "agents"})…`,
      );
      let resumed = priorResumed;
      const closedAtOnceEntries: ClosedAgentJson[] = [];
      const failedEntries: ClosedAgentJson[] = [];
      let canceled = false;
      const errors: string[] = [];
      const missing: ClosedAgentJson[] = [];

      const runOne = async (
        entry: ClosedAgentJson,
      ): Promise<"ok" | "gone" | "canceled" | "failed"> => {
        const folder = entry.cwd ? folders.get(entry.cwd) : undefined;
        try {
          const answer = await resumeClosed(entry, folder, signal);
          if (answer.folderGone) {
            missing.push(entry);
            return "gone";
          }
          if (answer.canceled) {
            canceled = true;
            return "canceled";
          }
          if (answer.conversation) {
            resumed++;
            return "ok";
          }
          closedAtOnceEntries.push(entry);
          return "failed";
        } catch (err) {
          if (!signal.aborted) {
            failedEntries.push(entry);
            errors.push(errorMessage(err));
          }
          return "failed";
        }
      };

      try {
        // Group by original folder so workspace creation, folder checks, and
        // .envrc prompts run once per folder before the rest resume in parallel.
        const byFolder = new Map<string, ClosedAgentJson[]>();
        for (const entry of resumable) {
          const key = entry.cwd ?? "";
          const list = byFolder.get(key) ?? [];
          list.push(entry);
          byFolder.set(key, list);
        }
        for (const [, batch] of byFolder) {
          if (signal.aborted) return;
          const [first, ...rest] = batch;
          if (!first) continue;
          const outcome = await runOne(first);
          if (signal.aborted) return;
          if (outcome === "gone") {
            missing.push(...rest);
            continue;
          }
          if (outcome === "canceled") continue;
          if (rest.length) await Promise.all(rest.map(runOne));
        }
      } finally {
        for (const e of resumable) resuming.delete(e.id);
        update();
      }

      if (signal.aborted) return;
      if (missing.length) {
        echo("");
        const missingCwd = missing[0]?.cwd ?? "";
        const title = `${missingCwd || "The folder"} is gone. Resume ${group.label} in`;
        void askFolder(group.machine, title, "Resume in", signal, (picked) => {
          const next = new Map(folders);
          if (missingCwd) next.set(missingCwd, picked);
          void resumeWorkspace(group, next, missing, resumed);
        });
        return;
      }
      if (resumed > 0) {
        echo(
          errors.length || closedAtOnceEntries.length > 0 || canceled
            ? `Resumed ${resumed} of ${total} agents in ${group.label}`
            : "",
        );
        openResumedWorkspace(group);
        return;
      }
      echo("");
      if (closedAtOnceEntries.length > 0) {
        const firstClosed = closedAtOnceEntries[0];
        const logUrl =
          closedAtOnceEntries.length === 1 && firstClosed
            ? logBufferPath({
                kind: "runner",
                machine: firstClosed.machine,
                id: firstClosed.agentId,
                source: "merged",
              })
            : "/status";
        say(
          closedAtOnceEntries.length === 1
            ? "The agent closed again at once. Its runner's log says why."
            : "The agents closed again at once. Their runners' logs say why.",
          logUrl,
        );
        void load(false);
      } else if (errors.length) {
        const first = failedEntries[0];
        say(
          `Could not resume ${group.label}: ${errors[0]}`,
          first
            ? logBufferPath({
                kind: "runner",
                machine: first.machine,
                id: first.agentId,
                source: "merged",
              })
            : "/status",
        );
      }
    }

    /** Opens the entry's runner log in the standalone /status/log/... buffer in the other window. */
    function showLog(entry: ClosedAgentJson): void {
      displayOtherWindow(
        root,
        logBufferPath({
          kind: "runner",
          machine: entry.machine,
          id: entry.agentId,
        }),
        true,
      );
    }

    /** Copies a value. For a second, the button, if any, says "Copied". */
    async function copy(
      value: string,
      what: string,
      button?: HTMLElement,
    ): Promise<void> {
      try {
        await copyToClipboard(value);
      } catch (err) {
        say(`Could not copy the ${what}: ${err}`);
        return;
      }
      echo(`Copied ${value}`);
      if (!button) return;
      button.dataset.copied = "";
      const timer = setTimeout(() => delete button.dataset.copied, 1000);
      signal.addEventListener("abort", () => clearTimeout(timer));
    }

    /** Forgets the entry, and moves the focus on when its Forget button had it. */
    async function forget(id: string): Promise<void> {
      // The steps below give back the focus that the disabled button took, so
      // they run only when the button had it. After k y, which does not focus
      // the button, the selection moves on instead, and the next RET must
      // open the next entry's conversation, not press its Forget button.
      const hadFocus = document.activeElement === buttonOf(id, "forget");
      const index = entries.findIndex((e) => e.id === id);
      const gone = await forgetEntry(id);
      // The disabled Forget button gave the focus to the body. Unless Robert
      // moved it elsewhere in the meantime, it goes back to the button when
      // the Forget failed, and else to the next entry's Forget button, else
      // to the previous entry's, else to the search box. A button that waits
      // for its own Forget is disabled and takes no focus.
      if (
        signal.aborted ||
        !hadFocus ||
        document.activeElement !== document.body
      )
        return;
      if (!gone) return buttonOf(id, "forget")?.focus();
      const neighbor = entries[index] ?? entries[index - 1];
      const neighborButton = neighbor && buttonOf(neighbor.id, "forget");
      (neighborButton && !neighborButton.disabled
        ? neighborButton
        : searchBox
      ).focus();
    }

    // -----------------------------------------------------------------------
    // Keys. keyboard.ts runs the shared ones and the selection.

    /** A button in the entry's row: its Resume, copy, or Forget button. */
    function buttonOf(id: string, act: string): HTMLButtonElement | null {
      return rowsBody.querySelector<HTMLButtonElement>(
        `button[data-act="${CSS.escape(act)}"][data-id="${CSS.escape(id)}"]`,
      );
    }

    /** Runs an action on the selected entry, or says why not. */
    function withEntry(action: (entry: ClosedAgentJson) => void): void {
      const key = selectedItem()?.key;
      const entry = entries.find((e) => e.id === key);
      if (entry) action(entry);
      else echo("No entry selected");
    }

    /** For a selected workspace header, its group. */
    function selectedWorkspaceHeader():
      | WorkspaceClosedGroup<ClosedAgentJson>
      | undefined {
      const item = selectedItem();
      if (!item?.header || filters.group !== "workspace") return undefined;
      return shownWorkspaces.find((g) => g.key === item.group);
    }

    /** Lists the grouping options in the palette, with the current one checked. */
    function pickGroup(): void {
      const choices = CLOSED_GROUPS.map((group) => ({
        label: GROUP_NAMES[group],
        checked: filters.group === group,
        run: () => setGroup(group),
      }));
      openPalette(choices, "Group by", {
        start: Math.max(
          0,
          choices.findIndex((c) => c.checked),
        ),
        resume: () => pickGroup(),
        signal,
      });
    }

    /** Says why the entry has no resume command or conversation. */
    const sayMissing = (e: ClosedAgentJson, what: string) =>
      echo(
        e.transcriptDeleted
          ? "The transcript was deleted"
          : `This agent has no ${what}`,
      );

    /**
     * A move down. When no entry lies that way, as for n on the last entry, it
     * loads older entries instead. The selection stays, and the next move goes on.
     */
    function moveDown(
      how: "next-row" | "last-row" | "page-down",
      arg?: PrefixArg,
    ): void {
      const from = selectedItem()?.key;
      moveSelection(how, arg);
      if (selectedItem()?.key === from) loadOlder();
    }

    const RUN: Run<typeof CLOSED> = {
      "next-row": (arg) => moveDown("next-row", arg),
      "previous-row": (arg) => moveSelection("previous-row", arg),
      "next-group": (arg) => moveSelection("next-group", arg),
      "previous-group": (arg) => moveSelection("previous-group", arg),
      "group-header": () => moveSelection("group-header"),
      "first-row": () => moveSelection("first-row"),
      "last-row": () => moveDown("last-row"),
      "page-down": (arg) => moveDown("page-down", arg),
      "page-up": (arg) => moveSelection("page-up", arg),
      recenter: () => recenter(),

      "toggle-fold": () => foldGroup(),
      "toggle-fold-all": () => foldAll(),
      fold: () => {
        // On an entry row, ← goes to its group header, as on the overview.
        if (selectedItem()?.header === false) moveSelection("group-header");
        else foldGroup(true);
      },
      unfold: () => {
        if (selectedItem()?.header !== false) foldGroup(false);
      },
      refresh: () =>
        withEntry((e) => {
          if (e.conversation) refresh(e);
          else sayMissing(e, "transcript to summarize");
        }),
      resume: () => {
        const workspace = selectedWorkspaceHeader();
        if (workspace) {
          void resumeWorkspace(workspace);
          return;
        }
        withEntry((e) => {
          if (buttonOf(e.id, "resume")) resume(e);
          else if (e.resume && !e.transcriptDeleted)
            echo("No runner continues this program's conversations");
          else sayMissing(e, "resume command");
        });
      },
      "copy-resume": () =>
        withEntry((e) => {
          const button = buttonOf(e.id, "copy");
          if (button && e.resume) copy(e.resume, "resume command", button);
          else sayMissing(e, "resume command");
        }),
      "copy-session": () =>
        withEntry((e) => {
          if (e.session) copy(e.session.value, "session ID");
          else echo("This agent has no session");
        }),
      "show-log": () =>
        withEntry((e) => {
          if (e.log) showLog(e);
          else echo("Only an agent of a runner has a log");
        }),
      "copy-folder": () =>
        withEntry((e) => {
          if (e.cwd) copy(e.cwd, "working directory");
          else echo("This agent names no working directory");
        }),
      conversation: () =>
        withEntry((e) => {
          if (e.conversation) go(root, e.conversation);
          else sayMissing(e, "conversation page");
        }),
      "conversation-other-window": () =>
        withEntry((e) => {
          if (e.conversation) displayOtherWindow(root, e.conversation, true);
          else sayMissing(e, "conversation page");
        }),
      "display-other-window": () =>
        withEntry((e) => {
          if (e.conversation) displayOtherWindow(root, e.conversation);
          else sayMissing(e, "conversation page");
        }),
      "open-link": () =>
        withEntry((e) => {
          const openFiles = savedOpenFiles();
          const files = openFiles ? e.files : [];
          openLinks(
            e.links,
            files,
            openFiles ? e.cwd : null,
            e.machine,
            signal,
          );
        }),
      forget: () =>
        withEntry((e) => {
          if (buttonOf(e.id, "forget")) forget(e.id);
        }),

      reload: () => load(false),
      "group-by": () => pickGroup(),
      "show-runs": toggleRuns,
      search: () => searchBox.select(),
      overview: () => go(root, "/"),
      pins: openAllPins,
      "list-notes": openAllNotes,
    };

    /** The palette's entries after the commands. A choice works as if Robert made it on the page. */
    function paletteEntries(): PaletteEntry[] {
      const choices: PaletteEntry[] = [
        ...CLOSED_GROUPS.map((group) => ({
          label: `closed-group-by-${group}`,
          doc: `Group by ${GROUP_NAMES[group].toLowerCase()}`,
          section: "Settings & Quick Filters",
          run: () => setGroup(group),
        })),
        ...machineChoices().map(({ label, machine }) => {
          const all = !machine;
          return {
            label: all
              ? "closed-machine-all"
              : `closed-machine-${commandSlug(label)}`,
            doc: all ? "Show all machines" : `Filter to machine ${label}`,
            section: "Settings & Quick Filters",
            run: () => setFilter("machine", machine),
          };
        }),
      ];
      if (before !== null)
        choices.push({
          label: "closed-load-older",
          doc: "Load older closed agents",
          section: "Closed",
          run: loadOlder,
        });
      if (searchBox.value.trim())
        choices.push({
          label: "closed-search-transcripts",
          doc: `Search all transcripts for “${searchBox.value.trim()}”`,
          section: "Closed",
          run: searchTranscripts,
        });
      return [...choices, ...agentStartEntries(root, say, signal)];
    }

    const {
      bindKeys,
      keyOf,
      moveSelection,
      recenter,
      select,
      selectedItem,
      showCommandKeys,
      updateSelection,
    } = registerKeys(
      root,
      {
        table: CLOSED,
        place: start.place,
        run: RUN,
        items: "#rows tr[data-key]",
        dialogKey: envrcDialogKey,
        paletteEntries,
        helpNote:
          "A move down from the last loaded entry loads older entries, as Load older does.",
      },
      signal,
    );
    // The keys that the frame saw last. A change of config.yaml binds them
    // again (changed).
    bindKeys(savedKeys("closed"), savedKeys("palette"));
    showCommandKeys();

    /** What the buffer calls on this view. */
    const hooks = {
      render,
      // The frame saved config.yaml's settings in the saved view before.
      changed(change?: Change) {
        if (change?.type !== "config") return;
        showSavedMaxWidth(root, "overview");
        bindKeys(change.config.keys.closed, change.config.keys.palette);
      },
    };
    views.add(hooks);
    signal.addEventListener("abort", () => views.delete(hooks));
    render();

    /**
     * After a reload for new code, once the buffer loaded its pages, selects
     * the entry of the view's place, which may be on an older page than the
     * first, scrolls where the view was, and opens the view's dialog again.
     */
    async function restoreView(): Promise<void> {
      await restoring;
      const scrollY = (start.saved as SavedView | undefined)?.scrollY;
      if (signal.aborted || typeof scrollY !== "number") return;
      if (start.place?.selected) select(start.place.selected);
      root.scrollTop = scrollY;
      await restoreDialog(root);
    }

    return {
      snapshot: () => ({ scrollY: root.scrollTop }),
      restored: restoreView(),
    };
  }

  return {
    title: () => "Recently closed agents",
    view,
    live: () => ({ entries, machines, filters }),
    snapshot: (): SavedBuffer => ({ count: entries.length, collapsed }),
    changed: (change) => {
      for (const view of views) view.changed(change);
    },
  };
}
