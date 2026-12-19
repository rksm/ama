// The keys on a page: the DOM side of keys.ts. A page registers its keys
// with registerKeys: its root element, its binding table, its commands, and
// the CSS selector of its items, and its place: the selection and the
// scroll position where it starts. It gets back its selected item and its
// table's keys. This module adds its listeners to the document once, when it loads,
// and runs what every page shares: the keydown listener with its contexts,
// the pending prefix and C-u, the echo area, the help (?), the palette
// (M-x), and cancel (C-g, ESC). It adds the echo area and the help to the
// document, so no page holds their markup. It also
// holds openLinks, the "o" of every page, and opens web links, also on a
// click, as config.yaml's open-links says. See BRIEF.org, "Keyboard".

import type { Link } from "../ai/summary.ts";
import type { AppCommand, AppCommands, TabInfo } from "../shared/app.ts";
import { errorMessage } from "../shared/errors.ts";
import { webLinks } from "../view/view.ts";
import {
  agentAddress,
  agentName,
  logHref,
  logOfLink,
  logTargetLabel,
  noteHref,
  noteOfLink,
} from "./agent-links.ts";
import { appBridge } from "./app-bridge.ts";
import {
  avyKey,
  avyRuns,
  measureField,
  pointLine,
  popAvy,
  startAvy,
  type VisibleFieldLine,
  visibleFieldLines,
} from "./avy-ui.ts";
import { size } from "./blocks.ts";
import type { Place } from "./buffers.ts";
import { backdropDismiss, outsideBox, type Point } from "./clicks.ts";
import { buildMxEntries, pageTableName } from "./commands.ts";
import { compactWindowDialogKey } from "./compact-window-dialog.ts";
import { confirmDialogKey } from "./confirm-dialog.ts";
import {
  type Caret,
  type Carets,
  cycle,
  editLines,
  follow,
  markLikeThis,
  markLines,
  merge,
  regionOf,
  textLine,
} from "./cursors.ts";
import { esc, iconButton } from "./html.ts";
import type { Shift } from "./indent.ts";
import { joinLines, joinLinesWith, moveLines } from "./join.ts";
import { keepWarmDialogKey } from "./keep-warm-dialog.ts";
import {
  ARG_COMMANDS,
  type Commands,
  type Context,
  chordCommand,
  type EDITING,
  EMPTY_KEY_STATE,
  filterHelp,
  hasPendingKeys,
  hasPrefixArg,
  inChord,
  type KeyConfig,
  type KeyState,
  keepSelection,
  keyName,
  type LINES,
  lookup,
  MAX_PREFIX_COUNT,
  type Move,
  type MULTIPLE_CURSORS,
  matchRuns,
  move,
  type PrefixArg,
  prefixNumericValue,
  type SharedCommand,
  type ShownRow,
  type Table,
  typedChar,
  typesText,
  WINDOWS,
  type WindowCommand,
  windowLineTarget,
  withKeys,
} from "./keys.ts";
import { selectedMarkdown } from "./markdown.ts";
import {
  bindPaletteKeys,
  closePalette,
  isPaletteInput,
  openActions,
  openPalette,
  openSubPalette,
  type PaletteEntry,
  type PaletteState,
  paletteDialog,
  paletteKey,
  paletteState,
  paletteTable,
  resumeList,
  resumeOnOpen,
} from "./palette.ts";
import {
  type Field,
  fieldsOf,
  fillFields,
  inBuffer,
  restoreFocus,
  savedPart,
  saveOnReload,
} from "./reload.ts";
import {
  openStaleDialog,
  resetStaleAge,
  staleDialogKey,
} from "./stale-dialog.ts";
import {
  savedEmacsSelection,
  savedLinksOnDesktop,
  savedWindmovePrompts,
} from "./start.ts";
import { store } from "./store.ts";
import { isWord, transposeWords, wordEnd, wordStart } from "./transpose.ts";

/**
 * What a command returns when it does not apply now, such as
 * copilot-accept-completion without a suggestion: its key keeps its browser
 * meaning, such as →'s move of the cursor.
 */
export const PASS = "pass";

/**
 * What a forward move of a page's cursor in its text returns when it had
 * nowhere to go (KeyPage.point): the move then goes on in the page's prompt
 * box (run).
 */
export const EDGE = "edge";

/** A forward move of KeyPage.point that hit EDGE with remaining steps to carry into the prompt box. */
export interface EdgeMove {
  edge: typeof EDGE;
  command: string;
  remaining: number;
}

function edgeOf(value: unknown): EdgeMove | undefined {
  if (value === EDGE) return { edge: EDGE, command: "", remaining: 0 };
  if (
    typeof value === "object" &&
    value !== null &&
    "edge" in value &&
    (value as EdgeMove).edge === EDGE
  )
    return value as EdgeMove;
  return undefined;
}

/**
 * Numeric value of `arg`, rejecting magnitudes above MAX_PREFIX_COUNT with an
 * echo message before anything changes.
 */
export function checkedCount(arg: PrefixArg | undefined): number | undefined {
  const n = prefixNumericValue(arg);
  if (Math.abs(n) > MAX_PREFIX_COUNT) {
    echo(`Prefix argument exceeds ${MAX_PREFIX_COUNT}`);
    return undefined;
  }
  return n;
}

/** Like checkedCount, and also rejects negative counts. */
export function checkedNonNegative(
  arg: PrefixArg | undefined,
  what: string,
): number | undefined {
  const n = checkedCount(arg);
  if (n === undefined) return undefined;
  if (n < 0) {
    echo(`${what} requires a nonnegative count`);
    return undefined;
  }
  return n;
}

/** What each of a page's own commands does. `arg` is the optional raw prefix argument. A command may return PASS. */
export type Run<T extends Table> = Record<
  Exclude<Commands<T>, SharedCommand>,
  (arg?: PrefixArg) => unknown
>;

export interface KeyPage<T extends Table> {
  /** The page's binding table, in keys.ts. */
  table: T;
  /**
   * Where the page starts once its items show: the place that the frame kept
   * for its buffer (buffers.ts), or none for the top without a selection.
   * placeOf reads the page's place now.
   */
  place?: Place;
  /** Whether the page follows its bottom now, as a conversation can. Its place keeps it (Place.bottom). */
  followsBottom?: () => boolean;
  /** Extra per-buffer state kept in Place across buffer switches and reloads, such as text and prompt selections. */
  placeState?: () => Pick<Place, "text" | "note" | "prompt" | "focus">;
  /** The page's own commands. This module runs the shared ones. */
  run: Run<T>;
  /**
   * The CSS selector of the items that the selection moves over, such as
   * "#rows tr[data-key]". Each item has a data-key that names it across
   * renders, and may have the data attributes of ShownRow.
   */
  items: string;
  /** The page's panel. While the focus is in it, the "panel" bindings apply. */
  panel?: HTMLElement;
  /**
   * Takes the focus into the panel's prompt box while the panel shows, as
   * a step of windmove-down from the page, and when its window becomes
   * active with its focus there (frame.ts, enter). Returns whether the
   * panel shows.
   */
  focusPanel?: () => boolean;
  /**
   * With windmove-prompts, a step of s-n or s-p between the page's own
   * parts, such as the conversation page's boxes above its prompt box. And
   * always, a step of s-f or s-b, as from a block into the note beside it
   * and back. Returns false where windmove goes on to the window beside.
   */
  stepPart?: (direction: "up" | "down" | "left" | "right") => boolean;
  /**
   * For a page of two parts with keys of their own in one buffer, as the
   * Routines page's (routines-log.ts): whether this part has the keys now.
   * Each part registers with its own root inside the buffer's root.
   */
  hasKeys?: () => boolean;
  /** The selector of the page's block editor. While the focus is in it, the "editor" bindings apply. */
  editor?: string;
  /** The selector of the page's merge box (merge-box.ts). While the focus is in it, the "merge" bindings apply. */
  merge?: string;
  /**
   * The page's notes (notes.ts, cards.ts): while the focus is in a note's text field,
   * which `editor` selects, the "note-editor" bindings apply, and then the
   * "writing" ones, as in the prompt box. While the cursor is in a note's
   * rendered text (`has`), the "note" bindings come before the list's.
   */
  notes?: { editor?: string; has(): boolean };
  /**
   * The page's cursor in its text, as the conversation page's (point.ts),
   * for the keys of the list. `commands` are the editing commands that the
   * page runs itself on that cursor while no text field has the focus. The
   * browser's own move keys, such as the arrows, run these commands too
   * (MOVE_KEYS). A cancel key first turns the cursor's region off, before
   * the page's own command of that key: `drop` returns whether there was
   * one. The prompt box stands below the text, and a plain move goes on
   * from one into the other (run): a forward move that returns EDGE goes on
   * at the box's start, and a backward move at the box's start, or C-p on
   * its first line, goes on from the text's end (`fromPanel`, with the
   * move's command). Where the question form's question is a part of the
   * text, a command of the cursor on a row of the form starts at the row's
   * text (`enterAt`, see leaveRow).
   */
  point?: {
    commands: Record<string, (arg?: PrefixArg) => unknown>;
    drop(): boolean;
    fromPanel(command: string, count?: number): void;
    enterAt?(element: Element): void;
  };
  /**
   * The page's texts that one search goes through, in the page's order, as
   * a conversation's blocks and its prompt box. A search that starts in one
   * of them goes on into the next (joinTexts).
   */
  texts?: () => CursorText[];
  /** The first step of cancel: closes the page's panel. Returns whether a panel was open. */
  closePanel?: () => boolean;
  /** Runs on cancel (C-g / ESC) when on the list with no panel or field open. Returns whether marks were cleared. */
  clearMarks?: () => boolean;
  /** Runs on select-all (C-x h) outside text fields (e.g. marking all visible rows on the overview). */
  selectAll?: () => void;
  /** The inner scroller for unbound scroll keys (SPC, S-SPC, etc.), when the page scrolls an inner pane instead of `root`. */
  scrollTarget?: () => HTMLElement | null;
  /** The keys of the page's own modal dialog while it is open. Returns whether the dialog took the key. */
  dialogKey?: (name: string) => boolean;
  /** Palette entries after the commands, such as the settings without keys of their own. */
  paletteEntries?: () => PaletteEntry[];
  /** Whether a toggle command of the page is on, for its check mark in M-x, or undefined for a command that is no toggle. */
  checked?: (command: string) => boolean | undefined;
  /** A note under the help's tables, such as the keys of the page's dialog. */
  helpNote?: string;
  /** Hears each change of the selected item, by its data-key. */
  onSelect?: (key: string | undefined) => void;
}

// ---------------------------------------------------------------------------
// The echo area: the keys of a pending sequence and short replies, at the
// bottom left as in Emacs

const echoArea = document.createElement("p");
echoArea.id = "echo";
echoArea.setAttribute("role", "status");
document.body.append(echoArea);
let echoTimer: ReturnType<typeof setTimeout> | undefined;
/** Ends the listener that clears the sticky text that shows when its caller's signal aborts. */
let sticky: AbortController | undefined;

/** How far each buffer's bar at its bottom lifts the echo area, by the buffer's root. */
const echoBottoms = new Map<HTMLElement, number>();

/**
 * Puts the echo area this many pixels above the bottom of the buffer of
 * `root` while its window is active, clear of the buffer's bar there, such
 * as the conversation's dock. Null puts it back 16 px above the bottom, as
 * style.css does.
 */
export function setEchoBottom(root: HTMLElement, bottom: number | null): void {
  if (bottom === null) echoBottoms.delete(root);
  else echoBottoms.set(root, bottom);
  placeEcho();
}

/**
 * Puts the echo area at the bottom left of the active window, above its
 * buffer's bar. The frame calls it after each change of its windows.
 */
export function placeEcho(): void {
  const root = active()?.root;
  const window = root?.closest(".window");
  const frame = window?.parentElement;
  const { style } = echoArea;
  if (!root || !window || !frame) {
    style.left = style.bottom = style.maxWidth = "";
    return;
  }
  const box = window.getBoundingClientRect();
  const all = frame.getBoundingClientRect();
  style.left = `${box.left - all.left + 16}px`;
  style.bottom = `${all.bottom - box.bottom + (echoBottoms.get(root) ?? 16)}px`;
  style.maxWidth = `${box.width - 32}px`;
}

/**
 * Shows a reply in the echo area for a few seconds, or with `stay`, until
 * the next text. With the caller's `signal`, such as its buffer's, a late
 * reply after the signal aborted shows nowhere, and a sticky text goes when
 * the signal aborts while it still shows.
 */
export function echo(
  text: string | Node,
  stay = false,
  signal?: AbortSignal,
): void {
  if (signal?.aborted) return;
  placeEcho();
  echoArea.replaceChildren(text);
  clearTimeout(echoTimer);
  sticky?.abort();
  if (!stay) echoTimer = setTimeout(() => (echoArea.textContent = ""), 3000);
  else if (signal) {
    sticky = new AbortController();
    signal.addEventListener("abort", () => echo(""), { signal: sticky.signal });
  }
}

/** Formats the echo header for an unfinished prefix argument or key sequence. */
function formatPrefixHeader(state: KeyState): string {
  const parts: string[] = [];
  if (state.argKeys.length) parts.push(state.argKeys.join(" "));
  if (state.pending.length) parts.push(state.pending.join(" "));
  const keysText = `${parts.join(" ")}-`;
  if (!state.argKeys.length) return keysText;
  const label =
    state.arg === undefined
      ? "no argument"
      : state.arg.kind === "minus"
        ? "argument -1"
        : `argument ${state.arg.value}`;
  const note =
    !state.reading && !state.pending.length
      ? `${label}; awaiting command`
      : label;
  return `${keysText}  [${note}]`;
}

/**
 * The waiting prefix and the key sequences that can follow it, one per line
 * in columns, with the keys right-aligned in a column of their own. The
 * letters come first, then the digits, the other keys, and the keys with a
 * modifier, such as C-x.
 */
function prefixHelp(
  state: KeyState,
  next: readonly { key: string; label: string }[],
): string | Node {
  const prefix = formatPrefixHeader(state);
  return next.length ? keyList(prefix, next) : prefix;
}

/**
 * A line of text and the keys that can follow it, for the echo area: one
 * key per line in columns, in the order of prefixHelp. Avy lists its
 * actions so (avy-ui.ts).
 */
export function keyList(
  head: string,
  next: readonly { key: string; label: string }[],
): Node {
  const rank = (sequence: string) => {
    const key = sequence.split(" ")[0] ?? "";
    if (/^[a-z]$/i.test(key)) return 0;
    if (/^\d$/.test(key)) return 1;
    return /^[a-z]+-./i.test(key) ? 3 : 2;
  };
  const lines = [...next]
    .sort((a, b) => rank(a.key) - rank(b.key) || a.key.localeCompare(b.key))
    .map(
      ({ key, label }) =>
        `<li title="${esc(label)}"><span class="key">${esc(key)}</span> ${esc(label)}</li>`,
    );
  const box = document.createElement("div");
  box.className = "prefix-help";
  box.innerHTML = `<div>${esc(head)}</div><ul>${lines.join("")}</ul>`;
  return box;
}

/**
 * Runs cancel, as C-g and ESC do. A page command that takes one of their
 * keys, as a config may give the panel's edit C-g, runs it where it does not apply.
 */
export function cancel(): void {
  sharedCommands.cancel();
}

/** Runs `rename-tab` on the active page, as its key does (for Ama's tab menu). */
export function runRenameTab(): void {
  const page = active();
  if (page) run(page, "rename-tab");
  else renameTab();
}

// The tab's name. rename-tab gives the browser tab a name that shows in
// place of the page's own title, such as the conversation page's agent,
// until Robert empties it. The tab's sessionStorage keeps the name, so it
// stays on each page that the tab shows, and after a reload.

const TAB_NAME = "herdr-dashboard-tab-name";
/** The page's own title, which the tab shows without a name. */
let pageTitle = document.title;

function tabName(): string {
  try {
    return sessionStorage.getItem(TAB_NAME) ?? "";
  } catch {
    return "";
  }
}

/** Sets the page's own title. The tab shows it unless the tab has a name. */
export function showTitle(title = pageTitle): void {
  pageTitle = title;
  document.title = tabName() || title;
}

/** Asks for the tab's name in the palette. An empty name brings the page's own title back. */
function renameTab(): void {
  const current = tabName();
  const named = (typed: string): PaletteEntry | undefined => {
    const name = typed.trim();
    if (!name && !current) return undefined;
    return {
      label: name ? `Name the tab ${name}` : "Show the page's own title again",
      run: () => {
        try {
          if (name) sessionStorage.setItem(TAB_NAME, name);
          else sessionStorage.removeItem(TAB_NAME);
        } catch {
          echo("The browser keeps no name for this tab");
        }
        showTitle();
        void appBridge()
          ?.call("saved", {})
          .catch(() => {});
      },
    };
  };
  const placeholder = current
    ? `Name the tab (now ${current})`
    : "Name the tab";
  openPalette([], placeholder, { value: current, forTyped: named });
}

/**
 * Lists the snippets in the palette, and opens the picked one, or the marked
 * ones, in $EDITOR on the server's machine.
 */
async function editSnippets(): Promise<void> {
  let snippets: { name: string; file: string; key: string | null }[];
  try {
    const res = await fetch("/api/snippets");
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    ({ snippets } = await res.json());
  } catch (err) {
    return echo(
      `Reading the snippets failed: ${err instanceof Error ? err.message : err}`,
    );
  }
  if (!snippets.length)
    return echo(
      "No snippets yet. They are files in the folder snippets next to config.yaml",
    );
  const entries = snippets.map((s) => ({
    label: s.name,
    detail: s.key ?? undefined,
    file: s.file,
  }));
  openActions(
    entries,
    "Edit a snippet",
    [
      {
        label: "Open in $EDITOR",
        run: (chosen) => {
          const names = chosen.map((e) => e.label).join(", ");
          void openOnServer(
            "/api/snippets/edit",
            { files: chosen.map((e) => e.file) },
            names,
            `Opened ${names} in the editor`,
          );
        },
      },
    ],
    { resume: () => void editSnippets() },
  );
}

/**
 * The key "o" on every page: opens a web link, such as a summary's (see
 * openLink), or a file of the agent's machine with config.yaml's file-opener,
 * or last the agent's working directory `cwd` with the same opener. A page
 * passes the files and `cwd` only while config.yaml's open-files is on. With
 * several, the palette picks them, its open-in-browser (C-RET) opens them
 * with the desktop's default browser instead, and its copy-entry (M-w)
 * copies the links or the paths. `none` is the echo when there is none.
 * The list closes when the calling buffer's `signal` aborts. A page that
 * passes `follow` also lists the agent links and the note links among the
 * links (agent-links.ts): open follows the link through it, "Open in other
 * ama window" through it with `otherWindow`, open-in-browser shows the
 * agent's page or the note on the notes page in a tab of its own, and copy
 * copies the agent's name or the note link.
 */
export function openLinks(
  links: Link[],
  files: string[],
  cwd: string | null | undefined,
  machine: string,
  signal: AbortSignal,
  none = "The summary has no link or file",
  follow?: (link: string, otherWindow?: boolean) => void,
): void {
  const agentEntries = (link: Link) => {
    const raw = agentName(link.url);
    const name = agentName(link.url, machine);
    const note = noteOfLink(link.url);
    const log = logOfLink(link.url);
    if (!follow) return [];
    if (log !== null)
      return [
        {
          label: `${link.label === link.url ? "" : `${link.label}: `}log ${logTargetLabel(log)}`,
          text: link.url,
          open: () => follow(link.url),
          openOther: () => follow(link.url, true),
          browse: () => void window.open(logHref(log), "_blank", "noopener"),
        },
      ];
    if (note !== null)
      return [
        {
          label: `${link.label === link.url ? "" : `${link.label}: `}note ${note}`,
          text: link.url,
          open: () => follow(link.url),
          openOther: () => follow(link.url, true),
          browse: () => void window.open(noteHref(note), "_blank", "noopener"),
        },
      ];
    if (raw === null || name === null) return [];
    // A link to a block opens there, and names and copies its agent alone.
    const agent = raw.split("#")[0] ?? raw;
    return [
      {
        // A link whose text is the agent's ID names it once.
        label: [link.url, raw, agent].includes(link.label)
          ? agent
          : `${link.label}: ${agent}`,
        text: agent,
        open: () => follow(`ama:${name}`),
        openOther: () => follow(`ama:${name}`, true),
        browse: () =>
          void agentAddress(name).then(
            (address) => window.open(address, "_blank", "noopener"),
            (err) => echo(`Cannot open ${name}: ${errorMessage(err)}`),
          ),
      },
    ];
  };
  const entries: {
    label: string;
    text: string;
    open: () => void;
    /** An agent link's open in the other window. */
    openOther?: () => void;
    browse: () => void;
  }[] = [
    ...links.flatMap(agentEntries),
    ...webLinks(links).map((l) => ({
      // A bare address is its own label, and a link into the dashboard, such
      // as a page that an agent showed, names itself by its label alone.
      label:
        l.label === l.url
          ? l.url
          : URL.parse(l.url)?.origin === location.origin
            ? l.label
            : `${l.label}: ${l.url}`,
      text: l.url,
      open: () => openLink(l.url),
      browse: () =>
        void openOnServer(
          "/api/links/open",
          { url: new URL(l.url, location.href).href, browser: true },
          l.url,
          `Opened ${l.url} in the browser`,
        ),
    })),
    ...[...files, ...(cwd ? [cwd] : [])].map((path) => ({
      label: path,
      text: path,
      open: () => void openFileOnServer(machine, path),
      browse: () =>
        void openOnServer(
          "/api/files/open",
          { machine, path, browser: true },
          path,
          `Opened ${path} in the browser`,
        ),
    })),
  ];
  const [first, ...more] = entries;
  if (!first) echo(none);
  else if (!more.length) first.open();
  else
    openActions(
      entries,
      "Open a link or a file",
      [
        {
          label: "Open",
          run: (chosen) => {
            for (const entry of chosen) entry.open();
          },
        },
        // Another link or a file opens as with Open.
        ...(entries.some((e) => e.openOther)
          ? [
              {
                label: "Open in other ama window",
                run: (chosen: typeof entries) => {
                  for (const entry of chosen) (entry.openOther ?? entry.open)();
                },
              },
            ]
          : []),
        {
          label: "Open in the browser",
          command: "open-in-browser",
          run: (chosen) => {
            for (const entry of chosen) entry.browse();
          },
        },
        {
          label: "Copy",
          command: "copy-entry",
          run: (chosen) => void copyText(chosen.map((e) => e.text).join("\n")),
        },
      ],
      // The same links and files, also after the selection moved, as Helm resumes.
      {
        resume: () =>
          openLinks(links, files, cwd, machine, signal, none, follow),
        signal,
      },
    );
}

/** Copies links or paths, one per line, and says so in the echo area. */
export async function copyText(text: string): Promise<void> {
  try {
    await copyToClipboard(text);
    const lines = text.split("\n").length;
    echo(lines > 1 ? `Copied ${lines} lines` : `Copied ${text}`);
  } catch (err) {
    echo(`Copying failed: ${err instanceof Error ? err.message : err}`);
  }
}

/**
 * Whether a web link opens with the desktop's opener on the server's
 * machine: a link to another site, while config.yaml's open-links is
 * "desktop". The dashboard's own links always open in the browser.
 */
