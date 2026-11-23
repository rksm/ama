// The frame: the one document of a browser tab (WINDOWS.org, "The frame").
// It shows the buffer that the address names in its one window, and goes
// from buffer to buffer without loading a document. Its buffers are the
// overview, the Recently closed page, and the conversations.
//
// The frame owns what a tab has once: the theme, the title, the address
// bar and the history, the reload snapshot, and the stream of the store,
// /api/events, which also names new code. It keeps the tab's copy of the
// store (store.ts), and tells the buffer that shows of each change.
// keyboard.ts owns the keys, the echo area, the help, and the palette.
//
// The mount contract. A page module exports one Mount function, and frame.ts
// names it in mountOf. The function gets the buffer's root, an empty element
// with the class "buffer" inside the window, which scrolls; the address,
// with its query and hash, which hold the buffer's arguments; an AbortSignal,
// which aborts when the buffer goes; and the part of the reload snapshot that
// the buffer saved before a live reload, or undefined. It builds the buffer
// in the root and returns its handle. A page module
//
// - finds its elements through the root, never through the document,
// - adds each listener with { signal }, and ends its timers, fetches,
//   streams, observers, and editors when the signal aborts,
// - keeps no state at module level and does nothing when its module loads,
// - sets no class or variable on <html> or <body>, only on its root,
// - registers its keys with registerKeys(root, page, signal), and gives a
//   part that it saves with saveOnReload the signal too,
// - passes its signal to echo, openPalette, and openActions, which drop a
//   late write or list, and clear or close it when the signal aborts,
// - goes to another address with go(), never through location, and names a
//   change of its own arguments, such as a filter, with setAddress(),
// - reads the store and config.yaml's settings from the frame: the store
//   from store.ts, the settings through start.ts's saved view, and each
//   change through its handle's `changed`.
//
// A page module imports go and setAddress from this file, so it runs only in
// the frame's document.

import type { Change } from "../server/state.ts";
import { mountClosed } from "./closed.ts";
import { mountConversation } from "./conversation.ts";
import { showTitle } from "./keyboard.ts";
import { mountOverview } from "./main.ts";
import { savedPart, saveOnReload } from "./reload.ts";
import { refuseFrame, showTheme } from "./start.ts";
import { apply, store } from "./store.ts";
import { openStream } from "./stream.ts";

/** What a mounted buffer tells the frame. */
export interface BufferHandle {
  /** The tab's title while the buffer shows, unless rename-tab named the tab. */
  title: string;
  /** The buffer's live object, which ama live eval page/<id> hands to a module. */
  live(): unknown;
  /** The buffer's part of the reload snapshot, which the mount after the reload gets as `saved`. */
  snapshot(): unknown;
  /**
   * Hears of each change of the store, after the frame applied it, or
   * without one when the stream went up or down (store.down).
   */
  changed?(change?: Change): void;
}

export type Mount = (
  root: HTMLElement,
  address: URL,
  signal: AbortSignal,
  saved: unknown,
) => BufferHandle;

/** The server's conversation routes: a live agent's, a subagent's, and a closed agent's (src/server/server.ts). */
const CONVERSATION =
  /^\/(agents\/[^/]+\/[^/]+(\/subagents\/[^/]+)?|closed\/[^/]+)$/;

/** The page module of an address, or undefined for an address that is no buffer. */
function mountOf(url: URL): Mount | undefined {
  if (url.origin !== location.origin) return undefined;
  if (url.pathname === "/") return mountOverview;
  if (url.pathname === "/closed") return mountClosed;
  if (CONVERSATION.test(url.pathname)) return mountConversation;
  return undefined;
}

const frameWindow = document.querySelector(".window") as HTMLElement;
/** The buffer that the window shows, and the controller whose abort unmounts it. */
let shown: { buffer: BufferHandle; unmount: AbortController } | undefined;

