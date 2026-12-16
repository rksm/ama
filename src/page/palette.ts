// The command palette: a modal dialog with a field and a list of entries.
// Typed words narrow the list (see matchesWords), and mark what they match
// in each entry (matchRuns), and keys pick the entry to run. A list can put
// its entries in sections, as Helm's helm-multi-files does, and the
// sections with matching entries stay while the words narrow the list. M-x fills it with the page's commands and settings (keyboard.ts), the
// overview's "o" with the links of an agent's summary, the conversation
// page's "m" with the agent's models and efforts, the prompt box's M-r
// with the prompts sent before and its insert-snippet with the snippets
// (agent-panel.ts), and R on both pages
// with the conversations to resume (resume.ts), and l with the labels
// (labels.ts). A list of openActions has several actions, as in Emacs's
// Helm: RET runs the first, TAB lists them all, and a palette command such
// as copy-entry runs its own at once. Robert can mark entries of such a
// list, and an action then runs on the marked entries. resume-list (s-R)
// opens a list again as Robert left it, as Helm's helm-resume does, when its
// opener passed `resume`. s-R in an open list (resume-state) brings back
// how Robert left that list, also after other lists opened since. This module adds the dialog to the page, so no
// page holds its markup. Its keys are the PALETTE table of keys.ts, with
// config.yaml's keys.

import { labelHue } from "./html.ts";
import {
  type Commands,
  EMPTY_KEY_STATE,
  type KeyConfig,
  type KeyState,
  lookup,
  matchesWords,
  matchRuns,
  PALETTE,
  type Table,
  withKeys,
} from "./keys.ts";
import type { MenuItem } from "./menu.ts";

/** What the list shows of an entry, and what typed words match. */
export interface ShownEntry {
  label: string;
  /** The keys of the same command, shown next to the label. */
  keys?: string;
  /**
   * Muted Marginalia description beside a command name (M-x). Typed words
   * match it too.
   */
  doc?: string;
  /**
   * A muted line under the label, such as when a prompt was sent, or a
   * conversation's first prompt. Typed words match it too.
   */
  detail?: string;
  /**
   * The heading of the entry's section. A list gives its entries section by
   * section, and the palette heads each run of entries of one section.
   */
  section?: string;
  /**
   * A word before the label, such as a buffer's status, in the color of
   * style.css's class s-<status>. With a chip, the label and the detail keep
   * to one line each. Typed words match it too.
   */
  chip?: { text: string; status?: string };
  /** Muted text at the end of the label's line, such as a buffer's machine and age. Typed words match it too. */
  aside?: string;
  /**
   * Label chips after the label, as the overview shows an agent's labels, in
   * each label's hue, and dashed for a label that only the AI summary gave.
   * Typed words match them too.
   */
  labels?: { name: string; ai: boolean }[];
  /** Muted text under the aside, at the end of the detail's line, such as an agent's ID. Typed words match it too. */
  note?: string;
  /** A word in an outline after the label, such as "shown". */
  tag?: string;
  /** The label starts with a blue dot, as an unread agent's name does. */
  unread?: boolean;
  /** Grays the label out, as for an entry that its actions cannot act on. */
  muted?: boolean;
  /**
   * Shows the entry as a switch that is on or off, as the label pickers do,
   * "excluded" (filter by label), or "partial" (present on some marked agents).
   */
  checked?: boolean | "excluded" | "partial";
  /** What typed words match, in place of the label and the detail. */
  match?: string;
  /**
   * The entry acts on the typed text instead of matching it, as a
   * routine's new name does (routines-prompts.ts): the typed words mark
   * nothing in it.
   */
  actsOnTyped?: boolean;
  /**
   * Makes the entry the heading of the entries after it, up to the next
   * heading, as the overview's group header: a row in the mode line's
   * colors, with the fold mark ▼ or, when `folded`, ▶, and `counts` after
   * the label, each with a square in its status's color, or the unread dot.
   * It shows whenever one of its entries matches, and the words of its label
   * count for its entries too.
   */
  heading?: {
    folded: boolean;
    counts: { text: string; mark: string | "unread" }[];
  };
}

/** An entry of openPalette, which runs on its own. */
export interface PaletteEntry extends ShownEntry {
  run: () => void;
}

