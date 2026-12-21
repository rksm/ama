// Clippy's box and pill (CLIPPY.org, "The box"). Clippy is the one agent
// that answers Robert about the app and acts in it (src/server/clippy.ts).
// The box is a window of the frame that floats over the layout, with the
// window ID BOX, and shows Clippy's conversation at its address with the
// argument ?box, which the conversation page draws in its compact form: its
// mode line is the box's bar. Minimized, the box is a pill with Clippy's
// state. Both show only while Clippy runs.
//
// A drag of the bar's free room moves the box, and a drag of its left edge,
// its top edge, or its top left corner resizes it. A drag moves the pill,
// and a click opens the box. The browser keeps the box's and the pill's
// places in localStorage, from the bottom right corner, so that they stay
// there when the window's size changes. Each tab keeps whether its box is
// open or minimized in sessionStorage.
//
// The frame owns the windows and the keys, and hands this module what it
// needs (startClippy). frame.ts runs the commands clippy, clippy-close, and
// clippy-promote here (clippyCommand), and calls syncClippy at each change
// of the store.

import type { AgentView } from "../server/state.ts";
import { errorMessage } from "../shared/errors.ts";
import { conversationAddress } from "../view/view.ts";
import { agentUrl, post, postJson } from "./agent-panel.ts";
import { askClose } from "./close-dialog.ts";
import { ICONS } from "./html.ts";
import { echo } from "./keyboard.ts";
import { openPalette } from "./palette.ts";
import { store } from "./store.ts";

/** The box's window ID. No window of the layout has it, since theirs are numbers. */
export const BOX = "clippy";

/** What the frame does for the box. */
interface FrameHooks {
  /** Shows the buffer of `address` in `holder`, as the box's view, or with null ends that view. */
  showInBox(holder: HTMLElement, address: string | null): void;
  /** Gives the box the keys, with the focus in its prompt box. */
  enterBox(): void;
  /** Gives the keys back to the layout's active window, if the box has them. */
  leaveBox(): void;
  boxActive(): boolean;
  /** Shows the buffer of `address` in the layout's active window. */
  showInLayout(address: string): void;
}

/** Where the box and the pill sit: their distance from the window's right and bottom edges, in pixels. */
interface Places {
  box: { right: number; bottom: number; width: number; height: number };
  pill: { right: number; bottom: number };
}

const PLACES = "ama-clippy-places";
const STATE = "ama-clippy-box";
const DEFAULT_PLACES: Places = {
  box: { right: 20, bottom: 20, width: 480, height: 600 },
  pill: { right: 20, bottom: 20 },
};
/** The smallest box, in pixels. */
const MIN_WIDTH = 320;
const MIN_HEIGHT = 240;
/** How far a pointer moves before a press on the pill becomes a drag, in pixels. */
const DRAG_PX = 4;

let hooks: FrameHooks | undefined;
let box: HTMLElement;
/** The element in the box that holds the conversation's view. */
let content: HTMLElement;
let pill: HTMLButtonElement;
/** Whether a start of Clippy is on its way. */
let starting = false;
/** Whether the box takes the keys once its view shows, after a start or an open. */
let enterOnShow = false;
/** The Close dialog's signal: the box's commands live as long as the tab. */
const forever = new AbortController().signal;

/** Clippy's agent and its address while it runs, or null. */
function running(): {
  agent: AgentView;
  label: string;
  address: string;
} | null {
  const mark = store.clippy;
  const target = mark && store.targets.get(mark.target);
  const agent = mark && target?.agents.get(mark.agent);
  if (!target || !agent) return null;
  const { label } = target.info;
  return { agent, label, address: conversationAddress(label, agent.record.id) };
}

/** Whether the tab's box is open, else minimized. A tab that never opened it shows the pill. */
function isOpen(): boolean {
  try {
    return sessionStorage.getItem(STATE) === "open";
  } catch {
    return false;
  }
}

function setOpen(open: boolean): void {
  try {
    sessionStorage.setItem(STATE, open ? "open" : "minimized");
  } catch {
    // Storage is unavailable: the box forgets at a reload.
  }
}

