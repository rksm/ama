// What the frame does first: it refuses to run in a frame of another page,
// and it shows the theme that the overview's menu saved. The pages also
// share config.yaml's max-width, the conversation page its conversation
// section, the overview its overview section, the overview and the
// conversation page their prompt height, its completion settings, and its
// emacs-selection, and every page its keys,
// its key-hints, its windmove-prompts, its open-files, and its open-links.
// The frame (frame.ts) saves them in the saved view each time the server
// sends config.yaml, and the pages read them there.

import { parseDuration } from "../view/waits.ts";
import { type AvySettings, DEFAULT_AVY } from "./avy.ts";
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

/** The localStorage key of the saved view: the theme, the overview's filters, and config.yaml's settings that the pages share. */
export const SAVED_VIEW = "herdr-dashboard-view";

/** Shows the theme "light" or "dark". Anything else follows the system's theme. */
export function showTheme(theme: unknown): void {
  if (theme === "light" || theme === "dark") {
    document.documentElement.dataset.theme = theme;
  } else {
    delete document.documentElement.dataset.theme;
  }
}

/** The theme that the overview's menu picked last: "auto", "light", or "dark". */
export function savedTheme(): "auto" | "light" | "dark" {
  const { theme } = savedView();
  return theme === "light" || theme === "dark" ? theme : "auto";
}

/** config.yaml's max-width section: the widest each page gets, in pixels, or null for the full window. */
export interface MaxWidth {
  overview: number | null;
}

/**
 * Sets a page's max-width as the CSS variable --max-width on its root:
 * pixels, or the full window for null. Anything else, such as a width that
 * an older page saved in another form, keeps the page's CSS default.
 */
function showMaxWidth(root: HTMLElement, width: unknown): void {
  if (typeof width === "number")
    root.style.setProperty("--max-width", `${width}px`);
  else if (width === null) root.style.setProperty("--max-width", "100%");
}

/** Sets the root's max-width as the saved view holds it, which the frame keeps current. */
export function showSavedMaxWidth(
  root: HTMLElement,
  page: keyof MaxWidth,
): void {
  const saved = savedView().maxWidth;
  if (typeof saved === "object" && saved !== null)
    showMaxWidth(root, (saved as Partial<MaxWidth>)[page]);
}

/**
 * config.yaml's conversation.column: the conversation page's column of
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
 * Lays the conversation page out as the frame saw config.yaml last: sets
 * the CSS variables --frame, the width of the margins and the column, which
 * conversation.max-width caps, and --margin on the page's root. Returns the
 * frame's width.
 */
export function showSavedColumn(root: HTMLElement): number {
  const { column, maxWidth: cap } = savedConversation();
  const saved = (column ?? {}) as Partial<Column>;
  const width =
    typeof saved.width === "number" ? saved.width : DEFAULT_COLUMN.width;
  const margin =
    typeof saved.margin === "number" ? saved.margin : DEFAULT_COLUMN.margin;
  const frame = Math.min(
    width + 2 * margin,
    typeof cap === "number" ? cap : Infinity,
  );
  root.style.setProperty("--frame", `${frame}px`);
  root.style.setProperty("--margin", `${margin}px`);
  return frame;
}

/**
 * The prompt box's height limits: config.yaml's
 * conversation.prompt-min-height, in lines, and
 * conversation.prompt-max-height, in percent of the window's height.
 */
export interface PromptHeight {
  min: number;
  max: number;
}

export const DEFAULT_PROMPT_HEIGHT: PromptHeight = { min: 3, max: 50 };

/** The prompt box's height limits, as the frame saw them last. The conversation page takes them at load. */
export function savedPromptHeight(): PromptHeight {
  const saved = savedConversation().promptHeight;
  return typeof saved === "object"
    ? { ...DEFAULT_PROMPT_HEIGHT, ...saved }
    : DEFAULT_PROMPT_HEIGHT;
}

/** config.yaml's conversation.focus-prompt, as the frame saw it last: whether the prompt box takes the focus when a conversation opens. On by default. */
export function savedFocusPrompt(): boolean {
  return savedConversation().focusPrompt !== false;
}

/** config.yaml's conversation.scroll-to-bottom-on-send, as the frame saw it last: whether a sent prompt scrolls the conversation to its bottom, also when Robert scrolled up. On by default. */
export function savedScrollToBottomOnSend(): boolean {
  return savedConversation().scrollToBottomOnSend !== false;
}

/** config.yaml's conversation.show-tools, as the frame saw it last: whether a conversation opens with its tool calls shown. On by default. */
export function savedShowTools(): boolean {
  return savedConversation().showTools !== false;
}

/** config.yaml's conversation.show-thinking, as the frame saw it last: whether a conversation opens with its thinking shown. On by default. */
export function savedShowThinking(): boolean {
  return savedConversation().showThinking !== false;
}

/** config.yaml's overview.show-cache, as the frame saw it last: whether an overview starts with the prompt cache's pill on idle agents. On by default. */
export function savedShowCache(): boolean {
  // An older page may have saved no overview section.
  const saved = savedView().overview as { showCache?: unknown } | null;
  return saved?.showCache !== false;
}

