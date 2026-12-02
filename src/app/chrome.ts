// Chrome-like browser features for Ama (APP.org, Phase 5):
// - tab context menu (spelling fixes + Add to dictionary, link actions, Copy
//   image, Cut/Copy/Paste/Select all, Inspect), showing only applicable items;
// - shared zoom across all tabs and the strip via C-+, C-=, C--, C-0 (and
//   Ctrl+wheel), persisted in host.dataDir across launches;
// - Electron's built-in spellchecker on non-macOS platforms using
//   host.settings.spellcheck, skipping unknown language codes with a warning;
// - mouse back and forward buttons stepping the tab's navigation history so
//   the frame's popstate steps the active window.

import { randomUUID } from "node:crypto";
import {
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  app,
  type ContextMenuParams,
  clipboard,
  type Event,
  type Input,
  Menu,
  type MenuItemConstructorOptions,
  type MouseInputEvent,
  type Session,
  session,
  shell,
  type WebContents,
} from "electron";
import { errorMessage } from "../shared/errors.ts";
import type { AppHost } from "./host.ts";
import { isExternalWebUrl } from "./rules.ts";

/** File under `host.dataDir` that persists the shared zoom factor. */
export const ZOOM_FILE = "zoom.json";

/** Chrome's preset zoom factors, from 25 % to 500 %. */
export const ZOOM_FACTORS = [
  0.25, 0.33, 0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4,
  5,
] as const;

export const MIN_ZOOM: number = ZOOM_FACTORS[0];
export const MAX_ZOOM: number = ZOOM_FACTORS[ZOOM_FACTORS.length - 1] ?? 5;

/** Tolerance for comparing floating-point zoom factors. */
const ZOOM_EPSILON = 1e-4;

/** Window (ms) in which an `app-command` after a mouse nav event is deduplicated. */
const MOUSE_NAV_DEDUP_MS = 50;

export type ZoomAction = "in" | "out" | "reset";

export interface ZoomKeyInput {
  type: string;
  key: string;
  control: boolean;
  shift: boolean;
  alt: boolean;
  meta: boolean;
}

/**
 * Matches Chrome's zoom shortcuts (`C-+`, `C-=`, `C--`, `C-0`) on `keyDown`.
 * Ignores shifted `-` (`C-_`, Emacs undo) and any chord with Alt or Meta.
 */
export function matchZoomKey(input: ZoomKeyInput): ZoomAction | null {
  if (input.type !== "keyDown") return null;
  if (!input.control || input.alt || input.meta) return null;
  if (input.key === "+" || (!input.shift && input.key === "=")) return "in";
  if (!input.shift && input.key === "-") return "out";
  if (!input.shift && input.key === "0") return "reset";
  return null;
}

/** Steps `current` along Chrome's preset zoom factors, or resets to 1.0. */
export function stepZoomFactor(current: number, action: ZoomAction): number {
  if (action === "reset") return 1;
  if (action === "in") {
    return ZOOM_FACTORS.find((f) => f > current + ZOOM_EPSILON) ?? MAX_ZOOM;
  }
  for (let i = ZOOM_FACTORS.length - 1; i >= 0; i--) {
    const factor = ZOOM_FACTORS[i];
    if (factor !== undefined && factor < current - ZOOM_EPSILON) return factor;
  }
  return MIN_ZOOM;
}

/** Parses `zoom.json` content, clamping to `[MIN_ZOOM, MAX_ZOOM]` or falling back to 1.0. */
export function parseZoomFactor(raw: string): number {
  try {
    const data = JSON.parse(raw) as unknown;
    if (!data || typeof data !== "object") return 1;
    const factor = (data as Record<string, unknown>).factor;
    if (typeof factor !== "number" || !Number.isFinite(factor)) return 1;
    return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, factor));
  } catch {
    return 1;
  }
}

/** Filters configured spellcheck language codes against Electron's available list. */
export function filterSpellcheckLanguages(
  requested: readonly string[],
  available: ReadonlySet<string>,
): { valid: string[]; unknown: string[] } {
  const valid: string[] = [];
  const unknown: string[] = [];
  const seen = new Set<string>();
  for (const lang of requested) {
    if (seen.has(lang)) continue;
    seen.add(lang);
    if (available.has(lang)) {
      valid.push(lang);
    } else {
      unknown.push(lang);
    }
  }
  return { valid, unknown };
}