function opensOnDesktop(url: string): boolean {
  const target = URL.parse(url, location.href);
  return (
    savedLinksOnDesktop() &&
    target !== null &&
    target.origin !== location.origin &&
    (target.protocol === "http:" || target.protocol === "https:")
  );
}

/** Opens a web link in a new tab, or with the desktop's opener (see opensOnDesktop). */
export function openLink(url: string): void {
  if (!opensOnDesktop(url)) window.open(url, "_blank", "noopener");
  else
    void openOnServer(
      "/api/links/open",
      { url },
      url,
      `Opened ${url} on the desktop`,
    );
}

// A click on a link goes the same way as o, also with a modifier key or the
// middle button.
for (const type of ["click", "auxclick"]) {
  document.addEventListener(type, (e) => {
    const link = e.target instanceof Element && e.target.closest("a[href]");
    const button = e instanceof MouseEvent ? e.button : -1;
    if (!(link instanceof HTMLAnchorElement) || button < 0 || button > 1)
      return;
    // The browser focuses a clicked link, and then RET would open it again
    // instead of going to the page's command.
    link.blur();
    if (!opensOnDesktop(link.href)) return;
    e.preventDefault();
    openLink(link.href);
  });
}

/** Opens a file of `machine` with config.yaml's file-opener, at `line` when given. */
export function openFileOnServer(
  machine: string,
  path: string,
  line?: number,
): Promise<void> {
  const label = line ? `${path}:${line}` : path;
  return openOnServer(
    "/api/files/open",
    { machine, path, ...(line ? { line } : {}) },
    label,
    `Opened ${label}`,
  );
}

/** Asks the server to open something, and says in the echo area how it went. */
async function openOnServer(
  route: string,
  body: object,
  what: string,
  opened: string,
): Promise<void> {
  echo(`Opening ${what}…`, true);
  try {
    const res = await fetch(route, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const reply = await res.json().catch(() => undefined);
    if (!res.ok) throw new Error(reply?.error ?? `HTTP ${res.status}`);
    echo(opened);
  } catch (err) {
    echo(`Opening ${what} failed: ${err instanceof Error ? err.message : err}`);
  }
}

/** Turns the server's "Show sub-agents" switch, which every page of the dashboard follows. */
async function toggleSubAgents(): Promise<void> {
  const on = !store.settings.showSubAgents;
  try {
    const res = await fetch("/api/settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ showSubAgents: on }),
    });
    const reply = await res.json().catch(() => undefined);
    if (!res.ok) throw new Error(reply?.error ?? `HTTP ${res.status}`);
    echo(on ? "Sub-agents shown" : "Sub-agents hidden");
  } catch (err) {
    echo(`Could not change the setting: ${errorMessage(err)}`);
  }
}

// ---------------------------------------------------------------------------
// The registered pages. A page registers its key page and its root element
// with registerKeys, and gets back its keys: its selection, and its table
// with config.yaml's keys. The listeners at the end of this module run once
// per document and give each key to the active page. The echo area, the
// help, the palette, the pending prefix, C-u, the search, the marks, and
// the kill ring stay one for the document.

/** A registered page, as the document's listeners see it. */
interface Registered {
  root: HTMLElement;
  page: KeyPage<Table>;
  /** The page's table with config.yaml's keys (see bindKeys). */
  table: Table;
  /** The page's commands and the shared ones, by name. */
  commands: Record<string, (arg?: PrefixArg) => unknown>;
  select: (key: string | undefined) => void;
  place: () => Place;
  /** Aborts when the page goes. */
  signal?: AbortSignal;
}

/** The registered pages, oldest first. */
const pages: Registered[] = [];
/** The active page, which takes the keys: the one in the window that the frame marks active (frame.ts), or of a page of parts the part that has them. */
const active = (): Registered | undefined =>
  pages.find(
    (page) =>
      page.root.closest(".window.active") && (page.page.hasKeys?.() ?? true),
  );

/**
 * Runs a page's command or a shared one, as its key does, and notes it for a
 * dialog that it opens. A command that the page lacks does nothing.
 */
function run(page: Registered, command: string, arg?: PrefixArg): unknown {
  leaveRow(page, command);
  const point =
    isTextField(document.activeElement) || topModalDialog()
      ? undefined
      : page.page.point?.commands[command];
  // With other cursors, the keys of send start a new line at each, as RET
  // does in Emacs.
  const name = command === "send" && cursorsOf() ? "newline" : command;
  const act = point ?? page.commands[name];
  if (!act) return undefined;
  lastRun = { command: name, arg };
  if (name === "beginning-of-buffer" && leaveBox(name, 1)) return undefined;
  const result = atCursors(name, arg, () => act(arg));
  const edge = edgeOf(result);
  if (edge) enterBox(page, edge.command || name, edge.remaining);
  return result;
}

/** The commands besides the cursor's own that work in the page's text, and so leave a row of the question form (leaveRow). */
const TEXT_COMMANDS = new Set([
  "isearch-forward",
  "isearch-backward",
  "avy-goto-char-timer",
  "avy-goto-char-2-above",
  "avy-goto-char-2-below",
]);

/**
 * On a row of the question form, where the form's question is a part of
 * the page's text: a command of the page's cursor, a search, or avy takes
 * the keys from the row to the text, and starts at the row's option. The
 * rows keep their own keys, such as the arrows, which the form takes before
 * they come here. M-w stays on the row, so it copies the text that the
 * mouse selected.
 */
function leaveRow(page: Registered, command: string): void {
  const row = document.activeElement;
  const point = page.page.point;
  if (
    !point?.enterAt ||
    contexts()[0] !== "question" ||
    isCursorTextField(row) ||
    !(row instanceof HTMLElement) ||
    command === "kill-ring-save" ||
    !(command in point.commands || TEXT_COMMANDS.has(command))
  )
    return;
  row.blur();
  point.enterAt(row.closest(".option") ?? row);
}

/**
 * The backward moves that go on from the start of a page's prompt box into
 * the page's text above it. M-< goes on to that text's start.
 */
const UP = new Set([
  "backward-char",
  "backward-word",
  "backward-sentence",
  "backward-paragraph",
  "beginning-of-buffer",
]);

/**
 * The cursor of the page's text above the focused prompt box, when a plain
 * move may leave the box: on a page with such a cursor (KeyPage.point),
 * without a region, an active mark, or other cursors.
 */
function pointAbove(): NonNullable<KeyPage<Table>["point"]> | undefined {
  const field = document.activeElement;
  const plain =
    (field instanceof HTMLTextAreaElement ||
      field instanceof HTMLInputElement) &&
    contexts()[0] === "panel" &&
    field.selectionStart === field.selectionEnd &&
    !marksOf(field)?.active &&
    !cursorsOf();
  return plain ? active()?.page.point : undefined;
}

/**
 * A backward move at the start of a page's prompt box goes on from the end
 * of the page's text. The box keeps its text. Returns whether it left.
 */
function leaveBox(command: string, count = 1): boolean {
  const field = document.activeElement as HTMLElement | null;
  const point = pointAbove();
  if (!point || !field || pointOf(field as TextField) !== 0) return false;
  field.blur();
  point.fromPanel(command, count);
  return true;
}

/**
 * A forward move at the end of a page's text (EDGE) goes on at the start of
 * its prompt box: a move by a character or a line stops there, and a longer
 * one goes on from there.
 */
function enterBox(page: Registered, command: string, remaining = 0): void {
  if (!page.page.focusPanel?.()) return;
  const field = document.activeElement;
  // The question form takes the focus while the agent is blocked.
  if (!(field instanceof HTMLTextAreaElement)) return;
  dropSelection(field);
  field.setSelectionRange(0, 0);
  const steps =
    command === "forward-char" || command === "next-line"
      ? remaining
      : remaining + 1;
  if (steps > 0)
    sharedCommands[command as SharedCommand]?.({
      kind: "number",
      value: steps,
    });
}

/** What registerKeys gives a page. */
export interface Keys {
  /** Selects an item by its data-key. After a key move, `scroll` brings it into view. */
  select(key: string | undefined, scroll?: boolean): void;
  /**
   * Reads the items after a render, and keeps the selection (see
   * keepSelection). When the items show for the first time, the page
   * scrolls to its saved place.
   */
  updateSelection(): void;
  /** The items as the page showed them at its last render. */
  shownItems(): readonly ShownRow[];
  /** The selected item, if the page shows it. */
  selectedItem(): ShownRow | undefined;
  /**
   * Moves the selection after a key. It also takes the focus off a focused
   * button, so the next RET acts on the selected item.
   */
  moveSelection(how: Move, arg?: PrefixArg): void;
  /** C-l: scrolls the selected item to the center, the top, or the bottom. */
  recenter(): void;
  /**
   * Binds the page's commands and the palette's to config.yaml's keys. A
   * command that the keys leave out keeps the table's keys. The keys, the
   * help, and the palette read the bound tables when they need them, so a
   * change takes effect at once. It names the new keys in the root's
   * kbd[data-key] too.
   */
  bindKeys(keys: KeyConfig, paletteKeys: KeyConfig): void;
  /** The first key of the page's command `name`, with config.yaml's keys, as a menu shows it. */
  keyOf(name: string): string | undefined;
  /** All keys that bind the command `name` now, first the one that the page names. */
  keysOf(name: string): readonly string[];
  /** Runs the page's command `name`, as its key does, such as for a button of the chip line. */
  runCommand(name: string): void;
  /**
   * Names the keys of the page's commands in each kbd[data-key] of the
   * root, as they bind now, and lets each button with data-command run its
   * command as its key does. Call it after bindKeys, and again after a
   * render that made new buttons: a button that it bound keeps its one
   * listener.
   */
  showCommandKeys(): void;
}

/**
 * The page registered with a buffer's `root`, or else, on a page of parts
 * (KeyPage.hasKeys), the first part registered inside it: the Routines
 * page's Ledger, or a conversation beside the log of its branches.
 */
const pageIn = (root: HTMLElement): Registered | undefined =>
  pages.find((page) => page.root === root) ??
  pages.find((page) => root.contains(page.root));

/**
 * The place of the page in the buffer's `root` (pageIn): its selected item
 * and the scroll position of its root, or the place where it starts until
 * its items show. The frame keeps it for the buffer (frame.ts).
 */
export const placeOf = (root: HTMLElement): Place | undefined =>
  pageIn(root)?.place();

/** Whether `target` is in the panel of the page in the buffer's `root` (pageIn). */
export function inPanelOf(
  root: HTMLElement,
  target: EventTarget | null,
): boolean {
  const panel = pageIn(root)?.page.panel;
  return target instanceof Node && panel?.contains(target) === true;
}

/** Takes the focus into the prompt box of the page in the buffer's `root` (pageIn), while its panel shows (KeyPage.focusPanel). */
export function focusPanelOf(root: HTMLElement): void {
  pageIn(root)?.page.focusPanel?.();
}

/**
 * Registers a page's keys, until `signal` aborts, with the table's keys
 * until bindKeys. Call it before the page's first render. The page's items,
 * its panel, its editor, and its command keys are those inside `root`. The
 * page takes a key only where its table binds it, so every other key keeps
 * its browser meaning.
 */
export function registerKeys<T extends Table>(
  root: HTMLElement,
  page: KeyPage<T>,
  signal?: AbortSignal,
): Keys {
  // The selected item. A page marks its items as KeyPage.items says, and
  // calls updateSelection after each render that changes them.

  /** The CSS selector of the page's items. */
  const itemSelector = page.items;

  /** The place where the page starts, until its items show. */
  let savedPlace = page.place;
  /** The selected item's data-key. */
  let selected = savedPlace?.selected;

  /** The items as the last updateSelection read them. */
  let shown: ShownRow[] = [];

  const itemElements = () => [
    ...root.querySelectorAll<HTMLElement>(itemSelector),
  ];

  function readItems(): ShownRow[] {
    return itemElements().map((el) => ({
      key: el.dataset.key ?? "",
      header: "header" in el.dataset,
      waiting: "waiting" in el.dataset,
      prompt: "prompt" in el.dataset,
      group: el.dataset.group ?? "",
    }));
  }

  const shownItems = (): readonly ShownRow[] => shown;

  const selectedItem = (): ShownRow | undefined =>
    shown.find((r) => r.key === selected);

  function select(key: string | undefined, scroll = false): void {
    if (key !== selected) page.onSelect?.(key);
    selected = key;
    // The element that this marked too: it may no longer be an item, such as
    // a block that the conversation page hid. A mark of the page's own, as
    // a note's beside its block, stays.
    const elements = `${itemSelector}, [aria-current="true"]`;
    for (const el of root.querySelectorAll<HTMLElement>(elements)) {
      const on = el.dataset.key === key;
      el.classList.toggle("selected", on);
      if (on) el.setAttribute("aria-current", "true");
      else el.removeAttribute("aria-current");
      if (on && scroll) el.scrollIntoView({ block: "nearest" });
    }
  }

  function updateSelection(): void {
    const items = readItems();
    select(keepSelection(shown, items, selected));
    shown = items;
    if (savedPlace && items.length) {
      root.scrollTop = savedPlace.scrollY;
      savedPlace = undefined;
    }
  }

  function moveSelection(how: Move, arg?: PrefixArg): void {
    const count = checkedCount(arg);
    if (count === undefined) return;
    // One screen is the items in view now, less one, which stays in view.
    const view = root.getBoundingClientRect();
    const inView = itemElements().filter((el) => {
      const { top, bottom } = el.getBoundingClientRect();
      return bottom > view.top && top < view.bottom;
    }).length;
    select(move(shown, selected, how, Math.max(1, inView - 1), count), true);
    if (root.contains(document.activeElement))
      (document.activeElement as HTMLElement | null)?.blur();
  }

  /** Where C-l puts the selected item, one after the other. */
  const RECENTER = ["center", "start", "end"] as const;
  /** The last C-l: the selected item, the scroll position it left, and its place in RECENTER. */
  let recentered:
    | { key: string | undefined; scrollY: number; step: number }
    | undefined;

  /**
   * Scrolls the selected item to the center of the window, at the next C-l to
   * the top, then to the bottom, and around again, as C-l does in Emacs. The
   * cycle goes on only while the selection and the scroll position are as the
   * last C-l left them, so a move or a scroll in between starts it again at the
   * center.
   */
  function recenter(): void {
    const item = itemElements().find((el) => el.dataset.key === selected);
    if (!item) return;
    const last = recentered;
    const step =
      last && last.key === selected && last.scrollY === root.scrollTop
        ? (last.step + 1) % RECENTER.length
        : 0;
    item.scrollIntoView({ block: RECENTER[step] });
    recentered = { key: selected, scrollY: root.scrollTop, step };
  }

  // The page's keys. The bound table has the same command names as the
  // page's table.
  const registered: Registered = {
    root,
    page,
    table: withKeys(page.table, {}, appBridge() !== null),
    commands: { ...page.run, ...sharedCommands },
    select,
    place: () => {
      const extra = page.placeState?.();
      if (savedPlace) {
        const text = extra?.text ?? savedPlace.text;
        return {
          selected: savedPlace.selected,
          scrollY: savedPlace.scrollY,
          ...(savedPlace.bottom ? { bottom: true } : {}),
          ...(savedPlace.anchor ? { anchor: savedPlace.anchor } : {}),
          ...(text ? { text } : {}),
          ...(extra?.note ? { note: extra.note } : {}),
          ...(extra?.prompt ? { prompt: extra.prompt } : {}),
          ...(extra?.focus ? { focus: extra.focus } : {}),
        };
      }
      // The first item in view, from which a page of another width starts.
      const view = root.getBoundingClientRect();
      const first = itemElements().find(
        (el) => el.getBoundingClientRect().bottom > view.top,
      );
      const key = first?.dataset.key;
      return {
        selected,
        scrollY: root.scrollTop,
        ...(page.followsBottom?.() ? { bottom: true } : {}),
        ...(first && key !== undefined
          ? { anchor: { key, y: first.getBoundingClientRect().top - view.top } }
          : {}),
        ...extra,
      };
    },
    signal,
  };
  pages.push(registered);
  signal?.addEventListener("abort", () =>
    pages.splice(pages.indexOf(registered), 1),
  );

  const keysOf = (name: string): readonly string[] =>
    registered.table
      .flatMap((section) => section.commands)
      .find((c) => c.name === name)?.keys ?? [];
  const runCommand = (name: string): void => {
    resetKeys(true);
    run(registered, name);
  };
  /** Names the keys of the page's commands in each kbd[data-key] of the root, as they bind now. */
  const showKeys = (): void => {
    for (const kbd of root.querySelectorAll<HTMLElement>("kbd[data-key]"))
      kbd.textContent = keysOf(kbd.dataset.key ?? "")[0] ?? "";
  };

  /** The buttons whose click runs their command already. */
  const bound = new WeakSet<HTMLElement>();
  return {
    select,
    updateSelection,
    shownItems,
    selectedItem,
    moveSelection,
    recenter,
    bindKeys: (keys, paletteKeys) => {
      registered.table = withKeys(page.table, keys, appBridge() !== null);
      bindPaletteKeys(paletteKeys);
      showKeys();
    },
    keyOf: (name) => keysOf(name)[0],
    keysOf,
    runCommand,
    showCommandKeys: () => {
      showKeys();
      // A page calls this at each render, and its buttons outside the
      // rendered part stay: a second listener would run the command twice
      // per click (2026-12-08: one "run now" sent 45 runs).
      for (const button of root.querySelectorAll<HTMLElement>(
        "[data-command]",
      )) {
        if (bound.has(button)) continue;
        bound.add(button);
        button.addEventListener(
          "click",
          () => runCommand(button.dataset.command ?? ""),
          { signal },
        );
      }
    },
  };
}

// ---------------------------------------------------------------------------
// The open modal dialog across a reload (reload.ts). A command opens each
// dialog and the palette, so the new code opens it again with the command
// that opened it, and then gives it back its fields, or the palette its
// typed words and active entry. A dialog that a click opened has no command
// and stays closed.

/** The command of the current key or click, if it ran one. */
let lastRun: { command: string; arg?: PrefixArg } | undefined;
/** The command that opened the modal dialog that opened last. */
let opener: { dialog: string; command: string; arg?: PrefixArg } | undefined;

// Each key and click starts afresh, so a dialog that opens without a
// command, such as the snippet list of TAB, takes no older command along.
for (const type of ["keydown", "pointerdown"]) {
  addEventListener(
    type,
    () => {
      lastRun = undefined;
    },
    { capture: true },
  );
}
/** Modal dialogs that already have their backdrop-dismiss listeners. */
const wiredDialogs = new WeakSet<HTMLDialogElement>();

/**
 * Dismisses a modal dialog on a click or tap on its backdrop. The click
 * listener sits on the dialog itself so iOS Safari treats taps on the
 * backdrop as clickable, and requiring pointerdown on the backdrop keeps a
 * drag out of the dialog from closing it.
 */
function wireBackdropDismiss(dialog: HTMLDialogElement): void {
  if (wiredDialogs.has(dialog)) return;
  wiredDialogs.add(dialog);
  let down: Point | null = null;
  dialog.addEventListener("pointerdown", (e) => {
    const point = { x: e.clientX, y: e.clientY };
    down =
      dialog.matches(":modal") &&
      e.isPrimary &&
      e.button === 0 &&
      e.target === dialog &&
      outsideBox(dialog.getBoundingClientRect(), point)
        ? point
        : null;
  });
  dialog.addEventListener("pointercancel", () => {
    down = null;
  });
  dialog.addEventListener("close", () => {
    down = null;
  });
  dialog.addEventListener("click", (e) => {
    const start = down;
    down = null;
    if (!start || !dialog.matches(":modal") || e.target !== dialog) return;
    const up = { x: e.clientX, y: e.clientY };
    if (!backdropDismiss(dialog.getBoundingClientRect(), start, up)) return;
    if (dialog === paletteDialog) closePalette();
    else dialog.close("");
  });
}

/** Open modal dialogs in stacking order, topmost last. */
const modalStack: HTMLDialogElement[] = [];

/** The topmost open modal dialog, or null when none is open. */
function topModalDialog(): HTMLDialogElement | null {
  const open = [
    ...document.querySelectorAll<HTMLDialogElement>("dialog:modal"),
  ];
  if (!open.length) {
    modalStack.length = 0;
    return null;
  }
  const openSet = new Set(open);
  for (let i = modalStack.length - 1; i >= 0; i--)
    if (!openSet.has(modalStack[i] as HTMLDialogElement))
      modalStack.splice(i, 1);
  for (const dialog of open)
    if (!modalStack.includes(dialog)) modalStack.push(dialog);
  return modalStack[modalStack.length - 1] ?? null;
}

new MutationObserver((records) => {
  for (const { target } of records) {
    if (target instanceof HTMLDialogElement && target.matches(":modal")) {
      const idx = modalStack.indexOf(target);
      if (idx >= 0) modalStack.splice(idx, 1);
      modalStack.push(target);
      resetKeys(false);
      modalKeyState = EMPTY_KEY_STATE;
      opener = lastRun && { dialog: target.id, ...lastRun };
      wireBackdropDismiss(target);
    } else if (target instanceof HTMLDialogElement && !target.open) {
      const idx = modalStack.indexOf(target);
      if (idx >= 0) modalStack.splice(idx, 1);
      modalKeyState = EMPTY_KEY_STATE;
    }
  }
}).observe(document.body, { subtree: true, attributeFilter: ["open"] });

interface SavedDialog {
  dialog: string;
  command: string;
  arg?: PrefixArg | boolean;
  fields: Field[];
  palette: PaletteState | null;
}

/** Decodes a saved dialog's prefix argument, also legacy boolean values across a live reload. */
function decodeSavedArg(value: unknown): PrefixArg | undefined {
  if (value === true) return { kind: "universal", value: 4 };
  if (!value || typeof value !== "object") return undefined;
  const raw = value as Partial<PrefixArg>;
  if (raw.kind === "minus") return { kind: "minus" };
  if (
    (raw.kind === "universal" || raw.kind === "number") &&
    typeof raw.value === "number" &&
    Number.isFinite(raw.value)
  )
    return { kind: raw.kind, value: raw.value };
  return undefined;
}

saveOnReload("dialog", (): SavedDialog | null => {
  const open = topModalDialog();
  if (!open || !opener || opener.dialog !== open.id) return null;
  const palette = open === paletteDialog;
  return {
    ...opener,
    fields: palette ? [] : fieldsOf(open),
    palette: palette ? paletteState() : null,
  };
});

/**
 * Opens the modal dialog that the last reload found open, with the active
 * page's command, and then puts the focus back where it was. A page calls it
 * once with its root, when it shows what the dialog's command needs, such
 * as the selected item and the panel.
 */
export async function restoreDialog(root: HTMLElement): Promise<void> {
  const page = active();
  // Only the active window's buffer had the dialog and the focus.
  if (page?.root !== root) return;
  const saved = savedPart<SavedDialog | null>("dialog");
  const dialog = saved && inBuffer(root, saved.dialog);
  const command = saved && page?.commands[saved.command];
  if (saved && page && command && dialog instanceof HTMLDialogElement) {
    if (saved.palette) resumeOnOpen(saved.palette);
    run(page, saved.command, decodeSavedArg(saved.arg));
    // A command may first ask the server, as the Close dialog does.
    for (let waited = 0; !dialog.open && waited < 3_000; waited += 50)
      await new Promise((resolve) => setTimeout(resolve, 50));
    if (dialog.open) fillFields(dialog, saved.fields);
  }
  restoreFocus(root);
}

