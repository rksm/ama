// The floating panel: one agent's conversation page, in a frame that floats
// over every page of the dashboard, such as a meta agent's while Robert
// looks at the app that it changes. The overview picks the agent; the
// panel's state lives in localStorage, so the panel follows Robert from page
// to page and through a reload. A page inside the panel shows no panel of
// its own.

import { esc, ICONS } from "./html.ts";
import type { PaletteEntry } from "./palette.ts";

const SAVED_FLOAT = "ama-float";

interface Float {
  /** The conversation page's path, such as /agents/storm/abc. */
  url: string;
  title: string;
  open: boolean;
  left: number;
  top: number;
  width: number;
  height: number;
}

let float: Float | null = readFloat();
let panel: HTMLElement | null = null;

/** The saved panel, or null for one that is missing or not a page of this dashboard. */
function readFloat(): Float | null {
  try {
    const saved = JSON.parse(localStorage.getItem(SAVED_FLOAT) ?? "null");
    // Only a path on this server: the frame runs with the page's rights.
    if (typeof saved?.url !== "string" || !saved.url.startsWith("/agents/"))
      return null;
    return saved as Float;
  } catch {
    return null;
  }
}

function save(): void {
  localStorage.setItem(SAVED_FLOAT, JSON.stringify(float));
}

/** Shows the saved panel, when it is open. Call it once per page. */
export function startFloat(): void {
  if (window.top !== window.self) return;
  render();
  window.addEventListener("resize", render);
  // Another tab that changes the panel changes it here too.
  window.addEventListener("storage", (e) => {
    if (e.key !== SAVED_FLOAT) return;
    float = readFloat();
    render();
  });
}

/** Opens an agent's conversation page in the panel. */
export function floatConversation(url: string, title: string): void {
  const width = Math.min(560, innerWidth - 32);
  const height = Math.min(720, innerHeight - 32);
  const place = float ?? {
    left: innerWidth - width - 16,
    top: innerHeight - height - 16,
    width,
    height,
  };
  float = { ...place, url, title, open: true };
  save();
  render();
}

/** The palette's entries that show or hide the panel. */
export function floatEntries(): PaletteEntry[] {
  if (!float || window.top !== window.self) return [];
  return float.open
    ? [{ label: "Hide the floating panel", run: () => setOpen(false) }]
    : [
        {
          label: `Show the floating panel: ${float.title}`,
          run: () => setOpen(true),
        },
      ];
}

function setOpen(open: boolean): void {
  if (float) float.open = open;
  save();
  render();
}

/** Builds the panel anew from the saved state, or removes it. */
function render(): void {
  if (!float?.open) {
    panel?.remove();
    panel = null;
    return;
  }
  // The same page keeps its frame, so that a move does not load it again.
  const frame = panel?.querySelector("iframe");
  if (!panel || frame?.getAttribute("src") !== float.url) {
    panel?.remove();
    panel = document.createElement("aside");
    panel.className = "float";
    panel.innerHTML = `<header><span class="float-title"></span><a class="float-open" title="Open the page" href="${esc(float.url)}">open</a><button type="button" class="icon" title="Hide" aria-label="Hide"><svg viewBox="0 0 24 24" aria-hidden="true">${ICONS.close}</svg></button></header><iframe src="${esc(float.url)}" title="${esc(float.title)}"></iframe><div class="float-resize" title="Resize"></div>`;
    document.body.append(panel);
    wire(panel);
  }
  part(panel, ".float-title").textContent = float.title;
  place(panel, float);
}

/** Keeps the panel inside the window, at least its header. */
function place(panel: HTMLElement, f: Float): void {
  f.width = Math.max(240, Math.min(f.width, innerWidth));
  f.height = Math.max(160, Math.min(f.height, innerHeight));
  f.left = Math.max(0, Math.min(f.left, innerWidth - f.width));
  f.top = Math.max(0, Math.min(f.top, innerHeight - 32));
  Object.assign(panel.style, {
    left: `${f.left}px`,
    top: `${f.top}px`,
    width: `${f.width}px`,
    height: `${f.height}px`,
  });
}

/**
 * The header moves the panel, the corner resizes it, and the X hides it. The
 * link opens the page itself, without the panel.
 */
function wire(panel: HTMLElement): void {
  part(panel, "button").addEventListener("click", () => setOpen(false));
  part(panel, ".float-open").addEventListener("click", () => setOpen(false));
  drag(part(panel, "header"), (f, dx, dy) => {
    f.left += dx;
    f.top += dy;
  });
  drag(part(panel, ".float-resize"), (f, dx, dy) => {
    f.width += dx;
    f.height += dy;
  });
}

/** A part of the panel, which render's markup always has. */
const part = (panel: HTMLElement, selector: string) =>
  panel.querySelector(selector) as HTMLElement;

/**
 * Lets the pointer drag the handle, changing the panel by each move. The
 * frame takes no pointer events meanwhile, so a quick move over it does not
 * lose the drag.
 */
function drag(
  handle: HTMLElement,
  change: (f: Float, dx: number, dy: number) => void,
): void {
  handle.addEventListener("pointerdown", (down) => {
    if ((down.target as HTMLElement).closest("a, button")) return;
    down.preventDefault();
    handle.setPointerCapture(down.pointerId);
    panel?.classList.add("dragging");
    let x = down.clientX;
    let y = down.clientY;
    const move = (e: PointerEvent) => {
      if (!float || !panel) return;
      change(float, e.clientX - x, e.clientY - y);
      x = e.clientX;
      y = e.clientY;
      place(panel, float);
    };
    const up = () => {
      handle.removeEventListener("pointermove", move);
      panel?.classList.remove("dragging");
      save();
    };
    handle.addEventListener("pointermove", move);
    handle.addEventListener("pointerup", up, { once: true });
    handle.addEventListener("pointercancel", up, { once: true });
  });
}
