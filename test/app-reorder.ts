// Tab reorder checks in Ama under GNOME on Wayland (ported from the Tauri
// trial's reorder.ts): C-S-PgUp, C-S-PgDn, and C-x t m move the selected tab
// and stop at either end while preserving its document, focus, and draft;
// C-PgDn / C-PgUp and close-tab follow the new order; a configured key binding
// overrides C-S-PgDn. Strip drag is marked todo until drag lands on `app`.
//
// Run with `just app ./test/app-reorder.ts`.
// Needs: Linux with GNOME headless session (test/gnome-session.ts), builds the
// app with `bun build` and runs electron_45 (or $AMA_APP when set).

import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { TabInfo } from "../src/shared/app.ts";
import type { AgentsJson } from "../src/view/view.ts";
import { startTestDashboard } from "./browser.ts";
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

const AGENTS = ["a1", "a2", "a3"];
const BOX = `(document.querySelector(".window.active #dock textarea") ?? document.querySelector("#dock textarea"))`;
const conversation = (agent: string) => `/agents/local/${agent}`;

let session: FakeSession;
let dashboard: Awaited<ReturnType<typeof startTestDashboard>> | undefined;
let gnome: Gnome | undefined;
let client = 0;
let appId = "";

beforeAll(async () => {
  session = fakeSession("app-reorder");
  session.start();
  await session.workspace("w", "desktop");
  for (const id of AGENTS) await session.agent(id, "w");
  await Bun.write(join(session.dir, "config.yaml"), "emacs-selection: true\n");
  dashboard = await startTestDashboard(session, 0);
  await waitFor(async () => {
    const view = (await (
      await fetch(new URL("api/agents", dashboard?.url))
    ).json()) as AgentsJson;
    return view.groups.flatMap((g) => g.agents).length === AGENTS.length;
  }, "three fake agents");
  await fetch(new URL("/", dashboard.url));

  const [appCmd, fakeAma, startedGnome] = await Promise.all([
    buildApp(session.dir),
    writeFakeAma(session.dir, dashboard.url.origin),
    startGnome(join(session.dir, "gnome")),
  ]);
  gnome = startedGnome;
  const userDataDir = join(session.dir, "user-data");
  mkdirSync(userDataDir, { recursive: true });
  // Launch with a1 and open a2, a3 via new-tab to avoid the multi-URL CLI
  // launch focus bug in src/app/logic.ts (tracked in test/app-native.ts).
  client = await gnome.spawn(
    [
      ...appCmd,
      "--ozone-platform=wayland",
      "--password-store=basic",
      `--user-data-dir=${userDataDir}`,
      "--no-sandbox",
      "--disable-gpu",
      new URL(conversation("a1"), dashboard.url).href,
    ],
    { AMA_BIN: fakeAma },
  );

  await waitFor(() => {
    const app = dashboard?.pages.list().open.find((p) => p.page === "app");
    if (app) appId = app.id;
    return Boolean(appId) && framePages().length === 1;
  }, "app and first tab connected");

  const a1Page = framePages()[0]?.id ?? "";
  await waitFor(
    async () =>
      (await inPage<boolean>(
        a1Page,
        `Boolean(window.amaApp) && document.readyState === "complete"`,
      )) === true,
    "a1 bridge ready",
  );
  // Open a2 after a1, then a3 after a2 -> strip order [a1, a2, a3], a3 selected.
  for (const id of ["a2", "a3"]) {
    await inPage(
      a1Page,
      `window.amaApp.call("new-tab", { address: ${JSON.stringify(conversation(id))} })`,
    );
    await waitFor(
      () => framePages().some((p) => p.path === conversation(id)),
      `${id} tab opened`,
    );
  }
  // Select a1 (at index 0) via C-PgDn wrapping from a3.
  await waitFor(
    async () => (await shownPage()).path === conversation("a3"),
    "a3 shown before switching to a1",
  );
  await gnome.press("C-PgDn");
  await untilSelected(0, "a1");
}, 180_000);