/** The palette commands that run a list's action of the same command. */
type ActionCommand = "open-in-browser" | "copy-entry" | "exclude-entry";

/** An action of a list of openActions. */
export interface PaletteAction<E> {
  label: string;
  /** The palette command whose keys run this action without TAB. */
  command?: ActionCommand;
  /**
   * Runs on the marked entries, or without marks on the active entry. A
   * method, so that the list keeps the actions of any entry type.
   */
  run(chosen: E[]): void;
}

/** The optional parts of a list that openPalette shows. */
interface ListOptions {
  /** The index of the entry that starts active. */
  start?: number;
  /** Runs on show-actions in a list without actions: the prompt search's switch between the agent's folder and all folders. */
  toggle?: () => void;
  /** The text that the field starts with, selected, such as a rename's old name: typing replaces it, and an arrow key keeps it to edit. */
  value?: string;
  /** Makes one or more entries from the typed text, such as "Create <name>". They go after the matching entries. */
  forTyped?: (typed: string) => PaletteEntry | PaletteEntry[] | undefined;
  /**
   * Opens the list again, as the call that opened it did, for resume-list.
   * Only a list with it can be resumed.
   */
  resume?: () => void;
  /**
   * The signal of the buffer whose list it is. The list does not open after
   * it aborted, as on a late answer of the server, and closes when it
   * aborts. resume-list then forgets the list, unless `anyBuffer`.
   */
  signal?: AbortSignal;
  /** Whether `resume` opens the list for the buffer that shows then, as M-x's does. */
  anyBuffer?: boolean;
}

/** A list that the palette shows. */
interface List extends Omit<ListOptions, "start"> {
  entries: ShownEntry[];
  /** The first runs on RET. A list of openPalette has one, which runs the entry. */
  actions: PaletteAction<ShownEntry>[];
  /** Whether TAB lists the actions and Robert can mark entries: a list of openActions. */
  acting: boolean;
  marked: Set<ShownEntry>;
  /** What the empty field shows. It also names the list, for closePalette and resume-list. */
  placeholder: string;
}

/** A list that resume-list opens again, and where Robert left it. */
interface Resumable {
  placeholder: string;
  resume: () => void;
  /** The signal of the buffer whose list it is. resume-list forgets the list once it aborted. */
  signal?: AbortSignal;
  typed: string;
  active?: ShownEntry;
}

export const paletteDialog = document.createElement("dialog");
paletteDialog.id = "palette";
paletteDialog.className = "modal palette";
paletteDialog.setAttribute("aria-label", "Command palette");
// ARIA in HTML allows a listbox on ul, and the entries are li.
paletteDialog.innerHTML = `
  <input id="palette-input" role="combobox" aria-controls="palette-list" aria-expanded="true"
    aria-autocomplete="list" autocomplete="off" autofocus />
  <ul id="palette-list" role="listbox"></ul>
  <p id="palette-more" class="muted" hidden></p>`;
document.body.append(paletteDialog);
const input = paletteDialog.querySelector("input") as HTMLInputElement;
const list = paletteDialog.querySelector("ul") as HTMLUListElement;
const more = paletteDialog.querySelector("p") as HTMLParagraphElement;
/** The list's items of the entries in `matching`, in its order. A section's items sit in their group. */
let items: HTMLLIElement[] = [];

// lessismore: the list shows the first SHOWN matches, and more words find
// the others. Building thousands of entries, such as the prompts of all
// folders, took half a second per key. Revisit when a list needs to scroll
// past them.
const SHOWN = 300;

let shown: List = {
  entries: [],
  actions: [],
  acting: false,
  marked: new Set(),
  placeholder: "",
};
/** The entries that match the typed words and that the list shows, in its order. */
let matching: ShownEntry[] = [];
/** The index of the active entry in `matching`. RET runs it. */
let active = 0;
/** While the palette lists the actions (TAB): the list that TAB goes back to, with its typed text, active entry, and earlier state. */
let back:
  | { list: List; typed: string; active: number; earlier: typeof earlier }
  | undefined;
/**
 * While a sub-picker (such as M-y's kill ring) runs from inside an already-open
 * palette: the parent palette's state, restored on pick or cancel.
 */