/** Matches mouse back/forward buttons on Electron 45's `before-mouse-event`. */
export function matchMouseNavButton(
  mouse: Pick<MouseInputEvent, "type" | "button">,
): "back" | "forward" | null {
  // Electron's runtime delivers "back" / "forward" even though electron.d.ts
  // only lists "left" | "middle" | "right".
  const button: string | undefined = mouse.button;
  if (button === "back" || button === "forward") return button;
  return null;
}

/** Minimal context-menu params needed to decide which items apply. */
export interface ContextMenuInput {
  x: number;
  y: number;
  linkURL: string;
  mediaType: string;
  hasImageContents: boolean;
  isEditable: boolean;
  selectionText: string;
  misspelledWord: string;
  dictionarySuggestions: readonly string[];
  editFlags: {
    canCut: boolean;
    canCopy: boolean;
    canPaste: boolean;
    canSelectAll: boolean;
  };
}

/** Callbacks invoked by context-menu items. */
export interface ContextMenuActions {
  replaceMisspelling(word: string): void;
  addToDictionary(word: string): void;
  openLink(url: string): void;
  copyLink(url: string): void;
  copyImage(x: number, y: number): void;
  cut(): void;
  copy(): void;
  paste(): void;
  selectAll(): void;
  inspect(x: number, y: number): void;
}

/** Escapes `&` so dynamic menu labels (like spelling suggestions) are not treated as mnemonics. */
function escapeMenuLabel(text: string): string {
  return text.replaceAll("&", "&&");
}

/**
 * Builds a Chrome-style context menu template containing only the items that
 * apply to what was clicked, separated into logical groups.
 */
export function buildContextMenuTemplate(
  params: ContextMenuInput,
  actions: ContextMenuActions,
): MenuItemConstructorOptions[] {
  const sections: MenuItemConstructorOptions[][] = [];

  if (params.isEditable && params.misspelledWord.length > 0) {
    const spelling: MenuItemConstructorOptions[] = [];
    for (const suggestion of params.dictionarySuggestions) {
      spelling.push({
        label: escapeMenuLabel(suggestion),
        click: () => actions.replaceMisspelling(suggestion),
      });
    }
    spelling.push({
      label: "Add to dictionary",
      click: () => actions.addToDictionary(params.misspelledWord),
    });
    sections.push(spelling);
  }

  if (params.linkURL.length > 0) {
    const link: MenuItemConstructorOptions[] = [];
    if (isExternalWebUrl(params.linkURL)) {
      link.push({
        label: "Open link in browser",
        click: () => actions.openLink(params.linkURL),
      });
    }
    link.push({
      label: "Copy link address",
      click: () => actions.copyLink(params.linkURL),
    });
    sections.push(link);
  }

  if (params.mediaType === "image" && params.hasImageContents) {
    sections.push([
      {
        label: "Copy image",
        click: () => actions.copyImage(params.x, params.y),
      },
    ]);
  }

  if (params.isEditable) {
    sections.push([
      {
        label: "Cut",
        enabled: params.editFlags.canCut,
        click: () => actions.cut(),
      },
      {
        label: "Copy",
        enabled: params.editFlags.canCopy,
        click: () => actions.copy(),
      },
      {
        label: "Paste",
        enabled: params.editFlags.canPaste,
        click: () => actions.paste(),
      },
      {
        label: "Select all",
        enabled: params.editFlags.canSelectAll,
        click: () => actions.selectAll(),
      },
    ]);
  } else if (params.selectionText.length > 0 && params.editFlags.canCopy) {
    sections.push([
      {
        label: "Copy",
        click: () => actions.copy(),
      },
    ]);
  }

  sections.push([
    {
      label: "Inspect",
      click: () => actions.inspect(params.x, params.y),
    },
  ]);

  const template: MenuItemConstructorOptions[] = [];
  for (let i = 0; i < sections.length; i++) {
    if (i > 0) template.push({ type: "separator" });
    const section = sections[i];
    if (section) template.push(...section);
  }
  return template;
}

