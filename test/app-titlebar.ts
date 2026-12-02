// Title bar and tab-strip integration checks for Ama under a private headless
// GNOME 50 Wayland session (matching storm's button-layout, color-scheme, and
// action-double-click-titlebar settings):
// - window has no system title bar (bounds === contentBounds) and keeps its
//   Wayland drop shadow and edge/corner resizing;
// - empty strip space (#strip, #strip-spacer) is a drag region while tabs,
//   close buttons, +, and notices are no-drag;
// - room is reserved on the right for the Window Controls Overlay and a grab
//   gap remains even with many tabs;
// - window button overlay colors and the tab views' background follow ama's light and dark themes;
// - double-clicking empty strip space toggles maximize, while double-clicking
//   a tab does not.
//
// Run with `just app ./test/app-titlebar.ts`.

import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { join } from "node:path";
import {
  PAGE_BACKGROUND,
  STRIP_HEIGHT,
  TITLEBAR_OVERLAY_COLORS,
  titleBarOverlayOptions,
} from "../src/app/host.ts";
import { NEEDS } from "../src/app/needs.ts";
import type { AgentsJson } from "../src/view/view.ts";
import { startTestDashboard } from "./browser.ts";
import { type FakeSession, fakeSession, waitFor } from "./fake-session.ts";
import {
  appArgs,
  buildApp,
  cleanUp,
  evalInPage,
  framePages,
  type GnomeDesktop,
  type GnomeWindowFrame,
  startGnomeDesktop,
  writeFakeAma,
} from "./gnome-session.ts";

setDefaultTimeout(90_000);

let session: FakeSession;
let dashboard: Awaited<ReturnType<typeof startTestDashboard>> | undefined;
let gnome: GnomeDesktop | undefined;
let client = 0;
let appId = "";

const pages = () => framePages(dashboard?.pages);
const inPage = <T>(page: string, expression: string) =>
  evalInPage<T>(dashboard?.pages, page, expression);

async function appEval<T>(js: string): Promise<T> {
  if (!dashboard) throw new Error("dashboard not started");
  const answer = await dashboard.pages.evaluate(appId, js, "app");
  if (!answer.ok) throw new Error(`app eval: ${answer.error}`);
  return answer.result as T;
}

async function amaFrame(): Promise<GnomeWindowFrame> {
  if (!gnome) throw new Error("gnome not started");
  const frames = await gnome.windowFrames();
  const win = frames.find((f) => f.title !== null && f.frameRect.w >= 400);
  if (!win) {
    throw new Error(`Ama window not found in ${JSON.stringify(frames)}`);
  }
  return win;
}