function readPlaces(): Places {
  try {
    const saved = JSON.parse(localStorage.getItem(PLACES) ?? "null");
    const numbers = (o: object | undefined, keys: string[]) =>
      keys.every((k) => Number.isFinite((o as Record<string, unknown>)?.[k]));
    if (
      numbers(saved?.box, ["right", "bottom", "width", "height"]) &&
      numbers(saved?.pill, ["right", "bottom"])
    )
      return saved;
  } catch {
    // A broken entry or no storage: the defaults.
  }
  return DEFAULT_PLACES;
}

let places = readPlaces();

/** Puts the box and the pill at their places, inside the window. */
function place(): void {
  const { innerWidth: w, innerHeight: h } = window;
  const clamp = (n: number, low: number, high: number) =>
    Math.max(low, Math.min(n, Math.max(low, high)));
  const width = clamp(places.box.width, MIN_WIDTH, w);
  const height = clamp(places.box.height, MIN_HEIGHT, h);
  box.style.setProperty("--box-width", `${width}px`);
  box.style.setProperty("--box-height", `${height}px`);
  box.style.setProperty(
    "--box-right",
    `${clamp(places.box.right, 0, w - width)}px`,
  );
  box.style.setProperty(
    "--box-bottom",
    `${clamp(places.box.bottom, 0, h - height)}px`,
  );
  const { width: pw, height: ph } = pill.getBoundingClientRect();
  pill.style.right = `${clamp(places.pill.right, 0, w - pw)}px`;
  pill.style.bottom = `${clamp(places.pill.bottom, 0, h - ph)}px`;
}

function savePlaces(): void {
  try {
    localStorage.setItem(PLACES, JSON.stringify(places));
  } catch {
    // No storage: the places last until the reload.
  }
}

/**
 * Follows a drag that starts with `down` on `element`: `move` gets the
 * pointer's way from the start, and returns whether the drag began. At the
 * end of a drag that began, the places go into storage.
 */
function drag(
  element: HTMLElement,
  down: PointerEvent,
  move: (dx: number, dy: number) => boolean,
): void {
  if (down.button !== 0) return;
  let moved = false;
  element.setPointerCapture(down.pointerId);
  const onMove = (e: PointerEvent) => {
    if (move(e.clientX - down.clientX, e.clientY - down.clientY)) moved = true;
    place();
  };
  element.addEventListener("pointermove", onMove);
  element.addEventListener(
    "lostpointercapture",
    () => {
      element.removeEventListener("pointermove", onMove);
      if (moved) savePlaces();
    },
    { once: true },
  );
}

/** The words of the pill: Clippy's state, as the overview's status says it. */
function pillState(agent: AgentView): Node[] {
  const { status, unread } = agent.record;
  const word = (text: string, kind: string) => {
    const span = document.createElement("span");
    span.className = `pill-state ${kind}`;
    span.textContent = text;
    return span;
  };
  if (status === "blocked") return [word("asks you", "blocked")];
  if (status === "working") return [word("working", "working")];
  return [word(unread ? "unread" : "idle", unread ? "unread" : "idle")];
}

/**
 * Makes the box and the pill follow the store and the tab's choice: neither
 * while Clippy does not run, else the open box with Clippy's view, or the
 * pill. The frame calls it at each change of the store.
 */
export function syncClippy(): void {
  if (!hooks) return;
  const clippy = running();
  const open = clippy !== null && isOpen();
  box.hidden = !open;
  pill.hidden = clippy === null || open;
  hooks.showInBox(content, open ? `${clippy.address}?box` : null);
  if (clippy && !open)
    pill.lastElementChild?.replaceChildren(...pillState(clippy.agent));
  if (clippy && !open) place();
  if (open && enterOnShow) {
    enterOnShow = false;
    hooks.enterBox();
  }
}

/** Starts Clippy, which the box shows once the store lists it. */
async function start(): Promise<void> {
  if (starting) return echo("Clippy is starting");
  starting = true;
  setOpen(true);
  enterOnShow = true;
  echo("Starting Clippy…", true);
  try {
    await postJson("/api/clippy", {});
    echo("");
  } catch (err) {
    enterOnShow = false;
    echo(`Clippy did not start: ${errorMessage(err)}`);
  } finally {
    starting = false;
  }
  syncClippy();
}