// ---------------------------------------------------------------------------
// The help. It shows the page's table and the palette's as they are when
// the help opens.

const help = document.createElement("dialog");
help.id = "help";
help.className = "modal help";
help.setAttribute("aria-labelledby", "help-title");
help.innerHTML = `
  <form method="dialog" class="panel-head">
    <strong id="help-title">Keys</strong>
    <button type="submit" aria-label="Close">✕</button>
  </form>
  <input id="help-filter" type="search" placeholder="Filter keys, commands, sections…" aria-label="Filter keys" spellcheck="false" autocomplete="off" autofocus />
  <div id="help-body" tabindex="-1">
    <div id="help-sections"></div>
    <p id="help-empty" class="muted" hidden>No matching keys.</p>
    <div id="help-notes"></div>
  </div>`;
document.body.append(help);
const helpFilter = help.querySelector("#help-filter") as HTMLInputElement;
const helpBody = help.querySelector("#help-body") as HTMLDivElement;
const helpSections = help.querySelector("#help-sections") as HTMLDivElement;
const helpEmpty = help.querySelector("#help-empty") as HTMLParagraphElement;
const helpNotes = help.querySelector("#help-notes") as HTMLDivElement;

const NOTES = [
  "Prefix arguments: C-u (4, C-u C-u 16), C-1 to C-9, or M--. While entering an argument, plain digits 0-9 and - after C-u extend it; C-u after digits finishes entry (e.g. C-3 C-u 5 inserts 555); C-g or ESC cancels.",
  "In a search field, RET goes back to the list and keeps the search.",
  "C-n works only in a Chrome app window: browsers keep it for a new window. n and ↓ work everywhere.",
  "In the agent panel, C-w kills only in a Chrome app window. Other windows close the tab on C-w, and the browser may ask first.",
];

let helpTable: Table = [];
let helpAllNotes: string[] = [];

/** Escapes `text` for HTML and marks each run matched by `query` (or exact `phrase`). */
function markHtml(text: string, query: string, phrase?: string): string {
  if (phrase) {
    const lower = text.toLowerCase();
    if (lower.length !== text.length) return esc(text);
    let out = "";
    let at = 0;
    for (
      let hit = lower.indexOf(phrase);
      hit >= 0;
      hit = lower.indexOf(phrase, at)
    ) {
      if (hit > at) out += esc(text.slice(at, hit));
      out += `<mark>${esc(text.slice(hit, hit + phrase.length))}</mark>`;
      at = hit + phrase.length;
    }
    return at === 0 ? esc(text) : out + esc(text.slice(at));
  }
  if (!query.trim()) return esc(text);
  return matchRuns(text, query)
    .map(({ text: run, match }) =>
      match ? `<mark>${esc(run)}</mark>` : esc(run),
    )
    .join("");
}

function renderHelp(): void {
  const query = helpFilter.value;
  const { sections, notes, keyPhrase } = filterHelp(
    helpTable,
    helpAllNotes,
    query,
  );
  helpSections.innerHTML = sections
    .map(({ title, commands }) => {
      const items = commands.map(
        ({ label, keys }) =>
          `<dt>${keys.map((k) => `<kbd>${markHtml(k, query, keyPhrase)}</kbd>`).join(" ")}</dt><dd>${markHtml(label, query, keyPhrase)}</dd>`,
      );
      return `<section><h3>${markHtml(title, query, keyPhrase)}</h3><dl>${items.join("")}</dl></section>`;
    })
    .join("");
  helpNotes.innerHTML = notes
    .map((n) => `<p class="muted">${markHtml(n, query, keyPhrase)}</p>`)
    .join("");
  helpEmpty.hidden = sections.length > 0 || notes.length > 0;
}

helpFilter.addEventListener("input", () => {
  renderHelp();
  helpBody.scrollTop = 0;
});

function showHelp(table: Table, note: string | undefined): void {
  helpTable = table;
  helpAllNotes = [note, ...NOTES].filter((n): n is string => Boolean(n));
  helpFilter.value = "";
  renderHelp();
  help.showModal();
  helpBody.scrollTop = 0;
  helpFilter.focus();
}

