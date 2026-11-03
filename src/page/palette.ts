// The command palette: a modal dialog with a field and a list of entries.
// Typed words narrow the list (see matchesWords), and keys pick the entry to
// run. M-x fills it with the commands and the settings, and "o" with the
// links of an agent's summary.

import { matchesWords } from "./keys.ts";

export interface PaletteEntry {
  label: string;
  /** The keys of the same command, shown next to the label. */
  keys?: string;
  run: () => void;
}

const dialog = document.getElementById("palette") as HTMLDialogElement;
const input = document.getElementById("palette-input") as HTMLInputElement;
const list = document.getElementById("palette-list") as HTMLUListElement;

let entries: PaletteEntry[] = [];
/** The entries that match the typed words, in the list's order. */
let matching: PaletteEntry[] = [];
/** The index of the active entry in `matching`. RET runs it. */
let active = 0;

export function openPalette(all: PaletteEntry[], placeholder: string): void {
  entries = all;
  input.value = "";
  input.placeholder = placeholder;
  showMatching();
  dialog.showModal();
}

function showMatching(): void {
  matching = entries.filter((entry) => matchesWords(entry.label, input.value));
  list.replaceChildren(
    ...matching.map((entry, i) => {
      const li = document.createElement("li");
      li.id = `palette-${i}`;
      li.setAttribute("role", "option");
      li.append(entry.label);
      if (entry.keys) {
        const kbd = document.createElement("kbd");
        kbd.textContent = entry.keys;
        li.append(kbd);
      }
      li.addEventListener("click", () => run(entry));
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

function run(entry: PaletteEntry): void {
  // Closing first gives the focus back, so the entry acts where Robert was.
  dialog.close();
  entry.run();
}
// With no element to give the focus back to, the browser moves it off the
// closed field only at its next rendering. Until then, keys would go there.
dialog.addEventListener("close", () => input.blur());

/** One page of the list: the entries in view, less one, which stays in view. */
function page(): number {
  const { top, bottom } = list.getBoundingClientRect();
  const inView = [...list.children].filter((li) => {
    const box = li.getBoundingClientRect();
    return box.bottom > top && box.top < bottom;
  }).length;
  return Math.max(1, inView - 1);
}

/**
 * Handles a key while the palette is open. Returns whether it took the key.
 * C-v stays paste, since the focus is in the field.
 */
export function paletteKey(name: string): boolean {
  if (name === "↓" || name === "C-n" || name === "M-n") activate(active + 1);
  else if (name === "↑" || name === "C-p" || name === "M-p")
    activate(active - 1);
  else if (name === "PgDn") activate(active + page());
  else if (name === "PgUp") activate(active - page());
  else if (name === "RET") {
    const entry = matching[active];
    if (entry) run(entry);
  } else if (name === "C-g") dialog.close();
  else return false;
  return true;
}
