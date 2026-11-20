// What every page does first: it refuses to run in a frame, and it shows the
// theme that the overview saved. Every page also shares config.yaml's
// max-width, the overview and the conversation page its prompt
// height, its completion settings, and its emacs-selection, and every page
// its keys, its open-files, and its open-links.

import { type CompletionSettings, DEFAULT_COMPLETION } from "./completion.ts";
import type { KeyConfig, KeySection } from "./keys.ts";

/**
 * Stops the page's script when the page runs inside another site's frame.
 * Another site could load a page in an invisible frame and trick Robert into
 * clicking its buttons; the framed page's requests would pass the server's
 * Origin check. Every action needs the page's script, and a sandboxed frame
 * sends `Origin: null`, which the server refuses. A frame of this
 * dashboard's own page, the side panel (side-panel.ts), runs.
 */
export function refuseFrame(): void {
  if (window.top === window.self || ownTop()) return;
  document.body.textContent = `This page does not run inside a frame. Open ${location.href} directly.`;
  throw new Error("the page refuses to run inside a frame");
}

/** Whether the top page is of this dashboard. Another site's throws on the read. */
function ownTop(): boolean {
  try {
    return window.top?.location.origin === location.origin;
  } catch {
    return false;
  }
}

/** The localStorage key of the overview's saved view, which holds the theme. */
export const SAVED_VIEW = "herdr-dashboard-view";

/** Shows the theme "light" or "dark". Anything else follows the system's theme. */
export function showTheme(theme: unknown): void {
  if (theme === "light" || theme === "dark") {
    document.documentElement.dataset.theme = theme;
  } else {
    delete document.documentElement.dataset.theme;
  }
}

export function showSavedTheme(): void {
  showTheme(savedView().theme);
}

/** config.yaml's max-width section: the widest each page gets, in pixels, or null for the full window. */
export interface MaxWidth {
  overview: number | null;
  conversation: number | null;
}

/**
 * Sets a page's max-width as the CSS variable --max-width: pixels, or the
 * full window for null. Anything else, such as a width that an older page
 * saved in another form, keeps the page's CSS default.
 */
export function showMaxWidth(width: unknown): void {
  if (typeof width === "number")
    document.documentElement.style.setProperty("--max-width", `${width}px`);
  else if (width === null)
    document.documentElement.style.setProperty("--max-width", "100%");
}

/** The closed page and the conversation page do not follow config.yaml live. They take the width that the overview saw last. */
export function showSavedMaxWidth(page: keyof MaxWidth): void {
  const saved = savedView().maxWidth;
  if (typeof saved === "object" && saved !== null)
    showMaxWidth((saved as Partial<MaxWidth>)[page]);
}

/**
 * The prompt box's height limits: config.yaml's prompt-min-height, in
 * lines, and prompt-max-height, in percent of the window's height.
 */
export interface PromptHeight {
  min: number;
  max: number;
}

export const DEFAULT_PROMPT_HEIGHT: PromptHeight = { min: 3, max: 50 };

/** The prompt box's height limits, as the overview saw them last. The conversation page takes them at load. */
export function savedPromptHeight(): PromptHeight {
  const saved = savedView().promptHeight;
  return typeof saved === "object"
    ? { ...DEFAULT_PROMPT_HEIGHT, ...saved }
    : DEFAULT_PROMPT_HEIGHT;
}

/**
 * config.yaml's keys for a page or the palette, as the overview saw them
 * last. A page binds them at load. The saved view may come from an older
 * page, so only lists of strings count.
 */
export function savedKeys(section: KeySection): KeyConfig {
  const all = savedView().keys as
    | Partial<Record<KeySection, unknown>>
    | undefined;
  const keys = all?.[section];
  if (typeof keys !== "object" || keys === null) return {};
  return Object.fromEntries(
    Object.entries(keys).filter(
      ([, v]) => Array.isArray(v) && v.every((k) => typeof k === "string"),
    ),
  );
}

/** config.yaml's open-files, as the overview saw it last: whether o offers files. On by default. */
export function savedOpenFiles(): boolean {
  return savedView().openFiles !== false;
}

/**
 * config.yaml's open-links, as the overview saw it last: whether a link to
 * another site opens with the desktop's opener on the server's machine. Off
 * by default.
 */
export function savedLinksOnDesktop(): boolean {
  return savedView().openLinks === "desktop";
}

/** With config.yaml's emacs-selection, the panel's text fields show a block cursor where the browser can (style.css). */
export function showEmacsSelection(on: boolean): void {
  document.documentElement.toggleAttribute("data-emacs-selection", on);
}

/** config.yaml's emacs-selection, as the overview saw it last: whether the panel's text fields have a mark. Off by default. */
export function savedEmacsSelection(): boolean {
  return savedView().emacsSelection === true;
}

/**
 * config.yaml's completion section, as the overview saw it last. The
 * conversation page takes it at load. A setting that an older page did not
 * save keeps its default.
 */
export function savedCompletion(): CompletionSettings {
  const saved = savedView().completion;
  return typeof saved === "object"
    ? { ...DEFAULT_COMPLETION, ...saved }
    : DEFAULT_COMPLETION;
}

function savedView(): {
  theme?: unknown;
  maxWidth?: unknown;
  promptHeight?: unknown;
  keys?: unknown;
  openFiles?: unknown;
  openLinks?: unknown;
  completion?: unknown;
  emacsSelection?: unknown;
} {
  try {
    return JSON.parse(localStorage.getItem(SAVED_VIEW) ?? "{}") ?? {};
  } catch {
    // Storage is unavailable: the page uses its defaults.
    return {};
  }
}