/** config.yaml's conversation section in the saved view. An older page may have saved none. */
function savedConversation(): {
  maxWidth?: unknown;
  column?: unknown;
  promptHeight?: unknown;
  focusPrompt?: unknown;
  scrollToBottomOnSend?: unknown;
  showTools?: unknown;
  showThinking?: unknown;
} {
  const saved = savedView().conversation;
  return typeof saved === "object" && saved !== null ? saved : {};
}

/**
 * config.yaml's keys for a page or the palette, as the frame saw them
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

/** config.yaml's open-files, as the frame saw it last: whether o offers files. On by default. */
export function savedOpenFiles(): boolean {
  return savedView().openFiles !== false;
}

/**
 * config.yaml's open-links, as the frame saw it last: whether a link to
 * another site opens with the desktop's opener on the server's machine. Off
 * by default.
 */
export function savedLinksOnDesktop(): boolean {
  return savedView().openLinks === "desktop";
}

/** With config.yaml's emacs-selection, the text fields show a block cursor where the browser can (style.css). */
export function showEmacsSelection(on: boolean): void {
  document.documentElement.toggleAttribute("data-emacs-selection", on);
}

/** With config.yaml's key-hints false, the pages hide the keys of their buttons and the line of keys under the prompt box (style.css). */
export function showKeyHints(on: boolean): void {
  document.documentElement.toggleAttribute("data-hide-key-hints", !on);
}

/** config.yaml's key-hints, as the frame saw it last. On by default. */
export function savedKeyHints(): boolean {
  return savedView().keyHints !== false;
}

/** config.yaml's emacs-selection, as the frame saw it last: whether the panel's text fields have a mark. Off by default. */
export function savedEmacsSelection(): boolean {
  return savedView().emacsSelection === true;
}

/** config.yaml's avy section, as the frame saw it last. A setting that an older page did not save has its default. */
export function savedAvy(): AvySettings {
  const saved = savedView().avy;
  return {
    ...DEFAULT_AVY,
    ...(saved && typeof saved === "object" ? saved : {}),
  };
}

/** config.yaml's windmove-prompts, as the frame saw it last: whether the prompt boxes are steps of s-n and s-p. On by default. */
export function savedWindmovePrompts(): boolean {
  return savedView().windmovePrompts !== false;
}

/**
 * config.yaml's completion section, as the frame saw it last. The
 * conversation page takes it at load. A setting that an older page did not
 * save keeps its default.
 */
export function savedCompletion(): CompletionSettings {
  const saved = savedView().completion;
  return typeof saved === "object"
    ? { ...DEFAULT_COMPLETION, ...saved }
    : DEFAULT_COMPLETION;
}

/**
 * The completion settings of the notes' editors: config.yaml's completion
 * section, with Copilot on only while notes.copilot holds too. Each call
 * reads the saved view, so a change of config.yaml applies at the next
 * pause in the typing.
 */
export function savedNotesCompletion(): CompletionSettings {
  const completion = savedCompletion();
  const copilot = completion.copilot && savedView().notesCopilot !== false;
  return { ...completion, copilot };
}

/** config.yaml's filters-per-tab, as the frame saw it last. On by default. */
export function savedFiltersPerTab(): boolean {
  return savedView().filtersPerTab !== false;
}

/**
 * The quota window that a conversation's mode line shows, by its short name,
 * such as "5h", as Robert picked it in this browser, or null for the week
 * (BRIEF.org, "Quota").
 */
export function savedQuotaWindow(): string | null {
  const picked = savedView().quotaWindow;
  return typeof picked === "string" ? picked : null;
}

export function savedHideDuration(): string {
  const value = savedView().hideFor;
  return typeof value === "string" && parseDuration(value) ? value : "24h";
}

/** Puts these fields into the saved view, and keeps its other fields. */
export function saveView(fields: Record<string, unknown>): void {
  try {
    const saved = JSON.parse(localStorage.getItem(SAVED_VIEW) ?? "null");
    localStorage.setItem(SAVED_VIEW, JSON.stringify({ ...saved, ...fields }));
  } catch {
    // Storage is unavailable: the settings last until the page reloads.
  }
}

function savedView(): {
  theme?: unknown;
  maxWidth?: unknown;
  conversation?: unknown;
  overview?: unknown;
  keys?: unknown;
  openFiles?: unknown;
  openLinks?: unknown;
  completion?: unknown;
  notesCopilot?: unknown;
  emacsSelection?: unknown;
  keyHints?: unknown;
  windmovePrompts?: unknown;
  avy?: unknown;
  filtersPerTab?: unknown;
  quotaWindow?: unknown;
  hideFor?: unknown;
} {
  try {
    return JSON.parse(localStorage.getItem(SAVED_VIEW) ?? "{}") ?? {};
  } catch {
    // Storage is unavailable: the page uses its defaults.
    return {};
  }
}
