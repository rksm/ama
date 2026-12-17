// The pages' keys, in Emacs notation such as "C-x n s", "M-x", and "TAB":
// the name of a keydown, one binding table per page, the lookup of key
// sequences, and the moves of the selected item. A page's help and palette
// read its table, so they cannot drift from the keys. This module has no DOM
// code, so tests can run it. keyboard.ts runs it on a page. See docs/keys.org.

import { STATUS as AGENT_STATUS } from "../view/view.ts";

// ---------------------------------------------------------------------------
// Key names

/** The parts of a keydown that name its key. */
export type KeyPress = Pick<
  KeyboardEvent,
  "key" | "code" | "ctrlKey" | "altKey" | "shiftKey" | "metaKey" | "isComposing"
>;

/** Named keys, as the help shows them. */
const NAMED: Record<string, string> = {
  Enter: "RET",
  Tab: "TAB",
  " ": "SPC",
  Escape: "ESC",
  ArrowDown: "↓",
  ArrowUp: "↑",
  ArrowLeft: "←",
  ArrowRight: "→",
  Home: "Home",
  End: "End",
  PageDown: "PgDn",
  PageUp: "PgUp",
};

const MODIFIERS = new Set([
  "Shift",
  "Control",
  "Alt",
  "AltGraph",
  "Meta",
  "OS",
  "Super",
  "Hyper",
  "CapsLock",
  "Fn",
]);

/**
 * The characters of the U.S. layout's keys other than the letters, by their
 * places, without and with Shift: what Option-key names on macOS (keyName).
 */
const PLACES: Record<string, readonly [string, string]> = {
  Digit1: ["1", "!"],
  Digit2: ["2", "@"],
  Digit3: ["3", "#"],
  Digit4: ["4", "$"],
  Digit5: ["5", "%"],
  Digit6: ["6", "^"],
  Digit7: ["7", "&"],
  Digit8: ["8", "*"],
  Digit9: ["9", "("],
  Digit0: ["0", ")"],
  Minus: ["-", "_"],
  Equal: ["=", "+"],
  BracketLeft: ["[", "{"],
  BracketRight: ["]", "}"],
  Backslash: ["\\", "|"],
  Semicolon: [";", ":"],
  Quote: ["'", '"'],
  Backquote: ["`", "~"],
  Comma: [",", "<"],
  Period: [".", ">"],
  Slash: ["/", "?"],
  Space: [" ", " "],
};

/**
 * The name of a keydown, such as "n", "N", "C-x", "M-<", "S-TAB", or "C-RET".
 * The Meta key (Cmd on macOS) is Emacs's super, "s-", as in "s-RET". A
 * printable key is its character, which already holds Shift, so "?" and "<"
 * work on any layout. A modifier alone and a keydown while an input method
 * composes text have no name: they stay with the browser.
 *
 * On macOS, Option composes characters: Option-x types "≈", and Option-n is
 * a dead key. So Option takes the keys' names from their places on the U.S.
 * layout (PLACES), as Robert's Emacs takes Option as Meta: Option-x is
 * "M-x", Option-/ is "M-/", and Option-Shift-. is "M->", also in a text
 * field. An Option key that no table binds still types its character, since
 * the page leaves it to the browser.
 */
export function keyName(e: KeyPress): string | undefined {
  if (e.isComposing || MODIFIERS.has(e.key)) return undefined;
  // Firefox under GNOME on Wayland, with IBus, gives C-SPC the key
  // "Unidentified". Its place still says Space.
  let key = e.key === "Unidentified" && e.code === "Space" ? " " : e.key;
  if (e.altKey && !/^[ -~]$/.test(key)) {
    const letter = /^Key([A-Z])$/.exec(e.code)?.[1];
    const place = PLACES[e.code];
    if (letter) key = e.shiftKey ? letter : letter.toLowerCase();
    else if (place) key = place[e.shiftKey ? 1 : 0];
  }
  // Chrome on macOS gives Cmd-Shift-T the key "t", where Linux gives "T".
  // A letter names its Shift by its case, so a chord with Shift takes the
  // upper case. Plain Shift stays as it is, so Caps Lock still types.
  if (e.shiftKey && (e.metaKey || e.ctrlKey) && /^[a-z]$/.test(key))
    key = key.toUpperCase();
  const named = NAMED[key];
  const printable = named === undefined && [...key].length === 1;
  return `${e.ctrlKey ? "C-" : ""}${e.altKey ? "M-" : ""}${e.shiftKey && !printable ? "S-" : ""}${e.metaKey ? "s-" : ""}${named ?? key}`;
}

/**
 * The character that a key types in a text field, such as "h", or " " for
 * SPC. The arrows have one-character names but type nothing.
 */
export function typedChar(name: string): string | undefined {
  if (name === "SPC") return " ";
  const named = Object.values(NAMED).includes(name);
  return !named && [...name].length === 1 ? name : undefined;
}

// ---------------------------------------------------------------------------
// The binding tables

/**
 * Where a binding applies. "list": the focus is neither in the page's panel,
 * such as the overview's agent panel, nor in a text field. "note": as
 * "list", while the cursor is in a note's rendered text, on the notes page
 * and in a card beside a conversation's blocks; its bindings come before
 * the list's. "note-editor": the focus is in a note's text field, where
 * "text" applies too. "panel": the
 * focus is in the panel. "editor": the focus is in the conversation page's
 * block editor. "question": the focus is on a row of the panel's question
 * form, where "panel" applies too. "writing": in the panel or the block
 * editor, for the aids of the prompt box's text editor. "merge": the focus
 * is in the conversation page's merge box, where "text" applies too.
 * "text": in every text field, also in a modal dialog's, for the Emacs
 * editing keys.
 * "everywhere": also in other text fields. Modal dialogs handle their own
 * keys, and leave the others to "text" in a text field. A sequence that
 * starts with C-x applies in every context, whatever its section, as
 * Emacs's C-x map is global (see GLOBAL). In a text field, a sequence whose
 * first key types its character, such as "F", never applies: the key types.
 * So a command can sit in the panel's section with keys of the list, as
 * new-branch's F and C-c f do, and only C-c f runs it there.
 */
export type Context =
  | "list"
  | "note"
  | "note-editor"
  | "merge"
  | "panel"
  | "question"
  | "editor"
  | "writing"
  | "text"
  | "everywhere";

/** The key sequences that apply in every context: those under C-x, as in Emacs. */
const GLOBAL = /^C-x /;

/** Whether a binding of a section in `context` applies where `contexts` apply. */
const applies = (
  context: Context,
  sequence: string,
  contexts: readonly Context[],
) =>
  GLOBAL.test(sequence) ||
  (contexts.includes(context) &&
    !(contexts.includes("text") && typesText(sequence.split(" ")[0] ?? "")));

export interface Section {
  title: string;
  context: Context;
  commands: readonly {
    name: string;
    label: string;
    keys: readonly string[];
    /** True when the command takes its keys only in the Ama desktop app. */
    appOnly?: boolean;
  }[];
}

/**
 * A page's bindings by section, in the help's order. A key is a sequence of
 * key names, such as "C-x n s". Each command has one label, which the help
 * and the palette show.
 */
export type Table = readonly Section[];

/** The names of a table's commands. */
export type Commands<T extends Table> = T[number]["commands"][number]["name"];

/**
 * The commands that keyboard.ts runs on every page. A table binds their keys
 * by holding HELP and EVERYWHERE.
 */
export type SharedCommand =
  | "help"
  | typeof SUB_AGENTS.name
  | typeof SET_STALE_AGE.name
  | Commands<[typeof EVERYWHERE]>
  | WindowCommand
  | Commands<[typeof EDITING]>
  | Commands<[typeof MULTIPLE_CURSORS]>
  | Commands<[typeof LINES]>;

export const HELP = {
  name: "help",
  label: "Show keyboard shortcuts",
  keys: ["?"],
} as const;

/**
 * The app-only command that goes to the tab at place `n` of the strip, on
 * M-n, as Chrome's Alt-1 to Alt-9 on Linux and Emacs's tab-bar with the
 * Meta modifier do. On storm Super with a digit switches the displays.
 */
function selectTab<N extends 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9>(n: N) {
  return {
    name: `select-tab-${n}`,
    label: `Go to tab ${n}`,
    keys: [`M-${n}`],
    appOnly: true,
  } as const;
}

export const EVERYWHERE = {
  title: "Everywhere, also in text fields",
  context: "everywhere",
  commands: [
    {
      name: "prefix-argument",
      label: "Start universal prefix argument",
      keys: ["C-u"],
    },
    {
      name: "digit-argument",
      label: "Supply numeric prefix argument",
      keys: ["C-1", "C-2", "C-3", "C-4", "C-5", "C-6", "C-7", "C-8", "C-9"],
    },
    {
      name: "negative-argument",
      label: "Supply negative prefix argument",
      keys: ["M--"],
    },
    { name: "palette", label: "Open command palette", keys: ["M-x"] },
    {
      name: "resume-list",
      label: "Reopen last palette list (C-u: pick recent list)",
      keys: ["s-R"],
    },
    {
      name: "cancel",
      label: "Cancel pending key, search, selection, panel, or field",
      keys: ["C-g", "ESC"],
    },
    {
      name: "kill-ring-save",
      label: "Copy selection, or a text field's line, to kill ring",
      keys: ["M-w"],
    },
    {
      name: "new-tab",
      label: "Open new tab on overview",
      keys: ["s-T", "C-T", "C-x t 2"],
    },
    {
      name: "close-tab",
      label: "Close current tab",
      keys: ["C-x t 0", "s-w"],
    },
    {
      name: "rename-tab",
      label: "Rename tab (empty resets to page title)",
      keys: ["C-x t r"],
    },
    {
      name: "next-tab",
      label: "Go to next tab",
      keys: ["C-TAB", "C-PgDn", "C-x t o"],
      appOnly: true,
    },
    {
      name: "previous-tab",
      label: "Go to previous tab",
      keys: ["C-S-TAB", "C-PgUp", "C-x t O"],
      appOnly: true,
    },
    {
      name: "move-tab-right",
      label: "Move tab right",
      keys: ["C-S-PgDn", "C-x t m"],
      appOnly: true,
    },
    {
      name: "move-tab-left",
      label: "Move tab left",
      keys: ["C-S-PgUp"],
      appOnly: true,
    },
    {
      name: "reopen-tab",
      label: "Reopen last closed tab",
      keys: ["C-x t u"],
      appOnly: true,
    },
    {
      name: "switch-to-tab",
      label: "Switch to tab by name",
      keys: ["C-x t RET"],
      appOnly: true,
    },
    selectTab(1),
    selectTab(2),
    selectTab(3),
    selectTab(4),
    selectTab(5),
    selectTab(6),
    selectTab(7),
    selectTab(8),
    selectTab(9),
    {
      name: "close-other-tabs",
      label: "Close other tabs",
      keys: ["C-x t 1"],
      appOnly: true,
    },
    {
      name: "history-back",
      label: "Go back in tab history",
      keys: ["M-←"],
      appOnly: true,
    },
    {
      name: "history-forward",
      label: "Go forward in tab history",
      keys: ["M-→"],
      appOnly: true,
    },
    {
      name: "edit-config",
      label: "Edit config.yaml in $EDITOR",
      keys: [],
    },
    {
      name: "edit-snippet",
      label: "Edit snippet in $EDITOR",
      keys: [],
    },
    {
      name: "reset-stale-age",
      label: "Reset stale age to config",
      keys: [],
    },
  ],
} as const satisfies Section;

/**
 * The frame's window commands, as in Emacs (BRIEF.org, "Frame and buffers"), and those
 * of Clippy's box (CLIPPY.org). The frame runs them (frame.ts), on every page
 * and also in text fields.
 */
export const WINDOWS = {
  title: "Windows",
  context: "everywhere",
  commands: [
    {
      name: "split-window-right",
      label: "Split window right",
      keys: ["C-x 3"],
    },
    {
      name: "split-window-below",
      label: "Split window below",
      keys: ["C-x 2"],
    },
    {
      name: "delete-window",
      label: "Close current window",
      keys: ["C-x 0"],
    },
    {
      name: "delete-other-windows",
      label: "Close other windows",
      keys: ["C-x 1"],
    },
    {
      name: "balance-windows",
      label: "Balance window sizes",
      keys: ["C-x +"],
    },
    {
      name: "other-window",
      label: "Focus next window",
      keys: ["C-x o"],
    },
    {
      name: "scroll-other-window",
      label: "Scroll other window down one screen",
      keys: ["C-M-v"],
    },
    {
      name: "scroll-other-window-down",
      label: "Scroll other window up one screen",
      keys: ["C-M-V"],
    },
    {
      name: "windmove-right",
      label: "Focus part or window to the right",
      keys: ["s-f", "M-s-→"],
    },
    {
      name: "windmove-left",
      label: "Focus part or window to the left",
      keys: ["s-b", "M-s-←"],
    },
    {
      name: "windmove-up",
      label: "Focus part above, or window above",
      keys: ["s-p", "M-s-↑"],
    },
    {
      name: "windmove-down",
      label: "Focus prompt box, or window below",
      keys: ["s-n", "M-s-↓"],
    },
    {
      name: "switch-to-buffer",
      label: "Switch buffer in current window",
      keys: ["C-x b", "s-t"],
    },
    {
      name: "switch-to-buffer-other-window",
      label: "Switch buffer in other window",
      keys: ["C-x 4 b"],
    },
    {
      name: "all-pins",
      label: "List all pinned blocks",
      keys: ["C-x r L"],
    },
    {
      name: "all-notes",
      label: "List all notes",
      keys: ["C-c n L"],
    },
    {
      name: "notes",
      label: "Open notes page",
      keys: ["C-c n a"],
    },
    {
      name: "new-note",
      label: "Capture a new note at the end of a file that you pick",
      keys: ["C-c n s"],
    },
    {
      name: "search-sessions",
      label: "Open session search page",
      keys: ["M-s r"],
    },
    {
      name: "recently-closed",
      label: "Open recently closed page",
      keys: [],
    },
    {
      name: "stats",
      label: "Open stats page",
      keys: [],
    },
    {
      name: "quota",
      label: "Open quota page",
      keys: [],
    },
    {
      name: "routines",
      label: "Open routines page (Ledger and log book)",
      keys: [],
    },
    {
      name: "routines-timeline",
      label: "Open routines timeline",
      keys: [],
    },
    {
      name: "routine-start",
      label: "Start routine with its keeper",
      keys: [],
    },
    {
      name: "status",
      label: "Open status and logs page",
      keys: [],
    },
    {
      name: "manage-global-mcp",
      label: "Open global MCP servers",
      keys: [],
    },
    {
      name: "previous-buffer",
      label: "Switch to previous buffer",
      keys: ["C-x ←"],
    },
    {
      name: "next-buffer",
      label: "Switch to next buffer",
      keys: ["C-x →"],
    },
    {
      name: "kill-buffer",
      label: "Close current buffer, or Clippy in its box",
      keys: ["C-x k"],
    },
    { name: "agent-start-meta", label: "Start meta agent", keys: [] },
    { name: "agent-start-scratch", label: "Start scratch agent", keys: [] },
    {
      name: "winner-undo",
      label: "Undo window layout change",
      keys: ["C-c ←"],
    },
    {
      name: "winner-redo",
      label: "Redo window layout change",
      keys: ["C-c →"],
    },
    // Clippy's box is a window of the frame too (src/page/clippy.ts).
    {
      name: "clippy",
      label: "Toggle Clippy (starts if stopped)",
      keys: ["C-c c"],
    },
    {
      name: "clippy-close",
      label: "Close Clippy and stop its agent",
      keys: [],
    },
    {
      name: "clippy-promote",
      label: "Promote Clippy to regular agent",
      keys: [],
    },
  ],
} as const satisfies Section;

export type WindowCommand = Commands<[typeof WINDOWS]>;

/**
 * Shows the row's conversation in the other window, and keeps the row
 * selected, as ibuffer's C-o does. The overview, Recently closed, stats, and
 * search pages bind it.
 */
const DISPLAY_OTHER_WINDOW = {
  name: "display-other-window",
  label: "Display conversation in other window (keep focus)",
  keys: ["C-o"],
} as const;

/**
 * Opens the row's conversation in the other window and focuses it. The
 * overview, Recently closed, stats, and search pages bind it.
 */
const CONVERSATION_OTHER_WINDOW = {
  name: "conversation-other-window",
  label: "Open conversation in other window",
  keys: ["M-RET"],
} as const;

/**
 * Listing pins and notes on pages that are not a conversation: C-x r l and
 * C-c n l open the global lists, while CONVERSATION scopes them to its agent.
 */
const GLOBAL_LISTS = {
  title: "Pins and notes, also in text fields",
  context: "everywhere",
  commands: [
    {
      name: "pins",
      label: "List all pinned blocks",
      keys: ["C-x r l"],
    },
    {
      name: "list-notes",
      label: "List all notes",
      keys: ["C-c n l"],
    },
  ],
} as const satisfies Section;

/**
 * Stops the agent's turn, as Emacs's kill-compilation does. The overview and
 * the conversation page bind it in the list and in the panel, so the help
 * shows it in both sections and the palette lists it once.
 */
/**
 * Sends the prompt into the running turn of a runner's agent, where send
 * queues it for the turn's end (BRIEF.org, "Decisions": mid-turn send).
 * The panel of the overview and of the conversation page bind it.
 */
export const STEER = {
  name: "steer",
  label: "Steer running turn with prompt",
  keys: ["M-RET"],
} as const;

export const STOP = {
  name: "stop",
  label: "Stop current agent turn",
  keys: ["C-c C-k"],
} as const;

/**
 * Lists the prompts sent before in the palette, and puts the picked one in
 * the prompt box, as a shell's C-r does. Its key is M-r, as in Emacs's
 * shell, since C-r is isearch-backward. The panel of the overview and of
 * the conversation page bind it.
 */
export const SEARCH_PROMPTS = {
  name: "search-prompts",
  label: "Search previously sent prompts",
  keys: ["M-r"],
} as const;

const INSERT_CONVERSATION = {
  name: "insert-conversation",
  label: "Insert agent links at cursor",
  keys: ["C-x i"],
} as const;

/**
 * Steps through the prompts of the agent's conversation in the prompt box,
 * as a shell's history: M-↑ puts the prompt sent before in place of the
 * box's text, and M-↓ the one sent after, and at last the text that the
 * box held before the first M-↑. The panel of the overview and of the
 * conversation page bind them. ↑ and ↓ move the cursor, on the conversation
 * page also up into the conversation's text.
 */
export const SENT_PROMPTS = [
  {
    name: "previous-sent-prompt",
    label: "Insert previous sent prompt",
    keys: ["M-↑"],
  },
  {
    name: "next-sent-prompt",
    label: "Insert next sent prompt (or draft)",
    keys: ["M-↓"],
  },
] as const;

