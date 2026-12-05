// Real pointer clicks on Ama's tab strip under a private Xvfb with xdotool
// (ported from the Tauri trial's strip-x11.ts): Mutter's RemoteDesktop pointer
// reaches no client in the headless GNOME session, so this check sends XTEST
// clicks on X11 instead. Verifies left-clicking tabs to select and focus them,
// clicking + to open a tab, clicking × to close a tab, middle-clicking a tab to
// close it, and clicking empty strip space returning focus to the selected tab.
//
// Run with `just app ./test/app-strip-x11.ts`.
// Needs: Linux with Xvfb and xdotool (pinned from nixpkgs), builds the app with
// `bun build` and runs electron_45 (or $AMA_APP when set).

import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { AgentsJson } from "../src/view/view.ts";
import { startTestDashboard } from "./browser.ts";
import { type FakeSession, fakeSession, waitFor } from "./fake-session.ts";
import {
  appArgs,
  buildApp,
  cleanUp,
  evalInPage,
  framePages,
  killProcess,
  tool,
  untilIs,
  writeFakeAma,
} from "./gnome-session.ts";

setDefaultTimeout(60_000);

const AGENTS = ["a1", "a2"];
const conversation = (agent: string) => `/agents/local/${agent}`;

let session: FakeSession;
let dashboard: Awaited<ReturnType<typeof startTestDashboard>> | undefined;
let xvfb: Bun.Subprocess<"ignore", "pipe", "ignore"> | undefined;
let client: Bun.Subprocess | undefined;
let xenv: Record<string, string> = {};
let xdotool = "";
let appId = "";

interface Point {
  x: number;
  y: number;
}

interface StripGeometry {
  tabs: {
    id: string;
    title: string;
    selected: boolean;
    center: Point;
    close: Point;
  }[];
  newTab: Point;
  emptyStrip: Point;
  noticeText: Point | null;
}

const pages = () => framePages(dashboard?.pages);
const inPage = <T>(page: string, expression: string) =>
  evalInPage<T>(dashboard?.pages, page, expression);

async function appEval<T>(js: string): Promise<T> {
  if (!dashboard) throw new Error("dashboard not started");
  const answer = await dashboard.pages.evaluate(appId, js, "app");
  if (!answer.ok) throw new Error(`app eval: ${answer.error}`);
  return answer.result as T;
}

beforeAll(async () => {
  session = fakeSession("app-strip-x11");
  session.start();
  await session.workspace("w", "desktop");
  for (const id of AGENTS) await session.agent(id, "w");
  dashboard = await startTestDashboard(session, 0);
  await waitFor(async () => {
    const view = (await (
      await fetch(new URL("api/agents", dashboard?.url))
    ).json()) as AgentsJson;
    return view.groups.flatMap((g) => g.agents).length === AGENTS.length;
  }, "two fake agents");
  await fetch(new URL("/", dashboard.url));

  const [xvfbBin, xdoBin, appCmd, fakeAma] = await Promise.all([
    tool("xorg-server", "Xvfb"),
    tool("xdotool", "xdotool"),
    buildApp(session.dir),
    writeFakeAma(session.dir, dashboard.url.origin),
  ]);
  xdotool = xdoBin;

  xvfb = Bun.spawn(
    [
      xvfbBin,
      "-displayfd",
      "1",
      "-nolisten",
      "tcp",
      "-screen",
      "0",
      "1280x900x24",
    ],
    { stdin: "ignore", stdout: "pipe", stderr: "ignore" },
  );
  const reader = xvfb.stdout.getReader();
  const display = new TextDecoder().decode((await reader.read()).value).trim();
  reader.releaseLock();

  const home = join(session.dir, "x11-home");
  xenv = {
    PATH: process.env.PATH ?? "",
    LANG: process.env.LANG ?? "C.UTF-8",
    DISPLAY: `:${display}`,
    XDG_SESSION_TYPE: "x11",
    // No session bus: never Robert's, and no daemon left behind.
    DBUS_SESSION_BUS_ADDRESS: `unix:path=${join(session.dir, "no-bus")}`,
    AMA_BIN: fakeAma,
  };
  for (const name of [
    "HOME",
    "XDG_CONFIG_HOME",
    "XDG_DATA_HOME",
    "XDG_CACHE_HOME",
    "XDG_STATE_HOME",
    "XDG_RUNTIME_DIR",
  ]) {
    xenv[name] = join(home, name.toLowerCase());
    mkdirSync(xenv[name], { recursive: true, mode: 0o700 });
  }

  client = Bun.spawn(
    appArgs(appCmd, join(session.dir, "user-data"), "x11", [
      new URL(conversation("a1"), dashboard.url).href,
    ]),
    {
      env: xenv,
      stdout: "ignore",
      stderr: Bun.file(join(session.dir, "client.log")),
    },
  );

  await waitFor(
    () => {
      const app = dashboard?.pages.list().open.find((p) => p.page === "app");
      if (app) appId = app.id;
      return Boolean(appId) && pages().length === 1;
    },
    "app and first tab connected",
    30_000,
  );

  // Open a2 as the second tab and select a1 (index 0) so we start at [a1*, a2].
  const a1Page = pages()[0]?.id ?? "";
  await waitFor(
    async () =>
      (await inPage<boolean>(
        a1Page,
        `Boolean(window.amaApp) && document.readyState === "complete"`,
      )) === true,
    "a1 bridge ready",
  );
  await inPage(
    a1Page,
    `window.amaApp.call("new-tab", { address: ${JSON.stringify(conversation("a2"))} })`,
  );
  await waitFor(() => pages().length === 2, "second tab opened");
  await inPage(a1Page, `window.amaApp.call("select-tab", { step: -1 })`);
  await untilIs("tab 0 selected initially", selectedIndex, 0);
}, 180_000);

