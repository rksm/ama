// Browser check of two windows on one conversation (src/page/conversation.ts,
// BRIEF.org, "Frame and buffers") in headless Chrome: the windows share the buffer, with
// its stream, its entries, its older pages, and its folds, and each keeps its
// own selection, scroll, follow of the bottom, and block editor. `just keys`
// runs it with the other key checks. It runs a session of fake agents of its
// own (test/fake-session.ts); one of them has a Claude transcript that the
// check writes, of three pages, so that older pages load, with a model and a
// context that its mode line shows. It also checks that the mode line takes
// one line wherever it fits, in a window of each width.

import {
  afterAll,
  beforeAll,
  beforeEach,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentsJson } from "../src/view/view.ts";
import {
  cdp,
  js,
  load,
  openStreams,
  openTab,
  press,
  rootIn,
  splitWindow,
  startChrome,
  startTestDashboard,
  stopChrome,
  TRACK,
  type,
  until,
  untilClipboard,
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
const user = (content: unknown, extra = {}) =>
  line({ type: "user", message: { role: "user", content }, ...extra });
const reply = (text: string) =>
  line({
    type: "assistant",
    message: {
      role: "assistant",
      content: [{ type: "text", text }],
      stop_reason: "end_turn",
    },
  });
/** A tool call and its result. */
const call = (id: string, name: string) =>
  line({
    type: "assistant",
    message: {
      role: "assistant",
      content: [{ type: "tool_use", id, name, input: { command: "ls" } }],
      stop_reason: "tool_use",
    },
  }) + user([{ type: "tool_result", tool_use_id: id, content: "a b" }]);

/**
 * The lines of Claude's task list and its background tasks, which end, from
 * the tasks fixture (src/conversation/tasks.test.ts).
 */
const TASKS = readFileSync(
  join(import.meta.dir, "../src/conversation/fixtures/claude/tasks.jsonl"),
  "utf8",
)
  .split("\n")
  .slice(0, 16)
  .map((l) => `${l}\n`)
  .join("");

/**
 * The tasks, then 300 prompts with their replies, then a call, a run of two
 * calls, and a reply. A page reads at least 1 MB from the end (src/conversation/read.ts),
 * so each prompt's line carries 10 kB that the parser leaves out: the
 * conversation then takes three pages.
 */
const TRANSCRIPT = [
  TASKS,
  ...Array.from(
    { length: 300 },
    (_, i) =>
      user(`Prompt ${i}.`, { padding: "x".repeat(10_000) }) +
      reply([`Reply ${i}.`, "More.", "And more."].join("\n\n")),
  ),
  user("One call."),
  call("c1", "Bash"),
  user("A run."),
  call("c2", "Read"),
  call("c3", "Grep"),
  // The request names the model.
  line({
    type: "api-request",
    querySource: "repl_main_thread",
    params: { model: "claude-opus-5-5", output_config: { effort: "xhigh" } },
  }),
  reply("Last reply."),
].join("");
/** The agent's folder, which the mode line shows at its right. */
const FOLDER = join(session.dir, "herdr-dashboard");

const WIDTH = 1600;
const HEIGHT = 900;

let dashboard: Awaited<ReturnType<typeof startTestDashboard>> | undefined;
let base = "";
/** The conversation's address. */
let conversation = "";
/** The window beside window 1, on the same conversation. */
let other = "";
/** Two fake agents without a transcript, whose conversations open beside it. */
let two = "";
let three = "";

beforeAll(async () => {
  await session.start();
  mkdirSync(TRANSCRIPT_DIR, { recursive: true });
  await Bun.write(TRANSCRIPT_FILE, TRANSCRIPT);
  mkdirSync(FOLDER, { recursive: true });
  const workspace = await session.workspace(
    "shared",
    "all-my-agents dev",
    "/tmp",
  );
  const chat = await session.agent("chat", workspace, {
    name: "windows and buffers",
    folder: FOLDER,
    continue: sessionId,
    transcript: { agent: "claude", configDir: CLAUDE_DIR },
  });
  two = await session.agent("two", workspace);
  three = await session.agent("three", workspace);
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
  // Labels for the mode line, and a turn that gives the agent a context.
  const record = dashboard.store
    .state()
    .targets[0]?.agents?.find((a) => a.record.id === chat)?.record;
  if (!record) throw new Error("no agent");
  dashboard.store.applyAgentMeta("local", record.id, {
    labels: ["ama", "herdr"],
  });
  // A turn gives the agent a context, which the mode line shows.
  await session.prompt(chat, "a turn");
  await waitFor(
    () =>
      dashboard?.store
        .state()
        .targets[0]?.agents?.find((a) => a.record.id === chat)?.context != null,
    "the context",
  );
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

/** The conversation's blocks in a window, once they show. */
const blocksIn = (id: string) =>
  until(`${rootIn(id)}?.querySelectorAll("#entries > [data-key]").length >= 6`);
const blockCount = (id: string) =>
  js<number>(`${rootIn(id)}.querySelectorAll("#entries > [data-key]").length`);
/** The data-keys of the selected items in a window. */
const selectedIn = (id: string) =>
  js<string[]>(
    `[...${rootIn(id)}.querySelectorAll(".selected")].map((el) => el.dataset.key)`,
  );
const atBottom = (id: string) =>
  js<boolean>(`(() => {
    const root = ${rootIn(id)};
    return root.scrollTop + root.clientHeight >= root.scrollHeight - 40;
  })()`);
const newBelow = (id: string) =>
  js<boolean>(`!${rootIn(id)}.querySelector("#new-below").hidden`);
/** Whether a window shows a reply with the text. */
const showsReply = (id: string, text: string) =>
  until(
    `[...${rootIn(id)}.querySelectorAll("#entries .reply")].some((r) => r.textContent.includes(${JSON.stringify(text)}))`,
  );
/** Waits until the page rendered twice, so that it followed any growth. */
const nextFrames = () =>
  js(
    "new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))",
  );

// Each check starts with the conversation in window 1, which follows the
// bottom, and window 2 beside it on the same conversation.
beforeEach(async () => {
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
  other = await splitWindow();
  await blocksIn(other);
  // The keys start in window 1's list, not in its prompt box.
  await press("ESC");
});

test("two windows share the conversation's stream, a new entry shows in both, and each keeps its own selection and follow of the bottom", async () => {
  expect(await openStreams()).toBe(2);
  // Window 1 goes to its first block and stops following the bottom.
  await press("M-<");
  await waitFor(async () => !(await atBottom("1")), "window 1 off the bottom");
  const first = await selectedIn("1");
  expect(await selectedIn(other)).not.toEqual(first);

  appendFileSync(TRANSCRIPT_FILE, user("Live prompt.") + reply("Live reply."));
  await showsReply("1", "Live reply.");
  await showsReply(other, "Live reply.");
  await nextFrames();
  expect(await atBottom(other)).toBe(true);
  expect(await newBelow(other)).toBe(false);
  expect(await atBottom("1")).toBe(false);
  expect(await newBelow("1")).toBe(true);
  expect(await selectedIn("1")).toEqual(first);
  expect(await openStreams()).toBe(2);
});

test("a fold in one window shows in the other, a call's and a run's alike", async () => {
  const callIn = (id: string) =>
    `${rootIn(id)}.querySelector("#entries > details.call")`;
  const runIn = (id: string) =>
    `${rootIn(id)}.querySelector("#entries .run-toggle")`;
  expect(await js<boolean>(`${callIn(other)}.open`)).toBe(false);
  await js(`${callIn("1")}.querySelector("summary").click()`);
  await until(`${callIn(other)}.open`);
  await js(`${runIn("1")}.click()`);
  await until(`${runIn(other)}.getAttribute("aria-expanded") === "true"`);
  // The run's calls show in both windows.
  expect(await blockCount(other)).toBe(await blockCount("1"));
  // And back from the other window.
  await js(`${callIn(other)}.querySelector("summary").click()`);
  await until(`!${callIn("1")}.open`);
  await js(`${runIn(other)}.click()`);
  await until(`${runIn("1")}.getAttribute("aria-expanded") === "false"`);
});

test("older pages that one window loads show in the other, and each window's view stays still", async () => {
  const before = await blockCount(other);
  // Robert scrolls window 1 up with the wheel, which stops its following,
  // and then near the first loaded block, whose top comes into reach.
  const at = { x: 400, y: HEIGHT / 2 };
  await cdp("Input.dispatchMouseEvent", {
    type: "mouseWheel",
    ...at,
    deltaX: 0,
    deltaY: -200,
  });
  await waitFor(async () => !(await atBottom("1")), "window 1 off the bottom");
  const lastTop = (id: string) =>
    js<number>(`(() => {
      const root = ${rootIn(id)};
      const blocks = root.querySelectorAll("#entries > [data-key]:not([hidden])");
      return blocks[blocks.length - 1].getBoundingClientRect().top - root.getBoundingClientRect().top;
    })()`);
  const otherLast = await lastTop(other);
  // The scroll comes right after the wheel, so it counts as Robert's own and
  // the page's scroll listener may stop it at the gap's marker (stopAtGap).
  // The block's place counts once that listener ran, before the load.
  const anchor = await js<{ key: string; top: number }>(`new Promise((done) => {
    const root = ${rootIn("1")};
    const block = root.querySelector("#entries > [data-key]");
    root.addEventListener("scroll", () => done({
      key: block.dataset.key,
      top: block.getBoundingClientRect().top - root.getBoundingClientRect().top,
    }), { once: true });
    root.scrollTop += block.getBoundingClientRect().top - root.getBoundingClientRect().top - 300;
  })`);
  await waitFor(
    async () => (await blockCount("1")) > before,
    "the older page in window 1",
  );
  await nextFrames();
  await nextFrames();
  expect(await blockCount(other)).toBe(await blockCount("1"));
  // The gap's marker above the block changes by a few pixels while its load
  // starts, as with stopAtGap's EDGE. A view that did not stay still would
  // move by the older page's height, thousands of pixels.
  const moved = await js<number>(`(() => {
    const root = ${rootIn("1")};
    const block = root.querySelector('#entries > [data-key="${anchor.key}"]');
    return block.getBoundingClientRect().top - root.getBoundingClientRect().top;
  })()`);
  expect(Math.abs(moved - anchor.top)).toBeLessThanOrEqual(6);
  expect(await atBottom(other)).toBe(true);
  expect(await lastTop(other)).toBe(otherLast);
});

test("a task's output that one window opens shows in both, and loads once", async () => {
  const task = (id: string) =>
    `${rootIn(id)}.querySelector('#tasks .bg-task[data-id="bjchmya29"]')`;
  await until(`${task("1")} && ${task(other)}`);
  const loads = () =>
    js<number>(
      `performance.getEntriesByType("resource").filter((e) => e.name.includes("/background?id=")).length`,
    );
  await js("performance.clearResourceTimings()");
  await js(`${task("1")}.querySelector("summary").click()`);
  for (const id of ["1", other])
    await until(
      `${task(id)}.open && ${task(id)}.querySelector(".output").textContent !== "Loading…"`,
    );
  await Bun.sleep(300);
  expect(await loads()).toBe(1);
});

test("an edit in one window leaves the other window's text as it is", async () => {
  await press("M->");
  const [key = ""] = await selectedIn("1");
  const markdownIn = (id: string) =>
    `${rootIn(id)}.querySelector('#entries > [data-key="${key}"] > .markdown')`;
  const text = await js<string>(`${markdownIn(other)}.textContent`);
  await press("e");
  await until(`${rootIn("1")}.querySelector(".block-editor")`);
  await type("Changed ");
  // The editor opens with the cursor where the rendered block had it, here
  // at the block's end after M->, so the typed text lands there.
  await until(
    `${rootIn("1")}.querySelector(".block-editor textarea").value.includes("Changed ")`,
  );
  expect(
    await js<boolean>(`!!${rootIn(other)}.querySelector(".block-editor")`),
  ).toBe(false);
  expect(await js<boolean>(`${markdownIn(other)}.hidden`)).toBe(false);
  expect(await js<string>(`${markdownIn(other)}.textContent`)).toBe(text);
  await press("ESC");
  await until(`!${rootIn("1")}.querySelector(".block-editor")`);
  expect(await js<string>(`${markdownIn("1")}.textContent`)).toBe(text);
});

test("a window that closes leaves the other one working on the stream", async () => {
  await press("C-x 0");
  expect(
    await js<string[]>(
      `[...document.querySelectorAll(".windows > .window")].map((w) => w.dataset.window)`,
    ),
  ).toEqual([other]);
  expect(await openStreams()).toBe(2);
  appendFileSync(
    TRANSCRIPT_FILE,
    user("After the close.") + reply("Still here."),
  );
  await showsReply(other, "Still here.");
  expect(await atBottom(other)).toBe(true);
});

// ---------------------------------------------------------------------------
// The mode line

/** The steps of fitBar, in their order (FIT_STEPS in conversation.ts). */
const STEPS = [
  "tokens",
  "context",
  "gauge",
  "folder",
  "workspace",
  "effort",
  "model",
  "labels",
  "status",
  "cache",
  "name",
];

/**
 * How the mode line of a window fits: how many steps of fitBar it took,
 * whether they are the first ones, whether its facts take a second line,
 * and for each count of steps whether the line would not hold at it. The
 * check takes each count for a moment and puts the shown one back.
 */
const barIn = (id: string) =>
  js<{
    taken: number;
    inOrder: boolean;
    twoLines: boolean;
    wraps: boolean[];
  }>(`(() => {
    const line = ${rootIn(id)}.querySelector(".page-head > .mode-line");
    const where = line.querySelector(":scope > .where");
    const facts = line.querySelector(":scope > .facts");
    const steps = ${JSON.stringify(STEPS)};
    const on = steps.map((step) => line.classList.contains("fit-" + step));
    const taken = on.filter(Boolean).length;
    const twoLines = line.classList.contains("two-lines");
    const take = (count) =>
      steps.forEach((step, i) => line.classList.toggle("fit-" + step, i < count));
    line.classList.remove("two-lines");
    const wraps = [...steps.keys(), steps.length].map((count) => {
      take(count);
      return !(facts.offsetTop === where.offsetTop && where.scrollWidth <= where.clientWidth + 1);
    });
    take(taken);
    line.classList.toggle("two-lines", twoLines);
    return { taken, inOrder: on.every((step, i) => step === i < taken), twoLines, wraps };
  })()`);

/**
 * The steps go in order: the bar takes the fewest steps at which it holds
 * one line, or else none and two lines. Returns the count of steps, or
 * STEPS.length + 1 for two lines.
 */
async function expectFitted(id: string): Promise<number> {
  const { taken, inOrder, twoLines, wraps } = await barIn(id);
  expect(inOrder).toBe(true);
  if (twoLines) {
    expect(wraps.every(Boolean)).toBe(true);
    expect(taken).toBe(0);
    return STEPS.length + 1;
  }
  expect(wraps.slice(0, taken + 1)).toEqual([
    ...Array(taken).fill(true),
    false,
  ]);
  return taken;
}

async function setWidth(width: number): Promise<void> {
  await cdp("Emulation.setDeviceMetricsOverride", {
    width,
    height: HEIGHT,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await nextFrames();
  await nextFrames();
}

test("the mode line takes one line wherever it fits, and shortens its parts in order: the context, the folder, the workspace, the model, the labels, the status, the cache, and the name", async () => {
  await until(`!${rootIn("1")}.querySelector("#context").hidden`);
  const root = rootIn("1");
  try {
    // A window at half of 1400 px and of 1920 px holds the bar on one line.
    for (const width of [1400, 1920]) {
      await setWidth(width);
      const taken = await expectFitted("1");
      expect(taken).toBeLessThanOrEqual(STEPS.length);
      expect(await expectFitted(other)).toBe(taken);
    }

    // There, the shortened parts show their full text on hover, and a
    // click on the folder copies the whole path.
    await setWidth(1400);
    expect(await js<string>(`${root}.querySelector("#title").title`)).toBe(
      "all-my-agents dev / windows and buffers :ama:herdr:",
    );
    expect(
      await js<string>(`${root}.querySelector("#model .clip").title`),
    ).toBe("claude-opus-5-5 xhigh");
    expect(await js<string>(`${root}.querySelector("#folder").title`)).toBe(
      `local:${FOLDER}. A click copies the folder (w d).`,
    );
    expect(
      await js<string>(`${root}.querySelector("#folder-short").textContent`),
    ).toBe("local:…/herdr-dashboard");
    await js(`${root}.querySelector("#folder").click()`);
    await untilClipboard(FOLDER);

    // One window, as wide as the screen and narrower step by step: the bar
    // takes one step after the other, and two lines last. Narrower than the
    // column's frame (928 px), the narrow layout hides the workspace, the
    // labels, and the context's word and counts itself, so the steps start
    // over there.
    await press("C-x 1");
    const sweep = async (from: number, to: number) => {
      const steps: number[] = [];
      for (let width = from; width >= to; width -= 40) {
        await setWidth(width);
        steps.push(await expectFitted("1"));
      }
      expect(steps).toEqual(steps.toSorted((a, b) => a - b));
      return steps;
    };
    expect((await sweep(1920, 960))[0]).toBe(0);
    expect((await sweep(920, 520)).at(-1)).toBe(STEPS.length + 1);

    // The other hover titles and labels.
    await setWidth(1920);
    expect(await js<string>(`${root}.querySelector("#back").textContent`)).toBe(
      "◀",
    );
    expect(await js<string>(`${root}.querySelector("#back").title`)).toBe(
      "All agents (q)",
    );
    expect(await js<string>(`${root}.querySelector("#back").ariaLabel`)).toBe(
      "All agents",
    );
    expect(await js<string>(`${root}.querySelector("#context").title`)).toMatch(
      /^Context: \d+k of \d+k\. /,
    );
    expect(
      await js<string>(`${root}.querySelector("#folder-path").textContent`),
    ).toBe(`local:${FOLDER}`);
  } finally {
    await setWidth(WIDTH);
  }
});

// ---------------------------------------------------------------------------
// The summary

test("t s hides the summary of one conversation, and C-u t s of every open one and of those that open later", async () => {
  /** Shows the conversation of `agent` in the window `id`, as a link there does. */
  const showIn = async (id: string, agent: string) => {
    await js(`(() => {
      const link = document.createElement("a");
      link.href = "/agents/local/${encodeURIComponent(agent)}";
      ${rootIn(id)}.append(link);
      link.click();
    })()`);
    await until(
      `${rootIn(id)}?.querySelector("#title")?.textContent === "${agent}"`,
    );
  };
  const hidden = (id: string) =>
    js<boolean>(`${rootIn(id)}.querySelector("#header-line").hidden`);
  const stored = () =>
    js<string | null>(`localStorage.getItem("herdr-dashboard-summary")`);
  await showIn(other, two);
  expect([await hidden("1"), await hidden(other)]).toEqual([false, false]);

  // C-u t s reaches another tab, also when the stored choice stays the same.
  // The other tab's conversation starts hidden from the stored choice, which
  // it then drops, so its summary is hidden and nothing is stored, as after
  // a plain t s there.
  await js(`localStorage.setItem("herdr-dashboard-summary", "hidden")`);
  const tab = await openTab(
    new URL(`/agents/local/${encodeURIComponent(two)}`, base).href,
  );
  try {
    const hiddenInTab = () =>
      js<boolean | undefined>(
        `document.querySelector("#header-line")?.hidden`,
        tab.session,
      );
    await waitFor(async () => (await hiddenInTab()) === true, "the tab");
    await js(`localStorage.removeItem("herdr-dashboard-summary")`, tab.session);
    // t s hides window 1's summary, and C-u t s then shows every one.
    await press("t s");
    await press("C-u t s");
    expect([await hidden("1"), await hidden(other)]).toEqual([false, false]);
    await waitFor(async () => (await hiddenInTab()) === false, "the tab shown");
    expect(await stored()).toBe(null);
  } finally {
    await tab.close();
  }

  // t s in window 1 hides its conversation's summary only, and stores nothing.
  await press("t s");
  expect([await hidden("1"), await hidden(other)]).toEqual([true, false]);
  expect(await stored()).toBe(null);
  // t s again shows it, and C-u t s then hides every one.
  await press("t s");
  await press("C-u t s");
  expect([await hidden("1"), await hidden(other)]).toEqual([true, true]);
  expect(await stored()).toBe("hidden");

  // A conversation that opens later starts hidden too.
  const third = await splitWindow();
  await showIn(third, three);
  expect(await hidden(third)).toBe(true);

  // C-u t s shows every one again.
  await press("C-u t s");
  expect([await hidden("1"), await hidden(other), await hidden(third)]).toEqual(
    [false, false, false],
  );
  expect(await stored()).toBe(null);
});

test("on a phone-width screen, loading an older page keeps the visible block still, preserves the boundary node, and holds the gap height while loading", async () => {
  await cdp("Emulation.setDeviceMetricsOverride", {
    width: 390,
    height: 844,
    deviceScaleFactor: 2,
    mobile: true,
  });
  try {
    await load(new URL(conversation, base).href);
    await until('document.querySelectorAll("#entries > .entry").length > 10');
    await nextFrames();
    await nextFrames();

    // On <= 480px, header.page-head has display: contents, so --bar-height
    // must measure the sticky .mode-line instead of 0px.
    const barHeight = await js<number>(
      `parseFloat(getComputedStyle(document.querySelector(".conversation")).getPropertyValue("--bar-height"))`,
    );
    expect(barHeight).toBeGreaterThan(20);

    // Delay the gap fetch slightly so we can observe the "Loading…" state.
    await js(`(() => {
      window.__origFetch = window.fetch;
      window.fetch = async (url, init) => {
        const res = await window.__origFetch(url, init);
        if (String(url).includes("/conversation?"))
          await new Promise((r) => setTimeout(r, 150));
        return res;
      };
    })()`);

    // Unpin via wheel up, then move ~1.4 screens below the gap marker.
    await cdp("Input.dispatchMouseEvent", {
      type: "mouseWheel",
      x: 195,
      y: 422,
      deltaX: 0,
      deltaY: -120,
    });
    await waitFor(
      () =>
        js<boolean>(`(() => {
          const v = document.querySelector(".conversation");
          return v.scrollHeight - v.clientHeight - v.scrollTop > 40;
        })()`),
      "unpinned off the bottom",
    );
    const before = await js<{
      count: number;
      gapHeight: number;
      boundaryKey: string;
    }>(`(async () => {
      const view = document.querySelector(".conversation");
      const entries = document.getElementById("entries");
      const gap = entries.querySelector(":scope > .gap");
      view.scrollTop = gap.offsetTop + gap.offsetHeight + Math.round(view.clientHeight * 1.4);
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      const first = entries.querySelector(":scope > .entry:not([hidden])");
      window.__boundaryNode = first;
      return {
        count: entries.querySelectorAll(":scope > .entry").length,
        gapHeight: gap.getBoundingClientRect().height,
        boundaryKey: first.dataset.key,
      };
    })()`);

    // Wheel up into the gap observer's 100% rootMargin to trigger loadGap.
    await cdp("Input.dispatchMouseEvent", {
      type: "mouseWheel",
      x: 195,
      y: 422,
      deltaX: 0,
      deltaY: -500,
    });
    await waitFor(
      () =>
        js<boolean>(
          `document.querySelector("#entries > .gap")?.textContent === "Loading…"`,
        ),
      "gap enters loading state",
    );
    const during = await js<{
      gapHeight: number;
      anchorKey: string;
      anchorY: number;
    }>(`(() => {
      const view = document.querySelector(".conversation");
      const entries = document.getElementById("entries");
      const head = view.querySelector(".page-head > .mode-line");
      const areaTop = Math.max(view.getBoundingClientRect().top, head.getBoundingClientRect().bottom);
      let anchor = null;
      for (const el of entries.querySelectorAll(":scope > .entry:not([hidden])")) {
        const r = el.getBoundingClientRect();
        if (r.bottom > areaTop + 10) {
          anchor = el;
          break;
        }
      }
      window.__anchorEl = anchor;
      return {
        gapHeight: entries.querySelector(":scope > .gap").getBoundingClientRect().height,
        anchorKey: anchor.dataset.key,
        anchorY: anchor.getBoundingClientRect().top,
      };
    })()`);
    // Gap height must not collapse while "Loading…" is shown.
    expect(Math.abs(during.gapHeight - before.gapHeight)).toBeLessThanOrEqual(
      1,
    );

    // Wait for the older page to finish loading and settle across frames.
    await waitFor(
      () =>
        js<boolean>(
          `document.querySelectorAll("#entries > .entry").length > ${before.count}`,
        ),
      "older page loaded on phone viewport",
    );
    await nextFrames();
    await nextFrames();

    const after = await js<{
      sameBoundaryNode: boolean;
      anchorY: number;
    }>(`(() => {
      const entries = document.getElementById("entries");
      const boundary = entries.querySelector(\`:scope > [data-key="${before.boundaryKey}"]\`);
      return {
        sameBoundaryNode: boundary === window.__boundaryNode,
        anchorY: window.__anchorEl.getBoundingClientRect().top,
      };
    })()`);
    expect(after.sameBoundaryNode).toBe(true);
    expect(Math.abs(after.anchorY - during.anchorY)).toBeLessThanOrEqual(1);
  } finally {
    await js(`if (window.__origFetch) window.fetch = window.__origFetch`);
    await cdp("Emulation.setDeviceMetricsOverride", {
      width: WIDTH,
      height: HEIGHT,
      deviceScaleFactor: 1,
      mobile: false,
    });
  }
});