/**
 * The agent's stack of staged prompts, as Claude Code's stash, but with
 * room for more than one: stage-prompt pushes the box's text and empties
 * the box, and pop-staged-prompt takes the newest back. A send takes it back
 * too. The panel of the overview and of the conversation page bind them.
 */
export const STAGING = [
  {
    name: "stage-prompt",
    label: "Stage current prompt draft",
    keys: ["C-M-s"],
  },
  {
    name: "pop-staged-prompt",
    label: "Pop newest staged prompt (swaps with current draft)",
    keys: ["C-M-S"],
  },
] as const;

/**
 * Takes the newest prompt of a runner's queue back into the prompt box, as
 * its Take out button does, so that M-RET can steer it. The panel of the
 * overview and of the conversation page bind it.
 */
export const TAKE_OUT = {
  name: "take-out-queued",
  label: "Move newest queued prompt back into prompt box",
  keys: ["C-c u"],
} as const;

/**
 * Sends all non-held queued prompts of a working agent into its running turn
 * as steering messages, in order. Both pages bind it in the list and the panel.
 */
export const STEER_QUEUED = {
  name: "steer-queued",
  label: "Steer all queued prompts into running turn",
  keys: ["C-c s"],
} as const;

/**
 * Cancels one of the agent's waits (src/view/waits.ts), which it set with
 * `ama wait`: the one picked from a menu of them, after a question.
 * The conversation page binds it in the list and in the panel, for an open
 * or a closed agent.
 */
export const CANCEL_WAIT = {
  name: "cancel-wait",
  label: "Cancel one of the agent's waits",
  keys: ["C-c w"],
} as const;

/**
 * immediate-send, the mode of the prompt box in which RET sends
 * (agent-panel.ts). While it is off, RET starts a new line there, and
 * send's other keys send. The panel of the overview and of the conversation
 * page bind them.
 */
export const IMMEDIATE_SEND = [
  {
    name: "immediate-send",
    label: "Toggle immediate-send mode",
    keys: [],
  },
  {
    name: "immediate-send-on",
    label: "Enable immediate-send mode",
    keys: [],
  },
  {
    name: "immediate-send-off",
    label: "Disable immediate-send mode",
    keys: [],
  },
] as const;

/**
 * The word completion in the prompt box (completion.ts): complete-word lists
 * the words of the conversation that fit the word at the cursor, as Emacs's
 * company does. The panel of the overview and of the conversation page bind
 * it.
 */
export const COMPLETE_WORD = {
  name: "complete-word",
  label: "Complete word from conversation",
  keys: ["C-M-i", "M-/"],
} as const;

/**
 * The file completion in the prompt box (completion.ts): complete-file lists
 * the files in the agent's working directory that fit the path at the
 * cursor, and a pick puts in the path. The panel of the overview and of the
 * conversation page bind it.
 */
export const COMPLETE_FILE = {
  name: "complete-file",
  label: "Complete file path from working directory",
  keys: ["C-x C-f"],
} as const;

/**
 * Copilot's suggestion in the prompt box (copilot.ts), with the names of
 * Emacs's copilot-mode. The accept commands and the next and previous ones
 * leave their keys to the box while no suggestion shows, so → still moves
 * the cursor. ESC and C-g drop a suggestion: these are the box's own keys,
 * as the completion list's are. The panel of the overview and of the
 * conversation page bind them.
 */
export const COPILOT = [
  {
    name: "copilot-accept-completion",
    label: "Accept Copilot suggestion",
    keys: ["→"],
  },
  {
    name: "copilot-accept-completion-by-word",
    label: "Accept next word of Copilot suggestion",
    keys: ["C-M-→"],
  },
  {
    name: "copilot-accept-completion-by-line",
    label: "Accept next line of Copilot suggestion",
    keys: ["C-c q l"],
  },
  {
    name: "copilot-next-completion",
    label: "Show next Copilot suggestion",
    keys: ["C-c q n"],
  },
  {
    name: "copilot-previous-completion",
    label: "Show previous Copilot suggestion",
    keys: ["C-c q p"],
  },
  {
    name: "copilot-complete",
    label: "Request Copilot suggestion",
    keys: ["C-c q c"],
  },
  {
    name: "copilot-mode",
    label: "Toggle Copilot suggestions (this browser)",
    keys: [],
  },
  {
    name: "copilot-restart",
    label: "Restart Copilot language server",
    keys: [],
  },
] as const;

/**
 * Lists the snippets in the palette, and puts the picked one in the prompt
 * box (BRIEF.org, "Snippets"). The keys of a snippet's fields are the box's
 * own (snippets.ts). The panel of the overview and of the conversation page
 * bind it.
 */
export const INSERT_SNIPPET = {
  name: "insert-snippet",
  label: "Insert snippet at cursor",
  keys: [],
} as const;

/**
 * Asks for a name, makes a snippet file from a template with the prompt
 * box's text as its body, and opens it in $EDITOR on the server's machine.
 * The panel of the overview and of the conversation page bind it.
 */
export const NEW_SNIPPET = {
  name: "new-snippet",
  label: "Create snippet and edit in $EDITOR",
  keys: [],
} as const;

/**
 * Inserts a note's link, picked in the palette of all notes, at the cursor
 * of any text editor: an id: link in org source, and a note link in
 * Markdown (note-commands.ts).
 */
const INSERT_NOTE_LINKS = {
  name: "insert-note-links",
  label: "Insert a note's link at the cursor",
  keys: ["C-c n i"],
} as const;

/**
 * Moves the lines of the cursor or the selection in the prompt box in and
 * out, as Markdown lists want (indent.ts). In the panel's other fields TAB
 * and S-TAB move the focus. The panel of the overview and of the
 * conversation page bind them.
 */
export const INDENT = [
  {
    name: "indent",
    label: "Indent line or selection",
    keys: ["TAB"],
  },
  {
    name: "outdent",
    label: "Unindent line or selection",
    keys: ["S-TAB"],
  },
] as const;

/** Closes the agent, after the Close dialog (close-dialog.ts). The overview, the conversation page, and the log bind it. */
export const CLOSE = {
  name: "close",
  label: "Close agent (C-u: also forget)",
  keys: ["k"],
} as const;

/**
 * Lists the conversations that a Claude, Codex, or Antigravity agent can
 * resume, as sending /resume does (resume.ts). The overview and the
 * conversation page bind it.
 */
export const RESUME = {
  name: "resume",
  label: "Resume another conversation in agent",
  keys: ["R"],
} as const;

/**
 * Starts a branch of the agent: a new agent of its workspace with a copy of
 * its conversation and a link back, after the branch dialog
 * (fork-dialog.ts), and opens the new agent's conversation page. On the
 * conversation page, the branch leaves after the selected block's turn
 * (BRIEF.org, "Branches"). The overview and the conversation page bind it.
 */
export const FORK = {
  name: "new-branch",
  label: "Create branch at selected block (with side chat)",
  keys: ["F", "C-c f"],
} as const;

/**
 * Keeps a Claude Code or Codex Astra agent's prompt cache warm until a
 * chosen deadline (keep-warm-dialog.ts). The overview and the conversation
 * page bind it in the list and in the panel, where only C-c W runs it.
 */
export const KEEP_WARM = {
  name: "keep-warm",
  label: "Keep prompt cache warm",
  keys: ["W", "C-c W"],
} as const;

/**
 * Sets a Claude agent's auto-compact window (compact-window-dialog.ts). The
 * conversation page binds it in the list and in the panel, without default
 * keys; a click on the context segment runs it too.
 */
export const COMPACT_WINDOW = {
  name: "compact-window",
  label: "Set the auto-compact window",
  keys: [],
} as const;

/**
 * Restarts the runner of a runner's agent with the current code, also one
 * that hangs (runner-actions.ts). The overview and the conversation page
 * bind it, without default keys.
 */
export const RESTART = {
  name: "restart",
  label: "Restart agent runner on current code",
  keys: [],
} as const;

/**
 * Opens the MCP servers of an agent (mcp-dialog.ts). The overview and the
 * conversation page bind it, without default keys.
 */
export const MANAGE_MCP = {
  name: "manage-mcp",
  label: "Open agent MCP servers",
  keys: [],
} as const;

/**
 * Starts a new conversation for a runner's agent, with its harness's own
 * command (runner-actions.ts). The overview and the conversation page bind
 * it in the list and in the agent panel, as stop.
 */
export const NEW_CONVERSATION = {
  name: "new-conversation",
  label: "Start fresh conversation (/clear)",
  keys: ["s-k"],
} as const;

/**
 * Moves a runner's agent to another folder at the end of its turn, with a
 * restart in that folder (runner-actions.ts). The overview and the
 * conversation page bind it, without default keys.
 */
export const CHANGE_FOLDER = {
  name: "change-folder",
  label: "Change agent working directory (after turn)",
  keys: [],
} as const;

/**
 * Rename a runner's agent and move it to another workspace, in the palette
 * (runner-actions.ts). The overview and the conversation page bind them,
 * without default keys.
 */
export const RENAME_AGENT = {
  name: "rename-agent",
  label: "Rename agent",
  keys: [],
} as const;

export const MOVE_AGENT = {
  name: "move-agent",
  label: "Move agent to another workspace",
  keys: [],
} as const;

/**
 * Lists the agent's models, efforts, and other profiles in the palette. The
 * conversation page binds it in the list and in the panel, where only C-c m
 * runs it, as C-c f runs new-branch.
 */
const MODEL = {
  name: "model",
  label: "Switch agent model, effort, or harness",
  keys: ["m", "C-c m"],
} as const;

/** Switch a runner's agent to another permission mode, in the palette. */
export const PERMISSION_MODE = {
  name: "permission-mode",
  label: "Switch agent permission mode",
  keys: [],
} as const;

/**
 * The server's "Show sub-agents" switch, for every page of the dashboard. The
 * overview, the conversation page, and the Recently closed page bind it, and
 * keyboard.ts runs it.
 */
export const SUB_AGENTS = {
  name: "sub-agents",
  label: "Toggle sub-agents visibility",
  keys: ["t a"],
} as const;

/**
 * The stale age dialog, which overrides config.yaml's stale-days. The overview
 * binds it, since only the overview hides stale agents, and keyboard.ts runs it.
 */
export const SET_STALE_AGE = {
  name: "set-stale-age",
  label: "Set stale age (overrides config)",
  keys: ["t S"],
} as const;

/**
 * The log book's switch between the selected routine and all routines
 * (routines-log.ts). Both parts of the Routines page bind it: the list's
 * and the opened routine's run the log book's.
 */
const TOGGLE_ALL_ROUTINES = {
  name: "toggle-all-routines",
  label: "Toggle log book between routine and all routines",
  keys: ["t a"],
} as const;

const TOGGLE_LOG_BOOK = {
  name: "toggle-log-book",
  label: "Toggle log book pane on Routines page",
  keys: ["t b"],
} as const;

const TOGGLE_TIMELINE = {
  name: "toggle-timeline",
  label: "Toggle timeline pane on Routines page",
  keys: ["t i"],
} as const;

const SHOW_TIMELINE = {
  name: "show-timeline",
  label: "Open full-page routines timeline",
  keys: ["T"],
} as const;

/**
 * One step up on the Routines page, in both of its parts: from an opened
 * routine to the Ledger, and from the Ledger to the overview. C-x C-j is
 * Emacs's dired-jump, from a file to the list that holds it.
 */
const QUIT_ROUTINES = {
  name: "quit",
  label: "Go back: to the Ledger, or from it to the overview",
  keys: ["q", "C-x C-j"],
} as const;

/** Asks the providers for the quota now (POST /api/quota). The quota page binds it to g, the conversation page to no key. */
const FETCH_QUOTA = {
  name: "fetch-quota",
  label: "Refresh quota now",
} as const;

/**
 * Opens the label picker (labels.ts): for the overview's selected agent or
 * workspace, and for the conversation page's agent.
 */
export const EDIT_LABELS = {
  name: "edit-labels",
  label: "Edit agent or workspace labels",
  keys: ["l"],
} as const;

/** Cleans up the agent and then closes it, after the Close dialog, or cancels a pending one. */
export const CLOSE_AND_CLEANUP = {
  name: "close-and-cleanup",
  label: "Clean up and close agent (or cancel)",
  keys: ["K"],
} as const;

/**
 * The question form of the agent panel (question-form.ts). Its section comes
 * before the panel's in a table, so its keys win over the panel's there,
 * such as RET over send's (see lookup).
 */
export const QUESTION = {
  title: "In the question form",
  context: "question",
  commands: [
    {
      name: "answer-question",
      label: "Advance or submit question form",
      keys: ["RET"],
    },
  ],
} as const;

/**
 * The aids for writing in the prompt box, in the conversation page's block
 * editor, and in a note's field, which share one text editor
 * (createTextEditor in agent-panel.ts). The page runs them on the box that
 * has the focus.
 */
const NEWLINE = {
  name: "newline",
  label: "Insert newline (continues list items)",
  keys: ["C-j", "S-RET"],
} as const;

export const WRITING = {
  title: "Writing text",
  context: "writing",
  commands: [
    NEWLINE,
    {
      name: "edit",
      label: "Edit current text in $EDITOR",
      keys: ["C-c '"],
    },
    COMPLETE_WORD,
    COMPLETE_FILE,
    ...COPILOT,
    INSERT_SNIPPET,
    NEW_SNIPPET,
    INSERT_NOTE_LINKS,
    ...INDENT,
  ],
} as const;

/**
 * Emacs keys in every text field: the prompt box, the block editor, the
 * search fields, the palette's field, and the dialogs' fields. Chrome
 * ignores the GTK Emacs key theme (see docs/keys.org).
 */
/**
 * Multiple cursors in the prompt box and the block editor, as Emacs's
 * multiple-cursors with Robert's keys. keyboard.ts runs them, and runs the
 * editing commands and the typed keys at each cursor (cursors.ts).
 */
export const MULTIPLE_CURSORS = {
  title: "Multiple cursors",
  context: "writing",
  commands: [
    {
      name: "mc/mark-next-lines",
      label: "Add cursor on next line",
      keys: ["C-M-n"],
    },
    {
      name: "mc/mark-previous-lines",
      label: "Add cursor on previous line",
      keys: ["C-M-p"],
    },
    {
      name: "mc/mark-next-like-this",
      label: "Add cursor at next match of selection (or next line)",
      keys: ["C->"],
    },
    {
      name: "mc/mark-previous-like-this",
      label: "Add cursor at previous match of selection (or previous line)",
      keys: ["C-<"],
    },
    {
      name: "mc/edit-lines",
      label: "Add cursor to each selected line",
      keys: ["C-x R"],
    },
    {
      name: "mc/cycle-forward",
      label: "Focus next cursor (or scroll down)",
      keys: ["C-v"],
    },
    {
      name: "mc/cycle-backward",
      label: "Focus previous cursor (or scroll up)",
      keys: ["M-v"],
    },
  ],
} as const satisfies Section;

/**
 * Line commands of the prompt box and the block editor: the joins, as
 * Robert's rk/join-line and rk/join-lines-with in Emacs (join.ts), Emacs's
 * recenter-top-bottom, and toggle-truncate-lines, which Robert's Emacs
 * binds to M-L l t. keyboard.ts runs them.
 */
export const LINES = {
  title: "Lines",
  context: "writing",
  commands: [
    {
      name: "join-line",
      label: "Join line with previous, or join selection (C-u: next line)",
      keys: ["M-^", "C-c j j"],
    },
    {
      name: "join-next-line",
      label: "Join line with next, or join selection",
      keys: ["C-c j J"],
    },
    {
      name: "join-lines-comma-separated",
      label: "Join selected lines with commas",
      keys: ["C-c j ,"],
    },
    {
      name: "join-lines-space-separated",
      label: "Join selected lines with spaces",
      keys: ["C-c j SPC"],
    },
    {
      name: "recenter-top-bottom",
      label: "Recenter cursor line (center, top, bottom)",
      keys: ["C-l"],
    },
    {
      name: "toggle-truncate-lines",
      label: "Toggle line wrap in this field",
      keys: ["s-L l t"],
    },
  ],
} as const satisfies Section;

const WINDOW_LINE = [
  {
    name: "goto-window-top-center-up",
    label: "Move cursor up to bottom, center, or top of view",
    keys: ["C-M-,"],
  },
  {
    name: "goto-window-top-center-down",
    label: "Move cursor down to top, center, or bottom of view",
    keys: ["C-M-."],
  },
] as const;

