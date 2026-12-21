// A page whose code changed takes the new code (BRIEF.org, "The pages across
// an apply").
// Each page stream names the hashes of the page's script and stylesheet
// (src/server/page-streams.ts), and the page compares them with the hashes
// of the files that it runs:
//
// - The script changed: the page waits for a pause, which is PAUSE_MS
//   without a key, a click, or input, with no send in flight, and after the
//   restore of the last reload (restored). Then it
//   saves a snapshot of its state in sessionStorage and reloads, and the new
//   code restores the snapshot.
// - Only the stylesheet changed: the page swaps the stylesheet's address,
//   and nothing reloads.
//
// The snapshot has parts, which the modules that own the state save
// (saveOnReload) and read back (savedPart), and the focus with its cursor.
// It has a version too: new code drops a snapshot whose version it does not
// know, so a change to a part's shape changes VERSION. A reload still loses
// the undo history of the prompt box, the kill ring, a running search, and a
// suggestion that shows.

import type { PageCode } from "../server/page-streams.ts";
import { timerMs } from "./timers.ts";

const VERSION = 1;
const SNAPSHOT = "ama-reload";
/**
 * How long a page waits without a key, a click, or input before it reloads.
 * Long enough for a pause between words, short enough that new code shows
 * soon after typing stops.
 */
const PAUSE_MS = 2_000;

/** The hex SHA-256 of one of the page's files, or null when the page cannot read it. */
async function hashOf(url: string | undefined): Promise<string | null> {
  if (!url) return null;
  try {
    // The browser has the file: the server marks its bundle immutable.
    const res = await fetch(url);
    if (!res.ok) return null;
    const digest = await crypto.subtle.digest(
      "SHA-256",
      await res.arrayBuffer(),
    );
    return [...new Uint8Array(digest)]
      .map((byte) => byte.toString(16).padStart(2, "0"))
      .join("");
  } catch {
    return null;
  }
}

const stylesheet = () =>
  document.querySelector<HTMLLinkElement>('link[rel="stylesheet"]');

/** The hashes of the files that the page runs. */
const running = {
  script: hashOf(
    document.querySelector<HTMLScriptElement>('script[type="module"][src]')
      ?.src,
  ),
  style: hashOf(stylesheet()?.href),
};

/** The hash of the page's script, which its streams name to the server. */
export const runningScript = running.script;

/** The stylesheet that the server named last. A sheet that loads after a newer one was named goes. */
let latestStyle = "";

/** Takes the code that the server serves now, from a stream's event "code". */
export async function takeCode(code: PageCode): Promise<void> {
  latestStyle = code.styleUrl;
  const [script, style] = await Promise.all([running.script, running.style]);
  // A page that cannot hash its script cannot tell, and stays.
  if (script !== null && script !== code.script) reloadAtPause();
  else if (style !== null && style !== code.style) swapStylesheet(code);
}

/**
 * Loads the new stylesheet after the others, so the page never shows
 * without one, and removes the others once it loaded. A sheet that does not
 * load leaves the old hash, so the next event tries again.
 */
function swapStylesheet(code: PageCode): void {
  const sheets = () => [
    ...document.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]'),
  ];
  const last = sheets().at(-1);
  if (!last || sheets().some((s) => s.getAttribute("href") === code.styleUrl))
    return;
  const next = last.cloneNode() as HTMLLinkElement;
  next.href = code.styleUrl;
  next.onload = () => {
    if (latestStyle !== code.styleUrl) {
      next.remove();
      return;
    }
    running.style = Promise.resolve(code.style);
    for (const sheet of sheets()) if (sheet !== next) sheet.remove();
  };
  next.onerror = () => next.remove();
  last.after(next);
}

// ---------------------------------------------------------------------------
// The pause

let lastInput = performance.now();
for (const type of ["keydown", "pointerdown", "input"]) {
  addEventListener(
    type,
    () => {
      lastInput = performance.now();
    },
    { capture: true, passive: true },
  );
}
/** The sends and restores that run: the page does not reload meanwhile. */
let holds = 0;
let reloading = false;
let timer: ReturnType<typeof setTimeout> | undefined;

function reloadAtPause(): void {
  reloading = true;
  tryReload();
}

function tryReload(): void {
  clearTimeout(timer);
  if (!reloading || holds > 0) return;
  const wait = lastInput + timerMs("reloadPause", PAUSE_MS) - performance.now();
  if (wait > 0) {
    timer = setTimeout(tryReload, wait);
    return;
  }
  saveSnapshot();
  location.reload();
}

/**
 * Runs a send, during which the page does not reload. The reload waits one
 * task more, so that the caller takes the send's answer first.
 */
export async function withoutReload<T>(work: () => Promise<T>): Promise<T> {
  holds++;
  try {
    return await work();
  } finally {
    holds--;
    setTimeout(tryReload);
  }
}

// ---------------------------------------------------------------------------
// The snapshot

const savers = new Map<string, () => unknown>();

/**
 * Names a part of the snapshot and how to save it, until `signal` aborts,
 * as a buffer's signal does when the buffer goes (frame.ts).
 */
export function saveOnReload(
  name: string,
  save: () => unknown,
  signal?: AbortSignal,
): void {
  savers.set(name, save);
  signal?.addEventListener("abort", () => {
    if (savers.get(name) === save) savers.delete(name);
  });
}