afterAll(
  () =>
    cleanUp(
      async () => {
        if (client) await gnome?.kill(client);
        await waitFor(
          () => framePages().length === 0,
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

const framePages = () =>
  (dashboard?.pages.list().open ?? []).filter((p) => p.page === "frame");

const pageIds = () =>
  framePages()
    .map((p) => p.id)
    .sort();

const pageOf = (agent: string) =>
  (
    framePages().find((p) => p.path === conversation(agent)) as {
      id: string;
    }
  ).id;

async function inPage<T>(page: string, expression: string): Promise<T> {
  if (!dashboard) throw new Error("dashboard not started");
  const answer = await dashboard.pages.evaluate(
    page,
    `export default async () => (${expression});`,
  );
  if (!answer.ok) throw new Error(`in page ${page}: ${answer.error}`);
  return answer.result as T;
}

async function stripTabs(): Promise<{ title: string; selected: boolean }[]> {
  if (!dashboard) throw new Error("dashboard not started");
  const answer = await dashboard.pages.evaluate(
    appId,
    `export default async (host) =>
      host.strip.webContents.executeJavaScript(\`
        [...document.querySelectorAll(".strip-tab")].map((el) => ({
          title: el.querySelector(".strip-title")?.textContent ?? "",
          selected: el.classList.contains("selected"),
        }))
      \`);`,
    "app",
  );
  if (!answer.ok) throw new Error(`strip eval: ${answer.error}`);
  return answer.result as { title: string; selected: boolean }[];
}

async function shownPage() {
  const pages = await Promise.all(
    framePages().map(async (p) => ({
      id: p.id,
      ...(await inPage<{ path: string; visible: boolean; focus: boolean }>(
        p.id,
        `{ path: location.pathname, visible: document.visibilityState === "visible", focus: document.hasFocus() }`,
      )),
    })),
  );
  const shown = pages.filter((p) => p.visible);
  if (shown.length !== 1) {
    throw new Error(`not one shown page: ${JSON.stringify(pages)}`);
  }
  return shown[0] as (typeof pages)[number];
}

async function selectedIndex(): Promise<number> {
  const tabs = await inPage<TabInfo[]>(
    framePages()[0]?.id ?? "",
    `window.amaApp.call("tabs", {})`,
  );
  return tabs.findIndex((t) => t.selected);
}

const boxValue = (agent: string) =>
  inPage<string>(pageOf(agent), `${BOX}.value`);
const boxFocused = (agent: string) =>
  inPage<boolean>(
    pageOf(agent),
    `document.hasFocus() && document.activeElement === ${BOX}`,
  );

const selected = async () => {
  const [at, page, strip] = await Promise.all([
    selectedIndex(),
    shownPage(),
    stripTabs(),
  ]);
  const stripIdx = strip.findIndex((t) => t.selected);
  return `${at}/${stripIdx} ${page.path} ${page.focus ? "focus" : "-"}`;
};

const untilSelected = (at: number, agent: string) =>
  untilIs(
    `${agent} selected at ${at}`,
    selected,
    `${at}/${at} ${conversation(agent)} focus`,
  );

async function walk(key: "C-PgDn" | "C-PgUp"): Promise<string[]> {
  if (!gnome) throw new Error("gnome not started");
  const order: string[] = [];
  const count = framePages().length;
  let at = await selectedIndex();
  for (let n = 0; n < count; n++) {
    order[at] = (await shownPage()).path.split("/").pop() ?? "";
    const next = (at + (key === "C-PgDn" ? 1 : -1) + count) % count;
    await gnome.press(key);
    await waitFor(
      async () => (await selectedIndex()) === next,
      `place ${next} after ${key}`,
    );
    at = next;
  }
  return order;
}

test("three tabs load, and C-PgDn / C-PgUp walk them in strip order", async () => {
  await untilSelected(0, "a1");
  await waitFor(() => boxFocused("a1"), "focus in a1's box");
  expect(await walk("C-PgDn")).toEqual(["a1", "a2", "a3"]);
  expect(await walk("C-PgUp")).toEqual(["a1", "a2", "a3"]);
  await untilSelected(0, "a1");
});

test("a configured key wins: with C-S-PgDn rebound to palette, the tab stays", async () => {
  if (!gnome) throw new Error("gnome not started");
  const bound = () =>
    inPage<string[] | null>(
      pageOf("a1"),
      `JSON.parse(localStorage.getItem("herdr-dashboard-view") ?? "{}").keys?.conversation?.palette ?? null`,
    );
  const palette = () =>
    inPage<boolean>(
      pageOf("a1"),
      `document.getElementById("palette")?.open ?? false`,
    );
  const configFile = join(session.dir, "config.yaml");
  await Bun.write(
    configFile,
    "emacs-selection: true\nkeys:\n  general:\n    move-tab-right: []\n    palette: [M-x, C-S-PgDn]\n",
  );
  await untilIs("the binding in the page", bound, ["M-x", "C-S-PgDn"]);
  await gnome.press("C-S-PgDn");
  await waitFor(palette, "the palette");
  await gnome.press("C-g");
  await waitFor(async () => !(await palette()), "no palette");
  await untilSelected(0, "a1");
  await Bun.write(configFile, "emacs-selection: true\n");
  await untilIs("no binding in the page", bound, null);
});

test("C-S-PgUp, C-S-PgDn, and C-x t m move the selected tab and stop at the ends; page, focus, and draft stay", async () => {
  if (!gnome) throw new Error("gnome not started");
  await waitFor(() => boxFocused("a1"), "focus in a1's box");
  await gnome.type("keep me", 60);
  await untilIs("the draft", () => boxValue("a1"), "keep me");
  const ids = pageIds();

  // At the left end, nothing moves.
  await gnome.press("C-S-PgUp");
  await Bun.sleep(400);
  await untilSelected(0, "a1");

  // Move right with C-S-PgDn, then C-x t m, then C-S-PgDn again at the right end.
  for (const [key, at] of [
    ["C-S-PgDn", 1],
    ["C-x t m", 2],
    ["C-S-PgDn", 2],
  ] as const) {
    await gnome.press(key);
    if (at === 2) await Bun.sleep(400);
    await untilSelected(at, "a1");
    expect(await boxFocused("a1")).toBe(true);
  }
  expect(pageIds()).toEqual(ids);
  expect(await boxValue("a1")).toBe("keep me");

  // Switching follows the new order [a2, a3, a1], wrapping at both ends.
  expect(await walk("C-PgDn")).toEqual(["a2", "a3", "a1"]);
  expect(await walk("C-PgUp")).toEqual(["a2", "a3", "a1"]);

  // Move left once to [a2, a1, a3] and keep typing in the same box.
  await gnome.press("C-S-PgUp");
  await untilSelected(1, "a1");
  await gnome.type("!", 60);
  await untilIs("the draft typed on", () => boxValue("a1"), "keep me!");
  expect(pageIds()).toEqual(ids);

  // Strip DOM shows titles in the moved order.
  const titles = (await stripTabs()).map((t) => t.title);
  expect(titles).toEqual(["a2 · desktop", "a1 · desktop", "a3 · desktop"]);
});

test("closing the moved tab selects its neighbor in the new order", async () => {
  if (!gnome) throw new Error("gnome not started");
  // Order is [a2, a1, a3]: closing a1 selects a3 (at index 1), not a2.
  await gnome.press("C-x h");
  await gnome.press("Backspace");
  await untilIs("an empty box", () => boxValue("a1"), "");
  await gnome.press("ESC C-x t 0");
  await waitFor(
    () => !framePages().some((p) => p.path === conversation("a1")),
    "a1's tab closed",
  );
  await untilSelected(1, "a3");
});

test.todo("dragging tabs in the strip reorders them (waiting for strip drag on app)", () => {});