/** Renames Clippy and promotes it to an ordinary agent, which then shows in the layout. */
async function promote(name: string): Promise<void> {
  const clippy = running();
  if (!clippy) return echo("Clippy does not run");
  const failed = await post(
    agentUrl(clippy.label, clippy.agent.record.id, "rename"),
    { name },
  );
  if (failed) return echo(`Promote failed: ${failed}`);
  try {
    const { conversation } = await postJson<{ conversation: string }>(
      "/api/clippy/promote",
      {},
    );
    hooks?.showInLayout(conversation);
    echo(`Clippy is now the agent ${name}`);
  } catch (err) {
    echo(`Promote failed: ${errorMessage(err)}`);
  }
}

/**
 * Minimizes the box to the pill, and gives the keys and the focus back to
 * the layout's active window, as cancel (ESC, C-g) and q do in the box.
 */
export function minimizeClippy(): void {
  setOpen(false);
  hooks?.leaveBox();
  syncClippy();
}

/** Runs one of Clippy's commands, which the frame passes on. */
export function clippyCommand(command: string): void {
  const clippy = running();
  if (command === "clippy" && !clippy) {
    void start();
  } else if (command === "clippy" && hooks?.boxActive() && isOpen()) {
    minimizeClippy();
  } else if (command === "clippy") {
    setOpen(true);
    enterOnShow = true;
    syncClippy();
  } else if (!clippy) {
    echo("Clippy does not run");
  } else if (command === "clippy-close") {
    const { label, agent } = clippy;
    void askClose(echo, forever, label, agent.record.id, "close", label);
  } else if (command === "clippy-promote") {
    openPalette([], "Name the agent that Clippy becomes", {
      forTyped: (typed) => {
        const name = typed.trim();
        return name
          ? {
              label: `Promote Clippy to the agent ${name}`,
              run: () => void promote(name),
            }
          : undefined;
      },
    });
  }
}

/** Makes the box and the pill, once per tab. The frame calls it at its start. */
export function startClippy(frameHooks: FrameHooks): void {
  hooks = frameHooks;
  box = document.createElement("div");
  box.className = "window clippy-box";
  box.dataset.window = BOX;
  box.hidden = true;
  content = document.createElement("div");
  content.className = "box-content";
  box.append(content);
  for (const edge of ["left", "top", "corner"]) {
    const handle = document.createElement("div");
    handle.className = `box-edge ${edge}`;
    box.append(handle);
  }
  // Outside the frame's element, which holds only the layout's windows.
  document.body.append(box);

  pill = document.createElement("button");
  pill.type = "button";
  pill.className = "clippy-pill";
  pill.title = "Open Clippy (C-c c). Drag to move.";
  pill.hidden = true;
  pill.innerHTML = `<span class="pill-name"><svg viewBox="0 0 24 24" aria-hidden="true">${ICONS.paperclip}</svg>Clippy</span><span class="pill-states"></span>`;
  document.body.append(pill);

  place();
  addEventListener("resize", place);

  // The pill: a drag moves it, and a click opens the box. The click comes
  // after the drag's end, so it opens only when no drag began.
  let dragged = false;
  pill.addEventListener("pointerdown", (down) => {
    const from = { ...places.pill };
    dragged = false;
    drag(pill, down, (dx, dy) => {
      if (!dragged && Math.hypot(dx, dy) < DRAG_PX) return false;
      dragged = true;
      places = {
        ...places,
        pill: { right: from.right - dx, bottom: from.bottom - dy },
      };
      return true;
    });
  });
  pill.addEventListener("click", () => {
    if (!dragged) clippyCommand("clippy");
    dragged = false;
  });

  // The box: the bar's free room moves it, and the edges resize it.
  box.addEventListener("pointerdown", (down) => {
    const target = down.target instanceof Element ? down.target : null;
    const edge = target?.closest(".box-edge");
    const bar = target?.closest(".mode-line");
    const control = target?.closest("button, a, input, textarea, select");
    if (!edge && !(bar && !control)) return;
    down.preventDefault();
    const from = { ...places.box };
    const left = edge && !edge.classList.contains("top");
    const top = edge && !edge.classList.contains("left");
    drag(edge instanceof HTMLElement ? edge : box, down, (dx, dy) => {
      places = {
        ...places,
        box: edge
          ? {
              ...from,
              width: left ? from.width - dx : from.width,
              height: top ? from.height - dy : from.height,
            }
          : { ...from, right: from.right - dx, bottom: from.bottom - dy },
      };
      return true;
    });
  });
}
