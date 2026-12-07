// The frame: the one document of a browser tab (BRIEF.org, "Frame and buffers").
// It splits into windows, each of which shows a buffer, and goes from
// buffer to buffer without loading a document. Its buffers are the
// overview, the Recently closed page, and the conversations.
//
// The windows follow the tab's layout (layout.ts), which sessionStorage
// keeps, so a reload brings them back. Each window is an element
// .window[data-window=<ID>], placed in its box of the layout, and the
// active one, which takes the keys, has the class "active".
//
// The tab holds each buffer once, by its name: the path of its address
// (buffers.ts, bufferOf). A buffer opens when the first window shows it,
// and each window that shows it builds a view of it, which keeps its own
// selection and scroll, as an Emacs window keeps its point. The buffer ends
// with its last view, and the tab keeps its place (BRIEF.org, "Frame and
// buffers").
//
// Each window keeps its previous and next buffers, and the tab keeps the
// recent order of its buffers and the place of each buffer that no window
// shows (buffers.ts), in sessionStorage too. Back and Forward step through
// the active window's buffers (see popstate), as C-x ← and C-x → do. A
// window also keeps the state of a buffer whose state each window keeps for
// itself, such as the overview's filters, and its place while the window
// shows another buffer (remember, Window.memory).
//
// Clippy's box (clippy.ts) is a window of its own, with the ID "clippy",
// that floats over the layout and is no part of it. It shows Clippy's
// conversation. While it has the keys, the layout's active window stays
// the one that the address bar, the title, Back, and Forward name, and the
// window commands act on the layout (CLIPPY.org, "The box").
//
// The frame owns what a tab has once: the theme, the title, the address
// bar and the history, the reload snapshot, and the stream of the store,
// /api/events, which also names new code. The title and the address bar
// name the active window's buffer. It keeps the tab's copy of the store
// (store.ts), and tells every buffer of each change. keyboard.ts owns the
// keys, the echo area, the help, and the palette.
//
// The contract of a page module. A page module exports one Open function,
// and frame.ts names it in OPENS. Open gets the address of the first window
// that shows the buffer, whose query holds the buffer's arguments; an
// AbortSignal, which aborts when the buffer's last view goes; and the
// buffer's part of the reload snapshot, or undefined. It returns the
// buffer, which holds the buffer's state and does no DOM work. The buffer's
// view() gets the view's root, an empty element with the class "buffer"
// inside the window, which scrolls; a signal, which aborts when the window
// leaves the buffer; and where the view starts (ViewStart). It builds the
// view in the root, and renders it from the buffer's state. A page module
//
// - finds its elements through the root, never through the document, since
//   two views hold the same IDs, and binds the ID references of its markup
//   to its own elements with html.ts's bindReferences,
// - adds each listener with { signal }, and ends its timers, fetches,
//   streams, observers, and editors when the signal aborts,
// - keeps no state at module level and does nothing when its module loads,
// - sets no class or variable on <html> or <body>, only on its root,
// - registers each view's keys with registerKeys(root, page, signal), with
//   the view's place, and gives a part that it saves with saveOnReload the
//   signal too,
// - passes its signal to echo, openPalette, and openActions, which drop a
//   late write or list, and clear or close it when the signal aborts,
// - goes to another address with go(root), never through location, and
//   names a change of its own arguments, such as a filter, with
//   setAddress(root), and a buffer whose state each window keeps for itself,
//   as the overview's filters, keeps it with remember(root),
// - reads the store and config.yaml's settings from the frame: the store
//   from store.ts, the settings through start.ts's saved view, and each
//   change through its buffer's `changed`.
//
// A page module imports go, setAddress, and remember from this file, so it
// runs only in the frame's document.

import type { Change } from "../server/state.ts";
import { RESTORED_KEY, type TabMarks } from "../shared/app.ts";
import { errorMessage } from "../shared/errors.ts";
import type { HealthIssue } from "../shared/status.ts";
import {
  agentAddress,
  agentName,
  logHref,
  logOfLink,
  noteHref,
  noteOfLink,
} from "./agent-links.ts";
import { appBridge } from "./app-bridge.ts";
import { openBufferMenu } from "./buffer-menu.ts";
import {
  addressIn,
  type BufferKind,
  bufferKind,
  bufferOf,
  closedBuffers,
  forgetBuffer,
  killBuffer,
  NO_BUFFERS,
  nextBuffer,
  type Place,
  previousBuffer,
  readTabBuffers,
  rememberPlace,
  replaceBuffer,
  showBuffer,
  type TabBuffers,
  tabMarks,
  touchBuffer,
} from "./buffers.ts";
import { BOX, clippyCommand, startClippy, syncClippy } from "./clippy.ts";
import { openClosed } from "./closed.ts";
import { openConversation } from "./conversation.ts";
import { familiesChanged } from "./family.ts";
import {
  echo,
  focusPanelOf,
  inPanelOf,
  placeEcho,
  placeOf,
  resetPendingKeys,
  runPageCommand,
  runRenameTab,
  setWindowCommand,
  showTitle,
} from "./keyboard.ts";
import type { WindowCommand } from "./keys.ts";
import {
  balanceWindows,
  boxes,
  configuration,
  deleteOtherWindows,
  deleteWindow,
  dividers,
  type Layout,
  oneWindow,
  otherWindow,
  parseLayout,
  readLayout,
  replaceWindow,
  resize,
  splitBefore,
  splitWindow,
  type Window,
  windmove,
  windows,
} from "./layout.ts";
import { openLog } from "./log.ts";
import { openOverview } from "./main.ts";
import { openGlobalMcpDialog } from "./mcp-dialog.ts";
import { captureNote, findNote, noteAddress } from "./note-commands.ts";
import { openNotes } from "./notes.ts";
import { installPageLogCapture } from "./page-logs.ts";
import { openPinList } from "./pin-list.ts";
import { openQuota } from "./quota.ts";
import { restored, savedPart, saveOnReload, saveSnapshot } from "./reload.ts";
import { openRoutines } from "./routines.ts";
import { askStartRoutine } from "./routines-forms.ts";
import { openRoutinesLog } from "./routines-log.ts";
import { openRoutine } from "./routines-open.ts";
import { openSearch } from "./search.ts";
import {
  refuseFrame,
  savedKeyHints,
  savedWindmovePrompts,
  showKeyHints,
  showTheme,
} from "./start.ts";
import { openStats } from "./stats.ts";
import { openStatus } from "./status.ts";
import { openStatusLog } from "./status-log.ts";
import { apply, setStatusIssues, store } from "./store.ts";
import { openStream, pageId } from "./stream.ts";

/** What a buffer tells the frame (see the contract above). */
export interface BufferHandle {
  /**
   * The tab's title while the active window shows the buffer, unless
   * rename-tab named the tab. The frame reads it when the window becomes
   * active.
   */
  title(): string;
  /** Builds a view of the buffer in a window's root, until `signal` aborts. */
  view(root: HTMLElement, signal: AbortSignal, start: ViewStart): ViewHandle;
  /** The buffer's live object, which ama live eval page/<id> hands to a module. */
  live(): unknown;
  /** The buffer's part of the reload snapshot, which Open gets after the reload as `saved`. */
  snapshot(): unknown;
  /**
   * Hears of each change of the store, after the frame applied it, or
   * without one when the stream went up or down (store.down).
   */
  changed?(change?: Change): void;
  /** Hears that a window that shows the buffer became the active one. */
  activated?(): void;
}

