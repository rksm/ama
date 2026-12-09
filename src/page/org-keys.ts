// The org keys of an edit of org source (ORG-NOTES.org, D46 and "Keys"):
// each key runs one pure edit of src/shared/org-edit.ts on the edit's text
// field, at its cursor, as one splice that one undo takes back. The keys
// with a prompt ask in the palette, and the subtree's cut, copy, and paste
// go through the page's kill ring. The notes page's edit and a card's edit
// run them.

import {
  headingLevel,
  type Org,
  parseOrg,
  type TodoWords,
} from "../shared/org.ts";
import {
  DATE_FORMS,
  type OrgDate,
  orgStamp,
  readDate,
} from "../shared/org-date.ts";
import {
  changeLevel,
  changeSubtreeLevel,
  cutSubtreeAt,
  cycleTodo,
  firstOpenWord,
  insertTimestamp,
  lineStart,
  moveSubtree,
  newHeading,
  newHeadingAfter,
  OrgEditError,
  type OutlineEdit,
  PRIORITIES,
  pasteSubtree,
  setPlanning,
  setPriority,
  shiftPriority,
  toggleHeading,
} from "../shared/org-edit.ts";
import { currentKill, PASS, saveKill } from "./keyboard.ts";
import { hasPrefixArg, type OUTLINE, type PrefixArg } from "./keys.ts";
import { openPalette } from "./palette.ts";

/** The org keys of an edit that change its text at once (D46, "Keys"), by their commands' names (keys.ts, OUTLINE). */
const OUTLINE_EDITS = {
  "promote-heading": (org, at, top) => changeLevel(org, at, -1, top),
  "demote-heading": (org, at, top) => changeLevel(org, at, 1, top),
  "move-subtree-up": (org, at) => moveSubtree(org, at, -1),
  "move-subtree-down": (org, at) => moveSubtree(org, at, 1),
  "insert-heading": (org, at, top) => newHeading(org, at, top),
  "promote-subtree": (org, at, top) => changeSubtreeLevel(org, at, -1, top),
  "demote-subtree": (org, at, top) => changeSubtreeLevel(org, at, 1, top),
  "insert-heading-after": (org, at, top) => newHeadingAfter(org, at, top),
  "insert-todo-heading": (org, at, top) =>
    newHeading(org, at, top, firstOpenWord(org)),
  "insert-todo-heading-after": (org, at, top) =>
    newHeadingAfter(org, at, top, firstOpenWord(org)),
  "toggle-heading": (org, at, top) => toggleHeading(org, at, top),
  "next-todo-word": (org, at) => cycleTodo(org, at, 1, new Date()),
  "previous-todo-word": (org, at) => cycleTodo(org, at, -1, new Date()),
  "priority-up": (org, at) => shiftPriority(org, at, 1),
  "priority-down": (org, at) => shiftPriority(org, at, -1),
} satisfies Record<
  string,
  (org: Org, at: number, top: number) => OutlineEdit | null
>;

/** The keys that keep their meaning off a heading's line: the shift keys. */
export const HEADING_LINE_KEYS: ReadonlySet<string> = new Set([
  "next-todo-word",
  "previous-todo-word",
  "priority-up",
  "priority-down",
]);

export type OutlineCommand = (typeof OUTLINE)[number]["name"];

/** Where an org key runs: the file's TODO words, the least level of a heading, the prefix argument, and the echo. */
export interface OutlinePlace {
  todo: TodoWords;
  /** In a card's edit, the note's level plus one, so its headings stay its children. */
  top?: number;
  arg?: PrefixArg;
  say: (message: string) => void;
}

/**
 * Runs an org key on an edit's text field, at its cursor. The splice goes
 * in by insertText, which keeps the undo history and sends the input event
 * that the copy redraws on. The keys with a prompt, C-c , and the dates,
 * ask in the palette and change the text after the pick, and the subtree's
 * cut, copy, and paste go through the page's kill ring. Returns PASS where
 * a key keeps its meaning, as S-← off a heading's line.
 */