let nested:
  | {
      list: List;
      typed: string;
      start: number;
      end: number;
      direction: HTMLInputElement["selectionDirection"];
      active: number;
      earlier: typeof earlier;
      back: typeof back;
      current: typeof current;
    }
  | undefined;
/** The element that had focus before the palette opened, restored if close() drops focus to body. */
let returnFocus: HTMLElement | null = null;
/** The keys of a sequence so far, such as C-x of C-x h. */
let pending: KeyState = EMPTY_KEY_STATE;
/** The lists that resume-list can open again, the latest first, one per placeholder. */
let resumable: Resumable[] = [];
/** How many lists resume-list keeps for C-u. */
const RESUMABLE = 10;
/** The open list's record, while it is a resumable list. It follows the typed words and the active entry. */
let current: Resumable | undefined;
/** The record that resume-list opens again, until the next list opens. */
let resuming: Resumable | undefined;
/** How Robert left the open list the time before, which resume-state brings back. */
let earlier: { typed: string; active?: ShownEntry } | undefined;
/** Ends the one listener that closes the palette when the signal of the list that shows aborts. */
let closing: AbortController | undefined;
/**
 * The text that Robert selected on the page when the palette opened, which
 * its field takes away. The close puts it back, so a command such as
 * quote-into-prompt acts on it, as its key does.
 */
let pageSelection:
  | {
      anchorNode: Node;
      anchorOffset: number;
      focusNode: Node;
      focusOffset: number;
    }
  | undefined;

/** The list that openPalette opened, for updatePalette. */
export type PaletteList = object;

/**
 * Opens the palette on `all`. On an open palette, it keeps the typed words,
 * as for the prompt search's `toggle`.
 */
export function openPalette(
  all: PaletteEntry[],
  placeholder: string,
  { start = 0, ...options }: ListOptions = {},
): PaletteList {
  const runEntry: PaletteAction<PaletteEntry> = {
    label: "Run",
    run: ([entry]) => entry?.run(),
  };
  const list: List = {
    entries: all,
    actions: [runEntry],
    acting: false,
    marked: new Set(),
    placeholder,
    ...options,
  };
  open(list, start);
  return list;
}

/** Whether `el` is the palette's own input field. */
export const isPaletteInput = (el: Element | null): boolean => el === input;

/**
 * Opens a temporary picker inside an already-open palette (such as M-y's kill
 * ring list from inside M-x). Picking an entry or cancelling restores the
 * parent palette's list, query, selection, and focus, and on pick runs the
 * entry's callback against the restored palette input.
 */
export function openSubPalette(
  all: PaletteEntry[],
  placeholder: string,
  options: Pick<ListOptions, "start"> = {},
): void {
  if (!paletteDialog.open) {
    openPalette(all, placeholder, options);
    return;
  }
  nested ??= {
    list: shown,
    typed: input.value,
    start: input.selectionStart ?? input.value.length,
    end: input.selectionEnd ?? input.value.length,
    direction: input.selectionDirection ?? "none",
    active,
    earlier,
    back,
    current,
  };
  input.value = "";
  openPalette(all, placeholder, { ...options, signal: nested.list.signal });
}

/** Lists a menu's choices in the palette, with the current one checked and active, as t g does on the overview and the notes page. */
export function pickOption(
  items: MenuItem[],
  placeholder: string,
  signal: AbortSignal,
): void {
  const entries = items.map((item) => ({
    label: item.label,
    checked: item.checked === true,
    run: item.run,
  }));
  openPalette(entries, placeholder, {
    start: Math.max(
      0,
      entries.findIndex((e) => e.checked),
    ),
    resume: () => pickOption(items, placeholder, signal),
    signal,
  });
}

/**
 * Puts `all`, when given, in place of the entries of `list`, with the typed
 * words and the active entry kept, while the palette still shows that list,
 * and returns whether it does. A list whose entries come late, such as the
 * buffer menu's closed agents, so never shows over the palette's next list.
 */
export function updatePalette(list: PaletteList, all?: ShownEntry[]): boolean {
  if (!paletteDialog.open) return false;
  if (nested?.list === list && all) {
    nested.list.entries = all;
    return true;
  }
  if (back?.list === list && all) {
    back.list.entries = all;
    return true;
  }
  if (list !== shown) return false;
  if (!all) return true;
  const was = matching[active];
  shown.entries = all;
  showMatching();
  activate(indexOf(was));
  return true;
}

