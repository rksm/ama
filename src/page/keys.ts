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
 * "list", while the cursor is in a note's rendered text (note.ts), on the
 * notes page and beside a conversation's blocks; its bindings come before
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
  | Commands<[typeof EVERYWHERE]>
  | WindowCommand
  | Commands<[typeof EDITING]>
  | Commands<[typeof MULTIPLE_CURSORS]>
  | Commands<[typeof LINES]>;

export const HELP = {
  name: "help",
  label: "Show the keys",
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
      label:
        "Prefix argument: repeat or modify the next command (digits, -, or C-u again)",
      keys: ["C-u"],
    },
    {
      name: "digit-argument",
      label: "Numeric prefix argument for the next command",
      keys: ["C-1", "C-2", "C-3", "C-4", "C-5", "C-6", "C-7", "C-8", "C-9"],
    },
    {
      name: "negative-argument",
      label: "Negative prefix argument for the next command",
      keys: ["M--"],
    },
    { name: "palette", label: "Command palette", keys: ["M-x"] },
    {
      name: "resume-list",
      label:
        "Open the palette's last list again, with its typed words and entry, or after C-u pick a recent list",
      keys: ["s-R"],
    },
    {
      name: "cancel",
      label:
        "Cancel: a pending key, the search text, the selection, the panel, or the text field",
      keys: ["C-g", "ESC"],
    },
    {
      name: "new-tab",
      label: "Open the overview in a new tab",
      keys: ["s-T", "C-T", "C-x t 2"],
    },
    {
      name: "close-tab",
      label: "Close the tab or window",
      keys: ["C-x t 0", "s-w"],
    },
    {
      name: "rename-tab",
      label: "Name the browser tab, or empty: the page's own title",
      keys: ["C-x t r"],
    },
    {
      name: "next-tab",
      label: "Go to the next tab",
      keys: ["C-TAB", "C-PgDn", "C-x t o"],
      appOnly: true,
    },
    {
      name: "previous-tab",
      label: "Go to the previous tab",
      keys: ["C-S-TAB", "C-PgUp", "C-x t O"],
      appOnly: true,
    },
    {
      name: "move-tab-right",
      label: "Move the tab right",
      keys: ["C-S-PgDn", "C-x t m"],
      appOnly: true,
    },
    {
      name: "move-tab-left",
      label: "Move the tab left",
      keys: ["C-S-PgUp"],
      appOnly: true,
    },
    {
      name: "reopen-tab",
      label: "Reopen the last closed tab",
      keys: ["C-x t u"],
      appOnly: true,
    },
    {
      name: "switch-to-tab",
      label: "Switch to a tab by name",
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
      label: "Close every other tab",
      keys: ["C-x t 1"],
      appOnly: true,
    },
    {
      name: "history-back",
      label: "Go back in the tab's history",
      keys: ["M-←"],
      appOnly: true,
    },
    {
      name: "history-forward",
      label: "Go forward in the tab's history",
      keys: ["M-→"],
      appOnly: true,
    },
    {
      name: "edit-config",
      label: "Open config.yaml in $EDITOR, on the server's machine",
      keys: [],
    },
    {
      name: "edit-snippet",
      label: "Edit snippet in $EDITOR",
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
      label: "Split the window side by side",
      keys: ["C-x 3"],
    },
    {
      name: "split-window-below",
      label: "Split the window one above the other",
      keys: ["C-x 2"],
    },
    {
      name: "delete-window",
      label: "Close the window",
      keys: ["C-x 0"],
    },
    {
      name: "delete-other-windows",
      label: "Keep only this window",
      keys: ["C-x 1"],
    },
    {
      name: "balance-windows",
      label: "Give each window an equal share",
      keys: ["C-x +"],
    },
    {
      name: "other-window",
      label: "Go to the next window",
      keys: ["C-x o"],
    },
    {
      name: "windmove-right",
      label: "Go to the window on the right",
      keys: ["s-f", "M-s-→"],
    },
    {
      name: "windmove-left",
      label: "Go to the window on the left",
      keys: ["s-b", "M-s-←"],
    },
    {
      name: "windmove-up",
      label:
        "Go to the window above, into its prompt box first, or from the prompt box to the page and keep the prompt",
      keys: ["s-p", "M-s-↑"],
    },
    {
      name: "windmove-down",
      label: "Go to the prompt box while it shows, or to the window below",
      keys: ["s-n", "M-s-↓"],
    },
    {
      name: "switch-to-buffer",
      label: "Pick a buffer for the window from the buffer menu",
      keys: ["C-x b", "s-t"],
    },
    {
      name: "switch-to-buffer-other-window",
      label:
        "Pick a buffer for the other window, which a split makes if needed",
      keys: ["C-x 4 b"],
    },
    {
      name: "all-pins",
      label:
        "List the pins of all agents, the newest block first, to open one in the window or unpin it",
      keys: ["C-x r L"],
    },
    {
      name: "all-notes",
      label: "List all notes, active and newest first, to open one",
      keys: ["C-c n L"],
    },
    {
      name: "notes",
      label: "Open the notes page",
      keys: ["C-c n a"],
    },
    {
      name: "new-note",
      label:
        "Write a new note on the notes page, in a section that you pick or name",
      keys: ["C-c n s"],
    },
    {
      name: "search-sessions",
      label: "Search all sessions",
      keys: ["M-s r"],
    },
    {
      name: "recently-closed",
      label: "Open the Recently closed page",
      keys: [],
    },
    {
      name: "stats",
      label: "Open the stats page",
      keys: [],
    },
    {
      name: "quota",
      label: "Open the quota page",
      keys: [],
    },
    {
      name: "status",
      label: "Open the internal status and logs page",
      keys: [],
    },
    {
      name: "manage-global-mcp",
      label: "Manage global MCP servers",
      keys: [],
    },
    {
      name: "previous-buffer",
      label: "Show the window's previous buffer",
      keys: ["C-x ←"],
    },
    {
      name: "next-buffer",
      label: "Show the window's next buffer, after previous-buffer",
      keys: ["C-x →"],
    },
    {
      name: "kill-buffer",
      label:
        "Kill the buffer: each window that shows it shows its previous one",
      keys: ["C-x k"],
    },
    {
      name: "winner-undo",
      label:
        "Go back to the window configuration before, and further on each repeat",
      keys: ["C-c ←"],
    },
    {
      name: "winner-redo",
      label: "Right after winner-undo, go back to where it started",
      keys: ["C-c →"],
    },
    // Clippy's box is a window of the frame too (src/page/clippy.ts).
    {
      name: "clippy",
      label: "Open Clippy, start it first if it does not run, or minimize it",
      keys: ["C-c c"],
    },
    {
      name: "clippy-close",
      label: "Close Clippy: its agent ends, and its box and pill go",
      keys: [],
    },
    {
      name: "clippy-promote",
      label:
        "Promote Clippy to an ordinary agent with a name: it runs on in the overview",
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
  label: "Show the conversation in the other window, and stay here",
  keys: ["C-o"],
} as const;

/**
 * Opens the row's conversation in the other window and focuses it. The
 * overview, Recently closed, stats, and search pages bind it.
 */
const CONVERSATION_OTHER_WINDOW = {
  name: "conversation-other-window",
  label: "Open the conversation in the other window, and focus it",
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
      label: "List the pins of all agents, the newest block first",
      keys: ["C-x r l"],
    },
    {
      name: "list-notes",
      label: "List all notes, active and newest first",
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
  label: "Send the prompt into the agent's running turn, not after it",
  keys: ["M-RET"],
} as const;

export const STOP = {
  name: "stop",
  label: "Stop the agent's turn",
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
  label: "Search the prompts sent before, in this folder or in all folders",
  keys: ["M-r"],
} as const;

const INSERT_CONVERSATION = {
  name: "insert-conversation",
  label: "Insert links to agents into the prompt",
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
    label: "The prompt sent before, in place of the prompt box's text",
    keys: ["M-↑"],
  },
  {
    name: "next-sent-prompt",
    label: "The prompt sent after, or the draft",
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
    label: "Stage the prompt: put it aside, and send it after the next one",
    keys: ["C-M-s"],
  },
  {
    name: "pop-staged-prompt",
    label: "Take the newest staged prompt back into the prompt box",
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
  label: "Take the newest queued prompt out of the queue, into the prompt box",
  keys: ["C-c u"],
} as const;

/**
 * Sends all non-held queued prompts of a working agent into its running turn
 * as steering messages, in order. Both pages bind it in the list and the panel.
 */
