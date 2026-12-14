// The app's live logic (BRIEF.org, "The app's logic"). Served by the backend and
// swapped in place without restarting Ama, so all persistent state lives on
// `host` as plain data and every listener/handler ends when `signal` aborts.

import { randomUUID } from "node:crypto";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  app,
  ClipboardItem,
  clipboard,
  type Event,
  type Input,
  type InputEvent,
  type IpcMainEvent,
  type IpcMainInvokeEvent,
  ipcMain,
  Menu,
  type MenuItemConstructorOptions,
  nativeTheme,
  type Session,
  session,
  shell,
  WebContentsView,
  type WebContentsWillNavigateEventParams,
  type WebContentsWillRedirectEventParams,
} from "electron";
import {
  type AppCommand,
  IPC,
  RESTORED_KEY,
  type SavedStorage,
  type TabMarks,
} from "../shared/app.ts";
import { attachChrome } from "./chrome.ts";
import {
  type AppHost,
  MAC_TRAFFIC_LIGHT_INSET,
  PAGE_BACKGROUND,
  type ResolvedTheme,
  STRIP_HEIGHT,
  STRIP_IPC,
  titleBarOverlayOptions,
} from "./host.ts";
import { APP_ID_SYMBOL, installAppLogCapture } from "./logs.ts";
import { installMenu } from "./menu.ts";
import {
  checkStripSender,
  checkTabSender,
  isAllowedPermission,
  isDashboardUrl,
  isExternalWebUrl,
  isSavedStorage,
  markdownFileName,
  matchOfflineKey,
  resolveDashboardAddress,
  visitOf,
} from "./rules.ts";
import {
  buildSavedSession,
  readSessionSync,
  restoreSessionState,
  sessionFilePath,
  stripRestoredFlag,
  withRestoredFlag,
  writeSession,
} from "./session.ts";
import { offlinePageUrl, type StripState, stripPageUrl } from "./strip.ts";
import {
  closeTab,
  closeTabs,
  moveTab,
  moveTabTo,
  openTab,
  reopenTab,
  selectedTab,
  selectTab,
  type TabData,
  tabList,
  updateTab,
} from "./tabs.ts";

export { NEEDS } from "./needs.ts";

/**
 * How often a failed tab probes the backend before reloading (BRIEF.org,
 * "Links, navigation, permissions, and Chrome features").
 */
const RETRY_MS = 2_000;
/** Maximum time to wait for a tab's sessionStorage capture during normal saves. */
const CAPTURE_MS = 500;
/**
 * Maximum time to wait for a tab's snapshot + storage capture on quit
 * (BRIEF.org, "App sessions").
 */
const QUIT_SNAPSHOT_MS = 2_000;
/**
 * Minimum interval between debounced session saves triggered by `saved`
 * (BRIEF.org, "App sessions").
 */
const SAVE_DEBOUNCE_MS = 1_000;
/** How recently a tab must have seen user input for `window.open` to take effect (matches Chrome's 5 s transient activation). */
const USER_GESTURE_MS = 5_000;
/** HTTP gateway/unavailability statuses treated as "backend down" (e.g. 502 from tailscale serve). */
const OFFLINE_HTTP_STATUSES = new Set([502, 503, 504]);

const GESTURE_INPUT_TYPES = new Set<InputEvent["type"]>([
  "mouseDown",
  "mouseUp",
  "rawKeyDown",
  "keyDown",
  "gestureTap",
  "touchStart",
  "pointerDown",
]);

const APP_FALLBACK_ID_SYMBOL = Symbol.for("ama.app.fallbackId");

/**
 * Reads the bootstrap's appId from globalThis (set by bootstrap.ts or an eval
 * handshake), or caches a fallback ID for older bootstrap 2 processes.
 * lessismore: an older bootstrap 2 process keeps its appId private, so its
 * uploads arrive under a fallback ID rather than matching its /api/app/events
 * stream. Revisit when the server sends the app ID through the eval handshake
 * or when BOOTSTRAP rises to 3.
 */
function resolveAppId(): string {
  const g = globalThis as Record<symbol, unknown>;
  const existing = g[APP_ID_SYMBOL];
  if (typeof existing === "string" && existing.length > 0) return existing;
  const fallback = g[APP_FALLBACK_ID_SYMBOL];
  if (typeof fallback === "string" && fallback.length > 0) return fallback;
  const generated = randomUUID().slice(0, 8);
  g[APP_FALLBACK_ID_SYMBOL] = generated;
  return generated;
}

