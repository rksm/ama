// The agent conversation page at /agents/<machine label>/<pane>. It follows
// the agent's live stream (LiveMessage in src/server/conversation.ts), loads
// the parts of the transcript that come near the view, and loads a whole
// transcript line on request. It holds the newest page first, and a gap
// stands for each part between loaded parts that it did not load yet. On
// Robert's word, it loads all of them (loadAll).
//
// At /closed/<machine>/<id>, the page shows a closed agent read-only: it loads the
// entry for the header and the newest page once, and opens no live stream.
// Older pages and whole lines load as for a listed agent. At
// /agents/<machine label>/<pane>/subagents/<id>, it shows one of the agent's
// subagents read-only in the same way. The agent's list of subagents names
// it in the header.
//
// The page keeps the entries it loaded and derives the blocks from all of
// them on each change (blocks.ts), so every way an entry arrives takes one
// path. A block whose entries are the same objects keeps its DOM node, and
// nodes that stay never move. So open blocks stay open, and the browser's
// scroll anchoring keeps the view still when entries appear above it.
//
// Transcripts hold text that an attacker can shape. Everything goes in as
// text, except Markdown, which goes through markdown.ts.
//
// It is a page module as frame.ts says. openConversation opens the buffer
// of an address once per tab: the entries, the gaps, the live
// stream, the agent, the folds, the notice, the sent marks, the streamed
// reply, and the read mark. Each window that shows it builds a view of it
// (mountView), with its own nodes, selection, scroll and follow of the
// bottom, keys, prompt panel, block editor, and dialogs. The buffer's state
// functions change its state and call update, which renders every view
// (see frame.ts and BRIEF.org, "Frame and buffers").

import type { Link } from "../ai/summary.ts";
import { lostCost } from "../conversation/cache.ts";
import {
  type CacheMiss,
  type Entry,
  type Image,
  imageFromUrl,
  type Merge,
  markMerged,
  rewindRanges,
  viewPrefix,
} from "../conversation/entries.ts";
import {
  harnessName,
  readBranchStart,
  sideName,
} from "../conversation/marker.ts";
import type { StintStart } from "../conversation/read.ts";
import type { Subagent } from "../conversation/subagents.ts";
import type { BackgroundTask, Tasks } from "../conversation/tasks.ts";
import type {
  LineEntries,
  LiveMessage,
  OlderPage,
  Outline,
  SubagentList,
  TaskOutput,
} from "../server/conversation.ts";
import type { ModelsAnswer, ProfileModels } from "../server/models.ts";
import type { ModelChoice } from "../server/programs.ts";
import type {
  AgentView,
  Change,
  ManualStatus,
  State,
} from "../server/state.ts";
import {
  artifactsIn,
  artifactUrl,
  type FrameMessage,
} from "../shared/artifacts.ts";
import { errorMessage } from "../shared/errors.ts";
import type { SideExchange } from "../shared/side.ts";
import type { ReadMessage } from "../view/agent-messages.ts";
import type { BranchJson, FamilyJson } from "../view/branches.ts";
import {
  type ClosedAgentJson,
  closedApiPath,
  cutOffText,
} from "../view/closed.ts";
import { setsCompactWindow } from "../view/compact-window.ts";
import {
  canKeepWarm,
  formatKeepWarmLeft,
  isKeepingWarm,
  nextKeepWarmPingAt,
} from "../view/keep-warm.ts";
import type { ProgressEntry } from "../view/meta.ts";
import type { Pin } from "../view/pins.ts";
import {
  formatCooldownLeft,
  hasPolicy,
  policyBadgeText,
  policyCooldownRemaining,
  policySummaryLines,
} from "../view/policy.ts";
import { readPrompt } from "../view/prompt.ts";
import {
  modelQuota,
  poolName,
  quotaTime,
  shownWindow,
  snapshotPrice,
  windowLabel,
  windowShort,
} from "../view/quota.ts";
import { fmt } from "../view/stats.ts";
import { resolveSwarmRoots, swarmAddress } from "../view/swarms.ts";
import {
  age,
  buildView,
  cacheClock,
  cacheLeftText,
  cacheState,
  canMarkUnread,
  closedAddress,
  contextTitle,
  countLabels,
  DEFAULT_FILTERS,
  findMachine,
  isUnread,
  MANUAL_STATUSES,
  STATUS,
  shortFolder,
  shortModel,
  stateLabel,
  statusOf,
  when,
} from "../view/view.ts";
import {
  byText,
  readFiredPrompt,
  type Wait,
  waitLine,
  waitText,
  waitTitle,
} from "../view/waits.ts";
import {
  agentMarkdownLink,
  blockLink,
  blockOfHash,
  blockPart,
  logBufferPath,
  markdownLink,
  noteLink,
  agentAddress as resolveAgentAddress,
} from "./agent-links.ts";
import {
  act,
  agentUrl,
  createAgentPanel,
  createTextEditor,
  type Prompt,
  postJson,
  type TextEditor,
} from "./agent-panel.ts";
import { renderAnsi } from "./ansi.ts";
import { appBridge } from "./app-bridge.ts";
import { startAvy } from "./avy-ui.ts";
import {
  type ArtifactBlock,
  blockAddress,
  blockAt,
  blocks,
  blockWhat,
  type CallBlock,
  clock,
  copyText,
  countLabel,
  dropped,
  type EntryBlock,
  entriesOf,
  type ItemBlock,
  keyOf,
  localRewind,
  pendingRewindPrompt,
  rewindLabel,
  runLabel,
  size,
} from "./blocks.ts";
import {
  type BranchAt,
  onReset,
  openBranchMenu,
  openMergeMenu,
  openSideMenu,
  pendingReset,
  resetBranch,
  takeReset,
} from "./branch-commands.ts";
import {
  branchesLeaving,
  branchLine,
  chip,
  parentName,
  sharedBefore,
  turnWords,
} from "./branch-page.ts";
import { bufferOf, hasTextSelection, readPlace } from "./buffers.ts";
import { missText } from "./cache-miss.ts";
import type { SavedCardEdit } from "./card-edit.ts";
import { createCards } from "./cards.ts";
import { minimizeClippy } from "./clippy.ts";
import {
  askClose,
  type CloseMode,
  cancelCleanup,
  closeDialogKey,
} from "./close-dialog.ts";
import { compactWindowAgent } from "./compact-window-dialog.ts";
import { askConfirm } from "./confirm-dialog.ts";
import { branchCommands } from "./conversation-branches.ts";
import {
  type DockManual,
  type DockPane,
  type DragPaneState,
  dragDockPane,
  hardDockMaxHeight,
  planDock,
  type ResizablePane,
} from "./dock-height.ts";
import {
  alignInlineEditor,
  alignRendered,
  blurEditor,
  editorAnchor,
  focusEditor,
  renderedAnchor,
} from "./edit-place.ts";
import { envrcDialogKey } from "./envrc-dialog.ts";
import { askFamilyOf, watchFamily } from "./family.ts";
import { askFork, forkDialogKey } from "./fork-dialog.ts";
import {
  type BufferHandle,
  displayOtherWindow,
  followAgent,
  followLink,
  go,
  inActiveWindow,
  killBufferOf,
  remember,
  remount,
  replaceIn,
  setAddress,
  tabView,
  type ViewHandle,
  type ViewStart,
} from "./frame.ts";
import {
  ACCEPT_BUTTON,
  bindReferences,
  CLEANUP_TITLE,
  cleanupLabel,
  ICONS,
  UNREAD_TITLE,
} from "./html.ts";
import {
  type CursorText,
  cancel,
  checkedCount,
  copyToClipboard,
  fieldText,
  openLinks,
  PASS,
  placeOf,
  type Run,
  registerKeys,
  restoreDialog,
  setEchoBottom,
  echo as showEcho,
  showTitle,
} from "./keyboard.ts";
import {
  CONVERSATION,
  COPILOT,
  hasPrefixArg,
  keyName,
  type PrefixArg,
} from "./keys.ts";
import { editLabels } from "./labels.ts";
import { type LogPart, logPart } from "./log.ts";
import * as markdown from "./markdown.ts";
import { mapMarkdown } from "./markdown-map.ts";
import { issueBadge, issuesOf } from "./mcp.ts";
import { managesMcp, openAgentMcpDialog } from "./mcp-dialog.ts";
import { closeMenu, type MenuItem, menuAnchor, showMenu } from "./menu.ts";
import { createMergeBox } from "./merge-box.ts";
import { movePlace } from "./notes-places.ts";
import { openActions, openPalette } from "./palette.ts";
import { notePins } from "./pin-note.ts";
import {
  createPinBox,
  firstWords,
  notifyPins,
  onPins,
  type PinItem,
} from "./pins.ts";
import { createPoint } from "./point.ts";
import { openPolicyDialog } from "./policy-dialog.ts";
import {
  createProgressDrawer,
  type ProgressDrawer,
  type ProgressPlace,
} from "./progress.ts";
import { requestQuota } from "./quota.ts";
import { quoteText } from "./quote.ts";
import { mountRadar, type RadarRow, radarRows } from "./radar.ts";
import {
  askResumeFolder,
  openResume,
  resumeClosed,
  resumeCommand,
} from "./resume.ts";
import { watchRoutinesDetail } from "./routines-actions.ts";
import { allowForRoutine, runBlocks } from "./routines-run.ts";
import {
  changeFolder,
  keepWarmAgent,
  moveAgent,
  newConversation,
  renameAgent,
  restartAgent,
  switchMode,
} from "./runner-actions.ts";
import {
  isAtBottom,
  type ScrollPlace,
  scrolledDown,
  scrollPlace,
} from "./scroll-follow.ts";
import { unrecorded, withoutSent } from "./sent.ts";
import { exchangeText, sideExchangeOf, sideOpen } from "./side.ts";
import { openSkillFiles } from "./skill-files.ts";
import {
  savedCompletion,
  savedFocusPrompt,
  savedKeys,
  savedOpenFiles,
  savedPromptHeight,
  savedQuotaWindow,
  savedScrollToBottomOnSend,
  savedShowThinking,
  savedShowTools,
  saveView,
  showSavedColumn,
} from "./start.ts";
import { setUnread, store } from "./store.ts";
import { openStream } from "./stream.ts";
import { nextReply, type Streamed, shownReply } from "./streamed.ts";
import { subagentRows } from "./subagents.ts";
import { askSwitch, switchDialogKey } from "./switch-dialog.ts";
import { followTiedNotes } from "./tied-notes.ts";
import { timerMs } from "./timers.ts";

// In Clippy's box, the address has the argument ?box (clippy.ts), and the
// view is compact: its mode line is the box's bar, with minimize and close,
// and the way back, the folder, the summary, and the keys' hints go
// (conversation.css). The model and the context stay in the bar, also in a
// narrow box, and the tab's title follows the layout's window. The buffer
// starts with its tool calls folded.
//
// The buffer's markup. It lives here, next to the code that fills it, and
// goes into the script's bundle, so that a change to it reaches an open
// page with the next live reload.
const MARKUP = `
<!-- The mode line (BRIEF.org, "Agent conversation page"): where the agent is and its state. Each segment opens or does what it names. conversation.ts fills it. -->
<header class="page-head">
  <nav class="mode-line" aria-label="Agent">
    <div class="zone where">
      <a href="/" class="segment back" id="back" title="All agents (q)" aria-label="All agents">◀</a>
      <button type="button" class="segment name" id="name" aria-haspopup="menu" aria-expanded="false" title="Details: workspace, tab, ID, machine, folder, and labels">
        <span class="workspace wide clip" id="workspace"></span>
        <h1 class="title clip" id="title">Agent conversation</h1>
        <span class="labels wide clip" id="labels"></span>
        <span class="drop">▾</span>
      </button>
      <button type="button" class="segment status" id="status" aria-haspopup="menu" aria-expanded="false" title="Set the status" disabled></button>
      <!-- On a phone / touch screen only (conversation.css): Unread, Collapse/Expand all, and Commands. -->
      <button type="button" class="segment" id="unread" data-command="mark-unread" title="Mark unread and go back" hidden>Unread</button>
      <button type="button" class="segment" id="fold-all" hidden></button>
      <button type="button" class="segment" id="commands" data-command="palette" title="The command palette">Commands</button>
    </div>
    <div class="zone quiet facts">
      <button type="button" class="segment" id="model" aria-haspopup="menu" aria-expanded="false" title="Switch the model and the effort (m)" hidden></button>
      <!-- The agent's MCP servers (mcp-dialog.ts). It names the servers that need a sign-in or failed. -->
      <button type="button" class="segment mcp-issues" id="mcp" data-command="manage-mcp" title="Manage the agent's MCP servers" hidden>MCP<span class="mcp-detail"></span></button>
      <!-- The agent's notes (cards.ts): a click shows them beside their blocks, or hides them. -->
      <button type="button" class="segment toggle" id="notes" data-command="toggle-margin" title="Show the notes beside their blocks, or hide them (C-c n b)" hidden></button>
      <!-- A click sets a Claude agent's auto-compact window (compact-window-dialog.ts). -->
      <button type="button" class="segment" id="context" data-command="compact-window" hidden></button>
      <button type="button" class="segment" id="cache" data-command="keep-warm" hidden></button>
      <button type="button" class="segment policy-segment" id="policy" data-command="policy" hidden></button>
      <button type="button" class="segment" id="quota" aria-haspopup="menu" aria-expanded="false" hidden></button>
      <span class="segment" id="cost" hidden></span>
      <!-- The agent's waits (ama wait): a click cancels one, as C-c w does. -->
      <button type="button" class="segment" id="waits" data-command="cancel-wait" aria-haspopup="menu" aria-expanded="false" hidden><span class="wait-head"></span><span class="wait-text muted"></span> <span class="drop">▾</span></button>
      <button type="button" class="segment" id="subagents-button" popovertarget="subagents" aria-haspopup="menu" title="List the subagents (s)" hidden></button>
      <a class="segment" id="swarm-link" hidden></a>
      <span class="spacer"></span>
      <!-- While the whole conversation loads (loadAll): how much of it came, and a button that stops the load. -->
      <span class="segment" id="load-all" role="status" hidden>Loading <span class="gauge"><span></span></span><span id="load-all-size"></span></span>
      <button type="button" class="segment" id="load-all-cancel" data-command="load-all" title="Stop loading. The parts that loaded stay." hidden>Cancel</button>
      <span class="segment connection" id="connection" title="The live stream is down. The page opens it again." hidden>reconnecting…</span>
      <button type="button" class="segment folder" id="folder" hidden><span class="path clip" id="folder-path"></span><span class="path" id="folder-short"></span></button>
      <!-- In Clippy's box only (clippy.ts): the mode line is the box's bar. -->
      <button type="button" class="segment box-only" data-command="clippy" title="Minimize Clippy (C-c c)" aria-label="Minimize Clippy">–</button>
      <button type="button" class="segment box-only" data-command="clippy-close" title="Close Clippy: its agent ends" aria-label="Close Clippy">✕</button>
    </div>
  </nav>
  <!-- The header line: the summary, with its time in the gutter, which refreshes it. t s hides it. -->
  <section class="header-line" id="header-line" aria-label="Summary">
    <button type="button" class="gutter" id="summary-time"></button>
    <div id="summary" class="summary"></div>
    <div class="summary-actions">
      <button type="button" id="progress-button" class="progress-button" data-command="show-progress" aria-expanded="false" hidden>Progress</button>
    </div>
  </section>
  <p id="notice" class="notice toast" role="status"></p>
</header>
<main>
  <!-- A routine's run: what woke it (routines-run.ts). -->
  <section id="run-woke" class="run-block" aria-label="What woke the run" hidden></section>
  <div id="top"></div>
  <!-- The notes on the whole conversation, as cards above its first block (cards.ts). -->
  <div id="conversation-notes" class="card-row" hidden></div>
  <div id="entries"></div>
  <div id="streamed"></div>
  <div id="sent"></div>
  <div id="tasks" class="tasks-panel"></div>
  <!-- A routine's run: its verdict (routines-run.ts). -->
  <section id="run-verdict" class="run-block" aria-label="The run's verdict" hidden></section>
  <p id="end" class="end" role="status"></p>
  <!-- The selected block's commands, in the right margin beside it (conversation.css), or after its cards there (cards.ts). -->
  <nav class="block-commands" aria-label="The selected block">
    <button type="button" class="pin" data-command="pin-block">pin <kbd data-key="pin-block"></kbd></button>
    <button type="button" class="note" data-command="note-block">note <kbd data-key="note-block"></kbd></button>
    <button type="button" data-command="copy-block">copy <kbd data-key="copy-block"></kbd></button>
    <button type="button" class="edit" data-command="edit-block">edit <kbd data-key="edit-block"></kbd></button>
    <button type="button" data-command="view-block">view <kbd data-key="view-block"></kbd></button>
    <button type="button" data-command="open-link">open a file <kbd data-key="open-link"></kbd></button>
  </nav>
</main>
<!-- Shows while new entries came below and the page does not follow the bottom (conversation.ts). A click goes there (toBottom), as M-> does. -->
<button type="button" id="new-below" hidden>↓ New below <kbd data-key="last-block"></kbd></button>
<!-- The radar (radar.ts): a row per prompt of the conversation, beside the scrollbar. A click goes to the prompt. -->
<nav id="radar" class="radar" aria-label="Prompts" hidden></nav>
<!-- The prompt form or the question form of agent-panel.ts. It shows while the agent lives. -->
<div id="dock" class="dock" hidden>
  <!-- A quota window of the agent's pool near its limit, or a pool that no account serves (renderQuota). -->
  <p id="quota-warning" class="quota-warning" role="status" hidden></p>
  <!-- On a phone, the model, the context, the quota, and the subagents move here, above the prompt box (placeFacts in conversation.ts). -->
  <nav class="mode-line" id="dock-line" aria-label="Model and context"></nav>
  <!-- The keys of the prompt box, and the page's commands and keys. conversation.ts names the keys as they bind, and RET's as immediate-send has it. -->
  <div class="hints">
    <span class="keys"><kbd id="send-key"></kbd> send <span class="wide"><kbd id="newline-key"></kbd> newline</span> <kbd data-key="generate-recommended-reply"></kbd> reply <span class="wide"><kbd data-key="search-prompts"></kbd> history</span></span>
    <span class="commands">
      <button type="button" class="hint" data-command="palette" title="The command palette">Commands <kbd data-key="palette"></kbd></button>
      <button type="button" class="hint" data-command="help" title="All keys of this page">Keys <kbd data-key="help"></kbd></button>
    </span>
  </div>
</div>
<!-- The confirmation of a rewind to a prompt (conversation.ts). The Files choice shows for Claude only. -->
<dialog id="rewind-dialog" class="modal confirm" aria-labelledby="rewind-title">
  <form method="dialog">
    <strong id="rewind-title">Rewind to this prompt?</strong>
    <p id="rewind-prompt" class="close-work"></p>
    <p id="rewind-drops"></p>
    <fieldset id="rewind-files">
      <legend>Files</legend>
      <label><input type="radio" name="files" value="keep" checked /> Keep the files as they are</label>
      <label><input type="radio" name="files" value="restore" /> Also restore the files Claude edited since then</label>
    </fieldset>
    <p id="rewind-files-note">The files stay as they are.</p>
    <p id="rewind-stop">The agent works. Rewind stops it first.</p>
    <div class="panel-row">
      <button type="submit" value="cancel" autofocus>Cancel</button>
      <button type="submit" value="rewind" class="danger">Rewind</button>
    </div>
  </form>
</dialog>
<!-- The list of the agent's subagents. Its segment in the mode line opens it. -->
<div id="subagents" class="subagents" popover></div>
`;

/** How long after its first agent message a page looks for the focus, which Firefox can give without a focus event. */
const OPEN_FOCUS_MS = 3_000;
/** How long a passing notice shows. */
const NOTICE_MS = 6_000;

/**
 * The steps that shorten a conversation's mode line where it would take two
 * lines, in their order (fitBar, conversation.css): the context's token
 * counts and the cache's warm time, the words "context" and "cache", the
 * quota's and session cost's words, the MCP issues' words (or the MCP button
 * without issues), and the gauges and the cold cache's tokens and cost go;
 * the folder shows its last part; the workspace goes; the model drops its
 * effort, and then shows its name short; the labels go; the status drops the
 * agent's state, as on a phone; the cache's segment goes; and the agent's
 * name ends in an ellipsis.
 */
const FIT_STEPS = [
  "waits",
  "tokens",
  "context",
  "quota",
  "mcp",
  "gauge",
  "folder",
  "workspace",
  "effort",
  "model",
  "labels",
  "status",
  "cache",
  "name",
] as const;

function el<K extends keyof HTMLElementTagNameMap>(
  tagName: K,
  className = "",
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tagName);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

/**
 * About how tall a prompt's or a reply's block is before it lays out: a
 * line of the column takes LINE_PX for each `lineChars` characters, and an
 * empty line, a paragraph's gap, half of that. Other blocks keep the
 * stylesheet's 32 px, as most are a folded line. With 32 px for all, the
 * scrollbar of a long transcript told a third of its height.
 */
function likelyHeight(block: ItemBlock, lineChars = LINE_CHARS): number | null {
  if (block.kind !== "entry") return null;
  const { entry } = block;
  if (entry.kind !== "prompt" && entry.kind !== "reply") return null;
  let lines = 0;
  for (const line of entry.text.split("\n"))
    lines += line.trim() ? Math.ceil(line.length / lineChars) : 0.5;
  return Math.round(BLOCK_PX + lines * LINE_PX);
}
const LINE_CHARS = 84;
const CHAR_PX = 680 / LINE_CHARS;
const MIN_LINE_CHARS = 24;
const LINE_PX = 25;
const BLOCK_PX = 30;
/**
 * Whether the browser supports CSS scroll anchoring. Browsers without it
 * (Safari / iOS WebKit) shift the scroll whenever an off-screen block above
 * the view switches from its `content-visibility: auto` estimate to its real
 * height, so conversation.css enables `content-visibility: auto` only where
 * scroll anchoring is supported.
 */
const supportsScrollAnchor =
  typeof CSS !== "undefined" &&
  typeof CSS.supports === "function" &&
  CSS.supports("overflow-anchor", "auto");

/** A div with HTML from markdown.ts. */
function html(className: string, content: string): HTMLElement {
  const node = el("div", className);
  node.innerHTML = content;
  return node;
}