/**
 * Opens the palette on `all` with the list's `actions`, the first of which
 * RET runs. Robert can mark entries, and TAB lists the actions.
 */
export function openActions<E extends ShownEntry>(
  all: E[],
  placeholder: string,
  actions: [PaletteAction<E>, ...PaletteAction<E>[]],
  {
    start = 0,
    resume,
    signal,
  }: Pick<ListOptions, "start" | "resume" | "signal"> = {},
): PaletteList {
  const list: List = {
    entries: all,
    actions,
    acting: true,
    marked: new Set(),
    placeholder,
    resume,
    signal,
  };
  open(list, start);
  return list;
}

function open(next: List, start: number): void {
  // A late answer of the server opens no list of a buffer that went.
  if (next.signal?.aborted) return;
  closing?.abort();
  closing = new AbortController();
  next.signal?.addEventListener("abort", () => closePalette(), {
    signal: closing.signal,
  });
  shown = next;
  back = undefined;
  pending = EMPTY_KEY_STATE;
  // A copy, since the record follows the palette from here on.
  const was =
    resuming?.placeholder === next.placeholder ? { ...resuming } : undefined;
  resuming = undefined;
  const known = resumable.find((r) => r.placeholder === next.placeholder);
  earlier = known && { typed: known.typed, active: known.active };
  current = next.resume
    ? remember(
        next.placeholder,
        next.resume,
        next.anyBuffer ? undefined : next.signal,
      )
    : undefined;
  if (!paletteDialog.open) input.value = was?.typed ?? next.value ?? "";
  input.placeholder = next.placeholder;
  showMatching();
  if (!paletteDialog.open) {
    returnFocus =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    const selection = document.getSelection();
    pageSelection =
      selection?.rangeCount &&
      !selection.isCollapsed &&
      selection.anchorNode &&
      selection.focusNode
        ? {
            anchorNode: selection.anchorNode,
            anchorOffset: selection.anchorOffset,
            focusNode: selection.focusNode,
            focusOffset: selection.focusOffset,
          }
        : undefined;
    paletteDialog.showModal();
    if (!was && next.value) input.select();
  }
  activate(was ? indexOf(was.active) : start);
}

/** Makes the record of a resumable list the latest one. */
function remember(
  placeholder: string,
  resume: () => void,
  signal: AbortSignal | undefined,
): Resumable {
  const record = resumable.find((r) => r.placeholder === placeholder) ?? {
    placeholder,
    resume,
    typed: "",
  };
  record.resume = resume;
  record.signal = signal;
  resumable = [record, ...resumable.filter((r) => r !== record)].slice(
    0,
    RESUMABLE,
  );
  return record;
}

/**
 * The index of the listed entry that shows as `entry` did: with the same
 * name and detail, or else the same name, as a prompt whose age changed.
 * The name is what typed words match, or else the label, so a label with
 * a count, as in the filter by label, keeps its name. Without one, the
 * first entry.
 */
function indexOf(entry: ShownEntry | undefined): number {
  const name = (e: ShownEntry | undefined) => e?.match ?? e?.label;
  const same = matching.findIndex(
    (e) => name(e) === name(entry) && e.detail === entry?.detail,
  );
  if (same >= 0) return same;
  return Math.max(
    0,
    matching.findIndex((e) => name(e) === name(entry)),
  );
}

/**
 * resume-list: opens the latest resumable list again, with the words typed
 * in it and its active entry, as Helm's helm-resume does. With `pick` (C-u),
 * it lists the lists first. Returns false when there is none.
 */
export function resumeList(pick: boolean): boolean {
  // The opener of a list whose buffer went ended with it.
  resumable = resumable.filter((r) => !r.signal?.aborted);
  const [latest] = resumable;
  if (!latest) return false;
  if (!pick) resume(latest);
  else
    openPalette(
      resumable.map((r) => ({
        label: r.placeholder,
        detail: [r.typed && `"${r.typed}"`, r.active?.label]
          .filter(Boolean)
          .join(" · "),
        run: () => resume(r),
      })),
      "Resume a list",
    );
  return true;
}

/** The open list's name, typed words, and active entry, which a reload keeps (reload.ts). */
export interface PaletteState {
  placeholder: string;
  typed: string;
  active?: ShownEntry;
}

