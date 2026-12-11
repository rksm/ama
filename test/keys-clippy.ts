// Browser check of Clippy's box and pill (src/page/clippy.ts, CLIPPY.org)
// in headless Chrome: the start with C-c c, the minimize to the pill, the
// drags of the pill and the box, the resize, a reload, the way back to the
// layout, the close, and the promote. `just keys` runs it with the other key
// checks. It runs a session of fake agents of its own
// (test/fake-session.ts), and its dashboard starts a fake Clippy.

import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { join } from "node:path";
import type { AgentsJson } from "../src/view/view.ts";
import {
  cdp,
  js,
  load,
  press,
  startChrome,
  startTestDashboard,
  stopChrome,
  type,
} from "./browser.ts";
import {
  CHECK_MS,
  fakeConfigProfile,
  fakeSession,
  waitFor,
} from "./fake-session.ts";

const session = fakeSession("keys");
setDefaultTimeout(CHECK_MS);

let dashboard: Awaited<ReturnType<typeof startTestDashboard>> | undefined;
let base = "";

beforeAll(async () => {
  await session.start();
  const workspace = await session.workspace("work", "work", "/tmp");
  await session.agent("worker", workspace);
  await Bun.write(
    join(session.dir, "config.yaml"),
    `clippy-profile: fake\nprofiles:\n  fake: ${fakeConfigProfile()}\n`,
  );
  dashboard = await startTestDashboard(session);
  base = dashboard.url.href;
  await startChrome(join(session.dir, "chrome"), dashboard.url.origin);
  await cdp("Emulation.setDeviceMetricsOverride", {
    width: 1600,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false,
  });
}, 60_000);

afterAll(async () => {
  await stopChrome();
  await dashboard?.stop();
  await session.stop();
}, 30_000);

/** Whether the element shows. */
const shows = (selector: string) =>
  js<boolean>(
    `document.querySelector(${JSON.stringify(selector)})?.checkVisibility() === true`,
  );
const boxOpen = () => shows(".clippy-box");
const pillShown = () => shows(".clippy-pill");
/** The window that takes the keys. */
const activeWindow = () =>
  js<string | undefined>(
    `document.querySelector(".window.active")?.dataset.window`,
  );
const rect = (selector: string) =>
  js<{
    x: number;
    y: number;
    width: number;
    height: number;
    right: number;
    bottom: number;
  }>(
    `(() => { const { x, y, width, height, right, bottom } = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return { x, y, width, height, right, bottom }; })()`,
  );
/** The IDs of the agents that the view lists. */
const listed = async () => {
  const view = (await (
    await fetch(new URL("api/agents", base))
  ).json()) as AgentsJson;
  return view.groups.flatMap((g) => g.agents).map((a) => a.agentId);
};
const clippyId = () => dashboard?.store.clippy()?.agent;

/** Presses the left button at one point and lets it go at another, in steps. */
async function drag(x: number, y: number, toX: number, toY: number) {
  const mouse = (type: string, at: [number, number], buttons: number) =>
    cdp("Input.dispatchMouseEvent", {
      type,
      x: at[0],
      y: at[1],
      button: "left",
      buttons,
      clickCount: 1,
    });
  await mouse("mousePressed", [x, y], 1);
  for (let i = 1; i <= 5; i++)
    await mouse(
      "mouseMoved",
      [x + ((toX - x) * i) / 5, y + ((toY - y) * i) / 5],
      1,
    );
  await mouse("mouseReleased", [toX, toY], 0);
}
/** The middle of the element. */
const middle = async (selector: string) => {
  const { x, y, width, height } = await rect(selector);
  return [x + width / 2, y + height / 2] as const;
};

test("Clippy does not run at first, and C-c c starts it in the open box, which has the keys", async () => {
  await load(base);
  await waitFor(() => shows("#rows tr"), "the overview");
  expect([await boxOpen(), await pillShown()]).toEqual([false, false]);
  await press("C-c c");
  await waitFor(
    async () =>
      (await boxOpen()) &&
      (await activeWindow()) === "clippy" &&
      (await js<boolean>(
        `!!document.activeElement?.closest(".clippy-box .agent-panel")`,
      )),
    "the open box with the focus in its prompt box",
  );
  const id = clippyId();
  expect(id).toBeDefined();
  expect(await listed()).not.toContain(id);
  // The bar is the conversation's mode line, with the model, minimize, and close.
  expect(await shows(".clippy-box #model")).toBe(true);
  expect(await shows(".clippy-box #back")).toBe(false);
  expect(
    await js<string[]>(
      `[...document.querySelectorAll(".clippy-box .box-only")].map((b) => b.dataset.command)`,
    ),
  ).toEqual(["clippy", "clippy-close"]);
});