/** Opens the conversation buffer of the address (frame.ts, Open). */
export function openConversation(
  address: URL,
  signal: AbortSignal,
  saved: unknown,
): BufferHandle {
  const [section, ...names] = address.pathname
    .split("/")
    .slice(1)
    .map(decodeURIComponent);
  /** Whether the page shows a closed agent at /closed/<machine>/<id>. */
  const closed = section === "closed";
  const [machine = "", pane = ""] = names;
  /** The ID at /agents/<machine>/<pane>/subagents/<id>, or null on any other page. */
  const subagentId =
    !closed && names[2] === "subagents" ? (names[3] ?? "") : null;
  /** A closed agent's page and a subagent's page have no live stream, prompt panel, or terminal. */
  const readOnly = closed || subagentId !== null;
  /** The closed agent's API path. A GET of it answers the entry. */
  const closedBase = closedApiPath(machine, pane);
  const api = (action: string) =>
    closed
      ? closedApiPath(machine, pane, action)
      : subagentId !== null
        ? agentUrl(
            machine,
            pane,
            `subagents/${encodeURIComponent(subagentId)}/${action}`,
          )
        : agentUrl(machine, pane, action);
  /** The agent's page, or with more parts a page below it, such as a subagent's. */
  const agentPage = (...parts: string[]) =>
    `/agents/${[machine, pane, ...parts].map(encodeURIComponent).join("/")}`;

  // ---------------------------------------------------------------------------
  // State

  /**
   * Whether the overview opened the page for an agent that Robert just
   * started (openStarted in main.ts): its prompt box then takes the focus
   * also with conversation.focus-prompt false, since a new agent has nothing
   * to read yet. Only the first view's first render uses it.
   */
  let started = address.hash === "#started";

  /** The entries of the current session that the page loaded, by keyOf. */
  const entries = new Map<string, Entry>();
  /**
   * The rewind that the page made, until the transcript records one
   * (localRewind in blocks.ts). Claude and Pi record a rewind only with the
   * next prompt.
   * lessismore: it lives in the page's memory, so a reload before the next
   * prompt shows the dropped entries unfolded, with their Rewind buttons. A
   * rewind to one of them changes nothing: the server finds no such row in
   * the program's menu. Revisit when that confuses in use.
   */
  let local: {
    rewind: ReturnType<typeof localRewind>;
    /** The picked prompt's offset. The rewind can start before it (see localRewind). */
    picked: number;
    /** True when the rewound prompt was not in `entries` yet when localRewind ran. */
    waiting?: boolean;
  } | null = null;

  /**
   * Takes the rewind that a runner's record keeps until the next turn, as a
   * rewind of the page's own, so that every page shows it. Drops the page's
   * own rewind once the transcript's entries alone drop the picked prompt.
   */
  function settleLocal(): void {
    const runner = agentMessage?.agent?.record.runner;
    const kept = runner?.rewind ?? null;
    // Antigravity reuses step_index on the new branch, so bound by rewindBytes
    // there (and only without a chain, where page offsets equal file bytes).
    const keptBytes =
      agentMessage?.agent?.record.harness === "antigravity" &&
      stints.length === 0
        ? (runner?.rewindBytes ?? null)
        : null;
    const all = [...entries.values()];
    if (local && dropped(all, local.picked)) local = null;
    else if (local?.waiting) {
      const picked = local.picked;
      if (all.some((e) => e.at >= picked)) {
        // Once the rewound prompt (and any interrupt divider right after it)
        // arrives from the live stream, widen the local fold to cover them.
        local = {
          rewind: localRewind(all, picked),
          picked,
        };
      }
    }
    if (kept && !local) {
      const prompt = pendingRewindPrompt(all, kept, keptBytes);
      if (prompt) {
        local = {
          rewind: localRewind(all, prompt.at),
          picked: prompt.at,
        };
      }
    }
  }
  /** The loaded entries, with the page's own rewind. */
  const loaded = () =>
    local ? [...entries.values(), local.rewind] : [...entries.values()];
  /** The session that the last page named. Undefined before the first page. */
  let session: string | null | undefined;
  /** Counts pages. An answer that arrives after a new page belongs to the old one. */
  let epoch = 0;
  /** False when the agent has no transcript that the dashboard reads. Undefined before the first page. */
  let transcript: boolean | undefined;
  /**
   * A part of the transcript that the page did not load, between loaded
   * entries: from `start`, where a page forward goes on, or the
   * conversation's start for null, to `end`, where a page back goes on.
   * Both are line starts. The page always holds the newest page, so a gap
   * ends at a loaded entry. M-< and a jump load their own page into a gap
   * and split it, and a gap fills from the end that comes into view
   * (loadGap).
   */
  type Gap = { start: number | null; end: number };
  /** The gaps, oldest first. The first starts at null until the page holds the conversation's start. */
  let gaps: Gap[] = [];
  /** The gap before the oldest loaded entry, while the page lacks the conversation's start. */
  const topGap = () => (gaps[0]?.start === null ? gaps[0] : undefined);
  /**
   * Every prompt of the conversation, for the radar (radar.ts). Null until
   * it came, and when it cannot come, as from a machine whose ama lacks it:
   * the radar then shows the loaded prompts.
   */
  let outline: Outline | null = null;
  /**
   * After a harness switch, the conversation's stints, oldest first, as the
   * live stream's page named them: where each one's own part starts, its
   * harness, and its model. An older page names the same ones. Empty for a
   * conversation without a chain.
   */
  let stints: StintStart[] = [];
  /** The stint of the entry at `at`: the last one that starts at or before it. */
  const stintOf = (at: number) => stints.findLast((s) => s.at <= at);
  /** The stint of the entry at `at` when it is not the newest one: Rewind and Edit refuse its entries. */
  const earlierStint = (at: number) => {
    const stint = stintOf(at);
    return stint === stints.at(-1) ? undefined : stint;
  };
  /**
   * Whether the entry at `at` came with a merge, as its marker or as one of
   * the turns that a merge brought as history (markMerged): Rewind and Edit
   * refuse it.
   */
  const mergedEntry = (at: number): boolean =>
    markMerged(
      [...entries.values()].sort((a, b) => a.at - b.at || a.n - b.n),
    ).some(
      (e) =>
        e.at === at &&
        (e.merged !== undefined ||
          (e.kind === "divider" && (e.merge || e.mergeEnd) !== undefined)),
    );
  /** The gap that a page loads into now. One loads at a time. */
  let loading: Gap | null = null;
  /** Why the last load into a gap failed. Gaps then load only on a click, which tries again. */
  let gapError: string | null = null;

  type AgentMessage = Extract<LiveMessage, { type: "agent" }>;
  /** The last agent message that had an agent. When the agent goes, the header keeps it. */
  let agentMessage: AgentMessage | null = null;
  let gone = false;
  /** The agent is gone from the page, but still runs: the store hides it (LiveMessage). */
  let hidden = false;
  /** The agent's state, or null before the page knows the agent and after it is gone. */
  const agentState = () =>
    gone ? null : (agentMessage?.agent?.record.status ?? null);
  let connected = true;
  /** A read error shows until the stream opens again. */
  let readFailed = false;
  /** A closed agent's entry, once it loaded. The header then shows it. */
  let closedEntry: ClosedAgentJson | null = null;
  // Split views share the read, but each opens its own disclosure.
  let progress: { key: string; request: Promise<ProgressEntry[]> } | undefined;
  /** Whether a resume of the closed agent runs, so a second R waits for it. */
  let resumingClosed = false;
  /** The agent's subagents, as the server last listed them. On a subagent's page, the header shows its own. */
  let subagentList: SubagentList | null = null;
  /** The listed subagents by the ID of the call that started them. That call's block links to the subagent. */
  let subagentByCall = new Map<string, Subagent>();
  /** Why the last load of the list failed, or null. */
  let subagentError: string | null = null;
  /**
   * The agent's family (family.ts), for the branch menus, and on a branch's
   * page for the fold of the blocks that it shares with its parent and the
   * lines of the branches that leave (branch-page.ts), and why its last ask
   * failed.
   */
  let family: FamilyJson | null = null;
  let familyError: string | null = null;
  /** The page's own branch in its family, once the family came. */
  const ownBranch = (): BranchJson | undefined =>
    family?.branches.find((b) => b.id === pane);

  // ---------------------------------------------------------------------------
  // The live stream

  function receive(message: LiveMessage): void {
    if (message.type === "page") {
      // A reconnect can send the same session's page again.
      if (session !== undefined && message.session !== session) {
        // A harness switch adds a stint to the chain, and the page shows all
        // of the chain.
        // lessismore: a new page without its transcript names no stints, so
        // a switch whose next harness wrote no file yet reads as a new
        // session. Revisit when that shows after a switch in use.
        const next = message.page?.stints ?? [];
        const to =
          next.length > Math.max(stints.length, 1) ? next.at(-1) : undefined;
        const keep = failedFrom === session;
        failedFrom = null;
        if (!keep) {
          notice(
            to
              ? `Switched to ${sideName(to)}. The page shows the whole conversation.`
              : "A new session started. The page shows it from here on.",
          );
        }
        local = null;
        // The old session's reply would lose the entry that hides it.
        streamedReply = null;
        // The page starts over, and so do the prompts it sent and the list of
        // subagents.
        sent = [];
        subagentList = null;
        subagentByCall = new Map();
      }
      session = message.session;
      epoch++;
      entries.clear();
      pinLines.clear();
      opened.clear();
      transcript = message.page !== null;
      const before = message.page?.before ?? null;
      gaps = before === null ? [] : [{ start: null, end: before }];
      stints = message.page?.stints ?? [];
      loading = null;
      gapError = null;
      outline = null;
      if (transcript) void loadOutline();
      for (const entry of message.page?.entries ?? []) add(entry);
      settle(message.page?.entries ?? []);
      settleLocal();
      if (!readOnly) subagentError = null;
      update("page");
      // On a live agent's page, a page can hold calls that started subagents.
      // An empty page, as of an agent that has written no transcript yet,
      // comes again on each reconnect and has no subagents.
      if (!readOnly && listsSubagents() && entries.size > 0)
        void loadSubagents();
      if (!restoring) {
        restoring = true;
        void restore().finally(restoredState.resolve);
      }
    } else if (message.type === "entries") {
      for (const entry of message.entries) add(entry);
      settle(message.entries);
      settleLocal();
      update("live");
      if (startsSubagent(message.entries)) void loadSubagents();
    } else if (message.type === "agent") {
      const tasks = shownTasks();
      // A switch that failed after its compaction says why until Robert
      // dismisses it, here or in another tab (cancelSwitch).
      const was = switchFailure(agentMessage?.agent?.harnessSwitch);
      const is = switchFailure(message.agent?.harnessSwitch);
      if (is && is !== was) lastingNotice(is);
      else if (was && !is && noticeText === was) notice("");
      // A page that opens on an agent that isn't open here (closed, or on
      // another machine) checks where the agent lives now and moves its views
      // in place before showing "Gone". An agent that closes while already
      // shown keeps the settled close rule (leaveClosed).
      if (!message.agent && !agentMessage && !message.hidden) {
        live?.close();
        void tryMove(true).then((moved) => {
          if (moved || signal.aborted) return;
          agentMessage = message;
          gone = true;
          update();
        });
        return;
      }
      // An agent that the server does not list never had a view: keep the
      // message anyway, for the machine's label.
      if (message.agent || !agentMessage) agentMessage = message;
      if (!message.agent) {
        gone = true;
        hidden = message.hidden === true;
        live?.close();
      }
      // The streamed reply belongs to the turn: after it, and after the agent
      // went, as after a death, the transcript decides.
      // lessismore: a turn's end that comes before the transcript line of its
      // last message hides that reply for the moment between. Revisit when the
      // gap shows in use.
      if (!working()) streamedReply = null;
      settleTasks(tasks);
      settleLocal();
      update();
      // A page that opened on a gone agent stays, and says so, as does a page
      // whose agent the store only hides.
      if (!message.agent && agentMessage.agent && !hidden) leaveClosed();
      void markRead();
      if (!pageOpened) {
        const look = setInterval(() => void markRead(), 250);
        const stop = () => clearInterval(look);
        setTimeout(stop, timerMs("openFocus", OPEN_FOCUS_MS));
        signal.addEventListener("abort", stop);
      }
      pageOpened = true;
    } else if (message.type === "reply") {
      streamedReply = nextReply(streamedReply, message.reply);
      update("live");
    } else if (message.type === "error") {
      readFailed = true;
      notice(`Could not read the transcript: ${message.error}`, true);
    }
  }

  /** Adds an entry. One with the same place replaces the old one. */
  function add(entry: Entry): void {
    entries.set(keyOf(entry), entry);
  }

  // ---------------------------------------------------------------------------
  // Unread
  //
  // Robert reads the agent here. So the page marks an unread agent read when
  // it opens, when a turn ends, when its window becomes the active one, and
  // when Robert comes back to its tab or clicks or types on it. Each time
  // the page must be visible, its window the active one (inActiveWindow),
  // and the document must have the focus: Robert may work in another window
  // next to the page, and a live reload of a tab behind it marks nothing.
  // Firefox may focus a new page a moment after its first agent message,
  // without a focus event, so after that message the page looks for the
  // focus for OPEN_FOCUS_MS. The runner's read names the turns that the page
  // showed.

  /** The server works on a mark. A second request would only focus again. */
  let marking = false;
  /** The first agent message came: the page has opened. */
  let pageOpened = false;
  /**
   * The turn count at which C-u C-M-u marked this conversation unread while
   * staying on it. While the agent stays at or below this turn count, this
   * page does not mark it read again; a newer turn clears it.
   */
  let keptUnreadAt: number | null = null;

  async function markRead(): Promise<void> {
    const agent = gone ? null : agentMessage?.agent;
    if (readOnly || marking || !agent || !isUnread(agent)) return;
    if (keptUnreadAt !== null) {
      if ((agent.record.runner?.turns ?? 0) <= keptUnreadAt) return;
      keptUnreadAt = null;
    }
    if (document.visibilityState !== "visible" || !inActive()) return;
    if (!document.hasFocus()) return;
    marking = true;
    // A runner's agent takes the turns that the page shows, so the mark never
    // covers a turn that ended after them.
    const runner = agent.record.runner;
    const error = await act(
      machine,
      pane,
      "read",
      runner ? { turns: runner.turns } : {},
    );
    marking = false;
    if (error) notice(`Marking the agent read failed: ${error}`);
  }
  // In the capture phase, so that no handler on the page can stop them.
  for (const event of ["focus", "pointerdown", "keydown"])
    window.addEventListener(event, () => void markRead(), {
      capture: true,
      signal,
    });
  document.addEventListener("visibilitychange", () => void markRead(), {
    signal,
  });

  /** The notice's text and optional runner log link. A passing one goes when its timer ends. */
  let noticeText = "";
  let noticeLogUrl: string | null = null;
  let noticeTimer: ReturnType<typeof setTimeout> | undefined;
  function notice(
    text: string,
    persistent = false,
    logUrl: string | null = null,
  ): void {
    clearTimeout(noticeTimer);
    noticeText = text;
    noticeLogUrl = text ? logUrl : null;
    if (text && !persistent) {
      noticeTimer = setTimeout(() => notice(""), timerMs("notice", NOTICE_MS));
    }
    update();
  }
  signal.addEventListener("abort", () => clearTimeout(noticeTimer));
  /** The notice of the shared modules' errors (labels.ts, resume.ts, and the like), which stays. */
  const lastingNotice = (text: string) => notice(text, true);
  /**
   * The conversation of a failed switch of an agent that held nothing yet.
   * Its old harness starts new, and the failure's notice stays over that
   * one new session.
   * lessismore: any error of the switch's request counts as its failure, so
   * a switch that went through while its answer got lost keeps the notice
   * too. Revisit when that shows in use.
   */
  let failedFrom: string | null = null;
  const noticeOfSwitch = (text: string, from?: string) => {
    failedFrom = from ?? null;
    lastingNotice(text);
  };

  /** A failed request, with the server's error and the HTTP status. */
  class RequestError extends Error {
    constructor(
      message: string,
      readonly status: number,
    ) {
      super(message);
    }
  }

  /** GETs a JSON answer, until the buffer goes. */
  async function getJson<T>(url: string): Promise<T> {
    const res = await fetch(url, { signal });
    const reply = await res.json().catch(() => undefined);
    if (!res.ok) {
      throw new RequestError(reply?.error ?? `HTTP ${res.status}`, res.status);
    }
    return reply as T;
  }

  /**
   * What the mode line and the header line show of the page's agent. A
   * closed agent shows its entry, without the pane: its ID names nothing any
   * more. A listed agent shows the live stream's last agent message, and the
   * names in the URL until it comes. A subagent shows its label and
   * description from the agent's list of subagents, and until that loads,
   * its ID.
   */
  interface Shown {
    machine: string;
    workspace: string | null;
    pane: string | null;
    name: string;
    /** Who speaks in the replies, such as claude. */
    harness: string | null;
    labels: string[];
    /** The status's class (s-*), word, details, and title. */
    status: { kind: string; word: string; detail: string; title: string };
    summary: Node[];
    /** When the summary ran, or null. */
    summarized: number | null;
  }

  function shownAgent(): Shown {
    if (subagentId !== null) {
      const list = subagentList;
      const subagent = list?.subagents.find((s) => s.id === subagentId);
      const parent = el(
        "a",
        "",
        [list?.workspace, list?.name, pane].filter((part) => part).join(" · "),
      );
      parent.href = agentPage();
      const of = el("p", "next");
      of.append("A subagent of ", parent);
      const done = subagent?.done;
      return {
        machine: list?.machine ?? machine,
        workspace: list?.workspace ?? null,
        pane,
        name: subagent?.label || subagentId,
        harness: null,
        labels: [],
        status: {
          kind: "s-unsummarized",
          word: "Subagent",
          detail: done == null ? "" : done ? "done" : "not done",
          title: "Whether the subagent finished, when its records say",
        },
        // The description comes from the transcript, so it goes in as text.
        summary: [
          ...(subagent?.description
            ? [el("p", "work", subagent.description)]
            : []),
          of,
        ],
        summarized: null,
      };
    }
    if (closedEntry) {
      const how = closedEntry.reason;
      const at =
        closedEntry.summarizedAt && Date.parse(closedEntry.summarizedAt);
      return {
        machine: closedEntry.machine,
        workspace: closedEntry.workspaceLabel,
        pane: null,
        name: closedEntry.name || closedEntry.agent || "agent",
        harness: closedEntry.agent,
        labels: closedEntry.labels,
        status: {
          kind: "s-unsummarized",
          word: "Closed",
          detail: `${when(Date.parse(closedEntry.closedAt))}, ${how}`,
          title: "When and how the agent closed",
        },
        summary: summaryLines(closedEntry.work, closedEntry.next),
        summarized: at || null,
      };
    }
    const agent = agentMessage?.agent;
    const status = agent && !gone ? statusOf(agent) : null;
    // The agent's state, unless the status says it already, as Blocked and Working do.
    const state =
      agent && !gone
        ? stateLabel(agent.record.status, agent.record.unread)
        : "";
    const details = state && state !== status ? [state] : [];
    if (agent?.cleanup && !gone) details.push(cleanupLabel(agent.cleanup));
    const waiting = gone ? null : agent?.harnessSwitch;
    if (waiting)
      details.push(
        waiting.error === null
          ? `compacting for ${waiting.profile}`
          : `switch to ${waiting.profile} failed`,
      );
    const title = !agent
      ? ""
      : agent.cleanup
        ? `${CLEANUP_TITLE}${agent.cleanup.error ? `. Its last check failed: ${agent.cleanup.error}` : ""}`
        : waiting
          ? waiting.error === null
            ? `The agent compacts its conversation, and then moves to ${waiting.profile}. The status menu cancels the switch.`
            : switchFailure(waiting)
          : isUnread(agent)
            ? UNREAD_TITLE
            : "Set the status";
    return {
      machine: agentMessage?.machine ?? machine,
      workspace: agentMessage?.workspace ?? null,
      pane,
      name: agent?.record.name || agentMessage?.name || pane,
      harness: agent?.record.harness ?? null,
      labels: agentMessage?.labels ?? [],
      status: status
        ? {
            kind: `s-${status}`,
            word: STATUS[status].label,
            detail: details.join(", "),
            title,
          }
        : {
            kind: "s-unsummarized",
            word: gone ? "Gone" : "…",
            detail: "",
            title: gone ? "The agent is gone" : "",
          },
      summary: summaryLines(
        agent?.summary?.summary.work ?? null,
        agent?.summary?.summary.next ?? null,
      ),
      summarized: agent?.summary?.ranAt ?? null,
    };
  }

  /** Why a harness switch failed after its compaction, or "" for none. */
  function switchFailure(s: AgentView["harnessSwitch"] | undefined): string {
    return s?.error
      ? `The switch to ${s.profile} failed after the compaction: ${s.error}`
      : "";
  }

  /** The summary's work and next step, as Markdown that the summary may hold. */
  function summaryLines(work: string | null, next: string | null): Node[] {
    if (!work) return [];
    return [
      html("work", markdown.inline(work)),
      ...(next ? [html("next", markdown.inline(next))] : []),
    ];
  }
  /** The tab's title while the buffer shows: the agent and where it runs. */
  function headerTitle(): string {
    const shown = shownAgent();
    const title = [shown.name, shown.workspace ?? shown.machine]
      .filter((part) => part)
      .join(" · ");
    return title || "Agent conversation";
  }
  /** The localStorage key that holds "hidden" while C-u t s hid the header line of every conversation, and of those that open later. */
  const SUMMARY_HIDDEN = "herdr-dashboard-summary";
  function summaryHidden(): boolean {
    try {
      return localStorage.getItem(SUMMARY_HIDDEN) === "hidden";
    } catch {
      return false;
    }
  }
  /** Whether the header line shows: as before the last reload, or else as C-u t s chose last. */
  let summaryShown =
    (saved as Saved | undefined)?.summaryShown ?? !summaryHidden();
  /**
   * The channel of C-u t s, whose messages say whether the header lines
   * show. A message reaches every other conversation buffer, in this tab
   * and in the browser's other tabs, but not the buffer that sent it.
   */
  const summaryChannel = new BroadcastChannel("ama-summary");
  summaryChannel.onmessage = (e: MessageEvent<boolean>) => {
    summaryShown = e.data;
    update();
  };
  signal.addEventListener("abort", () => summaryChannel.close());
  /**
   * Shows or hides the header line of this buffer, in each of its windows,
   * as t s does. With `everywhere`, as C-u t s does, it sets every open
   * conversation's, and keeps the choice for the conversations that open
   * later.
   */
  function showSummary(show: boolean, everywhere = false): void {
    summaryShown = show;
    update();
    if (!everywhere) return;
    try {
      if (show) localStorage.removeItem(SUMMARY_HIDDEN);
      else localStorage.setItem(SUMMARY_HIDDEN, "hidden");
    } catch {
      // Without storage, the conversations that open later start shown.
    }
    summaryChannel.postMessage(show);
  }
  // ---------------------------------------------------------------------------
  // Tasks: what the panel of tasks shows open, and the outputs of the
  // background tasks (renderTasks).

  /** The lists of the tasks panel that show open, by their class: "task-list" and "background". */
  const openTaskLists = new Set<string>();
  /** The background tasks whose output shows, by ID. */
  const openOutputs = new Set<string>();
  /** The output that each background task's last read gave, by ID. */
  const outputs = new Map<string, string | null>();
  const OUTPUT_POLL_MS = 3000;

  function shownTasks(): Tasks | null {
    return gone ? null : (agentMessage?.agent?.tasks ?? null);
  }

  /**
   * The task list opens when it comes, while a task is not done, and the
   * background tasks stay closed, since that list can grow long. Then
   * Robert's toggles decide, until the list goes. `before` is the tasks
   * that showed before the agent message.
   */
  function settleTasks(before: Tasks | null): void {
    const tasks = shownTasks();
    const list = tasks?.list ?? [];
    if (!list.length) openTaskLists.delete("task-list");
    else if (!before?.list.length && list.some((t) => t.status !== "completed"))
      openTaskLists.add("task-list");
    if (!tasks?.background.length) openTaskLists.delete("background");
    // The poll reads the outputs of running tasks only, so an open output
    // reads once more when its task ends.
    for (const task of tasks?.background ?? []) {
      const was = before?.background.find((b) => b.id === task.id);
      if (openOutputs.has(task.id) && was && was.status !== task.status)
        void loadOutput(task.id);
    }
  }

  async function loadOutput(id: string): Promise<void> {
    try {
      const answer = await getJson<TaskOutput>(
        api(`background?id=${encodeURIComponent(id)}`),
      );
      outputs.set(id, answer.output);
    } catch (err) {
      // Such as a task that left the view meanwhile.
      outputs.set(id, `Could not read the output: ${errorMessage(err)}`);
    }
    update();
  }

  const outputPoll = setInterval(() => {
    if (document.visibilityState !== "visible") return;
    for (const task of shownTasks()?.background ?? []) {
      if (task.status === "running" && openOutputs.has(task.id)) {
        void loadOutput(task.id);
      }
    }
  }, OUTPUT_POLL_MS);
  signal.addEventListener("abort", () => clearInterval(outputPoll));

  // ---------------------------------------------------------------------------
  // Folds, whole lines, and gaps

  /**
   * The keys of the open folds: of each open <details>, and of each item of
   * an open run, so a block that is built again opens again, and a run stays
   * open while it grows at either end (runKey).
   */
  const opened = new Set<string>();
  /** Opens or closes folds by their keys, in `opened` or in a set of the tasks panel. */
  function setFolds(keys: string[], open: boolean, set = opened): void {
    for (const key of keys) {
      if (open) set.add(key);
      else set.delete(key);
    }
  }

  /** Whether context blocks show (see render): t c and the name's menu switch it, and each load starts without. */
  let showContext = false;
  function toggleContext(): void {
    showContext = !showContext;
    update();
  }

  /** Whether tool calls and runs of them show (see render): t t (with thinking), M-x conversation-toggle-tools, and the name's menu switch it, and each load starts with config.yaml's conversation.show-tools. Clippy's box starts without them. */
  let showTools = !address.searchParams.has("box") && savedShowTools();
  function toggleTools(): void {
    showTools = !showTools;
    update();
  }

  /** Whether thinking shows (see render): t T, t t (with tool calls), and the name's menu switch it, and each load starts with config.yaml's conversation.show-thinking. Clippy's box starts without it. */
  let showThinking = !address.searchParams.has("box") && savedShowThinking();
  function toggleThinking(): void {
    showThinking = !showThinking;
    update();
  }

  /** Hides both tool calls and thinking when either shows, and shows both when both hide (t t and the name's menu). */
  function toggleToolsAndThinking(): void {
    const next = !(showTools || showThinking);
    showTools = next;
    showThinking = next;
    update();
  }

  /** Whether agents' messages in prompts show only their sender's line and first line (messagesNode): t m and the name's menu switch it, and each load starts with them collapsed. */
  let collapseMessages = true;
  function toggleMessages(): void {
    collapseMessages = !collapseMessages;
    update();
  }

  /**
   * Loads one transcript line in full and puts its entries in place of the
   * clipped ones. With `previous`, the line before it, which holds a Codex
   * prompt's images, parses with it, and that line's entry goes. Returns
   * whether it did.
   */
  async function loadLine(at: number, previous?: number): Promise<boolean> {
    const started = epoch;
    const query = previous === undefined ? "" : `&previous=${previous}`;
    try {
      const line = await getJson<LineEntries>(api(`entry?at=${at}${query}`));
      if (started !== epoch) return false;
      // Matched by `at` alone: a full load can number the line's items
      // differently, as it lacks the Pi branch divider at the start of a line.
      // A cache miss's divider (n -1) is the reader's, not the line's, and stays.
      for (const [key, entry] of entries) {
        if (entry.n >= 0 && (entry.at === at || entry.at === previous))
          entries.delete(key);
      }
      for (const entry of line.entries) add(entry);
      update();
      return true;
    } catch (err) {
      notice(`Could not load the whole entry: ${errorMessage(err)}`);
      return false;
    }
  }

  /** The agent's pins (BRIEF.org, "Pins"). A subagent's conversation is another one, without pins. */
  const agentPins = (): Pin[] =>
    subagentId !== null
      ? []
      : (closedEntry?.pins ?? agentMessage?.agent?.pins ?? []);

  /**
   * The lines of the pins whose blocks the page did not load, for the pin
   * box, by offset: their entries, or null while one loads, and for good when
   * the conversation holds no line there, as when the pin is of another
   * conversation. A new session drops them.
   */
  const pinLines = new Map<number, Entry[] | null>();
  async function loadPinLine(at: number): Promise<void> {
    if (pinLines.has(at)) return;
    pinLines.set(at, null);
    const started = epoch;
    try {
      const line = await getJson<LineEntries>(api(`entry?at=${at}`));
      if (started !== epoch) return;
      pinLines.set(at, line.entries);
      update();
    } catch {
      // No line at that offset: the pin shows nowhere.
    }
  }

  /**
   * Loads a page into `gap`: back from its end ("back"), or forward from
   * the line at `from`, its start or a line inside it, as M-< and a jump to
   * a block do. The gap then shrinks, splits around the page, or goes.
   * Returns whether the page came; when it did not, gapError says why.
   */
  async function loadGap(gap: Gap, from: "back" | number): Promise<boolean> {
    if (loading || gone || !gaps.includes(gap)) return false;
    const started = epoch;
    loading = gap;
    gapError = null;
    update();
    const query =
      from === "back"
        ? `before=${gap.end}${gap.start === null ? "" : `&from=${gap.start}`}`
        : `after=${from}&until=${gap.end}`;
    try {
      const page = await getJson<OlderPage>(api(`conversation?${query}`));
      if (started !== epoch) return false;
      // The page's entries go in around the view, and the render keeps the
      // block in view still ("load"), after the live entries that wait for
      // the next frame went in.
      update();
      // A page back repeats the first line of the part below it, as a page
      // forward does at its end. Keep the existing entry object for any line
      // already loaded so sameEntries() preserves its laid-out DOM node (and
      // any full-line expansion) instead of rebuilding it on the boundary.
      for (const entry of page.entries) {
        if (!entries.has(keyOf(entry))) add(entry);
      }
      // A page starts where its `before` says, or at the conversation's
      // start, and a page back ends at the gap's end.
      const pageStart = page.before;
      const pageEnd = from === "back" ? gap.end : (page.end ?? gap.end);
      const above =
        pageStart !== null && (gap.start === null || pageStart > gap.start)
          ? [{ start: gap.start, end: pageStart }]
          : [];
      const below = pageEnd < gap.end ? [{ start: pageEnd, end: gap.end }] : [];
      gaps.splice(gaps.indexOf(gap), 1, ...above, ...below);
      loading = null;
      settleLocal();
      update("load");
      return true;
    } catch (err) {
      if (started !== epoch) return false;
      loading = null;
      gapError = errorMessage(err);
      update();
      return false;
    }
  }

  /** Loads the outline of the conversation for the radar. */
  async function loadOutline(): Promise<void> {
    const started = epoch;
    try {
      const answer = await getJson<Outline>(api("outline"));
      if (started !== epoch) return;
      outline = answer;
      update();
    } catch {
      // The radar shows the loaded prompts.
    }
  }

  /** Waits until no page loads into a gap. */
  async function untilLoaded(): Promise<void> {
    while (loading) await new Promise((done) => setTimeout(done, 50));
  }

  /** The load of the whole conversation while it runs (loadAll): the bytes that the gaps held at its start. */
  let loadingAll: { total: number } | null = null;
  /** The bytes of the transcript that the gaps hold. */
  const gapBytes = () =>
    gaps.reduce((sum, gap) => sum + gap.end - (gap.start ?? 0), 0);

  /**
   * Loads all of the conversation that the page lacks, a page at a time:
   * each gap back from its end, the newest gap first, as a scroll up would.
   * It ends when no gap is left, when Robert stops it (stopLoadAll), when a
   * page fails, or when a new page comes. What loaded stays.
   */
  async function loadAll(): Promise<void> {
    if (loadingAll || gone || gaps.length === 0) return;
    const run = { total: gapBytes() };
    const started = epoch;
    const going = () => loadingAll === run && started === epoch && !gone;
    loadingAll = run;
    update();
    while (going()) {
      await untilLoaded();
      const gap = gaps.at(-1);
      if (!gap || !going() || !(await loadGap(gap, "back"))) break;
    }
    if (loadingAll !== run) return;
    loadingAll = null;
    update();
    if (gapError) notice(`Could not load the whole conversation: ${gapError}`);
  }

  /** Stops the load of the whole conversation. The page that loads now still comes. */
  function stopLoadAll(): void {
    loadingAll = null;
    update();
  }

  // ---------------------------------------------------------------------------
  // The prompts that the buffer's panels sent, and the reply that the
  // harness writes now (renderSent, renderStreamed).

  /**
   * The prompts this page sent that reached the agent and that the transcript
   * has not recorded yet, with trimmed texts, oldest first. For an agent
   * without a transcript, they stay until the page reloads.
   */
  let sent: Prompt[] = [];

  /** Where the transcript stood when each prompt was sent: the highest loaded offset. */
  const sentFrom = new WeakMap<Prompt, number>();

  /** The highest offset among loaded entries, or -1. */
  function lastAt(): number {
    let max = -1;
    for (const e of entries.values()) if (e.at > max) max = e.at;
    return max;
  }

  /** The loaded entries after `from`, in transcript order: only these can record a prompt sent there. */
  function entriesAfter(from: number): Entry[] {
    const out: Entry[] = [];
    for (const e of entries.values()) if (e.at > from) out.push(e);
    return out.sort((a, b) => a.at - b.at || a.n - b.n);
  }

  /**
   * Takes away the sent prompts that entries from the live stream record.
   * The render shows the marks again only when one goes (renderSent), so
   * their images do not load again with each entry.
   * lessismore: marks match by text alone, and a mark with images by its
   * text without image marks (sent.ts). A prompt that differs from a mark
   * with images only in its image marks, or in the paths of images, takes it
   * away early. A built-in command that leaves no transcript line keeps its
   * mark until the page reloads.
   * The marks only show; what reaches the agent is never affected. Revisit
   * when one of these shows up in use.
   */
  function settle(arrived: Entry[]): void {
    if (sent.length === 0 || arrived.length === 0) return;
    const left = unrecorded(sent, arrived, sentFrom);
    if (left.length === sent.length) return;
    sent = left;
  }

  /**
   * Shows the "sent" mark of a prompt that a panel of the buffer sent, once
   * it reached the agent. A failed send shows its error in the panel, and no
   * mark. The entry that records the prompt can come before the mark.
   * `reached` can settle after the panel's view went, while another view
   * still shows the buffer.
   */
  async function markSent(mark: Prompt, reached: Promise<boolean>) {
    const startSession = session;
    const from = lastAt();
    sentFrom.set(mark, from);
    const shows = await reached;
    if (signal.aborted || !shows) return;
    if (typeof startSession === "string" && session !== startSession) return;
    if (!unrecorded([mark], entriesAfter(from)).length) return;
    sent = [...sent, mark];
    update();
  }

  /**
   * The rewind to the prompt at `at` took: its fold shows until the
   * transcript records the rewind, which it may have done before the answer
   * came.
   */
  function markRewound(at: number): void {
    const all = [...entries.values()];
    local = {
      rewind: localRewind(all, at),
      picked: at,
      waiting: !all.some((e) => e.at === at),
    };
    settleLocal();
    update();
    // The log and the branches' pages show the dropped turns as a part.
    askFamilyOf(machine, pane);
  }

  /** The running reply as the stream brought it, or null. */
  let streamedReply: Streamed | null = null;

  /** Whether the agent's harness runs a turn, also while a request waits. */
  const working = () =>
    !gone && agentMessage?.agent?.record.runner.activity === "working";

  // ---------------------------------------------------------------------------
  // The list of subagents (renderSubagents).

  /** Counts the loads of the list. An answer to an older load comes too late and goes. */
  let subagentLoads = 0;

  async function loadSubagents(): Promise<void> {
    const load = ++subagentLoads;
    let list: SubagentList | null = null;
    let error: string | null = null;
    try {
      list = await getJson<SubagentList>(agentUrl(machine, pane, "subagents"));
    } catch (err) {
      error = errorMessage(err);
    }
    if (load !== subagentLoads) return;
    // A failed load keeps the last list.
    if (list) subagentList = list;
    subagentError = error;
    const listed = subagentList?.subagents ?? [];
    subagentByCall = new Map(
      listed.flatMap((s) => (s.call === null ? [] : [[s.call, s]])),
    );
    update();
    if (subagentId === null) return;
    if (error) notice(`Could not load the subagents: ${error}`);
    else if (!listed.some((s) => s.id === subagentId)) {
      notice("The agent lists no such subagent.");
    }
  }

  /**
   * Whether the page has a list of subagents. A live agent without a
   * transcript to show has none that the dashboard can list. A subagent's page
   * shows the agent's list, whatever its own transcript.
   */
  const listsSubagents = () => subagentId !== null || transcript === true;

  /** The tools that start a subagent, by the last part of their names: Claude's and Pi's Agent and Task, Codex's spawn_agent (also as collaboration.spawn_agent), Grok's spawn_subagent, and Antigravity's invoke_subagent. */
  const SPAWN_TOOLS = new Set([
    "Agent",
    "Task",
    "spawn_agent",
    "spawn_subagent",
    "invoke_subagent",
  ]);

  /**
   * Whether live entries hold a call that starts a subagent, or the result of
   * one. The list then loads again: a subagent's file can show up only after
   * its call, and Grok's link to the call comes from the result.
   */
  function startsSubagent(arrived: Entry[]): boolean {
    const ids = new Set(
      arrived.flatMap((e) =>
        e.kind === "call" || e.kind === "result" ? [e.id] : [],
      ),
    );
    if (ids.size === 0) return false;
    for (const entry of entries.values()) {
      if (
        entry.kind === "call" &&
        ids.has(entry.id) &&
        SPAWN_TOOLS.has(entry.tool.split(".").at(-1) ?? "")
      ) {
        return true;
      }
    }
    return false;
  }
  /**
   * When the agent that the buffer showed closes, here through k or K or
   * anywhere else, the buffer dies: each window that shows it shows its
   * previous buffer, or else the overview. A cleanup can take minutes, and the
   * buffer shows it until then. The overview's hash names the agent's
   * workspace, so the overview selects it, unless the workspace closed with
   * its last agent (selectClosedIn in main.ts). While a view shows the log
   * of the branches, as after k in the log on its own branch, the closed
   * agent's page takes the overview's place, and the log stays there.
   */
  function leaveClosed(): void {
    // A buffer of the same name may have opened since this one ended.
    if (signal.aborted) return;
    const workspace = `${machine}:${agentMessage?.agent?.record.workspaceId ?? ""}`;
    killBufferOf(
      address.pathname,
      [...views].some((view) => view.logShows())
        ? closedAddress(machine, pane)
        : `/#${new URLSearchParams({ workspace })}`,
    );
  }

  // ---------------------------------------------------------------------------
  // A reload for new code (reload.ts) keeps the parts of the transcript that
  // the buffer loaded and its open folds, and each view keeps its own part
  // (mountView).

  interface Saved {
    session: string | null | undefined;
    /** Where the oldest loaded page started, in snapshots from before the gaps, or null at the conversation's start. */
    before?: number | null;
    /** The gaps of the loaded parts. Older snapshots lack them. */
    gaps?: Gap[];
    opened: string[];
    /** Whether the header line showed (t s). Older snapshots lack it. */
    summaryShown?: boolean;
  }

  /** The buffer's part of the reload snapshot. Open gets it after the reload as `saved`. */
  const snapshot = (): Saved => ({
    session,
    gaps,
    opened: [...opened],
    summaryShown,
  });

  /** Settles once the first page came, and the buffer restored its part of the last reload, if it had one. */
  const restoredState = Promise.withResolvers<void>();
  let restoring = false;
  async function restore(): Promise<void> {
    const last = saved as Saved | undefined;
    // Another session holds other blocks under the same keys.
    if (!last || last.session !== session) return;
    const started = epoch;
    // The first page built its folds closed. Older ones open as they build.
    setFolds(last.opened, true);
    update();
    const want =
      last.gaps ??
      (last.before == null ? [] : [{ start: null, end: last.before }]);
    // The parts that the page held, each from the end of a gap, or from the
    // conversation's start, to the start of the next gap. Each loads forward
    // from its start, as M-< loads the conversation's start.
    const parts = [
      ...(want[0]?.start === null ? [] : [{ start: 0, end: want[0]?.start }]),
      ...want.map((gap, i) => ({ start: gap.end, end: want[i + 1]?.start })),
    ];
    const going = () =>
      !gapError && !gone && !signal.aborted && started === epoch;
    for (const part of parts) {
      for (;;) {
        await untilLoaded();
        const end = part.end ?? Number.POSITIVE_INFINITY;
        const gap = gaps.find(
          (g) => g.end > part.start && (g.start ?? 0) < end,
        );
        if (!gap || !going()) break;
        await loadGap(gap, Math.max(part.start, gap.start ?? 0));
      }
    }
    if (started === epoch && !signal.aborted) update();
  }

  // ---------------------------------------------------------------------------
  // The views. Each window that shows the buffer builds one (mountView), and
  // each change of the buffer's state renders all of them.

  /**
   * What a render cannot tell from the state: "live" renders at the next
   * animation frame, once for a burst of live changes. "page" drops the
   * nodes of the page before, and starts at the place or at the bottom.
   * "load" keeps the block in view still while a page of a gap goes in
   * around it.
   */
  type Hint = "live" | "page" | "load";

  /** The views of the buffer, one per window that shows it. */
  const views = new Set<{
    root: HTMLElement;
    hash: string;
    render(hint?: Hint): void;
    changed(change?: Change): void;
    /** The notes beside the blocks changed (tiedNotes). */
    notes(): void;
    /** Whether the view shows the log of the branches (log.ts). */
    logShows(): boolean;
  }>();

  /**
   * The org notes tied to the conversation, which every view shows beside
   * its blocks (cards.ts). A subagent's page shows none: a note's link names
   * an agent's own conversation.
   */
  const tiedNotes =
    subagentId === null
      ? followTiedNotes(`${machine}:${pane}`, signal, () => {
          showNotesError();
          for (const view of views) view.notes();
        })
      : null;
  /** A failed read of the notes says why in the notice, until a read answers. */
  let notesError: string | null = null;
  function showNotesError(): void {
    const error = tiedNotes?.error() ?? null;
    if (error && error !== notesError) lastingNotice(error);
    else if (notesError && !error && noticeText === notesError) notice("");
    notesError = error;
  }

  let moveChecked = false;
  /**
   * Asks the server where this agent lives now (closed, resumed, or on
   * another machine) and replaces every view of this buffer in place,
   * preserving each view's #block= hash when `keepHash` holds. Refuses to
   * move onto `refuse` (used by a harness subagent page so an open parent's
   * missing subagent stays with its notice instead of jumping to the parent).
   */
  async function tryMove(keepHash: boolean, refuse?: string): Promise<boolean> {
    if (moveChecked || signal.aborted) return false;
    moveChecked = true;
    let to: string;
    try {
      to = await resolveAgentAddress(`${machine}:${pane}`);
    } catch {
      return false;
    }
    if (signal.aborted) return false;
    const targetBuffer = bufferOf(to);
    if (
      targetBuffer === bufferOf(address.pathname) ||
      (refuse !== undefined && targetBuffer === bufferOf(refuse))
    ) {
      return false;
    }
    for (const view of [...views]) {
      const hash = keepHash && blockOfHash(view.hash) ? view.hash : "";
      replaceIn(view.root, to + hash);
    }
    return true;
  }

  /** Renders every view from the buffer's state. Every change of the state ends here. */
  function update(hint?: Hint): void {
    for (const view of views) view.render(hint);
  }

  /** Whether a view of the buffer is in the active window, which takes the keys. */
  const inActive = () => [...views].some((view) => inActiveWindow(view.root));

  /** The page's live object, which ama live eval hands to a module. */
  const liveObject = () => ({
    machine,
    pane,
    closed,
    subagentId,
    session,
    agentMessage,
    closedEntry,
    entries,
  });

  /**
   * A listed agent's live stream, which resumes after the last event ID. A
   * read-only page has none. The frame's stream names new code. Only the
   * page's own address opens a hidden worker (?worker=1), not agentUrl's
   * flag for every worker that the store holds: any other page of a hidden
   * sub-agent says that the dashboard hides it.
   */
  const live = readOnly
    ? null
    : openStream(
        `/api${agentPage("live")}` +
          (address.searchParams.get("worker") === "1" ? "?worker=1" : ""),
        {
          message: (e) => receive(JSON.parse(e.data) as LiveMessage),
          state: (up) => {
            connected = up;
            // A failure shows until the stream works again. A new one sets it again.
            if (up && readFailed) {
              readFailed = false;
              notice("");
            }
            update();
          },
          live: liveObject,
        },
      );
  if (live) {
    signal.addEventListener("abort", () => live.close());
  } else {
    void openReadOnly();
  }

  // A subagent's page needs the agent's list for its header. A live agent's
  // page loads it with each page (see receive), and a closed agent's
  // subagents do not show yet.
  if (subagentId !== null) void loadSubagents();

  /**
   * Opens a closed agent's or a subagent's page: loads its newest page once.
   * A closed agent's entry comes first, for the header and to say whether
   * there is a transcript to read. Without one, or when a request fails, the
   * page shows no entries.
   */
  async function openReadOnly(): Promise<void> {
    let page: OlderPage | null = null;
    if (closed) {
      const state = await loadClosedEntry();
      if (state === "moved") return;
      if (state === "ok") {
        try {
          page = await getJson<OlderPage>(api("conversation"));
        } catch (err) {
          notice(`Could not read the transcript: ${errorMessage(err)}`, true);
        }
      }
    } else {
      try {
        page = await getJson<OlderPage>(api("conversation"));
      } catch (err) {
        if (
          err instanceof RequestError &&
          err.status === 404 &&
          (await tryMove(false, agentPage()))
        ) {
          return;
        }
        if (signal.aborted) return;
        notice(`Could not read the transcript: ${errorMessage(err)}`, true);
      }
    }
    if (signal.aborted) return;
    receive({ type: "page", session: null, page });
  }

  /** The agent's waits: a closed agent's from its entry, an open one's from its record. A subagent has none. */
  function shownWaits(): Wait[] {
    if (subagentId !== null || gone) return [];
    if (closed) return closedEntry?.waits ?? [];
    return agentMessage?.agent?.record.runner.waits ?? [];
  }

  /** Cancels the wait on the agent's machine. An open agent's record then shows it gone; a closed agent's entry drops it here. */
  async function cancelWait(wait: Wait): Promise<void> {
    try {
      await postJson(api("cancel-wait"), { wait: wait.id });
    } catch (err) {
      if (!signal.aborted)
        notice(`Cancelling the wait failed: ${errorMessage(err)}`);
      return;
    }
    if (signal.aborted) return;
    if (closedEntry) {
      closedEntry = {
        ...closedEntry,
        waits: closedEntry.waits.filter((w) => w.id !== wait.id),
      };
      update();
    }
    showEcho(`Cancelled the wait ${wait.id}`, false, signal);
  }

  /** Loads a closed agent's entry and shows it, or moves the view if the agent resumed. */
  async function loadClosedEntry(): Promise<"ok" | "stop" | "moved"> {
    try {
      closedEntry = await getJson<ClosedAgentJson>(closedBase);
    } catch (err) {
      if (
        err instanceof RequestError &&
        err.status === 404 &&
        (await tryMove(true))
      ) {
        return "moved";
      }
      if (signal.aborted) return "moved";
      notice(
        err instanceof RequestError && err.status === 404
          ? "This agent is not in the list of closed agents. It was forgotten."
          : `Could not load the closed agent: ${errorMessage(err)}`,
        true,
      );
      return "stop";
    }
    update();
    if (closedEntry.transcriptDeleted) {
      notice("The transcript is deleted.", true);
      return "stop";
    }
    if (!closedEntry.conversation) {
      notice("The dashboard does not read this agent's transcript.", true);
      return "stop";
    }
    return "ok";
  }

  if (subagentId === null)
    watchFamily(`${machine}:${pane}`, signal, (state) => {
      family = state.family;
      familyError = state.error;
      update("live");
    });

  if (closed)
    onPins(
      `${machine}/${pane}`,
      (pins) => {
        if (!closedEntry) return;
        closedEntry = { ...closedEntry, pins };
        update();
      },
      signal,
    );

  return {
    title: headerTitle,
    view: mountView,
    activated: () => void markRead(),
    live: liveObject,
    snapshot,
    changed: (change) => {
      // "Show sub-agents" went on, so the store lists a hidden agent again: a
      // new buffer opens its stream and its panel again, or says it is gone.
      if (hidden && store.settings.showSubAgents)
        return remount(address.pathname);
      tiedNotes?.heard(change);
      for (const view of views) view.changed(change);
    },
  };

  /**
   * Builds a view of the buffer in a window's root, until `signal`, the
   * view's own, aborts (frame.ts, BufferHandle.view). The view owns its DOM,
   * its selection, its scroll and the follow of the bottom, its keys, its
   * prompt panel, its block editor, and its dialogs. It renders from the
   * buffer's state, and changes it only through the buffer's functions.
   */
  function mountView(
    page: HTMLElement,
    signal: AbortSignal,
    start: ViewStart,
  ): ViewHandle {
    // Branches can share the window on the left, Workers on the right.
    page.classList.add("conversation-page");
    const root = document.createElement("div");
    root.className = "part conversation";
    page.append(root);
    /** The log of the branches, once the view registered its own keys, which the frame keeps the place of. */
    let log: LogPart | null = null;
    /** Whether the view is Clippy's box (see the markup's comment). */
    const boxed = start.address.searchParams.has("box");
    root.classList.toggle("box", boxed);
    root.innerHTML = MARKUP;
    bindReferences(root);
    // A progress link can stay in this buffer. Keep its origin separate from
    // the block's own place, which the frame saves on the way back.
    const memory = start.memory as {
      card?: SavedCardEdit;
      progress?: ProgressPlace;
      place?: unknown;
      session?: string | null;
    } | null;
    const returning = start.address.hash === "#progress" && memory?.progress;
    if (returning)
      start = { ...start, place: readPlace(memory?.place) ?? start.place };
    // Consume the hash so reload does not follow the link again.
    if (start.address.hash) {
      const url = new URL(start.address);
      setAddress(root, url.pathname + url.search);
    }
    /** The buffer's root, which scrolls (scroller.ts). Its classes and variables lay the page out (conversation.css). */
    const view = root;
    // In a window narrower than the frame of the gutter, the column, and the
    // right margin, the column takes the room: each entry's head goes above it,
    // and the right margin goes (conversation.css).
    let frame = showSavedColumn(view);
    const showNarrow = () =>
      view.classList.toggle("narrow", view.offsetWidth < frame);
    showNarrow();
    // The mode line takes one line where it can (fitBar): at each render,
    // once the fonts loaded, and in the frame after each change of the
    // window's size. A fit or a change of the narrow layout inside the
    // observer would change sizes that the observers of this frame then
    // miss: the narrow layout can be the taller one, whose scrollbar
    // narrows the window's content.
    /** The window's width and classes and the mode line's markup at the last fit, which a fit needs only after a change. */
    let fitted = "";
    const narrow = new ResizeObserver(() =>
      requestAnimationFrame(() => {
        showNarrow();
        fitBar();
      }),
    );
    narrow.observe(view);
    signal.addEventListener("abort", () => narrow.disconnect());
    void document.fonts.ready.then(() => {
      fitted = "";
      if (!signal.aborted) fitBar();
    });

    /**
     * Fits the mode line on one line where it can (BRIEF.org, "Agent
     * conversation page"). It takes the steps of FIT_STEPS one after the
     * other, each a class fit-<step> on the line (conversation.css), until
     * the facts stay on the line of the name, and the name's zone holds its
     * segments. Where all steps do not do it, the facts take a second line,
     * and nothing shortens. On a phone, the facts sit above the prompt box
     * (placeFacts), so nothing shortens either.
     */
    function fitBar(): void {
      const line = root.querySelector<HTMLElement>(".page-head > .mode-line");
      const where = line?.querySelector<HTMLElement>(":scope > .where");
      const facts = line?.querySelector<HTMLElement>(":scope > .facts");
      if (signal.aborted || !line || !where || !facts) return;
      const now = `${view.offsetWidth} ${view.className} ${line.innerHTML}`;
      if (now === fitted) return;
      fitted = now;
      const take = (count: number) => {
        for (const [i, step] of FIT_STEPS.entries())
          line.classList.toggle(`fit-${step}`, i < count);
      };
      const fits = () =>
        (!boxed && view.offsetWidth <= 480) ||
        (facts.offsetTop === where.offsetTop &&
          where.scrollWidth <= where.clientWidth + 1);
      line.classList.remove("two-lines");
      for (let count = 0; count <= FIT_STEPS.length; count++) {
        take(count);
        if (fits()) return;
      }
      take(0);
      line.classList.add("two-lines");
    }
    // The echo area while the buffer shows (see keyboard.ts's echo).
    const echo = (text: string, stay = false) => showEcho(text, stay, signal);

    /** Where the first page starts, as a split's copy or C-x ← (frame.ts), until it came. */
    let startPlace = start.place;
    /**
     * The block that the address's #block= names, which the view goes to
     * once it restored its place (goToBlock). The view then starts there:
     * neither its old place nor the prompt box takes it.
     */
    const linked = blockOfHash(start.address.hash);
    /**
     * The address's #end: the view starts at the conversation's end, on its
     * last block, whatever its place was, and the prompt box does not take
     * the keys. The log's RET on a branch's newest row asks for it (log.ts).
     */
    const toEnd = start.address.hash === "#end";
    const byId = <T extends HTMLElement = HTMLElement>(id: string) =>
      root.querySelector(`#${id}`) as T;
    const container = byId("entries");
    const radar = mountRadar({
      node: byId("radar"),
      view,
      head: root.querySelector(".page-head") as HTMLElement,
      dock: byId("dock"),
      blockOf: (key) => nodes.get(key)?.node,
      jump: (row) => void goToPrompt(row),
      signal,
    });
    /** Whether a frame to place the radar's box after a scroll is asked for. */
    let radarFrame = false;
    const followRadar = () => {
      if (radarFrame) return;
      radarFrame = true;
      requestAnimationFrame(() => {
        radarFrame = false;
        radar.follow();
      });
    };
    // A subagent's page goes back to its agent, and a closed agent's to the
    // Recently closed page.
    if (readOnly) {
      const back = byId<HTMLAnchorElement>("back");
      const label = closed ? "Recently closed" : "Parent agent";
      back.href = closed ? "/closed" : agentPage();
      back.title = `${label} (q)`;
      back.ariaLabel = label;
    }

    // ---------------------------------------------------------------------------
    // The header

    /** The agent's model and the quota of its pool, or null without one (BRIEF.org, "Quota"). */
    function agentQuota(now: number) {
      const agent = gone || readOnly ? null : (agentMessage?.agent ?? null);
      const model = agent?.model?.model ?? agent?.record.runner.model ?? null;
      const quota =
        model && store.quota ? modelQuota(store.quota, model, now) : null;
      return model && quota ? { model, quota } : null;
    }

    /**
     * The session cost of a Pi agent, in the quota's place while no pool
     * serves its model (BRIEF.org, "Agent conversation page").
     */
    function renderCost(now: number): void {
      const segment = byId("cost");
      const agent = gone || readOnly ? null : (agentMessage?.agent ?? null);
      const cost = agent
        ? (agent.record.runner.cost ?? null)
        : closed && subagentId === null
          ? (closedEntry?.cost ?? null)
          : null;
      const model = agent
        ? (agent.model?.model ?? agent.record.runner.model ?? null)
        : closed && subagentId === null
          ? (closedEntry?.model?.model ?? null)
          : null;
      const hasPool = Boolean(
        model && store.quota && modelQuota(store.quota, model, now),
      );
      segment.hidden = !cost || !(cost.usd > 0) || hasPool;
      if (segment.hidden || !cost) return;
      segment.replaceChildren(
        el("span", "cost-label wide", "cost"),
        fmt.usd(cost.usd),
      );
      const exact = cost.usd.toFixed(6).replace(/(\.\d{2,}?)0+$/, "$1");
      const tokens = [
        cost.input ? `${fmt.num(cost.input)} in` : "",
        cost.cacheRead ? `${fmt.num(cost.cacheRead)} cache read` : "",
        cost.cacheWrite ? `${fmt.num(cost.cacheWrite)} cache write` : "",
        cost.output ? `${fmt.num(cost.output)} out` : "",
      ].filter(Boolean);
      segment.title = tokens.length
        ? `Session cost: $${exact}\nTokens: ${tokens.join(", ")}`
        : `Session cost: $${exact}`;
    }

    /**
     * The prompt cache's state after the agent's last model call (BRIEF.org,
     * "Agent conversation page"): while the agent works, or without a known
     * life, the share that the call read from the cache; idle, until when the
     * cache holds, or that it is cold and what a miss would cost.
     */
    function renderCache(now: number): void {
      const segment = byId("cache");
      const agent = gone || readOnly ? null : (agentMessage?.agent ?? null);
      const cache = agent?.record.runner.cache;
      const keepWarm = agent?.record.runner.keepWarm;
      const keeping = isKeepingWarm(keepWarm, now);
      segment.hidden = !agent || !cache;
      if (!agent || !cache) return;
      const state = cacheState(cache, agent.record.status === "working", now);
      const k = (tokens: number) => `${Math.round(tokens / 1000)}k`;
      const label = el("span", "cache-label wide", "cache");
      segment.className = `segment${state.kind === "cold" ? " cache-cold" : ""}${keeping ? " cache-keeping" : ""}`;
      if (state.kind === "share") {
        const percent = Math.round(state.share * 100);
        const gauge = el("span", "gauge");
        gauge.append(el("span"));
        (gauge.firstChild as HTMLElement).style.width = `${percent}%`;
        if (keeping) {
          const until = byText(keepWarm.until, now);
          segment.replaceChildren(
            label,
            gauge,
            `${percent}%`,
            el("span", "muted tokens", ` → ${until}`),
          );
          segment.title = `Prompt cache: the last model call read ${percent}% of its ${k(cache.prompt)} tokens from the cache. Keeping warm until ${until}. Click or press W to change or stop.`;
        } else {
          segment.replaceChildren(label, gauge, `${percent}%`);
          segment.title = `Prompt cache: the last model call read ${percent}% of its ${k(cache.prompt)} tokens from the cache.`;
        }
      } else if (state.kind === "warm") {
        const tilde = state.estimated ? "~" : "";
        const left = `${tilde}${cacheLeftText(state.until - now)}`;
        const until = `${tilde}${cacheClock(state.until)}`;
        // The text shortens with an ellipsis where the line has no room (.clip).
        const text = el("span", "clip");
        if (keeping) {
          const keepUntil = byText(keepWarm.until, now);
          const keepLeft = formatKeepWarmLeft(keepWarm.until - now);
          text.append(
            "warm",
            el("span", "muted tokens", " →"),
            el("span", "tokens", ` ${keepUntil}`),
            el("span", "muted", ` (${keepLeft})`),
          );
          const nextPing = nextKeepWarmPingAt(
            cache,
            keepWarm,
            now,
            agent.record.harness,
          );
          const nextNote = nextPing
            ? `; next refresh around ${cacheClock(nextPing)}`
            : "; current cache covers deadline";
          const pingsNote =
            keepWarm.pings > 0
              ? `; ${keepWarm.pings} ${keepWarm.pings === 1 ? "refresh" : "refreshes"} so far`
              : "";
          segment.title = `Keeping prompt cache warm until ${keepUntil} (${keepLeft} left${nextNote}${pingsNote}). Current cache holds until ${until}. Click or press W to change or stop.`;
        } else {
          text.append(
            "warm",
            el("span", "muted tokens", " until"),
            el("span", `tokens${state.soon ? " quota-near" : ""}`, ` ${until}`),
            el("span", `muted${state.soon ? " quota-near" : ""}`, ` (${left})`),
          );
          const hint = canKeepWarm(
            agent.record.harness,
            agent.model?.model ?? agent.record.runner.model,
          )
            ? " Click or press W to keep warm."
            : "";
          segment.title = state.estimated
            ? `Prompt cache: estimated warm until ${until}, ${left} from now (empirical ceiling for this model). A prompt before then usually reads the conversation from the cache.${hint}`
            : `Prompt cache: warm until ${until}, ${left} from now. A prompt before then reads the conversation from the cache.${hint}`;
        }
        segment.replaceChildren(label, text);
      } else {
        const model = agent.model?.model ?? agent.record.runner.model;
        const price = model ? snapshotPrice(model, store.prices) : null;
        const writes = agent.record.harness === "claude";
        const usd = price ? lostCost(state.tokens, writes, price) : null;
        const cost = usd === null ? "" : ` ≈ ${fmt.usd(usd)}`;
        const text = el("span", "clip");
        text.append(
          "cold",
          el("span", "cache-cost", ` · ${k(state.tokens)}${cost}`),
        );
        segment.replaceChildren(label, text);
        segment.title = `Prompt cache: ${state.estimated ? "estimated " : ""}cold. The next prompt may ${writes ? "rewrite" : "read"} ${state.tokens.toLocaleString("en-US")} tokens ${writes ? "to the cache" : "as fresh input"}${usd === null ? "" : `, about ${fmt.usd(usd)} more at API prices`}.`;
      }
    }

    /**
     * Compact clickable mode-line segment shown when an agent has an active
     * communication or wait policy (BRIEF.org, "Communication policies").
     */
    function renderPolicy(now: number): void {
      const segment = byId("policy");
      const agent = gone || readOnly ? null : (agentMessage?.agent ?? null);
      const policy = agent?.record.runner.policy;
      segment.hidden = !agent || !hasPolicy(policy);
      if (!agent || !hasPolicy(policy)) return;
      segment.textContent = policyBadgeText(policy);
      const lines = policySummaryLines(policy);
      const rem = policyCooldownRemaining(
        policy,
        agent.record.runner.policyState,
        now,
      );
      if (rem.promptMs > 0) {
        lines.push(`Prompt cooldown: ${formatCooldownLeft(rem.promptMs)} left`);
      }
      if (rem.steerMs > 0) {
        lines.push(`Steer cooldown: ${formatCooldownLeft(rem.steerMs)} left`);
      }
      lines.push("Click to view or edit policy.");
      segment.title = lines.join("\n");
    }

    /**
     * The quota of the agent's pool: the mode line's segment shows the
     * pool's week, or the window that Robert picked, and "out until" first
     * while no account serves the model. A window with less than 10% left
     * joins the segment, in amber, and the line above the prompt box says
     * it in words, as it says that the pool is out.
     */
    function renderQuota(): void {
      const now = Date.now();
      const found = agentQuota(now);
      const segment = byId<HTMLButtonElement>("quota");
      const warning = byId("quota-warning");
      const shown = found && shownWindow(found.quota, savedQuotaWindow());
      segment.hidden = !found || (!shown && !found.quota.out);
      warning.hidden = true;
      renderCost(now);
      renderCache(now);
      renderPolicy(now);
      if (!found || segment.hidden) return;
      const { model, quota } = found;
      const name = poolName(quota.provider);
      const pct = (used: number) => `${Math.round(used * 100)}%`;
      const short = (w: { name: string }) =>
        windowShort(w.name, quota.provider);
      const until = (at: number | null) =>
        at === null ? "" : ` until ${quotaTime(at, now)}`;
      const parts: (Node | string)[] = [];
      if (quota.out)
        parts.push(el("span", "quota-out", `out${until(quota.backAt)}`));
      if (shown) {
        const gauge = el("span", "gauge");
        gauge.append(el("span"));
        (gauge.firstChild as HTMLElement).style.width =
          `${Math.min(100, shown.used * 100)}%`;
        parts.push(
          ...(quota.out ? [" · "] : []),
          el("span", "quota-label", "quota"),
          gauge,
          el(
            "span",
            quota.near.includes(shown) ? "quota-near" : "",
            pct(shown.used),
          ),
          el("span", "muted", short(shown)),
        );
      }
      const near = quota.near.find((w) => w !== shown);
      if (near && !quota.out)
        parts.push(
          " · ",
          el("span", "quota-near", `${short(near)} ${pct(near.used)}`),
        );
      parts.push(el("span", "drop", "▾"));
      segment.replaceChildren(...parts);
      segment.title = [
        `${name} pool for ${model}: ${quota.usable} of ${quota.accounts} accounts usable${quota.out ? `, the first back${until(quota.backAt)}` : ""}.`,
        ...quota.windows.map(
          (w) =>
            `${windowLabel(w.name)}: ${pct(w.used)}${w.known < quota.accounts ? `, ${w.known} of ${quota.accounts} accounts name it` : ""}${w.resetAt ? `, first reset ${quotaTime(w.resetAt, now)}` : ""}`,
        ),
      ].join("\n");
      const top = quota.near[0];
      if (quota.out) {
        warning.className = "quota-warning out";
        warning.textContent = `No ${name} account serves ${model}${until(quota.backAt)}. A prompt now meets a rate limit.`;
      } else if (top) {
        warning.className = "quota-warning";
        // Codex goes on with an account's credits once its window is used up.
        const credits = store.quota?.accounts.some(
          (a) => a.provider === quota.provider && (a.credits?.balance ?? 0) > 0,
        );
        warning.textContent = `${name} ${windowLabel(top.name)}: ${pct(top.used)} used, ${pct(Math.max(0, 1 - top.used))} left${until(top.resetAt)}.${credits && top.used >= 1 ? ` ${name} goes on with its credits.` : ""}`;
      }
      warning.hidden = !quota.out && !top;
    }

    /** The quota segment's menu: the windows of the model, of which the segment shows the checked one, and the quota's commands. */
    function showQuotaMenu(): void {
      const now = Date.now();
      const found = agentQuota(now);
      if (!found) return;
      const { model, quota } = found;
      const shown = shownWindow(quota, savedQuotaWindow());
      const pick = (w: (typeof quota.windows)[number]) => () => {
        // The week is the default, so picking it forgets the pick.
        saveView({
          quotaWindow:
            w === quota.week ? null : windowShort(w.name, quota.provider),
        });
        renderQuota();
        fitBar();
      };
      showMenu(
        byId("quota"),
        [
          ...quota.windows.map((w) => ({
            label: windowLabel(w.name),
            detail: `${Math.round(w.used * 100)}% used${w.resetAt ? `, first reset ${quotaTime(w.resetAt, now)}` : ""}${w.known < quota.accounts ? `, ${w.known} of ${quota.accounts} accounts name it` : ""}`,
            checked: w === shown,
            run: pick(w),
          })),
          {
            label: "Ask the providers now",
            key: commandKey("fetch-quota"),
            className: "part",
            run: () => void fetchQuota(),
          },
          {
            label: "Open the quota page",
            key: commandKey("quota"),
            run: () => go(root, "/quota"),
          },
        ],
        {
          note: `${poolName(quota.provider)} pool for ${model}: ${quota.usable} of ${quota.accounts} accounts usable, asked ${store.quota ? age(store.quota.fetchedAt, now) : "never"}. The segment shows the checked window.`,
        },
      );
    }

    /** Has the server ask the providers now; the new quota comes as a change of the store. */
    async function fetchQuota(): Promise<void> {
      echo("Asking the providers for the quota…");
      try {
        await requestQuota(true, signal);
        echo("Asked the providers for the quota");
      } catch (err) {
        if (!signal.aborted) echo(`Could not ask: ${errorMessage(err)}`);
      }
    }
    // The cooldowns end and the resets pass between two answers.
    const quotaTicker = setInterval(() => {
      renderQuota();
      fitBar();
    }, 60_000);
    signal.addEventListener("abort", () => clearInterval(quotaTicker));

    const progressButton = byId<HTMLButtonElement>("progress-button");
    let progressKey = "";
    const loadProgress = async (): Promise<ProgressEntry[]> => {
      const key = progressKey || "agent";
      if (progress?.key !== key) {
        progress = { key, request: getJson<ProgressEntry[]>(api("progress")) };
      }
      const pending = progress;
      try {
        return await pending.request;
      } catch (err) {
        if (pending === progress) progress = undefined;
        throw err;
      }
    };
    const backfillProgressHistory = async (): Promise<ProgressEntry[]> => {
      const merged = await postJson<ProgressEntry[]>(
        api("progress/backfill"),
        {},
      );
      const key = progressKey || "agent";
      progress = { key, request: Promise.resolve(merged) };
      return merged;
    };
    const canShowProgress = () => subagentId === null && !boxed;
    const progressDrawer: ProgressDrawer = createProgressDrawer({
      page,
      main: root,
      signal,
      load: loadProgress,
      backfill: backfillProgressHistory,
      canBackfill: () =>
        canShowProgress() &&
        Boolean(
          closedEntry?.session ?? agentMessage?.agent?.record.conversation,
        ),
      follow: (savedProgress, block, keepFocus) => {
        if (block) {
          const target = blockOfHash(`#block=${block}`);
          if (target) {
            void goToBlock(target);
            if (!keepFocus) {
              progressDrawer.focusConversation();
              jumpBack = () => {
                progressDrawer.enter();
              };
            }
          }
          return;
        }
        // Legacy worker links navigate to that worker's conversation and remember Progress for Back.
        remember(root, {
          card: cards.snapshot(),
          progress: savedProgress,
          session,
          place: placeOf(root),
        });
        setAddress(root, "#progress");
      },
      beforeOpen: () => log?.close(),
      onStateChange: () => {
        progressButton.setAttribute(
          "aria-expanded",
          String(progressDrawer.isOpen()),
        );
      },
      echo,
    });

    function renderHeader(): void {
      // A closed agent's header waits for its entry.
      if (closed && !closedEntry) return;
      const shown = shownAgent();
      const agent = gone || readOnly ? null : (agentMessage?.agent ?? null);
      if (!signal.aborted && !boxed && inActiveWindow(root))
        showTitle(headerTitle());
      // The mode line may shorten these (.clip), so their titles say them in full.
      const workspace = shown.workspace ? `${shown.workspace} /` : "";
      const labels = shown.labels.length ? `:${shown.labels.join(":")}:` : "";
      showFull(byId("workspace"), workspace);
      showFull(byId("labels"), labels);
      // A narrow line can hide the workspace and the labels (fitBar), so the
      // name's title holds them too.
      const title = byId("title");
      title.textContent = shown.name;
      title.title = [workspace, shown.name, labels].filter((p) => p).join(" ");
      // The replies' gutter names the harness, unless their stint names it (agentHead).
      view.style.setProperty(
        "--harness",
        JSON.stringify(shown.harness ?? "agent"),
      );
      // A quote from this view's blocks names its agent, also one that
      // another window copies (quoteFrom). A subagent's blocks have no
      // agent link of their own, so its quotes link its agent alone.
      root.dataset.quoteSource = [
        shown.workspace,
        subagentId === null ? shown.name : `${shown.name} (subagent)`,
      ]
        .filter((part) => part)
        .join(" · ");
      root.dataset.quoteAgent = closedEntry
        ? `${closedEntry.machine}:${closedEntry.agentId}`
        : `${machine}:${pane}`;
      root.toggleAttribute("data-quote-subagent", subagentId !== null);

      const status = byId<HTMLButtonElement>("status");
      // Clippy gets no summary, so its box shows only its state, and sets no status.
      status.disabled = !agent || boxed;
      status.title = boxed ? "Clippy's state" : shown.status.title;
      status.replaceChildren(
        ...(boxed && agent
          ? [
              el(
                "span",
                `square ${agent.record.status === "idle" ? "s-unsummarized" : `s-${agent.record.status}`}`,
              ),
              el(
                "span",
                "word",
                stateLabel(agent.record.status, agent.record.unread),
              ),
            ]
          : [
              el("span", `square ${shown.status.kind}`),
              el("span", "word", shown.status.word),
              ...(shown.status.detail
                ? [el("span", "muted agent-state", shown.status.detail)]
                : []),
              ...(agent ? [el("span", "drop", "▾")] : []),
            ]),
      );

      const unread = byId<HTMLButtonElement>("unread");
      const unreadKey = commandKey("mark-unread");
      unread.hidden =
        !agent || boxed || (!isUnread(agent) && !canMarkUnread(agent));
      unread.title = `Mark unread and go back${unreadKey ? ` (${unreadKey})` : ""}`;

      const currentSubagent =
        subagentId === null
          ? null
          : (subagentList?.subagents.find((s) => s.id === subagentId) ?? null);

      const model = byId<HTMLButtonElement>("model");
      // A closed agent or a subagent shows its model and effort without a switch.
      const setting = agent
        ? agent.model
        : closedEntry
          ? closedEntry.model
          : currentSubagent?.model;
      model.hidden = !agent && !setting;
      model.disabled = !agent;
      model.title = agent
        ? "Switch the model and the effort (m)"
        : subagentId !== null
          ? "The subagent's model and effort"
          : "The model and effort when the agent closed";
      // A narrow line drops the effort, and then shows the name short (fitBar).
      const modelName = setting?.model ?? (agent ? "model" : null);
      const modelText = el("span", "clip");
      const speed = agent?.record.runner.fast ? " · Fast" : "";
      modelText.title =
        [modelName, setting?.effort].filter((p) => p).join(" ") + speed;
      modelText.append(
        ...(modelName
          ? [
              el("span", "model-name", modelName),
              el("span", "model-short", shortModel(modelName)),
            ]
          : []),
        ...(setting?.effort
          ? [
              el(
                "span",
                modelName ? "effort" : "",
                modelName ? ` ${setting.effort}` : setting.effort,
              ),
            ]
          : []),
      );
      modelText.append(speed);
      model.replaceChildren(
        modelText,
        ...(agent ? [el("span", "drop", "▾")] : []),
      );

      const context = byId<HTMLButtonElement>("context");
      const use = agent
        ? agent.context
        : closedEntry
          ? closedEntry.context
          : currentSubagent?.context;
      context.hidden = !use;
      if (use) {
        const k = (tokens: number) => `${Math.round(tokens / 1000)}k`;
        const counts = use.window
          ? `${k(use.tokens)} of ${k(use.window)}`
          : `${k(use.tokens)} tokens`;
        const settable =
          !!agent && !readOnly && setsCompactWindow(agent.record.harness);
        context.disabled = !settable;
        // The title holds what a narrow line hides (fitBar).
        context.title = `Context: ${counts}. ${contextTitle(use)}${settable ? " Click to set the auto-compact window." : ""}`;
        // Narrower than the frame, the gauge says it alone, so the line fits.
        const parts: (Node | string)[] = [
          el("span", "context-label wide", "context"),
        ];
        if (use.window) {
          const percent = Math.round((100 * use.tokens) / use.window);
          const gauge = el("span", "gauge");
          gauge.append(el("span"));
          (gauge.firstChild as HTMLElement).style.width =
            `${Math.min(100, percent)}%`;
          parts.push(
            gauge,
            `${percent}%`,
            el("span", "tokens muted wide", counts),
          );
        } else parts.push(counts);
        context.replaceChildren(...parts);
      }
      renderQuota();

      const mcp = byId("mcp");
      const badge = agent ? issueBadge(issuesOf(agent)) : null;
      mcp.hidden = !agent || boxed || !managesMcp(agent.record.harness);
      mcp.className = `segment mcp-issues ${badge?.kind ?? ""}`;
      // A narrow line drops the words after "MCP" (fitBar), and the title keeps them.
      (mcp.lastChild as HTMLElement).textContent = badge
        ? badge.text.slice("MCP".length)
        : "";
      mcp.title = `${badge ? `${badge.text}. ` : ""}Manage the agent's MCP servers`;

      // The first wait as "waits until 18:00" and its text, which a narrow
      // line drops (fitBar); the title has all of them.
      const waits = shownWaits();
      const waitSegment = byId("waits");
      waitSegment.hidden = waits.length === 0;
      const [firstWait] = waits;
      if (firstWait) {
        const now = Date.now();
        const [head, ...text] = waitLine(firstWait, now).split(": ");
        (waitSegment.querySelector(".wait-head") as HTMLElement).textContent =
          `${head}${waits.length > 1 ? ` (+${waits.length - 1})` : ""}`;
        (waitSegment.querySelector(".wait-text") as HTMLElement).textContent =
          text.join(": ");
        const cancelKey = commandKey("cancel-wait");
        waitSegment.title = `${waits.map((w) => waitTitle(w, now)).join("\n\n")}\n\nA click lists them to cancel one${cancelKey ? ` (${cancelKey})` : ""}.`;
      }

      const swarmLink = byId<HTMLAnchorElement>("swarm-link");
      let swarmHref = "";
      let swarmText = "";
      let swarmTitle = "";
      if (!readOnly && agent) {
        if (agent.swarm) {
          const id = swarmAddress(shown.machine, agent.record.id);
          const open =
            agent.swarm.blocked + agent.swarm.active + agent.swarm.idle;
          swarmHref = `/?group=swarm&swarm=${encodeURIComponent(id)}`;
          swarmText = open
            ? `Swarm · ${open} open`
            : `Swarm · ${agent.swarm.closed} closed`;
          swarmTitle = "View this swarm on the overview";
        } else if (agent.record.runner.parent !== null) {
          const openNodes = [...store.targets.values()].flatMap((t) =>
            [...t.agents.values(), ...t.workers.values()].map((a) => ({
              targetId: t.info.id,
              targetLabel: t.info.label,
              id: a.record.id,
              parent: a.record.runner.parent,
            })),
          );
          const me = openNodes.find(
            (n) =>
              (n.targetLabel === shown.machine ||
                n.targetId === shown.machine) &&
              n.id === agent.record.id,
          );
          const lead = me ? resolveSwarmRoots(openNodes).get(me) : undefined;
          if (lead) {
            const id = swarmAddress(lead.targetLabel, lead.id);
            swarmHref = `/?group=swarm&swarm=${encodeURIComponent(id)}`;
            swarmText = "Swarm";
            swarmTitle = `View swarm led by ${lead.targetLabel}:${lead.id}`;
          }
        }
      }
      swarmLink.hidden = !swarmHref;
      if (swarmHref) {
        swarmLink.href = swarmHref;
        swarmLink.textContent = swarmText;
        swarmLink.title = swarmTitle;
      }

      // The server ends the stream on purpose to read again, so a closed
      // stream that the browser reopens is normal.
      byId("connection").hidden = connected || gone || readOnly;
      const cwd = agentCwd();
      const folder = byId("folder");
      folder.hidden = !cwd;
      const copyKey = commandKey("copy-folder");
      folder.title = `${shown.machine}:${cwd ?? ""}. A click copies the folder${copyKey ? ` (${copyKey})` : ""}.`;
      const path = cwd ? shortFolder(cwd) : "";
      byId("folder-path").textContent = `${shown.machine}:${path}`;
      // A narrow line shows the last folder of a longer path only (fitBar).
      const parts = path.split("/");
      byId("folder-short").textContent =
        `${shown.machine}:${parts.length > 2 ? `…/${parts.at(-1)}` : path}`;

      const summary = byId("summary");
      summary.className = `summary ${shown.status.kind}`;
      summary.replaceChildren(...shown.summary);
      renderSummaryTime(shown.summarized, agent);
      const showBtn = canShowProgress();
      progressButton.hidden = !showBtn;
      progressButton.title = ["Progress timeline", commandKey("show-progress")]
        .filter(Boolean)
        .join(" · ");
      const latest =
        subagentId === null
          ? (closedEntry?.milestone ?? agent?.summary?.milestone)
          : undefined;
      const conversation = closedEntry?.session ?? agent?.record.conversation;
      const key = JSON.stringify([
        conversation?.value ?? null,
        latest ?? null,
        agent?.summary?.ranAt ?? null,
      ]);
      if (key !== progressKey) {
        progressKey = key;
        if (progressDrawer.isOpen()) progressDrawer.reload();
      }

      const working = !gone && agentMessage?.agent?.record.status === "working";
      const end = byId("end");
      end.textContent = hidden
        ? `The dashboard hides this agent while "Show sub-agents" is off. The page keeps what it loaded.`
        : gone
          ? "This agent is gone. The page keeps what it loaded."
          : working
            ? "Working…"
            : "";
      end.classList.toggle("working", working);
      renderRun();
      // An open menu shows the agent as it is now.
      if (menuAnchor() === status) showStatusMenu();
      else if (menuAnchor() === byId("name")) showDetails();
    }

    /**
     * The summary's time in the gutter: a button that refreshes the summary, as
     * g does, which shows the summary's progress as the overview does. A closed
     * agent, a gone agent, and a subagent have no refresh.
     */
    function renderSummaryTime(
      summarized: number | null,
      agent: AgentView | null,
    ): void {
      const time = byId<HTMLButtonElement>("summary-time");
      const ran = summarized === null ? "" : when(summarized);
      // The gutter wraps a summary of another day after "summary", and keeps its date and time on one line.
      const stamp =
        summarized === null
          ? ""
          : `summary ${clock(summarized).replaceAll(" ", "\u00a0")}`;
      const key = commandKey("refresh-summary");
      const refresh = `Refresh the summary${key ? ` (${key})` : ""}`;
      time.disabled = !agent;
      if (agent?.progress) {
        time.textContent =
          agent.progress === "running" ? "summarizing…" : "waiting…";
        time.title =
          agent.progress === "running"
            ? "Summarizing…"
            : "Waiting to summarize";
      } else if (agent?.error) {
        time.textContent = "refresh failed";
        time.title = `The last refresh failed: ${agent.error}. ${refresh}.`;
      } else if (agent) {
        time.textContent = stamp || "summarize";
        time.title = ran ? `${refresh}. It ran ${ran}.` : refresh;
      } else {
        time.textContent = stamp;
        time.title = ran;
      }
    }

    /** Asks the server for a new summary of the agent, also without new activity. The gutter shows its progress. */
    async function refreshSummary(): Promise<void> {
      if (readOnly || gone || !agentMessage?.agent) {
        echo("Only an open agent's page refreshes its summary");
        return;
      }
      try {
        await postJson("/api/refresh", {
          scope: "agent",
          machine,
          agent_id: pane,
          force: true,
        });
        echo("Asked for a new summary");
      } catch (err) {
        notice(`Refresh failed: ${errorMessage(err)}`);
      }
    }
    byId("summary-time").addEventListener("click", () => void refreshSummary());

    // ---------------------------------------------------------------------------
    // The mode line's menus: the details under the name, and the status.

    byId("name").addEventListener("click", () =>
      toggleMenu("name", showDetails),
    );
    byId("status").addEventListener("click", () =>
      toggleMenu("status", showStatusMenu),
    );
    byId("model").addEventListener("click", () =>
      toggleMenu("model", () => void pickModel("menu")),
    );
    byId("quota").addEventListener("click", () =>
      toggleMenu("quota", showQuotaMenu),
    );
    byId("folder").addEventListener("click", copyFolder);
    byId("run-verdict").addEventListener(
      "click",
      (e) =>
        void allowForRoutine(
          e,
          shownAgent().machine,
          agentMessage?.agent?.record.runner.routine,
          signal,
        ),
    );

    /** Opens a segment's menu, or closes it when it is open. */
    function toggleMenu(id: string, open: () => void): void {
      if (menuAnchor() === byId(id)) closeMenu();
      else open();
    }
    // A menu hangs from the document, so it goes with the buffer.
    signal.addEventListener("abort", () => {
      if (root.contains(menuAnchor())) closeMenu(false);
    });

    /** The name's menu: where the agent runs, its labels, and its IDs to copy. */
    function showDetails(): void {
      const shown = shownAgent();
      const session = closedEntry
        ? closedEntry.session
        : agentMessage?.agent?.record.conversation;
      const facts: [string, string | null][] = [
        ["workspace", shown.workspace],
        ["ID", subagentId ?? shown.pane],
        ["machine", shown.machine],
        ["folder", agentCwd()],
        ["labels", shown.labels.join(", ") || null],
      ];
      const note = facts
        .filter(([, value]) => value)
        .map(([fact, value]) => `${fact.padEnd(10)}${value}`)
        .join("\n");
      const command = (
        name: keyof typeof RUN,
        label: string,
        disabled = false,
      ) => ({
        label,
        key: commandKey(name),
        disabled,
        run: () => RUN[name](),
      });
      const toggle = (name: keyof typeof RUN, label: string, on: boolean) => ({
        ...command(name, label),
        checked: on,
      });
      showMenu(
        byId("name"),
        [
          command("edit-labels", "Labels…", readOnly || gone),
          command("copy-agent-id", "Copy the agent's ID", false),
          command("copy-agent-link", "Copy the agent's link", false),
          command("copy-session", "Copy the session ID", !session),
          command("copy-folder", "Copy the folder", !agentCwd()),
          command("copy-name", "Copy the name", false),
          command("show-runner-log", "View runner log", false),
          // A closed agent and a subagent have no refresh.
          ...(readOnly
            ? []
            : [command("refresh-summary", "Refresh the summary", gone)]),
          ...[
            toggle("show-summary", "Show summary", summaryShown),
            ...(canShowProgress()
              ? [
                  toggle(
                    "show-progress",
                    "Progress timeline",
                    progressDrawer.isOpen(),
                  ),
                ]
              : []),
            toggle("show-context", "Show context", showContext),
            toggle(
              "show-tools-and-thinking",
              "Show tool calls and thinking",
              showTools || showThinking,
            ),
            toggle("show-tools", "Show tool calls", showTools),
            toggle("show-thinking", "Show thinking", showThinking),
            toggle(
              "collapse-agent-messages",
              "Collapse agent messages",
              collapseMessages,
            ),
            {
              ...command(
                "toggle-fold-all",
                container.querySelector(OPEN_BLOCK)
                  ? "Collapse all"
                  : "Expand all",
              ),
              // Away from a fold, S-TAB goes to a link instead.
              run: toggleAll,
            },
          ].map((item) => ({ ...item, section: "View" })),
        ],
        { note },
      );
    }

    /**
     * The status menu, as on the overview: the statuses that Robert sets by
     * hand, and Stop while the agent works. Mark unread is not here: the page
     * marks its agent read at the next key or click.
     */
    function showStatusMenu(): void {
      const agent = gone || readOnly ? null : agentMessage?.agent;
      if (!agent) {
        closeMenu(false);
        return;
      }
      const items: MenuItem[] = MANUAL_STATUSES.map((status) => ({
        label: status === "silenced" ? "Silence" : STATUS[status].label,
        className: status === "silenced" ? undefined : `s-${status}`,
        run: () => void setStatus(status),
      }));
      if (agent.record.status === "working")
        items.push({
          label: "Stop",
          key: commandKey("stop"),
          className: "s-blocked",
          title: "Stop the agent's turn",
          run: () => agentPanel.stop(),
        });
      const waiting = agent.harnessSwitch;
      if (waiting)
        items.push({
          label:
            waiting.error === null
              ? `Cancel the switch to ${waiting.profile}`
              : `Dismiss the failed switch to ${waiting.profile}`,
          className: "part",
          ...(waiting.error && { detail: waiting.error }),
          run: () => void cancelSwitch(),
        });
      showMenu(byId("status"), items, {
        note: "A status set by hand lasts until the next summary, and ends a silence.",
      });
    }

    async function setStatus(status: ManualStatus | "silenced"): Promise<void> {
      try {
        await postJson(api("status"), { status });
        echo(`Status set to ${STATUS[status].label}`);
      } catch (err) {
        notice(`Setting the status failed: ${errorMessage(err)}`);
      }
    }

    /** Whether a subagent finished, when its records say. */
    const doneTag = (done: boolean) =>
      tag(done ? "done" : "not done", "Whether the subagent finished");

    function tag(text: string, title: string): HTMLElement {
      const node = el("span", "tag", text);
      node.title = title;
      return node;
    }

    // ---------------------------------------------------------------------------
    // Tasks
    //
    // A Claude agent's task list and background tasks, from the agent's view
    // (src/conversation/tasks.ts). An open background task shows the end of its
    // output, read again every OUTPUT_POLL_MS while the task runs and the page
    // shows. Which lists and tasks show open is state: a render keeps what
    // Robert opened and closed.

    /** The tasks as last rendered, as JSON: other changes of the view build nothing. */
    let renderedTasks = "null";
    /** The open folds as last rendered, as JSON. */
    let renderedTaskFolds = "";
    /** What each output element shows, so that a render writes only a new output. */
    const shownOutputs = new WeakMap<HTMLElement, string | null | undefined>();
    /** The newest background tasks that the page lists. */
    const BACKGROUND_SHOWN = 20;

    /** A fold of the tasks panel: the set that holds it while it is open, and its key there. */
    function taskFold(node: HTMLDetailsElement): [Set<string>, string] {
      const id = node.dataset.id;
      return id === undefined
        ? [openTaskLists, node.className]
        : [openOutputs, id];
    }

    function renderTasks(): void {
      const panel = byId("tasks");
      const tasks = shownTasks();
      const json = JSON.stringify(tasks);
      if (json !== renderedTasks) {
        renderedTasks = json;
        buildTasks(panel, tasks);
        renderedTaskFolds = "";
      }
      // The folds change in place, so a toggle keeps the focus on its summary.
      const folds = JSON.stringify([...openTaskLists, ...openOutputs]);
      if (folds !== renderedTaskFolds) {
        renderedTaskFolds = folds;
        for (const node of panel.querySelectorAll<HTMLDetailsElement>(
          "details",
        )) {
          const [open, key] = taskFold(node);
          node.open = open.has(key);
        }
      }
      for (const pre of panel.querySelectorAll<HTMLElement>(
        ".bg-task > .output",
      )) {
        showOutput(pre, outputs.get(pre.parentElement?.dataset.id ?? ""));
      }
    }

    function buildTasks(panel: HTMLElement, tasks: Tasks | null): void {
      const parts: HTMLElement[] = [];
      const list = tasks?.list ?? [];
      if (list.length) {
        const done = list.filter((t) => t.status === "completed").length;
        const details = el("details", "task-list");
        const items = el("ol", "body");
        for (const task of list) {
          const running = task.status === "in_progress";
          const item = el(
            "li",
            `task ${task.status}`,
            running ? (task.active ?? task.subject) : task.subject,
          );
          item.title = task.subject;
          items.append(item);
        }
        details.append(
          el("summary", "", `Tasks ${done}/${list.length}`),
          items,
        );
        parts.push(details);
      }
      const background = tasks?.background ?? [];
      if (background.length) {
        const running = background.filter((b) => b.status === "running").length;
        const ended = background.length - running;
        const details = el("details", "background");
        const counts = [
          running && `${running} running`,
          ended && `${ended} ended`,
        ];
        const body = el("div", "body");
        for (const task of background.toReversed().slice(0, BACKGROUND_SHOWN)) {
          body.append(backgroundTask(task));
        }
        details.append(
          el(
            "summary",
            "",
            `Background tasks: ${counts.filter(Boolean).join(", ")}`,
          ),
          body,
        );
        parts.push(details);
      }
      panel.replaceChildren(...parts);
    }

    /** A background task as a block that opens to its output. */
    function backgroundTask(task: BackgroundTask): HTMLElement {
      const node = el("details", `bg-task ${task.status}`);
      node.dataset.id = task.id;
      const summary = el("summary");
      summary.append(
        el("span", "kind", task.kind),
        el("span", "title", task.title),
        el("span", "state", task.outcome ?? "running"),
      );
      if (task.started)
        summary.title = `Started ${when(Date.parse(task.started))}`;
      node.append(summary, el("pre", "output"));
      return node;
    }

    // A click on a summary opens its <details>, and the state follows. The
    // toggle event does not bubble, so the listener captures it. It also fires
    // when a render opens a block, in each view, and the state holds the fold
    // then already. A background task's output loads when the state opens it.
    byId("tasks").addEventListener(
      "toggle",
      (e) => {
        const node = e.target as HTMLDetailsElement;
        const [open, key] = taskFold(node);
        if (open.has(key) === node.open) return;
        setFolds([key], node.open, open);
        const id = node.dataset.id;
        if (id !== undefined && node.open) void loadOutput(id);
        update();
      },
      true,
    );

    function showOutput(
      pre: HTMLElement,
      text: string | null | undefined,
    ): void {
      if (shownOutputs.has(pre) && shownOutputs.get(pre) === text) return;
      shownOutputs.set(pre, text);
      if (text === undefined) pre.textContent = "Loading…";
      else if (text === null) pre.textContent = "The output file is gone.";
      else if (!text) pre.textContent = "No output yet.";
      // The output comes with colors. renderAnsi puts in text, never HTML.
      else renderAnsi(pre, text);
    }

    // ---------------------------------------------------------------------------
    // Rendering. The buffer's state functions change the state and then call
    // update, which renders all of its views. Each part of a view's render
    // changes only what differs from what it showed last, so the nodes that
    // stay keep their place, their focus, and an open menu.

    let updateQueued = false;
    /** The session of the page that the nodes show. A page of another one is a new session. */
    let shownSession: string | null | undefined;
    /** The offset of the newest entry that the last render showed. */
    let shownLastAt = -1;
    /** What the header and the panel last showed: they render again only after a change. */
    let renderedAgent: unknown[] = [];
    /** What the list of subagents last showed. */
    let renderedSubagents: unknown[] = [];

    /** Whether two lists of what a part shows differ in an item. */
    const differs = (a: unknown[], b: unknown[]) =>
      a.length !== b.length || a.some((item, i) => item !== b[i]);

    /** Renders the view from the buffer's state (see Hint). */
    function render(hint?: Hint): void {
      if (signal.aborted) return;
      if (hint === "live") {
        if (updateQueued) return;
        updateQueued = true;
        requestAnimationFrame(() => {
          updateQueued = false;
          render();
        });
        return;
      }
      /** Whether this render shows the first page of a session. */
      let newSession = false;
      if (hint === "page") {
        // A new session: closing the list of subagents first gives the focus
        // back, and the block editor's entry goes with the old session. On a
        // reconnect, the render puts the editor back once its block shows
        // (mountEditor).
        if (shownSession !== undefined && session !== shownSession) {
          subagentsMenu.togglePopover(false);
          blockEditor?.text.reset();
          blockEditor?.text.destroy();
          blockEditor = null;
        }
        newSession = session !== shownSession;
        shownSession = session;
        holdEditorFocus();
        container.replaceChildren();
        nodes = new Map();
        runs = new Map();
      }
      const fromBottom = view.scrollHeight - view.scrollTop;
      const anchor = hint === "load" ? blockInView() : null;
      const toast = byId("notice");
      const toastSig = `${noticeText}\0${noticeLogUrl ?? ""}`;
      if (toast.dataset.sig !== toastSig) {
        toast.dataset.sig = toastSig;
        toast.replaceChildren();
        if (noticeText) {
          toast.append(noticeText);
          if (noticeLogUrl) {
            toast.append(" ");
            const link = document.createElement("a");
            link.href = noticeLogUrl;
            link.className = "notice-log-link";
            link.textContent = "View runner log";
            toast.append(link);
          }
        }
      }
      byId("header-line").hidden = !summaryShown;
      const agent = [
        agentMessage,
        gone,
        hidden,
        connected,
        closedEntry,
        subagentList,
      ];
      if (differs(agent, renderedAgent)) {
        renderedAgent = agent;
        renderHeader();
        renderPanel();
      }
      renderTasks();
      const listed = [subagentList, subagentError, listsSubagents()];
      if (differs(listed, renderedSubagents) || focusFirstRow) {
        renderedSubagents = listed;
        renderSubagents();
      }
      // While the page follows the bottom, a selection on the newest reply
      // moves on to each newer reply.
      const newestReply = () =>
        [...root.querySelectorAll<HTMLElement>(`${BLOCKS}.reply`)].at(-1)
          ?.dataset.key;
      const newest = newestReply();
      const followReply =
        pinned && newest !== undefined && selectedItem()?.key === newest;
      renderEntries();
      renderPins();
      if (followReply) select(newestReply());
      // New entries below show the marker while the page does not follow the
      // bottom (see markNewBelow). Older entries and whole lines come above.
      const last = lastAt();
      if (last > shownLastAt && hint !== "page") markNewBelow(fromBottom);
      shownLastAt = last;
      if (hint === "load") {
        // Chrome's scroll anchoring does not keep the view still at the very
        // top of the page, and may anchor on a block below a gap that grows
        // above it, so the page keeps the block in view still itself, or
        // else its distance from the bottom. A page that follows the bottom
        // stays there: a scroll would cut the glide to the bottom after a
        // send short.
        const node = anchor && blockOf(anchor.key);
        if (pinned) view.scrollTop = view.scrollHeight;
        else if (anchor && node) {
          const delta =
            node.getBoundingClientRect().top -
            view.getBoundingClientRect().top -
            anchor.y;
          // Skip no-op writes when native scroll anchoring already held the
          // block still, so an active touch fling or smooth scroll continues.
          if (Math.abs(delta) >= 0.5) view.scrollTop += delta;
        } else view.scrollTop = view.scrollHeight - fromBottom;
        lastScroll = scrollPlace(view);
        watchGaps();
      }
      if (hint === "page") startPage();
      fitBar();
      radar.show(
        radarRows(
          outline,
          loaded().filter((e) => e.kind === "prompt"),
          Math.max(outline?.end ?? 0, lastAt()),
        ),
      );
      // Not at a reconnect, which sends an empty page again: Robert may have
      // gone to the list since.
      if (newSession) focusEmpty();
    }

    /**
     * The page opens at the bottom, on its last block, and follows it. So
     * does a page whose place, as a split's copy or C-x ← has one, followed the
     * bottom. Any other place starts with the block that was first in view
     * where it was, also in a window of another width. It keeps the selection
     * that render's updateSelection gave it, also one out of view, since a
     * wheel's scroll moves no selection, or else selects the last block.
     * lessismore: a place whose first block in view is older than the first
     * page, as after a gap loaded, starts at the bottom, as a new page
     * does, also when its selection is on the first page. Revisit when Robert
     * comes back to the older part of a long conversation often.
     */
    function startPage(): void {
      const saved = toEnd ? undefined : startPlace;
      const from = saved?.bottom ? undefined : saved;
      startPlace = undefined;
      const byKey = (key: string | undefined) =>
        key
          ? root.querySelector<HTMLElement>(
              `${BLOCKS}[data-key="${CSS.escape(key)}"]`,
            )
          : null;
      // The conversation's last block, not one of the side chat's below it.
      const lastBlock = [...root.querySelectorAll<HTMLElement>(BLOCKS)].at(-1)
        ?.dataset.key;
      const anchor = byKey(from?.anchor?.key);
      if (from && anchor) {
        pinned = false;
        if (!byKey(from.selected)) select(lastBlock);
        // The page reaches its height only as it renders, so the place comes
        // again two frames later, as the restore's does. The first scroll can
        // land at the bottom of the short page, and its scroll event then
        // follows the bottom again, so each scroll to the place stops that.
        const place = () => {
          if (signal.aborted || !anchor.isConnected) return;
          const before = view.scrollTop;
          pinned = false;
          view.scrollTop +=
            anchor.getBoundingClientRect().top -
            view.getBoundingClientRect().top -
            (from.anchor?.y ?? 0);
          keyScrolled = view.scrollTop !== before;
        };
        place();
        if (!linked) requestAnimationFrame(() => requestAnimationFrame(place));
      } else {
        if (!hasTextSelection(saved?.text) || !byKey(saved?.selected))
          select(lastBlock);
        followBottom(false);
      }
      point.restore(true);
      // The note that had the keys takes them again, in the active window,
      // which holds the document's one selection.
      if (saved?.note && inActiveWindow(root)) cards.restoreTo(saved.note);
      watchGaps();
    }

    /** The conversation's block of `key`, which shows. */
    const blockOf = (key: string) =>
      root.querySelector<HTMLElement>(
        `${BLOCKS}[data-key="${CSS.escape(key)}"]`,
      );

    /** The first block in the reading area, and its distance from the view's top, which a load keeps. */
    function blockInView(): { key: string; y: number } | null {
      const viewTop = view.getBoundingClientRect().top;
      const areaTop = readingArea().top;
      for (const node of container.querySelectorAll<HTMLElement>(BLOCKS)) {
        const box = node.getBoundingClientRect();
        if (box.bottom > areaTop && node.dataset.key !== undefined)
          return { key: node.dataset.key, y: box.top - viewTop };
      }
      return null;
    }

    /** Approximate characters per line in the reading column, for intrinsic block heights. */
    function columnChars(): number {
      const mainW = (root.querySelector("main") as HTMLElement | null)
        ?.clientWidth;
      if (!mainW) return LINE_CHARS;
      const chrome = view.classList.contains("narrow") ? 51 : 248;
      return Math.max(MIN_LINE_CHARS, Math.round((mainW - chrome) / CHAR_PX));
    }

    /** The node of each call or entry on the page, by block key, with its block, the entries it shows, and the subagent it links to. */
    let nodes = new Map<
      string,
      {
        block: ItemBlock;
        shows: Entry[];
        link: string | undefined;
        node: HTMLElement;
      }
    >();
    /** The header of each run of calls on the page, by the keys of its items. */
    let runs = new Map<string, HTMLElement>();
    /** The line of branches under each block that branches leave from, by the block's key, with what it shows. */
    let lines = new Map<string, { shows: string; node: HTMLElement }>();

    function renderEntries(): void {
      holdEditorFocus();
      // A class, since a render keeps the nodes of entries that did not change.
      root.classList.toggle("collapse-messages", collapseMessages);
      // A prompt shows the button for its image line, so that line's own
      // large block would be a second one.
      const imageLines = new Set(
        [...entries.values()].flatMap((e) =>
          e.kind === "prompt" && e.imageLine?.at !== undefined
            ? [e.imageLine.at]
            : [],
        ),
      );
      // Each gap goes in as a divider at its end, before the entries of the
      // line there, so that it ends a run of calls, and its marker shows
      // where the page lacks entries (gapNode).
      const gapAt = new Map<Entry, Gap>(
        gaps.map((gap) => [
          {
            kind: "divider",
            label: "",
            text: "",
            time: null,
            at: gap.end,
            n: -2,
          },
          gap,
        ]),
      );
      const sorted = [
        ...loaded().filter(
          (e) => !(e.kind === "large" && imageLines.has(e.at)),
        ),
        ...gapAt.keys(),
      ].sort((a, b) => a.at - b.at || a.n - b.n);
      // The new order of the nodes. A Set keeps the order in which they are added.
      const order = new Set<HTMLElement>();
      const nextNodes: typeof nodes = new Map();
      const nextRuns: typeof runs = new Map();
      const nextLines: typeof lines = new Map();
      /** The open editor's block got a new node. */
      let mountLater = false;
      const place = (
        block: ItemBlock,
        run: HTMLElement | null,
        open = true,
      ) => {
        const gap = block.kind === "entry" ? gapAt.get(block.entry) : undefined;
        if (gap) {
          const node = gapNode(gap);
          node.hidden = !open;
          order.add(node);
          return;
        }
        const shows = entriesOf(block);
        // A call's link comes when the list of subagents loads.
        const link =
          block.kind === "call" ? subagentByCall.get(block.id)?.id : undefined;
        const old = nodes.get(block.key);
        const node =
          old && old.link === link && sameEntries(old.shows, shows)
            ? old.node
            : buildNode(block);
        nextNodes.set(block.key, { block, shows, link, node });
        if (node !== old?.node && block.key === blockEditor?.key)
          mountLater = true;
        node.classList.toggle("in-run", run !== null);
        node.classList.toggle("rewound", run?.dataset.fold === "rewind");
        node.classList.toggle("merged", run?.dataset.fold === "merged");
        // A run's items are in its group, so a folded run's header takes the
        // selection from them (keepSelection in keys.ts).
        if (run) node.dataset.group = run.dataset.group;
        else delete node.dataset.group;
        const context =
          block.kind === "entry" && block.entry.kind === "context";
        const thinking =
          block.kind === "entry" && block.entry.kind === "thinking";
        node.hidden =
          !open ||
          (context && !showContext) ||
          (block.kind === "call" && !showTools) ||
          (thinking && !showThinking);
        order.add(node);
      };
      const branch = ownBranch();
      const leaving =
        family && branch
          ? branchesLeaving(family, branch)
          : new Map<string, BranchJson[]>();
      for (const block of blocks(sorted, sharedBefore(branch, sorted))) {
        if (!("items" in block)) {
          place(block, null);
          const line = leaving.get(block.key);
          if (line) {
            // A line stays while its branches do, so it keeps its focus and a menu its anchor.
            const shows = JSON.stringify(
              line.map((b) => [
                b.id,
                b.agent?.name,
                b.agent?.status === "closed",
              ]),
            );
            const old = lines.get(block.key);
            const node =
              old?.shows === shows
                ? old.node
                : branchLine(machine, block.key, line);
            nextLines.set(block.key, { shows, node });
            order.add(node);
          }
          continue;
        }
        // A run keeps its header while it grows at either end, so that it
        // keeps the selection.
        const header =
          block.items
            .map((item) => runs.get(item.key))
            .find(
              (found) =>
                found && !order.has(found) && found.dataset.fold === block.kind,
            ) ?? runHeader();
        header.dataset.fold = block.kind;
        header.classList.toggle("rewound", block.kind === "rewind");
        const label =
          block.kind === "run"
            ? runLabel(block)
            : block.kind === "shared"
              ? `${block.items.length} blocks from ${family && branch ? parentName(family, branch) : "the parent"}`
              : block.kind === "merged"
                ? `${countLabel(block.items.flatMap(entriesOf))}, merged from ${mergedFrom(block.items)}`
                : isLocal(block.items)
                  ? `${rewindLabel(block)}. The agent records the rewind with your next prompt.`
                  : rewindLabel(block);
        const toggle = header.firstElementChild as HTMLElement;
        if (toggle.textContent !== label) toggle.textContent = label;
        const open = block.items.some((item) =>
          opened.has(runKey(header, item.key)),
        );
        toggle.setAttribute("aria-expanded", String(open));
        // Without tools, a run's header goes, and what else it holds, such
        // as thinking, shows as if outside the run. The header stays in the
        // order, so it keeps its folds for when the tools show again.
        const hideRun = block.kind === "run" && !showTools;
        header.hidden = hideRun;
        order.add(header);
        for (const item of block.items) {
          nextRuns.set(item.key, header);
          place(item, hideRun ? null : header, open || hideRun);
        }
      }
      const end = cutOffNode();
      if (end) order.add(end);
      // Remove the nodes that go, then insert the new ones. Nodes that stay do
      // not move, so the browser's scroll anchoring keeps the view still.
      for (const child of [...container.children]) {
        if (!order.has(child as HTMLElement)) child.remove();
      }
      let cursor = container.firstElementChild;
      for (const node of order) {
        if (node === cursor) cursor = node.nextElementSibling;
        else container.insertBefore(node, cursor);
      }
      nodes = nextNodes;
      runs = nextRuns;
      lines = nextLines;
      cards.render();
      // A reset that x asked for (branch-commands.ts), once its prompt is loaded.
      // After the view's mount, which builds the Rewind dialog's part.
      if (!readOnly && pendingReset(machine, pane) !== null)
        queueMicrotask(askReset);
      // The folds that the state opened or closed since the last render, as
      // S-TAB and the restore do. A node built now opened as it was built.
      const open = [...opened].join("\n");
      if (open !== renderedFolds) {
        renderedFolds = open;
        for (const fold of container.querySelectorAll("details"))
          showFold(fold);
      }
      renderFoldAll();
      if (mountLater) mountEditor();
      editorHadFocus = false;
      // In the same frame as the entries, so the entry of a streamed reply or
      // of a sent prompt takes its place without a moment of both or neither.
      // A moment of neither shrinks the page, and the browser then moves it
      // up from the bottom.
      renderStreamed();
      renderSent();
      renderTop();
      renderLoadAll();
      updateSelection();
      point.restore();
    }

    let cutOff: HTMLElement | null = null;

    /**
     * A closed agent's last divider, when its close cut off a turn, as an
     * interrupt's divider ends one. Only the record names the call that ran:
     * the transcript can miss it (cutOffText).
     */
    function cutOffNode(): HTMLElement | null {
      const turn = closedEntry?.cutOff;
      if (!turn) return null;
      const call = turn.call;
      const shown =
        call !== null &&
        loaded().some((e) => e.kind === "call" && e.id === call.harnessId);
      const text = cutOffText(closedEntry?.agent ?? null, call, shown);
      if (cutOff?.dataset.text !== text) {
        cutOff = el("div", "divider cut-off");
        cutOff.dataset.text = text;
        cutOff.append(
          head("Cut off", closedEntry?.closedAt ?? null),
          el("div", "text", text),
        );
      }
      return cutOff;
    }

    /** The name of the source of the merge of turns that brought these items, as its opening divider names it. */
    function mergedFrom(items: ItemBlock[]): string {
      const first = items[0] && entriesOf(items[0])[0];
      const opening = loaded()
        .filter(
          (e) => e.kind === "divider" && e.merge && first && e.at <= first.at,
        )
        .sort((a, b) => a.at - b.at)
        .at(-1);
      return opening?.kind === "divider" && opening.merge
        ? opening.merge.source.name
        : "another branch";
    }

    /** Whether a rewind fold is the page's own: its first entry lies in the local rewind's range. */
    function isLocal(items: ItemBlock[]): boolean {
      const first = items[0] && entriesOf(items[0])[0];
      if (!local || !first) return false;
      const range = rewindRanges(loaded()).find(
        (r) => r.at === local?.rewind.at,
      );
      return !!range && range.after < first.at && first.at < range.at;
    }

    const sameEntries = (a: Entry[], b: Entry[]) =>
      a.length === b.length && a.every((entry, i) => entry === b[i]);

    /** Counts the run headers, so that each has a key of its own. */
    let runCount = 0;

    function runHeader(): HTMLElement {
      const node = el("div", "run");
      // A run grows at either end, so no item names it for good. The header
      // heads the run's group (see render).
      const key = `run ${++runCount}`;
      node.dataset.key = key;
      node.dataset.group = key;
      node.dataset.header = "";
      const toggle = el("button", "run-toggle");
      toggle.type = "button";
      toggle.setAttribute("aria-expanded", "false");
      node.append(toggle);
      return node;
    }

    function buildNode(block: ItemBlock): HTMLElement {
      const node =
        block.kind === "call"
          ? callNode(block)
          : block.kind === "artifact"
            ? artifactNode(block)
            : entryNode(block.entry);
      node.classList.add("entry");
      node.dataset.key = block.key;
      node.dataset.what = blockWhat(block);
      const part = blockAddress(block);
      if (part) node.dataset.block = part;
      // Until it first lays out (content-visibility in conversation.css), a
      // prompt or a reply takes the height that its text likely takes, so
      // the scrollbar tells the conversation's length.
      if (supportsScrollAnchor) {
        const height = likelyHeight(block, columnChars());
        if (height !== null)
          node.style.containIntrinsicSize = `auto ${height}px`;
      }
      return node;
    }

    function callNode({ id, call, result }: CallBlock): HTMLElement {
      const line: HTMLElement[] = [el("span", "tool", call?.tool ?? "Result")];
      // Some calls have no title, such as AskUserQuestion and some MCP tools.
      const title = call ? call.title : "its call is further up";
      if (title) line.push(el("span", "title", title));
      if (result?.error) line.push(el("span", "failed", "failed"));
      // A link in the summary opens its page and leaves the block as it is.
      const subagent = subagentByCall.get(id);
      if (subagent) {
        const link = el("a", "open-subagent", "Open subagent");
        link.href = agentPage("subagents", subagent.id);
        line.push(link);
      }
      return details("call", [`call ${id}`], line, (body) => {
        // Some inputs are empty, such as those of Codex's image scripts.
        if (call?.input.trim()) body.append(el("pre", "input", call.input));
        if (!result) {
          // A closed agent's call never gets one.
          const none = closed ? "No result." : "No result yet.";
          body.append(el("p", "muted", none));
        } else {
          if (result.diff) body.append(diffNode(result.diff));
          if (result.output.trim()) {
            body.append(
              el(
                "pre",
                result.error ? "output error" : "output",
                result.output,
              ),
            );
          } else if (
            !result.diff &&
            !result.images.length &&
            !result.imageLine
          ) {
            body.append(el("p", "muted", "No output."));
          }
          body.append(...images(result.images), ...imageLineButton(result));
        }
        body.append(...showAll([call, result]));
      });
    }

    /**
     * The view block that went before a prompt of Clippy's box, folded into
     * a line that names its windows, as indented JSON (CLIPPY.org).
     */
    function viewDetails(view: string | undefined): HTMLElement[] {
      if (view === undefined) return [];
      let text = view;
      let windows: number | undefined;
      try {
        const parsed = JSON.parse(view);
        text = JSON.stringify(parsed, null, 1);
        windows = Object.keys(parsed.windows ?? {}).length;
      } catch {
        // Not JSON: it shows as it came.
      }
      const node = el("details", "view");
      const label =
        windows === undefined
          ? "view"
          : `view · ${windows} window${windows === 1 ? "" : "s"}`;
      const summary = el("summary", "", label);
      summary.title = "What the prompt told Clippy about the tab";
      node.append(summary, el("pre", "", text));
      return [node];
    }

    /**
     * The marker of a branch's start that went before the branch's first
     * prompt, folded into a line that names the parent: what ama told the
     * agent there (BRIEF.org, "The start marker").
     */
    function branchStartDetails(marker: string | undefined): HTMLElement[] {
      const start = marker === undefined ? null : readBranchStart(marker);
      if (!start) return [];
      const node = el("details", "view branch-start");
      const summary = el("summary", "", `branch of ${start.parentName}`);
      summary.title = "What ama told the agent here: that it is a branch";
      node.append(summary, el("pre", "", start.note));
      return [node];
    }

    function policyNoticeDetails(notice: string | null): HTMLElement[] {
      if (!notice) return [];
      const node = el("details", "view policy-update");
      const summary = el("summary", "", "policy updated");
      summary.title =
        "Communication policy update delivered to the agent with this prompt";
      node.append(summary, el("pre", "", notice));
      return [node];
    }

    /**
     * The prompt of a wait that fired (ama wait), folded into a chip: why
     * it fired and the first line of the agent's text. Agents fire many
     * waits with long texts, which would bury the turns' work.
     */
    function wakeDetails(text: string): HTMLElement[] {
      const wake = readFiredPrompt(text);
      if (!wake) return [];
      const node = el("details", "view wake");
      const summary = el("summary", "", `⏲ fired: ${wake.why}`);
      const purpose = waitText({ prompt: wake.text });
      if (purpose) summary.append(el("span", "purpose", ` · ${purpose}`));
      summary.title = `The wait ${wake.id} that the agent set with ama wait fired, and ama sent it this prompt`;
      node.append(summary, el("pre", "", text));
      return [node];
    }

    /**
     * A prompt with agents' messages (readAgentMessages): its own text, then
     * each message under a line with its sender, when it came, and how long
     * it waited, in place of the "From" line that the agent got. All of it is
     * one .markdown, so that the cursor, notes, and the editor find the
     * prompt's text as in any prompt: each message renders after as many
     * empty lines as come before it in the prompt, so its blocks' data-line
     * is the prompt's, and the sender's line has no source (mapMarkdown).
     * With t m, a message shows only that line and its first line.
     */
    function messagesNode(mine: string, messages: ReadMessage[]): HTMLElement {
      const node = html("markdown", mine && markdown.prompt(mine, machine));
      for (const message of messages) {
        const part = el("section", "message");
        const top = el("div", "message-head");
        top.dataset.noSource = "";
        const sender = html(
          "",
          markdown.prompt(`[${message.from}](ama:${message.from})`, machine),
        ).querySelector("a");
        const waited = message.waited ? `, waited ${message.waited} min` : "";
        const first = message.text.trimStart().split("\n")[0] ?? "";
        top.append(
          sender ?? message.from,
          el("span", "", ` · sent ${message.sent}${waited}`),
          el("span", "preview", ` ${first}`),
        );
        const body = html(
          "",
          markdown.prompt("\n".repeat(message.line) + message.text, machine),
        );
        part.append(top, ...body.childNodes);
        node.append(part);
      }
      return node;
    }

    /**
     * A page that the agent showed with ama show, in a frame that the
     * server's policy sandboxes (src/server/artifacts.ts). The frame's script
     * posts its page's height (see the message listener below).
     */
    function artifactNode({ artifact, result }: ArtifactBlock): HTMLElement {
      const host = closed ? (closedEntry?.machine ?? machine) : machine;
      const url = artifactUrl(host, artifact);
      const node = el("div", "artifact");
      const open = el("a", "", "Open");
      open.href = url;
      open.target = "_blank";
      open.rel = "noopener";
      open.title = "Open the page in a tab of its own";
      const bar = el("div", "artifact-bar");
      bar.append(el("span", "title", artifact.title), open);
      const iframe = el("iframe");
      iframe.src = url;
      iframe.title = artifact.title;
      // The server's policy sandboxes the page too. This holds also for an
      // answer without it.
      iframe.setAttribute(
        "sandbox",
        "allow-scripts allow-forms allow-modals allow-popups allow-popups-to-escape-sandbox allow-downloads",
      );
      iframe.referrerPolicy = "no-referrer";
      iframe.loading = "lazy";
      node.append(agentHead(result.at, result.time), bar, iframe);
      return node;
    }

    function entryNode(entry: EntryBlock["entry"]): HTMLElement {
      const key = keyOf(entry);
      switch (entry.kind) {
        case "prompt": {
          const { who, mine, messages, fired, notice, policyNotice } =
            readPrompt(entry.text);
          const wake = wakeDetails(fired);
          const onlyWake = wake.length > 0 && !mine && !messages;
          const node = el(
            "article",
            onlyWake
              ? "prompt wake"
              : notice
                ? "prompt notice"
                : messages
                  ? "prompt agents"
                  : "prompt",
          );
          // M-p and M-n step only through Robert's own prompts.
          if (who === "you") node.dataset.prompt = "";
          const absorbed = entry.absorbed
            ? [
                tag(
                  "absorbed",
                  "Claude got this prompt during its turn, with a tool result, and kept working",
                ),
              ]
            : [];
          node.append(
            head(
              who,
              entry.time,
              ...absorbed,
              // A rewind goes back only to a prompt since the newest switch.
              ...(earlierStint(entry.at) ? [] : [rewindButton(entry.at)]),
            ),
            ...branchStartDetails(entry.branchStart),
            ...policyNoticeDetails(policyNotice),
            ...viewDetails(entry.view),
            ...(onlyWake
              ? []
              : [
                  messages
                    ? messagesNode(mine, messages)
                    : html("markdown", markdown.prompt(mine, machine)),
                ]),
            ...wake,
            ...images(entry.images),
            ...imageLineButton(entry),
            ...showAll([entry]),
          );
          return node;
        }
        case "reply": {
          // A reply that is not final is a progress note, such as Codex's commentary.
          const node = el("article", "reply");
          const top = agentHead(entry.at, entry.time);
          if (!entry.final) top.title = "A progress note";
          node.append(
            top,
            html("markdown", markdown.reply(entry.text, machine)),
            ...showAll([entry]),
          );
          return node;
        }
        case "thinking":
        case "context":
          return details(
            entry.kind,
            [key],
            [
              el(
                "span",
                "kind",
                entry.kind === "thinking" ? "Thinking" : entry.label,
              ),
              el("span", "preview", firstLine(entry.text)),
            ],
            (body) =>
              body.append(el("div", "text", entry.text), ...showAll([entry])),
          );
        case "divider": {
          if (entry.merge) return mergeNode(entry, entry.merge);
          if (entry.miss) {
            const node = el("div", "divider cache-miss");
            // As in the mockup, without a clock: the call's reply shows it.
            node.append(head(missLabel(entry.miss), null));
            return node;
          }
          const node = el("div", "divider");
          const top = head(entry.label, entry.time);
          // A harness switch's divider starts each later stint, and its text
          // is the note that the next model got. On a phone, its label names
          // only the side that the switch went to (conversation.css). The
          // label's form comes from markerDivider in src/conversation/marker.ts.
          const to = /^Switched from .+ to (.+)$/.exec(entry.label)?.[1];
          if (to) {
            top
              .querySelector(".who")
              ?.replaceChildren(
                el("span", "long", entry.label),
                el("span", "short", `→ ${to}`),
              );
          }
          node.append(top);
          if (entry.text) {
            node.append(
              details(
                "divider-text",
                [key],
                [to ? "What the next model got" : "Details"],
                (body) => {
                  let text: HTMLElement;
                  if (entry.markdown) {
                    text = html(
                      "markdown",
                      markdown.reply(entry.text, machine),
                    );
                  } else {
                    // A command's output from a terminal has colors (claude.ts).
                    text = el("div", "text");
                    renderAnsi(text, entry.text);
                  }
                  body.append(text, ...showAll([entry]));
                },
              ),
            );
          }
          return node;
        }
        case "large": {
          const node = el("div", "large");
          node.append(
            head("Large transcript line", entry.time),
            el("span", "label", entry.label),
            " ",
            lineButton(entry.at, `Load (${size(entry.bytes)})`),
          );
          return node;
        }
      }
    }

    /**
     * A cache miss's text, with the dollars once the quota brought the
     * prices (store.prices).
     */
    function missLabel(miss: CacheMiss): string {
      const price = miss.model ? snapshotPrice(miss.model, store.prices) : null;
      return missText(miss, price);
    }

    /** The prices came after the dividers: they name their dollars now. */
    function renderMissLabels(): void {
      for (const { block, node } of nodes.values()) {
        const entry = block.kind === "entry" ? block.entry : null;
        const who = node.querySelector(".who");
        if (entry?.kind === "divider" && entry.miss && who)
          who.textContent = missLabel(entry.miss);
      }
    }

    /**
     * A merge's divider (BRIEF.org, "Merges"): "Merged from" the source,
     * as a chip that opens it, and how; for a merge as a prompt, its body.
     * The turns of a merge as history fold under it (blocks.ts).
     */
    function mergeNode(
      entry: Extract<Entry, { kind: "divider" }>,
      merge: Merge,
    ): HTMLElement {
      const node = el("div", "divider merge-divider");
      const how =
        merge.way === "message"
          ? "as a message"
          : merge.way === "blocks"
            ? "as picked blocks"
            : merge.as === "history"
              ? "all its turns, as history"
              : "all its turns, as one prompt";
      node.append(
        head(
          "Merged from",
          entry.time,
          chip(merge.source.name, `${machine}:${merge.source.agent}`),
          el("span", "muted", how),
        ),
      );
      if (entry.text)
        node.append(
          html("markdown merge-body", markdown.prompt(entry.text, machine)),
          ...showAll([entry]),
        );
      return node;
    }

    /**
     * An entry's first line: when, and who. A prompt's and a reply's stand in
     * the gutter (conversation.css). Who is null for the agent: the gutter
     * names its harness, which the page may learn only after the entries
     * (renderHeader).
     */
    function head(
      who: string | null,
      time: string | null,
      ...extra: Node[]
    ): HTMLElement {
      const node = el("div", "head");
      const ms = time === null ? Number.NaN : Date.parse(time);
      if (!Number.isNaN(ms)) {
        const stamp = el("time", "", clock(ms));
        stamp.dateTime = time ?? "";
        stamp.title = when(ms);
        node.append(stamp);
      }
      node.append(el("span", who === null ? "who harness" : "who", who ?? ""));
      node.append(...extra);
      return node;
    }

    /**
     * The head of the agent's entry at `at`. After a harness switch, its
     * gutter names the program of the entry's stint, and its title the model.
     * lessismore: right after a first switch, the agent's new program comes
     * before the new page, so the old replies name it until the page comes.
     * Revisit when that page is slow in use.
     */
    function agentHead(at: number, time: string | null): HTMLElement {
      const node = head(null, time);
      const stint = stintOf(at);
      if (stint) {
        node.style.setProperty("--harness", JSON.stringify(stint.harness));
        const who = node.querySelector<HTMLElement>(".harness");
        if (who) who.title = sideName(stint);
      }
      return node;
    }

    const firstLine = (text: string) =>
      text.trimStart().split("\n", 1)[0]?.slice(0, 200) ?? "";

    /**
     * Colors the lines of a unified diff. Codex, Grok, and Pi put "--- " and
     * "+++ " file headers before each file's hunks.
     */
    function diffNode(diff: string): HTMLElement {
      const node = el("pre", "diff");
      for (const line of diff.split("\n")) {
        const kind = /^(---|\+\+\+) /.test(line)
          ? "file"
          : line.startsWith("@@")
            ? "hunk"
            : line.startsWith("+")
              ? "add"
              : line.startsWith("-")
                ? "del"
                : "";
        node.append(el("span", kind, `${line}\n`));
      }
      return node;
    }

    /** The server sends image data only for PNG, JPEG, GIF, and WebP. */
    function images(list: Image[]): HTMLElement[] {
      return list.map((image) => {
        const about = `${image.mime}, ${size(image.bytes)}`;
        if (!image.data)
          return el(
            "p",
            "muted",
            `An image (${about}) that the page does not show.`,
          );
        const img = el("img");
        img.src = image.data;
        img.alt = `An image (${about})`;
        return img;
      });
    }

    /** "Show all" buttons for clipped entries, one per transcript line. `clipped` counts characters. */
    function showAll(list: (Entry | null)[]): HTMLElement[] {
      const lines = new Map<number, number>();
      for (const entry of list) {
        if (entry?.clipped) {
          lines.set(
            entry.at,
            Math.max(lines.get(entry.at) ?? 0, entry.clipped),
          );
        }
      }
      return [...lines].map(([at, length]) =>
        lineButton(
          at,
          `Show all (${length.toLocaleString("en-US")} characters)`,
        ),
      );
    }

    /** A prompt's Rewind button. It shows only where a rewind works (see canRewind and conversation.css). */
    function rewindButton(at: number): HTMLElement {
      const button = el("button", "button rewind", "↶ Rewind");
      button.type = "button";
      button.title = "Rewind the agent to this prompt";
      button.dataset.rewind = String(at);
      return button;
    }

    /** A button that loads the whole transcript line at `at`. */
    function lineButton(
      at: number,
      label: string,
      previous?: number,
    ): HTMLElement {
      const button = el("button", "button", label);
      button.type = "button";
      button.dataset.at = String(at);
      if (previous !== undefined) button.dataset.previous = String(previous);
      return button;
    }

    /**
     * The button that loads a prompt's or tool result's images when they were
     * too large to come with the page (see ImageLine).
     */
    function imageLineButton(entry: Entry): HTMLElement[] {
      if (
        (entry.kind !== "prompt" && entry.kind !== "result") ||
        !entry.imageLine
      )
        return [];
      const { at, bytes, count } = entry.imageLine;
      const what = count === 1 ? "the image" : `the ${count} images`;
      return [lineButton(entry.at, `Load ${what} (${size(bytes)})`, at)];
    }

    /** Sets a part's text, and its title to the same, which shows the text in full where the line shortens it. */
    function showFull(part: HTMLElement, text: string): void {
      part.textContent = text;
      part.title = text;
    }

    // ---------------------------------------------------------------------------
    // Collapsed blocks. Their bodies render when they first open.

    /** The open folds as last rendered, joined: a render opens and closes the <details> only after a change. */
    let renderedFolds = "";
    /** Each <details>' keys, and its body's builder until the body is built. */
    const folds = new WeakMap<
      HTMLDetailsElement,
      { keys: string[]; build?: () => void }
    >();

    /** The key in `opened` of a run's item, apart from the item's own fold, and a fold's apart from a run's, by the fold's kind. */
    const runKey = (header: HTMLElement, item: string) =>
      `${header.dataset.fold ?? "run"} ${item}`;

    function details(
      className: string,
      keys: string[],
      line: (Node | string)[],
      build: (body: HTMLElement) => void,
    ): HTMLDetailsElement {
      const node = el("details", className);
      const summary = el("summary");
      summary.append(...line);
      const body = el("div", "body");
      node.append(summary, body);
      folds.set(node, { keys, build: () => build(body) });
      showFold(node);
      return node;
    }

    /** Shows a <details> open while one of its keys is, and builds its body when it first opens. */
    function showFold(node: HTMLDetailsElement): void {
      const fold = folds.get(node);
      if (!fold) return;
      node.open = fold.keys.some((key) => opened.has(key));
      if (node.open && fold.build) {
        fold.build();
        fold.build = undefined;
      }
    }

    // A click on a summary opens its <details>, and the state follows. The
    // toggle event does not bubble, so the listener captures it. It also fires
    // when a render opens or closes a <details>, which changes nothing then.
    container.addEventListener(
      "toggle",
      (e) => {
        const node = e.target as HTMLDetailsElement;
        const keys = folds.get(node)?.keys ?? [];
        if (keys.some((key) => opened.has(key)) === node.open) return;
        setFolds(keys, node.open);
        update();
      },
      true,
    );

    container.addEventListener("click", (e) => {
      const target = e.target as Element;
      const toggle = target.closest(".run-toggle");
      if (toggle) {
        const header = toggle.parentElement as HTMLElement;
        const keys = [...runs]
          .filter(([, run]) => run === header)
          .map(([item]) => runKey(header, item));
        setFolds(keys, !keys.some((key) => opened.has(key)));
        update();
        return;
      }
      const code = target.closest<HTMLElement>("button[data-copy-code]");
      if (code) return void copyCode(code);
      const rewind = target.closest<HTMLElement>("button[data-rewind]");
      if (rewind) return askRewind(Number(rewind.dataset.rewind));
      const button = target.closest<HTMLButtonElement>("button[data-at]");
      if (button) {
        button.disabled = true;
        // A loaded line renders without its button.
        const { at, previous } = button.dataset;
        const before = previous === undefined ? undefined : Number(previous);
        void loadLine(Number(at), before).then((loaded) => {
          if (!loaded) button.disabled = false;
        });
      }
    });

    // A double click on inline code selects all of it. The browser would select
    // one word, and code such as `dorny/paths-filter` holds characters that end
    // a word. In a code block, a double click still selects a word.
    container.addEventListener("dblclick", (e) => {
      const code = (e.target as Element).closest("code");
      if (code && !code.closest("pre")) getSelection()?.selectAllChildren(code);
    });

    function setAll(open: boolean): void {
      for (const node of container.querySelectorAll("details"))
        setFolds(folds.get(node)?.keys ?? [], open);
      for (const [item, header] of runs) setFolds([runKey(header, item)], open);
      update();
    }
    /** What S-TAB matches: an open block. */
    const OPEN_BLOCK = "details[open], .run-toggle[aria-expanded=true]";
    /** Visible foldable blocks in the transcript, for the mobile Collapse/Expand all button. */
    const VISIBLE_FOLD =
      ":scope > details:not([hidden]), :scope > :not([hidden]) details, :scope > :not([hidden]) > .run-toggle";

    /** Updates the mobile Collapse all / Expand all button in the mode line. */
    function renderFoldAll(): void {
      const button = byId<HTMLButtonElement>("fold-all");
      const anyFold = container.querySelector(VISIBLE_FOLD) !== null;
      button.hidden = !anyFold;
      if (!anyFold) return;
      const open = container.querySelector(OPEN_BLOCK) !== null;
      const label = open ? "Collapse all" : "Expand all";
      if (button.title === label && button.innerHTML) return;
      button.title = label;
      button.setAttribute("aria-label", label);
      button.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true">${open ? ICONS.collapse : ICONS.expand}</svg>`;
    }
    byId("fold-all").addEventListener("click", () => toggleAll(), { signal });

    // ---------------------------------------------------------------------------
    // The top says how the conversation starts, and a marker in the blocks
    // shows each gap, which loads as it comes near the view.

    /** What the top showed last: it builds again only after a change. */
    let renderedTop: unknown[] = [];

    function renderTop(): void {
      const shows = [transcript, topGap() === undefined, gone];
      if (!differs(shows, renderedTop)) return;
      renderedTop = shows;
      const top = byId("top");
      // Gone before the first page, such as an agent that the server does not
      // list: the line at the end says so.
      if (transcript === undefined) top.replaceChildren(gone ? "" : "Loading…");
      else if (!transcript) {
        top.replaceChildren("No transcript to show.");
      } else if (!topGap()) {
        top.replaceChildren("The start of the conversation.");
      } else top.replaceChildren();
    }

    /** The mode line's progress of the load of the whole conversation (loadAll), with its Cancel. */
    function renderLoadAll(): void {
      const segment = byId("load-all");
      segment.hidden = byId("load-all-cancel").hidden = !loadingAll;
      if (!loadingAll) return;
      const { total } = loadingAll;
      const done = total - gapBytes();
      (segment.querySelector(".gauge > span") as HTMLElement).style.width =
        `${Math.round((100 * done) / total)}%`;
      byId("load-all-size").textContent = `${size(done)} of ${size(total)}`;
    }

    /** Each gap's marker, with what it showed, so a gap that stays keeps its node and its button's focus. */
    const gapNodes = new WeakMap<Gap, { node: HTMLElement; shows: string }>();
    /** The gap of each marker, for the observer. */
    const gapOfNode = new WeakMap<Element, Gap>();

    /**
     * The marker of a gap: what the page lacks there, buttons that load a
     * page into it from either end, and one that loads all gaps (loadAll).
     * The gap before the oldest entries loads back only: forward it starts
     * at the conversation's start, as M-<.
     */
    function gapNode(gap: Gap): HTMLElement {
      const shows = JSON.stringify([
        loading === gap,
        loading !== null || loadingAll !== null,
        gapError,
        gone,
      ]);
      const known = gapNodes.get(gap);
      if (known?.shows === shows) return known.node;
      const node = known?.node ?? el("div", "gap");
      // Keep the marker's height steady while it shows "Loading…" so starting
      // a load never shifts the blocks below it (especially on narrow screens
      // where the buttons wrap onto multiple lines).
      if (loading === gap && known?.node) {
        const height = known.node.getBoundingClientRect().height;
        if (height > 0) node.style.minHeight = `${height}px`;
      } else {
        node.style.minHeight = "";
      }
      gapNodes.set(gap, { node, shows });
      gapOfNode.set(node, gap);
      const button = (label: string, title: string, load: () => unknown) => {
        const it = el("button", "button", label);
        it.type = "button";
        it.title = title;
        it.disabled = loading !== null || loadingAll !== null;
        it.addEventListener("click", () => void load());
        return it;
      };
      const all = button(
        "Load all",
        "Load the whole conversation, a page at a time",
        loadAll,
      );
      if (gone)
        // The server reads only the transcripts of agents it lists.
        node.replaceChildren(
          "The agent is gone, so these entries do not load.",
        );
      else if (loading === gap) node.replaceChildren("Loading…");
      else if (gap.start === null)
        node.replaceChildren(
          gapError ? `Could not load older entries: ${gapError} ` : "",
          button(
            gapError ? "Try again" : "Load older entries",
            "Load the entries before the oldest ones here",
            () => loadGap(gap, "back"),
          ),
          " ",
          all,
        );
      else {
        const start = gap.start;
        node.replaceChildren(
          gapError
            ? `Could not load these entries: ${gapError} `
            : `${size(gap.end - start)} of the conversation not loaded `,
          button(
            "Load forward",
            "Load the entries right after the part above",
            () => loadGap(gap, start),
          ),
          " ",
          button(
            "Load back",
            "Load the entries right before the part below",
            () => loadGap(gap, "back"),
          ),
          " ",
          all,
        );
      }
      return node;
    }

    // A gap loads from the end that comes within a screen of the view: back
    // from its end while its marker lies above the view's middle, as when
    // Robert scrolls up to it, and forward while it lies below. After a
    // load, it loads again while its marker stays near. After an error, it
    // loads only on a click.
    const gapObserver = new IntersectionObserver(
      (records) => {
        if (gapError || loading) return;
        const box = view.getBoundingClientRect();
        const middle = (box.top + box.bottom) / 2;
        for (const record of records) {
          const gap = gapOfNode.get(record.target);
          if (!record.isIntersecting || !gap || !gaps.includes(gap)) continue;
          const at = record.boundingClientRect;
          const back = gap.start === null || at.top + at.height / 2 < middle;
          void loadGap(gap, back ? "back" : (gap.start ?? 0));
          return;
        }
      },
      { root: view, rootMargin: "100% 0px 100% 0px" },
    );
    signal.addEventListener("abort", () => gapObserver.disconnect());
    /**
     * The gaps on one side of a place in the blocks, or of their end for
     * null, for a search that goes on beyond the loaded part (isearch in
     * keyboard.ts): the marker of the nearest one, the bytes that they
     * hold, and a load of a page into the nearest one, from its end that
     * faces the place.
     */
    function gapsBeyond(at: Node | null, backward: boolean) {
      const side = [
        ...container.querySelectorAll<HTMLElement>(":scope > .gap"),
      ].flatMap((marker) => {
        const gap = gapOfNode.get(marker);
        if (!gap || !gaps.includes(gap)) return [];
        const before =
          at === null ||
          (marker.compareDocumentPosition(at) &
            Node.DOCUMENT_POSITION_FOLLOWING) !==
            0;
        return before === backward ? [{ gap, marker }] : [];
      });
      const nearest = backward ? side.at(-1) : side[0];
      if (gone || !nearest) return undefined;
      const { gap, marker } = nearest;
      return {
        marker,
        bytes: side.reduce(
          (sum, { gap: g }) => sum + g.end - (g.start ?? 0),
          0,
        ),
        load: async () => {
          await untilLoaded();
          // A scroll may have loaded it meanwhile.
          if (!gaps.includes(gap)) return true;
          return loadGap(gap, backward ? "back" : (gap.start ?? 0));
        },
      };
    }

    /** Observes the gaps' markers again. The observer then reports each once, also one that stayed near the view after a load. */
    function watchGaps(): void {
      gapObserver.disconnect();
      for (const node of container.querySelectorAll(":scope > .gap"))
        gapObserver.observe(node);
    }

    // ---------------------------------------------------------------------------
    // The prompt and answer panel at the bottom (agent-panel.ts). A prompt sent
    // from it shows below the entries, marked "sent", once it reached the agent,
    // until the live stream brings an entry that records it (sent.ts). While it
    // waits in the runner's queue, only the panel's queue shows it.

    /** Whether RET in the prompt box sends now (immediate-send), as the panel says. */
    let retSends = true;
    /**
     * Whether the page has its keys (registerKeys below). The panel says
     * whether RET sends once while it starts, before that, and the first
     * render comes after it, since it selects.
     */
    let keysRegistered = false;
    /**
     * The hint line's keys to send and to start a new line: with immediate-send
     * off, RET starts a new line, and send's other keys send.
     */
    function showSendHints(): void {
      const send = keysOf("send");
      byId("send-key").textContent =
        (retSends ? send[0] : send.find((k) => k !== "RET")) ?? "";
      byId("newline-key").textContent = retSends
        ? (commandKey("newline") ?? "")
        : "RET";
    }

    /**
     * Starts the closed agent again under its ID, in `folder` or else its
     * own, as R on the Recently closed page does, and shows its conversation
     * in this window.
     */
    async function resumeClosedAgent(folder?: string): Promise<void> {
      const entry = closedEntry;
      if (!entry?.resumable || entry.transcriptDeleted) {
        echo("No runner continues this agent's conversation");
        return;
      }
      if (resumingClosed) return;
      resumingClosed = true;
      echo(
        `Resuming ${entry.agent ?? "the agent"} in ${folder ?? entry.cwd}…`,
        true,
      );
      try {
        const answer = await resumeClosed(entry, folder, signal);
        echo("");
        // When the folder is gone, the palette asks for another one.
        if (answer.folderGone)
          void askResumeFolder(entry, signal, (f) => void resumeClosedAgent(f));
        else if (answer.canceled) return;
        else if (answer.conversation) go(root, answer.conversation);
        // A runner's agent that closed again at once has no page.
        else
          notice(
            "The agent closed again at once. Its runner's log says why.",
            true,
            logBufferPath({
              kind: "runner",
              machine: entry.machine,
              id: entry.agentId,
              source: "merged",
            }),
          );
      } catch (err) {
        if (signal.aborted) return;
        echo("");
        notice(
          `Could not resume the agent: ${errorMessage(err)}`,
          true,
          logBufferPath({
            kind: "runner",
            machine: entry.machine,
            id: entry.agentId,
            source: "merged",
          }),
        );
      } finally {
        resumingClosed = false;
      }
    }

    /**
     * Opens the branch dialog for the page's live agent: after the selected
     * block's turn, or with its open side chat as the branch's first prompt,
     * after the block where the side chat was asked.
     */
    function forkAgent(): void {
      const message = gone ? null : agentMessage;
      if (readOnly || !message?.agent) {
        echo("Only a live agent's page starts a branch");
        return;
      }
      const side = agentPanel.sideFork();
      const at = side ? side.at : selectedPoint();
      const branch = ownBranch();
      const words = branch && at && turnWords(branch, at.at);
      askFork({
        show: (address) => go(root, address),
        notice: lastingNotice,
        signal,
        machine,
        agent: {
          id: message.agent.record.id,
          name: message.name,
          conversation: message.agent.record.conversation !== undefined,
        },
        where: `In workspace "${message.workspace}" on ${message.machine}.`,
        // The dialog names the block's turn as the menus do ("turn 2, …"),
        // and the page's block while the family is still on its way.
        ...(at && {
          at: {
            at: at.at,
            text: side
              ? `After ${at.what}.`
              : words
                ? `After ${words}.`
                : `After the turn of the ${at.what}.`,
          },
        }),
        side,
      });
    }

    /**
     * Opens a menu of branch-commands.ts for the selected block: this
     * conversation is the current branch, and the branch at point, or its
     * side chat while the prompt box has the focus and asks the side chat.
     */
    function branchMenu(open: (at: BranchAt) => void): void {
      if (!family) {
        echo(familyError ?? "The branches are still loading");
        return;
      }
      const selected = selectedPoint();
      const own = agentPage();
      open({
        family,
        branch: pane,
        block: selected && { at: selected.at, n: selected.n },
        side:
          sideOpen(`${machine}/${pane}`) &&
          agentPanel.node.contains(document.activeElement),
        current: pane,
        anchor:
          selectedBlock()?.querySelector<HTMLElement>(":scope > .head") ??
          selectedBlock() ??
          byId("name"),
        show: (address) => {
          if (new URL(address, location.href).pathname !== own)
            go(root, address);
        },
        notice: lastingNotice,
        signal,
      });
    }

    /** The selected block of the conversation, by its first entry's line and what it is, or null. */
    function selectedPoint(): { at: number; n: number; what: string } | null {
      let node = selectedBlock();
      // A line of branches stands for the block above it, which it names.
      if (node?.matches(".branch-line"))
        node =
          nodes.get(node.dataset.key?.slice("branches ".length) ?? "")?.node ??
          null;
      const first = selectedEntries(node?.dataset.key)?.[0];
      if (!node?.matches(BLOCKS) || !first) return null;
      return { at: first.at, n: first.n, what: node.dataset.what ?? "block" };
    }

    const agentPanel = createAgentPanel({
      notice,
      root,
      onImmediateSend: (on) => {
        retSends = on;
        if (keysRegistered) showSendHints();
      },
      onPrompt: (mark, reached) => {
        void markSent(mark, reached);
        // Robert wants to see what he sent, and what follows: the view follows
        // the bottom again, and glides there at once instead of jumping, also
        // for a prompt that waits in the queue. Its mark glides into view too.
        // With conversation.scroll-to-bottom-on-send false, a view that
        // Robert scrolled up stays where it is. A key move stops the
        // following also at the bottom, so the view's place counts too.
        if (!savedScrollToBottomOnSend() && !pinned && !atBottom()) return;
        glide = true;
        followBottom(true);
      },
      onStopRewind: ({ at, text }) => {
        sent = withoutSent(sent, {
          kind: "prompt",
          text,
          absorbed: false,
          images: [],
          time: null,
          at,
          n: 0,
        });
        markRewound(at);
      },
      height: savedPromptHeight(),
      completion: savedCompletion,
      entries: loaded,
      recommendButton: true,
      ...(boxed && {
        placeholder: "Ask Clippy. It sees your windows.",
        prefix: () => viewPrefix(JSON.stringify(tabView())),
      }),
      side: true,
      forkSide: () => forkAgent(),
      // The side chat's blocks and the question form's question follow the
      // conversation's in the selection. Before the first page, the page's
      // render reads them with its blocks.
      blocksChanged: () => {
        scheduleFitDock();
        if (!keysRegistered || !container.querySelector(BLOCKS)) return;
        updateSelection();
        point.restore();
      },
      resume: (machine, pane, program) =>
        openResume(lastingNotice, signal, machine, pane, program),
      signal,
    });
    byId("dock-line").after(agentPanel.node);

    // ---------------------------------------------------------------------------
    // Pins (BRIEF.org, "Pins"): the mark of each pinned block, and the pin
    // box above the side chat's box, whose block the selection, the cursor,
    // and the block commands take as one of the conversation's.

    /** The selection's key of the pin box's block. */
    const PIN_KEY = "pin";
    const pinBox =
      subagentId === null
        ? createPinBox({
            key: `${machine}/${pane}`,
            // As the side chat's blocks, the pin's block follows the
            // conversation's in the selection.
            changed: () => {
              scheduleFitDock();
              if (!keysRegistered || !container.querySelector(BLOCKS)) return;
              updateSelection();
              point.restore();
            },
            action: (what, address) => {
              if (what === "go-to") void goToPinned(address);
              else if (what === "note") notePinned([address], false);
              else
                void changePin("unpin", address).then((ok) => {
                  if (ok) echo("Unpinned");
                });
            },
            signal,
          })
        : null;
    if (pinBox) agentPanel.node.before(pinBox.node);
    const mergeBox = createMergeBox({
      changed: () => scheduleFitDock(),
      notice: lastingNotice,
      // Unless Robert went on in another field meanwhile.
      merged: () => {
        if (inActiveWindow(root) && document.activeElement === document.body)
          agentPanel.focus();
      },
      signal,
    });
    agentPanel.node.before(mergeBox.node);

    const bar = root.querySelector("header") as HTMLElement;
    const dock = byId("dock");
    let dockFrame = 0;

    // Horizontal drag handles above each resizable dock box (pin, side, prompt).
    const makeResizer = (
      pane: ResizablePane,
      label: string,
    ): HTMLDivElement => {
      const handle = document.createElement("div");
      handle.className = "dock-resizer";
      handle.dataset.resize = pane;
      handle.title = `Drag to resize ${label}, double-click to reset`;
      handle.setAttribute("role", "separator");
      handle.setAttribute("aria-orientation", "horizontal");
      handle.setAttribute("aria-label", `Resize ${label}`);
      handle.hidden = true;
      return handle;
    };
    const pinResizer = makeResizer("pin", "pin box");
    if (pinBox) pinBox.node.before(pinResizer);
    const sideResizer = makeResizer("side", "side chat");
    agentPanel.node.querySelector(".side-box")?.before(sideResizer);
    const promptResizer = makeResizer("prompt", "prompt box");
    agentPanel.node.querySelector(".prompt-box")?.before(promptResizer);

    const dockStorageKey = `ama-dock:${machine}/${pane}`;
    const loadManual = (): DockManual => {
      try {
        const raw = sessionStorage.getItem(dockStorageKey);
        if (!raw) return {};
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        const out: DockManual = {};
        for (const id of ["pin", "side", "prompt"] as const) {
          const v = parsed[id];
          if (typeof v === "number" && Number.isFinite(v) && v > 0) out[id] = v;
        }
        return out;
      } catch {
        return {};
      }
    };
    let manualHeights: DockManual = loadManual();
    const saveManual = (): void => {
      try {
        if (
          manualHeights.pin === undefined &&
          manualHeights.side === undefined &&
          manualHeights.prompt === undefined
        ) {
          sessionStorage.removeItem(dockStorageKey);
        } else {
          sessionStorage.setItem(dockStorageKey, JSON.stringify(manualHeights));
        }
      } catch {
        // Storage can be unavailable in private windows.
      }
    };

    /** Sets or clears a CSS custom property on `node` without redundant DOM writes. */
    function setCssVar(
      node: HTMLElement | null,
      name: string,
      px: number | undefined,
    ): void {
      if (!node) return;
      const next = px === undefined ? "" : `${px}px`;
      if (node.style.getPropertyValue(name) !== next) {
        if (next) node.style.setProperty(name, next);
        else node.style.removeProperty(name);
      }
    }

    /** Whether `node` is laid out and visible in the dock (not hidden via attribute or CSS). */
    const isLaidOut = (node: HTMLElement | null): node is HTMLElement =>
      node !== null && node.getClientRects().length > 0;

    /** Uncapped border-box height of a scrollable pane inside #dock. */
    const naturalHeight = (node: HTMLElement): number =>
      node.scrollHeight + (node.offsetHeight - node.clientHeight);

    /** Sticky top header element (on phones, header.page-head has display: contents). */
    const stickyHead = (): HTMLElement =>
      bar.offsetHeight
        ? bar
        : (bar.querySelector<HTMLElement>(".mode-line") ?? bar);

    /** Sticky top header height (on phones, header.page-head has display: contents). */
    const stickyHeadHeight = (): number => stickyHead().offsetHeight;

    /** Currently visible scrollable elements inside #dock. */
    function visibleDockNodes() {
      const visible = (selector: string): HTMLElement | null => {
        const node = dock.querySelector<HTMLElement>(selector);
        return isLaidOut(node) ? node : null;
      };
      return {
        pinNode: visible(".pin-box.open:not([hidden])"),
        sideNode: visible(".side-box:not([hidden]):not(.aside)"),
        questionNode: visible(".question-form:not([hidden]) .question-pages"),
        completionNode: visible(".completion:not([hidden])"),
        promptEditor: visible("form.prompt-form:not([hidden]) .prompt-editor"),
      };
    }

    /**
     * Shares #dock's height budget among its open scrollable panes (pin box,
     * side chat, question form, completion list, and prompt box) and applies
     * any heights set by dragging the horizontal resizers (dock-height.ts).
     */
    function fitDock(): void {
      const windowHeight = view.clientHeight;
      if (dock.hidden || windowHeight <= 0) return;
      const headHeight = stickyHeadHeight();
      const { pinNode, sideNode, questionNode, completionNode, promptEditor } =
        visibleDockNodes();

      pinResizer.hidden = !pinNode;
      sideResizer.hidden = !sideNode;
      promptResizer.hidden = !promptEditor;

      for (const node of dock.querySelectorAll<HTMLElement>(
        ".pin-box, .side-box, .question-pages, .completion",
      )) {
        if (
          node !== pinNode &&
          node !== sideNode &&
          node !== questionNode &&
          node !== completionNode
        ) {
          setCssVar(node, "--pane-max", undefined);
          setCssVar(node, "--pane-height", undefined);
        }
      }

      const panes: DockPane[] = [];
      let currentPanes = 0;
      const addPane = (
        id: string,
        node: HTMLElement | null,
        cap: number,
        min: number,
        target: DockPane[] = panes,
      ) => {
        if (!node) return;
        currentPanes += node.offsetHeight;
        target.push({ id, natural: naturalHeight(node), cap, min });
      };
      addPane("pin", pinNode, windowHeight * 0.42, 64);
      addPane("side", sideNode, windowHeight * 0.38, 64);
      addPane("question", questionNode, windowHeight * 0.5, 96);
      const transient: DockPane[] = [];
      addPane(
        "completion",
        completionNode,
        Math.min(windowHeight * 0.4, 300),
        120,
        transient,
      );

      let prompt:
        | { current: number; min: number; cap: number; floor: number }
        | undefined;
      if (promptEditor) {
        const limits = agentPanel.promptLimits();
        currentPanes += promptEditor.offsetHeight;
        prompt = {
          current: promptEditor.offsetHeight,
          min: limits.min,
          cap: limits.max,
          floor: limits.floor,
        };
      }

      const totalNaturalDock =
        dock.scrollHeight + (dock.offsetHeight - dock.clientHeight);
      const chromeHeight = Math.max(0, totalNaturalDock - currentPanes);
      const plan = planDock({
        windowHeight,
        headHeight,
        chromeHeight,
        prompt,
        panes,
        transient,
        manual: manualHeights,
      });

      setCssVar(dock, "--dock-max", plan.dockMax);
      const applyPane = (id: string, node: HTMLElement | null) => {
        const fixed = plan.paneHeights.get(id);
        if (fixed !== undefined) {
          setCssVar(node, "--pane-height", fixed);
          // Raise max-height alongside height so a dragged pin or side box can
          // grow past its default 42%/38% cap up to hardDockMaxHeight.
          setCssVar(node, "--pane-max", fixed);
        } else {
          setCssVar(node, "--pane-height", undefined);
          setCssVar(node, "--pane-max", plan.paneCaps.get(id));
        }
      };
      applyPane("pin", pinNode);
      applyPane("side", sideNode);
      applyPane("question", questionNode);
      applyPane("completion", completionNode);
      if (plan.promptLimit !== null) agentPanel.setDockHeight(plan.promptLimit);
    }

    function scheduleFitDock(): void {
      if (dockFrame || signal.aborted) return;
      dockFrame = requestAnimationFrame(() => {
        dockFrame = 0;
        fitDock();
      });
    }

    // Dragging a .dock-resizer (or the top border of #dock in the margins)
    // resizes that box directly, tracking the pointer 1:1. Double-clicking a
    // handle resets that box back to automatic sizing.
    dock.addEventListener(
      "pointerdown",
      (down) => {
        if (down.button !== 0) return;
        const nodes = visibleDockNodes();
        const handle =
          down.target instanceof Element
            ? down.target.closest<HTMLElement>(".dock-resizer")
            : null;
        let target: ResizablePane | null =
          (handle?.dataset.resize as ResizablePane | undefined) ?? null;
        if (
          !target &&
          down.target === dock &&
          down.clientY - dock.getBoundingClientRect().top <= 10
        ) {
          target = nodes.pinNode
            ? "pin"
            : nodes.sideNode
              ? "side"
              : nodes.promptEditor
                ? "prompt"
                : null;
        }
        if (!target) return;
        const windowHeight = view.clientHeight;
        if (windowHeight <= 0) return;
        const active: DragPaneState[] = [];
        let currentPanes = 0;
        if (nodes.pinNode) {
          currentPanes += nodes.pinNode.offsetHeight;
          active.push({
            id: "pin",
            height: nodes.pinNode.offsetHeight,
            floor: 64,
            clamped:
              nodes.pinNode.scrollHeight > nodes.pinNode.clientHeight + 2,
          });
        }
        if (nodes.sideNode) {
          currentPanes += nodes.sideNode.offsetHeight;
          active.push({
            id: "side",
            height: nodes.sideNode.offsetHeight,
            floor: 64,
            clamped:
              nodes.sideNode.scrollHeight > nodes.sideNode.clientHeight + 2,
          });
        }
        if (nodes.questionNode) currentPanes += nodes.questionNode.offsetHeight;
        if (nodes.completionNode)
          currentPanes += nodes.completionNode.offsetHeight;
        if (nodes.promptEditor) {
          const ta =
            nodes.promptEditor.querySelector<HTMLTextAreaElement>("textarea");
          currentPanes += nodes.promptEditor.offsetHeight;
          active.push({
            id: "prompt",
            height: nodes.promptEditor.offsetHeight,
            floor: agentPanel.promptLimits().floor,
            clamped: ta ? ta.scrollHeight > ta.clientHeight + 2 : false,
          });
        }
        if (!active.some((p) => p.id === target)) return;

        down.preventDefault();
        const totalNaturalDock =
          dock.scrollHeight + (dock.offsetHeight - dock.clientHeight);
        const chromeHeight = Math.max(0, totalNaturalDock - currentPanes);
        const otherNonResizable =
          (nodes.questionNode?.offsetHeight ?? 0) +
          (nodes.completionNode?.offsetHeight ?? 0);
        const hardBudget = Math.max(
          0,
          hardDockMaxHeight(windowHeight, stickyHeadHeight()) -
            chromeHeight -
            otherNonResizable,
        );
        const startManual: DockManual = { ...manualHeights };
        const captureEl = handle ?? dock;
        const activeHandle =
          handle ??
          (target === "pin"
            ? pinResizer
            : target === "side"
              ? sideResizer
              : promptResizer);
        activeHandle.classList.add("dragging");
        captureEl.setPointerCapture(down.pointerId);
        let moved = false;
        const onMove = (e: PointerEvent) => {
          const dy = e.clientY - down.clientY;
          if (!moved && Math.abs(dy) < 1) return;
          moved = true;
          manualHeights = dragDockPane({
            target,
            dy,
            startManual,
            active,
            hardBudget,
          });
          fitDock();
        };
        const end = () => {
          activeHandle.classList.remove("dragging");
          captureEl.removeEventListener("pointermove", onMove);
          if (moved) saveManual();
        };
        captureEl.addEventListener("pointermove", onMove);
        captureEl.addEventListener("lostpointercapture", end, { once: true });
      },
      { signal },
    );

    dock.addEventListener(
      "dblclick",
      (e) => {
        const handle =
          e.target instanceof Element
            ? e.target.closest<HTMLElement>(".dock-resizer")
            : null;
        const target = handle?.dataset.resize as ResizablePane | undefined;
        if (!target || manualHeights[target] === undefined) return;
        e.preventDefault();
        const next: DockManual = { ...manualHeights };
        delete next[target];
        manualHeights = next;
        saveManual();
        fitDock();
      },
      { signal },
    );

    /**
     * The block of the pin `address` that the conversation holds: on the
     * page, or else in its line, which the pin box loads. Null without one,
     * also while its line loads.
     */
    function pinnedBlock(address: string): ItemBlock | null {
      for (const { node, block } of nodes.values())
        if (node.dataset.block === address) return block;
      const at = Number(address.split(".")[0]);
      const line = pinLines.get(at);
      if (line === undefined) void loadPinLine(at);
      return line ? blockAt(line, address) : null;
    }

    /** The pin box's block: the pin's address, the entries it shows, and its node, which stays while its entries do. */
    let pinShown: {
      address: string;
      shows: Entry[];
      node: HTMLElement;
    } | null = null;
    function pinNode(address: string): HTMLElement | null {
      const block = pinnedBlock(address);
      if (!block) return null;
      const shows = entriesOf(block);
      if (pinShown?.address === address && sameEntries(pinShown.shows, shows))
        return pinShown.node;
      const node = buildNode(block);
      node.classList.add("pin-block");
      node.dataset.key = PIN_KEY;
      pinShown = { address, shows, node };
      return node;
    }

    /** The selected block's pin command says "unpin" on a pinned block, the one with the key `key`. A closed agent's page only unpins, and a subagent's has no pins. */
    function showPinCommand(
      key: string | undefined = selectedItem()?.key,
    ): void {
      const command = view.querySelector<HTMLElement>(".block-commands .pin");
      if (!command) return;
      const address =
        key === PIN_KEY
          ? pinBox?.current()
          : [...root.querySelectorAll<HTMLElement>(ITEMS)].find(
              (block) => block.dataset.key === key,
            )?.dataset.block;
      const on = agentPins().some((p) => p.block === address);
      command.hidden = subagentId !== null || (closed && !on);
      command.classList.toggle("on", on);
      const word = command.firstChild as Text;
      word.textContent = on ? "unpin " : "pin ";
    }

    /** The dock shows while the agent lives, and on a closed agent's page with the pin box alone. */
    function showDock(): void {
      const dock = byId("dock");
      const live = agentState() !== null;
      dock.hidden = !live && (pinBox?.node.hidden ?? true);
      dock.classList.toggle("pins-only", !live);
    }

    /** The marks of the pinned blocks, and the pin box with the pins that the conversation holds. */
    function renderPins(): void {
      const pins = agentPins();
      const marked = new Set(pins.map((p) => p.block));
      for (const { node } of nodes.values())
        node.classList.toggle("pinned", marked.has(node.dataset.block ?? ""));
      if (!pinBox) return;
      const items: PinItem[] = [];
      for (const pin of pins) {
        const block = pinnedBlock(pin.block);
        if (!block) continue;
        const words = firstWords(copyText(entriesOf(block)));
        const what = blockWhat(block);
        const rewound = [...nodes.values()].some(
          ({ node }) =>
            node.dataset.block === pin.block &&
            node.classList.contains("rewound"),
        );
        items.push({
          block: pin.block,
          name: pin.name ?? (words.name || what),
          what,
          first: pin.name ? `${words.name} ${words.rest}`.trim() : words.rest,
          rewound,
        });
      }
      pinBox.show(items, pinNode);
      if (!pinBox.isOpen()) pinShown = null;
      showDock();
      showPinCommand();
    }

    /** Pins the block `address`, or unpins it, or renames its pin. A failure shows in the echo area. */
    async function changePin(
      action: "pin" | "unpin" | "rename",
      address: string,
      name?: string | null,
      title?: string,
    ): Promise<boolean> {
      try {
        const { pins } = await postJson<{ pins: Pin[] }>(
          agentUrl(machine, pane, "pins"),
          {
            action,
            block: address,
            ...(action === "rename" && { name: name ?? null }),
            ...(action === "pin" && title && { title }),
          },
        );
        if (closed) notifyPins(`${machine}/${pane}`, pins);
        return true;
      } catch (err) {
        echo(`The pin did not change: ${errorMessage(err)}`);
        return false;
      }
    }

    /** C-x r m: pins the selected block, or unpins it, also the pin box's. On a closed page, only unpins. */
    async function pinSelected(): Promise<void> {
      if (subagentId !== null) return echo("A subagent's page has no pins");
      const node = selectedBlock();
      if (!node) return echo("No block selected");
      if (node.matches(SIDE_BLOCKS))
        return echo(
          "A side answer stays out of the conversation, so it has no pin",
        );
      const address =
        node.dataset.key === PIN_KEY ? pinBox?.current() : node.dataset.block;
      if (!address)
        return echo("This block can be pinned once it loads in full");
      const unpin = agentPins().some((p) => p.block === address);
      if (closed && !unpin)
        return echo("Only a live agent's blocks can be pinned");
      const block = pinnedBlock(address);
      // The list of all pins names the pin by its block's first words.
      const title = block
        ? firstWords(copyText(entriesOf(block))).name || blockWhat(block)
        : undefined;
      if (
        !(await changePin(unpin ? "unpin" : "pin", address, undefined, title))
      )
        return;
      if (unpin) echo("Unpinned");
      else {
        pinBox?.showPin(address, pinBox.isOpen());
        echo("Pinned. C-x r b shows it above the prompt box");
      }
    }

    /**
     * C-x r N, the pin box's "note", and C-x r l's "Write a note": a note
     * from each pinned block of `addresses` (pin-note.ts). With `ask`, the
     * picker of the file comes first.
     */
    function notePinned(addresses: string[], ask: boolean): void {
      const pins = [];
      for (const block of addresses) {
        const item = pinnedBlock(block);
        if (!item) {
          echo("The pinned block is not loaded yet");
          return;
        }
        const name = agentPins().find((p) => p.block === block)?.name ?? null;
        pins.push({ machine, agentId: pane, block, name, item });
      }
      void notePins(pins, ask, signal);
    }

    /** C-x r N: a note from the selected block when it is pinned, or else from the pin box's pin. */
    function notePinCommand(ask: boolean): void {
      const node = selectedBlock();
      const selected =
        node?.dataset.key === PIN_KEY ? pinBox?.current() : node?.dataset.block;
      const address = agentPins().some((p) => p.block === selected)
        ? selected
        : pinBox?.current();
      if (address) notePinned([address], ask);
      else echo("No pins. C-x r m pins the selected block");
    }

    /**
     * C-x r l: the pins, to show one in the box, go to it, rename it, unpin
     * them, or write notes from them, starting on the pin that the box
     * shows. Unpin and Write a note run on all marked pins.
     * With `ask` (C-u), the note's file picker comes first.
     */
    function listPins(ask: boolean): void {
      const items = pinBox?.items() ?? [];
      if (!items.length) {
        echo("No pins. C-x r m pins the selected block");
        return;
      }
      const entries = items.map((item) => ({
        ...item,
        label: item.name,
        detail: item.first,
        aside: item.what,
      }));
      openActions(
        entries,
        "Pins of this conversation",
        [
          {
            label: "Show it in the pin box",
            run: ([e]) => e && pinBox?.showPin(e.block, true),
          },
          {
            label: "Go to the block",
            run: ([e]) => e && void goToPinned(e.block),
          },
          ...(!closed
            ? [
                {
                  label: "Rename",
                  run: ([e]: typeof entries) => {
                    if (e) renamePin(e.block, e.name);
                  },
                },
              ]
            : []),
          {
            label: "Unpin",
            run: (chosen) => {
              void (async () => {
                for (const e of chosen) {
                  if (await changePin("unpin", e.block)) echo("Unpinned");
                }
              })();
            },
          },
          {
            label: "Write a note",
            run: (chosen) =>
              notePinned(
                chosen.map((e) => e.block),
                ask,
              ),
          },
        ],
        // The list starts on the pin that the box shows.
        {
          signal,
          start: Math.max(
            0,
            items.findIndex((item) => item.block === pinBox?.current()),
          ),
        },
      );
    }

    function renamePin(address: string, name: string): void {
      if (closed) {
        echo("A closed agent's pins show, but only a live agent's change");
        return;
      }
      openPalette([], `A name for “${name}”, or none for its first words`, {
        forTyped: (typed) => {
          const next = typed.trim();
          return {
            label: next ? `Rename to ${next}` : "Name it by its first words",
            run: () => void changePin("rename", address, next || null),
          };
        },
        signal,
      });
    }

    /** M-,: goes back to where the last M-. left, a pinned block's. */
    let jumpBack: (() => void) | null = null;

    /** M-.: goes to the pinned block in the conversation, also on an older page. Returns whether it did. */
    async function goToPinned(address: string): Promise<boolean> {
      const linked = blockOfHash(`#block=${address}`);
      if (!linked) return false;
      return jump(linked, (there) => there.dataset.block === address);
    }

    /**
     * The radar's click: goes to the row's prompt, also in a gap, as M-.
     * goes to a pin. The outline's `n` can be one less than the block's
     * after a rewind (radarRows), so the prompt is the one at either.
     */
    async function goToPrompt(row: RadarRow): Promise<void> {
      await untilLoaded();
      const gap = gaps.find((g) => (g.start ?? 0) <= row.at && row.at < g.end);
      if (gap && !gone && !entries.has(row.key)) await loadGap(gap, row.at);
      const n = Number(row.key.split(" ")[1]);
      const prompt = [n, n + 1]
        .map((k) => entries.get(`${row.at} ${k}`))
        .find((e) => e?.kind === "prompt");
      const key = prompt ? keyOf(prompt) : row.key;
      await jump(
        // The key names the prompt's block itself, which no link stamps.
        { key, same: () => true, match: null },
        (there) => there.dataset.key === key,
      );
    }

    /**
     * Goes to the linked block, and keeps the place before for M-,. Returns
     * whether it went there: the selected block is then the one that
     * `arrived` names.
     */
    async function jump(
      linked: NonNullable<ReturnType<typeof blockOfHash>>,
      arrived: (there: HTMLElement) => boolean,
    ): Promise<boolean> {
      const from = {
        top: view.scrollTop,
        key: selectedItem()?.key,
        // A page that the jump loads into a gap above moves the place down,
        // so the way back finds it by its first block in view.
        anchor: blockInView(),
        prompt: agentPanel.node.contains(document.activeElement),
      };
      await goToBlock(linked);
      const there = selectedBlock();
      if (!there || !arrived(there) || there.closest("#dock")) return false;
      jumpBack = () => {
        if (from.key) select(from.key);
        const before = view.scrollTop;
        const node = from.anchor && blockOf(from.anchor.key);
        if (from.anchor && node)
          view.scrollTop +=
            node.getBoundingClientRect().top -
            view.getBoundingClientRect().top -
            from.anchor.y;
        else view.scrollTop = from.top;
        pinned = false;
        keyScrolled = view.scrollTop !== before;
        if (from.prompt) agentPanel.focus();
      };
      if (from.prompt) (document.activeElement as HTMLElement | null)?.blur();
      echo("M-, goes back");
      return true;
    }

    /** M-,: back to where M-. left from on this page. */
    function backFromPinned(): void {
      const back = jumpBack;
      jumpBack = null;
      if (back) back();
      else echo("M-. left no place to go back to");
    }

    /** C-x r n and C-x r p: the pin box shows the next pin, or the previous one, open or folded as it was. */
    function stepPin(by: 1 | -1, arg?: PrefixArg): void {
      const n = checkedCount(arg);
      if (n === undefined || n === 0) return;
      const dir: 1 | -1 = n * by > 0 ? 1 : -1;
      let moved = false;
      for (let i = 0; i < Math.abs(n); i++) {
        if (!pinBox?.step(dir)) break;
        moved = true;
      }
      if (moved) return;
      echo(
        subagentId !== null
          ? "A subagent's page has no pins"
          : "No pins. C-x r m pins the selected block",
      );
    }

    /** Runs a block command on the pinned block in the conversation, when the pin box's block is selected: e and r. */
    function onPinned(run: () => void): void {
      const address = pinBox?.current();
      if (selectedItem()?.key !== PIN_KEY || !address) {
        run();
        return;
      }
      void goToPinned(address).then((went) => {
        if (went) run();
      });
    }

    // A code block's button in a side answer copies its code, as in a reply.
    byId("dock").addEventListener(
      "click",
      (e) => {
        const code = (e.target as Element).closest<HTMLElement>(
          "button[data-copy-code]",
        );
        if (code) void copyCode(code);
      },
      { signal },
    );

    // A closed agent and a subagent take no prompts.
    agentPanel.open(readOnly ? null : { machine, pane }, start.place?.prompt);
    mergeBox.show(readOnly ? null : { machine, id: pane });

    /**
     * Whether the panel takes the focus when it first shows, so Robert can start
     * typing at once: config.yaml's conversation.focus-prompt, or always for a
     * new agent (started). Not on a touch screen: there the keyboard would come
     * up and cover half the conversation.
     */
    let focusPanel = !matchMedia("(pointer: coarse)").matches;

    /**
     * In a window as narrow as a phone, the model, the context, and the
     * subagents sit in a line above the prompt box while it shows
     * (BRIEF.org, "Agent conversation page"), and otherwise in the mode line.
     */
    function placeFacts(): void {
      const facts = [
        byId("model"),
        byId("mcp"),
        byId("context"),
        byId("cache"),
        byId("policy"),
        byId("quota"),
        byId("cost"),
        byId("waits"),
        byId("subagents-button"),
      ];
      const line = byId("dock-line");
      const below = !boxed && view.offsetWidth <= 480 && !byId("dock").hidden;
      // A move takes the focus from a segment, so they move only when their place changes.
      if (below === line.contains(facts[0] ?? null)) return;
      if (below) line.append(...facts);
      else root.querySelector(".mode-line .facts .spacer")?.before(...facts);
    }
    const factsObserver = new ResizeObserver(placeFacts);
    factsObserver.observe(view);
    signal.addEventListener("abort", () => factsObserver.disconnect());

    /** Shows the prompt form or the answer view by the agent's status, and no panel while there is no agent. */
    function renderPanel(): void {
      const status = agentState();
      showDock();
      placeFacts();
      const agent = agentMessage?.agent;
      agentPanel.update(
        status,
        agent?.question ?? null,
        agent?.record.harness,
        agent?.record.runner,
      );
      view.toggleAttribute("data-rewind", canRewind());
      // Only the active window takes the focus, so a split's copy leaves it.
      // Keep the keys on the list when returning to a saved block text
      // selection, since focusing the prompt box would clear it.
      const keepSelection =
        (hasTextSelection(start.place?.text) || !!start.place?.note) &&
        start.place?.focus !== "prompt";
      if (status !== null && focusPanel) {
        focusPanel = false;
        if (
          (started ||
            (savedFocusPrompt() && !keepSelection && !linked && !toEnd)) &&
          inActiveWindow(root)
        )
          agentPanel.focus();
        started = false;
        if (!keepSelection) focusEmpty();
      }
    }

    /**
     * An empty conversation has nothing to read, as a new agent's and one
     * that New conversation cleared. So its prompt box takes the keys, also
     * with conversation.focus-prompt false: when a session's empty page
     * first comes, or when the panel first shows after it. As there, not on a touch screen
     * and only in the active window, and not while a dialog or another field
     * has the keys.
     */
    function focusEmpty(): void {
      if (transcript === undefined || entries.size > 0) return;
      if (byId("dock").hidden || !inActiveWindow(root)) return;
      if (matchMedia("(pointer: coarse)").matches) return;
      const focus = document.activeElement;
      const busy =
        document.querySelector("dialog[open]") !== null ||
        focus?.matches("input, textarea, select") === true;
      if (!busy) agentPanel.focus();
    }

    /** The marks that the last render showed: their images load again only when the marks change. */
    let renderedSent: Prompt[] | undefined;

    function renderSent(): void {
      if (sent === renderedSent) return;
      renderedSent = sent;
      const title =
        "Sent from this page. It shows here until the transcript records it.";
      byId("sent").replaceChildren(
        ...sent.map((prompt) => {
          const node = el("article", "prompt sent");
          node.append(
            head("you", null, tag("sent", title)),
            html("markdown", markdown.prompt(prompt.text, machine)),
            ...images(prompt.images.flatMap((url) => imageFromUrl(url) ?? [])),
            ...prompt.files.map((file) =>
              el("p", "muted", `File: ${file.name}`),
            ),
          );
          return node;
        }),
      );
    }

    // ---------------------------------------------------------------------------
    // The reply that the agent's harness writes now, from its runner's stream
    // (streamed.ts). It shows below the entries while a turn runs, until the
    // transcript's entry of its message arrives.

    /** The text that the streamed reply's node shows, or null for none. */
    let streamedText: string | null = null;

    function renderStreamed(): void {
      const text =
        shownReply(streamedReply, working(), entries.values())?.text ?? null;
      if (text === streamedText) return;
      streamedText = text;
      if (text === null) {
        byId("streamed").replaceChildren();
        return;
      }
      // As a reply entry, so that the entry takes its place without a jump. It
      // may turn out a progress note.
      const node = el("article", "reply");
      const top = head(null, null, el("span", "muted", "writing"));
      top.title =
        "The agent writes this now. Its entry takes its place once the transcript holds it.";
      node.append(top, html("markdown", markdown.reply(text, machine)));
      const fromBottom = view.scrollHeight - view.scrollTop;
      byId("streamed").replaceChildren(node);
      markNewBelow(fromBottom);
    }

    // ---------------------------------------------------------------------------
    // While the reader is at the bottom, the bottom stays in view. Otherwise new
    // entries below show a marker above the panel, until the bottom is in view.

    const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");
    /**
     * Whether the page follows new entries: from the bottom on until Robert
     * scrolls up, or a key move (see hold). A scroll event alone does not stop
     * it, since the browser sends one also when it moves the page itself, as
     * when the page shrank for a moment or after a send.
     */
    let pinned = true;
    /** A key move scrolled the page. That scroll is not Robert's, so it leaves `pinned` alone. */
    let keyScrolled = false;
    /** Until when the view's scroll is Robert's own, from his wheel or finger, and whether he drags the scrollbar (stopAtGap). */
    let ownUntil = 0;
    let dragsBar = false;
    /** The next follow of the bottom scrolls smoothly, as after a sent prompt. */
    let glide = false;
    /** The marker of new entries below, which goes once the page follows the bottom again. */
    const newBelow = byId("new-below");
    newBelow.addEventListener("click", () => toBottom(), { signal });
    /** Last observed scroll position and range, so only downward scrolls re-pin. */
    let lastScroll: ScrollPlace = scrollPlace(view);
    const atBottom = () => isAtBottom(scrollPlace(view));
    view.addEventListener(
      "scroll",
      () => {
        const beforeStop = scrollPlace(view);
        // Browser scroll anchoring shifts `top` and `max` together by the same
        // delta without user movement; do not let stopAtGap treat that as a
        // user scroll.
        const anchored =
          beforeStop.max !== lastScroll.max &&
          Math.abs(
            beforeStop.max - beforeStop.top - (lastScroll.max - lastScroll.top),
          ) <= 1;
        if (!anchored && (dragsBar || performance.now() < ownUntil))
          stopAtGap(lastScroll.top);
        const now = scrollPlace(view);
        const down = scrolledDown(lastScroll, now);
        lastScroll = now;
        view.classList.toggle("scrolled", now.top > 0);
        followRadar();
        const bottom = isAtBottom(now);
        // Also a key move that reaches the bottom shows what came.
        if (bottom) newBelow.hidden = true;
        if (keyScrolled) keyScrolled = false;
        else if (bottom && down) pinned = true;
      },
      { passive: true },
    );
    // A key's scroll to the bottom leaves `pinned` alone. Once the keys go
    // into the panel there, Robert reads on no more, and the page follows
    // the bottom again.
    byId("dock").addEventListener(
      "focusin",
      () => {
        if (atBottom()) pinned = true;
      },
      { signal },
    );
    // Robert scrolls up with the wheel, a finger, or the scrollbar. The panel
    // scrolls on its own, so a gesture there stops nothing.
    // lessismore: a key that the page leaves to the browser, such as S-SPC,
    // scrolls up and keeps the following. Revisit when Robert scrolls so.
    const inPanel = (e: Event) => dock.contains(e.target as Node);
    view.addEventListener(
      "wheel",
      (e) => {
        if (inPanel(e)) return;
        ownUntil = performance.now() + 300;
        if (e.deltaY < 0) pinned = false;
        // Wheeling down when already at the bottom emits no scroll event.
        else if (e.deltaY > 0 && atBottom()) {
          pinned = true;
          newBelow.hidden = true;
        }
      },
      { passive: true },
    );
    let touchY = 0;
    view.addEventListener(
      "touchstart",
      (e) => {
        touchY = e.touches[0]?.clientY ?? 0;
      },
      { passive: true },
    );
    view.addEventListener(
      "touchmove",
      (e) => {
        const y = e.touches[0]?.clientY ?? touchY;
        // A finger that moves down scrolls the page up.
        if (y > touchY && !inPanel(e)) pinned = false;
        touchY = y;
        // A fling goes on after the finger left.
        if (!inPanel(e)) ownUntil = performance.now() + 1500;
      },
      { passive: true },
    );
    // A press on the scrollbar lands on the scrolling element itself, right
    // of its content. A press beside the column, as the click that makes a
    // window active, lands on it too, and stops nothing.
    // lessismore: an overlay scrollbar, as on macOS with a trackpad, takes no
    // width, so a drag of its thumb does not stop the following; the wheel
    // and the trackpad still do. Revisit when Robert drags such a thumb and the
    // page jumps back down.
    view.addEventListener("pointerdown", (e) => {
      if (e.target !== view || e.offsetX < view.clientWidth) return;
      pinned = false;
      dragsBar = true;
    });
    for (const type of ["pointerup", "pointercancel"])
      document.addEventListener(type, () => (dragsBar = false), { signal });
    // A key or a click can jump past a gap, also right after a wheel's scroll.
    document.addEventListener("keydown", () => (ownUntil = 0), {
      capture: true,
      signal,
    });
    view.addEventListener("click", () => (ownUntil = 0), { signal });

    /**
     * Robert's own scroll, by the wheel, a finger, the scrollbar, or a key
     * that scrolls a screen, stops at the marker of a gap that did not load,
     * at the edge of the reading area: it never passes the part of the
     * conversation that the gap stands for, which loads as the marker comes
     * near (gapObserver). The page's jumps, as M-<, a link, or the radar's,
     * go past it. After a failed load, the scroll passes again. `from` is
     * the view's scrollTop before the scroll.
     */
    function stopAtGap(from: number): void {
      const to = view.scrollTop;
      if (to === from || gapError || gone) return;
      const area = readingArea();
      // How far the scroll moved the page's content down on the screen.
      const moved = from - to;
      // A marker that the scroll stopped at stands at the edge, and a load
      // can move it from there by a few pixels: within EDGE, it still
      // stands at the edge.
      const EDGE = 24;
      for (const marker of container.querySelectorAll<HTMLElement>(
        ":scope > .gap",
      )) {
        if (marker.hidden) continue;
        const { top, bottom } = marker.getBoundingClientRect();
        if (moved > 0 && top - moved <= area.top + EDGE && top > area.top) {
          view.scrollTop += top - area.top;
          return;
        }
        if (
          moved < 0 &&
          bottom - moved >= area.bottom - EDGE &&
          bottom < area.bottom
        ) {
          view.scrollTop -= area.bottom - bottom;
          return;
        }
      }
    }

    /**
     * Selects the last block and follows new entries again, with the cursor
     * at the end of the block's text. Returns whether that moved the
     * selection or the cursor.
     */
    /** The end of the conversation's last block, and the page follows new entries again. Returns whether the point moved. */
    function toBottom(): boolean {
      followBottom(false);
      return point.toPartEdge("conversation", "forward");
    }

    /**
     * M-< in the conversation while the page lacks its start: loads the
     * conversation's first page into the gap before the oldest entries, and
     * goes to its first block. The rest of the gap loads as it comes near.
     */
    async function toStart(): Promise<void> {
      const started = epoch;
      const going = () => started === epoch && !signal.aborted;
      echo("Loading the conversation's start…");
      await untilLoaded();
      const top = topGap();
      if (top && going()) await loadGap(top, 0);
      if (!going()) return;
      if (topGap())
        return echo(
          `Could not load the conversation's start${gapError ? `: ${gapError}` : ""}`,
        );
      echo("");
      hold(() => point.toPartEdge("conversation", "backward"), false);
    }

    /** The prompt box while it has the focus. */
    function focusedBox(): HTMLTextAreaElement | null {
      const focus = document.activeElement;
      return focus instanceof HTMLTextAreaElement &&
        byId("dock").contains(focus)
        ? focus
        : null;
    }

    /**
     * C-c C-p and C-c C-n: to the start of the block before or after, as p
     * and n, but C-c C-p first goes to the start of the block that holds the
     * cursor. The prompt box stands below the last block, so they work there
     * too: C-c C-n goes on into the box, and C-c C-p in the box goes to its
     * text's start, and from there to the last block.
     */
    function blockMoveStep(direction: "forward" | "backward"): void {
      const box = focusedBox();
      const back = direction === "backward";
      if (box && !back) return;
      if (box && (box.selectionStart > 0 || box.selectionEnd > 0)) {
        box.setSelectionRange(0, 0);
        return;
      }
      hold(() => {
        if (box) {
          moveSelection("last-row");
          point.toEdge("backward");
          return;
        }
        if (back && point.toEdge("backward")) return;
        const block = selectedBlock();
        moveSelection(back ? "previous-row" : "next-row");
        if (selectedBlock() !== block) point.toEdge("backward");
        else if (!back) {
          agentPanel.focus();
          const field = document.activeElement;
          if (field instanceof HTMLTextAreaElement)
            field.setSelectionRange(0, 0);
        }
      });
      // In the box, the cursor is at the conversation's end.
      if (focusedBox()) followBottom(false);
    }

    function blockMove(
      direction: "forward" | "backward",
      arg?: PrefixArg,
    ): void {
      const n = checkedCount(arg);
      if (n === undefined || n === 0) return;
      const effective: "forward" | "backward" =
        n < 0 ? (direction === "forward" ? "backward" : "forward") : direction;
      for (let i = 0; i < Math.abs(n); i++) blockMoveStep(effective);
    }

    /** Follows the bottom again and goes there: at once, or smoothly after a send. */
    function followBottom(smooth: boolean): void {
      pinned = true;
      newBelow.hidden = true;
      view.scrollTo({
        top: view.scrollHeight,
        behavior: smooth && !reducedMotion.matches ? "smooth" : "instant",
      });
    }

    /**
     * Shows the marker when new entries made the page grow below the view
     * while the page does not follow the bottom. `fromBottom` is the view's
     * distance to the page's end before they rendered. Many new entries add
     * nothing below: a result in its call's block, a call in a folded run, or
     * hidden context. The growth counts, not the distance to the bottom: a
     * new block has only its placeholder's 32 px until it lays out a frame
     * later (`content-visibility` in conversation.css), which atBottom's
     * 40 px would take for the bottom.
     */
    function markNewBelow(fromBottom: number): void {
      if (!pinned && view.scrollHeight - view.scrollTop > fromBottom)
        newBelow.hidden = false;
    }
    // The page grows when entries arrive, render, or open, when images load,
    // and when the panel grows.
    const follow = new ResizeObserver(() => {
      if (pinned) {
        const smooth = glide && !reducedMotion.matches;
        view.scrollTo({
          top: view.scrollHeight,
          behavior: smooth ? "smooth" : "instant",
        });
      } else {
        lastScroll = scrollPlace(view);
      }
      glide = false;
    });
    follow.observe(root.querySelector("main") as HTMLElement);
    follow.observe(byId("dock"));
    signal.addEventListener("abort", () => follow.disconnect());

    // An artifact's frame posts its page's height, and an ESC that its page
    // did not take (FRAME_SCRIPT in src/shared/artifacts.ts). Only a frame of
    // this view counts, and its page can make up no more than a height and
    // a step out of the frame. The CSS caps the height.
    window.addEventListener(
      "message",
      (event) => {
        const frame = [
          ...root.querySelectorAll<HTMLIFrameElement>(".artifact iframe"),
        ].find((f) => f.contentWindow === event.source);
        const data = event.data as Partial<FrameMessage> | null;
        if (!frame || typeof data !== "object" || data === null) return;
        if (data.amaArtifact === "height" && Number.isFinite(data.height)) {
          frame.style.height = `${Math.max(16, Math.ceil(data.height ?? 0))}px`;
        } else if (data.amaArtifact === "escape") {
          frame.blur();
          select(frame.closest<HTMLElement>("[data-key]")?.dataset.key);
        } else if (
          data.amaArtifact === "copy" &&
          typeof data.text === "string" &&
          data.text
        ) {
          void copyLong(data.text, "text");
        }
      },
      { signal },
    );

    // The line above the prompt box hides while a phone's on-screen keyboard is
    // open (conversation.css), which leaves the visual viewport shorter than the
    // window. The scale keeps a pinch zoom from counting as the keyboard.
    const viewport = window.visualViewport;
    viewport?.addEventListener(
      "resize",
      () => {
        view.classList.toggle(
          "keyboard-open",
          innerHeight - viewport.height * viewport.scale > 100,
        );
        scheduleFitDock();
      },
      { signal },
    );

    // The bar and the panel stay in view over the entries. Their heights set the
    // page's scroll padding (see conversation.css), so a key move scrolls the
    // selected block clear of them, and fitDock shares the dock's height budget
    // so the conversation stays readable above it.
    const measure = new ResizeObserver(() => {
      if (!pinned) lastScroll = scrollPlace(view);
      view.style.setProperty("--bar-height", `${stickyHeadHeight()}px`);
      view.style.setProperty("--dock-height", `${dock.offsetHeight}px`);
      // The echo area sits above the panel, so it covers no part of the prompt box.
      setEchoBottom(root, dock.offsetHeight + 16);
      scheduleFitDock();
      radar.follow();
    });
    measure.observe(view);
    measure.observe(bar);
    const barModeLine = bar.querySelector<HTMLElement>(".mode-line");
    if (barModeLine) measure.observe(barModeLine);
    measure.observe(dock);
    // An expanded <details> or late-loading image inside an already-clamped pin
    // or side box changes its scrollHeight without changing its offsetHeight.
    dock.addEventListener("toggle", scheduleFitDock, { capture: true, signal });
    dock.addEventListener("load", scheduleFitDock, { capture: true, signal });
    signal.addEventListener("abort", () => {
      cancelAnimationFrame(dockFrame);
      measure.disconnect();
      setEchoBottom(root, null);
    });

    // ---------------------------------------------------------------------------
    // The Subagents control in the bar, on an agent's page and on each of its
    // subagents' pages: a button that opens the list of the agent's subagents.
    // The list loads with each page of the live stream, each time it opens, and
    // when live entries start a subagent. On a subagent's page, it loads once
    // with the page. It also gives the call blocks their links (see render) and
    // a subagent's page its header.

    const subagentsButton = byId<HTMLButtonElement>("subagents-button");
    const subagentsMenu = byId("subagents");
    /** The s command asks for the focus on the first row of the rows that its load brings. */
    let focusFirstRow = false;

    /**
     * Shows the button and the list's rows. Each row links to a subagent's page.
     * The button shows even without subagents, so that opening it loads the list
     * again. A focused row keeps the focus when the rows render anew.
     */
    function renderSubagents(): void {
      const error = subagentError;
      const listed = subagentList?.subagents ?? [];
      subagentsButton.hidden = !listsSubagents();
      const count = !subagentList
        ? "subagents"
        : listed.length === 0
          ? "no subagents"
          : listed.length === 1
            ? "1 subagent"
            : `${listed.length} subagents`;
      subagentsButton.replaceChildren(count, " ", el("span", "drop", "▾"));
      const k = (tokens: number) => `${Math.round(tokens / 1000)}k`;
      const rows = subagentRows(listed).map(({ subagent, level }) => {
        const row = el("a", "subagent");
        row.href = agentPage("subagents", subagent.id);
        row.style.setProperty("--level", String(level));
        if (subagent.id === subagentId)
          row.setAttribute("aria-current", "page");
        const label = el("span", "label", subagent.label);
        if (subagent.done !== null) label.append(doneTag(subagent.done));
        row.append(label);
        if (subagent.description) {
          row.append(el("span", "description", subagent.description));
        }
        const usageParts: (Node | string)[] = [];
        const modelLabel = [subagent.model?.model, subagent.model?.effort]
          .filter((p): p is string => Boolean(p))
          .join(" ");
        if (modelLabel) {
          const m = el("span", "subagent-model", modelLabel);
          m.title = "Model and reasoning effort";
          usageParts.push(m);
        }
        if (subagent.context) {
          const use = subagent.context;
          const counts = use.window
            ? `${k(use.tokens)} of ${k(use.window)}`
            : `${k(use.tokens)} tokens`;
          const ctx = el("span", "subagent-context");
          ctx.title = `Context: ${counts}. ${contextTitle(use)}`;
          if (use.window) {
            const percent = Math.round((100 * use.tokens) / use.window);
            const gauge = el("span", "gauge");
            gauge.append(el("span"));
            (gauge.firstChild as HTMLElement).style.width =
              `${Math.min(100, percent)}%`;
            ctx.append("context", gauge, `${percent}% (${counts})`);
          } else {
            ctx.append(`context ${counts}`);
          }
          if (usageParts.length) usageParts.push("·");
          usageParts.push(ctx);
        }
        if (usageParts.length) {
          const meta = el("span", "facts subagent-meta");
          meta.append(...usageParts);
          row.append(meta);
        }
        const facts = [
          subagent.startedAt === null
            ? ""
            : `Started ${when(subagent.startedAt)}`,
          subagent.lastWrite === null
            ? ""
            : `last write ${when(subagent.lastWrite)}`,
          size(subagent.bytes),
        ];
        row.append(el("span", "facts", facts.filter((f) => f).join(" · ")));
        return row;
      });
      const note = error
        ? el("p", "error", `Could not load the subagents: ${error}`)
        : listed.length
          ? ""
          : el("p", "muted", subagentList ? "No subagents yet." : "Loading…");
      const focused = subagentsMenu.contains(document.activeElement)
        ? document.activeElement?.getAttribute("href")
        : undefined;
      subagentsMenu.replaceChildren(...rows, note);
      const row = focusFirstRow
        ? rows[0]
        : rows.find((r) => r.getAttribute("href") === focused);
      row?.focus();
      focusFirstRow = false;
    }

    // The browser opens and closes the list, as the segment's popovertarget. It
    // opens under the segment, within the window (see conversation.css).
    subagentsMenu.addEventListener("beforetoggle", (e) => {
      const open = (e as ToggleEvent).newState === "open";
      subagentsButton.setAttribute("aria-expanded", String(open));
      if (!open) return;
      const { bottom, left } = subagentsButton.getBoundingClientRect();
      subagentsMenu.style.top = `${bottom}px`;
      // As far right as the list's width (conversation.css) lets it stay in the window.
      subagentsMenu.style.left = `min(${left}px, 100vw - min(560px, 100vw - 32px) - 16px)`;
      void loadSubagents();
    });

    // The open list keeps all keys (see keyboard.ts), so it moves the focus over
    // its rows itself, with the keys of the page's selection: ↓ and C-n to the
    // next row, ↑ and C-p to the previous one. Otherwise the browser scrolls.
    const ROW_STEPS: Record<string, number> = {
      "↓": 1,
      "C-n": 1,
      "↑": -1,
      "C-p": -1,
    };
    document.addEventListener(
      "keydown",
      (e) => {
        const step = ROW_STEPS[keyName(e) ?? ""];
        if (!step || !subagentsMenu.matches(":popover-open")) return;
        e.preventDefault();
        const rows = [
          ...subagentsMenu.querySelectorAll<HTMLElement>(".subagent"),
        ];
        const at = rows.indexOf(document.activeElement as HTMLElement);
        rows[Math.min(Math.max(at + step, 0), rows.length - 1)]?.focus();
      },
      { signal },
    );

    // ---------------------------------------------------------------------------
    // Keys. keys.ts holds the binding table CONVERSATION, keyboard.ts runs the
    // keys and the selection, and this part runs the page's commands. The
    // selected item is a block: an entry, a call, or a run's header.

    /** The conversation's blocks that show. */
    const BLOCKS = "#entries > [data-key]:not([hidden])";
    /** The pin box's block: the pinned block that it shows (pins.ts). */
    const PIN_BLOCK = "#dock .pin-block";
    /** The side chat's blocks: its questions with their answers (side.ts). */
    const SIDE_BLOCKS = "#dock .side-exchange";
    /** The question form's question that shows, while the agent is blocked (question-form.ts). */
    const QUESTION_BLOCK =
      "#dock .question-form:not([hidden]) .question-page.current";
    /** The blocks that the selection and the cursor in a block's text move over: the pin box's, the question form's, and the side chat's follow the conversation's, in the dock's order. */
    const ITEMS = `${BLOCKS}, ${PIN_BLOCK}, ${QUESTION_BLOCK}, ${SIDE_BLOCKS}`;

    /** The side chat's question and answer with the key `key`, if it is a block of the side chat. */
    function sideBlock(key = selectedItem()?.key): SideExchange | undefined {
      const node =
        key === undefined
          ? null
          : root.querySelector(`${SIDE_BLOCKS}[data-key="${CSS.escape(key)}"]`);
      return node ? sideExchangeOf(node) : undefined;
    }

    /** The selected block's node, if it shows. */
    /**
     * The entries of the selected block, or of the block with the key `key`:
     * a call's or an entry's, or for a run's header, those of the run.
     * Context counts only while it shows.
     */
    function selectedEntries(key = selectedItem()?.key): Entry[] | null {
      if (key === undefined) return null;
      if (key === PIN_KEY) return pinShown?.shows ?? null;
      const items = nodes.has(key)
        ? [key]
        : [...runs]
            .filter(([, run]) => run.dataset.key === key)
            .map(([i]) => i);
      return items
        .flatMap((item) => nodes.get(item)?.shows ?? [])
        .filter((entry) => entry.kind !== "context" || showContext);
    }

    /**
     * The selected block's text (see copyText) with aligned tables, or the text of the block with
     * the key `key`, or null once the echo area said why there is none. The
     * page holds long texts other than prompts and replies clipped, so it
     * first loads their lines in full, as "Show all" does.
     */
    async function selectedText(
      key = selectedItem()?.key,
    ): Promise<string | null> {
      const side = sideBlock(key);
      if (side)
        return exchangeText({
          ...side,
          response: markdown.alignTables(side.response),
        });
      let shown = selectedEntries(key);
      if (!shown) {
        echo("No block selected");
        return null;
      }
      const cut = shown.filter((e) => e.clipped || e.kind === "large");
      if (cut.length) {
        const lines = [...new Set(cut.map((e) => e.at))];
        if (
          !(await Promise.all(lines.map((at) => loadLine(at)))).every(Boolean)
        )
          return null;
        // The load can move a line's entries into other blocks, so the text
        // takes the full entries in place of the cut ones: the one of the
        // same key, or all of a large line's.
        const lineOf = (at: number) =>
          [...entries.values()]
            .filter((e) => e.at === at)
            .sort((a, b) => a.n - b.n);
        shown = shown
          .flatMap((e) =>
            e.kind === "large" ? lineOf(e.at) : [entries.get(keyOf(e)) ?? e],
          )
          .filter((entry) => entry.kind !== "context" || showContext);
      }
      // A prompt's or a reply's tables come aligned (markdown.ts).
      const text = copyText(
        shown.map((entry) =>
          entry.kind === "prompt" || entry.kind === "reply"
            ? { ...entry, text: markdown.alignTables(entry.text) }
            : entry,
        ),
      );
      if (!text) echo("The block has no text");
      return text || null;
    }

    async function copyBlock(): Promise<void> {
      const text = await selectedText();
      if (text !== null) await copyLong(text, "block");
    }

    /**
     * Lists the selected block's whole text, and then the code blocks, quotes,
     * and tables of its prompts and replies, and copies the one Robert picks.
     * The list starts on the whole text, so RET copies it.
     */
    async function copyBlockPart(): Promise<void> {
      // The selection can move while a clipped text loads.
      const key = selectedItem()?.key;
      const text = await selectedText(key);
      if (text === null) return;
      const side = sideBlock(key);
      const parts = side
        ? markdown.sections(side.response)
        : (selectedEntries(key) ?? []).flatMap((entry) =>
            entry.kind === "prompt" || entry.kind === "reply"
              ? markdown.sections(entry.text)
              : [],
          );
      const entries = [{ label: "Whole block", text }, ...parts].map(
        (part) => ({
          label: part.label,
          detail: firstLine(part.text),
          run: () => void copyLong(part.text, "text"),
        }),
      );
      // Resumed, it lists the same block's parts, also after the selection moved.
      const show = () =>
        openPalette(entries, "Copy the block or a part of it", {
          resume: show,
          signal,
        });
      show();
    }

    /** Copies a text and says how long it was, or why the copy failed. */
    async function copyLong(text: string, what: string): Promise<boolean> {
      try {
        await copyToClipboard(text);
      } catch (err) {
        notice(`Could not copy the ${what}: ${errorMessage(err)}`);
        return false;
      }
      echo(`Copied ${text.length.toLocaleString("en-US")} characters`);
      return true;
    }

    /** Opens the selected block's text read-only with config.yaml's conversation.block-viewer, on the server's machine. */
    async function viewBlock(): Promise<void> {
      const text = await selectedText();
      if (text === null) return;
      try {
        const { file } = await postJson<{ file: string }>("/api/blocks/open", {
          text,
        });
        echo(`Opened ${file}`);
      } catch (err) {
        notice(`Could not open the block: ${errorMessage(err)}`);
      }
    }

    // ---------------------------------------------------------------------------
    // Copy as a quote (quote.ts)
    //
    // w > puts the text that Robert selected inside one block, also in
    // another window's conversation, or else this view's selected block, as a
    // quote with a link to the block into this agent's prompt box, and w <
    // copies that quote. Each view names its agent on its root
    // (renderHeader), and each block what it is (blockWhat), so a selection in
    // another window quotes from there.

    /**
     * What a quote of the selected text or block names: its block, its
     * agent, the link to the block, what the block is, and the text, which
     * is the block's whole text without selected text when `whole` holds,
     * or else empty. Null once the echo area said why there is none.
     */
    async function quoteParts(whole: boolean): Promise<{
      block: HTMLElement;
      source: string;
      link: string;
      what: string;
      text: string;
    } | null> {
      const selection = document.getSelection();
      const range =
        selection?.rangeCount && !selection.isCollapsed
          ? selection.getRangeAt(0)
          : null;
      // Any selected text counts, also spaces alone, which stay as selected.
      const selected = range ? String(selection) : "";
      let block: HTMLElement | null | undefined;
      let what: string | undefined;
      /** The selected block's key, for its whole text. */
      let from: string | undefined;
      if (range && selected) {
        const start = range.startContainer;
        block = (
          start instanceof Element ? start : start.parentElement
        )?.closest<HTMLElement>(
          ".buffer :is(.entry, .side-exchange)[data-key]",
        );
        // A triple-click selects up to the start of the next block's text,
        // past its head, which a selection leaves out (conversation.css). It
        // adds none of that text, so only text after the block refuses.
        const after = range.cloneRange();
        if (block) after.setStartAfter(block);
        const beyond = after.cloneContents();
        for (const skipped of beyond.querySelectorAll(".head, button"))
          skipped.remove();
        if (!block || beyond.textContent) {
          echo("Select text inside one block to quote it");
          return null;
        }
        what = block.dataset.what;
      } else {
        block = selectedBlock();
        // The selection can move while a clipped text loads.
        from = block?.dataset.key;
        if (!block) {
          echo("No block selected");
          return null;
        }
        // A run's header has no key for good, so its quote links its first block.
        if (block.dataset.header !== undefined) {
          const header = block;
          what = header.firstElementChild?.textContent ?? "tool calls";
          const first = [...runs].find(([, run]) => run === header)?.[0];
          block = first ? nodes.get(first)?.node : null;
        } else what = block.dataset.what;
      }
      const quoted = block?.closest<HTMLElement>("[data-quote-agent]");
      const agent = quoted?.dataset.quoteAgent;
      if (!block?.dataset.key || !quoted || !agent) {
        echo("The page does not know its agent yet");
        return null;
      }
      let part = block.dataset.block;
      /** The key of the entry that the block starts with: an artifact's goes on after its result's. */
      const key = block.dataset.key.split(" ").slice(0, 2).join(" ");
      // lessismore: an agent link names an agent, and the server finds only
      // an agent's page (agentAddress in src/server/actions.ts). A subagent's
      // page exists only while its agent is open, and a closed agent's
      // subagents have no page. So a subagent's quote links its agent,
      // without a block. Revisit when quotes from subagents need their block.
      const subagent = quoted.dataset.quoteSubagent !== undefined;
      const source = quoted.dataset.quoteSource || agent;
      // Last, since the load of a clipped text builds the block's node again.
      const text = selected || (whole ? await selectedText(from) : "");
      if (text === null) return null;
      // A large line stamps its block once it loaded in full.
      if (!selected && whole) {
        const entry = entries.get(key);
        part = entry && blockPart(entry);
      }
      return {
        block,
        source,
        link: blockLink(agent, subagent ? undefined : part),
        what: what || "block",
        text,
      };
    }

    /** The quote of the selected text or block, or null once the echo area said why there is none. */
    async function quoteFrom(): Promise<string | null> {
      // Selected text of a prompt or a reply quotes as Markdown, as the
      // block's whole text does.
      const text = markdown.selectedMarkdown(document.getSelection());
      const parts = await quoteParts(true);
      return parts && quoteText(text === null ? parts : { ...parts, text });
    }

    /**
     * N and C-c n n: a new note's draft (cards.ts) on the selected block, or
     * on the block of the selected text, which the draft quotes and the
     * note marks (D25). With C-u, the file's picker comes first (D7).
     */
    async function newNote(ask: boolean): Promise<void> {
      if (subagentId !== null)
        return echo("Notes go on an agent's own conversation");
      const selection = document.getSelection();
      const picked =
        selection?.rangeCount && !selection.isCollapsed
          ? selection.getRangeAt(0).cloneRange()
          : null;
      const quote = await quoteParts(false);
      if (!quote || signal.aborted) return;
      if (quote.block.parentElement !== byId("entries"))
        return echo("Notes go on this conversation's blocks");
      // A folded block shows no text to mark.
      if (quote.block instanceof HTMLDetailsElement)
        return echo("Notes go on prompts, replies, and pages");
      document.getSelection()?.removeAllRanges();
      cards.newNote({
        link: quote.link,
        what: quote.what,
        text: quote.text,
        picked: quote.text ? picked : null,
        ask,
      });
    }

    /** w l: the Markdown link to the block that the point is in, as a quote names it. */
    async function copyBlockLink(): Promise<void> {
      const parts = await quoteParts(false);
      if (parts)
        await copyValue(
          markdownLink(`${parts.source}, ${parts.what}`, parts.link),
          "block's link",
        );
    }

    async function copyQuote(): Promise<void> {
      const text = await quoteFrom();
      if (text !== null) await copyLong(text, "quote");
    }

    /**
     * w m d: the text that Robert selected, in a prompt or a reply its
     * Markdown, or else the selected block's whole text as w w copies it, as a
     * Markdown file on the clipboard, which a paste in Slack attaches. Only
     * Ama can put a file on the clipboard; a browser's page can put text only.
     */
    async function copyMarkdownFile(): Promise<void> {
      const bridge = appBridge();
      if (!bridge)
        return echo("Only the Ama app can copy a file. w w copies the text");
      const selection = document.getSelection();
      const selected =
        selection?.rangeCount && !selection.isCollapsed
          ? String(selection)
          : "";
      const text = selected
        ? (markdown.selectedMarkdown(selection) ?? selected)
        : await selectedText();
      if (text === null) return;
      try {
        const name = await bridge.call("copy-markdown-file", { text });
        echo(
          `Copied ${name}, ${text.length.toLocaleString("en-US")} characters, as a file`,
        );
      } catch (err) {
        notice(`Could not copy the file: ${errorMessage(err)}`);
      }
    }

    /** Puts the quote after this agent's draft, and leaves the focus and the selection where they are. */
    async function quoteIntoPrompt(): Promise<void> {
      if (readOnly || gone)
        return echo("This page has no prompt box. w < copies the quote");
      const text = await quoteFrom();
      if (text !== null && !signal.aborted) agentPanel.quote(text);
    }

    // ---------------------------------------------------------------------------
    // The block editor
    //
    // e opens the selected prompt or reply in a text field in place of its
    // text, with the panel's editing keys. save-edit asks the server for a copy
    // of the conversation with the new text, and the agent goes on in that copy
    // (POST edit, src/server/edit-block.ts). The transcript itself never changes.
    // Where the page cannot edit, the field is read-only, to copy from.

    /** The programs whose conversations the server edits, and the fake harness of the checks. */
    const EDITS = ["claude", "codex", "pi", "antigravity", "fake"];

    /**
     * The open block editor: the entry that it edits, its element, its text
     * editor, which is the prompt box's (createTextEditor), why the entry cannot
     * change, and what the editor waits for, such as $EDITOR.
     */
    let blockEditor: {
      key: string;
      entry: Extract<Entry, { kind: "prompt" | "reply" }>;
      box: HTMLElement;
      text: TextEditor;
      refusal: string | null;
      busy: string | null;
    } | null = null;

    /** The room that the block editor leaves in the reading area, for its bar and its block's head, in pixels. */
    const EDITOR_MARGIN = 80;

    /** The echo area's text while the block editor's text is open in $EDITOR. */
    const IN_EDITOR =
      "The text is open in your editor. Close it there to bring it back.";

    /** Why the page cannot edit the entry, or null when it can. */
    function editRefusal(entry: { at: number; text: string }): string | null {
      const { at } = entry;
      if (readOnly) return "This conversation is read-only";
      const program = agentMessage?.agent?.record.harness ?? "";
      if (gone || agentState() === null)
        return "Only a live agent's conversation can change";
      if (!EDITS.includes(program))
        return "Only Claude, Codex, Pi, and Antigravity conversations can change";
      if (dropped(loaded(), at)) return "A rewind dropped this entry";
      if (mergedEntry(at))
        return "A merge brought this entry: an edit changes only the conversation's own entries";
      const earlier = earlierStint(at);
      if (earlier)
        return `This entry ran in ${sideName(earlier)}, before a harness switch: an edit changes only an entry since the newest switch`;
      // The model sees only the compaction's summary of what came before it.
      const compacted = loaded().some(
        (e) => e.kind === "divider" && e.label === "Compacted" && e.at > at,
      );
      if (compacted)
        return "A compaction after this entry hides it from the model";
      if (!entry.text.trim()) return "This entry holds no text";
      return null;
    }

    /** Opens the selected prompt or reply in the block editor, or focuses the open editor. */
    function openEditor() {
      // A reconnect shows only the newest page, which may not hold the editor's
      // block: such an editor goes.
      // lessismore: its text goes too. Revisit when Robert edits entries that
      // far up and loses an edit.
      if (blockEditor && !blockEditor.box.isConnected) {
        notice(
          "The page loaded again without the edited entry, so its edit closed.",
        );
        blockEditor = null;
      }
      if (blockEditor) {
        blockEditor.text.box.focus();
        return echo("The editor is open already");
      }
      const shown = selectedEntries();
      const entry = shown?.length === 1 ? shown[0] : undefined;
      if (entry?.kind !== "prompt" && entry?.kind !== "reply")
        return echo("Select a prompt or a reply");
      const refusal = editRefusal(entry);
      const box = el("div", "block-editor text-editor");
      // Static markup only: the entry's text goes into the editor as its value.
      box.innerHTML = `
      <div class="prompt-box"><div class="prompt-editor"></div></div>
      <div class="editor-bar">
        <span class="muted"></span>
        ${ACCEPT_BUTTON}
        ${refusal ? "" : `<button type="button" class="save">Save</button>`}
        <button type="button" class="close">${refusal ? "Close" : "Cancel"}</button>
      </div>`;
      const part = <T extends HTMLElement>(selector: string) =>
        box.querySelector(selector) as T;
      part(".editor-bar .muted").textContent = refusal
        ? `${refusal}. Copy from the text, or close the editor.`
        : "Save: the agent goes on in a copy of its conversation with this text. The transcript stays as it is.";
      part(".save")?.addEventListener("click", () => void saveEdit());
      part(".close").addEventListener("click", closeEditor);
      const key = keyOf(entry);
      const text = createTextEditor({
        parent: part(".prompt-editor"),
        label: `Edit the ${entry.kind}`,
        placeholder: "",
        // The text sets as the block's does (conversation.css), with the
        // frame's padding outside the text, so it stands where the block's text
        // stood, as wide.
        padding: "0",
        minHeight: () => 0,
        // A closed agent has no live commands, and a subagent's commands are its agent's.
        agent: () => (closed ? null : { machine, pane }),
        entries: loaded,
        completion: savedCompletion,
        // As tall as its text, up to the area between the bar and the panel,
        // less room for the editor's bar and the block's head.
        maxHeight: () => {
          const { top, bottom } = readingArea();
          return Math.max(100, bottom - top - EDITOR_MARGIN);
        },
        acceptButton: part<HTMLButtonElement>("button.accept"),
        refusal: () =>
          blockEditor?.key === key
            ? (blockEditor.busy ?? blockEditor.refusal)
            : "The block editor closed",
        owner: () => (blockEditor?.key === key ? key : ""),
      });
      box.prepend(text.completion.node);
      text.editor.setValue(entry.text);
      text.box.readOnly = refusal !== null;
      // Keep the rendered cursor's place and its line's viewport height across
      // the switch into Markdown source (unified with notes, D19). When the
      // cursor is scrolled out of view, anchor on the first visible text.
      const area = readingArea();
      const rendered = nodes
        .get(key)
        ?.node.querySelector<HTMLElement>(":scope > .markdown");
      const before = rendered
        ? renderedAnchor(mapMarkdown(rendered, entry.text), area)
        : { cursor: null, anchor: null };
      const caret = before.anchor?.pos ?? before.cursor ?? 0;
      blockEditor = { key, entry, box, text, refusal, busy: null };
      hold(() => {
        mountEditor();
        // A restore in a window that is not active takes no focus (frame.ts).
        if (inActiveWindow(root)) focusEditor(text.box);
        text.box.setSelectionRange(caret, caret);
        if (before.anchor) alignInlineEditor(text, before.anchor, view, area);
      }, false);
    }

    /** Puts the open editor into its block's node, also after a render built the node again. */
    function mountEditor(): void {
      const node = blockEditor && nodes.get(blockEditor.key)?.node;
      if (!blockEditor || !node || node.contains(blockEditor.box)) return;
      const text = node.querySelector<HTMLElement>(":scope > .markdown");
      if (text) text.hidden = true;
      (text ?? node.lastElementChild)?.after(blockEditor.box);
      // The box can measure its text only on the page.
      blockEditor.text.fit();
      if (editorHadFocus) blockEditor.text.box.focus();
      editorHadFocus = false;
    }

    /**
     * Whether the editor's field had the focus before its block's node left
     * the page, as on a reconnect: the old node takes the focus along, and the
     * new one gives it back (mountEditor).
     */
    let editorHadFocus = false;
    function holdEditorFocus(): void {
      if (blockEditor && document.activeElement === blockEditor.text.box)
        editorHadFocus = true;
    }

    /** Closes the block editor. Its block shows its text again, with the cursor and its line in place (D19). */
    function closeEditor(): void {
      if (!blockEditor) return;
      const { key, entry, box, text } = blockEditor;
      const hadFocus = box.contains(document.activeElement);
      const edited = text.box.value;
      const from = editorAnchor(text, readingArea());
      blockEditor = null;
      blurEditor(box);
      const shown =
        box.parentElement?.querySelector<HTMLElement>(":scope > .markdown");
      if (shown) shown.hidden = false;
      box.remove();
      // Ends Copilot's pending request, and OverType's hold on the element.
      text.reset();
      text.destroy();
      const moved = movePlace(edited, entry.text);
      hold(() => {
        select(key);
        if (!shown || !hadFocus) return;
        const map = mapMarkdown(shown, entry.text);
        alignRendered(
          map,
          view,
          moved(from.cursor),
          from.anchor && { pos: moved(from.anchor.pos), y: from.anchor.y },
          (caret) => point.put([caret.node, caret.offset]),
        );
      }, false);
    }
    signal.addEventListener("abort", () => {
      blockEditor?.text.reset();
      blockEditor?.text.destroy();
    });

    /** The block editor while its text has the focus, so the writing keys act on it and not on the prompt box. */
    function focusedEditor(): NonNullable<typeof blockEditor> | null {
      return blockEditor?.box.contains(document.activeElement)
        ? blockEditor
        : null;
    }

    /** The editor that the writing keys act on: the block editor's or a note's while it has the focus, else the prompt box. */
    function writingText() {
      return focusedEditor()?.text ?? cards.editText() ?? agentPanel;
    }

    /** Saves the edit: the server copies the conversation with the new text and resumes the copy. */
    async function saveEdit() {
      const editor = blockEditor;
      if (!editor) return;
      const { entry, text } = editor;
      // The agent may have compacted or rewound since the editor opened.
      const refusal = editRefusal(entry);
      if (refusal) return echo(refusal);
      if (editor.busy) return echo(editor.busy, true);
      const value = text.box.value;
      if (value === entry.text) {
        closeEditor();
        return echo("Nothing changed");
      }
      if (!value.trim())
        return echo(`An empty ${entry.kind} cannot replace it`);
      editor.busy = "The edit is on its way";
      text.box.readOnly = true;
      echo("Editing the conversation…", true);
      try {
        await postJson(api("edit"), {
          session,
          at: entry.at,
          n: entry.n,
          text: value,
        });
        if (blockEditor === editor) closeEditor();
        echo("Edited. The agent goes on in a copy of its conversation.");
      } catch (err) {
        editor.busy = null;
        text.box.readOnly = false;
        echo("");
        notice(`Edit failed: ${errorMessage(err)}`);
      }
    }

    /**
     * C-c ' in the block editor: opens its text in $EDITOR on the server's
     * machine, as the prompt box's C-c ' does. The text stays read-only until the
     * editor exits, and then takes the edited text.
     */
    async function editInEditor(editor: NonNullable<typeof blockEditor>) {
      const refusal = editor.busy ?? editor.refusal;
      if (refusal) return echo(refusal, true);
      const { text } = editor;
      editor.busy = IN_EDITOR;
      text.box.readOnly = true;
      echo(IN_EDITOR, true);
      try {
        const reply = await postJson<{ text?: string; error?: string }>(
          "/api/edit",
          { text: text.box.value },
        );
        if (reply.text !== undefined) text.editor.setValue(reply.text);
        if (reply.error) notice(`Editing in $EDITOR failed: ${reply.error}`);
      } catch (err) {
        notice(`Editing in $EDITOR failed: ${errorMessage(err)}`);
      }
      editor.busy = null;
      text.box.readOnly = false;
      echo("");
      if (blockEditor === editor) text.box.focus();
    }

    /** The agent's working directory: the closed entry's, or the live agent's. */
    function agentCwd(): string | null {
      return closedEntry
        ? closedEntry.cwd
        : (agentMessage?.agent?.record.cwd ?? null);
    }

    /** Copies a short value, such as the agent's ID, and names it in the echo area. */
    async function copyValue(value: string, what: string): Promise<void> {
      try {
        await copyToClipboard(value);
      } catch (err) {
        return notice(`Could not copy the ${what}: ${errorMessage(err)}`);
      }
      echo(`Copied ${value}`);
    }

    /** Copies the code of a code block from its button, and marks the button "Copied" for a second. */
    async function copyCode(button: HTMLElement): Promise<void> {
      // Without the line end that closes the block, so a pasted command does not run at once.
      const code = (
        button.parentElement?.querySelector("pre")?.textContent ?? ""
      ).replace(/\n$/, "");
      if (!(await copyLong(code, "code"))) return;
      button.dataset.copied = "";
      setTimeout(() => delete button.dataset.copied, 1000);
    }

    function copyFolder(): void {
      const cwd = agentCwd();
      if (cwd) void copyValue(cwd, "working directory");
      else echo("This agent names no working directory");
    }

    function selectedBlock(): HTMLElement | null {
      const key = selectedItem()?.key;
      if (key === undefined) return null;
      return (
        [...root.querySelectorAll<HTMLElement>(ITEMS)].find(
          (block) => block.dataset.key === key,
        ) ?? null
      );
    }

    /**
     * Runs a key's move or fold. The view then stays with the selection: the
     * page stops following new entries until M-> or a scroll to the
     * bottom.
     */
    function hold(action: () => void, follow = true): void {
      const top = view.scrollTop;
      action();
      if (follow) point.follow();
      pinned = false;
      keyScrolled = view.scrollTop !== top;
    }

    /**
     * The texts that avy labels (avy-ui.ts), in the page's order: the
     * blocks, the notes beside them, and the text fields that show, as the
     * prompt box, the block editor, and a note's edit. A jump from the notes
     * into another text takes the keys out of the notes, as a click does.
     */
    const avyTexts = (): CursorText[] => {
      const outOfNotes = (text: CursorText): CursorText => ({
        ...text,
        focus: () => {
          cards.leave(false);
          text.focus();
        },
      });
      const fields = [
        ...root.querySelectorAll<HTMLTextAreaElement>(
          "textarea.overtype-input",
        ),
      ].filter((field) => field.checkVisibility());
      return [
        outOfNotes(point.text()),
        cards.point.text(),
        ...fields.map((field) => outOfNotes(fieldText(field))),
      ];
    };

    /**
     * The part of the page that holds a block: the conversation, the pin box,
     * or the side chat. M->, M-<, s-n, and s-p go from part to part, and on
     * into the prompt box below them (stepPart).
     */
    function partOf(block: HTMLElement): string {
      return block.closest(".pin-box")
        ? "pins"
        : block.closest(".side-box")
          ? "side"
          : block.closest(".question-form")
            ? "question"
            : "conversation";
    }

    /**
     * s-n and s-p with config.yaml's windmove-prompts: a step from part to
     * part, and from the last into the prompt box, where the point or the
     * box's cursor goes back to where it last was. Returns false at the top
     * part and in the prompt box going down, where windmove goes on to the
     * window above or below.
     */
    function stepPart(direction: "up" | "down" | "left" | "right"): boolean {
      const focus = document.activeElement;
      const inPanel = agentPanel.node.contains(focus);
      const inField =
        focus instanceof HTMLElement && focus.matches("input, textarea");
      // s-f into the note beside the selected block, and s-b back to the
      // block, also from the note's text field. s-b from the block goes on
      // into the log of the branches on the left, while it shows.
      if (direction === "left") return cards.leave() || !!log?.enter();
      if (direction === "right") {
        if (inField) return false;
        if (cards.active()) {
          if (!progressDrawer.isOpen()) return false;
          cards.leave();
          return progressDrawer.enter();
        }
        return cards.enter() || progressDrawer.enter();
      }
      // Another text field, as the block editor, keeps windmove's keys.
      if (!inPanel && inField) return false;
      cards.leave();
      const parts = point.parts();
      const all =
        byId("dock").hidden || readOnly ? parts : [...parts, "prompt"];
      const here = inPanel ? "prompt" : (point.part() ?? "conversation");
      const next = all[all.indexOf(here) + (direction === "down" ? 1 : -1)];
      if (next === undefined) return false;
      if (next === "prompt") {
        agentPanel.focus();
        return true;
      }
      if (inPanel) (focus as HTMLElement).blur();
      hold(
        () =>
          point.intoPart(next, direction === "down" ? "forward" : "backward"),
        false,
      );
      return true;
    }

    /**
     * The part of the window that shows a block, and the element that
     * scrolls it: the conversation's reading area, or for a side block the
     * side chat's box, which scrolls by itself below its sticky head, and for
     * the pin box's block the pin box, which scrolls by itself above its
     * sticky line, and for the question form's question the form's pages,
     * which scroll by themselves.
     */
    function partArea(block: HTMLElement | null): {
      top: number;
      bottom: number;
      scroller: HTMLElement;
    } {
      const box = block?.closest<HTMLElement>(
        ".side-box, .pin-box, .question-pages",
      );
      if (!box) return { ...readingArea(), scroller: view };
      const head = box.querySelector(".side-head");
      const line = box.querySelector(".pin-line");
      return {
        top: (head ?? box).getBoundingClientRect()[head ? "bottom" : "top"],
        bottom: (line ?? box).getBoundingClientRect()[line ? "top" : "bottom"],
        scroller: box,
      };
    }

    /**
     * The notes beside the blocks, as cards (cards.ts), with their own
     * cursor, which the keys move while they are in a card.
     */
    const cards = createCards({
      view,
      notes: () => tiedNotes?.current()?.notes ?? null,
      block: selectedBlock,
      select: (key) => select(key),
      frame: () => frame,
      area: readingArea,
      hold: (action) => hold(action, false),
      back: (at) => (at ? point.put(at) : point.restore()),
      open: (address) => go(root, address),
      copy: (text) => void copyLong(text, "text"),
      quote: (text) => {
        if (readOnly || gone)
          echo("This page has no prompt box. w < copies the quote");
        else agentPanel.quote(text);
      },
      failed: (text) => {
        lastingNotice(text);
        tiedNotes?.heard(undefined);
      },
      wrote: (note, text) => tiedNotes?.wrote(note.file, note.start, text),
      defaultFile: () => tiedNotes?.current()?.defaultFile ?? null,
      added: (note) => tiedNotes?.added(note),
      // The window keeps an open edit across Back and a switch of the
      // buffer, as the notes page keeps its edit.
      keep: (card) => remember(root, card && { card }),
      keyOf: (command) => commandKey(command),
      echo,
      signal,
    });

    /** The cursor in a block's text, which the editing keys move while the list has the keys (point.ts). */
    const point = createPoint({
      view,
      blocks: ITEMS,
      // The point in a note's text has the keys meanwhile.
      block: () => (cards.active() ? null : selectedBlock()),
      has: () => !cards.active(),
      // The block editor has its own text field. An option's number is no
      // text of the question.
      skip: ".margin, .card-box, .text-editor, .option-key",
      select: (key) => select(key),
      moveBlock: (direction) =>
        moveSelection(direction === "forward" ? "next-row" : "previous-row"),
      selectEdge: (edge) => moveSelection(`${edge}-row`),
      part: partOf,
      below: () => followBottom(false),
      beyond: gapsBeyond,
      area: partArea,
      hold,
      saved: start.place?.text,
      copy: (text) => void copyLong(text, "text"),
      echo,
      signal,
    });

    // ---------------------------------------------------------------------------
    // A reload for new code (reload.ts) keeps the view's part: the block at
    // the top of the reading area, the selection, and the block editor with
    // its text. The buffer keeps the older pages and the folds (restore).

    interface ViewSaved {
      /** The session whose blocks the keys name. */
      session: string | null | undefined;
      selected: string | undefined;
      /** The first block in the reading area, and its distance from the window's top. Null while the page follows the bottom. */
      top: { key: string; y: number } | null;
      editor: {
        key: string;
        text: string;
        selection?: [number, number];
        scroll?: number;
      } | null;
      /** A card's open edit (cards.ts). */
      card: SavedCardEdit | null;
      /** The log of the branches, while it shows (log.ts). */
      log?: unknown;
    }

    /** The view's part of the reload snapshot. The view after the reload gets it as `start.saved`. */
    function snapshot(): ViewSaved {
      const area = readingArea();
      const first = [...root.querySelectorAll<HTMLElement>(BLOCKS)].find(
        (node) => node.getBoundingClientRect().bottom > area.top,
      );
      const bottom = atBottom();
      return {
        session,
        selected: selectedItem()?.key,
        top:
          bottom || !first?.dataset.key
            ? null
            : { key: first.dataset.key, y: first.getBoundingClientRect().top },
        editor: blockEditor && {
          key: blockEditor.key,
          text: blockEditor.text.box.value,
          selection: [
            blockEditor.text.box.selectionStart,
            blockEditor.text.box.selectionEnd,
          ],
          scroll: blockEditor.text.scrollTop,
        },
        card: cards.snapshot(),
        log: log?.snapshot(),
      };
    }

    /** The part of the window between the bar and the panel, as getBoundingClientRect measures. */
    function readingArea(): { top: number; bottom: number } {
      const { top } = view.getBoundingClientRect();
      return {
        top: Math.max(top, stickyHead().getBoundingClientRect().bottom),
        bottom: top + view.clientHeight - dock.offsetHeight,
      };
    }

    /**
     * PgDn and PgUp in the panel: scrolls one screen, as the wheel does. The
     * focus and the selection stay, so Robert can read back while he types.
     */
    function scrollFromPanel(direction: 1 | -1, arg?: PrefixArg): void {
      const n = checkedCount(arg);
      if (n === undefined || n === 0) return;
      const signed = direction * n;
      const { top, bottom } = readingArea();
      if (signed < 0) pinned = false;
      const before = view.scrollTop;
      view.scrollTop += signed * (bottom - top);
      stopAtGap(before);
    }

    /** C-v and M-v in the list. In a box, the cursor follows the scroll, and the conversation keeps its following of the bottom. */
    function pageScroll(direction: 1 | -1, arg?: PrefixArg): void {
      const n = checkedCount(arg);
      if (n === undefined || n === 0) return;
      const dir: 1 | -1 = n * direction > 0 ? 1 : -1;
      const steps = Math.abs(n);
      if ((point.part() ?? "conversation") === "conversation")
        hold(() => {
          for (let i = 0; i < steps; i++) scrollScreen(dir);
        });
      else {
        for (let i = 0; i < steps; i++) scrollScreen(dir);
        point.follow();
      }
    }

    /**
     * What S-↓ and S-↑ scroll, in pixels: about three lines, as an arrow key
     * scrolls a page in Firefox. S-↑ stops the following of the bottom, and
     * S-↓ to the bottom starts it again.
     */
    const LINES = 60;

    /**
     * C-v and M-v: scrolls the part that holds the cursor one screen: the
     * conversation, less the bar and the panel, or the pin box or the side
     * chat's box (partOf). Then it selects the part's first block whose top
     * is in view, or else the block that fills the view. So a reply taller
     * than the screen keeps the selection while it fills the view. The
     * selection never moves against the scroll, so at the end of the
     * conversation it stays. A box that scrolls no further puts the cursor at
     * its end or start, as Emacs does with scroll-error-top-bottom.
     */
    function scrollScreen(direction: 1 | -1): void {
      const part = point.part() ?? "conversation";
      const shown = [...root.querySelectorAll<HTMLElement>(ITEMS)].filter(
        (el) => partOf(el) === part,
      );
      const { top, bottom, scroller } = partArea(shown[0] ?? null);
      const before = scroller.scrollTop;
      scroller.scrollTop += direction * (bottom - top);
      if (scroller === view) stopAtGap(before);
      if (part !== "conversation" && scroller.scrollTop === before) {
        point.toPartEdge(part, direction > 0 ? "forward" : "backward");
        return;
      }
      const at = shown.findIndex(
        (el) => el.dataset.key === selectedItem()?.key,
      );
      const ahead =
        at < 0
          ? shown
          : direction > 0
            ? shown.slice(at)
            : shown.slice(0, at + 1);
      const rect = (el: HTMLElement) => el.getBoundingClientRect();
      const block =
        ahead.find((el) => rect(el).top >= top && rect(el).top < bottom) ??
        ahead.find((el) => rect(el).bottom > top && rect(el).top < bottom);
      if (block) select(block.dataset.key);
      // As moveSelection does: the next RET acts on the selection, but never
      // blur focus in another window (e.g. C-M-v while typing in a prompt).
      if (root.contains(document.activeElement))
        (document.activeElement as HTMLElement | null)?.blur();
    }

    // ---------------------------------------------------------------------------
    // The labels: l opens the overview's picker for the page's agent. The picker
    // lists the labels of all agents, which only the server's state holds.

    async function pickLabels(): Promise<void> {
      if (readOnly || agentState() === null)
        return echo("Only a live agent's page edits labels");
      let state: State;
      try {
        state = await getJson<State>("/api/state");
      } catch (err) {
        return notice(`Listing the labels failed: ${errorMessage(err)}`);
      }
      const { rows } = buildView(state, DEFAULT_FILTERS, Date.now());
      const target = findMachine(state.targets, machine);
      const row = rows.find(
        (r) => r.target.id === target?.id && r.agent.record.id === pane,
      );
      if (!row) return echo("The agent is gone");
      editLabels(
        lastingNotice,
        row,
        null,
        countLabels(rows).labels.map(([label]) => label),
      );
    }

    // ---------------------------------------------------------------------------
    // The model switch: m and the model's segment. The server asks the agent's
    // program for its models (src/server/models.ts). m lists them in the palette,
    // where typing filters them, and a click on the segment in its menu. Either
    // picks a model, then one of its efforts, and the server types the program's
    // own slash commands. Each list starts on what the transcript names now.
    // After the program's models come the other profiles of config.yaml: a
    // pick of one lists its program's models and their efforts, and then the
    // confirmation of a harness switch (switch-dialog.ts).

    /** Where the model switch lists its choices: the palette (m) or the segment's menu (a click). */
    type ListIn = "palette" | "menu";

    /** A choice of the model switch's lists. */
    interface Choice {
      label: string;
      /** The agent runs it now: the palette says so, and the menu checks it. */
      current?: boolean;
      /** The heading of its section, as the palette and the menu show it. */
      section?: string;
      /** The keys of the command that the choice names, such as the stop's. */
      keys?: string;
      run: () => void;
    }

    /** Lists `items` in the palette or in the model segment's menu, the current one checked. */
    function listModelChoices(
      listIn: ListIn,
      items: Choice[],
      note: string,
      start: number,
    ): void {
      if (listIn === "palette")
        openPalette(
          items.map(({ label, current, section, keys, run }) => ({
            label: current ? `${label} · current` : label,
            section,
            keys,
            run,
          })),
          note,
          { start, signal },
        );
      else
        showMenu(
          byId("model"),
          items.map(({ label, current, section, keys, run }) => ({
            label,
            checked: current,
            section,
            key: keys,
            run,
          })),
          { note, start },
        );
    }

    /** The heading of the other profiles in the model switch's lists. */
    const PROFILES = "Move the conversation to another profile";

    /**
     * The other profiles, after the program's models. While the agent works,
     * or a switch waits for its compaction or failed after it, one line in
     * their place says so.
     */
    function profileChoices(
      listIn: ListIn,
      profiles: ModelsAnswer["profiles"],
    ): Choice[] {
      const agent = agentMessage?.agent;
      if (!profiles.length || !agent) return [];
      const section = PROFILES;
      const waiting = agent.harnessSwitch;
      if (waiting)
        return [
          {
            section,
            label:
              waiting.error === null
                ? `Cancel the switch to ${waiting.profile}, which waits for the compaction`
                : `Dismiss the failed switch to ${waiting.profile}`,
            run: () => void cancelSwitch(),
          },
        ];
      // A switch needs an idle agent with an empty queue (D8).
      if (working() || agent.record.runner.queue.length > 0)
        return [
          {
            section,
            label:
              "The agent works, or prompts wait in its queue: stop it first",
            keys: commandKey("stop"),
            run: () =>
              echo(
                "Stop the turn first: a switch needs an agent that waits for a prompt",
              ),
          },
        ];
      return profiles.map((profile) => ({
        section,
        label: `${profile.name} (${harnessName(profile.harness)})`,
        run: () => void pickProfileModel(listIn, profile),
      }));
    }

    /** Lists the models of another profile's program, and then their efforts, for a harness switch. */
    async function pickProfileModel(
      listIn: ListIn,
      profile: ModelsAnswer["profiles"][number],
    ): Promise<void> {
      const program = harnessName(profile.harness);
      echo(`Asking ${program} for its models…`);
      let answer: ProfileModels;
      try {
        answer = await getJson<ProfileModels>(
          api(`models?${new URLSearchParams({ profile: profile.name })}`),
        );
      } catch (err) {
        if (signal.aborted) return;
        return lastingNotice(`Listing the models failed: ${errorMessage(err)}`);
      } finally {
        echo("");
      }
      // The view can go while the program lists its models.
      if (signal.aborted) return;
      const agent = agentMessage?.agent;
      const conversation = agent?.record.conversation?.value;
      if (!agent || !conversation)
        return echo("The agent has no conversation to move yet");
      if (!answer.models.length) return echo(`${profile.name} lists no models`);
      const confirm = (model: ModelChoice, effort: string | null) =>
        void askSwitch(
          {
            machine,
            pane,
            conversation,
            from: {
              harness: agent.record.harness ?? "",
              model: agent.model?.model ?? null,
            },
            profile,
            model,
            effort,
          },
          noticeOfSwitch,
          signal,
        );
      listModelChoices(
        listIn,
        answer.models.map((m) => ({
          label: m.id === m.model ? m.id : `${m.id} (${m.model})`,
          run: () => pickEffort(listIn, m, null, (e) => confirm(m, e)),
        })),
        `Move the conversation to ${profile.name} (${program}): pick a model`,
        0,
      );
    }

    /** Ends a harness switch that waits for its compaction, or drops a failed one's reason. */
    async function cancelSwitch(): Promise<void> {
      try {
        await postJson(api("cancel-switch"), {});
        echo("The agent stays where it is");
      } catch (err) {
        notice(`Cancelling the switch failed: ${errorMessage(err)}`);
      }
    }

    async function pickModel(listIn: ListIn): Promise<void> {
      if (closed) return echo("A closed agent has no model to switch");
      if (subagentId !== null)
        return echo("Switch the model on the agent's page");
      if (agentState() === null) return echo("The agent is gone");
      echo("Asking the agent's program for its models…");
      let answer: ModelsAnswer;
      try {
        answer = await getJson<ModelsAnswer>(api("models"));
      } catch (err) {
        if (signal.aborted) return;
        return lastingNotice(`Listing the models failed: ${errorMessage(err)}`);
      } finally {
        echo("");
      }
      // The view can go while the program lists its models.
      if (signal.aborted) return;
      const { program, current, models, profiles } = answer;
      if (!models.length && !profiles.length)
        return echo(`${program} lists no models`);
      // A runner's record names the ID that its switch took.
      const items: Choice[] = [];
      for (const m of models) {
        const label = m.id === m.model ? m.id : `${m.id} (${m.model})`;
        const same = m.model === current.model || m.id === current.model;
        for (const fast of m.fast ? [false, true] : [undefined]) {
          items.push({
            label: fast ? `${label} · Fast (increased usage)` : label,
            current: same && !!fast === !!current.fast,
            run: () =>
              pickEffort(
                listIn,
                m,
                current.effort,
                (e) => void switchModel(m, e, fast),
              ),
          });
        }
      }
      const now = items.findIndex((item) => item.current);
      listModelChoices(
        listIn,
        [...items, ...profileChoices(listIn, profiles)],
        `Switch ${program} to a model`,
        Math.max(0, now),
      );
    }

    /**
     * Picks an effort of the model, starting on the agent's effort now, or
     * else on the model's default, and then switches to it, or does `then`.
     */
    function pickEffort(
      listIn: ListIn,
      model: ModelChoice,
      effort: string | null,
      then: (picked: string | null) => void,
    ): void {
      const { efforts, defaultEffort } = model;
      if (!efforts.length) {
        then(null);
        return;
      }
      const start =
        [effort, defaultEffort]
          .map((e) => efforts.indexOf(e ?? ""))
          .find((i) => i >= 0) ?? 0;
      const items = efforts.map((e) => ({
        label: e === defaultEffort ? `${e} · default` : e,
        current: e === effort,
        run: () => then(e),
      }));
      listModelChoices(listIn, items, `Effort for ${model.id}`, start);
    }

    async function switchModel(
      model: ModelChoice,
      effort: string | null,
      fast: boolean | undefined,
    ): Promise<void> {
      try {
        // A runner's agent switches through its runner, without commands.
        const { commands } = await postJson<{ commands?: string[] }>(
          api("model"),
          {
            model: model.id,
            effort,
            fast,
          },
        );
        echo(
          commands
            ? `Sent ${commands.join(" and ")}`
            : `Switched to ${model.id}${fast ? " · Fast" : ""}${effort ? ` with ${effort}` : ""}`,
        );
      } catch (err) {
        notice(`Switching the model failed: ${errorMessage(err)}`);
      }
    }

    // ---------------------------------------------------------------------------
    // Rewind: each prompt's Rewind button and e. The dialog says what the agent
    // forgets, and the server sends the runner's rewind. The prompt's text then
    // comes into the prompt box.

    /** The programs whose rewind the server drives, and the fake harness of the checks. */
    const REWINDS = ["claude", "codex", "pi", "antigravity", "fake"];

    /** Whether the page offers Rewind: on a live agent's page, for Claude, Codex, Pi, and Antigravity. */
    function canRewind(): boolean {
      const program = agentMessage?.agent?.record.harness ?? "";
      return !readOnly && agentState() !== null && REWINDS.includes(program);
    }

    const rewindDialog = byId<HTMLDialogElement>("rewind-dialog");
    /** The prompt that the open Rewind dialog asks about, and whether its agent is Claude. */
    let rewinding: { at: number; claude: boolean } | null = null;

    function askRewind(at: number) {
      if (!canRewind())
        return echo(
          readOnly || agentState() === null
            ? "Only a live agent rewinds"
            : "Only Claude, Codex, Pi, and Antigravity agents rewind",
        );
      const all = loaded();
      const prompt = all.find((e) => e.kind === "prompt" && e.at === at);
      if (prompt?.kind !== "prompt")
        return echo("Select a prompt to rewind to");
      if (dropped(all, at)) return echo("A rewind dropped this prompt already");
      if (mergedEntry(at))
        return echo(
          "A merge brought this prompt: a rewind goes back only to a prompt of the conversation's own",
        );
      const earlier = earlierStint(at);
      if (earlier)
        return echo(
          `This prompt ran in ${sideName(earlier)}, before a harness switch: a rewind goes back only to a prompt since the newest switch`,
        );
      // Such as a prompt on its way: Send, Stop, and a rewind wait for each other.
      const wait = agentPanel.rewindWait();
      if (wait) return echo(wait);
      // The newest page loads first, so every entry after the prompt is here.
      // The agent forgets only what an earlier rewind did not drop.
      const drops = all.filter((e) => e.at >= at && !dropped(all, e.at));
      const ms = prompt.time === null ? Number.NaN : Date.parse(prompt.time);
      const time = Number.isNaN(ms) ? "" : ` · ${when(ms)}`;
      byId("rewind-prompt").textContent = `"${firstLine(prompt.text)}"${time}`;
      byId("rewind-drops").textContent =
        `The agent forgets this prompt and everything after it: ${countLabel(drops)}. The prompt goes back into the prompt box, so you can change it and send it again.`;
      const claude = agentMessage?.agent?.record.harness === "claude";
      byId("rewind-files").hidden = !claude;
      byId("rewind-files-note").hidden = claude;
      // Back to keeping the files.
      rewindDialog.querySelector("form")?.reset();
      byId("rewind-stop").hidden = agentState() !== "working";
      rewinding = { at, claude };
      rewindDialog.returnValue = "";
      rewindDialog.showModal();
    }

    /**
     * The images of the prompt at `at`, as data URLs, for the prompt box. A
     * Codex prompt's images can sit in a line too large to come with the page:
     * the page loads it first, as the prompt's "Load the image" button does.
     * `missing` counts the images that the page cannot give back, such as one
     * of a type that it does not show.
     */
    async function promptImages(
      at: number,
    ): Promise<{ urls: string[]; missing: number }> {
      const find = () =>
        [...entries.values()].find((e) => e.kind === "prompt" && e.at === at);
      let prompt = find();
      if (prompt?.kind === "prompt" && prompt.imageLine) {
        echo("Loading the prompt's images…", true);
        await loadLine(at, prompt.imageLine.at);
        prompt = find();
      }
      if (prompt?.kind !== "prompt") return { urls: [], missing: 0 };
      const urls = prompt.images.flatMap((image) => image.data ?? []);
      const expected = prompt.imageLine?.count ?? prompt.images.length;
      return { urls, missing: Math.max(0, expected - urls.length) };
    }

    /**
     * The reset of this agent's branch that x asked for
     * (branch-commands.ts): the Rewind dialog for its prompt, once the
     * page has loaded it. Until then the reset waits for the next render.
     */
    function askReset(): void {
      const at = readOnly ? null : pendingReset(machine, pane);
      if (
        at === null ||
        signal.aborted ||
        !loaded().some((e) => e.kind === "prompt" && e.at === at)
      )
        return;
      takeReset(machine, pane);
      askRewind(at);
    }
    onReset(askReset, signal);

    // The form closes the dialog with the button's value. Escape and C-g leave "".
    rewindDialog.addEventListener("close", async () => {
      // The browser fires a close event in a task of its own. When the dialog
      // opened again before it came, the event belongs to the earlier showing,
      // and must not take the new showing's prompt.
      if (rewindDialog.open) return;
      const asked = rewinding;
      rewinding = null;
      if (!asked || rewindDialog.returnValue !== "rewind") return;
      const restore = rewindDialog.querySelector<HTMLInputElement>(
        "input[value=restore]",
      );
      const files = asked.claude && !!restore?.checked;
      const images = await promptImages(asked.at);
      echo("Rewinding…", true);
      const { error, rewound } = await agentPanel.rewind(
        asked.at,
        files,
        images.urls,
      );
      const missing = images.missing
        ? ` ${images.missing} of its images did not load, so they are not in the box.`
        : "";
      echo(
        rewound ? `Rewound. The prompt is in the box.${missing}` : "",
        !!missing,
      );
      // Also after a rewind, such as when the server could not empty the box.
      if (error)
        notice(`Rewind ${rewound ? "incomplete" : "failed"}: ${error}`);
      if (rewound) markRewound(asked.at);
    });

    /**
     * k and K: the Close dialog for the page's agent, or on K the end of its
     * pending close-and-cleanup. A closed or gone agent and a subagent have no
     * pane of their own to close.
     */
    /** Runs a command of a runner's agent on the page's agent while it is open, or says why not. */
    function withLiveAgent(
      does: string,
      action: (agent: AgentView) => void,
    ): void {
      const agent = gone ? null : agentMessage?.agent;
      if (readOnly || !agent)
        echo(`Only an open agent's page ${does} its agent`);
      else action(agent);
    }

    /** q: the back link's page. Clippy's box has no way back: q minimizes it, as cancel does. */
    function goBack(): void {
      if (boxed) minimizeClippy();
      else go(root, byId<HTMLAnchorElement>("back").href);
    }

    /**
     * Marks the agent unread and goes back, as to come back to it later. With
     * `stay` (C-u C-M-u), stays on the page and holds markRead off for this
     * turn count so the page does not take the mark back at once. Otherwise the
     * page goes first, and the tab's store takes the mark before the server
     * does (setUnread), so the overview selects the agent also under "Unread
     * only".
     */
    function markUnread(stay = false): void {
      const agent = gone ? null : agentMessage?.agent;
      if (readOnly || !agent) {
        echo("Only a live agent's page marks its agent unread");
        return;
      }
      if (!isUnread(agent) && !canMarkUnread(agent)) {
        echo(
          `Only an idle agent can be marked unread; this one is ${agent.record.status}`,
        );
        return;
      }
      const name = agent.record.name ?? pane;
      const wasUnread = isUnread(agent);
      const prevKept = keptUnreadAt;
      if (stay) keptUnreadAt = agent.record.runner?.turns ?? 0;
      setUnread(machine, pane, true);
      if (!stay) goBack();
      void act(machine, pane, "unread").then((error) => {
        if (error) {
          if (stay) keptUnreadAt = prevKept;
          if (!wasUnread) setUnread(machine, pane, false);
        }
        echo(
          error
            ? `Marking ${name} unread failed: ${error}`
            : `Marked ${name} unread`,
        );
      });
    }

    function closeAgent(mode: CloseMode, forget = false): void {
      const message = gone ? null : agentMessage;
      if (readOnly || !message?.agent)
        echo("Only a live agent's page closes its agent");
      else if (mode === "cleanup" && message.agent.cleanup)
        void cancelCleanup(lastingNotice, machine, pane);
      // The buffer goes once the agent is gone (leaveClosed).
      else
        void askClose(
          lastingNotice,
          signal,
          machine,
          pane,
          mode,
          message.machine,
          forget,
        );
    }

    /** The texts of the loaded prompts and replies, oldest first. */
    function messageTexts(): string[] {
      return [...entries.values()]
        .filter((e) => e.kind === "prompt" || e.kind === "reply")
        .sort((a, b) => a.at - b.at || a.n - b.n)
        .map((e) => e.text);
    }

    /**
     * The links that o offers: the summary's, then those of the loaded prompts
     * and replies and the pages that the agent showed with ama show, newest
     * first, each address once. A subagent has no summary.
     */
    function conversationLinks(): Link[] {
      const summary =
        closedEntry?.links ?? agentMessage?.agent?.summary?.summary.links ?? [];
      const said = [...entries.values()]
        .sort((a, b) => a.at - b.at || a.n - b.n)
        .flatMap((e) =>
          e.kind === "prompt" || e.kind === "reply"
            ? markdown.links(e.text)
            : e.kind === "result"
              ? artifactsIn(e.output).map((artifact) => ({
                  label: `Page: ${artifact.title}`,
                  url: new URL(
                    artifactUrl(fileMachine(), artifact),
                    location.href,
                  ).href,
                }))
              : [],
        )
        .reverse();
      const byUrl = new Map<string, Link>();
      for (const link of [...summary, ...said]) {
        if (!byUrl.has(link.url)) byUrl.set(link.url, link);
      }
      return [...byUrl.values()];
    }

    /** How long o waits for the file check: a browser opens a new tab only within about 5 s of the key press. */
    const FILE_CHECK_MS = 3000;

    /**
     * The files that o offers, on the agent's machine: the summary's, then
     * those that the loaded prompts and replies name, newest first, as the
     * server finds them there. None while config.yaml's open-files is off. A
     * subagent's page knows no working directory, so there a relative path
     * names a file only next to a folder that the other paths name.
     */
    async function conversationFiles(): Promise<string[]> {
      if (!savedOpenFiles()) return [];
      const summary =
        closedEntry?.files ?? agentMessage?.agent?.summary?.summary.files ?? [];
      const said = messageTexts()
        .flatMap((text) => markdown.paths(text))
        .reverse();
      const paths = [...new Set([...summary, ...said])];
      if (!paths.length) return [];
      // A saved machine's check runs over SSH.
      echo("Checking the files…", true);
      try {
        const { files } = await postJson<{ files: string[] }>(
          "/api/files",
          {
            machine: fileMachine(),
            cwd: agentCwd(),
            paths,
          },
          AbortSignal.timeout(FILE_CHECK_MS),
        );
        return files;
      } finally {
        echo("");
      }
    }

    /** The machine of the agent's files: a closed agent's, or the one in the URL. */
    const fileMachine = () => closedEntry?.machine ?? machine;

    /** o: the links and the files of the summary and the loaded conversation. */
    async function openConversationLinks(): Promise<void> {
      let files: string[] = [];
      let failed = "";
      try {
        files = await conversationFiles();
      } catch (err) {
        failed =
          err instanceof Error && err.name === "TimeoutError"
            ? `Checking the files took more than ${FILE_CHECK_MS / 1000} s`
            : `Checking the files failed: ${errorMessage(err)}`;
      }
      if (signal.aborted) return;
      openLinks(
        conversationLinks(),
        files,
        savedOpenFiles() ? agentCwd() : null,
        fileMachine(),
        signal,
        "The loaded conversation has no link or file",
        (link, otherWindow) => followLink(view, link, otherWindow),
      );
      // After openLinks, whose echo would hide it.
      if (failed) echo(failed);
    }

    /** The link at the cursor in a block's text, unless the cursor only rests where a move by blocks put it. */
    const linkAtCursor = () =>
      point.node()?.parentElement?.closest<HTMLAnchorElement>("a[href]");

    /** The selected block's fold toggle, which a click on the block's head would click. */
    const foldToggle = () =>
      selectedBlock()?.querySelector<HTMLElement>(
        ":scope > summary, :scope > .run-toggle, :scope > details > summary",
      );
    /** Collapse all, or Expand all when nothing is open. */
    const toggleAll = () => setAll(!container.querySelector(OPEN_BLOCK));

    const stepPrompt = (dir: 1 | -1, arg?: PrefixArg): void => {
      const n = checkedCount(arg);
      if (n === undefined || n === 0) return;
      const forward = n * dir > 0;
      const steps = Math.abs(n);
      if (forward) {
        if (focusedBox()) return;
        for (let i = 0; i < steps; i++) {
          const block = selectedBlock();
          hold(() => moveSelection("next-prompt"));
          if (selectedBlock() !== block) continue;
          agentPanel.focus();
          if (focusedBox()) followBottom(false);
          return;
        }
        return;
      }
      hold(() => {
        for (let i = 0; i < steps; i++) {
          const box = focusedBox();
          box?.blur();
          if (box) moveSelection("last-row");
          if (!box || selectedBlock()?.dataset.prompt === undefined)
            moveSelection("previous-prompt");
        }
      });
    };

    const RUN: Run<typeof CONVERSATION> = {
      ...cards.run,
      ...branchCommands({
        root,
        machine,
        agent: pane,
        selected: () => entries.get(selectedItem()?.key ?? ""),
        openLog: (block) => {
          progressDrawer.close();
          if (log) log.open(block);
          else echo("A subagent's page shows no branches");
        },
        echo,
        signal,
      }),
      "note-block": (arg) => void newNote(hasPrefixArg(arg)),
      "next-block": (arg) => hold(() => moveSelection("next-row", arg)),
      "previous-block": (arg) => hold(() => moveSelection("previous-row", arg)),
      "backward-block": (arg) => blockMove("backward", arg),
      "forward-block": (arg) => blockMove("forward", arg),
      // The prompt box holds the prompt after the last one: M-n goes on into
      // it, and M-p in the box goes to the last prompt.
      "next-prompt": (arg) => stepPrompt(1, arg),
      "previous-prompt": (arg) => stepPrompt(-1, arg),
      // M-<, as the start of the buffer, part by part (partOf): the start of
      // the part that holds the point, and from there the start of the part
      // above. The prompt box's M-< goes on into the part above it
      // (fromPanel). The conversation's start loads first when the page
      // lacks it.
      "first-block": () =>
        (point.part() ?? "conversation") === "conversation" && topGap()
          ? void toStart()
          : hold(() => {
              const here = point.part() ?? "conversation";
              if (point.toPartEdge(here, "backward")) return;
              const parts = point.parts();
              const above = parts[parts.indexOf(here) - 1];
              if (above) point.toPartEdge(above, "backward");
            }, false),
      // Loads the whole conversation, or stops its load (loadAll), as the
      // mode line's Cancel does.
      "load-all": () => {
        if (loadingAll) stopLoadAll();
        else if (gaps.length === 0)
          echo("The page holds the whole conversation");
        else void loadAll();
      },
      "avy-goto-char-timer": () => startAvy("timer", avyTexts()),
      "avy-goto-char-2-above": () => startAvy("above", avyTexts()),
      "avy-goto-char-2-below": () => startAvy("below", avyTexts()),
      // M->, as the end of the buffer, part by part (partOf): the end of the
      // part that holds the point, and from there the end of the part below,
      // and below the last part the end of the prompt box.
      "last-block": () => {
        const here = point.part() ?? "conversation";
        if (
          here === "conversation"
            ? toBottom()
            : point.toPartEdge(here, "forward")
        )
          return;
        const parts = point.parts();
        const below = parts[parts.indexOf(here) + 1];
        if (below) {
          point.toPartEdge(below, "forward");
          return;
        }
        if (byId("dock").hidden || readOnly) return;
        agentPanel.focus();
        const box = document.activeElement;
        if (box instanceof HTMLTextAreaElement)
          box.setSelectionRange(box.value.length, box.value.length);
      },
      "page-down": (arg) => pageScroll(1, arg),
      "page-up": (arg) => pageScroll(-1, arg),
      // The cursor's line, in a note or in the blocks, as Emacs's C-l. The
      // block's own recenter would move the cursor out of view, and follow()
      // would then put it at the block's start; it runs only without a cursor.
      recenter: () => {
        if (!(cards.active() ? cards.point : point).recenter()) hold(recenter);
      },
      "scroll-down": (arg) => scrollFromPanel(1, arg),
      "scroll-up": (arg) => scrollFromPanel(-1, arg),
      // As the wheel does, wherever the focus is: it and the selection stay.
      "scroll-line-down": (arg) => {
        const n = checkedCount(arg);
        if (!n) return;
        if (n < 0) pinned = false;
        view.scrollTop += n * LINES;
      },
      "scroll-line-up": (arg) => {
        const n = checkedCount(arg);
        if (!n) return;
        if (n > 0) pinned = false;
        view.scrollTop -= n * LINES;
      },
      // In a card's edit, off a heading's line, S-↑ and S-↓ scroll as
      // elsewhere on the page.
      "priority-up": (arg) =>
        cards.run["priority-up"](arg) === PASS
          ? RUN["scroll-line-up"](arg)
          : undefined,
      "priority-down": (arg) =>
        cards.run["priority-down"](arg) === PASS
          ? RUN["scroll-line-down"](arg)
          : undefined,

      // At a block that folds, TAB clicks what a click would: the block's
      // summary, or its run's toggle. With the cursor on a link, or in a
      // block that does not fold, it goes to the next link, as in an Emacs
      // help buffer, so a link in an open block does not stop the walk.
      "toggle-fold": () =>
        hold(() => {
          const toggle = linkAtCursor() ? null : foldToggle();
          if (toggle) toggle.click();
          else if (!point.toLink("forward")) echo("No link after the cursor");
        }),
      // S-TAB as TAB: at a block that folds, as the header line's button
      // does, Collapse all, or Expand all when nothing is open. Else the
      // previous link.
      "toggle-fold-all": () => {
        if (!linkAtCursor() && foldToggle()) toggleAll();
        else
          hold(() => {
            if (!point.toLink("backward")) echo("No link before the cursor");
          });
      },

      "copy-block": () => void copyBlock(),
      "copy-block-part": () => void copyBlockPart(),
      "copy-quote": () => void copyQuote(),
      "copy-markdown-file": () => void copyMarkdownFile(),
      "copy-block-link": () => void copyBlockLink(),
      "quote-into-prompt": () => void quoteIntoPrompt(),
      // A subagent's page copies its parent agent's ID; a closed agent copies its own.
      "copy-agent-id": () => {
        void copyValue(closedEntry?.agentId ?? pane, "agent's ID");
      },
      "copy-agent-link": () => {
        const link = closedEntry
          ? agentMarkdownLink({
              machine: closedEntry.machine,
              id: closedEntry.agentId,
              workspace: closedEntry.workspaceLabel,
              name: closedEntry.name,
            })
          : subagentId !== null
            ? agentMarkdownLink({
                machine: subagentList?.machine ?? machine,
                id: pane,
                workspace: subagentList?.workspace,
                name: subagentList?.name,
              })
            : agentMarkdownLink({
                machine: agentMessage?.machine ?? machine,
                id: pane,
                workspace: agentMessage?.workspace,
                name: agentMessage?.agent?.record.name || agentMessage?.name,
              });
        void copyValue(link, "agent's link");
      },
      "copy-session": () => {
        const session = closedEntry
          ? closedEntry.session
          : agentMessage?.agent?.record.conversation;
        if (session) void copyValue(session.value, "session ID");
        else echo("This agent has no session");
      },
      "copy-folder": copyFolder,
      "copy-name": () => {
        const name = closedEntry
          ? closedEntry.name
          : subagentId !== null
            ? subagentList?.name
            : agentMessage?.agent?.record.name || agentMessage?.name;
        if (name) void copyValue(name, "agent's name");
        else echo("This agent has no name");
      },
      "view-block": () => void viewBlock(),

      "show-progress": () => {
        if (!canShowProgress())
          return echo("Progress timeline is not available here");
        progressDrawer.toggle();
      },
      "show-summary": (arg) => {
        const everywhere = hasPrefixArg(arg);
        showSummary(!summaryShown, everywhere);
        if (everywhere)
          echo(
            summaryShown
              ? "Every conversation shows its summary"
              : "Every conversation hides its summary",
          );
      },
      "show-context": toggleContext,
      "show-tools-and-thinking": toggleToolsAndThinking,
      "show-tools": toggleTools,
      "show-thinking": toggleThinking,
      "collapse-agent-messages": toggleMessages,
      "refresh-summary": () => void refreshSummary(),
      "fetch-quota": () => void fetchQuota(),
      "quota-window": () => {
        if (byId("quota").hidden)
          return echo("No quota applies to this agent's model");
        toggleMenu("quota", showQuotaMenu);
      },

      // With the cursor on a link in a block's text, RET follows it, as a
      // click does. A closed or gone agent and a subagent have no panel, so
      // otherwise RET does nothing there.
      prompt: () => {
        // On a merge or a line of branches, RET opens the (first) branch.
        const link =
          linkAtCursor() ??
          selectedBlock()?.querySelector<HTMLAnchorElement>(
            ":scope.branch-line a.branch-chip, :scope.merge-divider a.branch-chip",
          );
        if (link) link.click();
        // In the question form's text, the form's focus goes to the option
        // under the cursor.
        else agentPanel.focus(document.getSelection()?.focusNode);
      },
      "agent-link-other-window": () => {
        const link = linkAtCursor();
        const { agent, note, amaLog } = link?.dataset ?? {};
        if (agent) void followAgent(view, agent, true, true);
        else if (note) followLink(view, noteLink(note), true, true);
        else if (amaLog) followLink(view, amaLog, true, true);
        else echo("No agent, note, or log link at the cursor");
      },
      "show-runner-log": () => {
        const targetMachine = closed
          ? (closedEntry?.machine ?? machine)
          : (agentMessage?.machine ?? machine);
        const targetId = closed
          ? (closedEntry?.agentId ?? pane)
          : (agentMessage?.agent?.record.id ?? pane);
        displayOtherWindow(
          root,
          logBufferPath({
            kind: "runner",
            machine: targetMachine,
            id: targetId,
          }),
          true,
        );
      },
      back: goBack,
      "mark-unread": (arg) => markUnread(hasPrefixArg(arg)),
      "mark-unread-stay": () => markUnread(true),
      // Opening the list loads it again. An open list keeps all keys, so this
      // runs only while it is closed.
      subagents: () => {
        if (closed) {
          echo("A closed agent's page lists no subagents");
        } else if (!listsSubagents()) {
          echo("Without a transcript, the page lists no subagents");
        } else {
          focusFirstRow = true;
          subagentsMenu.showPopover();
        }
      },
      "open-link": () => void openConversationLinks(),
      "open-skill": () => {
        if (closed) echo("Only a live agent's page lists its skills");
        else void openSkillFiles(machine, pane, signal);
      },
      model: () => void pickModel("palette"),
      "edit-labels": () => void pickLabels(),
      stop: () => {
        if (readOnly) echo("Only a live agent's page stops its agent");
        else agentPanel.stop();
      },
      "steer-queued": () => {
        if (readOnly) echo("Only a live agent's page steers its queue");
        else agentPanel.steerQueued();
      },
      "cancel-wait": () => {
        const waits = shownWaits();
        const now = Date.now();
        if (waits.length === 0) echo("This agent has no waits");
        // A drop-down of the waits, even of one, so a click shows them all;
        // a pick asks before it cancels, since the list is also for looking.
        else
          toggleMenu("waits", () =>
            showMenu(
              byId("waits"),
              waits.map((w) => ({
                label: waitLine(w, now),
                title: waitTitle(w, now),
                run: () =>
                  void askConfirm(
                    {
                      question: "Cancel this wait?",
                      title: waitLine(w, now),
                      detail: waitTitle(w, now).split("\n").slice(1).join(" "),
                      yes: "Cancel the wait",
                    },
                    signal,
                  ).then((yes) => {
                    if (yes) void cancelWait(w);
                  }),
              })),
              { note: "Pick a wait to cancel it" },
            ),
          );
      },
      "edit-block": () => onPinned(openEditor),
      "save-edit": () => void saveEdit(),
      "cancel-edit": closeEditor,
      rewind: () =>
        onPinned(() => {
          const shown = selectedEntries();
          const prompt = shown?.length === 1 ? shown[0] : undefined;
          if (prompt?.kind === "prompt") askRewind(prompt.at);
          else echo("Select a prompt to rewind to");
        }),
      "pin-block": () => void pinSelected(),
      "pin-box": () => {
        if (pinBox && !pinBox.node.hidden) pinBox.toggle();
        else if (subagentId !== null) echo("A subagent's page has no pins");
        else echo("No pins. C-x r m pins the selected block");
      },
      pins: (arg) => listPins(hasPrefixArg(arg)),
      "note-pin": (arg) => notePinCommand(hasPrefixArg(arg)),
      "go-to-pinned": () => {
        const address = pinBox?.current();
        if (address) void goToPinned(address);
        else echo("No pin to go to");
      },
      "back-from-pinned": backFromPinned,
      "next-pin": (arg) => stepPin(1, arg),
      "previous-pin": (arg) => stepPin(-1, arg),
      // On a closed agent's page, R resumes the agent itself.
      resume: () => {
        if (closed) {
          void resumeClosedAgent();
          return;
        }
        const agent = gone ? null : agentMessage?.agent;
        if (readOnly || !agent)
          echo("Only a live agent's page resumes a conversation");
        else
          resumeCommand(
            lastingNotice,
            signal,
            machine,
            pane,
            agent.record.harness,
          );
      },
      "new-branch": forkAgent,
      "keep-warm": () =>
        withLiveAgent("keeps its cache warm", (a) =>
          keepWarmAgent(lastingNotice, signal, machine, a),
        ),
      "compact-window": () =>
        withLiveAgent("sets the compact window of", (a) =>
          compactWindowAgent(lastingNotice, signal, machine, a),
        ),
      "branch-menu": () => branchMenu(openBranchMenu),
      "reset-branch": () => branchMenu(resetBranch),
      "merge-menu": () => branchMenu(openMergeMenu),
      "side-menu": () => branchMenu(openSideMenu),
      merge: () => mergeBox.merge(),
      "cancel-merge": () => mergeBox.cancel(),
      "next-merge-way": () => mergeBox.nextWay(),
      restart: () =>
        withLiveAgent("restarts", (a) =>
          restartAgent(lastingNotice, signal, machine, a),
        ),
      "manage-mcp": () =>
        withLiveAgent("manages the MCP servers of", (a) =>
          !managesMcp(a.record.harness)
            ? echo(
                `ama manages no MCP servers of ${a.record.harness ?? "this agent"}`,
              )
            : openAgentMcpDialog({
                machine,
                agentId: pane,
                agentName: a.record.name ?? pane,
                harness: a.record.harness,
                onRestart: () =>
                  restartAgent(lastingNotice, signal, machine, a),
                signal,
              }),
        ),
      policy: () =>
        withLiveAgent("sets the communication policy of", (a) =>
          openPolicyDialog(lastingNotice, signal, machine, a),
        ),
      "new-conversation": () =>
        withLiveAgent("clears", (a) =>
          newConversation(lastingNotice, signal, machine, a),
        ),
      "change-folder": () =>
        withLiveAgent("moves", (a) =>
          changeFolder(lastingNotice, signal, machine, a),
        ),
      // A closed agent cannot be renamed or moved: its record waits for a resume.
      "rename-agent": () =>
        withLiveAgent("renames", (a) => renameAgent(lastingNotice, machine, a)),
      "move-agent": () =>
        withLiveAgent("moves", (a) =>
          moveAgent(lastingNotice, signal, machine, a),
        ),
      "permission-mode": () =>
        withLiveAgent("switches the permission mode of", (a) =>
          switchMode(lastingNotice, signal, machine, a),
        ),
      close: (arg) => closeAgent("close", hasPrefixArg(arg)),
      "close-and-cleanup": () => closeAgent("cleanup"),
      send: () => agentPanel.send(),
      steer: () => agentPanel.steer(),
      "answer-question": () => agentPanel.answerQuestion(),
      // The writing keys act on the block editor or a note while it has the
      // focus, and else on the prompt box.
      newline: (arg) => writingText().newline(arg),
      ...agentPanel.immediateSend,
      // Opens the prompt in the editor, or cancels where a config binds a cancel key to it.
      edit: () => {
        const editor = focusedEditor();
        if (editor) void editInEditor(editor);
        else if (!agentPanel.edit()) cancel();
      },
      "generate-recommended-reply": () => agentPanel.recommendReply(),
      "side-question": () => agentPanel.toggleSide(),
      "close-side-question": () => agentPanel.closeSide(),
      "search-prompts": () => agentPanel.searchPrompts(),
      "insert-conversation": () => agentPanel.insertConversation(),
      "previous-sent-prompt": () => agentPanel.stepSentPrompts(1),
      "next-sent-prompt": () => agentPanel.stepSentPrompts(-1),
      "stage-prompt": () => agentPanel.stagePrompt(),
      "pop-staged-prompt": () => agentPanel.popStagedPrompt(),
      "take-out-queued": () => agentPanel.takeOutQueued(),
      "complete-word": () => writingText().completeWord(),
      "complete-file": () => writingText().completeFile(),
      ...(Object.fromEntries(
        COPILOT.map(({ name }) => [
          name,
          () => {
            const text = focusedEditor()?.text ?? cards.editText();
            return (text?.copilotCommands ?? agentPanel.copilot)[name]();
          },
        ]),
      ) as typeof agentPanel.copilot),
      "insert-snippet": () => void writingText().insertSnippet(),
      "new-snippet": () => writingText().newSnippet(),
      "insert-note-links": () => writingText().insertNoteLinks(),
      indent: () => writingText().shiftLines("in"),
      outdent: () => writingText().shiftLines("out"),
    };

    const {
      bindKeys,
      keyOf: commandKey,
      keysOf,
      moveSelection,
      recenter,
      select,
      selectedItem,
      showCommandKeys,
      updateSelection,
    } = registerKeys(
      view,
      {
        table: CONVERSATION,
        place: start.place,
        followsBottom: () => pinned,
        // The keys tell before the selection moves.
        onSelect: (key): void => {
          showPinCommand(key);
          cards.selected(key);
        },
        placeState: () => {
          const text = point.save();
          const note = cards.active() ? cards.point.save() : undefined;
          const prompt = agentPanel.selection();
          const inPrompt = byId("dock").contains(document.activeElement);
          return {
            ...(text ? { text } : {}),
            ...(note ? { note } : {}),
            ...(prompt ? { prompt } : {}),
            ...(inPrompt ? { focus: "prompt" as const } : {}),
          };
        },
        run: RUN,
        items: ITEMS,
        panel: byId("dock"),
        hasKeys: () => !log?.hasKeys(),
        focusPanel: () => {
          if (byId("dock").hidden || readOnly) return false;
          agentPanel.focus();
          return true;
        },
        stepPart,
        editor: ".block-editor",
        merge: ".merge-box",
        // The cursor in a note's text while the keys are in a note.
        get point() {
          return cards.active() ? cards.point : point;
        },
        notes: { editor: ".card-edit", has: () => cards.active() },
        // A search goes through the blocks and on into the prompt box, and
        // in a note through the notes.
        texts: () => {
          if (cards.active()) return [cards.point.text()];
          const box = [
            ...byId("dock").querySelectorAll<HTMLTextAreaElement>(
              "textarea.overtype-input",
            ),
          ].find((field) => field.checkVisibility());
          return box ? [point.text(), fieldText(box)] : [point.text()];
        },
        // In Clippy's box, cancel (ESC, C-g) minimizes the box once nothing
        // else is left to cancel, such as selected text or a completion
        // list, and the keys go back to the layout's window.
        ...(boxed && {
          closePanel: () => {
            minimizeClippy();
            return true;
          },
        }),
        // The Rewind, Close, and Switch dialogs: y confirms,
        // n and C-g cancel, as ESC does. The Fork dialog: C-g cancels.
        dialogKey: (name) => {
          if (!rewindDialog.open)
            return (
              envrcDialogKey(name) ||
              forkDialogKey(name) ||
              closeDialogKey(name) ||
              switchDialogKey(name)
            );
          const answer =
            name === "y"
              ? "rewind"
              : name === "n" || name === "C-g"
                ? "cancel"
                : "";
          if (answer) rewindDialog.close(answer);
          return answer !== "";
        },
        helpNote:
          "In the Rewind, Close, Switch, and note's Delete dialogs, y confirms and n cancels.",
      },
      signal,
    );
    // The keys that the frame saw last. A change of config.yaml binds them
    // again (changed).
    bindKeys(savedKeys("conversation"), savedKeys("palette"));
    keysRegistered = true;
    showCommandKeys();
    showSendHints();

    /**
     * Puts back the view's part of the last reload, once the buffer put back
     * its own: the block editor with its text, the selection, an open
     * dialog, and last the block at the top of the reading area.
     */
    async function restoreView(): Promise<void> {
      await restoredState.promise;
      const last = start.saved as ViewSaved | undefined;
      if (signal.aborted) return;
      if (
        returning &&
        memory?.session === session &&
        canShowProgress() &&
        inActiveWindow(root)
      ) {
        progressDrawer.restore(
          returning,
          agentPanel.node.querySelector("textarea.overtype-input"),
        );
      }
      // A card from a reload or the window’s memory opens once its block shows.
      const card = last ? last.card : memory?.card;
      if (card) cards.restoreEdit(card);
      if (!last) return;
      // Another session holds other blocks under the same keys.
      if (last.session !== session) return restoreDialog(root);
      const started = epoch;
      // The editor takes the focus, which scrolls to its block, so the scroll comes after.
      if (last.editor) {
        select(last.editor.key);
        openEditor();
        if (blockEditor) {
          blockEditor.text.editor.setValue(last.editor.text);
          blockEditor.text.fit();
          if (last.editor.selection)
            blockEditor.text.box.setSelectionRange(...last.editor.selection);
          if (last.editor.scroll !== undefined)
            blockEditor.text.scrollTop = last.editor.scroll;
        }
      }
      if (last.selected) select(last.selected);
      await restoreDialog(root);
      // Last, since the focus can scroll. A view that followed the bottom
      // follows it again. A render in the next frame can still change what is
      // above the block, so the block takes its place again then.
      const { top } = last;
      if (!top) return followBottom(false);
      const place = () => {
        const node = nodes.get(top.key)?.node;
        if (!node || started !== epoch || signal.aborted) return;
        const before = view.scrollTop;
        pinned = false;
        view.scrollTop += node.getBoundingClientRect().top - top.y;
        keyScrolled = view.scrollTop !== before;
      };
      place();
      requestAnimationFrame(() => requestAnimationFrame(place));
    }

    let watchingRoutine = false;
    /** The blocks of a routine's run: what woke it, on top, and its verdict, at the end. */
    function renderRun(): void {
      const link = agentMessage?.agent?.record.runner.routine;
      if (link && !watchingRoutine) {
        watchingRoutine = true;
        watchRoutinesDetail(signal);
      }
      const blocks = runBlocks(
        shownAgent().machine,
        link,
        agentMessage?.agent?.question ?? null,
        () => {
          if (!signal.aborted) renderRun();
        },
      );
      for (const [id, html] of [
        ["run-woke", blocks.woke],
        ["run-verdict", blocks.verdict],
      ] as const) {
        const block = byId(id);
        if (block.innerHTML !== html) block.innerHTML = html;
        block.hidden = !html;
      }
    }

    const changed = (change?: Change) => {
      log?.changed(change);
      if (change?.type === "routines") return renderRun();
      if (change?.type === "quota") {
        renderQuota();
        renderMissLabels();
        fitBar();
        return;
      }
      // The frame saved config.yaml's settings in the saved view before, and
      // showed its emacs-selection. The completion reads them at each use.
      if (change?.type !== "config") return;
      frame = showSavedColumn(view);
      cards.layout();
      showNarrow();
      fitBar();
      agentPanel.setHeight(change.config.conversation.promptHeight);
      scheduleFitDock();
      bindKeys(change.config.keys.conversation, change.config.keys.palette);
      showSendHints();
    };
    /**
     * Goes to the block that the address's #block= named (agent-links.ts),
     * as a click on a quote's link does, once the view restored its place.
     * A block in a gap loads with the page that starts at its line. A
     * search's match also
     * shows the block where it hides, opens its fold, and puts the point on
     * the match's first place in the block's text, in the middle of the
     * reading area (or at the block's start where the page shows the text
     * otherwise than the transcript holds it).
     */
    async function goToBlock({
      key,
      same,
      match,
    }: NonNullable<ReturnType<typeof blockOfHash>>): Promise<void> {
      const at = Number(key.split(" ")[0]);
      const started = epoch;
      const going = () => started === epoch && !signal.aborted;
      await untilLoaded();
      const gap = gaps.find((g) => (g.start ?? 0) <= at && at < g.end);
      if (gap && !entries.has(key) && !gone && going()) await loadGap(gap, at);
      // A line over 1 MB shows as one entry, which holds neither its later
      // items nor its time, until it loads in full.
      // A failed load says why in the notice.
      if (
        entries.get(`${at} 0`)?.kind === "large" &&
        going() &&
        !(await loadLine(at)) &&
        going()
      )
        return;
      if (signal.aborted) return;
      // A new page, as at a reconnect, dropped the older pages.
      if (!going())
        return echo("The conversation started over. Follow the link again");
      if (gapError && !entries.has(key))
        return echo(`Could not load the block's page: ${gapError}`);
      if (closedEntry?.transcriptDeleted)
        return echo("The transcript is deleted");
      // Another line at the same offset, as after Claude's /clear, is not the
      // quoted block (agent-links.ts).
      const entry = entries.get(key);
      if (!entry || !same(entry))
        return echo("The conversation no longer holds the quoted block");
      // A result shows in its call's block, under the call's key, once the
      // call loaded.
      // An artifact's block shows its result too, also while the call hides.
      // An entry that no block shows, as the rewind that a large line can
      // start with, gives its place to the line's block.
      const showingOf = (has: (entry: Entry) => boolean) =>
        [...nodes].filter(([, { shows }]) => shows.some(has));
      let showing = showingOf((entry) => keyOf(entry) === key);
      if (!showing.length) showing = showingOf((entry) => entry.at === at);
      const shown = (showing.find(([, { node }]) => !node.hidden) ??
        showing[0])?.[0];
      if (shown === undefined)
        return echo("The conversation no longer holds the quoted block");
      const found = nodes.get(shown);
      if (match && found) {
        const kind =
          found.block.kind === "entry"
            ? found.block.entry.kind
            : found.block.kind;
        if (kind === "call") showTools = true;
        if (kind === "thinking") showThinking = true;
        if (kind === "context") showContext = true;
        const closed = [found.node, ...found.node.querySelectorAll("details")]
          .filter((fold) => fold instanceof HTMLDetailsElement && !fold.open)
          .flatMap((fold) => folds.get(fold as HTMLDetailsElement)?.keys ?? []);
        setFolds(closed, true);
      }
      const header = runs.get(shown);
      if (header && found?.node.hidden) setFolds([runKey(header, shown)], true);
      if (match || (header && found?.node.hidden)) update();
      const node = nodes.get(shown)?.node;
      if (!node) return;
      if (!match) {
        // Blocks lay out only near the view (content-visibility in
        // conversation.css). A view that just started holds placeholders:
        // as its blocks take their height a frame later, they push the
        // block out of view, and the scroll event of the start at the
        // bottom makes the page follow the bottom again. So the block takes
        // its place again then, unless Robert moved the selection meanwhile.
        const place = () =>
          hold(() => {
            select(shown, true);
            // The block shows in the middle of the reading area, between
            // the bar and the dock (its scroll margins), as a search's
            // match does, or from its start when it is taller than that.
            const block = nodes.get(shown)?.node;
            if (!block) return;
            const style = getComputedStyle(block);
            const room =
              view.clientHeight -
              parseFloat(style.scrollMarginTop) -
              parseFloat(style.scrollMarginBottom);
            block.scrollIntoView({
              block: block.offsetHeight > room ? "start" : "center",
            });
          });
        place();
        requestAnimationFrame(() =>
          requestAnimationFrame(() => {
            if (going() && selectedItem()?.key === shown) place();
          }),
        );
        if (node.hidden)
          echo("The quoted block is hidden: t t, t T, or t c shows it");
        return;
      }
      // The point is the list's: a field that took the keys meanwhile gives them back.
      const focused = document.activeElement;
      if (focused instanceof HTMLElement && root.contains(focused))
        focused.blur();
      const toMatch = () => {
        hold(() => select(shown, false), false);
        if (!point.toMatch(match)) hold(() => select(shown, true));
      };
      toMatch();
      // Blocks lay out only near the view (content-visibility in
      // conversation.css), so those around the match take their height a
      // frame later, and the match can move. It takes its place again then,
      // unless Robert moved the point meanwhile.
      const placed = document.getSelection();
      const { focusNode, focusOffset } = placed ?? {};
      requestAnimationFrame(() =>
        requestAnimationFrame(() => {
          const now = document.getSelection();
          if (
            going() &&
            now?.focusNode === focusNode &&
            now?.focusOffset === focusOffset &&
            now?.isCollapsed &&
            selectedItem()?.key === shown
          )
            toMatch();
        }),
      );
    }

    const shows = {
      root,
      hash: start.address.hash,
      render,
      changed,
      notes: () => cards.render(),
      logShows: () => log?.snapshot() !== undefined,
    };
    views.add(shows);
    signal.addEventListener("abort", () => views.delete(shows));
    if (subagentId === null)
      log = logPart(page, root, signal, {
        machine,
        agent: pane,
        saved: (start.saved as ViewSaved | undefined)?.log,
      });
    // A view that comes after the first page, as a split's new window does,
    // starts at its place as the first page does.
    render(transcript === undefined ? undefined : "page");
    const restored = restoreView();
    if (linked) {
      if (
        start.from?.endsWith("#progress") &&
        bufferOf(start.from) === bufferOf(start.address.pathname)
      )
        jumpBack = () => window.history.back();
      void restored.then(() => goToBlock(linked));
    }
    return {
      snapshot,
      restored,
      noteFile: () => tiedNotes?.current()?.defaultFile ?? null,
    };
  }
}
