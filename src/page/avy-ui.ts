// Avy on a page (BRIEF.org, "Avy"), as avy.el's avy-goto-char-timer and
// avy-goto-char-2: Robert types characters, the page labels their matches
// on screen, and a label's keys put the cursor at its match. The matches
// come from the page's texts with a cursor (CursorText in keyboard.ts): on
// the conversation page the blocks and the prompt box. keyboard.ts hands
// this module each key while it runs (avyKey), before every other binding.
//
// The marks stand in one layer over the document, so no page's own nodes
// change, and a render of the page leaves them alone.

import { type AvySettings, labels, matchesIn, symbolAt } from "./avy.ts";
import { copyLines } from "./copilot.ts";
import {
  type CursorText,
  echo,
  keyList,
  type Region,
  saveKill,
} from "./keyboard.ts";
import { typedChar } from "./keys.ts";
import { orgCopyOf } from "./org-editor.ts";
import { savedAvy } from "./start.ts";
import { timerMs } from "./timers.ts";

/**
 * "timer" reads characters until a pause or RET. "above" and "below" read
 * two, and label only the matches before or after the cursor.
 */
export type AvyCommand = "timer" | "above" | "below";

/**
 * What a pick does in place of the jump, by the key that picks it before
 * the label, as avy.el's avy-dispatch-alist. It acts on the symbol at the
 * match (symbolAt). The keys of avy.keys come first, as in avy.el.
 */
const ACTIONS = {
  x: { name: "kill-stay", label: "Kill the symbol at the match" },
  X: { name: "kill-move", label: "Kill it and go there" },
  m: { name: "mark", label: "Select it" },
  w: { name: "copy", label: "Copy it" },
  y: { name: "yank", label: "Put it in at the cursor" },
  Y: { name: "yank-line", label: "Put its line in at the cursor" },
  z: { name: "zap-to-char", label: "Kill from the cursor up to the match" },
  T: { name: "teleport", label: "Move it to the cursor" },
} as const;
type Action = (typeof ACTIONS)[keyof typeof ACTIONS]["name"];

/** A match: where it starts in its text. */
interface Match {
  text: CursorText;
  index: number;
}

interface Avy {
  command: AvyCommand;
  /** The texts whose matches count, in the page's order. */
  texts: CursorText[];
  /** The cursor when avy started, in the text that had the keys. */
  origin: Match | undefined;
  settings: AvySettings;
  /** The characters so far. */
  typed: string;
  /** Ends the reading after a pause. */
  timer: ReturnType<typeof setTimeout> | undefined;
  /** The matches with their labels, once the characters are read. */
  labelled: (Match & { label: string })[] | undefined;
  /** The label keys so far. */
  path: string;
  /** What the pick does in place of the jump. */
  action: Action | undefined;
}

/** The avy that runs, if any. */
let avy: Avy | undefined;
/** Where the cursor was before the last pick moved it, for popAvy. */
let before: Match | undefined;

const layer = document.createElement("div");
layer.id = "avy";
layer.hidden = true;
document.body.append(layer);

export const avyRuns = (): boolean => avy !== undefined;

/** Ends avy and takes its marks off the page. */
export function endAvy(): void {
  if (!avy) return;
  clearTimeout(avy.timer);
  avy = undefined;
  layer.hidden = true;
  layer.replaceChildren();
  echo("");
}

/** The matches of the typed characters that show on screen, for "above" and "below" on that side of the cursor. */
function found({ command, texts, origin, typed }: Avy): Match[] {
  const all = texts.flatMap((text) =>
    matchesIn(text.value, typed, text.visible())
      .filter((index) => text.boxAt(index))
      .map((index) => ({ text, index })),
  );
  if (command === "timer" || !origin) return all;
  const at = texts.indexOf(origin.text);
  const before = (match: Match) => {
    const order = texts.indexOf(match.text);
    return order < at || (order === at && match.index < origin.index);
  };
  return all.filter((match) => (command === "above") === before(match));
}