afterAll(
  () =>
    cleanUp(
      () => killProcess(client),
      () => killProcess(xvfb),
      () => dashboard?.stop(),
      () => session?.stop(),
    ),
  30_000,
);

/** Reads screen-space click targets for the strip's tabs, close buttons, +, and empty area. */
function stripGeometry(): Promise<StripGeometry> {
  return appEval<StripGeometry>(`import { screen } from "electron";
  export default async (host) => {
    const bounds = host.window.getContentBounds();
    // Electron's coordinates are DIPs; xdotool's are the screen's pixels.
    const scale = screen.getDisplayMatching(bounds).scaleFactor;
    const raw = await host.strip.webContents.executeJavaScript(\`(() => {
      const mid = (r) => ({ x: r.left + r.width / 2, y: r.top + r.height / 2 });
      const tabs = [...document.querySelectorAll(".strip-tab")].map((el) => {
        const r = el.getBoundingClientRect();
        const c = el.querySelector(".strip-close").getBoundingClientRect();
        return {
          id: el.dataset.tabId,
          title: el.querySelector(".strip-title")?.textContent ?? "",
          selected: el.classList.contains("selected"),
          // Aim at the title area, well left of the × button.
          center: { x: r.left + Math.max(12, (c.left - r.left) / 2), y: r.top + r.height / 2 },
          close: mid(c),
        };
      });
      const plus = document.getElementById("new-tab").getBoundingClientRect();
      const spacer = document.getElementById("strip-spacer").getBoundingClientRect();
      const notice = document.getElementById("notice-text");
      const nr = notice && notice.getBoundingClientRect();
      return {
        tabs,
        newTab: mid(plus),
        emptyStrip: mid(spacer),
        noticeText: nr && nr.width > 0 && nr.height > 0 ? mid(nr) : null,
      };
    })()\`);
    const shift = (p) => ({
      x: Math.round((bounds.x + p.x) * scale),
      y: Math.round((bounds.y + p.y) * scale),
    });
    return {
      tabs: raw.tabs.map((t) => ({ ...t, center: shift(t.center), close: shift(t.close) })),
      newTab: shift(raw.newTab),
      emptyStrip: shift(raw.emptyStrip),
      noticeText: raw.noticeText ? shift(raw.noticeText) : null,
    };
  };`);
}

async function selectedIndex(): Promise<number> {
  const geo = await stripGeometry();
  return geo.tabs.findIndex((t) => t.selected);
}

/** Sends a real XTEST mouse click at screen coordinates (x, y). button: 1=left, 2=middle. */
async function click(point: Point, button = 1): Promise<void> {
  await Bun.$`${xdotool} mousemove ${point.x} ${point.y} sleep 0.15 click ${button}`
    .env(xenv)
    .quiet();
}