export function paletteState(): PaletteState {
  const entry = matching[active];
  return {
    placeholder: shown.placeholder,
    typed: input.value,
    active: entry && {
      label: entry.label,
      detail: entry.detail,
      match: entry.match,
    },
  };
}

/** Lets the next list that opens with the state's name show its typed words and active entry, as resume-list does. */
export function resumeOnOpen(state: PaletteState): void {
  resuming = { ...state, resume: () => {} };
}

/**
 * Makes a list that does not open now the one that resume-list opens next,
 * with `typed` in its field, as a late refusal does while Robert works in
 * another list.
 */
export function keepResumable(
  placeholder: string,
  typed: string,
  resume: () => void,
  signal?: AbortSignal,
): void {
  remember(placeholder, resume, signal).typed = typed;
}

/**
 * resume-state: brings back the words typed in the open list and its active
 * entry, as Robert left the list the time before. A list that keeps no
 * state, or that opens for the first time, stays as it is.
 */
function resumeState(): void {
  if (!current || !earlier) return;
  const { typed, active: was } = earlier;
  input.value = typed;
  showMatching();
  activate(indexOf(was));
}

/** Opens the list of `record` again. Its opener may first wait for the server, as the prompt search does. */
function resume(record: Resumable): void {
  resuming = record;
  record.resume();
}

/** The text that typed words match in an entry: what it shows, or its `match`. */
const matchText = (entry: ShownEntry) =>
  entry.match ??
  [
    entry.chip?.text,
    entry.label,
    ...(entry.labels ?? []).map((l) => l.name),
    entry.doc,
    entry.note,
    entry.aside,
    entry.detail,
  ]
    .filter(Boolean)
    .join(" ");

/** An element with `text`, whose parts that the typed `words` match are marked. */
function withMatches<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  text: string,
  words: string,
): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  element.append(
    ...matchRuns(text, words).map(({ text, match }) => {
      if (!match) return text;
      const mark = document.createElement("mark");
      mark.textContent = text;
      return mark;
    }),
  );
  return element;
}