/** Shows the matches while Robert types, and then their labels, less the keys that he pressed. */
function draw(state: Avy): void {
  const marks =
    state.labelled ?? found(state).map((m) => ({ ...m, label: "" }));
  const nodes: HTMLElement[] = [];
  if (state.labelled && state.settings.background) {
    // The text behind the labels dims, as with avy-background.
    const veil = document.createElement("div");
    veil.className = "veil";
    const box = document
      .querySelector(".window.active")
      ?.getBoundingClientRect();
    if (box)
      Object.assign(veil.style, {
        left: `${box.left}px`,
        top: `${box.top}px`,
        width: `${box.width}px`,
        height: `${box.height}px`,
      });
    nodes.push(veil);
  }
  for (const { text, index, label } of marks) {
    const box = label.startsWith(state.path) ? text.boxAt(index) : null;
    if (!box) continue;
    const mark = document.createElement("span");
    mark.className = label ? "label" : "match";
    mark.textContent = label.slice(state.path.length);
    Object.assign(mark.style, {
      left: `${box.left}px`,
      top: `${box.top}px`,
      height: `${box.height}px`,
      lineHeight: `${box.height}px`,
      fontSize: `${Math.round(box.height * 0.72)}px`,
    });
    if (!label) {
      // The match's box, where it stays on one line.
      const end = text.boxAt(index + state.typed.length - 1);
      const width = end?.top === box.top ? end.right - box.left : box.width;
      mark.style.width = `${width}px`;
    }
    nodes.push(mark);
  }
  layer.replaceChildren(...nodes);
  layer.hidden = false;
}

/** Puts the cursor at a match: in its text, which takes the keys if another one had them. */
function jump({ text, index }: Match): void {
  if (!text.here()) text.focus();
  const start = text.point();
  text.moveTo(index);
  text.ended(start);
}

/**
 * C-u C-SPC: goes back to where the cursor was before the last pick moved
 * it, once, only into another text than the one that has the keys: a
 * text field and the blocks (point.ts) go back in their own text by their
 * mark rings. Returns whether it went.
 */
export function popAvy(): boolean {
  const back = before;
  if (!back || back.text.here()) return false;
  before = undefined;
  jump(back);
  return true;
}

/**
 * What a pick does: the jump, or its action on the symbol at the match.
 * Returns why an action could not run.
 */
function act({ origin, action }: Avy, match: Match): string | undefined {
  const { text, index } = match;
  const part = symbolAt(text.value, index);
  const fixed = "This text cannot change";
  if (!action || action === "mark" || action === "kill-move") {
    if (action === "kill-move" && !text.edit) return fixed;
    before = origin;
    if (!action) jump(match);
    else {
      if (!text.here()) text.focus();
      if (action === "mark") text.mark(part);
      else text.edit?.kill(part, false);
    }
  } else if (action === "copy") {
    saveKill(text.value.slice(...part));
    echo(`Copied: ${text.value.slice(...part)}`);
  } else if (action === "kill-stay") {
    if (!text.edit) return fixed;
    text.edit.kill(part, true);
  } else if (action === "zap-to-char") {
    // From the cursor up to the match, in the cursor's own text.
    if (!text.edit) return fixed;
    if (origin?.text !== text) return "The match is in another text";
    const [start = 0, end = 0] = [origin.index, index].sort((a, b) => a - b);
    text.edit.kill([start, end], false);
  } else {
    // The match's text goes in at the cursor: copied, or with teleport killed there.
    const insert = origin?.text.edit?.insert;
    if (!insert) return "The cursor is in no text that can change";
    const from = action === "yank-line" ? text.lineAt(index) : part;
    const words = text.value.slice(...from);
    if (action !== "teleport") saveKill(words);
    else if (!text.edit) return fixed;
    else text.edit.kill(from, true);
    insert(words);
  }
  return undefined;
}

function pick(state: Avy, match: Match): void {
  const problem = act(state, match);
  if (problem) echo(problem);
}

