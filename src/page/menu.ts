// The menu that a segment or a chip with ▾ opens under itself
// (BRIEF.org, "Look"). It lists choices, each with its key at
// the right where it has one, and a check mark for a toggle. It closes on a
// pick, on ESC or C-g, and on a click outside, and gives the focus back to
// its anchor. ↓ and C-n, ↑ and C-p, and TAB and S-TAB move in it, and RET
// picks. A long list scrolls inside the menu, and on a phone the menu is a
// bottom sheet (style.css).
//
// One menu shows at a time. It is a manual popover: the page's keys stay off
// while a popover is open (keyboard.ts), and the menu does its own light
// dismiss, so that a click on its anchor can close it instead of opening it
// again. The anchor's aria-expanded says whether its menu is open. The page
// owns what a menu shows: it calls showMenu again after a render, with the
// anchor's new element and the items as they are now.
//
// A transient, as magit's (BRIEF.org, "The menus"), is a menu whose items'
// keys run them: a single key, or a switch's two keys, such as "- k". A
// switch keeps the menu open, and its page shows the menu again with the
// switch flipped.

import { keyName } from "./keys.ts";

export interface MenuItem {
  label: string;
  /** The key of the command that the item runs, as the help names it. */
  key?: string;
  /** In a transient, every key that runs the item, when it has more than `key`. */
  keys?: readonly string[];
  /**
   * Whether a toggle is on. Only a toggle has it. "excluded" is a third
   * state, such as a label that the filter hides, and shows a minus.
   */
  checked?: boolean | "excluded";
  /** A second, dim line under the label, such as a machine's error. */
  detail?: string;
  /**
   * The menu stays open after a pick, for a choice that cycles, such as a
   * label of the filter. The page shows the menu again with its new state.
   */
  keepOpen?: boolean;
  disabled?: boolean;
  /** Says more, as the item's title. */
  title?: string;
  /** The item's classes, such as a status's color. */
  className?: string;
  /**
   * The heading of the item's section, as the palette's (palette.ts): the
   * menu heads each run of items of one section.
   */
  section?: string;
  run: () => void;
}

/** How far a key moves the focus in the menu, or undefined for another key. */
export function menuStep(key: string | undefined): 1 | -1 | undefined {
  if (key === "↓" || key === "C-n" || key === "TAB") return 1;
  if (key === "↑" || key === "C-p" || key === "S-TAB") return -1;
  return undefined;
}

/**
 * The index of the next item that is not disabled, `step` away from `from`,
 * around the ends. With no such item, it stays at `from`. From -1, which
 * is no item, it starts at the first item or at the last one.
 */
export function nextItem(
  disabled: readonly boolean[],
  from: number,
  step: 1 | -1,
): number {
  const n = disabled.length;
  // Before the first item, or after the last one going up.
  const base = from < 0 && step < 0 ? n : from;
  for (let i = 1; i <= n; i++) {
    const at = (((base + step * i) % n) + n) % n;
    if (!disabled[at]) return at;
  }
  return from;
}

let element: HTMLElement | undefined;
let anchor: HTMLElement | null = null;
let shown: readonly MenuItem[] = [];
let closed: (() => void) | undefined;
/** Whether the menu is a transient, whose items' keys run them. */
let transient = false;
/** The keys of a transient's item that came so far, such as "-" of "- k". */
let typed: string[] = [];
/** Where a transient gives the focus back: where it was when the transient opened, such as the prompt box. */
let returnTo: HTMLElement | null = null;

const buttons = (): HTMLButtonElement[] =>
  element ? [...element.querySelectorAll<HTMLButtonElement>(".menu-item")] : [];

/** The menu's element, made at its first use, so that a test can import the module. */
function menu(): HTMLElement {
  if (element) return element;
  const made = document.createElement("div");
  made.className = "menu";
  made.popover = "manual";
  made.setAttribute("role", "menu");
  made.addEventListener("click", (e) => {
    const button = (e.target as Element).closest(".menu-item");
    const item = shown[buttons().indexOf(button as HTMLButtonElement)];
    if (!item || item.disabled) return;
    if (!item.keepOpen) closeMenu();
    item.run();
  });
  made.addEventListener("keydown", (e) => {
    if (!menuOpen()) return;
    const key = keyName(e);
    const step = menuStep(key);
    if (step) {
      const all = buttons();
      const at = all.indexOf(document.activeElement as HTMLButtonElement);
      all[
        nextItem(
          all.map((b) => b.disabled),
          at,
          step,
        )
      ]?.focus();
    } else if (key === "ESC" || key === "C-g") closeMenu();
    else if (transient && key && runTyped(key)) {
      // The item ran, or waits for the next key of its sequence.
    }
    // RET clicks the item that has the focus, as on any button.
    else return;
    e.preventDefault();
    e.stopPropagation();
  });
  // A press outside the menu and its anchor closes it. The anchor's own
  // click decides, so that it can close the menu.
  document.addEventListener(
    "pointerdown",
    (e) => {
      const target = e.target as Node;
      if (!menuOpen() || made.contains(target) || anchor?.contains(target))
        return;
      closeMenu(false);
    },
    true,
  );
  // A scroll event does not bubble, so the menu hears it on its way down.
  document.addEventListener(
    "scroll",
    () => {
      if (menuOpen() && anchor) place(made, anchor);
    },
    { capture: true, passive: true },
  );
  document.body.append(made);
  element = made;
  return made;
}

/**
 * Runs the transient's item whose keys `key` ends, or keeps `key` as the
 * start of one. Another key starts over. Returns whether a key of an item
 * took it.
 */
