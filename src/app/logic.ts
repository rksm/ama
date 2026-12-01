// The app's live logic (APP.org, "The logic"). Served by the backend and
// swapped in place without restarting Ama, so all persistent state lives on
// `host` as plain data and every listener/handler ends when `signal` aborts.

import { randomUUID } from "node:crypto";
import {
  app,
  type Event,
  type Input,
  type InputEvent,
  type IpcMainEvent,
  type IpcMainInvokeEvent,
  ipcMain,
  Menu,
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
import { type AppHost, STRIP_IPC } from "./host.ts";
import {
  checkStripSender,
  checkTabSender,
  isAllowedPermission,
  isDashboardUrl,
  isExternalWebUrl,
  isSavedStorage,
  matchOfflineKey,
  resolveDashboardAddress,
} from "./rules.ts";
import {
  offlinePageUrl,
  STRIP_HEIGHT,
  type StripState,
  stripPageUrl,
} from "./strip.ts";
import {
  closeTab,
  closeTabs,
  moveTab,
  openTab,
  reopenTab,
  selectedTab,
  selectTab,
  type TabData,
  tabList,
  updateTab,
} from "./tabs.ts";

export { NEEDS } from "./needs.ts";

/** How often a failed tab probes the backend before reloading (APP.org). */
const RETRY_MS = 2_000;
/** Maximum time to wait for a tab's sessionStorage capture before closing it. */
const CAPTURE_MS = 500;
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

/** Attaches the logic to the bootstrap's host, until `signal` aborts. */
export function attach(host: AppHost, signal: AbortSignal): void {
  const tabSession = session.fromPartition(host.partition);
  const retryTimers = new Map<string, ReturnType<typeof setInterval>>();
  const tabCleanups = new Map<string, (() => void)[]>();
  const lastInputAt = new Map<string, number>();
  const serverErrorTabs = new Set<string>();
  const closingTabs = new Set<string>();
  let currentTheme: "light" | "dark" | null = null;

  installPermissions(tabSession, host.backend, signal);
  installMenu();

  // Cleanup timers and non-EventEmitter handlers on abort.
  signal.addEventListener(
    "abort",
    () => {
      for (const timer of retryTimers.values()) clearInterval(timer);
      retryTimers.clear();
      tabCleanups.clear();
      lastInputAt.clear();
      serverErrorTabs.clear();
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

  // Host events from bootstrap (notices and second-instance URLs).
  host.on(host.events, "notice", () => {
    pushStrip();
  });
  host.on(host.events, "open-urls", () => {
    drainPendingUrls();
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

  // Open any pending launch/second-instance URLs, or the overview on first launch.
  drainPendingUrls();
  if (host.tabs.tabs.length === 0) {
    openDashboardTab(new URL("/", host.backend).href);
  } else {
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
    };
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
    return id;
  }

  function drainPendingUrls(): void {
    const urls = host.pendingUrls.splice(0);
    for (const url of urls) {
      if (isDashboardUrl(url, host.backend)) {
        openDashboardTab(url);
      } else if (isExternalWebUrl(url)) {
        void shell.openExternal(url);
      }
    }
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
      host.tabs = updateTab(host.tabs, tabId, { title: clean });
      syncTitle();
      pushStrip();
      syncThemeFrom(wc);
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
      },
    );

    onTab(
      "did-navigate-in-page",
      (_event: Event, url: string, isMainFrame: boolean) => {
        if (!isMainFrame || !isDashboardUrl(url, host.backend)) return;
        host.tabs = updateTab(host.tabs, tabId, { url });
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
      } else if (action.type === "new-tab") {
        openDashboardTab(new URL("/", host.backend).href);
      } else if (action.type === "reload" && tab) {
        serverErrorTabs.delete(tabId);
        void wc.loadURL(tab.url);
      }
    });
  }

  async function captureTabStorage(
    tabId: string,
  ): Promise<SavedStorage | null> {
    const tab = findTab(tabId);
    const view = host.views.get(tabId);
    if (!tab || !view || view.webContents.isDestroyed()) {
      return tab?.seed ?? null;
    }
    if (
      tab.failed ||
      !isDashboardUrl(view.webContents.getURL(), host.backend)
    ) {
      return tab.seed;
    }
    try {
      const result = await Promise.race<unknown>([
        view.webContents.executeJavaScript("Object.entries(sessionStorage)"),
        new Promise((resolve) => setTimeout(() => resolve(null), CAPTURE_MS)),
      ]);
      return isSavedStorage(result) ? result : tab.seed;
    } catch {
      return tab.seed;
    }
  }

  function destroyTabView(tabId: string): void {
    stopRetry(tabId);
    lastInputAt.delete(tabId);
    serverErrorTabs.delete(tabId);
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
    closingTabs.add(tabId);
    try {
      // Phase 4 will send `snapshot` before capturing sessionStorage.
      const storage = await captureTabStorage(tabId);
      if (signal.aborted || !findTab(tabId)) return;
      const result = closeTab(host.tabs, tabId, storage);
      if (!result.closed) return;
      host.tabs = result.state;
      destroyTabView(tabId);
      if (host.tabs.tabs.length === 0) {
        app.quit();
        return;
      }
      syncSelection();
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
          captured.set(id, await captureTabStorage(id));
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
    } finally {
      for (const id of toClose) closingTabs.delete(id);
    }
  }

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
        return undefined;
      }
      case "reopen-tab": {
        const id = randomUUID().slice(0, 8);
        const result = reopenTab(host.tabs, id);
        if (!result.reopened) return undefined;
        const seed: SavedStorage = [
          ...(result.reopened.seed ?? []).filter(([k]) => k !== RESTORED_KEY),
          [RESTORED_KEY, "1"],
        ];
        host.tabs = updateTab(result.state, id, { seed });
        syncSelection();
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
        // Phase 4 hooks the debounced session writer here.
        const view = host.views.get(senderTabId);
        if (view) syncThemeFrom(view.webContents);
        return undefined;
      }
      case "marks": {
        const marks = parseTabMarks(payload);
        if (!marks) {
          throw new Error("marks requires non-negative unread and blocked");
        }
        host.tabs = updateTab(host.tabs, senderTabId, { marks });
        pushStrip();
        const view = host.views.get(senderTabId);
        if (view) syncThemeFrom(view.webContents);
        return undefined;
      }
      default:
        throw new Error(`unknown bridge command: ${String(command)}`);
    }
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
  if (
    typeof value.unread === "number" &&
    Number.isInteger(value.unread) &&
    value.unread >= 0 &&
    typeof value.blocked === "number" &&
    Number.isInteger(value.blocked) &&
    value.blocked >= 0
  ) {
    return { unread: value.unread, blocked: value.blocked };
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

function installMenu(): void {
  if (process.platform === "darwin") {
    Menu.setApplicationMenu(
      Menu.buildFromTemplate([
        {
          label: "Ama",
          submenu: [
            { role: "hide" },
            { role: "hideOthers" },
            { role: "unhide" },
            { type: "separator" },
            { role: "quit" },
          ],
        },
        {
          label: "Edit",
          submenu: [
            { role: "undo" },
            { role: "redo" },
            { type: "separator" },
            { role: "cut" },
            { role: "copy" },
            { role: "paste" },
            { role: "selectAll" },
          ],
        },
      ]),
    );
  }
}