/** After the characters: one match takes the cursor at once, and more get labels. */
function choose(state: Avy): void {
  clearTimeout(state.timer);
  const matches = found(state);
  const [only] = matches;
  if (!only || matches.length === 1) {
    endAvy();
    if (only) pick(state, only);
    else echo("zero candidates");
    return;
  }
  const all = labels(matches.length, state.settings.keys);
  state.labelled = matches.map((m, i) => ({ ...m, label: all[i] ?? "" }));
  // With avy.action-help, the echo area lists the action keys, less those
  // that are label keys.
  const actions = Object.entries(ACTIONS)
    .filter(([key]) => !state.settings.keys.includes(key))
    .map(([key, { label }]) => ({ key, label }));
  if (state.settings.actionHelp)
    echo(keyList("A label's keys jump there. Before them:", actions), true);
  else echo("");
  draw(state);
}

/** After each character: shows the matches, and labels them once all characters are there. */
function read(state: Avy): void {
  clearTimeout(state.timer);
  echo(`char: ${state.typed}`, true);
  if (state.command !== "timer" && state.typed.length === 2) {
    choose(state);
    return;
  }
  draw(state);
  // The first character has all the time, as in avy.el.
  if (state.command === "timer" && state.typed)
    state.timer = setTimeout(
      () => choose(state),
      timerMs("avy", state.settings.timeout * 1000),
    );
}

/**
 * Starts avy on the given texts, of which one has the keys. With `typed`,
 * it labels the matches of these characters at once, as avy-isearch does
 * with a search's string.
 */
export function startAvy(
  command: AvyCommand,
  texts: CursorText[],
  typed = "",
): void {
  endAvy();
  const current = texts.find((text) => text.here());
  avy = {
    command,
    texts,
    origin: current && { text: current, index: current.point() },
    settings: savedAvy(),
    typed,
    timer: undefined,
    labelled: undefined,
    path: "",
    action: undefined,
  };
  if (typed) choose(avy);
  else read(avy);
}

/**
 * A key while avy runs. Returns whether avy took it: a key that it does
 * not know ends it and does what it does.
 */
export function avyKey(name: string, quits: boolean): boolean {
  const state = avy;
  if (!state) return false;
  if (quits) {
    endAvy();
    echo("Quit");
    return true;
  }
  const char = typedChar(name);
  if (!state.labelled) {
    if (char !== undefined) state.typed += char;
    else if (name === "Backspace") state.typed = state.typed.slice(0, -1);
    else if (name !== "RET") {
      endAvy();
      return false;
    }
    if (name === "RET") choose(state);
    else read(state);
    return true;
  }
  if (char === undefined) {
    endAvy();
    return false;
  }
  const left = state.labelled.filter((c) =>
    c.label.startsWith(state.path + char),
  );
  const [only] = left;
  const action = ACTIONS[char as keyof typeof ACTIONS]?.name;
  if (!only && action) {
    state.action = action;
    echo(action, true);
  } else if (!only) echo(`No such candidate: ${char}`);
  else if (left.length === 1) {
    endAvy();
    pick(state, only);
  } else {
    state.path += char;
    draw(state);
  }
  return true;
}

// A click ends avy, and the marks follow the text when it scrolls or the
// window changes.
document.addEventListener("pointerdown", endAvy, true);
const follow = () => {
  if (avy) draw(avy);
};
addEventListener("scroll", follow, { capture: true, passive: true });
addEventListener("resize", follow);

/**
 * Where the characters of a text field show, for avy's marks and the
 * search's highlights. A script can measure no character inside a text
 * field, so only a field of OverType counts, as the prompt box: OverType
 * shows the text in a copy behind the transparent field (copyLines in
 * copilot.ts). A plain field has no marks. An org editor's copy finds a
 * line without a read of the others (org-editor.ts).
 */
