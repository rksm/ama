// End-to-end check of Ama, the Electron desktop app (BRIEF.org, "Checks"):
// builds bootstrap.js, preload.cjs, and logic.js with `bun build`, runs
// electron_45 inside a private headless GNOME session (never Robert's display)
// with a temporary HOME and --user-data-dir against a test dashboard of fake
// agents behind the stand-in app server of test/electron.ts, which serves
// /api/app/logic, /api/app/events, and /api/eval/:token.
//
// Checks:
// - tabs open, switch, close, and keep independent sessionStorage;
// - a hidden tab's document is hidden;
// - a page's `new-tab`, `select-tab`, `close-tab`, `reopen-tab` (with
//   sessionStorage seed), and `tabs` bridge calls work;
// - a second instance's URL with the mark of `ama open` shows in the selected
//   tab's active window, and one without it opens a tab;
// - a link to another site leaves the app (via xdg-open);
// - a new logic from the stand-in server swaps in without a restart;
// - a broken logic that throws in attach rolls back and shows an error notice;
// - a logic with needs > BOOTSTRAP stays on current logic and shows an update notice;
// - an `eval` event on /api/app/events runs a module with the host and posts
//   the JSON answer with Origin.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { NEEDS } from "../src/app/needs.ts";
import { RESTORED_KEY, VISIT_PARAM } from "../src/shared/app.ts";
import { startTestDashboard } from "./browser.ts";
import {
  type AppServer,
  type CdpTarget,
  cdpEval,
  cdpSend,
  freePort,
  startAppServer,
  stripTarget,
  tabTargets,
  listTargets as targetsOn,
  waitForApp,
} from "./electron.ts";
import { type FakeSession, fakeSession, waitFor } from "./fake-session.ts";
import {
  bundleApp,
  cleanUp,
  findElectron,
  type Gnome,
  startGnome,
  writeFakeAma,
} from "./gnome-session.ts";

const CHECK_MS = 60_000;