export const EDITING = {
  title: "Editing text",
  context: "text",
  commands: [
    {
      name: "beginning-of-line",
      label: "Move to start of line",
      keys: ["C-a"],
    },
    {
      name: "end-of-line",
      label: "Move to end of line",
      keys: ["C-e"],
    },
    { name: "next-line", label: "Move down one line", keys: ["C-n"] },
    {
      name: "previous-line",
      label: "Move up one line",
      keys: ["C-p"],
    },
    {
      name: "forward-char",
      label: "Move forward one character",
      keys: ["C-f"],
    },
    {
      name: "backward-char",
      label: "Move backward one character",
      keys: ["C-b"],
    },
    { name: "forward-word", label: "Move forward one word", keys: ["M-f"] },
    { name: "backward-word", label: "Move backward one word", keys: ["M-b"] },
    {
      name: "forward-sentence",
      label: "Move to end of sentence",
      keys: ["M-e"],
    },
    {
      name: "backward-sentence",
      label: "Move to start of sentence",
      keys: ["M-a"],
    },
    {
      name: "forward-paragraph",
      label: "Move to end of paragraph",
      keys: ["C-↓"],
    },
    {
      name: "backward-paragraph",
      label: "Move to start of paragraph",
      keys: ["C-↑"],
    },
    {
      name: "beginning-of-buffer",
      label: "Move to start of text",
      keys: ["M-<"],
    },
    {
      name: "end-of-buffer",
      label: "Move to end of text",
      keys: ["M->"],
    },
    ...WINDOW_LINE,
    {
      name: "open-line",
      label: "Insert newline after cursor",
      keys: ["C-o"],
    },
    {
      name: "open-space",
      label: "Insert space after cursor",
      keys: ["S-SPC"],
    },
    {
      name: "delete-char",
      label: "Delete character after cursor",
      keys: ["C-d"],
    },
    {
      name: "transpose-chars",
      label: "Transpose characters around cursor",
      keys: ["C-t"],
    },
    {
      name: "transpose-words",
      label: "Transpose words around cursor",
      keys: ["M-t"],
    },
    { name: "kill-line", label: "Kill to end of line", keys: ["C-k"] },
    { name: "kill-word", label: "Kill to end of word", keys: ["M-d"] },
    {
      name: "backward-kill-word",
      label: "Kill to start of word",
      keys: ["M-Backspace"],
    },
    {
      name: "delete-backward-line",
      label: "Delete to start of line",
      keys: ["s-Backspace"],
    },
    {
      name: "duplicate-line",
      label: "Duplicate line or selection",
      keys: ["s-D"],
    },
    {
      name: "insert-date",
      label: "Insert today's date, YYYY-MM-DD (C-u: and the time, HH:MM:SS)",
      keys: [],
    },
    {
      name: "move-text-up",
      label: "Move line or selection up",
      keys: ["C-s-p"],
    },
    {
      name: "move-text-down",
      label: "Move line or selection down",
      keys: ["C-s-n"],
    },
    { name: "kill-region", label: "Kill selection", keys: ["C-w"] },
    {
      name: "yank",
      label: "Yank from kill ring or clipboard",
      keys: ["C-y"],
    },
    {
      name: "yank-pop",
      label: "Cycle kill ring after yank, or list kills",
      keys: ["M-y"],
    },
    {
      name: "select-word",
      label: "Select next word",
      keys: ["M-@"],
    },
    {
      name: "select-line",
      label: "Select current or next line",
      keys: ["M-l"],
    },
    {
      name: "select-paragraph",
      label: "Select current or next paragraph",
      keys: ["M-h"],
    },
    { name: "select-all", label: "Select all text", keys: ["C-x h"] },
    {
      name: "iy-go-to-char",
      label: "Jump forward to typed character",
      keys: ["<key-chord> h ,"],
    },
    {
      name: "iy-go-up-to-char-backward",
      label: "Jump backward up to typed character",
      keys: ["<key-chord> m h"],
    },
    {
      name: "isearch-forward",
      label: "Incremental search forward",
      keys: ["C-s"],
    },
    {
      name: "isearch-backward",
      label: "Incremental search backward",
      keys: ["C-r"],
    },
    {
      name: "er/expand-region",
      label: "Expand selection to next larger unit",
      keys: ["<key-chord> v m"],
    },
    {
      name: "er/contract-region",
      label: "Contract selection to previous step",
      keys: ["<key-chord> d h"],
    },
    // The mark, only with config.yaml's emacs-selection (see keyboard.ts).
    {
      name: "set-mark-command",
      label: "Toggle mark (C-u: pop to mark)",
      keys: ["C-SPC", "C-@"],
    },
    {
      name: "pop-to-mark-command",
      label: "Jump to previous mark on mark ring",
      keys: [],
    },
    {
      name: "exchange-point-and-mark",
      label: "Swap cursor and mark",
      keys: ["C-x C-x"],
    },
    {
      name: "upcase-region",
      label: "Upcase selection",
      keys: ["C-x C-u"],
    },
    {
      name: "downcase-region",
      label: "Downcase selection",
      keys: ["C-x C-l"],
    },
    // The browser's own undo, under keys that config.yaml can change, such
    // as Emacs's C-_. s-z is Cmd-z on macOS.
    { name: "undo", label: "Undo last edit", keys: ["C-z", "s-z"] },
  ],
} as const satisfies Section;

/** On the overview, there is no selected block or side chat. */
const OVERVIEW_FORK = {
  ...FORK,
  label: "Create branch from agent",
} as const;

const SHOW_WORKERS = {
  name: "show-workers",
  label: "Show the lead's workers",
  keys: ["C-x w"],
} as const;

/** The overview's bindings. */
export const OVERVIEW = [
  {
    title: "Moving",
    context: "list",
    commands: [
      { name: "next-row", label: "Select next row", keys: ["n", "C-n", "↓"] },
      {
        name: "previous-row",
        label: "Select previous row",
        keys: ["p", "C-p", "↑"],
      },
      {
        name: "next-group",
        label: "Select next group header",
        keys: ["M-n", "C-↓"],
      },
      {
        name: "previous-group",
        label: "Select previous group header",
        keys: ["M-p", "C-↑"],
      },
      {
        name: "group-header",
        label: "Jump to enclosing group header",
        keys: ["u"],
      },
      {
        name: "next-waiting",
        label: "Select next agent needing attention",
        keys: ["N"],
      },
      {
        name: "previous-waiting",
        label: "Select previous agent needing attention",
        keys: ["P"],
      },
      { name: "first-row", label: "Jump to first row", keys: ["M-<", "Home"] },
      { name: "last-row", label: "Jump to last row", keys: ["M->", "End"] },
      {
        name: "page-down",
        label: "Scroll down one screen",
        keys: ["C-v", "PgDn"],
      },
      { name: "page-up", label: "Scroll up one screen", keys: ["M-v", "PgUp"] },
      {
        name: "recenter",
        label: "Recenter selected row (center, top, bottom)",
        keys: ["C-l"],
      },
      {
        name: "jump",
        label: "Jump to workspace or agent",
        keys: ["M-j"],
      },
    ],
  },
  {
    title: "Marking",
    context: "list",
    commands: [
      {
        name: "mark-row",
        label: "Toggle mark on agent or group and step down",
        keys: ["C-SPC", "C-@", "m"],
      },
      {
        name: "mark-all",
        label: "Mark all visible agents (C-x h)",
        keys: [],
      },
      {
        name: "unmark-all",
        label: "Clear all marks",
        keys: ["U"],
      },
      {
        name: "invert-marks",
        label: "Invert marks on visible agents",
        keys: ["* t"],
      },
    ],
  },
  {
    title: "Folding",
    context: "list",
    commands: [
      {
        name: "toggle-fold",
        label: "Toggle fold of group (on its header), or of agent's branches",
        keys: ["TAB"],
      },
      {
        name: "toggle-fold-all",
        label:
          "Fold all groups (on a header), or all branches of agent's group; unfold if all folded",
        keys: ["S-TAB"],
      },
      {
        name: "fold",
        label: "Fold group, or jump to parent row or group header",
        keys: ["←"],
      },
      {
        name: "unfold",
        label: "Unfold group or agent's branches, or jump to first branch",
        keys: ["→"],
      },
    ],
  },
  {
    title: "Branches",
    context: "list",
    commands: [
      {
        name: "branch-parent",
        label: "Select parent of branch or worker",
        keys: ["^"],
      },
      {
        name: "next-branch",
        label: "Select next branch of family",
        keys: ["M-N"],
      },
      {
        name: "previous-branch",
        label: "Select previous branch of family",
        keys: ["M-P"],
      },
      SHOW_WORKERS,
      {
        name: "branch-log",
        label: "Open conversation with branch graph log",
        keys: ["C-x g"],
      },
    ],
  },
  {
    title: "The selected row",
    context: "list",
    commands: [
      {
        name: "open",
        label: "Open agent panel, or toggle group fold",
        keys: ["C-RET"],
      },
      {
        name: "refresh",
        label: "Refresh agent or workspace summary (C-u: force)",
        keys: ["r"],
      },
      {
        name: "status-needs_you",
        label: `Set agent or workspace status to ${AGENT_STATUS.needs_you.label}`,
        keys: ["S y"],
      },
      {
        name: "status-in_progress",
        label: `Set agent or workspace status to ${AGENT_STATUS.in_progress.label}`,
        keys: ["S i"],
      },
      {
        name: "status-done",
        label: `Set agent or workspace status to ${AGENT_STATUS.done.label}`,
        keys: ["S d"],
      },
      {
        name: "hide-agent",
        label: "Hide agent for the remembered duration (C-u: choose duration)",
        keys: ["h"],
      },
      {
        name: "hide-agent-forever",
        label: "Hide agent indefinitely",
        keys: ["H"],
      },
      {
        name: "status-silenced",
        label: "Silence agent or workspace until next activity",
        keys: ["S s"],
      },
      {
        name: "mark-unread",
        label: "Mark agent unread",
        keys: ["S u"],
      },
      EDIT_LABELS,
      {
        name: "new-agent",
        label: "Start agent in selected workspace",
        keys: ["a"],
      },
      {
        name: "new-workspace",
        label: "Create workspace and start agent",
        keys: ["A"],
      },
      {
        ...CLOSE,
        label: "Close agent or workspace (C-u: also forget)",
      },
      {
        ...CLOSE_AND_CLEANUP,
        label: "Clean up and close agent or workspace (or cancel)",
      },
      STOP,
      STEER_QUEUED,
      RESUME,
      OVERVIEW_FORK,
      KEEP_WARM,
      RESTART,
      MANAGE_MCP,
      NEW_CONVERSATION,
      CHANGE_FOLDER,
      RENAME_AGENT,
      MOVE_AGENT,
      PERMISSION_MODE,
      { name: "rename-workspace", label: "Rename workspace", keys: [] },
      {
        name: "move-workspace",
        label: "Reorder workspace",
        keys: [],
      },
      {
        name: "restart-all",
        label: "Restart all outdated agent runners",
        keys: [],
      },
      {
        name: "resume-after-restart",
        label: "Resume all agents closed by reboot",
        keys: [],
      },
      { name: "copy-agent-id", label: "Copy agent ID", keys: ["w i"] },
      {
        name: "copy-agent-link",
        label: "Copy ama: agent link",
        keys: ["w I"],
      },
      { name: "copy-session", label: "Copy session ID", keys: ["w s"] },
      {
        name: "copy-folder",
        label: "Copy working directory or workspace folder",
        keys: ["w d"],
      },
      {
        name: "copy-name",
        label: "Copy agent or workspace name",
        keys: ["w n"],
      },
      {
        name: "open-link",
        label: "Open link, file, or working directory",
        keys: ["o"],
      },
      {
        name: "conversation",
        label: "Open conversation",
        keys: ["RET"],
      },
      CONVERSATION_OTHER_WINDOW,
      DISPLAY_OTHER_WINDOW,
      {
        name: "narrow",
        label: "Narrow overview to selected workspace",
        keys: ["C-x n s"],
      },
      {
        name: "widen",
        label: "Widen overview (clear machine, workspace, and search)",
        keys: ["C-x n w"],
      },
    ],
  },
  {
    title: "The view",
    context: "list",
    commands: [
      {
        name: "refresh-all",
        label: "Refresh all visible summaries (C-u: force)",
        keys: ["g"],
      },
      { name: "show-all", label: "Show all agents", keys: ["1"] },
      { name: "show-open", label: "Show not-done agents", keys: ["2"] },
      { name: "show-turn", label: "Show agents waiting on you", keys: ["3"] },
      { name: "show-done", label: "Show done agents", keys: ["4"] },
      {
        name: "show-you",
        label: "Show agents needing attention",
        keys: ["5"],
      },
      {
        name: "chip-blocked",
        label: `Toggle ${AGENT_STATUS.blocked.label} filter (C-u: solo)`,
        keys: ["t b"],
      },
      {
        name: "chip-working",
        label: `Toggle ${AGENT_STATUS.working.label} filter (C-u: solo)`,
        keys: ["t w"],
      },
      {
        name: "chip-needs_you",
        label: "Toggle Needs-you filter (C-u: solo)",
        keys: ["t y"],
      },
      {
        name: "chip-in_progress",
        label: "Toggle In-progress filter (C-u: solo)",
        keys: ["t i"],
      },
      {
        name: "chip-done",
        label: `Toggle ${AGENT_STATUS.done.label} filter (C-u: solo)`,
        keys: ["t d"],
      },
      {
        name: "chip-unsummarized",
        label: "Toggle Not-summarized filter (C-u: solo)",
        keys: ["t u"],
      },
      {
        name: "chip-silenced",
        label: "Toggle silenced agents filter (C-u: solo)",
        keys: ["t h"],
      },
      {
        name: "unread-only",
        label: "Toggle unread-only filter",
        keys: ["t r"],
      },
      {
        name: "hide-stale",
        label: "Toggle hiding stale agents",
        keys: ["t s"],
      },
      SET_STALE_AGE,
      SUB_AGENTS,
      { name: "compact", label: "Toggle compact rows", keys: ["t c"] },
      { name: "show-cache", label: "Show cache", keys: ["t C"] },
      {
        name: "keep-branches",
        label: "Toggle keeping branches together",
        keys: ["t B"],
      },
      {
        name: "cache-only",
        label: "Toggle warm-cache-only filter",
        keys: ["t k"],
      },
      {
        name: "sort-cache",
        label: "Toggle sort by cache expiry",
        keys: ["t K"],
      },
      {
        name: "waits-only",
        label: "Toggle waits-only filter",
        keys: ["t W"],
      },
      { name: "filter-label", label: "Filter agents by label", keys: ["t l"] },
      { name: "group-by", label: "Pick grouping mode", keys: ["t g"] },
      {
        name: "toggle-group",
        label: "Toggle workspace grouping",
        keys: ["G"],
      },
      { name: "sort-by", label: "Pick sort order", keys: ["t o"] },
      { name: "reset-filters", label: "Reset filters to defaults", keys: [] },
      { name: "search", label: "Focus search field", keys: ["/", "C-s"] },
    ],
  },
  {
    title: "Help and control",
    context: "list",
    commands: [HELP],
  },
  GLOBAL_LISTS,
  EVERYWHERE,
  WINDOWS,
  QUESTION,
  {
    title: "In the agent panel",
    context: "panel",
    commands: [
      {
        name: "send",
        label: "Send prompt",
        keys: ["RET", "C-RET", "s-RET", "C-c C-c"],
      },
      STEER,
      STOP,
      NEW_CONVERSATION,
      SEARCH_PROMPTS,
      INSERT_CONVERSATION,
      ...SENT_PROMPTS,
      ...STAGING,
      TAKE_OUT,
      STEER_QUEUED,
      ...IMMEDIATE_SEND,
      OVERVIEW_FORK,
      KEEP_WARM,
      { name: "next-agent", label: "Show next agent in panel", keys: ["M-n"] },
      {
        name: "previous-agent",
        label: "Show previous agent in panel",
        keys: ["M-p"],
      },
    ],
  },
  WRITING,
  MULTIPLE_CURSORS,
  LINES,
  EDITING,
] as const satisfies Table;

/**
 * The editing commands whose keys also apply in the lists of the
 * conversation page, the notes page, and the search page, where they act on
 * the cursor in the text (point.ts). C-x C-x
 * and C-x h need no place here: a C-x sequence applies everywhere.
 */
const POINT: readonly string[] = [
  "beginning-of-line",
  "end-of-line",
  "next-line",
  "previous-line",
  "forward-char",
  "backward-char",
  "forward-word",
  "backward-word",
  "forward-sentence",
  "backward-sentence",
  "forward-paragraph",
  "backward-paragraph",
  "goto-window-top-center-up",
  "goto-window-top-center-down",
  "select-word",
  "select-line",
  "select-paragraph",
  "er/expand-region",
  "er/contract-region",
  "isearch-forward",
  "isearch-backward",
  "iy-go-to-char",
  "iy-go-up-to-char-backward",
  "set-mark-command",
];

/**
 * Marks the agent unread and goes back to the overview, to come back to it
 * later. With C-u, stays on the page. The conversation page binds it in the
 * list and in the panel.
 */
const MARK_UNREAD = {
  name: "mark-unread",
  label: "Mark agent unread and leave (C-u: stay)",
  keys: ["C-M-u"],
} as const;

/**
 * The moves by blocks that also work in the prompt box, which stands below
 * the last block: to the start of the block that holds the cursor and from
 * there of the block before, and to the start of the next block. The
 * conversation page binds them in the list and in the panel.
 */
const BLOCK_MOVES = [
  {
    name: "backward-block",
    label: "Move to start of current or previous block",
    keys: ["C-c C-p"],
  },
  {
    name: "forward-block",
    label: "Move to start of next block (or prompt box)",
    keys: ["C-c C-n"],
  },
] as const;

/**
 * The org keys of a note's org source (ORG-NOTES.org, D46 and "Keys"), as
 * org-mode has them (org-keys.ts, runOutline). The notes page's edit, a
 * card's edit, and the notes page's rendered document bind them. Off a
 * heading's line, S-← and S-→ select as in any text field, and S-↑ and S-↓
 * do what the page has them do. In the document, M-← and M-→ off a
 * heading's line stay the app's Back and Forward, as outside the notes.
 */
export const OUTLINE = [
  {
    name: "promote-heading",
    label: "Move the heading on the cursor's line up a level",
    keys: ["M-←"],
  },
  {
    name: "demote-heading",
    label: "Move the heading on the cursor's line down a level",
    keys: ["M-→"],
  },
  {
    name: "move-subtree-up",
    label: "Move the heading's subtree above its sibling",
    keys: ["M-↑"],
  },
  {
    name: "move-subtree-down",
    label: "Move the heading's subtree below its sibling",
    keys: ["M-↓"],
  },
  {
    name: "insert-heading",
    label: "Start a new heading at the level of the cursor's heading",
    keys: ["M-RET"],
  },
  {
    name: "promote-subtree",
    label: "Move the heading on the cursor's line and its children up a level",
    keys: ["M-S-←"],
  },
  {
    name: "demote-subtree",
    label:
      "Move the heading on the cursor's line and its children down a level",
    keys: ["M-S-→"],
  },
  {
    name: "insert-heading-after",
    label: "Start a new heading after the subtree of the cursor's heading",
    keys: ["C-RET"],
  },
  {
    name: "insert-todo-heading",
    label: "Start a new heading with the file's first TODO word",
    keys: ["M-S-RET"],
  },
  {
    name: "insert-todo-heading-after",
    label:
      "Start a new heading with the file's first TODO word after the subtree",
    keys: ["C-S-RET"],
  },
  {
    name: "toggle-heading",
    label: "Turn the line into a heading, or the heading into a line",
    keys: ["C-c *"],
  },
  {
    name: "next-todo-word",
    label: "On a heading's line: the file's next TODO word, or none",
    keys: ["S-→"],
  },
  {
    name: "previous-todo-word",
    label: "On a heading's line: the file's previous TODO word, or none",
    keys: ["S-←"],
  },
  {
    name: "priority-up",
    label: "On a heading's line: raise the priority",
    keys: ["S-↑"],
  },
  {
    name: "priority-down",
    label: "On a heading's line: lower the priority",
    keys: ["S-↓"],
  },
  {
    name: "set-priority",
    label: "Set the heading's priority: A, B, C, or none",
    keys: ["C-c ,"],
  },
  {
    name: "schedule",
    label: "Set the heading's SCHEDULED date. With C-u: remove it",
    keys: ["C-c C-s"],
  },
  {
    name: "deadline",
    label: "Set the heading's DEADLINE. With C-u: remove it",
    keys: ["C-c C-d"],
  },
  {
    name: "timestamp",
    label: "Insert an active timestamp, or change the one at the cursor",
    keys: ["C-c ."],
  },
  {
    name: "timestamp-inactive",
    label: "Insert an inactive timestamp, or change the one at the cursor",
    keys: ["C-c !"],
  },
  {
    name: "cut-subtree",
    label: "Cut the heading's subtree into the kill ring",
    keys: ["C-c C-x C-w"],
  },
  {
    name: "copy-subtree",
    label: "Copy the heading's subtree into the kill ring",
    keys: ["C-c C-x M-w"],
  },
  {
    name: "paste-subtree",
    label: "Paste the kill as a subtree, at the level of its place",
    keys: ["C-c C-x C-y"],
  },
] as const;

