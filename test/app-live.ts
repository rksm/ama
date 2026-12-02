// Phase 2 end-to-end check of Ama's live logic against a real test dashboard
// (APP.org, "Phase 2"): the app loads logic from GET /api/app/logic, appears as
// app/<id> with the server's commit in GET /api/pages and `ama live status`,
// answers `ama live eval app/<id> FILE`, swaps to changed logic when the server
// restarts without restarting the app or reloading its tabs, and keeps the old
// logic with an error notice in the strip when a new logic throws in attach.
//
// Run with `just app ./test/app-live.ts`.
// Needs: Linux with GNOME headless session (test/gnome-session.ts), builds the
// app with `bun build` and runs electron_45 (or $AMA_APP when set). Serves
// changed logic by restarting a real test dashboard from a scratch copy of the
// repo in the session's temp dir.

import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import {
  cpSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import type { OpenPage } from "../src/server/page-streams.ts";
import { APP_ROUTES, type AppCode } from "../src/shared/app.ts";
import { type FakeSession, fakeSession, waitFor } from "./fake-session.ts";
import {
  buildApp,
  cleanUp,
  type Gnome,
  startGnome,
  untilIs,
  writeFakeAma,
} from "./gnome-session.ts";

setDefaultTimeout(90_000);

const ROOT = resolve(import.meta.dir, "..");
const V1_COMMIT = "1111111111111111111111111111111111111111";
const V2_COMMIT = "2222222222222222222222222222222222222222";
const V3_COMMIT = "3333333333333333333333333333333333333333";

interface PagesResponse {
  served: Record<string, { script: string }> | null;
  app: AppCode | null;
  open: OpenPage[];
}

function freePort(): number {
  const probe = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response(),
  });
  const port = probe.port as number;
  probe.stop(true);
  return port;
}

/** Strips outer AMA_* and HERDR_* variables and sets the test session's folders. */
function testEnv(session: FakeSession): Record<string, string> {
  const clean: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (k.startsWith("AMA_") || k.startsWith("HERDR_")) continue;
    clean[k] = v;
  }
  clean.AMA_STATE_DIR = join(session.dir, "ama-state");
  clean.AMA_RUNTIME_DIR = join(session.dir, "ama-run");
  clean.AMA_WATCH_MS = "100";
  return clean;
}

let session: FakeSession;
let gnome: Gnome | undefined;
let copyDir = "";
let port = 0;
let origin = "";
let serverProc: Bun.Subprocess | undefined;
let appPid = 0;
let appId = "";
let v1Hash = "";
let v2Hash = "";
let mainPid = 0;

/** Reads JSON from the test dashboard, or null while it is down. */
async function backend<T>(path: string): Promise<T | null> {
  try {
    const res = await fetch(`${origin}${path}`);
    if (!res.ok) return null;
    return (await res.json()) as T;
  } catch {
    return null;
  }
}