describe("Ama desktop app", () => {
  let session: FakeSession;
  let dashboard: Awaited<ReturnType<typeof startTestDashboard>>;
  let appServer: AppServer;
  let gnome: Gnome | undefined;
  let electronPid: number | undefined;
  let cdpPort = 0;
  let openedLinksFile = "";
  let baseLogicCode = "";
  /** Starts a second instance of the app with the URL, which hands it to the one that runs and exits. */
  let secondInstance: (url: string) => Promise<number> = async () => 0;

  const listTargets = () => targetsOn(cdpPort);
  const listTabTargets = () => tabTargets(cdpPort, appServer.origin);
  const findStripTarget = () => stripTarget(cdpPort);

  beforeAll(async () => {
    session = fakeSession("app");
    session.start();
    const wsId = await session.workspace("w1", "work");
    await session.agent("agent-one", wsId, { name: "Agent One" });

    dashboard = await startTestDashboard(session, 0);
    // Warm up Bun's page bundle before Electron connects.
    await fetch(new URL("/", dashboard.url));

    const appDir = join(session.dir, "app");
    bundleApp(appDir);
    baseLogicCode = readFileSync(join(appDir, "logic.js"), "utf8");
    appServer = startAppServer(dashboard.url, baseLogicCode);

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

    // Fake ama answers `ama app --settings` pointing at the stand-in server.
    const fakeAma = await writeFakeAma(session.dir, appServer.origin);

    const electronBin = await findElectron();
    const gnomeDir = join(session.dir, "gnome");
    mkdirSync(gnomeDir, { recursive: true });
    gnome = await startGnome(gnomeDir);
    cdpPort = await freePort();

    const userDataDir = join(session.dir, "user-data");
    mkdirSync(userDataDir, { recursive: true });

    const launch = [
      electronBin,
      appDir,
      "--password-store=basic",
      `--user-data-dir=${userDataDir}`,
      "--no-sandbox",
      "--disable-gpu",
    ];
    const launchEnv = {
      PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
      AMA_BIN: fakeAma,
    };
    const desktop = gnome;
    secondInstance = (url) => desktop.spawn([...launch, url], launchEnv);
    electronPid = await gnome.spawn(
      [...launch, `--remote-debugging-port=${cdpPort}`],
      launchEnv,
    );

    await waitForApp(cdpPort, appServer.origin);
  }, CHECK_MS);

  afterAll(async () => {
    await cleanUp(
      async () => {
        if (
          electronPid !== undefined &&
          gnome &&
          (await gnome.alive(electronPid))
        ) {
          if (appServer.clients.size > 0) {
            await appServer
              .evaluate(
                `import { app } from "electron"; export default () => { setImmediate(() => app.quit()); return true; };`,
              )
              .catch(() => {});
          }
          await waitFor(
            async () => !(await gnome?.alive(electronPid as number)),
            "Electron exit",
            3_000,
          ).catch(() => gnome?.kill(electronPid as number));
        }
      },
      () => gnome?.stop(),
      () => appServer?.stop(),
      () => dashboard?.stop(),
      () => session?.stop(),
    );
  }, 30_000);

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
      // the windows' agents (BRIEF.org, "App sessions").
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

      // Sending `marks` renders the blocked square, working triangle, and unread dot with counts in the strip.
      await cdpEval(
        tab1Ws,
        `window.amaApp.call("marks", { blocked: 1, working: 3, unread: 2 })`,
      );
      await waitFor(
        () =>
          cdpEval<boolean>(
            stripWs,
            `document.querySelector(".tab.has-blocked.has-unread .mark-count.blocked")?.textContent === "1" && document.querySelector(".tab.has-blocked.has-unread .mark-count.working")?.textContent === "3" && document.querySelector(".tab.has-blocked.has-unread .mark-count.unread")?.textContent === "2"`,
          ),
        "strip renders blocked, working, and unread marks with counts",
      );
      await cdpEval(
        tab1Ws,
        `window.amaApp.call("marks", { blocked: 0, working: 0, unread: 0 })`,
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
    "a second instance's URL with the mark of ama open shows in the selected tab's active window, and one without the mark opens a tab",
    async () => {
      const [tab] = await listTabTargets();
      const ws = tab?.webSocketDebuggerUrl;
      if (!ws) throw new Error("missing tab websocket");
      const address = () =>
        cdpEval<string>(ws, "location.pathname + location.search");
      const start = await address();
      expect(start).not.toBe("/closed");

      // The mark: the selected tab's active window shows the address, and no
      // tab opens. Back returns, as after a followed link.
      await secondInstance(`${appServer.origin}/closed?${VISIT_PARAM}=1`);
      await waitFor(
        async () => (await address()) === "/closed",
        "the active window to show the marked address",
      );
      expect((await listTabTargets()).length).toBe(1);
      await cdpEval(ws, "history.back()");
      await waitFor(
        async () => (await address()) === start,
        "Back to return to the page before",
      );

      // No mark: a new tab, as before (BRIEF.org, A8).
      await secondInstance(`${appServer.origin}/closed`);
      let tabs: CdpTarget[] = [];
      await waitFor(async () => {
        tabs = await listTabTargets();
        return tabs.length === 2;
      }, "the URL without the mark to open a tab");
      expect(await address()).toBe(start);
      const opened = tabs.find((t) => t.id !== tab.id)?.webSocketDebuggerUrl;
      if (!opened) throw new Error("missing the opened tab");
      await waitFor(
        () =>
          cdpEval<boolean>(
            opened,
            "Boolean(window.amaApp) && document.readyState === 'complete' && location.pathname === '/closed'",
          ),
        "the opened tab to load",
      );
      await cdpEval(opened, `window.amaApp.call("close-tab", {})`);
      await waitFor(
        async () => (await listTabTargets()).length === 1,
        "the opened tab to close",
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
      const apiUrl = `${appServer.origin}/api/agents`;
      await cdpEval(ws, `location.href = ${JSON.stringify(apiUrl)}`);
      await waitFor(
        () => readFileSync(openedLinksFile, "utf8").includes(apiUrl),
        "/api/ navigation passed to xdg-open",
      );

      // App stayed on its own tab without opening a second tab or navigating away.
      expect((await listTabTargets()).length).toBe(1);
      expect(await cdpEval<string>(ws, "location.origin")).toBe(
        appServer.origin,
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
      const pidBefore = electronPid;

      // 1. Live swap: serve a modified logic whose strip adds a custom marker.
      const v2Code = baseLogicCode.replace(
        'title="New tab (C-x t 2)">',
        'title="New tab (C-x t 2)" data-live-v="2">',
      );
      expect(v2Code).not.toBe(baseLogicCode);
      const v2Hash = appServer.publish(v2Code);

      await waitFor(async () => {
        const strip = await findStripTarget();
        if (!strip.webSocketDebuggerUrl) return false;
        return cdpEval<boolean>(
          strip.webSocketDebuggerUrl,
          `document.getElementById("new-tab")?.dataset.liveV === "2"`,
        );
      }, "v2 logic swapped into strip without restart");

      // Process never restarted and the existing tab survived.
      expect(electronPid).toBe(pidBefore);
      expect(await gnome?.alive(electronPid as number)).toBe(true);
      expect((await listTabTargets()).length).toBe(1);

      // SSE stream reconnected reporting the new logic hash.
      await waitFor(
        () => [...appServer.clients].some((c) => c.code === v2Hash),
        "SSE stream reconnected with v2 hash",
      );

      // 2. Broken logic: throws in attach -> rolls back to v2 and shows error notice.
      const brokenCode = `export const NEEDS = ${NEEDS};\nexport function attach() { throw new Error("boom-from-broken-logic"); }\n`;
      appServer.publish(brokenCode);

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
      appServer.publish(
        "export const NEEDS = 99; export function attach() {}",
        99,
      );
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
      const { answer, origin } = await appServer.evaluate(
        `export default (host) => ({ tabCount: host.tabs.tabs.length, noticeKind: host.notice?.kind ?? null });`,
      );
      expect(origin).toBe(appServer.origin);
      expect(answer).toEqual({
        ok: true,
        result: { tabCount: 1, noticeKind: "update" },
      });

      // 5. HTTP 502 from backend shows local offline page and retries automatically.
      appServer.fail502 = "/closed";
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
      appServer.fail502 = null;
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