/**
 * Org's moves between headings (headingMove in src/shared/org.ts), and M-j,
 * his helm-org-in-buffer-headings, on the notes page: the document and its
 * edit bind them. The tree does not, where n, p, and u move its rows.
 */
const HEADING_MOVES = [
  {
    name: "next-visible-heading",
    label: "Next heading that shows",
    keys: ["C-c C-n"],
  },
  {
    name: "previous-visible-heading",
    label:
      "Previous heading that shows, or the line of the heading at the cursor",
    keys: ["C-c C-p"],
  },
  {
    name: "forward-heading-same-level",
    label: "Next heading at the same level, up to the parent's end",
    keys: ["C-c C-f"],
  },
  {
    name: "backward-heading-same-level",
    label: "Previous heading at the same level, up to the parent's start",
    keys: ["C-c C-b"],
  },
  { name: "up-heading", label: "Up to the parent heading", keys: ["C-c C-u"] },
  {
    name: "jump-to-heading",
    label: "Pick a heading of the file, by its outline path, and go there",
    keys: ["M-j"],
  },
] as const;

/** C-c C-w, as org's refile: a note moves to another file or under another heading (D30). */
const MOVE_NOTE = {
  name: "move-note",
  label: "Move the note to another file, or under another heading",
  keys: ["C-c C-w"],
} as const;

/**
 * The commands of the notes beside a conversation's blocks that act on the
 * selected block (cards.ts). The conversation page binds them in the
 * list and in the panel, so that the C-c n keys work from the prompt box too.
 */
const MARGIN_NOTES = [
  {
    name: "note-block",
    label: "Add note on selected block or text",
    keys: ["N", "C-c n n"],
  },
  {
    name: "into-note",
    label: "Focus margin note for block or text at cursor",
    keys: ["C-c n o"],
  },
] as const;

/**
 * The conversation's note commands that work in every context (list, panel,
 * block editor, and note editor).
 */
const CONVERSATION_NOTES_EVERYWHERE = {
  title: "Notes beside the blocks, also in text fields",
  context: "everywhere",
  commands: [
    {
      name: "toggle-margin",
      label: "Toggle margin notes",
      keys: ["C-c n b"],
    },
    {
      name: "list-notes",
      label: "List this conversation's notes",
      keys: ["C-c n l"],
    },
  ],
} as const satisfies Section;

/**
 * The moves from prompt to prompt, which also work in the prompt box: it
 * holds the prompt after the last one. The conversation page binds them in
 * the list and in the panel.
 */
const PROMPT_MOVES = [
  {
    name: "next-prompt",
    label: "Jump to next prompt (or prompt box)",
    keys: ["M-n"],
  },
  {
    name: "previous-prompt",
    label: "Jump to previous prompt",
    keys: ["M-p"],
  },
] as const;

/** The search's commands of EDITING, for a page whose list is a text without a cursor of its own, as the log's rows (log-text.ts). */
const ISEARCH: readonly string[] = ["isearch-forward", "isearch-backward"];

/**
 * Avy (avy-ui.ts), on the conversation page, the notes page, the search
 * page, and the log: a jump to text on screen, in the blocks, the notes,
 * the search's lines, the log's rows, and the text fields.
 */
const AVY = {
  title: "Avy: jump to text on screen, in the text and the text fields",
  context: "everywhere",
  commands: [
    {
      name: "avy-goto-char-timer",
      label: "Jump to typed text on screen with Avy",
      keys: ["C-'"],
    },
    {
      name: "avy-goto-char-2-above",
      label: "Jump to 2-char match above cursor with Avy",
      keys: ["C-;", "<key-chord> b f"],
    },
    {
      name: "avy-goto-char-2-below",
      label: "Jump to 2-char match below cursor with Avy",
      keys: ["<key-chord> p n"],
    },
  ],
} as const;

/**
 * The conversation's way into the log of its branches and between them
 * (conversation-branches.ts, BRIEF.org, "On the conversation page"). M-n and
 * M-p move from prompt to prompt here, so the branches take M-N and M-P.
 */
export const BRANCH_MOVES = {
  title: "Branches",
  context: "list",
  commands: [
    {
      name: "branch-log",
      label: "Open branch graph log",
      keys: ["C-x g"],
    },
    {
      name: "next-branch",
      label: "Switch to next branch",
      keys: ["M-N"],
    },
    {
      name: "previous-branch",
      label: "Switch to previous branch",
      keys: ["M-P"],
    },
    {
      name: "branch-point",
      label: "Jump to branch point in parent conversation",
      keys: ["^"],
    },
  ],
} as const;

/** The conversation page's bindings. See BRIEF.org, "Keyboard". */
export const CONVERSATION = [
  {
    title: "In a note beside its block",
    context: "note",
    commands: [
      { name: "open-note", label: "Follow link at cursor", keys: ["RET"] },
      { name: "next-note", label: "Select next note", keys: ["n"] },
      { name: "previous-note", label: "Select previous note", keys: ["p"] },
      {
        name: "next-link",
        label: "Jump to next link in notes",
        keys: ["TAB"],
      },
      {
        name: "previous-link",
        label: "Jump to previous link in notes",
        keys: ["S-TAB"],
      },
      {
        name: "note-source",
        label: "Jump to note's block",
        keys: ["M-."],
      },
      {
        name: "leave-notes",
        label: "Return from margin note to block",
        keys: ["ESC"],
      },
      {
        name: "show-on-notes-page",
        label: "Open note on notes page",
        keys: ["j"],
      },
      {
        name: "edit-note",
        label: "Edit the note's title and text",
        keys: ["e"],
      },
      {
        name: "open-in-emacs",
        label:
          "Edit the note's title and text. With C-u: open its file in Emacs, at the note's line",
        keys: ["C-c '"],
      },
      {
        name: "toggle-task",
        label: "Tick the box of the task at the cursor's line, or clear it",
        keys: ["C-c C-c"],
      },
      {
        name: "toggle-note-done",
        label: "Mark the note done, or open again",
        keys: ["x", "C-c C-t"],
      },
      {
        name: "note-labels",
        label: "Edit the note's tags",
        keys: ["l", "C-c C-q"],
      },
      {
        name: "delete-note",
        label: "Move the note into trash.org, after a question",
        keys: ["k", "C-c C-d"],
      },
      {
        name: "copy-note-link",
        label: "Copy the note's link, as [its title](ama:note:ID)",
        keys: ["w l"],
      },
      MOVE_NOTE,
      {
        name: "copy-note-quote",
        label: "Copy a linked quote of the note or of its selected text",
        keys: ["w <"],
      },
      {
        name: "note-quote-into-prompt",
        label:
          "Put a linked quote of the note or of its selected text into the prompt box",
        keys: ["w >"],
      },
    ],
  },
  {
    title: "In the edit of a note beside its block",
    context: "note-editor",
    commands: [
      {
        name: "accept-edit",
        label:
          "Accept the edit: write the note, merged by lines with its file's changes since the edit began",
        keys: ["C-c C-c", "C-c '"],
      },
      {
        name: "reject-edit",
        label:
          "Reject the edit, after a question when the text changed. With selected text: drop the selection",
        keys: ["ESC", "C-g"],
      },
      {
        name: "drop-edit",
        label: "Reject the edit without a question",
        keys: ["C-c C-k"],
      },
      {
        name: "note-file",
        label: "Pick the file of a new note",
        keys: ["C-c C-w"],
      },
      ...OUTLINE,
    ],
  },
  {
    title: "Notes beside the blocks",
    context: "list",
    commands: MARGIN_NOTES,
  },
  CONVERSATION_NOTES_EVERYWHERE,
  {
    title: "Moving",
    context: "list",
    commands: [
      { name: "next-block", label: "Select next block", keys: ["n"] },
      { name: "previous-block", label: "Select previous block", keys: ["p"] },
      ...BLOCK_MOVES,
      ...PROMPT_MOVES,
      {
        name: "first-block",
        label: "Jump to start of current or previous section",
        keys: ["M-<"],
      },
      {
        name: "last-block",
        label: "Jump to end of current or next section and follow output",
        keys: ["M->"],
      },
      {
        name: "page-down",
        label: "Scroll down one screen",
        keys: ["C-v", "PgDn"],
      },
      { name: "page-up", label: "Scroll up one screen", keys: ["M-v", "PgUp"] },
      {
        name: "recenter",
        label: "Recenter cursor line (center, top, bottom)",
        keys: ["C-l"],
      },
    ],
  },
  {
    title:
      "The cursor in the selected block's text (also the arrows, Home, and End; a move at the text's end goes on in the prompt box)",
    context: "list",
    commands: EDITING.commands.filter((c) => POINT.includes(c.name)),
  },
  AVY,
  {
    title: "The side question, also in text fields",
    context: "everywhere",
    commands: [
      {
        name: "side-question",
        label: "Toggle side chat",
        keys: ["C-c b"],
      },
      {
        name: "close-side-question",
        label: "Close and discard side chat",
        keys: ["C-c B"],
      },
    ],
  },
  {
    title: "Pins, also in text fields",
    context: "everywhere",
    commands: [
      {
        name: "pin-block",
        label: "Toggle pin on selected block",
        keys: ["C-x r m"],
      },
      {
        name: "pin-box",
        label: "Toggle pin box",
        keys: ["C-x r b"],
      },
      {
        name: "pins",
        label: "List this conversation's pinned blocks",
        keys: ["C-x r l"],
      },
      {
        name: "next-pin",
        label: "Show next pinned block",
        keys: ["C-x r n"],
      },
      {
        name: "previous-pin",
        label: "Show previous pinned block",
        keys: ["C-x r p"],
      },
      {
        name: "note-pin",
        label: "Write a note from the pinned block",
        keys: ["C-x r N"],
      },
    ],
  },
  {
    title: "Pinned blocks",
    context: "list",
    commands: [
      {
        name: "go-to-pinned",
        label: "Jump to pinned block in conversation",
        keys: ["M-."],
      },
      {
        name: "back-from-pinned",
        label: "Jump back from pinned block",
        keys: ["M-,"],
      },
    ],
  },
  {
    title: "Scrolling, also in text fields",
    context: "everywhere",
    commands: [
      {
        name: "scroll-line-down",
        label: "Scroll down a few lines",
        keys: ["S-↓"],
      },
      {
        name: "scroll-line-up",
        label: "Scroll up a few lines",
        keys: ["S-↑"],
      },
    ],
  },
  {
    title: "Folding",
    context: "list",
    commands: [
      {
        name: "toggle-fold",
        label: "Toggle block fold, or jump to next link",
        keys: ["TAB"],
      },
      {
        name: "toggle-fold-all",
        label: "Fold all blocks (or unfold all), or jump to previous link",
        keys: ["S-TAB"],
      },
    ],
  },
  {
    title: "Copying and viewing",
    context: "list",
    commands: [
      { name: "copy-block", label: "Copy block text", keys: ["w w"] },
      {
        name: "copy-block-part",
        label: "Copy block or part (code, quote, table)",
        keys: ["w b"],
      },
      {
        name: "quote-into-prompt",
        label: "Insert linked quote of block or selection into prompt",
        keys: ["w >"],
      },
      {
        name: "copy-quote",
        label: "Copy linked quote of block or selection",
        keys: ["w <"],
      },
      {
        name: "copy-markdown-file",
        label: "Copy block or selection as a Markdown file (Ama)",
        keys: ["w m d"],
      },
      { name: "copy-block-link", label: "Copy block's link", keys: ["w l"] },
      { name: "copy-agent-id", label: "Copy agent ID", keys: ["w i"] },
      {
        name: "copy-agent-link",
        label: "Copy ama: agent link",
        keys: ["w I"],
      },
      { name: "copy-session", label: "Copy session ID", keys: ["w s"] },
      {
        name: "copy-folder",
        label: "Copy working directory",
        keys: ["w d"],
      },
      { name: "copy-name", label: "Copy agent name", keys: ["w n"] },
      {
        name: "view-block",
        label: "Open selected block in external viewer",
        keys: ["C-c '"],
      },
      {
        name: "show-runner-log",
        label: "Open runner log in other window",
        keys: [],
      },
    ],
  },
  {
    title: "The view",
    context: "list",
    commands: [
      SHOW_WORKERS,
      {
        name: "show-progress",
        label: "Toggle progress history",
        keys: ["C-x p"],
      },
      {
        name: "show-summary",
        label: "Toggle conversation summary (C-u: all conversations)",
        keys: ["t s"],
      },
      { name: "show-context", label: "Toggle context blocks", keys: ["t c"] },
      { name: "show-tools", label: "Toggle tool-call blocks", keys: ["t t"] },
      {
        name: "show-thinking",
        label: "Toggle thinking blocks",
        keys: ["t T"],
      },
      {
        name: "collapse-agent-messages",
        label: "Collapse or open agents' messages in prompts",
        keys: ["t m"],
      },
      SUB_AGENTS,
    ],
  },
  {
    title: "Going elsewhere",
    context: "list",
    commands: [
      {
        name: "prompt",
        label:
          "Follow link or branch at cursor, else focus prompt or question form",
        keys: ["RET"],
      },
      {
        name: "agent-link-other-window",
        label: "Open agent or note link at cursor in other window",
        keys: ["M-RET"],
      },
      {
        name: "back",
        label: "Go back to previous page or parent agent",
        keys: ["q"],
      },
      {
        name: "subagents",
        label: "List sub-agents",
        keys: ["s"],
      },
      { ...FETCH_QUOTA, keys: [] },
      {
        name: "quota-window",
        label: "Pick mode-line quota window",
        keys: [],
      },
      {
        name: "open-link",
        label: "Open link, file, or working directory",
        keys: ["o"],
      },
      {
        name: "open-skill",
        label: "Open a skill's or command's file in the editor",
        keys: [],
      },
    ],
  },
  BRANCH_MOVES,
  {
    title: "The agent",
    context: "list",
    commands: [
      MODEL,
      {
        name: "refresh-summary",
        label: "Force-refresh conversation summary",
        keys: ["g"],
      },
      STOP,
      STEER_QUEUED,
      CANCEL_WAIT,
      {
        name: "edit-block",
        label: "Edit selected prompt or reply (read-only if uneditable)",
        keys: ["e"],
      },
      {
        name: "rewind",
        label: "Rewind conversation to selected prompt",
        keys: ["r"],
      },
      {
        name: "reset-branch",
        label: "Reset branch to selected block (drops later turns)",
        keys: ["x"],
      },
      {
        ...RESUME,
        label: "Resume another conversation, or resume closed agent",
      },
      FORK,
      KEEP_WARM,
      COMPACT_WINDOW,
      RESTART,
      MANAGE_MCP,
      NEW_CONVERSATION,
      CHANGE_FOLDER,
      RENAME_AGENT,
      MOVE_AGENT,
      PERMISSION_MODE,
      EDIT_LABELS,
      MARK_UNREAD,
      CLOSE,
      CLOSE_AND_CLEANUP,
    ],
  },
  {
    title: "Branches and merges, also in text fields",
    context: "everywhere",
    commands: [
      {
        name: "branch-menu",
        label: "Open branch menu",
        keys: ["C-c g b"],
      },
      {
        name: "merge-menu",
        label: "Open merge menu",
        keys: ["C-c g m"],
      },
      {
        name: "side-menu",
        label: "Open side chat menu",
        keys: ["C-c g z"],
      },
    ],
  },
  {
    title: "In the merge box",
    context: "merge",
    commands: [
      {
        name: "merge",
        label: "Execute merge",
        keys: ["C-c C-c"],
      },
      {
        name: "cancel-merge",
        label: "Cancel merge",
        keys: ["C-c C-k"],
      },
      {
        name: "next-merge-way",
        label: "Cycle merge mode (message, blocks, turns)",
        keys: ["C-c C-t"],
      },
    ],
  },
  {
    title: "Help and control",
    context: "list",
    commands: [HELP],
  },
  EVERYWHERE,
  WINDOWS,
  QUESTION,
  {
    title: "In the panel",
    context: "panel",
    commands: [
      {
        name: "send",
        label: "Send prompt",
        keys: ["RET", "C-RET", "s-RET", "C-c C-c"],
      },
      STEER,
      STOP,
      NEW_CONVERSATION,
      {
        name: "generate-recommended-reply",
        label: "Generate and insert recommended reply",
        keys: ["C-c C-r"],
      },
      MARK_UNREAD,
      {
        name: "mark-unread-stay",
        label: "Mark agent unread and stay",
        keys: [],
      },
      SEARCH_PROMPTS,
      INSERT_CONVERSATION,
      ...SENT_PROMPTS,
      ...STAGING,
      TAKE_OUT,
      STEER_QUEUED,
      CANCEL_WAIT,
      ...IMMEDIATE_SEND,
      FORK,
      KEEP_WARM,
      COMPACT_WINDOW,
      MODEL,
      ...BLOCK_MOVES,
      ...PROMPT_MOVES,
      ...MARGIN_NOTES,
      {
        name: "scroll-down",
        label: "Scroll conversation down one screen",
        keys: ["PgDn"],
      },
      {
        name: "scroll-up",
        label: "Scroll conversation up one screen",
        keys: ["PgUp"],
      },
    ],
  },
  {
    title: "In the block editor",
    context: "editor",
    commands: [
      {
        name: "save-edit",
        label: "Save block edit and continue conversation",
        keys: ["C-c C-c"],
      },
      {
        name: "cancel-edit",
        label: "Cancel block edit",
        keys: ["ESC", "C-c k", "C-c C-k"],
      },
    ],
  },
  WRITING,
  MULTIPLE_CURSORS,
  LINES,
  EDITING,
] as const satisfies Table;

/**
 * The Recently closed page's bindings. See BRIEF.org, "Keyboard". The moves
 * take the overview's names, so they are Moves too.
 */