/** Attaches the logic to the bootstrap's host, until `signal` aborts. */
export function attach(host: AppHost, signal: AbortSignal): void {
  const appLogs = installAppLogCapture({
    dataDir: host.dataDir,
    backendUrl: host.backend,
    appId: resolveAppId,
  });
  // Register dispose immediately so any throw during attach() detaches cleanly.
  signal.addEventListener("abort", () => appLogs.dispose(), { once: true });
  const tabSession = session.fromPartition(host.partition);
  const sessionPath = sessionFilePath(host.dataDir, host.backend);
  const retryTimers = new Map<string, ReturnType<typeof setInterval>>();
  const tabCleanups = new Map<string, (() => void)[]>();
  const lastInputAt = new Map<string, number>();
  const serverErrorTabs = new Set<string>();
  const pendingRenameTabs = new Set<string>();
  /** The addresses that wait for a tab's active window, until its page fetches them (visitSelectedTab). */
  const visits = new Map<string, string[]>();
  const closingTabs = new Set<string>();
  const pendingSnapshots = new Map<
    string,
    { sender: Electron.WebContents; resolve: () => void }
  >();
  let currentTheme: "light" | "dark" | null = null;
  let lastOverlayTheme: ResolvedTheme | null = null;

  // Session save state.
  let saveTimer: ReturnType<typeof setTimeout> | null = null;
  let lastSaveStartedAt = 0;
  let saveInFlight: Promise<void> | null = null;
  let saveDirty = false;
  let quitSaved = false;
  let quittingInProgress = false;

  installPermissions(tabSession, host.backend, signal);
  installMenu();
  attachChrome(host, signal);
  syncTitleBarOverlay();

  // Cleanup timers, pending snapshot waits, and non-EventEmitter handlers on abort.
  signal.addEventListener(
    "abort",
    () => {
      if (saveTimer) {
        clearTimeout(saveTimer);
        saveTimer = null;
      }
      for (const entry of pendingSnapshots.values()) entry.resolve();
      pendingSnapshots.clear();
      for (const timer of retryTimers.values()) clearInterval(timer);
      retryTimers.clear();
      tabCleanups.clear();
      lastInputAt.clear();
      serverErrorTabs.clear();
      pendingRenameTabs.clear();
      for (const view of host.views.values()) {
        try {
          if (!view.webContents.isDestroyed()) {
            view.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
          }
        } catch {
          // Ignore views destroyed before abort.
        }
      }
      try {
        if (!host.strip.webContents.isDestroyed()) {
          host.strip.webContents.setWindowOpenHandler(() => ({
            action: "deny",
          }));
        }
      } catch {
        // Ignore destroyed strip view.
      }
    },
    { once: true },
  );

  // Strip view: block navigation and popups, reload with this logic's strip HTML.
  appLogs.attachWebContents(host.strip.webContents, "strip", { console: true });
  host.strip.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  host.on(host.strip.webContents, "will-navigate", (event: Event) => {
    event.preventDefault();
  });
  host.on(host.strip.webContents, "did-finish-load", () => {
    pushStrip();
  });

  // Window events.
  host.on(host.window, "resize", () => {
    layoutViews();
  });
  host.on(host.window, "focus", () => {
    focusSelectedTab();
  });
  host.on(host.window, "show", () => {
    focusSelectedTab();
  });
  if (process.platform === "darwin") {
    host.on(host.window, "enter-full-screen", () => {
      pushStrip();
    });
    host.on(host.window, "leave-full-screen", () => {
      pushStrip();
    });
  }
  host.on(nativeTheme, "updated", () => {
    syncTitleBarOverlay();
  });
  host.on(host.window, "close", (event: Event) => {
    if (quitSaved) return;
    event.preventDefault();
    void saveAndQuit();
  });

  // App quit sequence: snapshot each loaded tab (up to 2 s), capture, save, quit.
  host.on(app, "before-quit", (event: Event) => {
    if (quitSaved) return;
    event.preventDefault();
    void saveAndQuit();
  });

  // Host events from bootstrap (notices and second-instance URLs).
  host.on(host.events, "notice", () => {
    pushStrip();
  });
  host.on(host.events, "open-urls", () => {
    drainPendingUrls(false);
  });

  // IPC: acknowledgment from preload after a tab finishes handling an AppEvent.
  host.on(ipcMain, IPC.event, (event: IpcMainEvent, token: unknown) => {
    if (typeof token !== "string") return;
    const entry = pendingSnapshots.get(token);
    if (!entry || entry.sender !== event.sender) return;
    pendingSnapshots.delete(token);
    entry.resolve();
  });

  // IPC: synchronous sessionStorage seed for restored/reopened tabs.
  host.on(ipcMain, IPC.seed, (event: IpcMainEvent) => {
    const tabId = verifiedTabSender(event.sender, event.senderFrame, host);
    if (!tabId) {
      event.returnValue = null;
      return;
    }
    const tab = findTab(tabId);
    if (!tab || tab.seed === null) {
      event.returnValue = null;
      return;
    }
    const seed = tab.seed;
    host.tabs = updateTab(host.tabs, tabId, { seed: null });
    event.returnValue = seed;
  });

  // IPC: bridge commands from dashboard tabs.
  host.handle(
    IPC.call,
    async (event: IpcMainInvokeEvent, command: unknown, args: unknown) => {
      const tabId = verifiedTabSender(event.sender, event.senderFrame, host);
      if (!tabId) {
        throw new Error("bridge call rejected: unauthorized sender");
      }
      return handleTabCommand(tabId, command, args);
    },
  );

  // IPC: commands from the strip view only.
  host.handle(
    STRIP_IPC,
    async (event: IpcMainInvokeEvent, action: unknown, args: unknown) => {
      const allowed = checkStripSender(
        event.sender === host.strip.webContents,
        event.senderFrame === host.strip.webContents.mainFrame,
      );
      if (!allowed) {
        throw new Error("strip call rejected: unauthorized sender");
      }
      return handleStripAction(action, args);
    },
  );

  // Re-wire all existing tab views across a logic swap.
  for (const [tabId, view] of host.views) {
    wireTabView(tabId, view);
    const tab = findTab(tabId);
    if (tab?.failed) startRetry(tabId);
  }

  // First launch: restore saved session (lazy tabs), else open CLI URLs or overview.
  if (host.tabs.tabs.length === 0) {
    const saved = readSessionSync(sessionPath, host.backend);
    if (saved) {
      host.tabs = restoreSessionState(saved, () => randomUUID().slice(0, 8));
      // Open explicit non-root CLI URLs on top of the restored session.
      drainPendingUrls(true);
      syncSelection();
    } else {
      drainPendingUrls(false);
      if (host.tabs.tabs.length === 0) {
        openDashboardTab(new URL("/", host.backend).href);
      }
    }
  } else {
    drainPendingUrls(false);
    syncSelection();
  }

  // Load this logic's strip UI so live swaps update the strip immediately.
  void host.strip.webContents.loadURL(stripPageUrl());

  // ---------------------------------------------------------------------------
  // Helpers

  function findTab(id: string): TabData | undefined {
    return host.tabs.tabs.find((t) => t.id === id);
  }

  function stripState(): StripState {
    const selected = selectedTab(host.tabs);
    return {
      tabs: host.tabs.tabs.map((t) => ({
        id: t.id,
        title: t.title,
        selected: t.id === host.tabs.selectedId,
        loaded: t.loaded,
        marks: t.marks,
      })),
      notice: host.notice,
      backendDown: Boolean(selected?.failed),
      theme: currentTheme,
      leftInset:
        process.platform === "darwin" &&
        !host.window.isDestroyed() &&
        !host.window.isFullScreen()
          ? MAC_TRAFFIC_LIGHT_INSET
          : 0,
    };
  }

  function resolvedTheme(): ResolvedTheme {
    return currentTheme ?? (nativeTheme.shouldUseDarkColors ? "dark" : "light");
  }

  function syncTitleBarOverlay(): void {
    if (host.window.isDestroyed()) return;
    const theme = resolvedTheme();
    if (theme === lastOverlayTheme) return;
    lastOverlayTheme = theme;
    const options = titleBarOverlayOptions(theme);
    host.window.setBackgroundColor(options.color);
    for (const view of host.views.values()) {
      view.setBackgroundColor(PAGE_BACKGROUND[theme]);
    }
    if (process.platform === "linux") {
      host.window.setTitleBarOverlay(options);
    }
  }

  function syncThemeFrom(wc: Electron.WebContents): void {
    if (wc.isDestroyed() || !isDashboardUrl(wc.getURL(), host.backend)) return;
    void wc
      .executeJavaScript("document.documentElement.dataset.theme ?? null")
      .then((value: unknown) => {
        if (signal.aborted) return;
        const next = value === "light" || value === "dark" ? value : null;
        if (next !== currentTheme) {
          currentTheme = next;
          pushStrip();
          syncTitleBarOverlay();
        }
      })
      .catch(() => {});
  }

  function pushStrip(): void {
    if (host.strip.webContents.isDestroyed()) return;
    host.strip.webContents.send(STRIP_IPC, stripState());
  }

  function syncTitle(): void {
    if (host.window.isDestroyed()) return;
    const current = selectedTab(host.tabs);
    host.window.setTitle(current?.title || "Ama");
  }

  function layoutViews(): void {
    if (host.window.isDestroyed()) return;
    const [width = 0, height = 0] = host.window.getContentSize();
    host.strip.setBounds({ x: 0, y: 0, width, height: STRIP_HEIGHT });
    const tabHeight = Math.max(0, height - STRIP_HEIGHT);
    for (const [id, view] of host.views) {
      view.setBounds({ x: 0, y: STRIP_HEIGHT, width, height: tabHeight });
      view.setVisible(id === host.tabs.selectedId);
    }
  }

  function focusSelectedTab(): void {
    if (!host.tabs.selectedId) return;
    const view = host.views.get(host.tabs.selectedId);
    if (view && !view.webContents.isDestroyed()) {
      view.webContents.focus();
      syncThemeFrom(view.webContents);
    }
  }

  function ensureTabView(tab: TabData): WebContentsView {
    const existing = host.views.get(tab.id);
    if (existing) return existing;
    const view = new WebContentsView({
      webPreferences: {
        partition: host.partition,
        preload: host.preload,
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        additionalArguments: [`--ama-backend=${host.backend.origin}`],
      },
    });
    // Until its page paints, the view shows the page's background, not white.
    view.setBackgroundColor(PAGE_BACKGROUND[resolvedTheme()]);
    // Hide background views before attaching or loading so they never steal focus.
    view.setVisible(tab.id === host.tabs.selectedId);
    host.window.contentView.addChildView(view);
    host.views.set(tab.id, view);
    wireTabView(tab.id, view);
    host.tabs = updateTab(host.tabs, tab.id, { loaded: true });
    void view.webContents.loadURL(tab.url);
    return view;
  }

  function syncSelection(): void {
    const current = selectedTab(host.tabs);
    if (current) ensureTabView(current);
    layoutViews();
    focusSelectedTab();
    syncTitle();
    pushStrip();
  }

  function openDashboardTab(
    url: string,
    options: { afterId?: string | null; select?: boolean } = {},
  ): string {
    const id = randomUUID().slice(0, 8);
    host.tabs = openTab(host.tabs, { id, url }, options);
    const created = findTab(id);
    if (created && (options.select ?? true)) {
      ensureTabView(created);
    }
    syncSelection();
    scheduleSave(true);
    return id;
  }

  function drainPendingUrls(skipBareRoot: boolean): void {
    const urls = host.pendingUrls.splice(0);
    const dashboardUrls: string[] = [];
    for (const raw of urls) {
      // `ama open` marks a URL for the selected tab's active window.
      const visit = visitOf(raw);
      const url = visit ?? raw;
      if (isDashboardUrl(url, host.backend)) {
        if (skipBareRoot) {
          const parsed = URL.parse(url);
          if (
            parsed &&
            parsed.pathname === "/" &&
            !parsed.search &&
            !parsed.hash
          ) {
            continue;
          }
        }
        if (visit === null || !visitSelectedTab(url)) dashboardUrls.push(url);
      } else if (isExternalWebUrl(url)) {
        void shell.openExternal(url);
      }
    }
    if (dashboardUrls.length === 0) return;
    // Open all queued URLs in order, ending with the last one selected so
    // earlier hidden views never keep keyboard focus while loading.
    let anchor = host.tabs.selectedId;
    for (let i = 0; i < dashboardUrls.length; i++) {
      const url = dashboardUrls[i];
      if (!url) continue;
      const id = randomUUID().slice(0, 8);
      const isLast = i === dashboardUrls.length - 1;
      host.tabs = openTab(
        host.tabs,
        { id, url },
        { afterId: anchor, select: isLast },
      );
      anchor = id;
      const created = findTab(id);
      if (created) ensureTabView(created);
    }
    syncSelection();
    scheduleSave(true);
  }

  /**
   * Asks the selected tab's page to show `url` in its active window. The
   * page gets the event `visit` and fetches the address with the command
   * `visits`, since an event carries no data. A page that still loads
   * fetches it at its start. False when no page can show it: no tab is
   * selected, or its page never loaded or failed. The URL then opens a tab.
   */
  function visitSelectedTab(url: string): boolean {
    const id = host.tabs.selectedId;
    const view = id ? host.views.get(id) : undefined;
    if (!id || !view || view.webContents.isDestroyed() || findTab(id)?.failed)
      return false;
    visits.set(id, [...(visits.get(id) ?? []), url]);
    view.webContents.send(IPC.event, "visit");
    return true;
  }

  function stopRetry(tabId: string): void {
    const timer = retryTimers.get(tabId);
    if (timer) {
      clearInterval(timer);
      retryTimers.delete(tabId);
    }
  }

  function markTabFailed(
    tabId: string,
    wc: Electron.WebContents,
    targetUrl: string,
    reason: string,
  ): void {
    pendingRenameTabs.delete(tabId);
    host.tabs = updateTab(host.tabs, tabId, {
      url: targetUrl,
      failed: true,
      marks: null,
    });
    pushStrip();
    void wc.loadURL(offlinePageUrl(targetUrl, reason));
    startRetry(tabId);
  }

  function startRetry(tabId: string): void {
    stopRetry(tabId);
    let probing = false;
    const timer = setInterval(() => {
      if (signal.aborted || probing) return;
      const tab = findTab(tabId);
      const view = host.views.get(tabId);
      if (!tab?.failed || !view || view.webContents.isDestroyed()) {
        stopRetry(tabId);
        return;
      }
      probing = true;
      void fetch(tab.url, {
        method: "HEAD",
        signal: AbortSignal.timeout(1_500),
      })
        .then((res) => {
          // Gateway/unavailability statuses (e.g. 502 from tailscale serve while ama serve restarts) mean still down.
          if (signal.aborted || OFFLINE_HTTP_STATUSES.has(res.status)) return;
          const latest = findTab(tabId);
          if (!latest?.failed || view.webContents.isDestroyed()) return;
          stopRetry(tabId);
          serverErrorTabs.delete(tabId);
          void view.webContents.loadURL(latest.url);
        })
        .catch(() => {
          // Still unreachable; keep trying every RETRY_MS.
        })
        .finally(() => {
          probing = false;
        });
    }, RETRY_MS);
    retryTimers.set(tabId, timer);
  }

  function wireTabView(tabId: string, view: WebContentsView): void {
    const wc = view.webContents;
    const cleanups: (() => void)[] = [];
    tabCleanups.set(tabId, cleanups);
    // Tabs have their own browser page capture for console.warn/error; capture
    // only renderer crashes and failed loads at the desktop app level.
    cleanups.push(
      appLogs.attachWebContents(wc, `tab:${tabId}`, { console: false }),
    );

    const onTab = <Args extends unknown[]>(
      event: string,
      listener: (...args: Args) => void,
    ) => {
      cleanups.push(host.on(wc, event, listener));
    };

    // Track real user input so unprompted window.open calls (e.g. from artifact
    // iframes) cannot spawn tabs or launch the external browser.
    onTab("input-event", (_event: Event, inputEvent: InputEvent) => {
      if (GESTURE_INPUT_TYPES.has(inputEvent.type)) {
        lastInputAt.set(tabId, Date.now());
      }
    });

    // Keep focus strictly on the visible selected tab.
    onTab("focus", () => {
      if (tabId !== host.tabs.selectedId) {
        focusSelectedTab();
      }
    });
    onTab("dom-ready", () => {
      if (tabId === host.tabs.selectedId) {
        focusSelectedTab();
      }
    });

    wc.setWindowOpenHandler((details) => {
      const lastInput = lastInputAt.get(tabId) ?? 0;
      if (Date.now() - lastInput <= USER_GESTURE_MS) {
        lastInputAt.delete(tabId);
        if (isDashboardUrl(details.url, host.backend)) {
          openDashboardTab(details.url, { afterId: tabId, select: true });
        } else if (isExternalWebUrl(details.url)) {
          void shell.openExternal(details.url);
        }
      }
      return { action: "deny" };
    });

    onTab(
      "will-navigate",
      (details: Event<WebContentsWillNavigateEventParams>) => {
        if (!details.isMainFrame) return;
        if (isDashboardUrl(details.url, host.backend)) return;
        details.preventDefault();
        if (isExternalWebUrl(details.url)) {
          void shell.openExternal(details.url);
        }
      },
    );

    onTab(
      "will-redirect",
      (details: Event<WebContentsWillRedirectEventParams>) => {
        if (!details.isMainFrame) return;
        if (isDashboardUrl(details.url, host.backend)) return;
        details.preventDefault();
        if (isExternalWebUrl(details.url)) {
          void shell.openExternal(details.url);
        }
      },
    );

    onTab("page-title-updated", (_event: Event, title: string) => {
      const tab = findTab(tabId);
      if (!tab || tab.failed) return;
      const clean = title.trim() || "Ama";
      if (clean === tab.title) return;
      host.tabs = updateTab(host.tabs, tabId, { title: clean });
      syncTitle();
      pushStrip();
      syncThemeFrom(wc);
      scheduleSave(false);
    });

    onTab(
      "did-navigate",
      (
        _event: Event,
        url: string,
        httpResponseCode: number,
        httpStatusText: string,
      ) => {
        if (!isDashboardUrl(url, host.backend)) return;
        if (OFFLINE_HTTP_STATUSES.has(httpResponseCode)) {
          serverErrorTabs.add(tabId);
          markTabFailed(
            tabId,
            wc,
            url,
            `HTTP ${httpResponseCode}${httpStatusText ? ` ${httpStatusText}` : ""}`,
          );
          return;
        }
        serverErrorTabs.delete(tabId);
        host.tabs = updateTab(host.tabs, tabId, { url });
        scheduleSave(false);
      },
    );

    onTab(
      "did-navigate-in-page",
      (_event: Event, url: string, isMainFrame: boolean) => {
        if (!isMainFrame || !isDashboardUrl(url, host.backend)) return;
        host.tabs = updateTab(host.tabs, tabId, { url });
        scheduleSave(false);
      },
    );

    onTab("did-finish-load", () => {
      const currentUrl = wc.getURL();
      if (!isDashboardUrl(currentUrl, host.backend)) return;
      if (serverErrorTabs.has(tabId)) return;
      stopRetry(tabId);
      const title = wc.getTitle().trim();
      host.tabs = updateTab(host.tabs, tabId, {
        url: currentUrl,
        loaded: true,
        failed: false,
        ...(title ? { title } : {}),
      });
      syncTitle();
      pushStrip();
      syncThemeFrom(wc);
      if (tabId === host.tabs.selectedId) {
        focusSelectedTab();
      }
      if (pendingRenameTabs.delete(tabId)) {
        wc.send(IPC.event, "rename");
      }
    });

    onTab(
      "did-fail-load",
      (
        _event: Event,
        errorCode: number,
        errorDescription: string,
        validatedURL: string,
        isMainFrame: boolean,
      ) => {
        if (!isMainFrame) return;
        // ERR_ABORTED (-3) is normal for cancelled navigations and redirects.
        if (errorCode === -3) return;
        if (validatedURL.startsWith("data:")) return;
        const tab = findTab(tabId);
        if (!tab) return;
        const targetUrl = isDashboardUrl(validatedURL, host.backend)
          ? validatedURL
          : tab.url;
        markTabFailed(
          tabId,
          wc,
          targetUrl,
          errorDescription || `Error ${errorCode}`,
        );
      },
    );

    onTab("before-input-event", (event: Event, input: Input) => {
      const tab = findTab(tabId);
      const showingDashboard =
        tab !== undefined &&
        !tab.failed &&
        isDashboardUrl(wc.getURL(), host.backend);
      if (showingDashboard) return;
      const action = matchOfflineKey(input);
      if (!action) return;
      event.preventDefault();
      if (action.type === "select-tab") {
        host.tabs = selectTab(host.tabs, { step: action.step });
        syncSelection();
        scheduleSave(true);
      } else if (action.type === "new-tab") {
        openDashboardTab(new URL("/", host.backend).href);
      } else if (action.type === "reload" && tab) {
        serverErrorTabs.delete(tabId);
        void wc.loadURL(tab.url);
      }
    });
  }

  // ---------------------------------------------------------------------------
  // Session capture, save, and quit sequence (BRIEF.org, "App sessions")

  /** Sends `snapshot` to a tab's top frame and waits for preload's ack up to `timeoutMs`. */
  function requestSnapshot(
    wc: Electron.WebContents,
    timeoutMs: number,
  ): Promise<boolean> {
    if (wc.isDestroyed()) return Promise.resolve(false);
    const token = randomUUID();
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const done = (ok: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        pendingSnapshots.delete(token);
        resolve(ok);
      };
      const timer = setTimeout(() => done(false), timeoutMs);
      pendingSnapshots.set(token, {
        sender: wc,
        resolve: () => done(true),
      });
      try {
        wc.send(IPC.event, "snapshot", token);
      } catch {
        done(false);
      }
    });
  }

  /**
   * Reads a loaded dashboard tab's `sessionStorage` from its top frame.
   * Returns `tab.lastStorage` when the tab never loaded, is offline, or times out.
   */
  async function captureTabStorage(
    tabId: string,
    {
      withSnapshot = false,
      timeoutMs = CAPTURE_MS,
    }: { withSnapshot?: boolean; timeoutMs?: number } = {},
  ): Promise<SavedStorage | null> {
    const tab = findTab(tabId);
    const view = host.views.get(tabId);
    if (!tab || !view || view.webContents.isDestroyed()) {
      return tab?.lastStorage ?? null;
    }
    const wc = view.webContents;
    if (
      tab.failed ||
      tab.seed !== null ||
      wc.isLoading() ||
      !isDashboardUrl(wc.getURL(), host.backend)
    ) {
      return tab.lastStorage;
    }
    const deadline = Date.now() + timeoutMs;
    // A restored/reopened tab keeps RESTORED_KEY until the frame receives its
    // first full state from the store. Conservatively keep lastStorage while
    // that flag is still set so an early quit does not overwrite saved storage.
    if (tab.lastStorage !== null) {
      const probeRemaining = Math.max(50, deadline - Date.now());
      try {
        const stillRestoring = await Promise.race<unknown>([
          wc.executeJavaScript(
            `sessionStorage.getItem(${JSON.stringify(RESTORED_KEY)}) !== null`,
          ),
          new Promise((resolve) =>
            setTimeout(() => resolve(true), probeRemaining),
          ),
        ]);
        if (stillRestoring === true) {
          return findTab(tabId)?.lastStorage ?? tab.lastStorage;
        }
      } catch {
        return findTab(tabId)?.lastStorage ?? tab.lastStorage;
      }
    }
    if (withSnapshot) {
      const snapRemaining = Math.max(50, deadline - Date.now());
      const answered = await requestSnapshot(wc, snapRemaining);
      if (!answered || signal.aborted || wc.isDestroyed()) {
        return findTab(tabId)?.lastStorage ?? tab.lastStorage;
      }
    }
    const remaining = Math.max(50, deadline - Date.now());
    try {
      const result = await Promise.race<unknown>([
        wc.executeJavaScript("Object.entries(sessionStorage)"),
        new Promise((resolve) => setTimeout(() => resolve(null), remaining)),
      ]);
      if (isSavedStorage(result)) {
        const cleaned = stripRestoredFlag(result);
        if (!signal.aborted && findTab(tabId)) {
          host.tabs = updateTab(host.tabs, tabId, { lastStorage: cleaned });
        }
        return cleaned;
      }
    } catch {
      // Keep last known storage when execution fails.
    }
    return findTab(tabId)?.lastStorage ?? tab.lastStorage;
  }

  function scheduleSave(immediate: boolean): void {
    if (signal.aborted || quitSaved || quittingInProgress) return;
    if (immediate) {
      if (saveTimer) {
        clearTimeout(saveTimer);
        saveTimer = null;
      }
      void triggerSave();
      return;
    }
    if (saveTimer) return;
    const elapsed = Date.now() - lastSaveStartedAt;
    const delay = Math.max(0, SAVE_DEBOUNCE_MS - elapsed);
    if (delay === 0) {
      void triggerSave();
      return;
    }
    saveTimer = setTimeout(() => {
      saveTimer = null;
      if (!signal.aborted && !quitSaved && !quittingInProgress) {
        void triggerSave();
      }
    }, delay);
  }

  function triggerSave(): Promise<void> {
    if (saveInFlight) {
      saveDirty = true;
      return saveInFlight;
    }
    lastSaveStartedAt = Date.now();
    const run = performSave(false)
      .catch(() => {})
      .finally(() => {
        saveInFlight = null;
        if (saveDirty && !signal.aborted && !quitSaved && !quittingInProgress) {
          saveDirty = false;
          void triggerSave();
        }
      });
    saveInFlight = run;
    return run;
  }

  async function performSave(withSnapshot: boolean): Promise<void> {
    const tabsSnapshot = host.tabs.tabs;
    if (tabsSnapshot.length === 0) return;
    const captured = new Map<string, SavedStorage | null>();
    await Promise.all(
      tabsSnapshot.map(async (tab) => {
        const storage = await captureTabStorage(tab.id, {
          withSnapshot,
          timeoutMs: withSnapshot ? QUIT_SNAPSHOT_MS : CAPTURE_MS,
        });
        captured.set(tab.id, storage);
      }),
    );
    if (signal.aborted) return;
    const sessionData = buildSavedSession(
      host.tabs,
      (tab) => captured.get(tab.id) ?? tab.lastStorage,
      host.backend,
    );
    if (sessionData) {
      // Serialize writes on host so an aborted logic's rename can never land
      // after a newer logic's save.
      const next = host.sessionWrite.then(async () => {
        if (signal.aborted) return;
        await writeSession(sessionPath, sessionData);
      });
      host.sessionWrite = next.catch(() => {});
      await next;
    }
  }

  async function saveAndQuit(): Promise<void> {
    if (quitSaved || quittingInProgress) return;
    quittingInProgress = true;
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
    saveDirty = false;
    try {
      await saveInFlight?.catch(() => {});
      await performSave(true);
    } catch {
      // Never block quit on a session write error.
    } finally {
      quitSaved = true;
      quittingInProgress = false;
      app.quit();
    }
  }

  // ---------------------------------------------------------------------------
  // Tab destruction, closing, and strip tab menu

  function destroyTabView(tabId: string): void {
    stopRetry(tabId);
    lastInputAt.delete(tabId);
    serverErrorTabs.delete(tabId);
    pendingRenameTabs.delete(tabId);
    const cleanups = tabCleanups.get(tabId);
    if (cleanups) {
      tabCleanups.delete(tabId);
      for (const cleanup of cleanups) cleanup();
    }
    const view = host.views.get(tabId);
    if (!view) return;
    host.views.delete(tabId);
    if (!host.window.isDestroyed()) {
      try {
        host.window.contentView.removeChildView(view);
      } catch {
        // Already removed.
      }
    }
    if (!view.webContents.isDestroyed()) {
      view.webContents.close({ waitForBeforeUnload: false });
    }
  }

  async function closeOneTab(tabId: string): Promise<void> {
    if (closingTabs.has(tabId) || !findTab(tabId)) return;
    // Last tab: save the session with this tab first, then quit (BRIEF.org, "App sessions").
    if (host.tabs.tabs.length === 1) {
      await saveAndQuit();
      return;
    }
    closingTabs.add(tabId);
    try {
      const storage = await captureTabStorage(tabId, {
        withSnapshot: true,
        timeoutMs: CAPTURE_MS,
      });
      if (signal.aborted || !findTab(tabId)) return;
      // Re-check in case other tabs closed while capturing.
      if (host.tabs.tabs.length === 1) {
        await saveAndQuit();
        return;
      }
      const result = closeTab(host.tabs, tabId, storage);
      if (!result.closed) return;
      host.tabs = result.state;
      destroyTabView(tabId);
      syncSelection();
      scheduleSave(true);
    } finally {
      closingTabs.delete(tabId);
    }
  }

  async function closeOthers(keepId: string): Promise<void> {
    if (!findTab(keepId)) return;
    const toClose = host.tabs.tabs
      .map((t) => t.id)
      .filter((id) => id !== keepId && !closingTabs.has(id));
    if (toClose.length === 0) return;
    for (const id of toClose) closingTabs.add(id);
    try {
      const captured = new Map<string, SavedStorage | null>();
      await Promise.all(
        toClose.map(async (id) => {
          captured.set(
            id,
            await captureTabStorage(id, {
              withSnapshot: true,
              timeoutMs: CAPTURE_MS,
            }),
          );
        }),
      );
      if (signal.aborted || !findTab(keepId)) return;
      const ids = new Set(toClose);
      const result = closeTabs(
        host.tabs,
        ids,
        (id) => captured.get(id) ?? null,
        keepId,
      );
      host.tabs = result.state;
      for (const closed of result.closed) {
        destroyTabView(closed.id);
      }
      syncSelection();
      scheduleSave(true);
    } finally {
      for (const id of toClose) closingTabs.delete(id);
    }
  }

  async function reloadTab(tabId: string): Promise<void> {
    const tab = findTab(tabId);
    if (!tab) return;
    const view = host.views.get(tabId);
    if (!view) {
      ensureTabView(tab);
      layoutViews();
      pushStrip();
      return;
    }
    if (view.webContents.isDestroyed()) return;
    serverErrorTabs.delete(tabId);
    if (
      tab.failed ||
      !isDashboardUrl(view.webContents.getURL(), host.backend)
    ) {
      void view.webContents.loadURL(tab.url);
    } else {
      await requestSnapshot(view.webContents, CAPTURE_MS);
      if (signal.aborted || view.webContents.isDestroyed()) return;
      view.webContents.reload();
    }
    focusSelectedTab();
  }

  function renameTab(tabId: string): void {
    const tab = findTab(tabId);
    if (!tab || tab.failed) return;
    const hadView = host.views.has(tabId);
    if (host.tabs.selectedId !== tabId) {
      host.tabs = selectTab(host.tabs, { id: tabId });
      syncSelection();
      scheduleSave(true);
    } else {
      focusSelectedTab();
    }
    const view = host.views.get(tabId);
    if (!view || view.webContents.isDestroyed()) return;
    if (
      hadView &&
      !view.webContents.isLoading() &&
      isDashboardUrl(view.webContents.getURL(), host.backend)
    ) {
      view.webContents.send(IPC.event, "rename");
    } else {
      pendingRenameTabs.add(tabId);
    }
  }

  function showTabMenu(tabId: string, pos?: { x: number; y: number }): void {
    const tab = findTab(tabId);
    if (!tab || host.window.isDestroyed()) return;
    const template: MenuItemConstructorOptions[] = [
      {
        label: "Reload",
        click: () => {
          void reloadTab(tabId);
        },
      },
      {
        label: "Rename",
        enabled: !tab.failed,
        click: () => renameTab(tabId),
      },
      { type: "separator" },
      {
        label: "Close",
        click: () => {
          void closeOneTab(tabId);
        },
      },
      {
        label: "Close other tabs",
        enabled: host.tabs.tabs.length > 1,
        click: () => {
          void closeOthers(tabId);
        },
      },
    ];
    Menu.buildFromTemplate(template).popup({
      window: host.window,
      ...(pos ? { x: pos.x, y: pos.y } : {}),
      callback: () => focusSelectedTab(),
    });
  }

  // ---------------------------------------------------------------------------
  // IPC dispatch

  async function handleTabCommand(
    senderTabId: string,
    command: unknown,
    args: unknown,
  ): Promise<unknown> {
    const payload =
      args && typeof args === "object" ? (args as Record<string, unknown>) : {};
    switch (command as AppCommand) {
      case "new-tab": {
        const address =
          typeof payload.address === "string" ? payload.address : undefined;
        const resolved = resolveDashboardAddress(address, host.backend);
        if (!resolved) {
          throw new Error("new-tab requires a dashboard address");
        }
        openDashboardTab(resolved, { afterId: host.tabs.selectedId });
        return undefined;
      }
      case "close-tab": {
        // Reply to the caller before destroying its WebContents.
        setImmediate(() => {
          void closeOneTab(senderTabId);
        });
        return undefined;
      }
      case "select-tab": {
        if (typeof payload.id === "string") {
          host.tabs = selectTab(host.tabs, { id: payload.id });
        } else if (
          typeof payload.step === "number" &&
          Number.isInteger(payload.step)
        ) {
          host.tabs = selectTab(host.tabs, { step: payload.step });
        } else {
          throw new Error("select-tab requires { step } or { id }");
        }
        syncSelection();
        scheduleSave(true);
        return undefined;
      }
      case "move-tab": {
        if (
          typeof payload.step !== "number" ||
          !Number.isInteger(payload.step)
        ) {
          throw new Error("move-tab requires an integer step");
        }
        host.tabs = moveTab(host.tabs, payload.step);
        pushStrip();
        scheduleSave(true);
        return undefined;
      }
      case "reopen-tab": {
        const id = randomUUID().slice(0, 8);
        const result = reopenTab(host.tabs, id);
        if (!result.reopened) return undefined;
        const baseStorage = stripRestoredFlag(result.reopened.lastStorage);
        host.tabs = updateTab(result.state, id, {
          seed: withRestoredFlag(baseStorage),
          lastStorage: baseStorage,
        });
        syncSelection();
        scheduleSave(true);
        return undefined;
      }
      case "close-other-tabs": {
        await closeOthers(senderTabId);
        return undefined;
      }
      case "tabs": {
        return tabList(host.tabs);
      }
      case "saved": {
        const view = host.views.get(senderTabId);
        if (view) syncThemeFrom(view.webContents);
        scheduleSave(false);
        return undefined;
      }
      case "marks": {
        const marks = parseTabMarks(payload);
        if (!marks) {
          throw new Error(
            "marks requires non-negative unread, blocked, and working",
          );
        }
        host.tabs = updateTab(host.tabs, senderTabId, { marks });
        pushStrip();
        const view = host.views.get(senderTabId);
        if (view) syncThemeFrom(view.webContents);
        return undefined;
      }
      case "visits": {
        const waiting = visits.get(senderTabId) ?? [];
        visits.delete(senderTabId);
        return waiting;
      }
      case "copy-markdown-file": {
        if (typeof payload.text !== "string") {
          throw new Error("copy-markdown-file requires text");
        }
        return copyMarkdownFile(payload.text);
      }
      default:
        throw new Error(`unknown bridge command: ${String(command)}`);
    }
  }

  /**
   * Writes `text` into a new temporary folder as a Markdown file, and puts
   * the file on the clipboard as a file manager's copy does: as text/uri-list
   * on Linux and as a file URL on macOS. Chromium hands such a paste to a page
   * as a file, so Slack attaches it. Answers the file's name. The system's
   * cleanup of its temporary folder removes the file later (on NixOS
   * systemd-tmpfiles, after 10 days).
   */
  async function copyMarkdownFile(text: string): Promise<string> {
    const name = markdownFileName(text);
    const path = join(await mkdtemp(join(tmpdir(), "ama-copy-")), name);
    await writeFile(path, text);
    const url = pathToFileURL(path).href;
    await clipboard.write([
      new ClipboardItem(
        process.platform === "darwin"
          ? { 'electron application/osclipboard;format="public.file-url"': url }
          : { "text/uri-list": `${url}\r\n` },
      ),
    ]);
    return name;
  }

  async function handleStripAction(
    action: unknown,
    args: unknown,
  ): Promise<unknown> {
    const payload =
      args && typeof args === "object" ? (args as Record<string, unknown>) : {};
    switch (action) {
      case "ready":
        return stripState();
      case "select-tab":
        if (typeof payload.id === "string") {
          host.tabs = selectTab(host.tabs, { id: payload.id });
          syncSelection();
          scheduleSave(true);
        }
        return undefined;
      case "move-tab-to":
        if (
          typeof payload.id === "string" &&
          typeof payload.toIndex === "number" &&
          Number.isInteger(payload.toIndex)
        ) {
          host.tabs = moveTabTo(host.tabs, payload.id, payload.toIndex);
          pushStrip();
          scheduleSave(true);
        }
        return undefined;
      case "tab-menu":
        if (typeof payload.id === "string") {
          const pos =
            typeof payload.x === "number" &&
            Number.isFinite(payload.x) &&
            typeof payload.y === "number" &&
            Number.isFinite(payload.y)
              ? { x: Math.round(payload.x), y: Math.round(payload.y) }
              : undefined;
          showTabMenu(payload.id, pos);
        }
        return undefined;
      case "close-tab":
        if (typeof payload.id === "string") {
          await closeOneTab(payload.id);
        }
        return undefined;
      case "new-tab":
        openDashboardTab(new URL("/", host.backend).href);
        return undefined;
      case "dismiss-notice":
        host.showNotice(null);
        focusSelectedTab();
        return undefined;
      case "focus-tab":
        focusSelectedTab();
        return undefined;
      default:
        throw new Error(`unknown strip action: ${String(action)}`);
    }
  }
}