/** Handles keys while the help modal is open. Returns whether it took the key. */
function helpKey(name: string): boolean {
  const inFilter = document.activeElement === helpFilter;
  // The keys of cancel always close the help, also a cancel key that the list
  // binds to a command of its own, as a config may bind C-g there. The key of
  // help (such as ?) closes it unless it types into a non-empty filter.
  const helpToggle =
    commandOf(name, ["list"]) === "help" &&
    (!inFilter || !helpFilter.value || !typesText(name));
  if (helpToggle || quits(name)) {
    help.close();
    return true;
  }
  if (name === "PgDn" || name === "PgUp") {
    helpBody.scrollBy({
      top: (name === "PgDn" ? 1 : -1) * helpBody.clientHeight * 0.85,
    });
    return true;
  }
  if (!inFilter && (name === "/" || name === "C-s")) {
    helpFilter.focus();
    helpFilter.select();
    return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// The keys

/** Whether keys in the element type text: a text-like input, a textarea, a select, or editable content. */
function isTextField(el: Element | null): boolean {
  return (
    el instanceof HTMLElement &&
    (el.matches("input:not([type=checkbox]), textarea, select") ||
      el.isContentEditable)
  );
}

/** The focused search field, such as the overview's, or null. */
function searchField(): HTMLInputElement | null {
  const focus = document.activeElement;
  return focus instanceof HTMLInputElement && focus.type === "search"
    ? focus
    : null;
}

/** Whether text is selected, in the focused field or on the page. */
function hasSelectedText(): boolean {
  const focus = document.activeElement;
  if (focus instanceof HTMLInputElement || focus instanceof HTMLTextAreaElement)
    return focus.selectionStart !== focus.selectionEnd;
  return !(document.getSelection()?.isCollapsed ?? true);
}

type TextField = HTMLInputElement | HTMLTextAreaElement;

/** The focused text field, with its text and selection. */
interface Cursor {
  field: TextField;
  value: string;
  start: number;
  end: number;
}

/** Whether `el` is a text input or textarea with a character selection cursor. */
function isCursorTextField(el: Element | null): el is TextField {
  return (
    (el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement) &&
    el.selectionStart !== null &&
    el.selectionEnd !== null
  );
}

/** Whether `el` is an editable text input or textarea that accepts text edits. */
function isEditableTextField(el: Element | null): el is TextField {
  return isCursorTextField(el) && !el.readOnly && !el.disabled;
}

/**
 * A command of EDITING. It acts on the focused text field, if the field has
 * a cursor: some inputs, such as checkboxes, have none.
 */
function onCursor(
  change: (at: Cursor, arg?: PrefixArg) => unknown,
): (arg?: PrefixArg) => unknown {
  return (arg) => {
    const field = document.activeElement;
    if (!isCursorTextField(field)) return;
    const start = field.selectionStart ?? 0;
    const end = field.selectionEnd ?? 0;
    return change({ field, value: field.value, start, end }, arg);
  };
}

/** The cursor: the end of the selection that moves, as Emacs's point. */
function pointOf(field: TextField): number {
  const point =
    field.selectionDirection === "backward"
      ? field.selectionStart
      : field.selectionEnd;
  return point ?? 0;
}

/**
 * Drops a text field's selection and leaves the cursor where it was. It
 * turns the region off, as C-g does in Emacs.
 */
function dropSelection(field: TextField): void {
  const point = pointOf(field);
  field.setSelectionRange(point, point);
  const marks = fieldMarks.get(field);
  if (marks) marks.active = false;
}

// ---------------------------------------------------------------------------
// The mark of config.yaml's emacs-selection, as in Emacs's
// transient-mark-mode. Each text field has its own mark and mark ring.
// While the mark is active, the field's selection runs from the mark to the
// cursor, and each move keeps it so. Typed text replaces the region, as the
// browser does, like Emacs's delete-selection-mode.

interface Marks {
  /** The mark first, then the mark ring, newest first. */
  marks: number[];
  /** Whether the region is active, so that the moves select from the mark. */
  active: boolean;
  /** The field's text as the marks last saw it. */
  value: string;
}

/** Emacs's mark-ring-max. */
const MARK_RING = 16;
const fieldMarks = new WeakMap<TextField, Marks>();

/**
 * The field's marks. A text that changed without an edit, as when the panel
 * shows another agent's draft, drops them.
 */
function marksOf(field: TextField): Marks | undefined {
  const marks = fieldMarks.get(field);
  return marks?.value === field.value ? marks : undefined;
}

/** Whether the focused text field has an active mark. */
function markActive(): boolean {
  const field = document.activeElement;
  const text =
    field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement;
  return text && marksOf(field)?.active === true;
}

/** Sets the mark, pushes the old one onto the ring, and activates the region, or with `active` false leaves it off. */
function pushMark(field: TextField, at: number, active = true): void {
  const old = marksOf(field)?.marks ?? [];
  fieldMarks.set(field, {
    marks: [at, ...old].slice(0, MARK_RING + 1),
    active,
    value: field.value,
  });
}

/**
 * Sets the mark where text goes in, without the region, as Emacs's yank
 * does, so C-x C-x and C-u C-SPC go back there. The input listener below
 * keeps the mark at the start of the inserted text.
 */
export function markInsertion(
  field: TextField,
  at = field.selectionStart ?? 0,
): void {
  if (!savedEmacsSelection() || field.readOnly || field.disabled) return;
  const old = marksOf(field);
  if (old && old.marks[0] === at) {
    old.active = false;
    return;
  }
  pushMark(field, at, false);
}

// Each paste reaches its field as a paste event first: C-v, the browser's
// menu, and C-y and M-y (insertKill below).
document.addEventListener(
  "paste",
  (e) => {
    const field = e.target;
    if (
      field instanceof HTMLInputElement ||
      field instanceof HTMLTextAreaElement
    )
      markInsertion(field);
  },
  true,
);

/** Puts the cursor at `to`, and with an active mark selects from the mark to there. */
function setPoint(field: TextField, to: number): void {
  const marks = marksOf(field);
  const mark = marks?.active ? marks.marks[0] : undefined;
  if (mark === undefined) field.setSelectionRange(to, to);
  else {
    const direction = to < mark ? "backward" : "forward";
    field.setSelectionRange(Math.min(mark, to), Math.max(mark, to), direction);
  }
}

// The marks follow each edit, as Emacs's markers do: one after the edited
// text moves with it, and one inside it goes to its start. An edit turns the
// region off.
document.addEventListener("input", (e) => {
  const field = e.target as TextField;
  const marks = fieldMarks.get(field);
  if (!marks) return;
  marks.marks = marks.marks.map(follow(marks.value, field.value));
  marks.value = field.value;
  marks.active = false;
});

// A click puts the cursor elsewhere, ends a search, cancels unfinished keys, and turns the region off.
document.addEventListener("pointerdown", (e) => {
  resetKeys(true);
  endSearch();
  const marks = fieldMarks.get(e.target as TextField);
  if (marks) marks.active = false;
});

/** A mark command: it does nothing without emacs-selection. */
function onMark(
  change: (at: Cursor, arg?: PrefixArg) => unknown,
): (arg?: PrefixArg) => unknown {
  return onCursor((at, arg) =>
    savedEmacsSelection() ? change(at, arg) : PASS,
  );
}

/**
 * After a select command: an active mark goes to the start of the
 * selection, so the moves after it go on selecting. Without one, the
 * command activates none, and a move ends the selection, as in a browser:
 * only C-SPC starts the region.
 */
function markSelection(field: TextField): void {
  const marks = marksOf(field);
  if (marks?.active) marks.marks[0] = field.selectionStart ?? 0;
}

/**
 * A move of EDITING: `to` gives the new cursor. With an active mark, it
 * moves from the cursor alone and selects from the mark.
 */
function onMove(
  to: (at: Cursor, arg?: PrefixArg) => number,
): (arg?: PrefixArg) => unknown {
  return onCursor((at, arg) => {
    const point = pointOf(at.field);
    const from = marksOf(at.field)?.active
      ? { ...at, start: point, end: point }
      : at;
    setPoint(at.field, to(from, arg));
  });
}

/** The start of the line that holds the index. */
function lineStart(value: string, index: number): number {
  return value.slice(0, index).lastIndexOf("\n") + 1;
}

/** The end of the line that holds the index, before its line break. */
function lineEnd(value: string, index: number): number {
  const end = value.indexOf("\n", index);
  return end === -1 ? value.length : end;
}

/**
 * Where the cursor goes one line down or up, and on the last or the first
 * line to the end or the start of the text, as Emacs does. Chrome moves it
 * by lines on screen, as the arrow keys do. Firefox moves no cursor in a
 * text field this way, so there it moves by lines of the text and keeps the
 * column.
 */
function lineMove(at: Cursor, direction: "forward" | "backward"): number {
  // With an active mark, the move starts from the cursor alone.
  if (at.start === at.end) at.field.setSelectionRange(at.start, at.start);
  getSelection()?.modify("move", direction, "line");
  const { selectionStart, selectionEnd } = at.field;
  if (selectionStart !== at.start || selectionEnd !== at.end)
    return selectionStart ?? at.start;
  const backward = direction === "backward";
  const to = textLine(at.value, at.start, backward ? -1 : 1);
  return to ?? (backward ? 0 : at.value.length);
}

const isBlank = (value: string, index: number) =>
  value.slice(lineStart(value, index), lineEnd(value, index)).trim() === "";

/**
 * The end of the paragraph that holds the index, or from a blank line of
 * the next one. Blank lines part paragraphs, as in Emacs.
 */
function paragraphEnd(value: string, index: number): number {
  let i = index;
  while (i < value.length && isBlank(value, i)) i = lineEnd(value, i) + 1;
  let end = lineEnd(value, i);
  while (end < value.length && !isBlank(value, end + 1))
    end = lineEnd(value, end + 1);
  return end;
}

/** The start of the paragraph that holds the index. */
function paragraphStart(value: string, index: number): number {
  let start = lineStart(value, index);
  while (start > 0 && !isBlank(value, start - 1))
    start = lineStart(value, start - 1);
  return start;
}

/**
 * One character on from the index, or back with a step of -1. The two code
 * units of a character such as an emoji move as one.
 */
function charMove(value: string, index: number, step: 1 | -1): number {
  let i = Math.min(Math.max(index + step, 0), value.length);
  const low = value.charCodeAt(i);
  if (low >= 0xdc00 && low <= 0xdfff) i += step;
  return i;
}

/**
 * Where sentences end in the text: after ".", "?", or "!" and any closing
 * quotes or brackets, before a space or the text's end. One space after the
 * period is enough, unlike Emacs's default.
 */
function sentenceEnds(text: string): number[] {
  return [...text.matchAll(/[.?!][)\]"'”’]*(?=\s|$)/g)].map(
    (found) => found.index + found[0].length,
  );
}

/**
 * The end of the sentence after the index, where Emacs's M-e stops. A
 * paragraph's end ends its last sentence.
 */
export function sentenceEnd(value: string, index: number): number {
  let i = index;
  while (i < value.length && /\s/.test(value[i] ?? "")) i++;
  const end = paragraphEnd(value, i);
  const [first] = sentenceEnds(value.slice(i, end));
  return first === undefined ? end : i + first;
}

/**
 * The start of the sentence before the index, where Emacs's M-a stops. A
 * paragraph's start starts its first sentence.
 */
export function sentenceStart(value: string, index: number): number {
  let i = index;
  while (i > 0 && /\s/.test(value[i - 1] ?? "")) i--;
  const start = paragraphStart(value, i);
  let to = start;
  for (const end of sentenceEnds(value.slice(start, i))) {
    let next = start + end;
    while (next < i && /\s/.test(value[next] ?? "")) next++;
    if (next < i) to = next;
  }
  return to;
}

/**
 * The last kill. Kills in a row add up, as in Emacs, so C-k C-k takes a
 * whole line. A kill adds to the last one when it starts where that one did
 * and the text is as that one left it.
 */
let killed = { text: "", value: "", start: -1 };

/**
 * A kill: its text, and the images that another program put on the
 * clipboard with it, such as a screenshot, by their IDs in the ring's
 * IndexedDB (onImages).
 */
interface Kill {
  text: string;
  images: string[];
}

const textKill = (text: string): Kill => ({ text, images: [] });

const sameKill = (a: Kill | undefined, b: Kill | undefined) =>
  a?.text === b?.text && a?.images.join() === b?.images.join();

/**
 * The kill ring, as in Emacs: the kills, newest first, and `at`, the one
 * that C-y inserts. A kill goes to the front and C-y then inserts it. M-y
 * right after a C-y puts the next older kill in place of the inserted text
 * and moves `at` there, so the next C-y inserts that one too. `seen` is
 * what the clipboard held when a page last wrote or read it: content that
 * differs came from another program. All tabs share the ring through
 * localStorage, as an Emacs's buffers share theirs, and it lasts through a
 * reload.
 */
interface KillRing {
  kills: Kill[];
  at: number;
  seen?: Kill;
}

const KILL_RING = "kill-ring";
/** Emacs's kill-ring-max. */
const KILL_RING_MAX = 120;
/**
 * The most characters that the ring keeps, so that the drafts in
 * localStorage keep room. lessismore: the newest kill stays even when it
 * alone is longer, so C-y can insert it. Revisit when a kill that large
 * crowds out a draft.
 */
const KILL_RING_CHARS = 500_000;
/**
 * The most images that the ring keeps. A screenshot takes megabytes, more
 * than localStorage holds, so the images live in IndexedDB. Older kills
 * with images drop out of the ring.
 */
const KILL_RING_IMAGES = 10;
let ring: KillRing = { kills: [], at: 0 };
/** Whether the ring is in localStorage. After a failed write, the page keeps it to itself. */
let shared = true;

/** A kill as the ring saved it. Older pages saved its text alone. */
function savedKill(value: unknown): Kill | undefined {
  if (typeof value === "string") return textKill(value);
  const { text, images } = (value ?? {}) as Partial<Kill>;
  return typeof text === "string" &&
    Array.isArray(images) &&
    images.every((id) => typeof id === "string")
    ? { text, images }
    : undefined;
}

/** The ring as the tabs last saved it. */
function killRing(): KillRing {
  if (!shared) return ring;
  let saved: { kills?: unknown; at?: unknown; seen?: unknown } | null;
  try {
    saved = JSON.parse(localStorage.getItem(KILL_RING) ?? "null");
  } catch {
    // Storage is unavailable: the ring lives in this page only.
    return ring;
  }
  const kills = Array.isArray(saved?.kills) ? saved.kills.map(savedKill) : [];
  const at = saved?.at;
  if (
    kills.every((kill) => kill !== undefined) &&
    typeof at === "number" &&
    Number.isInteger(at) &&
    at >= 0 &&
    at < Math.max(kills.length, 1)
  )
    ring = { kills, at, seen: savedKill(saved?.seen) };
  else ring = { kills: [], at: 0 };
  return ring;
}

/** Saves the newest kills that fit the limits, `at`, and what the clipboard held. */
function saveKillRing(all: Kill[], at: number, seen = ring.seen): void {
  const kills: Kill[] = [];
  let chars = 0;
  let images = 0;
  for (const kill of all.slice(0, KILL_RING_MAX)) {
    chars += kill.text.length;
    if (kills.length && chars > KILL_RING_CHARS) break;
    images += kill.images.length;
    if (kills.length && kill.images.length && images > KILL_RING_IMAGES)
      continue;
    kills.push(kill);
  }
  ring = { kills, at: Math.max(0, Math.min(at, kills.length - 1)), seen };
  if (all.some((kill) => kill.images.length && !kills.includes(kill)))
    void pruneImages();
  if (!shared) return;
  try {
    localStorage.setItem(KILL_RING, JSON.stringify(ring));
  } catch {
    shared = false;
  }
}

let imageDb: Promise<IDBDatabase> | undefined;

/** Runs `use` on the store of the ring's images, and resolves once its transaction is done. */
async function onImages(
  mode: IDBTransactionMode,
  use: (images: IDBObjectStore) => void,
): Promise<void> {
  imageDb ??= new Promise((resolve, reject) => {
    const open = indexedDB.open(KILL_RING, 1);
    open.onupgradeneeded = () => open.result.createObjectStore("images");
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error);
  });
  const transaction = (await imageDb).transaction("images", mode);
  use(transaction.objectStore("images"));
  await new Promise((resolve, reject) => {
    transaction.oncomplete = resolve;
    transaction.onabort = () => reject(transaction.error);
  });
}

/** An image's ID: the SHA-256 of its bytes, so the same image is one kill. */
async function imageId(blob: Blob): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", await blob.arrayBuffer());
  return Array.from(new Uint8Array(hash), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

/** A kill's images. Those that are gone, as after a failed store, are left out. */
async function loadImages(kill: Kill): Promise<File[]> {
  const files: File[] = [];
  if (!kill.images.length) return files;
  await onImages("readonly", (images) => {
    for (const id of kill.images) {
      const get = images.get(id);
      get.onsuccess = () => {
        const blob: unknown = get.result;
        if (blob instanceof Blob)
          files.push(new File([blob], "clipboard", { type: blob.type }));
      };
    }
  }).catch(() => {});
  return files;
}

/**
 * Deletes the images that no kill holds. It reads the ring after the
 * store's keys, and a page saves a kill before its images, so it keeps the
 * images of a kill that another tab adds meanwhile.
 */
function pruneImages(): Promise<void> {
  return onImages("readwrite", (images) => {
    const ids = images.getAllKeys();
    ids.onsuccess = () => {
      const kept = new Set(killRing().kills.flatMap((kill) => kill.images));
      for (const id of ids.result) if (!kept.has(String(id))) images.delete(id);
    };
  }).catch(() => {});
}

/**
 * Reads the clipboard's text and images. Content that the page did not see
 * there last, such as another program's or a C-c's, goes into the ring, as
 * with Emacs's interprogram-paste-function: at the front, or with `behind`
 * right behind the front kill, which the page is about to put on the
 * clipboard. Chrome asks once for the permission to read the clipboard, and
 * Firefox shows a Paste button for text that another program copied.
 */
async function takeClipboard(behind = false): Promise<void> {
  const content = textKill("");
  const blobs = new Map<string, Blob>();
  for (const item of await navigator.clipboard.read())
    for (const type of item.types) {
      const blob = await item.getType(type);
      if (type === "text/plain") content.text = await blob.text();
      else if (type.startsWith("image/")) {
        const id = await imageId(blob);
        content.images.push(id);
        blobs.set(id, blob);
      }
    }
  const { kills, seen } = killRing();
  if (!content.text && !blobs.size) return;
  if (sameKill(content, seen) || sameKill(content, kills[0])) return;
  const place = behind ? 1 : 0;
  saveKillRing(
    [...kills.slice(0, place), content, ...kills.slice(place)],
    0,
    content,
  );
  if (blobs.size)
    await onImages("readwrite", (images) => {
      for (const [id, blob] of blobs) images.put(blob, id);
    });
}

/**
 * Whether the page may read the clipboard without asking, as Chrome lets it
 * after the first C-y. Firefox would show its Paste button each time.
 */
const mayReadClipboard = () =>
  navigator.permissions
    // TypeScript's DOM types lack Chrome's name, and Firefox refuses it.
    .query({ name: "clipboard-read" as PermissionName })
    .then((permission) => permission.state === "granted")
    .catch(() => false);

/**
 * The page's writes of the clipboard, one after another. C-y waits for
 * them, so that it reads the last one. Writing needs no permission.
 */
let copying = Promise.resolve();

/**
 * Puts the front kill's text on the clipboard. Where the page may read the
 * clipboard without asking, what another program put there first goes
 * into the ring behind that kill, as with Emacs's
 * save-interprogram-paste-before-kill. So a kill keeps a screenshot that
 * came while the page had the focus. Rejects when the browser refuses the
 * clipboard.
 */
function writeClipboard(text: string): Promise<void> {
  const write = copying.then(async () => {
    if (await mayReadClipboard()) await takeClipboard(true).catch(() => {});
    await navigator.clipboard.writeText(text);
    const { kills, at } = killRing();
    saveKillRing(kills, at, textKill(text));
  });
  copying = write.catch(() => {});
  return write;
}

/**
 * Puts a kill's text at the front of the ring, or with `append` in place of
 * the newest kill, which it extends, and on the clipboard, as Emacs does.
 */
function keepKill(kill: typeof killed, append: boolean): void {
  // During a run at each cursor, the cursor keeps its kill, and the ring
  // gets all of them after the run (forEachCursor).
  if (replaying) {
    cursorKilled = kill.text;
    return;
  }
  killed = kill;
  const kills = killRing().kills.slice(append ? 1 : 0);
  saveKillRing([textKill(kill.text), ...kills], 0);
  writeClipboard(kill.text).catch((err) => echo(`Could not copy: ${err}`));
}

/**
 * A copy by a page's own command, as of a block, a region of a block's
 * text, a quote, or an ID: the text goes on the clipboard and to the front
 * of the kill ring, as M-w's does in Emacs. So C-y puts it in, and M-y the
 * copies before it. Rejects when the browser refuses the clipboard.
 */
export function copyToClipboard(text: string): Promise<void> {
  const { kills, at } = killRing();
  if (!sameKill(textKill(text), kills[0]))
    saveKillRing([textKill(text), ...kills], 0);
  else if (at !== 0) saveKillRing(kills, 0);
  return writeClipboard(text);
}

/**
 * Copies any non-empty browser text selection to the kill ring and clipboard,
 * collapses it, and echoes a confirmation. Returns whether text was selected.
 */
export function copyDomSelection(): boolean {
  const selection = document.getSelection();
  const text =
    selection && !selection.isCollapsed
      ? (selectedMarkdown(selection) ?? String(selection))
      : "";
  if (!selection || !text) return false;
  killed.start = -1;
  void copyToClipboard(text).then(
    () => echo(`Copied ${text.length.toLocaleString("en-US")} characters`),
    (err) => echo(`Could not copy: ${errorMessage(err)}`),
  );
  if (selection.focusNode)
    selection.collapse(selection.focusNode, selection.focusOffset);
  else selection.removeAllRanges();
  return true;
}

/**
 * The clipboard's content goes into the ring when it may come from
 * elsewhere: when the page gets the focus back, as after a copy in another
 * program, after a copy or a cut in the page, and before the page writes
 * the clipboard (writeClipboard).
 * lessismore: a copy or a cut by the browser, as C-c's, replaces what
 * another program copied while the page had the focus before the page can
 * read it. Revisit when that shows up in use.
 */
async function keepClipboard(): Promise<void> {
  if (await mayReadClipboard()) await takeClipboard().catch(() => {});
}
addEventListener("focus", () => void keepClipboard());
// The browser writes the clipboard after the event.
for (const type of ["copy", "cut"])
  document.addEventListener(type, () => setTimeout(keepClipboard));
// A copy of text in a prompt or a reply gives its Markdown, as M-w's does.
// lessismore: the clipboard gets no HTML then, so a rich editor pastes the
// Markdown as text. Revisit when Robert pastes such copies into one.
document.addEventListener("copy", (event) => {
  const text = selectedMarkdown(document.getSelection());
  if (text === null || !event.clipboardData) return;
  event.clipboardData.setData("text/plain", text);
  event.preventDefault();
});

/**
 * Deletes the text from `start` to `end` and keeps it for C-y. A kill after
 * the last one adds its text at the end, and a kill before it, such as
 * M-Backspace's, at the start.
 */
function kill(at: Cursor, start: number, end: number): void {
  if (start === end) return;
  const text = at.value.slice(start, end);
  // Another tab's kill, or content from the clipboard, at the front of the
  // ring starts a new kill.
  const same =
    at.value === killed.value &&
    sameKill(killRing().kills[0], textKill(killed.text));
  // During a run at each cursor, the cursor's own last kill.
  const last = replaying ? cursorKill : same ? killed : null;
  const after = last !== null && start === last.start;
  const before = last !== null && end === last.start;
  at.field.setSelectionRange(start, end);
  document.execCommand("delete");
  keepKill(
    {
      text: after ? last.text + text : before ? text + last.text : text,
      value: at.field.value,
      start,
    },
    after || before,
  );
}

/**
 * Counts the commands: the keys, also typed characters and so a chord's
 * first key, but not a key that starts a sequence, and the clicks. So M-y knows whether a yank came right
 * before it, as Emacs's last-command does.
 */
let commandCount = 0;
document.addEventListener("pointerdown", () => commandCount++, true);

/**
 * The last yank: its field, its kill, the text that went in before the
 * cursor, and its command's count. M-y right after it replaces that text,
 * while the text still sits before the cursor.
 */
let yanked:
  | { field: TextField; kill: Kill; text: string; count: number }
  | undefined;

/** The C-y that waits for the clipboard. M-y waits for it in turn. */
let yanking = Promise.resolve();

/**
 * Inserts a kill as C-v does: it sends the field a paste event with the
 * text and the images, so that the prompt box takes an image as an
 * attachment, and inserts the text if no listener took the event. Returns
 * the text that went in, as the prompt box's placeholder of an image.
 */
function insertKill(field: TextField, text: string, images: File[]): string {
  const start = field.selectionStart ?? 0;
  const data = new DataTransfer();
  data.setData("text/plain", text);
  for (const image of images) data.items.add(image);
  // It bubbles as a real paste does, so that it goes in at each cursor.
  const event = new ClipboardEvent("paste", {
    clipboardData: data,
    bubbles: true,
    cancelable: true,
  });
  if (field.dispatchEvent(event))
    document.execCommand("insertText", false, text);
  return field.value.slice(start, field.selectionEnd ?? start);
}

/**
 * C-y: inserts the kill at the ring's `at`, with its images. Without the
 * clipboard, it inserts the ring's kill all the same.
 */
async function yank(field: TextField): Promise<void> {
  const count = commandCount;
  let failed: unknown;
  await copying;
  try {
    await takeClipboard();
  } catch (err) {
    failed = err;
  }
  const { kills, at } = killRing();
  const kill = kills[at];
  const images = kill ? await loadImages(kill) : [];
  if (document.activeElement !== field) return;
  if (!kill)
    return echo(
      failed ? `Could not read the clipboard: ${failed}` : "Kill ring is empty",
    );
  yanked = { field, kill, text: insertKill(field, kill.text, images), count };
}

/**
 * M-y: right after a C-y or an M-y, puts the next older kill in place of
 * the inserted text, and after the oldest the newest, and moves the ring's
 * `at` there. Else it lists the kills in the palette, with the clipboard's
 * new content, and inserts the picked one and moves `at` to it, as Emacs's
 * yank-from-kill-ring does. As there, M-y after that pick lists again.
 */
async function yankPop(field: TextField): Promise<void> {
  const count = commandCount;
  await yanking;
  if (document.activeElement !== field) return;
  const last = yanked;
  const end = field.selectionEnd ?? 0;
  const start = end - (last?.text.length ?? 0);
  const { kills, at } = killRing();
  const afterYank =
    last?.field === field &&
    last.count === count - 1 &&
    field.selectionStart === end &&
    field.value.slice(start, end) === last.text &&
    sameKill(kills[at], last.kill);
  const next = (at + 1) % kills.length;
  const kill = kills[next];
  if (afterYank && kill) {
    const images = await loadImages(kill);
    // A key may come while the images load.
    if (document.activeElement !== field) return;
    if (field.value.slice(start, end) !== last.text) return;
    saveKillRing(kills, next);
    field.setSelectionRange(start, end);
    // A text kill replaces the text without a paste, which would push a mark.
    let text = kill.text;
    if (images.length) text = insertKill(field, kill.text, images);
    else document.execCommand("insertText", false, text);
    yanked = { field, kill, text, count };
    return;
  }
  try {
    await copying;
    await takeClipboard();
  } catch {
    // The list shows the ring without the clipboard.
  }
  if (document.activeElement !== field) return;
  const ring = killRing();
  if (!ring.kills.length) return echo("Kill ring is empty");
  const open = isPaletteInput(field) ? openSubPalette : openPalette;
  open(
    ring.kills.map((kill) => ({
      label: "[Image] ".repeat(kill.images.length) + kill.text,
      run: async () => {
        const images = await loadImages(kill);
        if (document.activeElement !== field) return;
        // Another tab may have changed the ring while the list was open.
        const { kills } = killRing();
        const i = kills.findIndex((other) => sameKill(other, kill));
        if (i < 0) saveKillRing([kill, ...kills], 0);
        else saveKillRing(kills, i);
        insertKill(field, kill.text, images);
      },
    })),
    "Yank from the kill ring",
    { start: ring.at },
  );
}

/**
 * Two keys of a chord, such as "<key-chord> h ,", count as one when the
 * second comes this soon after the first, as key-chord-two-keys-delay in
 * Emacs.
 */
const CHORD_DELAY = 100;

/** A key in a text field, which may start a chord, and the field before it. */
interface FirstKey {
  name: string;
  field: TextField;
  time: number;
  value: string;
  start: number;
  end: number;
  direction: TextField["selectionDirection"];
  /** A copy of the field's marks, which the typed character moves. */
  marks: Marks | undefined;
}

function firstKey(name: string, field: TextField, time: number): FirstKey {
  const marks = fieldMarks.get(field);
  return {
    name,
    field,
    time,
    value: field.value,
    start: field.selectionStart ?? 0,
    end: field.selectionEnd ?? 0,
    direction: field.selectionDirection,
    marks: marks && { ...marks, marks: [...marks.marks] },
  };
}

/**
 * The second key of a chord takes back the character that the first one
 * typed, and the selected text that it replaced, and puts the selection and
 * the marks back. Returns false when the field is not as the first key
 * left it, as when a part of the page took that key.
 */
function takeBack(first: FirstKey): boolean {
  const { field, value, start, end } = first;
  const char = typedChar(first.name);
  if (char === undefined) return false;
  const typed = value.slice(0, start) + char + value.slice(end);
  const cursor = start + char.length;
  const { selectionStart, selectionEnd } = field;
  if (field.value !== typed || selectionStart !== cursor) return false;
  if (selectionEnd !== cursor) return false;
  field.setSelectionRange(start, cursor);
  if (start === end) document.execCommand("delete");
  else document.execCommand("insertText", false, value.slice(start, end));
  field.setSelectionRange(start, end, first.direction ?? "none");
  if (first.marks) fieldMarks.set(field, first.marks);
  return true;
}

// ---------------------------------------------------------------------------
// Go to a character, as iy-go-to-char does in Robert's Emacs, with its
// settings there: case matters, and only the character itself goes on.
// iy-go-to-char reads a character and puts the cursor after its next one.
// iy-go-up-to-char-backward puts it right after the one before, and passes
// the one right before the cursor, so that pressed again it goes on. Typed
// again, the character goes on to the next one. cancel (C-g) goes back to
// where it started, kill-region (C-w) and kill-ring-save (M-w) take the text
// from there to the cursor, and every other key ends it and does what it
// does. With emacs-selection, the end sets the mark where it started, so
// C-x C-x goes back there. A count, such as C-u 3, is left out. It runs in
// the text that has the keys (ownText), so on a conversation it goes on
// from the blocks into the prompt box and back, as a search does.

interface GoTo {
  text: CursorText;
  /** iy-go-up-to-char-backward, else iy-go-to-char. */
  backward: boolean;
  /** The cursor when it started. */
  start: number;
  /** The character, once it was typed. */
  char?: string;
}

/** The go-to that runs, if any. */
let goTo: GoTo | undefined;

function startGoTo(backward: boolean): void {
  // Other cursors go along only inside their own field.
  const field = cursorsOf()?.field;
  const text = field ? fieldText(field) : ownText();
  if (!text) return;
  goTo = { text, backward, start: text.point() };
  echo(backward ? "Go back up to char: " : "Go to char: ", true);
}

/** Moves the cursor to the go-to's character, or says that there is none. */
function jump({ text, backward, char = "" }: GoTo): void {
  const { value } = text;
  const point = text.point();
  const before = charMove(value, point, -1) - char.length;
  const found = !backward
    ? value.indexOf(char, point)
    : before < 0
      ? -1
      : value.lastIndexOf(char, before);
  if (found < 0) echo(`Search failed: "${char}"`);
  else text.moveTo(found + char.length);
}

/**
 * A key while a go-to runs. `command` is the command that the key runs
 * otherwise, and `quits` says whether it is a cancel key, also where the
 * panel binds it to another command, as a config may bind C-g to edit. Returns whether the
 * go-to took the key.
 */
function goToKey(
  name: string,
  command: string | undefined,
  quits: boolean,
): boolean {
  const state = goTo;
  if (!state) return false;
  const { text, start } = state;
  const char = typedChar(name);
  const here = text.here();
  if (here && char !== undefined && (state.char ?? char) === char) {
    if (!state.char) echo("");
    state.char = char;
    const cursors = cursorsOf();
    if (cursors)
      forEachCursor(cursors.field, cursors.carets, () => jump(state));
    else jump(state);
    return true;
  }
  goTo = undefined;
  if (!here) return false;
  if (quits) {
    text.moveTo(start);
    echo("Quit");
    return true;
  }
  if (!state.char) {
    echo("");
    return false;
  }
  const point = text.point();
  if (command === "kill-region" || command === "kill-ring-save")
    text.select([Math.min(start, point), Math.max(start, point)], false);
  else if (point !== start) text.ended(start);
  return false;
}

// ---------------------------------------------------------------------------
// Incremental search, as Emacs's isearch-forward (C-s) and isearch-backward
// (C-r), for plain text only. Typed characters extend the search string,
// and the field selects the match, with the cursor at its end, or searching
// backward at its start. A string in lower case matches any case, as with
// Emacs's search-upper-case. C-s and C-r go on to the next or the previous
// match. In the other direction, they first only move the cursor to the
// match's other end, as Emacs does, and after a failed search they search
// that way. After a failed search in the same direction, they wrap around
// the text. In a text that the page holds in parts, as a long conversation,
// they first go on into the parts that it did not load that way: the page
// loads them a page at a time, and the search stops at the first match
// (searchBeyond). On an empty string, they search for the last string again.
// Backspace takes back the last step. C-l scrolls the match's line to the
// center, top, or bottom in turn without ending the search. C-g first takes
// back the steps that failed, then goes back to where the search started. RET
// ends the search, a click ends it too, and every other key ends it and does
// what it does.
// With emacs-selection, the end sets the mark where the search started, so
// C-x C-x goes back.

interface SearchStep {
  text: string;
  backward: boolean;
  /** The match that the field shows: the last one found, if any. */
  match: Region | undefined;
  /** Whether the last search found nothing. */
  failing: boolean;
  /** Whether the search wrapped around the text. */
  wrapped: boolean;
}

/**
 * A text with a cursor, which a search or avy (avy-ui.ts) runs on: a text
 * field's, or a page's own, as the conversation page's blocks (point.ts).
 * A place is an index into `value`.
 */
export interface CursorText {
  value: string;
  /** Whether the text has the keys, and is still the text of `value`. */
  here(): boolean;
  /** Takes the keys, for a jump from another text. */
  focus(): void;
  /** The parts of the text that show on screen now, or more. */
  visible(): Region[];
  /** Where the character at a place shows, as getBoundingClientRect measures, or null where it does not show. */
  boxAt(index: number): DOMRect | null;
  /** The range of the page's text where a part shows, for the search's highlights, or null where the page shows no such text. */
  rangeOf(part: Region): Range | null;
  /** The cursor. */
  point(): number;
  /** Shows a match as the selection, with the cursor at its end, or with `backward` at its start. */
  select(match: Region, backward: boolean): void;
  /** Puts the cursor there, and with an active mark selects from the mark. */
  moveTo(at: number): void;
  /** Drops the match's selection and keeps the cursor, when the search ends. */
  collapse(): void;
  /** After a search or a jump that left the cursor away from `start`. */
  ended(start: number): void;
  /** The line around a place: a text field's line, and in a page's text the paragraph or the line of code. */
  lineAt(index: number): Region;
  /** Selects a part as the region, with the mark at its start and the cursor at its end. */
  mark(part: Region): void;
  /** Scrolls the current match or cursor line to the center, top, or bottom in turn (C-l during isearch). */
  recenter?(): void;
  /** The texts that this one joins (joinTexts), which avy labels each on its own. */
  parts?: CursorText[];
  /**
   * For a text that the page holds in parts, as a long conversation's
   * blocks: the parts that it did not load beyond a place in a direction.
   * `edge` is where the text that loaded ends that way, which a search does
   * not pass, `bytes` what the parts hold, and `load` loads the nearest page
   * of them and resolves whether it came. Undefined where none is left.
   */
  beyond?(index: number, backward: boolean): Beyond | undefined;
  /** A place that outlasts a change of the page, as a load (beyond), for `fromAnchor` of the text built after it. */
  anchor?(index: number): unknown;
  /** The index of a place that `anchor` gave, or undefined where it went. */
  fromAnchor?(anchor: unknown): number | undefined;
  /** Changes the text, where it can change: in a text field that is not read-only. */
  edit?: {
    /**
     * Kills a part, as C-w kills the region. The cursor goes to its place,
     * or with `stay` the cursor and the focus stay where they were.
     */
    kill(part: Region, stay: boolean): void;
    /** Puts text in at the cursor, as C-y does. */
    insert(text: string): void;
  };
}

/** The parts of a text that the page did not load beyond a place (CursorText.beyond). */
export interface Beyond {
  edge: number;
  bytes: number;
  load(): Promise<boolean>;
}

/** A text field as a text with a cursor. With emacs-selection, a search or a jump sets the mark where it started. */
export const fieldText = (field: TextField): CursorText => {
  const { value } = field;
  return {
    value,
    here: () => document.activeElement === field && field.value === value,
    focus: () => field.focus(),
    ...measureField(field),
    point: () => pointOf(field),
    select: (match, backward) => {
      textRecentered = undefined;
      field.setSelectionRange(...match, backward ? "backward" : "forward");
    },
    moveTo: (at) => {
      textRecentered = undefined;
      setPoint(field, at);
    },
    collapse: () => {
      const point = pointOf(field);
      if (field.value === value) field.setSelectionRange(point, point);
    },
    ended: (start) => {
      if (savedEmacsSelection() && !markActive()) pushMark(field, start, false);
    },
    lineAt: (index) => [lineStart(value, index), lineEnd(value, index)],
    mark: ([start, end]) => {
      if (savedEmacsSelection()) pushMark(field, start);
      field.setSelectionRange(start, end);
    },
    recenter: () => recenterField(field),
    ...(field.readOnly
      ? {}
      : {
          edit: {
            kill: ([start, end], stay) => {
              const active = document.activeElement;
              const point = pointOf(field);
              field.focus();
              kill({ field, value: field.value, start, end }, start, end);
              if (!stay) return;
              const to =
                point >= end ? point - (end - start) : Math.min(point, start);
              field.setSelectionRange(to, to);
              if (active === field) return;
              if (active instanceof HTMLElement && active !== document.body)
                active.focus();
              else field.blur();
            },
            insert: (text) => {
              insertKill(field, text, []);
            },
          },
        }),
  };
};

/** Puts text at the front of the kill ring and on the clipboard, as M-w does. */
export function saveKill(text: string): void {
  keepKill({ text, value: "", start: -1 }, false);
}

/**
 * The text that C-y would insert now: what another program put on the
 * clipboard, or else the ring's kill. Undefined while the ring is empty.
 */
export async function currentKill(): Promise<string | undefined> {
  await copying;
  await takeClipboard().catch(() => {});
  const { kills, at } = killRing();
  return kills[at]?.text;
}

interface IsearchYank {
  /** The search step right before the yank, so M-y replaces only the yanked text. */
  base: SearchStep;
  kill: Kill;
}

interface Isearch {
  text: CursorText;
  /** The cursor when it started. */
  start: number;
  step: SearchStep;
  /** The steps before, newest last, which Backspace goes back to. */
  before: SearchStep[];
  /** Pending isearch prefix key, such as "M-s" for M-s M-< and M-s M->. */
  prefix?: string;
  /** Active only right after C-y or M-y in this search, for M-y cycling. */
  yank?: IsearchYank;
  /** The load of the parts beyond a failed search while it runs (searchBeyond). A key stops it. */
  loading?: object;
}

/**
 * Texts in a row as one text, for a search that goes on from one into the
 * next, as from a conversation's blocks into its prompt box. A line break
 * parts them, so no match spans two. The keys are in the part that has them,
 * and a match or a move in another part takes them there.
 */
function joinTexts(texts: CursorText[]): CursorText {
  const [only] = texts;
  if (only && texts.length === 1) return only;
  const parts: { text: CursorText; start: number }[] = [];
  let value = "";
  for (const text of texts) {
    if (parts.length) value += "\n";
    parts.push({ text, start: value.length });
    value += text.value;
  }
  /** The part that has the keys. */
  const own = () => parts.find(({ text }) => text.here());
  /** The part that holds an index, which takes the keys with `go`, and the index in it. */
  const at = (index: number, go = false) => {
    const part = parts.findLast(({ start }) => start <= index) ?? parts[0];
    if (!part) throw new Error("joinTexts needs a text");
    if (go && !part.text.here()) part.text.focus();
    const local = Math.min(index - part.start, part.text.value.length);
    return { ...part, local: Math.max(0, local) };
  };
  return {
    value,
    parts: texts,
    here: () => own() !== undefined,
    focus: () => parts[0]?.text.focus(),
    visible: () =>
      parts.flatMap(({ text, start }) =>
        text.visible().map(([s, e]): Region => [s + start, e + start]),
      ),
    boxAt: (index) => {
      const { text, local } = at(index);
      return text.boxAt(local);
    },
    rangeOf: ([from, to]) => {
      const { text, start } = at(from);
      return text.rangeOf([from - start, to - start]);
    },
    point: () => {
      const part = own();
      return part ? part.start + part.text.point() : 0;
    },
    select: ([from, to], backward) => {
      const { text, start } = at(from, true);
      text.select([from - start, to - start], backward);
    },
    moveTo: (index) => {
      const { text, local } = at(index, true);
      text.moveTo(local);
    },
    collapse: () => own()?.text.collapse(),
    // A search that started in another part has its mark at this part's edge.
    ended: (from) => {
      const part = own();
      if (!part) return;
      const local = Math.min(from - part.start, part.text.value.length);
      part.text.ended(Math.max(0, local));
    },
    lineAt: (index) => {
      const { text, start, local } = at(index);
      const [from, to] = text.lineAt(local);
      return [from + start, to + start];
    },
    mark: ([from, to]) => {
      const { text, start } = at(from, true);
      text.mark([from - start, to - start]);
    },
    recenter: () => own()?.text.recenter?.(),
    // The parts beyond a place: in its own text, and then in the texts
    // past it that way.
    beyond: (index, backward) => {
      const here = at(index);
      const own = parts.findIndex(({ start }) => start === here.start);
      const order = backward
        ? parts.slice(0, own + 1).reverse()
        : parts.slice(own);
      for (const { text, start } of order) {
        const local =
          start === here.start ? here.local : backward ? text.value.length : 0;
        const found = text.beyond?.(local, backward);
        if (found) return { ...found, edge: start + found.edge };
      }
      return undefined;
    },
    anchor: (index) => {
      const { text, start, local } = at(index);
      const part = parts.findIndex((p) => p.start === start);
      return { part, place: text.anchor ? text.anchor(local) : local };
    },
    fromAnchor: (anchor) => {
      const { part, place } = anchor as { part: number; place: unknown };
      const found = parts[part];
      if (!found) return undefined;
      const local = found.text.fromAnchor
        ? found.text.fromAnchor(place)
        : (place as number);
      return local === undefined ? undefined : found.start + local;
    },
  };
}

/**
 * The text that has the keys, for a search or a go-to: the focused text
 * field, or on a page with texts of its own (KeyPage.texts), all of them as
 * one, when one of them has the keys.
 */
function ownText(): CursorText | undefined {
  const texts = active()?.page.texts?.() ?? [];
  if (texts.some((text) => text.here())) return joinTexts(texts);
  const field = document.activeElement;
  const text =
    field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement;
  return text && field.selectionStart !== null ? fieldText(field) : undefined;
}

/** C-s and C-r. */
function search(backward: boolean): void {
  const text = ownText();
  if (text) startIsearch(text, backward);
}

/** The search that runs, if any. */
let isearch: Isearch | undefined;
/** The last search's string, which C-s or C-r searches again on an empty one. */
let lastSearch = "";
/** Serializes async C-y / M-y in isearch so a quick C-y M-y sees the yanked state. */
let isearchYanking = Promise.resolve();

/** Starts a search in a text, forward from its cursor or backward. */
function startIsearch(text: CursorText, backward: boolean): void {
  isearch = {
    text,
    start: text.point(),
    step: {
      text: "",
      backward,
      match: undefined,
      failing: false,
      wrapped: false,
    },
    before: [],
  };
  pageChanges.observe(document.body, {
    childList: true,
    subtree: true,
    characterData: true,
  });
  showSearch(isearch);
}

/**
 * Ends the search, if one runs, and keeps its string for the next one. The
 * match's selection collapses at the cursor, also on a click that places no
 * cursor, as on the box's scrollbar.
 */
function endSearch(): void {
  if (!isearch) return;
  const { text, step } = isearch;
  if (step.text) lastSearch = step.text;
  isearch = undefined;
  pageChanges.disconnect();
  CSS.highlights.delete("isearch");
  echo("");
  text.collapse();
}

/** Selects the step's match, or puts the cursor back where the search started, and says the step in the echo area. */
function showSearch(state: Isearch, note?: string): void {
  const { text: searched, start, step } = state;
  const { text, backward, match, failing, wrapped } = step;
  if (match) searched.select(match, backward);
  else searched.moveTo(start);
  highlightMatches(state);
  const words = [
    failing ? "Failing" : "",
    wrapped ? (failing ? "wrapped" : "Wrapped") : "",
    backward ? "I-search backward:" : "I-search:",
  ];
  const prompt = `${words.filter(Boolean).join(" ")} ${text}`;
  const more =
    !note && failing && searched.beyond?.(failedAt(state), backward)
      ? `No match in the loaded part. ${searchKey(backward)} searches the whole conversation`
      : note;
  echo(more ? `${prompt}  [${more}]` : prompt, true);
}

/** Where a failed search stopped: at its last match, or where it started. */
function failedAt({ start, step }: Isearch): number {
  const { match, backward } = step;
  if (!match) return start;
  return backward ? match[0] : match[1];
}

/** The key of C-s or C-r as the page binds it, for the echo area. */
function searchKey(backward: boolean): string {
  const name = backward ? "isearch-backward" : "isearch-forward";
  const keys = active()
    ?.table.flatMap((section) => section.commands)
    .find((command) => command.name === name)?.keys;
  return keys?.[0] ?? (backward ? "C-r" : "C-s");
}

/**
 * C-s or C-r again after a search failed in what the page loaded: the page
 * loads the parts beyond it that way a page at a time, nearest first, and
 * after each page the search moves onto the text with it (moveSearch) and
 * looks for a match from where it failed. It stops at the first match,
 * when no part is left that way, when a load fails, and at any key.
 */
async function searchBeyond(state: Isearch): Promise<void> {
  const { backward } = state.step;
  /** The step that searches on from the failed one, without wrapping. */
  const onward = () =>
    nextStep(
      state.text,
      state.start,
      { ...state.step, failing: false },
      undefined,
      backward,
    );
  const run = {};
  state.loading = run;
  let came = true;
  for (;;) {
    const more = state.text.beyond?.(failedAt(state), backward);
    if (!more) break;
    showSearch(
      state,
      `Searching the whole conversation: ${size(more.bytes)} left`,
    );
    came = await more.load();
    // A key stopped the search, or ended it.
    if (isearch !== state || state.loading !== run) return;
    const next = ownText();
    if (!next) break;
    moveSearch(state, next);
    if (!came || !onward().failing) break;
  }
  state.loading = undefined;
  state.before.push(state.step);
  state.step = onward();
  const note = !state.step.failing
    ? undefined
    : !came
      ? "Could not load the rest of the conversation"
      : !state.text.beyond?.(failedAt(state), backward)
        ? "No match in the whole conversation"
        : undefined;
  showSearch(state, note);
}

/**
 * Moves a search onto `next`, the text that the page shows after a part
 * of it loaded: each place that it holds goes to the same place there.
 */
function moveSearch(state: Isearch, next: CursorText): void {
  const old = state.text;
  const at = (index: number) => {
    const anchor = old.anchor?.(index);
    const moved = anchor === undefined ? undefined : next.fromAnchor?.(anchor);
    return moved ?? Math.min(index, next.value.length);
  };
  const region = (part: Region | undefined): Region | undefined =>
    part && [at(part[0]), at(part[1])];
  state.text = next;
  state.start = at(state.start);
  state.step = { ...state.step, match: region(state.step.match) };
  state.before = state.before.map((step) => ({
    ...step,
    match: region(step.match),
  }));
}

/**
 * Highlights the other matches of `text` that show on screen, as Emacs's
 * lazy highlight: the selection shows the match itself. A match that a part
 * of the screen's text cuts gets no highlight.
 */
function highlightMatches({ text: searched, step }: Isearch): void {
  const { text, match } = step;
  const ranges: Range[] = [];
  const pattern = searchPattern(text, "g");
  for (const [start, end] of text ? searched.visible() : []) {
    for (const found of searched.value.slice(start, end).matchAll(pattern)) {
      const from = start + found.index;
      if (from === match?.[0]) continue;
      const range = searched.rangeOf([from, from + found[0].length]);
      if (range) ranges.push(range);
    }
  }
  CSS.highlights.set("isearch", new Highlight(...ranges));
}

// The highlights follow the text that a scroll brings on screen, and a
// change of the page, as when OverType builds its copy of the prompt box
// again, which ends the ranges in the old copy.
const highlightAgain = () => {
  if (isearch) highlightMatches(isearch);
};
addEventListener("scroll", highlightAgain, { capture: true, passive: true });
const pageChanges = new MutationObserver(highlightAgain);

/** The pattern of a search string. A string in lower case matches any case. */
const searchPattern = (text: string, flag: "g" | "y") =>
  new RegExp(
    RegExp.escape(text),
    (text === text.toLowerCase() ? "iu" : "u") + flag,
  );

/**
 * The match of `text` in `value` that starts nearest to `from`: at or after
 * it, or with `backward` at or before it, and that does not pass `edge`.
 */
function findText(
  value: string,
  text: string,
  from: number,
  backward: boolean,
  edge = backward ? 0 : value.length,
): Region | undefined {
  const pattern = searchPattern(text, "y");
  for (let i = from; backward ? i >= edge : i <= edge; i += backward ? -1 : 1) {
    pattern.lastIndex = i;
    const found = pattern.exec(value);
    if (!found) continue;
    // From the middle of a surrogate pair, the match starts at the pair.
    const match: Region = [found.index, found.index + found[0].length];
    return backward || match[1] <= edge ? match : undefined;
  }
  return undefined;
}

/**
 * The step after `step` in `searched`: a typed `char` extends the string
 * and searches from the match's start, and without one C-s or C-r goes on
 * in the direction of `backward`. It does not pass the parts that the page
 * did not load (CursorText.beyond).
 */
function nextStep(
  searched: CursorText,
  start: number,
  step: SearchStep,
  char: string | undefined,
  backward: boolean,
): SearchStep {
  const { value } = searched;
  const { match } = step;
  const again = char === undefined && step.text !== "";
  const turns = again && backward !== step.backward;
  if (turns && match && !step.failing) return { ...step, backward };
  const text = char === undefined ? step.text || lastSearch : step.text + char;
  const wraps = again && step.failing && backward === step.backward;
  let from: number;
  if (wraps) from = backward ? value.length : 0;
  // Searching backward from the cursor, the first match ends before it.
  else if (!match) from = backward ? start - text.length : start;
  else if (!again) from = match[0];
  // A failed search turns from the far end of its last match.
  else if (turns) from = backward ? match[1] - text.length : match[0];
  else from = backward ? match[0] - 1 : match[1];
  const edge = searched.beyond?.(from, backward)?.edge;
  const found = text ? findText(value, text, from, backward, edge) : undefined;
  return {
    text,
    backward,
    match: found ?? match,
    failing: text !== "" && !found,
    wrapped: step.wrapped || wraps,
  };
}

/**
 * Downcases text yanked into isearch while case-fold search is active (no
 * uppercase letter in the search string yet), as Emacs's isearch-yank-string.
 */
const isearchFold = (current: string, added: string): string =>
  current === current.toLowerCase() ? added.toLowerCase() : added;

/**
 * The next word or character in `value` starting at `pos`, as Emacs's
 * isearch-yank-word-or-char (C-w in isearch): a word when `pos` or the
 * character right after it is a word character, else one character.
 */
function isearchWordOrChar(value: string, pos: number): string {
  if (pos >= value.length) return "";
  const end =
    isWord(value[pos]) || isWord(value[pos + 1])
      ? wordEnd(value, pos)
      : charMove(value, pos, 1);
  return value.slice(pos, end);
}

/** C-y in isearch: yanks the current kill (or new clipboard text) into the search string. */
async function isearchYankKill(state: Isearch): Promise<void> {
  await copying;
  try {
    await takeClipboard();
  } catch {
    // Without clipboard access, fall back to the kill ring.
  }
  if (isearch !== state || !state.text.here()) return;
  const { kills, at } = killRing();
  const kill = kills[at];
  if (!kill?.text) {
    showSearch(state, "Kill ring is empty");
    return;
  }
  const base = state.step;
  const add = isearchFold(base.text, kill.text);
  state.before.push(base);
  state.step = nextStep(state.text, state.start, base, add, base.backward);
  state.yank = { base, kill };
  showSearch(state);
}

/** M-y in isearch: replaces the string just yanked into isearch with the previous kill in the ring. */
function isearchYankPop(state: Isearch): void {
  if (isearch !== state || !state.text.here()) return;
  if (!state.yank) {
    showSearch(state, "Previous command was not a yank");
    return;
  }
  const { kills, at } = killRing();
  let next = at;
  let kill: Kill | undefined;
  for (let i = 0; i < kills.length; i++) {
    next = (next + 1) % kills.length;
    if (kills[next]?.text) {
      kill = kills[next];
      break;
    }
  }
  if (!kill) {
    showSearch(state, "Kill ring is empty");
    return;
  }
  saveKillRing(kills, next);
  const { base } = state.yank;
  const add = isearchFold(base.text, kill.text);
  state.step = nextStep(
    state.text,
    state.start,
    base,
    add,
    state.step.backward,
  );
  state.yank = { base, kill };
  showSearch(state);
}

/**
 * A key while a search runs, as goToKey. Returns whether the search took
 * the key.
 */
function isearchKey(
  name: string,
  command: string | undefined,
  quits: boolean,
): boolean {
  const state = isearch;
  if (!state) return false;
  state.loading = undefined;
  const { text, start, step, before } = state;
  const here = text.here();
  if (here && state.prefix === "M-s") {
    state.prefix = undefined;
    state.yank = undefined;
    if (quits) {
      showSearch(state);
      return true;
    }
    if (name === "M-<" || name === "M->") {
      const backward = name === "M->";
      const query = step.text || lastSearch;
      if (!query) {
        showSearch(state);
        return true;
      }
      const from = backward ? text.value.length : 0;
      const found = findText(text.value, query, from, backward);
      before.push(step);
      state.step = {
        text: query,
        backward,
        match: found ?? step.match,
        failing: !found,
        wrapped: false,
      };
      showSearch(state);
      return true;
    }
    showSearch(state, `M-s ${name} is undefined`);
    return true;
  }
  if (here && name === "M-s") {
    state.prefix = "M-s";
    state.yank = undefined;
    echo(
      keyList("M-s-", [
        { key: "M-<", label: "First match" },
        { key: "M->", label: "Last match" },
      ]),
      true,
    );
    return true;
  }
  if (here && (name === "C-y" || command === "yank")) {
    isearchYanking = isearchYanking.then(() => isearchYankKill(state));
    return true;
  }
  if (here && (name === "M-y" || command === "yank-pop")) {
    isearchYanking = isearchYanking.then(() => isearchYankPop(state));
    return true;
  }
  state.yank = undefined;
  if (here && (name === "C-w" || command === "kill-region")) {
    const pos = step.match ? step.match[1] : start;
    const raw = isearchWordOrChar(text.value, pos);
    if (!raw) return true;
    const add = isearchFold(step.text, raw);
    before.push(step);
    state.step = nextStep(text, start, step, add, step.backward);
    showSearch(state);
    return true;
  }
  const char = typedChar(name);
  const turn = command === "isearch-forward" || command === "isearch-backward";
  if (here && (char !== undefined || turn)) {
    const backward = turn ? command === "isearch-backward" : step.backward;
    if (
      turn &&
      step.failing &&
      backward === step.backward &&
      text.beyond?.(failedAt(state), backward)
    ) {
      void searchBeyond(state);
      return true;
    }
    before.push(step);
    state.step = nextStep(text, start, step, char, backward);
    showSearch(state);
    return true;
  }
  if (here && name === "Backspace") {
    state.step = before.pop() ?? step;
    showSearch(state);
    return true;
  }
  if (here && (command === "recenter" || command === "recenter-top-bottom")) {
    text.recenter?.();
    highlightMatches(state);
    return true;
  }
  // Avy labels the search's matches on screen, as avy-isearch, and the
  // search ends where it is.
  if (here && command === "avy-goto-char-timer" && step.text) {
    endSearch();
    startAvy("timer", text.parts ?? [text], step.text);
    return true;
  }
  // The first step never fails.
  if (here && quits && step.failing) {
    while (state.step.failing) state.step = before.pop() ?? state.step;
    showSearch(state);
    return true;
  }
  endSearch();
  if (!here) return false;
  if (quits) echo("Quit");
  const point = quits ? start : text.point();
  text.moveTo(point);
  if (!quits && point !== start) text.ended(start);
  return quits || name === "RET";
}

// ---------------------------------------------------------------------------
// Expand and contract the selection by units of text, as expand-region does
// in Robert's Emacs, with the units that fit a prompt: a word, a symbol such
// as kill-region, a path or a link, the inside of quotes (" and `) and then
// with them, the inside of brackets and then with them, a sentence, a
// paragraph, and all text. er/expand-region selects the smallest unit that
// holds the selection and is larger, and er/contract-region goes back one
// step. Quotes pair up within a line, and brackets across the text.

/** A part of a field's text, from its start to its end. */
export type Region = [start: number, end: number];

/** The units of text around the selection, as expand-region's mark functions find them. */
function units(value: string, start: number): Region[] {
  const around = (test: RegExp): Region => {
    let s = start;
    let e = start;
    while (s > 0 && test.test(value[s - 1] ?? "")) s--;
    while (e < value.length && test.test(value[e] ?? "")) e++;
    return [s, e];
  };
  const word = around(/[\p{L}\p{N}]/u);
  const symbol = around(/[\p{L}\p{N}_-]/u);
  // A path or a link, without punctuation at its end.
  const path = around(/[^\s()[\]{}"`,;]/u);
  while (path[1] > path[0] && /[.:?!']/.test(value[path[1] - 1] ?? ""))
    path[1]--;
  const found: Region[] = [word, symbol, path];
  // Brackets: the inside without the white space at its ends, then the
  // brackets with it.
  const open: number[] = [];
  const closers: Record<string, string> = { ")": "(", "]": "[", "}": "{" };
  // Quotes: the open quote of each kind on this line.
  const quotes: Record<string, number | undefined> = {};
  for (let i = 0; i < value.length; i++) {
    const char = value[i] ?? "";
    if (char === "\n") for (const q in quotes) quotes[q] = undefined;
    if (char === '"' || char === "`") {
      const o = quotes[char];
      quotes[char] = o === undefined ? i : undefined;
      if (o !== undefined) found.push([o + 1, i], [o, i + 1]);
    } else if ("([{".includes(char)) open.push(i);
    else if (closers[char] && value[open.at(-1) ?? -1] === closers[char]) {
      const o = open.pop() ?? 0;
      let s = o + 1;
      let e = i;
      while (s < e && /\s/.test(value[s] ?? "")) s++;
      while (e > s && /\s/.test(value[e - 1] ?? "")) e--;
      found.push([s, e], [o, i + 1]);
    }
  }
  const sentence = sentenceEnd(value, start);
  const paragraph = paragraphEnd(value, start);
  found.push(
    [sentenceStart(value, sentence), sentence],
    [paragraphStart(value, paragraph), paragraph],
  );
  return found;
}

/**
 * The region that er/expand-region selects next: of the units that hold the
 * selection and are larger, the one that starts last, and of those the one
 * that ends first. All text when no unit fits.
 */
export function expandRegion(
  value: string,
  start: number,
  end: number,
): Region {
  // From a cursor amid white space, it starts at the next text.
  const blank = (char: string | undefined) => /^\s?$/.test(char ?? "");
  if (start === end && blank(value[start - 1]) && blank(value[start])) {
    while (end < value.length && /\s/.test(value[end] ?? "")) end++;
    start = end;
  }
  let best: Region = [0, value.length];
  for (const [s, e] of units(value, start)) {
    const holds = s <= start && e >= end && e - s > end - start;
    if (holds && (s > best[0] || (s === best[0] && e < best[1]))) best = [s, e];
  }
  return best;
}

/**
 * The last expand: the field, its text, the region it selected, and the
 * selections before, newest last. It counts only while the field shows that
 * text and that selection, so an edit or a move starts afresh.
 */
let expanded:
  | { field: TextField; value: string; region: Region; history: Region[] }
  | undefined;

/** The last expand's state, if the cursor is still as it left it. */
function lastExpand(at: Cursor): typeof expanded {
  const last = expanded;
  const [start, end] = last?.region ?? [];
  const same = last?.field === at.field && last.value === at.value;
  return same && start === at.start && end === at.end ? last : undefined;
}

/**
 * Selects a region with the cursor at its start, as expand-region leaves
 * it. With emacs-selection, the mark goes to its end, so the moves after it
 * go on selecting. An empty region is just the cursor, without a region.
 */
function selectRegion(field: TextField, [start, end]: Region): void {
  field.setSelectionRange(start, end, "backward");
  const marks = marksOf(field);
  if (!marks?.active) return;
  if (start === end) marks.active = false;
  else marks.marks[0] = end;
}

/**
 * Deletes `count` characters in one undoable edit: positive forward, negative
 * backward, zero is a no-op. Non-empty selected text counts as the first step.
 */
function deleteChars(field: TextField, count: number): void {
  if (count === 0 || field.readOnly || field.disabled) return;
  const { value, selectionStart, selectionEnd } = field;
  if (selectionStart === null || selectionEnd === null) return;
  let from = selectionStart;
  let to = selectionEnd;
  let steps = Math.abs(count);
  if (from !== to) steps--;
  const dir: 1 | -1 = count > 0 ? 1 : -1;
  for (let i = 0; i < steps; i++) {
    if (dir > 0) {
      const next = charMove(value, to, 1);
      if (next === to) break;
      to = next;
    } else {
      const next = charMove(value, from, -1);
      if (next === from) break;
      from = next;
    }
  }
  if (from === to) return;
  field.setSelectionRange(from, to);
  document.execCommand("delete");
}

/** Signed directional move in a text field, carrying remaining backward steps into KeyPage.point. */
function moveBy(
  dir: 1 | -1,
  stepForward: (value: string, pos: number) => number,
  stepBackward: (value: string, pos: number) => number,
  backwardCmd: string,
): (arg?: PrefixArg) => unknown {
  return onCursor((at, arg) => {
    const n = checkedCount(arg);
    if (n === undefined || n === 0) return;
    const signed = n * dir;
    const point = pointOf(at.field);
    const activeMark = marksOf(at.field)?.active === true;
    if (signed > 0) {
      let pos = activeMark ? point : at.end;
      for (let i = 0; i < signed; i++) {
        const next = stepForward(at.value, pos);
        if (next === pos) break;
        pos = next;
      }
      setPoint(at.field, pos);
      return;
    }
    const steps = -signed;
    let pos = activeMark ? point : at.start;
    let done = 0;
    for (; done < steps; done++) {
      if (pos === 0) break;
      const next = stepBackward(at.value, pos);
      if (next === pos) break;
      pos = next;
    }
    const remaining = steps - done;
    if (remaining > 0 && pos === 0 && pointAbove()) {
      setPoint(at.field, 0);
      leaveBox(backwardCmd, remaining);
      return;
    }
    setPoint(at.field, pos);
  });
}

const nextParagraph = (value: string, pos: number): number => {
  const to = paragraphEnd(value, pos);
  return to === pos && pos < value.length ? paragraphEnd(value, pos + 1) : to;
};

const prevParagraph = (value: string, pos: number): number => {
  const to = paragraphStart(value, pos);
  return to === pos && pos > 0 ? paragraphStart(value, pos - 1) : to;
};

/** Signed line move (C-n / C-p), carrying upward moves off line 0 into KeyPage.point. */
function moveLinesCount(dir: 1 | -1): (arg?: PrefixArg) => unknown {
  return onCursor((at, arg) => {
    const n = checkedCount(arg);
    if (n === undefined || n === 0) return;
    const signed = n * dir;
    const steps = Math.abs(signed);
    const direction: "forward" | "backward" =
      signed > 0 ? "forward" : "backward";
    for (let i = 0; i < steps; i++) {
      const { field } = at;
      const value = field.value;
      const start = field.selectionStart ?? 0;
      const end = field.selectionEnd ?? 0;
      const point = pointOf(field);
      const activeMark = marksOf(field)?.active === true;
      const from = activeMark
        ? { field, value, start: point, end: point }
        : { field, value, start, end };
      const above =
        direction === "backward" && lineStart(value, from.start) === 0
          ? pointAbove()
          : undefined;
      const to = lineMove(from, direction);
      if (above && to === 0) {
        field.setSelectionRange(from.start, from.start);
        field.blur();
        above.fromPanel("previous-line", steps - i);
        return;
      }
      setPoint(field, to);
    }
  });
}

/** Kills `count` words in one kill (negative reverses direction, zero is a no-op). */
function killWords(dir: 1 | -1): (arg?: PrefixArg) => unknown {
  return onCursor((at, arg) => {
    const n = checkedCount(arg);
    if (n === undefined || n === 0) return;
    const signed = n * dir;
    if (signed > 0) {
      let pos = at.end;
      for (let i = 0; i < signed; i++) {
        const next = wordEnd(at.value, pos);
        if (next === pos) break;
        pos = next;
      }
      kill(at, at.start, pos);
    } else {
      let pos = at.start;
      for (let i = 0; i < -signed; i++) {
        const next = wordStart(at.value, pos);
        if (next === pos) break;
        pos = next;
      }
      kill(at, pos, at.end);
    }
  });
}

/**
 * Jumps to the mark and rotates the mark ring. After an avy pick from another
 * text, goes back there even without emacs-selection.
 */
const popMarkCommand = onCursor((at) => {
  if (popAvy()) return undefined;
  if (!savedEmacsSelection()) return PASS;
  const marks = marksOf(at.field);
  const [mark, ...ring] = marks?.marks ?? [];
  if (!marks || mark === undefined) return echo("No mark set");
  marks.marks = [...ring, mark];
  marks.active = false;
  at.field.setSelectionRange(mark, mark);
});

const setMarkCommand = onMark((at) => {
  const point = pointOf(at.field);
  const marks = marksOf(at.field);
  if (marks?.active && marks.marks[0] === point && at.start === at.end) {
    marks.active = false;
    return echo("Mark deactivated");
  }
  pushMark(at.field, point);
  at.field.setSelectionRange(point, point);
  echo("Mark set");
});

/**
 * As move-text-up and move-text-down in Emacs (moveLines in join.ts): the
 * selection, with its direction, and an active region move with the text.
 */
const moveText = (step: -1 | 1) =>
  onCursor(({ field, value, start, end }) => {
    const change = moveLines(value, start, end, step);
    if (!change) return;
    const caret = caretOf(field);
    field.setSelectionRange(change.from, change.to);
    document.execCommand("insertText", false, change.text);
    const [anchor, point] =
      caret.point < caret.anchor
        ? [change.end, change.start]
        : [change.start, change.end];
    selectCaret(field, { ...caret, anchor, point });
    // The edit turned the region off, and Emacs keeps it on.
    const marks = marksOf(field);
    if (caret.active && marks) {
      marks.marks[0] = anchor;
      marks.active = true;
    }
  });

/**
 * The commands of EDITING, as in Emacs. Lines are the text's lines, not the
 * wrapped ones on screen, except for C-n and C-p in Chrome. The edits go
 * through execCommand, which keeps the field's undo history and sends the
 * input event that OverType redraws on.
 */
const editing: Record<
  Commands<[typeof EDITING]>,
  (arg?: PrefixArg) => unknown
> = {
  "beginning-of-line": onMove((at) => lineStart(at.value, at.start)),
  "end-of-line": onMove((at) => lineEnd(at.value, at.end)),
  "next-line": moveLinesCount(1),
  "previous-line": moveLinesCount(-1),
  "forward-char": moveBy(
    1,
    (v, p) => charMove(v, p, 1),
    (v, p) => charMove(v, p, -1),
    "backward-char",
  ),
  "backward-char": moveBy(
    -1,
    (v, p) => charMove(v, p, 1),
    (v, p) => charMove(v, p, -1),
    "backward-char",
  ),
  "forward-word": moveBy(1, wordEnd, wordStart, "backward-word"),
  "backward-word": moveBy(-1, wordEnd, wordStart, "backward-word"),
  "forward-sentence": moveBy(
    1,
    sentenceEnd,
    sentenceStart,
    "backward-sentence",
  ),
  "backward-sentence": moveBy(
    -1,
    sentenceEnd,
    sentenceStart,
    "backward-sentence",
  ),
  // At a paragraph's start or end, they go on to the previous or the next
  // one, as in Emacs.
  "forward-paragraph": moveBy(
    1,
    nextParagraph,
    prevParagraph,
    "backward-paragraph",
  ),
  "backward-paragraph": moveBy(
    -1,
    nextParagraph,
    prevParagraph,
    "backward-paragraph",
  ),
  "beginning-of-buffer": onMove(() => 0),
  "end-of-buffer": onMove((at) => at.value.length),
  "goto-window-top-center-up": onCursor(({ field }) =>
    gotoWindowLineField(field, "up"),
  ),
  "goto-window-top-center-down": onCursor(({ field }) =>
    gotoWindowLineField(field, "down"),
  ),
  "open-line": (arg) => openText("\n", "open-line", arg),
  "open-space": (arg) => openText(" ", "open-space", arg),
  // With selected text, deletes that first; negative count deletes backward.
  "delete-char": onCursor((at, arg) => {
    const n = checkedCount(arg);
    if (n !== undefined) deleteChars(at.field, n);
  }),
  // At the end of a line, it swaps the two characters before the cursor, as
  // in Emacs. At the start or the end of the text, it does nothing.
  "transpose-chars": onCursor(({ field, value }) => {
    let point = pointOf(field);
    if (point === value.length || value[point] === "\n")
      point = charMove(value, point, -1);
    if (point === 0 || point === value.length) return;
    const before = charMove(value, point, -1);
    const after = charMove(value, point, 1);
    field.setSelectionRange(before, after);
    const swapped = value.slice(point, after) + value.slice(before, point);
    document.execCommand("insertText", false, swapped);
  }),
  // Swaps words around point, drags a word past N words with a prefix arg,
  // or with 0 swaps the words at point and mark, as Emacs's transpose-words.
  "transpose-words": onCursor((at, arg) => {
    if (at.field.readOnly || at.field.disabled)
      return echo("The text is read-only");
    const n = checkedCount(arg);
    if (n === undefined) return;
    const point = pointOf(at.field);
    const marks = savedEmacsSelection() ? marksOf(at.field) : undefined;
    const mark =
      n === 0
        ? marks
          ? marks.marks[0]
          : at.start !== at.end
            ? at.start === point
              ? at.end
              : at.start
            : undefined
        : undefined;
    const result = transposeWords(at.value, point, n, mark);
    if (typeof result === "string") return echo(result);
    if (result.from < result.to || result.text !== "") {
      at.field.setSelectionRange(result.from, result.to);
      document.execCommand("insertText", false, result.text);
    }
    at.field.setSelectionRange(result.point, result.point);
    if (result.mark !== undefined) {
      const afterMarks = marksOf(at.field);
      if (afterMarks) {
        afterMarks.marks[0] = result.mark;
        afterMarks.active = false;
      }
    }
  }),
  // Without prefix: to end of line, or its line break at EOL. With prefix:
  // N > 0 kills N lines including newlines, 0 kills back to BOL, N < 0 kills
  // N lines backward, all as one kill.
  "kill-line": onCursor((at, arg) => {
    if (!hasPrefixArg(arg)) {
      const end = lineEnd(at.value, at.end);
      kill(
        at,
        at.start,
        end === at.start && end < at.value.length ? end + 1 : end,
      );
      return;
    }
    const n = checkedCount(arg);
    if (n === undefined) return;
    if (n === 0) {
      kill(at, lineStart(at.value, at.start), at.start);
      return;
    }
    if (n > 0) {
      let pos = at.start;
      for (let i = 0; i < n; i++) {
        const end = lineEnd(at.value, pos);
        pos = end < at.value.length ? end + 1 : end;
        if (pos >= at.value.length) break;
      }
      kill(at, at.start, pos);
      return;
    }
    let pos = lineStart(at.value, at.start);
    for (let i = 0; i < -n && pos > 0; i++) {
      pos = lineStart(at.value, pos - 1);
    }
    kill(at, pos, at.start);
  }),
  "kill-word": killWords(1),
  "backward-kill-word": killWords(-1),
  // With selected text, it deletes that. At the start of a line, it deletes
  // the line break before it, as the browser's Backspace does. It deletes
  // and does not kill, as Robert's rk/delete-backward-line in Emacs.
  "delete-backward-line": onCursor((at) => {
    const start = lineStart(at.value, at.start);
    if (at.start === at.end && start < at.start)
      at.field.setSelectionRange(start, at.start);
    document.execCommand("delete");
  }),
  // As Robert's duplicate-line in Emacs: the copy of a line goes below it,
  // with the cursor at the same column, and the copy of selected text goes
  // before it, with the cursor between the two.
  "duplicate-line": onCursor((at) => {
    const selected = at.value.slice(at.start, at.end);
    at.field.setSelectionRange(at.start, at.start);
    if (selected) return document.execCommand("insertText", false, selected);
    const start = lineStart(at.value, at.start);
    const end = lineEnd(at.value, at.start);
    at.field.setSelectionRange(end, end);
    document.execCommand(
      "insertText",
      false,
      `\n${at.value.slice(start, end)}`,
    );
    const point = end + 1 + at.start - start;
    at.field.setSelectionRange(point, point);
  }),
  "insert-date": onCursor(({ field }, arg) => {
    if (field.readOnly || field.disabled) return echo("The text is read-only");
    const now = new Date();
    const pad = (n: number) => String(n).padStart(2, "0");
    let text = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
    if (hasPrefixArg(arg))
      text += ` ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
    markInsertion(field);
    document.execCommand("insertText", false, text);
  }),
  "move-text-up": moveText(-1),
  "move-text-down": moveText(1),
  // The selected text is the region, as the page has no mark. A selection
  // comes between C-w and an earlier kill, so C-w starts a new kill, as in
  // Emacs.
  "kill-region": onCursor((at) => {
    if (at.start === at.end || at.field.readOnly || at.field.disabled) return;
    killed.start = -1;
    cursorKill = null;
    kill(at, at.start, at.end);
  }),
  yank: onCursor((at) => {
    if (at.field.readOnly || at.field.disabled) return;
    yanking = yank(at.field);
  }),
  "yank-pop": onCursor((at) => {
    if (at.field.readOnly || at.field.disabled) return;
    return yankPop(at.field);
  }),
  // With selected text, the select commands keep its start and add one
  // more word, line, or paragraph after its end, as Emacs's M-@ and M-h do
  // when pressed again.
  "select-word": onCursor((at) => {
    at.field.setSelectionRange(at.start, wordEnd(at.value, at.end));
    markSelection(at.field);
  }),
  // A line goes with its line break, so that an empty line selects too.
  "select-line": onCursor((at) => {
    const start =
      at.start === at.end ? lineStart(at.value, at.start) : at.start;
    const end = Math.min(lineEnd(at.value, at.end) + 1, at.value.length);
    at.field.setSelectionRange(start, end);
    markSelection(at.field);
  }),
  // From a blank line, it selects the next paragraph.
  "select-paragraph": onCursor((at) => {
    const selected = at.start !== at.end;
    const end = paragraphEnd(at.value, selected ? at.end + 1 : at.start);
    const start = selected ? at.start : paragraphStart(at.value, end);
    at.field.setSelectionRange(start, end);
    markSelection(at.field);
  }),
  "select-all": () => {
    const field = document.activeElement;
    if (isCursorTextField(field)) {
      field.select();
      markSelection(field);
      return;
    }
    if (!topModalDialog()) active()?.page.selectAll?.();
  },
  "iy-go-to-char": () => startGoTo(false),
  "iy-go-up-to-char-backward": () => startGoTo(true),
  "isearch-forward": () => search(false),
  "isearch-backward": () => search(true),
  "er/expand-region": onCursor((at) => {
    const region = expandRegion(at.value, at.start, at.end);
    if (region[0] === at.start && region[1] === at.end) return;
    const history = lastExpand(at)?.history ?? [];
    history.push([at.start, at.end]);
    expanded = { field: at.field, value: at.value, region, history };
    selectRegion(at.field, region);
  }),
  // Back at an empty region, the history ends, as in Emacs.
  "er/contract-region": onCursor((at) => {
    const last = lastExpand(at);
    const region = last?.history.pop();
    if (!last || !region) return;
    last.region = region;
    if (region[0] === region[1]) expanded = undefined;
    selectRegion(at.field, region);
  }),
  // Pressed again where it set the mark, it turns the region off; with a
  // prefix arg, jumps back through the mark ring (or avy return).
  "set-mark-command": (arg) =>
    hasPrefixArg(arg) ? popMarkCommand() : setMarkCommand(),
  "pop-to-mark-command": () => popMarkCommand(),
  "exchange-point-and-mark": onMark((at) => {
    const marks = marksOf(at.field);
    const mark = marks?.marks[0];
    if (!marks || mark === undefined) return echo("No mark set");
    marks.marks[0] = pointOf(at.field);
    marks.active = true;
    setPoint(at.field, mark);
  }),
  "upcase-region": caseRegion((text) => text.toUpperCase()),
  "downcase-region": caseRegion((text) => text.toLowerCase()),
  undo: onCursor(() => document.execCommand("undo")),
};

/** Converts the selected text's case, keeping point's end and dropping the selection. */
function caseRegion(convert: (text: string) => string) {
  return onCursor((at) => {
    if (at.start === at.end || at.field.readOnly || at.field.disabled) return;
    const selected = at.value.slice(at.start, at.end);
    const next = convert(selected);
    if (next === selected) {
      dropSelection(at.field);
      return;
    }
    const backward = at.field.selectionDirection === "backward";
    document.execCommand("insertText", false, next);
    if (backward) at.field.setSelectionRange(at.start, at.start);
  });
}

// ---------------------------------------------------------------------------
// Multiple cursors, as Emacs's multiple-cursors, in the prompt box and the
// block editor (cursors.ts). The real cursor is the field's selection, and
// the field keeps the others here. A command runs at the real cursor and
// then at each other one, as mc's execute-command-for-all-cursors does: the
// field's selection and mark move there for the run, and the cursors follow
// each edit. So do typed keys and pastes. The commands of RUN_ONCE run at
// the real cursor only, and the cursors follow their edits too. A cancel
// key drops the regions first, then the other cursors.

/**
 * The kill ring's text that the cursors' last kills made, each cursor's
 * kill on a line of its own in the order of the cursors, and the command
 * that made it (commandCount). A yank of that text gives each cursor its
 * own kill back, and the next command's kills add to them.
 */
interface CursorKills {
  joined: string;
  count: number;
}

/** The field's other cursors, its text as they last saw it, the real cursor's own kill, and the cursors' last kills. */
const fieldCursors = new WeakMap<
  HTMLTextAreaElement,
  { fakes: Caret[]; value: string; realKill?: string; kills?: CursorKills }
>();

/**
 * The editing commands that run at the real cursor only: those that wait
 * or open something, and those that keep a history of their own. A yank's
 * text goes in at each cursor through its paste event, and a go-to's jumps
 * move every cursor (goToKey).
 */
const RUN_ONCE: ReadonlySet<string> = new Set([
  "yank",
  "yank-pop",
  "isearch-forward",
  "isearch-backward",
  "iy-go-to-char",
  "iy-go-up-to-char-backward",
  "er/expand-region",
  "er/contract-region",
  "pop-to-mark-command",
  "select-all",
  "goto-window-top-center-up",
  "goto-window-top-center-down",
]);

/** Whether a command runs at each cursor: an editing command (except prefixed set-mark-command), kill-ring-save, and the writing aids' newline. */
const atEachCursor = (command: string, arg?: PrefixArg) =>
  (((Object.hasOwn(editing, command) || command === "kill-ring-save") &&
    !RUN_ONCE.has(command)) ||
    command === "newline") &&
  !(command === "set-mark-command" && hasPrefixArg(arg));

/**
 * The focused field's other cursors. A text that changed without an edit,
 * as when the panel shows another agent's draft, drops them.
 */
function cursorsOf(
  field: Element | null = document.activeElement,
):
  | { field: HTMLTextAreaElement; carets: Carets; kills?: CursorKills }
  | undefined {
  if (!(field instanceof HTMLTextAreaElement)) return undefined;
  const cursors = fieldCursors.get(field);
  if (cursors?.value === field.value) {
    const real = { ...caretOf(field), kill: cursors.realKill };
    const carets = { real, fakes: cursors.fakes };
    return { field, carets, kills: cursors.kills };
  }
  fieldCursors.delete(field);
  return undefined;
}

/** The field's real cursor. */
function caretOf(field: TextField): Caret {
  const point = pointOf(field);
  const { selectionStart, selectionEnd } = field;
  const anchor =
    (selectionStart === point ? selectionEnd : selectionStart) ?? point;
  return { anchor, point, active: marksOf(field)?.active === true };
}

/** Selects a cursor's region in the field, with the point at its end that moves. */
function selectCaret(field: TextField, { anchor, point }: Caret): void {
  const direction = point < anchor ? "backward" : "forward";
  field.setSelectionRange(
    Math.min(anchor, point),
    Math.max(anchor, point),
    direction,
  );
}

/** Makes `carets` the field's cursors, with the real cursor's mark as it says, and keeps the cursors' last kills. */
function setCarets(
  field: HTMLTextAreaElement,
  { real, fakes }: Carets,
  kills = fieldCursors.get(field)?.kills,
): void {
  selectCaret(field, real);
  const marks = marksOf(field);
  if (real.active && marks) {
    marks.marks[0] = real.anchor;
    marks.active = true;
  } else if (real.active) pushMark(field, real.anchor);
  else if (marks) marks.active = false;
  const value = field.value;
  if (fakes.length)
    fieldCursors.set(field, { fakes, value, realKill: real.kill, kills });
  else fieldCursors.delete(field);
  drawCursors(field);
}

/** Whether a run at the cursors goes on, so that the field's input events leave the cursors to it. */
let replaying = false;
/** During a run at each cursor, the kill of the cursor that a kill extends, and the kill that it made. */
let cursorKill: { text: string; start: number } | null = null;
let cursorKilled: string | undefined;

/**
 * Runs `action` at the real cursor, as it is, and then at each other cursor
 * of the field, in the order of their points, or with `reverse` the other
 * way round, as undo does to take back the edits in their order. Each
 * cursor takes the selection and the mark that the action leaves, and the
 * others follow its edit. Each cursor keeps its own kill, and the kill ring
 * gets them all, one per line. Kills in a row add up at each cursor while
 * the ring keeps their text. Returns what the real cursor's run returned.
 */
function forEachCursor(
  field: HTMLTextAreaElement,
  { real, fakes }: Carets,
  action: (caret: Caret) => unknown,
  reverse = false,
): unknown {
  let realMarks = fieldMarks.get(field);
  const kills = fieldCursors.get(field)?.kills;
  const inRow =
    kills?.count === commandCount - 1 &&
    sameKill(killRing().kills[0], textKill(kills.joined));
  const lastKilled = killed;
  const runs = [
    { caret: real, real: true, kill: undefined as string | undefined },
    ...fakes.map((caret) => ({ caret, real: false, kill: undefined })),
  ];
  if (reverse) runs.reverse();
  let result: unknown;
  replaying = true;
  try {
    for (const run of runs) {
      const { caret } = run;
      cursorKill =
        inRow && caret.kill !== undefined
          ? { text: caret.kill, start: caret.point }
          : null;
      cursorKilled = undefined;
      if (run.real && realMarks) {
        realMarks.value = field.value;
        fieldMarks.set(field, realMarks);
      } else
        fieldMarks.set(field, {
          marks: [caret.anchor],
          active: caret.active,
          value: field.value,
        });
      selectCaret(field, caret);
      const before = field.value;
      const returned = action(caret);
      if (run.real) {
        result = returned;
        // The action may have set the real cursor's first mark.
        realMarks = fieldMarks.get(field);
      }
      run.kill = cursorKilled;
      run.caret = { ...caretOf(field), kill: caret.kill };
      if (field.value === before) continue;
      const moved = follow(before, field.value, ...regionOf(caret));
      for (const other of runs)
        if (other !== run)
          other.caret = {
            ...other.caret,
            anchor: moved(other.caret.anchor),
            point: moved(other.caret.point),
          };
      if (realMarks && !run.real) realMarks.marks = realMarks.marks.map(moved);
    }
  } finally {
    replaying = false;
    cursorKill = null;
  }
  if (realMarks) {
    realMarks.value = field.value;
    fieldMarks.set(field, realMarks);
  } else fieldMarks.delete(field);
  killed = lastKilled;
  let newKills = kills;
  if (runs.some((run) => run.kill !== undefined)) {
    // A cursor that killed nothing now keeps its last kill.
    for (const run of runs) run.caret.kill = run.kill ?? run.caret.kill ?? "";
    const inOrder = runs
      .map((run) => run.caret)
      .sort((a, b) => a.point - b.point);
    const joined = inOrder.map((caret) => caret.kill).join("\n");
    keepKill({ text: joined, value: "", start: -1 }, inRow);
    newKills = { joined, count: commandCount };
  }
  const realCaret = runs.find((run) => run.real)?.caret ?? caretOf(field);
  const others = runs.filter((run) => !run.real).map((run) => run.caret);
  setCarets(field, merge({ real: realCaret, fakes: others }), newKills);
  return result;
}

/** Runs a command as its key does: at each cursor, when the focused field has other cursors and the command runs at each. */
function atCursors(
  command: string,
  arg: PrefixArg | undefined,
  act: () => unknown,
): unknown {
  const cursors = cursorsOf();
  if (!cursors || !atEachCursor(command, arg)) return act();
  return forEachCursor(cursors.field, cursors.carets, act, command === "undo");
}

/** What a key that the page leaves to the browser types at each cursor. */
const TYPED_EDITS: Record<string, () => unknown> = {
  Backspace: () => document.execCommand("delete"),
  Delete: () => document.execCommand("forwardDelete"),
  RET: () => document.execCommand("insertText", false, "\n"),
};

/**
 * Types an unbound key in an editable text field (at each cursor if multiple
 * cursors exist, or at the single cursor when a prefix argument was entered).
 * Returns whether the key was handled (so the browser should not also type it).
 */
function typeTextEdit(
  name: string,
  arg: PrefixArg | undefined,
  hadPrefix: boolean,
): boolean {
  const field = document.activeElement;
  if (!isEditableTextField(field)) return false;
  const cursors = cursorsOf(field);
  const runEdit = (edit: () => unknown): void => {
    if (cursors) forEachCursor(cursors.field, cursors.carets, edit);
    else edit();
  };
  const char = typedChar(name);
  if (char !== undefined) {
    if (!hadPrefix) {
      if (!cursors) return false;
      runEdit(() => document.execCommand("insertText", false, char));
      return true;
    }
    const n = checkedNonNegative(arg, "Inserting text");
    if (n === undefined || n === 0) return true;
    const text = char.repeat(n);
    runEdit(() => document.execCommand("insertText", false, text));
    return true;
  }
  if (name === "Backspace" || name === "Delete") {
    if (!hadPrefix) {
      if (!cursors) return false;
      const edit = TYPED_EDITS[name];
      if (edit) runEdit(edit);
      return true;
    }
    const n = checkedCount(arg);
    if (n === undefined || n === 0) return true;
    const signed = name === "Backspace" ? -n : n;
    runEdit(() => deleteChars(field, signed));
    return true;
  }
  if (name === "RET") {
    if (!hadPrefix) {
      if (!cursors) return false;
      runEdit(() => document.execCommand("insertText", false, "\n"));
      return true;
    }
    if (!(field instanceof HTMLTextAreaElement)) return false;
    const n = checkedNonNegative(arg, "Inserting newlines");
    if (n === undefined || n === 0) return true;
    const text = "\n".repeat(n);
    runEdit(() => document.execCommand("insertText", false, text));
    return true;
  }
  return false;
}

/**
 * A cancel key with other cursors: it drops the regions first, then the
 * other cursors, as mc/keyboard-quit does. Returns whether there was either.
 */
function dropCursors(): boolean {
  const cursors = cursorsOf();
  if (!cursors) return false;
  const { field } = cursors;
  const { real, fakes } = cursors.carets;
  const regions = [real, ...fakes].some(
    (c) => c.active || c.anchor !== c.point,
  );
  const collapse = (c: Caret) => ({ ...c, anchor: c.point, active: false });
  setCarets(
    field,
    regions
      ? { real: collapse(real), fakes: fakes.map(collapse) }
      : { real, fakes: [] },
  );
  return true;
}

/**
 * A command that adds cursors, on the focused prompt box or block editor:
 * the text editors whose copy of the text shows them (drawCursors).
 */
function onCarets(
  change: (value: string, carets: Carets, arg?: PrefixArg) => Carets | string,
): (arg?: PrefixArg) => unknown {
  return onCursor(({ field, value }, arg) => {
    if (!(field instanceof HTMLTextAreaElement) || !previewOf(field))
      return PASS;
    const carets = cursorsOf(field)?.carets ?? {
      real: caretOf(field),
      fakes: [],
    };
    const result = change(value, carets, arg);
    if (typeof result === "string") return echo(result);
    setCarets(field, result);
  });
}

/** As Robert's rk/mc-mark-next-like-this-and-cycle-forward: mark more like this, then move the real cursor on to the next cursor. */
const markAndCycle = (step: 1 | -1) =>
  onCarets((value, carets) => {
    const marked = markLikeThis(value, carets, step);
    return typeof marked === "string" ? marked : cycle(marked, step);
  });

/**
 * mc/cycle-forward and mc/cycle-backward, round from the last cursor to the
 * first and back. Without other cursors and with emacs-selection, C-v and
 * M-v scroll the field's text a screen, as in Emacs (scrollText). Without
 * emacs-selection, M-v in a page's prompt box scrolls the page a screen up,
 * as PgUp does there (the page's scroll-up), and C-v keeps its browser
 * meaning, the paste.
 */
const cycleCursors = (step: 1 | -1) =>
  onCursor(({ field }) => {
    const cursors = cursorsOf(field);
    if (cursors)
      return setCarets(cursors.field, cycle(cursors.carets, step, true));
    if (savedEmacsSelection() && field instanceof HTMLTextAreaElement)
      return scrollText(field, step);
    const scroll =
      step === -1 && contexts()[0] === "panel"
        ? active()?.commands["scroll-up"]
        : undefined;
    return scroll ? scroll() : PASS;
  });

/**
 * C-v and M-v in a text field, as Emacs's scroll-up-command and
 * scroll-down-command: the text scrolls by the field's height less two
 * lines, and the cursor goes as many lines on, so that it keeps its place
 * on the screen. With an active mark, it selects as it goes. Where the text
 * scrolls no further, the cursor goes to the text's end or start, as Emacs
 * does with scroll-error-top-bottom.
 */
function scrollText(field: HTMLTextAreaElement, step: 1 | -1): void {
  const line = Number.parseFloat(getComputedStyle(field).lineHeight) || 20;
  const screen = Math.max(1, Math.round(field.clientHeight / line) - 2);
  const before = field.scrollTop;
  field.scrollTop = before + step * screen * line;
  const scrolled = field.scrollTop;
  const lines = Math.round(Math.abs(scrolled - before) / line);
  if (lines === 0) {
    setPoint(field, step > 0 ? field.value.length : 0);
    return;
  }
  const move = onMove((at) => lineMove(at, step > 0 ? "forward" : "backward"));
  for (let i = 0; i < lines; i++) move();
  // The cursor's moves scroll the field to show it: the screen's scroll stays.
  field.scrollTop = scrolled;
}

/**
 * The last C-l in a text field, as recenter's on a page: the field, its
 * cursor and scroll position, and the step, 0 for the center, 1 for the top,
 * and 2 for the bottom. The cycle goes on only while the cursor and the
 * scroll position stay as the last C-l left them.
 */
let textRecentered:
  | {
      field: HTMLTextAreaElement;
      point: number;
      scrollTop: number;
      step: number;
    }
  | undefined;

/**
 * Changes the focused text field's text as `join` says (join.ts), through
 * execCommand, as the editing commands do.
 */
function joinCommand(
  join: (
    value: string,
    start: number,
    end: number,
    arg?: PrefixArg,
  ) => Shift | undefined,
): (arg?: PrefixArg) => unknown {
  return onCursor(({ field, value, start, end }, arg) => {
    const change = join(value, start, end, arg);
    if (!change) return;
    field.setSelectionRange(change.from, change.to);
    document.execCommand("insertText", false, change.text);
    field.setSelectionRange(change.start, change.end);
  });
}

function recenterField(field: TextField): void {
  if (!(field instanceof HTMLTextAreaElement)) return;
  const line = pointLine(field);
  if (!line) return;
  const last = textRecentered;
  const point = pointOf(field);
  const step =
    last?.field === field &&
    last.point === point &&
    last.scrollTop === field.scrollTop
      ? (last.step + 1) % 3
      : 0;
  const margin = Number.parseFloat(getComputedStyle(field).paddingTop);
  const height = field.clientHeight;
  field.scrollTop = [
    (line.top + line.bottom - height) / 2,
    line.top - margin,
    line.bottom - height + margin,
  ][step] as number;
  textRecentered = { field, point, scrollTop: field.scrollTop, step };
}

/**
 * C-M-, (up) and C-M-. (down) in a text field: moves the cursor between the
 * top, center, and bottom lines currently visible in the field without
 * scrolling, matching rk/goto-window-top-center-up / -down in Emacs.
 */
function gotoWindowLineField(field: TextField, direction: "up" | "down"): void {
  textRecentered = undefined;
  if (!(field instanceof HTMLTextAreaElement)) {
    setPoint(field, 0);
    return;
  }
  const scrollTop = field.scrollTop;
  const vis = visibleFieldLines(field);
  if (vis) {
    if (!vis.length) return;
    const lineHeight =
      Number.parseFloat(getComputedStyle(field).lineHeight) || 20;
    const cur = pointLine(field);
    let current: number | null = null;
    if (cur) {
      const first = vis[0] as VisibleFieldLine;
      const last = vis.at(-1) as VisibleFieldLine;
      if (cur.top < first.top - lineHeight * 0.5) current = -1;
      else if (cur.top > last.top + lineHeight * 0.5) current = vis.length;
      else {
        let best = 0;
        let dist = Infinity;
        for (let i = 0; i < vis.length; i++) {
          const d = Math.abs((vis[i] as VisibleFieldLine).top - cur.top);
          if (d < dist) {
            dist = d;
            best = i;
          }
        }
        current = best;
      }
    }
    const target = windowLineTarget(current, 0, vis.length - 1, direction);
    setPoint(field, (vis[target] as VisibleFieldLine).index());
    field.scrollTop = scrollTop;
    return;
  }
  // Plain textarea without an OverType preview (e.g. merge box).
  const starts = [0];
  for (let i = 0; i < field.value.length; i++)
    if (field.value[i] === "\n") starts.push(i + 1);
  const style = getComputedStyle(field);
  const lineHeight = Number.parseFloat(style.lineHeight) || 20;
  const padTop = Number.parseFloat(style.paddingTop) || 0;
  const padBottom = Number.parseFloat(style.paddingBottom) || padTop;
  const contentHeight = Math.max(
    lineHeight,
    field.clientHeight - padTop - padBottom,
  );
  const firstVisible = Math.min(
    starts.length - 1,
    Math.max(0, Math.ceil((scrollTop - 0.5) / lineHeight)),
  );
  const lastVisible = Math.min(
    starts.length - 1,
    Math.max(
      firstVisible,
      Math.floor((scrollTop + contentHeight + 0.5) / lineHeight) - 1,
    ),
  );
  const point = pointOf(field);
  let current = starts.length - 1;
  for (let i = 0; i < starts.length; i++) {
    const next = starts[i + 1];
    if (next === undefined || point < next) {
      current = i;
      break;
    }
  }
  const target = windowLineTarget(
    current,
    firstVisible,
    lastVisible,
    direction,
  );
  setPoint(field, starts[target] ?? 0);
  field.scrollTop = scrollTop;
}

/**
 * The line-wrap toggle of each text editor's field (createTextEditor in
 * agent-panel.ts), which toggle-truncate-lines runs in the focused field.
 */
export const wrapToggles = new WeakMap<HTMLTextAreaElement, () => void>();

const lineCommands: Record<
  Commands<[typeof LINES]>,
  (arg?: PrefixArg) => unknown
> = {
  "join-line": joinCommand((value, start, end, arg) =>
    joinLines(value, start, end, hasPrefixArg(arg)),
  ),
  "join-next-line": joinCommand((value, start, end) =>
    joinLines(value, start, end, true),
  ),
  "join-lines-comma-separated": joinCommand((value, start, end) =>
    joinLinesWith(value, start, end, ","),
  ),
  "join-lines-space-separated": joinCommand((value, start, end) =>
    joinLinesWith(value, start, end, " "),
  ),
  "recenter-top-bottom": onCursor(({ field }) => recenterField(field)),
  "toggle-truncate-lines": onCursor(({ field }) => {
    const toggle =
      field instanceof HTMLTextAreaElement && wrapToggles.get(field);
    if (toggle) toggle();
    else echo("This field always wraps its lines");
  }),
};

/** Maximum cursors added by a counted mc/mark-next-lines or mc/mark-previous-lines. */
const MAX_CURSORS = 200;

const markLineCount = (dir: 1 | -1) =>
  onCarets((value, carets, arg) => {
    const n = checkedCount(arg);
    if (n === undefined || n === 0) return carets;
    const step: 1 | -1 = n * dir > 0 ? 1 : -1;
    const steps = Math.abs(n);
    let current = carets;
    let added = 0;
    for (let i = 0; i < steps; i++) {
      if (current.fakes.length + 1 >= MAX_CURSORS) {
        if (added === 0) return `At most ${MAX_CURSORS} cursors`;
        break;
      }
      const next = markLines(value, current, step);
      if (typeof next === "string") return added === 0 ? next : current;
      if (next.fakes.length === current.fakes.length) break;
      current = next;
      added++;
    }
    return current;
  });

const cursorCommands: Record<
  Commands<[typeof MULTIPLE_CURSORS]>,
  (arg?: PrefixArg) => unknown
> = {
  "mc/mark-next-lines": markLineCount(1),
  "mc/mark-previous-lines": markLineCount(-1),
  "mc/mark-next-like-this": markAndCycle(1),
  "mc/mark-previous-like-this": markAndCycle(-1),
  "mc/edit-lines": onCarets(editLines),
  "mc/cycle-forward": cycleCursors(1),
  "mc/cycle-backward": cycleCursors(-1),
};

/** OverType's copy of the field's text, where the layers draw. */
const previewOf = (field: TextField) =>
  field
    .closest(".overtype-wrapper")
    ?.querySelector<HTMLElement>(".overtype-preview");

/**
 * Draws the field's other cursors, and their regions, in a layer over
 * OverType's copy of its text, as the marks of a snippet's fields draw
 * (snippets.ts). The layer repeats the text unseen, so each mark lies on
 * its place. createTextEditor calls it after each redraw of the copy.
 */
export function drawCursors(field: HTMLTextAreaElement): void {
  const preview = previewOf(field);
  preview?.querySelector(".cursor-layer")?.remove();
  const fakes = cursorsOf(field)?.carets.fakes;
  if (!preview || !fakes) return;
  const { value } = field;
  const layer = document.createElement("span");
  layer.className = "cursor-layer";
  let from = 0;
  for (const caret of fakes) {
    const [start, end] = regionOf(caret);
    if (start < from) continue;
    const region = document.createElement("span");
    region.className = "cursor-region";
    region.textContent = value.slice(start, end);
    const cursor = document.createElement("span");
    cursor.className = "fake-cursor";
    const marks = caret.point === start ? [cursor, region] : [region, cursor];
    layer.append(value.slice(from, start), ...marks);
    from = end;
  }
  layer.append(value.slice(from));
  preview.append(layer);
}

// An edit of a command that runs once, such as a completion's, moves the
// other cursors with it. It took place at the real cursor, which has moved
// by then, so the cursors follow it as the marks do.
document.addEventListener("input", (e) => {
  const field = e.target;
  const cursors =
    field instanceof HTMLTextAreaElement && fieldCursors.get(field);
  if (!cursors || replaying) return;
  const moved = follow(cursors.value, field.value);
  cursors.fakes = cursors.fakes.map((c) => ({
    ...c,
    anchor: moved(c.anchor),
    point: moved(c.point),
  }));
  cursors.value = field.value;
  drawCursors(field);
});

// A paste goes in at each cursor, also a yank's (insertKill), after the
// prompt box took the images of its own (agent-panel.ts). The text that
// the cursors' last kills made gives each cursor its own kill back.
document.addEventListener("paste", (e) => {
  const cursors = cursorsOf(e.target as Element);
  const text = e.clipboardData?.getData("text/plain");
  if (!cursors || !text || e.defaultPrevented) return;
  e.preventDefault();
  const own = text === cursors.kills?.joined;
  forEachCursor(cursors.field, cursors.carets, (caret) =>
    document.execCommand("insertText", false, own ? (caret.kill ?? "") : text),
  );
});

// ---------------------------------------------------------------------------
// The document's listeners. They run once, from this module's load, and act
// on the active page (see registerKeys).

/** Unfinished prefix argument and/or multi-key command sequence. */
let keyState: KeyState = EMPTY_KEY_STATE;
/** Active element when `keyState` started, so a focus change cancels it. */
let prefixFocus: Element | null = null;
/** Unfinished editing prefix state inside a modal dialog's text field. */
let modalKeyState: KeyState = EMPTY_KEY_STATE;
/** The last key in a text field, which may start a chord. */
let lastKey: FirstKey | undefined;

/** Clears unfinished prefix arguments, pending sequences, and chord state. */
function resetKeys(clearEcho = false): void {
  const had = hasPendingKeys(keyState);
  keyState = EMPTY_KEY_STATE;
  prefixFocus = null;
  lastKey = undefined;
  if (held) {
    clearTimeout(held.timer);
    held = undefined;
  }
  if (clearEcho && had) echo("");
}

/** Clears unfinished keyboard state when ownership changes (e.g. buffer/window switch). */
export function resetPendingKeys(): void {
  resetKeys(true);
}

/** Whether a key sequence waits for its next key, as after C-c. */
export const sequencePending = (): boolean => keyState.pending.length > 0;

showTitle();

/** The frame's window commands (frame.ts). A document without a frame, such as a check's fixture page, has none. */
let windowCommand: (command: WindowCommand, arg?: PrefixArg) => void = () => {};

/** Gives the window commands to the frame, which runs them. */
export function setWindowCommand(
  run: (command: WindowCommand, arg?: PrefixArg) => void,
): void {
  windowCommand = run;
}

/**
 * Runs a registered command of the page in `root` (such as `page-down` or
 * `page-up` for `scroll-other-window`) without moving focus or changing the
 * active window.
 */
export function runPageCommand(
  root: HTMLElement,
  command: string,
  arg?: PrefixArg,
): boolean {
  const page =
    pages.find((p) => p.root === root) ??
    pages.find((p) => root.contains(p.root) && (p.page.hasKeys?.() ?? true));
  const act = page?.commands[command];
  if (!act) return false;
  act(arg);
  return true;
}

// Resumed, M-x lists the commands and settings anew, with their state now,
// of the page that is active then. The list closes with its page.
// A prefix argument (C-3 M-x ...) is captured for the chosen command and is
// never retained by resume (s-R).
const commandPalette = (arg?: PrefixArg): void => {
  openPalette(paletteEntries(arg), "M-x", {
    resume: () => commandPalette(),
    signal: active()?.signal,
    anyBuffer: true,
  });
};
const NEEDS_APP = "This command needs the Ama app";

/** Sends a command to the Ama desktop app, or says that it needs the app. */
function callApp<C extends AppCommand>(command: C, args: AppCommands[C]): void {
  const bridge = appBridge();
  if (!bridge) {
    echo(NEEDS_APP);
    return;
  }
  void bridge.call(command, args).catch((err) => {
    echo(`${command} failed: ${errorMessage(err)}`);
  });
}

/** Lists the app's tabs in the palette, and selects the picked one. */
async function switchToTab(): Promise<void> {
  const bridge = appBridge();
  if (!bridge) {
    echo(NEEDS_APP);
    return;
  }
  let tabs: TabInfo[];
  try {
    tabs = await bridge.call("tabs", {});
  } catch (err) {
    echo(`Listing tabs failed: ${errorMessage(err)}`);
    return;
  }
  if (!tabs.length) {
    echo("No tabs");
    return;
  }
  const start = Math.max(
    0,
    tabs.findIndex((tab) => tab.selected),
  );
  openPalette(
    tabs.map((tab) => ({
      label: tab.title || "Untitled",
      tag: tab.selected ? "current" : undefined,
      run: () => callApp("select-tab", { id: tab.id }),
    })),
    "Switch to tab",
    { start, resume: () => void switchToTab() },
  );
}

/** Goes to the tab at place `n` of the app's strip (M-1 to M-9). */
async function selectTabAt(n: number): Promise<void> {
  const bridge = appBridge();
  if (!bridge) {
    echo(NEEDS_APP);
    return;
  }
  try {
    const tab = (await bridge.call("tabs", {}))[n - 1];
    if (tab) await bridge.call("select-tab", { id: tab.id });
    else echo(`No tab ${n}`);
  } catch (err) {
    echo(`Going to tab ${n} failed: ${errorMessage(err)}`);
  }
}

const sharedCommands: Record<SharedCommand, (arg?: PrefixArg) => unknown> = {
  help: () => {
    const page = active();
    showHelp([...(page?.table ?? []), ...paletteTable()], page?.page.helpNote);
  },
  palette: commandPalette,
  "resume-list": (arg) => {
    if (!resumeList(hasPrefixArg(arg))) echo("No list to resume");
  },
  cancel: () => {
    // A search field with text empties first and keeps the focus. The
    // delete goes through execCommand, as the editing commands do, so it
    // sends the input event that filters the list.
    const search = searchField();
    if (search?.value) {
      search.select();
      document.execCommand("delete");
      return;
    }
    // Then selected text goes, and the field keeps the focus, as C-g
    // drops the region in Emacs.
    const focus = document.activeElement;
    const field =
      focus instanceof HTMLInputElement || focus instanceof HTMLTextAreaElement;
    if (
      field &&
      (focus.selectionStart !== focus.selectionEnd || markActive())
    ) {
      dropSelection(focus);
      return;
    }
    const page = active()?.page;
    if (page?.closePanel?.()) return;
    // Also a check box or a button in a panel that stays, such as the
    // question form on the conversation page.
    const leaves = isTextField(focus) || page?.panel?.contains(focus);
    if (focus instanceof HTMLElement && leaves) {
      focus.blur();
      return;
    }
    page?.clearMarks?.();
  },
  // Copies the focused text field's selection, or any selected text on the page
  // (such as an interactive prompt, a modal dialog, or a text display), to the
  // kill ring and clipboard. In a text field without either, it copies the
  // cursor's line from its first character that is no space, and leaves the
  // cursor, as M-w does in Robert's Emacs (rk/kill-ring-save).
  "kill-ring-save": () => {
    const focus = document.activeElement;
    if (isCursorTextField(focus)) {
      const start = focus.selectionStart ?? 0;
      const end = focus.selectionEnd ?? 0;
      if (start !== end) {
        const text = focus.value.slice(start, end);
        keepKill({ text, value: "", start: -1 }, false);
        dropSelection(focus);
        return;
      }
      if (replaying) return;
      if (copyDomSelection()) return;
      if (markActive()) dropSelection(focus);
      const from = focus.value.lastIndexOf("\n", start - 1) + 1;
      const to = focus.value.indexOf("\n", start);
      const line = focus.value.slice(from, to < 0 ? undefined : to).trimStart();
      if (!line) return;
      keepKill({ text: line, value: "", start: -1 }, false);
      echo("Copied the line");
      return;
    }
    if (!copyDomSelection()) echo("No text selected");
  },
  // In the Ama desktop app, new-tab goes through the bridge. In a browser:
  // on macOS, the menu of an installed Chrome app has no New Tab, so Cmd-T
  // does nothing there unless the page opens the tab. With noopener, the
  // tab opens in the app's window; without it, in a window of its own
  // (docs/keys.org).
  "new-tab": () => {
    if (appBridge()) {
      callApp("new-tab", {});
      return;
    }
    window.open("/", "_blank", "noopener");
  },
  // In the Ama desktop app, close-tab goes through the bridge. A browser
  // lets a page close only a tab that a script opened, or one with a single
  // page in its history. Storm's Chrome lifts that rule with
  // --blink-settings=allowScriptsToCloseWindows=true (docs/keys.org).
  "close-tab": () => {
    if (appBridge()) {
      callApp("close-tab", {});
      return;
    }
    window.close();
    if (!window.closed) echo("The browser keeps this tab open");
  },
  "rename-tab": renameTab,
  "next-tab": (arg) => {
    const n = checkedCount(arg);
    if (n) callApp("select-tab", { step: n });
  },
  "previous-tab": (arg) => {
    const n = checkedCount(arg);
    if (n) callApp("select-tab", { step: -n });
  },
  "move-tab-right": (arg) => {
    const n = checkedCount(arg);
    if (n) callApp("move-tab", { step: n });
  },
  "move-tab-left": (arg) => {
    const n = checkedCount(arg);
    if (n) callApp("move-tab", { step: -n });
  },
  "reopen-tab": () => callApp("reopen-tab", {}),
  "switch-to-tab": () => void switchToTab(),
  "close-other-tabs": () => callApp("close-other-tabs", {}),
  "select-tab-1": () => void selectTabAt(1),
  "select-tab-2": () => void selectTabAt(2),
  "select-tab-3": () => void selectTabAt(3),
  "select-tab-4": () => void selectTabAt(4),
  "select-tab-5": () => void selectTabAt(5),
  "select-tab-6": () => void selectTabAt(6),
  "select-tab-7": () => void selectTabAt(7),
  "select-tab-8": () => void selectTabAt(8),
  "select-tab-9": () => void selectTabAt(9),
  "history-back": () => {
    if (!appBridge()) {
      echo(NEEDS_APP);
      return;
    }
    history.back();
  },
  "history-forward": () => {
    if (!appBridge()) {
      echo(NEEDS_APP);
      return;
    }
    history.forward();
  },
  "edit-config": () =>
    void openOnServer(
      "/api/config/edit",
      {},
      "config.yaml",
      "Opened config.yaml in the editor",
    ),
  "edit-snippet": () => void editSnippets(),
  "set-stale-age": () => openStaleDialog(echo),
  "reset-stale-age": () => void resetStaleAge(echo),
  "sub-agents": () => void toggleSubAgents(),
  ...(Object.fromEntries(
    WINDOWS.commands.map(({ name }) => [
      name,
      (arg?: PrefixArg) => windowCommand(name, arg),
    ]),
  ) as Record<WindowCommand, (arg?: PrefixArg) => void>),
  // s-f and s-b step between a page's parts side by side first, as from a
  // conversation's block into the note beside it.
  "windmove-right": () => {
    if (!active()?.page.stepPart?.("right")) windowCommand("windmove-right");
  },
  "windmove-left": () => {
    if (!active()?.page.stepPart?.("left")) windowCommand("windmove-left");
  },
  // With config.yaml's windmove-prompts, a page's prompt box, while it
  // shows, is a step between the page and the windows above and below. s-n
  // goes from the page into the box, and from the box to the window below.
  // s-p goes from the box to the page, with the prompt kept, as at ESC, and
  // from the page to the window above. Where a window's focus lands is the
  // frame's (frame.ts, enter).
  "windmove-up": () => {
    if (savedWindmovePrompts() && active()?.page.stepPart?.("up")) return;
    const focus = document.activeElement;
    if (
      savedWindmovePrompts() &&
      focus instanceof HTMLElement &&
      active()?.page.panel?.contains(focus)
    )
      return focus.blur();
    windowCommand("windmove-up");
  },
  "windmove-down": () => {
    const page = active()?.page;
    if (savedWindmovePrompts() && page?.stepPart?.("down")) return;
    const inPanel = page?.panel?.contains(document.activeElement);
    if (!savedWindmovePrompts() || inPanel || !page?.focusPanel?.())
      windowCommand("windmove-down");
  },
  // lookup() handles argument introducers before command dispatch, so these never run.
  "prefix-argument": () => {},
  "digit-argument": () => {},
  "negative-argument": () => {},
  ...editing,
  ...cursorCommands,
  ...lineCommands,
};

// A touch screen's keyboard has no M-x, so a button opens the palette
// there. style.css shows it only on a touch screen.
document.body.insertAdjacentHTML(
  "beforeend",
  iconButton("commands", "Commands", 'id="palette-button"'),
);
document
  .getElementById("palette-button")
  ?.addEventListener("click", () => sharedCommands.palette());

/**
 * M-x: every command of the active page's table once, with its Emacs-style
 * prefixed name, Marginalia description, and domain section, merged with the
 * page's own dynamic entries. Focus-local sections float to the top so words
 * that fit several contexts pick the local command first.
 */
function paletteEntries(arg?: PrefixArg): PaletteEntry[] {
  const page = active();
  if (!page) return [];
  return buildMxEntries({
    table: page.table,
    page: pageTableName(page.page.table),
    contexts: contexts(),
    run: (name) => () => run(page, name, arg),
    checked: page.page.checked,
    extra: page.page.paletteEntries?.(),
  }).filter(
    // agent-start-meta needs config.yaml's meta-repo, so the palette lists it only then.
    (entry) => entry.label !== "agent-start-meta" || store.config?.metaRepo,
  );
}

/** The contexts of the bindings that apply where the focus is (see Context). */
function contexts(): Context[] {
  const focus = document.activeElement;
  const { panel, editor, merge, notes } = active()?.page ?? {};
  // A row of the question form: an option's pick or its "Other" field
  // (question-form.ts).
  // The merge box sits in the conversation's dock, its panel.
  if (merge && focus?.closest(merge)) return ["merge", "text", "everywhere"];
  if (panel?.contains(focus) && focus?.closest(".question-page"))
    return ["question", "panel", "writing", "text", "everywhere"];
  if (panel?.contains(focus)) return ["panel", "writing", "text", "everywhere"];
  if (editor && focus?.closest(editor))
    return ["editor", "writing", "text", "everywhere"];
  if (notes?.editor && focus?.closest(notes.editor))
    return ["note-editor", "writing", "text", "everywhere"];
  if (isTextField(focus)) return ["text", "everywhere"];
  if (notes?.has()) return ["note", "list", "everywhere"];
  return ["list", "everywhere"];
}

/** The command that a key runs alone on the active page, in the given contexts. */
function commandOf(name: string, contexts: Context[]): string | undefined {
  const found = lookup(active()?.table ?? [], EMPTY_KEY_STATE, name, contexts);
  return found.type === "run" ? found.command : undefined;
}

/**
 * Whether a key is a cancel key, also where the focus binds it to another
 * command, as a config may bind the panel's C-g to edit.
 */
function quits(name: string): boolean {
  return commandOf(name, ["everywhere"]) === "cancel";
}

/** The contexts of a modal dialog's text field, with modalTableOf's table. */
const MODAL: Context[] = ["text", "everywhere"];

/** Restricted table for modal dialogs: text editing, prefix args, cancel, and kill-ring-save. */
function modalTableOf(table: Table): Table {
  const allowed = new Set<string>([
    ...ARG_COMMANDS,
    "cancel",
    "kill-ring-save",
  ]);
  return table
    .map((section) =>
      section.context === "text"
        ? section
        : section.context === "everywhere"
          ? {
              ...section,
              commands: section.commands.filter((c) => allowed.has(c.name)),
            }
          : null,
    )
    .filter((s): s is NonNullable<typeof s> => s !== null);
}

/**
 * The keys of the open modal dialog. Returns whether the dialog took the key.
 * In the dialog's text field, the Emacs editing keys (including prefix
 * arguments) take keys the dialog leaves, and an active editing prefix
 * finishes or cancels before the dialog sees the key. Outside a text field,
 * M-w (kill-ring-save) still copies selected text in the dialog.
 */
function modalKey(dialog: Element, name: string): boolean {
  if (hasPendingKeys(modalKeyState)) return editingKey(name);
  const took =
    dialog === paletteDialog
      ? paletteKey(name)
      : dialog === help
        ? helpKey(name)
        : staleDialogKey(name) ||
          keepWarmDialogKey(name) ||
          compactWindowDialogKey(name) ||
          // The confirm dialog asks on every page, so its keys hold on every page.
          confirmDialogKey(name) ||
          (active()?.page.dialogKey?.(name) ?? false);
  if (took) {
    commandCount++;
    return true;
  }
  return editingKey(name);
}

/** Runs editing keys and prefix arguments in a modal dialog's text field, and kill-ring-save anywhere in a modal dialog. Returns whether it took the key. */
function editingKey(name: string): boolean {
  const page = active();
  const field = document.activeElement;
  if (!page) {
    modalKeyState = EMPTY_KEY_STATE;
    return false;
  }
  if (!isTextField(field)) {
    modalKeyState = EMPTY_KEY_STATE;
    const found = lookup(modalTableOf(page.table), EMPTY_KEY_STATE, name, [
      "everywhere",
    ]);
    if (found.type === "run" && found.command === "kill-ring-save") {
      commandCount++;
      run(page, "kill-ring-save");
      return true;
    }
    return false;
  }
  const prev = modalKeyState;
  const found = lookup(modalTableOf(page.table), prev, name, MODAL);
  if (found.type !== "prefix") commandCount++;
  modalKeyState = found.type === "prefix" ? found.state : EMPTY_KEY_STATE;
  if (found.type === "prefix") {
    echo(prefixHelp(found.state, found.next), true);
    return true;
  }
  if (found.type === "quit") {
    echo("Quit");
    return true;
  }
  if (found.type === "undefined") {
    echo(`${found.keys.join(" ")} is undefined`);
    return true;
  }
  if (found.type === "run") {
    const hadPrefix = prev.argKeys.length > 0 || prev.pending.length > 0;
    if (hadPrefix) echo("");
    if (found.command === "cancel") return false;
    const passed = run(page, found.command, found.arg) === PASS;
    return !passed || hadPrefix;
  }
  const hadPrefix = found.argKeys.length > 0;
  if (!hadPrefix) return false;
  echo("");
  if (typeTextEdit(name, found.arg, true)) return true;
  const moveCmd = isCursorTextField(field) ? MOVE_KEYS[name] : undefined;
  if (moveCmd) {
    run(page, moveCmd, found.arg);
    return true;
  }
  echo(`${[...found.argKeys, name].join(" ")} is undefined`);
  return true;
}

// A running go-to or search sees each key before the field's own
// listeners, such as the touch screen's RET, Copilot's ESC, and a
// snippet's TAB. A key that ends it goes on as usual.
document.addEventListener(
  "keydown",
  (e) => {
    const name = (avyRuns() || goTo || isearch) && keyName(e);
    if (!name) return;
    resetKeys(false);
    const command = commandOf(name, contexts());
    const took = avyRuns()
      ? avyKey(name, quits(name))
      : goTo
        ? goToKey(name, command, quits(name))
        : isearchKey(name, command, quits(name));
    if (!took) return;
    e.preventDefault();
    e.stopPropagation();
  },
  true,
);

document.addEventListener("keydown", (e) => {
  // A key that a part of the page handled itself stays handled. It ends
  // a waiting prefix, as ESC on a suggestion does after C-c q.
  if (e.defaultPrevented) {
    resetKeys(true);
    return;
  }
  // The browser moves the focus off a closed dialog only at its next
  // rendering, so a quick key would still go to the dialog's text field or
  // the panel. And input events can come before the dialog's close event.
  const focus = document.activeElement;
  if (focus instanceof HTMLElement && focus.closest("dialog:not([open])"))
    focus.blur();
  // Option keys take their names from their places (keyName): M-n, M-<. An
  // unbound one still types its character, since the page leaves it to the
  // browser.
  const field = document.activeElement;
  const name = keyName(e);
  if (!name) return;
  // An open popover, such as the overview's status menu, keeps all its
  // keys. The browser closes it on ESC.
  if (document.querySelector(":popover-open")) {
    resetKeys(true);
    return;
  }
  // A modal dialog takes only its own keys. ESC stays with the browser,
  // which closes the dialog, except in the palette (see closePalette).
  const dialog = topModalDialog();
  if (dialog) {
    // A key that finishes a prefix starts or ends no chord.
    const page = active();
    if (!page || hasPendingKeys(modalKeyState)) lastKey = undefined;
    else if (textChord(e, name, page, modalTableOf(page.table), MODAL)) return;
    if (modalKey(dialog, name)) e.preventDefault();
    return;
  }
  const page = active();
  if (!page) return;
  if (listChord(e, name, page)) return;
  const where = contexts();
  const unfinished = hasPendingKeys(keyState);
  if (unfinished) lastKey = undefined;
  else if (textChord(e, name, page, page.table, where)) return;
  const text =
    field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement;
  // A button that TAB reached in an item selects that item, so the keys
  // act where the focus ring is. A text field in an item, as a note's edit
  // beside its block, keeps the selection and the note's own mark.
  const item = isTextField(document.activeElement)
    ? null
    : document.activeElement?.closest<HTMLElement>(page.page.items);
  if (item && page.root.contains(item)) page.select(item.dataset.key);
  if (!unfinished) {
    // RET in a search field confirms the search: the field keeps its
    // text, and the keys go back to the list.
    const search = searchField();
    if (name === "RET" && search) {
      e.preventDefault();
      search.blur();
      return;
    }
    // C-c copies selected text. Only without a selection does it start
    // C-c C-c. With emacs-selection, C-c is a prefix, as in Emacs, in a text
    // field and on a page with a cursor in its text (KeyPage.point): so
    // C-c j , joins the region's lines, C-c n n notes the selected text, and
    // M-w copies. C-x is always a prefix, as in Emacs: C-w kills the text.
    const copies = !(savedEmacsSelection() && (text || page.page.point));
    if (name === "C-c" && copies && hasSelectedText()) return;
    // With other cursors, a cancel key drops their regions or them first.
    if (quits(name) && dropCursors()) {
      e.preventDefault();
      return;
    }
    // With an active mark, C-g drops the region first, as in Emacs, also
    // where the panel binds it to edit.
    if (markActive() && quits(name)) {
      e.preventDefault();
      sharedCommands.cancel();
      return;
    }
    // The page's cursor in its text, also in a note's (contexts): a cancel
    // key turns its region off first, and the browser's move keys move it,
    // unless the page binds the key: its command then moves the cursor by
    // passing the key on (pressKey).
    const point = where.includes("list") ? page.page.point : undefined;
    if (point && quits(name) && point.drop()) {
      e.preventDefault();
      return;
    }
    const moves =
      point && !commandOf(name, where) ? MOVE_KEYS[name] : undefined;
    if (moves && point?.commands[moves]) {
      e.preventDefault();
      run(page, moves);
      return;
    }
    // A focused button, link, or checkbox, in the list or the panel, keeps
    // these keys, so the keyboard can still press it and move on from it.
    // A text field is no such control: in the panel, RET sends. Neither
    // is a pick of the question form for the form's own keys.
    const control =
      document.activeElement !== document.body &&
      !isTextField(document.activeElement) &&
      !(where[0] === "question" && commandOf(name, ["question"]));
    if (control && ["RET", "SPC", "TAB", "S-TAB"].includes(name)) return;
  }
  pressKey(page, name, where, () => e.preventDefault());
});

/**
 * In a text field, also a modal dialog's, the second key of a chord takes
 * back the first one's character and runs the chord's command of `table`.
 * A held key that repeats starts no chord. Returns whether a chord ran.
 */
function textChord(
  e: KeyboardEvent,
  name: string,
  page: Registered,
  table: Table,
  where: Context[],
): boolean {
  const field = document.activeElement;
  const last = lastKey;
  lastKey = undefined;
  const text =
    field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement;
  if (!text || e.repeat) return false;
  const command =
    last?.field === field &&
    e.timeStamp - last.time < CHORD_DELAY &&
    chordCommand(table, last.name, name, where);
  if (command && takeBack(last)) {
    e.preventDefault();
    run(page, command);
    return true;
  }
  lastKey = firstKey(name, field, e.timeStamp);
  return false;
}

/** Handles an unbound key (or MOVE_KEYS fallback after PASS). Returns whether the key was consumed. */
function handleUnbound(
  page: Registered,
  name: string,
  where: Context[],
  arg: PrefixArg | undefined,
  argKeys: readonly string[],
  moveOnly = false,
): boolean {
  const hadPrefix = argKeys.length > 0;
  if (!moveOnly && typeTextEdit(name, arg, hadPrefix)) {
    // Prefix-driven insertion must not seed a text chord with the next key.
    if (hadPrefix) lastKey = undefined;
    return true;
  }
  const field = document.activeElement;
  if (hadPrefix && isCursorTextField(field)) {
    const moveCmd = MOVE_KEYS[name];
    if (moveCmd) {
      run(page, moveCmd, arg);
      return true;
    }
  }
  if (where.includes("list")) {
    const point = page.page.point;
    const moveCmd = point ? MOVE_KEYS[name] : undefined;
    if (moveCmd && point?.commands[moveCmd]) {
      run(page, moveCmd, arg);
      return true;
    }
    if (!moveOnly) {
      const scroll = SCROLL_KEYS[name];
      if (scroll) {
        scroll(
          page.page.scrollTarget?.() ?? page.root,
          hadPrefix ? arg : undefined,
        );
        return true;
      }
    }
  }
  if (!moveOnly && hadPrefix) {
    echo(`${[...argKeys, name].join(" ")} is undefined`);
    return true;
  }
  return false;
}

/** Runs a key's command, or goes on with a sequence. `prevent` takes the key from the browser. */
function pressKey(
  page: Registered,
  name: string,
  where: Context[],
  prevent: () => void,
): void {
  const prev = keyState;
  const found = lookup(page.table, prev, name, where);
  if (found.type !== "prefix") commandCount++;
  if (found.type === "prefix") {
    keyState = found.state;
    prefixFocus = document.activeElement;
    lastKey = undefined;
    prevent();
    echo(prefixHelp(found.state, found.next), true);
    return;
  }
  // Detach state before dispatching so focus transfers or modal dialogs keep
  // their local `arg` without colliding with transient state cleanup.
  keyState = EMPTY_KEY_STATE;
  prefixFocus = null;
  if (found.type === "unbound") {
    if (found.argKeys.length > 0) echo("");
    if (handleUnbound(page, name, where, found.arg, found.argKeys)) prevent();
    return;
  }
  if (found.type === "run") {
    const hadPrefix = prev.argKeys.length > 0 || prev.pending.length > 0;
    echo("");
    const passed = run(page, found.command, found.arg) === PASS;
    if (passed && hadPrefix) {
      if (prev.pending.length === 0)
        handleUnbound(page, name, where, found.arg, prev.argKeys, true);
      prevent();
      return;
    }
    // The keys before the last of a sequence went to the page, so only a
    // single key passes, and a move key moves the page's cursor.
    if (!passed || hadPrefix) prevent();
    else if (handleUnbound(page, name, where, found.arg, [], true)) prevent();
    return;
  }
  prevent();
  if (found.type === "quit") echo("Quit");
  else echo(`${found.keys.join(" ")} is undefined`);
}

/**
 * A key of the list that may start one of its chords, which waits for the
 * chord's other key on a page with a cursor in its text (point.ts).
 */
let held:
  | {
      page: Registered;
      name: string;
      time: number;
      timer: ReturnType<typeof setTimeout>;
    }
  | undefined;

/**
 * The list's chords, a trial: on a page with a cursor in its text, a
 * key that is part of a chord of the list, such as v of "<key-chord> v m",
 * waits CHORD_DELAY for the other key, and then runs its own command. The
 * list's plain letters type nothing, so the wait takes the place of the
 * text field's take-back. Returns whether the key started or ended a chord.
 */
function listChord(e: KeyboardEvent, name: string, page: Registered): boolean {
  const first = held;
  held = undefined;
  if (first) clearTimeout(first.timer);
  const chords =
    !hasPendingKeys(keyState) &&
    !e.repeat &&
    !isTextField(document.activeElement) &&
    page.page.point !== undefined;
  const command =
    chords &&
    first?.page === page &&
    e.timeStamp - first.time < CHORD_DELAY &&
    chordCommand(page.table, first.name, name, ["list"]);
  if (command) {
    e.preventDefault();
    run(page, command);
    return true;
  }
  if (first) pressKey(first.page, first.name, contexts(), () => {});
  if (!chords || !inChord(page.table, name, ["list"])) return false;
  e.preventDefault();
  const timer = setTimeout(() => {
    held = undefined;
    pressKey(page, name, contexts(), () => {});
  }, CHORD_DELAY);
  held = { page, name, time: e.timeStamp, timer };
  return true;
}

/**
 * The browser's scroll keys, where no command of the page binds them and no
 * text field has the focus: they scroll the active page's root, as they
 * scrolled the document before the root scrolled. Chrome gives them to an
 * inner scroller only after a real click inside it.
 * A screen is 87.5 % of the root's height, Chrome's own step.
 */
/** Inserts N copies of `text` after the cursor and keeps the cursor before them, as C-o does with newlines. */
function openText(text: string, command: string, arg?: PrefixArg) {
  const field = document.activeElement;
  if (!(field instanceof HTMLTextAreaElement) || field.readOnly) return PASS;
  const n = checkedNonNegative(arg, command);
  if (n === undefined || n === 0) return;
  const point = pointOf(field);
  field.setSelectionRange(point, point);
  document.execCommand("insertText", false, text.repeat(n));
  field.setSelectionRange(point, point);
}

const scrollStep =
  (dir: 1 | -1) =>
  (root: HTMLElement, arg?: PrefixArg): void => {
    const n = checkedCount(arg);
    if (n === undefined || n === 0) return;
    root.scrollBy({ top: dir * n * 0.875 * root.clientHeight });
  };

const SCROLL_KEYS: Record<
  string,
  (root: HTMLElement, arg?: PrefixArg) => void
> = {
  SPC: scrollStep(1),
  PgDn: scrollStep(1),
  "S-SPC": scrollStep(-1),
  PgUp: scrollStep(-1),
  Home: (root) => root.scrollTo({ top: 0 }),
  End: (root) => root.scrollTo({ top: root.scrollHeight }),
};

/** The browser's own move keys, by the editing command that moves the same way. */
const MOVE_KEYS: Record<string, Commands<[typeof EDITING]>> = {
  "←": "backward-char",
  "→": "forward-char",
  "↑": "previous-line",
  "↓": "next-line",
  Home: "beginning-of-line",
  End: "end-of-line",
  "C-←": "backward-word",
  "C-→": "forward-word",
  "C-Home": "beginning-of-buffer",
  "C-End": "end-of-buffer",
};

// With an active mark, the browser's own moves select from the mark, as
// the editing commands do: the browser would drop the selection. With other
// cursors, they move each cursor. This runs after the page's keys, so a key
// that the page took stays with it, as → on Copilot's suggestion.
document.addEventListener("keydown", (e) => {
  const move = MOVE_KEYS[keyName(e) ?? ""];
  if (!move || e.defaultPrevented) return;
  // At the start of a page's prompt box, ← and C-← go on into the page's
  // text, as C-b and M-b do, and so does ↑ on the box's first line, as C-p.
  if (UP.has(move) && leaveBox(move)) return e.preventDefault();
  const field = document.activeElement;
  const page = active();
  if (
    move === "previous-line" &&
    page &&
    field instanceof HTMLTextAreaElement &&
    lineStart(field.value, pointOf(field)) === 0 &&
    pointAbove()
  ) {
    e.preventDefault();
    run(page, move);
    return;
  }
  if (!(markActive() || cursorsOf())) return;
  e.preventDefault();
  atCursors(move, undefined, () => editing[move]());
});

// A click on an item, or on a button in it, selects the item. It runs
// before the page's own click handlers, so they act on the new selection.
document.addEventListener(
  "click",
  (e) => {
    const page = active();
    const item =
      page && (e.target as Element).closest<HTMLElement>(page.page.items);
    if (item && page.root.contains(item)) page.select(item.dataset.key);
  },
  true,
);

// The selection's bar turns gray while the keys go elsewhere (see style.css).
const markKeyFocus = () =>
  active()?.root.classList.toggle(
    "keys-elsewhere",
    !contexts().includes("list"),
  );
document.addEventListener("focusin", () => {
  if (hasPendingKeys(keyState) && document.activeElement !== prefixFocus)
    resetKeys(true);
  markKeyFocus();
});
document.addEventListener("focusout", () => {
  markKeyFocus();
  if (!hasPendingKeys(keyState)) return;
  queueMicrotask(() => {
    if (hasPendingKeys(keyState) && document.activeElement !== prefixFocus)
      resetKeys(true);
  });
});

// Clear unfinished prefix entry on composition, paste, or tab/window hiding.
document.addEventListener("compositionstart", () => resetKeys(true), true);
document.addEventListener(
  "paste",
  () => {
    if (!replaying) resetKeys(true);
  },
  true,
);
document.addEventListener("visibilitychange", () => {
  if (document.hidden) resetKeys(true);
});

// A normal browser window closes the tab on C-w before the page sees the
// key; only a Chrome app window passes it on (docs/keys.org). The page
// still sees Control go down. So while Control is down where C-w kills,
// the browser asks before the page goes away. Other Control keys that
// leave the page, such as C-S-r, then ask too.
let control = false;
const trackControl = (e: KeyboardEvent) => {
  if (e.key === "Control") control = e.type === "keydown";
};
document.addEventListener("keydown", trackControl);
document.addEventListener("keyup", trackControl);
// Chrome's question takes the focus before Control comes up, and so
// does a key that leaves the tab, such as C-PgDn.
addEventListener("blur", () => {
  control = false;
  resetKeys(true);
});
addEventListener("beforeunload", (e) => {
  const killsHere =
    isearch !== undefined || commandOf("C-w", contexts()) !== undefined;
  if (control && killsHere) e.preventDefault();
});
