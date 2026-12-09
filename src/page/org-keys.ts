// The org keys of org source (ORG-NOTES.org, D46 and "Keys"): each key
// runs one pure edit of src/shared/org-edit.ts on a text at its cursor. The
// keys with a prompt ask in the palette, and the subtree's cut, copy, and
// paste go through the page's kill ring. Where the edit lands is the
// target's: an edit's text field takes it as one splice that one undo takes
// back (fieldTarget), and the notes page's rendered document writes its file
// (notes.ts). The notes page's edit, a card's edit, and the document run
// them.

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
  /** The keys that act only on a heading's line, and else return PASS. */
  lineKeys?: ReadonlySet<string>;
  /**
   * Whether the paste goes before the heading whose line holds the cursor:
   * in the rendered document, whose cursor cannot stand before the stars,
   * where org's paste wants it.
   */
  pasteOnLine?: boolean;
}

/** The text as it shows when a key runs, the cursor's place in it, and whether text is selected. */
export interface OutlineHere {
  text: string;
  at: number;
  selected: boolean;
  /**
   * Whether a change of the target was still on its way: then the text and
   * the cursor are not yet the key's, and the key runs where that change
   * leaves them, also off a heading's line.
   */
  pending?: boolean;
}

/** The text that an org key changes, and how a change lands in it. */
export interface OutlineTarget<H extends OutlineHere = OutlineHere> {
  /** The text and the cursor as they show now, or null while the cursor is elsewhere. */
  now(): H | null;
  /**
   * Runs `change` on the text and the cursor, and applies the edit that it
   * answers, if any. `here` is where the key found them, before a prompt.
   * A target that writes later runs each change only after the one before
   * it landed, on the text that it wrote.
   */
  run(change: (text: string, at: number) => OutlineEdit | null, here: H): void;
  /** Whether the target still has the keys, after a wait such as the clipboard's. */
  has(): boolean;
}

/**
 * An edit's text field as a target. The splice goes in by insertText,
 * which keeps the undo history and sends the input event that the copy
 * redraws on.
 */
export function fieldTarget(box: HTMLTextAreaElement): OutlineTarget {
  // The field keeps its cursor through a prompt, so a change reads it when
  // it runs.
  /** The cursor: the end of a selection that moves, as keyboard.ts's pointOf. */
  const point = (): number =>
    box.selectionDirection === "backward"
      ? box.selectionStart
      : box.selectionEnd;
  return {
    now: () => ({
      text: box.value,
      at: point(),
      selected: box.selectionStart !== box.selectionEnd,
    }),
    run(change) {
      if (!box.isConnected || box.readOnly) return;
      const done = change(box.value, point());
      if (!done) return;
      box.focus();
      box.setSelectionRange(done.from, done.to);
      document.execCommand("insertText", false, done.text);
      box.setSelectionRange(done.cursor, done.cursor);
    },
    has: () => document.activeElement === box,
  };
}

/**
 * Runs an org key on `target`, at its cursor. The keys with a prompt, C-c ,
 * and the dates, ask in the palette and change the text after the pick, and
 * the subtree's cut, copy, and paste go through the page's kill ring.
 * Returns PASS where a key keeps its meaning, as S-← off a heading's line.
 */
export function runOutline<H extends OutlineHere>(
  target: OutlineTarget<H>,
  command: OutlineCommand,
  {
    todo,
    top = 1,
    arg,
    say,
    lineKeys = HEADING_LINE_KEYS,
    pasteOnLine = false,
  }: OutlinePlace,
): typeof PASS | undefined {
  const here = target.now();
  /** Applies the edit that `make` returns for the text and the cursor as they are when the target runs it, and says why when there is none. */
  const edit = (make: (org: Org, at: number) => OutlineEdit | null): void => {
    if (!here) {
      say("The cursor is not in the text");
      return;
    }
    target.run((text, at) => {
      let done: OutlineEdit | null;
      try {
        done = make(parseOrg(text, todo), at);
      } catch (err) {
        if (!(err instanceof OrgEditError)) throw err;
        say(err.message);
        return null;
      }
      if (done === null) say("The cursor is on no heading's line");
      return done;
    }, here);
  };
  /** Whether the cursor stands above the first heading, where the keys of a heading's part have none. */
  const aboveHeadings = (): boolean => {
    const first = here && parseOrg(here.text, todo).headings[0];
    if (here && first && here.at >= first.start) return false;
    say(
      here
        ? "The cursor is above the first heading"
        : "The cursor is not in the text",
    );
    return true;
  };
  if (command in OUTLINE_EDITS) {
    const make = OUTLINE_EDITS[command as keyof typeof OUTLINE_EDITS];
    // With selected text, the shift keys go on selecting, as org's
    // shift-select does.
    if (
      lineKeys.has(command) &&
      !here?.pending &&
      (!here ||
        (here.selected && HEADING_LINE_KEYS.has(command)) ||
        headingLevel(here.text, lineStart(here.text, here.at)) === 0)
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
      if (!here) {
        say("The cursor is not in the text");
        return undefined;
      }
      const active = command === "timestamp";
      askDate("The timestamp's date", null, active, say, (date) =>
        edit((org, at) => insertTimestamp(org, at, date, active)),
      );
      return undefined;
    }
    case "cut-subtree":
    case "copy-subtree": {
      if (aboveHeadings() || !here) return undefined;
      // The kill goes into the ring at once, so that a paste right after
      // finds it, also while the target writes the cut.
      const org = parseOrg(here.text, todo);
      const range = cutSubtreeAt(org, here.at);
      if (!range) return undefined;
      saveKill(org.text.slice(range.from, range.to));
      if (command === "cut-subtree") edit(cutSubtreeAt);
      else say("Copied the subtree");
      return undefined;
    }
    case "paste-subtree":
      void currentKill().then((kill) => {
        // Another place may have taken the keys while the clipboard was read.
        if (!target.has()) return;
        if (kill === undefined) say("The kill ring is empty");
        else
          edit((org, at) => {
            const start = lineStart(org.text, at);
            const onHeading = pasteOnLine && headingLevel(org.text, start) > 0;
            return pasteSubtree(org, onHeading ? start : at, kill, top);
          });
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