function showMatching(): void {
  // The heading of each entry under one, whose label its entry matches too.
  const headingOf = new Map<ShownEntry, ShownEntry>();
  let heading: ShownEntry | undefined;
  for (const entry of shown.entries) {
    if (entry.heading) heading = entry;
    else if (heading) headingOf.set(entry, heading);
  }
  const hits = new Set(
    shown.entries.filter((entry) =>
      matchesWords(
        `${matchText(entry)} ${headingOf.get(entry)?.label ?? ""}`,
        input.value,
      ),
    ),
  );
  // A heading that the words do not match shows for its entries that they
  // do, and the first entry that they match starts active.
  const context = new Set<ShownEntry>();
  for (const hit of hits) {
    const heading = headingOf.get(hit);
    if (heading && !hits.has(heading)) context.add(heading);
  }
  const all = shown.entries.filter(
    (entry) => hits.has(entry) || context.has(entry),
  );
  const typed = shown.forTyped?.(input.value);
  const extras = Array.isArray(typed) ? typed : typed ? [typed] : [];
  matching = [...all.slice(0, SHOWN), ...extras];
  more.hidden = all.length <= SHOWN;
  more.textContent = `${all.length - SHOWN} more entries. Type more words to find them.`;
  items = matching.map((entry, i) => {
    const words = entry.actsOnTyped ? "" : input.value;
    const li = document.createElement("li");
    li.id = `palette-${i}`;
    li.setAttribute("role", "option");
    if (entry.checked !== undefined)
      li.setAttribute(
        "aria-checked",
        entry.checked === "partial" ? "mixed" : String(entry.checked !== false),
      );
    if (entry.checked === "excluded") li.dataset.excluded = "";
    if (entry.checked === "partial") li.dataset.partial = "";
    if (entry.muted) li.classList.add("muted");
    if (entry.heading) {
      li.classList.add("heading");
      const fold = document.createElement("span");
      fold.className = "fold-mark";
      fold.ariaHidden = "true";
      fold.textContent = entry.heading.folded ? "▶" : "▼";
      li.append(fold);
    }
    if (entry.chip) {
      const chip = document.createElement("span");
      chip.className = entry.chip.status
        ? `chip s-${entry.chip.status}`
        : "chip";
      chip.textContent = entry.chip.text;
      li.append(chip);
    }
    const label = document.createElement("span");
    label.className = "label";
    const name = withMatches("span", entry.label, words);
    if (entry.unread) {
      const dot = document.createElement("span");
      dot.className = "unread-dot";
      dot.title = "unread";
      name.prepend(dot);
    }
    for (const { text, mark } of entry.heading?.counts ?? []) {
      const count = document.createElement("span");
      count.className = "count";
      const square = document.createElement("span");
      square.className = mark === "unread" ? "unread-dot" : `square s-${mark}`;
      count.append(square, text);
      name.append(count);
    }
    label.append(name);
    for (const { name, ai } of entry.labels ?? []) {
      const chip = withMatches("span", name, words);
      chip.className = ai ? "label-chip ai" : "label-chip";
      chip.style.cssText = labelHue(name);
      if (ai) chip.title = "The AI summary gave this label";
      label.append(chip);
    }
    if (entry.tag) {
      const tag = document.createElement("span");
      tag.className = "tag";
      tag.textContent = entry.tag;
      label.append(tag);
    }
    if (entry.detail) label.append(withMatches("small", entry.detail, words));
    li.append(label);
    if (entry.doc) {
      const doc = withMatches("span", entry.doc, words);
      doc.className = "doc";
      li.append(doc);
    }
    if (entry.aside || entry.note) {
      const aside = withMatches("span", entry.aside ?? "", words);
      aside.className = "aside";
      if (entry.note) aside.append(withMatches("small", entry.note, words));
      li.append(aside);
    }
    if (entry.keys) {
      const kbd = document.createElement("kbd");
      kbd.textContent = entry.keys;
      li.append(kbd);
    }
    li.addEventListener("click", () => {
      const sel = document.getSelection();
      if (sel && !sel.isCollapsed) return;
      active = i;
      runAction(shown.actions[0]);
    });
    return li;
  });
  // Each run of entries of one section goes into a group under its heading.
  const children: HTMLLIElement[] = [];
  let group: HTMLUListElement | undefined;
  for (const [i, li] of items.entries()) {
    const section = matching[i]?.section;
    if (section === undefined) {
      group = undefined;
      children.push(li);
      continue;
    }
    if (section !== matching[i - 1]?.section || !group) {
      const box = document.createElement("li");
      box.className = "section";
      box.setAttribute("role", "group");
      box.setAttribute("aria-labelledby", `palette-section-${i}`);
      const heading = document.createElement("div");
      heading.id = `palette-section-${i}`;
      heading.className = "heading";
      heading.textContent = section;
      group = document.createElement("ul");
      group.setAttribute("role", "presentation");
      box.append(heading, group);
      children.push(box);
    }
    group.append(li);
  }
  list.replaceChildren(...children);
  showMarks();
  if (current) current.typed = input.value;
  activate(matching.findIndex((entry) => !context.has(entry)));
}
input.addEventListener("input", showMatching);

/** Shows which of the listed entries are marked. */
function showMarks(): void {
  for (const [i, entry] of matching.entries())
    items[i]?.toggleAttribute("data-marked", shown.marked.has(entry));
}

/** Makes the entry at `index` the active one. It stops at the ends of the list. */
function activate(index: number): void {
  active = Math.max(0, Math.min(matching.length - 1, index));
  if (current) current.active = matching[active];
  for (const [i, li] of items.entries())
    li.setAttribute("aria-selected", String(i === active));
  const li = items[active];
  li?.scrollIntoView({ block: "nearest" });
  if (li) input.setAttribute("aria-activedescendant", li.id);
  else input.removeAttribute("aria-activedescendant");
}

function restoreNested(): boolean {
  const saved = nested;
  if (!saved) return false;
  nested = undefined;
  open(saved.list, 0);
  earlier = saved.earlier;
  back = saved.back;
  current = saved.current;
  input.value = saved.typed;
  showMatching();
  activate(saved.active);
  input.focus();
  input.setSelectionRange(saved.start, saved.end, saved.direction ?? "none");
  return true;
}

function run(action: () => void): void {
  // Closing first gives the focus back, so the entry acts where Robert was.
  if (!restoreNested()) closePalette();
  action();
}

