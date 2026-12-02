// End-to-end check of Ama's Chrome features (BRIEF.org, "Links, navigation,
// permissions, and Chrome features"):
// - spellchecker languages from settings (with unknown codes skipped and logged);
// - context menu items for a link, a misspelled word in an editable field, an
//   image, and selected text, read from the main process by patching
//   Menu.prototype.popup via the eval path;
// - shared zoom via C-=, C-+, C--, and C-0 across all tabs and new tabs (also
//   triggered from the strip while the strip stays at 100 %), persisted in
//   host.dataDir across relaunches, with no leaked listeners after a live swap;
// - real X11 mouse back and forward buttons (xdotool click 8 / 9) stepping
//   exactly one entry per click over three history entries so frame.ts's
//   popstate steps the active window.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { NEEDS } from "../src/app/needs.ts";
import type { EvalAnswer } from "../src/live/answer.ts";
import { APP_ROUTES } from "../src/shared/app.ts";
import { startTestDashboard } from "./browser.ts";
import { type FakeSession, fakeSession, waitFor } from "./fake-session.ts";

const ROOT = resolve(import.meta.dir, "..");
const CHECK_MS = 60_000;

interface CdpTarget {
  id: string;
  type: string;
  url: string;
  title: string;
  webSocketDebuggerUrl?: string;
}

interface RecordedMenuItem {
  label: string;
  type: string;
  enabled: boolean;
}

interface RecordedContextMenu {
  params: {
    linkURL: string;
    mediaType: string;
    hasImageContents: boolean;
    isEditable: boolean;
    misspelledWord: string;
    suggestions: string[];
  } | null;
  items: RecordedMenuItem[];
}

/** Finds a free TCP port on 127.0.0.1. */
async function freePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const srv = createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close(() => reject(new Error("could not get free port")));
        return;
      }
      const { port } = addr;
      srv.close((err) => (err ? reject(err) : resolvePort(port)));
    });
  });
}

/** Locates a binary from nixpkgs pinned by flake.lock (building it if not in the store). */
async function findNixBin(pkg: string, bin: string): Promise<string> {
  const evalProc = Bun.spawn(
    ["nix", "eval", "--raw", "--inputs-from", ROOT, `nixpkgs#${pkg}.outPath`],
    { stdout: "pipe", stderr: "pipe" },
  );
  const outPath = (await new Response(evalProc.stdout).text()).trim();
  if ((await evalProc.exited) === 0 && outPath) {
    const binPath = join(outPath, "bin", bin);
    if (existsSync(binPath)) return binPath;
    const buildProc = Bun.spawn(
      ["nix", "build", "--no-link", "--inputs-from", ROOT, `nixpkgs#${pkg}`],
      { stdout: "ignore", stderr: "pipe" },
    );
    if ((await buildProc.exited) === 0 && existsSync(binPath)) return binPath;
  }
  throw new Error(`${pkg} (${bin}) not found in nixpkgs`);
}

/** Locates electron_45 from AMA_ELECTRON or nixpkgs pinned by flake.lock. */
async function findElectron(): Promise<string> {
  if (process.env.AMA_ELECTRON) return process.env.AMA_ELECTRON;
  return findNixBin("electron_45", "electron");
}

/**
 * Fetches Electron 45's pinned en-US Hunspell dictionary once into the Nix
 * store (fixed-output by SRI hash) so later runs never touch Google's CDN.
 */
async function findEnUsBdic(): Promise<string> {
  const proc = Bun.spawn(
    [
      "nix",
      "store",
      "prefetch-file",
      "--json",
      "--expected-hash",
      "sha256-sNgOa2xUkYeTZeF27L2YB0YCpmNCm8/PsKWoN1wFHxM=",
      "https://redirector.gvt1.com/edgedl/chrome/dict/en-us-10-2.bdic",
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  const [code, out, err] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  if (code !== 0) {
    throw new Error(`nix store prefetch-file en-us-10-2.bdic failed: ${err}`);
  }
  const parsed = JSON.parse(out) as { storePath?: string };
  if (!parsed.storePath || !existsSync(parsed.storePath)) {
    throw new Error(`missing prefetched en-US dictionary: ${out}`);
  }
  return parsed.storePath;
}

/** Starts an isolated session dbus-daemon with no activatable service dirs. */
async function startDbus(
  runtimeDir: string,
  env: Record<string, string>,
): Promise<{
  address: string;
  proc: Bun.Subprocess;
}> {
  const confPath = join(runtimeDir, "dbus.conf");
  writeFileSync(
    confPath,
    `<!DOCTYPE busconfig PUBLIC "-//freedesktop//DTD D-Bus Bus Configuration 1.0//EN" "http://www.freedesktop.org/standards/dbus/1.0/busconfig.dtd">
<busconfig>
  <type>session</type>
  <listen>unix:dir=${runtimeDir}</listen>
  <policy context="default">
    <allow send_destination="*" eavesdrop="true"/>
    <allow eavesdrop="true"/>
    <allow own="*"/>
  </policy>
</busconfig>
`,
  );
  const proc = Bun.spawn(
    [
      "dbus-daemon",
      `--config-file=${confPath}`,
      "--nofork",
      "--print-address=1",
    ],
    { env, stdout: "pipe", stderr: "ignore" },
  );
  const reader = proc.stdout.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done)
        throw new Error("dbus-daemon exited before reporting an address");
      buf += decoder.decode(value, { stream: true });
      const nl = buf.indexOf("\n");
      if (nl >= 0) {
        const address = buf.slice(0, nl).trim();
        if (!address) throw new Error("empty dbus-daemon address");
        return { address, proc };
      }
    }
  } finally {
    reader.releaseLock();
  }
}