export const STEER_QUEUED = {
  name: "steer-queued",
  label: "Steer all queued prompts into the running turn",
  keys: ["C-c s"],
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
    label: "Toggle immediate-send: whether RET sends the prompt",
    keys: [],
  },
  {
    name: "immediate-send-on",
    label: "Turn immediate-send on: RET sends the prompt",
    keys: [],
  },
  {
    name: "immediate-send-off",
    label: "Turn immediate-send off: RET starts a new line in the prompt",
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
  label: "List the words of the conversation that complete the word",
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
  label: "List the agent's files and put in the picked path",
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
    label: "Put in Copilot's suggestion",
    keys: ["→"],
  },
  {
    name: "copilot-accept-completion-by-word",
    label: "Put in the next word of Copilot's suggestion",
    keys: ["C-M-→"],
  },
  {
    name: "copilot-accept-completion-by-line",
    label: "Put in the next line of Copilot's suggestion",
    keys: ["C-c q l"],
  },
  {
    name: "copilot-next-completion",
    label: "Show Copilot's next suggestion",
    keys: ["C-c q n"],
  },
  {
    name: "copilot-previous-completion",
    label: "Show Copilot's previous suggestion",
    keys: ["C-c q p"],
  },
  {
    name: "copilot-complete",
    label: "Ask Copilot for a suggestion now",
    keys: ["C-c q c"],
  },
  {
    name: "copilot-mode",
    label: "Turn Copilot's suggestions on or off for this browser",
    keys: [],
  },
  {
    name: "copilot-restart",
    label: "Restart Copilot's language server",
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
  label: "Insert a snippet into the prompt",
  keys: [],
} as const;

/**
 * Asks for a name, makes a snippet file from a template with the prompt
 * box's text as its body, and opens it in $EDITOR on the server's machine.
 * The panel of the overview and of the conversation page bind it.
 */
export const NEW_SNIPPET = {
  name: "new-snippet",
  label: "Make a new snippet and open it in $EDITOR, on the server's machine",
  keys: [],
} as const;

/**
 * Inserts today's date at the cursor of the prompt box, as YYYY-MM-DD. The
 * panel of the overview and of the conversation page bind it.
 */
export const INSERT_DATE = {
  name: "insert-date",
  label: "Insert today's date into the prompt",
  keys: [],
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
    label: "Indent the line, or nest the list item",
    keys: ["TAB"],
  },
  {
    name: "outdent",
    label: "Unindent the line, or move the list item out",
    keys: ["S-TAB"],
  },
] as const;

/** Closes the agent, after the Close dialog (close-dialog.ts). The overview, the conversation page, and the log bind it. */
export const CLOSE = {
  name: "close",
  label: "Close the agent, or with C-u close and forget it",
  keys: ["k"],
} as const;

/**
 * Lists the conversations that a Claude, Codex, or Antigravity agent can
 * resume, as sending /resume does (resume.ts). The overview and the
 * conversation page bind it.
 */
export const RESUME = {
  name: "resume",
  label: "Resume another conversation in the agent",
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
  label:
    "New branch: a new agent with the conversation up to the selected block, and the open side question, if any",
  keys: ["F", "C-c f"],
} as const;

/**
 * Restarts the runner of a runner's agent with the current code, also one
 * that hangs (runner-actions.ts). The overview and the conversation page
 * bind it, without default keys.
 */
export const RESTART = {
  name: "restart",
  label: "Restart the agent's runner with the current code",
  keys: [],
} as const;

/**
 * Opens the MCP servers of an agent (mcp-dialog.ts). The overview and the
 * conversation page bind it, without default keys.
 */
export const MANAGE_MCP = {
  name: "manage-mcp",
  label: "Manage MCP servers for this agent",
  keys: [],
} as const;

/**
 * Starts a new conversation for a runner's agent, with its harness's own
 * command (runner-actions.ts). The overview and the conversation page bind
 * it in the list and in the agent panel, as stop.
 */
export const NEW_CONVERSATION = {
  name: "new-conversation",
  label: "Start a new conversation, as /clear does",
  keys: ["s-k"],
} as const;

/**
 * Moves a runner's agent to another folder at the end of its turn, with a
 * restart in that folder (runner-actions.ts). The overview and the
 * conversation page bind it, without default keys.
 */
export const CHANGE_FOLDER = {
  name: "change-folder",
  label: "Change the agent's folder, at the end of its turn",
  keys: [],
} as const;

/**
 * Rename a runner's agent and move it to another workspace, in the palette
 * (runner-actions.ts). The overview and the conversation page bind them,
 * without default keys.
 */
export const RENAME_AGENT = {
  name: "rename-agent",
  label: "Rename the agent",
  keys: [],
} as const;

export const MOVE_AGENT = {
  name: "move-agent",
  label: "Move the agent to another workspace",
  keys: [],
} as const;

/** Switch a runner's agent to another permission mode, in the palette. */
export const PERMISSION_MODE = {
  name: "permission-mode",
  label: "Switch the agent's permission mode",
  keys: [],
} as const;

/**
 * The server's "Show sub-agents" switch, for every page of the dashboard. The
 * overview, the conversation page, and the Recently closed page bind it, and
 * keyboard.ts runs it.
 */
export const SUB_AGENTS = {
  name: "sub-agents",
  label: "Toggle Show sub-agents",
  keys: ["t a"],
} as const;

/**
 * The commands on a note, which the notes page and the conversation page
 * bind both in their note section and in their note editor's section
 * (NOTE, NOTE_EDITOR). In the note's text field, a key that types a
 * character types it, so only the C-c keys apply there.
 */
const NOTE_DONE = {
  name: "toggle-note-done",
  label: "Mark the note done, or active again",
  keys: ["x", "C-c C-t"],
} as const;
const NOTE_LABELS = {
  name: "note-labels",
  label: "Edit the note's labels",
  keys: ["l", "C-c C-q"],
} as const;
const DELETE_NOTE = {
  name: "delete-note",
  label: "Delete the note, after a question",
  keys: ["k", "C-c C-d"],
} as const;
const TOGGLE_TASK = {
  name: "toggle-task",
  label:
    "Check or uncheck the box of the line at the cursor. While you edit, on a line without one: done",
  keys: ["C-c C-c"],
} as const;
const NOTE_IN_EDITOR = {
  name: "note-in-editor",
  label: "Open the note's file in $EDITOR, on the server's machine",
  keys: ["C-c '"],
} as const;

/** The keys of a note whose rendered text has the cursor (note.ts). */
const NOTE = {
  title: "In a note, with the cursor in its text",
  context: "note",
  commands: [
    {
      name: "open-note",
      label: "Edit the note at the cursor, or follow the link there",
      keys: ["RET"],
    },
    { name: "edit-note", label: "Edit the note at the cursor", keys: ["e"] },
    { name: "next-note", label: "Next note", keys: ["n"] },
    { name: "previous-note", label: "Previous note", keys: ["p"] },
    {
      name: "next-link",
      label: "To the next link, also in the notes below",
      keys: ["TAB"],
    },
    {
      name: "previous-link",
      label: "To the previous link, also in the notes above",
      keys: ["S-TAB"],
    },
    TOGGLE_TASK,
    NOTE_DONE,
    NOTE_LABELS,
    DELETE_NOTE,
    {
      name: "note-source",
      label: "Go to the block that the note comes from",
      keys: ["M-."],
    },
    {
      name: "copy-note-link",
      label: "Copy the note's link, as [its title](ama:note:ID)",
      keys: ["w l"],
    },
    {
      name: "copy-note-quote",
      label:
        "Copy the note's selected text, or else the note, as a quote with a link to the note",
      keys: ["w <"],
    },
    NOTE_IN_EDITOR,
  ],
} as const;

/** The keys of a note's text field while it is edited (note.ts). The writing keys of the prompt box and the editing keys of "text" apply there too. */
const NOTE_EDITOR = {
  title: "While a note is edited (it saves as you type)",
  context: "note-editor",
  commands: [
    {
      name: "leave-note",
      label:
        "Done: the note shows rendered, with the cursor where it stood. With selected text: drop the selection",
      keys: ["ESC", "C-g"],
    },
    TOGGLE_TASK,
    NOTE_DONE,
    NOTE_LABELS,
    DELETE_NOTE,
    NOTE_IN_EDITOR,
  ],
} as const;

/** Asks the providers for the quota now (POST /api/quota). The quota page binds it to g, the conversation page to no key. */
const FETCH_QUOTA = {
  name: "fetch-quota",
  label: "Ask the providers for the quota now",
} as const;

/**
 * Opens the label picker (labels.ts): for the overview's selected agent or
 * workspace, and for the conversation page's agent.
 */
export const EDIT_LABELS = {
  name: "edit-labels",
  label: "Edit labels",
  keys: ["l"],
} as const;