/**
 * Closes the palette, also for ESC, which a dialog otherwise leaves to the
 * browser. With no element to give the focus back to, the browser moves it
 * off the closed field only at a later rendering, and keys would go there
 * until then. Its close event comes as late, even after the palette opens
 * again. So the field gives up the focus here.
 */
export function closePalette(only?: string): void {
  // A late caller closes only its own list, which its placeholder names.
  if (only !== undefined && input.placeholder !== only) return;
  nested = undefined;
  const restore = returnFocus;
  returnFocus = null;
  closing?.abort();
  paletteDialog.close();
  input.blur();
  // The dialog gives the focus back to the element that had it, such as the
  // prompt box. When stacked over another modal dialog, closing can drop focus
  // to body, so restore the field explicitly first. After a close inside a
  // keydown, as on ESC, Chrome on Linux then sends that element the keys but
  // types no text into it, until it gets the focus anew (AGENTS.md, "Lessons").
  let back = document.activeElement;
  if (
    restore &&
    restore !== document.body &&
    back !== restore &&
    restore.isConnected &&
    !restore.closest("dialog:not([open])")
  ) {
    restore.focus();
    back = document.activeElement;
  }
  if (back instanceof HTMLElement && back !== document.body) {
    back.blur();
    back.focus();
  }
  // Only while no text field has the focus: a range there would take its
  // cursor.
  const selection = document.getSelection();
  const field = document.activeElement?.matches(
    "input, textarea, [contenteditable]",
  );
  if (
    pageSelection &&
    selection &&
    !field &&
    pageSelection.anchorNode.isConnected &&
    pageSelection.focusNode.isConnected
  ) {
    selection.setBaseAndExtent(
      pageSelection.anchorNode,
      pageSelection.anchorOffset,
      pageSelection.focusNode,
      pageSelection.focusOffset,
    );
  }
  pageSelection = undefined;
}

/** One page of the list: the entries in view, less one, which stays in view. */
function page(): number {
  const { top, bottom } = list.getBoundingClientRect();
  const inView = items.filter((li) => {
    const box = li.getBoundingClientRect();
    return box.bottom > top && box.top < bottom;
  }).length;
  return Math.max(1, inView - 1);
}

/** The palette's table with config.yaml's keys (see bindPaletteKeys). */
let table: Table = PALETTE;

/** Binds the palette's commands to config.yaml's keys, as bindKeys does a page's. */
export function bindPaletteKeys(keys: KeyConfig): void {
  table = withKeys(PALETTE, keys);
}

/** The palette's bound table, for the help. */
export const paletteTable = (): Table => table;

/** The keys of a palette command, as the list shows them. */
function keysOf(command: Commands<typeof PALETTE>): string {
  const found = table
    .flatMap((section) => section.commands)
    .find((c) => c.name === command);
  return found?.keys.join(", ") ?? "";
}

/** The entries that an action runs on: the marked ones, in the list's order, or else the active one. */
function chosen(): ShownEntry[] {
  const marked = shown.entries.filter((e) => shown.marked.has(e));
  const entry = matching[active];
  return marked.length ? marked : entry ? [entry] : [];
}

/** Runs `action` on the chosen entries. */
function runAction(action: PaletteAction<ShownEntry> | undefined): void {
  const entries = chosen();
  if (action && entries.length) run(() => action.run(entries));
}

/**
 * TAB: lists the actions of a list of openActions, with the keys that run
 * each from the entries, or from that list goes back to the entries as
 * they were, with their marks.
 */
function toggleActions(): void {
  if (back) {
    const { list: was, typed, active: at, earlier: before } = back;
    open(was, 0);
    earlier = before;
    input.value = typed;
    showMatching();
    activate(at);
    return;
  }
  const entries = chosen();
  if (!shown.acting || !entries.length) return;
  const label =
    entries.length === 1
      ? (entries[0]?.label ?? "")
      : `${entries.length} marked entries`;
  const actions: PaletteEntry[] = shown.actions.map((action, i) => ({
    label: action.label,
    keys:
      i === 0 ? keysOf("run-entry") : action.command && keysOf(action.command),
    run: () => action.run(entries),
  }));
  const was = { list: shown, typed: input.value, active, earlier };
  input.value = "";
  openPalette(actions, `Actions on ${label}`, { signal: shown.signal });
  back = was;
}