export function runOutline(
  box: HTMLTextAreaElement,
  command: OutlineCommand,
  { todo, top = 1, arg, say }: OutlinePlace,
): typeof PASS | undefined {
  /** The cursor: the end of a selection that moves, as keyboard.ts's pointOf. */
  const point = (): number =>
    box.selectionDirection === "backward"
      ? box.selectionStart
      : box.selectionEnd;
  /** Applies the edit that `make` returns for the text and the cursor as they are now, and says why when there is none. */
  const edit = (make: (org: Org, at: number) => OutlineEdit | null): void => {
    if (!box.isConnected || box.readOnly) return;
    let done: OutlineEdit | null;
    try {
      done = make(parseOrg(box.value, todo), point());
    } catch (err) {
      if (!(err instanceof OrgEditError)) throw err;
      say(err.message);
      return;
    }
    if (!done) {
      say("The cursor is on no heading's line");
      return;
    }
    box.focus();
    box.setSelectionRange(done.from, done.to);
    document.execCommand("insertText", false, done.text);
    box.setSelectionRange(done.cursor, done.cursor);
  };
  /** Whether the cursor stands above the first heading, where the keys of a heading's part have none. */
  const aboveHeadings = (): boolean => {
    const first = parseOrg(box.value, todo).headings[0];
    if (first && point() >= first.start) return false;
    say("The cursor is above the first heading");
    return true;
  };
  if (command in OUTLINE_EDITS) {
    const make = OUTLINE_EDITS[command as keyof typeof OUTLINE_EDITS];
    // With selected text, the shift keys go on selecting, as org's
    // shift-select does.
    const { value, selectionStart, selectionEnd } = box;
    if (
      HEADING_LINE_KEYS.has(command) &&
      (selectionStart !== selectionEnd ||
        headingLevel(value, lineStart(value, selectionStart)) === 0)
    )
      return PASS;
    edit((org, at) => make(org, at, top));
    return undefined;
  }
  switch (command) {
    case "set-priority":
      if (aboveHeadings()) return undefined;
      openPalette(
        [...PRIORITIES, null].map((priority) => ({
          label: priority ?? "None",
          run: () => edit((org, at) => setPriority(org, at, priority)),
        })),
        "The heading's priority",
      );
      return undefined;
    case "schedule":
    case "deadline": {
      const kind = command === "schedule" ? "SCHEDULED" : "DEADLINE";
      if (aboveHeadings()) return undefined;
      if (hasPrefixArg(arg))
        edit((org, at) => setPlanning(org, at, kind, null));
      else
        askDate(`${kind}: the date`, kind, true, say, (date) =>
          edit((org, at) => setPlanning(org, at, kind, date)),
        );
      return undefined;
    }
    case "timestamp":
    case "timestamp-inactive": {
      const active = command === "timestamp";
      askDate("The timestamp's date", null, active, say, (date) =>
        edit((org, at) => insertTimestamp(org, at, date, active)),
      );
      return undefined;
    }
    case "cut-subtree":
    case "copy-subtree": {
      if (aboveHeadings()) return undefined;
      const org = parseOrg(box.value, todo);
      const range = cutSubtreeAt(org, point());
      if (!range) return undefined;
      saveKill(org.text.slice(range.from, range.to));
      if (command === "cut-subtree") edit(() => range);
      else say("Copied the subtree");
      return undefined;
    }
    case "paste-subtree":
      void currentKill().then((kill) => {
        // Another place may have taken the keys while the clipboard was read.
        if (document.activeElement !== box) return;
        if (kill === undefined) say("The kill ring is empty");
        else edit((org, at) => pasteSubtree(org, at, kill, top));
      });
      return undefined;
  }
}

/**
 * Asks for a date in the palette, in org's forms (org-date.ts), and runs
 * `use` on the picked one. The entry shows the date that the typed text
 * names, so a typo shows before it counts.
 */
function askDate(
  placeholder: string,
  kind: string | null,
  active: boolean,
  say: (message: string) => void,
  use: (date: OrgDate) => void,
): void {
  openPalette([], `${placeholder}: ${DATE_FORMS}`, {
    forTyped: (typed) => {
      const date = readDate(typed, new Date());
      if (!date)
        return {
          label: `No date: ${typed}`,
          detail: DATE_FORMS,
          run: () => say(`org reads no date in ${JSON.stringify(typed)}`),
        };
      const stamp = orgStamp(date, active);
      return {
        label: kind ? `${kind}: ${stamp}` : stamp,
        run: () => use(date),
      };
    },
  });
}