/** Event payload emitted on `host.events` ("context-menu") before popping up the menu. */
export interface ContextMenuEventDetail {
  menu: Menu;
  params: ContextMenuParams;
  preventPopup: () => void;
}

/** Attaches context menu, shared zoom, spellcheck, and mouse history navigation to `host`. */
export function attachChrome(host: AppHost, signal: AbortSignal): void {
  const tabSession = session.fromPartition(host.partition);
  const wired = new WeakSet<WebContents>();
  const trackedTabs = new Set<WebContents>();
  let zoomFactor = loadZoomFactor(host.dataDir);
  let lastMouseNavAt = 0;

  configureSpellcheck(tabSession, host.settings.spellcheck);

  signal.addEventListener(
    "abort",
    () => {
      trackedTabs.clear();
    },
    { once: true },
  );

  function applyZoomTo(wc: WebContents): void {
    if (wc.isDestroyed()) return;
    if (Math.abs(wc.getZoomFactor() - zoomFactor) > ZOOM_EPSILON) {
      wc.setZoomFactor(zoomFactor);
    }
  }

  function applyZoomToAll(): void {
    applyZoomTo(host.strip.webContents);
    for (const view of host.views.values()) {
      applyZoomTo(view.webContents);
    }
    for (const wc of trackedTabs) {
      applyZoomTo(wc);
    }
  }

  function setZoom(next: number): void {
    zoomFactor = next;
    applyZoomToAll();
    saveZoomFactor(host.dataDir, zoomFactor);
  }

  function wireZoom(
    wc: WebContents,
    on: <Args extends unknown[]>(
      event: string,
      listener: (...args: Args) => void,
    ) => void,
    guard?: () => boolean,
  ): void {
    applyZoomTo(wc);

    const reapply = () => {
      if (guard && !guard()) return;
      applyZoomTo(wc);
    };
    on("dom-ready", reapply);
    on("did-navigate", reapply);
    on("did-finish-load", reapply);

    on("before-input-event", (event: Event, input: Input) => {
      if (guard && !guard()) return;
      const action = matchZoomKey(input);
      if (!action) return;
      event.preventDefault();
      setZoom(stepZoomFactor(zoomFactor, action));
    });

    on("zoom-changed", (_event: Event, direction: "in" | "out") => {
      if (guard && !guard()) return;
      setZoom(stepZoomFactor(zoomFactor, direction));
    });
  }

  function wireStrip(wc: WebContents): void {
    if (wired.has(wc) || wc.isDestroyed()) return;
    wired.add(wc);
    const on = <Args extends unknown[]>(
      event: string,
      listener: (...args: Args) => void,
    ) => {
      host.on(wc, event, listener);
    };
    wireZoom(wc, on);
  }

  function wireTab(wc: WebContents): void {
    if (wired.has(wc) || wc.isDestroyed()) return;
    wired.add(wc);
    trackedTabs.add(wc);

    const cleanups: (() => void)[] = [];
    const on = <Args extends unknown[]>(
      event: string,
      listener: (...args: Args) => void,
    ) => {
      cleanups.push(host.on(wc, event, listener));
    };

    on("destroyed", () => {
      trackedTabs.delete(wc);
      for (const cleanup of cleanups.splice(0)) cleanup();
    });

    const isTab = () => isTabWebContents(host, wc);
    wireZoom(wc, on, isTab);

    on("context-menu", (_event: Event, params: ContextMenuParams) => {
      if (wc.isDestroyed() || !isTab()) return;
      const template = buildContextMenuTemplate(params, {
        replaceMisspelling: (word) => {
          if (!wc.isDestroyed()) wc.replaceMisspelling(word);
        },
        addToDictionary: (word) => {
          if (!wc.isDestroyed()) {
            wc.session.addWordToSpellCheckerDictionary(word);
          }
        },
        openLink: (url) => {
          if (isExternalWebUrl(url)) void shell.openExternal(url);
        },
        copyLink: (url) => {
          clipboard.writeText(url);
        },
        copyImage: (x, y) => {
          if (!wc.isDestroyed()) wc.copyImageAt(x, y);
        },
        cut: () => {
          if (!wc.isDestroyed()) wc.cut();
        },
        copy: () => {
          if (!wc.isDestroyed()) wc.copy();
        },
        paste: () => {
          if (!wc.isDestroyed()) wc.paste();
        },
        selectAll: () => {
          if (!wc.isDestroyed()) wc.selectAll();
        },
        inspect: (x, y) => {
          if (!wc.isDestroyed()) wc.inspectElement(x, y);
        },
      });

      const menu = Menu.buildFromTemplate(template);
      let popupPrevented = false;
      const detail: ContextMenuEventDetail = {
        menu,
        params,
        preventPopup: () => {
          popupPrevented = true;
        },
      };
      host.events.emit("context-menu", detail);

      if (!popupPrevented && !host.window.isDestroyed()) {
        menu.popup({
          window: host.window,
          frame: params.frame ?? undefined,
          sourceType: params.menuSourceType,
        });
      }
    });

    on("before-mouse-event", (event: Event, mouse: MouseInputEvent) => {
      const direction = matchMouseNavButton(mouse);
      if (!direction || !isTab()) return;
      event.preventDefault();
      if (mouse.type === "mouseDown") {
        lastMouseNavAt = Date.now();
        stepHistory(wc, direction);
      }
    });
  }

  // Fallback for OS/window-manager app commands (e.g. X11 button 8/9 or
  // XF86Back/XF86Forward routed to the window rather than WebContents).
  host.on(host.window, "app-command", (_event: Event, command: string) => {
    if (command !== "browser-backward" && command !== "browser-forward") {
      return;
    }
    if (Date.now() - lastMouseNavAt < MOUSE_NAV_DEDUP_MS) return;
    const selectedId = host.tabs.selectedId;
    if (!selectedId) return;
    const view = host.views.get(selectedId);
    if (!view) return;
    stepHistory(
      view.webContents,
      command === "browser-backward" ? "back" : "forward",
    );
  });

  // Wire the strip, any already-open tabs (e.g. across a live logic swap), and
  // every tab created later in the shared tab session.
  wireStrip(host.strip.webContents);
  for (const view of host.views.values()) {
    wireTab(view.webContents);
  }
  host.on(app, "web-contents-created", (_event: Event, wc: WebContents) => {
    if (wc === host.strip.webContents) return;
    if (wc.session !== tabSession) return;
    wireTab(wc);
  });
}