/** Marks the active entry or takes its mark off, and goes to the next entry, as Helm does. */
function markEntry(): void {
  const entry = matching[active];
  if (!shown.acting || !entry) return;
  if (!shown.marked.delete(entry)) shown.marked.add(entry);
  showMarks();
  activate(active + 1);
}

function markAllEntries(): void {
  if (!shown.acting) return;
  for (const entry of matching) shown.marked.add(entry);
  showMarks();
}

/**
 * Goes to the first entry of the next or the previous section, as Helm's
 * helm-next-source does, or to the next or the previous heading. Entries
 * without a section before the first one count as a section. Returns false
 * in a list without sections or headings, which
 * leaves the arrow keys to the field.
 */
function moveSection(step: 1 | -1): boolean {
  if (!matching.some((entry) => entry.section !== undefined || entry.heading))
    return false;
  const starts = matching.flatMap((entry, i) =>
    i === 0 || entry.heading || entry.section !== matching[i - 1]?.section
      ? [i]
      : [],
  );
  const to = starts[starts.findLastIndex((i) => i <= active) + step];
  if (to !== undefined) activate(to);
  return true;
}

/** C-g: takes the marks off, or restores a nested parent palette, or closes the palette. */
function quit(): void {
  if (shown.marked.size) {
    shown.marked.clear();
    showMarks();
    return;
  }
  if (!restoreNested()) closePalette();
}

/** The palette's commands. One that returns false leaves its key to the field. */
const RUN: Record<Commands<typeof PALETTE>, () => unknown> = {
  "next-entry": () => activate(active + 1),
  "previous-entry": () => activate(active - 1),
  "next-page": () => activate(active + page()),
  "previous-page": () => activate(active - page()),
  "next-section": () => moveSection(1),
  "previous-section": () => moveSection(-1),
  "first-entry": () => activate(0),
  "last-entry": () => activate(matching.length - 1),
  "run-entry": () => runAction(shown.actions[0]),
  // A list without actions, such as the prompt search, may switch instead.
  "show-actions": () =>
    shown.acting || back ? toggleActions() : shown.toggle?.(),
  "mark-entry": markEntry,
  "mark-all-entries": markAllEntries,
  "open-in-browser": () =>
    runAction(shown.actions.find((a) => a.command === "open-in-browser")),
  "copy-entry": () =>
    runAction(shown.actions.find((a) => a.command === "copy-entry")),
  "exclude-entry": () =>
    runAction(shown.actions.find((a) => a.command === "exclude-entry")),
  "close-palette": quit,
  "resume-state": resumeState,
};

/**
 * The palette commands that apply to the open list now. Commands that have no
 * action on this list (and copy-entry while text is selected in the input or
 * list) drop out so their keys fall through to the field's Emacs editing keys:
 * M-w copies selected text, and in non-acting lists C-SPC and C-x h act on
 * the palette input instead of doing nothing.
 */
function activeTable(): Table {
  const hasAction = (cmd: ActionCommand): boolean =>
    shown.actions.some((a) => a.command === cmd);
  const selection = document.getSelection();
  const textSelected =
    input.selectionStart !== input.selectionEnd ||
    Boolean(selection && !selection.isCollapsed && String(selection));
  const inactive = new Set<string>();
  if (!shown.acting) {
    inactive.add("mark-entry");
    inactive.add("mark-all-entries");
  }
  if (!hasAction("open-in-browser")) inactive.add("open-in-browser");
  if (!hasAction("exclude-entry")) inactive.add("exclude-entry");
  if (textSelected || !hasAction("copy-entry")) inactive.add("copy-entry");
  if (!inactive.size) return table;
  return table.map((section) => ({
    ...section,
    commands: section.commands.filter((c) => !inactive.has(c.name)),
  }));
}

/**
 * Handles a key while the palette is open. Returns whether it took the key.
 * A key that no command takes goes to the field: C-v stays paste.
 */
export function paletteKey(name: string): boolean {
  const found = lookup(activeTable(), pending, name, ["everywhere"]);
  pending = found.type === "prefix" ? found.state : EMPTY_KEY_STATE;
  if (found.type === "run")
    return RUN[found.command as Commands<typeof PALETTE>]() !== false;
  return found.type !== "unbound";
}