/** Where a view starts. */
export interface ViewStart {
  /** The window's address, whose hash holds the view's argument, such as the overview's #workspace=. */
  address: URL;
  /** The place that the view starts at (placeFor), which it passes to registerKeys. */
  place: Place | undefined;
  /** The view's part of the reload snapshot, or undefined. */
  saved: unknown;
  /** What the view last remembered in this window (remember), or undefined. */
  memory: unknown;
  /**
   * The address of the buffer that the window showed before, when the window
   * went from there to this buffer, as by q, C-x ←, Back, or the buffer menu,
   * but not when a kill took that buffer away.
   */
  from: string | undefined;
}

/** What a view tells the frame. keyboard.ts's placeOf reads its place. */
export interface ViewHandle {
  /** The view's part of the reload snapshot, which the view after the reload gets as `saved`. */
  snapshot(): unknown;
  /** Settles once the view restored its part of the snapshot. */
  restored: Promise<unknown>;
  /** On a conversation page, the file of its next note (D7), which a capture offers first. */
  noteFile?(): string | null;
}

/** Opens the buffer of `address` until `signal` aborts (see the contract above). */
export type Open = (
  address: URL,
  signal: AbortSignal,
  saved: unknown,
) => BufferHandle;

/** The page module of each kind of buffer. */
const OPENS: Record<BufferKind, Open> = {
  overview: openOverview,
  "recently-closed": openClosed,
  stats: openStats,
  quota: openQuota,
  routines: openRoutines,
  "routines-log": openRoutinesLog,
  routine: openRoutine,
  search: openSearch,
  notes: openNotes,
  status: openStatus,
  "status-log": openStatusLog,
  agent: openConversation,
  subagent: openConversation,
  "closed-agent": openConversation,
  log: openLog,
};

/** The page module of an address, or undefined for an address that is no buffer. */
function openerOf(url: URL): Open | undefined {
  if (url.origin !== location.origin) return undefined;
  const kind = bufferKind(url.pathname);
  return kind && OPENS[kind];
}

/** The keys of the tab's layout, its active window, and its buffers (buffers.ts) in sessionStorage. */
const LAYOUT = "ama-layout";
const ACTIVE = "ama-active-window";
const BUFFERS = "ama-buffers";
/** The key of winner's past configurations in sessionStorage. */
const WINNER = "ama-winner";
/** How many past configurations winner keeps. */
const WINNER_SIZE = 50;
/** The smallest width or height, in pixels, that a divider's drag leaves a window. */
const MIN_SIZE = 120;

/** The element that the windows fill (frame.html). */
const frame = document.querySelector(".windows") as HTMLElement;
/** The tab's windows. */
let layout: Layout;
/** The ID of the layout's active window, which takes the keys unless the box has them. */
let active: string;
/** Whether Clippy's box has the keys, in place of the layout's active window. */
let boxActive = false;
/** The window that takes the keys: the box or the layout's active window. */
const keysWindow = () => (boxActive ? BOX : active);
/** The count of the browser's history entry that shows, which each show in the active window adds (see popstate). */
let entry = 0;
/** The open buffers by name (bufferOf), each with the controller whose abort ends it. */
const opened = new Map<
  string,
  { buffer: BufferHandle; end: AbortController }
>();
/**
 * The view that each window shows, by the window's ID: its buffer's name,
 * its root, its handle, and the controller whose abort ends it. The views
 * of a buffer are those with its name.
 */
const shown = new Map<
  string,
  {
    name: string;
    root: HTMLElement;
    view: ViewHandle;
    unmount: AbortController;
  }
>();
/** The tab's recent order of buffers and the places of those that no window shows. */
let tab: TabBuffers = NO_BUFFERS;

// Winner, as Emacs's winner-mode: the tab keeps the window configurations
// that it went through, and winner-undo goes back to them (BRIEF.org,
// "Frame and buffers"). A configuration is the layout with its active
// window, and layout.ts's `configuration` says when two are the same.
interface Configuration {
  layout: Layout;
  active: string;
}
/**
 * The configurations that the tab left, the oldest first, each as it was
 * when the tab left it, which sessionStorage keeps too.
 */
let past: Configuration[] = [];
/** The tab's configuration at the last layout save (record). */
let current: Configuration | undefined;
/**
 * While winner-undo steps back: the configurations as they were at its
 * first step, with the one that the tab showed then last; how many steps
 * back it went; the configurations that it showed, which it skips; and the
 * configuration that it showed last, while the tab still shows it.
 */
let undoing:
  | { ring: Configuration[]; at: number; seen: string[]; shows: string }
  | undefined;
/** Whether a divider's drag goes on, which records its layout only at its end. */
let dragging = false;

/** An address as the layout keeps it: the path, the query, and the hash. */
const addressOf = (url: URL) => url.pathname + url.search + url.hash;
const percent = (fraction: number) => `${fraction * 100}%`;

/** The window's element, which the frame makes when the window is new. */
function windowElement(id: string): HTMLElement {
  const found = frame.querySelector<HTMLElement>(
    `:scope > .window[data-window="${id}"]`,
  );
  if (found) return found;
  const element = document.createElement("div");
  element.className = "window";
  element.dataset.window = id;
  frame.append(element);
  return element;
}

/**
 * The ID of the window that holds `element`, such as a buffer's root, or
 * undefined for a buffer that went. A window that closed left the document,
 * and a new window can take its ID. The box is a window outside the frame's
 * element (clippy.ts).
 */
const windowOf = (element: Element): string | undefined =>
  element.isConnected
    ? element.closest<HTMLElement>(".window[data-window]")?.dataset.window
    : undefined;

const activeWindow = () =>
  windows(layout).find((window) => window.id === active);

/**
 * The window where a link in `element` shows its page: the element's own,
 * or the layout's last active window for a link in Clippy's box, which
 * opens beside the box (CLIPPY.org, "Links to the app's pages").
 */
const linkWindow = (element: Element): string => {
  const own = windowOf(element);
  return own && own !== BOX ? own : active;
};

/**
 * Shows the page of the agent that an agent link names (agent-links.ts),
 * where a link in `element` shows its page, or with `otherWindow` in the
 * other window of that one, as displayOtherWindow does, once the server said
 * where the agent is now. With `focus`, the other window becomes active. The
 * echo area says why when it found none.
 */
export async function followAgent(
  element: Element,
  name: string,
  otherWindow = false,
  focus = false,
): Promise<void> {
  try {
    showFrom(element, await agentAddress(name), otherWindow, focus);
  } catch (err) {
    echo(`Cannot open ${name}: ${errorMessage(err)}`);
  }
}

/**
 * Follows an agent link (followAgent), a note link (notes page), or a log
 * link (standalone /status/log/... buffer), as a click on the link does, or
 * in the other window.
 */
export function followLink(
  element: Element,
  link: string,
  otherWindow = false,
  focus = false,
): void {
  const log = logOfLink(link);
  if (log !== null) {
    showFrom(element, logHref(log), otherWindow, focus);
    return;
  }
  const note = noteOfLink(link);
  const agent = agentName(link);
  if (note !== null) showFrom(element, noteHref(note), otherWindow, focus);
  else if (agent !== null) void followAgent(element, agent, otherWindow, focus);
}

/**
 * Updates the tab's copy of active ambient health issues and notifies every
 * open buffer (so e.g. an Ack on /status clears the overview badge in another
 * window right away).
 */
export function updateStatusIssues(issues: HealthIssue[]): void {
  const unchanged =
    store.statusIssues.length === issues.length &&
    JSON.stringify(store.statusIssues) === JSON.stringify(issues);
  setStatusIssues(issues);
  if (unchanged) return;
  for (const { buffer } of opened.values()) buffer.changed?.();
}

/** Shows `url` in `target`, making `target` the active window when `focus` is true. */
function showInWindow(target: string, url: string, focus: boolean): void {
  if (focus) {
    // As C-x 4 b (switchToBufferOtherWindow): the other window becomes
    // active before show() so history gets its entry and the newly mounted
    // view knows it is in the active window.
    if (!boxActive) leave();
    boxActive = false;
    active = target;
    const focused = document.activeElement;
    const from = focused instanceof HTMLElement && windowOf(focused);
    if (from && from !== target) focused.blur();
    show(target, url);
    activate(target);
  } else {
    show(target, url);
  }
}