/** Cleans up the agent and then closes it, after the Close dialog, or cancels a pending one. */
export const CLOSE_AND_CLEANUP = {
  name: "close-and-cleanup",
  label: "Clean up the agent, then close it, or cancel that",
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
      label: "Go on to the next question, or submit the answers on the last",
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
export const WRITING = {
  title: "Writing text",
  context: "writing",
  commands: [
    {
      name: "newline",
      label: "Start a new line, or the next item of a list",
      keys: ["C-j", "S-RET"],
    },
    {
      name: "edit",
      label: "Edit the text in $EDITOR, on the server's machine",
      keys: ["C-c '"],
    },
    COMPLETE_WORD,
    COMPLETE_FILE,
    ...COPILOT,
    INSERT_SNIPPET,
    NEW_SNIPPET,
    INSERT_DATE,
    {
      name: "insert-note-links",
      label: "Insert links to notes, picked in the palette",
      keys: ["C-c n i"],
    },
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
      label: "Add a cursor on the next line",
      keys: ["C-M-n"],
    },
    {
      name: "mc/mark-previous-lines",
      label: "Add a cursor on the previous line",
      keys: ["C-M-p"],
    },
    {
      name: "mc/mark-next-like-this",
      label:
        "Add a cursor at the next match of the region, or on the next line, and move to it",
      keys: ["C->"],
    },
    {
      name: "mc/mark-previous-like-this",
      label:
        "Add a cursor at the previous match of the region, or on the previous line, and move to it",
      keys: ["C-<"],
    },
    {
      name: "mc/edit-lines",
      label: "Add a cursor to each line of the region",
      keys: ["C-x R"],
    },
    {
      name: "mc/cycle-forward",
      label:
        "Move to the next cursor, after the last to the first. Without other cursors, with emacs-selection: scroll the text one screen down",
      keys: ["C-v"],
    },
    {
      name: "mc/cycle-backward",
      label:
        "Move to the previous cursor, before the first to the last. Without other cursors, with emacs-selection: scroll the text one screen up",
      keys: ["M-v"],
    },
  ],
} as const satisfies Section;

/**
 * Line commands of the prompt box and the block editor: the joins, as
 * Robert's rk/join-line and rk/join-lines-with in Emacs (join.ts), and
 * Emacs's recenter-top-bottom. keyboard.ts runs them.
 */
export const LINES = {
  title: "Lines",
  context: "writing",
  commands: [
    {
      name: "join-line",
      label:
        "Join the line to the one before it (with C-u, the next line), or the selected lines into one",
      keys: ["M-^", "C-c j j"],
    },
    {
      name: "join-next-line",
      label: "Join the next line to the line, or the selected lines into one",
      keys: ["C-c j J"],
    },
    {
      name: "join-lines-comma-separated",
      label: "Join the selected lines with commas",
      keys: ["C-c j ,"],
    },
    {
      name: "join-lines-space-separated",
      label: "Join the selected lines with spaces",
      keys: ["C-c j SPC"],
    },
    {
      name: "recenter-top-bottom",
      label:
        "Scroll the cursor's line to the center, then the top, then the bottom",
      keys: ["C-l"],
    },
  ],
} as const satisfies Section;

export const EDITING = {
  title: "Editing text",
  context: "text",
  commands: [
    {
      name: "beginning-of-line",
      label: "Move to the start of the line",
      keys: ["C-a"],
    },
    {
      name: "end-of-line",
      label: "Move to the end of the line",
      keys: ["C-e"],
    },
    { name: "next-line", label: "Move to the next line", keys: ["C-n"] },
    {
      name: "previous-line",
      label: "Move to the previous line",
      keys: ["C-p"],
    },
    {
      name: "forward-char",
      label: "Move forward one character",
      keys: ["C-f"],
    },
    {
      name: "backward-char",
      label: "Move back one character",
      keys: ["C-b"],
    },
    { name: "forward-word", label: "Move forward one word", keys: ["M-f"] },
    { name: "backward-word", label: "Move back one word", keys: ["M-b"] },
    {
      name: "forward-sentence",
      label: "Move to the end of the sentence",
      keys: ["M-e"],
    },
    {
      name: "backward-sentence",
      label: "Move to the start of the sentence",
      keys: ["M-a"],
    },
    {
      name: "forward-paragraph",
      label: "Move to the end of the paragraph",
      keys: ["C-↓"],
    },
    {
      name: "backward-paragraph",
      label: "Move to the start of the paragraph",
      keys: ["C-↑"],
    },
    {
      name: "beginning-of-buffer",
      label: "Move to the start of the text",
      keys: ["M-<"],
    },
    {
      name: "end-of-buffer",
      label: "Move to the end of the text",
      keys: ["M->"],
    },
    {
      name: "open-line",
      label: "Insert a line break and keep the cursor in place",
      keys: ["C-o"],
    },
    { name: "delete-char", label: "Delete the next character", keys: ["C-d"] },
    {
      name: "transpose-chars",
      label: "Swap the characters around the cursor and move past them",
      keys: ["C-t"],
    },
    { name: "kill-line", label: "Kill to the end of the line", keys: ["C-k"] },
    { name: "kill-word", label: "Kill to the end of the word", keys: ["M-d"] },
    {
      name: "backward-kill-word",
      label: "Kill to the start of the word",
      keys: ["M-Backspace"],
    },
    {
      name: "delete-backward-line",
      label: "Delete to the start of the line, or the line break before it",
      keys: ["s-Backspace"],
    },
    {
      name: "duplicate-line",
      label: "Copy the line below it, or the selected text before it",
      keys: ["s-D"],
    },
    {
      name: "move-text-up",
      label: "Move the line, or the selected lines, up one line",
      keys: ["C-s-p"],
    },
    {
      name: "move-text-down",
      label: "Move the line, or the selected lines, down one line",
      keys: ["C-s-n"],
    },
    { name: "kill-region", label: "Kill the selected text", keys: ["C-w"] },
    {
      name: "kill-ring-save",
      label: "Copy the selected text",
      keys: ["M-w"],
    },
    {
      name: "yank",
      label: "Insert the current kill, or text copied elsewhere",
      keys: ["C-y"],
    },
    {
      name: "yank-pop",
      label:
        "Replace the yanked text with the kill before it, or list the kills",
      keys: ["M-y"],
    },
    {
      name: "select-word",
      label: "Select to the end of the word, or one word more",
      keys: ["M-@"],
    },
    {
      name: "select-line",
      label: "Select the line with its line break, or one line more",
      keys: ["M-l"],
    },
    {
      name: "select-paragraph",
      label: "Select the paragraph, or one paragraph more",
      keys: ["M-h"],
    },
    { name: "select-all", label: "Select all text", keys: ["C-x h"] },
    {
      name: "iy-go-to-char",
      label: "Go to the next character that you type",
      keys: ["<key-chord> h ,"],
    },
    {
      name: "iy-go-up-to-char-backward",
      label: "Go back to right after the character that you type",
      keys: ["<key-chord> m h"],
    },
    {
      name: "isearch-forward",
      label: "Search forward as you type, or go to the next match",
      keys: ["C-s"],
    },
    {
      name: "isearch-backward",
      label: "Search backward as you type, or go to the previous match",
      keys: ["C-r"],
    },
    {
      name: "er/expand-region",
      label: "Select the next larger unit of text",
      keys: ["<key-chord> v m"],
    },
    {
      name: "er/contract-region",
      label: "Go back to the selection before the last expand",
      keys: ["<key-chord> d h"],
    },
    // The mark, only with config.yaml's emacs-selection (see keyboard.ts).
    {
      name: "set-mark-command",
      label:
        "Set the mark, turn it off when pressed again, or with C-u pop to the mark",
      keys: ["C-SPC", "C-@"],
    },
    {
      name: "pop-to-mark-command",
      label: "Jump to the mark, and take the next mark off the mark ring",
      keys: [],
    },
    {
      name: "exchange-point-and-mark",
      label: "Swap the cursor and the mark, and select the region",
      keys: ["C-x C-x"],
    },
    // The browser's own undo, under keys that config.yaml can change, such
    // as Emacs's C-_. s-z is Cmd-z on macOS.
    { name: "undo", label: "Undo the last edit", keys: ["C-z", "s-z"] },
  ],
} as const satisfies Section;

