// End-to-end checks for Phase 4 (Sessions) and Phase 3 (strip drag + tab menu)
// of Ama, the Electron desktop app, running inside a private headless GNOME
// session (test/gnome-session.ts) against the real dashboard server
// (startTestDashboard) and fake agents.
//
// Each test starts from a clean session file so tests can run independently.
// Checks:
// - quit and relaunch keep tabs, order, selected tab, names (via C-x t r),
//   splits, overview filters (via `/`), quit-time storage capture without prior
//   `saved`, and the reload snapshot (`ama-reload`);
// - restored unselected tabs stay lazy (.unloaded, no WebContentsView created)
//   and keep their saved storage across a second quit;
// - reopen stack survives relaunches and restores closed-tab storage;
// - strip drag moves a tab leftward, rightward, and starts in a tab's right
//   half without overshooting, selecting, or closing;
// - real right-click tab menu (Reload, Rename, Close, Close other tabs) works
//   end-to-end through Electron's native Menu.popup;
// - `kill -9` crash restores the last saved session;
// - launching with multiple CLI URLs keeps keyboard focus on the selected tab;
// - a restored window on a closed agent shows its /closed/<id> page;
// - closing the last tab saves first, quits, and the next launch reopens it.

import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from "bun:test";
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

  function clearSavedSession(): void {
    rmSync(join(userDataDir, "sessions"), { recursive: true, force: true });
  }

  async function launchApp(
    cliUrls: string[] = [],
  ): Promise<{ pid: number; stripWs: string }> {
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
        ...cliUrls,
      ],
      {
        AMA_BIN: fakeAma,
      },
    );
    currentPid = pid;
    const expectedMinTabs = Math.max(1, cliUrls.length);
    await waitFor(async () => {
      const tabs = await listTabTargets();
      if (tabs.length < expectedMinTabs) return false;
      for (const tab of tabs) {
        if (!tab.webSocketDebuggerUrl) return false;
        const ready = await cdpEval<boolean>(
          tab.webSocketDebuggerUrl,
          "Boolean(window.amaApp) && document.readyState === 'complete'",
        );
        if (!ready) return false;
      }
      return true;
    }, "launched Electron app with dashboard tabs");
    const strip = await findStripTarget();
    const stripWs = strip.webSocketDebuggerUrl;
    if (!stripWs) throw new Error("missing strip websocket");
    await waitFor(
      () =>
        cdpEval<number>(
          stripWs,
          `document.querySelectorAll(".tab").length`,
        ).then((n) => n >= expectedMinTabs),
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

  async function dragTab(
    stripWs: string,
    fromX: number,
    fromY: number,
    toX: number,
    toY: number,
  ): Promise<void> {
    await cdpSend(stripWs, "Input.dispatchMouseEvent", {
      type: "mousePressed",
      x: fromX,
      y: fromY,
      button: "left",
      buttons: 1,
      clickCount: 1,
    });
    await cdpSend(stripWs, "Input.dispatchMouseEvent", {
      type: "mouseMoved",
      x: toX,
      y: toY,
      button: "left",
      buttons: 1,
    });
    await cdpSend(stripWs, "Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x: toX,
      y: toY,
      button: "left",
      buttons: 0,
      clickCount: 1,
    });
  }

  async function openTabContextMenu(
    stripWs: string,
    tabIndex: number,
  ): Promise<void> {
    const ok = await cdpEval<boolean>(
      stripWs,
      `(() => {
        const el = document.querySelectorAll(".tab")[${tabIndex}];
        if (!el) return false;
        const r = el.getBoundingClientRect();
        el.dispatchEvent(new MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          button: 2,
          clientX: r.left + r.width / 2,
          clientY: r.top + r.height / 2,
        }));
        return true;
      })()`,
    );
    if (!ok) throw new Error(`missing tab ${tabIndex} for contextmenu`);
    // Allow native popup menu to map before sending navigation keys.
    await Bun.sleep(200);
  }

  beforeAll(async () => {
    session = fakeSession("app-session");
    session.start();
    const wsId = await session.workspace("w1", "work");
    await session.agent("agent-alpha", wsId, { name: "Agent Alpha" });
    await session.agent("agent-to-close", wsId, { name: "Agent To Close" });

    dashboard = await startTestDashboard(session, 0);
    await fetch(new URL("/", dashboard.url));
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

  afterEach(async () => {
    await quitAppGracefully();
  });

  afterAll(async () => {
    await cleanUp(
      () => quitAppGracefully(),
      () => gnome?.stop(),
      () => dashboard?.stop(),
      () => session?.stop(),
    );
  });

  test(
    "quit/relaunch persists splits, real overview filter, rename-tab, quit-only capture + reload snapshot, lazy tabs, and reopen stack",
    async () => {
      clearSavedSession();
      const { stripWs } = await launchApp();
      const initialTabs = await listTabTargets();
      const tab1Ws = initialTabs[0]?.webSocketDebuggerUrl;
      if (!tab1Ws) throw new Error("missing tab1");

      // Wait for overview frame to render, then split window with C-x 3.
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

      // Apply a real overview filter via `/` search and rename tab 1 via `C-x t r`.
      await gnome?.press("/");
      await gnome?.type("Alpha");
      await gnome?.press("RET");
      await waitFor(
        () =>
          cdpEval<boolean>(
            tab1Ws,
            `location.search.includes("Alpha") || (sessionStorage.getItem("herdr-dashboard-tab-query") ?? "").includes("Alpha")`,
          ),
        "overview filter applied",
      );
      await gnome?.press("C-x t r");
      await waitFor(
        () =>
          cdpEval<boolean>(
            tab1Ws,
            `Boolean(document.getElementById("palette")?.open)`,
          ),
        "rename-tab palette opened",
      );
      await gnome?.type("Work Split");
      await gnome?.press("RET");
      await waitFor(
        () =>
          cdpEval<boolean>(
            stripWs,
            `document.querySelector(".tab-title")?.textContent === "Work Split"`,
          ),
        "tab 1 renamed to Work Split",
      );

      // Open Tab 2 (/closed), rename it via C-x t r, and set storage to test lazy preservation.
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
        `sessionStorage.setItem("lazy-tab-key", "preserved");`,
      );
      await gnome?.press("C-x t r");
      await waitFor(
        () =>
          cdpEval<boolean>(
            tab2Ws,
            `Boolean(document.getElementById("palette")?.open)`,
          ),
        "tab2 rename palette opened",
      );
      await gnome?.type("Closed Log");
      await gnome?.press("RET");
      await waitFor(
        () =>
          cdpEval<boolean>(
            stripWs,
            `document.querySelectorAll(".tab-title")[1]?.textContent === "Closed Log"`,
          ),
        "tab 2 renamed to Closed Log",
      );

      // Open Tab 3 (/agents/local/agent-alpha), give it storage, then close it onto reopen stack.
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

      // Select Tab 1 so Tab 2 is unselected, wait for the ordinary save to finish,
      // then set a key WITHOUT calling `saved` right before quit to prove
      // quit-time capture + `snapshot` ran on the open tab.
      await cdpEval(tab2Ws, `window.amaApp.call("select-tab", { step: -1 })`);
      await waitFor(
        () =>
          cdpEval<boolean>(
            stripWs,
            `document.querySelectorAll(".tab")[0]?.dataset.selected === "true"`,
          ),
        "tab 1 selected before quit",
      );
      const sFile = sessionFilePath(userDataDir, dashboard.url);
      await waitFor(
        () =>
          existsSync(sFile) &&
          (JSON.parse(readFileSync(sFile, "utf8")) as { selected?: number })
            .selected === 0,
        "ordinary save flushed selected=0 before quit",
      );
      expect(readFileSync(sFile, "utf8")).not.toContain("captured-at-quit");
      await cdpEval(
        tab1Ws,
        `sessionStorage.setItem("quit-only-key", "captured-at-quit");`,
      );

      // Quit #1 (graceful before-quit snapshot + save).
      await quitAppGracefully();
      expect(existsSync(sFile)).toBe(true);
      const savedJson = JSON.parse(readFileSync(sFile, "utf8")) as {
        tabs: { storage: [string, string][] | null }[];
      };
      const tab1SavedStorage = new Map(savedJson.tabs[0]?.storage ?? []);
      expect(tab1SavedStorage.get("quit-only-key")).toBe("captured-at-quit");
      expect(tab1SavedStorage.has("ama-reload")).toBe(true);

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

      // Tab 1 restored its 2 split windows, its real overview filter, and quit-only storage.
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
          `sessionStorage.getItem("quit-only-key")`,
        ),
      ).toBe("captured-at-quit");
      expect(
        await cdpEval<boolean>(
          run2Tab1Ws,
          `location.search.includes("Alpha") || (sessionStorage.getItem("herdr-dashboard-tab-query") ?? "").includes("Alpha")`,
        ),
      ).toBe(true);

      // Quit #2 without EVER selecting Tab 2, then Relaunch #2 and select Tab 2.
      await quitAppGracefully();
      const run3 = await launchApp();
      expect((await listTabTargets()).length).toBe(1);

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

      // Reopen stack survived both relaunches.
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
    "strip drag (left, right, right-half start), real right-click tab menu, and kill -9 restore work",
    async () => {
      clearSavedSession();
      const { stripWs } = await launchApp([
        new URL("/", dashboard.url).href,
        new URL("/closed", dashboard.url).href,
        new URL("/agents/local/agent-alpha", dashboard.url).href,
      ]);

      // Select tab 0 so tabs 1 and 2 are unselected.
      await cdpEval(stripWs, `document.querySelectorAll(".tab")[0]?.click()`);
      await waitFor(
        () =>
          cdpEval<boolean>(
            stripWs,
            `document.querySelectorAll(".tab")[0]?.dataset.selected === "true"`,
          ),
        "tab 0 selected",
      );

      const getTabs = () =>
        cdpEval<
          {
            id: string;
            selected: boolean;
            left: number;
            width: number;
            midX: number;
            midY: number;
          }[]
        >(
          stripWs,
          `[...document.querySelectorAll(".tab")].map((el) => {
            const r = el.getBoundingClientRect();
            return {
              id: el.dataset.tabId ?? "",
              selected: el.dataset.selected === "true",
              left: r.left,
              width: r.width,
              midX: r.left + r.width / 2,
              midY: r.top + r.height / 2,
            };
          })`,
        );

      const initial = await getTabs();
      expect(initial.length).toBe(3);
      const [tabA, tabB, tabC] = initial;
      if (!tabA || !tabB || !tabC) throw new Error("expected 3 tabs");

      // 1. Short drag starting in tab B's right half moving 8 px left must NOT jump B right.
      await dragTab(
        stripWs,
        tabB.left + tabB.width * 0.8,
        tabB.midY,
        tabB.left + tabB.width * 0.8 - 8,
        tabB.midY,
      );
      await Bun.sleep(100);
      expect((await getTabs()).map((t) => t.id)).toEqual([
        tabA.id,
        tabB.id,
        tabC.id,
      ]);

      // 2. Rightward drag: drag B past C's midpoint -> [A, C, B], A stays selected.
      await dragTab(stripWs, tabB.midX, tabB.midY, tabC.midX + 10, tabC.midY);
      await waitFor(
        async () =>
          (await getTabs()).map((t) => t.id).join(",") ===
          `${tabA.id},${tabC.id},${tabB.id}`,
        "rightward drag moved B to end",
      );
      expect((await getTabs()).find((t) => t.selected)?.id).toBe(tabA.id);

      // 3. Single-slot rightward drag of A past C's midpoint (before B's midpoint) -> [C, A, B] (no overshoot).
      const beforeSingleRight = await getTabs();
      const [curA, curC] = beforeSingleRight;
      if (!curA || !curC) throw new Error("missing tabs");
      await dragTab(stripWs, curA.midX, curA.midY, curC.midX + 8, curC.midY);
      await waitFor(
        async () =>
          (await getTabs()).map((t) => t.id).join(",") ===
          `${tabC.id},${tabA.id},${tabB.id}`,
        "single-slot rightward drag moved A to index 1 without overshooting",
      );

      // 4. Leftward drag: drag B (index 2) to before C (index 0) -> [B, C, A], A stays selected.
      const beforeLeft = await getTabs();
      const [first, , last] = beforeLeft;
      if (!first || !last) throw new Error("missing tabs");
      await dragTab(stripWs, last.midX, last.midY, first.left + 4, first.midY);
      await waitFor(
        async () =>
          (await getTabs()).map((t) => t.id).join(",") ===
          `${tabB.id},${tabC.id},${tabA.id}`,
        "leftward drag moved B to index 0",
      );
      expect((await getTabs()).find((t) => t.selected)?.id).toBe(tabA.id);

      // 5. Real right-click native menu on tab A (index 2):
      //    Item 1: Reload (↓ RET)
      const tabAWs = (await listTabTargets()).find(
        (t) => new URL(t.url).pathname === "/",
      )?.webSocketDebuggerUrl;
      if (!tabAWs) throw new Error("missing tab A");
      await cdpEval(tabAWs, `window.__reloadSentinel = 1;`);
      await openTabContextMenu(stripWs, 2);
      await gnome?.press("↓ RET");
      await waitFor(
        () =>
          cdpEval<boolean>(
            tabAWs,
            `window.__reloadSentinel === undefined && document.readyState === "complete"`,
          ),
        "Reload menu item reloaded tab A",
      );

      //    Item 2: Rename (↓ ↓ RET) -> sends AppEvent "rename" -> opens palette
      await openTabContextMenu(stripWs, 2);
      await gnome?.press("↓ ↓ RET");
      await waitFor(
        () =>
          cdpEval<boolean>(
            tabAWs,
            `Boolean(document.getElementById("palette")?.open)`,
          ),
        "Rename menu item opened palette",
      );
      await gnome?.type("Menu Renamed");
      await gnome?.press("RET");
      await waitFor(
        () =>
          cdpEval<boolean>(
            stripWs,
            `document.querySelectorAll(".tab-title")[2]?.textContent === "Menu Renamed"`,
          ),
        "tab A renamed via native context menu",
      );

      //    Item 3: Close (↓ ↓ ↓ RET) on tab 0 (tab B) -> 2 tabs remain
      await openTabContextMenu(stripWs, 0);
      await gnome?.press("↓ ↓ ↓ RET");
      await waitFor(
        async () => (await getTabs()).length === 2,
        "Close menu item closed tab 0",
      );

      //    Item 4: Close other tabs (↓ ↓ ↓ ↓ RET) on tab A (now index 1) -> 1 tab remains
      await openTabContextMenu(stripWs, 1);
      await gnome?.press("↓ ↓ ↓ ↓ RET");
      await waitFor(
        async () => (await getTabs()).length === 1,
        "Close other tabs menu item closed other tabs",
      );

      // 6. Crash recovery (`kill -9`): write storage + `saved`, wait for flush, then SIGKILL.
      await cdpEval(
        tabAWs,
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

      const afterCrash = await launchApp();
      const titlesAfterCrash = await cdpEval<string[]>(
        afterCrash.stripWs,
        `[...document.querySelectorAll(".tab-title")].map((el) => el.textContent ?? "")`,
      );
      expect(titlesAfterCrash).toEqual(["Menu Renamed"]);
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
    "multi-URL launch focuses the selected tab, restored closed agent shows /closed/<id>, and last-tab close saves and quits",
    async () => {
      clearSavedSession();
      const { stripWs } = await launchApp([
        new URL("/", dashboard.url).href,
        new URL("/agents/local/agent-to-close", dashboard.url).href,
      ]);

      const tabs = await listTabTargets();
      expect(tabs.length).toBe(2);
      const hiddenTab = tabs.find((t) => new URL(t.url).pathname === "/");
      const selectedTabTarget = tabs.find((t) =>
        t.url.includes("/agents/local/agent-to-close"),
      );
      const hiddenWs = hiddenTab?.webSocketDebuggerUrl;
      const selectedWs = selectedTabTarget?.webSocketDebuggerUrl;
      if (!hiddenWs || !selectedWs) throw new Error("missing multi-URL tabs");

      // Visible selected tab (the 2nd CLI URL) must have keyboard focus and receive compositor keys.
      await waitFor(
        () => cdpEval<boolean>(selectedWs, "document.hasFocus()"),
        "selected tab has focus on multi-URL launch",
      );
      expect(await cdpEval<boolean>(hiddenWs, "document.hasFocus()")).toBe(
        false,
      );
      await gnome?.press("C-x t r");
      await waitFor(
        () =>
          cdpEval<boolean>(
            selectedWs,
            `Boolean(document.getElementById("palette")?.open)`,
          ),
        "compositor key reached selected tab on multi-URL launch",
      );
      expect(
        await cdpEval<boolean>(
          hiddenWs,
          `Boolean(document.getElementById("palette")?.open)`,
        ),
      ).toBe(false);
      await gnome?.press("ESC");

      // Keep only agent-to-close, quit, close the agent while app is stopped.
      await cdpEval(selectedWs, `window.amaApp.call("close-other-tabs", {})`);
      await waitFor(
        () =>
          cdpEval<number>(
            stripWs,
            `document.querySelectorAll(".tab").length`,
          ).then((n) => n === 1),
        "only agent-to-close tab remains",
      );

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

      // Relaunch: restored window on closed agent redirects to /closed/<id>.
      await launchApp();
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

      // Closing the last remaining tab saves first (without calling `saved`) and quits.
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

      // Relaunching brings back that last tab with its saved storage.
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

      await quitAppGracefully();
    },
    CHECK_MS,
  );
});