/** Shows the page `address` where a link in `element` shows its page, or in the other window (followAgent). */
function showFrom(
  element: Element,
  address: string,
  otherWindow: boolean,
  focus: boolean,
): void {
  const own = linkWindow(element);
  const target = otherWindow ? otherWindowOf(own) : own;
  const url = addressOf(new URL(address, location.href));
  showInWindow(target, url, otherWindow && focus);
}

/** The buffer that the window `id` shows. */
const bufferIn = (id: string) => opened.get(shown.get(id)?.name ?? "")?.buffer;

/** Whether a window shows a view of the buffer `name`. */
const viewed = (name: string) =>
  [...shown.values()].some((view) => view.name === name);

/** Ends the buffer `name` when no window shows it. */
function closeUnviewed(name: string): void {
  if (viewed(name)) return;
  opened.get(name)?.end.abort();
  opened.delete(name);
}

/**
 * Ends the view of the window `id`. Its buffer ends with its last view, and
 * the window keeps the view's place when it remembers the buffer's state,
 * or else the tab keeps the buffer's place. Unless `keep`: the window goes
 * on to a view of the same buffer.
 */
function unmount(id: string, keep = false): void {
  const old = shown.get(id);
  if (!old) return;
  shown.delete(id);
  const place = placeOf(old.root);
  old.unmount.abort();
  // The tab keeps no place of the box's buffer, which no list names.
  if (place && id !== BOX) {
    if (windowById(id)?.memory?.[old.name]) keepPlace(id, old.name, place);
    else if (!viewed(old.name)) tab = rememberPlace(tab, old.name, place);
  }
  if (!keep) closeUnviewed(old.name);
}

/**
 * Sets the place in the memory of the window `id` of the buffer `name`, or
 * with undefined takes it out. The memory holds a place only while the
 * window shows another buffer, so a split's copy starts at its window's
 * live place.
 */
function keepPlace(id: string, name: string, place: Place | undefined): void {
  layout = replaceWindow(layout, id, (window) => {
    const { place: _, ...kept } = window.memory?.[name] ?? {};
    return {
      ...window,
      memory: { ...window.memory, [name]: place ? { ...kept, place } : kept },
    };
  });
}

/**
 * Where the buffer of `address` starts in the window `id`: where another
 * window shows it, the active one first, which a split's copy comes from,
 * or else where it was when the last window left it.
 */
function placeFor(id: string, address: string): Place | undefined {
  const name = bufferOf(address);
  const others = [...shown].filter(([at, s]) => at !== id && s.name === name);
  const other = others.find(([at]) => at === active) ?? others[0];
  return other ? placeOf(other[1].root) : tab.places[name];
}

/**
 * The parts of the reload snapshot: each buffer's by its name, and each
 * view's and each window's place by the window's ID.
 */
interface Saved {
  buffers: Record<string, unknown>;
  windows: Record<string, unknown>;
  places: Record<string, Place>;
}

/** No part of a reload snapshot. */
const NOTHING_SAVED: Saved = { buffers: {}, windows: {}, places: {} };
/** The reload snapshot's parts, for the box's first view after the reload, which starts once the store lists Clippy. */
let boxSaved = NOTHING_SAVED;

/**
 * Makes the windows follow the layout: a window that went ends its view,
 * each window takes its box, a window without a view builds one of the
 * buffer of its address, which opens when no other window shows it, with
 * their parts of `saved` and the address that each came `from`, and the
 * dividers take their places. Then the title and the address bar follow the
 * active window, and the layout goes into sessionStorage.
 */
function render(
  saved: Saved = NOTHING_SAVED,
  from: Record<string, string> = {},
): void {
  const all = windows(layout);
  for (const element of frame.querySelectorAll<HTMLElement>(
    ":scope > .window",
  )) {
    const id = element.dataset.window ?? "";
    if (all.some((window) => window.id === id)) continue;
    unmount(id);
    element.remove();
  }
  for (const box of boxes(layout)) {
    const { style, classList } = windowElement(box.id);
    // Variables, so that a narrow screen can show the active window alone
    // (style.css).
    style.setProperty("--left", percent(box.x));
    style.setProperty("--top", percent(box.y));
    style.setProperty("--width", percent(box.width));
    style.setProperty("--height", percent(box.height));
    classList.toggle("active", box.id === active && !boxActive);
  }
  document
    .querySelector(`.window[data-window="${BOX}"]`)
    ?.classList.toggle("active", boxActive);
  // A view starts once its window has its size.
  for (const { id, address } of all) {
    if (shown.has(id)) continue;
    tab = touchBuffer(tab, bufferOf(address));
    mount(id, windowElement(id), address, saved, from[id]);
  }
  renderDividers();

  showTitle(bufferIn(active)?.title());
  placeEcho();
  saveLayout();
  sendMarks();
}

/**
 * Builds a view of the buffer of `address` for the window `id`, in a new
 * root inside `holder`, which it replaces the holder's children with. The
 * buffer opens when no other window shows it, with its part of `saved`,
 * and the view starts where `placeFor` says, or at its part of `saved`.
 */
function mount(
  id: string,
  holder: HTMLElement,
  address: string,
  saved: Saved,
  from?: string,
): void {
  const url = new URL(address, location.href);
  const root = document.createElement("div");
  root.className = "buffer";
  holder.replaceChildren(root);
  const name = bufferOf(address);
  const memory = windowById(id)?.memory?.[name];
  const place = saved.places[id] ?? memory?.place ?? placeFor(id, address);
  if (memory?.place) keepPlace(id, name, undefined);
  let open = opened.get(name);
  if (!open) {
    const end = new AbortController();
    // The layout names only buffers (see the start below), and so does the box.
    const buffer = (openerOf(url) ?? OPENS.overview)(
      url,
      end.signal,
      saved.buffers[name],
    );
    open = { buffer, end };
    opened.set(name, open);
  }
  const unmountView = new AbortController();
  const view = open.buffer.view(root, unmountView.signal, {
    address: url,
    place,
    saved: saved.windows[id],
    memory: memory?.state,
    from,
  });
  // A view that went to another address while it started left its window
  // to the buffer of that address.
  if (root.isConnected)
    shown.set(id, { name, root, view, unmount: unmountView });
  else {
    unmountView.abort();
    closeUnviewed(name);
  }
}

/**
 * Shows the buffer of `address` in the box, in `holder`, or with null ends
 * the box's view (clippy.ts). The first view after a reload starts at its
 * part of the reload snapshot.
 */
function showInBox(holder: HTMLElement, address: string | null): void {
  if (address === null || shown.get(BOX)?.root.parentElement !== holder)
    unmount(BOX);
  else if (bufferOf(address) !== shown.get(BOX)?.name) unmount(BOX);
  if (address === null) {
    if (boxActive) activate(active);
    return;
  }
  if (shown.has(BOX)) return;
  mount(BOX, holder, address, boxSaved);
  boxSaved = NOTHING_SAVED;
}

/**
 * The active window remembers where its focus is, by `focused`, the element
 * that has it: in its page's prompt box or in its list (enter).
 */
function leave(focused: EventTarget | null = document.activeElement): void {
  const root = shown.get(active)?.root;
  const focus = root && inPanelOf(root, focused) ? "prompt" : "list";
  layout = replaceWindow(layout, active, (window) => ({ ...window, focus }));
}

/**
 * Makes the window `id` the active one, after the old one remembered its
 * focus, `focused` (leave). The focus leaves another window, so the keys
 * start in the new window's list.
 */