/** The overview's bindings. */
export const OVERVIEW = [
  {
    title: "Moving",
    context: "list",
    commands: [
      { name: "next-row", label: "Next row", keys: ["n", "C-n", "↓"] },
      { name: "previous-row", label: "Previous row", keys: ["p", "C-p", "↑"] },
      { name: "next-group", label: "Next group header", keys: ["M-n", "C-↓"] },
      {
        name: "previous-group",
        label: "Previous group header",
        keys: ["M-p", "C-↑"],
      },
      { name: "group-header", label: "This row's group header", keys: ["u"] },
      {
        name: "next-waiting",
        label: "Next agent that waits for you",
        keys: ["N"],
      },
      {
        name: "previous-waiting",
        label: "Previous agent that waits for you",
        keys: ["P"],
      },
      { name: "first-row", label: "First row", keys: ["M-<", "Home"] },
      { name: "last-row", label: "Last row", keys: ["M->", "End"] },
      { name: "page-down", label: "One screen down", keys: ["C-v", "PgDn"] },
      { name: "page-up", label: "One screen up", keys: ["M-v", "PgUp"] },
      {
        name: "recenter",
        label: "Scroll the row to the center, top, or bottom, in turn",
        keys: ["C-l"],
      },
      {
        name: "jump",
        label: "Jump to a workspace or an agent of the list",
        keys: ["M-j"],
      },
    ],
  },
  {
    title: "Folding",
    context: "list",
    commands: [
      {
        name: "toggle-fold",
        label: "Fold or unfold the group",
        keys: ["TAB"],
      },
      {
        name: "toggle-fold-all",
        label: "Fold all groups, or unfold all when all are folded",
        keys: ["S-TAB"],
      },
      {
        name: "fold",
        label: "Fold the group, or go to the agent's group header",
        keys: ["←"],
      },
      { name: "unfold", label: "Unfold the group", keys: ["→"] },
    ],
  },
  {
    title: "The selected row",
    context: "list",
    commands: [
      {
        name: "open",
        label: "Open the agent panel, or fold or unfold the group",
        keys: ["C-RET"],
      },
      {
        name: "refresh",
        label: "Refresh the agent's or the workspace's summary",
        keys: ["r"],
      },
      {
        name: "status-needs_you",
        label: `Set the status to ${AGENT_STATUS.needs_you.label}`,
        keys: ["S y"],
      },
      {
        name: "status-in_progress",
        label: `Set the status to ${AGENT_STATUS.in_progress.label}`,
        keys: ["S i"],
      },
      {
        name: "status-done",
        label: `Set the status to ${AGENT_STATUS.done.label}`,
        keys: ["S d"],
      },
      {
        name: "status-silenced",
        label: "Silence the agent or the workspace until it does something",
        keys: ["S s"],
      },
      {
        name: "mark-unread",
        label: "Mark the agent unread",
        keys: ["S u"],
      },
      EDIT_LABELS,
      {
        name: "new-agent",
        label: "Start an agent in the row's workspace",
        keys: ["a"],
      },
      {
        name: "new-workspace",
        label: "Start an agent in a new workspace after the row's workspace",
        keys: ["A"],
      },
      {
        ...CLOSE,
        label:
          "Close the agent or the workspace's agents, or with C-u close and forget them",
      },
      {
        ...CLOSE_AND_CLEANUP,
        label:
          "Clean up the agent or the workspace's agents, then close them, or cancel that",
      },
      STOP,
      STEER_QUEUED,
      RESUME,
      FORK,
      RESTART,
      MANAGE_MCP,
      NEW_CONVERSATION,
      CHANGE_FOLDER,
      RENAME_AGENT,
      MOVE_AGENT,
      PERMISSION_MODE,
      { name: "rename-workspace", label: "Rename the workspace", keys: [] },
      {
        name: "move-workspace",
        label: "Move the workspace in the order",
        keys: [],
      },
      {
        name: "restart-all",
        label: "Restart every agent that needs a Restart",
        keys: [],
      },
      {
        name: "resume-after-restart",
        label: "Resume all that the restart closed",
        keys: [],
      },
      { name: "copy-agent-id", label: "Copy the agent's ID", keys: ["w i"] },
      {
        name: "copy-agent-link",
        label: "Copy the agent's link",
        keys: ["w I"],
      },
      { name: "copy-session", label: "Copy the session ID", keys: ["w s"] },
      {
        name: "copy-folder",
        label: "Copy the working directory",
        keys: ["w d"],
      },
      {
        name: "open-link",
        label: "Open the summary's link or file, or the working directory",
        keys: ["o"],
      },
      {
        name: "conversation",
        label: "Open the agent's conversation page",
        keys: ["RET"],
      },
      CONVERSATION_OTHER_WINDOW,
      DISPLAY_OTHER_WINDOW,
      {
        name: "narrow",
        label: "Narrow to the row's workspace",
        keys: ["C-x n s"],
      },
      {
        name: "widen",
        label: "Widen: all machines and workspaces, no search",
        keys: ["C-x n w"],
      },
    ],
  },
  {
    title: "The view",
    context: "list",
    commands: [
      { name: "refresh-all", label: "Refresh all", keys: ["g"] },
      { name: "show-all", label: "Show all", keys: ["1"] },
      { name: "show-open", label: "Show not done", keys: ["2"] },
      { name: "show-turn", label: "Show your turn", keys: ["3"] },
      { name: "show-done", label: "Show done", keys: ["4"] },
      { name: "show-you", label: "Show needs attention", keys: ["5"] },
      {
        name: "chip-blocked",
        label: `Toggle ${AGENT_STATUS.blocked.label}`,
        keys: ["t b"],
      },
      {
        name: "chip-working",
        label: `Toggle ${AGENT_STATUS.working.label}`,
        keys: ["t w"],
      },
      {
        name: "chip-needs_you",
        label: `Toggle ${AGENT_STATUS.needs_you.label}`,
        keys: ["t y"],
      },
      {
        name: "chip-in_progress",
        label: `Toggle ${AGENT_STATUS.in_progress.label}`,
        keys: ["t i"],
      },
      {
        name: "chip-done",
        label: `Toggle ${AGENT_STATUS.done.label}`,
        keys: ["t d"],
      },
      {
        name: "chip-unsummarized",
        label: `Toggle ${AGENT_STATUS.unsummarized.label}`,
        keys: ["t u"],
      },
      {
        name: "chip-silenced",
        label: "Toggle Hidden: the silenced agents",
        keys: ["t h"],
      },
      { name: "unread-only", label: "Toggle Unread only", keys: ["t r"] },
      { name: "hide-stale", label: "Toggle Hide stale", keys: ["t s"] },
      SUB_AGENTS,
      { name: "compact", label: "Toggle Compact rows", keys: ["t c"] },
      { name: "filter-label", label: "Filter by label", keys: ["t l"] },
      { name: "group-by", label: "Group by", keys: ["t g"] },
      {
        name: "toggle-group",
        label: "Toggle workspace grouping",
        keys: ["G"],
      },
      { name: "sort-by", label: "Sort by", keys: ["t o"] },
      { name: "reset-filters", label: "Reset the filters", keys: [] },
      { name: "search", label: "Go to the search field", keys: ["/", "C-s"] },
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
        label: "Send the prompt",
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
      FORK,
      { name: "next-agent", label: "Next agent", keys: ["M-n"] },
      { name: "previous-agent", label: "Previous agent", keys: ["M-p"] },
    ],
  },
  WRITING,
  MULTIPLE_CURSORS,
  LINES,
  EDITING,
] as const satisfies Table;

/**
 * The editing commands whose keys also apply in the conversation page's
 * list, where they act on the cursor in a block's text (point.ts). C-x C-x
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
  "kill-ring-save",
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
  label: "Mark the agent unread and go back to the overview (with C-u, stay)",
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
    label:
      "The start of the block at the cursor, or from there of the block before",
    keys: ["C-c C-p"],
  },
  {
    name: "forward-block",
    label: "The start of the next block, or after the last one the prompt box",
    keys: ["C-c C-n"],
  },
] as const;

/**
 * The commands of the notes beside a conversation's blocks that act on the
 * selected block (margin-notes.ts). The conversation page binds them in the
 * list and in the panel, so that the C-c n keys work from the prompt box too.
 */
const MARGIN_NOTES = [
  {
    name: "note-block",
    label:
      "Write a note on the selected block. With selected text in it: the note marks the text",
    keys: ["N", "C-c n n"],
  },
  {
    name: "into-note",
    label:
      "Step into the note that marks the text at the cursor, or else the first note beside the selected block",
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
      label: "Show the notes beside their blocks, or hide them",
      keys: ["C-c n b"],
    },
    {
      name: "list-notes",
      label: "List this conversation's notes, and go to one",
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
    label: "Next prompt, or after the last one the prompt box",
    keys: ["M-n"],
  },
  {
    name: "previous-prompt",
    label: "Previous prompt. In the prompt box: the last prompt",
    keys: ["M-p"],
  },
] as const;

/**
 * Avy (avy-ui.ts), on the conversation page and the notes page: a jump to
 * text on screen, in the blocks, the notes, and the text fields.
 */
