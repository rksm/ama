// The pin box of the conversation page (BRIEF.org, "Pins"). It sits above
// the side chat's box, above the prompt box: one line that names a pin of
// the conversation, and, open, the pinned block above that line. The page
// builds that block as it builds its own (conversation.ts), and selects,
// moves through, and copies it as one of its blocks.
//
// Whether the box is open, and which pin it shows, hold per agent for the
// browser tab, in sessionStorage, as the side chat does, so every window of
// the agent shows the same. The pins themselves live on the server
// (src/view/pins.ts).

import type { Pin } from "../view/pins.ts";

// A block's first words live in src/view/pins.ts.
export { firstWords } from "../view/pins.ts";

/** Listeners for pin changes on closed agents (which have no live SSE stream), by `<machine>/<id>`. */
const pinListeners = new Map<string, Set<(pins: Pin[]) => void>>();

/** Subscribes to pin updates for agent `key` until `signal` aborts. */
export function onPins(
  key: string,
  listener: (pins: Pin[]) => void,
  signal: AbortSignal,
): void {
  if (signal.aborted) return;
  let set = pinListeners.get(key);
  if (!set) {
    set = new Set();
    pinListeners.set(key, set);
  }
  set.add(listener);
  signal.addEventListener("abort", () => {
    set.delete(listener);
    if (!set.size) pinListeners.delete(key);
  });
}

/** Tells open buffers of agent `key` its new pins after a change. */
export function notifyPins(key: string, pins: Pin[]): void {
  for (const listener of pinListeners.get(key) ?? []) listener(pins);
}

/** The box of an agent: open or folded, and the address of the pin it shows. */
interface Shown {
  open: boolean;
  block: string | null;
}

const shown = new Map<string, Shown>();
/** The boxes of each agent, which show its pins. */
const boxes = new Map<string, Set<() => void>>();

const item = (key: string) => `ama-pins:${key}`;

function shownOf(key: string): Shown {
  let state = shown.get(key);
  if (!state) {
    const saved = sessionStorage.getItem(item(key));
    state = saved ? (JSON.parse(saved) as Shown) : { open: false, block: null };
    shown.set(key, state);
  }
  return state;
}

/** Saves the agent's box, and shows it in every window of the agent. */
function change(key: string, next: Partial<Shown>): void {
  const state = { ...shownOf(key), ...next };
  shown.set(key, state);
  sessionStorage.setItem(item(key), JSON.stringify(state));
  for (const render of boxes.get(key) ?? []) render();
}

/** What the box shows of a pin. */
export interface PinItem {
  /** The pin's block address (src/view/pins.ts). */
  block: string;
  /** Robert's name for it, or its block's first words. */
  name: string;
  /** What and when, as a quote names its block: "reply at 08:08". */
  what: string;
  /** The words of the block after its name, for the folded line. */
  first: string;
  /** A rewind dropped the block from the agent's context. */
  rewound: boolean;
}

export interface PinBox {
  node: HTMLElement;
  /**
   * Shows `items`, the pins that the conversation holds, with `block`, the
   * node of the pin that the box shows, as the page builds it. `block` gets
   * called only while the box is open.
   */
  show(items: PinItem[], block: (pin: string) => HTMLElement | null): void;
  /** The pins that the box shows, in their order. */
  items(): PinItem[];
  /** The address of the pin that the box shows, or null without one. */
  current(): string | null;
  /** Whether the box shows its pin's block. */
  isOpen(): boolean;
  /** Opens the box, or folds it. Returns whether it is open. */
  toggle(): boolean;
  /** Shows the next pin, or the previous one, round from the last to the first, open or folded as the box was. Returns whether the box shows a pin. */
  step(by: 1 | -1): boolean;
  /** Shows the pin `block`, open or folded. */
  showPin(block: string, open: boolean): void;
}

const PIN_ICON =
  '<svg class="pin-icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M4.5 1h7v1.3l-1.4.7v3.5l2.4 2.4v1.4H8.7L8 15.5l-.7-5.2H3.5V8.9l2.4-2.4V3l-1.4-.7z"/></svg>';

/**
 * The pin box of agent `key` in one window. `changed` learns of each render
 * that changed the box, so the page can keep its selection on the pin's
 * block. `action` runs the line's buttons: go to the block (M-.), note, and unpin.
 */