function activate(
  id: string,
  focused: EventTarget | null = document.activeElement,
): void {
  if (id !== keysWindow()) resetPendingKeys();
  // The layout's window remembers its focus when the keys leave it, also
  // for the box.
  if (id !== keysWindow() && !boxActive) leave(focused);
  boxActive = id === BOX;
  if (!boxActive) active = id;
  const focus = document.activeElement;
  const from = focus instanceof HTMLElement && windowOf(focus);
  if (from && from !== id) focus.blur();
  render();
  bufferIn(id)?.activated?.();
}

/**
 * Makes the window `id` the active one by a key, as C-x o, a windmove, and
 * C-x 0 do. It takes the focus that it remembers, or else `entry`: in its
 * page's prompt box, or in its list. A click or a TAB activates without
 * this, so the focus stays where it went.
 */
function enter(id: string, entry?: Window["focus"]): void {
  const left = id !== keysWindow();
  activate(id);
  const root = shown.get(id)?.root;
  if (left && root && (windowById(id)?.focus ?? entry) === "prompt")
    focusPanelOf(root);
}

/** The message of a windmove at the frame's edge. */
const NO_WINDOW = {
  left: "No window on the left",
  right: "No window on the right",
  up: "No window above",
  down: "No window below",
} as const;

/** The last marks sent to the Ama app, so unchanged counts send nothing. */
let lastMarks: TabMarks | undefined;

/** Sends the tab's unread, blocked, and working agent counts to the Ama app when they change. */
function sendMarks(): void {
  const bridge = appBridge();
  if (!bridge || !store.loaded) return;
  const next = tabMarks(
    windows(layout).map((window) => window.address),
    store.targets,
  );
  if (
    lastMarks &&
    lastMarks.unread === next.unread &&
    lastMarks.blocked === next.blocked &&
    lastMarks.working === next.working
  )
    return;
  lastMarks = next;
  void bridge.call("marks", next).catch(() => {
    if (lastMarks === next) lastMarks = undefined;
  });
}

/**
 * Keeps the configuration that the tab left in winner's past, when the
 * layout's configuration changed since the last save.
 */
function record(): void {
  if (dragging) return;
  const now = { layout, active };
  if (current && configuration(current.layout) !== configuration(layout)) {
    past = [...past, current].slice(-WINNER_SIZE);
    try {
      sessionStorage.setItem(WINNER, JSON.stringify(past));
    } catch {
      // Storage is unavailable: winner keeps the past until a reload.
    }
  }
  current = now;
}

/** Puts the active window's address into the address bar, and the layout and the buffers into sessionStorage. */
function saveLayout(): void {
  record();
  const address = activeWindow()?.address;
  if (address && address !== addressOf(new URL(location.href)))
    history.replaceState(history.state, "", address);
  try {
    sessionStorage.setItem(LAYOUT, JSON.stringify(layout));
    sessionStorage.setItem(ACTIVE, active);
    sessionStorage.setItem(BUFFERS, JSON.stringify(tab));
  } catch {
    // Storage is unavailable: a reload starts with one window.
  }
  void appBridge()
    ?.call("saved", {})
    .catch(() => {});
}

/** One element per divider of the layout, in its order, so a drag keeps its element. */
function renderDividers(): void {
  const all = dividers(layout);
  const elements = [
    ...frame.querySelectorAll<HTMLElement>(":scope > .window-divider"),
  ];
  for (const extra of elements.splice(all.length)) extra.remove();
  all.forEach(({ split, box, at }, i) => {
    let element = elements[i];
    if (!element) {
      element = document.createElement("div");
      frame.append(element);
    }
    element.className = `window-divider ${split}`;
    element.dataset.index = String(i);
    element.style.cssText =
      split === "row"
        ? `left: ${percent(at)}; top: ${percent(box.y)}; height: ${percent(box.height)}`
        : `top: ${percent(at)}; left: ${percent(box.x)}; width: ${percent(box.width)}`;
  });
}

/** The window `id` of the layout. */
const windowById = (id: string) =>
  windows(layout).find((window) => window.id === id);

/** Puts the changed windows into the layout (setLayout). */
function setWindows(changed: readonly Window[], killed = false): void {
  let next = layout;
  for (const window of changed)
    next = replaceWindow(next, window.id, () => window);
  setLayout(next, killed);
}

/**
 * Makes `next` the layout. Each window whose address changed mounts the
 * buffer of its new address, whose view hears the address that the window
 * came from, unless `killed`: a kill took that buffer away.
 */
function setLayout(next: Layout, killed = false): void {
  const before = new Map(windows(layout).map((w) => [w.id, w.address]));
  layout = next;
  const from: Record<string, string> = {};
  for (const window of windows(next)) {
    const old = before.get(window.id);
    if (old === undefined || old === window.address) continue;
    // A window that shows another page forgets where its focus was.
    layout = replaceWindow(layout, window.id, (w) => ({
      ...w,
      focus: undefined,
    }));
    // A new hash is the view's argument (ViewStart), such as a conversation's
    // #block=, so the buffer stays, with its loaded pages and its folds.
    const unhashed = (address: string) => address.split("#")[0];
    unmount(window.id, unhashed(old) === unhashed(window.address));
    if (!killed) from[window.id] = old;
  }
  render(undefined, from);
}

/**
 * Shows the buffer of `address` in the window `id`, which keeps the buffer
 * that it showed as its previous one. In the active window, the browser's
 * history gets an entry for another buffer, so that Back steps back (see
 * popstate). The same buffer with other arguments takes the current entry,
 * unless the show `followed` a link: then it gets an entry with the count
 * of the one that shows, so that Back comes back to the link and steps no
 * buffer.
 */
function show(id: string, address: string, followed = false): void {
  // A link or a command in the box shows its buffer in the layout.
  if (id === BOX) id = active;
  const window = windowById(id);
  if (!window) return;
  if (id === active) resetPendingKeys();
  const other = bufferOf(address) !== bufferOf(window.address);
  if (id === active && (other || followed)) {
    if (other) entry += 1;
    history.pushState({ entry }, "", address);
  }
  setWindows([showBuffer(window, address)]);
}

/**
 * Shows the buffer of `address` in the window of `root`, a buffer's root,
 * after the buffer that it shows now. An address that is no buffer, such as
 * the server's 404 page, loads as a document of its own. A root whose window
 * closed goes nowhere. With `followed`, the address is a link that the
 * buffer followed, which gets a history entry also in the same buffer (show):
 * the notes page follows a note's link so (ORG-NOTES.org, D20).
 */
export function go(root: HTMLElement, address: string, followed = false): void {
  const id = windowOf(root);
  if (!id) return;
  const url = new URL(address, location.href);
  if (!openerOf(url)) location.assign(url);
  else show(id, addressOf(url), followed);
}

/**
 * Replaces the buffer in the window of `root` with `address` in place,
 * without pushing onto the window's back list, clearing its forward list,
 * or adding a browser history entry. Used when a conversation opens on an
 * agent that has moved (closed, resumed, or on another machine).
 */
export function replaceIn(root: HTMLElement, address: string): void {
  const id = windowOf(root);
  if (!id) return;
  const current = windowById(id);
  if (!current) return;
  const oldBuffer = bufferOf(current.address);
  const url = new URL(address, location.href);
  if (!openerOf(url)) return;
  setWindows([replaceBuffer(current, addressOf(url))], true);
  if (!viewed(oldBuffer)) {
    tab = forgetBuffer(tab, oldBuffer);
    saveLayout();
  }
}

/**
 * Kills the buffer of `address`, as kill-buffer does: each window that
 * shows it shows its previous buffer, or else the buffer of `fallback`, and
 * the tab forgets the buffer. A buffer calls it when it has nothing left to
 * show, such as a conversation whose agent closed.
 */
