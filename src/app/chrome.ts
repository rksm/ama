// Chrome-like browser features for Ama (BRIEF.org, "Links, navigation,
// permissions, and Chrome features"):
// - tab context menu (spelling fixes + Add to dictionary, link actions, Copy
//   image, Cut/Copy/Paste/Select all, Inspect), showing only applicable items;
// - shared zoom across all tabs via C-+, C-=, C--, C-0 (and Ctrl+wheel),
//   accepted from every tab and from the strip while keeping the strip at
//   100 %, persisted in host.dataDir across launches;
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
  type WebContentsView,
} from "electron";
import { errorMessage } from "../shared/errors.ts";
import type { AppHost } from "./host.ts";
import { isExternalWebUrl } from "./rules.ts";

/** File under `host.dataDir` that persists the shared zoom factor. */
const ZOOM_FILE = "zoom.json";

/** Chrome's preset zoom factors, from 25 % to 500 %. */
const ZOOM_FACTORS = [
  0.25, 0.33, 0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4,
  5,
] as const;

const MIN_ZOOM: number = ZOOM_FACTORS[0];
const MAX_ZOOM: number = ZOOM_FACTORS[ZOOM_FACTORS.length - 1] ?? 5;

/** Tolerance for comparing floating-point zoom factors. */
const ZOOM_EPSILON = 1e-4;

type ZoomAction = "in" | "out" | "reset";

/**
 * Matches Chrome's zoom shortcuts (`C-+`, `C-=`, `C--`, `C-0`) on `keyDown`.
 * Ignores shifted `-` (`C-_`, Emacs undo) and any chord with Alt or Meta.
 */
function matchZoomKey(input: Input): ZoomAction | null {
  if (input.type !== "keyDown") return null;
  if (!input.control || input.alt || input.meta) return null;
  if (input.key === "+" || (!input.shift && input.key === "=")) return "in";
  if (!input.shift && input.key === "-") return "out";
  if (!input.shift && input.key === "0") return "reset";
  return null;
}