test("a prompt from the box goes with the tab's view before it, and a command without", async () => {
  const id = clippyId() ?? "";
  await type("hello");
  await press("RET");
  await waitFor(
    async () => (await session.log(id)).includes("hello"),
    "the prompt at Clippy's runner",
  );
  // The fake harness logs each line of a prompt after a time and "fake: ".
  const log = (await session.log(id)).replace(/^\S+ fake: /gm, "");
  const view = JSON.parse(
    /<ama-view>\n(.*)\n<\/ama-view>\n\nhello/.exec(log)?.[1] ?? "null",
  );
  expect(view).toMatchObject({
    layout: { window: "1" },
    active: "1",
    windows: { "1": { page: "overview" } },
  });
  expect(typeof view.tab).toBe("string");
  await type("/compact");
  await press("RET");
  await waitFor(
    async () => (await session.log(id)).includes("/compact"),
    "the command at Clippy's runner",
  );
  expect(await session.log(id)).not.toContain("</ama-view>\n\n/compact");
});

test("C-c c in the box minimizes it to the pill, a drag moves the pill, and a click opens the box", async () => {
  await press("C-c c");
  await waitFor(
    async () =>
      !(await boxOpen()) &&
      (await pillShown()) &&
      (await activeWindow()) === "1",
    "the pill, with the keys in the layout",
  );
  const before = await rect(".clippy-pill");
  const [x, y] = await middle(".clippy-pill");
  await drag(x, y, x - 300, y - 200);
  // The pill keeps its place from the window's bottom right corner, and
  // its words can change its width meanwhile.
  const after = await rect(".clippy-pill");
  expect([after.right - before.right, after.bottom - before.bottom]).toEqual([
    -300, -200,
  ]);
  expect(await pillShown()).toBe(true);
  const [cx, cy] = await middle(".clippy-pill");
  await drag(cx, cy, cx, cy);
  await waitFor(boxOpen, "the box after a click on the pill");
  // The click opened the box and selected nothing under the pill.
  expect(await js(`document.querySelector("#rows .selected")`)).toBeNull();
});

test("a drag of the bar moves the box, a drag of its left edge widens it, and both last over a reload", async () => {
  const before = await rect(".clippy-box");
  const [sx, sy] = await middle(".clippy-box .page-head .spacer");
  await drag(sx, sy, sx - 200, sy - 100);
  const moved = await rect(".clippy-box");
  expect([moved.x - before.x, moved.y - before.y]).toEqual([-200, -100]);
  const [ex, ey] = await middle(".clippy-box .box-edge.left");
  await drag(ex, ey, ex - 100, ey);
  const wide = await rect(".clippy-box");
  expect([wide.width - moved.width, wide.x - moved.x]).toEqual([100, -100]);
  await js("window.beforeReload = true");
  await cdp("Page.reload");
  await waitFor(
    async () => !(await js("window.beforeReload")) && (await boxOpen()),
    "the box after the reload",
  );
  expect(await rect(".clippy-box")).toEqual(wide);
});

test("from the box, C-x o goes back to the layout's window, and the address bar keeps its buffer", async () => {
  await press("C-c c");
  await waitFor(
    async () => (await activeWindow()) === "clippy",
    "the keys in the box",
  );
  expect(await js<string>(`location.pathname`)).toBe("/");
  await press("C-x o");
  await waitFor(
    async () => (await activeWindow()) === "1",
    "the keys in the layout",
  );
  expect(await boxOpen()).toBe(true);
});

test("ESC in the box minimizes it, and the keys and the focus go to the layout's window", async () => {
  await press("C-c c");
  await waitFor(
    async () =>
      (await activeWindow()) === "clippy" &&
      (await js<boolean>(
        `!!document.activeElement?.closest(".clippy-box .agent-panel")`,
      )),
    "the focus in the box's prompt box",
  );
  await press("ESC");
  await waitFor(
    async () =>
      (await pillShown()) &&
      !(await boxOpen()) &&
      (await activeWindow()) === "1",
    "the pill, with the keys in the layout",
  );
  expect(
    await js<boolean>(`!document.activeElement?.closest(".clippy-box")`),
  ).toBe(true);
  await press("C-c c");
  await waitFor(boxOpen, "the box again");
});

test("C-x k in the box closes Clippy, and its box and pill go", async () => {
  const id = clippyId() ?? "";
  await waitFor(
    async () => (await activeWindow()) === "clippy",
    "the keys in the box",
  );
  await press("C-x k");
  await waitFor(() => shows("#close-dialog"), "the Close dialog");
  await press("y");
  await waitFor(() => !dashboard?.store.agent("local", id), "Clippy closed");
  await waitFor(async () => !(await boxOpen()), "the box gone");
  await waitFor(async () => !(await pillShown()), "the pill gone");
});

test("clippy-promote makes Clippy an ordinary agent, which the layout's window shows", async () => {
  await press("C-c c");
  await waitFor(boxOpen, "a new Clippy in its box");
  const id = clippyId() ?? "";
  await press("M-x");
  await type("Promote Clippy");
  await press("RET");
  await type("helper");
  await press("RET");
  await waitFor(
    async () =>
      dashboard?.store.clippy() === null &&
      (await js<string>(`location.pathname`)) === `/agents/local/${id}`,
    "the promoted agent in the layout",
  );
  expect(await boxOpen()).toBe(false);
  expect(await pillShown()).toBe(false);
  expect(await listed()).toContain(id);
  await waitFor(
    () => dashboard?.store.agent("local", id)?.record.name === "helper",
    "the promoted agent's name",
  );
});