export function killBufferOf(address: string, fallback = "/"): void {
  const name = bufferOf(address);
  setWindows(killBuffer(windows(layout), name, fallback), true);
  tab = forgetBuffer(tab, name);
  saveLayout();
}

/**
 * Takes the buffer of an agent that closed out of the windows' lists. A
 * window that shows it leaves it as its conversation says (killBufferOf),
 * and the tab forgets the buffer here only when no window shows it.
 */
function dropClosed(address: string): void {
  const name = bufferOf(address);
  const others = windows(layout).filter((w) => bufferOf(w.address) !== name);
  const showing = others.length < windows(layout).length;
  // Only the windows whose lists held it change, so the close of another
  // agent leaves the layout as it is, and a drag goes on.
  const changed = killBuffer(others, name).filter(
    (window, i) =>
      window.back.length !== others[i]?.back.length ||
      window.forward.length !== others[i]?.forward.length,
  );
  if (changed.length) setWindows(changed);
  if (!showing) tab = forgetBuffer(tab, name);
  saveLayout();
}

/**
 * Opens the buffer of `address` again, with a view in each window that
 * shows it, at the buffer's place, as a hidden agent's page does when the
 * store lists its agent again.
 */
export function remount(address: string): void {
  const name = bufferOf(address);
  for (const [at, view] of shown) if (view.name === name) unmount(at);
  render();
}

/**
 * Names the new arguments of the buffer of `root`, such as its filters, in
 * its window's address, and in the address bar while its window is active,
 * without a new mount. A relative address goes from the buffer's own.
 */
export function setAddress(root: HTMLElement, address: string): void {
  const id = windowOf(root);
  const window = windows(layout).find((w) => w.id === id);
  if (!id || !window) return;
  const url = new URL(address, new URL(window.address, location.href));
  if (addressOf(url) === window.address) return;
  layout = replaceWindow(layout, id, (w) => ({
    ...w,
    address: addressOf(url),
  }));
  // Not render: a buffer may call it while it mounts, inside render.
  saveLayout();
}

/**
 * Keeps `state` of the buffer of `root` in its window's memory, such as the
 * overview's filters, which the window's next view of the buffer starts
 * from (ViewStart.memory), also after a reload. So each window keeps its own
 * state of the buffer, and a split's copy starts with a copy of it.
 */
export function remember(root: HTMLElement, state: unknown): void {
  const id = windowOf(root);
  const window = id && windowById(id);
  if (!id || !window) return;
  const name = bufferOf(window.address);
  const kept = window.memory?.[name];
  if (kept && JSON.stringify(kept.state) === JSON.stringify(state)) return;
  layout = replaceWindow(layout, id, (w) => ({
    ...w,
    memory: { ...w.memory, [name]: { ...kept, state } },
  }));
  // Not render: a buffer may call it while it mounts, inside render.
  saveLayout();
}

/**
 * The tab's view, as the view block before each of Clippy's prompts names
 * it (CLIPPY.org, "The view block"): the tab's ID, the time, the layout as
 * a tree, the layout's active window, and for each window its address, the
 * kind of its page, the agent that it shows, and the agent that its list
 * selected, by the names of the view module, such as storm:quiet-otter-k7m2x.
 */
export function tabView(): object {
  const tree = (node: Layout): object =>
    "split" in node
      ? {
          [node.split]: node.children.map((child) => ({
            share: Math.round(child.share * 100) / 100,
            ...tree(child.node),
          })),
        }
      : { window: node.id };
  const label = (target: string) =>
    store.targets.get(target)?.info.label ?? target;
  const describe = ({ id, address }: Window) => {
    const { pathname } = new URL(address, location.href);
    const page = bufferKind(pathname);
    const [, , machine = "", agent = "", , subagent] = pathname
      .split("/")
      .map(decodeURIComponent);
    // The overview's agent rows are "agent <target ID>/<agent ID>".
    const root = shown.get(id)?.root;
    const key = (root && placeOf(root)?.selected) ?? "";
    const row = /^agent ([^/]+)\/(.+)$/.exec(key);
    return {
      address,
      page,
      ...((page === "agent" || page === "subagent") && {
        agent: `${machine}:${agent}`,
      }),
      ...(page === "subagent" && { subagent }),
      ...(row && { selected: `${label(row[1] ?? "")}:${row[2]}` }),
    };
  };
  return {
    tab: pageId,
    at: new Date().toISOString(),
    layout: tree(layout),
    active,
    windows: Object.fromEntries(
      windows(layout).map((window) => [window.id, describe(window)]),
    ),
  };
}

/** Whether the buffer whose root is `root` shows in the active window, which takes the keys. */
export const inActiveWindow = (root: HTMLElement): boolean =>
  windowOf(root) === keysWindow();

// The window commands (keys.ts, WINDOWS).
/**
 * The window in which C-x 4 b and C-o show a buffer: the next one after the
 * window `id` in the order of C-x o, or a new one beside it.
 */
function otherWindowOf(id: string): string {
  if (windows(layout).length === 1) layout = splitWindow(layout, id, "row");
  return otherWindow(layout, id);
}

/**
 * Shows the buffer of `address` in the other window of the window of
 * `root`, a buffer's root. By default `root`'s window stays active, as
 * ibuffer's C-o does; with `focus`, the other window becomes active.
 */
export function displayOtherWindow(
  root: HTMLElement,
  address: string,
  focus = false,
): void {
  const own = windowOf(root);
  const id = own === BOX ? active : own;
  if (id) {
    showInWindow(
      otherWindowOf(id),
      addressOf(new URL(address, location.href)),
      focus,
    );
  }
}

/** The address that the other window of `root`'s window shows, the one after it in the order of C-x o, or null in the only window. */
export function addressBeside(root: HTMLElement): string | null {
  const own = windowOf(root);
  const id = own === BOX ? active : own;
  if (!id || windows(layout).length === 1) return null;
  return windowById(otherWindow(layout, id))?.address ?? null;
}

/**
 * Shows `address` beside the window of `root`, as C-x g shows a
 * conversation's log (log.ts): in the window before root's that shows its
 * buffer already, or else in a new window on the left of root's, which
 * takes 40% of its width. That window becomes the active one.
 */
export function showBeside(root: HTMLElement, address: string): void {
  const own = windowOf(root);
  const id = own === BOX ? active : own;
  if (id) showBesideWindow(id, address);
}

/**
 * Shows `address` in the window of `root`, as go does, and `beside` beside
 * it, as the overview's C-x g shows a conversation with its log.
 */
export function goBeside(
  root: HTMLElement,
  address: string,
  beside: string,
): void {
  const id = windowOf(root);
  if (!id || id === BOX) return;
  go(root, address);
  showBesideWindow(id, beside);
}

function showBesideWindow(id: string, address: string): void {
  const url = addressOf(new URL(address, location.href));
  // The log's window takes the address again only when root's window is
  // the window after it, where its cursor shows the conversation.
  const there = windows(layout).find(
    (window) =>
      bufferOf(window.address) === bufferOf(url) &&
      otherWindow(layout, window.id) === id,
  );
  if (there) {
    setWindows([showBuffer(there, url)]);
    enter(there.id);
    return;
  }
  const before = new Set(windows(layout).map((window) => window.id));
  const next = splitBefore(layout, id, url, 0.4);
  const made = windows(next).find((window) => !before.has(window.id));
  setLayout(next);
  if (made) enter(made.id);
}

/**
 * Shows `address` in the other window of the window of `root` in place of
 * what it shows, without a change of its lists, as the log's cursor moves
 * the conversation beside it (log.ts). With `focus`, that window becomes
 * the active one, as the log's RET does.
 */