beforeAll(async () => {
  session = fakeSession("app-titlebar");
  session.start();
  await session.workspace("w", "desktop");
  await session.agent("a1", "w");
  await session.agent("a2", "w");
  dashboard = await startTestDashboard(session, 0);
  await waitFor(async () => {
    const view = (await (
      await fetch(new URL("api/agents", dashboard?.url))
    ).json()) as AgentsJson;
    return view.groups.flatMap((g) => g.agents).length === 2;
  }, "two fake agents");
  await fetch(new URL("/", dashboard.url));

  const appCmd = await buildApp(session.dir);
  const fakeAma = await writeFakeAma(session.dir, dashboard.url.origin);
  gnome = await startGnomeDesktop(join(session.dir, "gnome"), {
    monitor: "1600x1000",
    dconf: {
      "/org/gnome/desktop/wm/preferences/button-layout": "'appmenu:close'",
      "/org/gnome/desktop/wm/preferences/action-double-click-titlebar":
        "'toggle-maximize'",
      "/org/gnome/desktop/interface/color-scheme": "'prefer-dark'",
    },
  });

  client = await gnome.spawn(
    appArgs(appCmd, join(session.dir, "user-data"), "wayland", [
      new URL("/agents/local/a1", dashboard.url).href,
    ]),
    { AMA_BIN: fakeAma },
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

  await waitFor(async () => {
    const f = await amaFrame().catch(() => null);
    return f !== null && !f.maximizedH && !f.maximizedV;
  }, "unmaximized Ama window");
}, 180_000);

afterAll(
  () =>
    cleanUp(
      async () => {
        if (client) await gnome?.kill(client);
        await waitFor(
          () => pages().length === 0,
          "all tabs closed",
          10_000,
        ).catch(() => {});
      },
      () => gnome?.stop(),
      () => dashboard?.stop(),
      () => session?.stop(),
    ),
  30_000,
);

test("window has no system title bar, keeps Wayland drop shadow, and reports BOOTSTRAP >= 2", async () => {
  expect(NEEDS).toBeGreaterThanOrEqual(2);
  const appEntry = dashboard?.pages.list().open.find((p) => p.page === "app");
  expect(appEntry?.bootstrap).toBeGreaterThanOrEqual(2);

  const winBounds = await appEval<{
    bounds: { x: number; y: number; width: number; height: number };
    contentBounds: { x: number; y: number; width: number; height: number };
    stripBounds: { x: number; y: number; width: number; height: number };
  }>(`export default (host) => ({
    bounds: host.window.getBounds(),
    contentBounds: host.window.getContentBounds(),
    stripBounds: host.strip.getBounds(),
  });`);

  // No system title bar above the content area.
  expect(winBounds.contentBounds).toEqual(winBounds.bounds);
  expect(winBounds.stripBounds.y).toBe(0);
  expect(winBounds.stripBounds.height).toBe(STRIP_HEIGHT);

  const frame = await amaFrame();
  expect(frame.allowsResize).toBe(true);
  expect(frame.canMaximize).toBe(true);
  // Client-side drop shadow extends the Wayland buffer beyond the frame rect.
  expect(frame.shadow.left).toBeGreaterThan(0);
  expect(frame.shadow.top).toBeGreaterThan(0);
  expect(frame.shadow.right).toBeGreaterThan(0);
  expect(frame.shadow.bottom).toBeGreaterThan(0);
});

test("strip empty space is a drag region, interactive parts are no-drag, overlay space is reserved, and many tabs keep a grab gap", async () => {
  // Show a temporary notice so we can inspect its app-region and position too.
  await appEval(
    `export default (host) => { host.showNotice({ kind: "update", text: "Titlebar check" }); return true; };`,
  );
  try {
    const regions = await appEval<{
      stripRegion: string;
      tabRegions: string[];
      closeInsideTab: boolean;
      newTabRegion: string;
      noticeRegion: string;
      dismissInsideNotice: boolean;
      paddingRight: number;
      innerWidth: number;
      wcoVisible: boolean;
      wcoRect: {
        x: number;
        y: number;
        width: number;
        height: number;
        right: number;
      } | null;
      spacerRect: { left: number; right: number; width: number };
      noticeRect: { left: number; right: number; width: number };
    }>(`export default async (host) => host.strip.webContents.executeJavaScript(\`(() => {
      const region = (el) => getComputedStyle(el).getPropertyValue("-webkit-app-region").trim();
      const strip = document.getElementById("strip");
      const spacer = document.getElementById("strip-spacer");
      const newTab = document.getElementById("new-tab");
      const notice = document.getElementById("notice");
      const dismiss = document.getElementById("notice-dismiss");
      const tabs = [...document.querySelectorAll(".strip-tab")];
      const closes = [...document.querySelectorAll(".strip-close")];
      const wco = navigator.windowControlsOverlay;
      const wcoRect = wco ? wco.getTitlebarAreaRect() : null;
      const sr = spacer.getBoundingClientRect();
      const nr = notice.getBoundingClientRect();
      return {
        stripRegion: region(strip),
        tabRegions: tabs.map(region),
        closeInsideTab: closes.every((c) => Boolean(c.closest(".strip-tab"))),
        newTabRegion: region(newTab),
        noticeRegion: region(notice),
        dismissInsideNotice: Boolean(dismiss.closest("#notice")),
        paddingRight: parseFloat(getComputedStyle(strip).paddingRight),
        innerWidth: window.innerWidth,
        wcoVisible: Boolean(wco && wco.visible),
        wcoRect: wcoRect
          ? {
              x: wcoRect.x,
              y: wcoRect.y,
              width: wcoRect.width,
              height: wcoRect.height,
              right: wcoRect.right,
            }
          : null,
        spacerRect: { left: sr.left, right: sr.right, width: sr.width },
        noticeRect: { left: nr.left, right: nr.right, width: nr.width },
      };
    })()\`);`);

    expect(regions.stripRegion).toBe("drag");
    expect(regions.tabRegions.length).toBeGreaterThanOrEqual(1);
    expect(regions.tabRegions.every((r) => r === "no-drag")).toBe(true);
    expect(regions.closeInsideTab).toBe(true);
    expect(regions.newTabRegion).toBe("no-drag");
    expect(regions.noticeRegion).toBe("no-drag");
    expect(regions.dismissInsideNotice).toBe(true);

    // Window Controls Overlay reserves space at the right end of the strip.
    expect(regions.wcoVisible).toBe(true);
    expect(regions.wcoRect?.height).toBe(STRIP_HEIGHT);
    expect(regions.wcoRect?.width).toBeLessThan(regions.innerWidth);
    expect(regions.paddingRight).toBeGreaterThan(20);
    expect(regions.noticeRect.right).toBeLessThanOrEqual(
      (regions.wcoRect?.right ?? regions.innerWidth) + 1,
    );
  } finally {
    await appEval(
      `export default (host) => { host.showNotice(null); return true; };`,
    );
  }

  // Narrow-window check: 7 tabs (< 8, so not .many) plus an update notice in
  // an 800 px window must stay inside .tabs without covering + or the spacer.
  const firstPage = pages()[0]?.id ?? "";
  const [origW, origH] = await appEval<[number, number]>(
    `export default (host) => host.window.getSize();`,
  );
  for (let i = 0; i < 6; i++) {
    await inPage(firstPage, `window.amaApp.call("new-tab", {})`);
  }
  await waitFor(
    async () =>
      (await appEval<number>(
        `export default (host) => host.tabs.tabs.length;`,
      )) === 7,
    "7 tabs open for narrow-window check",
  );
  await appEval(`export default (host) => {
    host.window.setSize(800, 600);
    host.showNotice({ kind: "update", text: "Ama needs an update (bootstrap 2, server needs 3)." });
    return true;
  };`);
  try {
    await waitFor(
      async () =>
        (await appEval<number>(
          `export default (host) => host.strip.webContents.executeJavaScript("window.innerWidth");`,
        )) === 800,
      "strip resized to 800 px",
    );
    const narrow = await appEval<{
      many: boolean;
      lastTabRight: number;
      plusLeft: number;
      plusRight: number;
      spacerWidth: number;
      noticeRight: number;
      wcoRight: number;
      selectedCoversBottomBorder: boolean;
    }>(`export default (host) => host.strip.webContents.executeJavaScript(\`(() => {
      const strip = document.getElementById("strip");
      const tabs = [...document.querySelectorAll(".strip-tab")];
      const lastTab = tabs.at(-1).getBoundingClientRect();
      const sel = document.querySelector(".strip-tab.selected");
      const selRect = sel.getBoundingClientRect();
      const hitBottom = document.elementFromPoint(selRect.left + selRect.width / 2, ${STRIP_HEIGHT} - 1);
      const plus = document.getElementById("new-tab").getBoundingClientRect();
      const spacer = document.getElementById("strip-spacer").getBoundingClientRect();
      const notice = document.getElementById("notice").getBoundingClientRect();
      const wco = navigator.windowControlsOverlay.getTitlebarAreaRect();
      return {
        many: strip.classList.contains("many"),
        lastTabRight: lastTab.right,
        plusLeft: plus.left,
        plusRight: plus.right,
        spacerWidth: spacer.width,
        noticeRight: notice.right,
        wcoRight: wco.right,
        selectedCoversBottomBorder: Boolean(hitBottom && hitBottom.closest(".strip-tab.selected") === sel),
      };
    })()\`);`);

    expect(narrow.many).toBe(false);
    expect(narrow.lastTabRight).toBeLessThanOrEqual(narrow.plusLeft + 1);
    expect(narrow.spacerWidth).toBeGreaterThanOrEqual(47);
    expect(narrow.noticeRight).toBeLessThanOrEqual(narrow.wcoRight + 1);
    expect(narrow.selectedCoversBottomBorder).toBe(true);
  } finally {
    await appEval(`export default (host) => {
      host.showNotice(null);
      host.window.setSize(${origW}, ${origH});
      return true;
    };`);
    await waitFor(
      async () =>
        (await appEval<number>(
          `export default (host) => host.strip.webContents.executeJavaScript("window.innerWidth");`,
        )) === origW,
      "strip restored to original width",
    );
  }

  // Open 5 more tabs (12 total -> .strip.many) and verify a grab gap remains.
  for (let i = 0; i < 5; i++) {
    await inPage(firstPage, `window.amaApp.call("new-tab", {})`);
  }
  await waitFor(async () => {
    const count = await appEval<number>(
      `export default (host) => host.tabs.tabs.length;`,
    );
    return count === 12;
  }, "12 tabs open");

  const manyGeo = await appEval<{
    many: boolean;
    plusRight: number;
    spacerLeft: number;
    spacerRight: number;
    spacerWidth: number;
    wcoRight: number;
  }>(`export default async (host) => host.strip.webContents.executeJavaScript(\`(() => {
    const strip = document.getElementById("strip");
    const plus = document.getElementById("new-tab").getBoundingClientRect();
    const spacer = document.getElementById("strip-spacer").getBoundingClientRect();
    const wco = navigator.windowControlsOverlay.getTitlebarAreaRect();
    return {
      many: strip.classList.contains("many"),
      plusRight: plus.right,
      spacerLeft: spacer.left,
      spacerRight: spacer.right,
      spacerWidth: spacer.width,
      wcoRight: wco.right,
    };
  })()\`);`);

  expect(manyGeo.many).toBe(true);
  expect(manyGeo.spacerLeft).toBeGreaterThanOrEqual(manyGeo.plusRight - 1);
  expect(manyGeo.spacerWidth).toBeGreaterThanOrEqual(47);
  expect(manyGeo.spacerRight).toBeLessThanOrEqual(manyGeo.wcoRight + 1);

  // Clean back down to 1 tab for the remaining tests.
  await inPage(firstPage, `window.amaApp.call("close-other-tabs", {})`);
  await waitFor(async () => {
    const count = await appEval<number>(
      `export default (host) => host.tabs.tabs.length;`,
    );
    return count === 1;
  }, "back to 1 tab");
});

test("window button overlay colors and the tab views' background follow ama's light and dark themes", async () => {
  // Record setTitleBarOverlay calls while still applying them to the window,
  // and each view's setBackgroundColor, so a new tab never shows white.
  await appEval(`import { WebContentsView } from "electron";
  export default (host) => {
    const win = host.window;
    const orig = win.setTitleBarOverlay.bind(win);
    globalThis.__overlayCalls = [];
    win.setTitleBarOverlay = (opts) => {
      globalThis.__overlayCalls.push(opts);
      return orig(opts);
    };
    // The newest background color of each view.
    globalThis.__setBackground = WebContentsView.prototype.setBackgroundColor;
    globalThis.__viewColors = new Map();
    WebContentsView.prototype.setBackgroundColor = function (color) {
      globalThis.__viewColors.set(this, color);
      return globalThis.__setBackground.call(this, color);
    };
    for (const view of host.views.values()) {
      globalThis.__viewColors.set(view, null);
    }
    return true;
  };`);
  /** The newest background color of each tab view that the app has now. */
  const viewColors = () =>
    appEval<(string | null)[]>(
      `export default (host) => [...host.views.values()].map((view) => globalThis.__viewColors.get(view) ?? null);`,
    );

  try {
    const setAndSyncTheme = async (theme: "light" | "dark" | null) => {
      const tabPage = pages()[0]?.id ?? "";
      if (theme) {
        await inPage(
          tabPage,
          `(() => { document.documentElement.dataset.theme = ${JSON.stringify(theme)}; return window.amaApp.call("saved", {}); })()`,
        );
      } else {
        await inPage(
          tabPage,
          `(() => { delete document.documentElement.dataset.theme; return window.amaApp.call("saved", {}); })()`,
        );
      }

      await waitFor(
        async () => {
          const stripTheme = await appEval<string | null>(
            `export default (host) => host.strip.webContents.executeJavaScript("document.documentElement.dataset.theme ?? null");`,
          );
          return stripTheme === theme;
        },
        `strip theme synced to ${String(theme)}`,
      );
    };

    const systemTheme = await appEval<"light" | "dark">(`
      import { nativeTheme } from "electron";
      export default () => (nativeTheme.shouldUseDarkColors ? "dark" : "light");
    `);
    const first: "light" | "dark" = systemTheme === "dark" ? "light" : "dark";
    const second: "light" | "dark" = systemTheme;

    // Toggle away from the initial theme, then back, then clear dataset.theme (auto).
    await setAndSyncTheme(first);
    const afterFirst = await appEval<
      { color?: string; symbolColor?: string; height?: number }[]
    >(`export default () => globalThis.__overlayCalls;`);
    expect(afterFirst.at(-1)).toEqual(titleBarOverlayOptions(first));
    expect(new Set(await viewColors())).toEqual(
      new Set([PAGE_BACKGROUND[first]]),
    );
    // A tab that opens now starts on the page's background, not white.
    const before = (await viewColors()).length;
    await inPage(pages()[0]?.id ?? "", `window.amaApp.call("new-tab", {})`);
    await waitFor(
      async () => (await viewColors()).length === before + 1,
      "the new tab's view",
    );
    expect(new Set(await viewColors())).toEqual(
      new Set([PAGE_BACKGROUND[first]]),
    );
    await appEval(`export default (host) => {
      const id = host.tabs.selectedId;
      host.views.get(id)?.webContents.executeJavaScript('window.amaApp.call("close-tab", {})');
      return true;
    };`);
    await waitFor(
      async () => (await viewColors()).length === before,
      "the new tab closed",
    );
    expect(afterFirst.at(-1)?.color).toBe(TITLEBAR_OVERLAY_COLORS[first].color);
    expect(afterFirst.at(-1)?.symbolColor).toBe(
      TITLEBAR_OVERLAY_COLORS[first].symbolColor,
    );

    await setAndSyncTheme(second);
    const afterSecond = await appEval<
      { color?: string; symbolColor?: string; height?: number }[]
    >(`export default () => globalThis.__overlayCalls;`);
    expect(afterSecond.at(-1)).toEqual(titleBarOverlayOptions(second));
    expect(new Set(await viewColors())).toEqual(
      new Set([PAGE_BACKGROUND[second]]),
    );
    expect(afterSecond.at(-1)?.color).toBe(
      TITLEBAR_OVERLAY_COLORS[second].color,
    );
    expect(afterSecond.at(-1)?.symbolColor).toBe(
      TITLEBAR_OVERLAY_COLORS[second].symbolColor,
    );

    await setAndSyncTheme(first);
    await setAndSyncTheme(null);
    const afterAuto = await appEval<
      { color?: string; symbolColor?: string; height?: number }[]
    >(`export default () => globalThis.__overlayCalls;`);
    expect(afterAuto.at(-1)).toEqual(titleBarOverlayOptions(systemTheme));
  } finally {
    await appEval(`import { WebContentsView } from "electron";
    export default (host) => {
      delete host.window.setTitleBarOverlay;
      delete globalThis.__overlayCalls;
      WebContentsView.prototype.setBackgroundColor = globalThis.__setBackground;
      delete globalThis.__setBackground;
      delete globalThis.__viewColors;
      return true;
    };`);
  }
});

test("edge and corner dragging still resizes the frameless window on GNOME Wayland", async () => {
  if (!gnome) throw new Error("gnome not started");
  const before = await amaFrame();
  expect(before.maximizedH).toBe(false);
  expect(before.maximizedV).toBe(false);

  // Drag the right resize border outward by +80 px.
  const rightX = before.frameRect.x + before.frameRect.w + 2;
  const midY = before.frameRect.y + Math.floor(before.frameRect.h / 2);
  // Ensure the virtual pointer is inside the window's input region first.
  await gnome.movePointer(before.frameRect.x + 100, midY);
  await gnome.drag(rightX, midY, rightX + 80, midY, 5);
  await waitFor(
    async () => {
      const f = await amaFrame();
      return f.frameRect.w > before.frameRect.w + 40;
    },
    "window widened by right-edge drag",
    5_000,
  );

  const afterEdge = await amaFrame();
  expect(afterEdge.frameRect.w).toBeGreaterThan(before.frameRect.w + 40);

  // Drag the bottom-right corner outward by (+40, +40).
  const cornerX = afterEdge.frameRect.x + afterEdge.frameRect.w + 2;
  const cornerY = afterEdge.frameRect.y + afterEdge.frameRect.h + 2;
  await gnome.drag(cornerX, cornerY, cornerX + 40, cornerY + 40, 4);
  await waitFor(async () => {
    const f = await amaFrame();
    return (
      f.frameRect.w > afterEdge.frameRect.w + 20 &&
      f.frameRect.h > afterEdge.frameRect.h + 20
    );
  }, "window resized by bottom-right corner drag");
});

test("double-clicking empty strip space toggles maximize, while double-clicking a tab does not", async () => {
  if (!gnome) throw new Error("gnome not started");

  const readTargets = async () => {
    const frame = await amaFrame();
    const local = await appEval<{
      tab: { x: number; y: number };
      spacer: { x: number; y: number };
    }>(`export default (host) => host.strip.webContents.executeJavaScript(\`(() => {
      const mid = (r) => ({ x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) });
      const tab = document.querySelector(".strip-tab").getBoundingClientRect();
      const spacer = document.getElementById("strip-spacer").getBoundingClientRect();
      return { tab: mid(tab), spacer: mid(spacer) };
    })()\`);`);
    return {
      frame,
      tab: {
        x: frame.frameRect.x + local.tab.x,
        y: frame.frameRect.y + local.tab.y,
      },
      spacer: {
        x: frame.frameRect.x + local.spacer.x,
        y: frame.frameRect.y + local.spacer.y,
      },
    };
  };

  // Double-clicking a tab (no-drag) must not maximize the window.
  const t0 = await readTargets();
  expect(t0.frame.maximizedH).toBe(false);
  await gnome.doubleClick(t0.tab.x, t0.tab.y);
  await Bun.sleep(300);
  const afterTabDbl = await amaFrame();
  expect(afterTabDbl.maximizedH).toBe(false);
  expect(afterTabDbl.maximizedV).toBe(false);

  // Double-clicking empty strip space (drag) maximizes the window.
  await gnome.doubleClick(t0.spacer.x, t0.spacer.y);
  await waitFor(async () => {
    const maximized = await appEval<boolean>(
      `export default (host) => host.window.isMaximized();`,
    );
    const f = await amaFrame();
    return maximized && f.maximizedH && f.maximizedV;
  }, "window maximized by double-clicking empty strip");

  // Double-clicking empty strip space again unmaximizes the window.
  const tMax = await readTargets();
  await gnome.doubleClick(tMax.spacer.x, tMax.spacer.y);
  await waitFor(async () => {
    const maximized = await appEval<boolean>(
      `export default (host) => host.window.isMaximized();`,
    );
    const f = await amaFrame();
    return !maximized && !f.maximizedH && !f.maximizedV;
  }, "window unmaximized by second double-click on empty strip");

  // Clicking/double-clicking the empty strip drag area must leave keyboard
  // focus on the selected tab on Wayland as well.
  const tabPage = pages()[0]?.id ?? "";
  expect(
    await inPage<boolean>(
      tabPage,
      `document.visibilityState === "visible" && document.hasFocus()`,
    ),
  ).toBe(true);
});