const AVY = {
  title: "Avy: jump to text on screen, in the text and the text fields",
  context: "everywhere",
  commands: [
    {
      name: "avy-goto-char-timer",
      label:
        "Type characters and pause, then jump to one of their matches by its label",
      keys: ["C-'"],
    },
    {
      name: "avy-goto-char-2-above",
      label: "Type two characters, then jump to a match before the cursor",
      keys: ["C-;", "<key-chord> b f"],
    },
    {
      name: "avy-goto-char-2-below",
      label: "Type two characters, then jump to a match after the cursor",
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
      label: "Show the log of the conversation's branches, at this block",
      keys: ["C-x g"],
    },
    {
      name: "next-branch",
      label: "Show the next branch of the conversation here",
      keys: ["M-N"],
    },
    {
      name: "previous-branch",
      label: "Show the previous branch of the conversation here",
      keys: ["M-P"],
    },
    {
      name: "branch-point",
      label:
        "Go to the branch point of this conversation, in its parent's conversation",
      keys: ["^"],
    },
  ],
} as const;

/** The conversation page's bindings. See BRIEF.org, "Keyboard". */
export const CONVERSATION = [
  NOTE,
  {
    title: "In a note beside its block",
    context: "note",
    commands: [
      { name: "leave-notes", label: "Back to the note's block", keys: ["ESC"] },
      {
        name: "show-on-notes-page",
        label: "Show the note on the notes page",
        keys: ["j"],
      },
      {
        name: "note-quote-into-prompt",
        label:
          "Put the note's selected text, or else the note, as a quote with a link to the note into the prompt",
        keys: ["w >"],
      },
    ],
  },
  NOTE_EDITOR,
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
      { name: "next-block", label: "Next block", keys: ["n"] },
      { name: "previous-block", label: "Previous block", keys: ["p"] },
      ...BLOCK_MOVES,
      ...PROMPT_MOVES,
      {
        name: "first-block",
        label:
          "The start of this part: the conversation, the pin box, or the side chat. From there: the start of the part above",
        keys: ["M-<"],
      },
      {
        name: "last-block",
        label:
          "The end of this part, and in the conversation follow new entries. From there: the end of the part below, and last of the prompt box",
        keys: ["M->"],
      },
      { name: "page-down", label: "One screen down", keys: ["C-v", "PgDn"] },
      { name: "page-up", label: "One screen up", keys: ["M-v", "PgUp"] },
      {
        name: "recenter",
        label: "Scroll the block to the center, top, or bottom, in turn",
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
        label:
          "Open the side question, whose answers stay out of the conversation, or set it aside",
        keys: ["C-c b"],
      },
      {
        name: "close-side-question",
        label: "Close the side question, with its answers",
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
        label: "Pin the selected block, or unpin it",
        keys: ["C-x r m"],
      },
      {
        name: "pin-box",
        label: "Open the pin box above the prompt box, or fold it",
        keys: ["C-x r b"],
      },
      {
        name: "pins",
        label: "List the pins, to show, rename, or unpin one",
        keys: ["C-x r l"],
      },
      {
        name: "next-pin",
        label: "Show the next pin in the pin box",
        keys: ["C-x r n"],
      },
      {
        name: "previous-pin",
        label: "Show the previous pin in the pin box",
        keys: ["C-x r p"],
      },
    ],
  },
  {
    title: "Pinned blocks",
    context: "list",
    commands: [
      {
        name: "go-to-pinned",
        label: "Go to the pin box's block in the conversation",
        keys: ["M-."],
      },
      {
        name: "back-from-pinned",
        label: "Go back to where M-. left",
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
        label: "Scroll the conversation a few lines down",
        keys: ["S-↓"],
      },
      {
        name: "scroll-line-up",
        label: "Scroll the conversation a few lines up",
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
        label: "Fold or unfold the block, or go to the next link",
        keys: ["TAB"],
      },
      {
        name: "toggle-fold-all",
        label:
          "Collapse all, or expand all when all are folded, or go to the previous link",
        keys: ["S-TAB"],
      },
    ],
  },
  {
    title: "Copying and viewing",
    context: "list",
    commands: [
      { name: "copy-block", label: "Copy the block's text", keys: ["w w"] },
      {
        name: "copy-block-part",
        label: "Copy the block, or a code block, quote, or table of it",
        keys: ["w b"],
      },
      {
        name: "quote-into-prompt",
        label:
          "Put the selected text, or else the block, as a quote with a link to the block into this agent's prompt, and stay here",
        keys: ["w >"],
      },
      {
        name: "copy-quote",
        label:
          "Copy the selected text, or else the block, as a quote with a link to the block",
        keys: ["w <"],
      },
      { name: "copy-agent-id", label: "Copy the agent's ID", keys: ["w i"] },
      {
        name: "copy-agent-link",
        label: "Copy the agent's link",
        keys: ["w I"],
      },
      { name: "copy-session", label: "Copy the session ID", keys: ["w s"] },
      {
        name: "copy-folder",
        label: "Copy the working directory",
        keys: ["w d"],
      },
      {
        name: "view-block",
        label:
          "Open the block's text read-only, with config.yaml's conversation.block-viewer",
        keys: ["C-c '"],
      },
      {
        name: "show-runner-log",
        label: "Open the agent's runner log in the other window",
        keys: [],
      },
    ],
  },
  {
    title: "The view",
    context: "list",
    commands: [
      {
        name: "show-summary",
        label:
          "Show the summary on or off; with C-u, in every conversation and in those that open later",
        keys: ["t s"],
      },
      { name: "show-context", label: "Show context on or off", keys: ["t c"] },
      { name: "show-tools", label: "Show tool calls on or off", keys: ["t t"] },
      {
        name: "show-thinking",
        label: "Show thinking on or off",
        keys: ["t T"],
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
          "Follow the link at the cursor in a block's text, or else go to the prompt box, or to the question form while the agent is blocked",
        keys: ["RET"],
      },
      {
        name: "agent-link-other-window",
        label:
          "Show the agent of the agent link at the cursor in a block's text, or the note of a note link, in the other window, or in a new one beside, and focus it",
        keys: ["M-RET"],
      },
      {
        name: "back",
        label:
          "Back to the overview, the Recently closed page, or the parent agent",
        keys: ["q"],
      },
      {
        name: "subagents",
        label: "Open the list of subagents",
        keys: ["s"],
      },
      { ...FETCH_QUOTA, keys: [] },
      {
        name: "quota-window",
        label: "Pick the quota window that the mode line shows",
        keys: [],
      },
      {
        name: "open-link",
        label:
          "Open a link or a file of the summary or the conversation, or the working directory",
        keys: ["o"],
      },
    ],
  },
  BRANCH_MOVES,
  {
    title: "The agent",
    context: "list",
    commands: [
      {
        name: "model",
        label: "Switch the agent's model and effort",
        keys: ["m"],
      },
      {
        name: "refresh-summary",
        label: "Refresh the summary, also without new activity",
        keys: ["g"],
      },
      STOP,
      STEER_QUEUED,
      {
        name: "edit-block",
        label:
          "Edit the selected prompt or reply, or open it read-only to copy from it",
        keys: ["e"],
      },
      {
        name: "rewind",
        label: "Rewind the agent to the selected prompt",
        keys: ["r"],
      },
      {
        name: "reset-branch",
        label:
          "Reset the branch to the selected block's turn: a rewind that drops the turns after it",
        keys: ["x"],
      },
      RESUME,
      FORK,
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
        label: "The branch menu, for the selected block: new branch, rename",
        keys: ["C-c g b"],
      },
      {
        name: "merge-menu",
        label:
          "The merge menu: a branch into this one, or this one into another",
        keys: ["C-c g m"],
      },
      {
        name: "side-menu",
        label:
          "The side chat menu, for the selected block: ask, keep as a branch, drop",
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
        label: "Merge, as the merge box shows it",
        keys: ["C-c C-c"],
      },
      {
        name: "cancel-merge",
        label: "Close the merge box without a merge",
        keys: ["C-c C-k"],
      },
      {
        name: "next-merge-way",
        label: "The next way to merge: a message, picked blocks, all turns",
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
        label: "Send the prompt",
        keys: ["RET", "C-RET", "s-RET", "C-c C-c"],
      },
      STEER,
      STOP,
      NEW_CONVERSATION,
      {
        name: "generate-recommended-reply",
        label: "Insert a recommended reply at the cursor",
        keys: ["C-c C-r"],
      },
      MARK_UNREAD,
      {
        name: "mark-unread-stay",
        label: "Mark the agent unread and stay on this page",
        keys: [],
      },
      SEARCH_PROMPTS,
      INSERT_CONVERSATION,
      ...SENT_PROMPTS,
      ...STAGING,
      TAKE_OUT,
      STEER_QUEUED,
      ...IMMEDIATE_SEND,
      FORK,
      ...BLOCK_MOVES,
      ...PROMPT_MOVES,
      ...MARGIN_NOTES,
      {
        name: "scroll-down",
        label: "Scroll the conversation one screen down",
        keys: ["PgDn"],
      },
      {
        name: "scroll-up",
        label: "Scroll the conversation one screen up",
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
        label:
          "Save the edit: the agent goes on in a copy of its conversation with the new text",
        keys: ["C-c C-c"],
      },
      {
        name: "cancel-edit",
        label: "Close the block editor and keep the conversation as it is",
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
      { name: "next-row", label: "Next entry", keys: ["n", "C-n", "↓"] },
      {
        name: "previous-row",
        label: "Previous entry",
        keys: ["p", "C-p", "↑"],
      },
      { name: "next-group", label: "Next group header", keys: ["M-n", "C-↓"] },
      {
        name: "previous-group",
        label: "Previous group header",
        keys: ["M-p", "C-↑"],
      },
      { name: "group-header", label: "This entry's group header", keys: ["u"] },
      { name: "first-row", label: "First loaded entry", keys: ["M-<", "Home"] },
      { name: "last-row", label: "Last loaded entry", keys: ["M->", "End"] },
      { name: "page-down", label: "One screen down", keys: ["C-v", "PgDn"] },
      { name: "page-up", label: "One screen up", keys: ["M-v", "PgUp"] },
      {
        name: "recenter",
        label: "Scroll the entry to the center, top, or bottom, in turn",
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
        label: "Fold or unfold the group",
        keys: ["TAB"],
      },
      {
        name: "toggle-fold-all",
        label: "Fold all groups, or unfold all when all are folded",
        keys: ["S-TAB"],
      },
      {
        name: "fold",
        label: "Fold the group, or go to its header",
        keys: ["←"],
      },
      { name: "unfold", label: "Unfold the group", keys: ["→"] },
      { name: "refresh", label: "Refresh the agent's summary", keys: ["r"] },
      {
        name: "resume",
        label: "Resume the agent, or on a workspace header all of its agents",
        keys: ["R"],
      },
      { name: "copy-resume", label: "Copy the resume command", keys: ["w r"] },
      { name: "copy-session", label: "Copy the session ID", keys: ["w s"] },
      {
        name: "show-log",
        label: "Show the end of the runner's log",
        keys: [],
      },
      {
        name: "copy-folder",
        label: "Copy the working directory",
        keys: ["w d"],
      },
      {
        name: "conversation",
        label: "Open the conversation, read-only",
        keys: ["v", "RET"],
      },
      CONVERSATION_OTHER_WINDOW,
      DISPLAY_OTHER_WINDOW,
      {
        name: "open-link",
        label: "Open the summary's link or file, or the working directory",
        keys: ["o"],
      },
      { name: "forget", label: "Forget the entry", keys: ["k y"] },
    ],
  },
  {
    title: "The page",
    context: "list",
    commands: [
      { name: "reload", label: "Load the list again", keys: ["g"] },
      { name: "group-by", label: "Group by", keys: ["t g"] },
      { name: "search", label: "Go to the search field", keys: ["/", "C-s"] },
      { name: "overview", label: "Back to the overview", keys: ["q"] },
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
      { name: "next-row", label: "Next row", keys: ["n", "C-n", "↓"] },
      { name: "previous-row", label: "Previous row", keys: ["p", "C-p", "↑"] },
      { name: "first-row", label: "First row", keys: ["M-<", "Home"] },
      { name: "last-row", label: "Last row", keys: ["M->", "End"] },
      { name: "page-down", label: "One screen down", keys: ["C-v", "PgDn"] },
      { name: "page-up", label: "One screen up", keys: ["M-v", "PgUp"] },
      {
        name: "recenter",
        label: "Scroll the row to the center, top, or bottom, in turn",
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
        label: "Open or close the stat's chart",
        keys: ["TAB"],
      },
      {
        name: "toggle-fold-all",
        label: "Close all charts, or open all when all are closed",
        keys: ["S-TAB"],
      },
      { name: "fold", label: "Close the stat's chart", keys: ["←"] },
      { name: "unfold", label: "Open the stat's chart", keys: ["→"] },
      {
        name: "conversation",
        label: "Open the agent's conversation, or the stat's chart",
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
      { name: "reload", label: "Read the transcripts again", keys: ["g"] },
      { name: "range", label: "Pick the time range", keys: ["t r"] },
      { name: "add-filter", label: "Add a filter", keys: ["f"] },
      {
        name: "clear-filters",
        label: "Clear the filters, keeping the range and sub-agents",
        keys: ["F"],
      },
      { name: "reset-filters", label: "Reset the filters", keys: [] },
      {
        name: "count-sub-agents",
        label: "Count the turns of sub-agents, or leave them out",
        keys: ["t s"],
      },
      {
        name: "fetch-prices",
        label: "Get the public price list anew",
        keys: [],
      },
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
 * The quota page's bindings. See BRIEF.org, "Keyboard". The selected item is
 * a window's row of the Ledger. The windows on the time axis under it move
 * with their own keys.
 */
export const QUOTA = [
  {
    title: "Moving",
    context: "list",
    commands: [
      { name: "next-row", label: "Next row", keys: ["n", "C-n", "↓"] },
      { name: "previous-row", label: "Previous row", keys: ["p", "C-p", "↑"] },
      { name: "first-row", label: "First row", keys: ["M-<", "Home"] },
      { name: "last-row", label: "Last row", keys: ["M->", "End"] },
      // The Ledger has few rows, and the windows and charts under it none,
      // so these scroll the page and leave the selection.
      {
        name: "page-down",
        label: "Scroll the page one screen down",
        keys: ["C-v", "PgDn"],
      },
      {
        name: "page-up",
        label: "Scroll the page one screen up",
        keys: ["M-v", "PgUp"],
      },
      {
        name: "scroll-line-down",
        label: "Scroll the page a few lines down",
        keys: ["S-↓"],
      },
      {
        name: "scroll-line-up",
        label: "Scroll the page a few lines up",
        keys: ["S-↑"],
      },
      {
        name: "recenter",
        label: "Scroll the row to the center, top, or bottom, in turn",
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
        label: "Show or hide the accounts behind the window",
        keys: ["TAB"],
      },
      {
        name: "toggle-fold-all",
        label: "Hide all accounts, or show all when all are hidden",
        keys: ["S-TAB"],
      },
      {
        name: "fold",
        label: "Hide the accounts behind the window",
        keys: ["←"],
      },
      {
        name: "unfold",
        label: "Show the accounts behind the window",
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
        label: "Show the weekly windows, or the 5-hour ones",
        keys: ["v"],
      },
      { name: "windows-earlier", label: "Show an earlier span", keys: ["["] },
      { name: "windows-later", label: "Show a later span", keys: ["]"] },
      { name: "windows-now", label: "Show the span around now", keys: ["."] },
    ],
  },
  {
    title: "The page",
    context: "list",
    commands: [
      { ...FETCH_QUOTA, keys: ["g"] },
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
      { name: "next-row", label: "Next line", keys: ["n", "C-n", "↓"] },
      { name: "previous-row", label: "Previous line", keys: ["p", "C-p", "↑"] },
      { name: "next-group", label: "Next session", keys: ["M-n", "C-↓"] },
      {
        name: "previous-group",
        label: "Previous session",
        keys: ["M-p", "C-↑"],
      },
      { name: "group-header", label: "This line's session", keys: ["u"] },
      { name: "first-row", label: "First line", keys: ["M-<", "Home"] },
      { name: "last-row", label: "Last line", keys: ["M->", "End"] },
      // As on the quota page, these scroll the page and leave the selection.
      {
        name: "page-down",
        label: "Scroll the page one screen down",
        keys: ["C-v", "PgDn"],
      },
      {
        name: "page-up",
        label: "Scroll the page one screen up",
        keys: ["M-v", "PgUp"],
      },
      {
        name: "recenter",
        label: "Scroll the line to the center, top, or bottom, in turn",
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
        label: "Fold or unfold the session",
        keys: ["TAB"],
      },
      {
        name: "toggle-fold-all",
        label: "Fold all sessions, or unfold all when all are folded",
        keys: ["S-TAB"],
      },
      {
        name: "conversation",
        label:
          "Open the session at the match, show all of a session's matches or fewer, or copy an outside session's resume command",
        keys: ["v", "RET"],
      },
      CONVERSATION_OTHER_WINDOW,
      DISPLAY_OTHER_WINDOW,
      {
        name: "open-link",
        label: "Open the session file or the match in the other window",
        keys: ["o"],
      },
      { name: "copy-file", label: "Copy the session file path", keys: ["w f"] },
      {
        name: "copy-file-line",
        label: "Copy the session file path with its line number",
        keys: ["w l"],
      },
      {
        name: "copy-match",
        label: "Copy the ama: link to the match",
        keys: ["w m"],
      },
      {
        name: "copy-agent",
        label: "Copy the ama: link to the agent",
        keys: ["w a"],
      },
      { name: "copy-resume", label: "Copy the resume command", keys: ["w r"] },
    ],
  },
  {
    title: "The search",
    context: "list",
    commands: [
      { name: "reload", label: "Run the search again", keys: ["g"] },
      { name: "search", label: "Go to the query", keys: ["/", "C-s"] },
      {
        name: "toggle-regex",
        label: "Match the query literally, or as a regex",
        keys: ["t r"],
      },
      {
        name: "toggle-word",
        label: "Match whole words only, or any part",
        keys: ["t w"],
      },
      {
        name: "cycle-case",
        label: "Case: ignore, smart, or sensitive, in turn",
        keys: ["t c"],
      },
      {
        name: "cycle-state",
        label: "State: all, open, closed, or outside, in turn",
        keys: ["t s"],
      },
    ],
  },
  {
    title: "The search, also in the query field",
    context: "everywhere",
    commands: [
      // As new-conversation starts an agent over on the other pages.
      {
        name: "reset-search",
        label:
          "Start over: an empty query, the default switches, and no answers",
        keys: ["s-k"],
      },
    ],
  },
  {
    title: "The page",
    context: "list",
    commands: [
      { name: "overview", label: "Back to the overview", keys: ["q"] },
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
 * The notes page's bindings (notes.ts). See BRIEF.org, "Notes". The
 * selected item is a group's heading or a note. While a note is selected,
 * the cursor is in its text, and the note's keys come first.
 */
export const NOTES = [
  NOTE,
  {
    title:
      "The cursor in a note's text and in the groups' headings (also the arrows, Home, and End)",
    context: "list",
    commands: EDITING.commands.filter((c) => POINT.includes(c.name)),
  },
  NOTE_EDITOR,
  {
    title: "Moving",
    context: "list",
    commands: [
      { name: "next-row", label: "Next note or group heading", keys: ["n"] },
      {
        name: "previous-row",
        label: "Previous note or group heading",
        keys: ["p"],
      },
      { name: "next-group", label: "Next group", keys: ["M-n"] },
      { name: "previous-group", label: "Previous group", keys: ["M-p"] },
      {
        name: "backward-block",
        label:
          "The start of the note or heading at the cursor, or from there of the one before",
        keys: ["C-c C-p"],
      },
      {
        name: "forward-block",
        label: "The start of the next note or heading",
        keys: ["C-c C-n"],
      },
      {
        name: "jump",
        label: "Jump to a group or a note of the list",
        keys: ["M-j"],
      },
      { name: "first-row", label: "First note", keys: ["M-<"] },
      {
        name: "last-row",
        label: "The end of the last note's text",
        keys: ["M->"],
      },
      { name: "page-down", label: "One screen down", keys: ["C-v", "PgDn"] },
      { name: "page-up", label: "One screen up", keys: ["M-v", "PgUp"] },
      {
        name: "recenter",
        label: "Scroll the note to the center, top, or bottom, in turn",
        keys: ["C-l"],
      },
    ],
  },
  {
    title: "Groups",
    context: "list",
    commands: [
      {
        name: "toggle-fold",
        label: "On a group's heading: fold or unfold the group",
        keys: ["TAB"],
      },
      {
        name: "toggle-fold-all",
        label: "Fold all groups, or unfold all when all are folded",
        keys: ["S-TAB"],
      },
      {
        name: "fold",
        label:
          "On a group's heading: fold the group. Elsewhere it moves the cursor",
        keys: ["←"],
      },
      {
        name: "unfold",
        label:
          "On a folded group's heading: unfold the group. Elsewhere it moves the cursor",
        keys: ["→"],
      },
      {
        name: "delete-section",
        label:
          "On a section's heading: delete the notes that the section lists, after a question",
        keys: ["k", "C-c C-d"],
      },
      {
        name: "rename-section",
        label:
          "On the heading of a section that you named: rename the section, after its new name",
        keys: ["RET", "e"],
      },
    ],
  },
  {
    title: "The notes",
    context: "list",
    commands: [
      {
        name: "add-note",
        label:
          "Add a note to the section of the note or the group at the cursor, after its title",
        keys: ["a"],
      },
      {
        name: "add-section",
        label: "Add a section, after its name and its first note's title",
        keys: ["A"],
      },
      {
        name: "search",
        label: "Filter the notes by their text",
        keys: ["/"],
      },
      {
        name: "show-state",
        label: "Show active, done, or all notes",
        keys: ["t d"],
      },
      {
        name: "filter-label",
        label:
          "Filter by label, as on the overview: RET shows only the notes with it, M-RET hides them",
        keys: ["t l"],
      },
      {
        name: "group-by",
        label: "Group by section, label, day, status, or not at all",
        keys: ["t g"],
      },
      {
        name: "sort-by",
        label: "Sort by place, last change, newest, or title",
        keys: ["t s"],
      },
    ],
  },
  {
    title: "The page",
    context: "list",
    commands: [
      { name: "overview", label: "Back to the overview", keys: ["q"] },
      HELP,
    ],
  },
  AVY,
  {
    title: "Scrolling, also in text fields",
    context: "everywhere",
    commands: [
      {
        name: "scroll-line-down",
        label: "Scroll the notes a few lines down",
        keys: ["S-↓"],
      },
      {
        name: "scroll-line-up",
        label: "Scroll the notes a few lines up",
        keys: ["S-↑"],
      },
    ],
  },
  GLOBAL_LISTS,
  EVERYWHERE,
  WINDOWS,
  WRITING,
  MULTIPLE_CURSORS,
  LINES,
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
        label: "Next component or log line",
        keys: ["n", "C-n", "↓"],
      },
      {
        name: "previous-row",
        label: "Previous component or log line",
        keys: ["p", "C-p", "↑"],
      },
      {
        name: "scroll-left",
        label: "Scroll the focused log left",
        keys: ["←", "C-b"],
      },
      {
        name: "scroll-right",
        label: "Scroll the focused log right",
        keys: ["→", "C-f"],
      },
      {
        name: "first-row",
        label: "First component or top of focused log",
        keys: ["M-<", "Home"],
      },
      {
        name: "last-row",
        label: "Last component or bottom of focused log",
        keys: ["M->", "End"],
      },
      {
        name: "page-down",
        label: "One screen down",
        keys: ["C-v", "PgDn"],
      },
      {
        name: "page-up",
        label: "One screen up",
        keys: ["M-v", "PgUp"],
      },
      {
        name: "recenter",
        label:
          "Scroll the selected component or log line to center, top, or bottom",
        keys: ["C-l"],
      },
    ],
  },
  {
    title: "Components and logs",
    context: "list",
    commands: [
      {
        name: "open-log",
        label: "Open the selected component's log in the inline pane",
        keys: ["RET"],
      },
      {
        name: "open-log-other-window",
        label: "Open the selected component's log in the other window",
        keys: ["o"],
      },
      {
        name: "toggle-follow",
        label: "Toggle live Follow in the active log",
        keys: ["f"],
      },
      {
        name: "toggle-wrap",
        label: "Toggle line wrap in the active log",
        keys: ["t w", "W"],
      },
      {
        name: "cycle-source",
        label: "Switch log source (runner/unit/merged or ring/journal)",
        keys: ["s"],
      },
      {
        name: "cycle-level",
        label: "Cycle level filter in the active log (All, Warn+, Error)",
        keys: ["l"],
      },
      {
        name: "load-earlier",
        label: "Load earlier log lines in the active log",
        keys: ["["],
      },
      {
        name: "open-in-editor",
        label: "Open the active log in $EDITOR",
        keys: ["C-c '"],
      },
      {
        name: "copy-log-link",
        label: "Copy the Markdown ama:log: link for the active component",
        keys: ["w I"],
      },
      {
        name: "copy-log-text",
        label: "Copy the selected log lines, or all visible lines",
        keys: ["w w"],
      },
      {
        name: "toggle-line-selection",
        label: "Toggle log line region selection at the cursor line",
        keys: ["C-SPC", "C-@"],
      },
      {
        name: "select-all-log-lines",
        label: "Select all visible log lines (also C-x h)",
        keys: [],
      },
      {
        name: "restart-component",
        label: "Restart the selected component (with confirmation)",
        keys: ["R"],
      },
    ],
  },
  {
    title: "The page",
    context: "list",
    commands: [
      { name: "reload", label: "Refresh status now", keys: ["g"] },
      { name: "search", label: "Filter components", keys: ["/", "C-s"] },
      {
        name: "toggle-closed-runners",
        label: "Show all closed runners, or only recent and failed ones",
        keys: ["t c"],
      },
      {
        name: "ack-issues",
        label: "Acknowledge transient health issues",
        keys: ["a"],
      },
      {
        name: "close-log",
        label: "Close the inline log pane, or go back to the overview",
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
      { name: "next-row", label: "Next log line", keys: ["↓", "C-n", "n"] },
      {
        name: "previous-row",
        label: "Previous log line",
        keys: ["↑", "C-p", "p"],
      },
      { name: "scroll-left", label: "Scroll log left", keys: ["←", "C-b"] },
      { name: "scroll-right", label: "Scroll log right", keys: ["→", "C-f"] },
      {
        name: "page-down",
        label: "Scroll log one screen down",
        keys: ["C-v", "PgDn"],
      },
      {
        name: "page-up",
        label: "Scroll log one screen up",
        keys: ["M-v", "PgUp"],
      },
      { name: "first-line", label: "Top of loaded log", keys: ["M-<", "Home"] },
      {
        name: "last-line",
        label: "Bottom of loaded log",
        keys: ["M->", "End"],
      },
      {
        name: "recenter",
        label: "Scroll the selected log line to center, top, or bottom",
        keys: ["C-l"],
      },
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
      { name: "search", label: "Filter log lines", keys: ["/", "C-s"] },
      { name: "toggle-follow", label: "Toggle live Follow", keys: ["f"] },
      { name: "toggle-wrap", label: "Toggle line wrap", keys: ["t w", "W"] },
      {
        name: "cycle-source",
        label: "Switch log source (runner/unit/merged or ring/journal)",
        keys: ["s"],
      },
      {
        name: "cycle-level",
        label: "Cycle level filter (All, Warn+, Error)",
        keys: ["l"],
      },
      {
        name: "open-in-editor",
        label: "Open the log in $EDITOR",
        keys: ["C-c '"],
      },
      {
        name: "copy-log-link",
        label: "Copy the Markdown ama:log: link",
        keys: ["w I"],
      },
      {
        name: "copy-log-text",
        label: "Copy the selected log lines, or all visible lines",
        keys: ["w w"],
      },
      {
        name: "toggle-line-selection",
        label: "Toggle log line region selection at the cursor line",
        keys: ["C-SPC", "C-@"],
      },
      {
        name: "select-all-log-lines",
        label: "Select all visible log lines (also C-x h)",
        keys: [],
      },
      {
        name: "open-status",
        label: "Open the Status page in the other window",
        keys: ["o"],
      },
      {
        name: "back-to-status",
        label: "Back to the Status page",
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
        label: "Next row: the conversation follows",
        keys: ["n", "C-n", "↓"],
      },
      {
        name: "previous-row",
        label: "Previous row: the conversation follows",
        keys: ["p", "C-p", "↑"],
      },
      {
        name: "next-branch",
        label: "The next branch's newest row",
        keys: ["M-n"],
      },
      {
        name: "previous-branch",
        label: "The previous branch's newest row",
        keys: ["M-p"],
      },
      {
        name: "branch-point",
        label: "The branch point of the row's branch, in its parent",
        keys: ["^"],
      },
      { name: "first-row", label: "First row", keys: ["M-<", "Home"] },
      { name: "last-row", label: "Last row", keys: ["M->", "End"] },
      { name: "page-down", label: "One screen down", keys: ["C-v", "PgDn"] },
      { name: "page-up", label: "One screen up", keys: ["M-v", "PgUp"] },
      {
        name: "recenter",
        label: "Scroll the row to the center, top, or bottom, in turn",
        keys: ["C-l"],
      },
    ],
  },
  {
    title: "The row",
    context: "list",
    commands: [
      {
        name: "visit",
        label:
          "Go there: the row's branch becomes the current one, and the cursor moves to its conversation",
        keys: ["RET"],
      },
      {
        name: "show-row",
        label: "Show the row's block in the conversation, and stay in the log",
        keys: ["SPC"],
      },
      {
        name: "toggle-fold",
        label: "Fold the row's branch into one row, or unfold it",
        keys: ["TAB"],
      },
      {
        name: "branch-menu",
        label: "The branch menu, for the row: new branch, rename",
        keys: ["b"],
      },
      {
        name: "reset-branch",
        label:
          "Reset the row's branch to the row's turn: a rewind that drops the turns after it",
        keys: ["x"],
      },
      {
        ...CLOSE,
        label:
          "Close the row's branch, or with C-u close and forget it, so it leaves the log",
      },
      {
        name: "merge-menu",
        label:
          "The merge menu: the row's branch into the current one, or the current one into another",
        keys: ["m"],
      },
      {
        name: "side-menu",
        label: "The side chat menu, for the row: ask, keep as a branch, drop",
        keys: ["z"],
      },
    ],
  },
  {
    title: "The log",
    context: "list",
    commands: [
      {
        name: "level-1",
        label: "Show only where branches start, part, meet, and end",
        keys: ["1"],
      },
      { name: "level-2", label: "Show every turn", keys: ["2"] },
      {
        name: "level-3",
        label: "Show every turn with its replies",
        keys: ["3"],
      },
      {
        name: "quit",
        label:
          "Back: the log's window goes, and the conversation shows what it showed before the log",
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
        label: "New branch after the block",
        keys: ["c"],
      },
      { name: "branch-rename", label: "Rename the branch", keys: ["m"] },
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
        label: "The branch into the current one, as a message that it drafts",
        keys: ["m"],
      },
      {
        name: "merge-blocks",
        label: "The branch into the current one, as picked blocks",
        keys: ["p"],
      },
      {
        name: "merge-turns",
        label: "The branch into the current one, as all its turns",
        keys: ["t"],
      },
      {
        name: "merge-into-other",
        label: "The current branch into another one",
        keys: ["i"],
      },
      {
        name: "merge-close-source",
        label: "Switch: close the merged branch afterwards",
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
        label: "Ask a side question at the block",
        keys: ["z"],
      },
      {
        name: "side-keep",
        label: "Keep the side chat as a branch",
        keys: ["b"],
      },
      { name: "side-drop", label: "Drop the side chat", keys: ["k"] },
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
      { name: "next-entry", label: "Next entry", keys: ["↓", "C-n", "M-n"] },
      {
        name: "previous-entry",
        label: "Previous entry",
        keys: ["↑", "C-p", "M-p"],
      },
      { name: "next-page", label: "One page down", keys: ["PgDn"] },
      { name: "previous-page", label: "One page up", keys: ["PgUp"] },
      {
        name: "next-section",
        label: "In a list with sections: first entry of the next section",
        keys: ["→"],
      },
      {
        name: "previous-section",
        label: "In a list with sections: first entry of the previous section",
        keys: ["←"],
      },
      { name: "first-entry", label: "First entry", keys: ["M-<"] },
      { name: "last-entry", label: "Last entry", keys: ["M->"] },
      { name: "run-entry", label: "Run the entry", keys: ["RET"] },
      {
        name: "show-actions",
        label:
          "List the entry's actions, or go back to the entries. In the prompt search: the agent's folder, or all folders",
        keys: ["TAB"],
      },
      {
        name: "mark-entry",
        label:
          "In the links and files of o and the filter by label: mark the entry, or take its mark off",
        keys: ["C-SPC"],
      },
      {
        name: "mark-all-entries",
        label: "Mark all the entries that the list shows",
        keys: ["C-x h"],
      },
      {
        name: "open-in-browser",
        label:
          "In the links and files of o: open the entry in the desktop's default browser",
        keys: ["C-RET"],
      },
      {
        name: "copy-entry",
        label: "In the links and files of o: copy the entry",
        keys: ["M-w"],
      },
      {
        name: "exclude-entry",
        label: "In the filter by label: hide the agents with the entry's label",
        keys: ["M-RET"],
      },
      {
        name: "close-palette",
        label: "Take the marks off, or close the palette",
        keys: ["C-g", "ESC"],
      },
      {
        name: "resume-state",
        label: "Bring back the list's typed words and entry from its last use",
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
  search: SEARCH,
  notes: NOTES,
  status: STATUS,
  "status-log": STATUS_LOG,
  log: LOG,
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
 * none, so a section that applies in text fields may bind it.
 */
export function typesText(key: string): boolean {
  const bare = key.replace(/^S-/, "");
  return (
    bare === "SPC" ||
    ([...bare].length === 1 && !Object.values(NAMED).includes(bare))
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