export function followInOtherWindow(
  root: HTMLElement,
  address: string,
  focus = false,
): void {
  const own = windowOf(root);
  const id = own === BOX ? active : own;
  if (!id) return;
  const target = otherWindowOf(id);
  const window = windowById(target);
  if (!window) return;
  const url = addressOf(new URL(address, location.href));
  if (window.address !== url) setWindows([replaceBuffer(window, url)]);
  if (focus) enter(target);
}

/** Where only the active window shows (style.css). */
export const ONE_WINDOW = "(max-width: 700px)";

/**
 * Opens the Routines page (ROUTINES.org, D4): the Ledger and, in a window on
 * its right, the log book. The Ledger's window shows the Ledger or an opened
 * routine. When a window shows each already, the Ledger takes the keys.
 * Else the window of the one that shows, or the active window, shows the
 * log book, and a new window on its left the Ledger's page. With `toLog`,
 * the log book takes the keys instead, as the routines pages' "Log book"
 * asks, and as on a narrow screen, where only the active window shows: the
 * phone shows the log book.
 */
export function openRoutinesPage(toLog = matchMedia(ONE_WINDOW).matches): void {
  const find = (kinds: string[]) =>
    windows(layout).find((window) =>
      kinds.includes(bufferKind(bufferOf(window.address)) ?? ""),
    );
  const ledger = find(["routines", "routine"]);
  const log = find(["routines-log"]);
  if (ledger && log) {
    enter(toLog ? log.id : ledger.id);
    return;
  }
  const id = (ledger ?? log)?.id ?? active;
  show(id, log?.address ?? "/routines/log");
  const before = new Set(windows(layout).map((window) => window.id));
  const next = splitBefore(layout, id, ledger?.address ?? "/routines", 0.5);
  const made = windows(next).find((window) => !before.has(window.id));
  setLayout(next);
  enter(toLog || !made ? id : made.id);
}

/**
 * Shows `address` in place in each window that shows its buffer, without a
 * change of their lists, as the log book follows the Ledger's cursor
 * (routines.ts). A window that shows another buffer stays as it is.
 */
export function followIn(address: string): void {
  const url = addressOf(new URL(address, location.href));
  const changed = windows(layout)
    .filter(
      (window) =>
        bufferOf(window.address) === bufferOf(url) && window.address !== url,
    )
    .map((window) => replaceBuffer(window, url));
  if (changed.length) setWindows(changed);
}

/**
 * The log's q: the window of `root` closes, unless it is the only window,
 * and the window after it in the order of C-x o takes the keys and, as the
 * window that showBeside split, the closed window's space. The other
 * windows keep what they show.
 */
export function quitWindow(root: HTMLElement): void {
  const id = windowOf(root);
  if (!id || !windowById(id)) return;
  const next = otherWindow(layout, id);
  // The window after it, which the log was split off, gets its width back.
  const rest = deleteWindow(layout, id, next);
  if (!rest) {
    echo("This is the only window");
    return;
  }
  layout = rest;
  enter(next);
}

/**
 * Where a pick of the buffer menu shows the buffer `name` in the window
 * `id`: at the address that the window's lists hold for it, with its
 * arguments, such as the Recently closed page's filters, or else another
 * window's, or else at its bare name. The arguments of a buffer whose state
 * another window remembers stay that window's.
 */
function pickedAddress(id: string, name: string): string {
  const own = windowById(id);
  const others = windows(layout).filter(
    (window) => window.id !== id && !window.memory?.[name],
  );
  return addressIn(own ? [own, ...others] : others, name) ?? name;
}

/** C-x b: the buffer menu, whose pick the active window shows. */
function switchToBuffer(): void {
  openBufferMenu(
    "Switch to buffer",
    tab.recent,
    shownBuffers(),
    // The page "Routines" opens as its command does, with its log book.
    (name) =>
      name === "/routines"
        ? openRoutinesPage()
        : show(active, pickedAddress(active, name)),
    switchToBuffer,
  );
}

/** C-x 4 b: the buffer menu, whose pick the other window shows. */
function switchToBufferOtherWindow(): void {
  openBufferMenu(
    "Switch to buffer in the other window",
    tab.recent,
    shownBuffers(),
    (name) => {
      // The show adds the history entry of the window that becomes active.
      leave();
      active = otherWindowOf(active);
      show(active, pickedAddress(active, name));
      activate(active);
    },
    switchToBufferOtherWindow,
  );
}

/**
 * Shows the configuration `to`, as winner does. A window that shows the
 * same buffer now keeps what it has, such as its arguments, lists, and
 * place, as Emacs's winner keeps the buffers' points. The active window
 * stays active when `to` has it.
 */
function restore(to: Configuration): void {
  let next = to.layout;
  for (const now of windows(layout))
    next = replaceWindow(next, now.id, (old) =>
      bufferOf(old.address) === bufferOf(now.address) ? now : old,
    );
  const was = active;
  if (!windows(next).some((window) => window.id === active)) active = to.active;
  setLayout(next);
  if (active !== was) bufferIn(active)?.activated?.();
}

/**
 * C-c ←: goes back to the configuration before the one that shows, and
 * again right after it, one further back each time. It skips the
 * configurations that it showed in this run, as Emacs's winner-undo does.
 */
function winnerUndo(): void {
  const shows = configuration(layout);
  const run =
    undoing?.shows === shows
      ? undoing
      : { ring: [...past, { layout, active }], at: 0, seen: [shows] };
  const { ring, seen } = run;
  for (let at = run.at + 1; at < ring.length; at++) {
    const to = ring[ring.length - 1 - at];
    if (!to || seen.includes(configuration(to.layout))) continue;
    restore(to);
    const now = configuration(layout);
    undoing = { ring, at, seen: [...seen, now], shows: now };
    echo(`Winner undo (${at} / ${ring.length - 1})`);
    return;
  }
  echo("No further window configuration undo information");
}

/** C-c →: right after winner-undo, goes back to where its run started. */
function winnerRedo(): void {
  const start = undoing?.ring.at(-1);
  if (!start || undoing?.shows !== configuration(layout)) {
    echo("Previous command was not a winner-undo");
    return;
  }
  undoing = undefined;
  restore(start);
  echo("Winner undid undo");
}

/** C-x r L (and C-x r l outside a conversation): the list of all pins. */
export function openAllPins(): void {
  void openPinList((address) => show(active, address), openAllPins);
}

/** C-c n L (and C-c n l outside a conversation): the list of all notes (D40). */
export function openAllNotes(): void {
  findNote("All notes", (note) => show(active, noteAddress(note)), {
    resume: openAllNotes,
  });
}

/** The window commands that change what a window shows (BRIEF.org, "Frame and buffers"). */
const BUFFER_COMMANDS: Partial<Record<WindowCommand, () => void>> = {
  "switch-to-buffer": switchToBuffer,
  "all-pins": openAllPins,
  "all-notes": openAllNotes,
  notes: () => {
    const window = activeWindow();
    if (!window || bufferOf(window.address) !== "/notes")
      return show(active, "/notes");
    if (document.activeElement instanceof HTMLElement)
      document.activeElement.blur();
  },
  "new-note": () =>
    captureNote(shown.get(active)?.view.noteFile?.() ?? null, (address) =>
      show(active, address),
    ),
  "recently-closed": () => show(active, "/closed"),
  stats: () => show(active, "/stats"),
  quota: () => show(active, "/quota"),
  routines: () => openRoutinesPage(),
  "routine-start": () => askStartRoutine((address) => show(active, address)),
  status: () => show(active, "/status"),
  "manage-global-mcp": () => openGlobalMcpDialog(),
  "switch-to-buffer-other-window": switchToBufferOtherWindow,
  "winner-undo": winnerUndo,
  "winner-redo": winnerRedo,
  // M-s r on the search page goes to its query, which keeps its text.
  "search-sessions": () => {
    const window = activeWindow();
    if (!window || bufferOf(window.address) !== "/search")
      return show(active, "/search");
    const input = windowElement(active).querySelector<HTMLInputElement>("#q");
    input?.focus();
    input?.select();
  },
  "previous-buffer": () => {
    const window = activeWindow();
    if (window?.back.length) setWindows([previousBuffer(window)]);
    else echo("No previous buffer in this window");
  },
  "next-buffer": () => {
    const window = activeWindow();
    if (window?.forward.length) setWindows([nextBuffer(window)]);
    else echo("No next buffer in this window");
  },
  "kill-buffer": () => {
    const window = activeWindow();
    if (!window) return;
    const name = bufferOf(window.address);
    if (!window.memory?.[name]) return killBufferOf(window.address);
    // A buffer whose state each window keeps dies in this window alone, and
    // the window forgets that state and its place, and so does the tab. Its
    // next view of the buffer starts anew, or at the place of another window
    // that shows it, also when it has no other buffer to show and shows this
    // one.
    const { [name]: _, ...memory } = window.memory;
    unmount(window.id);
    const { [name]: _place, ...places } = tab.places;
    tab = { ...tab, places };
    const [killed] = killBuffer([{ ...window, memory }], name);
    if (killed) setWindows([killed], true);
  },
};