/** Steps `current` along Chrome's preset zoom factors, or resets to 1.0. */
function stepZoomFactor(current: number, action: ZoomAction): number {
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
function parseZoomFactor(raw: string): number {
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
function filterSpellcheckLanguages(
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
function matchMouseNavButton(
  mouse: MouseInputEvent,
): "back" | "forward" | null {
  // Electron's runtime delivers "back" / "forward" even though electron.d.ts
  // only lists "left" | "middle" | "right".
  const button: string | undefined = mouse.button;
  if (button === "back" || button === "forward") return button;
  return null;
}

/** Escapes `&` so dynamic menu labels (like spelling suggestions) are not treated as mnemonics. */
function escapeMenuLabel(text: string): string {
  return text.replaceAll("&", "&&");
}

/**
 * Builds a Chrome-style context menu template containing only the items that
 * apply to what was clicked, separated into logical groups.
 */
function buildContextMenuTemplate(
  params: ContextMenuParams,
  wc: WebContents,
): MenuItemConstructorOptions[] {
  const sections: MenuItemConstructorOptions[][] = [];

  if (params.isEditable && params.misspelledWord.length > 0) {
    const spelling: MenuItemConstructorOptions[] = [];
    for (const suggestion of params.dictionarySuggestions) {
      spelling.push({
        label: escapeMenuLabel(suggestion),
        click: () => {
          if (!wc.isDestroyed()) wc.replaceMisspelling(suggestion);
        },
      });
    }
    spelling.push({
      label: "Add to dictionary",
      click: () => {
        if (!wc.isDestroyed()) {
          wc.session.addWordToSpellCheckerDictionary(params.misspelledWord);
        }
      },
    });
    sections.push(spelling);
  }

  if (params.linkURL.length > 0) {
    const link: MenuItemConstructorOptions[] = [];
    if (isExternalWebUrl(params.linkURL)) {
      link.push({
        label: "Open link in browser",
        click: () => {
          void shell.openExternal(params.linkURL);
        },
      });
    }
    link.push({
      label: "Copy link address",
      click: () => {
        clipboard.writeText(params.linkURL);
      },
    });
    sections.push(link);
  }

  if (params.mediaType === "image" && params.hasImageContents) {
    sections.push([
      {
        label: "Copy image",
        click: () => {
          if (!wc.isDestroyed()) wc.copyImageAt(params.x, params.y);
        },
      },
    ]);
  }

  if (params.isEditable) {
    sections.push([
      {
        label: "Cut",
        enabled: params.editFlags.canCut,
        click: () => {
          if (!wc.isDestroyed()) wc.cut();
        },
      },
      {
        label: "Copy",
        enabled: params.editFlags.canCopy,
        click: () => {
          if (!wc.isDestroyed()) wc.copy();
        },
      },
      {
        label: "Paste",
        enabled: params.editFlags.canPaste,
        click: () => {
          if (!wc.isDestroyed()) wc.paste();
        },
      },
      {
        label: "Select all",
        enabled: params.editFlags.canSelectAll,
        click: () => {
          if (!wc.isDestroyed()) wc.selectAll();
        },
      },
    ]);
  } else if (params.selectionText.length > 0 && params.editFlags.canCopy) {
    sections.push([
      {
        label: "Copy",
        click: () => {
          if (!wc.isDestroyed()) wc.copy();
        },
      },
    ]);
  }

  sections.push([
    {
      label: "Inspect",
      click: () => {
        if (!wc.isDestroyed()) wc.inspectElement(params.x, params.y);
      },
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

/** Attaches context menu, shared zoom, spellcheck, and mouse history navigation to `host`. */
export function attachChrome(host: AppHost, _signal: AbortSignal): void {
  const tabSession = session.fromPartition(host.partition);
  const wired = new WeakSet<WebContents>();
  let zoomFactor = loadZoomFactor(host.dataDir);

  configureSpellcheck(tabSession, host.settings.spellcheck);

  function applyZoomTo(wc: WebContents): void {
    if (wc.isDestroyed()) return;
    if (Math.abs(wc.getZoomFactor() - zoomFactor) > ZOOM_EPSILON) {
      wc.setZoomFactor(zoomFactor);
    }
  }

  function applyZoomToAll(): void {
    for (const view of host.views.values()) {
      applyZoomTo(view.webContents);
    }
  }

  function setZoom(next: number): void {
    zoomFactor = next;
    applyZoomToAll();
    saveZoomFactor(host.dataDir, zoomFactor);
  }

  function wireZoomInput(
    on: <Args extends unknown[]>(
      event: string,
      listener: (...args: Args) => void,
    ) => void,
    guard?: () => boolean,
  ): void {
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

  function wireZoom(
    wc: WebContents,
    on: <Args extends unknown[]>(
      event: string,
      listener: (...args: Args) => void,
    ) => void,
    guard?: () => boolean,
  ): void {
    if (!guard || guard()) applyZoomTo(wc);

    const reapply = () => {
      if (guard && !guard()) return;
      applyZoomTo(wc);
    };
    on("dom-ready", reapply);
    on("did-navigate", reapply);
    on("did-finish-load", reapply);

    wireZoomInput(on, guard);
  }

  function wireStrip(wc: WebContents): void {
    if (wired.has(wc) || wc.isDestroyed()) return;
    wired.add(wc);
    // Keep the strip at 100 % (fixed height), while still accepting zoom keys.
    if (Math.abs(wc.getZoomFactor() - 1) > ZOOM_EPSILON) {
      wc.setZoomFactor(1);
    }
    const on = <Args extends unknown[]>(
      event: string,
      listener: (...args: Args) => void,
    ) => {
      host.on(wc, event, listener);
    };
    wireZoomInput(on);
  }

  function wireTab(wc: WebContents): void {
    if (wired.has(wc) || wc.isDestroyed()) return;
    wired.add(wc);

    const cleanups: (() => void)[] = [];
    const on = <Args extends unknown[]>(
      event: string,
      listener: (...args: Args) => void,
    ) => {
      cleanups.push(host.on(wc, event, listener));
    };

    on("destroyed", () => {
      for (const cleanup of cleanups.splice(0)) cleanup();
    });

    const isTab = () => findTabView(host, wc) !== undefined;
    wireZoom(wc, on, isTab);

    on("context-menu", (_event: Event, params: ContextMenuParams) => {
      if (wc.isDestroyed() || host.window.isDestroyed()) return;
      const view = findTabView(host, wc);
      if (!view) return;
      const template = buildContextMenuTemplate(params, wc);
      const pos =
        params.menuSourceType === "keyboard"
          ? {
              x: Math.round(view.getBounds().x + params.x),
              y: Math.round(view.getBounds().y + params.y),
            }
          : {};
      Menu.buildFromTemplate(template).popup({
        window: host.window,
        frame: params.frame ?? undefined,
        sourceType: params.menuSourceType,
        ...pos,
      });
    });

    // Handle mouse back/forward on before-mouse-event only (not app-command,
    // which Electron emits 2 ms earlier on Linux and would step twice).
    // Calling preventDefault() suppresses Chromium's default mouse-back
    // navigation so each click steps exactly once on mouseDown.
    on("before-mouse-event", (event: Event, mouse: MouseInputEvent) => {
      const direction = matchMouseNavButton(mouse);
      if (!direction || !isTab()) return;
      event.preventDefault();
      if (mouse.type === "mouseDown") {
        stepHistory(wc, direction);
      }
    });
  }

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

function findTabView(
  host: AppHost,
  wc: WebContents,
): WebContentsView | undefined {
  for (const view of host.views.values()) {
    if (view.webContents === wc) return view;
  }
  return undefined;
}

function stepHistory(wc: WebContents, direction: "back" | "forward"): void {
  if (wc.isDestroyed()) return;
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
