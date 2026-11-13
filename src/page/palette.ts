// The command palette: a modal dialog with a field and a list of entries.
// Typed words narrow the list (see matchesWords), and keys pick the entry to
// run. M-x fills it with the page's commands and settings (keyboard.ts), the
// overview's "o" with the links of an agent's summary, the conversation
// page's "m" with the agent's models and efforts, the prompt box's C-r
// with the prompts sent before and its insert-snippet with the snippets
// (agent-panel.ts), and R on both pages
// with the conversations to resume (resume.ts), and l with the labels
// (labels.ts). This module adds
// the dialog to the page, so no page holds its markup. Its keys are the
// PALETTE table of keys.ts, with config.yaml's keys.

import {
  type Commands,
  type KeyConfig,
  lookup,
  matchesWords,
  PALETTE,
  type Table,
  withKeys,
} from "./keys.ts";

export interface PaletteEntry {
  label: string;
  /** The keys of the same command, shown next to the label. */
  keys?: string;
  /**
   * A muted line under the label, such as when a prompt was sent, or a
   * conversation's first prompt. Typed words match it too.
   */
  detail?: string;
  /**
   * Shows the entry as a switch that is on or off, as the label pickers do,
   * or "excluded", as a label of the filter by label can be.
   */
  checked?: boolean | "excluded";
  /** What typed words match, in place of the label and the detail. */
  match?: string;
  run: () => void;
  /** Runs on exclude-entry, as RET runs `run`. */
  exclude?: () => void;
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

// lessismore: the list shows the first SHOWN matches, and more words find
// the others. Building thousands of entries, such as the prompts of all
// folders, took half a second per key. Revisit when a list needs to scroll
// past them.
const SHOWN = 200;

let entries: PaletteEntry[] = [];
/** The entries that match the typed words and that the list shows, in its order. */
let matching: PaletteEntry[] = [];
/** The index of the active entry in `matching`. RET runs it. */
let active = 0;
/** Runs on toggle-all-folders: the prompt search's switch between the agent's folder and all folders. */
let toggle: (() => void) | undefined;
/** Makes an entry from the typed text, such as "Create <name>". It goes after the matching entries. */
let forTyped: ((typed: string) => PaletteEntry | undefined) | undefined;

/**
 * Opens the palette on `all`, with the entry at `start` active. On an open
 * palette, it keeps the typed words, as for the prompt search's `toggle`.
 * `typed` adds an entry made from the typed text.
 */
export function openPalette(
  all: PaletteEntry[],
  placeholder: string,
  start = 0,
  onToggle?: () => void,
  typed?: (typed: string) => PaletteEntry | undefined,
): void {
  entries = all;
  toggle = onToggle;
  forTyped = typed;
  if (!paletteDialog.open) input.value = "";
  input.placeholder = placeholder;
  showMatching();
  if (!paletteDialog.open) paletteDialog.showModal();
  activate(start);
}

function showMatching(): void {
  const all = entries.filter((entry) =>
    matchesWords(
      entry.match ?? `${entry.label} ${entry.detail ?? ""}`,
      input.value,
    ),
  );
  const typed = forTyped?.(input.value);
  matching = [...all.slice(0, SHOWN), ...(typed ? [typed] : [])];
  more.hidden = all.length <= SHOWN;
  more.textContent = `${all.length - SHOWN} more entries. Type more words to find them.`;
  list.replaceChildren(
    ...matching.map((entry, i) => {
      const li = document.createElement("li");
      li.id = `palette-${i}`;
      li.setAttribute("role", "option");
      if (entry.checked !== undefined)
        li.setAttribute("aria-checked", String(entry.checked !== false));
      if (entry.checked === "excluded") li.dataset.excluded = "";
      const label = document.createElement("span");
      label.className = "label";
      label.textContent = entry.label;
      li.append(label);
      if (entry.detail) {
        const detail = document.createElement("small");
        detail.textContent = entry.detail;
        label.append(detail);
      }
      if (entry.keys) {
        const kbd = document.createElement("kbd");
        kbd.textContent = entry.keys;
        li.append(kbd);
      }
      li.addEventListener("click", () => run(entry.run));
      return li;
    }),
  );
  activate(0);
}
input.addEventListener("input", showMatching);

/** Makes the entry at `index` the active one. It stops at the ends of the list. */
function activate(index: number): void {
  active = Math.max(0, Math.min(matching.length - 1, index));
  for (const [i, li] of [...list.children].entries())
    li.setAttribute("aria-selected", String(i === active));
  const li = list.children[active];
  li?.scrollIntoView({ block: "nearest" });
  if (li) input.setAttribute("aria-activedescendant", li.id);
  else input.removeAttribute("aria-activedescendant");
}

function run(action: () => void): void {
  // Closing first gives the focus back, so the entry acts where Robert was.
  closePalette();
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
  paletteDialog.close();
  input.blur();
  // The dialog gives the focus back to the element that had it, such as the
  // prompt box. After a close inside a keydown, as on ESC, Chrome on Linux
  // then sends that element the keys but types no text into it, until it
  // gets the focus anew (AGENTS.md, "Lessons").
  const back = document.activeElement;
  if (back instanceof HTMLElement && back !== document.body) {
    back.blur();
    back.focus();
  }
}

/** One page of the list: the entries in view, less one, which stays in view. */
function page(): number {
  const { top, bottom } = list.getBoundingClientRect();
  const inView = [...list.children].filter((li) => {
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

const RUN: Record<Commands<typeof PALETTE>, () => void> = {
  "next-entry": () => activate(active + 1),
  "previous-entry": () => activate(active - 1),
  "next-page": () => activate(active + page()),
  "previous-page": () => activate(active - page()),
  "first-entry": () => activate(0),
  "last-entry": () => activate(matching.length - 1),
  "run-entry": () => {
    const entry = matching[active];
    if (entry) run(entry.run);
  },
  "exclude-entry": () => {
    const entry = matching[active];
    if (entry?.exclude) run(entry.exclude);
  },
  "close-palette": closePalette,
  "toggle-all-folders": () => toggle?.(),
};

/**
 * Handles a key while the palette is open. Returns whether it took the key.
 * Each command takes one key (see keyProblems), and any other key goes to
 * the field: C-v stays paste.
 */
export function paletteKey(name: string): boolean {
  const found = lookup(table, [], name, ["everywhere"]);
  if (found.type !== "run") return false;
  RUN[found.command as Commands<typeof PALETTE>]();
  return true;
}