/** The names of the buffers that the windows show. */
const shownBuffers = () =>
  new Set(windows(layout).map((window) => bufferOf(window.address)));

setWindowCommand((command, arg) => {
  if (command.startsWith("clippy")) return clippyCommand(command);
  if (
    command === "scroll-other-window" ||
    command === "scroll-other-window-down"
  ) {
    const scrollCmd =
      command === "scroll-other-window" ? "page-down" : "page-up";
    const boxRoot = shown.get(BOX)?.root;
    const visibleBox =
      boxRoot && !boxRoot.closest("[hidden]") ? boxRoot : undefined;
    const targetRoot = boxActive
      ? shown.get(active)?.root
      : windows(layout).length > 1
        ? shown.get(otherWindow(layout, active))?.root
        : visibleBox;
    if (!targetRoot) {
      echo("There is no other window");
      return;
    }
    runPageCommand(targetRoot, scrollCmd, arg);
    return;
  }
  // From the box, a move between windows goes back to the layout, and the
  // other commands act on the layout's active window, which takes the keys.
  if (boxActive) {
    if (command === "other-window" || command.startsWith("windmove-"))
      return enter(active);
    activate(active);
  }
  const run = BUFFER_COMMANDS[command];
  if (run) return run();
  if (command === "other-window") return enter(otherWindow(layout, active));
  if (command.startsWith("windmove-")) {
    const direction = command.slice(
      "windmove-".length,
    ) as keyof typeof NO_WINDOW;
    const next = windmove(layout, active, direction);
    // With windmove-prompts, s-p goes into a window above at its prompt box,
    // which sits at the window's bottom, unless the window remembers its
    // focus.
    const entry = direction === "up" && savedWindmovePrompts();
    if (next) enter(next, entry ? "prompt" : undefined);
    else echo(NO_WINDOW[direction]);
    return;
  }
  if (command === "split-window-right")
    layout = splitWindow(layout, active, "row");
  else if (command === "split-window-below")
    layout = splitWindow(layout, active, "column");
  else if (command === "balance-windows") layout = balanceWindows(layout);
  else if (command === "delete-other-windows")
    layout = deleteOtherWindows(layout, active);
  else {
    const rest = deleteWindow(layout, active);
    if (!rest) {
      echo("This is the only window");
      return;
    }
    // The window before it in the order of C-x o takes the keys, or the one
    // after it for the first.
    const all = windows(layout);
    const at = all.findIndex((window) => window.id === active);
    const next = (all[at - 1] ?? all[at + 1])?.id ?? active;
    layout = rest;
    return enter(next);
  }
  render();
});

// A click into a window makes it active, before the click reaches its
// buffer, and so does the focus that enters it otherwise, as by TAB or a
// buffer's focus(). So a buffer whose window is not active takes no focus by
// itself, also not at its mount or its restore.
for (const type of ["pointerdown", "focusin"])
  document.addEventListener(
    type,
    (e) => {
      const id = e.target instanceof Element && windowOf(e.target);
      // The focus that enters the window left the element that had it.
      const focused =
        e instanceof FocusEvent ? e.relatedTarget : document.activeElement;
      if (id && id !== keysWindow()) activate(id, focused);
    },
    true,
  );

// A drag of a divider resizes the windows on either side of it. The frame
// takes the pointer, so the drag goes on over the windows. A change of the
// layout during the drag, such as C-x 0, ends it: the divider's path may
// name another split then.
frame.addEventListener("pointerdown", (e) => {
  const element =
    e.target instanceof Element && e.target.closest(".window-divider");
  const divider =
    element instanceof HTMLElement &&
    dividers(layout)[Number(element.dataset.index)];
  if (!divider || e.button !== 0) return;
  e.preventDefault();
  const row = divider.split === "row";
  const box = frame.getBoundingClientRect();
  /** The split's size in pixels, which resize's fractions count in. */
  const size = row
    ? divider.box.width * box.width
    : divider.box.height * box.height;
  const from = row ? e.clientX : e.clientY;
  const before = layout;
  /** The layout that the drag made last. */
  let dragged = layout;
  const move = (m: PointerEvent) => {
    if (layout !== dragged) return frame.releasePointerCapture(e.pointerId);
    const delta = ((row ? m.clientX : m.clientY) - from) / size;
    layout = dragged = resize(before, divider.before, delta, MIN_SIZE / size);
    render();
  };
  dragging = true;
  frame.setPointerCapture(e.pointerId);
  frame.addEventListener("pointermove", move);
  frame.addEventListener(
    "lostpointercapture",
    () => {
      frame.removeEventListener("pointermove", move);
      // Winner keeps the drag as one change.
      dragging = false;
      saveLayout();
    },
    { once: true },
  );
});

// A reload keeps the place of each shown buffer, and the windows start
// there again. A reload for new code keeps each window's own place, and so
// does any reload for a window that remembers its buffer's state. A page that
// the browser keeps alive in its back-forward cache still shows its buffers,
// so their windows keep no place.
// lessismore: at another reload, two windows on one buffer whose state the
// windows share come back at the place of one of them. Revisit when that
// bothers Robert.
addEventListener("pagehide", (e: PageTransitionEvent) => {
  for (const [id, { root, name }] of shown) {
    if (id === BOX) continue;
    const place = placeOf(root);
    if (!place) continue;
    tab = rememberPlace(tab, name, place);
    if (!e.persisted && windowById(id)?.memory?.[name])
      keepPlace(id, name, place);
  }
  saveLayout();
});

refuseFrame();
showTheme(store.theme);
showKeyHints(savedKeyHints());

// Back and Forward step through the active window's buffers. Each show in
// the active window adds an entry to the browser's history, whose state
// counts the entries (show), so the count of the entry that the browser
// went to says how many steps to take, and which way.
// lessismore: the browser's entries say nothing of the window that added
// them, and a show in another window drops the Forward entries that the
// active window left, as any new entry does. A window holds each buffer
// once, as in Emacs, so after / → /closed → / the browser has two entries
// before the last and the window one buffer: the second Back keeps the
// buffer. A show in a window that is not active, by C-o or a link there,
// adds no entry, so after C-x o that window's previous buffer has none:
// C-x ← reaches it, and Back does not. So Back and Forward step the active
// window as far as the count says, and C-x ← and C-x → step its own lists.
// Revisit when the browser's list and a window's lists drift apart in use.
addEventListener("popstate", () => {
  const to = history.state?.entry;
  const window = activeWindow();
  if (!window) return;
  // An entry without a count, such as a link to a fragment's, shows its
  // address in the active window.
  if (typeof to !== "number") {
    const url = new URL(location.href);
    if (!openerOf(url)) return location.reload();
    history.replaceState({ entry }, "");
    return setWindows([showBuffer(window, addressOf(url))]);
  }
  const step = to < entry ? previousBuffer : nextBuffer;
  let stepped = window;
  for (let i = Math.abs(to - entry); i > 0; i--) stepped = step(stepped);
  entry = to;
  // The entry's address names the place in its buffer, such as the note
  // that held a followed link (show).
  const address = addressOf(new URL(location.href));
  if (bufferOf(address) === bufferOf(stepped.address))
    stepped = { ...stepped, address };
  setWindows([stepped]);
});

