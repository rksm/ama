// What every page does first: it refuses to run in a frame, and it shows the
// theme that the overview saved. Every page also shares config.yaml's
// max-width, the conversation page its column, the overview and the
// conversation page their prompt
// height, its completion settings, and its emacs-selection, and every page
// its keys, its open-files, and its open-links. The saved view holds them:
// the overview saves them from its stream, and the other pages from theirs
// (saveConfig). A page takes them at load, and the other pages again at
// each change.

import type { Config } from "../server/config.ts";
import { type CompletionSettings, DEFAULT_COMPLETION } from "./completion.ts";
import type { KeyConfig, KeySection } from "./keys.ts";

/**
 * Stops the page's script when the page runs inside a frame. Another site
 * could load a page in an invisible frame and trick Robert into clicking its
 * buttons; the framed page's requests would pass the server's Origin check.
 * Every action needs the page's script, and a sandboxed frame sends
 * `Origin: null`, which the server refuses.
 */
export function refuseFrame(): void {
  if (window.top === window.self) return;
  document.body.textContent = `This page does not run inside a frame. Open ${location.href} directly.`;
  throw new Error("the page refuses to run inside a frame");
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

/** Sets the page's max-width as the saved view holds it. */
export function showSavedMaxWidth(page: keyof MaxWidth): void {
  const saved = savedView().maxWidth;
  if (typeof saved === "object" && saved !== null)
    showMaxWidth((saved as Partial<MaxWidth>)[page]);
}

/**
 * config.yaml's conversation-column: the conversation page's column of
 * text, and the margin at each side of it, in pixels. The left margin is
 * the gutter, with each entry's time and who speaks, and the right one holds
 * the selected block's commands.
 */
export interface Column {
  width: number;
  margin: number;
}

export const DEFAULT_COLUMN: Column = { width: 680, margin: 124 };

/**
 * Lays the conversation page out as the overview saw config.yaml last: sets
 * the CSS variables --frame, the width of the margins and the column, which
 * max-width.conversation caps, and --margin. Returns the frame's width.
 */
export function showSavedColumn(): number {
  const view = savedView();
  const saved = (view.column ?? {}) as Partial<Column>;
  const width =
    typeof saved.width === "number" ? saved.width : DEFAULT_COLUMN.width;
  const margin =
    typeof saved.margin === "number" ? saved.margin : DEFAULT_COLUMN.margin;
  const cap = (view.maxWidth as Partial<MaxWidth> | undefined)?.conversation;
  const frame = Math.min(
    width + 2 * margin,
    typeof cap === "number" ? cap : Infinity,
  );
  const root = document.documentElement.style;
  root.setProperty("--frame", `${frame}px`);
  root.setProperty("--margin", `${margin}px`);
  return frame;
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

/** config.yaml's settings that the saved view holds for every page, by their names in both. */
const SHARED = [
  "maxWidth",
  "column",
  "promptHeight",
  "keys",
  "openFiles",
  "openLinks",
  "completion",
  "emacsSelection",
] as const;

const sharedJson = (settings: Partial<Record<string, unknown>>) =>
  JSON.stringify(SHARED.map((key) => settings[key]));

/** The shared settings that the page shows: those it loaded, or else those that saveConfig saved last. */
let shown = sharedJson(savedView());

/**
 * Saves config.yaml's settings that the page's stream brought into the
 * saved view, as the overview saves those of its own stream. Returns whether
 * they differ from the ones that the page shows, which it then shows again
 * from the saved view.
 */
export function saveConfig(
  config: Pick<Config, (typeof SHARED)[number]>,
): boolean {
  const settings = Object.fromEntries(SHARED.map((key) => [key, config[key]]));
  try {
    const saved = JSON.parse(localStorage.getItem(SAVED_VIEW) ?? "null");
    localStorage.setItem(SAVED_VIEW, JSON.stringify({ ...saved, ...settings }));
  } catch {
    // Storage is unavailable: the page keeps the settings that it has.
    return false;
  }
  const next = sharedJson(settings);
  if (next === shown) return false;
  shown = next;
  return true;
}

function savedView(): {
  theme?: unknown;
  maxWidth?: unknown;
  column?: unknown;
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
