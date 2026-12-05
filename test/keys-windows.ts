// Browser check of the frame's windows (src/page/frame.ts, BRIEF.org,
// "Frame and buffers") in headless Chrome: the splits, the closes, the balance, a divider's
// drag, the active window, the layout after a reload, and two windows on one
// buffer side by side. `just keys` runs it with the other key checks. It
// runs a session of fake agents of its own (test/fake-session.ts); one of
// them has a Claude transcript that the check writes.

import {
  afterAll,
  beforeAll,
  beforeEach,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { AgentsJson } from "../src/view/view.ts";
import {
  cdp,
  js,
  load,
  openStreams,
  press,
  rootIn,
  splitWindow,
  startChrome,
  startTestDashboard,
  stopChrome,
  TRACK,
  text,
  type,
  until,
} from "./browser.ts";
import { CHECK_MS, fakeSession, waitFor } from "./fake-session.ts";

const session = fakeSession("keys");
/** The config folder of the conversation's Claude. */
const CLAUDE_DIR = join(session.dir, "claude");
const TRANSCRIPT_DIR = join(CLAUDE_DIR, "projects", `-tmp-${session.name}`);
const sessionId = crypto.randomUUID();
const TRANSCRIPT_FILE = join(TRANSCRIPT_DIR, `${sessionId}.jsonl`);

setDefaultTimeout(CHECK_MS);

const line = (record: object) =>
  `${JSON.stringify({ timestamp: new Date().toISOString(), ...record })}\n`;
const user = (content: string) =>
  line({ type: "user", message: { role: "user", content } });
const reply = (text: string) =>
  line({
    type: "assistant",
    message: {
      role: "assistant",
      content: [{ type: "text", text }],
      stop_reason: "end_turn",
    },
  });
/** Prompts and replies, with a reply taller than a window, so a window scrolls. */
const TRANSCRIPT = [
  user("First prompt."),
  reply(Array.from({ length: 120 }, (_, i) => `Line ${i + 1}.`).join("\n\n")),
  user("Second prompt."),
  reply("Second reply."),
  user("Third prompt."),
  reply("Third reply."),
].join("");

const WIDTH = 1600;
const HEIGHT = 900;

let dashboard: Awaited<ReturnType<typeof startTestDashboard>> | undefined;
let base = "";
/** The conversation's address. */
let conversation = "";
/** The addresses of the conversations of the agents without a transcript. */
const plain: string[] = [];

beforeAll(async () => {
  await session.start();
  mkdirSync(TRANSCRIPT_DIR, { recursive: true });
  await Bun.write(TRANSCRIPT_FILE, TRANSCRIPT);
  const workspace = await session.workspace("win", "win", "/tmp");
  for (const name of ["one", "two", "three"])
    plain.push(
      `/agents/local/${encodeURIComponent(await session.agent(name, workspace))}`,
    );
  const chat = await session.agent("chat", workspace, {
    folder: "/tmp",
    continue: sessionId,
    transcript: { agent: "claude", configDir: CLAUDE_DIR },
  });
  dashboard = await startTestDashboard(session);
  base = dashboard.url.href;
  conversation = `/agents/local/${encodeURIComponent(chat)}`;
  await waitFor(async () => {
    const res = await fetch(new URL("api/agents", base));
    const view = (await res.json()) as AgentsJson;
    const agent = view.groups
      .flatMap((g) => g.agents)
      .find((a) => a.agentId === chat);
    return agent?.session?.agent === "claude";
  }, "the session");
  await startChrome(join(session.dir, "chrome"), dashboard.url.origin);
  await cdp("Emulation.setDeviceMetricsOverride", {
    width: WIDTH,
    height: HEIGHT,
    deviceScaleFactor: 1,
    mobile: false,
  });
}, 60_000);

afterAll(async () => {
  await stopChrome();
  await dashboard?.stop();
  await session.stop();
}, 30_000);

// ---------------------------------------------------------------------------
// Reading the windows

/** A window's element, as a JS expression. */
const win = (id: string) =>
  `document.querySelector('.window[data-window="${id}"]')`;

interface Shown {
  id: string;
  left: number;
  top: number;
  width: number;
  height: number;
  active: boolean;
  /** The buffer's page: overview, conversation, or recently-closed. */
  page: string;
}

/** The windows in the order of their elements, with their boxes rounded to pixels. */
const shown = () =>
  js<Shown[]>(`[...document.querySelectorAll(".windows > .window")].map((w) => {
    const { left, top, width, height } = w.getBoundingClientRect();
    const root = w.querySelector(":scope > .buffer");
    return {
      id: w.dataset.window,
      left: Math.round(left), top: Math.round(top),
      width: Math.round(width), height: Math.round(height),
      active: w.classList.contains("active"),
      page: ["overview", "conversation", "recently-closed"].find((c) => root?.classList.contains(c)) ?? "",
    };
  })`);
const activeWindow = () =>
  js<string>(`document.querySelector(".window.active").dataset.window`);
/** The data-keys of the selected items in a window. */
const selectedIn = (id: string) =>
  js<string[]>(
    `[...${win(id)}.querySelectorAll(".selected")].map((el) => el.dataset.key)`,
  );
/**
 * Clicks a row of the overview, which shows in the viewport, as a mouse
 * does: 8 px inside its left edge, where it has no link.
 */
async function clickRow(expression: string): Promise<void> {
  const { x, y } = await js<{ x: number; y: number }>(`(() => {
    const { left, top, height } = (${expression}).getBoundingClientRect();
    return { x: left + 8, y: top + height / 2 };
  })()`);
  const at = { x, y, button: "left", clickCount: 1 };
  await cdp("Input.dispatchMouseEvent", { ...at, type: "mousePressed" });
  await cdp("Input.dispatchMouseEvent", { ...at, type: "mouseReleased" });
}
/** Waits until the page rendered twice, so that it followed any growth. */
const nextFrames = () =>
  js(
    "new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))",
  );
/** The overview's rows in a window, once they show. */
const rowsIn = (id: string) =>
  until(`${win(id)}?.querySelectorAll("#rows tr[data-key]").length >= 3`);
/** The conversation's blocks in a window, once they show. */
const blocksIn = (id: string) =>
  until(`${win(id)}?.querySelectorAll("#entries > [data-key]").length >= 6`);

beforeEach(async () => {
  await load(base);
  await rowsIn("1");
});

// ---------------------------------------------------------------------------
// The window commands

test("C-x 3 splits side by side and C-x 2 one above the other, and the old window stays active", async () => {
  expect(await shown()).toEqual([
    {
      id: "1",
      left: 0,
      top: 0,
      width: WIDTH,
      height: HEIGHT,
      active: true,
      page: "overview",
    },
  ]);
  await press("C-x 3");
  await rowsIn("2");
  expect(await shown()).toEqual([
    {
      id: "1",
      left: 0,
      top: 0,
      width: 800,
      height: HEIGHT,
      active: true,
      page: "overview",
    },
    {
      id: "2",
      left: 800,
      top: 0,
      width: 800,
      height: HEIGHT,
      active: false,
      page: "overview",
    },
  ]);
  await press("C-x 2");
  await rowsIn("3");
  expect((await shown()).find((w) => w.id === "1")).toMatchObject({
    top: 0,
    width: 800,
    height: 450,
    active: true,
  });
  expect((await shown()).find((w) => w.id === "3")).toMatchObject({
    left: 0,
    top: 450,
    width: 800,
    height: 450,
    active: false,
  });
  expect(
    await js<number>(`document.querySelectorAll(".window-divider").length`),
  ).toBe(2);
  // Each window lays its buffer out by its own width (style.css, .window).
  expect(
    await js<string>(
      `getComputedStyle(${win("2")}).containerType + " " + getComputedStyle(${win("2")}).contain`,
    ),
  ).toBe("size layout");
  expect(await js<string>("location.pathname")).toBe("/");
});

test("C-x + balances, C-x 0 closes the active window and refuses the last, and C-x 1 keeps only the active one", async () => {
  // Two splits side by side give 1, 3, and 2 the shares 1/4, 1/4, and 1/2.
  await press("C-x 3");
  await press("C-x 3");
  await rowsIn("3");
  const widths = async () =>
    Object.fromEntries((await shown()).map((w) => [w.id, w.width]));
  expect(await widths()).toEqual({ "1": 400, "2": 800, "3": 400 });
  await press("C-x +");
  expect(await widths()).toEqual({ "1": 533, "2": 533, "3": 533 });

  // Window 1 goes, and the window after it, the first left, takes the keys.
  await press("C-x 0");
  expect(await widths()).toEqual({ "2": 800, "3": 800 });
  expect(await activeWindow()).toBe("3");

  await press("C-x 1");
  expect(await shown()).toMatchObject([
    { id: "3", left: 0, width: WIDTH, height: HEIGHT, active: true },
  ]);
  expect(
    await js<number>(`document.querySelectorAll(".window-divider").length`),
  ).toBe(0);
  await press("C-x 0");
  expect(await text("#echo")).toBe("This is the only window");
  expect((await shown()).length).toBe(1);
});

test("C-c ← goes back through the window configurations, C-c → right after goes back to where it started, and a reload keeps them", async () => {
  const ids = async () => (await shown()).map((w) => w.id).sort();
  await press("C-x 3");
  await rowsIn("2");
  await press("C-x 2");
  await rowsIn("3");
  expect(await ids()).toEqual(["1", "2", "3"]);
  await press("C-c <left>");
  expect(await ids()).toEqual(["1", "2"]);
  expect(await text("#echo")).toBe("Winner undo (1 / 2)");
  await press("C-c <left>");
  expect(await ids()).toEqual(["1"]);
  await press("C-c <left>");
  expect(await text("#echo")).toBe(
    "No further window configuration undo information",
  );
  await press("C-c <right>");
  await rowsIn("3");
  expect(await ids()).toEqual(["1", "2", "3"]);
  expect(await text("#echo")).toBe("Winner undid undo");
  await press("C-c <right>");
  expect(await text("#echo")).toBe("Previous command was not a winner-undo");

  // Another buffer in a window is another configuration, and the tab keeps
  // its configurations over a reload.
  await press("C-x 1");
  await clickRow(
    `[...${win("1")}.querySelectorAll("#rows tr[data-key]")].find((tr) => tr.textContent.includes("chat"))`,
  );
  await press("RET");
  await blocksIn("1");
  await cdp("Page.reload");
  await until(`location.pathname === ${JSON.stringify(conversation)}`);
  await blocksIn("1");
  await press("C-c <left>");
  await rowsIn("1");
  expect(await shown()).toMatchObject([{ id: "1", page: "overview" }]);
  await press("C-c <left>");
  await rowsIn("3");
  expect(await ids()).toEqual(["1", "2", "3"]);
});

test("a drag of a divider resizes the windows on either side, down to their minimum", async () => {
  await press("C-x 3");
  await rowsIn("2");
  const drag = async (from: number, to: number) => {
    const at = { y: HEIGHT / 2, button: "left" as const, clickCount: 1 };
    await cdp("Input.dispatchMouseEvent", {
      ...at,
      x: from,
      type: "mousePressed",
    });
    await cdp("Input.dispatchMouseEvent", {
      ...at,
      x: to,
      buttons: 1,
      type: "mouseMoved",
    });
    await cdp("Input.dispatchMouseEvent", {
      ...at,
      x: to,
      type: "mouseReleased",
    });
  };
  await drag(800, 1000);
  expect((await shown()).map((w) => w.width)).toEqual([1000, 600]);
  await drag(1000, 1590);
  expect((await shown()).map((w) => w.width)).toEqual([1480, 120]);
  // The drag took the pointer, so the window under it stays as it was.
  expect(await activeWindow()).toBe("1");
});

test("a drag ends when the layout changes under it", async () => {
  await press("C-x 3");
  await rowsIn("2");
  const at = { y: HEIGHT / 2, button: "left" as const, clickCount: 1 };
  await cdp("Input.dispatchMouseEvent", {
    ...at,
    x: 800,
    type: "mousePressed",
  });
  await cdp("Input.dispatchMouseEvent", {
    ...at,
    x: 900,
    buttons: 1,
    type: "mouseMoved",
  });
  await press("C-x 0");
  expect((await shown()).length).toBe(1);
  await cdp("Input.dispatchMouseEvent", {
    ...at,
    x: 1000,
    buttons: 1,
    type: "mouseMoved",
  });
  await cdp("Input.dispatchMouseEvent", {
    ...at,
    x: 1000,
    type: "mouseReleased",
  });
  expect((await shown()).length).toBe(1);
});

test("a drag goes on while an agent that no window's list holds closes", async () => {
  const spare = await session.agent("spare", "win");
  await press("C-x 3");
  await rowsIn("2");
  await until(
    `[...${win("1")}.querySelectorAll("#rows tr[data-key]")].some((tr) => tr.textContent.includes("spare"))`,
  );
  const at = { y: HEIGHT / 2, button: "left" as const, clickCount: 1 };
  await cdp("Input.dispatchMouseEvent", {
    ...at,
    x: 800,
    type: "mousePressed",
  });
  await cdp("Input.dispatchMouseEvent", {
    ...at,
    x: 900,
    buttons: 1,
    type: "mouseMoved",
  });
  await session.ama(["agent", "close", spare]);
  await until(
    `![...${win("1")}.querySelectorAll("#rows tr[data-key]")].some((tr) => tr.textContent.includes("spare"))`,
  );
  await cdp("Input.dispatchMouseEvent", {
    ...at,
    x: 1000,
    buttons: 1,
    type: "mouseMoved",
  });
  await cdp("Input.dispatchMouseEvent", {
    ...at,
    x: 1000,
    type: "mouseReleased",
  });
  expect((await shown()).map((w) => w.width)).toEqual([1000, 600]);
});

test("a click into a window makes it active: the keys and the address go to its buffer, and each keeps its own selection", async () => {
  await press("C-x 3");
  await rowsIn("2");
  await press("n");
  const first = await selectedIn("1");
  expect(first.length).toBe(1);
  expect(await selectedIn("2")).toEqual([]);

  // An agent's row: a click on a group's header folds it.
  await clickRow(
    `${win("2")}.querySelector("#rows tr[data-key]:not([data-header])")`,
  );
  expect(await activeWindow()).toBe("2");
  const clicked = await selectedIn("2");
  expect(clicked.length).toBe(1);
  await press("n");
  expect(await selectedIn("2")).not.toEqual(clicked);
  expect(await selectedIn("1")).toEqual(first);

  // RET opens the row's conversation in the active window only.
  await clickRow(
    `[...${win("2")}.querySelectorAll("#rows tr[data-key]")].find((tr) => tr.textContent.includes("chat"))`,
  );
  await press("RET");
  await blocksIn("2");
  expect((await shown()).map((w) => w.page)).toEqual([
    "overview",
    "conversation",
  ]);
  expect(await js<string>("location.pathname")).toBe(conversation);

  // Back to window 1: the address and the title follow it.
  // Below the rows, where nothing else takes the click.
  const at = { x: 400, y: HEIGHT - 20, button: "left", clickCount: 1 };
  await cdp("Input.dispatchMouseEvent", { ...at, type: "mousePressed" });
  await cdp("Input.dispatchMouseEvent", { ...at, type: "mouseReleased" });
  expect(await activeWindow()).toBe("1");
  expect(await js<string>("location.pathname")).toBe("/");
});

test("a reload brings back the layout, each window's buffer, and the active window", async () => {
  await press("C-x 2");
  await rowsIn("2");
  await clickRow(
    `[...${win("2")}.querySelectorAll("#rows tr[data-key]")].find((tr) => tr.textContent.includes("chat"))`,
  );
  await press("RET");
  await blocksIn("2");
  await cdp("Page.reload");
  await until(`location.pathname === ${JSON.stringify(conversation)}`);
  await rowsIn("1");
  await blocksIn("2");
  expect(await shown()).toMatchObject([
    { id: "1", top: 0, height: 450, active: false, page: "overview" },
    { id: "2", top: 450, height: 450, active: true, page: "conversation" },
  ]);
  // Only the active window's conversation takes the focus at its load.
  await until(
    `${win("2")}.contains(document.activeElement) && document.activeElement.matches("#dock textarea")`,
  );
});

test("two windows on one conversation share its stream, keep their own selection and scroll, bind their own references, and leave nothing behind when a window closes", async () => {
  await cdp("Page.enable");
  const { identifier } = await cdp<{ identifier: string }>(
    "Page.addScriptToEvaluateOnNewDocument",
    { source: TRACK },
  );
  try {
    await load(new URL(conversation, base).href);
    await blocksIn("1");
  } finally {
    await cdp("Page.removeScriptToEvaluateOnNewDocument", { identifier });
    await cdp("Page.disable");
  }
  const box = `${win("1")}.querySelector("#dock textarea")`;
  await until(`document.activeElement === ${box}`);
  await waitFor(async () => (await openStreams()) === 2, "two streams");
  const listeners = await js<number>("window.listeners()");

  // C-x 3 in the prompt box: the new window does not take the focus, and
  // its view opens no stream of its own.
  await press("C-x 3");
  await blocksIn("2");
  expect(await openStreams()).toBe(2);
  expect(await js<boolean>(`document.activeElement === ${box}`)).toBe(true);
  expect(await activeWindow()).toBe("1");

  // The keys move window 1's selection and scroll, not window 2's.
  await press("ESC");
  // The echo area sits above the dock of the window at the bottom left.
  await press("C-x");
  expect(
    await js<number>(
      `parseFloat(document.getElementById("echo").style.bottom)`,
    ),
  ).toBe(
    await js<number>(`${win("1")}.querySelector("#dock").offsetHeight + 16`),
  );
  await press("C-g");
  const last = await selectedIn("2");
  await press("M-<");
  expect(await selectedIn("1")).not.toEqual(last);
  expect(await selectedIn("2")).toEqual(last);
  const scrolled = (id: string) =>
    js<number>(`${win(id)}.querySelector(".buffer").scrollTop`);
  await waitFor(
    async () => (await scrolled("1")) + 1000 < (await scrolled("2")),
    "window 1 at the top, and window 2 at the bottom",
  );

  // Each view's references point into its own root.
  for (const id of ["1", "2"]) {
    expect(
      await js<boolean>(`(() => {
        const root = ${win(id)};
        const dialog = root.querySelector("#rewind-dialog");
        const button = root.querySelector("#subagents-button");
        return root.contains(dialog.ariaLabelledByElements[0]) && root.contains(button.popoverTargetElement);
      })()`),
    ).toBe(true);
  }

  // The help lists the window commands.
  await press("?");
  expect(await text("#help")).toContain("Split window right");
  await press("?");

  // Window 2 closes: its listeners end, and the buffer's stream stays.
  // Into the middle of window 2, on its blocks.
  const at = { x: 1200, y: HEIGHT / 2, button: "left", clickCount: 1 };
  await cdp("Input.dispatchMouseEvent", { ...at, type: "mousePressed" });
  await cdp("Input.dispatchMouseEvent", { ...at, type: "mouseReleased" });
  expect(await activeWindow()).toBe("2");
  await press("C-x 0");
  expect((await shown()).map((w) => w.id)).toEqual(["1"]);
  expect(await activeWindow()).toBe("1");
  await waitFor(async () => (await openStreams()) === 2, "two streams");
  expect(await js<number>("window.listeners()")).toBe(listeners);
});

test("a buffer lives while a window shows it, comes back at its place after its last window left it, and two windows on it come back after a reload", async () => {
  await cdp("Page.enable");
  const { identifier } = await cdp<{ identifier: string }>(
    "Page.addScriptToEvaluateOnNewDocument",
    { source: TRACK },
  );
  try {
    await load(new URL(conversation, base).href);
    await blocksIn("1");
  } finally {
    await cdp("Page.removeScriptToEvaluateOnNewDocument", { identifier });
    await cdp("Page.disable");
  }
  const other = await splitWindow();
  await blocksIn(other);
  // The other window takes the keys and selects its first block.
  await press("C-x o");
  await press("ESC");
  await press("M-<");
  const first = await selectedIn(other);

  // Window 1 goes, and the buffer stays for the other window, with its
  // stream and its selection.
  await press("C-x o");
  await press("C-x 0");
  expect(await activeWindow()).toBe(other);
  await waitFor(async () => (await openStreams()) === 2, "two streams");
  expect(await selectedIn(other)).toEqual(first);

  // The last window leaves the buffer, which ends, and comes back at its
  // place.
  await js(`(() => {
    const link = document.createElement("a");
    link.href = "/";
    ${rootIn(other)}.append(link);
    link.click();
  })()`);
  await rowsIn(other);
  await waitFor(async () => (await openStreams()) === 1, "the frame's stream");
  await press("C-x <left>");
  await blocksIn(other);
  expect(await selectedIn(other)).toEqual(first);

  // Two windows on the buffer come back after a reload.
  const third = await splitWindow(true);
  await blocksIn(third);
  await cdp("Page.reload");
  await blocksIn(other);
  await blocksIn(third);
  expect((await shown()).map((w) => [w.id, w.page])).toEqual([
    [other, "conversation"],
    [third, "conversation"],
  ]);
});

// ---------------------------------------------------------------------------
// The active window (W2.4)

test("s-f, s-b, s-p, and s-n, and M-s- with the arrows, move to the window in their direction and stop at an edge, and C-x o goes through all of them", async () => {
  // 1 over 3 on the left, 2 on the right.
  await press("C-x 3");
  await press("C-x 2");
  await rowsIn("3");
  const steps: [string, string][] = [
    ["s-f", "2"],
    ["s-b", "1"],
    ["s-n", "3"],
    ["s-p", "1"],
    ["M-s-<right>", "2"],
    ["M-s-<left>", "1"],
    ["M-s-<down>", "3"],
    ["M-s-<up>", "1"],
    ["C-x o", "3"],
    ["C-x o", "2"],
    ["C-x o", "1"],
  ];
  for (const [keys, id] of steps) {
    await press(keys);
    expect(await activeWindow()).toBe(id);
  }
  await press("s-p");
  expect(await text("#echo")).toBe("No window above");
  await press("s-b");
  expect(await text("#echo")).toBe("No window on the left");
  expect(await activeWindow()).toBe("1");
  await press("s-f");
  await press("s-f");
  expect(await text("#echo")).toBe("No window on the right");
  await press("s-n");
  expect(await text("#echo")).toBe("No window below");
  expect(await activeWindow()).toBe("2");
  // The keys go to the active window's buffer.
  await press("n");
  expect((await selectedIn("2")).length).toBe(1);
  expect(await selectedIn("1")).toEqual([]);
});

/** Whether the focus is in a window's prompt box. */
const inBox = (id: string) =>
  js<boolean>(
    `${win(id)}.contains(document.activeElement) && document.activeElement.matches("textarea")`,
  );

test("the prompt box is a step of s-n and s-p, on the conversation and on the overview's open panel, and s-p enters the window above through its box", async () => {
  // The conversation over its copy.
  await load(new URL(conversation, base).href);
  await blocksIn("1");
  await until(`document.activeElement.matches("#dock textarea")`);
  await press("C-x 2");
  await blocksIn("2");
  await press("s-p");
  expect(await inBox("1")).toBe(false);
  expect(await activeWindow()).toBe("1");
  await press("s-n");
  expect(await inBox("1")).toBe(true);
  await press("s-n");
  expect(await activeWindow()).toBe("2");
  expect(await js<string>("document.activeElement.tagName")).toBe("BODY");
  await press("s-n");
  expect(await inBox("2")).toBe(true);
  await press("s-p");
  expect(await inBox("2")).toBe(false);
  // Up from the lower window's list: the upper window's box, then its list.
  await press("s-p");
  expect(await activeWindow()).toBe("1");
  expect(await inBox("1")).toBe(true);
  await press("s-p");
  expect(await inBox("1")).toBe(false);
  expect(await activeWindow()).toBe("1");
  await press("s-p");
  expect(await text("#echo")).toBe("No window above");

  // The overview's panel, which C-RET opens on the selected agent.
  await load(base);
  await rowsIn("1");
  await press("C-x 2");
  await rowsIn("2");
  await waitFor(async () => {
    await press("n");
    return (await selectedIn("1"))[0]?.startsWith("agent ") ?? false;
  }, "an agent's row");
  // Without the panel, s-n goes to the window below.
  await press("s-n");
  expect(await activeWindow()).toBe("2");
  await press("s-p");
  await press("C-RET");
  await until(`${win("1")}.querySelector("#panel").open`);
  await waitFor(() => inBox("1"), "the panel's prompt box");
  await press("s-p");
  expect(await inBox("1")).toBe(false);
  await press("s-n");
  expect(await inBox("1")).toBe(true);
  await press("s-n");
  expect(await activeWindow()).toBe("2");
});

test("with config.yaml's windmove-prompts false, s-n and s-p go from window to window and skip every prompt box, also from inside one", async () => {
  // The frame saves config.yaml's settings, and the server checks the file
  // each second.
  const file = join(session.dir, "config.yaml");
  const saved = (await Bun.file(file).exists())
    ? await Bun.file(file).text()
    : "";
  const setting = () =>
    js<unknown>(
      `JSON.parse(localStorage.getItem("herdr-dashboard-view") ?? "{}").windmovePrompts`,
    );
  await load(new URL(conversation, base).href);
  await blocksIn("1");
  await Bun.write(file, `${saved}windmove-prompts: false\n`);
  try {
    await waitFor(async () => (await setting()) === false, "the setting");
    await until(`document.activeElement.matches("#dock textarea")`);
    await press("C-x 2");
    await blocksIn("2");
    // From inside the upper window's box straight to the lower window's list.
    expect(await inBox("1")).toBe(true);
    await press("s-n");
    expect(await activeWindow()).toBe("2");
    expect(await js<string>("document.activeElement.tagName")).toBe("BODY");
    await press("s-n");
    expect(await text("#echo")).toBe("No window below");
    expect(await inBox("2")).toBe(false);
    // The upper window takes back its box, where its focus was.
    await press("s-p");
    expect(await activeWindow()).toBe("1");
    expect(await inBox("1")).toBe(true);
    // RET still goes to the box, and s-p leaves it for the window above,
    // which takes back its list.
    await press("ESC");
    await press("s-n");
    expect(await activeWindow()).toBe("2");
    await press("RET");
    expect(await inBox("2")).toBe(true);
    await press("s-p");
    expect(await activeWindow()).toBe("1");
    expect(await inBox("1")).toBe(false);
  } finally {
    await Bun.write(file, saved);
  }
  await waitFor(async () => (await setting()) === true, "the setting back");
});

/** The text of window 2's prompt box and the place of its cursor. */
const promptIn2 = () =>
  js<[string, number, number]>(
    `(t => [t.value, t.selectionStart, t.selectionEnd])(${win("2")}.querySelector("#dock textarea"))`,
  );

test("a window takes back the focus that it had when it was left: its prompt box with its text and cursor, or its list, also after a reload, until its page changes", async () => {
  await load(new URL(conversation, base).href);
  await blocksIn("1");
  await until(`document.activeElement.matches("#dock textarea")`);
  await press("ESC");
  await press("C-x 3");
  await blocksIn("2");
  // Window 2's prompt box, with the cursor inside the text.
  await press("s-f");
  expect(await inBox("2")).toBe(false);
  await press("RET");
  await type("hello world");
  for (let i = 0; i < 5; i++) await press("C-b");
  expect(await promptIn2()).toEqual(["hello world", 6, 6]);
  // Window 1 was left in its list, and window 2 in its box.
  for (const keys of ["s-b", "C-x o"]) {
    await press(keys);
    expect(await activeWindow()).toBe("1");
    expect(await inBox("1")).toBe(false);
    await press(keys === "s-b" ? "s-f" : keys);
    expect(await activeWindow()).toBe("2");
    expect(await inBox("2")).toBe(true);
    expect(await promptIn2()).toEqual(["hello world", 6, 6]);
  }
  // Left in its list, window 2 comes back in its list.
  await press("ESC");
  await press("s-b");
  await press("s-f");
  expect(await inBox("2")).toBe(false);

  // A reload keeps what window 2 remembers.
  await press("RET");
  await press("s-b");
  await cdp("Page.reload");
  await until(`location.pathname === ${JSON.stringify(conversation)}`);
  await blocksIn("1");
  await blocksIn("2");
  expect(await activeWindow()).toBe("1");
  await press("s-f");
  await waitFor(() => inBox("2"), "window 2's prompt box");

  // A window whose page changes forgets it.
  await press("s-b");
  await follow("/", "2");
  await rowsIn("2");
  await follow(conversation, "2");
  await blocksIn("2");
  expect(await activeWindow()).toBe("1");
  await press("s-f");
  expect(await activeWindow()).toBe("2");
  expect(await inBox("2")).toBe(false);
});

test("s-p goes into the window above at its prompt box when the window remembers no focus, and else where its focus was", async () => {
  await load(new URL(conversation, base).href);
  await blocksIn("1");
  await until(`document.activeElement.matches("#dock textarea")`);
  await press("ESC");
  // The second C-x 2 splits window 1 again: 1 over 3 over 2.
  await press("C-x 2");
  await blocksIn("2");
  await press("C-x 2");
  await blocksIn("3");
  expect(await shown()).toMatchObject([
    { id: "1", top: 0 },
    { id: "2", top: 450 },
    { id: "3", top: 225 },
  ]);
  // A click makes window 2 active, so window 3 was never left.
  await clickRow(
    `[...${win("2")}.querySelectorAll("#entries > [data-key]")].at(-1)`,
  );
  expect(await activeWindow()).toBe("2");
  await press("s-p");
  expect(await activeWindow()).toBe("3");
  expect(await inBox("3")).toBe(true);
  // Left in its list, window 3 takes its list back also on s-p. From the
  // list, s-n would step into its box, so C-x o leaves it.
  await press("ESC");
  await press("C-x o");
  expect(await activeWindow()).toBe("2");
  await press("s-p");
  expect(await activeWindow()).toBe("3");
  expect(await inBox("3")).toBe(false);
});

test("a window shows nothing outside its box: the commands of its selected block do not cover the window below", async () => {
  await load(new URL(conversation, base).href);
  await blocksIn("1");
  await press("ESC");
  // 1 over 3 over 2: window 3's element comes after window 2's, so what
  // window 3 shows outside its box would cover window 2.
  await press("C-x 2");
  await blocksIn("2");
  await press("C-x 2");
  await blocksIn("3");
  // Window 3's long first reply, with its top just above the window's
  // bottom: the block shows, so its commands show beside its top, taller
  // than the room left.
  await press("C-x o");
  expect(await activeWindow()).toBe("3");
  for (let i = 0; i < 4; i++) await press("p");
  expect(await selectedIn("3")).toEqual([
    await js<string>(
      `${win("3")}.querySelectorAll("#entries > [data-key]")[1].dataset.key`,
    ),
  ]);
  await js(`(() => {
    const selected = ${win("3")}.querySelector("#entries > .selected");
    ${win("3")}.querySelector(".buffer").scrollTop += selected.getBoundingClientRect().top - 420;
  })()`);
  await nextFrames();
  const commands = await js<{
    bottom: number;
    hit: string | undefined;
  }>(`(() => {
    const { left, width, bottom } = ${win("3")}.querySelector(".block-commands").getBoundingClientRect();
    const hit = document.elementFromPoint(left + width / 2, 470);
    return { bottom, hit: hit?.closest(".window")?.dataset.window };
  })()`);
  expect(commands.bottom).toBeGreaterThan(470);
  expect(commands.hit).toBe("2");
});

test("the other windows' mode lines go dim, and the echo area follows the active window at once", async () => {
  await load(new URL(conversation, base).href);
  await blocksIn("1");
  await press("ESC");
  await press("C-x 3");
  await blocksIn("2");
  // The new window's dock reports its height to the echo area at its first
  // rendered frame, which can come after the blocks show.
  await nextFrames();
  const background = (id: string) =>
    js<string>(
      `getComputedStyle(${win(id)}.querySelector(".mode-line")).backgroundColor`,
    );
  const [active, inactive] = [await background("1"), await background("2")];
  expect(active).not.toBe(inactive);
  const echo = () =>
    js<{ left: number; bottom: number }>(`(() => {
      const { left, bottom } = document.getElementById("echo").getBoundingClientRect();
      return { left: Math.round(left), bottom: Math.round(bottom) };
    })()`);
  const dockTop = (id: string) =>
    js<number>(
      `Math.round(${win(id)}.querySelector("#dock").getBoundingClientRect().top)`,
    );
  await press("s-b");
  expect(await echo()).toEqual({ left: 16, bottom: (await dockTop("1")) - 16 });
  await press("s-f");
  expect(await background("1")).toBe(inactive);
  expect(await background("2")).toBe(active);
  await press("s-f");
  expect(await echo()).toEqual({
    left: WIDTH / 2 + 16,
    bottom: (await dockTop("2")) - 16,
  });
});

test("an agent counts as read only while its window is active, and its window's activation marks it read", async () => {
  const unread = async () => {
    const res = await fetch(new URL("api/agents", base));
    const view = (await res.json()) as AgentsJson;
    return view.groups.flatMap((g) => g.agents).find((a) => a.agentId === "one")
      ?.unread;
  };
  await press("C-x 3");
  await rowsIn("2");
  // The conversation of "one" in window 2, and back to window 1.
  await clickRow(
    `[...${win("2")}.querySelectorAll("#rows tr[data-key]")].find((tr) => tr.textContent.includes("one"))`,
  );
  await press("RET");
  await until(
    `${win("2")}.querySelector(".buffer.conversation #dock:not([hidden])")`,
  );
  await press("ESC");
  await press("s-b");
  expect(await activeWindow()).toBe("1");
  await session.prompt("one", "hello");
  await waitFor(async () => (await unread()) === true, "unread");
  await Bun.sleep(1_000);
  expect(await unread()).toBe(true);
  await press("s-f");
  await waitFor(async () => (await unread()) === false, "read");
});

test("the focus that enters another window from the keyboard or a buffer's focus() makes it active", async () => {
  await press("C-x 3");
  await rowsIn("2");
  expect(await activeWindow()).toBe("1");
  // TAB from window 1's last control goes on into window 2.
  await js(`(() => {
    const controls = [...${win("1")}.querySelectorAll("button, a[href], input")];
    for (const control of controls.reverse()) {
      control.focus();
      if (document.activeElement === control) return;
    }
  })()`);
  expect(
    await js<boolean>(`${win("1")}.contains(document.activeElement)`),
  ).toBe(true);
  const inWindow = (id: string) =>
    js<boolean>(`${win(id)}.contains(document.activeElement)`);
  for (let i = 0; i < 20 && (await inWindow("1")); i++) await press("TAB");
  expect(await inWindow("2")).toBe(true);
  expect(await activeWindow()).toBe("2");
  await js(`${win("1")}.querySelector("#q").focus()`);
  expect(await activeWindow()).toBe("1");
});

test("a conversation that followed the bottom comes back at the bottom and follows it, also as a split's copy", async () => {
  await load(new URL(conversation, base).href);
  await blocksIn("1");
  await press("ESC");
  const count = (id: string) =>
    js<number>(`${win(id)}.querySelectorAll("#entries > [data-key]").length`);
  /** How far the window's root is above its bottom. */
  const gap = (id: string) =>
    js<number>(
      `(() => { const root = ${win(id)}.querySelector(".buffer"); return root.scrollHeight - root.clientHeight - root.scrollTop; })()`,
    );
  const output = async (...ids: string[]) => {
    const before = await count(ids[0] ?? "1");
    appendFileSync(
      TRANSCRIPT_FILE,
      user("More.") +
        reply(Array.from({ length: 40 }, (_, i) => `More ${i}.`).join("\n\n")),
    );
    for (const id of ids)
      await waitFor(async () => (await count(id)) > before, "the output");
    await nextFrames();
  };
  // New output while the overview shows in its place.
  const before = await count("1");
  await js(`${win("1")}.querySelector("#back").click()`);
  await rowsIn("1");
  appendFileSync(
    TRANSCRIPT_FILE,
    user("While away.") +
      reply(Array.from({ length: 40 }, (_, i) => `Away ${i}.`).join("\n\n")),
  );
  await Bun.sleep(500);
  await press("C-x <left>");
  await waitFor(async () => (await count("1")) > before, "the new output");
  await nextFrames();
  expect(await gap("1")).toBeLessThan(40);
  await output("1");
  expect(await gap("1")).toBeLessThan(40);
  // A split's copy of it follows the bottom too.
  await press("C-x 3");
  await blocksIn("2");
  await nextFrames();
  await output("1", "2");
  expect(await gap("1")).toBeLessThan(40);
  expect(await gap("2")).toBeLessThan(40);

  // A click beside the column, in a window wider than the column, lands
  // on the page's root, and makes the window active: it is no scroll up.
  await press("C-x 1");
  await press("C-x 2");
  await blocksIn("2");
  await nextFrames();
  const besideColumn = async (y: number) => {
    expect(
      await js<boolean>(
        `document.elementFromPoint(40, ${y}).matches(".buffer.conversation")`,
      ),
    ).toBe(true);
    const at = { x: 40, y, button: "left", clickCount: 1 };
    await cdp("Input.dispatchMouseEvent", { ...at, type: "mousePressed" });
    await cdp("Input.dispatchMouseEvent", { ...at, type: "mouseReleased" });
  };
  await besideColumn((HEIGHT * 3) / 4);
  expect(await activeWindow()).toBe("2");
  await output("1", "2");
  expect(await gap("1")).toBeLessThan(40);
  expect(await gap("2")).toBeLessThan(40);
  await besideColumn(HEIGHT / 4);
  expect(await activeWindow()).toBe("1");

  // Robert scrolls up with the wheel: window 1 stops following, and its
  // place keeps that, so it comes back where it was and stays there.
  await press("C-x 1");
  await cdp("Input.dispatchMouseEvent", {
    type: "mouseWheel",
    x: WIDTH / 2,
    y: HEIGHT / 2,
    deltaX: 0,
    deltaY: -600,
  });
  await waitFor(async () => (await gap("1")) > 300, "the wheel's scroll");
  await js(`${win("1")}.querySelector("#back").click()`);
  await rowsIn("1");
  await press("C-x <left>");
  await blocksIn("1");
  await nextFrames();
  const left = await gap("1");
  expect(left).toBeGreaterThan(300);
  await output("1");
  expect(await gap("1")).toBeGreaterThan(left);
});

test("a conversation scrolled by the wheel starts where it was, not at its selection, also in a window of another width", async () => {
  await load(new URL(conversation, base).href);
  await blocksIn("1");
  await press("ESC");
  const last = await selectedIn("1");
  // The wheel scrolls up, and the selection stays on the last block.
  await cdp("Input.dispatchMouseEvent", {
    type: "mouseWheel",
    x: WIDTH / 2,
    y: HEIGHT / 2,
    deltaX: 0,
    deltaY: -2500,
  });
  await waitFor(
    async () =>
      (await js<number>(
        `(() => { const root = ${win("1")}.querySelector(".buffer"); return root.scrollHeight - root.clientHeight - root.scrollTop; })()`,
      )) > 2000,
    "the wheel's scroll",
  );
  await nextFrames();
  expect(await selectedIn("1")).toEqual(last);
  /** The first block in the window's view, and how far below the view's top it starts. */
  const firstInView = (id: string) =>
    js<{ key: string; y: number }>(`(() => {
      const root = ${win(id)}.querySelector(".buffer");
      const view = root.getBoundingClientRect();
      const block = [...root.querySelectorAll("#entries > [data-key]")].find((b) => b.getBoundingClientRect().bottom > view.top);
      return { key: block.dataset.key, y: Math.round(block.getBoundingClientRect().top - view.top) };
    })()`);
  const seen = await firstInView("1");
  // The same width: the copy shows what window 1 shows.
  await press("C-x 2");
  await blocksIn("2");
  await nextFrames();
  const copy = await firstInView("2");
  expect(copy.key).toBe(seen.key);
  expect(Math.abs(copy.y - seen.y)).toBeLessThan(2);
  expect(await selectedIn("2")).toEqual(last);
  // Another width: the copy starts with window 1's first block in view, at
  // its offset, as window 1 shows it at the split.
  await press("C-x 1");
  await nextFrames();
  const wide = await firstInView("1");
  await press("C-x 3");
  await blocksIn("2");
  await nextFrames();
  const narrow = await firstInView("2");
  expect(narrow.key).toBe(wide.key);
  expect(Math.abs(narrow.y - wide.y)).toBeLessThan(2);
});

test("a place whose first block in view is not on the first page starts at the bottom", async () => {
  // The tab's place of the conversation names a block of an older page,
  // with the selection on the first page, as after the wheel read older
  // pages. The frame reads the place at its load.
  await load(new URL(conversation, base).href);
  await blocksIn("1");
  const first = await js<string>(
    `${win("1")}.querySelector("#entries > [data-key]").dataset.key`,
  );
  // On the server's 404 page, so that no frame saves its buffers over it.
  const detour = new URL("/not-a-page", base).href;
  await cdp("Page.navigate", { url: detour });
  await until(`location.href === ${JSON.stringify(detour)}`);
  await js(`sessionStorage.setItem("ama-buffers", JSON.stringify({
    recent: [],
    places: { ${JSON.stringify(conversation)}: { selected: ${JSON.stringify(first)}, scrollY: 1500, anchor: { key: "999999 0", y: -20 } } },
  }))`);
  await cdp("Page.navigate", { url: base });
  await until(`location.pathname === "/"`);
  await rowsIn("1");
  await clickRow(
    `[...${win("1")}.querySelectorAll("#rows tr[data-key]")].find((tr) => tr.textContent.includes("chat"))`,
  );
  await press("RET");
  await blocksIn("1");
  await nextFrames();
  expect(
    await js<number>(
      `(() => { const root = ${win("1")}.querySelector(".buffer"); return root.scrollHeight - root.clientHeight - root.scrollTop; })()`,
    ),
  ).toBeLessThan(40);
});

test("a split's copy starts at the place of the window that splits", async () => {
  await press("C-x 3");
  await rowsIn("2");
  await press("n");
  await press("s-f");
  await press("n");
  await press("n");
  const place = await selectedIn("2");
  expect(place).not.toEqual(await selectedIn("1"));
  await press("C-x 3");
  await rowsIn("3");
  expect(await selectedIn("3")).toEqual(place);
});

test("a conversation starts at its place: as a split's copy, and after C-x ←", async () => {
  await load(new URL(conversation, base).href);
  await blocksIn("1");
  await press("ESC");
  // The first block, at the top, far from the bottom where a page opens.
  await press("M-<");
  const first = await selectedIn("1");
  const top = (id: string) =>
    js<number>(`${win(id)}.querySelector(".buffer").scrollTop`);
  const bottom = (id: string) =>
    js<number>(
      `(() => { const root = ${win(id)}.querySelector(".buffer"); return root.scrollHeight - root.clientHeight; })()`,
    );
  await waitFor(async () => (await top("1")) < 500, "the top");
  const at = await top("1");
  expect(await bottom("1")).toBeGreaterThan(at + 1000);
  await press("C-x 3");
  await blocksIn("2");
  await nextFrames();
  expect(await selectedIn("2")).toEqual(first);
  // The copy is half as wide, so its blocks are taller: its selected block
  // shows, far from the bottom where a page opens.
  expect(
    await js<boolean>(`(() => {
      const root = ${win("2")}.querySelector(".buffer");
      const block = root.querySelector("#entries > .selected").getBoundingClientRect();
      const view = root.getBoundingClientRect();
      return block.bottom > view.top && block.top < view.bottom;
    })()`),
  ).toBe(true);
  expect(await bottom("2")).toBeGreaterThan((await top("2")) + 1000);

  // Window 1 went narrow and wide again, so it left from where it is now.
  await press("C-x 1");
  await nextFrames();
  const left = await top("1");
  await js(`${win("1")}.querySelector("#back").click()`);
  await rowsIn("1");
  await press("C-x <left>");
  await blocksIn("1");
  await nextFrames();
  expect(await selectedIn("1")).toEqual(first);
  expect(Math.abs((await top("1")) - left)).toBeLessThan(2);
});

test("below 700 px only the active window shows, over all of the frame, and the window commands switch it", async () => {
  await cdp("Emulation.setDeviceMetricsOverride", {
    width: 600,
    height: HEIGHT,
    deviceScaleFactor: 1,
    mobile: false,
  });
  try {
    await press("C-x 3");
    await rowsIn("2");
    const visible = () =>
      js<{ id: string; width: number }[]>(
        `[...document.querySelectorAll(".window")].filter((w) => getComputedStyle(w).visibility === "visible").map((w) => ({ id: w.dataset.window, width: Math.round(w.getBoundingClientRect().width) }))`,
      );
    expect(await visible()).toEqual([{ id: "1", width: 600 }]);
    expect(
      await js<string>(
        `getComputedStyle(document.querySelector(".window-divider")).visibility`,
      ),
    ).toBe("hidden");
    await press("s-f");
    expect(await visible()).toEqual([{ id: "2", width: 600 }]);
    await press("C-x o");
    expect(await visible()).toEqual([{ id: "1", width: 600 }]);
  } finally {
    await cdp("Emulation.setDeviceMetricsOverride", {
      width: WIDTH,
      height: HEIGHT,
      deviceScaleFactor: 1,
      mobile: false,
    });
  }
  // The layout stayed.
  expect((await shown()).map((w) => w.width)).toEqual([800, 800]);
});

// ---------------------------------------------------------------------------
// From a conversation to the overview

/** Shows `address` in window `id`, as a link there does, without making the window active. */
const follow = (address: string, id = "1") =>
  js(`(() => {
    const link = document.createElement("a");
    link.href = ${JSON.stringify(address)};
    ${win(id)}.querySelector(".buffer").append(link);
    link.click();
  })()`);

/** Opens the conversation in window 1, and moves the keys from its prompt box to its blocks. */
async function openConversationIn1(): Promise<void> {
  await follow(conversation);
  await blocksIn("1");
  await until(`document.activeElement?.matches("#dock textarea")`);
  await press("ESC");
}

test("a window that goes from a conversation to the overview, by q, C-x ←, and Back, selects the agent's row and opens its group", async () => {
  const header = `${win("1")}.querySelector("#rows tr[data-header]")`;
  const chatRow = `[...${win("1")}.querySelectorAll("#rows tr[data-key^='agent ']")].find((tr) => tr.textContent.includes("chat"))`;
  for (const leave of ["q", "C-x <left>", "Back"]) {
    // The overview selects the workspace's header, and folds the group.
    await press("M-<");
    await until(`${header}.classList.contains("selected")`);
    await press("TAB");
    await until(`${header}.classList.contains("folded")`);
    await openConversationIn1();
    if (leave === "Back") await js("history.back()");
    else await press(leave);
    await until(`${win("1")}.querySelector(".buffer.overview")`);
    await until(
      `!${header}.classList.contains("folded") && ${chatRow}?.classList.contains("selected")`,
    );
    expect(
      await js<boolean>(`(() => {
        const box = ${win("1")}.getBoundingClientRect();
        const row = (${chatRow}).getBoundingClientRect();
        return row.top >= box.top && row.bottom <= box.bottom;
      })()`),
    ).toBe(true);
  }
});

test("a window that goes from a conversation to an overview whose filters hide the agent shows and selects its row, until another row is selected", async () => {
  await load(new URL("/?search=one", base).href);
  const agentRows = `${win("1")}?.querySelectorAll("#rows tr[data-key^='agent ']")`;
  await until(`${agentRows}.length === 1`);
  // Without a selection, the first key selects the first row.
  await press("n M->");
  const place = await selectedIn("1");
  expect(place[0]).toStartWith("agent ");
  await openConversationIn1();
  await press("q");
  const chatRow = `[...${agentRows}].find((tr) => tr.textContent.includes("chat"))`;
  await until(`${chatRow}?.classList.contains("selected")`);
  expect(await js<number>(`${agentRows}.length`)).toBe(2);
  // Another row's selection hides the agent again.
  await clickRow(
    `${win("1")}.querySelector('#rows tr[data-key="${place[0]}"]')`,
  );
  await until(`${agentRows}.length === 1 && !${chatRow}`);
  expect(await selectedIn("1")).toEqual(place);
});

// ---------------------------------------------------------------------------
// Each window's overview

/** The window `id` of the saved layout, as a JS expression. */
const layoutWindow = (id: string) => `(() => {
  const find = (node) => "split" in node
    ? node.children.map((child) => find(child.node)).find(Boolean)
    : node.id === ${JSON.stringify(id)} ? node : undefined;
  return find(JSON.parse(sessionStorage.getItem("ama-layout")));
})()`;

interface Overview {
  /** The query of the window's address. */
  query: string;
  search: string;
  compact: boolean;
  /** The folded group headers. */
  folded: number;
  /** The agent rows. */
  agents: number;
}

/** What the overview in the window `id` shows. */
const overviewIn = (id: string) =>
  js<Overview>(`(() => {
    const root = ${rootIn(id)};
    return {
      query: new URL(${layoutWindow(id)}.address, location.href).search,
      search: root.querySelector("#q").value,
      compact: root.classList.contains("compact"),
      folded: root.querySelectorAll("#rows tr[data-header].folded").length,
      agents: root.querySelectorAll("#rows tr[data-key^='agent ']").length,
    };
  })()`);

/** What the window `id` remembers of its overview (frame.ts, remember). */
const rememberedIn = (id: string) =>
  js<{ query: string; collapsed: string[]; compact: boolean } | null>(
    `${layoutWindow(id)}?.memory?.["/"]?.state ?? null`,
  );

/** Waits until the window `id` shows the overview with its rows. */
const overviewShows = (id: string) =>
  until(
    `${rootIn(id)}?.classList.contains("overview") && ${rootIn(id)}.querySelectorAll("#rows tr[data-key]").length > 0`,
  );

/** Types `text` into the active window's search field, and leaves it. */
async function search(text: string): Promise<void> {
  await press("/");
  await type(text);
  await press("RET");
}

/** Folds or unfolds the first group of the active window's overview. */
async function toggleFirstGroup(): Promise<void> {
  await press("M-<");
  await press("TAB");
}

test("a split's overview starts with a copy of its window's filters, folds, and Compact, and then each window changes its own", async () => {
  await press("t c");
  await search("thr");
  await toggleFirstGroup();
  const before = await overviewIn("1");
  expect(before).toMatchObject({ search: "thr", compact: true, folded: 1 });
  expect(before.query).toContain("search=thr");

  await press("C-x 3");
  await overviewShows("2");
  expect(await overviewIn("2")).toEqual(before);
  expect(await rememberedIn("2")).toEqual(await rememberedIn("1"));

  // Window 1, which stays active, changes its filters, folds, search, and
  // Compact switch, and window 2 keeps its own.
  await toggleFirstGroup();
  await press("t c");
  await press("C-x n w");
  await press("4");
  await until(`${rootIn("1")}.querySelector("#q").value === ""`);
  const changed = await overviewIn("1");
  expect(changed).toMatchObject({ search: "", compact: false, folded: 0 });
  expect(changed.query).toContain("show=done");
  expect(await overviewIn("2")).toEqual(before);

  // And the other way round.
  await press("C-x o");
  await press("t c");
  await until(`!${rootIn("2")}.classList.contains("compact")`);
  expect(await overviewIn("1")).toEqual(changed);
  expect((await rememberedIn("1"))?.compact).toBe(false);
  expect((await rememberedIn("2"))?.query).toContain("search=thr");
});

test("a window goes back from its conversations to its own overview: its filters, folds, Compact, and selection, while the other window keeps its own", async () => {
  const [one] = plain;
  if (!one) throw new Error("no agent");
  /** Gives the agent at `address` the label "pick", or takes it off. */
  const label = (address: string, change: "add" | "remove") =>
    js(
      `fetch("/api${address}/labels", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ${change}: ["pick"] }) }).then((res) => res.status)`,
    );
  for (const address of [conversation, one]) await label(address, "add");
  try {
    await until(`${rootIn("1")}.querySelector("#rows .labels")`);
    // Window 1 selects a row of its own.
    await press("n n");
    const first = await selectedIn("1");
    await press("C-x 3");
    await overviewShows("2");
    await press("C-x o");
    // Window 2 folds a group of the grouping by status, and goes back to
    // the grouping by workspace, whose group a return from a conversation
    // unfolds. Then it shows the label pick, compact.
    await press("M-x");
    await type("Group by status");
    await press("RET");
    await until(`${layoutWindow("2")}.address.includes("group=status")`);
    await toggleFirstGroup();
    await until(`${rootIn("2")}.querySelector("#rows tr[data-header].folded")`);
    await press("M-x");
    await type("Group by workspace");
    await press("RET");
    await until(`!${layoutWindow("2")}.address.includes("group=status")`);
    await search("label:pick");
    await press("t c");
    const own = await overviewIn("2");
    expect(own).toMatchObject({ compact: true, folded: 0, agents: 2 });
    expect(own.query).toContain("label=pick");
    const remembered = await rememberedIn("2");
    expect(remembered?.collapsed).toHaveLength(1);
    const theirs = await overviewIn("1");

    // RET on the chat's row, and q back.
    const chatRow = `[...${rootIn("2")}.querySelectorAll("#rows tr[data-key^='agent ']")].find((tr) => tr.textContent.includes("chat"))`;
    await clickRow(chatRow);
    const chat = await selectedIn("2");
    await press("RET");
    await blocksIn("2");
    await until(`document.activeElement?.matches("#dock textarea")`);
    await press("ESC");
    await press("q");
    await overviewShows("2");
    await until(`${chatRow}?.classList.contains("selected")`);
    expect(await overviewIn("2")).toEqual(own);
    expect(await rememberedIn("2")).toEqual(remembered);
    expect(await selectedIn("2")).toEqual(chat);
    expect(await overviewIn("1")).toEqual(theirs);
    expect(await selectedIn("1")).toEqual(first);

    // Over two conversations: the chat, then the agent "one", then q.
    await press("RET");
    await blocksIn("2");
    await until(`document.activeElement?.matches("#dock textarea")`);
    await press("ESC");
    await follow(one, "2");
    await until(
      `${layoutWindow("2")}.address === ${JSON.stringify(one)} && ${rootIn("2")}?.contains(document.activeElement) && document.activeElement.matches("#dock textarea")`,
    );
    await press("ESC");
    await press("q");
    await overviewShows("2");
    const oneRow = `[...${rootIn("2")}.querySelectorAll("#rows tr[data-key^='agent ']")].find((tr) => tr.textContent.includes("one"))`;
    await until(`${oneRow}?.classList.contains("selected")`);
    expect(await overviewIn("2")).toEqual(own);
    expect(await rememberedIn("2")).toEqual(remembered);
    expect(await overviewIn("1")).toEqual(theirs);
    expect(await selectedIn("1")).toEqual(first);
  } finally {
    for (const address of [conversation, one]) await label(address, "remove");
  }
});

test("a reload brings back each window's own overview: its filters, Compact, and place", async () => {
  await press("n n");
  const first = await selectedIn("1");
  await press("C-x 3");
  await overviewShows("2");
  await press("C-x o");
  await search("thr");
  await press("t c");
  await press("M-<");
  const second = await selectedIn("2");
  expect(second).not.toEqual(first);
  const [one, two] = [await overviewIn("1"), await overviewIn("2")];
  expect(one).not.toEqual(two);

  await js("location.reload()");
  await overviewShows("1");
  await overviewShows("2");
  await until(
    `${rootIn("1")}.querySelector("#rows .selected") && ${rootIn("2")}.querySelector("#rows .selected")`,
  );
  expect(await overviewIn("1")).toEqual(one);
  expect(await overviewIn("2")).toEqual(two);
  expect(await selectedIn("1")).toEqual(first);
  expect(await selectedIn("2")).toEqual(second);
});

test("C-x k on the overview kills it in the active window alone, which starts its overview anew", async () => {
  await search("thr");
  await press("C-x 3");
  await overviewShows("2");
  // Window 2 searches for another agent.
  await press("C-x o");
  await search("one");
  const theirs = await overviewIn("2");
  await press("C-x o");
  expect((await overviewIn("1")).search).toBe("thr");

  // Window 1 has no other buffer, so it shows the overview again, from the
  // settings that localStorage keeps, without a search.
  await press("C-x k");
  await until(`${rootIn("1")}.querySelector("#q").value === ""`);
  await overviewShows("1");
  expect((await overviewIn("1")).query).not.toContain("search=");
  expect((await rememberedIn("1"))?.query).not.toContain("search=");
  expect(await overviewIn("2")).toEqual(theirs);
  expect(await rememberedIn("2")).toMatchObject({
    query: theirs.query.slice(1),
  });
  // The tab keeps the overview in its recent order.
  expect(
    await js<string[]>(
      `JSON.parse(sessionStorage.getItem("ama-buffers")).recent`,
    ),
  ).toContain("/");

  // Alone on the overview, the window starts at the top, not at a place
  // that the tab kept, as at a reload.
  await press("C-x 1");
  await press("n n");
  await js("location.reload()");
  await overviewShows("1");
  await until(`${rootIn("1")}.querySelector("#rows .selected")`);
  await press("n");
  await press("C-x k");
  await until(`!${rootIn("1")}.querySelector("#rows .selected")`);
  await overviewShows("1");
  await nextFrames();
  expect(await selectedIn("1")).toEqual([]);
});

test("C-x b's overview in a window that never showed it takes no other window's filters, and C-o's new window takes its window's", async () => {
  // C-o from one window splits, and the new window keeps a copy of the
  // overview's filters for its way back.
  await search("thr");
  await press("n n");
  await press("C-o");
  await until(`!!${rootIn("2")}?.classList.contains("conversation")`);
  // The window starts in its list, where q goes back.
  await press("C-x o");
  await press("q");
  await overviewShows("2");
  expect((await overviewIn("2")).search).toBe("thr");

  // A window that never showed the overview.
  await load(new URL(conversation, base).href);
  await blocksIn("1");
  await until(`document.activeElement?.matches("#dock textarea")`);
  await press("ESC");
  await press("C-x 3");
  await blocksIn("2");
  await follow("/?search=thr", "2");
  await overviewShows("2");
  await press("C-x b");
  await until(`document.getElementById("palette").open`);
  await type("Overview");
  await press("RET");
  await overviewShows("1");
  expect((await overviewIn("1")).search).toBe("");
  expect((await overviewIn("2")).search).toBe("thr");
});

test("a load of /?machine=… keeps the machine and workspace filters once the state comes", async () => {
  const query = "?machine=local&workspace=local%3Awin";
  await load(new URL(`/${query}`, base).href);
  await overviewShows("1");
  // The stream's first change.
  await until(`document.querySelector("#rows tr[data-key^='agent ']")`);
  await nextFrames();
  expect(await js<string>("location.search")).toContain("machine=local");
  expect(await js<string>("location.search")).toContain("workspace=local");
});

test("a link with a query and a reload of two windows write no settings to localStorage, and a change by hand writes only itself", async () => {
  const saved = () =>
    js<Record<string, unknown>>(
      `JSON.parse(localStorage.getItem("herdr-dashboard-view") ?? "{}")`,
    );
  await js(
    `localStorage.setItem("herdr-dashboard-view", JSON.stringify({ ...JSON.parse(localStorage.getItem("herdr-dashboard-view") ?? "{}"), sort: "status" }))`,
  );
  const before = await saved();
  await cdp("Page.navigate", {
    url: new URL("/?show=all&sort=date-asc", base).href,
  });
  await until(`location.search.includes("sort=date-asc")`);
  await overviewShows("1");
  expect(await saved()).toEqual(before);

  await press("C-x 3");
  await overviewShows("2");
  await press("C-x o");
  await press("t c");
  await until(`${rootIn("2")}.classList.contains("compact")`);
  const changed = await saved();
  expect(changed).toEqual({ ...before, compact: true });
  await js("location.reload()");
  await overviewShows("1");
  await overviewShows("2");
  await nextFrames();
  expect(await saved()).toEqual(changed);
});

// The test server answers over HTTP/1.1 on 127.0.0.1, where Chrome opens at
// most six connections per host, and each event stream holds one: the
// frame's /api/events and one live stream per conversation buffer, which
// all windows on it share. Robert's browsers reach the server over HTTP/2 at
// the tailnet address, without that limit. So the
// checks keep to at most four conversations, five streams, which leave a
// connection for every other request.
test("four windows on four conversations hold five streams, and leave a connection for other requests", async () => {
  await cdp("Page.enable");
  const { identifier } = await cdp<{ identifier: string }>(
    "Page.addScriptToEvaluateOnNewDocument",
    { source: TRACK },
  );
  try {
    await load(new URL(conversation, base).href);
    await blocksIn("1");
  } finally {
    await cdp("Page.removeScriptToEvaluateOnNewDocument", { identifier });
    await cdp("Page.disable");
  }
  await press("ESC");
  // Each new window follows a link to another conversation.
  for (const [i, address] of plain.entries()) {
    const id = String(i + 2);
    await press("C-x 3");
    await blocksIn(id);
    await js(`(() => {
      const link = document.createElement("a");
      link.href = ${JSON.stringify(address)};
      ${win(id)}.querySelector(".buffer").append(link);
      link.click();
    })()`);
    await waitFor(
      async () => (await openStreams()) === i + 3,
      `${i + 3} streams`,
    );
  }
  expect(
    await js<number>(`fetch("/api/agents").then((res) => res.status)`),
  ).toBe(200);
  const at = { x: WIDTH - 100, y: HEIGHT / 2, button: "left", clickCount: 1 };
  await cdp("Input.dispatchMouseEvent", { ...at, type: "mousePressed" });
  await cdp("Input.dispatchMouseEvent", { ...at, type: "mouseReleased" });
  // Each split put its new window next to window 1, so window 2 is last.
  // The page takes the click in its own time, which load can stretch.
  await waitFor(async () => (await activeWindow()) === "2", "window 2 active");
});

test("four windows on one conversation hold one stream of it, and leave connections for other requests", async () => {
  await cdp("Page.enable");
  const { identifier } = await cdp<{ identifier: string }>(
    "Page.addScriptToEvaluateOnNewDocument",
    { source: TRACK },
  );
  try {
    await load(new URL(conversation, base).href);
    await blocksIn("1");
  } finally {
    await cdp("Page.removeScriptToEvaluateOnNewDocument", { identifier });
    await cdp("Page.disable");
  }
  await press("ESC");
  for (const id of ["2", "3", "4"]) {
    await press("C-x 3");
    await blocksIn(id);
  }
  expect(await openStreams()).toBe(2);
  // A request still gets through, and so do the keys of another window.
  expect(
    await js<number>(`fetch("/api/agents").then((res) => res.status)`),
  ).toBe(200);
  const at = { x: WIDTH - 100, y: HEIGHT / 2, button: "left", clickCount: 1 };
  await cdp("Input.dispatchMouseEvent", { ...at, type: "mousePressed" });
  await cdp("Input.dispatchMouseEvent", { ...at, type: "mouseReleased" });
  // Each split put its new window next to window 1, so window 2 is last.
  // The page takes the click in its own time, which load can stretch.
  await waitFor(async () => (await activeWindow()) === "2", "window 2 active");
  const last = await selectedIn("2");
  await press("M-<");
  expect(await selectedIn("2")).not.toEqual(last);
});

test("C-M-v and C-M-S-v scroll the other window from any window or text field without moving focus", async () => {
  await load(new URL(conversation, base).href);
  await blocksIn("1");
  await press("ESC");

  // With only one window, C-M-v says there is no other window.
  await press("C-M-v");
  await until(
    `document.getElementById("echo")?.textContent?.includes("no other window")`,
  );

  // Split side by side so window 2 also shows the long conversation, and move
  // window 2 to its top so C-M-v has room to scroll down.
  await press("C-x 3");
  await blocksIn("2");
  await press("C-x o");
  await waitFor(async () => (await activeWindow()) === "2", "window 2 active");
  const w2Start = await js<number>(`${rootIn("2")}.scrollTop`);
  await press("M-<");
  await until(`${rootIn("2")}.scrollTop < ${w2Start}`);
  const w2Top = await js<number>(`${rootIn("2")}.scrollTop`);

  // Go back to window 1, focus its prompt box, and scroll window 2 down and up.
  await press("C-x o");
  await waitFor(async () => (await activeWindow()) === "1", "window 1 active");
  await press("RET");
  await until(
    `${rootIn("1")}?.contains(document.activeElement) && document.activeElement?.tagName === "TEXTAREA"`,
  );
  // Let the prompt box's focus layout/resize settle before sampling scrollTop.
  await js(
    `new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`,
  );
  const w1Before = await js<number>(`${rootIn("1")}.scrollTop`);

  await press("C-M-v");
  await until(`${rootIn("2")}.scrollTop > ${w2Top}`);
  const w2AfterDown = await js<number>(`${rootIn("2")}.scrollTop`);
  expect(w2AfterDown).toBeGreaterThan(w2Top);
  // Active window, prompt focus, and window 1's scroll stay untouched.
  expect(await activeWindow()).toBe("1");
  expect(
    await js<boolean>(
      `${rootIn("1")}?.contains(document.activeElement) && document.activeElement?.tagName === "TEXTAREA"`,
    ),
  ).toBe(true);
  expect(await js<number>(`${rootIn("1")}.scrollTop`)).toBe(w1Before);

  // C-M-S-v scrolls window 2 back up, still keeping prompt focus in window 1.
  await press("C-M-S-v");
  await until(`${rootIn("2")}.scrollTop < ${w2AfterDown}`);
  expect(await activeWindow()).toBe("1");
  expect(
    await js<boolean>(
      `${rootIn("1")}?.contains(document.activeElement) && document.activeElement?.tagName === "TEXTAREA"`,
    ),
  ).toBe(true);
});
