// The app's fixed bootstrap (BRIEF.org, "The bootstrap and the host"). Built
// into the package alongside preload.cjs and the fallback logic.js; changes
// only with a deploy and a restart of Ama.
//
// Owns the single-instance lock, settings, Chromium switches, the BaseWindow,
// the persist:ama partition, the strip view, the logic's loader/cache/swap,
// the backend's /api/app/events stream, and ama live eval app/<id>.

import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { EventEmitter, setMaxListeners } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import {
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import {
  app,
  BaseWindow,
  type IpcMainInvokeEvent,
  ipcMain,
  Menu,
  nativeTheme,
  type Session,
  session,
  WebContentsView,
} from "electron";
import { answerOf } from "../live/answer.ts";
import {
  APP_ROUTES,
  type AppCode,
  type AppSettings,
  IPC,
} from "../shared/app.ts";
import { errorMessage } from "../shared/errors.ts";
import {
  type AppHost,
  type AppNotice,
  MAC_TRAFFIC_LIGHT_POSITION,
  PARTITION,
  STRIP_IPC,
  titleBarOverlayOptions,
} from "./host.ts";
import { APP_ID_SYMBOL, installEarlyAppLogCapture } from "./logs.ts";
import {
  isSha256Hex,
  parseAppCode,
  parseCliUrls,
  parseSettings,
  resolveBackend,
  SseParser,
} from "./rules.ts";
import { emptyTabsState, type TabsState } from "./tabs.ts";

/** Incremented whenever bootstrap, preload, or the host's shape changes. */
export const BOOTSTRAP = 2;

/** How long startup waits for the backend's logic before falling back (ms). */
const STARTUP_FETCH_MS = 1_000;
/** How long a live logic swap waits to download a bundle (ms). */
const SWAP_FETCH_MS = 5_000;
/** Default reconnect delay after the SSE stream cuts (ms). */
const DEFAULT_RETRY_MS = 300;
/** Initial backoff for retrying a transient logic fetch failure (ms). */
const FETCH_RETRY_MS = 2_000;
/** Maximum backoff for stream HTTP errors and transient fetch retries (ms). */
const MAX_ERROR_BACKOFF_MS = 30_000;

interface LogicModule {
  NEEDS: number;
  attach(host: AppHost, signal: AbortSignal): void;
}

interface AttachedLogic {
  mod: LogicModule;
  hash: string;
  controller: AbortController;
}

class PermanentLogicError extends Error {}

const argStart = process.defaultApp ? 2 : 1;
const cliUrls = parseCliUrls(process.argv, argStart);
const hasUserDataDir = process.argv.some(
  (a) => a === "--user-data-dir" || a.startsWith("--user-data-dir="),
);

// Respect an explicit --user-data-dir (used by checks) while naming the app
// Ama for default launches (~/.config/Ama or ~/Library/Application Support/Ama).
if (!hasUserDataDir) {
  app.setName("Ama");
}

const gotLock = app.requestSingleInstanceLock({ urls: cliUrls });
if (!gotLock) {
  app.quit();
} else {
  installEarlyAppLogCapture();
  const settings = readSettings();
  const backend = resolveBackend(cliUrls, settings);

  // Switches that Chromium reads before ready.
  if (backend.protocol === "http:") {
    app.commandLine.appendSwitch("ignore-connections-limit", backend.hostname);
  }
  if (process.platform === "linux") {
    app.setDesktopName("ama.desktop");
    app.commandLine.appendSwitch("class", "ama");
  }

  void start(settings, backend, cliUrls).catch((err) => {
    console.error(`ama app bootstrap failed: ${errorMessage(err)}`);
    app.exit(1);
  });
}

/**
 * Reads config.yaml's app section through `ama app --settings`. It runs the
 * first of `$AMA_BIN` (the checks' stand-in) and the `ama` that the app
 * folder's package.json names that exists, else the `ama` on the PATH. The
 * package names its `ama` there because an app started from the Dock gets no
 * PATH, and LaunchServices may keep an old Info.plist whose `AMA_BIN` names a
 * store path that a garbage collection removed.
 */
function readSettings(): AppSettings {
  const ama =
    [process.env.AMA_BIN, packagedAma()].find(
      (path) => path && existsSync(path),
    ) ?? "ama";
  try {
    const out = execFileSync(ama, ["app", "--settings"], {
      encoding: "utf8",
      timeout: 5_000,
      stdio: ["ignore", "pipe", "pipe"],
    });
    return parseSettings(out);
  } catch (err) {
    console.error(
      `ama app --settings failed, using defaults: ${errorMessage(err)}`,
    );
    return parseSettings("");
  }
}

/** The `ama` that the app folder's package.json names, if any. */
function packagedAma(): string | undefined {
  try {
    const pkg = JSON.parse(
      readFileSync(join(import.meta.dirname, "package.json"), "utf8"),
    );
    return typeof pkg.ama === "string" ? pkg.ama : undefined;
  } catch {
    return undefined;
  }
}

/** Sets deny-all permission handlers so nothing is granted while no logic owns them. */
function denyAllPermissions(ses: Session): void {
  ses.setPermissionRequestHandler((_wc, _perm, callback) => callback(false));
  ses.setPermissionCheckHandler(() => false);
  ses.setDevicePermissionHandler(() => false);
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

async function writeFileAtomic(
  filePath: string,
  data: Uint8Array | string,
  mode?: number,
): Promise<void> {
  const tmp = `${filePath}.${randomUUID()}.tmp`;
  await writeFile(tmp, data, mode !== undefined ? { mode } : undefined);
  await rename(tmp, filePath);
}

async function loadLogicModule(filePath: string): Promise<LogicModule> {
  let mod: Record<string, unknown>;
  try {
    mod = (await import(pathToFileURL(filePath).href)) as Record<
      string,
      unknown
    >;
  } catch (err) {
    throw new PermanentLogicError(errorMessage(err));
  }
  if (typeof mod.NEEDS !== "number" || typeof mod.attach !== "function") {
    throw new PermanentLogicError(
      "logic module must export NEEDS (number) and attach()",
    );
  }
  return mod as unknown as LogicModule;
}

async function start(
  settings: AppSettings,
  backend: URL,
  initialUrls: string[],
): Promise<void> {
  await app.whenReady();

  // Remove the default menu bar on Linux so Ctrl+W, Ctrl+N, Ctrl+T reach the page.
  if (process.platform === "linux") {
    Menu.setApplicationMenu(null);
  }

  const dataDir = app.getPath("userData");
  const logicDir = join(dataDir, "logic");
  const lastGoodFile = join(logicDir, "last-good.json");
  const evalDir = join(dataDir, "eval");
  const preload = join(import.meta.dirname, "preload.cjs");
  const packagedLogic = join(import.meta.dirname, "logic.js");
  const appId = randomUUID().slice(0, 8);
  (globalThis as Record<symbol, unknown>)[APP_ID_SYMBOL] = appId;

  const tabSession = session.fromPartition(PARTITION);
  const stripSession = session.fromPartition("ama-strip");
  denyAllPermissions(tabSession);
  denyAllPermissions(stripSession);

  const initialOverlay = titleBarOverlayOptions(
    nativeTheme.shouldUseDarkColors ? "dark" : "light",
  );
  const window = new BaseWindow({
    width: 1280,
    height: 860,
    title: "Ama",
    autoHideMenuBar: true,
    backgroundColor: initialOverlay.color,
    ...(process.platform === "darwin"
      ? {
          titleBarStyle: "hiddenInset" as const,
          trafficLightPosition: { ...MAC_TRAFFIC_LIGHT_POSITION },
        }
      : {
          titleBarStyle: "hidden" as const,
          titleBarOverlay: initialOverlay,
        }),
  });

  const strip = new WebContentsView({
    webPreferences: {
      session: stripSession,
      preload,
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      additionalArguments: ["--ama-strip"],
    },
  });
  window.contentView.addChildView(strip);

  const events = new EventEmitter();
  setMaxListeners(0, events);
  const views = new Map<string, WebContentsView>();
  const pendingUrls = [...initialUrls];
  let tabsState: TabsState = emptyTabsState();
  let noticeState: AppNotice | null = null;
  let sessionWrite: Promise<void> = Promise.resolve();

  let current: AttachedLogic | null = null;
  let failedHash: string | null = null;
  let quitting = false;
  let streamAbort: AbortController | null = null;
  let reconnectNow = false;
  let sleepAbort: AbortController | null = null;
  let fetchRetryTimer: ReturnType<typeof setTimeout> | null = null;
  let fetchRetryHash: string | null = null;
  let fetchRetryDelayMs = FETCH_RETRY_MS;

  /** Creates a host view whose `on` and `handle` are permanently bound to `signal`. */
  function makeHost(signal: AbortSignal | null): AppHost {
    return {
      window,
      strip,
      views,
      get tabs() {
        return tabsState;
      },
      set tabs(next: TabsState) {
        tabsState = next;
      },
      settings,
      backend,
      dataDir,
      preload,
      partition: PARTITION,
      pendingUrls,
      get notice() {
        return noticeState;
      },
      set notice(next: AppNotice | null) {
        noticeState = next;
      },
      get sessionWrite() {
        return sessionWrite;
      },
      set sessionWrite(next: Promise<void>) {
        sessionWrite = next;
      },
      events,

      showNotice(notice: AppNotice | null): void {
        noticeState = notice;
        events.emit("notice", notice);
      },

      on<Args extends unknown[]>(
        emitter: {
          on(event: never, listener: (...args: Args) => void): unknown;
          removeListener(
            event: never,
            listener: (...args: Args) => void,
          ): unknown;
        },
        event: string,
        listener: (...args: Args) => void,
      ): () => void {
        if (!signal) {
          throw new Error("host.on cannot be called without an attached logic");
        }
        if (signal.aborted) return () => {};
        let active = true;
        emitter.on(event as never, listener);
        const cleanup = () => {
          if (!active) return;
          active = false;
          signal.removeEventListener("abort", cleanup);
          try {
            emitter.removeListener(event as never, listener);
          } catch {
            // The emitter (such as a closed WebContents) may already be destroyed.
          }
        };
        signal.addEventListener("abort", cleanup, { once: true });
        return cleanup;
      },

      handle(
        channel: string,
        handler: (
          event: IpcMainInvokeEvent,
          ...args: unknown[]
        ) => unknown | Promise<unknown>,
      ): void {
        if (!signal) {
          throw new Error(
            "host.handle cannot be called without an attached logic",
          );
        }
        if (signal.aborted) return;
        ipcMain.handle(channel, handler);
        signal.addEventListener(
          "abort",
          () => {
            ipcMain.removeHandler(channel);
          },
          { once: true },
        );
      },
    };
  }

  /** Updates the strip notice state and notifies the attached logic. */
  function showNotice(notice: AppNotice | null): void {
    noticeState = notice;
    events.emit("notice", notice);
  }

  app.on("second-instance", (_event, argv, _cwd, additionalData) => {
    const extra = additionalData as { urls?: unknown } | undefined;
    const urls =
      Array.isArray(extra?.urls) &&
      extra.urls.every((u): u is string => typeof u === "string")
        ? extra.urls
        : parseCliUrls(argv, argStart);
    if (!window.isDestroyed()) {
      if (window.isMinimized()) window.restore();
      window.show();
      window.focus();
    }
    if (urls.length > 0) {
      pendingUrls.push(...urls);
      events.emit("open-urls");
    }
  });

  app.on("window-all-closed", () => {
    app.quit();
  });

  app.on("before-quit", () => {
    quitting = true;
    clearFetchRetry();
    streamAbort?.abort();
    sleepAbort?.abort();
  });

  app.on("will-quit", () => {
    current?.controller.abort();
    current = null;
  });

  function clearFetchRetry(): void {
    if (fetchRetryTimer) {
      clearTimeout(fetchRetryTimer);
      fetchRetryTimer = null;
    }
  }

  function scheduleFetchRetry(code: AppCode): void {
    clearFetchRetry();
    if (quitting) return;
    if (fetchRetryHash !== code.hash) {
      fetchRetryHash = code.hash;
      fetchRetryDelayMs = FETCH_RETRY_MS;
    }
    const delay = fetchRetryDelayMs;
    fetchRetryDelayMs = Math.min(fetchRetryDelayMs * 2, MAX_ERROR_BACKOFF_MS);
    fetchRetryTimer = setTimeout(() => {
      fetchRetryTimer = null;
      if (!quitting) void enqueueCode(code);
    }, delay);
  }

  function clearBridgeChannels(): void {
    ipcMain.removeHandler(IPC.call);
    ipcMain.removeHandler(STRIP_IPC);
    ipcMain.removeAllListeners(IPC.seed);
    ipcMain.removeAllListeners(IPC.event);
  }

  function tryAttach(
    mod: LogicModule,
  ): { ok: true; controller: AbortController } | { ok: false; error: unknown } {
    // Clear core IPC channels in case a failed logic registered directly on ipcMain.
    clearBridgeChannels();
    const controller = new AbortController();
    setMaxListeners(0, controller.signal);
    const scopedHost = makeHost(controller.signal);
    try {
      mod.attach(scopedHost, controller.signal);
      return { ok: true, controller };
    } catch (error) {
      controller.abort();
      clearBridgeChannels();
      return { ok: false, error };
    }
  }

  async function saveLastGood(hash: string, needs: number): Promise<void> {
    try {
      await mkdir(logicDir, { recursive: true });
      await writeFileAtomic(lastGoodFile, JSON.stringify({ hash, needs }));
      // Prune stale cached bundles, keeping only the current and saved hashes.
      const keep = new Set([`${hash}.mjs`]);
      if (current?.hash) keep.add(`${current.hash}.mjs`);
      const entries = await readdir(logicDir);
      await Promise.all(
        entries
          .filter((name) => name.endsWith(".mjs") && !keep.has(name))
          .map((name) =>
            rm(join(logicDir, name), { force: true }).catch(() => {}),
          ),
      );
    } catch (err) {
      console.error(`failed to save last good logic: ${errorMessage(err)}`);
    }
  }

  type FetchLogicResult =
    | { kind: "loaded"; hash: string; mod: LogicModule }
    | { kind: "needs-update"; needs: number };

  async function fetchBackendLogic(
    expectedHash: string | undefined,
    timeoutMs: number,
  ): Promise<FetchLogicResult> {
    const url = new URL(APP_ROUTES.logic, backend);
    if (expectedHash) url.searchParams.set("hash", expectedHash);
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) throw new Error(`GET ${url.pathname}: HTTP ${res.status}`);

    // Check X-Ama-Needs before reading or importing an incompatible bundle.
    const headerNeedsRaw = res.headers.get("x-ama-needs");
    if (headerNeedsRaw !== null) {
      const trimmed = headerNeedsRaw.trim();
      if (!/^\d+$/.test(trimmed)) {
        await res.body?.cancel().catch(() => {});
        throw new PermanentLogicError("invalid X-Ama-Needs header");
      }
      const headerNeeds = Number.parseInt(trimmed, 10);
      if (headerNeeds < 1) {
        await res.body?.cancel().catch(() => {});
        throw new PermanentLogicError("invalid X-Ama-Needs header");
      }
      if (headerNeeds > BOOTSTRAP) {
        await res.body?.cancel().catch(() => {});
        return { kind: "needs-update", needs: headerNeeds };
      }
    }

    const headerHash = res.headers.get("x-ama-hash")?.trim() ?? null;
    if (headerHash !== null) {
      if (!isSha256Hex(headerHash)) {
        await res.body?.cancel().catch(() => {});
        throw new PermanentLogicError("invalid X-Ama-Hash header");
      }
      if (expectedHash && headerHash !== expectedHash) {
        await res.body?.cancel().catch(() => {});
        throw new PermanentLogicError(
          "X-Ama-Hash header did not match expected hash",
        );
      }
    }

    const bytes = new Uint8Array(await res.arrayBuffer());
    const hash = sha256Hex(bytes);
    if (expectedHash && hash !== expectedHash) {
      throw new PermanentLogicError(
        "served logic hash did not match expected hash",
      );
    }
    if (headerHash && hash !== headerHash) {
      throw new PermanentLogicError(
        "served logic hash did not match X-Ama-Hash header",
      );
    }
    await mkdir(logicDir, { recursive: true });
    const filePath = join(logicDir, `${hash}.mjs`);
    await writeFileAtomic(filePath, bytes);
    const mod = await loadLogicModule(filePath);
    if (mod.NEEDS > BOOTSTRAP) {
      return { kind: "needs-update", needs: mod.NEEDS };
    }
    return { kind: "loaded", hash, mod };
  }

  async function loadCachedLogic(): Promise<{
    hash: string;
    mod: LogicModule;
  } | null> {
    try {
      const raw = await readFile(lastGoodFile, "utf8");
      const data = JSON.parse(raw) as { hash?: unknown };
      if (!isSha256Hex(data.hash)) return null;
      const filePath = join(logicDir, `${data.hash}.mjs`);
      const mod = await loadLogicModule(filePath);
      return { hash: data.hash, mod };
    } catch {
      return null;
    }
  }

  async function loadPackagedLogic(): Promise<{
    hash: string;
    mod: LogicModule;
  }> {
    const bytes = await readFile(packagedLogic);
    const hash = sha256Hex(bytes);
    const mod = await loadLogicModule(packagedLogic);
    return { hash, mod };
  }

  async function loadInitialLogic(): Promise<void> {
    let startupNotice: AppNotice | null = null;

    // 1. Try the backend's logic if it answers within 1 s.
    try {
      const fetched = await fetchBackendLogic(undefined, STARTUP_FETCH_MS);
      if (fetched.kind === "needs-update") {
        startupNotice = {
          kind: "update",
          text: `Ama needs an update (bootstrap ${BOOTSTRAP}, server needs ${fetched.needs}).`,
        };
      } else {
        const res = tryAttach(fetched.mod);
        if (res.ok) {
          current = {
            mod: fetched.mod,
            hash: fetched.hash,
            controller: res.controller,
          };
          await saveLastGood(fetched.hash, fetched.mod.NEEDS);
          return;
        }
        failedHash = fetched.hash;
        startupNotice = {
          kind: "error",
          text: `Backend logic failed to attach: ${errorMessage(res.error)}`,
        };
      }
    } catch {
      // Backend is down or slow; fall back to cached or packaged logic.
    }

    // 2. Fall back to the cached last good logic.
    const cached = await loadCachedLogic();
    if (cached && cached.mod.NEEDS <= BOOTSTRAP) {
      const res = tryAttach(cached.mod);
      if (res.ok) {
        current = {
          mod: cached.mod,
          hash: cached.hash,
          controller: res.controller,
        };
        if (startupNotice) showNotice(startupNotice);
        return;
      }
    }

    // 3. Fall back to the packaged logic.js next to bootstrap.js.
    const packaged = await loadPackagedLogic();
    const res = tryAttach(packaged.mod);
    if (!res.ok) throw res.error;
    current = {
      mod: packaged.mod,
      hash: packaged.hash,
      controller: res.controller,
    };
    if (startupNotice) showNotice(startupNotice);
  }

  function reconnectStream(): void {
    reconnectNow = true;
    streamAbort?.abort();
    sleepAbort?.abort();
  }

  let swapping = false;
  let queuedCode: AppCode | null = null;

  async function enqueueCode(code: AppCode): Promise<void> {
    if (swapping) {
      queuedCode = code;
      return;
    }
    swapping = true;
    let next: AppCode | null = code;
    try {
      while (next && !quitting) {
        await applyCode(next);
        next = queuedCode;
        queuedCode = null;
      }
    } finally {
      swapping = false;
    }
  }

  async function applyCode(code: AppCode): Promise<void> {
    clearFetchRetry();
    if (code.needs > BOOTSTRAP) {
      showNotice({
        kind: "update",
        text: `Ama needs an update (bootstrap ${BOOTSTRAP}, server needs ${code.needs}).`,
      });
      return;
    }
    if (current && code.hash === current.hash) {
      fetchRetryHash = null;
      fetchRetryDelayMs = FETCH_RETRY_MS;
      if (noticeState?.kind === "update") showNotice(null);
      return;
    }
    if (code.hash === failedHash) return;

    let fetched: FetchLogicResult;
    try {
      fetched = await fetchBackendLogic(code.hash, SWAP_FETCH_MS);
    } catch (err) {
      // Only permanently skip on hash mismatch or module import/export errors.
      if (err instanceof PermanentLogicError) {
        failedHash = code.hash;
      } else {
        scheduleFetchRetry(code);
      }
      showNotice({
        kind: "error",
        text: `Could not load new logic: ${errorMessage(err)}`,
      });
      return;
    }

    fetchRetryHash = null;
    fetchRetryDelayMs = FETCH_RETRY_MS;

    if (fetched.kind === "needs-update") {
      showNotice({
        kind: "update",
        text: `Ama needs an update (bootstrap ${BOOTSTRAP}, server needs ${fetched.needs}).`,
      });
      return;
    }

    const previous = current;
    previous?.controller.abort();

    const attached = tryAttach(fetched.mod);
    if (attached.ok) {
      current = {
        mod: fetched.mod,
        hash: fetched.hash,
        controller: attached.controller,
      };
      failedHash = null;
      await saveLastGood(fetched.hash, fetched.mod.NEEDS);
      showNotice(null);
      reconnectStream();
      return;
    }

    failedHash = code.hash;
    let recovered = false;
    if (previous) {
      const restored = tryAttach(previous.mod);
      if (restored.ok) {
        current = {
          mod: previous.mod,
          hash: previous.hash,
          controller: restored.controller,
        };
        recovered = true;
      }
    }
    if (!recovered) {
      try {
        const packaged = await loadPackagedLogic();
        const fallback = tryAttach(packaged.mod);
        if (fallback.ok) {
          current = {
            mod: packaged.mod,
            hash: packaged.hash,
            controller: fallback.controller,
          };
          recovered = true;
        }
      } catch {
        // Packaged fallback also failed.
      }
    }
    if (!recovered) {
      current = null;
    }
    if (current?.hash !== previous?.hash) {
      reconnectStream();
    }
    showNotice({
      kind: "error",
      text: `New logic failed to attach: ${errorMessage(attached.error)}`,
    });
  }

  async function runEval(token: string): Promise<void> {
    const url = new URL(`/api/eval/${encodeURIComponent(token)}`, backend);
    const file = join(evalDir, `eval-${randomUUID()}.mjs`);
    let answer: Awaited<ReturnType<typeof answerOf>>;
    try {
      answer = await answerOf(
        async () => {
          await mkdir(evalDir, { recursive: true });
          const res = await fetch(url);
          if (!res.ok)
            throw new Error(`GET ${url.pathname}: HTTP ${res.status}`);
          const js = await res.text();
          await writeFile(file, js, { mode: 0o600 });
          return import(pathToFileURL(file).href);
        },
        () => makeHost(current?.controller.signal ?? null),
      );
    } finally {
      await rm(file, { force: true }).catch(() => {});
    }
    await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: backend.origin,
      },
      body: JSON.stringify(answer),
    }).catch(() => {});
  }

  async function sleepInterruptible(ms: number): Promise<void> {
    sleepAbort = new AbortController();
    try {
      await sleep(ms, undefined, { signal: sleepAbort.signal });
    } catch {
      // Interrupted by quit or immediate reconnect.
    } finally {
      sleepAbort = null;
    }
  }

  async function watchEvents(): Promise<void> {
    let retryMs = DEFAULT_RETRY_MS;
    let errorBackoffMs = DEFAULT_RETRY_MS;
    while (!quitting) {
      const url = new URL(APP_ROUTES.events, backend);
      url.searchParams.set("app-id", appId);
      if (current?.hash) url.searchParams.set("code", current.hash);
      url.searchParams.set("bootstrap", String(BOOTSTRAP));

      const controller = new AbortController();
      streamAbort = controller;
      reconnectNow = false;
      let badHttpResponse = false;

      try {
        const res = await fetch(url, {
          headers: { Accept: "text/event-stream" },
          signal: controller.signal,
        });
        const contentType = res.headers.get("content-type") ?? "";
        if (res.ok && res.body && contentType.includes("text/event-stream")) {
          errorBackoffMs = DEFAULT_RETRY_MS;
          const parser = new SseParser(
            (ev) => {
              if (ev.event === "code") {
                const code = parseAppCode(ev.data);
                if (code) void enqueueCode(code);
              } else if (ev.event === "eval") {
                const token = ev.data.trim();
                if (token) void runEval(token);
              }
            },
            (ms) => {
              retryMs = Math.max(50, ms);
            },
          );
          const decoder = new TextDecoder();
          const reader = res.body.getReader();
          try {
            for (;;) {
              const { done, value } = await reader.read();
              if (done) break;
              parser.feed(decoder.decode(value, { stream: true }));
            }
            parser.feed(decoder.decode());
          } finally {
            reader.releaseLock();
          }
        } else {
          // Non-OK (e.g. 404 before phase 2 server lands) or non-SSE response: back off.
          badHttpResponse = true;
          await res.body?.cancel().catch(() => {});
        }
      } catch {
        // Connection cut or refused (e.g. during apply restart): reconnect after retryMs.
      } finally {
        if (streamAbort === controller) streamAbort = null;
      }

      if (quitting) break;
      if (!reconnectNow) {
        if (badHttpResponse) {
          await sleepInterruptible(errorBackoffMs);
          errorBackoffMs = Math.min(errorBackoffMs * 2, MAX_ERROR_BACKOFF_MS);
        } else {
          await sleepInterruptible(retryMs);
        }
      }
    }
  }

  await loadInitialLogic();
  void watchEvents();
}
