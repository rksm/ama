// End-to-end checks for Phase 4 (Sessions) and Phase 3 (strip drag + tab menu)
// of Ama, the Electron desktop app, running inside a private headless GNOME
// session (test/gnome-session.ts) against the real dashboard server
// (startTestDashboard) and fake agents.
//
// Checks:
// - quit and relaunch keep tabs, order, selected tab, names, and per-tab
//   sessionStorage (splits and overview filters);
// - restored unselected tabs stay lazy (.unloaded, no WebContentsView created)
//   and keep their saved storage across a second quit;
// - reopen stack survives a relaunch and restores closed-tab storage;
// - `kill -9` crash restores the last saved session;
// - strip drag moves a tab without selecting or closing it;
// - strip tab menu actions (Reload, Rename -> AppEvent "rename" opening the
//   frame's palette, Close, Close other tabs) work;
// - a restored window on a closed agent shows its /closed/<id> page;
// - closing the last tab saves first, quits, and the next launch reopens it.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { sessionFilePath } from "../src/app/session.ts";
import { startTestDashboard } from "./browser.ts";
import { type FakeSession, fakeSession, waitFor } from "./fake-session.ts";
import { cleanUp, type Gnome, startGnome, tool } from "./gnome-session.ts";

const ROOT = resolve(import.meta.dir, "..");
const CHECK_MS = 90_000;

interface CdpTarget {
  id: string;
  type: string;
  url: string;
  title: string;
  webSocketDebuggerUrl?: string;
}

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