export const CLOSED = [
  {
    title: "Moving",
    context: "list",
    commands: [
      { name: "next-row", label: "Select next entry", keys: ["n", "C-n", "↓"] },
      {
        name: "previous-row",
        label: "Select previous entry",
        keys: ["p", "C-p", "↑"],
      },
      {
        name: "next-group",
        label: "Select next group header",
        keys: ["M-n", "C-↓"],
      },
      {
        name: "previous-group",
        label: "Select previous group header",
        keys: ["M-p", "C-↑"],
      },
      {
        name: "group-header",
        label: "Jump to enclosing group header",
        keys: ["u"],
      },
      {
        name: "first-row",
        label: "Jump to first loaded entry",
        keys: ["M-<", "Home"],
      },
      {
        name: "last-row",
        label: "Jump to last loaded entry",
        keys: ["M->", "End"],
      },
      {
        name: "page-down",
        label: "Scroll down one screen",
        keys: ["C-v", "PgDn"],
      },
      { name: "page-up", label: "Scroll up one screen", keys: ["M-v", "PgUp"] },
      {
        name: "recenter",
        label: "Recenter selected entry (center, top, bottom)",
        keys: ["C-l"],
      },
    ],
  },
  {
    title: "The selected entry",
    context: "list",
    commands: [
      {
        name: "toggle-fold",
        label: "Toggle group fold",
        keys: ["TAB"],
      },
      {
        name: "toggle-fold-all",
        label: "Fold all groups (or unfold all if all folded)",
        keys: ["S-TAB"],
      },
      {
        name: "fold",
        label: "Fold group, or jump to group header",
        keys: ["←"],
      },
      { name: "unfold", label: "Unfold group", keys: ["→"] },
      { name: "refresh", label: "Refresh agent summary", keys: ["r"] },
      {
        name: "resume",
        label: "Resume closed agent or workspace",
        keys: ["R"],
      },
      { name: "copy-resume", label: "Copy resume command", keys: ["w r"] },
      { name: "copy-session", label: "Copy session ID", keys: ["w s"] },
      {
        name: "show-log",
        label: "Show runner log tail",
        keys: [],
      },
      {
        name: "copy-folder",
        label: "Copy working directory",
        keys: ["w d"],
      },
      {
        name: "conversation",
        label: "Open closed conversation (read-only)",
        keys: ["v", "RET"],
      },
      CONVERSATION_OTHER_WINDOW,
      DISPLAY_OTHER_WINDOW,
      {
        name: "open-link",
        label: "Open link, file, or working directory",
        keys: ["o"],
      },
      { name: "forget", label: "Forget closed agent", keys: ["k y"] },
    ],
  },
  {
    title: "The page",
    context: "list",
    commands: [
      { name: "reload", label: "Reload closed agents", keys: ["g"] },
      { name: "group-by", label: "Pick grouping mode", keys: ["t g"] },
      {
        name: "show-runs",
        label: "Toggle listing routines' runs",
        keys: ["t r"],
      },
      { name: "search", label: "Focus search field", keys: ["/", "C-s"] },
      { name: "overview", label: "Open overview", keys: ["q"] },
      SUB_AGENTS,
      HELP,
    ],
  },
  GLOBAL_LISTS,
  EVERYWHERE,
  WINDOWS,
  EDITING,
] as const satisfies Table;

/**
 * The stats page's bindings. See BRIEF.org, "Keyboard". The moves take the
 * overview's names, so they are Moves too. The selected item is a stat's
 * row, or an agent's row under "Agents in this span".
 */
export const STATS = [
  {
    title: "Moving",
    context: "list",
    commands: [
      { name: "next-row", label: "Select next row", keys: ["n", "C-n", "↓"] },
      {
        name: "previous-row",
        label: "Select previous row",
        keys: ["p", "C-p", "↑"],
      },
      { name: "first-row", label: "Jump to first row", keys: ["M-<", "Home"] },
      { name: "last-row", label: "Jump to last row", keys: ["M->", "End"] },
      {
        name: "page-down",
        label: "Scroll down one screen",
        keys: ["C-v", "PgDn"],
      },
      { name: "page-up", label: "Scroll up one screen", keys: ["M-v", "PgUp"] },
      {
        name: "recenter",
        label: "Recenter selected row (center, top, bottom)",
        keys: ["C-l"],
      },
    ],
  },
  {
    title: "The selected row",
    context: "list",
    commands: [
      {
        name: "toggle-fold",
        label: "Toggle stat chart",
        keys: ["TAB"],
      },
      {
        name: "toggle-fold-all",
        label: "Show all stat charts (or hide all if all shown)",
        keys: ["S-TAB"],
      },
      { name: "fold", label: "Hide stat chart", keys: ["←"] },
      { name: "unfold", label: "Show stat chart", keys: ["→"] },
      {
        name: "conversation",
        label: "Open conversation, or toggle stat chart",
        keys: ["v", "RET"],
      },
      CONVERSATION_OTHER_WINDOW,
      DISPLAY_OTHER_WINDOW,
    ],
  },
  {
    title: "The page",
    context: "list",
    commands: [
      { name: "reload", label: "Reload stats from transcripts", keys: ["g"] },
      { name: "range", label: "Pick stats time range", keys: ["t r"] },
      { name: "add-filter", label: "Add stats filter", keys: ["f"] },
      {
        name: "clear-filters",
        label: "Clear dimension filters (keep range and sub-agents)",
        keys: ["F"],
      },
      { name: "reset-filters", label: "Reset filters to defaults", keys: [] },
      {
        name: "count-sub-agents",
        label: "Toggle counting sub-agent turns",
        keys: ["t s"],
      },
      {
        name: "fetch-prices",
        label: "Refresh model prices",
        keys: [],
      },
      { name: "overview", label: "Open overview", keys: ["q"] },
      HELP,
    ],
  },
  GLOBAL_LISTS,
  EVERYWHERE,
  WINDOWS,
  EDITING,
] as const satisfies Table;

/**
 * The quota page's bindings. See BRIEF.org, "Keyboard". The selected item is
 * a window's row of the Ledger. The windows on the time axis under it move
 * with their own keys.
 */
export const QUOTA = [
  {
    title: "Moving",
    context: "list",
    commands: [
      { name: "next-row", label: "Select next row", keys: ["n", "C-n", "↓"] },
      {
        name: "previous-row",
        label: "Select previous row",
        keys: ["p", "C-p", "↑"],
      },
      { name: "first-row", label: "Jump to first row", keys: ["M-<", "Home"] },
      { name: "last-row", label: "Jump to last row", keys: ["M->", "End"] },
      // The Ledger has few rows, and the windows and charts under it none,
      // so these scroll the page and leave the selection.
      {
        name: "page-down",
        label: "Scroll down one screen",
        keys: ["C-v", "PgDn"],
      },
      {
        name: "page-up",
        label: "Scroll up one screen",
        keys: ["M-v", "PgUp"],
      },
      {
        name: "scroll-line-down",
        label: "Scroll down a few lines",
        keys: ["S-↓"],
      },
      {
        name: "scroll-line-up",
        label: "Scroll up a few lines",
        keys: ["S-↑"],
      },
      {
        name: "recenter",
        label: "Recenter selected row (center, top, bottom)",
        keys: ["C-l"],
      },
    ],
  },
  {
    title: "The selected row",
    context: "list",
    commands: [
      {
        name: "toggle-fold",
        label: "Toggle window accounts",
        keys: ["TAB"],
      },
      {
        name: "toggle-fold-all",
        label: "Show all window accounts (or hide all if all shown)",
        keys: ["S-TAB"],
      },
      {
        name: "fold",
        label: "Hide window accounts",
        keys: ["←"],
      },
      {
        name: "unfold",
        label: "Show window accounts",
        keys: ["→"],
      },
    ],
  },
  {
    title: "The windows",
    context: "list",
    commands: [
      {
        name: "windows-span",
        label: "Toggle quota span (7-day / 5-hour)",
        keys: ["v"],
      },
      {
        name: "windows-earlier",
        label: "Pan quota timeline earlier",
        keys: ["["],
      },
      { name: "windows-later", label: "Pan quota timeline later", keys: ["]"] },
      {
        name: "windows-now",
        label: "Reset quota timeline to now",
        keys: ["."],
      },
    ],
  },
  {
    title: "The page",
    context: "list",
    commands: [
      { ...FETCH_QUOTA, keys: ["g"] },
      { name: "overview", label: "Open overview", keys: ["q"] },
      HELP,
    ],
  },
  GLOBAL_LISTS,
  EVERYWHERE,
  WINDOWS,
  EDITING,
] as const satisfies Table;

/**
 * The bindings of the routines' Ledger and of an opened routine
 * (routines.ts, routines-open.ts; ROUTINES.org, "The pages"). The selected
 * item is a routine's row of the Ledger, or a line of the opened routine.
 */
export const ROUTINES = [
  {
    title: "Moving",
    context: "list",
    commands: [
      { name: "next-row", label: "Select next row", keys: ["n", "C-n", "↓"] },
      {
        name: "previous-row",
        label: "Select previous row",
        keys: ["p", "C-p", "↑"],
      },
      { name: "first-row", label: "Jump to first row", keys: ["M-<", "Home"] },
      { name: "last-row", label: "Jump to last row", keys: ["M->", "End"] },
      {
        name: "page-down",
        label: "Scroll down one screen",
        keys: ["C-v", "PgDn"],
      },
      { name: "page-up", label: "Scroll up one screen", keys: ["M-v", "PgUp"] },
      {
        name: "recenter",
        label: "Recenter selected row (center, top, bottom)",
        keys: ["C-l"],
      },
      {
        name: "group-header",
        label: "Jump to routine's workspace heading",
        keys: ["u"],
      },
    ],
  },
  {
    title: "The routine",
    context: "list",
    commands: [
      {
        name: "open-routine",
        label:
          "Open routine, or what the line names: a run, a setting's change, a file",
        keys: ["RET"],
      },
      {
        name: "toggle-fold",
        label: "Fold or unfold workspace, routine's section, or event's line",
        keys: ["TAB"],
      },
      {
        name: "toggle-fold-all",
        label:
          "Fold all workspaces or routine's sections (or unfold all if all folded)",
        keys: ["S-TAB"],
      },
      {
        name: "toggle-event-lines",
        label: "Show all events' lines (or fold all if all shown)",
        keys: [],
      },
      {
        name: "pause-routine",
        label:
          "Turn on, silence, pause, or resume routine, or a workspace's routines",
        keys: ["P"],
      },
      { name: "run-routine", label: "Run routine now", keys: ["r"] },
      { name: "toggle-trial", label: "Toggle routine trial", keys: ["t t"] },
      {
        name: "toggle-limits",
        label: "Toggle routine limits soft or hard",
        keys: ["t l"],
      },
      {
        name: "toggle-trigger",
        label: "Toggle routine's trigger on or off",
        keys: ["t r"],
      },
      {
        name: "change-trigger",
        label: "Add routine's trigger, or turn it off or on, or remove it",
        keys: [],
      },
      {
        name: "pick-approver",
        label: "Pick routine's own approver of script changes",
        keys: [],
      },
      {
        name: "clear-approver",
        label: "Clear routine's own approver",
        keys: [],
      },
      { name: "tidy-memory", label: "Tidy routine's memory.md now", keys: [] },
      {
        name: "toggle-tidy-mode",
        label: "Toggle routine's memory tidy between auto and ask",
        keys: [],
      },
      {
        name: "pick-tidy-schedule",
        label: "Pick when routine tidies its memory.md",
        keys: [],
      },
      { name: "talk-to-keeper", label: "Talk to routine keeper", keys: ["K"] },
      {
        name: "change-routine",
        label: "Change routine's settings, or rename workspace on its heading",
        keys: ["e"],
      },
      { name: "rename-routine", label: "Rename routine", keys: [] },
      {
        name: "move-routine",
        label: "Move routine to another machine, after a confirm",
        keys: [],
      },
      {
        name: "remove-routine",
        label: "Remove routine, after a confirm",
        keys: [],
      },
      {
        name: "open-link",
        label: "Open a file or folder of the routine",
        keys: ["o"],
      },
    ],
  },
  {
    // An opened routine's sections, which these go to and unfold. The
    // Ledger has none. The names are those of the views that the sections
    // replaced, which Robert's config.yaml may bind.
    title: "The routine's sections",
    context: "list",
    commands: [
      { name: "view-overview", label: "Go to routine's setup", keys: ["1"] },
      { name: "view-runs", label: "Go to routine's runs", keys: ["2"] },
      { name: "view-events", label: "Go to routine's events", keys: ["3"] },
      { name: "view-checks", label: "Go to routine's checks", keys: ["4"] },
      {
        name: "view-access",
        label: "Go to what routine may do by itself",
        keys: ["5"],
      },
      { name: "view-files", label: "Go to routine's files", keys: ["6"] },
      { name: "next-view", label: "Go to routine's next section", keys: ["]"] },
      {
        name: "previous-view",
        label: "Go to routine's previous section",
        keys: ["["],
      },
    ],
  },
  {
    title: "The page",
    context: "list",
    commands: [
      {
        name: "start-routine",
        label: "Start routine, in the cursor's workspace",
        keys: ["c"],
      },
      {
        name: "sort-routines",
        label: "Pick the Ledger's sort and grouping",
        keys: ["t o"],
      },
      {
        name: "toggle-routine-grouping",
        label: "Toggle the Ledger's grouping by workspace",
        keys: ["G"],
      },
      { name: "reload", label: "Read routines again", keys: ["g"] },
      TOGGLE_ALL_ROUTINES,
      TOGGLE_LOG_BOOK,
      TOGGLE_TIMELINE,
      {
        name: "show-timer-log",
        label: "Show the routines' timer log of the row's machine",
        keys: [],
      },
      SHOW_TIMELINE,
      QUIT_ROUTINES,
      HELP,
    ],
  },
  GLOBAL_LISTS,
  EVERYWHERE,
  WINDOWS,
  EDITING,
] as const satisfies Table;

/**
 * The bindings of the routines' timeline page (routines-timeline.ts,
 * /routines/timeline). The selected item is a routine's swimlane, and
 * left/right step across past activations and upcoming schedules on it.
 */
export const ROUTINES_TIMELINE = [
  {
    title: "Moving",
    context: "list",
    commands: [
      {
        name: "next-row",
        label: "Select next routine lane",
        keys: ["n", "C-n", "↓"],
      },
      {
        name: "previous-row",
        label: "Select previous routine lane",
        keys: ["p", "C-p", "↑"],
      },
      { name: "first-row", label: "Jump to first lane", keys: ["M-<", "Home"] },
      { name: "last-row", label: "Jump to last lane", keys: ["M->", "End"] },
      {
        name: "next-item",
        label: "Select next activation on lane",
        keys: ["f", "→"],
      },
      {
        name: "previous-item",
        label: "Select previous activation on lane",
        keys: ["b", "←"],
      },
    ],
  },
  {
    title: "Timeline",
    context: "list",
    commands: [
      { name: "zoom-6h", label: "Zoom to 6 hours", keys: ["1"] },
      { name: "zoom-24h", label: "Zoom to 24 hours", keys: ["2"] },
      { name: "zoom-7d", label: "Zoom to 7 days", keys: ["3"] },
      { name: "zoom-in", label: "Zoom in", keys: ["+"] },
      { name: "zoom-out", label: "Zoom out", keys: ["-"] },
      { name: "pan-earlier", label: "Pan timeline earlier", keys: ["["] },
      { name: "pan-later", label: "Pan timeline later", keys: ["]"] },
      { name: "jump-now", label: "Center timeline on now", keys: ["."] },
      {
        name: "cycle-watch",
        label:
          "Cycle the layer of checks that woke no run (all, filtered, off)",
        keys: ["w"],
      },
      {
        name: "toggle-future",
        label: "Toggle scheduled future activations",
        keys: ["u"],
      },
      { name: "toggle-runs", label: "Toggle agent runs layer", keys: ["R"] },
      {
        name: "toggle-active-only",
        label: "Toggle active lanes only",
        keys: ["a"],
      },
    ],
  },
  {
    title: "Selected item & routine",
    context: "list",
    commands: [
      {
        name: "open-item",
        label: "Open run, zoom cluster, or open routine",
        keys: ["RET"],
      },
      {
        name: "open-routine",
        label: "Open selected routine's page",
        keys: ["o"],
      },
      {
        name: "toggle-fold",
        label: "Show or fold event payload in inspector",
        keys: ["TAB"],
      },
      { name: "run-routine", label: "Run routine now", keys: ["r"] },
      {
        name: "pause-routine",
        label: "Turn on, silence, pause, or resume routine",
        keys: ["P"],
      },
      {
        name: "change-routine",
        label: "Change routine's settings",
        keys: ["e"],
      },
      { name: "talk-to-keeper", label: "Talk to routine keeper", keys: ["K"] },
    ],
  },
  {
    title: "The page",
    context: "list",
    commands: [
      { name: "reload", label: "Read routines again", keys: ["g"] },
      TOGGLE_LOG_BOOK,
      TOGGLE_TIMELINE,
      SHOW_TIMELINE,
      QUIT_ROUTINES,
      HELP,
    ],
  },
  GLOBAL_LISTS,
  EVERYWHERE,
  WINDOWS,
  EDITING,
] as const satisfies Table;

/**
 * The bindings of the routines' log book, the Routines page's other part
 * (routines-log.ts). The selected item is an entry or a day's quiet line.
 */
export const ROUTINES_LOG = [
  {
    title: "Moving",
    context: "list",
    commands: [
      { name: "next-row", label: "Select next row", keys: ["n", "C-n", "↓"] },
      {
        name: "previous-row",
        label: "Select previous row",
        keys: ["p", "C-p", "↑"],
      },
      { name: "first-row", label: "Jump to first row", keys: ["M-<", "Home"] },
      { name: "last-row", label: "Jump to last row", keys: ["M->", "End"] },
      {
        name: "page-down",
        label: "Scroll down one screen",
        keys: ["C-v", "PgDn"],
      },
      { name: "page-up", label: "Scroll up one screen", keys: ["M-v", "PgUp"] },
      {
        name: "recenter",
        label: "Recenter selected row (center, top, bottom)",
        keys: ["C-l"],
      },
    ],
  },
  {
    title: "The entry",
    context: "list",
    commands: [
      { name: "open-run", label: "Open run or toggle diff", keys: ["RET"] },
      {
        name: "toggle-fold",
        label: "Show or fold entry's diff",
        keys: ["TAB"],
      },
      {
        name: "toggle-fold-all",
        label: "Show all entries' diffs (or fold all if all shown)",
        keys: ["S-TAB"],
      },
      {
        name: "answer-entry",
        label: "Answer question or script change",
        keys: ["a"],
      },
      { name: "wrong-result", label: "Correct wrong result", keys: ["w"] },
      { name: "undo-change", label: "Undo change of routine", keys: ["u"] },
    ],
  },
  {
    title: "The log book",
    context: "list",
    commands: [
      { name: "search", label: "Focus filter field", keys: ["/", "C-s"] },
      TOGGLE_ALL_ROUTINES,
      TOGGLE_LOG_BOOK,
      TOGGLE_TIMELINE,
      SHOW_TIMELINE,
    ],
  },
  {
    title: "The page",
    context: "list",
    commands: [
      { name: "reload", label: "Read routines again", keys: ["g"] },
      QUIT_ROUTINES,
      HELP,
    ],
  },
  GLOBAL_LISTS,
  EVERYWHERE,
  WINDOWS,
  EDITING,
] as const satisfies Table;

/**
 * The bindings of the routine editor (routines-editor.ts, ROUTINES.org,
 * D85) at /routines/new and /routines/<machine>/<name>/edit. Its first
 * section holds in the whole buffer, also in its fields and in the task's
 * text editor. The page names that editor as its block editor
 * (KeyPage.editor), so the writing keys work there as in a note's edit.
 */