/** Starts a private Xvfb server and returns its display number and process. */
async function startXvfb(): Promise<{
  display: string;
  proc: Bun.Subprocess;
}> {
  const proc = Bun.spawn(
    [
      "Xvfb",
      "-displayfd",
      "1",
      "-screen",
      "0",
      "1280x900x24",
      "-nolisten",
      "tcp",
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  const reader = proc.stdout.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) throw new Error("Xvfb exited before reporting a display");
      buf += decoder.decode(value, { stream: true });
      const nl = buf.indexOf("\n");
      if (nl >= 0) {
        const num = buf.slice(0, nl).trim();
        if (!/^\d+$/.test(num)) {
          throw new Error(`unexpected Xvfb displayfd output: ${num}`);
        }
        return { display: `:${num}`, proc };
      }
    }
  } finally {
    reader.releaseLock();
  }
}

/** Builds bootstrap.js, preload.cjs, and logic.js into `dir` using `bun build`. */
async function buildApp(dir: string): Promise<void> {
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({ name: "Ama", type: "module", main: "bootstrap.js" }),
  );
  const jobs: [string, string, "esm" | "cjs"][] = [
    ["src/app/bootstrap.ts", "bootstrap.js", "esm"],
    ["src/app/preload.ts", "preload.cjs", "cjs"],
    ["src/app/logic.ts", "logic.js", "esm"],
  ];
  for (const [entry, out, format] of jobs) {
    const proc = Bun.spawn(
      [
        "bun",
        "build",
        join(ROOT, entry),
        "--target=node",
        `--format=${format}`,
        "--external=electron",
        `--outfile=${join(dir, out)}`,
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    const [code, err] = await Promise.all([
      proc.exited,
      new Response(proc.stderr).text(),
    ]);
    if (code !== 0) {
      throw new Error(`bun build ${entry} failed: ${err}`);
    }
  }
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/** Dispatches a single CDP command on a short-lived WebSocket connection. */
async function cdpSend<T = unknown>(
  wsUrl: string,
  method: string,
  params: Record<string, unknown> = {},
): Promise<T> {
  return new Promise((resolveCmd, rejectCmd) => {
    const ws = new WebSocket(wsUrl);
    const timer = setTimeout(() => {
      ws.close();
      rejectCmd(new Error(`CDP timeout calling: ${method}`));
    }, 10_000);
    ws.onopen = () => {
      ws.send(JSON.stringify({ id: 1, method, params }));
    };
    ws.onmessage = (ev) => {
      const msg = JSON.parse(String(ev.data)) as {
        id?: number;
        result?: T;
        error?: { message: string };
      };
      if (msg.id !== 1) return;
      clearTimeout(timer);
      ws.close();
      if (msg.error) {
        rejectCmd(new Error(msg.error.message));
      } else {
        resolveCmd(msg.result as T);
      }
    };
    ws.onerror = () => {
      clearTimeout(timer);
      rejectCmd(new Error(`CDP WebSocket error for ${wsUrl}`));
    };
  });
}

/** Evaluates JS in a CDP target via a short-lived WebSocket connection. */
async function cdpEval<T>(wsUrl: string, expression: string): Promise<T> {
  const res = await cdpSend<{
    result?: { value?: T };
    exceptionDetails?: {
      text: string;
      exception?: { description?: string };
    };
  }>(wsUrl, "Runtime.evaluate", {
    expression,
    returnByValue: true,
    awaitPromise: true,
  });
  if (res.exceptionDetails) {
    throw new Error(
      res.exceptionDetails.exception?.description ?? res.exceptionDetails.text,
    );
  }
  return res.result?.value as T;
}

/** Sends a left-click or right-click at (x, y) via CDP. */
async function cdpClick(
  wsUrl: string,
  x: number,
  y: number,
  button: "left" | "right",
): Promise<void> {
  await cdpSend(wsUrl, "Input.dispatchMouseEvent", {
    type: "mousePressed",
    x,
    y,
    button,
    clickCount: 1,
  });
  await cdpSend(wsUrl, "Input.dispatchMouseEvent", {
    type: "mouseReleased",
    x,
    y,
    button,
    clickCount: 1,
  });
}

describe("Ama Chrome features (phase 5)", () => {
  let session: FakeSession;
  let dashboard: Awaited<ReturnType<typeof startTestDashboard>>;
  let proxy: Bun.Server<undefined>;
  let xvfb: { display: string; proc: Bun.Subprocess } | undefined;
  let dbus: { address: string; proc: Bun.Subprocess } | undefined;
  let electronBin = "";
  let xdotoolBin = "";
  let appDir = "";
  let userDataDir = "";
  let baseLogicCode = "";
  let cleanEnv: Record<string, string> = {};
  let electronProc: Bun.Subprocess | undefined;
  let electronStderr = "";
  let cdpPort = 0;
  let openedLinksFile = "";

  const bundles = new Map<string, string>();
  let currentCode: { hash: string; needs: number } = { hash: "", needs: NEEDS };
  const sseClients = new Set<{
    code: string | null;
    send: (text: string) => void;
  }>();
  const pendingEvals = new Map<
    string,
    { js: string; resolve: (ans: EvalAnswer) => void }
  >();

  function broadcastCode(hash: string, needs: number): void {
    currentCode = { hash, needs };
    const msg = `event: code\ndata: ${JSON.stringify(currentCode)}\n\n`;
    for (const client of sseClients) client.send(msg);
  }

  async function runAppEval<T = unknown>(js: string): Promise<T> {
    await waitFor(() => sseClients.size > 0, "connected app SSE stream");
    const client = [...sseClients][sseClients.size - 1];
    if (!client) throw new Error("no connected app client");
    const token = crypto.randomUUID();
    const result = Promise.withResolvers<EvalAnswer>();
    pendingEvals.set(token, { js, resolve: result.resolve });
    client.send(`event: eval\ndata: ${token}\n\n`);
    const answer = await Promise.race([
      result.promise,
      Bun.sleep(10_000).then(() => {
        throw new Error("timed out waiting for app eval answer");
      }),
    ]);
    pendingEvals.delete(token);
    if (!answer.ok) {
      throw new Error(`app eval failed: ${answer.error}`);
    }
    return answer.result as T;
  }

  async function listTargets(): Promise<CdpTarget[]> {
    const res = await fetch(`http://127.0.0.1:${cdpPort}/json/list`);
    return (await res.json()) as CdpTarget[];
  }

  async function findStripTarget(): Promise<CdpTarget> {
    let found: CdpTarget | undefined;
    await waitFor(async () => {
      const targets = await listTargets();
      found = targets.find(
        (t) =>
          t.type === "page" &&
          t.url.startsWith("data:text/html") &&
          Boolean(t.webSocketDebuggerUrl),
      );
      return Boolean(found);
    }, "strip WebContentsView target");
    if (!found) throw new Error("strip target missing");
    return found;
  }

  async function listTabTargets(): Promise<CdpTarget[]> {
    const origin = `http://127.0.0.1:${proxy.port}`;
    const targets = await listTargets();
    return targets.filter(
      (t) =>
        t.type === "page" &&
        t.url.startsWith(origin) &&
        Boolean(t.webSocketDebuggerUrl),
    );
  }

  async function launchElectron(): Promise<void> {
    cdpPort = await freePort();
    electronStderr = "";
    const proc = Bun.spawn(
      [
        electronBin,
        appDir,
        "--ozone-platform=x11",
        "--password-store=basic",
        `--user-data-dir=${userDataDir}`,
        `--remote-debugging-port=${cdpPort}`,
        "--no-sandbox",
        "--disable-gpu",
      ],
      {
        env: cleanEnv,
        stdout: "ignore",
        stderr: "pipe",
      },
    );
    electronProc = proc;
    void (async () => {
      for await (const chunk of proc.stderr.pipeThrough(
        new TextDecoderStream(),
      )) {
        electronStderr += chunk;
      }
    })();

    await waitFor(async () => {
      try {
        const targets = await listTabTargets();
        if (targets.length === 0 || !targets[0]?.webSocketDebuggerUrl) {
          return false;
        }
        return await cdpEval<boolean>(
          targets[0].webSocketDebuggerUrl,
          "Boolean(window.amaApp) && document.readyState === 'complete'",
        );
      } catch {
        return false;
      }
    }, "Electron app initial tab with window.amaApp");
    await findStripTarget();
    await waitFor(() => sseClients.size > 0, "app SSE connected");
  }

  async function stopElectron(): Promise<void> {
    if (!electronProc) return;
    const proc = electronProc;
    electronProc = undefined;
    if (sseClients.size > 0) {
      await runAppEval(
        `import { app } from "electron"; export default () => { setImmediate(() => app.quit()); return true; };`,
      ).catch(() => {});
    }
    const exited = await Promise.race([
      proc.exited.then(() => true),
      Bun.sleep(3_000).then(() => false),
    ]);
    if (!exited) {
      proc.kill();
      await proc.exited.catch(() => {});
    }
    sseClients.clear();
  }

  beforeAll(async () => {
    session = fakeSession("app-chrome");
    session.start();
    const wsId = await session.workspace("w1", "work");
    await session.agent("agent-one", wsId, { name: "Agent One" });

    dashboard = await startTestDashboard(session, 0);
    await fetch(new URL("/", dashboard.url));

    appDir = join(session.dir, "app");
    await buildApp(appDir);
    baseLogicCode = readFileSync(join(appDir, "logic.js"), "utf8");
    const baseHash = sha256(baseLogicCode);
    bundles.set(baseHash, baseLogicCode);
    currentCode = { hash: baseHash, needs: NEEDS };

    proxy = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      idleTimeout: 0,
      fetch: async (req) => {
        const url = new URL(req.url);
        if (url.pathname === APP_ROUTES.logic) {
          const requested = url.searchParams.get("hash");
          const hash = requested ?? currentCode.hash;
          const js = bundles.get(hash);
          if (!js) return new Response("not found", { status: 404 });
          return new Response(js, {
            headers: {
              "Content-Type": "text/javascript; charset=utf-8",
              "Cache-Control": "no-store",
            },
          });
        }
        if (url.pathname === APP_ROUTES.events) {
          const encoder = new TextEncoder();
          let entry:
            | { code: string | null; send: (text: string) => void }
            | undefined;
          const body = new ReadableStream<Uint8Array>({
            start(controller) {
              const send = (text: string) => {
                try {
                  controller.enqueue(encoder.encode(text));
                } catch {
                  if (entry) sseClients.delete(entry);
                }
              };
              entry = { code: url.searchParams.get("code"), send };
              sseClients.add(entry);
              send("retry: 300\n\n");
              send(`event: code\ndata: ${JSON.stringify(currentCode)}\n\n`);
            },
            cancel() {
              if (entry) sseClients.delete(entry);
            },
          });
          return new Response(body, {
            headers: {
              "Content-Type": "text/event-stream",
              "Cache-Control": "no-store",
            },
          });
        }
        if (url.pathname.startsWith("/api/eval/")) {
          const token = decodeURIComponent(
            url.pathname.slice("/api/eval/".length),
          );
          const waiting = pendingEvals.get(token);
          if (!waiting) return new Response("not found", { status: 404 });
          if (req.method === "GET") {
            return new Response(waiting.js, {
              headers: {
                "Content-Type": "text/javascript; charset=utf-8",
                "Cache-Control": "no-store",
              },
            });
          }
          if (req.method === "POST") {
            const ans = (await req.json()) as EvalAnswer;
            waiting.resolve(ans);
            return new Response(null, { status: 204 });
          }
        }

        const upstream = new URL(`${url.pathname}${url.search}`, dashboard.url);
        const headers = new Headers(req.headers);
        headers.set("host", dashboard.url.host);
        if (headers.has("origin")) {
          headers.set("origin", dashboard.url.origin);
        }
        return fetch(upstream, {
          method: req.method,
          headers,
          body:
            req.method === "GET" || req.method === "HEAD"
              ? undefined
              : req.body,
          redirect: "manual",
        });
      },
    });

    const proxyOrigin = `http://127.0.0.1:${proxy.port}`;
    const fakeBin = join(session.dir, "bin");
    mkdirSync(fakeBin, { recursive: true });
    openedLinksFile = join(session.dir, "opened-links.txt");

    const fakeXdg = join(fakeBin, "xdg-open");
    writeFileSync(
      fakeXdg,
      `#!/bin/sh\nprintf '%s\\n' "$1" >> ${JSON.stringify(openedLinksFile)}\n`,
    );
    chmodSync(fakeXdg, 0o755);

    // Include one unknown language ("xx-INVALID") and a duplicate to verify
    // unknown codes are skipped with a log and valid ones are deduplicated.
    const fakeAma = join(fakeBin, "ama");
    writeFileSync(
      fakeAma,
      `#!/bin/sh\nif [ "$1" = "app" ] && [ "$2" = "--settings" ]; then\n  printf '%s\\n' '${JSON.stringify({ url: proxyOrigin, spellcheck: ["en-US", "xx-INVALID", "de-DE", "en-US"] })}'\n  exit 0\nfi\nexit 1\n`,
    );
    chmodSync(fakeAma, 0o755);

    let enUsBdic = "";
    [electronBin, xdotoolBin, enUsBdic] = await Promise.all([
      findElectron(),
      findNixBin("xdotool", "xdotool"),
      findEnUsBdic(),
    ]);
    xvfb = await startXvfb();

    const tempHome = join(session.dir, "home");
    const runtimeDir = join(session.dir, "xdg-runtime");
    userDataDir = join(session.dir, "user-data");
    mkdirSync(tempHome, { recursive: true });
    mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
    mkdirSync(join(userDataDir, "Dictionaries"), { recursive: true });
    copyFileSync(
      enUsBdic,
      join(userDataDir, "Dictionaries", "en-US-10-2.bdic"),
    );

    cleanEnv = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v === undefined) continue;
      if (
        k === "DISPLAY" ||
        k === "WAYLAND_DISPLAY" ||
        k === "XAUTHORITY" ||
        k === "XDG_SESSION_TYPE" ||
        k === "XDG_RUNTIME_DIR" ||
        k === "DBUS_SESSION_BUS_ADDRESS" ||
        k.startsWith("HERDR_") ||
        k.startsWith("AMA_")
      ) {
        continue;
      }
      cleanEnv[k] = v;
    }
    cleanEnv.DISPLAY = xvfb.display;
    cleanEnv.XDG_SESSION_TYPE = "x11";
    cleanEnv.XDG_RUNTIME_DIR = runtimeDir;
    cleanEnv.HOME = tempHome;
    cleanEnv.XDG_CONFIG_HOME = join(tempHome, ".config");
    cleanEnv.XDG_CACHE_HOME = join(tempHome, ".cache");
    cleanEnv.XDG_DATA_HOME = join(tempHome, ".local", "share");
    cleanEnv.PATH = `${fakeBin}:${cleanEnv.PATH ?? ""}`;
    cleanEnv.AMA_BIN = fakeAma;

    dbus = await startDbus(runtimeDir, cleanEnv);
    cleanEnv.DBUS_SESSION_BUS_ADDRESS = dbus.address;

    await launchElectron();
  }, CHECK_MS);

  afterAll(async () => {
    await stopElectron();
    if (dbus) {
      dbus.proc.kill();
      await dbus.proc.exited.catch(() => {});
    }
    if (xvfb) {
      xvfb.proc.kill();
      await xvfb.proc.exited.catch(() => {});
    }
    proxy?.stop(true);
    await dashboard?.stop();
    await session?.stop();
  }, CHECK_MS);

  test(
    "spellchecker enables configured languages and skips unknown ones with a log",
    async () => {
      const info = await runAppEval<{
        enabled: boolean;
        languages: string[];
      }>(`
        import { session } from "electron";
        export default (host) => {
          const ses = session.fromPartition(host.partition);
          return {
            enabled: ses.isSpellCheckerEnabled(),
            languages: ses.getSpellCheckerLanguages(),
          };
        };
      `);
      expect(info.enabled).toBe(true);
      expect(info.languages).toEqual(["en-US", "de-DE"]);
      expect(electronStderr).toContain("xx-INVALID");
    },
    CHECK_MS,
  );

  test(
    "context menu shows only the items that apply to links, misspelled words, images, and selections",
    async () => {
      const tabs = await listTabTargets();
      const ws = tabs[0]?.webSocketDebuggerUrl;
      if (!ws) throw new Error("missing tab websocket");

      const clearLastMenu = () =>
        runAppEval(`
          export default () => {
            const state = globalThis.__amaChromeMenuTest;
            state.lastParams = null;
            state.lastMenu = null;
            state.rawMenu = null;
            return true;
          };
        `);

      const readLastMenu = () =>
        runAppEval<RecordedContextMenu | null>(`
          export default () => globalThis.__amaChromeMenuTest?.lastMenu ?? null;
        `);

      try {
        // Patch Menu.prototype.popup and observe the tab's context-menu params in
        // the main process so production code needs no test hook and no native
        // GTK popup blocks the test.
        await runAppEval(`
          import { Menu } from "electron";
          export default (host) => {
            const view = host.views.get(host.tabs.selectedId);
            if (!view) throw new Error("missing selected tab");
            const state = {
              origPopup: Menu.prototype.popup,
              wc: view.webContents,
              lastParams: null,
              lastMenu: null,
              rawMenu: null,
              onContextMenu: (_ev, params) => {
                state.lastParams = {
                  linkURL: params.linkURL,
                  mediaType: params.mediaType,
                  hasImageContents: params.hasImageContents,
                  isEditable: params.isEditable,
                  misspelledWord: params.misspelledWord,
                  suggestions: params.dictionarySuggestions,
                };
              },
            };
            view.webContents.prependListener("context-menu", state.onContextMenu);
            Menu.prototype.popup = function () {
              state.rawMenu = this;
              state.lastMenu = {
                params: state.lastParams,
                items: this.items.map((item) => ({
                  label: item.label,
                  type: item.type,
                  enabled: item.enabled,
                })),
              };
            };
            globalThis.__amaChromeMenuTest = state;
            return true;
          };
        `);
        // Inject deterministic test fixtures (link, image, textarea, plain text).
        const coords = await cdpEval<{
          link: { x: number; y: number };
          img: { x: number; y: number };
          ta: { x: number; y: number };
          text: { x: number; y: number };
        }>(
          ws,
          `(() => {
            const box = document.createElement("div");
            box.id = "ama-chrome-test-box";
            box.style.cssText = "position:fixed;top:16px;left:16px;z-index:99999;background:#fff;color:#000;padding:12px;display:flex;flex-direction:column;gap:12px;font:16px/1.4 sans-serif;";

            const link = document.createElement("a");
            link.id = "ama-test-link";
            link.href = "https://example.com/ama-ctx-link";
            link.textContent = "External Link Target";
            box.appendChild(link);

            const img = document.createElement("img");
            img.id = "ama-test-img";
            img.width = 48;
            img.height = 48;
            img.src = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
            box.appendChild(img);

            const ta = document.createElement("textarea");
            ta.id = "ama-test-ta";
            ta.setAttribute("spellcheck", "true");
            ta.setAttribute("lang", "en-US");
            ta.style.cssText = "width:220px;height:48px;font:16px/1.4 monospace;padding:4px;";
            box.appendChild(ta);

            const text = document.createElement("p");
            text.id = "ama-test-text";
            text.textContent = "Selectable plain text";
            box.appendChild(text);

            document.body.appendChild(box);
            const center = (el) => {
              const r = el.getBoundingClientRect();
              return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
            };
            const taRect = ta.getBoundingClientRect();
            return {
              link: center(link),
              img: center(img),
              ta: { x: Math.round(taRect.left + 18), y: Math.round(taRect.top + 14) },
              text: center(text),
            };
          })()`,
        );

        await waitFor(
          () =>
            cdpEval<boolean>(
              ws,
              `(() => { const img = document.getElementById("ama-test-img"); return Boolean(img && img.complete && img.naturalWidth > 0); })()`,
            ),
          "test image decoded",
        );

        // 1. Link context menu: Open link in browser, Copy link address, Inspect.
        await clearLastMenu();
        await cdpClick(ws, coords.link.x, coords.link.y, "right");
        let linkMenu: RecordedContextMenu | null = null;
        await waitFor(async () => {
          linkMenu = await readLastMenu();
          return linkMenu !== null;
        }, "link context menu");
        const linkLabels = (linkMenu as unknown as RecordedContextMenu).items
          .filter((i) => i.type !== "separator")
          .map((i) => i.label);
        expect(linkLabels).toEqual([
          "Open link in browser",
          "Copy link address",
          "Inspect",
        ]);

        // Clicking "Open link in browser" invokes shell.openExternal (fake xdg-open).
        rmSync(openedLinksFile, { force: true });
        await runAppEval(`
          export default () => {
            const item = globalThis.__amaChromeMenuTest.rawMenu.items.find(
              (i) => i.label === "Open link in browser",
            );
            item.click();
            return true;
          };
        `);
        await waitFor(
          () =>
            existsSync(openedLinksFile) &&
            readFileSync(openedLinksFile, "utf8").includes(
              "https://example.com/ama-ctx-link",
            ),
          "Open link in browser launched xdg-open",
        );

        // Clicking "Copy link address" writes the URL to the clipboard.
        const copiedLink = await runAppEval<string>(`
          import { clipboard } from "electron";
          export default () => {
            const item = globalThis.__amaChromeMenuTest.rawMenu.items.find(
              (i) => i.label === "Copy link address",
            );
            item.click();
            return clipboard.readText();
          };
        `);
        expect(copiedLink).toBe("https://example.com/ama-ctx-link");

        // 2. Image context menu: Copy image, Inspect.
        await clearLastMenu();
        await cdpClick(ws, coords.img.x, coords.img.y, "right");
        let imgMenu: RecordedContextMenu | null = null;
        await waitFor(async () => {
          imgMenu = await readLastMenu();
          return imgMenu !== null;
        }, "image context menu");
        const imgLabels = (imgMenu as unknown as RecordedContextMenu).items
          .filter((i) => i.type !== "separator")
          .map((i) => i.label);
        expect(imgLabels).toEqual(["Copy image", "Inspect"]);

        // 3. Text field with a misspelled word: en-US-10-2.bdic is pre-seeded
        //    in userDataDir/Dictionaries from the Nix store, so spellcheck
        //    works without downloading from Google's CDN.
        const typeMisspelled = async () => {
          await cdpClick(ws, coords.ta.x, coords.ta.y, "left");
          await cdpEval(
            ws,
            `(() => { const ta = document.getElementById("ama-test-ta"); ta.focus(); ta.value = ""; })()`,
          );
          for (const ch of "helo ") {
            await cdpSend(ws, "Input.dispatchKeyEvent", {
              type: "keyDown",
              key: ch,
              text: ch,
            });
            await cdpSend(ws, "Input.dispatchKeyEvent", {
              type: "keyUp",
              key: ch,
            });
          }
        };

        await typeMisspelled();
        let spellMenu: RecordedContextMenu | null = null;
        let lastRetype = Date.now();
        await waitFor(
          async () => {
            await clearLastMenu();
            await cdpClick(ws, coords.ta.x, coords.ta.y, "right");
            await waitFor(async () => {
              spellMenu = await readLastMenu();
              return spellMenu !== null;
            }, "textarea context menu");
            if (spellMenu?.params?.misspelledWord) return true;
            // Only re-type occasionally (e.g. if dictionary initialized right after typing).
            if (Date.now() - lastRetype >= 1_500) {
              lastRetype = Date.now();
              await typeMisspelled();
            }
            return false;
          },
          "misspelled word detected in textarea",
          20_000,
        );

        const resolvedSpell = spellMenu as unknown as RecordedContextMenu;
        expect(resolvedSpell.params?.misspelledWord).toBe("helo");
        const firstSuggestion = resolvedSpell.params?.suggestions[0];
        expect(firstSuggestion).toBeDefined();
        const spellLabels = resolvedSpell.items
          .filter((i) => i.type !== "separator")
          .map((i) => i.label);
        expect(spellLabels).toContain(firstSuggestion as string);
        expect(spellLabels).toContain("Add to dictionary");
        expect(spellLabels).toContain("Cut");
        expect(spellLabels).toContain("Copy");
        expect(spellLabels).toContain("Paste");
        expect(spellLabels).toContain("Select all");
        expect(spellLabels).toContain("Inspect");
        expect(spellLabels).not.toContain("Open link in browser");
        expect(spellLabels).not.toContain("Copy link address");
        expect(spellLabels).not.toContain("Copy image");

        // Clicking "Add to dictionary" persists the word in the session dictionary.
        const dictWords = await runAppEval<string[]>(`
          import { session } from "electron";
          export default async (host) => {
            const item = globalThis.__amaChromeMenuTest.rawMenu.items.find(
              (i) => i.label === "Add to dictionary",
            );
            item.click();
            const ses = session.fromPartition(host.partition);
            return ses.listWordsInSpellCheckerDictionary();
          };
        `);
        expect(dictWords).toContain("helo");

        // 4. Non-editable selected text: Copy, Inspect.
        await cdpEval(
          ws,
          `(() => {
            const el = document.getElementById("ama-test-text");
            const range = document.createRange();
            range.selectNodeContents(el);
            const sel = window.getSelection();
            sel.removeAllRanges();
            sel.addRange(range);
          })()`,
        );
        await clearLastMenu();
        await cdpClick(ws, coords.text.x, coords.text.y, "right");
        let selMenu: RecordedContextMenu | null = null;
        await waitFor(async () => {
          selMenu = await readLastMenu();
          return selMenu !== null;
        }, "selection context menu");
        const selLabels = (selMenu as unknown as RecordedContextMenu).items
          .filter((i) => i.type !== "separator")
          .map((i) => i.label);
        expect(selLabels).toEqual(["Copy", "Inspect"]);
      } finally {
        await cdpEval(
          ws,
          `document.getElementById("ama-chrome-test-box")?.remove()`,
        ).catch(() => {});
        await runAppEval(`
          import { Menu } from "electron";
          export default () => {
            const state = globalThis.__amaChromeMenuTest;
            if (state) {
              Menu.prototype.popup = state.origPopup;
              if (!state.wc.isDestroyed()) {
                state.wc.removeListener("context-menu", state.onContextMenu);
              }
              delete globalThis.__amaChromeMenuTest;
            }
            return true;
          };
        `).catch(() => {});
      }
    },
    CHECK_MS,
  );

  test(
    "zoom keys zoom all tabs (keeping the strip at 100 %), apply to new tabs, survive relaunch and live swap",
    async () => {
      const readZooms = () =>
        runAppEval<{ strip: number; tabs: number[] }>(`
          export default (host) => ({
            strip: host.strip.webContents.getZoomFactor(),
            tabs: [...host.views.values()].map((v) => v.webContents.getZoomFactor()),
          });
        `);

      const sendKey = (
        target: "selected-tab" | "strip",
        keyCode: string,
        modifiers: string[],
      ) =>
        runAppEval(`
          export default (host) => {
            const wc = ${JSON.stringify(target)} === "strip"
              ? host.strip.webContents
              : host.views.get(host.tabs.selectedId)?.webContents;
            if (!wc) throw new Error("missing target webContents");
            wc.sendInputEvent({ type: "keyDown", keyCode: ${JSON.stringify(keyCode)}, modifiers: ${JSON.stringify(modifiers)} });
            wc.sendInputEvent({ type: "keyUp", keyCode: ${JSON.stringify(keyCode)}, modifiers: ${JSON.stringify(modifiers)} });
            return true;
          };
        `);

      const initialTabs = await listTabTargets();
      const tab1Ws = initialTabs[0]?.webSocketDebuggerUrl;
      if (!tab1Ws) throw new Error("missing tab1 websocket");

      // Open a second tab so we verify zoom updates every tab at once.
      await cdpEval(
        tab1Ws,
        `window.amaApp.call("new-tab", { address: "/closed" })`,
      );
      await waitFor(
        async () => (await listTabTargets()).length === 2,
        "second tab opened",
      );
      const twoTabs = await listTabTargets();
      const tab2 = twoTabs.find((t) => t.id !== initialTabs[0]?.id);
      const tab2Ws = tab2?.webSocketDebuggerUrl;
      if (!tab2Ws) throw new Error("missing tab2 websocket");
      await waitFor(
        () =>
          cdpEval<boolean>(
            tab2Ws,
            "Boolean(window.amaApp) && document.readyState === 'complete'",
          ),
        "tab2 ready",
      );

      // Start at 100 %.
      const z0 = await readZooms();
      expect(z0.strip).toBeCloseTo(1, 3);
      expect(z0.tabs.length).toBe(2);
      for (const z of z0.tabs) expect(z).toBeCloseTo(1, 3);

      // Verify C-= never reaches the page's own keydown listener.
      await cdpEval(
        tab2Ws,
        `window.__amaZoomKeySawPage = false; window.addEventListener("keydown", (e) => { if (e.ctrlKey && e.key === "=") window.__amaZoomKeySawPage = true; });`,
      );

      // Press C-= -> tabs 110 %, strip stays 100 %.
      await sendKey("selected-tab", "=", ["control"]);
      await waitFor(async () => {
        const z = await readZooms();
        return (
          Math.abs(z.strip - 1) < 1e-3 &&
          z.tabs.every((f) => Math.abs(f - 1.1) < 1e-3)
        );
      }, "all tabs zoomed to 1.1 after C-= while strip stayed at 1.0");
      expect(await cdpEval<boolean>(tab2Ws, "window.__amaZoomKeySawPage")).toBe(
        false,
      );

      // Press C-+ -> tabs 125 %, strip stays 100 %.
      await sendKey("selected-tab", "+", ["control", "shift"]);
      await waitFor(async () => {
        const z = await readZooms();
        return (
          Math.abs(z.strip - 1) < 1e-3 &&
          z.tabs.every((f) => Math.abs(f - 1.25) < 1e-3)
        );
      }, "all tabs zoomed to 1.25 after C-+ while strip stayed at 1.0");

      // C-_ (Emacs undo) and C-M-= must not zoom.
      await sendKey("selected-tab", "_", ["control", "shift"]);
      await sendKey("selected-tab", "=", ["control", "alt"]);
      await Bun.sleep(150);
      const afterIgnoredKeys = await readZooms();
      expect(afterIgnoredKeys.strip).toBeCloseTo(1, 3);
      for (const f of afterIgnoredKeys.tabs) expect(f).toBeCloseTo(1.25, 3);

      // A tab opened later inherits the shared 125 % zoom factor.
      await cdpEval(
        tab2Ws,
        `window.amaApp.call("new-tab", { address: "/stats" })`,
      );
      await waitFor(
        async () => (await listTabTargets()).length === 3,
        "third tab opened",
      );
      await waitFor(async () => {
        const z = await readZooms();
        return (
          Math.abs(z.strip - 1) < 1e-3 &&
          z.tabs.length === 3 &&
          z.tabs.every((f) => Math.abs(f - 1.25) < 1e-3)
        );
      }, "newly opened third tab inherited zoom factor 1.25");

      // Press C-- from the strip view -> tabs zoom to 110 %, strip stays 100 %.
      await sendKey("strip", "-", ["control"]);
      await waitFor(async () => {
        const z = await readZooms();
        return (
          Math.abs(z.strip - 1) < 1e-3 &&
          z.tabs.every((f) => Math.abs(f - 1.1) < 1e-3)
        );
      }, "C-- from strip zoomed all tabs to 1.1 while strip stayed at 1.0");

      // Live logic swap: attachChrome re-wires without leaking listeners.
      const countListeners = () =>
        runAppEval<[number, number]>(`
          export default (host) => {
            const wc = host.views.get(host.tabs.selectedId)?.webContents;
            if (!wc) throw new Error("missing selected tab");
            return [
              wc.listenerCount("before-input-event"),
              host.strip.webContents.listenerCount("before-input-event"),
            ];
          };
        `);
      const listenersBeforeSwap = await countListeners();
      const swappedCode = `${baseLogicCode}\n// live-swap-check\n`;
      const swappedHash = sha256(swappedCode);
      bundles.set(swappedHash, swappedCode);
      broadcastCode(swappedHash, NEEDS);
      await waitFor(
        () => [...sseClients].some((c) => c.code === swappedHash),
        "live logic swapped",
      );
      expect(await countListeners()).toEqual(listenersBeforeSwap);
      await sendKey("selected-tab", "=", ["control"]);
      await waitFor(async () => {
        const z = await readZooms();
        return (
          Math.abs(z.strip - 1) < 1e-3 &&
          z.tabs.every((f) => Math.abs(f - 1.25) < 1e-3)
        );
      }, "single zoom step after live logic swap");
      await sendKey("selected-tab", "-", ["control"]);
      await waitFor(async () => {
        const z = await readZooms();
        return (
          Math.abs(z.strip - 1) < 1e-3 &&
          z.tabs.every((f) => Math.abs(f - 1.1) < 1e-3)
        );
      }, "zoomed back to 1.1 before relaunch");

      // Relaunch Electron with the same userDataDir: zoom factor survives.
      expect(existsSync(join(userDataDir, "zoom.json"))).toBe(true);
      await stopElectron();
      await launchElectron();

      await waitFor(async () => {
        const z = await readZooms();
        return (
          Math.abs(z.strip - 1) < 1e-3 &&
          z.tabs.length >= 1 &&
          z.tabs.every((f) => Math.abs(f - 1.1) < 1e-3)
        );
      }, "zoom factor 1.1 survived relaunch in tab while strip stayed at 1.0");

      // Press C-0 -> back to 100 % everywhere.
      await sendKey("selected-tab", "0", ["control"]);
      await waitFor(async () => {
        const z = await readZooms();
        return (
          Math.abs(z.strip - 1) < 1e-3 &&
          z.tabs.every((f) => Math.abs(f - 1) < 1e-3)
        );
      }, "C-0 reset zoom back to 1.0 everywhere");
    },
    CHECK_MS,
  );

  test(
    "mouse back and forward buttons step exactly one entry per click in the tab",
    async () => {
      const tabs = await listTabTargets();
      const ws = tabs[0]?.webSocketDebuggerUrl;
      if (!ws) throw new Error("missing tab websocket");

      // The relaunch of the zoom check restored the session, so the tab
      // shows the page it showed last, not "/".
      // Build three history entries (/, /closed, /stats) so a double-step bug
      // would skip /closed and land straight on /.
      const goInFrame = async (path: string) => {
        await waitFor(
          () =>
            cdpEval<boolean>(
              ws,
              `(() => {
                const hostEl = document.querySelector(".window.active .buffer main") ?? document.querySelector(".buffer main");
                if (!hostEl) return false;
                const link = document.createElement("a");
                link.href = ${JSON.stringify(path)};
                hostEl.append(link);
                link.click();
                link.remove();
                return true;
              })()`,
            ),
          `navigated active window to ${path}`,
        );
        await waitFor(
          async () => (await cdpEval<string>(ws, "location.pathname")) === path,
          `location.pathname became ${path}`,
        );
      };

      await goInFrame("/");
      await goInFrame("/closed");
      await goInFrame("/stats");

      // Position pointer inside the selected tab view on the private Xvfb
      // display and send real X11 mouse buttons 8 (Back) and 9 (Forward) so
      // both the native window (app-command) and WebContents paths run.
      const point = await runAppEval<{ x: number; y: number }>(`
        export default (host) => {
          const cb = host.window.getContentBounds();
          const view = host.views.get(host.tabs.selectedId);
          if (!view) throw new Error("missing selected tab view");
          const vb = view.getBounds();
          return {
            x: Math.round(cb.x + vb.x + vb.width / 2),
            y: Math.round(cb.y + vb.y + vb.height / 2),
          };
        };
      `);

      const xdo = async (...args: string[]) => {
        const proc = Bun.spawn([xdotoolBin, ...args], {
          env: cleanEnv,
          stdout: "ignore",
          stderr: "pipe",
        });
        const [code, err] = await Promise.all([
          proc.exited,
          new Response(proc.stderr).text(),
        ]);
        if (code !== 0) {
          throw new Error(`xdotool ${args.join(" ")} failed: ${err}`);
        }
      };

      await xdo("mousemove", String(point.x), String(point.y));

      // One Back click: /stats -> /closed (must not double-step to /).
      await xdo("click", "8");
      await waitFor(
        async () =>
          (await cdpEval<string>(ws, "location.pathname")) === "/closed",
        "first mouse Back click stepped /stats -> /closed",
      );
      // Confirm no delayed second step lands on "/".
      await Bun.sleep(200);
      expect(await cdpEval<string>(ws, "location.pathname")).toBe("/closed");

      // Second Back click: /closed -> /.
      await xdo("click", "8");
      await waitFor(
        async () => (await cdpEval<string>(ws, "location.pathname")) === "/",
        "second mouse Back click stepped /closed -> /",
      );

      // One Forward click: / -> /closed (must not double-step to /stats).
      await xdo("click", "9");
      await waitFor(
        async () =>
          (await cdpEval<string>(ws, "location.pathname")) === "/closed",
        "first mouse Forward click stepped / -> /closed",
      );
      await Bun.sleep(200);
      expect(await cdpEval<string>(ws, "location.pathname")).toBe("/closed");

      // Second Forward click: /closed -> /stats.
      await xdo("click", "9");
      await waitFor(
        async () =>
          (await cdpEval<string>(ws, "location.pathname")) === "/stats",
        "second mouse Forward click stepped /closed -> /stats",
      );
    },
    CHECK_MS,
  );
});