// A plain click on a link to a buffer shows the buffer here, or for a link
// in Clippy's box in the layout (linkWindow), and an agent link's buffer
// once the server named it (followAgent). A click with a modifier key or
// another button, a link with a target or a download, and a link to an
// address that is no buffer keep the browser's behavior.
document.addEventListener("click", (e) => {
  const link = e.target instanceof Element && e.target.closest("a[href]");
  if (
    !(link instanceof HTMLAnchorElement) ||
    e.defaultPrevented ||
    e.button !== 0 ||
    e.metaKey ||
    e.ctrlKey ||
    e.shiftKey ||
    e.altKey ||
    link.target ||
    link.hasAttribute("download") ||
    !openerOf(new URL(link.href))
  )
    return;
  e.preventDefault();
  if (link.dataset.agent) void followAgent(link, link.dataset.agent);
  else if (link.dataset.amaLog) followLink(link, link.dataset.amaLog);
  else show(linkWindow(link), addressOf(new URL(link.href)));
});

/** The layout that sessionStorage keeps, with only addresses of buffers, or one window on `start`. */
function startLayout(start: URL): Layout {
  let stored: Layout | undefined;
  try {
    stored = parseLayout(sessionStorage.getItem(LAYOUT));
  } catch {
    // Storage is unavailable.
  }
  return stored ? onlyBuffers(stored) : oneWindow(addressOf(start));
}

/**
 * The layout with the overview in each window whose address names no
 * buffer, since the storage is untrusted.
 */
function onlyBuffers(layout: Layout): Layout {
  for (const { id, address } of windows(layout))
    if (!openerOf(new URL(address, location.href)))
      layout = replaceWindow(layout, id, (window) => ({
        ...window,
        address: "/",
      }));
  return layout;
}

/** Winner's past configurations that sessionStorage keeps (record). */
function storedPast(): Configuration[] {
  try {
    const data: unknown = JSON.parse(sessionStorage.getItem(WINNER) ?? "[]");
    if (!Array.isArray(data)) return [];
    return data.flatMap((entry) => {
      const read = readLayout(entry?.layout);
      const active = entry?.active;
      if (!read || !windows(read).some((window) => window.id === active))
        return [];
      return [{ layout: onlyBuffers(read), active }];
    });
  } catch {
    return [];
  }
}

// The first buffers mount once this module ran to its end. A page module
// imports go and setAddress from it, in a cycle, and Bun's dev bundle gives
// a module the exports of another in a cycle only once that one ran.
queueMicrotask(() => {
  const start = new URL(location.href);
  if (!openerOf(start))
    throw new Error(`the frame has no buffer for ${start.pathname}`);
  layout = startLayout(start);
  let stored: string | null = null;
  try {
    stored = sessionStorage.getItem(ACTIVE);
    tab = readTabBuffers(sessionStorage.getItem(BUFFERS));
    past = storedPast();
  } catch {
    // Storage is unavailable.
  }
  const all = windows(layout);
  active = (all.find((window) => window.id === stored) ?? all[0])?.id ?? "1";
  // The address bar names the active window's buffer, also one that Robert
  // typed or a link opened.
  layout = replaceWindow(layout, active, (window) =>
    showBuffer(window, addressOf(start)),
  );
  // An entry that an older frame or the first load made has no count yet.
  entry = history.state?.entry ?? 0;
  history.replaceState({ entry }, "");
  // The address of the snapshot is the reload's own (reload.ts). Phase 2's
  // frame saved each window's part under "buffers", by the window's ID, with
  // what a buffer and its view now keep apart, so that part goes both to the
  // window and to the buffer that the window shows.
  // lessismore: tabs that ran phase 2's code at an apply. Revisit when
  // phase 3 applies.
  type Parts = Record<string, unknown>;
  const views = savedPart<Parts>("windows");
  const phase2 = views ? undefined : savedPart<Parts>("buffers");
  boxSaved = {
    buffers: phase2
      ? Object.fromEntries(
          windows(layout).map(({ id, address }) => [
            bufferOf(address),
            phase2[id],
          ]),
        )
      : (savedPart<Parts>("buffers") ?? {}),
    windows: views ?? phase2 ?? {},
    places: savedPart<Record<string, Place>>("places") ?? {},
  };
  render(boxSaved);
  startClippy({
    showInBox,
    enterBox: () => enter(BOX, "prompt"),
    leaveBox: () => {
      if (boxActive) enter(active);
    },
    boxActive: () => boxActive,
    showInLayout: (address) => show(active, address),
  });
  // The next reload waits until every view restored its part, and so does
  // the app's snapshot: a snapshot taken before would lose a part that a
  // view had not restored yet, such as the block editor's text. A view that
  // ends first counts as done, as a restored tab's window on a closed agent
  // does when it shows the agent's closed page. The app waits 2 s for the
  // snapshot, so the snapshot waits for the views 1 s at most.
  const viewsRestored = Promise.allSettled(
    [...shown.values()].map(({ view, unmount }) =>
      Promise.race([
        view.restored,
        new Promise((resolve) =>
          unmount.signal.addEventListener("abort", resolve, { once: true }),
        ),
      ]),
    ),
  ).then(restored);
  saveOnReload("buffers", () =>
    Object.fromEntries(
      [...opened].map(([name, { buffer }]) => [name, buffer.snapshot()]),
    ),
  );
  saveOnReload("windows", () =>
    Object.fromEntries(
      [...shown].map(([id, { view }]) => [id, view.snapshot()]),
    ),
  );
  saveOnReload("places", () =>
    Object.fromEntries([...shown].map(([id, { root }]) => [id, placeOf(root)])),
  );
  const bridge = appBridge();
  bridge?.on("snapshot", () =>
    Promise.race([
      viewsRestored,
      new Promise((resolve) => setTimeout(resolve, 1_000)),
    ]).then(saveSnapshot),
  );
  bridge?.on("rename", runRenameTab);

  // Capture browser errors/warnings and upload batched entries to the server.
  installPageLogCapture({
    pageId,
    getPath: () => activeWindow()?.address ?? location.pathname,
  });

  // The stream of the store. It comes back by itself, and the server then
  // sends the full state again. It also names the frame's code, for the
  // live reload, and takes ama live eval page/<id> for the active window's
  // buffer.
  openStream("/api/events", {
    message: (e) => {
      const change = JSON.parse(e.data) as Change;
      const firstState = !store.loaded && change.type === "state";
      const closed = closedBuffers(
        store.targets,
        store.settings.showSubAgents,
        change,
      );
      apply(change);
      for (const address of closed) dropClosed(address);
      familiesChanged();
      for (const { buffer } of opened.values()) buffer.changed?.(change);
      syncClippy();
      sendMarks();
      if (firstState) {
        try {
          sessionStorage.removeItem(RESTORED_KEY);
        } catch {
          // Storage is unavailable.
        }
      }
    },
    state: (up) => {
      store.down = !up;
      for (const { buffer } of opened.values()) buffer.changed?.();
      syncClippy();
    },
    statusIssues: (issues) => {
      updateStatusIssues(issues);
    },
    live: () => bufferIn(keysWindow())?.live(),
  });
});