export const ROUTINE_EDITOR = [
  {
    title: "In the whole editor, also in its fields",
    context: "everywhere",
    commands: [
      {
        name: "commit-routine",
        label: "Start the routine, or save the changes",
        keys: ["C-c C-c"],
      },
      {
        name: "drop-routine",
        label: "Discard the draft or unsaved changes",
        keys: ["C-c C-k"],
      },
      {
        name: "toggle-yaml",
        label: "Toggle Form / Preview YAML",
        keys: ["C-c v"],
      },
    ],
  },
  {
    title: "Writing the task",
    context: "writing",
    commands: [
      NEWLINE,
      COMPLETE_WORD,
      ...COPILOT,
      INSERT_SNIPPET,
      INSERT_NOTE_LINKS,
      ...INDENT,
    ],
  },
  MULTIPLE_CURSORS,
  LINES,
  {
    title: "The page",
    context: "list",
    commands: [
      {
        name: "quit",
        label: "Back to the routine or the Ledger (unsaved edits stay)",
        keys: ["q", "C-x C-j"],
      },
      HELP,
    ],
  },
  GLOBAL_LISTS,
  EVERYWHERE,
  WINDOWS,
  EDITING,
] as const satisfies Table;

/**
 * The search page's bindings (search.ts). See BRIEF.org, "Keyboard". The
 * moves take the overview's names, so they are Moves too. The selected item
 * is a line: a session's heading, a match, or an outside session's resume
 * command, as in a grep buffer.
 */
export const SEARCH = [
  {
    title: "Moving",
    context: "list",
    commands: [
      // C-n, C-p, and the arrows move the cursor in the lines' text.
      { name: "next-row", label: "Select next line", keys: ["n"] },
      { name: "previous-row", label: "Select previous line", keys: ["p"] },
      {
        name: "next-group",
        label: "Select next session",
        keys: ["M-n", "C-↓"],
      },
      {
        name: "previous-group",
        label: "Select previous session",
        keys: ["M-p", "C-↑"],
      },
      {
        name: "group-header",
        label: "Jump to enclosing session header",
        keys: ["u"],
      },
      { name: "first-row", label: "Jump to first line", keys: ["M-<"] },
      { name: "last-row", label: "Jump to last line", keys: ["M->"] },
      // As on the quota page, these scroll the page and leave the selection.
      {
        name: "page-down",
        label: "Scroll down one screen",
        keys: ["C-v", "PgDn"],
      },
      {
        name: "page-up",
        label: "Scroll up one screen",
        keys: ["M-v", "PgUp"],
      },
      {
        name: "recenter",
        label: "Recenter cursor line (center, top, bottom)",
        keys: ["C-l"],
      },
    ],
  },
  {
    title: "The selected line",
    context: "list",
    commands: [
      {
        name: "toggle-fold",
        label: "Toggle session fold",
        keys: ["TAB"],
      },
      {
        name: "toggle-fold-all",
        label: "Fold all sessions (or unfold all if all folded)",
        keys: ["S-TAB"],
      },
      {
        name: "conversation",
        label: "Open match, toggle extra matches, or copy resume command",
        keys: ["v", "RET"],
      },
      CONVERSATION_OTHER_WINDOW,
      DISPLAY_OTHER_WINDOW,
      {
        name: "open-link",
        label: "Open session file or match in other window",
        keys: ["o"],
      },
      { name: "copy-file", label: "Copy session file path", keys: ["w f"] },
      {
        name: "copy-file-line",
        label: "Copy session file path with line number",
        keys: ["w l"],
      },
      {
        name: "copy-match",
        label: "Copy ama: match link",
        keys: ["w m"],
      },
      {
        name: "copy-agent",
        label: "Copy ama: agent link",
        keys: ["w a"],
      },
      { name: "copy-resume", label: "Copy resume command", keys: ["w r"] },
    ],
  },
  {
    title: "The search",
    context: "list",
    commands: [
      { name: "reload", label: "Rerun search", keys: ["g"] },
      // C-s searches the lines' text, as in a conversation's blocks.
      { name: "search", label: "Focus search field", keys: ["/"] },
      {
        name: "export-results",
        label: "Export sessions as a grep buffer into $EDITOR",
        keys: ["E"],
      },
      {
        name: "toggle-regex",
        label: "Toggle regex matching",
        keys: ["t r"],
      },
      {
        name: "toggle-word",
        label: "Toggle whole-word matching",
        keys: ["t w"],
      },
      {
        name: "cycle-case",
        label: "Cycle case sensitivity (ignore, smart, sensitive)",
        keys: ["t c"],
      },
      {
        name: "cycle-state",
        label: "Cycle session state filter (all, open, closed, outside)",
        keys: ["t s"],
      },
    ],
  },
  {
    title:
      "The cursor in the selected line's text (also the arrows, Home, and End)",
    context: "list",
    // A line is one paragraph, and C-↓ and C-↑ go from session to session.
    commands: EDITING.commands.filter(
      (c) =>
        POINT.includes(c.name) &&
        c.name !== "forward-paragraph" &&
        c.name !== "backward-paragraph",
    ),
  },
  AVY,
  {
    title: "The search, also in the query field",
    context: "everywhere",
    commands: [
      // As new-conversation starts an agent over on the other pages.
      {
        name: "reset-search",
        label: "Reset search query and filters",
        keys: ["s-k"],
      },
    ],
  },
  {
    title: "The page",
    context: "list",
    commands: [
      { name: "overview", label: "Open overview", keys: ["q"] },
      SUB_AGENTS,
      HELP,
    ],
  },
  GLOBAL_LISTS,
  EVERYWHERE,
  WINDOWS,
  EDITING,
] as const satisfies Table;

/**
 * The notes page's bindings (notes.ts; ORG-NOTES.org, "The notes page" and
 * "Keys"): the tree of the notes folder beside the document of one file.
 * Either the tree or the document has the keys. The selected item is a row
 * of the tree: the row of the heading that holds the document's cursor. In
 * the tree, the editing keys that move, such as the arrows and C-n, move
 * the rows, and in the document the cursor. The document's own keys are in
 * the context "note", which comes first while it has the keys. While the
 * edit's text field has the focus, the keys of "note-editor" and the
 * writing aids apply there, with Copilot while config.yaml's
 * notes.copilot holds, and without the aids that need an agent.
 */
export const NOTES = [
  // The edit's keys come first, while its text field has the focus.
  {
    title: "In the edit of the document's org source",
    context: "note-editor",
    commands: [
      {
        name: "accept-edit",
        label:
          "Accept the edit: write the file, merged by lines with its changes since the edit began",
        keys: ["C-c C-c", "C-c '"],
      },
      {
        name: "reject-edit",
        label:
          "Reject the edit, after a question when the text changed. With selected text: drop the selection",
        keys: ["ESC", "C-g"],
      },
      {
        name: "drop-edit",
        label: "Reject the edit without a question",
        keys: ["C-c C-k"],
      },
      ...OUTLINE,
      ...HEADING_MOVES,
    ],
  },
  {
    title: "Writing in the edit",
    context: "writing",
    commands: [
      NEWLINE,
      COMPLETE_WORD,
      ...COPILOT,
      INSERT_SNIPPET,
      INSERT_NOTE_LINKS,
      ...INDENT,
    ],
  },
  MULTIPLE_CURSORS,
  LINES,
  // Before the tree's section, so that its keys win in the document.
  {
    title: "In the document",
    context: "note",
    commands: [
      { name: "next-heading", label: "Next heading", keys: ["n"] },
      {
        name: "previous-heading",
        label: "Previous heading, or the line of the heading at the cursor",
        keys: ["p"],
      },
      {
        name: "fold-heading",
        label:
          "Fold the heading at the cursor, show its children, or all of it, in turn",
        keys: ["TAB"],
      },
      {
        name: "follow-link",
        label:
          "Follow the link at the cursor. The browser's Back comes back here",
        keys: ["RET"],
      },
      {
        name: "toggle-task",
        label: "Tick the box of the task at the cursor's line, or clear it",
        keys: ["C-c C-c"],
      },
      ...HEADING_MOVES,
      // Each writes the file at once, as an accept of the edit does.
      ...OUTLINE,
    ],
  },
  {
    title: "The tree and the document",
    context: "list",
    commands: [
      {
        name: "next-row",
        label: "Next row of the tree (also ↓ and C-n)",
        keys: ["n"],
      },
      {
        name: "previous-row",
        label: "Previous row of the tree (also ↑ and C-p)",
        keys: ["p"],
      },
      {
        name: "first-row",
        label: "First row of the tree, or the document's top",
        keys: ["M-<"],
      },
      {
        name: "last-row",
        label: "Last row of the tree, or the document's end",
        keys: ["M->"],
      },
      {
        name: "open-row",
        label:
          "Open the folder or the file, to show what it holds (also →), or fold the heading as the document's TAB does",
        keys: ["TAB"],
      },
      {
        name: "cycle-folds",
        label:
          "Show the file's top headings, all its headings, or all of it, in turn, in the document and the tree",
        keys: ["S-TAB"],
      },
      {
        name: "close-row",
        label:
          "Close the folder or the file, or go to the one that holds the row (← and C-b)",
        keys: [],
      },
      {
        name: "into-document",
        label: "Go into the document, at the file or the heading of the row",
        keys: ["RET"],
      },
      {
        name: "to-tree",
        label: "Go from the document back to the tree, at the document's row",
        keys: ["u"],
      },
      {
        name: "edit-document",
        label:
          "Edit the document's org source, at the cursor or at the selected row",
        keys: ["e"],
      },
      { name: "page-down", label: "One screen down", keys: ["C-v", "PgDn"] },
      { name: "page-up", label: "One screen up", keys: ["M-v", "PgUp"] },
      {
        name: "recenter",
        label:
          "Scroll the cursor's line, or the tree's selected row, to the middle, top, or bottom in turn",
        keys: ["C-l"],
      },
    ],
  },
  {
    title: "The tree's filters, over all files",
    context: "list",
    commands: [
      {
        name: "search",
        label:
          "Narrow the tree to the headings whose title or text holds the search text",
        keys: ["/"],
      },
      {
        name: "filter-state",
        label: "Filter the tree by state: open, done, or all",
        keys: ["t d"],
      },
      {
        name: "filter-tag",
        label: "Filter the tree by tag",
        keys: ["t l"],
      },
    ],
  },
  {
    title:
      "On a heading: the one at the document's cursor, or the tree's selected row",
    context: "list",
    commands: [
      {
        name: "toggle-note-done",
        label: "Mark the heading done, or open again",
        keys: ["x", "C-c C-t"],
      },
      {
        name: "note-labels",
        label: "Edit the heading's tags",
        keys: ["l", "C-c C-q"],
      },
      {
        name: "delete-note",
        label:
          "Move the heading into trash.org, after a question. With C-u: erase it for good",
        keys: ["k"],
      },
      MOVE_NOTE,
      {
        name: "note-source",
        label: "Go to the block that the heading's tie names",
        keys: ["M-."],
      },
      {
        name: "copy-note-link",
        label: "Copy the heading's link, as [its title](ama:note:ID)",
        keys: ["w l"],
      },
      {
        name: "open-in-emacs",
        label:
          "Edit the document's org source. With C-u: open the file in Emacs, at the cursor's line",
        keys: ["C-c '"],
      },
    ],
  },
  {
    title:
      "The cursor in the document's text (also the arrows, Home, and End). In the tree, the moves move the rows",
    context: "list",
    commands: EDITING.commands.filter((c) => POINT.includes(c.name)),
  },
  {
    title: "The page",
    context: "list",
    commands: [
      { name: "overview", label: "Back to the overview", keys: ["q"] },
      HELP,
    ],
  },
  GLOBAL_LISTS,
  EVERYWHERE,
  WINDOWS,
  EDITING,
] as const satisfies Table;

/**
 * The internal status and logs page's bindings (status.ts). See STATUS.org.
 * Uses `t w` and `W` for line-wrap toggle so `w` stays a clean copy prefix
 * (`w I` for Markdown `ama:log:...` link, `w w` for visible log lines).
 */
export const STATUS = [
  {
    title: "Moving",
    context: "list",
    commands: [
      {
        name: "next-row",
        label: "Select next component or log line",
        keys: ["n", "C-n", "↓"],
      },
      {
        name: "previous-row",
        label: "Select previous component or log line",
        keys: ["p", "C-p", "↑"],
      },
      {
        name: "scroll-left",
        label: "Previous machine, or scroll log left",
        keys: ["←", "C-b"],
      },
      {
        name: "scroll-right",
        label: "Next machine, or scroll log right",
        keys: ["→", "C-f"],
      },
      {
        name: "first-row",
        label: "Jump to first component or log top",
        keys: ["M-<", "Home"],
      },
      {
        name: "last-row",
        label: "Jump to last component or log bottom",
        keys: ["M->", "End"],
      },
      {
        name: "page-down",
        label: "Scroll down one screen",
        keys: ["C-v", "PgDn"],
      },
      {
        name: "page-up",
        label: "Scroll up one screen",
        keys: ["M-v", "PgUp"],
      },
      {
        name: "recenter",
        label: "Recenter selected component or log line (center, top, bottom)",
        keys: ["C-l"],
      },
      ...WINDOW_LINE,
    ],
  },
  {
    title: "System metrics and machines",
    context: "list",
    commands: [
      {
        name: "all-machines",
        label: "Show all machines",
        keys: ["0"],
      },
      {
        name: "pick-machine",
        label: "Pick machine filter",
        keys: ["m"],
      },
      {
        name: "toggle-metrics",
        label: "Toggle system metrics section",
        keys: ["TAB", "t m"],
      },
      {
        name: "toggle-load-mode",
        label: "Toggle load chart (per core / raw)",
        keys: ["t l"],
      },
      {
        name: "metrics-range",
        label: "Pick metrics time range",
        keys: ["t r"],
      },
      {
        name: "metrics-range-15m",
        label: "Metrics range: 15 minutes",
        keys: ["1"],
      },
      {
        name: "metrics-range-1h",
        label: "Metrics range: 1 hour",
        keys: ["2"],
      },
      {
        name: "metrics-range-6h",
        label: "Metrics range: 6 hours",
        keys: ["3"],
      },
      {
        name: "metrics-range-24h",
        label: "Metrics range: 24 hours",
        keys: ["4"],
      },
      {
        name: "metrics-range-7d",
        label: "Metrics range: 7 days",
        keys: ["5"],
      },
      {
        name: "metrics-zoom-in",
        label: "Shorter metrics time range",
        keys: ["+", "="],
      },
      {
        name: "metrics-zoom-out",
        label: "Longer metrics time range",
        keys: ["-"],
      },
    ],
  },
  {
    title: "Components and logs",
    context: "list",
    commands: [
      {
        name: "open-log",
        label: "Open component log in inline pane",
        keys: ["RET"],
      },
      {
        name: "open-link",
        label: "Open menu of targets for selected component",
        keys: ["o"],
      },
      {
        name: "open-log-other-window",
        label: "Open component log in other window",
        keys: ["M-RET"],
      },
      {
        name: "toggle-follow",
        label: "Toggle live follow",
        keys: ["f"],
      },
      {
        name: "toggle-wrap",
        label: "Toggle line wrap",
        keys: ["t w", "W"],
      },
      {
        name: "cycle-source",
        label: "Cycle log source",
        keys: ["s"],
      },
      {
        name: "cycle-level",
        label: "Cycle log level filter (all, warn+, error)",
        keys: ["l"],
      },
      {
        name: "load-earlier",
        label: "Load earlier log lines",
        keys: ["["],
      },
      {
        name: "open-in-editor",
        label: "Open active log in $EDITOR",
        keys: ["C-c '"],
      },
      {
        name: "copy-log-link",
        label: "Copy ama:log: link",
        keys: ["w I"],
      },
      {
        name: "copy-log-text",
        label: "Copy selected or visible log lines",
        keys: ["w w"],
      },
      {
        name: "toggle-line-selection",
        label: "Toggle log line region selection",
        keys: ["C-SPC", "C-@"],
      },
      {
        name: "select-all-log-lines",
        label: "Select all visible log lines",
        keys: [],
      },
      {
        name: "restart-component",
        label: "Restart selected component",
        keys: ["R"],
      },
    ],
  },
  {
    title: "The page",
    context: "list",
    commands: [
      { name: "reload", label: "Refresh status now", keys: ["g"] },
      { name: "search", label: "Focus search field", keys: ["/", "C-s"] },
      {
        name: "toggle-closed-runners",
        label: "Toggle all closed runners",
        keys: ["t c"],
      },
      {
        name: "ack-issues",
        label: "Acknowledge transient health issues",
        keys: ["a"],
      },
      {
        name: "close-log",
        label: "Close inline log pane, or open overview",
        keys: ["q"],
      },
      SUB_AGENTS,
      HELP,
    ],
  },
  GLOBAL_LISTS,
  EVERYWHERE,
  WINDOWS,
  EDITING,
] as const satisfies Table;

/**
 * The standalone log viewer buffer's bindings (status-log.ts, /status/log/...).
 */
export const STATUS_LOG = [
  {
    title: "Scrolling",
    context: "list",
    commands: [
      {
        name: "next-row",
        label: "Select next log line",
        keys: ["↓", "C-n", "n"],
      },
      {
        name: "previous-row",
        label: "Select previous log line",
        keys: ["↑", "C-p", "p"],
      },
      { name: "scroll-left", label: "Scroll log left", keys: ["←", "C-b"] },
      { name: "scroll-right", label: "Scroll log right", keys: ["→", "C-f"] },
      {
        name: "page-down",
        label: "Scroll down one screen",
        keys: ["C-v", "PgDn"],
      },
      {
        name: "page-up",
        label: "Scroll up one screen",
        keys: ["M-v", "PgUp"],
      },
      { name: "first-line", label: "Jump to log top", keys: ["M-<", "Home"] },
      {
        name: "last-line",
        label: "Jump to log bottom",
        keys: ["M->", "End"],
      },
      {
        name: "recenter",
        label: "Recenter selected log line (center, top, bottom)",
        keys: ["C-l"],
      },
      ...WINDOW_LINE,
      {
        name: "load-earlier",
        label: "Load earlier log lines",
        keys: ["["],
      },
    ],
  },
  {
    title: "The log",
    context: "list",
    commands: [
      { name: "reload", label: "Reload log tail", keys: ["g"] },
      { name: "search", label: "Focus search field", keys: ["/", "C-s"] },
      { name: "toggle-follow", label: "Toggle live follow", keys: ["f"] },
      { name: "toggle-wrap", label: "Toggle line wrap", keys: ["t w", "W"] },
      {
        name: "cycle-source",
        label: "Cycle log source",
        keys: ["s"],
      },
      {
        name: "cycle-level",
        label: "Cycle log level filter (all, warn+, error)",
        keys: ["l"],
      },
      {
        name: "open-in-editor",
        label: "Open log in $EDITOR",
        keys: ["C-c '"],
      },
      {
        name: "copy-log-link",
        label: "Copy ama:log: link",
        keys: ["w I"],
      },
      {
        name: "copy-log-text",
        label: "Copy selected or visible log lines",
        keys: ["w w"],
      },
      {
        name: "toggle-line-selection",
        label: "Toggle log line region selection",
        keys: ["C-SPC", "C-@"],
      },
      {
        name: "select-all-log-lines",
        label: "Select all visible log lines",
        keys: [],
      },
      {
        name: "open-status",
        label: "Open status page in other window",
        keys: ["o"],
      },
      {
        name: "back-to-status",
        label: "Open status page",
        keys: ["q"],
      },
      HELP,
    ],
  },
  GLOBAL_LISTS,
  EVERYWHERE,
  WINDOWS,
  EDITING,
] as const satisfies Table;

