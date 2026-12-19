// The overview, the frame's buffer at / (frame.ts). It renders the view of
// src/view/view.ts from the frame's copy of the server's state, with the
// filters of the one-off page. The filters also live in the address's query
// while it shows.
//
// It is a page module as frame.ts says. openOverview opens the tab's one
// overview buffer, which holds what its views share: the force switch and
// the notice. A change of them renders every view (update). Each window
// that shows the buffer builds a view of it (openView), with its own view
// settings: the filters, the search, the folded groups, and the compact
// switch, which its window remembers (frame.ts, remember), and its own
// "+ filter" chips, DOM, selected row, scroll, keys, menus, dialogs, and
// agent panel.

import type { PendingQuestion } from "../conversation/question.ts";
import type { MergeNote } from "../runner/record.ts";
import type {
  AgentView,
  Change,
  ManualStatus,
  Progress,
  State,
  TargetInfo,
  WorkspaceView,
} from "../server/state.ts";
import { agentId, randomId } from "../shared/ids.ts";
import {
  canKeepWarm,
  formatKeepWarmLeft,
  isKeepingWarm,
  nextKeepWarmPingAt,
} from "../view/keep-warm.ts";
import {
  ancestors,
  descendants,
  kindOf,
  type OutlineNode,
  outline,
  parents,
  turnOwner,
} from "../view/outline.ts";
import {
  formatCooldownLeft,
  hasPolicy,
  policyBadgeText,
  policyCooldownRemaining,
  policySummaryLines,
} from "../view/policy.ts";
import {
  ALL_STATUSES,
  age,
  agentAge,
  aiOnly,
  attentionLabel,
  attentionOf,
  buildView,
  cacheClock,
  cacheLeft,
  cacheLeftText,
  cacheState,
  canMarkUnread,
  closedAddress,
  conversationAddress,
  countLabels,
  countStatuses,
  countUnread,
  DEFAULT_FILTERS,
  type Filters,
  filtersQuery,
  findMachine,
  findWorkspace,
  formatStaleAge,
  formatStaleInput,
  GROUPS,
  type Group,
  hasWaits,
  isSwarmActiveWorker,
  isUnread,
  isWorking,
  type LabelChoice,
  labelChoice as labelChoiceOf,
  labelError,
  latestAction,
  MANUAL_STATUSES,
  NEXT_CHOICE,
  NO_LABEL,
  PRESETS,
  type Preset,
  parseFilters,
  presetOf,
  type Row,
  type RowGroup,
  readLabelTerm,
  readSort,
  rowStatuses,
  SORTS,
  type Sort,
  STATUS,
  type Status,
  shortAge,
  shortFolder,
  shortSession,
  splitName,
  statusOf,
  tasksLine,
  unknownNames,
  webLinks,
  when,
  withLabelChoice,
  workspaceFilterStands,
} from "../view/view.ts";
import {
  byText,
  parseDuration,
  shortByText,
  waitLine,
  waitText,
  waitTitle,
} from "../view/waits.ts";
import { agentMarkdownLink } from "./agent-links.ts";
import {
  act,
  agentUrl,
  createAgentPanel,
  post,
  postJson,
} from "./agent-panel.ts";
import { agentEntry, line } from "./buffer-menu.ts";
import { conversationAgent } from "./buffers.ts";
import { soloChip, toggleGroup } from "./clicks.ts";
import {
  askClose,
  askCloseAgents,
  askCloseWorkspace,
  cancelAgentsCleanup,
  cancelCleanup,
  cancelWorkspaceCleanup,
  closeDialogKey,
} from "./close-dialog.ts";
import { commandSlug } from "./commands.ts";
import { completeFolders } from "./completion.ts";
import { askAllowEnvrc, envrcDialogKey, envrcOf } from "./envrc-dialog.ts";
import { askFork, forkDialogKey } from "./fork-dialog.ts";
import {
  type BufferHandle,
  displayOtherWindow,
  go,
  inActiveWindow,
  openAllNotes,
  openAllPins,
  remember,
  setAddress,
  type ViewHandle,
  type ViewStart,
} from "./frame.ts";
import {
  badge,
  bindReferences,
  CLEANUP_TITLE,
  cleanupLabel,
  esc,
  fmt,
  ICONS,
  labelChip,
  setByHand,
  stateTag,
  UNREAD_DOT,
  UNREAD_TITLE,
  workLink,
} from "./html.ts";
import {
  cancel,
  checkedCount,
  copyToClipboard,
  echo,
  openLinks,
  type Run,
  registerKeys,
  restoreDialog,
  setEchoBottom,
} from "./keyboard.ts";
import { hasPrefixArg, move, OVERVIEW, type PrefixArg } from "./keys.ts";
import {
  editLabels,
  editMarkedLabels,
  removeLabel,
  renameLabel,
} from "./labels.ts";
import { showLogNext } from "./log.ts";
import { issueBadge, issuesOf } from "./mcp.ts";
import {
  managesMcp,
  openAgentMcpDialog,
  openGlobalMcpDialog,
} from "./mcp-dialog.ts";
import { closeMenu, type MenuItem, menuOpen, showMenu } from "./menu.ts";
import { moves } from "./motion.ts";
import {
  openActions,
  openPalette,
  type PaletteEntry,
  pickOption,
} from "./palette.ts";
import {
  bindPolicyFields,
  openPolicyDialog,
  policyFieldsHtml,
} from "./policy-dialog.ts";
import { openResume, resumeCommand } from "./resume.ts";
import { counts as routineCounts, runNeedsYou } from "./routines-text.ts";
import {
  changeFolder,
  changeFolderAgents,
  keepWarmAgent,
  keepWarmAgents,
  moveAgent,
  moveAgents,
  moveWorkspace,
  newConversation,
  renameAgent,
  renameWorkspace,
  restartAgent,
  restartAgents,
  restartAllThatNeedIt,
  resumeAfterRestart,
  switchMode,
  switchModeAgents,
} from "./runner-actions.ts";
import { openStaleDialog, resetStaleAge } from "./stale-dialog.ts";
import {
  SAVED_VIEW,
  savedCompletion,
  savedFiltersPerTab,
  savedHideDuration,
  savedKeys,
  savedOpenFiles,
  savedPromptHeight,
  savedShowCache,
  saveView,
  showSavedMaxWidth,
} from "./start.ts";
import { setTheme, store, storeState } from "./store.ts";

// The buffer's markup. It lives here, next to the code that fills it, and
// goes into the script's bundle, so that a change to it reaches an open
// page with the next live reload. Everything of the page sits inside its
// root, its dialogs too, and its overlays, such as the agent panel, stay
// within the window.
const MARKUP = `
<!-- The mode line and the chip line (BRIEF.org, "Page"). openView renders their
     segments and chips. The text field stays, so live updates keep its typed text and focus. -->
<header class="top" id="top">
  <nav class="mode-line" id="mode-line" aria-label="State"></nav>
  <search class="chip-line">
    <span class="chips" id="chips"></span>
    <input
      type="search"
      id="q"
      class="filter-text"
      placeholder="type a filter word or search"
      aria-label="Filter words and search"
      spellcheck="false"
      autocomplete="off"
    />
    <span class="tools" id="tools"></span>
  </search>
</header>
<main>
  <div id="banners"></div>
  <p id="notice" class="notice" role="status"></p>

  <table id="agents">
    <thead>
      <tr>
        <th class="sortable" data-sort="status">Status</th>
        <th class="sortable" data-sort="workspace">Workspace</th>
        <th>Agent</th>
        <th>What it works on</th>
        <th>State and next step</th>
        <th class="sortable when" data-sort="date" title="The newest message of each transcript, or, without one, the last status change this server saw">Last activity</th>
        <th aria-label="Actions"></th>
      </tr>
    </thead>
    <tbody id="rows"></tbody>
  </table>

  <footer id="footer"></footer>
</main>
<!-- On a phone, the thumb bar at the bottom takes the mode line's place (style.css). openView renders it. -->
<nav class="mode-line thumb-bar" id="thumb-bar" aria-label="Commands"></nav>

<!-- The dialog that starts an agent: in a workspace, or in a new workspace, which also asks
     for its name and folder. An empty name leaves the default. The labels go on the new workspace, or on the new
     tab's agent. openView makes a button for each profile of config.yaml, the default-agent's first. The
     first button is the form's default, so RET in a text field starts it. Each profile button's data-key
     starts it too, outside the text fields. -->
<dialog id="start-dialog" class="modal" aria-labelledby="start-title">
  <form method="dialog">
    <strong id="start-title">Start an agent</strong>
    <p id="start-where" class="muted"></p>
    <label id="start-machine-field">
      Machine
      <select id="start-machine"></select>
    </label>
    <label id="start-workspace-pick-field">
      Workspace
      <select id="start-workspace-pick"></select>
    </label>
    <label id="start-workspace-field">
      Workspace name
      <input type="text" id="start-workspace" maxlength="100" placeholder="optional" spellcheck="false" autocomplete="off" />
    </label>
    <label>
      Name
      <input type="text" id="start-tab" maxlength="100" placeholder="optional" spellcheck="false" autocomplete="off" />
    </label>
    <label>
      Folder
      <input type="text" id="start-folder" spellcheck="false" autocomplete="off" />
    </label>
    <label>
      Labels <span id="start-labels-of"></span>
      <input type="text" id="start-labels" placeholder="optional, such as: herdr urgent" spellcheck="false" autocomplete="off" autocapitalize="off" />
    </label>
    <details id="start-policy-details" class="start-policy">
      <summary>Communication policy <span id="start-policy-summary" class="muted"></span></summary>
      <div class="start-policy-body">${policyFieldsHtml("start-policy")}</div>
    </details>
    <div class="panel-row">
      <span id="start-profiles"></span>
      <button type="submit" value="cancel" formnovalidate>Cancel</button>
    </div>
  </form>
</dialog>

<!-- The agent panel. It lives outside the table, so live updates keep its typed text and focus.
     openView puts the prompt form and the answer view of agent-panel.ts in below the head. -->
<dialog id="panel" class="panel" aria-labelledby="panel-title">
  <div class="panel-head">
    <div>
      <strong id="panel-title"></strong>
      <div id="panel-sub" class="muted"></div>
    </div>
    <button type="button" id="panel-mcp" class="mcp-issues" title="Manage the agent's MCP servers" hidden>MCP</button>
    <button type="button" id="panel-close" aria-label="Close">✕</button>
  </div>
</dialog>`;

// ---------------------------------------------------------------------------
// View settings: the filters, kept in the address, in the window's memory,
// and in localStorage, and the page's own settings, kept in localStorage
// only. The theme and config.yaml's settings belong to the frame (frame.ts).

interface View extends Filters {
  /**
   * Collapsed groups, keyed by grouping and group ID, such as "status done",
   * and the agents whose branches and workers are folded away, by their
   * rows' keys, such as "agent local/a1".
   * lessismore: keys of closed workspaces and agents stay in the list.
   * Revisit when the list grows large or a new workspace starts out collapsed.
   */
  collapsed: string[];
  /** One line per agent row, for small screens and long lists. */
  compact: boolean;
  /** The prompt cache's pill on the rows of idle agents (cachePill), t C. */
  showCache: boolean;
  /**
   * A family's rows stay together as an outline (src/view/outline.ts). Off,
   * each row stands at its own place in the sort and names its line, t B.
   */
  keepBranches: boolean;
}

const DEFAULTS: View = {
  ...DEFAULT_FILTERS,
  collapsed: [],
  compact: false,
  showCache: true,
  keepBranches: true,
};

/**
 * What a window remembers of its overview (frame.ts, remember): its query,
 * with the search, its collapsed groups, and its Compact, Show cache, and
 * Keep branches switches. With filters-per-tab, "/", as from a conversation
 * page's "All agents", shows the window's own view, not the one that another
 * window saved last. The layout in sessionStorage keeps it, so the view checks
 * each field.
 */
interface Memory {
  query?: unknown;
  collapsed?: unknown;
  compact?: unknown;
  showCache?: unknown;
  keepBranches?: unknown;
}

/**
 * What the tab kept of its overview before each window kept its own. The
 * first view without a memory of its own takes it, and the tab forgets it.
 * lessismore: only a tab that was open when that change went live holds
 * these keys. Revisit when no such tab is left, and delete this.
 */
function legacyMemory(): Memory {
  try {
    const keys = ["query", "collapsed", "compact"].map(
      (key) => `herdr-dashboard-tab-${key}`,
    );
    const [query, collapsed, compact] = keys.map((key) =>
      sessionStorage.getItem(key),
    );
    for (const key of keys) sessionStorage.removeItem(key);
    return {
      query,
      collapsed: JSON.parse(collapsed ?? "null"),
      compact: compact === null ? null : compact === "true",
    };
  } catch {
    return {};
  }
}

/**
 * Whether an agent is a routine's run that waits for Robert or that the
 * overview hides (ROUTINES.org, D39). A run waits on its question, or after
 * its verdict needs-you until it works again. A run is an agent whose record
 * names its routine. A run that the routines lack, as before their first
 * read, shows as any agent does.
 */
function runMark(
  target: TargetInfo,
  agent: AgentView,
): "waits" | "hides" | null {
  const link = agent.record.runner.routine;
  if (!link) return null;
  // The harness's state, which no status set by hand overrides.
  const { status } = agent.record;
  if (status === "blocked") return "waits";
  const found = runNeedsYou(store.routines, target.label, link);
  if (!found) return null;
  return status !== "working" && found.needsYou ? "waits" : "hides";
}

/**
 * The agents that the overview at `address` lists: those that pass the
 * filters of its query, which the view writes at each render (save). The
 * frame counts them in the tab's marks (frame.ts, sendMarks), also while the
 * tab is hidden and its views do not render. The agent that a view keeps
 * after a conversation page (kept) is not among them.
 * lessismore: the filters "hide stale" and "warm cache" change with the time
 * alone, and the marks follow only at the store's next change. Revisit when
 * a tab's mark lags behind its overview.
 */
export function overviewRows(address: string): Row[] {
  const query = new URL(address, location.href).searchParams;
  const { filters } = parseFilters(query);
  return buildView(storeState(), filters, Date.now(), undefined, runMark).shown;
}

/** What a reload keeps of a view: the agent whose panel is open. */
interface Saved {
  panel: { machine: string; pane: string } | null;
}

/** A row's place in its group's outline, as the last render drew it (src/view/outline.ts). */
interface Placed {
  node: OutlineNode;
  /** The row that it hangs under, or null for a root. */
  parent: Placed | null;
  /**
   * One entry per level above the row, the last one for its own level:
   * whether a later row follows at that level, so that its guide goes on.
   */
  guides: boolean[];
  /** The rows under it are folded away. */
  folded: boolean;
  /** The key of the group that draws the row. */
  group: string;
}

/** What the row of an ancestor says that the filters hide. */
const UNLISTED = `<span class="muted">hidden by the filters</span>`;

/** The clock of an agent's waits, in the rows and the mode line. */
const CLOCK = `<svg class="clock" viewBox="0 0 24 24" aria-hidden="true">${ICONS.clock}</svg>`;

/** What the buffer asks of each of its views. */
interface Shows {
  /** The view's root. */
  root: HTMLElement;
  /** The view's settings. */
  view(): View;
  /** Renders the view from the buffer's state at once. */
  render(): void;
  /** Hears of a change of the store, and renders at the next frame. */
  changed(change?: Change): void;
  /** After a rename, or a removal with `to` null: the label filter follows. */
  fixLabelFilter(from: string, to: string | null): void;
}

/**
 * Opens the tab's overview buffer (frame.ts, Open). It holds what its views
 * share: the notice, the force switch, and the timer of the ages. Each
 * window's view keeps its own settings, with the filters of its address's
 * query.
 */