/** Writes the reload snapshot into sessionStorage, for a live reload or Ama's quit capture. */
export function saveSnapshot(): void {
  const parts: Record<string, unknown> = { focus: focusPlace() };
  for (const [name, save] of savers) {
    try {
      parts[name] = save();
    } catch (err) {
      console.error(`could not save ${name} for the reload`, err);
    }
  }
  const snapshot = { version: VERSION, path: here(), parts };
  try {
    sessionStorage.setItem(SNAPSHOT, JSON.stringify(snapshot));
  } catch {
    // Storage is unavailable: the page reloads as a plain reload does.
  }
}

const here = () => location.pathname + location.search;

/** The parts that the reload before this load saved. Read once, so a later load starts afresh. */
const saved: Record<string, unknown> = (() => {
  try {
    const text = sessionStorage.getItem(SNAPSHOT);
    sessionStorage.removeItem(SNAPSHOT);
    const snapshot = JSON.parse(text ?? "null");
    if (snapshot?.version !== VERSION || snapshot.path !== here()) return {};
    return snapshot.parts ?? {};
  } catch {
    return {};
  }
})();

/**
 * A page with a snapshot holds the next reload from its load until it
 * restored the snapshot, so that the next snapshot has all of it. A page
 * whose restore never comes, such as one whose agent went, lets go after
 * RESTORE_MS.
 */
let restoring = Object.keys(saved).length > 0;
const RESTORE_MS = 30_000;
if (restoring) {
  holds++;
  setTimeout(restored, RESTORE_MS);
}

/** Ends the hold of the snapshot on the next reload: the page restored it. */
export function restored(): void {
  if (!restoring) return;
  restoring = false;
  holds--;
  setTimeout(tryReload);
}

/** A part that the last reload saved, or undefined. */
export function savedPart<T>(name: string): T | undefined {
  return saved[name] as T | undefined;
}

/** A part that the last reload saved, for its first reader only, or undefined. */
export function takePart<T>(name: string): T | undefined {
  const part = saved[name] as T | undefined;
  delete saved[name];
  return part;
}

/**
 * The focused element, by the nearest element with an ID and its place
 * among that element's elements of its tag, with the cursor of a text field.
 */
interface FocusPlace {
  id: string;
  tag: string;
  /** -1 for the element with the ID itself. */
  index: number;
  start: number | null;
  end: number | null;
  direction: "forward" | "backward" | "none" | null;
}

function focusPlace(): FocusPlace | null {
  const focused = document.activeElement;
  if (!focused || focused === document.body) return null;
  const anchor = focused.id ? focused : focused.parentElement?.closest("[id]");
  if (!anchor) return null;
  const field =
    focused instanceof HTMLInputElement ||
    focused instanceof HTMLTextAreaElement
      ? focused
      : null;
  return {
    id: anchor.id,
    tag: focused.tagName,
    index:
      anchor === focused
        ? -1
        : [...anchor.querySelectorAll(focused.tagName)].indexOf(focused),
    start: field?.selectionStart ?? null,
    end: field?.selectionEnd ?? null,
    direction: field?.selectionDirection ?? null,
  };
}

/**
 * The element of the ID `id` in the buffer of `root`, or else one outside
 * every buffer, such as a dialog of the frame. Two buffers of one page hold
 * the same IDs (frame.ts), so another buffer's element never counts.
 */
export function inBuffer(root: HTMLElement, id: string): HTMLElement | null {
  const own = root.querySelector<HTMLElement>(`#${CSS.escape(id)}`);
  if (own) return own;
  const found = document.getElementById(id);
  return found?.closest(".buffer") ? null : found;
}

/** Puts the focus and the cursor back where the last reload found them, in the buffer of `root`. */
export function restoreFocus(root: HTMLElement): void {
  const place = savedPart<FocusPlace | null>("focus");
  if (!place) return;
  const anchor = inBuffer(root, place.id);
  const target =
    place.index < 0 ? anchor : anchor?.querySelectorAll(place.tag)[place.index];
  if (!(target instanceof HTMLElement)) return;
  target.focus({ preventScroll: true });
  if (place.start === null || !("setSelectionRange" in target)) return;
  try {
    (target as HTMLInputElement).setSelectionRange(
      place.start,
      place.end,
      place.direction ?? undefined,
    );
  } catch {
    // A field without a cursor, such as a checkbox.
  }
}

/** The value and the check of a form field. */
export interface Field {
  value: string;
  checked: boolean;
}

const fields = (root: Element) => [
  ...root.querySelectorAll<
    HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement
  >("input, textarea, select"),
];

/** The fields of an element, in their order, as fillFields takes them. */
export function fieldsOf(root: Element): Field[] {
  return fields(root).map((field) => ({
    value: field.value,
    checked: field instanceof HTMLInputElement && field.checked,
  }));
}

/**
 * Gives the fields of an element the values of fieldsOf, while they are
 * the same fields. Each field that changes gets the events of a change by
 * hand, so the page's own listeners follow.
 */
export function fillFields(root: Element, values: Field[]): void {
  const now = fields(root);
  if (now.length !== values.length) return;
  now.forEach((field, i) => {
    const { value, checked } = values[i] as Field;
    const box =
      field instanceof HTMLInputElement &&
      (field.type === "checkbox" || field.type === "radio");
    if (box ? field.checked === checked : field.value === value) return;
    if (box) field.checked = checked;
    else field.value = value;
    field.dispatchEvent(new Event("input", { bubbles: true }));
    field.dispatchEvent(new Event("change", { bubbles: true }));
  });
}