export function measureField(
  field: HTMLInputElement | HTMLTextAreaElement,
): Pick<CursorText, "visible" | "boxAt" | "rangeOf"> {
  const preview = field
    .closest(".overtype-wrapper")
    ?.querySelector<HTMLElement>(".overtype-preview");
  if (!preview)
    return { visible: () => [], boxAt: () => null, rangeOf: () => null };
  const org = orgCopyOf(preview);
  /** Each line of the field's text: its part of the text, its element in the copy, and where it starts in that element's text. */
  let lines: { part: Region; element: Element; start: number }[] | undefined;
  const read = () => {
    // OverType builds its copy again at a key, so the lines hold only while their elements are on the page.
    if (lines?.[0]?.element.isConnected) return lines;
    const texts = field.value.split("\n");
    let from = 0;
    lines = copyLines(preview).map(({ element, start }, i) => {
      const length = texts[i]?.length ?? 0;
      const line = { part: [from, from + length] as Region, element, start };
      from += length + 1;
      return line;
    });
    return lines;
  };
  const inField = (box: DOMRect) => {
    const frame = field.getBoundingClientRect();
    return (
      box.height > 0 &&
      box.top >= frame.top - 1 &&
      box.bottom <= frame.bottom + 1
    );
  };
  /** The copy's range of a part of one line. */
  const rangeOf = ([from, to]: Region): Range | null => {
    const line = org
      ? { ...org.lineAt(from), start: 0 }
      : read().findLast(({ part }) => part[0] <= from);
    if (!line) return null;
    let start = line.start + from - line.part[0];
    let end = start + to - from;
    const range = document.createRange();
    let started = false;
    const walker = document.createTreeWalker(
      line.element,
      NodeFilter.SHOW_TEXT,
    );
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      // Copilot's suggestion and a snippet's fields are no text of the field.
      if (node.parentElement?.closest(".copilot, .snippet-layer")) continue;
      const { length } = node as Text;
      if (!started && start < length) {
        range.setStart(node, start);
        started = true;
      }
      if (started && end <= length) {
        range.setEnd(node, end);
        return range;
      }
      start -= length;
      end -= length;
    }
    return null;
  };
  return {
    visible: () => {
      const frame = field.getBoundingClientRect();
      if (org) return org.shown(frame);
      return read()
        .filter(({ element }) => {
          const box = element.getBoundingClientRect();
          return box.bottom > frame.top && box.top < frame.bottom;
        })
        .map(({ part }) => part);
    },
    boxAt: (index) => {
      const [box] = rangeOf([index, index + 1])?.getClientRects() ?? [];
      return box && inField(box) ? box : null;
    },
    rangeOf,
  };
}

/**
 * The line of the field's cursor, from its top to its bottom, and the
 * cursor's x, in the field's scrolled text (measureField), or null in a
 * plain field. The prompt box scrolls its cursor into view by it, and C-l
 * centers it.
 */
export function pointLine(
  field: HTMLTextAreaElement,
): { top: number; bottom: number; x: number } | null {
  const preview = field
    .closest(".overtype-wrapper")
    ?.querySelector<HTMLElement>(".overtype-preview");
  const point =
    field.selectionDirection === "backward"
      ? field.selectionStart
      : field.selectionEnd;
  // The character after the cursor, or at a line's end the one before.
  const { rangeOf } = measureField(field);
  const after = rangeOf([point, point + 1]);
  const char = after ?? rangeOf([point - 1, point]);
  if (!preview || !char) return null;
  const at = char.getBoundingClientRect();
  // The whole line is higher than its character.
  const lineHeight = Number.parseFloat(getComputedStyle(field).lineHeight);
  const leading = (lineHeight - at.height) / 2;
  // The copy scrolls with the field, maybe a frame later, so the place is
  // the copy's own.
  const frame = preview.getBoundingClientRect();
  const top = at.top - frame.top + preview.scrollTop - leading;
  const x = (after ? at.left : at.right) - frame.left + preview.scrollLeft;
  return { top, bottom: top + lineHeight, x };
}

/** One visual line shown inside an OverType or org-editor text field. */
export interface VisibleFieldLine {
  /** Top and bottom of the line box in the field's scroll coordinates (same as pointLine). */
  top: number;
  bottom: number;
  /** Start character offset of this visual line in `field.value`. */
  index(): number;
}

