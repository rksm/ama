// The app's fixed bootstrap (APP.org, "The bootstrap"). Built into the
// package alongside preload.cjs and the fallback logic.js; changes only with a
// deploy and a restart of Ama.
//
// Owns the single-instance lock, settings, Chromium switches, the BaseWindow,
// the persist:ama partition, the strip view, the logic's loader/cache/swap,
// the backend's /api/app/events stream, and ama live eval app/<id>.

import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { EventEmitter, setMaxListeners } from "node:events";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  app,
  BaseWindow,
  type IpcMainInvokeEvent,
  ipcMain,
  Menu,
  type Session,
  session,
  WebContentsView,
} from "electron";
import { answerOf } from "../live/answer.ts";
import { APP_ROUTES, type AppCode, type AppSettings } from "../shared/app.ts";
import { errorMessage } from "../shared/errors.ts";
import { type AppHost, type AppNotice, PARTITION } from "./host.ts";
import {
  isSha256Hex,
  parseAppCode,
  parseCliUrls,
  parseSettings,
  resolveBackend,
  SseParser,
} from "./rules.ts";
import { emptyTabsState } from "./tabs.ts";

/** Incremented whenever bootstrap, preload, or the host's shape changes. */
export const BOOTSTRAP = 1;

/** How long startup waits for the backend's logic before falling back (ms). */
const STARTUP_FETCH_MS = 1_000;
/** How long a live logic swap waits to download a bundle (ms). */
const SWAP_FETCH_MS = 5_000;
/** Default reconnect delay after the SSE stream cuts (ms). */
const DEFAULT_RETRY_MS = 300;

interface LogicModule {
  NEEDS: number;
  attach(host: AppHost, signal: AbortSignal): void;
}

interface AttachedLogic {
  mod: LogicModule;
  hash: string;
  controller: AbortController;
}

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