describe("Ama sessions, strip drag, and tab menu", () => {
  let session: FakeSession;
  let dashboard: Awaited<ReturnType<typeof startTestDashboard>>;
  let gnome: Gnome | undefined;
  let electronBin = "";
  let appDir = "";
  let fakeAma = "";
  let userDataDir = "";
  let currentPid: number | undefined;
  let currentCdpPort = 0;

  async function listTargets(): Promise<CdpTarget[]> {
    const res = await fetch(`http://127.0.0.1:${currentCdpPort}/json/list`);
    return (await res.json()) as CdpTarget[];
  }

  async function listTabTargets(): Promise<CdpTarget[]> {
    const origin = dashboard.url.origin;
    const targets = await listTargets();
    return targets.filter(
      (t) =>
        t.type === "page" &&
        t.url.startsWith(origin) &&
        Boolean(t.webSocketDebuggerUrl),
    );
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
    }, "strip target");
    if (!found) throw new Error("strip target missing");
    return found;
  }

  async function launchApp(): Promise<{ pid: number; stripWs: string }> {
    if (!gnome) throw new Error("GNOME session not started");
    currentCdpPort = await freePort();
    const pid = await gnome.spawn(
      [
        electronBin,
        appDir,
        "--password-store=basic",
        `--user-data-dir=${userDataDir}`,
        `--remote-debugging-port=${currentCdpPort}`,
        "--no-sandbox",
        "--disable-gpu",
      ],
      {
        AMA_BIN: fakeAma,
      },
    );
    currentPid = pid;
    await waitFor(async () => {
      const tabs = await listTabTargets();
      if (tabs.length === 0 || !tabs[0]?.webSocketDebuggerUrl) return false;
      return cdpEval<boolean>(
        tabs[0].webSocketDebuggerUrl,
        "Boolean(window.amaApp) && document.readyState === 'complete'",
      );
    }, "launched Electron app with dashboard tab");
    const strip = await findStripTarget();
    const stripWs = strip.webSocketDebuggerUrl;
    if (!stripWs) throw new Error("missing strip websocket");
    await waitFor(
      () =>
        cdpEval<number>(
          stripWs,
          `document.querySelectorAll(".tab").length`,
        ).then((n) => n >= 1),
      "strip rendered tabs",
    );
    return { pid, stripWs };
  }

  async function quitAppGracefully(): Promise<void> {
    if (currentPid === undefined || !gnome) return;
    const pid = currentPid;
    if (await gnome.alive(pid)) {
      await gnome.kill(pid);
      await waitFor(
        async () => !(await gnome?.alive(pid)),
        "graceful Electron quit",
        10_000,
      );
    }
    currentPid = undefined;
  }

  async function killAppHard(): Promise<void> {
    if (currentPid === undefined || !gnome) return;
    const pid = currentPid;
    if (await gnome.alive(pid)) {
      process.kill(pid, "SIGKILL");
      await waitFor(
        async () => !(await gnome?.alive(pid)),
        "hard SIGKILL exit",
        5_000,
      );
    }
    currentPid = undefined;
  }

  beforeAll(async () => {
    session = fakeSession("app-session");
    session.start();
    const wsId = await session.workspace("w1", "work");
    await session.agent("agent-alpha", wsId, { name: "Agent Alpha" });
    await session.agent("agent-to-close", wsId, { name: "Agent To Close" });

    dashboard = await startTestDashboard(session, 0);
    await fetch(new URL("/", dashboard.url));
    // Wait for both agents to appear in the dashboard store.
    await waitFor(
      () =>
        Boolean(dashboard.store.agent("local", "agent-alpha")) &&
        Boolean(dashboard.store.agent("local", "agent-to-close")),
      "fake agents in dashboard store",
    );

    appDir = join(session.dir, "app");
    await buildApp(appDir);

    const fakeBin = join(session.dir, "bin");
    mkdirSync(fakeBin, { recursive: true });
    fakeAma = join(fakeBin, "ama");
    writeFileSync(
      fakeAma,
      `#!/bin/sh\nif [ "$1" = "app" ] && [ "$2" = "--settings" ]; then\n  printf '%s\\n' '${JSON.stringify({ url: dashboard.url.origin, spellcheck: ["en-US", "de-DE"] })}'\n  exit 0\nfi\nexit 1\n`,
    );
    chmodSync(fakeAma, 0o755);

    userDataDir = join(session.dir, "user-data");
    mkdirSync(userDataDir, { recursive: true });

    electronBin =
      process.env.AMA_ELECTRON ?? (await tool("electron_45", "electron"));
    const gnomeDir = join(session.dir, "gnome");
    mkdirSync(gnomeDir, { recursive: true });
    gnome = await startGnome(gnomeDir);
  }, CHECK_MS);

  afterAll(async () => {
    await cleanUp(
      () => quitAppGracefully(),
      () => gnome?.stop(),
      () => dashboard?.stop(),
      () => session?.stop(),
    );
  });

  test(
    "quit/relaunch persists splits, filters, names, lazy tabs across second quit, and reopen stack",
    async () => {
      const { stripWs } = await launchApp();
      const initialTabs = await listTabTargets();
      const tab1Ws = initialTabs[0]?.webSocketDebuggerUrl;
      if (!tab1Ws) throw new Error("missing tab1");

      // Wait for overview frame to render, then split window with C-x 3 via GNOME compositor.
      await waitFor(
        () =>
          cdpEval<boolean>(
            tab1Ws,
            `document.querySelectorAll(".windows > .window").length === 1`,
          ),
        "initial single window",
      );
      await gnome?.press("C-x 3");
      await waitFor(
        () =>
          cdpEval<boolean>(
            tab1Ws,
            `document.querySelectorAll(".windows > .window").length === 2`,
          ),
        "split window via C-x 3",
      );

      // Set a custom filter/storage marker and rename tab 1 via sessionStorage + title.
      await cdpEval(
        tab1Ws,
        `sessionStorage.setItem("herdr-dashboard-tab-name", "Work Split");
         sessionStorage.setItem("ama-session-filter", "status:working");
         document.title = "Work Split";
         window.amaApp.call("saved", {});`,
      );

      // Open Tab 2 (/closed), give it storage and a custom name.
      await cdpEval(
        tab1Ws,
        `window.amaApp.call("new-tab", { address: "/closed" })`,
      );
      let tabs2: CdpTarget[] = [];
      await waitFor(async () => {
        tabs2 = await listTabTargets();
        return tabs2.length === 2;
      }, "tab2 opened");
      const tab2 = tabs2.find((t) => t.id !== initialTabs[0]?.id);
      const tab2Ws = tab2?.webSocketDebuggerUrl;
      if (!tab2Ws) throw new Error("missing tab2");
      await waitFor(
        () =>
          cdpEval<boolean>(
            tab2Ws,
            "Boolean(window.amaApp) && document.readyState === 'complete'",
          ),
        "tab2 ready",
      );
      await cdpEval(
        tab2Ws,
        `sessionStorage.setItem("herdr-dashboard-tab-name", "Closed Log");
         sessionStorage.setItem("lazy-tab-key", "preserved");
         document.title = "Closed Log";
         window.amaApp.call("saved", {});`,
      );

      // Open Tab 3 (/agents/local/agent-alpha), give it storage, then close it onto the reopen stack.
      await cdpEval(
        tab2Ws,
        `window.amaApp.call("new-tab", { address: "/agents/local/agent-alpha" })`,
      );
      let tabs3: CdpTarget[] = [];
      await waitFor(async () => {
        tabs3 = await listTabTargets();
        return tabs3.length === 3;
      }, "tab3 opened");
      const tab3 = tabs3.find(
        (t) => t.id !== initialTabs[0]?.id && t.id !== tab2?.id,
      );
      const tab3Ws = tab3?.webSocketDebuggerUrl;
      if (!tab3Ws) throw new Error("missing tab3");
      await waitFor(
        () =>
          cdpEval<boolean>(
            tab3Ws,
            "Boolean(window.amaApp) && document.readyState === 'complete'",
          ),
        "tab3 ready",
      );
      await cdpEval(
        tab3Ws,
        `sessionStorage.setItem("reopen-key", "came-back");`,
      );
      await cdpEval(tab3Ws, `window.amaApp.call("close-tab", {})`);
      await waitFor(
        async () => (await listTabTargets()).length === 2,
        "tab3 closed onto reopen stack",
      );

      // Select Tab 1 so Tab 2 is unselected before quitting.
      await cdpEval(tab2Ws, `window.amaApp.call("select-tab", { step: -1 })`);
      await waitFor(
        () =>
          cdpEval<boolean>(
            stripWs,
            `[...document.querySelectorAll(".tab")].map((el) => [el.querySelector(".tab-title")?.textContent, el.dataset.selected]).every(([t, s], i) => (i === 0 ? t === "Work Split" && s === "true" : t === "Closed Log" && s === "false"))`,
          ),
        "strip shows Work Split selected and Closed Log unselected",
      );

      // Quit #1 (graceful before-quit snapshot + save).
      await quitAppGracefully();
      const sFile = sessionFilePath(userDataDir, dashboard.url);
      expect(existsSync(sFile)).toBe(true);

      // Relaunch #1: strip shows both saved titles; ONLY Tab 1 loaded, Tab 2 stays lazy (.unloaded).
      const run2 = await launchApp();
      expect((await listTabTargets()).length).toBe(1);
      const stripSnapshot = await cdpEval<
        { title: string; selected: boolean; unloaded: boolean }[]
      >(
        run2.stripWs,
        `[...document.querySelectorAll(".tab")].map((el) => ({
          title: el.querySelector(".tab-title")?.textContent ?? "",
          selected: el.dataset.selected === "true",
          unloaded: el.classList.contains("unloaded"),
        }))`,
      );
      expect(stripSnapshot).toEqual([
        { title: "Work Split", selected: true, unloaded: false },
        { title: "Closed Log", selected: false, unloaded: true },
      ]);

      // Tab 1 restored its 2 split windows, its name, and its filter storage.
      const run2Tab1Ws = (await listTabTargets())[0]?.webSocketDebuggerUrl;
      if (!run2Tab1Ws) throw new Error("missing run2 tab1");
      await waitFor(
        () =>
          cdpEval<boolean>(
            run2Tab1Ws,
            `document.querySelectorAll(".windows > .window").length === 2`,
          ),
        "restored split layout in tab 1",
      );
      expect(
        await cdpEval<string | null>(
          run2Tab1Ws,
          `sessionStorage.getItem("ama-session-filter")`,
        ),
      ).toBe("status:working");

      // Quit #2 without EVER selecting Tab 2, then Relaunch #2 and select Tab 2.
      await quitAppGracefully();
      const run3 = await launchApp();
      expect((await listTabTargets()).length).toBe(1);

      // Click Tab 2 in the strip to load it lazily for the first time.
      await cdpEval(
        run3.stripWs,
        `document.querySelectorAll(".tab")[1]?.click()`,
      );
      let run3Tabs: CdpTarget[] = [];
      await waitFor(async () => {
        run3Tabs = await listTabTargets();
        return run3Tabs.length === 2;
      }, "lazy tab 2 loaded on first select");
      const run3Tab2 = run3Tabs.find((t) => t.url.endsWith("/closed"));
      const run3Tab2Ws = run3Tab2?.webSocketDebuggerUrl;
      if (!run3Tab2Ws) throw new Error("missing run3 tab2");
      await waitFor(
        () =>
          cdpEval<boolean>(
            run3Tab2Ws,
            "Boolean(window.amaApp) && document.readyState === 'complete'",
          ),
        "run3 tab2 ready",
      );
      expect(
        await cdpEval<string | null>(
          run3Tab2Ws,
          `sessionStorage.getItem("lazy-tab-key")`,
        ),
      ).toBe("preserved");

      // Reopen stack survived both relaunches!
      await cdpEval(run3Tab2Ws, `window.amaApp.call("reopen-tab", {})`);
      let afterReopen: CdpTarget[] = [];
      await waitFor(async () => {
        afterReopen = await listTabTargets();
        return afterReopen.length === 3;
      }, "reopened tab from persisted reopen stack");
      const reopened = afterReopen.find((t) =>
        t.url.includes("/agents/local/agent-alpha"),
      );
      const reopenedWs = reopened?.webSocketDebuggerUrl;
      if (!reopenedWs) throw new Error("missing reopened tab");
      await waitFor(
        () =>
          cdpEval<boolean>(
            reopenedWs,
            "Boolean(window.amaApp) && document.readyState === 'complete'",
          ),
        "reopened tab ready",
      );
      expect(
        await cdpEval<string | null>(
          reopenedWs,
          `sessionStorage.getItem("reopen-key")`,
        ),
      ).toBe("came-back");

      await quitAppGracefully();
    },
    CHECK_MS,
  );

  test(
    "strip drag reorders without selecting or closing, tab menu works, and kill -9 restores last save",
    async () => {
      const { stripWs } = await launchApp();
      // Currently 3 tabs from previous test: [Work Split, Closed Log, agent-alpha (selected)].
      // Select tab 0 ("Work Split") so tab 2 is unselected.
      await cdpEval(stripWs, `document.querySelectorAll(".tab")[0]?.click()`);
      await waitFor(
        () =>
          cdpEval<boolean>(
            stripWs,
            `document.querySelectorAll(".tab")[0]?.dataset.selected === "true"`,
          ),
        "first tab selected before drag",
      );

      const beforeOrder = await cdpEval<string[]>(
        stripWs,
        `[...document.querySelectorAll(".tab")].map((el) => el.dataset.tabId ?? "")`,
      );
      expect(beforeOrder.length).toBe(3);

      // Drag the unselected 3rd tab (index 2) to the left of the 1st tab (index 0).
      const rects = await cdpEval<{ x: number; y: number; width: number }[]>(
        stripWs,
        `[...document.querySelectorAll(".tab")].map((el) => {
          const r = el.getBoundingClientRect();
          return { x: r.left + r.width / 2, y: r.top + r.height / 2, width: r.width };
        })`,
      );
      const from = rects[2];
      const to = rects[0];
      if (!from || !to) throw new Error("missing tab rects");

      await cdpSend(stripWs, "Input.dispatchMouseEvent", {
        type: "mousePressed",
        x: from.x,
        y: from.y,
        button: "left",
        clickCount: 1,
      });
      await cdpSend(stripWs, "Input.dispatchMouseEvent", {
        type: "mouseMoved",
        x: to.x - 10,
        y: to.y,
        button: "left",
        buttons: 1,
      });
      await cdpSend(stripWs, "Input.dispatchMouseEvent", {
        type: "mouseReleased",
        x: to.x - 10,
        y: to.y,
        button: "left",
        clickCount: 1,
      });

      await waitFor(async () => {
        const order = await cdpEval<string[]>(
          stripWs,
          `[...document.querySelectorAll(".tab")].map((el) => el.dataset.tabId ?? "")`,
        );
        return order[0] === beforeOrder[2];
      }, "dragged tab moved to index 0");

      const afterDrag = await cdpEval<{ id: string; selected: boolean }[]>(
        stripWs,
        `[...document.querySelectorAll(".tab")].map((el) => ({
          id: el.dataset.tabId ?? "",
          selected: el.dataset.selected === "true",
        }))`,
      );
      // Tab moved to front, nothing closed, and the originally selected tab stayed selected!
      expect(afterDrag.map((t) => t.id)).toEqual([
        beforeOrder[2] as string,
        beforeOrder[0] as string,
        beforeOrder[1] as string,
      ]);
      expect(afterDrag.find((t) => t.selected)?.id).toBe(beforeOrder[0]);

      // Tab menu Rename: triggers AppEvent "rename" -> frame opens palette -> type new name + RET.
      const selectedId = beforeOrder[0] as string;
      const selectedTabWs = (await listTabTargets()).find(
        (t) => !t.url.endsWith("/closed") && !t.url.includes("agent-alpha"),
      )?.webSocketDebuggerUrl;
      if (!selectedTabWs) throw new Error("missing selected tab");

      await cdpEval(
        stripWs,
        `window.amaStrip.call("tab-rename", { id: ${JSON.stringify(selectedId)} })`,
      );
      await waitFor(
        () =>
          cdpEval<boolean>(
            selectedTabWs,
            `Boolean(document.getElementById("palette")?.open)`,
          ),
        "rename-tab palette opened by AppEvent rename",
      );
      await gnome?.type("Menu Renamed");
      await gnome?.press("RET");
      await waitFor(
        () =>
          cdpEval<boolean>(
            stripWs,
            `[...document.querySelectorAll(".tab-title")].some((el) => el.textContent === "Menu Renamed")`,
          ),
        "tab renamed via rename event",
      );

      // Tab menu Reload reloads the tab cleanly.
      await cdpEval(selectedTabWs, `window.__reloadSentinel = 1;`);
      await cdpEval(
        stripWs,
        `window.amaStrip.call("tab-reload", { id: ${JSON.stringify(selectedId)} })`,
      );
      await waitFor(
        () =>
          cdpEval<boolean>(
            selectedTabWs,
            `window.__reloadSentinel === undefined && document.readyState === "complete"`,
          ),
        "tab reloaded via tab-reload",
      );

      // Write a crash marker, trigger `saved`, wait until persisted to disk, then `kill -9`.
      await cdpEval(
        selectedTabWs,
        `sessionStorage.setItem("crash-marker", "survived");
         window.amaApp.call("saved", {});`,
      );
      const sFile = sessionFilePath(userDataDir, dashboard.url);
      await waitFor(
        () =>
          existsSync(sFile) && readFileSync(sFile, "utf8").includes("survived"),
        "session file flushed before kill -9",
      );

      await killAppHard();

      // Relaunch after crash: the saved session (including crash-marker and Menu Renamed) comes back.
      const afterCrash = await launchApp();
      const titlesAfterCrash = await cdpEval<string[]>(
        afterCrash.stripWs,
        `[...document.querySelectorAll(".tab-title")].map((el) => el.textContent ?? "")`,
      );
      expect(titlesAfterCrash).toContain("Menu Renamed");
      const activeAfterCrashWs = (await listTabTargets())[0]
        ?.webSocketDebuggerUrl;
      if (!activeAfterCrashWs) throw new Error("missing tab after crash");
      expect(
        await cdpEval<string | null>(
          activeAfterCrashWs,
          `sessionStorage.getItem("crash-marker")`,
        ),
      ).toBe("survived");

      await quitAppGracefully();
    },
    CHECK_MS,
  );

  test(
    "restored window on a closed agent shows /closed/<id>, and closing the last tab saves and quits",
    async () => {
      const { stripWs } = await launchApp();
      const firstWs = (await listTabTargets())[0]?.webSocketDebuggerUrl;
      if (!firstWs) throw new Error("missing initial tab");

      // Open a tab on agent-to-close and close all other tabs so only it remains.
      await cdpEval(
        firstWs,
        `window.amaApp.call("new-tab", { address: "/agents/local/agent-to-close" })`,
      );
      let convWs: string | undefined;
      await waitFor(async () => {
        const t = (await listTabTargets()).find((x) =>
          x.url.includes("/agents/local/agent-to-close"),
        );
        convWs = t?.webSocketDebuggerUrl;
        return Boolean(convWs);
      }, "agent-to-close tab opened");
      if (!convWs) throw new Error("missing convWs");
      await waitFor(
        () =>
          cdpEval<boolean>(
            convWs as string,
            "Boolean(window.amaApp) && document.readyState === 'complete'",
          ),
        "agent-to-close tab loaded",
      );
      await cdpEval(convWs, `window.amaApp.call("close-other-tabs", {})`);
      await waitFor(
        () =>
          cdpEval<number>(
            stripWs,
            `document.querySelectorAll(".tab").length`,
          ).then((n) => n === 1),
        "only agent-to-close tab remains",
      );

      // Quit cleanly, then close the agent while the app is not running.
      await quitAppGracefully();
      await session.ama(["agent", "close", "agent-to-close"]);
      await waitFor(async () => {
        const res = await fetch(
          new URL("/api/agents/local/agent-to-close/address", dashboard.url),
        );
        if (!res.ok) return false;
        const body = (await res.json()) as { address?: string };
        return Boolean(body.address?.startsWith("/closed/"));
      }, "dashboard reports /closed/<id> for closed agent");

      // Relaunch: the restored window checks the agent and switches to /closed/<id>.
      const afterClose = await launchApp();
      const restoredWs = (await listTabTargets())[0]?.webSocketDebuggerUrl;
      if (!restoredWs) throw new Error("missing restored tab");
      await waitFor(
        () =>
          cdpEval<boolean>(
            restoredWs,
            `location.pathname.startsWith("/closed/")`,
          ),
        "restored tab redirected to /closed/<id>",
      );

      // Closing the last remaining tab saves it first and quits the app.
      await cdpEval(
        restoredWs,
        `sessionStorage.setItem("last-tab-key", "kept");`,
      );
      const pidBeforeLastClose = currentPid;
      if (pidBeforeLastClose === undefined) throw new Error("missing pid");
      await cdpEval(restoredWs, `window.amaApp.call("close-tab", {})`);
      await waitFor(
        async () => !(await gnome?.alive(pidBeforeLastClose)),
        "app quit on last tab close",
        10_000,
      );
      currentPid = undefined;

      // Relaunching brings back that last tab with its saved storage!
      await launchApp();
      const lastReopenedWs = (await listTabTargets())[0]?.webSocketDebuggerUrl;
      if (!lastReopenedWs) throw new Error("missing reopened last tab");
      expect(
        await cdpEval<string | null>(
          lastReopenedWs,
          `sessionStorage.getItem("last-tab-key")`,
        ),
      ).toBe("kept");
      expect(
        await cdpEval<string>(lastReopenedWs, "location.pathname"),
      ).toStartWith("/closed/");
      void afterClose;
    },
    CHECK_MS,
  );
});