/**
 * The visual lines currently visible in an OverType or org-editor textarea,
 * ordered top to bottom in the same scroll coordinates as `pointLine`, or null
 * for a plain textarea without a preview copy.
 */
export function visibleFieldLines(
  field: HTMLTextAreaElement,
): VisibleFieldLine[] | null {
  const preview = field
    .closest(".overtype-wrapper")
    ?.querySelector<HTMLElement>(".overtype-preview");
  if (!preview) return null;
  const style = getComputedStyle(field);
  const lineHeight = Number.parseFloat(style.lineHeight) || 20;
  const padTop = Number.parseFloat(style.paddingTop) || 0;
  const padBottom = Math.max(
    padTop,
    Number.parseFloat(style.paddingBottom) || 0,
  );
  const visTop = field.scrollTop + padTop;
  const visBottom = field.scrollTop + field.clientHeight - padBottom;
  const atTop = field.scrollTop <= 0.5;
  const atBottom =
    field.scrollTop >= field.scrollHeight - field.clientHeight - 0.5;

  const previewRect = preview.getBoundingClientRect();
  const previewTop = previewRect.top;
  const previewScroll = preview.scrollTop;
  const frameTop = previewTop + (field.scrollTop - previewScroll);
  const frameBottom = frameTop + field.clientHeight;
  const frame = new DOMRect(
    previewRect.left,
    frameTop,
    previewRect.width,
    field.clientHeight,
  );

  const { rangeOf } = measureField(field);
  const org = orgCopyOf(preview);
  let parts: Region[];
  if (org) {
    parts = org.shown(frame);
  } else {
    const texts = field.value.split("\n");
    let from = 0;
    parts = [];
    for (const [i, { element }] of copyLines(preview).entries()) {
      const length = texts[i]?.length ?? 0;
      const box = element.getBoundingClientRect();
      if (box.bottom > frameTop && box.top < frameBottom)
        parts.push([from, from + length]);
      from += length + 1;
    }
  }

  const toLine = (r: DOMRect) => {
    const leading = (lineHeight - r.height) / 2;
    const top = r.top - previewTop + previewScroll - leading;
    return { top, bottom: top + lineHeight };
  };

  const all: VisibleFieldLine[] = [];
  for (const [from, to] of parts) {
    if (from === to) {
      const at = rangeOf([from, from + 1])?.getBoundingClientRect();
      if (at && at.height > 0) {
        all.push({ ...toLine(at), index: () => from });
      } else {
        const prev = all.at(-1);
        if (prev)
          all.push({
            top: prev.bottom,
            bottom: prev.bottom + lineHeight,
            index: () => from,
          });
      }
      continue;
    }
    const range = rangeOf([from, to]);
    if (!range) continue;
    const rows: DOMRect[] = [];
    for (const r of range.getClientRects()) {
      if (r.height <= 0) continue;
      const last = rows.at(-1);
      if (last && Math.abs(r.top - last.top) < lineHeight * 0.5) continue;
      rows.push(r);
    }
    for (const [rowIdx, r] of rows.entries()) {
      const rowTop = r.top;
      all.push({
        ...toLine(r),
        index:
          rowIdx === 0
            ? () => from
            : () => {
                let low = from;
                let high = to - 1;
                while (low < high) {
                  const mid = (low + high) >> 1;
                  const rect = rangeOf([mid, mid + 1])?.getClientRects()[0];
                  if (!rect || rect.bottom > rowTop + 2) high = mid;
                  else low = mid + 1;
                }
                return low;
              },
      });
    }
  }

  all.sort((a, b) => a.top - b.top);
  const topBound = atTop ? visTop - 1 : visTop;
  const bottomBound = atBottom ? visBottom + 1 : visBottom;
  const strict = all.filter(
    (line) => line.top >= topBound && line.bottom <= bottomBound,
  );
  if (strict.length) return strict;
  return all.filter((line) => line.bottom > visTop && line.top < visBottom);
}