export function createPinBox(options: {
  key: string;
  changed: () => void;
  action: (what: "go-to" | "unpin" | "note", block: string) => void;
  signal: AbortSignal;
}): PinBox {
  const { key } = options;
  const node = document.createElement("section");
  node.className = "pin-box";
  node.hidden = true;
  node.setAttribute("aria-label", "Pins");
  let items: PinItem[] = [];
  let blockOf: (pin: string) => HTMLElement | null = () => null;
  /** What the last render showed, which a render without a change keeps. */
  let rendered = "";
  let shownBlock: HTMLElement | null = null;

  /** The pin that the box shows: the one the tab chose, or the first. */
  const currentItem = () =>
    items.find((i) => i.block === shownOf(key).block) ?? items[0];

  function render(): void {
    const state = shownOf(key);
    const pin = currentItem();
    const block = pin && state.open ? blockOf(pin.block) : null;
    const now = JSON.stringify([items, pin?.block, state.open]);
    if (now === rendered && block === shownBlock) return;
    rendered = now;
    shownBlock = block;
    node.hidden = pin === undefined;
    node.classList.toggle("open", block !== null);
    if (!pin) {
      node.replaceChildren();
      options.changed();
      return;
    }
    const at = items.indexOf(pin);
    const line = el("div", "pin-line");
    line.dataset.pin = "toggle";
    line.title = block
      ? "Fold the pin (C-x r b)"
      : "Show the pinned block (C-x r b)";
    line.innerHTML = PIN_ICON;
    line.append(
      el("span", "pin-name", pin.name),
      el("span", "pin-when", pin.what),
      ...(pin.rewound ? [el("span", "pin-gone", "rewound")] : []),
      el("span", "pin-first", pin.first),
    );
    if (items.length > 1) {
      const step = el("span", "pin-step");
      step.append(
        button("‹", "previous", "The previous pin"),
        `${at + 1}/${items.length}`,
        button("›", "next", "The next pin"),
      );
      line.append(step);
    }
    if (block)
      line.append(
        button("go to", "go-to", "Go to the block in the conversation (M-.)"),
        button("note", "note", "Write a note from the block (C-x r N)"),
        button("unpin", "unpin", "Unpin the block (C-x r m)"),
      );
    line.append(button(block ? "▾ fold" : "▴ open", "toggle", line.title));
    node.replaceChildren(...(block ? [block] : []), line);
    options.changed();
  }

  node.addEventListener(
    "click",
    (e) => {
      const action = (e.target as Element)
        .closest("[data-pin]")
        ?.getAttribute("data-pin");
      const pin = currentItem();
      if (!action || !pin) return;
      e.stopPropagation();
      if (action === "toggle") toggle();
      else if (action === "next" || action === "previous")
        step(action === "next" ? 1 : -1);
      else if (action === "go-to" || action === "unpin" || action === "note")
        options.action(action, pin.block);
    },
    { signal: options.signal },
  );

  /** Shows the next pin, or the previous one, round from the last to the first. Returns whether there is one. */
  function step(by: 1 | -1): boolean {
    const pin = currentItem();
    if (!pin) return false;
    const at = items.indexOf(pin) + by;
    const next = items[(at + items.length) % items.length];
    change(key, { block: next?.block ?? null });
    return true;
  }

  function toggle(): boolean {
    const open = !shownOf(key).open;
    change(key, { open });
    return open;
  }

  if (!boxes.has(key)) boxes.set(key, new Set());
  boxes.get(key)?.add(render);
  options.signal.addEventListener("abort", () =>
    boxes.get(key)?.delete(render),
  );

  return {
    node,
    show(next, block) {
      items = next;
      blockOf = block;
      render();
    },
    items: () => items,
    current: () => currentItem()?.block ?? null,
    isOpen: () => !node.hidden && shownOf(key).open,
    toggle,
    step,
    showPin(block, open) {
      change(key, { block, open });
    },
  };
}

function el(tag: string, className: string, text = ""): HTMLElement {
  const node = document.createElement(tag);
  node.className = className;
  if (text) node.textContent = text;
  return node;
}

/** A button of the box, which data-pin names for the box's click. */
function button(text: string, action: string, title: string): HTMLElement {
  const node = el("button", "", text) as HTMLButtonElement;
  node.type = "button";
  node.dataset.pin = action;
  node.title = title;
  return node;
}