function runTyped(key: string): boolean {
  const sequence = [...typed, key].join(" ");
  const keysOf = (i: MenuItem) => i.keys ?? (i.key ? [i.key] : []);
  const item = shown.find((i) => !i.disabled && keysOf(i).includes(sequence));
  if (item) {
    typed = [];
    if (!item.keepOpen) closeMenu();
    item.run();
    return true;
  }
  const starts = shown.some(
    (i) => !i.disabled && keysOf(i).some((k) => k.startsWith(`${sequence} `)),
  );
  typed = starts ? [...typed, key] : [];
  return starts;
}

/** Whether the menu shows. */
export const menuOpen = (): boolean =>
  element?.matches(":popover-open") ?? false;

/** The element that the open menu hangs from, or null. */
export const menuAnchor = (): HTMLElement | null =>
  menuOpen() ? anchor : null;

/**
 * Shows `items` in the menu under `at`, with a `note` above them. When the
 * menu shows already, it takes the new items and moves under `at`, and the
 * focus stays on the same place in the list. Else the item at `start` takes
 * the focus, or the first item that is not disabled. `onClose` runs when the
 * menu closes.
 */
export function showMenu(
  at: HTMLElement,
  items: readonly MenuItem[],
  options: {
    note?: string;
    start?: number;
    onClose?: () => void;
    /** A transient: a key that an item names runs it. */
    transient?: boolean;
  } = {},
): void {
  const box = menu();
  transient = options.transient ?? false;
  typed = [];
  const open = menuOpen();
  if (!open)
    returnTo = transient
      ? (document.activeElement as HTMLElement | null)
      : null;
  const focused = buttons().indexOf(
    document.activeElement as HTMLButtonElement,
  );
  anchor?.setAttribute("aria-expanded", "false");
  anchor = at;
  anchor.setAttribute("aria-expanded", "true");
  shown = items;
  closed = options.onClose;
  const note = options.note
    ? [
        Object.assign(document.createElement("p"), {
          className: "menu-note",
          textContent: options.note,
        }),
      ]
    : [];
  box.classList.toggle(
    "checks",
    items.some((i) => i.checked !== undefined),
  );
  box.replaceChildren(
    ...note,
    ...items.flatMap((item, i) =>
      item.section !== undefined && item.section !== items[i - 1]?.section
        ? [
            Object.assign(document.createElement("p"), {
              className: "menu-section",
              textContent: item.section,
            }),
            itemButton(item),
          ]
        : [itemButton(item)],
    ),
  );
  if (!open) box.showPopover();
  place(box, at);
  const all = buttons();
  const disabled = all.map((b) => b.disabled);
  const { start } = options;
  if (!open)
    all[
      start !== undefined && disabled[start] === false
        ? start
        : nextItem(disabled, -1, 1)
    ]?.focus();
  else if (focused >= 0)
    all[
      disabled[focused] === false ? focused : nextItem(disabled, focused, 1)
    ]?.focus();
}

function itemButton(item: MenuItem): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button";
  button.className = `menu-item ${item.className ?? ""}`.trim();
  button.disabled = item.disabled ?? false;
  if (item.title) button.title = item.title;
  if (item.checked === undefined) button.setAttribute("role", "menuitem");
  else {
    button.setAttribute("role", "menuitemcheckbox");
    button.setAttribute(
      "aria-checked",
      item.checked === "excluded" ? "mixed" : String(item.checked),
    );
  }
  const check = document.createElement("span");
  check.className = "check";
  check.textContent =
    item.checked === "excluded" ? "−" : item.checked ? "✓" : "";
  const label = document.createElement("span");
  label.className = "label";
  label.textContent = item.label;
  if (item.detail) {
    const detail = document.createElement("small");
    detail.textContent = item.detail;
    label.append(detail);
  }
  button.append(check, label);
  if (item.key) {
    const key = document.createElement("kbd");
    key.textContent = item.key;
    button.append(key);
  }
  return button;
}

/**
 * Puts the menu under its anchor, within the window's width. The document
 * does not scroll (scroller.ts), so this is a place in the window, and the
 * menu takes its place again when the page scrolls: it stays in the window
 * under a segment of a sticky mode line, and scrolls with any other anchor.
 */
function place(box: HTMLElement, at: HTMLElement): void {
  const rect = at.getBoundingClientRect();
  const left = Math.max(
    0,
    Math.min(rect.left, document.documentElement.clientWidth - box.offsetWidth),
  );
  // Under a tall anchor, such as a long block, the menu stays in the window.
  const top = Math.max(
    0,
    Math.min(rect.bottom, window.innerHeight - box.offsetHeight),
  );
  box.style.setProperty("--menu-top", `${top}px`);
  box.style.setProperty("--menu-left", `${left}px`);
}

/**
 * Closes the menu. With `refocus`, as after a pick or a key, the focus goes
 * back to the anchor; a click outside leaves it where the click puts it.
 */
export function closeMenu(refocus = true): void {
  if (!element || !menuOpen()) return;
  element.hidePopover();
  const done = closed;
  closed = undefined;
  anchor?.setAttribute("aria-expanded", "false");
  if (refocus) (returnTo?.isConnected ? returnTo : anchor)?.focus();
  returnTo = null;
  // An anchor that takes no focus, such as a transient's block, leaves the
  // focus with the page, not on a hidden item.
  if (element.contains(document.activeElement))
    (document.activeElement as HTMLElement).blur();
  anchor = null;
  done?.();
}