/** The lead's team, on the right of a conversation. Text movement uses the same point as Notes. */
export const WORKERS = [
  {
    title: "Moving and selecting text in Workers",
    context: "list",
    commands: EDITING.commands.filter((c) => POINT.includes(c.name)),
  },
  {
    title: "Moving through the team",
    context: "list",
    commands: [
      { name: "next-row", label: "Next row", keys: ["n"] },
      { name: "previous-row", label: "Previous row", keys: ["p"] },
      { name: "first-row", label: "First row", keys: ["M-<"] },
      { name: "last-row", label: "Last row", keys: ["M->"] },
      { name: "widen-workers", label: "Widen Workers", keys: ["]"] },
      { name: "narrow-workers", label: "Narrow Workers", keys: ["["] },
      { name: "next-topic", label: "Next topic", keys: ["M-n"] },
      { name: "previous-topic", label: "Previous topic", keys: ["M-p"] },
      {
        name: "group-header",
        label: "Go to this topic's heading",
        keys: ["u"],
      },
      { name: "page-down", label: "One screen down", keys: ["C-v", "PgDn"] },
      { name: "page-up", label: "One screen up", keys: ["M-v", "PgUp"] },
      { name: "recenter", label: "Recenter the cursor", keys: ["C-l"] },
      {
        name: "toggle-fold",
        label: "Fold or expand topic or worker details",
        keys: ["TAB"],
      },
      {
        name: "toggle-fold-all",
        label: "Cycle topic headings, worker rows and full details",
        keys: ["S-TAB"],
      },
      {
        name: "filter-workers",
        label: "Filter by name, topic or work",
        keys: ["/"],
      },
      {
        name: "preview-worker",
        label: "Preview the worker or report and keep the keys here",
        keys: ["SPC", "M-RET"],
      },
      {
        name: "visit-worker",
        label: "Open the worker or report",
        keys: ["RET"],
      },
      { name: "back-to-lead", label: "Show the lead again", keys: ["^"] },
      { ...SHOW_WORKERS, label: "Close Workers" },
      {
        name: "quit-workers",
        label: "Return to the lead or close Workers",
        keys: ["q"],
      },
      HELP,
    ],
  },
  {
    title: "Managing the team",
    context: "list",
    commands: [
      { name: "add-worker", label: "Link an independent agent", keys: ["a"] },
      {
        name: "move-worker",
        label: "Move this worker to a topic",
        keys: ["m"],
      },
      { name: "rename-topic", label: "Rename this topic", keys: ["r"] },
      {
        name: "unlink-worker",
        label: "Remove this worker's link",
        keys: ["-"],
      },
      { name: "dismiss-report", label: "Dismiss this follow-up", keys: ["d"] },
    ],
  },
  AVY,
  GLOBAL_LISTS,
  EVERYWHERE,
  WINDOWS,
  EDITING,
] as const satisfies Table;

/**
 * The log's bindings (log.ts, BRIEF.org, "The log of branches"): a
 * conversation's branches as a graph, whose cursor the conversation in the
 * other window follows.
 */
export const LOG = [
  {
    title: "Moving",
    context: "list",
    commands: [
      {
        name: "next-row",
        label: "Select next log row",
        keys: ["n", "C-n", "↓"],
      },
      {
        name: "previous-row",
        label: "Select previous log row",
        keys: ["p", "C-p", "↑"],
      },
      {
        name: "next-branch",
        label: "Select next branch's newest row",
        keys: ["M-n"],
      },
      {
        name: "previous-branch",
        label: "Select previous branch's newest row",
        keys: ["M-p"],
      },
      {
        name: "branch-point",
        label: "Jump to branch point in parent",
        keys: ["^"],
      },
      { name: "first-row", label: "Jump to first row", keys: ["M-<", "Home"] },
      { name: "last-row", label: "Jump to last row", keys: ["M->", "End"] },
      {
        name: "page-down",
        label: "Scroll down one screen",
        keys: ["C-v", "PgDn"],
      },
      { name: "page-up", label: "Scroll up one screen", keys: ["M-v", "PgUp"] },
      {
        name: "recenter",
        label: "Recenter selected row (center, top, bottom)",
        keys: ["C-l"],
      },
    ],
  },
  {
    title: "The row",
    context: "list",
    commands: [
      {
        name: "select-branch",
        label: "Make selected branch current and show it (keep focus)",
        keys: ["M-RET"],
      },
      {
        name: "visit",
        label: "Switch to selected branch and focus conversation",
        keys: ["RET"],
      },
      {
        name: "show-row",
        label: "Show selected row in conversation (keep focus)",
        keys: ["SPC"],
      },
      {
        name: "toggle-fold",
        label: "Toggle branch fold",
        keys: ["TAB"],
      },
      {
        name: "branch-menu",
        label: "Open branch menu",
        keys: ["b"],
      },
      {
        name: "reset-branch",
        label: "Reset branch to selected row (drops later turns)",
        keys: ["x"],
      },
      {
        ...CLOSE,
        label: "Close branch (C-u: also forget)",
      },
      {
        name: "merge-menu",
        label: "Open merge menu",
        keys: ["m"],
      },
      {
        name: "side-menu",
        label: "Open side chat menu",
        keys: ["z"],
      },
    ],
  },
  {
    title:
      "Search in the rows' labels and texts: a match selects its row (also C-s and C-r again, Backspace, RET)",
    context: "list",
    commands: EDITING.commands.filter((c) => ISEARCH.includes(c.name)),
  },
  AVY,
  {
    title: "The log",
    context: "list",
    commands: [
      {
        name: "level-1",
        label: "Set log detail to branch milestones",
        keys: ["1"],
      },
      { name: "level-2", label: "Set log detail to all turns", keys: ["2"] },
      {
        name: "level-3",
        label: "Set log detail to turns and replies",
        keys: ["3"],
      },
      {
        name: "quit",
        label: "Close branch log",
        keys: ["q"],
      },
      HELP,
    ],
  },
  GLOBAL_LISTS,
  EVERYWHERE,
  WINDOWS,
  EDITING,
] as const satisfies Table;

/**
 * The keys of the branch, merge, and side chat menus (branch-commands.ts):
 * transients, as magit's, whose single keys run their items. The log and
 * the conversation page open them. Each menu is a table of its own, since
 * the menus share keys, such as k.
 */
export const BRANCH_MENU = [
  {
    title: "The branch menu",
    context: "list",
    commands: [
      {
        name: "branch-new",
        label: "Create branch after block",
        keys: ["c"],
      },
      { name: "branch-rename", label: "Rename branch", keys: ["m"] },
    ],
  },
] as const satisfies Table;

export const MERGE_MENU = [
  {
    title: "The merge menu",
    context: "list",
    commands: [
      {
        name: "merge-message",
        label: "Merge branch as drafted message",
        keys: ["m"],
      },
      {
        name: "merge-blocks",
        label: "Merge selected blocks from branch",
        keys: ["p"],
      },
      {
        name: "merge-turns",
        label: "Merge all turns from branch",
        keys: ["t"],
      },
      {
        name: "merge-into-other",
        label: "Merge current branch into another branch",
        keys: ["i"],
      },
      {
        name: "merge-close-source",
        label: "Toggle closing source branch after merge",
        keys: ["- k"],
      },
    ],
  },
] as const satisfies Table;

export const SIDE_MENU = [
  {
    title: "The side chat menu",
    context: "list",
    commands: [
      {
        name: "side-ask",
        label: "Ask side question at block",
        keys: ["z"],
      },
      {
        name: "side-keep",
        label: "Promote side chat to branch",
        keys: ["b"],
      },
      { name: "side-drop", label: "Discard side chat", keys: ["k"] },
    ],
  },
] as const satisfies Table;

/**
 * The keys of the palette (palette.ts), the same on every page. They apply
 * in the palette's text field, as an "everywhere" section does, so none may
 * type a character.
 */
export const PALETTE = [
  {
    title: "In the palette",
    context: "everywhere",
    commands: [
      {
        name: "next-entry",
        label: "Select next entry",
        keys: ["↓", "C-n", "M-n"],
      },
      {
        name: "previous-entry",
        label: "Select previous entry",
        keys: ["↑", "C-p", "M-p"],
      },
      {
        name: "next-page",
        label: "Scroll palette down one page",
        keys: ["PgDn"],
      },
      {
        name: "previous-page",
        label: "Scroll palette up one page",
        keys: ["PgUp"],
      },
      {
        name: "next-section",
        label: "Jump to next section",
        keys: ["→"],
      },
      {
        name: "previous-section",
        label: "Jump to previous section",
        keys: ["←"],
      },
      { name: "first-entry", label: "Jump to first entry", keys: ["M-<"] },
      { name: "last-entry", label: "Jump to last entry", keys: ["M->"] },
      { name: "run-entry", label: "Run selected entry", keys: ["RET"] },
      {
        name: "show-actions",
        label: "Toggle entry actions (or scope in prompt search)",
        keys: ["TAB"],
      },
      {
        name: "mark-entry",
        label: "Toggle mark on entry and advance",
        keys: ["C-SPC"],
      },
      {
        name: "mark-all-entries",
        label: "Mark all visible entries",
        keys: ["C-x h"],
      },
      {
        name: "open-in-browser",
        label: "Open entry in default browser",
        keys: ["C-RET"],
      },
      {
        name: "copy-entry",
        label: "Copy entry text",
        keys: ["M-w"],
      },
      {
        name: "exclude-entry",
        label: "Exclude label from filter",
        keys: ["M-RET"],
      },
      {
        name: "close-palette",
        label: "Clear marks, or close palette",
        keys: ["C-g", "ESC"],
      },
      {
        name: "resume-state",
        label: "Restore last query and selection",
        keys: ["s-R"],
      },
    ],
  },
] as const satisfies Table;

// ---------------------------------------------------------------------------
// Configured keys. config.yaml's keys section rebinds each page's commands,
// and the palette's, by name. src/server/config.ts checks it with these
// functions, and the pages apply it with withKeys.

/** Each table by its section in config.yaml's keys: each page's, and the palette's. */
export const TABLES = {
  overview: OVERVIEW,
  conversation: CONVERSATION,
  closed: CLOSED,
  stats: STATS,
  quota: QUOTA,
  routines: ROUTINES,
  "routines-log": ROUTINES_LOG,
  "routines-timeline": ROUTINES_TIMELINE,
  "routine-editor": ROUTINE_EDITOR,
  search: SEARCH,
  notes: NOTES,
  status: STATUS,
  "status-log": STATUS_LOG,
  log: LOG,
  workers: WORKERS,
  palette: PALETTE,
  "branch-menu": BRANCH_MENU,
  "merge-menu": MERGE_MENU,
  "side-menu": SIDE_MENU,
} as const;

export type KeySection = keyof typeof TABLES;

/** A section's configured keys: the key sequences of each command that config.yaml names. */
export type KeyConfig = Record<string, readonly string[]>;

/**
 * The table with the configured keys. A command that `keys` leaves out keeps
 * its keys. With `app` false (in a browser), commands marked `appOnly` take
 * no keys so the browser keeps them, and stay in the table for the palette.
 */
export function withKeys(table: Table, keys: KeyConfig, app = true): Table {
  return table.map((section) => ({
    ...section,
    commands: section.commands.map((c) => ({
      ...c,
      keys: !app && c.appOnly ? [] : (keys[c.name] ?? c.keys),
    })),
  }));
}

/** Keys that keyName passes on with the browser's name, besides NAMED. */
const BROWSER_NAMED = /^(F([1-9]|1[0-9]|2[0-4])|Backspace|Delete|Insert)$/;

/**
 * Whether keyName can name a key so: the modifiers in its order, C- M- S-
 * s-, then a character or a named key. A character holds Shift itself, so
 * S- comes only before a named key.
 */
function isKeyName(name: string): boolean {
  const [, shift, key = ""] =
    /^(?:C-)?(?:M-)?(S-)?(?:s-)?(.+)$/u.exec(name) ?? [];
  if (Object.values(NAMED).includes(key) || BROWSER_NAMED.test(key))
    return true;
  return !shift && [...key].length === 1;
}

/**
 * A chord, as Emacs's key-chord writes it: "<key-chord> h ," runs its
 * command when h and , come right after each other, in either order. Both
 * keys type characters, so a chord works only in text fields, and the first
 * key types its character before the second one comes (see keyboard.ts). In
 * the conversation's list, the commands of the cursor in a block's text
 * (POINT) take chords too, on trial: their first key waits for the second.
 */
const CHORD = /^<key-chord> (\S+) (\S+)$/u;

/**
 * Whether every key of a sequence, such as "C-x n s", is a name that keyName
 * gives, or the sequence is a chord of two keys that type characters.
 */
export function isKeySequence(sequence: string): boolean {
  const [, ...chord] = CHORD.exec(sequence) ?? [];
  if (chord.length)
    return chord.every((key) => isKeyName(key) && typesText(key));
  return sequence.split(" ").every(isKeyName);
}

/** The command of the chord of two keys, among the bindings of the contexts. */
export function chordCommand<T extends Table>(
  table: T,
  first: string,
  second: string,
  contexts: readonly Context[],
): Commands<T> | undefined {
  for (const { context, commands } of table) {
    if (!contexts.includes(context)) continue;
    for (const { name, keys } of commands)
      for (const sequence of keys) {
        const [, a, b] = CHORD.exec(sequence) ?? [];
        if ((a === first && b === second) || (a === second && b === first))
          return name as Commands<T>;
      }
  }
  return undefined;
}

/** Whether a key is one of the two keys of a chord in the contexts. */
export function inChord(
  table: Table,
  key: string,
  contexts: readonly Context[],
): boolean {
  return table.some(
    ({ context, commands }) =>
      contexts.includes(context) &&
      commands.some(({ keys }) =>
        keys.some((sequence) => CHORD.exec(sequence)?.slice(1).includes(key)),
      ),
  );
}

/** The commands that construct a prefix argument for the next command. */
export const ARG_COMMANDS = [
  "prefix-argument",
  "digit-argument",
  "negative-argument",
] as const;

/** The commands that keyboard.ts and lookup read as one key. */
const ONE_KEY: readonly string[] = [...ARG_COMMANDS, "help", "cancel"];

/** The ASCII digit 0-9 at the end of a single key name (e.g. "C-3" -> 3), or undefined. */
export function digitOf(key: string): number | undefined {
  const match = /^(?:C-)?(?:M-)?(?:s-)?([0-9])$/.exec(key);
  return match ? Number(match[1]) : undefined;
}

/**
 * Whether a key types a character in a text field: SPC or a printable
 * character, without C-, M-, and s-. A named key such as RET or PgDn types
 * none, and neither does S-SPC, which inserts a space after the cursor, so a
 * section that applies in text fields may bind them.
 */
export function typesText(key: string): boolean {
  return (
    key === "SPC" ||
    ([...key].length === 1 && !Object.values(NAMED).includes(key))
  );
}

/**
 * The problems of a table's keys, each a binding that a key could not reach
 * or that would take a key from somewhere else:
 * - a sequence bound twice in one context, or one that starts another
 *   where both apply. A list or panel binding may take the keys of an
 *   "everywhere" one: it wins there (see lookup). A C-x sequence applies
 *   everywhere, so it may be bound only once;
 * - prefix-argument, digit-argument, negative-argument, help, or cancel
 *   bound to a multi-key sequence, since lookup and help read them as one key;
 * - a digit-argument key whose base key is not an ASCII digit 0-9;
 * - a cancel key after the first key of a sequence, where it cancels;
 * - a first key that types a character, such as x or SPC, in a
 *   section other than "list", which apply in text fields;
 * - a chord in a "list" section, which has no text field.
 */
export function keyProblems(table: Table): string[] {
  // The contexts that apply together, as keyboard.ts picks them.
  const together: Context[][] = [
    ["list", "everywhere"],
    ["question", "panel", "writing", "text", "everywhere"],
    ["editor", "writing", "text", "everywhere"],
    ["note", "list", "everywhere"],
    ["note-editor", "writing", "text", "everywhere"],
    ["merge", "text", "everywhere"],
  ];
  const found = new Set<string>();
  const isArgCommand = (name: string): boolean =>
    (ARG_COMMANDS as readonly string[]).includes(name);
  for (const contexts of together) {
    const bindings = table
      .flatMap((s) =>
        s.commands.flatMap((c) =>
          c.keys.map((sequence) => ({
            sequence,
            name: c.name,
            context: s.context,
          })),
        ),
      )
      .filter((b) => applies(b.context, b.sequence, contexts));
    const localSequences = new Set(
      bindings.filter((b) => b.context !== "everywhere").map((b) => b.sequence),
    );
    for (const [i, a] of bindings.entries()) {
      for (const b of bindings.slice(i + 1)) {
        const [short, long] =
          a.sequence.length <= b.sequence.length ? [a, b] : [b, a];
        if (a.sequence === b.sequence) {
          if (a.context === b.context || GLOBAL.test(a.sequence))
            found.add(
              `"${a.sequence}" is bound twice, to ${a.name} and ${b.name}`,
            );
        } else if (long.sequence.startsWith(`${short.sequence} `)) {
          if (
            short.context === "everywhere" &&
            isArgCommand(short.name) &&
            localSequences.has(short.sequence)
          )
            continue;
          if (isArgCommand(short.name))
            found.add(
              `"${long.sequence}" (${long.name}) starts with "${short.sequence}" (${short.name}); ${short.name} applies everywhere, so use ${short.sequence} before the base command instead`,
            );
          else
            found.add(
              `"${short.sequence}" (${short.name}) starts "${long.sequence}" (${long.name})`,
            );
        }
      }
    }
  }
  const cancels = table
    .flatMap((s) => s.commands)
    .filter((c) => c.name === "cancel")
    .flatMap((c) => c.keys);
  // A command of a list section, or of a note's, takes its typing keys
  // there, and they do not apply in its text field sections (applies).
  const inList = new Set(
    table
      .filter((s) => s.context === "list" || s.context === "note")
      .flatMap((s) => s.commands.map((c) => c.name)),
  );
  for (const { context, commands } of table) {
    for (const { name, keys } of commands) {
      for (const sequence of keys) {
        const [first = "", ...rest] = sequence.split(" ");
        if (ONE_KEY.includes(name) && rest.length)
          found.add(`${name} takes one key, not "${sequence}"`);
        if (
          name === "digit-argument" &&
          !rest.length &&
          digitOf(first) === undefined
        )
          found.add(`digit-argument key "${sequence}" must end in a digit 0-9`);
        const cancel = rest.find((k) => cancels.includes(k));
        if (cancel)
          found.add(
            `"${sequence}" (${name}) holds ${cancel}, which cancels a sequence`,
          );
        if (context === "list" && CHORD.test(sequence) && !POINT.includes(name))
          found.add(
            `"${sequence}" (${name}) is a chord, which works only in text fields and for the cursor in a block's text`,
          );
        if (
          context !== "list" &&
          context !== "note" &&
          typesText(first) &&
          !inList.has(name)
        )
          found.add(
            `"${sequence}" (${name}) applies in text fields, so it must not start with a key that types a character`,
          );
      }
    }
  }
  return [...found];
}