function parseTabMarks(value: Record<string, unknown>): TabMarks | null {
  const count = (n: unknown): n is number =>
    typeof n === "number" && Number.isInteger(n) && n >= 0;
  const { unread, blocked, working } = value;
  if (count(unread) && count(blocked) && count(working)) {
    return { unread, blocked, working };
  }
  return null;
}

function verifiedTabSender(
  sender: Electron.WebContents,
  senderFrame: Electron.WebFrameMain | null,
  host: AppHost,
): string | null {
  let tabId: string | undefined;
  let tabView: WebContentsView | undefined;
  for (const [id, view] of host.views) {
    if (view.webContents === sender) {
      tabId = id;
      tabView = view;
      break;
    }
  }
  return checkTabSender({
    tabId,
    isMainFrame:
      tabView !== undefined && senderFrame === tabView.webContents.mainFrame,
    frameUrl: senderFrame?.url,
    backend: host.backend,
  });
}

function installPermissions(
  ses: Session,
  backend: URL,
  signal: AbortSignal,
): void {
  ses.setPermissionRequestHandler((_wc, permission, callback, details) => {
    callback(
      isAllowedPermission(
        permission,
        details.isMainFrame,
        details.requestingUrl,
        backend,
      ),
    );
  });
  ses.setPermissionCheckHandler((_wc, permission, requestingOrigin, details) =>
    isAllowedPermission(
      permission,
      details.isMainFrame,
      details.requestingUrl || requestingOrigin,
      backend,
    ),
  );
  ses.setDevicePermissionHandler(() => false);

  signal.addEventListener(
    "abort",
    () => {
      ses.setPermissionRequestHandler((_wc, _perm, callback) =>
        callback(false),
      );
      ses.setPermissionCheckHandler(() => false);
      ses.setDevicePermissionHandler(() => false);
    },
    { once: true },
  );
}