test("clicking a tab selects it, shows its page, and gives it focus", async () => {
  const geo = await stripGeometry();
  expect(geo.tabs.length).toBe(2);
  expect(geo.tabs[0]?.selected).toBe(true);

  await click(geo.tabs[1]?.center as Point);
  await untilIs("tab 1 selected after click", selectedIndex, 1);
  const a2 = pages().find((p) => p.path === conversation("a2"))?.id ?? "";
  await waitFor(
    () =>
      inPage<boolean>(
        a2,
        `document.visibilityState === "visible" && document.hasFocus()`,
      ),
    "a2 visible and focused after tab click",
  );

  await click(geo.tabs[0]?.center as Point);
  await untilIs("tab 0 selected after click", selectedIndex, 0);
  const a1 = pages().find((p) => p.path === conversation("a1"))?.id ?? "";
  await waitFor(
    () =>
      inPage<boolean>(
        a1,
        `document.visibilityState === "visible" && document.hasFocus()`,
      ),
    "a1 visible and focused after tab click",
  );
});

test("clicking + opens a new selected tab, clicking × closes it, and middle-click closes a tab", async () => {
  const before = await stripGeometry();
  await click(before.newTab);
  await waitFor(() => pages().length === 3, "third tab opened by +");
  // New tab opens after the selected tab (index 0 -> inserted at index 1).
  await untilIs("new tab selected at index 1", selectedIndex, 1);

  const withThree = await stripGeometry();
  expect(withThree.tabs.length).toBe(3);
  await click(withThree.tabs[1]?.close as Point);
  await waitFor(() => pages().length === 2, "tab closed by ×");
  // Closing index 1 selects the next tab (a2, now at index 1).
  await untilIs("tab 1 selected after ×", selectedIndex, 1);

  // Open another tab with + and close it with middle-click.
  const beforeMid = await stripGeometry();
  await click(beforeMid.newTab);
  await waitFor(
    () => pages().length === 3,
    "third tab opened for middle-click",
  );
  await untilIs("new tab selected at index 2", selectedIndex, 2);

  const withMid = await stripGeometry();
  await click(withMid.tabs[2]?.center as Point, 2);
  await waitFor(() => pages().length === 2, "tab closed by middle-click");
  await untilIs("tab 1 selected after middle-click", selectedIndex, 1);
});

test("clicking empty strip space keeps focus on the selected tab, and clicking a non-button strip area returns focus", async () => {
  const selectedPage =
    pages().find((p) => p.path === conversation("a2"))?.id ?? "";
  await waitFor(
    () =>
      inPage<boolean>(
        selectedPage,
        `document.visibilityState === "visible" && document.hasFocus()`,
      ),
    "selected tab focused before empty-strip click",
  );

  // Empty strip space is a titlebar drag region, so clicking it never steals
  // keyboard focus away from the selected tab.
  const geo = await stripGeometry();
  await click(geo.emptyStrip);
  await Bun.sleep(200);
  expect(
    await inPage<boolean>(
      selectedPage,
      `document.visibilityState === "visible" && document.hasFocus()`,
    ),
  ).toBe(true);

  // Show a notice (no-drag strip area), move focus to the strip, and click
  // the notice text: mouseup returns focus to the selected tab.
  await appEval(
    `export default (host) => {
      host.showNotice({ kind: "update", text: "Focus check notice" });
      host.strip.webContents.focus();
      return true;
    };`,
  );
  try {
    await waitFor(
      async () => !(await inPage<boolean>(selectedPage, "document.hasFocus()")),
      "tab lost focus to strip",
    );
    await waitFor(
      async () => (await stripGeometry()).noticeText !== null,
      "notice rendered in strip",
    );
    const withNotice = await stripGeometry();
    await click(withNotice.noticeText as Point);
    await waitFor(
      () =>
        inPage<boolean>(
          selectedPage,
          `document.visibilityState === "visible" && document.hasFocus()`,
        ),
      "focus returned to selected tab after clicking strip notice",
    );
  } finally {
    await appEval(
      `export default (host) => { host.showNotice(null); return true; };`,
    );
  }
});