export function openOverview(
  _address: URL,
  bufferSignal: AbortSignal,
): BufferHandle {
  const { targets } = store;
  /** The views of the windows that show the buffer. */
  const views = new Set<Shows>();
  /** Renders every view, after a change of the buffer's state. */
  function update(): void {
    for (const shown of views) shown.render();
  }

  /** Hears of a change of the store, after the frame applied it (frame.ts). */
  function changed(change?: Change): void {
    for (const shown of views) shown.changed(change);
  }
  // Keeps the ages ("5 min ago") current, as a live change does.
  const ages = setInterval(() => {
    for (const shown of views) shown.changed();
  }, 60_000);
  bufferSignal.addEventListener("abort", () => clearInterval(ages));

  /**
   * The notice, which every view shows, such as a failed action of any
   * window (BRIEF.org, "Frame and buffers").
   */
  let noticeText = "";
  function notice(text: string): void {
    noticeText = text;
    update();
  }

  /** Whether every refresh also summarizes agents without new activity. Off at each load. */
  let force = false;

  /** After a rename, or a removal with `to` null: every view's label filter follows. */
  function fixLabelFilters(from: string, to: string | null): void {
    for (const shown of views) shown.fixLabelFilter(from, to);
  }

  /**
   * Builds a view of the buffer in `root`, a window's root, until `signal`
   * aborts (frame.ts, ViewStart).
   */
  function openView(
    root: HTMLElement,
    signal: AbortSignal,
    { address, place, saved, from, memory }: ViewStart,
  ): ViewHandle {
    root.classList.add("overview");
    root.innerHTML = MARKUP;
    bindReferences(root);

    // -------------------------------------------------------------------------
    // The view settings, which each window keeps for itself

    // The settings saved last in localStorage, without their search, then
    // with config.yaml's filters-per-tab what the window remembered, then
    // the address's query. A query names the whole view, so a bookmark shows
    // what it showed, and the window's own query takes the place of an
    // empty one, as from a conversation page's "All agents".
    let view: View = { ...DEFAULTS };
    try {
      const stored = JSON.parse(localStorage.getItem(SAVED_VIEW) ?? "null");
      if (stored) {
        view = { ...DEFAULTS, ...stored, search: "" };
        view.sort = readSort(stored.sort) ?? DEFAULTS.sort;
      }
    } catch {
      // Storage is unavailable: use the defaults.
    }
    // config.yaml's overview.show-cache, not localStorage, sets Show cache
    // for every client, so a window keeps only its own t C.
    view.showCache = savedShowCache();
    let query = address.search.slice(1);
    if (savedFiltersPerTab()) {
      const kept = (memory ?? legacyMemory()) as Memory;
      if (!query && typeof kept.query === "string") query = kept.query;
      const { collapsed, compact, showCache, keepBranches } = kept;
      if (
        Array.isArray(collapsed) &&
        collapsed.every((key) => typeof key === "string")
      )
        view.collapsed = collapsed;
      if (typeof compact === "boolean") view.compact = compact;
      if (typeof showCache === "boolean") view.showCache = showCache;
      if (typeof keepBranches === "boolean") view.keepBranches = keepBranches;
    }
    const urlParams = new URLSearchParams(query);
    if (urlParams.size) {
      const { filters, errors } = parseFilters(urlParams);
      view = { ...view, ...filters };
      if (errors.length) notice(`Ignored in the URL: ${errors.join("; ")}.`);
    }
    /**
     * The saved view's fields as JSON, as this view started with them or
     * last wrote them. Every view saves at each render, so save writes only
     * the fields that changed in this view since: a view that sat open
     * undoes no other's filters, and a bookmark or a reload by itself
     * changes none.
     */
    const savedFields = new Map(
      Object.entries(view).map(([key, value]) => [key, JSON.stringify(value)]),
    );

    /**
     * Saves the settings that this view changed in localStorage, and puts
     * the filters into its window's address and memory.
     */
    function save(): void {
      // A new window starts without a search, and with config.yaml's Show
      // cache. The window's own query and memory keep them.
      const { search: _, showCache: __, ...fields } = view;
      const query = filtersQuery(view);
      const changed = Object.entries(fields).filter(
        ([key, value]) => JSON.stringify(value) !== savedFields.get(key),
      );
      if (changed.length) {
        saveView(Object.fromEntries(changed));
        for (const [key, value] of changed)
          savedFields.set(key, JSON.stringify(value));
      }
      setAddress(root, query ? `/?${query}` : "/");
      remember(root, {
        query,
        collapsed: [...view.collapsed],
        compact: view.compact,
        showCache: view.showCache,
        keepBranches: view.keepBranches,
      } satisfies Memory);
    }

    /**
     * The filter words that "+ filter" adds as chips, which show then though
     * they filter nothing yet, so that their menus can pick a value. × removes
     * them again.
     */
    const added = new Set<"machine" | "workspace" | "label">();

    /** Swarm idle / closed worker folds expanded in this view (folded by default). */
    const expandedSwarmFolds = new Set<string>();

    function toggleSwarmFold(foldKey: string, open?: boolean): void {
      const next = open ?? !expandedSwarmFolds.has(foldKey);
      if (next) expandedSwarmFolds.add(foldKey);
      else expandedSwarmFolds.delete(foldKey);
      render();
    }

    function focusSwarm(swarm: string): void {
      if (view.group === "swarm" && view.swarm === swarm) {
        setView({ swarm: "all" });
      } else {
        setView({ group: "swarm", swarm, statuses: PRESETS.all });
      }
    }

    /** Looks up a listed agent or hidden open worker by machine target ID and agent ID. */
    function agentOf(machine: string, pane: string): AgentView | undefined {
      const target = targets.get(machine);
      return target?.agents.get(pane) ?? target?.workers.get(pane);
    }

    /** Changes the view and shows it. */
    function setView(change: Partial<View>): void {
      Object.assign(view, change);
      render();
    }

    /** Turns a status on or off in the filter. `solo` selects only that status, or the statuses of "All" again. */
    function toggleChip(status: Status, solo: boolean): void {
      if (solo) view.statuses = soloChip(view.statuses, status, PRESETS.all);
      else if (view.statuses.includes(status))
        view.statuses = view.statuses.filter((s) => s !== status);
      else view.statuses = [...view.statuses, status];
      render();
    }

    const labelChoice = (label: string) => labelChoiceOf(view.labels, label);

    /** Sets what the label filter does with a label (withLabelChoice). */
    function setLabel(label: string, choice: LabelChoice): void {
      view.labels = withLabelChoice(view.labels, label, choice);
      render();
    }

    function showPreset(name: Preset): void {
      view.statuses = [...PRESETS[name]];
      render();
    }

    // ---------------------------------------------------------------------------
    // Rendering

    /** An agent row's data-key. It names the row across renders. */
    const agentKey = (row: Row) =>
      `agent ${row.target.id}/${row.agent.record.id}`;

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

    /** An agent's labels as Org writes tags, such as ":ama:urgent:". */
    function labelTags(
      labels: readonly string[],
      fromAi: readonly string[] = [],
    ) {
      if (!labels.length) return "";
      const tags = labels
        .map((l) => labelChip(l, fromAi.includes(l)))
        .join(":");
      return `<span class="labels">:${tags}:</span>`;
    }

    /**
     * The guides of a row in the outline: a line for each level above that
     * goes on below the row, and a tee at its own level, or an elbow for the
     * last row under its parent.
     */
    function guidesHtml(guides: readonly boolean[]): string {
      if (!guides.length) return "";
      const own = guides.length - 1;
      const lines = guides
        .slice(0, own)
        .map((on, i) => (on ? `<i style="--x: ${i}"></i>` : ""))
        .join("");
      return `<span class="guides" aria-hidden="true">${lines}<i class="${guides[own] ? "tee" : "elbow"}" style="--x: ${own}"></i></span>`;
    }

    /**
     * What a branch's or a worker's row says of its parents: the mark before
     * its name, and a line under its ID. A nested branch names the turn that
     * it left at, and the agent of that turn's line where the log draws it
     * from another one than its parent. A row that stands apart from its
     * parent, as in the grouping by status, names its line of parents.
     */
    function lineageHtml(
      row: Row,
      at?: Placed,
    ): { mark: string; lineage: string } {
      const kind = kindOf(row);
      if (!kind) return { mark: "", lineage: "" };
      const nameOf = (r: Row) => r.agent.record.name || r.agent.record.id;
      const chain = ancestors(row, parentOf);
      const [parent] = chain;
      const nested = at !== undefined && at.parent !== null;
      const line = (html: string, title: string) =>
        `<span class="meta lineage" title="${esc(title)}">${html}</span>`;
      // The line of parents, the root first, after `lead`. A long line
      // breaks before a "›", and each part keeps to one line where it fits
      // (overview.css), so the line does not widen the agent's column.
      const path = (lead: string) =>
        chain
          .toReversed()
          .map(
            (r, i) =>
              `<span class="part">${i ? "›" : lead} <b>${esc(nameOf(r))}</b>${r.agent.record.runner.closed ? " (closed)" : ""}</span>`,
          )
          .join(" ");
      if (kind === "worker") {
        const title = parent
          ? `A worker that ${nameOf(parent)} started`
          : "A worker of an agent that is not open";
        return {
          mark: `<span class="tree-mark worker" title="${esc(title)}">↳</span>`,
          lineage: parent && !nested ? line(path("↳"), title) : "",
        };
      }
      const turns = row.agent.record.runner.branch?.turns ?? 0;
      if (!parent) {
        const title =
          "Its parent is closed or forgotten, so it stands as a root";
        return {
          mark: `<span class="tree-mark orphan" title="${title}">⑂</span>`,
          lineage: line("⑂ of an agent that is not open", title),
        };
      }
      const owner = turnOwner(row, parentOf);
      const shared = owner !== undefined && owner !== parent;
      const title = shared
        ? `Forked from ${nameOf(parent)} at turn ${turns}, a turn that it shares with ${nameOf(owner)}. The log draws this branch from ${nameOf(owner)}.`
        : `Forked from ${nameOf(parent)} after its turn ${turns}`;
      return {
        mark: `<span class="tree-mark" title="${esc(title)}">⑂</span>`,
        lineage: nested
          ? line(
              `⑂ turn ${turns}${shared ? ` of <b>${esc(nameOf(owner))}</b>` : ""}`,
              title,
            )
          : line(path(`⑂ turn ${turns} of`), title),
      };
    }

    /**
     * The marks of a row's merges, from the records' notes: on a source, a
     * tag, the agent that its turns went into, and how many turns it ended
     * since, and on a target, its newest merge.
     */
    function mergeMarks(row: Row): { tag: string; lines: string } {
      const now = Date.now();
      const line = (html: string, title: string) =>
        `<span class="meta lineage" title="${esc(title)}">${html}</span>`;
      let tag = "";
      let lines = "";
      const into = mergedInto.get(agentKey(row));
      if (into) {
        const target =
          into.target.agent.record.name || into.target.agent.record.id;
        const since =
          into.note.turns === null
            ? 0
            : row.agent.record.runner.turns - into.note.turns;
        const title = `Merged into ${target} on ${when(into.note.at)}${since > 0 ? `, and ended ${since} ${since === 1 ? "turn" : "turns"} since` : ""}`;
        tag = `<span class="merged-tag" title="${esc(title)}">⇢ merged</span>`;
        lines += line(
          `⇢ <b>${esc(target)}</b> ${esc(age(into.note.at, now))}${since > 0 ? ` · ${since} ${since === 1 ? "turn" : "turns"} since` : ""}`,
          title,
        );
      }
      const [newest] = (row.agent.record.runner.merges ?? []).toSorted(
        (a, b) => b.at - a.at,
      );
      if (newest)
        lines += line(
          `⇠ merged <b>${esc(newest.name)}</b> ${esc(age(newest.at, now))}`,
          `The newest merge into this conversation: ${newest.name}, on ${when(newest.at)}`,
        );
      return { tag, lines };
    }

    /**
     * What a folded row shows of the rows below it: their number, a square
     * in each one's status, and the unread dot when one of them is unread. A
     * click unfolds them.
     */
    function foldSummary(row: Row, node: OutlineNode, inLink = false): string {
      const below = descendants(node);
      const squares = below
        .map(
          ({ row: r }) =>
            `<span class="square s-${r.agent.record.runner.closed ? "closed" : r.status}" title="${esc(r.agent.record.name || r.agent.record.id)}"></span>`,
        )
        .join("");
      const unread = below.some((n) => n.listed && isUnread(n.row.agent));
      const mark = below.every((n) => n.kind === "worker") ? "↳" : "⑂";
      const names = below
        .map((n) => n.row.agent.record.name || n.row.agent.record.id)
        .join(", ");
      const sum = `${unread ? UNREAD_DOT : ""}${mark} ${below.length} ▸ ${squares}`;
      // A link holds no button: there, TAB and the row's ⋯ menu unfold.
      return inLink
        ? `<span class="fold-sum" title="Folded: ${esc(names)}">${sum}</span>`
        : `<button type="button" class="fold-sum" data-act="unfold-agent" data-id="${esc(agentKey(row))}" title="Unfold: ${esc(names)}">${sum}</button>`;
    }

    function rowHtml(
      row: Row,
      group: string,
      at?: Placed,
      swarmContext?: { leadTargetId: string },
    ): string {
      const { record, progress, error, outdated } = row.agent;
      const inSwarmGroup = view.group === "swarm" && swarmContext !== undefined;
      const { mark, lineage } = inSwarmGroup
        ? { mark: "", lineage: "" }
        : lineageHtml(row, at);
      const merges = mergeMarks(row);
      const guides = at ? guidesHtml(at.guides) : "";
      const depth = at?.guides.length
        ? ` style="--depth: ${at.guides.length}"`
        : "";
      // Where the line of the rows under this one starts: in its own row.
      const stem =
        at?.node.children.length && !at.folded
          ? `<i class="stem" aria-hidden="true"></i>`
          : "";
      const folded = at?.folded ? foldSummary(row, at.node) : "";
      const foldedInLink = at?.folded ? foldSummary(row, at.node, true) : "";
      // The closed branches that have no row of their own under this one.
      const gone = (closedBranches.get(agentKey(row)) ?? []).filter(
        (branch) => !at?.node.children.some((child) => child.row === branch),
      );
      const goneTag = gone.length
        ? `<span class="closed-count" title="${esc(`${gone.length === 1 ? "A closed branch" : "Closed branches"}: ${gone.map((r) => r.agent.record.name || r.agent.record.id).join(", ")}. The log of branches (C-x g) shows ${gone.length === 1 ? "it" : "them"}.`)}">+${gone.length} closed</span>`
        : "";
      const stored = row.agent.summary;
      const summary = stored?.summary;
      const stale = row.stale;
      const unread = isUnread(row.agent);
      const { closed } = record.runner;
      const key = agentKey(row);
      if (!closed) visibleOpen.set(key, { row, group });
      const isMarked = !closed && marked.has(key);
      const swarmRoleClass = inSwarmGroup
        ? row.swarmRole === "lead"
          ? "swarm-lead"
          : row.swarmRole === "worker"
            ? "swarm-worker"
            : ""
        : "";
      const classes = [
        "agent",
        stale ? "stale" : "",
        row.target.status === "offline" ? "offline" : "",
        isMarked ? "marked" : "",
        swarmRoleClass,
      ]
        .filter(Boolean)
        .join(" ");
      const markedAttr = isMarked ? " data-marked" : "";
      const rowMark = isMarked
        ? `<span class="row-mark" aria-hidden="true">✓</span>`
        : "";
      const work = summary ? fmt(summary.work) : `<span class="muted">—</span>`;
      const { question, cleanup } = row.agent;
      // A runner's plan is long Markdown, which the form shows.
      const asking = question
        ? "kind" in question && question.kind === "plan"
          ? "Asks to approve its plan."
          : asks(question)
        : "";
      // A runner's newest note, such as a request that it declined.
      const told = record.runner.notes.at(-1);
      const runnerNote = told
        ? `<div class="meta">Note, ${esc(age(told.at, Date.now()))}: ${esc(told.text)}</div>`
        : "";
      // A runner's agent whose permission mode may stop it for a permission.
      const mode = record.runner.asks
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
      // A narrow window shows the age without "ago".
      const now = Date.now();
      const action = isWorking(row.agent) ? latestAction(row.agent) : undefined;
      const milestone = stored?.milestone;
      const message = row.agent.observed?.lastMessage;
      const details = [
        row.date && `Last activity ${when(row.date)}`,
        message && `Last message ${when(message)}`,
        milestone && `Last progress ${when(milestone.at)} · ${milestone.text}`,
        row.agent.workers && `Active workers · ${row.agent.workers}`,
        record.runner.background.length &&
          `${record.runner.background.length} background tasks`,
      ]
        .filter(Boolean)
        .join("\n");
      const date =
        row.date === null
          ? `<span class="muted">—</span>`
          : `<span class="date">${when(row.date)}</span><span class="meta age">${age(row.date, now).replace(/ ago$/, `<span class="wide-only"> ago</span>`)}</span>`;
      // The agent's waits (src/view/waits.ts), the soonest first: one compact
      // pill in the row's meta strip, with every wait in full on hover.
      const waits = (record.runner.waits ?? []).toSorted((a, b) => a.by - b.by);
      const [soonest] = waits;
      const waitPill = soonest
        ? `<span class="note-pill wait" title="${esc(waits.map((w) => waitTitle(w, now)).join("\n\n"))}">${CLOCK}<b class="wait-when">${esc(soonest.fired ? "fired" : `until ${byText(soonest.by, now)}`)}</b>${waits.length > 1 ? ` <span class="wait-more">+${waits.length - 1}</span>` : ""}</span>`
        : "";
      // A one-line row (narrow, or compact) shows the soonest wait of an
      // agent that does not work in place of its work: what it waits for.
      const waitLead =
        soonest && row.status !== "working"
          ? `<span class="wait-lead" title="${esc(waits.map((w) => waitTitle(w, now)).join("\n\n"))}">${CLOCK}${esc(soonest.fired ? "fired" : shortByText(soonest.by, now))}${waits.length > 1 ? ` +${waits.length - 1}` : ""}</span>${esc(waitText(soonest))}`
          : "";
      const created =
        record.createdAt !== undefined
          ? `<span class="meta created" title="Created ${esc(when(record.createdAt))}">age ${esc(agentAge(record.createdAt, now))}</span>`
          : "";
      const id = `${row.target.id}/${record.id}`;
      const ids = `data-id="${esc(id)}" data-machine="${esc(row.target.id)}" data-pane="${esc(record.id)}"`;
      // A slim row says why it shows though no filter lists it: a closed
      // parent of an open agent, or an open one that the filters hide.
      const unlisted = closed
        ? `<span class="muted" title="Closed ${esc(when(closed.at))}">closed ${esc(age(closed.at, now))}</span>`
        : UNLISTED;
      // A runner that was too old for an action, or did not answer.
      const restart = row.agent.restart
        ? `<div class="error">${esc(row.agent.restart)} <button type="button" class="button" data-act="restart" ${ids}>Restart</button></div>`
        : "";
      // MCP servers that need a sign-in or failed.
      const mcpBadge = issueBadge(issuesOf(row.agent));
      const mcpPill = mcpBadge
        ? `<button type="button" class="note-pill mcp-issues ${mcpBadge.kind}" data-act="mcp" ${ids} title="Manage the agent's MCP servers">${esc(mcpBadge.text)}</button>`
        : "";
      const session = record.conversation;
      // The session reference names the agent program, so the harness shows only without one.
      const sessionRef = session
        ? copyButton(
            "copy-session",
            id,
            `Copy session ${session.kind === "path" ? "file" : "ID"}\n${session.value}`,
            session.value,
            `${esc(session.agent)} ${esc(shortSession(session))}`,
          )
        : record.harness
          ? esc(record.harness)
          : "";
      const model = [record.runner.model, record.runner.effort]
        .filter(Boolean)
        .join(" ");
      // A path breaks only after a slash.
      const folder = record.cwd
        ? `<span class="folder">${copyButton("copy-folder", id, `Copy the working directory\n${record.cwd}`, record.cwd, esc(shortFolder(record.cwd)).replaceAll("/", "/<wbr>"))}</span>`
        : "";
      // A workspace's heading shows the labels that all its agents have.
      const byWorkspace = view.group === "workspace";
      const ownLabels = byWorkspace
        ? row.labels.filter((l) => !row.workspaceLabels.includes(l))
        : row.labels;
      const labels = labelTags(ownLabels, aiOnly(row.agent, row.workspace));
      // N and P jump between the agents that wait for Robert: those of the preset "Needs attention".
      const source = attentionOf(row.agent);
      const forRobert = source !== null;
      const prompt = row.agent.observed?.lastPrompt;
      const recheck =
        source === "inferred" &&
        prompt?.origin === "user" &&
        prompt.at > (stored?.lastActivity ?? stored?.ranAt ?? 0);
      const attentionCount =
        source === "worker"
          ? (row.agent.swarm?.blocked ?? 1)
          : record.runner.requests.length;
      const attention = source
        ? `<strong class="s-${source === "request" || source === "worker" ? "blocked" : "needs_you"}">${attentionLabel(source, attentionCount)}${recheck ? " · awaiting recheck" : ""}</strong>`
        : "";
      const questionBlock =
        source === "inferred" ? summary?.questionBlock : undefined;
      const dependency = row.waitingOn;
      const sourceBlock = questionBlock ?? dependency?.block;
      const sourceUrl =
        conversationUrl(row) + (sourceBlock ? `#block=${sourceBlock}` : "");
      const dependencyText = dependency
        ? `Waiting on ${esc(dependency.text)}`
        : "";
      const dependencyPill = dependency
        ? `<span class="wait"><a class="note-pill wait-ref" href="${esc(sourceUrl)}" title="${esc(`Waiting on ${dependency.text} · ${when(dependency.at)}`)}">Waiting ↗</a></span>`
        : "";
      const questionLink = questionBlock
        ? `<a class="q-link" href="${esc(sourceUrl)}" title="Go to the question">Question ↗</a>`
        : "";
      const swarm = row.agent.swarm;
      const blockedWorker = swarm?.blockedWorker;
      const blockedWorkerUrl = blockedWorker
        ? `${conversationAddress(blockedWorker.machine, blockedWorker.agentId)}${store.settings.showSubAgents ? "" : "?worker=1"}`
        : "";
      const swarmPill = (() => {
        if (!swarm) return "";
        const swarmId = `${row.target.label}:${record.id}`;
        const open = swarm.blocked + swarm.active + swarm.idle;
        const parts: string[] = [];
        if (swarm.blocked) parts.push(`${swarm.blocked} blocked`);
        if (swarm.active) parts.push(`${swarm.active} active`);
        if (swarm.idle) parts.push(`${swarm.idle} idle`);
        const label = open
          ? `${parts.join(" · ")} ${open === 1 ? "worker" : "workers"}`
          : `${swarm.closed} closed ${swarm.closed === 1 ? "worker" : "workers"}`;
        const titleParts: string[] = [];
        if (open) titleParts.push(`${parts.join(", ")} open`);
        if (swarm.closed)
          titleParts.push(`${swarm.closed} closed in last 7 days`);
        const title = `${titleParts.join(" · ")}. Click to view swarm.`;
        return `<button type="button" class="note-pill swarm-pill${swarm.blocked ? " has-blocked" : ""}" data-act="focus-swarm" data-swarm="${esc(swarmId)}" title="${esc(title)}">${esc(label)}</button>`;
      })();
      const blockedWorkerPill =
        blockedWorker && source !== "worker"
          ? `<a class="note-pill swarm-blocked-link" href="${esc(blockedWorkerUrl)}" title="${esc(`Open blocked worker ${blockedWorker.name} on ${blockedWorker.machine}`)}">${esc(swarm.blocked === 1 ? "Worker blocked" : `${swarm.blocked} workers blocked`)}: ${esc(blockedWorker.name)} ↗</a>`
          : "";
      const next = asking || summary?.next || "";
      const advisory =
        row.target.status !== "online" ? "State unknown" : row.advisory;
      const warning = advisory
        ? `<span class="advisory">${esc(advisory)}</span>`
        : "";
      const callout =
        source === "request"
          ? `<div class="note-callout blocked"><div class="callout-head">${attention}</div>${asking ? `<div class="callout-text">${fmt(asking)}</div>` : ""}</div>`
          : source === "worker" && blockedWorker
            ? `<div class="note-callout blocked"><div class="callout-head">${attention}<a class="q-link blocked-link" href="${esc(blockedWorkerUrl)}" title="${esc(`Open blocked worker on ${blockedWorker.machine}`)}">${esc(blockedWorker.name)} ↗</a></div></div>`
            : source
              ? `<div class="note-callout needs"><div class="callout-head">${attention}${questionLink}</div>${stored ? `<div class="callout-text">${fmt(stored.summary.next || "—")}</div>` : ""}</div>`
              : "";
      const prose =
        source === "inferred" || source === "manual"
          ? ""
          : `<div class="note-prose">${stored ? fmt(stored.summary.next || "—") : `<span class="muted">not summarized</span>`}</div>`;
      const summaryLinks = stored ? webLinks(stored.summary.links) : [];
      const linkChips = summaryLinks.length
        ? `<span class="note-links">${summaryLinks
            .map(
              (l) =>
                `<a href="${esc(l.url)}" target="_blank" rel="noopener">${esc(l.label)}</a>`,
            )
            .join("")}</span>`
        : "";
      const ranFull = stored
        ? `summarized ${age(stored.ranAt, now)} in ${(stored.runMs / 1000).toFixed(1)} s`
        : "";
      const ranAge = stored ? age(stored.ranAt, now) : "";
      const ranNote = stored
        ? `<span class="note-ran" title="${esc(ranFull)}">${esc(ranAge === "just now" ? ranAge : shortAge(stored.ranAt, now))}${outdated ? (progress ? " · updating" : ` <span class="tag" title="The agent did something after this summary.">outdated</span>`) : ""}</span>`
        : "";
      const noteMeta = [
        swarmPill,
        blockedWorkerPill,
        waitPill,
        dependencyPill,
        mcpPill,
        linkChips,
        ranNote,
      ]
        .filter(Boolean)
        .join("");
      const noteCell = `${warning ? `<div class="note-advisory">${warning}</div>` : ""}${callout}${prose}${tasks}${runnerNote}${restart}${failed}${noteMeta ? `<div class="note-meta">${noteMeta}</div>` : ""}`;
      const lead = forRobert
        ? attention + (next ? ` · ${fmt(next)}` : "")
        : waitLead ||
          dependencyText ||
          [action && esc(action), work].filter(Boolean).join(" · ");
      const waiting = forRobert ? " data-waiting" : "";
      const status = STATUS[row.status].label;
      const statusMenu = `data-act="status" data-ctl="status ${esc(id)}" ${ids} aria-haspopup="menu" aria-expanded="false"`;
      // The compact row: a dot in the status's color, the name and the work in
      // one link to the conversation, and the age.
      if (view.compact) {
        const name = byWorkspace
          ? record.name || record.id
          : `${row.workspaceLabel}${record.name ? ` · ${record.name}` : ""}`;
        const ago =
          row.date === null
            ? ""
            : `<span title="${esc(details)}">${shortAge(row.date, Date.now())}</span>`;
        const what =
          at?.node.listed === false
            ? unlisted
            : [warning, lead].filter(Boolean).join(" · ");
        const dot = closed
          ? `<span class="dot s-closed" title="Closed"></span>`
          : `<button type="button" class="dot s-${row.status}" title="${status}. Set the status by hand, until the next summary." aria-label="${status}" ${statusMenu}></button>`;
        return `<tr class="${classes} compact${unread ? " unread" : ""}${at?.node.listed === false ? " slim" : ""}" data-key="${esc(key)}" data-group="${esc(group)}"${depth}${markedAttr}${at?.node.listed === false ? "" : waiting}><td colspan="${columnCount()}">${guides}<div class="line">${dot}${workLink(sourceUrl, `<span class="who">${rowMark}${mark}${unread ? UNREAD_DOT : ""}${esc(name)}</span>${merges.tag}${goneTag}${foldedInLink}<span class="what">${what}</span>`, `data-act="conversation" data-id="${esc(id)}"`)}<span class="age">${progressMark(progress)}${policyPill(row, now)}${cachePill(row, now)}${ago}</span></div>${stem}</td></tr>`;
      }
      // Under the status, the agent's state: "unread" is an idle agent with a
      // turn that nobody has read.
      const harness = unread
        ? `idle, <b class="unread" title="${esc(UNREAD_TITLE)}">unread</b>`
        : isWorking(row.agent)
          ? "working"
          : esc(record.status);
      const flags = [
        modeTag,
        row.agent.manualStatus && !row.agent.silenced
          ? setByHand("The next summary replaces it")
          : "",
        cleaning,
        progressMark(progress),
      ].join("");
      const name = record.name || record.id;
      // An ancestor that the filters hide: one dim line that keeps the tree's shape.
      if (at?.node.listed === false)
        return `<tr class="${classes} slim" data-key="${esc(key)}" data-group="${esc(group)}"${depth}${markedAttr}>
      <td data-label="Status" class="status">${rowMark}<span class="badge s-${closed ? "closed" : row.status}">${closed ? "Closed" : status}</span></td>
      ${byWorkspace ? "" : `<td data-label="Workspace" class="workspace">${esc(row.workspaceLabel)}</td>`}
      <td data-label="Agent" class="pane">${guides}<span class="name">${mark}${esc(name)}</span>${goneTag}${folded}${stem}</td>
      <td data-label="What it works on" class="work">${workLink(conversationUrl(row), work, `data-act="conversation" data-id="${esc(id)}"`)}</td>
      <td data-label="State and next step" class="note">${unlisted}</td>
      <td class="text">${workLink(conversationUrl(row), `${foldedInLink}${unlisted}`, `data-act="conversation" data-id="${esc(id)}"`)}</td>
      <td data-label="Last activity" class="when">${row.date === null ? "" : `<span class="meta">${esc(age(row.date, now))}</span>`}</td>
      <td class="more">${closed ? "" : `<button type="button" class="more" title="Actions: prompt, status, silence, close" aria-label="Actions" data-act="more" data-ctl="more ${esc(id)}" ${ids} aria-haspopup="menu" aria-expanded="false">⋯</button>`}</td>
    </tr>`;
      // A narrow window shows one text in place of the work and the next step
      // (overview.css): what an agent that waits for Robert asks or needs,
      // else what it waits for, else its work. Its title holds all in full.
      const full = [
        summary?.work,
        advisory,
        dependency && `Waiting on ${dependency.text} · ${when(dependency.at)}`,
        details,
        asking,
        summary?.next && `Next: ${summary.next}`,
        ...waits.map((w) => waitLine(w, now)),
      ]
        .filter(Boolean)
        .join("\n");
      const text = workLink(
        sourceUrl,
        `${merges.tag}${goneTag}${foldedInLink}${warning ? `${warning} · ` : ""}${lead}`,
        `data-act="conversation" data-id="${esc(id)}"`,
        full || undefined,
      );
      const swarmPrefix =
        inSwarmGroup && row.swarmRole === "worker"
          ? `<span class="swarm-arrow" aria-hidden="true">↳</span>`
          : "";
      const swarmRoleBadge =
        inSwarmGroup && row.swarmRole === "lead"
          ? `<span class="swarm-badge lead">LEAD</span>`
          : inSwarmGroup &&
              row.swarmRole === "worker" &&
              row.target.id !== swarmContext.leadTargetId
            ? `<span class="swarm-machine" title="Running on ${esc(row.target.label)}">${esc(row.target.label)}</span>`
            : "";
      return `<tr class="${classes}" data-key="${esc(key)}" data-group="${esc(group)}"${depth}${markedAttr}${waiting}>
      <td data-label="Status" class="status">${rowMark}<button type="button" class="badge s-${row.status}" title="Set the status by hand, until the next summary" ${statusMenu}>${status}</button><span class="meta">${harness}</span>${flags ? `<span class="flags">${flags}</span>` : ""}</td>
      ${byWorkspace ? "" : `<td data-label="Workspace" class="workspace">${esc(row.workspaceLabel)}<span class="meta">${esc(row.target.label)}</span></td>`}
      <td data-label="Agent" class="pane">${guides}<span class="name">${swarmPrefix}${mark}${unread ? UNREAD_DOT : ""}${esc(name)}</span>${swarmRoleBadge}${labels}${merges.tag}${goneTag}${folded}<span class="meta">${copyButton("copy-agent-id", id, "Copy the agent's ID", record.id, esc(record.id))}</span>${lineage}${merges.lines}${stem}</td>
      <td data-label="What it works on" class="work">${workLink(conversationUrl(row), work, `data-act="conversation" data-id="${esc(id)}"`)}<span class="meta">${[sessionRef, esc(model), folder].filter(Boolean).join(" ")}</span></td>
      <td data-label="State and next step" class="note">${noteCell}</td>
      <td class="text">${text}</td>
      <td data-label="Last activity" class="when" title="${esc(details)}">${action ? `<span class="action">${esc(action)}</span>` : ""}${date}${policyPill(row, now)}${cachePill(row, now)}${created}${stale ? `<span class="meta">stale</span>` : ""}</td>
      <td class="more"><button type="button" class="more" title="Actions: prompt, status, silence, close" aria-label="Actions" data-act="more" data-ctl="more ${esc(id)}" ${ids} aria-haspopup="menu" aria-expanded="false">⋯</button></td>
    </tr>`;
    }

    /**
     * With t C (or always while keep-warm is active), how long an idle
     * agent's prompt cache still holds: "cache 41m", amber under 10 minutes,
     * red "cold · 211k" once expired, or green "warm → 13:00" while keeping
     * warm (BRIEF.org, "Page" and "Keep cache warm").
     */
    function cachePill(row: Row, now: number): string {
      const { cache, closed, keepWarm } = row.agent.record.runner;
      const keeping = isKeepingWarm(keepWarm, now);
      // The cache's filter and sort show the pill, and active keep-warm always shows.
      const shows =
        keeping || view.showCache || view.cacheOnly || view.sort === "cache";
      if (!shows || !cache || closed) return "";
      const ids = `data-machine="${esc(row.target.id)}" data-pane="${esc(row.agent.record.id)}"`;
      if (keeping) {
        const until = byText(keepWarm.until, now);
        const left = formatKeepWarmLeft(keepWarm.until - now);
        const nextPing = nextKeepWarmPingAt(
          cache,
          keepWarm,
          now,
          row.agent.record.harness,
        );
        const nextNote = nextPing
          ? `; next refresh around ${cacheClock(nextPing)}`
          : "";
        const pingsNote =
          keepWarm.pings > 0
            ? `; ${keepWarm.pings} ${keepWarm.pings === 1 ? "refresh" : "refreshes"} so far`
            : "";
        return `<button type="button" class="cache-pill keeping" data-act="keep-warm" ${ids} title="${esc(`Keeping prompt cache warm until ${until} (${left} left${nextNote}${pingsNote}). Click or press W to change or stop.`)}">warm → ${esc(until)}</button>`;
      }
      const state = cacheState(
        cache,
        row.agent.record.status === "working",
        now,
      );
      if (state.kind === "share") return "";
      if (state.kind === "cold")
        return `<span class="cache-pill cold" title="Prompt cache${state.estimated ? " (estimated)" : ""} cold: the next prompt may pay for ${state.tokens.toLocaleString("en-US")} uncached tokens">cold · ${Math.round(state.tokens / 1000)}k</span>`;
      const tilde = state.estimated ? "~" : "";
      const hint = canKeepWarm(
        row.agent.record.harness,
        row.agent.model?.model ?? row.agent.record.runner.model,
      )
        ? ". Click or press W to keep warm"
        : "";
      return `<button type="button" class="cache-pill${state.soon ? " soon" : ""}" data-act="keep-warm" ${ids} title="Prompt cache${state.estimated ? " (estimated)" : ""} warm until ${tilde}${esc(cacheClock(state.until))}${hint}">cache ${tilde}${cacheLeftText(state.until - now)}</button>`;
    }

    /**
     * Compact clickable badge shown when an agent has an active communication
     * or wait policy (BRIEF.org, "Communication policies").
     */
    function policyPill(row: Row, now: number): string {
      const { policy, policyState, closed } = row.agent.record.runner;
      if (closed || !hasPolicy(policy)) return "";
      const ids = `data-machine="${esc(row.target.id)}" data-pane="${esc(row.agent.record.id)}"`;
      const lines = policySummaryLines(policy);
      const rem = policyCooldownRemaining(policy, policyState, now);
      if (rem.promptMs > 0) {
        lines.push(`Prompt cooldown: ${formatCooldownLeft(rem.promptMs)} left`);
      }
      if (rem.steerMs > 0) {
        lines.push(`Steer cooldown: ${formatCooldownLeft(rem.steerMs)} left`);
      }
      lines.push("Click to view or edit policy.");
      return `<button type="button" class="policy-pill" data-act="policy" ${ids} title="${esc(lines.join("\n"))}">${esc(policyBadgeText(policy))}</button>`;
    }

    /**
     * A button that copies `value` and shows `content`, such as the agent's ID. For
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

    /** A status count, such as "■ 2 working", with its square in the status's color. A narrow window shows "■ 2". */
    function statusCount(status: Status, count: number, on = true): string {
      return `<span class="square s-${status}${on ? "" : " off"}"></span><span>${count}<span class="wide-only"> ${STATUS[status].label.toLowerCase()}</span></span>`;
    }

    /** Triage priority for a folded group's left status accent stripe. */
    const FOLD_ACCENT_ORDER: readonly Status[] = [
      "blocked",
      "needs_you",
      "working",
      "in_progress",
      "done",
      "unsummarized",
      "silenced",
    ];

    /**
     * A group's heading: when open, a small mode line with the fold mark and
     * the name, the machine, a count per status and of the unread agents, the
     * workspace's labels, the last activity, and for a workspace its progress
     * mark and ⋯ actions button, with the workspace's AI line under it. When
     * folded, a structured two-line row with a left status stripe so stacked
     * collapsed workspaces align cleanly: line 1 holds the name on the left and
     * the status counts on the right, line 2 holds the indented AI line on the
     * left and Org-style right-aligned labels on the right, beside fixed
     * last-activity and ⋯ columns. A click anywhere on the heading, except on
     * its buttons, folds or unfolds the group.
     */
    function groupHtml(group: RowGroup, open: boolean): string {
      const { key, label, rows, date } = group;
      const workspace = workspaceRow(group);
      const statusCounts = countStatuses(rows);
      const counts = Object.entries(statusCounts)
        .filter(([, n]) => n)
        .map(
          ([s, n]) =>
            `<span class="count" data-count="${s}">${statusCount(s as Status, n)}</span>`,
        );
      const unread = countUnread(rows);
      if (unread)
        counts.push(
          `<span class="count unread" title="${unread === 1 ? "An agent" : `${unread} agents`} of this group finished a turn that nobody has read since">${UNREAD_DOT}${unread} unread</span>`,
        );
      const name = workspace?.workspaceLabel ?? label ?? "";
      const swarmInfo = group.swarm;
      const machine = workspace
        ? ` <span class="machine">${esc(workspace.target.label)}</span>`
        : swarmInfo
          ? ` <span class="machine">${esc(swarmInfo.machines.join(", "))}</span>`
          : "";
      const toggle = `<button type="button" class="segment group-toggle" data-act="toggle" data-id="${esc(key)}" aria-expanded="${open}" title="Fold or unfold. Alt-click: all groups."><span class="fold-mark" aria-hidden="true">${open ? "▼" : "▶"}</span><span class="title clip" title="${esc(name)}">${esc(name)}</span>${machine}</button>`;
      const labelTitle = workspace?.workspaceLabels.length
        ? `:${workspace.workspaceLabels.join(":")}:`
        : "";
      const labelsText = workspace?.workspaceLabels.length
        ? labelTags(workspace.workspaceLabels)
        : "";
      const whenTitle =
        date === null ? "" : `last activity ${age(date, Date.now())}`;
      const whenText = date === null ? "" : when(date);
      let progress = "";
      let moreButton = "";
      let line = "";
      let errorHtml = "";
      if (workspace) {
        const id = workspace.agent.record.workspaceId;
        const wsKey = `${workspace.target.id}/${id}`;
        const ids = `data-id="${esc(wsKey)}" data-machine="${esc(workspace.target.id)}" data-workspace="${esc(id)}"`;
        const { workspace: shown } = workspace;
        progress = progressMark(shown?.progress);
        moreButton = `<button type="button" class="segment workspace-more" title="Workspace actions: start an agent, silence" aria-label="Workspace actions" data-act="workspace-more" data-ctl="workspace-more ${esc(wsKey)}" ${ids} aria-haspopup="menu" aria-expanded="false">⋯</button>`;
        line = shown?.line?.line ?? "";
        if (shown?.error)
          errorHtml = `<div class="error">Refresh failed: ${esc(shown.error)}</div>`;
      } else if (swarmInfo) {
        const focused = view.swarm === swarmInfo.swarm;
        moreButton = `<button type="button" class="segment swarm-focus" data-act="focus-swarm" data-swarm="${esc(swarmInfo.swarm)}" title="${focused ? "Show all swarms" : "Focus on this swarm only"}">${focused ? "All swarms" : "Focus"}</button>`;
      }
      if (!open) {
        const accent =
          FOLD_ACCENT_ORDER.find((s) => (statusCounts[s] ?? 0) > 0) ??
          "unsummarized";
        const hasLine2 = Boolean(line || labelsText);
        const line2 = hasLine2
          ? `<div class="folded-line2">${line ? `<span class="ws-line clip" title="${esc(line)}">${fmt(line)}</span>` : `<span class="ws-line"></span>`}${labelsText ? `<span class="folded-labels clip" title="${esc(labelTitle)}">${labelsText}</span>` : ""}</div>`
          : "";
        return `<tr class="group folded" data-group="${esc(key)}" data-key="${esc(`group ${key}`)}" data-header><td colspan="${columnCount()}"><div class="heading head folded-head${hasLine2 ? "" : " single"}" data-accent="${accent}"><div class="folded-main"><div class="folded-line1">${toggle}<span class="counts">${progress}${counts.join("")}</span></div>${line2}</div><div class="folded-when when"${whenTitle ? ` title="${esc(whenTitle)}"` : ""}>${whenText}</div><div class="folded-more${moreButton ? "" : " no-more"}">${moreButton}</div></div>${errorHtml}</td></tr>`;
      }
      const labels = labelsText
        ? `<span class="segment"><span class="clip" title="${esc(labelTitle)}">${labelsText}</span></span>`
        : "";
      const last =
        date === null
          ? ""
          : `<span class="segment when" title="${esc(whenTitle)}">${whenText}</span>`;
      const buttons = `${progress ? `<span class="segment">${progress}</span>` : ""}${moreButton}`;
      const below = `${line ? `<div class="ws-line">${fmt(line)}</div>` : ""}${errorHtml}`;
      return `<tr class="group" data-group="${esc(key)}" data-key="${esc(`group ${key}`)}" data-header><td colspan="${columnCount()}"><div class="mode-line heading head">${toggle}<span class="segment counts">${counts.join("")}</span>${labels}<span class="spacer"></span>${last}${buttons}</div>${below}</td></tr>`;
    }

    /** The page of the row's conversation: a closed agent of the outline has the closed one's. */
    function conversationUrl(row: Row): string {
      const { id, runner } = row.agent.record;
      if (runner.closed) return closedAddress(row.target.label, id);
      const base = conversationAddress(row.target.label, id);
      return row.hiddenWorker ? `${base}?worker=1` : base;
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

    /**
     * A group's rows as an outline: a branch under the agent that it was
     * forked from, and a worker under the agent that started it
     * (src/view/outline.ts). The grouping by status sets a family's rows
     * apart, and so does Keep branches off, so that each row stands at its
     * place in the sort. There each row names its line of parents instead,
     * and names its family's root for the family's bar (markFamily).
     */
    function groupRowsHtml(group: RowGroup, all: readonly Row[]): string {
      if (group.swarm) {
        const info = group.swarm;
        const ctx = { leadTargetId: info.leadTargetId };
        const visible: Row[] = [];
        const idle: Row[] = [];
        for (const row of group.rows) {
          if (row.swarmRole === "lead" || isSwarmActiveWorker(row)) {
            visible.push(row);
          } else {
            idle.push(row);
          }
        }
        let html = visible
          .map((row) => rowHtml(row, group.key, undefined, ctx))
          .join("");
        const cols = columnCount();
        if (idle.length) {
          const foldKey = `idle ${info.swarm}`;
          const open = expandedSwarmFolds.has(foldKey);
          const squares = idle
            .slice(0, 12)
            .map(
              (r) =>
                `<span class="square s-${r.status}" title="${esc(r.agent.record.name || r.agent.record.id)}"></span>`,
            )
            .join("");
          html += `<tr class="swarm-fold" data-key="${esc(`swarm-fold ${foldKey}`)}" data-group="${esc(group.key)}" data-fold="${esc(foldKey)}"><td colspan="${cols}"><button type="button" class="swarm-fold-btn" data-act="toggle-swarm-fold" data-id="${esc(foldKey)}" aria-expanded="${open}"><span class="fold-mark" aria-hidden="true">${open ? "▾" : "▸"}</span> ${idle.length} idle ${idle.length === 1 ? "worker" : "workers"} <span class="swarm-fold-squares">${squares}</span></button></td></tr>`;
          if (open) {
            html += idle
              .map((row) => rowHtml(row, group.key, undefined, ctx))
              .join("");
          }
        }
        if (info.closedWorkers.length) {
          const foldKey = `closed ${info.swarm}`;
          const open = expandedSwarmFolds.has(foldKey);
          const now = Date.now();
          html += `<tr class="swarm-fold closed" data-key="${esc(`swarm-fold ${foldKey}`)}" data-group="${esc(group.key)}" data-fold="${esc(foldKey)}"><td colspan="${cols}"><button type="button" class="swarm-fold-btn" data-act="toggle-swarm-fold" data-id="${esc(foldKey)}" aria-expanded="${open}"><span class="fold-mark" aria-hidden="true">${open ? "▾" : "▸"}</span> ${info.closedWorkers.length} closed ${info.closedWorkers.length === 1 ? "worker" : "workers"} (7d)</button></td></tr>`;
          if (open) {
            for (const cw of info.closedWorkers) {
              const url = closedAddress(cw.machine, cw.id);
              const remote =
                cw.target !== info.leadTargetId
                  ? `<span class="swarm-machine">${esc(cw.machine)}</span>`
                  : "";
              const workText = cw.work
                ? `<span class="swarm-closed-work">${esc(cw.work)}</span>`
                : "";
              html += `<tr class="swarm-closed-row" data-group="${esc(group.key)}"><td colspan="${cols}"><a class="swarm-closed-link" href="${esc(url)}"><span class="swarm-arrow" aria-hidden="true">↳</span><span class="swarm-closed-name">${esc(cw.name)}</span>${remote}${workText}<span class="swarm-closed-when" title="Closed ${esc(when(cw.closedAt))}">closed ${esc(age(cw.closedAt, now))}</span></a></td></tr>`;
            }
          }
        }
        return html;
      }
      if (flatRows())
        return group.rows
          .map((row) => {
            const html = rowHtml(row, group.key);
            const root = familyRoot(row);
            return root
              ? html.replace(
                  '<tr class="agent',
                  `<tr data-family="${esc(agentKey(root))}" class="agent`,
                )
              : html;
          })
          .join("");
      let html = "";
      const draw = (
        node: OutlineNode,
        parent: Placed | null,
        guides: boolean[],
      ) => {
        const key = agentKey(node.row);
        const at: Placed = {
          node,
          parent,
          guides,
          folded: node.children.length > 0 && view.collapsed.includes(key),
          group: group.key,
        };
        placed.set(key, at);
        html += rowHtml(node.row, group.key, at);
        if (at.folded) return;
        for (const [i, child] of node.children.entries())
          draw(child, at, [...guides, i < node.children.length - 1]);
      };
      for (const root of outline(group.rows, all, view.group))
        draw(root, null, []);
      return html;
    }

    function bodyHtml(groups: RowGroup[], all: readonly Row[]): string {
      visibleOpen = new Map();
      placed = new Map();
      parentOf = parents(all);
      familyRoots = new Map();
      for (const row of all) {
        const root = ancestors(row, parentOf).at(-1);
        if (!root) continue;
        familyRoots.set(agentKey(row), root);
        familyRoots.set(agentKey(root), root);
      }
      // Each source's newest merge, with the agent that it went into.
      mergedInto = new Map();
      for (const target of all)
        for (const note of target.agent.record.runner.merges ?? []) {
          const key = `agent ${target.target.id}/${note.source}`;
          const known = mergedInto.get(key);
          if (!known || known.note.at < note.at)
            mergedInto.set(key, { target, note });
        }
      // The closed branches of each agent, which its row counts.
      closedBranches = new Map();
      for (const row of all) {
        const parent = parentOf(row);
        if (!row.agent.record.runner.closed || !parent) continue;
        if (kindOf(row) !== "branch") continue;
        const key = agentKey(parent);
        closedBranches.set(key, [...(closedBranches.get(key) ?? []), row]);
      }
      if (!groups.length)
        return `<tr><td colspan="${columnCount()}" class="empty">No agents match these filters.</td></tr>`;
      return groups
        .map((group) => {
          const rows = () => groupRowsHtml(group, all);
          // The one group of the grouping "none" has no header.
          if (group.label === null) return rows();
          const open = !view.collapsed.includes(group.key);
          return groupHtml(group, open) + (open ? rows() : "");
        })
        .join("");
    }

    /** The warnings over the table: a config.yaml that the server refused, and snippet files that it skipped. */
    function bannersHtml(): string {
      const { configError } = store;
      const banners = configError
        ? [
            `${esc(configError)}. The dashboard keeps the settings it had before.`,
          ]
        : [];
      for (const problem of store.snippetProblems)
        banners.push(`${esc(problem)}.`);
      return banners
        .map((b) => `<div class="banner"><span>${b}</span></div>`)
        .join("");
    }

    /** The connection, as the menu of ama says it: live, with the agents of each machine, or not. */
    function connectionNote(): string {
      if (store.down) return "Not connected to the dashboard server. Retrying…";
      if (targets.size === 0) return "Connecting…";
      const parts = [...targets.values()].map(({ info, agents }) =>
        info.status === "online"
          ? `${agents.size} ${agents.size === 1 ? "agent" : "agents"} on ${info.label}`
          : `${info.label} ${info.status}`,
      );
      return `Live: ${parts.join(", ")}.`;
    }

    /** What a machine's menu entry says under its name: its state, its agents, and its error. */
    function machineDetail(info: TargetInfo, agents: number): string {
      const count = `${agents} ${agents === 1 ? "agent" : "agents"}`;
      const error = info.error ? `: ${info.error}` : "";
      if (info.status === "connecting") return `connecting…, ${count}`;
      if (info.status === "offline") {
        const retry =
          info.retryAt && info.retryAt > Date.now()
            ? `retrying at ${new Date(info.retryAt).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })}`
            : "retrying now";
        return `offline, ${retry}${error}`;
      }
      return `online, ${count}${error}`;
    }

    /**
     * The machine segment's label: "3 machines", "2 of 3 machines" with the
     * offline one, a machine that connects, or the machine of the filter, with a
     * warning mark while a machine is offline or reports an error. The short
     * form, for a narrow window's segment, says "2 of 3" with the mark.
     */
    function machineLabel(short = false): string {
      const all = [...targets.values()];
      const infos = all.map((t) => t.info);
      const warn = infos.some((t) => t.status === "offline" || t.error)
        ? ` <span class="warn" title="A machine is offline or reports an error">⚠</span>`
        : "";
      const filtered =
        view.machine === "all" ? undefined : findMachine(infos, view.machine);
      if (filtered) return `${esc(filtered.label)} only${warn}`;
      const connecting = all.find((t) => t.info.status === "connecting");
      if (connecting)
        return `${esc(connecting.info.label)} ${connecting.agents.size ? "reconnecting…" : "connecting…"}`;
      const offline = infos.filter((t) => t.status === "offline");
      const noun = infos.length === 1 ? "machine" : "machines";
      // The narrow window's short form leaves out which machines are offline,
      // and a very narrow window the noun too (overview.css).
      const machines = short
        ? `${infos.length}<span class="word"> ${noun}</span>`
        : `${infos.length} ${noun}`;
      if (!offline.length) return `${machines}${warn}`;
      if (short)
        return `${infos.length - offline.length} of ${machines}${warn}`;
      const which =
        offline.length === 1
          ? `${esc(offline[0]?.label)} offline`
          : `${offline.length} offline`;
      return `${infos.length - offline.length} of ${machines} <span class="dim">${which}</span>`;
    }

    /** The state that the mode line and the chip line show, from the last render. */
    interface Shown {
      counts: Record<Status, number>;
      unread: number;
      /** How many of the listed agents have a wait. */
      waiting: number;
      /** The newest summary of the listed agents, or null. */
      newest: number | null;
      running: number;
      queued: number;
    }
    let shownState: Shown = {
      counts: countStatuses([]),
      unread: 0,
      waiting: 0,
      newest: null,
      running: 0,
      queued: 0,
    };

    /** A segment that opens a menu, with `data-ctl` naming it across renders. */
    function menuSegment(ctl: string, content: string, title: string): string {
      return `<button type="button" class="segment" data-ctl="${ctl}" aria-haspopup="menu" aria-expanded="false" title="${esc(title)}">${content} <span class="drop">▾</span></button>`;
    }

    /** The mode line's segment of the routines: what waits for Robert and what is new. It opens the Routines page. */
    function routinesSegment(): string {
      if (!store.routines.routines.length) return "";
      const c = routineCounts(store.routines);
      const parts = [
        c.waits
          ? `<span class="asks">${c.waits} ${c.waits === 1 ? "waits" : "wait"}</span>`
          : "",
        c.new ? `${UNREAD_DOT}${c.new} new` : "",
      ].filter(Boolean);
      return `<button type="button" class="segment routines-segment" data-ctl="routines" title="Open the routines: their Ledger and log book">routines${parts.length ? ` ${parts.join(" · ")}` : ""}</button>`;
    }

    /**
     * The mode line. On the left, what wants attention: ama's menu, a count per
     * status, which turns the status on or off in the filter, and the unread
     * agents. On the right, the summaries and the machines: Refresh all and its
     * options, the machine segment, and the connection. A narrow window shows
     * the counts' numbers only, hides the counts of zero where room is short,
     * and folds Refresh all, its options, and the machines into one segment,
     * "summaries", whose menu holds both menus (overview.css).
     */
    function modeLineHtml(): string {
      const { counts, unread, waiting, newest, running, queued } = shownState;
      // Not summarized and Silenced show only while an agent has them; the
      // show chip's menu toggles them always.
      const statuses = ALL_STATUSES.filter(
        (s) => (s !== "unsummarized" && s !== "silenced") || counts[s],
      ).map((s) => {
        const on = view.statuses.includes(s);
        const key = keyOf(`chip-${s}`);
        return `<button type="button" class="segment count${counts[s] ? "" : " zero"}" data-ctl="status-${s}" data-status="${s}" aria-pressed="${on}" title="${STATUS[s].label} on or off${key ? ` (${key})` : ""}. Ctrl-click: only this status, or all again.">${statusCount(s, counts[s], on)}</button>`;
      });
      const unreadKey = keyOf("unread-only");
      const waitsKey = keyOf("waits-only");
      const waitsToggle =
        waiting || view.waitsOnly
          ? `<button type="button" class="segment toggle" data-ctl="waits" aria-pressed="${view.waitsOnly}" title="Show only the agents with a wait${waitsKey ? ` (${waitsKey})` : ""}">${CLOCK}${waiting}<span class="wide-only"> waiting</span></button>`
          : "";
      const busy =
        running || queued ? `summarizing ${running}, ${queued} queued` : "";
      const auto = store.settings.autoSummaries ? "✓" : "off";
      const summaries =
        busy ||
        `auto ${auto}${newest === null ? "" : ` <span class="dim">${age(newest, Date.now())}</span>`}`;
      // A narrow window's one segment for the summaries and the machines: a
      // very narrow window drops its words (overview.css).
      const both =
        busy ||
        `<span class="word">auto </span>${auto}${newest === null ? "" : ` <span class="dim">${shortAge(newest, Date.now())}</span>`}`;
      const refreshKey = keyOf("refresh-all");
      const connection = store.down
        ? `<span class="segment down" role="status">reconnecting…</span>`
        : `<span class="segment" role="status">${targets.size ? "live" : "connecting…"}</span>`;
      const issues = store.statusIssues;
      const healthBadge =
        issues.length > 0
          ? (() => {
              const sev = issues.some((i) => i.severity === "error")
                ? "error"
                : "warn";
              const tip = issues.map((i) => i.title).join("\n");
              return `<a href="/status" class="segment health-badge sev-${sev}" data-ctl="status-health" title="${esc(tip)}"><span class="health-dot" aria-hidden="true"></span>${issues.length} ${issues.length === 1 ? "issue" : "issues"}</a>`;
            })()
          : "";
      const markedSegment = marked.size
        ? `<button type="button" class="segment marked-segment" data-ctl="marked" aria-haspopup="menu" aria-expanded="false" title="Actions on ${marked.size} marked ${marked.size === 1 ? "agent" : "agents"} (C-g or U to clear)"><span class="mark-check" aria-hidden="true">✓</span>${marked.size} marked <span class="drop">▾</span></button>`
        : "";
      return `<span class="zone">${menuSegment("app", `<span class="title">ama</span>`, "The connection, the theme, compact rows, the other pages, and the keys")}${healthBadge}${markedSegment}${statuses.join("")}<button type="button" class="segment toggle" data-ctl="unread" aria-pressed="${view.unreadOnly}" title="Show only the unread agents${unreadKey ? ` (${unreadKey})` : ""}">${unread ? UNREAD_DOT : ""}${unread} unread</button>${waitsToggle}${routinesSegment()}</span><span class="spacer"></span><span class="zone quiet"><button type="button" class="segment" data-ctl="refresh-all" title="Ask for new summaries of the agents that the filters show">Refresh all${refreshKey ? ` <kbd>${esc(refreshKey)}</kbd>` : ""}</button>${menuSegment("refresh-options", summaries, "Refresh also without new activity, auto summaries, and the summaries' age")}${menuSegment("machines", machineLabel(), "The machines, their state, and the machine filter")}${menuSegment("summaries", `<span>${both} · ${machineLabel(true)}</span>`, "Refresh all, the summaries' options, and the machines")}${connection}</span>`;
    }

    /**
     * The phone's thumb bar, which takes the mode line's place at the bottom
     * (style.css): the agents that need attention, which toggles that preset,
     * the filter words, the buffer menu, and the palette.
     */
    function thumbBarHtml(): string {
      const { counts } = shownState;
      const waiting = counts.blocked + counts.needs_you;
      const on = presetOf(view.statuses) === "you";
      const status = counts.blocked ? "blocked" : "needs_you";
      return `<button type="button" class="segment toggle" data-ctl="attention" aria-pressed="${on}" title="Show only the agents that need attention, or all again"><span class="square s-${status}${waiting ? "" : " off"}"></span>Needs attention ${waiting}</button><button type="button" class="segment" data-ctl="filters" aria-haspopup="menu" aria-expanded="false" title="The filter words">Filters</button><button type="button" class="segment" data-ctl="buffers" title="Switch to a buffer">Buffers</button><button type="button" class="segment" data-ctl="commands" title="The command palette">Commands</button>`;
    }

    /** The names of the sorts: short in the sort chip, long in its menu and the palette. */
    const SORT_NAMES: Record<Sort, [short: string, long: string]> = {
      "date-desc": ["newest", "Newest activity first"],
      "date-asc": ["oldest", "Oldest activity first"],
      "age-desc": ["oldest agent", "Oldest agent first"],
      "age-asc": ["newest agent", "Newest agent first"],
      status: ["status", "Status"],
      workspace: ["workspace", "Workspace"],
      "workspace-order": ["workspace order", "Workspace order"],
      "workspace-activity": [
        "workspace activity",
        "Workspace activity, then workspace order",
      ],
      cache: ["cache", "Cache expiring first"],
    };
    const GROUP_NAMES: Record<Group, string> = {
      workspace: "Workspace",
      swarm: "Swarm",
      status: "Status",
      machine: "Machine",
      none: "None",
    };
    /** The show presets, in the order of their keys 1 to 5. */
    const PRESET_NAMES: Record<Preset, string> = {
      all: "All",
      open: "Not done",
      turn: "Your turn",
      done: "Done",
      you: "Needs attention",
    };
    const THEMES = ["auto", "light", "dark"] as const;

    /** A chip of the chip line: a word with its value, a ▾ for its menu, and × to remove it. */
    function chipHtml(
      word: string,
      value: string,
      options: { menu?: string; remove?: string; title?: string },
    ): string {
      const text = `<span class="word">${word}:</span>${value}`;
      const main = options.menu
        ? `<button type="button" data-ctl="${options.menu}" aria-haspopup="menu" aria-expanded="false" title="${esc(options.title ?? "")}">${text} <span class="drop">▾</span></button>`
        : `<span class="value">${word === value ? value : text}</span>`;
      const remove = options.remove
        ? `<button type="button" class="remove" data-ctl="${options.remove}" aria-label="Remove ${esc(word)}" title="Remove this filter">×</button>`
        : "";
      return `<span class="filter-chip">${main}${remove}</span>`;
    }

    /** The chip line's chips: "+ filter", show, group, and sort, and each filter that is on. */
    function chipsHtml(): string {
      const infos = [...targets.values()].map((t) => t.info);
      const preset = presetOf(view.statuses);
      const shown = preset
        ? PRESET_NAMES[preset].toLowerCase()
        : view.statuses.map((s) => STATUS[s].label.toLowerCase()).join(", ") ||
          "nothing";
      const chips = [
        `<span class="filter-chip add"><button type="button" data-ctl="add-filter" aria-haspopup="menu" aria-expanded="false" title="Add a filter"><span>+<span class="wide-only"> filter</span></span></button></span>`,
        chipHtml("show", esc(shown), {
          menu: "show",
          title: "The presets, 1 to 5, and the statuses",
        }),
        chipHtml("group", GROUP_NAMES[view.group].toLowerCase(), {
          menu: "group",
          title: "Group by, and fold all",
        }),
        chipHtml("sort", esc(SORT_NAMES[view.sort][0]), {
          menu: "sort",
          title: "Sort by",
        }),
      ];
      if (view.machine !== "all" || added.has("machine")) {
        const machine = findMachine(infos, view.machine);
        chips.push(
          chipHtml("machine", esc(machine?.label ?? view.machine), {
            menu: "machine",
            remove: "remove-machine",
          }),
        );
      }
      if (view.workspace !== "all" || added.has("workspace")) {
        const found = findWorkspace(infos, view.workspace);
        const name = found
          ? `${found.target.label} · ${found.workspace.label}`
          : view.workspace;
        chips.push(
          chipHtml("workspace", esc(name), {
            menu: "workspace",
            remove: "remove-workspace",
          }),
        );
      }
      if (view.swarm !== "all") {
        const [machineName, leadId] = splitName(view.swarm) ?? [];
        const target = machineName
          ? [...targets.values()].find(
              (t) => t.info.id === machineName || t.info.label === machineName,
            )
          : undefined;
        const lead = leadId ? target?.agents.get(leadId) : undefined;
        const ws = lead
          ? target?.info.workspaces.find(
              (w) => w.id === lead.record.workspaceId,
            )
          : undefined;
        const swarmLabel = lead
          ? `${ws?.label ? `${ws.label} · ` : ""}${lead.record.name || lead.record.id}`
          : view.swarm;
        chips.push(
          chipHtml("swarm", esc(swarmLabel), {
            remove: "remove-swarm",
            title: `Focused on swarm ${view.swarm}`,
          }),
        );
      }
      if (view.labels.length || added.has("label")) {
        const terms = view.labels
          .map(readLabelTerm)
          .map(
            ({ label, excluded }) =>
              `${excluded ? "−" : ""}${label === NO_LABEL ? "no label" : label}`,
          );
        chips.push(
          chipHtml("label", esc(terms.join(", ") || "any"), {
            menu: "label",
            remove: "remove-label",
          }),
        );
      }
      if (view.hideStale) {
        const overridden = store.settings.staleDaysOverride !== null;
        chips.push(
          chipHtml(
            "stale",
            overridden
              ? esc(`hide > ${formatStaleInput(store.staleDays)}`)
              : "hide",
            {
              menu: "stale",
              remove: "remove-stale",
              title: overridden
                ? `Hiding agents idle over ${formatStaleAge(store.staleDays)} (overriding config's ${formatStaleAge(store.configStaleDays)})`
                : `Hiding agents idle over ${formatStaleAge(store.staleDays)}`,
            },
          ),
        );
      }
      if (view.unreadOnly)
        chips.push(chipHtml("unread", "unread", { remove: "remove-unread" }));
      if (view.cacheOnly)
        chips.push(chipHtml("cache", "warm", { remove: "remove-cache" }));
      if (view.checkOnly)
        chips.push(chipHtml("check", "Check on", { remove: "remove-check" }));
      if (view.waitsOnly)
        chips.push(chipHtml("waits", "waits", { remove: "remove-waits" }));
      if (store.settings.showSubAgents)
        chips.push(
          chipHtml("sub-agents", "sub-agents", { remove: "remove-sub-agents" }),
        );
      return chips.join("");
    }

    /** The page's commands at the end of the chip line, with their keys. */
    function toolsHtml(): string {
      const tool = (
        ctl: string,
        text: string,
        command: string,
        title: string,
      ) => {
        const key = keyOf(command);
        return `<button type="button" class="tool" data-ctl="${ctl}" title="${esc(title)}">${text}${key ? ` <kbd>${esc(key)}</kbd>` : ""}</button>`;
      };
      return [
        tool(
          "new-workspace",
          "New workspace",
          "new-workspace",
          "Start an agent in a new workspace, after the selected row's workspace",
        ),
        tool("commands", "Commands", "palette", "The command palette"),
        tool("keys", "Keys", "help", "All keys of this page"),
      ].join("");
    }

    /** The HTML that each element shows now, so that a render replaces only what changed. */
    const shownHtml = new Map<HTMLElement, string>();

    /**
     * Shows `html` in `element`, if it changed. The focus stays on the control
     * with the same data-ctl, so a live update does not take it away.
     */
    function setHtml(element: HTMLElement, html: string): void {
      if (shownHtml.get(element) === html) return;
      shownHtml.set(element, html);
      const focus = document.activeElement as HTMLElement | null;
      const ctl = element.contains(focus) ? focus?.dataset.ctl : undefined;
      element.innerHTML = html;
      if (ctl)
        element
          .querySelector<HTMLElement>(`[data-ctl="${CSS.escape(ctl)}"]`)
          ?.focus();
    }

    /**
     * Shows `text` in `element`, if it changed. A write replaces the text's
     * node, which would end Robert's selection in it at each live update.
     */
    function setText(element: HTMLElement, text: string): void {
      if (element.textContent !== text) element.textContent = text;
    }

    const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");

    interface RowPlace {
      /** The row's top on screen, including a running slide. */
      top: number;
      /** The row's layout top, without a running slide. */
      offset: number;
      /** The row's running slides and fades. */
      animations: Animation[];
    }

    /** Where each table row is and what animates it now, by its data-key. */
    function rowPlaces(): Map<string, RowPlace> {
      const places = new Map<string, RowPlace>();
      for (const tr of byId("rows").querySelectorAll<HTMLElement>(
        "tr[data-key]",
      ))
        places.set(tr.dataset.key ?? "", {
          top: tr.getBoundingClientRect().top,
          offset: tr.offsetTop,
          animations: tr.getAnimations(),
        });
      return places;
    }

    /** Whether `animation` fades opacity, rather than sliding a transform. */
    function fades(animation: Animation): boolean {
      const effect = animation.effect;
      return (
        effect instanceof KeyframeEffect &&
        effect.getKeyframes().some((frame) => frame.opacity !== undefined)
      );
    }

    /** Continues `animation` on `tr`, at the same point of its timing. */
    function continueAnimation(tr: HTMLElement, animation: Animation): void {
      const effect = animation.effect;
      if (!(effect instanceof KeyframeEffect)) return;
      const copy = tr.animate(effect.getKeyframes(), effect.getTiming());
      if (animation.startTime !== null) copy.startTime = animation.startTime;
      else if (animation.currentTime !== null)
        copy.currentTime = animation.currentTime;
    }

    /**
     * Slides each moved row from its old place to its new one, and fades new rows
     * in. A row whose layout place did not change keeps its running animations,
     * so a live update during a slide does not restart its easing. A fade goes on
     * wherever its row moves. Gone rows vanish at once.
     */
    function animateMoves(before: Map<string, RowPlace>): void {
      const after = rowPlaces();
      const plan = moves(
        new Map([...before].map(([key, place]) => [key, place.top])),
        new Map([...after].map(([key, place]) => [key, place.top])),
      );
      for (const tr of byId("rows").querySelectorAll<HTMLElement>(
        "tr[data-key]",
      )) {
        const key = tr.dataset.key ?? "";
        const old = before.get(key);
        const now = after.get(key);
        if (!now) continue;
        const stays = old !== undefined && old.offset === now.offset;
        if (old) {
          for (const animation of old.animations) {
            if (stays || fades(animation)) continueAnimation(tr, animation);
          }
        }
        const move = plan.get(key);
        if (move === undefined) continue;
        if (move === "new") {
          tr.animate([{ opacity: 0 }, { opacity: 1 }], {
            duration: 250,
            easing: "ease-out",
          });
        } else if (!stays) {
          tr.animate(
            [{ transform: `translateY(${move}px)` }, { transform: "none" }],
            { duration: 250, easing: "ease-out" },
          );
        }
      }
    }

    /**
     * Renders the page. Only live updates animate (see scheduleRender): Robert's
     * own changes to filters, grouping, or collapsed groups switch at once.
     */
    function render(animate = false): void {
      // A late timer or answer finds the buffer gone.
      if (signal.aborted) return;
      const state = storeState();
      const table = buildView(state, view, Date.now(), kept, runMark);
      // The table is rebuilt, so put the keyboard focus back on the same row button.
      const focused = byId("rows").contains(document.activeElement)
        ? (document.activeElement as HTMLElement).dataset
        : undefined;
      // The lines around the rows first, so that the page has its height when
      // updateSelection scrolls to the saved place, as on a mount.
      const ran = table.rows.flatMap((r) => r.agent.summary?.ranAt ?? []);
      shownState = {
        counts: countStatuses(table.rows),
        unread: countUnread(table.rows, {
          includeSilenced: view.statuses.includes("silenced"),
        }),
        waiting: table.rows.filter((r) => hasWaits(r.agent)).length,
        newest: ran.length ? Math.max(...ran) : null,
        running: table.rows.filter((r) => r.agent.progress === "running")
          .length,
        queued: table.rows.filter((r) => r.agent.progress === "queued").length,
      };
      const rows = byId("rows");
      // Build the rows first so visibleOpen is current and any marks hidden by
      // filters, search, or folding are pruned before the mode line counts them.
      const html = bodyHtml(table.groups, [...table.rows, ...table.kin]);
      for (const key of marked) {
        if (!visibleOpen.has(key)) marked.delete(key);
      }
      if (markAnchor && !visibleOpen.has(markAnchor)) markAnchor = null;
      setHtml(byId("mode-line"), modeLineHtml());
      setHtml(byId("chips"), chipsHtml());
      setHtml(byId("tools"), toolsHtml());
      setHtml(byId("thumb-bar"), thumbBarHtml());
      root.classList.toggle("compact", view.compact);
      showSavedMaxWidth(root, "overview");
      setHtml(byId("banners"), bannersHtml());
      setText(byId("notice"), noticeText);
      // Each view has its own search box, which shows the buffer's search
      // while Robert does not type into it.
      const search = byId<HTMLInputElement>("q");
      if (document.activeElement !== search) search.value = view.search;
      setText(
        byId("footer"),
        `Showing ${table.shown.length} of ${table.rows.length} agents.`,
      );
      // A render that changes no row leaves the rows and their running
      // animations alone, so a live update does not restart a slide.
      if (shownHtml.get(rows) !== html) {
        const before =
          animate && !reducedMotion.matches
            ? rowPlaces()
            : new Map<string, RowPlace>();
        shownHtml.set(rows, html);
        rows.innerHTML = html;
        if (before.size) animateMoves(before);
      }
      if (focused?.act && focused.id) {
        const selector = `[data-act="${CSS.escape(focused.act)}"][data-id="${CSS.escape(focused.id)}"]`;
        byId("rows").querySelector<HTMLElement>(selector)?.focus();
      }
      updateSelection();
      markFamily(selectedItem()?.key);
      shownGroups = table.groups;
      listedRows = table.rows;
      updatePanel();
      for (const th of root.querySelectorAll<HTMLElement>("th.sortable")) {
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
      // A menu follows its anchor's new element.
      showOpenMenu();
      save();
      openStarted(table.rows, table.groups);
      selectTargetWorkspace(state, table.rows, table.groups);
      selectCameFrom(table.rows, table.groups);
    }

    // The column names stick under the mode line and the chip line, whose
    // height changes as they wrap, and a row that the keys select scrolls into
    // view under both. Where the agents are cards, nothing sticks (style.css).
    const top = root.querySelector<HTMLElement>("header.top");
    const columnNames = root.querySelector<HTMLElement>("#agents thead");
    if (top && columnNames) {
      const sticks = new ResizeObserver(() => {
        const sticky = getComputedStyle(top).position === "sticky";
        root.style.setProperty("--top-height", `${top.offsetHeight}px`);
        root.style.scrollPaddingTop = sticky
          ? `${top.offsetHeight + columnNames.offsetHeight}px`
          : "";
      });
      sticks.observe(top);
      sticks.observe(columnNames);
      signal.addEventListener("abort", () => sticks.disconnect());
    }

    // The echo area sits above the thumb bar, which shows only on a phone (style.css).
    const thumbBar = byId("thumb-bar");
    const echoPlace = new ResizeObserver(() =>
      setEchoBottom(
        root,
        thumbBar.offsetHeight ? thumbBar.offsetHeight + 8 : null,
      ),
    );
    echoPlace.observe(thumbBar);
    signal.addEventListener("abort", () => {
      echoPlace.disconnect();
      setEchoBottom(root, null);
    });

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

    function byId<T extends HTMLElement = HTMLElement>(id: string): T {
      return root.querySelector(`#${id}`) as T;
    }

    // ---------------------------------------------------------------------------
    // Controls

    /** Shows the theme for the whole tab (store.ts), and the menu's check with it. */
    function pickTheme(theme: (typeof THEMES)[number]): void {
      setTheme(theme);
      update();
    }

    /** Sets a switch that the server owns. The page shows it once the server sends it back. */
    async function setSetting(
      name: "showSubAgents" | "autoSummaries",
      on: boolean,
    ): Promise<void> {
      try {
        await postJson("/api/settings", { [name]: on });
      } catch (err) {
        notice(`Could not change the setting: ${err}`);
      }
    }

    // ---------------------------------------------------------------------------
    // Menus. A segment, a chip, or a row's button with ▾ opens its menu
    // (menu.ts). menuFor names the open menu's anchor by its data-ctl, so that
    // each render shows the menu again under the anchor's new element, with the
    // items as they are now. The menus live outside the table, like the panel,
    // so a live update does not close them.

    interface PageMenu {
      items: () => MenuItem[];
      note?: () => string | undefined;
    }
    let menuFor: ({ ctl: string } & PageMenu) | null = null;

    /** Opens the menu of the control `ctl`, or closes it when it is open. */
    function openMenu(ctl: string, menu: PageMenu): void {
      if (menuFor?.ctl === ctl && menuOpen()) {
        closeMenu();
        return;
      }
      menuFor = { ctl, ...menu };
      showOpenMenu();
    }

    /** Shows the open menu under its anchor, or closes it when the anchor is gone. */
    function showOpenMenu(): void {
      const shown = menuFor;
      if (!shown) return;
      const anchor = root.querySelector<HTMLElement>(
        `[data-ctl="${CSS.escape(shown.ctl)}"]`,
      );
      if (!anchor) {
        closeMenu(false);
        return;
      }
      showMenu(anchor, shown.items(), {
        note: shown.note?.(),
        onClose: () => {
          if (menuFor === shown) menuFor = null;
        },
      });
    }

    /** ama's menu: the theme, compact rows, the other pages, and the keys, under the connection. */
    function appItems(): MenuItem[] {
      return [
        ...THEMES.map((theme) => ({
          label: `Theme: ${theme}`,
          checked: store.theme === theme,
          run: () => pickTheme(theme),
        })),
        {
          label: "Compact rows",
          key: keyOf("compact"),
          checked: view.compact,
          run: () => setView({ compact: !view.compact }),
        },
        {
          label: "Recently closed",
          key: keyOf("recently-closed"),
          run: () => go(root, "/closed"),
        },
        { label: "Stats", key: keyOf("stats"), run: () => go(root, "/stats") },
        { label: "Quota", key: keyOf("quota"), run: () => go(root, "/quota") },
        {
          label: "Search all sessions",
          key: keyOf("search-sessions"),
          run: () => go(root, "/search"),
        },
        { label: "Notes", key: keyOf("notes"), run: () => go(root, "/notes") },
        {
          label:
            store.statusIssues.length > 0
              ? `Status (${store.statusIssues.length})`
              : "Status",
          detail:
            store.statusIssues.length > 0
              ? store.statusIssues
                  .map((i) => i.title)
                  .slice(0, 2)
                  .join(" · ")
              : undefined,
          key: keyOf("status"),
          run: () => go(root, "/status"),
        },
        {
          label: "Global MCP servers…",
          key: keyOf("manage-global-mcp"),
          run: () => openGlobalMcpDialog({ signal }),
        },
        { label: "Keys", key: keyOf("help"), run: () => runCommand("help") },
      ];
    }

    /** Refresh all's options: also without new activity, the force switch, and Auto summaries. */
    function refreshItems(): MenuItem[] {
      const g = keyOf("refresh-all");
      const prefix = keyOf("prefix-argument");
      return [
        { label: "Refresh all", key: g, run: () => refreshShown() },
        {
          label: "Refresh all, also without new activity",
          key: g && prefix ? `${prefix} ${g}` : undefined,
          run: () => refreshShown(true),
        },
        {
          label: "Force every refresh",
          title:
            "Refresh all and r also summarize agents that did nothing since their last summary",
          checked: force,
          run: () => {
            force = !force;
            update();
          },
        },
        {
          label: "Auto summaries",
          title: "Summarize each agent by itself when it starts or ends a turn",
          checked: store.settings.autoSummaries,
          run: () => setSetting("autoSummaries", !store.settings.autoSummaries),
        },
      ];
    }

    /** The summaries' age, and their progress while they run. */
    function refreshNote(): string {
      const { newest, running, queued } = shownState;
      const ran =
        newest === null
          ? "No agent has a summary yet."
          : `The newest summary is from ${age(newest, Date.now())}.`;
      return running || queued
        ? `${ran} Summarizing ${running}, ${queued} queued.`
        : ran;
    }

    /** All machines, then each machine with its state and agents. A pick filters to it. */
    function machineItems(): MenuItem[] {
      const infos = [...targets.values()].map((t) => t.info);
      const filtered = findMachine(infos, view.machine);
      return [
        {
          label: "All machines",
          checked: view.machine === "all",
          run: () => setView({ machine: "all" }),
        },
        ...[...targets.values()].map(({ info, agents }) => ({
          label: info.label,
          detail: machineDetail(info, agents.size),
          checked: filtered?.id === info.id,
          run: () => setView({ machine: info.label }),
        })),
      ];
    }

    /** All workspaces, then each machine's workspaces. A pick filters to it. */
    function workspaceItems(): MenuItem[] {
      const infos = [...targets.values()].map((t) => t.info);
      const found = findWorkspace(infos, view.workspace);
      const items: MenuItem[] = [
        {
          label: "All workspaces",
          checked: view.workspace === "all",
          run: () => setView({ workspace: "all" }),
        },
      ];
      for (const t of infos) {
        for (const w of t.workspaces) {
          items.push({
            label: `${t.label} · ${w.label}`,
            checked: found?.target.id === t.id && found.workspace.id === w.id,
            run: () => setView({ workspace: `${t.label}:${w.id}` }),
          });
        }
      }
      // A filter can name a workspace that its machine has not listed yet. The
      // menu shows it, so the filter in effect is visible.
      if (view.workspace !== "all" && !found)
        items.push({
          label: `${view.workspace} (not listed)`,
          checked: true,
          run: () => {},
        });
      return items;
    }

    /** Every label of a listed agent with its count, and No label. A pick cycles it, and the menu stays. */
    function labelItems(): MenuItem[] {
      const { labels, none } = countLabels(listedRows, view.labels);
      const item = (label: string, text: string): MenuItem => {
        const choice = labelChoice(label);
        return {
          label: text,
          checked: choice === "exclude" ? "excluded" : choice === "include",
          keepOpen: true,
          run: () => setLabel(label, NEXT_CHOICE[choice]),
        };
      };
      return [
        ...labels.map(([label, n]) => item(label, `${label} · ${n}`)),
        item(NO_LABEL, `No label · ${none}`),
      ];
    }

    /** The presets with their keys, then each status, which turns on or off and keeps the menu open. */
    function showItems(): MenuItem[] {
      const preset = presetOf(view.statuses);
      return [
        ...(Object.keys(PRESET_NAMES) as Preset[]).map((name) => ({
          label: PRESET_NAMES[name],
          key: keyOf(`show-${name}`),
          checked: name === preset,
          run: () => showPreset(name),
        })),
        ...ALL_STATUSES.map((status) => ({
          label: STATUS[status].label,
          key: keyOf(`chip-${status}`),
          checked: view.statuses.includes(status),
          className: status === "silenced" ? undefined : `s-${status}`,
          keepOpen: true,
          run: () => toggleChip(status, false),
        })),
      ];
    }

    /** The groupings, then Collapse all or Expand all. */
    function groupItems(): MenuItem[] {
      const fold = foldState();
      return [
        ...GROUPS.map((group) => ({
          label: GROUP_NAMES[group],
          checked: view.group === group,
          run: () => setView({ group }),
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

    /** The sorts, then Keep branches together. */
    function sortItems(): MenuItem[] {
      return [
        ...SORTS.map((sort) => ({
          label: SORT_NAMES[sort][1],
          checked: view.sort === sort,
          run: () => setView({ sort }),
        })),
        {
          label: "Keep branches together",
          key: keyOf("keep-branches"),
          checked: view.keepBranches,
          run: () => setView({ keepBranches: !view.keepBranches }),
        },
      ];
    }

    function staleItems(): MenuItem[] {
      const items: MenuItem[] = [
        {
          label: `Set stale age… (currently ${formatStaleAge(store.staleDays)})`,
          key: keyOf("set-stale-age"),
          run: () => openStaleDialog(echo),
        },
      ];
      if (store.settings.staleDaysOverride !== null) {
        items.push({
          label: `Reset stale age to config (${formatStaleAge(store.configStaleDays)})`,
          key: keyOf("reset-stale-age"),
          run: () => void resetStaleAge(echo),
        });
      }
      return items;
    }

    const CACHE_FILTER_LABEL =
      "cache: only the idle agents whose prompt cache holds";
    const CHECK_FILTER_LABEL =
      "Check on · quiet turns and unfinished idle work";
    const WAITS_FILTER_LABEL = "waits: only the agents with a wait";

    function staleFilterLabel(): string {
      const overridden = store.settings.staleDaysOverride !== null;
      return `stale: hide the agents idle over ${formatStaleAge(store.staleDays)}${overridden ? " (overridden)" : ""}`;
    }

    /**
     * "+ filter": the filter words that the chip line lacks. A word with values
     * adds its chip and opens its menu; a switch turns on. "status" opens the
     * show chip's menu, which holds the statuses.
     */
    function addFilterItems(): MenuItem[] {
      const items: MenuItem[] = [
        { label: "status", title: "The statuses", run: () => openChip("show") },
      ];
      const word = (name: "machine" | "workspace" | "label", on: boolean) => {
        if (!on && !added.has(name))
          items.push({
            label: name,
            run: () => {
              added.add(name);
              render();
              openChip(name);
            },
          });
      };
      word("machine", view.machine !== "all");
      word("workspace", view.workspace !== "all");
      word("label", view.labels.length > 0);
      if (!view.hideStale)
        items.push({
          label: staleFilterLabel(),
          key: keyOf("hide-stale"),
          run: () => setView({ hideStale: true }),
        });
      if (!view.unreadOnly)
        items.push({
          label: "unread: only the unread agents",
          key: keyOf("unread-only"),
          run: () => setView({ unreadOnly: true }),
        });
      if (!view.cacheOnly)
        items.push({
          label: CACHE_FILTER_LABEL,
          key: keyOf("cache-only"),
          run: () => setView({ cacheOnly: true }),
        });
      if (!view.waitsOnly)
        items.push({
          label: WAITS_FILTER_LABEL,
          key: keyOf("waits-only"),
          run: () => setView({ waitsOnly: true }),
        });
      if (!view.checkOnly)
        items.push({
          label: CHECK_FILTER_LABEL,
          run: () => setView({ checkOnly: true }),
        });
      if (!store.settings.showSubAgents)
        items.push({
          label: "sub-agents: show them",
          run: () => setSetting("showSubAgents", true),
        });
      return items;
    }

    /**
     * The phone's Filters: every filter word. A word with values opens its
     * chip's menu, adding the chip first, as "+ filter" does; a switch turns on
     * or off.
     */
    function filterItems(): MenuItem[] {
      const open = (word: string, run?: () => void) => ({
        label: word,
        run: () => {
          run?.();
          openChip(word);
        },
      });
      const add = (word: "machine" | "workspace" | "label") =>
        open(word, () => {
          added.add(word);
          render();
        });
      return [
        open("show"),
        open("group"),
        open("sort"),
        add("machine"),
        add("workspace"),
        add("label"),
        {
          label: staleFilterLabel(),
          key: keyOf("hide-stale"),
          checked: view.hideStale,
          run: () => setView({ hideStale: !view.hideStale }),
        },
        {
          label: "unread: only the unread agents",
          key: keyOf("unread-only"),
          checked: view.unreadOnly,
          run: () => setView({ unreadOnly: !view.unreadOnly }),
        },
        {
          label: CACHE_FILTER_LABEL,
          key: keyOf("cache-only"),
          checked: view.cacheOnly,
          run: () => setView({ cacheOnly: !view.cacheOnly }),
        },
        {
          label: WAITS_FILTER_LABEL,
          key: keyOf("waits-only"),
          checked: view.waitsOnly,
          run: () => setView({ waitsOnly: !view.waitsOnly }),
        },
        {
          label: CHECK_FILTER_LABEL,
          checked: view.checkOnly,
          run: () => setView({ checkOnly: !view.checkOnly }),
        },
        {
          label: "sub-agents: show them",
          checked: store.settings.showSubAgents,
          run: () => setSetting("showSubAgents", !store.settings.showSubAgents),
        },
      ];
    }

    /** The menus of the mode line, the chip line, and the thumb bar, by their anchors' data-ctl. */
    const MENUS: Record<string, PageMenu> = {
      app: { items: appItems, note: connectionNote },
      "refresh-options": { items: refreshItems, note: refreshNote },
      machines: { items: machineItems },
      // A narrow window's one segment for the summaries and the machines.
      summaries: {
        items: () => [...refreshItems(), ...machineItems()],
        note: refreshNote,
      },
      machine: { items: machineItems },
      workspace: { items: workspaceItems },
      label: {
        items: labelItems,
        note: () =>
          "A click: only the agents with the label, then all but those, then all again.",
      },
      show: { items: showItems },
      group: { items: groupItems },
      sort: { items: sortItems },
      stale: { items: staleItems },
      "add-filter": { items: addFilterItems },
      filters: { items: filterItems },
      marked: { items: markedActionItems },
    };

    function openChip(ctl: string): void {
      const menu = MENUS[ctl];
      if (menu) openMenu(ctl, menu);
    }

    /** What the mode line's and the chip line's controls without a menu do, by their data-ctl. */
    const CONTROLS: Record<string, () => void> = {
      unread: () => setView({ unreadOnly: !view.unreadOnly }),
      waits: () => setView({ waitsOnly: !view.waitsOnly }),
      check: () => setView({ checkOnly: !view.checkOnly }),
      routines: () => go(root, "/routines"),
      "refresh-all": () => refreshShown(),
      "remove-machine": () => {
        added.delete("machine");
        setView({ machine: "all" });
      },
      "remove-workspace": () => {
        added.delete("workspace");
        setView({ workspace: "all" });
      },
      "remove-swarm": () => setView({ swarm: "all" }),
      "remove-label": () => {
        added.delete("label");
        setView({ labels: [] });
      },
      "remove-stale": () => setView({ hideStale: false }),
      "remove-unread": () => setView({ unreadOnly: false }),
      "remove-cache": () => setView({ cacheOnly: false }),
      "remove-waits": () => setView({ waitsOnly: false }),
      "remove-check": () => setView({ checkOnly: false }),
      "remove-sub-agents": () => setSetting("showSubAgents", false),
      "new-workspace": () => askNewWorkspace(),
      commands: () => runCommand("palette"),
      keys: () => runCommand("help"),
      attention: () =>
        showPreset(presetOf(view.statuses) === "you" ? "all" : "you"),
      buffers: () => runCommand("switch-to-buffer"),
    };

    for (const bar of [byId("top"), byId("thumb-bar")])
      bar.addEventListener(
        "click",
        (e) => {
          const control = (e.target as Element).closest<HTMLElement>(
            "[data-ctl]",
          );
          const ctl = control?.dataset.ctl;
          if (!ctl) return;
          const status = control.dataset.status as Status | undefined;
          // Cmd-click on macOS, where ctrl-click opens the context menu.
          if (status) toggleChip(status, e.ctrlKey || e.metaKey);
          else if (MENUS[ctl]) openChip(ctl);
          else CONTROLS[ctl]?.();
        },
        { signal },
      );

    /**
     * The words of the URL's query that the text field takes, such as
     * "machine:agent-1". The view module's parseFilters reads them, so the page,
     * the API, and the CLI share one vocabulary.
     */
    const FILTER_WORDS = {
      show: "statuses",
      status: "statuses",
      machine: "machine",
      workspace: "workspace",
      swarm: "swarm",
      stale: "hideStale",
      unread: "unreadOnly",
      cache: "cacheOnly",
      waits: "waitsOnly",
      check: "checkOnly",
      label: "labels",
      sort: "sort",
      group: "group",
    } as const satisfies Record<string, keyof Filters>;

    /**
     * Applies a typed filter word, such as "label:urgent", or says why not. A
     * label adds to the label filter; every other word replaces its filter.
     */
    function applyWord(name: keyof typeof FILTER_WORDS, value: string): string {
      const { filters, errors } = parseFilters(
        new URLSearchParams([[name, value]]),
      );
      const infos = [...targets.values()].map((t) => t.info);
      const problems = [...errors, ...unknownNames(filters, infos)];
      if (problems.length) return problems.join("; ");
      if (name === "label") {
        for (const { label, excluded } of filters.labels.map(readLabelTerm))
          setLabel(label, excluded ? "exclude" : "include");
        return "";
      }
      const field = FILTER_WORDS[name];
      setView({ [field]: filters[field] });
      return "";
    }

    /**
     * Takes the complete filter words out of the text field into the chips. A
     * word is complete once a space follows it, or at `end`, as when the field
     * loses the focus. The rest of the text is the search.
     */
    function takeWords(end: boolean): void {
      const field = byId<HTMLInputElement>("q");
      const words = field.value.split(" ");
      const kept = words.filter((word, i) => {
        const [, name, value] = /^([a-z]+):(.+)$/.exec(word) ?? [];
        if (!name || !value || !(name in FILTER_WORDS)) return true;
        if (i === words.length - 1 && !end) return true;
        const problem = applyWord(name as keyof typeof FILTER_WORDS, value);
        if (problem) echo(problem);
        return problem !== "";
      });
      const text = kept.join(" ");
      if (text !== field.value) field.value = text;
      setView({ search: text });
    }
    byId("q").addEventListener("input", () => takeWords(false), { signal });
    // RET leaves the field (keyboard.ts), so the last word completes then.
    byId("q").addEventListener("blur", () => takeWords(true), { signal });

    for (const th of root.querySelectorAll<HTMLElement>("th.sortable")) {
      th.addEventListener(
        "click",
        () => {
          const key = th.dataset.sort;
          setView({
            sort:
              key === "date"
                ? view.sort === "date-desc"
                  ? "date-asc"
                  : "date-desc"
                : (key as Sort),
          });
        },
        { signal },
      );
    }

    // ---------------------------------------------------------------------------
    // Agent actions and the agent panel

    /** The agent the panel shows, or broadcast mode for marked agents. */
    let panel:
      | { kind: "agent"; machine: string; pane: string }
      | { kind: "broadcast" }
      | null = null;
    /** The panel's prompt form and answer view, shared with the conversation page. */
    const agentPanel = createAgentPanel({
      notice,
      root,
      height: savedPromptHeight(),
      completion: savedCompletion,
      resume: (machine, pane, program) =>
        openResume(notice, signal, machine, pane, program),
      signal,
    });
    byId("panel").append(agentPanel.node);
    /** The copy button that just copied, as "<data-act> <data-id>". Renders keep its "Copied" mark. */
    let copiedButton: string | null = null;
    let copiedTimer: ReturnType<typeof setTimeout> | undefined;
    signal.addEventListener("abort", () => clearTimeout(copiedTimer));

    function openPanel(machine: string, pane: string): void {
      panel = { kind: "agent", machine, pane };
      // The conversation page names the machine by its label, as in its URL.
      const label = targets.get(machine)?.info.label ?? machine;
      agentPanel.open({ machine: label, pane });
      // Not show(): a dialog's show() puts the focus on its first button,
      // which would make a window that is not active the active one at a
      // restore (frame.ts). The focus is agentPanel.focus()'s.
      byId<HTMLDialogElement>("panel").open = true;
      updatePanel();
      // A restore in a window that is not active takes no focus (frame.ts).
      if (inActiveWindow(root)) agentPanel.focus();
    }

    function openBroadcastPanel(): void {
      const rows = markedRows();
      if (!rows.length) {
        echo("No agents marked");
        return;
      }
      panel = { kind: "broadcast" };
      byId<HTMLDialogElement>("panel").open = true;
      updatePanel();
      if (inActiveWindow(root)) agentPanel.focus();
    }

    let restoring: Promise<void> | undefined;
    /** Settles once the view restored the last reload's snapshot, or found none (frame.ts, ViewHandle). */
    const restoredView = Promise.withResolvers<void>();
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
      // A reload for new code keeps the open panel (reload.ts).
      const last = saved as Saved | undefined;
      if (!last) return;
      if (last.panel) openPanel(last.panel.machine, last.panel.pane);
      await restoreDialog(root);
    }

    function closePanel(): void {
      panel = null;
      agentPanel.open(null);
      byId<HTMLDialogElement>("panel").close();
    }

    /** Shows the panel's agent (or broadcast targets) as they are now. Runs on every render. */
    function updatePanel(): void {
      if (!panel) return;
      if (panel.kind === "broadcast") {
        const rows = markedRows();
        if (!rows.length) {
          closePanel();
          return;
        }
        const names = rows.map((r) => r.agent.record.name || r.agent.record.id);
        const shownNames =
          names.length <= 6
            ? names.join(", ")
            : `${names.slice(0, 5).join(", ")} +${names.length - 5} more`;
        byId("panel-title").textContent =
          `Prompt ${rows.length} marked ${rows.length === 1 ? "agent" : "agents"}`;
        byId("panel-sub").textContent = shownNames;
        byId("panel-mcp").hidden = true;
        agentPanel.openBroadcast(
          rows.map((r) => ({
            machine: r.target.label,
            pane: r.agent.record.id,
            name: r.agent.record.name ?? undefined,
          })),
        );
        return;
      }
      const target = targets.get(panel.machine);
      const agent = agentOf(panel.machine, panel.pane);
      const workspace = target?.info.workspaces.find(
        (w) => w.id === agent?.record.workspaceId,
      );
      const name = agent?.record.name ? ` (${agent.record.name})` : "";
      byId("panel-title").textContent =
        `${workspace?.label ?? target?.info.label ?? ""} · ${panel.pane}${name}`;
      byId("panel-sub").innerHTML = agent
        ? `${badge(statusOf(agent))}${stateTag(agent)} ${esc(target?.info.label)}`
        : "This agent is gone.";
      agentPanel.update(
        agent?.record.status ?? null,
        agent?.question ?? null,
        agent?.record.harness,
        agent?.record.runner,
      );
      const mcp = byId("panel-mcp");
      const issues = agent ? issueBadge(issuesOf(agent)) : null;
      mcp.hidden = !agent || !managesMcp(agent.record.harness);
      mcp.className = `mcp-issues ${issues?.kind ?? ""}`;
      mcp.textContent = issues?.text ?? "MCP";
    }

    /** Opens the MCP servers of the agent in `pane`. */
    function openMcp(machine: string, pane: string): void {
      const agent = agentOf(machine, pane);
      if (!agent) return;
      if (!managesMcp(agent.record.harness)) {
        echo(
          `ama manages no MCP servers of ${agent.record.harness ?? "this agent"}`,
        );
        return;
      }
      openAgentMcpDialog({
        machine,
        agentId: pane,
        agentName: agent.record.name ?? pane,
        harness: agent.record.harness,
        onRestart: () => restartAgent(notice, signal, machine, agent),
        signal,
      });
    }

    byId("rows").addEventListener(
      "click",
      (e) => {
        const target = e.target as Element;
        const button = target.closest<HTMLElement>("button[data-act]");
        const { act: action, machine, pane, workspace } = button?.dataset ?? {};
        // Ctrl/Cmd-click toggles a row's mark; Shift-click marks a range of
        // visible open rows from the anchor/cursor to the clicked row.
        const agentTr = target.closest<HTMLElement>("tr.agent[data-key]");
        if (
          agentTr &&
          !button?.dataset.copy &&
          (e.ctrlKey || e.metaKey || e.shiftKey)
        ) {
          const key = agentTr.dataset.key ?? "";
          if (visibleOpen.has(key)) {
            e.preventDefault();
            if (e.shiftKey) {
              markRangeTo(key);
              window.getSelection()?.removeAllRanges();
            } else {
              toggleMarkKey(key);
            }
            select(key);
            return;
          }
        }
        if (action === "focus-swarm" && button?.dataset.swarm) {
          return focusSwarm(button.dataset.swarm);
        }
        const swarmFoldTr = target.closest<HTMLElement>("tr.swarm-fold");
        if (swarmFoldTr?.dataset.fold) {
          return toggleSwarmFold(swarmFoldTr.dataset.fold);
        }
        // A click anywhere on a group header, except on its buttons, collapses or expands the group.
        const group = target.closest<HTMLElement>("tr.group")?.dataset.group;
        if (group && (!button || action === "toggle")) {
          const shown = [
            ...byId("rows").querySelectorAll<HTMLElement>("tr.group"),
          ].map((tr) => tr.dataset.group ?? "");
          return setView({
            collapsed: toggleGroup(view.collapsed, group, shown, e.altKey),
          });
        }
        if (button?.dataset.copy !== undefined) {
          return copy(button.dataset.copy, button);
        }
        if (action === "unfold-agent" && button?.dataset.id)
          return foldAgent(button.dataset.id, false);
        if (!machine) return;
        if (action === "workspace-more" && workspace && group) {
          return openMenu(`workspace-more ${machine}/${workspace}`, {
            items: () => workspaceActionItems(machine, workspace, group),
          });
        }
        if (!pane) return;
        if (action === "status") return openStatusMenu(machine, pane);
        if (action === "more") {
          return openMenu(`more ${machine}/${pane}`, {
            items: () => actionItems(machine, pane),
          });
        }
        if (action === "restart") {
          const agent = agentOf(machine, pane);
          return agent && restartAgent(notice, signal, machine, agent);
        }
        if (action === "keep-warm") {
          const agent = agentOf(machine, pane);
          return agent && keepWarmAgent(notice, signal, machine, agent);
        }
        if (action === "policy") {
          const agent = agentOf(machine, pane);
          return agent && openPolicyDialog(notice, signal, machine, agent);
        }
        if (action === "mcp") return openMcp(machine, pane);
      },
      { signal },
    );

    /** Copies a value. A copy button (see copyButton) then says "Copied" for a second. */
    async function copy(
      value: string,
      button?: HTMLElement | null,
    ): Promise<void> {
      try {
        await copyToClipboard(value);
      } catch (err) {
        notice(`Could not copy ${value}: ${err}`);
        return;
      }
      if (signal.aborted) return;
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

    // ---------------------------------------------------------------------------
    // Setting a status by hand. A click on a row's status opens a menu of the
    // statuses that the AI gives, Silence, and Mark unread. The keys S y, S i,
    // S d, and S s set a status without the menu, also for a whole workspace.
    // A workspace heading's ⋯ menu holds its actions, including Silence. While
    // the agent works, the menu's last entry, and C-c C-k, stop its turn in the
    // agent panel. The row's ⋯ menu holds its actions.

    function openStatusMenu(machine: string, pane: string): void {
      openMenu(`status ${machine}/${pane}`, {
        items: () => statusItems(machine, pane),
        note: () =>
          "A status set by hand lasts until the next summary, and ends a silence.",
      });
    }

    function statusItems(machine: string, pane: string): MenuItem[] {
      const agent = agentOf(machine, pane);
      const url = agentUrl(machine, pane, "status");
      const items: MenuItem[] = MANUAL_STATUSES.map((status) => ({
        label: status === "silenced" ? "Silence" : STATUS[status].label,
        key: keyOf(`status-${status}`),
        className: status === "silenced" ? undefined : `s-${status}`,
        run: () => setStatus(url, status),
      }));
      items.push({
        label: "Mark unread",
        key: keyOf("mark-unread"),
        disabled: !agent || !canMarkUnread(agent),
        title: "Only an idle agent can be marked unread",
        run: () => markUnread(machine, pane),
      });
      if (agent?.record.status === "working")
        items.push({
          label: "Stop",
          key: keyOf("stop"),
          className: "s-blocked",
          title: "Stop the agent's turn",
          run: () => stopAgent(machine, pane),
        });
      return items;
    }

    /** A row's ⋯ menu: prompt or answer, set the status, silence, mark unread, and close. */
    function actionItems(machine: string, pane: string): MenuItem[] {
      const agent = agentOf(machine, pane);
      const label = targets.get(machine)?.info.label ?? machine;
      const key = `agent ${machine}/${pane}`;
      const at = placed.get(key);
      return [
        // The mouse's way to fold the rows under an agent.
        ...(at?.node.children.length
          ? [
              {
                label: at.folded ? "Unfold its branches" : "Fold its branches",
                key: keyOf("toggle-fold"),
                run: () => foldAgent(key),
              },
            ]
          : []),
        {
          label:
            agent?.record.status === "blocked"
              ? "Answer the question"
              : "Prompt the agent",
          key: keyOf("open"),
          run: () => openPanel(machine, pane),
        },
        { label: "Set the status…", run: () => openStatusMenu(machine, pane) },
        {
          label: "Silence",
          key: keyOf("status-silenced"),
          title: "Silence the agent until it does something",
          run: () => setStatus(agentUrl(machine, pane, "status"), "silenced"),
        },
        {
          label: "Mark unread",
          key: keyOf("mark-unread"),
          disabled: !agent || !canMarkUnread(agent),
          title: "Only an idle agent can be marked unread",
          run: () => markUnread(machine, pane),
        },
        {
          label:
            agent && isKeepingWarm(agent.record.runner.keepWarm, Date.now())
              ? `Keep cache warm (until ${byText(agent.record.runner.keepWarm.until, Date.now())})…`
              : "Keep cache warm…",
          key: keyOf("keep-warm"),
          run: () => agent && keepWarmAgent(notice, signal, machine, agent),
        },
        {
          label:
            agent && hasPolicy(agent.record.runner.policy)
              ? `Communication policy (${policySummaryLines(agent.record.runner.policy).length})…`
              : "Communication policy…",
          key: keyOf("policy"),
          run: () => agent && openPolicyDialog(notice, signal, machine, agent),
        },
        {
          label: "MCP servers…",
          key: keyOf("manage-mcp"),
          disabled: !managesMcp(agent?.record.harness),
          title: managesMcp(agent?.record.harness)
            ? undefined
            : "Only Claude Code, Codex, Pi, and Antigravity have MCP servers",
          run: () => openMcp(machine, pane),
        },
        {
          label: "Close",
          key: keyOf("close"),
          className: "s-blocked",
          run: () => askClose(notice, signal, machine, pane, "close", label),
        },
      ];
    }

    /** A workspace heading's ⋯ menu: start an agent in it, or silence its agents. */
    function workspaceActionItems(
      machine: string,
      workspace: string,
      group: string,
    ): MenuItem[] {
      const first =
        shownGroups.find((g) => g.key === group)?.rows[0] ??
        listedRows.find(
          (r) =>
            r.target.id === machine && r.agent.record.workspaceId === workspace,
        );
      return [
        {
          label: "Start an agent",
          key: keyOf("new-agent"),
          disabled: !first,
          title: "Start an agent in this workspace",
          run: () => {
            if (first) askNewAgent(first);
          },
        },
        {
          label: "Silence",
          key: keyOf("status-silenced"),
          title: "Silence this workspace's agents until they do something",
          run: () =>
            setStatus(workspaceStatusUrl(machine, workspace), "silenced"),
        },
      ];
    }

    /**
     * Stops an agent's turn in the agent panel, which shows how the stop goes
     * and takes the text from the program's prompt box.
     */
    function stopAgent(machine: string, pane: string): void {
      if (
        panel?.kind !== "agent" ||
        panel.machine !== machine ||
        panel.pane !== pane
      )
        openPanel(machine, pane);
      agentPanel.stop();
    }

    function steerQueuedAgent(machine: string, pane: string): void {
      if (
        panel?.kind !== "agent" ||
        panel.machine !== machine ||
        panel.pane !== pane
      )
        openPanel(machine, pane);
      agentPanel.steerQueued();
    }

    /** Marks an idle agent unread. */
    async function markUnread(machine: string, pane: string): Promise<void> {
      const error = await act(machine, pane, "unread");
      if (signal.aborted) return;
      if (error) notice(`Marking unread failed: ${error}`);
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
      if (signal.aborted) return;
      if (error) notice(`Setting the status failed: ${error}`);
      else echo(`Status set to ${STATUS[status].label}`);
    }

    /** Ends every silence, on every machine. The palette offers it while an agent is silenced. */
    async function unsilenceAll(): Promise<void> {
      const error = await post("/api/unsilence", {});
      if (signal.aborted) return;
      if (error) notice(`Unsilencing failed: ${error}`);
      else echo("Unsilenced all agents");
    }

    // ---------------------------------------------------------------------------
    // Starting an agent: in a workspace (a workspace heading's +
    // agent button, or a on its rows), or in a new workspace (the chip line's New
    // workspace button, or A). The dialog asks for the agent's name and its
    // profile, and for a new workspace its name and folder. It also asks for
    // labels: a new workspace gets them, and in a workspace the agent. The server
    // starts the agent with that profile of config.yaml (start.ts), and the
    // page opens the agent's conversation once its row shows.

    const startDialog = byId<HTMLDialogElement>("start-dialog");
    const machineField = byId<HTMLSelectElement>("start-machine");
    const workspacePickField = byId<HTMLSelectElement>("start-workspace-pick");
    const workspaceField = byId<HTMLInputElement>("start-workspace");
    const tabField = byId<HTMLInputElement>("start-tab");
    const folderField = byId<HTMLInputElement>("start-folder");
    const folderList = completeFolders(folderField);
    const labelsField = byId<HTMLInputElement>("start-labels");
    const startPolicyDetails = byId<HTMLDetailsElement>("start-policy-details");
    const startPolicySummary = byId("start-policy-summary");
    const syncStartPolicySummary = (): void => {
      const parsed = startPolicyFields.read();
      if ("error" in parsed) {
        startPolicySummary.textContent = "(invalid)";
        return;
      }
      const lines = policySummaryLines(parsed.policy);
      startPolicySummary.textContent =
        lines.length > 0
          ? `(${lines.length} ${lines.length === 1 ? "rule" : "rules"})`
          : "";
    };
    const startPolicyFields = bindPolicyFields(startDialog, "start-policy", {
      signal,
      onChange: syncStartPolicySummary,
    });

    /** The label names typed in the Start dialog, with spaces or commas between them. */
    function typedLabels(): string[] {
      const names = labelsField.value.toLowerCase().split(/[\s,]+/);
      return [...new Set(names.filter(Boolean))];
    }

    // A name that is no label keeps the form from starting an agent, and the
    // browser shows why at the field.
    labelsField.addEventListener(
      "input",
      () => {
        const error = typedLabels()
          .map(labelError)
          .find((e) => e !== null);
        labelsField.setCustomValidity(error ?? "");
      },
      { signal },
    );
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
        (a, b) =>
          Number(b.name === defaultAgent) - Number(a.name === defaultAgent),
      );
      byId("start-profiles").innerHTML = buttons.map((b) => b.html).join("");
    }

    /** The data-key of the agent that the last start began, until its conversation opens, for a minute at most. */
    let started: { key: string; until: number } | null = null;
    /**
     * Where the open Start dialog starts its agent: in an existing workspace
     * (`workspace` set), or in a new workspace after `after` (`workspace`
     * null). A new workspace's ID comes with the dialog, and the agent's ID
     * with its first send, from the tab's name, so a start that is sent twice
     * starts one agent.
     */
    interface StartState {
      mode: "new" | "agent";
      machine: string;
      workspace: string | null;
      after: string | null;
      id?: string;
      workspaceId: string;
      initialRow?: Row;
      folderEdited: boolean;
    }
    let starting: StartState | null = null;

    function machineOptionLabel(info: TargetInfo): string {
      if (info.status === "offline") return `${info.label} (offline)`;
      if (info.status === "connecting") return `${info.label} (connecting…)`;
      return info.label;
    }

    function populateStartMachines(selected: string): void {
      const options = [...targets.values()].map(({ info }) => {
        const option = document.createElement("option");
        option.value = info.id;
        option.textContent = machineOptionLabel(info);
        return option;
      });
      machineField.replaceChildren(...options);
      machineField.value = selected;
      byId("start-machine-field").hidden = targets.size <= 1;
    }

    function populateStartWorkspaces(
      machine: string,
      selected: string | null,
    ): void {
      const workspaces = targets.get(machine)?.info.workspaces ?? [];
      const options = workspaces.map((w) => {
        const option = document.createElement("option");
        option.value = w.id;
        option.textContent = w.label;
        return option;
      });
      const create = document.createElement("option");
      create.value = "";
      create.textContent = "New workspace…";
      options.push(create);
      workspacePickField.replaceChildren(...options);
      workspacePickField.value = selected ?? "";
    }

    function defaultFolderFor(
      machine: string,
      workspace: string | null,
      initialRow?: Row,
    ): string {
      if (
        initialRow &&
        initialRow.target.id === machine &&
        (workspace === null ||
          initialRow.agent.record.workspaceId === workspace)
      ) {
        return initialRow.agent.record.cwd ?? "~";
      }
      if (workspace !== null) {
        const agents = targets.get(machine)?.agents.values();
        if (agents) {
          for (const agent of agents) {
            if (agent.record.workspaceId === workspace && agent.record.cwd) {
              return agent.record.cwd;
            }
          }
        }
      }
      return "~";
    }

    /** Updates the dialog's title, subtitle, and visible fields for `starting`. */
    function syncStartDialog(): void {
      if (!starting) return;
      const target = targets.get(starting.machine)?.info;
      const machineLabel = target?.label ?? starting.machine;
      const isNew = starting.workspace === null;
      byId("start-title").textContent = isNew
        ? "Start an agent in a new workspace"
        : "Start an agent in this workspace";
      if (isNew) {
        byId("start-where").textContent =
          starting.after &&
          starting.initialRow &&
          starting.machine === starting.initialRow.target.id
            ? `On ${machineLabel}, after workspace "${starting.initialRow.workspaceLabel}".`
            : `On ${machineLabel}, at the end.`;
      } else {
        const ws = target?.workspaces.find((w) => w.id === starting?.workspace);
        const wsLabel =
          ws?.label ??
          (starting.initialRow?.agent.record.workspaceId === starting.workspace
            ? starting.initialRow.workspaceLabel
            : starting.workspace);
        byId("start-where").textContent =
          `In workspace "${wsLabel}" on ${machineLabel}.`;
      }
      byId("start-workspace-field").hidden = !isNew;
      byId("start-labels-of").textContent = isNew
        ? "of the workspace"
        : "of the agent";
    }

    folderField.addEventListener(
      "input",
      () => {
        if (starting) starting.folderEdited = true;
      },
      { signal },
    );

    machineField.addEventListener(
      "change",
      () => {
        const machine = machineField.value;
        if (!starting || !machine || machine === starting.machine) return;
        starting.machine = machine;
        const workspaces = targets.get(machine)?.info.workspaces ?? [];
        if (starting.mode === "new") {
          starting.workspace = null;
          starting.after =
            machine === starting.initialRow?.target.id
              ? starting.initialRow.agent.record.workspaceId
              : null;
        } else {
          const sameAsInitial =
            machine === starting.initialRow?.target.id &&
            workspaces.some(
              (w) => w.id === starting?.initialRow?.agent.record.workspaceId,
            );
          starting.workspace = sameAsInitial
            ? (starting.initialRow?.agent.record.workspaceId ?? null)
            : (workspaces[0]?.id ?? null);
          starting.after = null;
          populateStartWorkspaces(machine, starting.workspace);
        }
        if (!starting.folderEdited) {
          folderField.value = defaultFolderFor(
            machine,
            starting.workspace,
            starting.initialRow,
          );
        }
        syncStartDialog();
        folderList.load(machine);
      },
      { signal },
    );

    workspacePickField.addEventListener(
      "change",
      () => {
        if (!starting) return;
        const picked = workspacePickField.value || null;
        starting.workspace = picked;
        starting.after =
          picked === null && starting.machine === starting.initialRow?.target.id
            ? starting.initialRow.agent.record.workspaceId
            : null;
        if (!starting.folderEdited) {
          folderField.value = defaultFolderFor(
            starting.machine,
            picked,
            starting.initialRow,
          );
        }
        syncStartDialog();
      },
      { signal },
    );

    startDialog.addEventListener("close", () => folderList.abort(), { signal });

    /**
     * Opens the Start dialog with empty names, no labels, and the given folder.
     * For a new workspace, it asks for the workspace's name too. The first
     * name field has the focus: the workspace's name, or else the agent's, so
     * typing and RET work as before while S-TAB reaches Machine and Workspace.
     */
    function askStart(
      start: Omit<StartState, "workspaceId" | "folderEdited">,
      folder: string,
    ): void {
      starting = { ...start, workspaceId: randomId(), folderEdited: false };
      populateStartMachines(start.machine);
      const showWorkspacePick =
        start.mode === "agent" && (targets.size > 1 || !start.initialRow);
      byId("start-workspace-pick-field").hidden = !showWorkspacePick;
      if (start.mode === "agent") {
        populateStartWorkspaces(start.machine, start.workspace);
      }
      syncStartDialog();
      workspaceField.value = "";
      tabField.value = "";
      folderField.value = folder;
      folderList.load(start.machine);
      labelsField.value = "";
      labelsField.setCustomValidity("");
      startPolicyFields.reset();
      startPolicyDetails.open = false;
      syncStartPolicySummary();
      startDialog.showModal();
      (start.workspace === null ? workspaceField : tabField).focus();
    }

    /** The new agent goes in the row's workspace, and starts in its agent's folder. */
    function askNewAgent(row?: Row, fallbackMachine?: TargetInfo): void {
      const machine = row?.target ?? fallbackMachine;
      if (!machine) return;
      const workspace =
        row?.agent.record.workspaceId ??
        targets.get(machine.id)?.info.workspaces[0]?.id ??
        null;
      askStart(
        {
          mode: "agent",
          machine: machine.id,
          workspace,
          after: null,
          initialRow: row,
        },
        defaultFolderFor(machine.id, workspace, row),
      );
    }

    /**
     * Where a new workspace goes: on the selected row's machine, after its
     * workspace, or without such a row on the filtered machine or this
     * machine, at the end. Undefined before the state has arrived, which
     * always names this machine.
     */
    function newWorkspacePlace() {
      const row = selectedAgent() ?? selectedWorkspaceHeader();
      const filtered =
        view.machine !== "all"
          ? findMachine(
              [...targets.values()].map((t) => t.info),
              view.machine,
            )
          : undefined;
      const machine =
        row?.target ??
        filtered ??
        targets.get("local")?.info ??
        targets.values().next().value?.info;
      if (!machine) echo("The dashboard has no state yet");
      return machine && { row, machine };
    }

    /** The new workspace starts in the selected row's folder, or in the home folder. */
    function askNewWorkspace(): void {
      const place = newWorkspacePlace();
      if (!place) return;
      const { row, machine } = place;
      askStart(
        {
          mode: "new",
          machine: machine.id,
          workspace: null,
          after: row?.agent.record.workspaceId ?? null,
          initialRow: row,
        },
        row?.agent.record.cwd ?? "~",
      );
    }

    // An agent's button submits the form, and so does RET in a text field, with
    // the first agent, config.yaml's default-agent. The submit comes at once.
    // The dialog's close event comes later, possibly after a quick key opened
    // the dialog again.
    startDialog.querySelector("form")?.addEventListener(
      "submit",
      async (e) => {
        const agent = (e.submitter as HTMLButtonElement | null)?.value;
        const start = starting;
        if (!start || !agent || agent === "cancel") return;
        const parsedPolicy = startPolicyFields.read();
        if ("error" in parsedPolicy) {
          e.preventDefault();
          startPolicyDetails.open = true;
          startPolicyFields.setError(parsedPolicy.error);
          return;
        }
        start.id ??= agentId(tabField.value);
        const machine = encodeURIComponent(start.machine);
        const folder = folderField.value.trim();
        const labels = typedLabels();
        const policyField = parsedPolicy.policy
          ? { policy: parsedPolicy.policy }
          : {};
        const [url, body] =
          start.workspace !== null
            ? [
                `/api/workspaces/${machine}/${encodeURIComponent(start.workspace)}/agents`,
                {
                  profile: agent,
                  id: start.id,
                  folder,
                  name: tabField.value,
                  labels,
                  ...policyField,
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
                  name: tabField.value,
                  labels,
                  ...policyField,
                },
              ];
        const send = async (allowEnvrc = false): Promise<void> => {
          echo(
            allowEnvrc
              ? `Allowing .envrc and starting ${agent}…`
              : `Starting ${agent}…`,
          );
          try {
            const { agentId: pane } = await postJson<{ agentId: string }>(
              url,
              allowEnvrc ? { ...body, allowEnvrc: true } : body,
            );
            if (signal.aborted) return;
            openWhenListed(start.machine, pane);
            echo(
              `Started ${agent}. Its conversation opens once its row shows.`,
            );
          } catch (err) {
            const envrc = !allowEnvrc && !signal.aborted ? envrcOf(err) : null;
            if (envrc) {
              echo("");
              if (await askAllowEnvrc(envrc, "start", signal))
                return send(true);
              return;
            }
            notice(`Starting ${agent} failed: ${(err as Error).message}`);
          }
        };
        await send();
      },
      { signal },
    );

    /** Opens the conversation of the agent that a start began, once its row shows, for a minute at most. */
    function openWhenListed(machine: string, pane: string): void {
      started = { key: `agent ${machine}/${pane}`, until: Date.now() + 60_000 };
      // The row may have come before the answer.
      scheduleRender();
    }

    /**
     * Asks for the ID of a session, such as one that a terminal's Claude,
     * Codex, Pi, or Antigravity started, and continues it in a new agent, in a
     * new workspace as "Start an agent in a new workspace" places it. The
     * server finds the profile and the folder (src/server/start.ts).
     */
    function askSession(): void {
      const place = newWorkspacePlace();
      if (!place) return;
      const { row, machine } = place;
      const ordered = [
        machine,
        ...[...targets.values()]
          .map((t) => t.info)
          .filter((info) => info.id !== machine.id),
      ];
      openPalette(
        [],
        "The ID of a Claude, Codex, Pi, or Antigravity session, or a Pi session file",
        {
          forTyped: (typed) => {
            const session = typed.trim();
            if (!session) return undefined;
            return ordered.map((m) => ({
              label: `Resume ${session} on ${m.label}`,
              aside: m.status === "online" ? undefined : m.status,
              run: () =>
                void resumeSession(
                  m.id,
                  session,
                  m.id === row?.target.id
                    ? (row.agent.record.workspaceId ?? null)
                    : null,
                ),
            }));
          },
          signal,
        },
      );
    }

    async function resumeSession(
      machine: string,
      session: string,
      after: string | null,
    ): Promise<void> {
      const body = {
        session,
        id: agentId(""),
        workspaceId: randomId(),
        after,
      };
      const url = `/api/workspaces/${encodeURIComponent(machine)}`;
      const send = async (allowEnvrc = false): Promise<void> => {
        echo(
          allowEnvrc
            ? `Allowing .envrc and resuming ${session}…`
            : `Resuming ${session}…`,
        );
        try {
          const { agentId: pane } = await postJson<{ agentId: string }>(
            url,
            allowEnvrc ? { ...body, allowEnvrc: true } : body,
          );
          if (signal.aborted) return;
          openWhenListed(machine, pane);
          echo(
            `Resumed ${session}. Its conversation opens once its row shows.`,
          );
        } catch (err) {
          const envrc = !allowEnvrc && !signal.aborted ? envrcOf(err) : null;
          if (envrc) {
            echo("");
            if (await askAllowEnvrc(envrc, "resume", signal)) return send(true);
            return;
          }
          notice(`Resuming ${session} failed: ${(err as Error).message}`);
        }
      };
      await send();
    }

    /**
     * After a render: once the watch shows the started agent, selects its row,
     * unfolds its group, and opens its conversation page. The overview saves
     * the selection when it goes, so Back returns to the row. Filters that hide
     * the row leave the selection alone. The hash tells the page that the
     * agent is new, so its prompt box takes the focus (conversation.ts).
     */
    function openStarted(rows: Row[], groups: RowGroup[]): void {
      if (!started) return;
      const { key, until } = started;
      const row = rows.find((r) => agentKey(r) === key);
      if (!row && Date.now() < until) return;
      started = null;
      if (!row) return;
      const group = groups.find((g) => g.rows.includes(row));
      if (group) selectRow(row, group);
      go(root, `${conversationUrl(row)}#started`);
    }

    /** Opens the group of `row` when it is collapsed, and selects the row, which scrolls into view. */
    function selectRow(row: Row, group: RowGroup): void {
      if (view.collapsed.includes(group.key))
        setView({ collapsed: view.collapsed.filter((g) => g !== group.key) });
      select(agentKey(row), true);
    }

    /**
     * The agent of the conversation that the window showed before it came to
     * the overview, as by q, C-x ←, or Back (ViewStart.from).
     */
    let cameFrom = from === undefined ? undefined : conversationAgent(from);
    /**
     * The agent of cameFrom, which shows though the filters hide it, such as
     * one that its page marked read under the filter "unread", until the
     * selection leaves its row (onSelect).
     */
    let kept = cameFrom;

    /**
     * After the first render with the state: selects the row of the agent in
     * cameFrom in place of the view's place, and opens its group. An agent
     * that the server does not list leaves the place.
     */
    function selectCameFrom(rows: Row[], groups: RowGroup[]): void {
      if (!cameFrom || !store.loaded) return;
      const { machine, id } = cameFrom;
      cameFrom = undefined;
      const row = rows.find(
        (r) =>
          r.agent.record.id === id &&
          (machine === r.target.id || machine === r.target.label),
      );
      const group = row && groups.find((g) => g.rows.includes(row));
      if (!row || !group) {
        kept = undefined;
        return;
      }
      // By the machine's ID, as agentKey names the row.
      kept = { machine: row.target.id, id };
      selectRow(row, group);
    }

    /** Hides the agent of kept again once another row is selected. */
    function onSelect(key: string | undefined): void {
      markFamily(key);
      if (!kept || cameFrom) return;
      if (key === `agent ${kept.machine}/${kept.id}`) return;
      kept = undefined;
      scheduleRender();
    }

    const hashParams = new URLSearchParams(address.hash.slice(1));
    const hashWorkspace = hashParams.get("workspace");
    const openWorkspace = hashParams.get("open") === "1";
    /**
     * The workspace to select on the overview, as "<machine>:<workspace ID>",
     * from the URL's hash: either from closing an agent on its conversation
     * page (leaveClosed in conversation.ts), or with `open` from resurrecting
     * a workspace on the Recently closed page (closed.ts).
     */
    let targetWorkspace: {
      name: string;
      open: boolean;
      until: number;
      relaxed: boolean;
    } | null = hashWorkspace
      ? {
          name: hashWorkspace,
          open: openWorkspace,
          // Wait briefly if SSE has not delivered a resurrected workspace yet.
          until: openWorkspace ? Date.now() + 10_000 : 0,
          relaxed: false,
        }
      : null;
    // A reload or a copied link would select the workspace again.
    if (address.hash) setAddress(root, address.pathname + address.search);

    /**
     * Selects the header of `targetWorkspace` and scrolls to it. With `open`
     * (after resurrecting a workspace), waits briefly for the resurrected
     * agents to arrive over SSE, switches to grouping by workspace, relaxes
     * filters that hide the workspace, and unfolds it if collapsed.
     */
    function selectTargetWorkspace(
      state: State,
      rows: Row[],
      groups: RowGroup[],
    ): void {
      if (!targetWorkspace || !state.targets.length) return;
      const found = findWorkspace(state.targets, targetWorkspace.name);
      const workspaceRows = found
        ? rows.filter(
            (r) =>
              r.target.id === found.target.id &&
              r.agent.record.workspaceId === found.workspace.id,
          )
        : [];
      if (!found || (targetWorkspace.open && !workspaceRows.length)) {
        if (Date.now() < targetWorkspace.until) return;
        targetWorkspace = null;
        return;
      }
      if (view.group !== "workspace") {
        if (!targetWorkspace.open) {
          targetWorkspace = null;
          return;
        }
        setView({ group: "workspace" });
        return;
      }
      const group = groups.find((g) =>
        g.rows.some(
          (r) =>
            r.target.id === found.target.id &&
            r.agent.record.workspaceId === found.workspace.id,
        ),
      );
      if (!group) {
        if (targetWorkspace.open && !targetWorkspace.relaxed) {
          targetWorkspace.relaxed = true;
          const patch: Partial<View> = {};
          if (
            view.machine !== "all" &&
            findMachine(state.targets, view.machine)?.id !== found.target.id
          )
            patch.machine = "all";
          const filteredWs =
            view.workspace === "all"
              ? undefined
              : findWorkspace(state.targets, view.workspace);
          if (
            view.workspace !== "all" &&
            (filteredWs?.target.id !== found.target.id ||
              filteredWs?.workspace.id !== found.workspace.id)
          )
            patch.workspace = "all";
          if (view.search) patch.search = "";
          if (view.unreadOnly && !workspaceRows.some((r) => isUnread(r.agent)))
            patch.unreadOnly = false;
          if (
            view.cacheOnly &&
            !workspaceRows.some((r) => cacheLeft(r.agent, Date.now()) !== null)
          )
            patch.cacheOnly = false;
          if (view.checkOnly && !workspaceRows.some((r) => r.advisory))
            patch.checkOnly = false;
          if (view.waitsOnly && !workspaceRows.some((r) => hasWaits(r.agent)))
            patch.waitsOnly = false;
          if (view.hideStale && workspaceRows.every((r) => r.stale))
            patch.hideStale = false;
          if (view.labels.length) patch.labels = [];
          if (
            !workspaceRows.some((r) =>
              rowStatuses(r).some((s) => view.statuses.includes(s)),
            )
          ) {
            const needed = new Set([
              ...view.statuses,
              ...workspaceRows.map((r) => r.status),
            ]);
            patch.statuses = ALL_STATUSES.filter((s) => needed.has(s));
          }
          if (Object.keys(patch).length) {
            setView(patch);
            return;
          }
        }
        targetWorkspace = null;
        return;
      }
      const needsUnfold =
        targetWorkspace.open && view.collapsed.includes(group.key);
      targetWorkspace = null;
      if (needsUnfold) {
        setView({
          collapsed: view.collapsed.filter((g) => g !== group.key),
        });
      }
      select(`group ${group.key}`, true);
    }

    /** Asks the server for summaries of the agents that the filters show. */
    const refreshShown = (forced = false) =>
      refresh({ scope: "all" }, forced, `?${filtersQuery(view)}`);

    /**
     * Asks the server for summaries. The SSE stream then shows their progress.
     * `forced` forces this request also while the force switch is off.
     */
    async function refresh(
      request: object,
      forced = false,
      query = "",
    ): Promise<void> {
      try {
        await postJson(`/api/refresh${query}`, {
          ...request,
          force: force || forced,
        });
      } catch (err) {
        notice(`Refresh failed: ${err}`);
      }
    }

    byId("panel-close").addEventListener("click", closePanel, { signal });
    byId("panel-mcp").addEventListener(
      "click",
      () => panel?.kind === "agent" && openMcp(panel.machine, panel.pane),
      { signal },
    );

    // ---------------------------------------------------------------------------
    // Keys. keys.ts holds the binding table OVERVIEW, keyboard.ts runs the keys
    // and the selection, and this part runs the overview's commands. The selected
    // item is a row: an agent or a group header.

    /** The groups of the last render. */
    let shownGroups: RowGroup[] = [];
    /** The outline's rows of the last render, by their keys: also the ancestors that the filters hide. */
    let placed = new Map<string, Placed>();
    /** Each row's parent among the agents of the last render. */
    let parentOf = parents([]);
    /** The root of each row's family of the last render, by the row's key, for the rows of a family with more than one agent. */
    let familyRoots = new Map<string, Row>();
    /** Each merged source's newest merge and its target, by the source's row key. */
    let mergedInto = new Map<string, { target: Row; note: MergeNote }>();
    /** Each agent's closed branches of the last render, by the agent's row key. */
    let closedBranches = new Map<string, Row[]>();
    /** All listed agents of the last render, also those that the filters hide. */
    let listedRows: Row[] = [];
    /** Currently visible open agent rows of the last render, in table order, by their data-key. */
    let visibleOpen = new Map<string, { row: Row; group: string }>();
    /** Keys of marked open agents in this overview window (pruned whenever hidden or closed). */
    const marked = new Set<string>();
    /** Last marked/toggled row key for Shift+click range marking. */
    let markAnchor: string | null = null;

    /** All currently visible marked open agent rows, in table order. */
    function markedRows(): Row[] {
      if (!marked.size) return [];
      const rows: Row[] = [];
      for (const [key, entry] of visibleOpen) {
        if (marked.has(key)) rows.push(entry.row);
      }
      return rows;
    }

    /** Refuses a single-agent-only command while agents are marked. Returns true when blocked. */
    function refuseMarked(action: string): boolean {
      const n = markedRows().length;
      if (!n) return false;
      echo(
        `${action} is not supported for ${n} marked ${n === 1 ? "agent" : "agents"} (C-g to clear)`,
      );
      return true;
    }

    /** Toggles the mark on one visible open agent key and updates the view. */
    function toggleMarkKey(key: string): void {
      if (!visibleOpen.has(key)) return;
      if (!marked.delete(key)) marked.add(key);
      markAnchor = key;
      render();
    }

    /** Marks every visible open agent between the anchor/cursor and `toKey` (inclusive). */
    function markRangeTo(toKey: string): void {
      const keys = [...visibleOpen.keys()];
      const end = keys.indexOf(toKey);
      if (end < 0) return;
      const fromKey = markAnchor ?? selectedItem()?.key ?? toKey;
      const start = keys.indexOf(fromKey);
      const lo = start < 0 ? end : Math.min(start, end);
      const hi = start < 0 ? end : Math.max(start, end);
      for (let i = lo; i <= hi; i++) {
        const k = keys[i];
        if (k !== undefined) marked.add(k);
      }
      markAnchor = toKey;
      render();
    }

    /** C-SPC / m: toggles mark on the selected agent (or all visible open agents in a group) and steps down. */
    function markCurrentRow(): void {
      const item = selectedItem();
      if (!item) {
        echo("No row selected");
        return;
      }
      if (item.header) {
        const inGroup = [...visibleOpen.entries()]
          .filter(([, entry]) => entry.group === item.group)
          .map(([key]) => key);
        if (!inGroup.length) {
          echo("No visible open agents in this group");
          moveSelection("next-row");
          return;
        }
        const allMarked = inGroup.every((k) => marked.has(k));
        for (const k of inGroup) {
          if (allMarked) marked.delete(k);
          else marked.add(k);
        }
        markAnchor = inGroup.at(-1) ?? null;
        render();
        moveSelection("next-row");
        return;
      }
      if (!visibleOpen.has(item.key)) {
        echo("Closed agents cannot be marked");
        moveSelection("next-row");
        return;
      }
      toggleMarkKey(item.key);
      moveSelection("next-row");
    }

    /** C-x h / M-x overview-mark-all: marks all currently visible open agents. */
    function markAllVisible(): void {
      if (!visibleOpen.size) {
        echo("No open agents to mark");
        return;
      }
      for (const key of visibleOpen.keys()) marked.add(key);
      markAnchor = null;
      render();
      echo(
        `Marked all ${marked.size} visible ${marked.size === 1 ? "agent" : "agents"}`,
      );
    }

    /** U / C-g: clears all marks. Returns whether any marks were cleared. */
    function clearAllMarks(announce = true): boolean {
      if (!marked.size) return false;
      marked.clear();
      markAnchor = null;
      if (panel?.kind === "broadcast") closePanel();
      render();
      if (announce) echo("Cleared marks");
      return true;
    }

    /** * t: inverts marks across all currently visible open agents. */
    function invertVisibleMarks(): void {
      if (!visibleOpen.size) {
        echo("No open agents to mark");
        return;
      }
      for (const key of visibleOpen.keys()) {
        if (!marked.delete(key)) marked.add(key);
      }
      markAnchor = null;
      render();
      echo(
        marked.size
          ? `${marked.size} ${marked.size === 1 ? "agent" : "agents"} marked`
          : "Cleared marks",
      );
    }

    /** Menu items for the mode line's "N marked ▾" segment. */
    function markedActionItems(): MenuItem[] {
      const batch = markedRows();
      if (!batch.length) return [];
      const targetsOf = () =>
        batch.map((r) => ({ machine: r.target.id, agent: r.agent }));
      const working = batch.filter((r) => r.agent.record.status === "working");
      const allCleaning = batch.every((r) => Boolean(r.agent.cleanup));
      return [
        {
          label: `Prompt ${batch.length} marked`,
          key: keyOf("open"),
          section: "Actions",
          run: () => openBroadcastPanel(),
        },
        {
          label: "Labels…",
          key: keyOf("edit-labels"),
          section: "Actions",
          run: () => editMarkedLabels(notice, batch, labelsInUse(), signal),
        },
        {
          label: "Refresh summaries",
          key: keyOf("refresh"),
          section: "Actions",
          run: () => void refreshMarked(batch, false),
        },
        {
          label: STATUS.needs_you.label,
          key: keyOf("status-needs_you"),
          section: "Status",
          run: () => void setAgentStatuses(batch, "needs_you"),
        },
        {
          label: STATUS.in_progress.label,
          key: keyOf("status-in_progress"),
          section: "Status",
          run: () => void setAgentStatuses(batch, "in_progress"),
        },
        {
          label: STATUS.done.label,
          key: keyOf("status-done"),
          section: "Status",
          run: () => void setAgentStatuses(batch, "done"),
        },
        {
          label: "Silence until next activity",
          key: keyOf("status-silenced"),
          section: "Status",
          run: () => void setAgentStatuses(batch, "silenced"),
        },
        {
          label: "Mark unread",
          key: keyOf("mark-unread"),
          section: "Status",
          run: () => void markMarkedUnread(batch),
        },
        ...(working.length
          ? [
              {
                label: `Stop ${working.length} working`,
                key: keyOf("stop"),
                section: "Runner",
                run: () => void stopMarked(batch),
              },
            ]
          : []),
        {
          label: "Keep cache warm…",
          key: keyOf("keep-warm"),
          section: "Runner",
          run: () => keepWarmAgents(notice, signal, targetsOf()),
        },
        {
          label: "Move to workspace…",
          section: "Runner",
          run: () => void moveAgents(notice, signal, targetsOf()),
        },
        {
          label: "Change folder…",
          section: "Runner",
          run: () => void changeFolderAgents(notice, signal, targetsOf()),
        },
        {
          label: "Permission mode…",
          section: "Runner",
          run: () => void switchModeAgents(notice, signal, targetsOf()),
        },
        {
          label: "Restart runners",
          section: "Runner",
          run: () => restartAgents(notice, signal, targetsOf()),
        },
        {
          label: "Copy agent IDs",
          key: keyOf("copy-agent-id"),
          section: "Copy",
          run: () => copyMarked("id", batch),
        },
        {
          label: "Copy agent links",
          key: keyOf("copy-agent-link"),
          section: "Copy",
          run: () => copyMarked("link", batch),
        },
        {
          label: allCleaning ? "Cancel cleanup" : "Clean up and close…",
          key: keyOf("close-and-cleanup"),
          section: "Close",
          run: () => closeOrCleanupMarked(batch, "cleanup", false),
        },
        {
          label: "Close…",
          key: keyOf("close"),
          className: "danger",
          section: "Close",
          run: () => closeOrCleanupMarked(batch, "close", false),
        },
        {
          label: "Invert marks",
          key: keyOf("invert-marks"),
          section: "Selection",
          run: invertVisibleMarks,
        },
        {
          label: "Clear marks",
          key: keyOf("unmark-all"),
          section: "Selection",
          run: () => {
            clearAllMarks();
          },
        },
      ];
    }

    async function refreshMarked(rows: Row[], forced: boolean): Promise<void> {
      echo(
        `Refreshing ${rows.length} marked ${rows.length === 1 ? "agent" : "agents"}…`,
      );
      await Promise.all(
        rows.map((r) =>
          refresh(
            {
              scope: "agent",
              machine: r.target.id,
              agent_id: r.agent.record.id,
            },
            forced,
          ),
        ),
      );
    }

    function hideSelected(mode: "default" | "choose" | "forever") {
      const rows = markedRows();
      if (!rows.length) {
        const row = selectedAgent();
        if (!row) return echo("Select an open agent to hide");
        rows.push(row);
      }
      const hide = (duration: string) => {
        void setAgentStatuses(rows, "silenced", duration);
      };
      if (mode === "forever") return hide("forever");
      const value = savedHideDuration();
      if (mode === "default") return hide(value);
      openPalette([], "Hide for (30m, 2h, 1d)", {
        signal,
        value,
        forTyped: (typed) => {
          const duration = typed.trim();
          if (!parseDuration(duration)) return undefined;
          return {
            label: `Hide for ${duration} and remember for h`,
            run: () => {
              saveView({ hideFor: duration });
              hide(duration);
            },
          };
        },
      });
    }

    async function setAgentStatuses(
      rows: Row[],
      status: ManualStatus | "silenced",
      hideFor?: string,
    ): Promise<void> {
      const results = await Promise.all(
        rows.map(async (r) => {
          const error = await post(
            agentUrl(r.target.id, r.agent.record.id, "status"),
            { status, hideFor },
          );
          return error
            ? `${r.agent.record.name ?? r.agent.record.id}: ${error}`
            : undefined;
        }),
      );
      if (signal.aborted) return;
      const failed = results.filter((e): e is string => e !== undefined);
      const ok = rows.length - failed.length;
      if (failed.length)
        notice(`Setting the status failed: ${failed.join("; ")}`);
      if (ok && hideFor) {
        // A return from a conversation can keep a filtered row visible.
        if (
          rows.some(
            (r) =>
              r.target.id === kept?.machine && r.agent.record.id === kept.id,
          )
        ) {
          kept = undefined;
          scheduleRender();
        }
        const span = hideFor === "forever" ? "indefinitely" : `for ${hideFor}`;
        echo(`Hidden ${ok === 1 ? "agent" : `${ok} agents`} ${span}`);
      } else if (ok > 0) {
        echo(
          `Status set to ${STATUS[status].label} for ${ok} marked ${ok === 1 ? "agent" : "agents"}`,
        );
      }
    }

    async function markMarkedUnread(rows: Row[]): Promise<void> {
      const eligible = rows.filter(
        (r) => r.agent.record.status === "idle" && !isUnread(r.agent),
      );
      const skipped = rows.length - eligible.length;
      if (!eligible.length) {
        echo(
          `None of the ${rows.length} marked ${rows.length === 1 ? "agent is" : "agents are"} idle and read`,
        );
        return;
      }
      const results = await Promise.all(
        eligible.map(async (r) => {
          const error = await act(r.target.id, r.agent.record.id, "unread");
          return error
            ? `${r.agent.record.name ?? r.agent.record.id}: ${error}`
            : undefined;
        }),
      );
      if (signal.aborted) return;
      const failed = results.filter((e): e is string => e !== undefined);
      const ok = eligible.length - failed.length;
      if (failed.length) notice(`Marking unread failed: ${failed.join("; ")}`);
      if (ok > 0) {
        const extra = skipped > 0 ? ` (${skipped} skipped)` : "";
        echo(`Marked ${ok} ${ok === 1 ? "agent" : "agents"} unread${extra}`);
      }
    }

    async function stopMarked(rows: Row[]): Promise<void> {
      const working = rows.filter((r) => r.agent.record.status === "working");
      const skipped = rows.length - working.length;
      if (!working.length) {
        echo(
          `None of the ${rows.length} marked ${rows.length === 1 ? "agent is" : "agents are"} working`,
        );
        return;
      }
      const results = await Promise.all(
        working.map(async (r) => {
          const error = await post(
            agentUrl(r.target.id, r.agent.record.id, "stop"),
            {},
          );
          return error
            ? `${r.agent.record.name ?? r.agent.record.id}: ${error}`
            : undefined;
        }),
      );
      if (signal.aborted) return;
      const failed = results.filter((e): e is string => e !== undefined);
      const ok = working.length - failed.length;
      if (failed.length) notice(`Stop failed: ${failed.join("; ")}`);
      if (ok > 0) {
        const extra = skipped > 0 ? ` (${skipped} idle skipped)` : "";
        echo(`Stopped ${ok} marked ${ok === 1 ? "agent" : "agents"}${extra}`);
      }
    }

    async function steerQueuedMarked(rows: Row[]): Promise<void> {
      const eligible = rows.filter(
        (r) =>
          r.agent.record.status === "working" &&
          (r.agent.record.runner.queue?.length ?? 0) > 0,
      );
      const skipped = rows.length - eligible.length;
      if (!eligible.length) {
        echo(
          `None of the ${rows.length} marked ${rows.length === 1 ? "agent has" : "agents have"} queued prompts while working`,
        );
        return;
      }
      const results = await Promise.all(
        eligible.map(async (r) => {
          const error = await post(
            agentUrl(r.target.id, r.agent.record.id, "steer-queued"),
            {},
          );
          return error
            ? `${r.agent.record.name ?? r.agent.record.id}: ${error}`
            : undefined;
        }),
      );
      if (signal.aborted) return;
      const failed = results.filter((e): e is string => e !== undefined);
      const ok = eligible.length - failed.length;
      if (failed.length) notice(`Steer queued failed: ${failed.join("; ")}`);
      if (ok > 0) {
        const extra = skipped > 0 ? ` (${skipped} skipped)` : "";
        echo(
          `Steered queued prompts for ${ok} marked ${ok === 1 ? "agent" : "agents"}${extra}`,
        );
      }
    }

    function closeOrCleanupMarked(
      rows: Row[],
      mode: "close" | "cleanup",
      forget: boolean,
    ): void {
      if (mode === "cleanup") {
        const toClean = rows.filter((r) => !r.agent.cleanup);
        if (!toClean.length) {
          void cancelAgentsCleanup(
            notice,
            signal,
            rows.map((r) => ({
              machine: r.target.id,
              id: r.agent.record.id,
            })),
          );
          return;
        }
        askCloseAgents(
          notice,
          signal,
          toClean.map((r) => ({
            machine: r.target.id,
            machineLabel: r.target.label,
            workspaceLabel: r.workspaceLabel,
            id: r.agent.record.id,
            name: r.agent.record.name ?? null,
            agent: r.agent.record.harness ?? null,
            work: r.agent.summary?.summary.work ?? null,
            waits: r.agent.record.runner.waits?.length ?? 0,
          })),
          "cleanup",
          false,
          rows.length - toClean.length,
        );
        return;
      }
      askCloseAgents(
        notice,
        signal,
        rows.map((r) => ({
          machine: r.target.id,
          machineLabel: r.target.label,
          workspaceLabel: r.workspaceLabel,
          id: r.agent.record.id,
          name: r.agent.record.name ?? null,
          agent: r.agent.record.harness ?? null,
          work: r.agent.summary?.summary.work ?? null,
          waits: r.agent.record.runner.waits?.length ?? 0,
        })),
        "close",
        forget,
      );
    }

    function copyMarked(
      kind: "id" | "link" | "session" | "folder" | "name",
      rows: Row[],
    ): void {
      const labels: Record<typeof kind, [singular: string, plural: string]> = {
        id: ["agent ID", "agent IDs"],
        link: ["agent link", "agent links"],
        session: ["session ID", "session IDs"],
        folder: ["folder", "folders"],
        name: ["agent name", "agent names"],
      };
      const values: string[] = [];
      for (const r of rows) {
        if (kind === "id") values.push(r.agent.record.id);
        else if (kind === "link")
          values.push(
            agentMarkdownLink({
              machine: r.target.label,
              id: r.agent.record.id,
              workspace: r.workspaceLabel,
              name: r.agent.record.name,
            }),
          );
        else if (kind === "session") {
          const s = r.agent.record.conversation?.value;
          if (s) values.push(s);
        } else if (kind === "folder") {
          if (r.agent.record.cwd) values.push(r.agent.record.cwd);
        } else if (kind === "name") {
          if (r.agent.record.name) values.push(r.agent.record.name);
        }
      }
      const [sing, plur] = labels[kind];
      if (!values.length) {
        echo(`None of the ${rows.length} marked agents has a ${sing}`);
        return;
      }
      const skipped = rows.length - values.length;
      const text = values.join("\n");
      void copyToClipboard(text).then(
        () => {
          if (signal.aborted) return;
          const extra = skipped > 0 ? ` (${skipped} skipped)` : "";
          echo(
            `Copied ${values.length} ${values.length === 1 ? sing : plur}${extra}`,
          );
        },
        (err) => {
          if (signal.aborted) return;
          notice(`Could not copy ${plur}: ${err}`);
        },
      );
    }

    /** The rows stand flat, each at its place in the sort: in the grouping by status, and with Keep branches off. */
    const flatRows = () => view.group === "status" || !view.keepBranches;
    const selectedSwarmFold = () => {
      const key = selectedItem()?.key;
      return key?.startsWith("swarm-fold ")
        ? key.slice("swarm-fold ".length)
        : undefined;
    };

    /** The root of the family of `row`, or undefined for an agent without branches or workers. */
    const familyRoot = (row: Row) => familyRoots.get(agentKey(row));

    /**
     * While the rows stand flat, the selected row's family shows a bar on
     * its rows (data-family, from groupRowsHtml).
     */
    function markFamily(key: string | undefined): void {
      const rows = byId("rows");
      const selected =
        key === undefined
          ? null
          : rows.querySelector<HTMLElement>(
              `tr[data-key="${CSS.escape(key)}"]`,
            );
      const family = selected?.dataset.family;
      for (const tr of rows.querySelectorAll<HTMLElement>("tr[data-family]"))
        tr.classList.toggle("kin", tr.dataset.family === family);
    }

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
          checked:
            choice === "exclude" ? ("excluded" as const) : choice !== "off",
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
        { start, resume: () => filterByLabel(), signal },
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

    /** The selected row's agent, also a closed one of the outline. */
    function selectedRow(): Row | undefined {
      const key = selectedItem()?.key;
      return (
        (key === undefined ? undefined : placed.get(key)?.node.row) ??
        shownGroups.flatMap((g) => g.rows).find((r) => agentKey(r) === key)
      );
    }

    /**
     * The selected open agent. A closed row of the outline takes only the
     * commands that read it: its conversation, its parent, and the log.
     */
    function selectedAgent(): Row | undefined {
      const row = selectedRow();
      return row?.agent.record.runner.closed ? undefined : row;
    }

    /** The selected row's place in the outline, when it has one. */
    const selectedPlace = (): Placed | undefined => {
      const key = selectedItem()?.key;
      return key === undefined ? undefined : placed.get(key);
    };

    /** Folds or unfolds the branches and workers under the row of `key`. */
    function foldAgent(key: string, fold?: boolean): void {
      if (fold === view.collapsed.includes(key)) return;
      setView({ collapsed: toggleGroup(view.collapsed, key, [], false) });
    }

    /** ^: selects the row that the selected branch or worker hangs under. */
    function selectParent() {
      const row = selectedRow();
      if (!row) return echo("No agent selected");
      const at = selectedPlace();
      if (at?.parent) return select(agentKey(at.parent.node.row), true);
      const [parent] = ancestors(row, parentOf);
      if (parent && placed.has(agentKey(parent)))
        select(agentKey(parent), true);
      else if (parent)
        echo(
          `${parent.agent.record.name || parent.agent.record.id} is not on the overview`,
        );
      else
        echo(
          kindOf(row)
            ? "Its parent is closed or forgotten: this row is a root"
            : "Not a branch or a worker",
        );
    }

    /**
     * M-N and M-P: selects the next or previous branch of the selected
     * row's family, in the outline's order, or, while the rows stand flat,
     * in the order of the rows. Workers are no branches.
     */
    function stepBranch(by: 1 | -1) {
      const key = selectedItem()?.key;
      const row = selectedRow();
      if (!row || key === undefined) return echo("No agent selected");
      const at = selectedPlace();
      let family: string[];
      if (at) {
        let root = at;
        while (root.parent) root = root.parent;
        family = [...placed.values()]
          .filter((other) => {
            let top = other;
            while (top.parent) top = top.parent;
            return (
              top === root && (other.node.kind !== "worker" || other === at)
            );
          })
          .map((other) => agentKey(other.node.row));
      } else {
        const root = familyRoot(row);
        const rows = new Map(
          shownGroups.flatMap((g) => g.rows).map((r) => [agentKey(r), r]),
        );
        family = shownItems().flatMap(({ key: shown }) => {
          const other = rows.get(shown);
          const branch =
            other !== undefined &&
            root !== undefined &&
            familyRoot(other) === root &&
            (kindOf(other) !== "worker" || other === row);
          return branch ? [shown] : [];
        });
      }
      if (family.length < 2) return echo("This agent has no branches here");
      const next = family[family.indexOf(key) + by];
      if (next) return select(next, true);
      if (at) echo(by > 0 ? "The family's last branch" : "The family's root");
      else echo(by > 0 ? "The family's last row" : "The family's first row");
    }

    /** C-x g: shows the selected agent's conversation, with the log of its branches on its left. */
    function openBranchLog(row: Row): void {
      showLogNext(root, row.agent.record.id);
      go(root, conversationUrl(row));
    }

    /**
     * The first agent of a workspace's group, which stands for its workspace.
     * None for a group of another grouping, or for the group of the routines'
     * waiting runs, which comes first in every grouping (buildView).
     */
    function workspaceRow(group: RowGroup | undefined): Row | undefined {
      const first = group?.rows[0];
      return view.group === "workspace" && !first?.waitingRun
        ? first
        : undefined;
    }

    /** For a selected workspace header, the first agent of its workspace. */
    function selectedWorkspaceHeader(): Row | undefined {
      const row = selectedItem();
      if (!row?.header) return undefined;
      return workspaceRow(shownGroups.find((g) => g.key === row.group));
    }

    /** All listed agents in the workspace of `row`, on its machine. */
    function workspaceAgents(row: Row): AgentView[] {
      return [...(targets.get(row.target.id)?.agents.values() ?? [])].filter(
        (a) => a.record.workspaceId === row.agent.record.workspaceId,
      );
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
      const all = row
        ? (targets.get(row.target.id)?.info.workspaces ?? [])
        : [];
      const workspace = all.find((w) => w.id === row?.agent.record.workspaceId);
      if (row && workspace) action(row.target.id, workspace, all);
      else echo("Select an agent or a workspace header first");
    }

    /** Runs an action on the selected agent, or says why not. */
    function withAgent(action: (row: Row) => void): void {
      const row = selectedAgent();
      if (row) action(row);
      else echo(selectedRow() ? "This agent is closed" : "No agent selected");
    }

    /** As withAgent, for an action that a closed row of the outline takes too. */
    function withRow(action: (row: Row) => void): void {
      const row = selectedRow();
      if (row) action(row);
      else echo("No agent selected");
    }

    /** Sets the status by hand of the marked agents, the selected agent, or every agent of the selected workspace header. */
    function setSelectedStatus(status: ManualStatus | "silenced"): void {
      const batch = markedRows();
      if (batch.length) {
        void setAgentStatuses(batch, status);
        return;
      }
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
      const header = shownItems().find(
        (r) => r.header && r.group === row?.group,
      );
      if (!header) {
        echo(row ? "This view has no groups" : "No row selected");
        return;
      }
      select(header.key, true);
      if (fold === view.collapsed.includes(header.group)) return;
      setView({
        collapsed: toggleGroup(view.collapsed, header.group, [], false),
      });
    }

    /** The keys of the shown groups with a header, and whether all of them are folded. */
    function foldState(): { groups: string[]; allFolded: boolean } {
      const groups = shownGroups
        .filter((g) => g.label !== null)
        .map((g) => g.key);
      return {
        groups,
        allFolded: groups.every((g) => view.collapsed.includes(g)),
      };
    }

    /** Folds every shown group, or unfolds them all when all are folded. */
    function foldAll(): void {
      const { groups, allFolded } = foldState();
      if (!groups.length) {
        echo("This view has no groups");
        return;
      }
      const others = view.collapsed.filter((g) => !groups.includes(g));
      setView({ collapsed: allFolded ? others : [...others, ...groups] });
    }

    /**
     * Folds the rows under each root of the selected row's group, or
     * unfolds every row of those families when all the roots are folded.
     */
    function foldFamilies(): void {
      const group = selectedItem()?.group;
      const roots = [...placed.values()].filter(
        (at) => at.group === group && !at.parent && at.node.children.length,
      );
      if (!roots.length) return;
      const keysOf = (nodes: OutlineNode[]) =>
        nodes.map((node) => agentKey(node.row));
      if (roots.every((at) => at.folded)) {
        const family = new Set(
          roots.flatMap((at) => keysOf([at.node, ...descendants(at.node)])),
        );
        setView({
          collapsed: view.collapsed.filter((key) => !family.has(key)),
        });
        return;
      }
      // A row that the fold hides hands the selection to its family's root.
      let top = selectedPlace();
      while (top?.parent) top = top.parent;
      if (top) select(agentKey(top.node.row), true);
      const folded = new Set([
        ...view.collapsed,
        ...keysOf(roots.map((at) => at.node)),
      ]);
      setView({ collapsed: [...folded] });
    }

    /**
     * M-n and M-p in the panel: show the next or previous agent of the list in
     * the panel, and select its row.
     */
    function stepPanel(
      how: "next-agent" | "previous-agent",
      arg?: PrefixArg,
    ): void {
      if (!panel) {
        echo("No agent panel");
        return;
      }
      if (panel.kind !== "agent") {
        echo("Not available while broadcasting to marked agents");
        return;
      }
      const count = checkedCount(arg);
      if (count === undefined || count === 0) return;
      const from = `agent ${panel.machine}/${panel.pane}`;
      const to = move(shownItems(), from, how, 1, count);
      const forward =
        (how === "next-agent" && count > 0) ||
        (how === "previous-agent" && count < 0);
      if (!shownItems().some((r) => r.key === from))
        echo("The panel's agent is not in the list");
      else if (to === from)
        echo(forward ? "No next agent" : "No previous agent");
      else {
        select(to, true);
        withAgent((r) => openPanel(r.target.id, r.agent.record.id));
      }
    }

    /**
     * M-j: lists the group headers and agents that the filters show in the
     * palette, as Emacs's imenu does, and selects the picked one. A group is a
     * heading, as its header on the page, and its agents show as in the buffer
     * menu, under a workspace without its name, and with their ID. The list holds the agents of
     * folded groups too, and picking one unfolds its group. The palette starts
     * on the selected row.
     */
    function groupTarget(group: RowGroup, now: number) {
      const workspace = workspaceRow(group);
      const counts = Object.entries(countStatuses(group.rows))
        .filter(([, n]) => n)
        .map(([s, n]) => ({
          text: `${n} ${STATUS[s as Status].label.toLowerCase()}`,
          mark: s,
        }));
      const unread = countUnread(group.rows);
      if (unread) counts.push({ text: `${unread} unread`, mark: "unread" });
      return {
        key: `group ${group.key}`,
        group: null,
        label: workspace?.workspaceLabel ?? group.label ?? "",
        detail: workspace?.workspace?.line?.line,
        aside: line(
          workspace?.target.label,
          group.date !== null && shortAge(group.date, now),
        ),
        labels: workspace?.workspaceLabels.map((name) => ({ name, ai: false })),
        heading: { folded: view.collapsed.includes(group.key), counts },
      };
    }

    function jump(): void {
      const now = Date.now();
      const byWorkspace = view.group === "workspace";
      const targets = shownGroups.flatMap((group) => [
        ...(group.label === null ? [] : [groupTarget(group, now)]),
        ...group.rows.map((row) => {
          const entry = agentEntry(row, now);
          const { record } = row.agent;
          return {
            ...entry,
            label: byWorkspace ? record.name || record.id : entry.label,
            // A workspace's heading shows the labels that all its agents have.
            labels: entry.labels?.filter(
              (l) => !byWorkspace || !row.workspaceLabels.includes(l.name),
            ),
            note:
              record.name && record.name !== record.id ? record.id : undefined,
            key: agentKey(row),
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
            setView({ collapsed: view.collapsed.filter((g) => g !== group) });
          }
          select(key, true);
        },
      }));
      const start = targets.findIndex((t) => t.key === selectedItem()?.key);
      openPalette(entries, "Jump to a workspace or an agent", {
        start: Math.max(0, start),
        resume: jump,
        signal,
      });
    }

    /** What each of the overview's commands does. `arg` is the optional prefix argument. */
    const RUN: Run<typeof OVERVIEW> = {
      "next-row": (arg) => moveSelection("next-row", arg),
      "previous-row": (arg) => moveSelection("previous-row", arg),
      "next-group": (arg) => moveSelection("next-group", arg),
      "previous-group": (arg) => moveSelection("previous-group", arg),
      "group-header": () => moveSelection("group-header"),
      "next-waiting": (arg) => moveSelection("next-waiting", arg),
      "previous-waiting": (arg) => moveSelection("previous-waiting", arg),
      "first-row": () => moveSelection("first-row"),
      "last-row": () => moveSelection("last-row"),
      "page-down": (arg) => moveSelection("page-down", arg),
      "page-up": (arg) => moveSelection("page-up", arg),
      recenter: () => recenter(),
      jump,

      "mark-row": markCurrentRow,
      "mark-all": markAllVisible,
      "unmark-all": () => {
        if (!clearAllMarks()) echo("No agents marked");
      },
      "invert-marks": invertVisibleMarks,

      "toggle-fold": () => {
        // On a group's header, TAB folds the group. On a swarm fold row, it
        // toggles idle or closed workers. On a row with branches or workers,
        // it folds those, as in the log.
        const foldKey = selectedSwarmFold();
        if (foldKey) {
          toggleSwarmFold(foldKey);
          return;
        }
        const at = selectedPlace();
        if (selectedItem()?.header) foldGroup();
        else if (at?.node.children.length) foldAgent(agentKey(at.node.row));
      },
      "toggle-fold-all": () => {
        // As TAB, for all: the groups from a header, and the families of
        // its group from an agent's row.
        if (selectedItem()?.header) foldAll();
        else foldFamilies();
      },
      fold: () => {
        const foldKey = selectedSwarmFold();
        if (foldKey) {
          if (expandedSwarmFolds.has(foldKey)) toggleSwarmFold(foldKey, false);
          else moveSelection("group-header");
          return;
        }
        // On an agent, ← goes up the tree: to its parent, or else to its
        // group header.
        const at = selectedPlace();
        if (at?.parent) select(agentKey(at.parent.node.row), true);
        else if (selectedItem()?.header === false)
          moveSelection("group-header");
        else foldGroup(true);
      },
      unfold: () => {
        const foldKey = selectedSwarmFold();
        if (foldKey) {
          toggleSwarmFold(foldKey, true);
          return;
        }
        // On an agent, → goes down the tree: it unfolds the rows under it,
        // and then goes to the first of them.
        const at = selectedPlace();
        const [first] = at?.node.children ?? [];
        if (at?.folded) foldAgent(agentKey(at.node.row), false);
        else if (first) select(agentKey(first.row), true);
        else if (selectedItem()?.header !== false) foldGroup(false);
      },
      "branch-parent": selectParent,
      "next-branch": () => stepBranch(1),
      "previous-branch": () => stepBranch(-1),
      "branch-log": () => withRow(openBranchLog),

      open: () => {
        const batch = markedRows();
        if (batch.length) {
          openBroadcastPanel();
          return;
        }
        const foldKey = selectedSwarmFold();
        if (foldKey) {
          toggleSwarmFold(foldKey);
          return;
        }
        if (selectedItem()?.header) foldGroup();
        else withAgent((r) => openPanel(r.target.id, r.agent.record.id));
      },
      refresh: (arg) => {
        const forced = hasPrefixArg(arg);
        const batch = markedRows();
        if (batch.length) {
          void refreshMarked(batch, forced);
          return;
        }
        const agent = selectedAgent();
        const workspace = selectedWorkspaceHeader();
        if (agent) {
          const agent_id = agent.agent.record.id;
          refresh(
            { scope: "agent", machine: agent.target.id, agent_id },
            forced,
          );
        } else if (workspace) {
          const workspace_id = workspace.agent.record.workspaceId;
          refresh(
            { scope: "workspace", machine: workspace.target.id, workspace_id },
            forced,
          );
        } else if (selectedItem())
          echo("Only agents and workspace headers refresh");
        else echo("No row selected");
      },
      "status-needs_you": () => setSelectedStatus("needs_you"),
      "status-in_progress": () => setSelectedStatus("in_progress"),
      "status-done": () => setSelectedStatus("done"),
      "hide-agent": (arg) =>
        hideSelected(hasPrefixArg(arg) ? "choose" : "default"),
      "hide-agent-forever": () => hideSelected("forever"),
      "status-silenced": () => setSelectedStatus("silenced"),
      "mark-unread": () => {
        const batch = markedRows();
        if (batch.length) return void markMarkedUnread(batch);
        withAgent((r) => markUnread(r.target.id, r.agent.record.id));
      },
      "edit-labels": () => {
        const batch = markedRows();
        if (batch.length) {
          editMarkedLabels(notice, batch, labelsInUse(), signal);
          return;
        }
        const agent = selectedAgent();
        const row = agent ?? selectedWorkspaceHeader();
        if (!row) return echo("Select an agent or a workspace header first");
        const inWorkspace = (r: Row) =>
          r.target.id === row.target.id &&
          r.agent.record.workspaceId === row.agent.record.workspaceId;
        editLabels(
          notice,
          row,
          agent ? null : listedRows.filter(inWorkspace),
          labelsInUse(),
        );
      },
      "new-agent": () => {
        const row = selectedAgent() ?? selectedWorkspaceHeader();
        if (row) return askNewAgent(row);
        const place = newWorkspacePlace();
        if (place) askNewAgent(undefined, place.machine);
      },
      "new-workspace": () => askNewWorkspace(),
      close: (arg) => {
        const forget = hasPrefixArg(arg);
        const batch = markedRows();
        if (batch.length) {
          closeOrCleanupMarked(batch, "close", forget);
          return;
        }
        const agent = selectedAgent();
        const workspace = selectedWorkspaceHeader();
        if (agent) {
          void askClose(
            notice,
            signal,
            agent.target.id,
            agent.agent.record.id,
            "close",
            agent.target.label,
            forget,
          );
        } else if (workspace) {
          const agents = workspaceAgents(workspace);
          if (!agents.length) return echo("No agents in this workspace");
          askCloseWorkspace(
            notice,
            signal,
            workspace.target.id,
            workspace.workspaceLabel,
            agents.map((a) => ({
              id: a.record.id,
              name: a.record.name ?? null,
              agent: a.record.harness ?? null,
              work: a.summary?.summary.work ?? null,
              waits: a.record.runner.waits?.length ?? 0,
            })),
            "close",
            workspace.target.label,
            forget,
          );
        } else if (selectedItem())
          echo("Only agents and workspace headers close");
        else echo("No row selected");
      },
      // The panel's agent while the focus is in the panel, else the marked or selected one.
      stop: () => {
        if (byId("panel").contains(document.activeElement)) {
          if (panel?.kind === "broadcast") void stopMarked(markedRows());
          else agentPanel.stop();
          return;
        }
        const batch = markedRows();
        if (batch.length) return void stopMarked(batch);
        withAgent((r) => stopAgent(r.target.id, r.agent.record.id));
      },
      "steer-queued": () => {
        if (byId("panel").contains(document.activeElement)) {
          if (panel?.kind === "broadcast") void steerQueuedMarked(markedRows());
          else agentPanel.steerQueued();
          return;
        }
        const batch = markedRows();
        if (batch.length) return void steerQueuedMarked(batch);
        withAgent((r) => steerQueuedAgent(r.target.id, r.agent.record.id));
      },
      "new-branch": () => {
        if (refuseMarked("Branching")) return;
        withAgent((r) =>
          askFork({
            show: (address) => go(root, address),
            notice,
            signal,
            machine: r.target.id,
            agent: {
              id: r.agent.record.id,
              name: r.agent.record.name ?? null,
              conversation: r.agent.record.conversation !== undefined,
            },
            where: `In workspace "${r.workspaceLabel}" on ${r.target.label}.`,
          }),
        );
      },
      "keep-warm": () => {
        const batch = markedRows();
        if (batch.length) {
          keepWarmAgents(
            notice,
            signal,
            batch.map((r) => ({ machine: r.target.id, agent: r.agent })),
          );
          return;
        }
        withAgent((r) => keepWarmAgent(notice, signal, r.target.id, r.agent));
      },
      resume: () => {
        if (refuseMarked("Resume")) return;
        withAgent((r) =>
          resumeCommand(
            notice,
            signal,
            r.target.id,
            r.agent.record.id,
            r.agent.record.harness,
          ),
        );
      },
      restart: () => {
        const batch = markedRows();
        if (batch.length) {
          restartAgents(
            notice,
            signal,
            batch.map((r) => ({ machine: r.target.id, agent: r.agent })),
          );
          return;
        }
        withAgent((r) => restartAgent(notice, signal, r.target.id, r.agent));
      },
      "manage-mcp": () => {
        if (refuseMarked("MCP management")) return;
        withAgent((r) => openMcp(r.target.id, r.agent.record.id));
      },
      policy: () => {
        if (refuseMarked("Communication policy")) return;
        withAgent((r) =>
          openPolicyDialog(notice, signal, r.target.id, r.agent),
        );
      },
      "new-conversation": () => {
        if (refuseMarked("Starting a fresh conversation")) return;
        withAgent((r) => newConversation(notice, signal, r.target.id, r.agent));
      },
      "change-folder": () => {
        const batch = markedRows();
        if (batch.length) {
          void changeFolderAgents(
            notice,
            signal,
            batch.map((r) => ({ machine: r.target.id, agent: r.agent })),
          );
          return;
        }
        withAgent((r) => changeFolder(notice, signal, r.target.id, r.agent));
      },
      "rename-agent": () => {
        if (refuseMarked("Renaming")) return;
        withAgent((r) => renameAgent(notice, r.target.id, r.agent));
      },
      "move-agent": () => {
        const batch = markedRows();
        if (batch.length) {
          void moveAgents(
            notice,
            signal,
            batch.map((r) => ({ machine: r.target.id, agent: r.agent })),
          );
          return;
        }
        withAgent((r) => moveAgent(notice, signal, r.target.id, r.agent));
      },
      "permission-mode": () => {
        const batch = markedRows();
        if (batch.length) {
          void switchModeAgents(
            notice,
            signal,
            batch.map((r) => ({ machine: r.target.id, agent: r.agent })),
          );
          return;
        }
        withAgent((r) => switchMode(notice, signal, r.target.id, r.agent));
      },
      "rename-workspace": () => {
        if (refuseMarked("Renaming a workspace")) return;
        withWorkspace((machine, w) => renameWorkspace(notice, machine, w));
      },
      "move-workspace": () => {
        if (refuseMarked("Reordering a workspace")) return;
        withWorkspace((machine, w, all) =>
          moveWorkspace(notice, machine, w, all),
        );
      },
      "restart-all": () =>
        restartAllThatNeedIt(notice, signal, targets.values()),
      "resume-after-restart": () => resumeAfterRestart(notice),
      "close-and-cleanup": () => {
        const batch = markedRows();
        if (batch.length) {
          closeOrCleanupMarked(batch, "cleanup", false);
          return;
        }
        const agent = selectedAgent();
        const workspace = selectedWorkspaceHeader();
        if (agent) {
          if (agent.agent.cleanup) {
            void cancelCleanup(notice, agent.target.id, agent.agent.record.id);
          } else {
            void askClose(
              notice,
              signal,
              agent.target.id,
              agent.agent.record.id,
              "cleanup",
              agent.target.label,
            );
          }
        } else if (workspace) {
          const agents = workspaceAgents(workspace);
          if (!agents.length) return echo("No agents in this workspace");
          const toClean = agents.filter((a) => !a.cleanup);
          if (!toClean.length) {
            void cancelWorkspaceCleanup(
              notice,
              signal,
              workspace.target.id,
              workspace.workspaceLabel,
              agents.map((a) => a.record.id),
            );
            return;
          }
          askCloseWorkspace(
            notice,
            signal,
            workspace.target.id,
            workspace.workspaceLabel,
            toClean.map((a) => ({
              id: a.record.id,
              name: a.record.name ?? null,
              agent: a.record.harness ?? null,
              work: a.summary?.summary.work ?? null,
              waits: a.record.runner.waits?.length ?? 0,
            })),
            "cleanup",
            workspace.target.label,
            false,
            agents.length - toClean.length,
          );
        } else if (selectedItem())
          echo("Only agents and workspace headers clean up and close");
        else echo("No row selected");
      },
      "copy-agent-id": () => {
        const batch = markedRows();
        if (batch.length) return copyMarked("id", batch);
        withRow((r) => copy(r.agent.record.id, copyButtonOf("copy-agent-id")));
      },
      "copy-agent-link": () => {
        const batch = markedRows();
        if (batch.length) return copyMarked("link", batch);
        withRow((r) =>
          copy(
            agentMarkdownLink({
              machine: r.target.label,
              id: r.agent.record.id,
              workspace: r.workspaceLabel,
              name: r.agent.record.name,
            }),
          ),
        );
      },
      "copy-session": () => {
        const batch = markedRows();
        if (batch.length) return copyMarked("session", batch);
        withAgent((r) => {
          const session = r.agent.record.conversation;
          if (session) copy(session.value, copyButtonOf("copy-session"));
          else echo("This agent has no session");
        });
      },
      // On a workspace header, w d and w n copy the workspace's folder and name.
      "copy-folder": () => {
        const batch = markedRows();
        if (batch.length) return copyMarked("folder", batch);
        if (selectedItem()?.header)
          return withWorkspace((_, workspace) => copy(workspace.folder));
        withAgent((r) => {
          const { cwd } = r.agent.record;
          if (cwd) copy(cwd, copyButtonOf("copy-folder"));
          else echo("The agent names no working directory");
        });
      },
      "copy-name": () => {
        const batch = markedRows();
        if (batch.length) return copyMarked("name", batch);
        if (selectedItem()?.header)
          return withWorkspace((_, workspace) => copy(workspace.label));
        withRow((r) => {
          const { name } = r.agent.record;
          if (name) copy(name);
          else echo("This agent has no name");
        });
      },
      "open-link": () =>
        withAgent((r) => {
          const summary = r.agent.summary?.summary;
          const openFiles = savedOpenFiles();
          const files = openFiles ? (summary?.files ?? []) : [];
          const cwd = openFiles ? r.agent.record.cwd : null;
          openLinks(summary?.links ?? [], files, cwd, r.target.label, signal);
        }),
      conversation: () => withRow((r) => go(root, conversationUrl(r))),
      "conversation-other-window": () =>
        withRow((r) => displayOtherWindow(root, conversationUrl(r), true)),
      "display-other-window": () =>
        withRow((r) => displayOtherWindow(root, conversationUrl(r))),
      narrow: () => {
        const row = selectedAgent() ?? selectedWorkspaceHeader();
        if (!row) return echo("Select an agent or a workspace header first");
        setView({
          workspace: `${row.target.label}:${row.agent.record.workspaceId}`,
        });
      },
      widen: () => setView({ machine: "all", workspace: "all", search: "" }),
      "reset-filters": () => {
        added.clear();
        setView(DEFAULT_FILTERS);
      },

      "refresh-all": (arg) => refreshShown(hasPrefixArg(arg)),
      "show-all": () => showPreset("all"),
      "show-open": () => showPreset("open"),
      "show-turn": () => showPreset("turn"),
      "show-done": () => showPreset("done"),
      "show-you": () => showPreset("you"),
      "chip-blocked": (arg) => toggleChip("blocked", hasPrefixArg(arg)),
      "chip-working": (arg) => toggleChip("working", hasPrefixArg(arg)),
      "chip-needs_you": (arg) => toggleChip("needs_you", hasPrefixArg(arg)),
      "chip-in_progress": (arg) => toggleChip("in_progress", hasPrefixArg(arg)),
      "chip-done": (arg) => toggleChip("done", hasPrefixArg(arg)),
      "chip-unsummarized": (arg) =>
        toggleChip("unsummarized", hasPrefixArg(arg)),
      "chip-silenced": (arg) => toggleChip("silenced", hasPrefixArg(arg)),
      "unread-only": () => setView({ unreadOnly: !view.unreadOnly }),
      "hide-stale": () => setView({ hideStale: !view.hideStale }),
      compact: () => setView({ compact: !view.compact }),
      "show-cache": () => setView({ showCache: !view.showCache }),
      "keep-branches": () => setView({ keepBranches: !view.keepBranches }),
      "cache-only": () => setView({ cacheOnly: !view.cacheOnly }),
      "waits-only": () => setView({ waitsOnly: !view.waitsOnly }),
      "sort-cache": () =>
        setView({
          sort: view.sort === "cache" ? DEFAULT_FILTERS.sort : "cache",
        }),
      "filter-label": () => filterByLabel(),
      "group-by": () =>
        pickOption(groupItems().slice(0, GROUPS.length), "Group by", signal),
      "toggle-group": () =>
        setView({
          group: view.group === "workspace" ? "none" : "workspace",
        }),
      "sort-by": () =>
        pickOption(sortItems().slice(0, SORTS.length), "Sort by", signal),
      search: () => byId<HTMLInputElement>("q").select(),
      pins: openAllPins,
      "list-notes": openAllNotes,

      send: () => agentPanel.send(),
      steer: () => agentPanel.steer(),
      "answer-question": () => agentPanel.answerQuestion(),
      newline: (arg) => agentPanel.newline(arg),
      ...agentPanel.immediateSend,
      // Opens the prompt in the editor, or cancels where a config binds a cancel key to it.
      edit: () => {
        if (!agentPanel.edit()) cancel();
      },
      "search-prompts": () => agentPanel.searchPrompts(),
      "insert-conversation": () => agentPanel.insertConversation(),
      "previous-sent-prompt": () => agentPanel.stepSentPrompts(1),
      "next-sent-prompt": () => agentPanel.stepSentPrompts(-1),
      "stage-prompt": () => agentPanel.stagePrompt(),
      "pop-staged-prompt": () => agentPanel.popStagedPrompt(),
      "take-out-queued": () => agentPanel.takeOutQueued(),
      "complete-word": () => agentPanel.completeWord(),
      "complete-file": () => agentPanel.completeFile(),
      ...agentPanel.copilot,
      "insert-snippet": () => agentPanel.insertSnippet(),
      "new-snippet": () => agentPanel.newSnippet(),
      "insert-note-links": () => agentPanel.insertNoteLinks(),
      indent: () => agentPanel.shiftLines("in"),
      outdent: () => agentPanel.shiftLines("out"),
      "next-agent": (arg) => stepPanel("next-agent", arg),
      "previous-agent": (arg) => stepPanel("previous-agent", arg),
    };

    /** The selected row's copy button, which then says "Copied". */
    const copyButtonOf = (
      act: "copy-agent-id" | "copy-session" | "copy-folder",
    ) =>
      byId("rows").querySelector<HTMLElement>(
        `tr.selected [data-act="${act}"]`,
      );

    /**
     * The palette's entries after the commands: one per choice of the settings
     * without keys of their own.
     */
    function paletteEntries(): PaletteEntry[] {
      const SORT_DOCS: Record<Sort, string> = {
        "date-desc": "Sort by newest activity",
        "date-asc": "Sort by oldest activity",
        "age-desc": "Sort by oldest agent",
        "age-asc": "Sort by newest agent",
        status: "Sort by status",
        workspace: "Sort by workspace",
        "workspace-order": "Sort by workspace order",
        "workspace-activity": "Sort by workspace activity",
        cache: "Sort by the prompt cache's time left, the soonest first",
      };
      const entries: PaletteEntry[] = [
        ...GROUPS.map((group) => ({
          label: `view-group-by-${group}`,
          doc:
            group === "none"
              ? "Ungroup overview"
              : `Group by ${GROUP_NAMES[group].toLowerCase()}`,
          section: "Settings & Quick Filters",
          run: () => setView({ group }),
        })),
        ...SORTS.map((sort) => ({
          label: `view-sort-by-${sort}`,
          doc: SORT_DOCS[sort],
          section: "Settings & Quick Filters",
          run: () => setView({ sort }),
        })),
        ...machineItems().map((item) => {
          const all = item.label === "All machines";
          return {
            label: all
              ? "view-machine-all"
              : `view-machine-${commandSlug(item.label)}`,
            doc: all ? "Show all machines" : `Filter to machine ${item.label}`,
            section: "Settings & Quick Filters",
            run: item.run,
          };
        }),
        ...workspaceItems().map((item) => {
          const all = item.label === "All workspaces";
          return {
            label: all
              ? "view-workspace-all"
              : `view-workspace-${commandSlug(item.label)}`,
            doc: all
              ? "Show all workspaces"
              : `Filter to workspace ${item.label}`,
            section: "Settings & Quick Filters",
            run: item.run,
          };
        }),
        ...THEMES.map((theme) => ({
          label: `config-theme-${theme}`,
          doc: `Set theme to ${theme}`,
          section: "Settings & Quick Filters",
          run: () => pickTheme(theme),
        })),
      ];
      const switches: [
        name: string,
        onDoc: string,
        offDoc: string,
        now: boolean,
        set: (on: boolean) => void,
      ][] = [
        [
          "config-force-refresh",
          "Enable force refresh",
          "Disable force refresh",
          force,
          (on) => {
            force = on;
            update();
          },
        ],
        [
          "config-sub-agents",
          "Show sub-agents",
          "Hide sub-agents",
          store.settings.showSubAgents,
          (on) => setSetting("showSubAgents", on),
        ],
        [
          "config-auto-summaries",
          "Enable auto summaries",
          "Disable auto summaries",
          store.settings.autoSummaries,
          (on) => setSetting("autoSummaries", on),
        ],
      ];
      for (const [name, onDoc, offDoc, now, set] of switches) {
        for (const on of [true, false]) {
          entries.push({
            label: `${name}-${on ? "on" : "off"}`,
            doc: on ? onDoc : offDoc,
            section: "Settings & Quick Filters",
            run: () => {
              if (now !== on) set(on);
            },
          });
        }
      }
      const silenced = [...targets.values()].some((t) =>
        [...t.agents.values()].some((a) => a.silenced),
      );
      if (silenced)
        entries.push({
          label: "agent-unsilence-all",
          doc: "Unsilence all agents",
          section: "Agents",
          run: unsilenceAll,
        });
      entries.push(
        {
          label: "agent-resume-by-id",
          doc: "Resume session by ID",
          section: "Agents",
          run: askSession,
        },
        {
          label: "label-rename",
          doc: "Rename label everywhere",
          section: "Labels",
          run: () => renameLabel(notice, labelsInUse(), fixLabelFilters),
        },
        {
          label: "label-remove",
          doc: "Remove label everywhere",
          section: "Labels",
          run: () =>
            removeLabel(notice, labelsInUse(), (l) => fixLabelFilters(l, null)),
        },
        {
          label: "copy-view-url",
          doc: "Copy current view URL",
          section: "Copy",
          run: () => copy(location.href),
        },
      );
      return entries;
    }

    const {
      bindKeys,
      keyOf,
      moveSelection,
      recenter,
      runCommand,
      select,
      selectedItem,
      shownItems,
      updateSelection,
    } = registerKeys(
      root,
      {
        table: OVERVIEW,
        place,
        run: RUN,
        items: "#rows tr[data-key]",
        panel: byId("panel"),
        onSelect,
        focusPanel: () => {
          if (!panel) return false;
          agentPanel.focus();
          return true;
        },
        closePanel: () => {
          if (!panel) return false;
          closePanel();
          return true;
        },
        clearMarks: () => clearAllMarks(),
        selectAll: markAllVisible,
        // The Start dialog: an agent button's key presses it, but not in a text
        // field, where letters type. C-g cancels.
        // The Close dialog: y confirms, n and C-g cancel. The Fork dialog: C-g
        // cancels.
        dialogKey: (name) => {
          if (startDialog.open) {
            const typing =
              document.activeElement instanceof HTMLInputElement ||
              document.activeElement instanceof HTMLSelectElement;
            const button = typing
              ? null
              : startDialog.querySelector<HTMLButtonElement>(
                  `button[data-key="${CSS.escape(name)}"]`,
                );
            if (button) button.click();
            else if (name === "C-g") startDialog.close();
            return !!button || name === "C-g";
          }
          return (
            envrcDialogKey(name) || forkDialogKey(name) || closeDialogKey(name)
          );
        },
        paletteEntries,
        checked: (command) =>
          (
            ({
              "show-cache": view.showCache,
              compact: view.compact,
              "keep-branches": view.keepBranches,
              "cache-only": view.cacheOnly,
              "waits-only": view.waitsOnly,
              "sort-cache": view.sort === "cache",
            }) as Record<string, boolean | undefined>
          )[command],
        helpNote:
          "In the Close dialog, y confirms and n cancels. In the Start dialog, each profile's key starts it outside the text fields, and RET in a text field starts the first one, config.yaml's default-agent.",
      },
      signal,
    );
    // The keys that the frame saw last. A change of config.yaml binds them again.
    bindKeys(savedKeys("overview"), savedKeys("palette"));
    if (store.config)
      showProfiles(store.config.profiles, store.config.defaultAgent);

    // The menu hangs from the document, so it goes with the view.
    signal.addEventListener("abort", () => {
      if (menuFor) closeMenu(false);
    });

    const shows: Shows = {
      root,
      view: () => view,
      render: () => render(),
      changed: (change) => {
        // A saved filter for a machine or workspace that is gone would hide
        // every agent. A machine's workspaces come with its first snapshot,
        // after the state, and before the state the store has no machines.
        if (store.loaded) {
          const infos = [...targets.values()].map((t) => t.info);
          if (view.machine !== "all" && !findMachine(infos, view.machine))
            view.machine = "all";
          if (!workspaceFilterStands(infos, view.workspace))
            view.workspace = "all";
        }
        if (change?.type === "config") {
          agentPanel.setHeight(change.config.conversation.promptHeight);
          bindKeys(change.config.keys.overview, change.config.keys.palette);
          showProfiles(change.config.profiles, change.config.defaultAgent);
        }
        scheduleRender();
        if (change?.type === "state")
          void restoreOnce().finally(restoredView.resolve);
      },
      fixLabelFilter,
    };
    views.add(shows);
    signal.addEventListener("abort", () => views.delete(shows));

    render();
    // A view after the first state shows it at once. Before, the state's
    // arrival restores (changed).
    if (store.loaded) void restoreOnce().finally(restoredView.resolve);

    return {
      restored: restoredView.promise,
      snapshot: (): Saved => ({
        panel:
          panel?.kind === "agent"
            ? { machine: panel.machine, pane: panel.pane }
            : null,
      }),
    };
  }

  return {
    title: () => "All My Agents",
    view: openView,
    // The settings of the view in the window that takes the keys, the one
    // whose buffer the frame asks.
    live: () => ({
      view: [...views].find((shown) => inActiveWindow(shown.root))?.view(),
      settings: store.settings,
      targets,
    }),
    // The filters live in the address and the window's memory.
    snapshot: () => undefined,
    changed,
  };
}