/** Unmounts the buffer that shows, empties the window, and mounts the buffer of `address` in it. */
function show(mount: Mount, address: URL, saved?: unknown): void {
  shown?.unmount.abort();
  const unmount = new AbortController();
  const root = document.createElement("div");
  root.className = "buffer";
  frameWindow.replaceChildren(root);
  const buffer = mount(root, address, unmount.signal, saved);
  shown = { buffer, unmount };
  showTitle(buffer.title);
}

/**
 * Shows the buffer of `address`, and adds it to the tab's history, or with
 * `replace` puts it in place of the current entry. An address that is no
 * buffer, such as the server's 404 page, loads as a document of its own.
 *
 * Each entry that go() adds says in its state that the entry before it
 * shows a buffer of this tab, for goBack.
 */
export function go(address: string, { replace = false } = {}): void {
  const url = new URL(address, location.href);
  const mount = mountOf(url);
  if (!mount) {
    if (replace) location.replace(url);
    else location.assign(url);
    return;
  }
  if (replace) history.replaceState(history.state, "", url);
  else history.pushState({ back: true }, "", url);
  show(mount, url);
}

/**
 * Shows the window's previous buffer, as Back does, or else the buffer of
 * `address` in place of the one that shows, as in a tab that opened on it.
 * A buffer calls it when it has nothing left to show, such as a
 * conversation whose agent closed.
 * lessismore: the entry of the buffer that went stays in the history, as
 * Forward's. Revisit when each window keeps its own buffers (WINDOWS.org,
 * W2.5).
 */
export function goBack(address: string): void {
  if (history.state?.back) history.back();
  else go(address, { replace: true });
}

/** Puts the buffer's new arguments, such as its filters, into the address bar, without a new mount. */
export function setAddress(address: string): void {
  history.replaceState(history.state, "", new URL(address, location.href));
}

/**
 * Whether the buffer whose root is `root` shows in the active window, which
 * takes the keys. With one window, it always does. Phase 2 switches it
 * (WINDOWS.org, W2.4).
 */
export const inActiveWindow = (root: HTMLElement): boolean =>
  frameWindow.contains(root);

refuseFrame();
showTheme(store.theme);

// Back and Forward show the buffer of the history's entry. Every entry of
// this document names a buffer, since go() adds no other.
addEventListener("popstate", () => {
  const url = new URL(location.href);
  const mount = mountOf(url);
  if (mount) show(mount, url);
  else location.reload();
});

// A plain click on a link to a buffer shows the buffer here. A click with a
// modifier key or another button, a link with a target or a download, and a
// link to an address that is no buffer keep the browser's behavior.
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
    !mountOf(new URL(link.href))
  )
    return;
  e.preventDefault();
  go(link.href);
});

// The first buffer mounts once this module ran to its end. A page module
// imports go and setAddress from it, in a cycle, and Bun's dev bundle gives
// a module the exports of another in a cycle only once that one ran.
queueMicrotask(() => {
  const start = new URL(location.href);
  const mount = mountOf(start);
  if (!mount) throw new Error(`the frame has no buffer for ${start.pathname}`);
  // The address of the snapshot is the reload's own (reload.ts).
  // lessismore: tabs that ran live's code at phase 1's apply. Revisit when
  // phase 2 applies. Their pages saved their part under the page's name,
  // and the address names the same page. The conversation's and the
  // Recently closed page's parts have the shapes of today's. The
  // overview's held only the open panel, so the upgrade loses it.
  show(
    mount,
    start,
    savedPart("buffer") ?? savedPart("conversation") ?? savedPart("closed"),
  );
  saveOnReload("buffer", () => shown?.buffer.snapshot());

  // The stream of the store. It comes back by itself, and the server then
  // sends the full state again. It also names the frame's code, for the
  // live reload, and takes ama live eval page/<id> for the buffer that shows.
  openStream("/api/events", {
    message: (e) => {
      const change = JSON.parse(e.data) as Change;
      apply(change);
      shown?.buffer.changed?.(change);
    },
    state: (up) => {
      store.down = !up;
      shown?.buffer.changed?.();
    },
    live: () => shown?.buffer.live(),
  });
});