/** Reads config.yaml's app section through `ama app --settings`. */
function readSettings(): AppSettings {
  const ama = process.env.AMA_BIN || "ama";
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
  const mod = (await import(pathToFileURL(filePath).href)) as Record<
    string,
    unknown
  >;
  if (typeof mod.NEEDS !== "number" || typeof mod.attach !== "function") {
    throw new Error("logic module must export NEEDS (number) and attach()");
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

  const tabSession = session.fromPartition(PARTITION);
  const stripSession = session.fromPartition("ama-strip");
  denyAllPermissions(tabSession);
  denyAllPermissions(stripSession);

  const window = new BaseWindow({
    width: 1280,
    height: 860,
    title: "Ama",
    autoHideMenuBar: true,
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

  let activeSignal: AbortSignal | null = null;
  let current: AttachedLogic | null = null;
  let failedHash: string | null = null;
  let quitting = false;
  let streamAbort: AbortController | null = null;
  let reconnectNow = false;
  let sleepAbort: AbortController | null = null;

  const host: AppHost = {
    window,
    strip,
    views: new Map(),
    tabs: emptyTabsState(),
    settings,
    backend,
    dataDir,
    preload,
    partition: PARTITION,
    pendingUrls: [...initialUrls],
    notice: null,
    events,

    showNotice(notice: AppNotice | null): void {
      host.notice = notice;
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
    ): void {
      const signal = activeSignal;
      if (!signal || signal.aborted) return;
      emitter.on(event as never, listener);
      signal.addEventListener(
        "abort",
        () => {
          try {
            emitter.removeListener(event as never, listener);
          } catch {
            // The emitter (such as a closed WebContents) may already be destroyed.
          }
        },
        { once: true },
      );
    },

    handle(
      channel: string,
      handler: (
        event: IpcMainInvokeEvent,
        ...args: unknown[]
      ) => unknown | Promise<unknown>,
    ): void {
      const signal = activeSignal;
      if (!signal || signal.aborted) return;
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
      host.pendingUrls.push(...urls);
      events.emit("open-urls");
    }
  });

  app.on("window-all-closed", () => {
    app.quit();
  });

  app.on("before-quit", () => {
    quitting = true;
    streamAbort?.abort();
    sleepAbort?.abort();
  });

  app.on("will-quit", () => {
    current?.controller.abort();
    current = null;
    activeSignal = null;
  });

  function tryAttach(
    mod: LogicModule,
  ): { ok: true; controller: AbortController } | { ok: false; error: unknown } {
    const controller = new AbortController();
    setMaxListeners(0, controller.signal);
    activeSignal = controller.signal;
    try {
      mod.attach(host, controller.signal);
      return { ok: true, controller };
    } catch (error) {
      controller.abort();
      activeSignal = null;
      return { ok: false, error };
    }
  }

  async function saveLastGood(hash: string, needs: number): Promise<void> {
    try {
      await mkdir(logicDir, { recursive: true });
      await writeFileAtomic(lastGoodFile, JSON.stringify({ hash, needs }));
    } catch (err) {
      console.error(`failed to save last good logic: ${errorMessage(err)}`);
    }
  }

  async function fetchBackendLogic(
    expectedHash: string | undefined,
    timeoutMs: number,
  ): Promise<{ hash: string; mod: LogicModule }> {
    const url = new URL(APP_ROUTES.logic, backend);
    if (expectedHash) url.searchParams.set("hash", expectedHash);
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) throw new Error(`GET ${url.pathname}: HTTP ${res.status}`);
    const bytes = new Uint8Array(await res.arrayBuffer());
    const hash = sha256Hex(bytes);
    if (expectedHash && hash !== expectedHash) {
      throw new Error("served logic hash did not match expected hash");
    }
    await mkdir(logicDir, { recursive: true });
    const filePath = join(logicDir, `${hash}.mjs`);
    await writeFileAtomic(filePath, bytes);
    const mod = await loadLogicModule(filePath);
    return { hash, mod };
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

  async function loadInitialLogic(): Promise<void> {
    let startupNotice: AppNotice | null = null;

    // 1. Try the backend's logic if it answers within 1 s.
    try {
      const fetched = await fetchBackendLogic(undefined, STARTUP_FETCH_MS);
      if (fetched.mod.NEEDS > BOOTSTRAP) {
        startupNotice = {
          kind: "update",
          text: `Ama needs an update (bootstrap ${BOOTSTRAP}, server needs ${fetched.mod.NEEDS}).`,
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
        if (startupNotice) host.showNotice(startupNotice);
        return;
      }
    }

    // 3. Fall back to the packaged logic.js next to bootstrap.js.
    const packagedBytes = await readFile(packagedLogic);
    const packagedHash = sha256Hex(packagedBytes);
    const packagedMod = await loadLogicModule(packagedLogic);
    const res = tryAttach(packagedMod);
    if (!res.ok) throw res.error;
    current = {
      mod: packagedMod,
      hash: packagedHash,
      controller: res.controller,
    };
    if (startupNotice) host.showNotice(startupNotice);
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
    if (code.needs > BOOTSTRAP) {
      host.showNotice({
        kind: "update",
        text: `Ama needs an update (bootstrap ${BOOTSTRAP}, server needs ${code.needs}).`,
      });
      return;
    }
    if (current && code.hash === current.hash) {
      if (host.notice?.kind === "update") host.showNotice(null);
      return;
    }
    if (code.hash === failedHash) return;

    let fetched: { hash: string; mod: LogicModule };
    try {
      fetched = await fetchBackendLogic(code.hash, SWAP_FETCH_MS);
    } catch (err) {
      failedHash = code.hash;
      host.showNotice({
        kind: "error",
        text: `Could not load new logic: ${errorMessage(err)}`,
      });
      return;
    }

    if (fetched.mod.NEEDS > BOOTSTRAP) {
      host.showNotice({
        kind: "update",
        text: `Ama needs an update (bootstrap ${BOOTSTRAP}, server needs ${fetched.mod.NEEDS}).`,
      });
      return;
    }

    const previous = current;
    previous?.controller.abort();
    activeSignal = null;

    const attached = tryAttach(fetched.mod);
    if (attached.ok) {
      current = {
        mod: fetched.mod,
        hash: fetched.hash,
        controller: attached.controller,
      };
      failedHash = null;
      await saveLastGood(fetched.hash, fetched.mod.NEEDS);
      host.showNotice(null);
      reconnectStream();
      return;
    }

    failedHash = code.hash;
    if (previous) {
      const restored = tryAttach(previous.mod);
      if (restored.ok) {
        current = {
          mod: previous.mod,
          hash: previous.hash,
          controller: restored.controller,
        };
      }
    }
    host.showNotice({
      kind: "error",
      text: `New logic failed to attach: ${errorMessage(attached.error)}`,
    });
  }

  async function runEval(token: string): Promise<void> {
    const url = new URL(`/api/eval/${encodeURIComponent(token)}`, backend);
    await mkdir(evalDir, { recursive: true });
    const file = join(evalDir, `eval-${randomUUID()}.mjs`);
    let answer: Awaited<ReturnType<typeof answerOf>>;
    try {
      answer = await answerOf(
        async () => {
          const res = await fetch(url);
          if (!res.ok)
            throw new Error(`GET ${url.pathname}: HTTP ${res.status}`);
          const js = await res.text();
          await writeFile(file, js, { mode: 0o600 });
          return import(pathToFileURL(file).href);
        },
        () => host,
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
    const sig = sleepAbort.signal;
    await new Promise<void>((resolve) => {
      if (sig.aborted) {
        resolve();
        return;
      }
      const timer = setTimeout(() => {
        sig.removeEventListener("abort", onAbort);
        resolve();
      }, ms);
      const onAbort = () => {
        clearTimeout(timer);
        resolve();
      };
      sig.addEventListener("abort", onAbort, { once: true });
    });
    sleepAbort = null;
  }

  async function watchEvents(): Promise<void> {
    let retryMs = DEFAULT_RETRY_MS;
    while (!quitting) {
      const url = new URL(APP_ROUTES.events, backend);
      url.searchParams.set("app-id", appId);
      if (current?.hash) url.searchParams.set("code", current.hash);
      url.searchParams.set("bootstrap", String(BOOTSTRAP));

      const controller = new AbortController();
      streamAbort = controller;
      reconnectNow = false;

      try {
        const res = await fetch(url, {
          headers: { Accept: "text/event-stream" },
          signal: controller.signal,
        });
        if (res.ok && res.body) {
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
        }
      } catch {
        // Stream cut or aborted; reconnect below unless quitting.
      } finally {
        if (streamAbort === controller) streamAbort = null;
      }

      if (quitting) break;
      if (!reconnectNow) {
        await sleepInterruptible(retryMs);
      }
    }
  }

  await loadInitialLogic();
  void watchEvents();
}