function isTabWebContents(host: AppHost, wc: WebContents): boolean {
  for (const view of host.views.values()) {
    if (view.webContents === wc) return true;
  }
  return false;
}

function stepHistory(wc: WebContents, direction: "back" | "forward"): void {
  if (wc.isDestroyed()) return;
  // Use goToOffset rather than goBack/goForward so Chromium's history
  // manipulation intervention does not skip pushState entries added by
  // frame.ts after async callbacks (matching history.back/forward).
  const offset = direction === "back" ? -1 : 1;
  if (wc.navigationHistory.canGoToOffset(offset)) {
    wc.navigationHistory.goToOffset(offset);
  }
}

function configureSpellcheck(
  tabSession: Session,
  requested: readonly string[],
): void {
  // macOS uses the system spellchecker, which detects languages automatically.
  if (process.platform === "darwin") return;
  const available = new Set(tabSession.availableSpellCheckerLanguages);
  const { valid, unknown } = filterSpellcheckLanguages(requested, available);
  for (const lang of unknown) {
    console.warn(`ama app: skipping unknown spellcheck language "${lang}"`);
  }
  tabSession.setSpellCheckerEnabled(valid.length > 0);
  tabSession.setSpellCheckerLanguages(valid);
}

function loadZoomFactor(dataDir: string): number {
  try {
    return parseZoomFactor(readFileSync(join(dataDir, ZOOM_FILE), "utf8"));
  } catch {
    return 1;
  }
}

function saveZoomFactor(dataDir: string, factor: number): void {
  const filePath = join(dataDir, ZOOM_FILE);
  const tmp = `${filePath}.${randomUUID()}.tmp`;
  try {
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(tmp, JSON.stringify({ factor }));
    renameSync(tmp, filePath);
  } catch (err) {
    console.error(`ama app: failed to save zoom factor: ${errorMessage(err)}`);
    try {
      rmSync(tmp, { force: true });
    } catch {
      // Ignore cleanup failure.
    }
  }
}
