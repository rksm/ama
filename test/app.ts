// End-to-end check of Ama, the Electron desktop app (APP.org, "Checks"):
// builds bootstrap.js, preload.cjs, and logic.js with `bun build`, runs
// electron_45 inside a private Xvfb display (never Robert's display) with a
// temporary HOME and --user-data-dir against a test dashboard of fake agents
// behind a stand-in proxy that serves /api/app/logic, /api/app/events, and
// /api/eval/:token.
//
// Checks:
// - tabs open, switch, close, and keep independent sessionStorage;
// - a hidden tab's document is hidden;
// - a page's `new-tab`, `select-tab`, `close-tab`, `reopen-tab` (with
//   sessionStorage seed), and `tabs` bridge calls work;
// - a link to another site leaves the app (via xdg-open);
// - a new logic from the stand-in server swaps in without a restart;
// - a broken logic that throws in attach rolls back and shows an error notice;
// - a logic with needs > BOOTSTRAP stays on current logic and shows an update notice;
// - an `eval` event on /api/app/events runs a module with the host and posts
//   the JSON answer with Origin.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import type { EvalAnswer } from "../src/live/answer.ts";
import { APP_ROUTES, RESTORED_KEY } from "../src/shared/app.ts";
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

/** Locates electron_45 from AMA_ELECTRON or nixpkgs pinned by flake.lock. */
async function findElectron(): Promise<string> {
  if (process.env.AMA_ELECTRON) return process.env.AMA_ELECTRON;
  const evalProc = Bun.spawn(
    [
      "nix",
      "eval",
      "--raw",
      "--inputs-from",
      ROOT,
      "nixpkgs#electron_45.outPath",
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  const outPath = (await new Response(evalProc.stdout).text()).trim();
  if ((await evalProc.exited) === 0 && outPath) {
    const bin = join(outPath, "bin", "electron");
    if (existsSync(bin)) return bin;
    const buildProc = Bun.spawn(
      [
        "nix",
        "build",
        "--no-link",
        "--inputs-from",
        ROOT,
        "nixpkgs#electron_45",
      ],
      { stdout: "ignore", stderr: "pipe" },
    );
    if ((await buildProc.exited) === 0 && existsSync(bin)) return bin;
  }
  throw new Error(
    "electron_45 not found; set AMA_ELECTRON or build nixpkgs#electron_45",
  );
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

describe("Ama desktop app", () => {
  let session: FakeSession;
  let dashboard: Awaited<ReturnType<typeof startTestDashboard>>;
  let proxy: Bun.Server<undefined>;
  let xvfb: { display: string; proc: Bun.Subprocess } | undefined;
  let dbus: { address: string; proc: Bun.Subprocess } | undefined;
  let electronProc: Bun.Subprocess | undefined;
  let cdpPort = 0;
  let openedLinksFile = "";
  let baseLogicCode = "";

  // Stand-in app server state for /api/app/logic, /api/app/events, /api/eval/:token.
  const bundles = new Map<string, string>();
  let currentCode: { hash: string; needs: number } = { hash: "", needs: 1 };
  let failPath502: string | null = null;
  const sseClients = new Set<{
    appId: string;
    code: string | null;
    bootstrap: string | null;
    send: (text: string) => void;
  }>();
  const pendingEvals = new Map<
    string,
    { js: string; origin: string | null; resolve: (ans: EvalAnswer) => void }
  >();

  function broadcastCode(hash: string, needs: number): void {
    currentCode = { hash, needs };
    const msg = `event: code\ndata: ${JSON.stringify(currentCode)}\n\n`;
    for (const client of sseClients) client.send(msg);
  }

  async function runAppEval(js: string): Promise<{
    answer: EvalAnswer;
    origin: string | null;
  }> {
    await waitFor(() => sseClients.size > 0, "connected app SSE stream");
    const client = [...sseClients][sseClients.size - 1];
    if (!client) throw new Error("no connected app client");
    const token = crypto.randomUUID();
    const result = Promise.withResolvers<EvalAnswer>();
    const entry = {
      js,
      origin: null as string | null,
      resolve: result.resolve,
    };
    pendingEvals.set(token, entry);
    client.send(`event: eval\ndata: ${token}\n\n`);
    const answer = await Promise.race([
      result.promise,
      Bun.sleep(10_000).then(() => {
        throw new Error("timed out waiting for app eval answer");
      }),
    ]);
    pendingEvals.delete(token);
    return { answer, origin: entry.origin };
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

  beforeAll(async () => {
    session = fakeSession("app");
    session.start();
    const wsId = await session.workspace("w1", "work");
    await session.agent("agent-one", wsId, { name: "Agent One" });

    dashboard = await startTestDashboard(session, 0);
    // Warm up Bun's page bundle before Electron connects.
    await fetch(new URL("/", dashboard.url));

    const appDir = join(session.dir, "app");
    await buildApp(appDir);
    baseLogicCode = readFileSync(join(appDir, "logic.js"), "utf8");
    const baseHash = sha256(baseLogicCode);
    bundles.set(baseHash, baseLogicCode);
    currentCode = { hash: baseHash, needs: 1 };

    // Reverse proxy in front of startTestDashboard that also serves the app routes.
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
            | {
                appId: string;
                code: string | null;
                bootstrap: string | null;
                send: (text: string) => void;
              }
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
              entry = {
                appId: url.searchParams.get("app-id") ?? "",
                code: url.searchParams.get("code"),
                bootstrap: url.searchParams.get("bootstrap"),
                send,
              };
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
            waiting.origin = req.headers.get("origin");
            const ans = (await req.json()) as EvalAnswer;
            waiting.resolve(ans);
            return new Response(null, { status: 204 });
          }
        }

        // Simulate a 502 from tailscale serve while ama serve restarts.
        if (failPath502 && url.pathname === failPath502) {
          return new Response("Bad Gateway", { status: 502 });
        }

        // Proxy everything else to the real test dashboard.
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

    // Fake xdg-open records external URLs without launching Robert's browser.
    const fakeXdg = join(fakeBin, "xdg-open");
    writeFileSync(
      fakeXdg,
      `#!/bin/sh\nprintf '%s\\n' "$1" >> ${JSON.stringify(openedLinksFile)}\n`,
    );
    chmodSync(fakeXdg, 0o755);

    // Fake ama answers `ama app --settings` pointing at our test proxy.
    const fakeAma = join(fakeBin, "ama");
    writeFileSync(
      fakeAma,
      `#!/bin/sh\nif [ "$1" = "app" ] && [ "$2" = "--settings" ]; then\n  printf '%s\\n' '${JSON.stringify({ url: proxyOrigin, spellcheck: ["en-US", "de-DE"] })}'\n  exit 0\nfi\nexit 1\n`,
    );
    chmodSync(fakeAma, 0o755);

    const electronBin = await findElectron();
    xvfb = await startXvfb();
    cdpPort = await freePort();

    const tempHome = join(session.dir, "home");
    const runtimeDir = join(session.dir, "xdg-runtime");
    const userDataDir = join(session.dir, "user-data");
    mkdirSync(tempHome, { recursive: true });
    mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
    mkdirSync(userDataDir, { recursive: true });

    const cleanEnv: Record<string, string> = {};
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

    electronProc = Bun.spawn(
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

    // Wait for CDP endpoint, strip view, and initial dashboard tab to load.
    await waitFor(async () => {
      const targets = await listTabTargets();
      if (targets.length === 0 || !targets[0]?.webSocketDebuggerUrl) {
        return false;
      }
      return cdpEval<boolean>(
        targets[0].webSocketDebuggerUrl,
        "Boolean(window.amaApp) && document.readyState === 'complete'",
      );
    }, "Electron app initial tab with window.amaApp");
    await findStripTarget();
  }, CHECK_MS);

  afterAll(async () => {
    if (electronProc) {
      if (sseClients.size > 0) {
        await runAppEval(
          `import { app } from "electron"; export default () => { setImmediate(() => app.quit()); return true; };`,
        ).catch(() => {});
      }
      const exited = await Promise.race([
        electronProc.exited.then(() => true),
        Bun.sleep(3_000).then(() => false),
      ]);
      if (!exited) {
        electronProc.kill();
        await electronProc.exited.catch(() => {});
      }
    }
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
  });

  test(
    "tabs open, switch, close, keep independent sessionStorage, and reopen with seed",
    async () => {
      const initialTabs = await listTabTargets();
      expect(initialTabs.length).toBe(1);
      const tab1Ws = initialTabs[0]?.webSocketDebuggerUrl;
      if (!tab1Ws) throw new Error("missing tab1 websocket");

      // Set tab 1's sessionStorage and open tab 2 through window.amaApp.
      await cdpEval(tab1Ws, `sessionStorage.setItem("tab-marker", "one")`);
      await cdpEval(
        tab1Ws,
        `window.amaApp.call("new-tab", { address: "/closed" })`,
      );

      let tabs: CdpTarget[] = [];
      await waitFor(async () => {
        tabs = await listTabTargets();
        return tabs.length === 2;
      }, "second tab to open");

      const tab2 = tabs.find((t) => t.id !== initialTabs[0]?.id);
      if (!tab2?.webSocketDebuggerUrl) throw new Error("missing tab2");
      const tab2Ws = tab2.webSocketDebuggerUrl;

      await waitFor(
        () =>
          cdpEval<boolean>(
            tab2Ws,
            "Boolean(window.amaApp) && document.readyState === 'complete'",
          ),
        "tab2 ready",
      );

      // Tab 2 has its own empty sessionStorage, while tab 1 is hidden.
      expect(
        await cdpEval<string | null>(
          tab2Ws,
          `sessionStorage.getItem("tab-marker")`,
        ),
      ).toBeNull();
      await cdpEval(tab2Ws, `sessionStorage.setItem("tab-marker", "two")`);
      expect(await cdpEval<boolean>(tab1Ws, "document.hidden")).toBe(true);
      expect(await cdpEval<boolean>(tab2Ws, "document.hidden")).toBe(false);

      // Bridge `tabs` and `move-tab` work in strip order.
      const info = await cdpEval<
        { id: string; title: string; selected: boolean }[]
      >(tab2Ws, `window.amaApp.call("tabs", {})`);
      expect(info.length).toBe(2);
      expect(info[0]?.selected).toBe(false);
      expect(info[1]?.selected).toBe(true);

      await cdpEval(tab2Ws, `window.amaApp.call("move-tab", { step: -1 })`);
      const moved = await cdpEval<
        { id: string; title: string; selected: boolean }[]
      >(tab2Ws, `window.amaApp.call("tabs", {})`);
      expect(moved[0]?.id).toBe(info[1]?.id);
      await cdpEval(tab2Ws, `window.amaApp.call("move-tab", { step: 1 })`);

      // Switch back to tab 1 via `select-tab` and verify sessionStorage stayed isolated.
      await cdpEval(tab2Ws, `window.amaApp.call("select-tab", { step: -1 })`);
      await waitFor(
        () => cdpEval<boolean>(tab1Ws, "!document.hidden"),
        "tab1 visible after select-tab",
      );
      expect(
        await cdpEval<string | null>(
          tab1Ws,
          `sessionStorage.getItem("tab-marker")`,
        ),
      ).toBe("one");

      // Switch back to tab 2, close it via `close-tab`, then reopen it via `reopen-tab`.
      await cdpEval(tab1Ws, `window.amaApp.call("select-tab", { step: 1 })`);
      await waitFor(
        () => cdpEval<boolean>(tab2Ws, "!document.hidden"),
        "tab2 visible before close",
      );
      await cdpEval(tab2Ws, `window.amaApp.call("close-tab", {})`);
      await waitFor(
        async () => (await listTabTargets()).length === 1,
        "tab2 closed",
      );

      // Reopen tab 2 and verify IPC.seed restored its sessionStorage and RESTORED_KEY.
      await cdpEval(tab1Ws, `window.amaApp.call("reopen-tab", {})`);
      let afterReopen: CdpTarget[] = [];
      await waitFor(async () => {
        afterReopen = await listTabTargets();
        return afterReopen.length === 2;
      }, "reopened tab");
      const reopened = afterReopen.find((t) => t.id !== initialTabs[0]?.id);
      const reopenedWs = reopened?.webSocketDebuggerUrl;
      if (!reopenedWs) {
        throw new Error("missing reopened tab");
      }
      await waitFor(
        () =>
          cdpEval<boolean>(
            reopenedWs,
            "Boolean(window.amaApp) && document.readyState === 'complete'",
          ),
        "reopened tab loaded",
      );
      expect(
        await cdpEval<string | null>(
          reopenedWs,
          `sessionStorage.getItem("tab-marker")`,
        ),
      ).toBe("two");
      // The seed set RESTORED_KEY, and the frame removes it once it checked
      // the windows' agents (APP.org, "Sessions").
      await waitFor(
        async () =>
          (await cdpEval<string | null>(
            reopenedWs,
            `sessionStorage.getItem(${JSON.stringify(RESTORED_KEY)})`,
          )) === null,
        "the frame took RESTORED_KEY",
      );

      // Clean up extra tab so one tab stays open for later tests.
      await cdpEval(reopenedWs, `window.amaApp.call("close-tab", {})`);
      await waitFor(
        async () => (await listTabTargets()).length === 1,
        "reopened tab closed",
      );

      // Strip controls & Emacs mockup 2 look: 30 px height, marks with counts, `+` opens, `×` closes.
      const strip = await findStripTarget();
      const stripWs = strip.webSocketDebuggerUrl;
      if (!stripWs) throw new Error("missing strip target");
      expect(
        await cdpEval<boolean>(stripWs, "window.amaApp === undefined"),
      ).toBe(true);
      expect(
        await cdpEval<number>(
          stripWs,
          `document.getElementById("strip")?.getBoundingClientRect().height ?? 0`,
        ),
      ).toBe(30);

      // Sending `marks` renders blocked square and unread dot with counts in the strip.
      await cdpEval(
        tab1Ws,
        `window.amaApp.call("marks", { blocked: 1, unread: 2 })`,
      );
      await waitFor(
        () =>
          cdpEval<boolean>(
            stripWs,
            `document.querySelector(".tab.has-blocked.has-unread .mark-count.blocked")?.textContent === "1" && document.querySelector(".tab.has-blocked.has-unread .mark-count.unread")?.textContent === "2"`,
          ),
        "strip renders blocked and unread marks with counts",
      );
      await cdpEval(
        tab1Ws,
        `window.amaApp.call("marks", { blocked: 0, unread: 0 })`,
      );

      await cdpEval(stripWs, `document.getElementById("new-tab")?.click()`);
      await waitFor(
        async () => (await listTabTargets()).length === 2,
        "strip new-tab opened second tab",
      );
      await waitFor(
        () =>
          cdpEval<number>(
            stripWs,
            `document.querySelectorAll(".strip-tab").length`,
          ).then((n) => n === 2),
        "strip shows two tabs",
      );
      await cdpEval(
        stripWs,
        `document.querySelectorAll(".strip-close")[1]?.click()`,
      );
      await waitFor(
        async () => (await listTabTargets()).length === 1,
        "strip close button closed second tab",
      );
    },
    CHECK_MS,
  );

  test(
    "links and navigations to other sites or /api/ leave the app, and permissions allow only clipboard",
    async () => {
      const tabs = await listTabTargets();
      const ws = tabs[0]?.webSocketDebuggerUrl;
      if (!ws) throw new Error("missing tab websocket");

      // Unprompted window.open (no recent user input) is blocked.
      rmSync(openedLinksFile, { force: true });
      await cdpEval(
        ws,
        `window.open("https://example.com/ama-unprompted-popup", "_blank")`,
      );
      await Bun.sleep(200);
      expect(existsSync(openedLinksFile)).toBe(false);

      // A user click lets window.open open the external link via xdg-open.
      await cdpSend(ws, "Input.dispatchMouseEvent", {
        type: "mousePressed",
        x: 20,
        y: 20,
        button: "left",
        clickCount: 1,
      });
      await cdpSend(ws, "Input.dispatchMouseEvent", {
        type: "mouseReleased",
        x: 20,
        y: 20,
        button: "left",
        clickCount: 1,
      });
      await cdpEval(
        ws,
        `window.open("https://example.com/ama-external-test", "_blank")`,
      );
      await waitFor(
        () =>
          existsSync(openedLinksFile) &&
          readFileSync(openedLinksFile, "utf8").includes(
            "https://example.com/ama-external-test",
          ),
        "external window.open URL passed to xdg-open",
      );

      // Top-frame navigation to another origin stops and opens externally.
      await cdpEval(
        ws,
        `location.href = "https://example.com/ama-nav-external"`,
      );
      await waitFor(
        () =>
          readFileSync(openedLinksFile, "utf8").includes(
            "https://example.com/ama-nav-external",
          ),
        "external navigation passed to xdg-open",
      );

      // Top-frame navigation to /api/ stops and opens externally.
      const apiUrl = `http://127.0.0.1:${proxy.port}/api/agents`;
      await cdpEval(ws, `location.href = ${JSON.stringify(apiUrl)}`);
      await waitFor(
        () => readFileSync(openedLinksFile, "utf8").includes(apiUrl),
        "/api/ navigation passed to xdg-open",
      );

      // App stayed on its own tab without opening a second tab or navigating away.
      expect((await listTabTargets()).length).toBe(1);
      expect(await cdpEval<string>(ws, "location.origin")).toBe(
        `http://127.0.0.1:${proxy.port}`,
      );

      // Permissions: clipboard-read granted, notifications denied.
      expect(
        await cdpEval<string>(
          ws,
          `navigator.permissions.query({ name: "clipboard-read" }).then((r) => r.state)`,
        ),
      ).toBe("granted");
      expect(
        await cdpEval<string>(
          ws,
          `navigator.permissions.query({ name: "notifications" }).then((r) => r.state)`,
        ),
      ).toBe("denied");
    },
    CHECK_MS,
  );

  test(
    "live logic swap, attach-error rollback, needs-update notice, and eval work without a restart",
    async () => {
      const pidBefore = electronProc?.pid;

      // 1. Live swap: serve a modified logic whose strip adds a custom marker.
      const v2Code = baseLogicCode.replace(
        'title="New tab (C-x t 2)">',
        'title="New tab (C-x t 2)" data-live-v="2">',
      );
      expect(v2Code).not.toBe(baseLogicCode);
      const v2Hash = sha256(v2Code);
      bundles.set(v2Hash, v2Code);
      broadcastCode(v2Hash, 1);

      await waitFor(async () => {
        const strip = await findStripTarget();
        if (!strip.webSocketDebuggerUrl) return false;
        return cdpEval<boolean>(
          strip.webSocketDebuggerUrl,
          `document.getElementById("new-tab")?.dataset.liveV === "2"`,
        );
      }, "v2 logic swapped into strip without restart");

      // Process never restarted and the existing tab survived.
      expect(electronProc?.pid).toBe(pidBefore);
      expect((await listTabTargets()).length).toBe(1);

      // SSE stream reconnected reporting the new logic hash.
      await waitFor(
        () => [...sseClients].some((c) => c.code === v2Hash),
        "SSE stream reconnected with v2 hash",
      );

      // 2. Broken logic: throws in attach -> rolls back to v2 and shows error notice.
      const brokenCode = `export const NEEDS = 1;\nexport function attach() { throw new Error("boom-from-broken-logic"); }\n`;
      const brokenHash = sha256(brokenCode);
      bundles.set(brokenHash, brokenCode);
      broadcastCode(brokenHash, 1);

      await waitFor(async () => {
        const strip = await findStripTarget();
        if (!strip.webSocketDebuggerUrl) return false;
        const text = await cdpEval<string>(
          strip.webSocketDebuggerUrl,
          `document.getElementById("notice-text")?.textContent ?? ""`,
        );
        return text.includes("boom-from-broken-logic");
      }, "error notice in strip after attach failure");

      // Rolled back to v2 (its strip marker AND bridge IPC still work).
      const stripAfterRollback = await findStripTarget();
      if (!stripAfterRollback.webSocketDebuggerUrl) {
        throw new Error("missing strip target after rollback");
      }
      expect(
        await cdpEval<string | undefined>(
          stripAfterRollback.webSocketDebuggerUrl,
          `document.getElementById("new-tab")?.dataset.liveV`,
        ),
      ).toBe("2");
      const tabAfterRollback = (await listTabTargets())[0]
        ?.webSocketDebuggerUrl;
      if (!tabAfterRollback) throw new Error("missing tab after rollback");
      const tabsAfterRollback = await cdpEval<{ id: string }[]>(
        tabAfterRollback,
        `window.amaApp.call("tabs", {})`,
      );
      expect(tabsAfterRollback.length).toBe(1);

      // 3. Outdated bootstrap: needs > BOOTSTRAP -> keeps v2 and shows update notice.
      const futureHash = sha256(
        "export const NEEDS = 99; export function attach() {}",
      );
      broadcastCode(futureHash, 99);
      await waitFor(async () => {
        const strip = await findStripTarget();
        if (!strip.webSocketDebuggerUrl) return false;
        const kind = await cdpEval<string | undefined>(
          strip.webSocketDebuggerUrl,
          `document.getElementById("notice")?.dataset.kind`,
        );
        return kind === "update";
      }, "update notice in strip when needs > BOOTSTRAP");

      // 4. Live eval on the main process host.
      const { answer, origin } = await runAppEval(
        `export default (host) => ({ tabCount: host.tabs.tabs.length, noticeKind: host.notice?.kind ?? null });`,
      );
      expect(origin).toBe(`http://127.0.0.1:${proxy.port}`);
      expect(answer).toEqual({
        ok: true,
        result: { tabCount: 1, noticeKind: "update" },
      });

      // 5. HTTP 502 from backend shows local offline page and retries automatically.
      failPath502 = "/closed";
      await cdpEval(
        tabAfterRollback,
        `window.amaApp.call("new-tab", { address: "/closed" })`,
      );
      await waitFor(async () => {
        const targets = await listTargets();
        return targets.some(
          (t) =>
            t.type === "page" &&
            t.url.startsWith("data:text/html") &&
            t.title.includes("Backend unavailable"),
        );
      }, "offline page shown on 502");

      // Bring the route back and wait for automatic 2 s retry to load it.
      failPath502 = null;
      await waitFor(
        async () => (await listTabTargets()).length === 2,
        "offline tab recovered after backend returned 200",
      );

      // Close other tabs leaves only the first tab.
      await cdpEval(
        tabAfterRollback,
        `window.amaApp.call("close-other-tabs", {})`,
      );
      await waitFor(
        async () => (await listTabTargets()).length === 1,
        "close-other-tabs closed second tab",
      );
    },
    CHECK_MS,
  );
});