// ---------------------------------------------------------------------------
// Prefix arguments and key sequences

/**
 * Emacs-style raw prefix argument:
 * - universal: C-u (4), C-u C-u (16), C-u - C-u (-4)
 * - minus: bare M-- or C-u - (numeric value -1)
 * - number: explicit numeric count, e.g. C-3, C-u 3, C-u - 3, C-u 0
 */
export type PrefixArg =
  | { kind: "universal"; value: number }
  | { kind: "minus" }
  | { kind: "number"; value: number };

/** Whether any prefix argument was given. */
export const hasPrefixArg = (arg: PrefixArg | undefined): boolean =>
  arg !== undefined;

/** Numeric value of a prefix argument: absent is 1, bare minus is -1. */
export function prefixNumericValue(arg: PrefixArg | undefined): number {
  if (!arg) return 1;
  return arg.kind === "minus" ? -1 : arg.value;
}

/** Maximum magnitude allowed for counted edits and moves. */
export const MAX_PREFIX_COUNT = 1000;

/** Cap on stored raw prefix values so repeated C-u or digits never overflow to Infinity. */
const MAX_STORED_ARG = 1_000_000_000;
/** Cap on displayed argument key history (e.g. many leading zeroes). */
const MAX_ARG_KEYS = 32;

const capArgValue = (value: number): number =>
  Math.max(-MAX_STORED_ARG, Math.min(MAX_STORED_ARG, value));

const pushArgKey = (keys: readonly string[], key: string): readonly string[] =>
  keys.length < MAX_ARG_KEYS
    ? [...keys, key]
    : [...keys.slice(0, MAX_ARG_KEYS - 1), "…"];

/** Unfinished keyboard state: prefix argument entry and/or multi-key prefix. */
export interface KeyState {
  /** Accumulated prefix argument, if any. */
  arg?: PrefixArg;
  /** Whether argument entry is still accepting digits, '-', or C-u. */
  reading: boolean;
  /** Keys entered for the argument, for echo and undefined messages. */
  argKeys: readonly string[];
  /** Pending keys of an incomplete command sequence, e.g. ["C-x"]. */
  pending: readonly string[];
}

export const EMPTY_KEY_STATE: KeyState = {
  reading: false,
  argKeys: [],
  pending: [],
};

/** Whether any prefix argument entry or multi-key command sequence is in progress. */
export function hasPendingKeys(state: KeyState): boolean {
  return state.reading || state.arg !== undefined || state.pending.length > 0;
}

function applyDigit(arg: PrefixArg | undefined, digit: number): PrefixArg {
  if (arg?.kind === "number") {
    const next = arg.value * 10 + (arg.value < 0 ? -digit : digit);
    return { kind: "number", value: capArgValue(next) };
  }
  if (arg?.kind === "minus") {
    // Keep -0 as bare minus so C-u - 0 5 produces -5, as in Emacs.
    return digit === 0 ? { kind: "minus" } : { kind: "number", value: -digit };
  }
  return { kind: "number", value: digit };
}

function applyNegative(arg: PrefixArg | undefined): PrefixArg | undefined {
  if (arg?.kind === "number")
    return arg.value === 0
      ? { kind: "minus" }
      : { kind: "number", value: -arg.value };
  if (arg?.kind === "minus") return undefined;
  return { kind: "minus" };
}

export type Lookup<C extends string> =
  /** Run the command with its optional raw prefix argument. */
  | { type: "run"; command: C; arg?: PrefixArg }
  /** Wait for the next key (reading a prefix argument or waiting on a multi-key prefix). */
  | {
      type: "prefix";
      state: KeyState;
      next: { key: string; label: string }[];
    }
  /** C-g or ESC ended the pending keys or prefix argument. */
  | { type: "quit" }
  /** The pending keys and this key make no binding. */
  | { type: "undefined"; keys: readonly string[] }
  /** No binding starts with this key (and no multi-key sequence is pending). */
  | { type: "unbound"; arg?: PrefixArg; argKeys: readonly string[] };

/**
 * What a key does after `state`, with the table's bindings of the given
 * contexts. Prefix argument introducers (C-u, digit-argument,
 * negative-argument) accumulate into `state.arg` while `state.pending` is
 * empty, and carry the raw argument to the following command or unbound key.
 */
export function lookup<T extends Table>(
  table: T,
  state: KeyState,
  key: string,
  contexts: readonly Context[],
): Lookup<Commands<T>> {
  // One row per key sequence. The page's own context comes before
  // "everywhere", so its binding wins where both bind the same keys, such as
  // ESC for back and for cancel. A C-x sequence is bound once per table.
  const bindings = table
    .filter((s) => s.context !== "everywhere")
    .concat(table.filter((s) => s.context === "everywhere"))
    .flatMap(({ context, commands }) =>
      commands.flatMap(({ name, label, keys }) =>
        keys
          .filter((sequence) => applies(context, sequence, contexts))
          .map((sequence) => ({
            sequence,
            command: name as Commands<T>,
            label,
          })),
      ),
    );
  const commandOf = (keys: readonly string[]) =>
    bindings.find((b) => b.sequence === keys.join(" "))?.command;
  // C-g and ESC end a pending sequence or prefix argument, as C-g quits in
  // Emacs, also where the page's own binding takes the key.
  const cancels = bindings.some(
    (b) => b.command === "cancel" && b.sequence === key,
  );
  if (hasPendingKeys(state) && cancels) return { type: "quit" };

  if (state.pending.length === 0) {
    // Plain digits and '-' right after C-u continue argument reading.
    if (state.reading) {
      if (/^[0-9]$/.test(key)) {
        return {
          type: "prefix",
          state: {
            arg: applyDigit(state.arg, Number(key)),
            reading: true,
            argKeys: pushArgKey(state.argKeys, key),
            pending: [],
          },
          next: [],
        };
      }
      if (key === "-" && state.arg?.kind === "universal") {
        return {
          type: "prefix",
          state: {
            arg: { kind: "minus" },
            reading: true,
            argKeys: pushArgKey(state.argKeys, key),
            pending: [],
          },
          next: [],
        };
      }
    }

    const single = commandOf([key]);
    if (single === "prefix-argument") {
      if (!state.reading && state.arg !== undefined) {
        return { type: "undefined", keys: [...state.argKeys, key] };
      }
      let arg: PrefixArg;
      let reading = true;
      if (!state.reading || state.arg === undefined) {
        arg = { kind: "universal", value: 4 };
      } else if (state.arg.kind === "universal") {
        arg = { kind: "universal", value: capArgValue(state.arg.value * 4) };
      } else if (state.arg.kind === "minus") {
        arg = { kind: "universal", value: -4 };
      } else {
        // C-u after digits terminates digit reading while keeping the count
        // (e.g. C-3 C-u 5 inserts "555").
        arg = state.arg;
        reading = false;
      }
      return {
        type: "prefix",
        state: {
          arg,
          reading,
          argKeys: pushArgKey(state.argKeys, key),
          pending: [],
        },
        next: [],
      };
    }
    if (single === "digit-argument") {
      if (!state.reading && state.arg !== undefined) {
        return { type: "undefined", keys: [...state.argKeys, key] };
      }
      const digit = digitOf(key);
      if (digit !== undefined) {
        return {
          type: "prefix",
          state: {
            arg: applyDigit(state.arg, digit),
            reading: true,
            argKeys: pushArgKey(state.argKeys, key),
            pending: [],
          },
          next: [],
        };
      }
    }
    if (single === "negative-argument") {
      if (!state.reading && state.arg !== undefined) {
        return { type: "undefined", keys: [...state.argKeys, key] };
      }
      const nextArg = applyNegative(state.arg);
      return {
        type: "prefix",
        state: {
          ...(nextArg ? { arg: nextArg } : {}),
          reading: true,
          argKeys: pushArgKey(state.argKeys, key),
          pending: [],
        },
        next: [],
      };
    }
  }

  const keys = [...state.pending, key];
  const command = commandOf(keys);
  if (command) {
    return {
      type: "run",
      command,
      ...(state.arg ? { arg: state.arg } : {}),
    };
  }
  const start = `${keys.join(" ")} `;
  // The first binding of a sequence wins, as in commandOf.
  const next = new Map<string, string>();
  for (const b of bindings) {
    const rest = b.sequence.slice(start.length);
    if (b.sequence.startsWith(start) && !next.has(rest))
      next.set(rest, b.label);
  }
  if (next.size) {
    return {
      type: "prefix",
      state: {
        ...(state.arg ? { arg: state.arg } : {}),
        reading: false,
        argKeys: state.argKeys,
        pending: keys,
      },
      next: [...next].map(([k, label]) => ({ key: k, label })),
    };
  }
  return state.pending.length
    ? { type: "undefined", keys: [...state.argKeys, ...keys] }
    : {
        type: "unbound",
        ...(state.arg ? { arg: state.arg } : {}),
        argKeys: state.argKeys,
      };
}

// ---------------------------------------------------------------------------
// The selected item

/**
 * An item that a page can select, such as a row, as the selection sees it.
 * keyboard.ts reads it from the item's data attributes.
 */
export interface ShownRow {
  /** The item's data-key. */
  key: string;
  /** A group header (data-header), such as on the overview. */
  header: boolean;
  /** An agent that waits for Robert (data-waiting): its merged status is Blocked or Needs you. */
  waiting: boolean;
  /** A prompt block on the conversation page (data-prompt). */
  prompt: boolean;
  /** The key of the item's group (data-group). */
  group: string;
}

export type Move =
  | "next-row"
  | "previous-row"
  | "first-row"
  | "last-row"
  | "page-down"
  | "page-up"
  | "next-group"
  | "previous-group"
  | "group-header"
  | "next-waiting"
  | "previous-waiting"
  | "next-agent"
  | "previous-agent"
  | "next-prompt"
  | "previous-prompt";

const OPPOSITE_MOVE: Partial<Record<Move, Move>> = {
  "next-row": "previous-row",
  "previous-row": "next-row",
  "page-down": "page-up",
  "page-up": "page-down",
  "next-group": "previous-group",
  "previous-group": "next-group",
  "next-waiting": "previous-waiting",
  "previous-waiting": "next-waiting",
  "next-agent": "previous-agent",
  "previous-agent": "next-agent",
  "next-prompt": "previous-prompt",
  "previous-prompt": "next-prompt",
};

/**
 * The key of the row that a move selects. Without a selection, every move
 * selects the first row. Moves stop at the ends of the list: when no row lies
 * that way, the selection stays. `page` is the number of rows in one screen.
 * `count` repeats directional moves (negative reverses paired moves, 0 stays).
 */
export function move(
  rows: readonly ShownRow[],
  selected: string | undefined,
  how: Move,
  page: number,
  count = 1,
): string | undefined {
  const at = rows.findIndex((r) => r.key === selected);
  const current = rows[at];
  if (!current) return rows[0]?.key;
  if (count === 0) return current.key;
  const effective = count < 0 ? (OPPOSITE_MOVE[how] ?? how) : how;
  const steps = Math.abs(count);
  const to = (i: number) =>
    rows[Math.max(0, Math.min(rows.length - 1, i))]?.key;
  const ahead = (test: (r: ShownRow) => boolean) => {
    const matches = rows.slice(at + 1).filter(test);
    return (matches[Math.min(steps, matches.length) - 1] ?? current).key;
  };
  const behind = (test: (r: ShownRow) => boolean) => {
    const matches = rows.slice(0, at).filter(test);
    return (matches[Math.max(0, matches.length - steps)] ?? current).key;
  };
  const isHeader = (r: ShownRow) => r.header;
  const isAgent = (r: ShownRow) => !r.header;
  const isWaiting = (r: ShownRow) => r.waiting;
  const isPrompt = (r: ShownRow) => r.prompt;
  switch (effective) {
    case "next-row":
      return to(at + steps);
    case "previous-row":
      return to(at - steps);
    case "first-row":
      return to(0);
    case "last-row":
      return to(rows.length - 1);
    case "page-down":
      return to(at + page * steps);
    case "page-up":
      return to(at - page * steps);
    case "next-group":
      return ahead(isHeader);
    case "previous-group":
      return behind(isHeader);
    case "group-header":
      return (
        rows.find((r) => r.header && r.group === current.group) ?? current
      ).key;
    case "next-waiting":
      return ahead(isWaiting);
    case "previous-waiting":
      return behind(isWaiting);
    case "next-agent":
      return ahead(isAgent);
    case "previous-agent":
      return behind(isAgent);
    case "next-prompt":
      return ahead(isPrompt);
    case "previous-prompt":
      return behind(isPrompt);
  }
}

/**
 * The selection after the shown rows changed. The selected row keeps it
 * while the row shows, also at a new place. When the row went, the selection
 * stays in the row's group while the group shows: the row now at its old
 * position takes it if that row is in the group, and else the group's last
 * row. That is its last agent, or its header when Robert folded the group.
 * Without the group, the row now at the old position takes it. While no rows
 * show, the selection stays for when they come, such as the rows of a page
 * that just loaded.
 */
export function keepSelection(
  before: readonly ShownRow[],
  after: readonly ShownRow[],
  selected: string | undefined,
): string | undefined {
  if (
    selected === undefined ||
    !after.length ||
    after.some((r) => r.key === selected)
  )
    return selected;
  const at = before.findIndex((r) => r.key === selected);
  const group = before[at]?.group;
  const there = after[Math.min(Math.max(at, 0), after.length - 1)];
  if (there?.group === group) return there?.key;
  return (after.findLast((r) => r.group === group) ?? there)?.key;
}

// ---------------------------------------------------------------------------
// The palette

/** The words of the palette's typed text, in lower case. */
const typedWords = (typed: string) =>
  typed.toLowerCase().split(/\s+/).filter(Boolean);

/** Whether a palette entry stays for the typed text: it contains every typed word, ignoring case. */
export function matchesWords(entry: string, typed: string): boolean {
  const text = entry.toLowerCase();
  return typedWords(typed).every((word) => text.includes(word));
}

/**
 * `text` cut into runs, each with whether it is part of a typed word, so
 * that the palette marks what matches, as Helm does. Every place of every
 * word counts, ignoring case.
 */
export function matchRuns(
  text: string,
  typed: string,
): { text: string; match: boolean }[] {
  const lower = text.toLowerCase();
  const hit: boolean[] = new Array(text.length).fill(false);
  // A character whose lower case has another length would shift the places.
  if (lower.length === text.length)
    for (const word of typedWords(typed))
      for (
        let at = lower.indexOf(word);
        at >= 0;
        at = lower.indexOf(word, at + 1)
      )
        hit.fill(true, at, at + word.length);
  const runs: { text: string; match: boolean }[] = [];
  let start = 0;
  for (let i = 1; i <= text.length; i++)
    if (i === text.length || hit[i] !== hit[start]) {
      runs.push({ text: text.slice(start, i), match: hit[start] ?? false });
      start = i;
    }
  return runs;
}

/**
 * Whether `key` contains `phrase` (already lower-cased) starting at the start
 * of `key` or after a space, such as `"c-x n"` in `"C-x n s"`.
 */
function matchesKeyPhrase(key: string, phrase: string): boolean {
  const lower = key.toLowerCase();
  for (
    let at = lower.indexOf(phrase);
    at >= 0;
    at = lower.indexOf(phrase, at + 1)
  )
    if (at === 0 || lower[at - 1] === " ") return true;
  return false;
}

/**
 * Narrows the help's sections and notes to those matching `typed` (ignoring
 * case). When a multi-word query matches a key sequence at a token boundary
 * (such as `C-x n s` or `C-c n`), it filters by that key sequence so single-
 * letter tokens do not match unrelated labels; otherwise every typed word must
 * appear across the section title, keys, label, or command name. Empty
 * sections drop out.
 */
export function filterHelp(
  table: Table,
  notes: readonly string[],
  typed: string,
): { sections: Table; notes: string[]; keyPhrase?: string } {
  const phrase = typed.trim().replace(/\s+/g, " ").toLowerCase();
  if (!phrase) return { sections: table, notes: [...notes] };
  if (
    phrase.includes(" ") &&
    table.some((section) =>
      section.commands.some((command) =>
        command.keys.some((key) => matchesKeyPhrase(key, phrase)),
      ),
    )
  ) {
    const sections = table
      .map((section) => ({
        ...section,
        commands: section.commands.filter((command) =>
          command.keys.some((key) => matchesKeyPhrase(key, phrase)),
        ),
      }))
      .filter((section) => section.commands.length > 0);
    return {
      sections,
      notes: notes.filter((note) => note.toLowerCase().includes(phrase)),
      keyPhrase: phrase,
    };
  }
  const sections = table
    .map((section) => ({
      ...section,
      commands: section.commands.filter((command) =>
        matchesWords(
          `${section.title} ${command.keys.join(" ")} ${command.label} ${command.name}`,
          typed,
        ),
      ),
    }))
    .filter((section) => section.commands.length > 0);
  return {
    sections,
    notes: notes.filter((note) => matchesWords(note, typed)),
  };
}

/**
 * Target visible line index for C-M-, (up) and C-M-. (down), matching
 * rk/goto-window-top-center-up and rk/goto-window-top-center-down in Emacs:
 * steps through top, center, and bottom of the visible lines [start, end]
 * without scrolling. When `current` is outside [start, end] (e.g. after a
 * wheel scroll) or unknown (`null`), moves into the visible area at `start`
 * or `end`.
 */
export function windowLineTarget(
  current: number | null,
  start: number,
  end: number,
  direction: "up" | "down",
): number {
  if (end <= start) return start;
  const center = start + Math.floor((end - start) / 2);
  if (direction === "down") {
    if (current === null || current < start) return start;
    if (current < center) return center;
    return end;
  }
  if (current === null || current > end) return end;
  if (current > center) return center;
  return start;
}
