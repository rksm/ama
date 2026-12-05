// Browser check of the buffers of the frame's windows (src/page/frame.ts,
// buffers.ts, buffer-menu.ts, BRIEF.org, "Frame and buffers") in headless Chrome: the
// buffer menu and its order, the other window, each window's previous and
// next buffers with Back and Forward, the places, a reload, and kill.
// `just keys` runs it with the other key checks. It runs a session of fake
// agents of its own (test/fake-session.ts), and closed agents whose records
// it writes.

import {
  afterAll,
  beforeAll,
  beforeEach,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { ClosedEntry } from "../src/server/closed.ts";
import { record } from "../src/server/fixtures/record.ts";
import { agentOf } from "../src/server/records.ts";
import {
  js,
  load,
  press,
  startChrome,
  startTestDashboard,
  stopChrome,
  text,
  type,
  until,
} from "./browser.ts";
import { CHECK_MS, fakeSession, waitFor } from "./fake-session.ts";

const session = fakeSession("keys");

setDefaultTimeout(CHECK_MS);

const PI_SESSION = join(
  import.meta.dir,
  "..",
  "src",
  "conversation",
  "fixtures",
  "pi",
  "session.jsonl",
);
const DAY = 24 * 60 * 60 * 1000;

/** A closed agent `id`, which closed `days` ago, with a Pi conversation to read. */
async function closed(id: string, days: number): Promise<ClosedEntry> {
  const closedAt = Date.now() - days * DAY;
  const closed = record({
    id,
    session: session.name,
    name: id,
    cwd: "/tmp",
    workspace: { id: "gone", name: "gone", folder: "/tmp" },
    activity: "closed",
    harness: "pi",
    conversation: {
      source: "ama:pi",
      agent: "pi",
      kind: "path",
      value: PI_SESSION,
      configDir: "",
    },
    closed: {
      at: closedAt,
      by: "request",
      reason: "closed on request",
      turn: false,
      call: null,
    },
  });
  await session.closedRecord(closed);
  return {
    closedAt,
    target: "local",
    machine: "local",
    record: agentOf(closed),
    workspaceLabel: "gone",
    labels: [],
    summary: null,
    manualStatus: null,
    lastActivity: null,
    outdated: false,
  };
}

let dashboard: Awaited<ReturnType<typeof startTestDashboard>> | undefined;
let base = "";
/** The addresses of the open agents' conversations, by name. */
const agents = { one: "", two: "", leaving: "" };

beforeAll(async () => {
  await session.start();
  mkdirSync(join(session.dir, "state"));
  const entries = [
    await closed("recent", 1),
    { ...(await closed("old", 8)), id: "archived-old" },
  ];
  await Bun.write(
    join(session.dir, "state", "closed.json"),
    JSON.stringify(entries),
  );
  const workspace = await session.workspace("buf", "buf", "/tmp");
  for (const name of ["one", "two", "leaving"] as const)
    agents[name] =
      `/agents/local/${encodeURIComponent(await session.agent(name, workspace))}`;
  dashboard = await startTestDashboard(session);
  base = dashboard.url.href;
  await startChrome(join(session.dir, "chrome"), dashboard.url.origin);
}, 60_000);

afterAll(async () => {
  await stopChrome();
  await dashboard?.stop();
  await session.stop();
}, 30_000);

// ---------------------------------------------------------------------------
// Reading and driving the windows

/** A window's element, as a JS expression. */
const win = (id: string) =>
  `document.querySelector('.window[data-window="${id}"]')`;
/** The path of each window's buffer, by the window's ID, from the saved layout. */
const PATHS = `(() => {
  const paths = {};
  const walk = (node) => "split" in node
    ? node.children.forEach((child) => walk(child.node))
    : (paths[node.id] = new URL(node.address, location.href).pathname);
  walk(JSON.parse(sessionStorage.getItem("ama-layout")));
  return paths;
})()`;
const windows = () => js<Record<string, string>>(PATHS);
const activeWindow = () =>
  js<string>(`document.querySelector(".window.active").dataset.window`);
/** Makes a window active, as a click into it does. */
const activate = (id: string) =>
  js(
    `${win(id)}.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }))`,
  );
/** Waits until the window `id` shows the buffer of `path`, with its content. */
async function showing(id: string, path: string): Promise<void> {
  const kind =
    path === "/"
      ? "overview"
      : path === "/closed"
        ? "recently-closed"
        : "conversation";
  await until(
    `${PATHS}[${JSON.stringify(id)}] === ${JSON.stringify(path)} && !!${win(id)}?.querySelector(":scope > .buffer.${kind}")`,
  );
  if (kind !== "conversation")
    await until(`${win(id)}.querySelectorAll("#rows tr[data-key]").length > 0`);
}
/** The label of the active (selected) entry in the open palette. */
const activeEntry = () =>
  js<string>(
    `document.querySelector("#palette-list li[aria-selected=true] .label").firstChild.textContent`,
  );
/** The labels of the open palette's entries, in their order. */
const entries = () =>
  js<string[]>(
    `[...document.querySelectorAll("#palette-list li .label")].map((l) => l.firstChild.textContent)`,
  );
/** The open palette's sections: each one's heading and its entries' labels. */
const sections = () =>
  js<[string, string[]][]>(
    `[...document.querySelectorAll("#palette-list > li.section")].map((s) => [s.querySelector(".heading").textContent, [...s.querySelectorAll(".label")].map((l) => l.firstChild.textContent)])`,
  );
/** What the entry with the label `label` shows besides it: its chip, its aside, and its tag. */
const entryParts = (label: string) =>
  js<(string | null)[]>(
    `(() => {
      const li = [...document.querySelectorAll("#palette-list li[role=option]")].find((li) => li.querySelector(".label").firstChild.textContent === ${JSON.stringify(label)});
      return [".chip", ".aside", ".tag"].map((part) => li?.querySelector(part)?.textContent ?? null);
    })()`,
  );
/**
 * Opens the menu of `keys`, and waits for the closed agents, which join it
 * when GET /api/closed answers.
 */
async function openMenu(keys: string): Promise<void> {
  await press(keys);
  await until(`document.getElementById("palette").open`);
  await waitFor(
    async () => (await entries()).includes("gone · recent"),
    "the closed agents",
  );
}
/** Picks the buffer whose entry matches `words` from the menu of `keys`. */
async function pick(keys: string, words: string): Promise<void> {
  await openMenu(keys);
  await type(words);
  await press("RET");
  await until(`!document.getElementById("palette").open`);
}
/** The data-keys of the selected items in a window. */
const selectedIn = (id: string) =>
  js<string[]>(
    `[...${win(id)}.querySelectorAll(".selected")].map((el) => el.dataset.key)`,
  );

/** Selects the first agent's row of the overview in the window `id`. */
async function selectAgentIn(id: string): Promise<void> {
  for (let i = 0; i < 5; i++) {
    await press("n");
    const header = await js<boolean>(
      `${win(id)}.querySelector("#rows .selected")?.hasAttribute("data-header") ?? true`,
    );
    if (!header) return;
  }
  throw new Error("no agent row to select");
}

beforeEach(async () => {
  await load(base);
  await showing("1", "/");
});

// ---------------------------------------------------------------------------
// The buffer menu

test("C-x i lists the agents as the buffer menu does, and inserts the marked ones as agent links at the prompt selection", async () => {
  await load(new URL(agents.one, base).href);
  const box = 'document.querySelector("#dock textarea")';
  await until(`document.activeElement === ${box}`);
  await type("See THIS first");
  await js(`${box}.setSelectionRange(4, 8)`);
  await press("C-x i");
  // Every closed agent, also one that closed more than 7 days ago.
  await waitFor(
    async () => (await entries()).includes("gone · old"),
    "older closed agents",
  );
  expect(await entryParts("buf · two")).toEqual([
    "Not summarized",
    "local",
    null,
  ]);
  expect(await entryParts("gone · old")).toEqual([
    "Closed",
    "local · 8 d",
    null,
  ]);
  await type("two");
  await press("C-SPC");
  await press("C-a C-k");
  await type("old");
  await press("C-SPC RET");
  await until(`document.activeElement === ${box}`);
  expect(await js<string>(`${box}.value`)).toBe(
    "See [buf · two](ama:local:two), [gone · old](ama:local:old) first",
  );
  await press("C-x i");
  await type("buf one");
  await press("RET");
  expect(await js<string>(`${box}.value`)).toContain(
    "[buf · one](ama:local:one)",
  );
});

test("C-x b and s-t list the buffers in sections, the ones shown before in Recent with the shown last, and show the pick in this window", async () => {
  await pick("C-x b", "buf one");
  await showing("1", agents.one);
  expect(await js<string>("location.pathname")).toBe(agents.one);
  await openMenu("s-t");
  // The overview showed before, and the agent shows now. The others never
  // showed, so each is in its kind's section. Closed agents of the last 7
  // days only.
  expect(await sections()).toEqual([
    ["Recent", ["Overview", "buf · one"]],
    ["Agents", ["buf · leaving", "buf · two"]],
    [
      "Pages",
      ["Recently closed", "Stats", "Quota", "Search", "Notes", "Old notes"],
    ],
    ["Closed", ["gone · recent"]],
  ]);
  expect(await entryParts("buf · one")).toEqual([
    "Not summarized",
    "local",
    "shown",
  ]);
  expect(await entryParts("Overview")).toEqual(["Page", null, null]);
  expect(await entryParts("gone · recent")).toEqual([
    "Closed",
    "local · 1 d",
    null,
  ]);
  // The active window's current buffer starts selected.
  expect(await activeEntry()).toBe("buf · one");
  await press("ESC");

  // A closed agent's conversation starts selected once the closed agents join,
  // and with two windows the active window's buffer starts selected.
  await pick("C-x b", "gone recent");
  await showing("1", "/closed/local/recent");
  await openMenu("C-x b");
  expect(await activeEntry()).toBe("gone · recent");
  await press("ESC");
  await press("C-x 3");
  await pick("C-x b", "Overview");
  await showing("1", "/");
  await openMenu("C-x b");
  expect(await activeEntry()).toBe("Overview");
  await press("ESC");
  await activate("2");
  await openMenu("C-x 4 b");
  expect(await activeEntry()).toBe("gone · recent");
  await press("ESC");
  await activate("1");
  await pick("s-t", "gone recent");
  await showing("1", "/closed/local/recent");
  expect(await windows()).toEqual({
    "1": "/closed/local/recent",
    "2": "/closed/local/recent",
  });
});

test("typed words narrow the buffer menu in its sections, hide the empty ones, mark what they match, and a pick comes from any section", async () => {
  await openMenu("C-x b");
  await type("recent");
  expect(await sections()).toEqual([
    ["Pages", ["Recently closed"]],
    ["Closed", ["gone · recent"]],
  ]);
  expect(
    await js<string[]>(
      `[...document.querySelectorAll("#palette-list mark")].map((m) => m.textContent)`,
    ),
  ).toEqual(["Recent", "recent"]);
  // C-n goes on into the next section.
  await press("C-n");
  await press("RET");
  await showing("1", "/closed/local/recent");
  // From Agents, Pages, and Recent.
  await pick("C-x b", "buf two");
  await showing("1", agents.two);
  await pick("C-x b", "Recently closed");
  await showing("1", "/closed");
  await openMenu("C-x b");
  expect((await sections())[0]).toEqual([
    "Recent",
    ["buf · two", "gone · recent", "Overview", "Recently closed"],
  ]);
  await type("buf two");
  await press("RET");
  await showing("1", agents.two);
});

test("→ and ← go to the first entry of the next and the previous section, and in a list without sections move the cursor", async () => {
  const cursor = () =>
    js<number>(`document.querySelector("#palette input").selectionStart`);
  await openMenu("C-x b");
  await type("recent");
  expect(await sections()).toEqual([
    ["Pages", ["Recently closed"]],
    ["Closed", ["gone · recent"]],
  ]);
  await press("<right>");
  expect(await activeEntry()).toBe("gone · recent");
  // The last section stays, and the field's cursor too.
  await press("<right>");
  expect(await activeEntry()).toBe("gone · recent");
  expect(await cursor()).toBe(6);
  await press("<left>");
  expect(await activeEntry()).toBe("Recently closed");
  await press("<left>");
  expect(await activeEntry()).toBe("Recently closed");
  await press("C-g");
  await press("M-x");
  await until(`document.getElementById("palette").open`);
  await type("ab");
  await press("<left>");
  expect(await cursor()).toBe(1);
  await press("C-g");
});

test("the buffer menu opens at once, the closed agents join it when they come, and a late answer opens nothing over another list", async () => {
  // GET /api/closed answers 1.5 s late.
  await js(`(() => {
    const real = window.fetch;
    window.fetch = (input, init) =>
      String(input).startsWith("/api/closed")
        ? new Promise((done) => setTimeout(done, 1500)).then(() => real(input, init))
        : real(input, init);
  })()`);
  const active = () =>
    js<string>(
      `document.getElementById(document.getElementById("palette-input").getAttribute("aria-activedescendant"))?.querySelector(".label").firstChild.textContent`,
    );
  await press("C-x b");
  await until(`document.getElementById("palette").open`);
  expect(await entries()).toContain("buf · one");
  expect(await entries()).not.toContain("gone · recent");
  await type("o");
  await press("C-n");
  const picked = await active();
  await waitFor(
    async () => (await entries()).includes("gone · recent"),
    "the closed agent",
  );
  expect(
    await js<string>(`document.getElementById("palette-input").value`),
  ).toBe("o");
  expect(await active()).toBe(picked);
  await press("ESC");

  await press("C-x b");
  await until(`document.getElementById("palette").open`);
  await press("ESC");
  await press("M-x");
  await until(`document.getElementById("palette").open`);
  await Bun.sleep(2_000);
  expect(
    await js<string>(`document.getElementById("palette-input").placeholder`),
  ).toBe("M-x");
  await press("ESC");
});

test("a pick in the buffer menu keeps the arguments that the window's lists hold for the buffer", async () => {
  await load(new URL("/closed?search=recent", base).href);
  await showing("1", "/closed");
  await pick("C-x b", "buf one");
  await showing("1", agents.one);
  await pick("C-x b", "Recently closed");
  await showing("1", "/closed");
  expect(await js<string>("location.search")).toBe("?search=recent");
});

test("the buffer menu's late error shows only while the menu does", async () => {
  // GET /api/closed fails 1 s late.
  await js(`(() => {
    const real = window.fetch;
    window.fetch = (input, init) =>
      String(input).startsWith("/api/closed")
        ? new Promise((done) => setTimeout(done, 1000)).then(() => new Response("{}", { status: 500 }))
        : real(input, init);
  })()`);
  const echoed = () => text("#echo");
  await press("C-x b");
  await until(`document.getElementById("palette").open`);
  await press("ESC");
  await press("M-x");
  await until(`document.getElementById("palette").open`);
  await Bun.sleep(1_500);
  expect(await echoed()).toBe("");
  await press("ESC");
  // While the menu shows, the error says why it lists no closed agent.
  await press("C-x b");
  await until(`document.getElementById("palette").open`);
  await waitFor(
    async () =>
      (await echoed())?.startsWith("The menu lists no closed agents") ?? false,
    "the error",
  );
  await press("ESC");
});

test("C-x 4 b shows the pick in the other window and goes there, and C-o shows a row's conversation there and stays", async () => {
  // C-o on the overview splits, and the row stays selected.
  await selectAgentIn("1");
  const row = await selectedIn("1");
  expect(row.length).toBe(1);
  await press("C-o");
  await until(`document.querySelectorAll(".windows > .window").length === 2`);
  expect(await activeWindow()).toBe("1");
  expect(await selectedIn("1")).toEqual(row);
  expect(await js<string>("location.pathname")).toBe("/");
  await until(`!!${win("2")}.querySelector(".buffer.conversation")`);

  // C-x 4 b goes to the other window, which a split made before.
  await pick("C-x 4 b", "Recently closed");
  await showing("2", "/closed");
  expect(await activeWindow()).toBe("2");
  expect(await js<string>("location.pathname")).toBe("/closed");

  // C-o on the Recently closed page shows the closed agent in the other
  // window, the overview's.
  await until(
    `${win("2")}.querySelectorAll("#rows tr.agent[data-key]").length > 0`,
  );
  await press("n n");
  await press("C-o");
  await showing("1", "/closed/local/recent");
  expect(await activeWindow()).toBe("2");
  expect(await selectedIn("2")).toEqual(["local:recent"]);

  // With one window, C-x 4 b splits.
  await press("C-x 1");
  await pick("C-x 4 b", "buf two");
  await showing("3", agents.two);
  expect(await windows()).toEqual({ "2": "/closed", "3": agents.two });
  expect(await activeWindow()).toBe("3");
});

// ---------------------------------------------------------------------------
// Each window's buffers

test("each window steps through its own buffers with C-x ←, C-x →, Back, and Forward, and the address bar follows the active window", async () => {
  await pick("C-x b", "buf two");
  await showing("1", agents.two);
  await pick("C-x b", "buf one");
  await showing("1", agents.one);
  // The copy keeps the window's buffers.
  await press("C-x 3");
  await activate("2");
  await pick("C-x b", "Recently closed");
  await showing("2", "/closed");

  await js("history.back()");
  await showing("2", agents.one);
  await js("history.back()");
  await showing("2", agents.two);
  expect(await js<string>("location.pathname")).toBe(agents.two);
  expect((await windows())["1"]).toBe(agents.one);
  await js("history.forward()");
  await showing("2", agents.one);
  await press("C-x <left>");
  await showing("2", agents.two);
  await press("C-x <right>");
  await showing("2", agents.one);
  await press("C-x <right>");
  await showing("2", "/closed");
  await press("C-x <right>");
  expect(await text("#echo")).toBe("No next buffer in this window");
  await press("C-x <left>");
  await showing("2", agents.one);
  await press("C-x <left>");
  await showing("2", agents.two);

  // The other window kept its buffers.
  await activate("1");
  await until(`location.pathname === ${JSON.stringify(agents.one)}`);
  await press("C-x <left>");
  await showing("1", agents.two);
  await press("C-x <left>");
  await showing("1", "/");
  await press("C-x <left>");
  expect(await text("#echo")).toBe("No previous buffer in this window");

  // A buffer of an inactive window goes to another address in its own
  // window, as a late answer would.
  await js(`(() => {
    const link = document.createElement("a");
    link.href = "/closed";
    ${win("2")}.querySelector(".buffer main").append(link);
    link.click();
  })()`);
  await showing("2", "/closed");
  expect(await activeWindow()).toBe("1");
  expect(await js<string>("location.pathname")).toBe("/");
});

test("a reload keeps each window's buffers and places, and a split's copy starts at its window's place", async () => {
  await selectAgentIn("1");
  await press("n");
  const row = await selectedIn("1");
  expect(row.length).toBe(1);
  await press("C-x 3");
  await showing("2", "/");
  expect(await selectedIn("2")).toEqual(row);
  await press("C-x 1");

  // The place of a buffer that no window shows.
  await pick("C-x b", "buf one");
  await showing("1", agents.one);
  await press("C-x <left>");
  await showing("1", "/");
  expect(await selectedIn("1")).toEqual(row);

  await press("C-x <right>");
  await showing("1", agents.one);
  await js("location.reload()");
  await showing("1", agents.one);
  await js("history.back()");
  await showing("1", "/");
  expect(await selectedIn("1")).toEqual(row);
  await press("C-x <right>");
  await showing("1", agents.one);
});

test("C-x k kills the buffer in each window that shows it, and the tab forgets it", async () => {
  await pick("C-x b", "buf one");
  await showing("1", agents.one);
  await press("C-x 3");
  await activate("2");
  await pick("C-x b", "Recently closed");
  await showing("2", "/closed");
  await pick("C-x b", "buf one");
  await showing("2", agents.one);
  await press("C-x k");
  await showing("1", "/");
  await showing("2", "/closed");
  expect(await js<string>("location.pathname")).toBe("/closed");
  // The killed buffer is no recent one any more, and the buffers that the
  // windows show go last.
  await openMenu("C-x b");
  expect((await sections())[0]).toEqual([
    "Recent",
    ["Recently closed", "Overview"],
  ]);
  await press("ESC");
  expect(
    await js<string[]>(
      `JSON.parse(sessionStorage.getItem("ama-buffers")).recent`,
    ),
  ).toEqual(["/closed", "/"]);
  // Nor is it in a window's previous buffers.
  await press("C-x <left>");
  await showing("2", "/");
});

test("when an agent closes, each window that shows it shows its previous buffer", async () => {
  await pick("C-x b", "buf leaving");
  await showing("1", agents.leaving);
  await press("C-x 3");
  await activate("2");
  await pick("C-x b", "Recently closed");
  await showing("2", "/closed");
  await pick("C-x b", "buf leaving");
  await showing("2", agents.leaving);
  // The conversation's mount puts the focus in its prompt box.
  await until(`document.activeElement?.matches("#dock textarea")`);
  await press("ESC");
  await press("k");
  await until(`document.getElementById("close-dialog").open`);
  await press("y");
  await showing("1", "/");
  await showing("2", "/closed");
  expect(await js<string>("location.pathname")).toBe("/closed");
});

test("an agent that closes while no window shows it leaves the windows' lists", async () => {
  const address = `/agents/local/${encodeURIComponent(await session.agent("closing", "buf"))}`;
  const row = `[...${win("1")}.querySelectorAll("#rows tr[data-key]")].find((tr) => tr.textContent.includes("closing"))`;
  await until(`!!${row}`);
  await pick("C-x b", "buf closing");
  await showing("1", address);
  await press("C-x <left>");
  await showing("1", "/");
  // Close it on the overview, while its buffer is only the next one. The
  // overview selected its row, since the window came from its conversation.
  await until(`${row}?.classList.contains("selected")`);
  await press("k");
  await until(`document.getElementById("close-dialog").open`);
  await press("y");
  await until(`!${row}`);
  await press("C-x <right>");
  expect(await text("#echo")).toBe("No next buffer in this window");
  await showing("1", "/");
});

test("s-T and C-T open the overview in a new tab", async () => {
  await js(
    `window.opened = []; window.open = (...args) => { window.opened.push(args); }`,
  );
  await press("s-T");
  await press("C-T");
  expect(await js<unknown[]>("window.opened")).toEqual([
    ["/", "_blank", "noopener"],
    ["/", "_blank", "noopener"],
  ]);
});