/** Runs `ama live ...` against our test dashboard and session folders. */
async function runAmaLive(
  args: string[],
): Promise<{ code: number; stdout: string; stderr: string }> {
  const child = Bun.spawn(
    [
      process.execPath,
      join(ROOT, "src", "main.ts"),
      "live",
      ...args,
      "--url",
      origin,
    ],
    {
      env: testEnv(session),
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { code, stdout, stderr };
}

/** Evaluates a TypeScript module in the running app through `ama live eval app/<id>`. */
async function evalApp<T>(name: string, source: string): Promise<T> {
  const file = join(session.dir, `${name}.ts`);
  writeFileSync(file, source);
  const res = await runAmaLive(["eval", `app/${appId}`, file]);
  if (res.code !== 0) {
    throw new Error(
      `ama live eval app/${appId} (${name}) failed (${res.code}): ${res.stderr.trim()}`,
    );
  }
  return JSON.parse(res.stdout) as T;
}

async function startServer(): Promise<void> {
  serverProc = Bun.spawn(
    [
      process.execPath,
      join(copyDir, "run-server.ts"),
      session.name,
      session.dir,
      String(port),
    ],
    {
      cwd: copyDir,
      env: { ...testEnv(session), NODE_ENV: "production" },
      stdout: "ignore",
      stderr: Bun.file(join(session.dir, "server.log")),
    },
  );
  await waitFor(async () => {
    const pages = await backend<PagesResponse>("/api/pages");
    return pages?.served != null && pages?.app != null;
  }, "test dashboard with built app logic");
}

async function stopServer(): Promise<void> {
  if (!serverProc) return;
  serverProc.kill("SIGTERM");
  await serverProc.exited;
  serverProc = undefined;
}

/** Patches the marker attribute on #new-tab in the scratch copy's strip.ts. */
function setStripVersion(from: string, to: string): void {
  const stripFile = join(copyDir, "src", "app", "strip.ts");
  const before = readFileSync(stripFile, "utf8");
  const after = before.replace(from, to);
  if (after === before) {
    throw new Error(`could not find ${JSON.stringify(from)} in strip.ts`);
  }
  writeFileSync(stripFile, after);
}

beforeAll(async () => {
  session = fakeSession("app-live");
  session.start();
  const ws = await session.workspace("w", "live");
  await session.agent("a1", ws, { name: "a1" });

  // Scratch copy of the repo so the real test dashboard builds and serves
  // changed src/app/ logic across restarts without touching this worktree.
  copyDir = join(session.dir, "code");
  mkdirSync(copyDir, { recursive: true });
  for (const part of ["src", "test", "package.json", "tsconfig.json"]) {
    cpSync(join(ROOT, part), join(copyDir, part), { recursive: true });
  }
  symlinkSync(join(ROOT, "node_modules"), join(copyDir, "node_modules"));

  // Server runner that starts the real test dashboard plus `serveEval` for `ama live eval`.
  writeFileSync(
    join(copyDir, "run-server.ts"),
    `import { serveEval, serverSocket } from "./src/live/eval.ts";
import { startTestDashboard } from "./test/browser.ts";

const [session, dir, port] = process.argv.slice(2);
if (!session || !dir || !port) throw new Error("give SESSION DIR PORT");
const dashboard = await startTestDashboard(
  { target: { id: "local", label: "local", session, ssh: null }, dir },
  Number(port),
);
const stopEval = await serveEval(
  serverSocket(process.env, port),
  dashboard,
  process.env,
);
process.on("SIGTERM", async () => {
  stopEval();
  await dashboard.stop();
  process.exit(0);
});
`,
  );

  // Mark v1 in the scratch copy's strip so we prove the app loaded logic from
  // the server rather than its packaged fallback logic.js.
  setStripVersion(
    'title="New tab (C-x t 2)">',
    'title="New tab (C-x t 2)" data-live-version="v1">',
  );
  writeFileSync(join(copyDir, "commit"), `${V1_COMMIT}\n`);

  port = freePort();
  origin = `http://127.0.0.1:${port}`;
  await startServer();

  const [cmd, fakeAma] = await Promise.all([
    buildApp(session.dir),
    writeFakeAma(session.dir, origin),
  ]);
  gnome = await startGnome(join(session.dir, "gnome"));
  const userDataDir = join(session.dir, "user-data");
  mkdirSync(userDataDir, { recursive: true });

  appPid = await gnome.spawn(
    [
      ...cmd,
      "--ozone-platform=wayland",
      "--password-store=basic",
      `--user-data-dir=${userDataDir}`,
      "--no-sandbox",
      "--disable-gpu",
    ],
    { AMA_BIN: fakeAma },
  );
}, 180_000);

afterAll(
  () =>
    cleanUp(
      () => (appPid ? gnome?.kill(appPid) : undefined),
      () => gnome?.stop(),
      () => stopServer(),
      () => session?.stop(),
    ),
  30_000,
);

test("the app loads v1 logic from the real server, appears in /api/pages and ama live status, and answers ama live eval", async () => {
  const logicRes = await fetch(`${origin}${APP_ROUTES.logic}`);
  expect(logicRes.status).toBe(200);
  const headerHash = logicRes.headers.get("x-ama-hash");
  const headerNeeds = logicRes.headers.get("x-ama-needs");
  expect(headerHash).toMatch(/^[0-9a-f]{64}$/);
  expect(headerNeeds).toBe("1");

  let appEntry: OpenPage | undefined;
  await waitFor(async () => {
    const pages = await backend<PagesResponse>("/api/pages");
    if (!pages?.app) return false;
    v1Hash = pages.app.hash;
    appEntry = pages.open.find(
      (p) => p.page === "app" && p.code === v1Hash && p.commit === V1_COMMIT,
    );
    return Boolean(appEntry);
  }, "app/<id> on v1 commit in GET /api/pages");

  expect(v1Hash).toBe(headerHash as string);
  appId = (appEntry as OpenPage).id;
  expect(appEntry?.bootstrap).toBe(1);

  // `ama live status` reports app/<id> with the server's commit.
  const statusRes = await runAmaLive(["status"]);
  expect(statusRes.code).toBe(0);
  expect(statusRes.stdout).toContain(`app/${appId}`);
  expect(statusRes.stdout).toContain(V1_COMMIT.slice(0, 7));

  // Wait until the initial dashboard tab has loaded and attached window.amaApp.
  await waitFor(async () => {
    const pages = await backend<PagesResponse>("/api/pages");
    return Boolean(pages?.open.some((p) => p.page === "frame"));
  }, "initial dashboard tab stream");

  // `ama live eval app/<id> FILE` runs a TS module with electron and node:* imports in the main process.
  const info = await evalApp<{
    pid: number;
    appName: string;
    platform: string;
    backend: string;
    tabCount: number;
    stripVersion: string | null;
  }>(
    "eval-v1",
    `import { app } from "electron";
import { platform } from "node:os";
import type { AppHost } from "${join(ROOT, "src", "app", "host.ts")}";

export default async (host: AppHost) => ({
  pid: process.pid,
  appName: app.getName(),
  platform: platform(),
  backend: host.backend.origin,
  tabCount: host.tabs.tabs.length,
  stripVersion: await host.strip.webContents.executeJavaScript(
    'document.getElementById("new-tab")?.dataset.liveVersion ?? null',
  ),
});
`,
  );
  mainPid = info.pid;
  expect(info.platform).toBe("linux");
  expect(info.backend).toBe(origin);
  expect(info.tabCount).toBe(1);
  // Proves the app loaded logic from the server, not the packaged fallback.
  expect(info.stripVersion).toBe("v1");
});

test("restarting the server on changed logic swaps it into the running app without restarting the app or its tabs", async () => {
  // Open a second tab and mark the first tab's document so we can verify both survive.
  await evalApp(
    "prepare-swap",
    `import type { AppHost } from "${join(ROOT, "src", "app", "host.ts")}";

export default async (host: AppHost) => {
  const firstId = host.tabs.tabs[0]?.id;
  if (!firstId) throw new Error("no first tab");
  const firstView = host.views.get(firstId);
  if (!firstView) throw new Error("no first view");
  await firstView.webContents.executeJavaScript(\`
    window.__liveKeep = "kept-across-swap";
    sessionStorage.setItem("live-swap-key", "kept");
    window.amaApp.call("new-tab", { address: "/closed" });
  \`);
  return true;
};
`,
  );

  await untilIs(
    "two open tabs before restart",
    () =>
      evalApp<number>(
        "count-before",
        `export default (host: { tabs: { tabs: unknown[] } }) => host.tabs.tabs.length;`,
      ),
    2,
  );

  // Stop the server, change strip.ts to v2 and bump the commit, then restart on the same port.
  await stopServer();
  setStripVersion('data-live-version="v1">', 'data-live-version="v2">');
  writeFileSync(join(copyDir, "commit"), `${V2_COMMIT}\n`);
  await startServer();

  // Wait for the running app to swap to v2 and reconnect its stream with the new hash.
  await waitFor(async () => {
    const pages = await backend<PagesResponse>("/api/pages");
    if (!pages?.app || pages.app.hash === v1Hash) return false;
    v2Hash = pages.app.hash;
    return pages.open.some(
      (p) =>
        p.page === "app" &&
        p.id === appId &&
        p.code === v2Hash &&
        p.commit === V2_COMMIT,
    );
  }, "app stream reconnected with v2 hash and commit");

  expect(v2Hash).not.toBe(v1Hash);

  // Verify no restart, strip shows v2, and tabs + first tab's document stayed intact.
  const after = await evalApp<{
    pid: number;
    tabCount: number;
    stripVersion: string | null;
    docMarker: string | null;
    storageMarker: string | null;
  }>(
    "verify-v2",
    `import type { AppHost } from "${join(ROOT, "src", "app", "host.ts")}";

export default async (host: AppHost) => {
  const firstId = host.tabs.tabs[0]?.id;
  const firstView = firstId ? host.views.get(firstId) : undefined;
  return {
    pid: process.pid,
    tabCount: host.tabs.tabs.length,
    stripVersion: await host.strip.webContents.executeJavaScript(
      'document.getElementById("new-tab")?.dataset.liveVersion ?? null',
    ),
    docMarker: firstView
      ? await firstView.webContents.executeJavaScript("window.__liveKeep ?? null")
      : null,
    storageMarker: firstView
      ? await firstView.webContents.executeJavaScript('sessionStorage.getItem("live-swap-key")')
      : null,
  };
};
`,
  );

  expect(after.pid).toBe(mainPid);
  expect(after.tabCount).toBe(2);
  expect(after.stripVersion).toBe("v2");
  expect(after.docMarker).toBe("kept-across-swap");
  expect(after.storageMarker).toBe("kept");
});

test("restarting the server on logic that throws in attach keeps the old logic running and shows the error in the strip", async () => {
  await stopServer();
  const logicFile = join(copyDir, "src", "app", "logic.ts");
  const logicBefore = readFileSync(logicFile, "utf8");
  const logicBroken = logicBefore.replace(
    "export function attach(host: AppHost, signal: AbortSignal): void {",
    'export function attach(host: AppHost, signal: AbortSignal): void {\n  throw new Error("boom-from-live-check");',
  );
  if (logicBroken === logicBefore) {
    throw new Error("could not patch attach() in logic.ts");
  }
  writeFileSync(logicFile, logicBroken);
  writeFileSync(join(copyDir, "commit"), `${V3_COMMIT}\n`);
  await startServer();

  // Wait for the strip to display the error notice from the failed attach.
  await waitFor(async () => {
    const notice = await evalApp<{ kind: string | null; text: string }>(
      "read-notice",
      `import type { AppHost } from "${join(ROOT, "src", "app", "host.ts")}";

export default async (host: AppHost) =>
  host.strip.webContents.executeJavaScript(\`({
    kind: document.getElementById("notice")?.dataset.kind ?? null,
    text: document.getElementById("notice-text")?.textContent ?? "",
  })\`);
`,
    );
    return (
      notice.kind === "error" && notice.text.includes("boom-from-live-check")
    );
  }, "error notice in strip after attach failure");

  // Old v2 logic is still attached: strip keeps v2, bridge works, tab document stayed, PID unchanged.
  const state = await evalApp<{
    pid: number;
    stripVersion: string | null;
    bridgeTabCount: number;
    docMarker: string | null;
  }>(
    "verify-rollback",
    `import type { AppHost } from "${join(ROOT, "src", "app", "host.ts")}";

export default async (host: AppHost) => {
  const firstId = host.tabs.tabs[0]?.id;
  const firstView = firstId ? host.views.get(firstId) : undefined;
  const tabs = firstView
    ? await firstView.webContents.executeJavaScript('window.amaApp.call("tabs", {})')
    : [];
  return {
    pid: process.pid,
    stripVersion: await host.strip.webContents.executeJavaScript(
      'document.getElementById("new-tab")?.dataset.liveVersion ?? null',
    ),
    bridgeTabCount: Array.isArray(tabs) ? tabs.length : -1,
    docMarker: firstView
      ? await firstView.webContents.executeJavaScript("window.__liveKeep ?? null")
      : null,
  };
};
`,
  );

  expect(state.pid).toBe(mainPid);
  expect(state.stripVersion).toBe("v2");
  expect(state.bridgeTabCount).toBe(2);
  expect(state.docMarker).toBe("kept-across-swap");

  // Stream still reports the old v2 hash, so /api/pages has commit: null and `ama live status` says "older code".
  const pages = await backend<PagesResponse>("/api/pages");
  const entry = pages?.open.find((p) => p.page === "app" && p.id === appId);
  expect(entry?.code).toBe(v2Hash);
  expect(entry?.commit).toBeNull();

  const statusRes = await runAmaLive(["status"]);
  expect(statusRes.code).toBe(0);
  expect(statusRes.stdout).toContain(`app/${appId}`);
  expect(statusRes.stdout).toContain("older code");
});
