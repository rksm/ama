// Keyboard check of an agent's conversation page in headless Chrome. Run it
// with `just keys`.
//
// It starts a session with one fake agent (test/fake-session.ts), runs the
// dashboard against it, and opens the agent's page in headless Chrome
// (test/browser.ts). The fake agent continues a Claude conversation whose
// transcript the check writes into a config folder in the session's temp
// dir, so the dashboard reads it there. A subagent's transcript and meta
// file sit in that folder too, as Claude writes them. For the prompt
// search, it writes Pi sessions into the temp dir too, which fake agents
// continue. It stops only its own units.

import {
  afterAll,
  beforeAll,
  beforeEach,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import {
  appendFileSync,
  mkdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";
import { type State, summaryKey } from "../src/server/state.ts";
import type { AgentsJson } from "../src/view/view.ts";
import {
  cdp,
  FITS,
  isOpen,
  js,
  keysOf,
  load,
  openStreams,
  PAGE_TIMERS,
  press,
  prevented,
  refreshes,
  SCROLLER,
  selected,
  startChrome,
  startTestDashboard,
  stopChrome,
  TRACK,
  text,
  type,
  until,
  untilClipboard,
} from "./browser.ts";
import {
  CHECK_MS,
  fakeConfigProfile,
  fakeSession,
  WATCH_MS,
  waitFor,
} from "./fake-session.ts";

const session = fakeSession("keys");
/** The config folder of the agent's Claude. */
const CLAUDE_DIR = join(session.dir, "claude");
const TRANSCRIPT_DIR = join(CLAUDE_DIR, "projects", `-tmp-${session.name}`);
const sessionId = crypto.randomUUID();
const transcript = join(TRANSCRIPT_DIR, `${sessionId}.jsonl`);
const SUBAGENTS = join(TRANSCRIPT_DIR, sessionId, "subagents");
/** The prompt search's Pi sessions. */
const PI_DIR = join(session.dir, "pi");

setDefaultTimeout(CHECK_MS);

// ---------------------------------------------------------------------------
// The transcript, as Claude writes it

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
const call = (id: string, name: string, output = "a b") =>
  line({
    type: "assistant",
    message: {
      role: "assistant",
      content: [{ type: "tool_use", id, name, input: { command: "ls" } }],
      stop_reason: "tool_use",
    },
  }) + user([{ type: "tool_result", tool_use_id: id, content: output }]);

/** The links of the first prompt and the long reply. */
const ONE = "https://example.com/one";
const PR = "https://github.com/a/b/pull/7";
/** A prompt longer than CLIP_CHARS, which the page still gets whole. */
const FIRST = [
  `First prompt. It is about ${ONE}.`,
  ...Array(400).fill("More words."),
].join(" ");
/** A PNG of one pixel, in base64. */
const PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
/** A tool output longer than the page gets in one piece (CLIP_CHARS). */
const OUTPUT = Array(400).fill("More output.").join(" ");
/** The code block of the long reply. */
const CODE = "just test\njust check";
/** A reply taller than the screen. */
const LONG = [
  `See [PR #7](${PR}) and ${ONE}.`,
  `\`\`\`sh\n${CODE}\n\`\`\``,
  ...Array.from({ length: 120 }, (_, i) => `Line ${i + 1}.`),
].join("\n\n");
/** The last reply, with inline code that holds characters that end a word. */
const SECOND_REPLY = "Second reply, about `test-changes`.";

// The blocks: a long prompt, context (hidden until Show context), a call with
// a clipped output, a long reply, a prompt, a run of two calls, and a reply.
const TRANSCRIPT = [
  user(FIRST),
  user("A system reminder.", { isMeta: true }),
  call("t1", "Bash", OUTPUT),
  reply(LONG),
  user("Second prompt."),
  call("t2", "Read"),
  call("t3", "Grep"),
  reply(SECOND_REPLY),
].join("");

/** A subagent's transcript and meta file, as Claude writes them. */
async function writeSubagent(id: string, meta: object) {
  const sidechain = { isSidechain: true, agentId: id };
  await Bun.write(
    join(SUBAGENTS, `agent-${id}.jsonl`),
    user(`The task of ${id}.`, sidechain) +
      line({
        type: "assistant",
        ...sidechain,
        effort: "xhigh",
        message: {
          role: "assistant",
          model: "claude-opus-5-5",
          content: [{ type: "text", text: `${id} is done.` }],
          stop_reason: "end_turn",
          usage: {
            input_tokens: 10,
            cache_creation_input_tokens: 990,
            cache_read_input_tokens: 249_000,
            output_tokens: 0,
          },
        },
      }),
  );
  await Bun.write(
    join(SUBAGENTS, `agent-${id}.meta.json`),
    JSON.stringify(meta),
  );
}

// ---------------------------------------------------------------------------
// The page

/** The data-keys of the blocks that show, in order. */
const blocks = () => keysOf("#entries > [data-key]:not([hidden])");
/** Opens the name's menu. */
const openNameMenu = async () => {
  await js(`document.getElementById("name").click()`);
  await until(`document.querySelector(".menu")?.matches(":popover-open")`);
};
/** The name's menu's item with the label, as a JS expression. */
const nameMenuItem = (label: string) =>
  `[...document.querySelectorAll(".menu-item")].find((b) => b.querySelector(".label").textContent === ${JSON.stringify(label)})`;
/** Picks an item of the name's menu by its label. */
const pickFromName = async (label: string) => {
  await openNameMenu();
  await js(`${nameMenuItem(label)}.click()`);
};
// The places of some blocks while the context and the run's calls do not show.
const CALL = 1;
const REPLY = 2;
const RUN = 4;
const LAST = 5;
/**
 * Turns the mouse wheel as Robert scrolls the page: a negative delta scrolls
 * up. At the window's left edge, outside the column, no block with a scroll
 * area of its own takes the wheel.
 */
const wheel = (deltaY: number) =>
  cdp("Input.dispatchMouseEvent", {
    type: "mouseWheel",
    x: 4,
    y: 200,
    deltaX: 0,
    deltaY,
  });
const isFocused = (selector: string) =>
  js<boolean>(`document.activeElement.matches(${JSON.stringify(selector)})`);
const count = (selector: string) =>
  js<number>(`document.querySelectorAll(${JSON.stringify(selector)}).length`);
/** The height between the bar and the panel. */
const screenHeight = () =>
  js<number>(
    `${SCROLLER}.clientHeight - document.querySelector("header").offsetHeight - document.getElementById("dock").offsetHeight`,
  );
/** Whether some of the selected block shows between the bar and the panel. */
const selectedInView = () =>
  js<boolean>(`(() => {
    const { top, bottom } = document.querySelector("#entries > .selected").getBoundingClientRect();
    const barBottom = document.querySelector("header").getBoundingClientRect().bottom;
    const dockTop = document.getElementById("dock").getBoundingClientRect().top;
    return bottom > barBottom && top < dockTop;
  })()`);
/** Waits until the page rendered twice, so that it followed any growth. */
const nextFrames = () =>
  js(
    "new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))",
  );

/**
 * Scrolls up a little as Robert does, and waits until the wheel's smooth
 * scroll ends. A scroll of the page's own (scrollIntoView) leaves it
 * following the bottom, which it goes back to once the blocks around lay
 * out and the page's height changes.
 */
async function wheelUp() {
  const ended = js(
    `new Promise((done) => ${SCROLLER}.addEventListener("scrollend", done, { once: true }))`,
  );
  await wheel(-120);
  await ended;
}

/** Moves the selection up from the selected block to an earlier one. */
async function selectBlock(index: number) {
  const keys = await blocks();
  const [key] = await selected();
  for (let i = keys.indexOf(key); i > index; i--) await press("p");
  expect(await selected()).toEqual([keys[index]]);
}

// ---------------------------------------------------------------------------
// Setup

let dashboard: Awaited<ReturnType<typeof startTestDashboard>> | undefined;
let base = "";
let page = "";
/** The agent's ID, and its workspace's ID. */
let pane = "";
let workspace = "";

beforeAll(async () => {
  await session.start();
  mkdirSync(SUBAGENTS, { recursive: true });
  await Bun.write(transcript, TRANSCRIPT);
  // No call in the transcript started it, as for a teammate.
  await writeSubagent("a1", {
    agentType: "Explore",
    description: "Look around",
  });
  workspace = await session.workspace("chat", "chat", "/tmp");
  pane = await session.agent("chat", workspace, {
    folder: "/tmp",
    continue: sessionId,
    transcript: { agent: "claude", configDir: CLAUDE_DIR },
  });
  // The fork runs the agent's profile as config.yaml names it.
  await Bun.write(
    join(session.dir, "config.yaml"),
    `completion:\n  copilot: true\nprofiles:\n  fake: ${fakeConfigProfile({ agent: "claude", configDir: CLAUDE_DIR })}\n`,
  );
  dashboard = await startTestDashboard(session);
  base = dashboard.url.href;
  page = new URL(`agents/local/${encodeURIComponent(pane)}`, base).href;
  const agent = async () => {
    const res = await fetch(new URL("api/agents", base));
    const view = (await res.json()) as AgentsJson;
    return view.groups.flatMap((g) => g.agents).find((a) => a.agentId === pane);
  };
  await waitFor(
    // Until the harness runs, the record names the session as the start had it.
    async () => (await agent())?.session?.agent === "claude",
    "the session",
  );

  await startChrome(join(session.dir, "chrome"), dashboard.url.origin);
}, 60_000);

/** The prompt box takes the focus at load. ESC gives the keys back to the blocks. */
async function leavePromptBox(): Promise<void> {
  await waitFor(() => isFocused("#dock textarea"), "the focus in the box");
  await press("ESC");
}

// Each test starts on a fresh page: the blocks of the transcript, all folded,
// and the panel for the prompt.
beforeEach(async () => {
  await load(page);
  await waitFor(async () => (await blocks()).length >= 6, "the blocks");
  await waitFor(
    () => js<boolean>(`!document.getElementById("dock").hidden`),
    "the panel",
  );
  await leavePromptBox();
});

afterAll(async () => {
  rmSync(TRANSCRIPT_DIR, { recursive: true, force: true });
  rmSync(PI_DIR, { recursive: true, force: true });
  await stopChrome();
  await dashboard?.stop();
  await session.stop();
}, 30_000);

// The stand-in runs in the folder of its workspace.
test("the mode line names the machine and the working directory, and a click or w d copies it", async () => {
  const cwd = realpathSync("/tmp");
  await until(
    `document.getElementById("folder-path").textContent === ${JSON.stringify(`local:${cwd}`)}`,
  );
  await js(`navigator.clipboard.writeText("")`);
  await js(`document.getElementById("folder").click()`);
  await untilClipboard(cwd);
  await js(`navigator.clipboard.writeText("")`);
  await press("w d");
  await untilClipboard(cwd);
});

test("the mode line's cache segment says until when the cache holds while the agent is idle, and its last call's read while it works", async () => {
  const segment = `document.getElementById("cache")`;
  // A turn's end gives the record its last model call, from an hour's cache
  // (src/runner/fake.ts).
  await session.prompt(pane, "work 20000");
  await session.reportAgent(pane, "claude", "idle");
  await until(
    `/^cachewarm until \\d\\d:\\d\\d \\(60m\\)$/.test(${segment}.textContent)`,
  );
  // It sits between the context and the quota's place.
  expect(
    await js<string | undefined>(`${segment}.previousElementSibling?.id`),
  ).toBe("context");
  expect(await js<string>(`${segment}.title`)).toContain("warm until");
  await session.prompt(pane, "work 20000");
  await until(`/^cache\\d+%$/.test(${segment}.textContent)`);
  expect(await js<boolean>(`!!${segment}.querySelector(".gauge")`)).toBe(true);
  await session.reportAgent(pane, "claude", "idle");
  await until(`${segment}.textContent.includes("warm until")`);
});

test("w i copies the agent's ID, w I its Markdown ama link, and w s the session ID", async () => {
  await press("w i");
  await untilClipboard(pane);
  await press("w I");
  await untilClipboard(`[chat · ${pane}](ama:local:${pane})`);
  await press("w s");
  await untilClipboard(sessionId);
});

test("the name's menu lists the agent's details and copies its IDs, with the keys of those commands", async () => {
  await js(`document.getElementById("name").click()`);
  await until(`document.querySelector(".menu")?.matches(":popover-open")`);
  expect(await text(".menu-note")).toContain(`ID        ${pane}`);
  expect(
    await js<string[]>(
      `[...document.querySelectorAll(".menu-item")].map((b) => b.textContent)`,
    ),
  ).toEqual([
    "Labels…l",
    "Copy the agent's IDw i",
    "Copy the agent's linkw I",
    "Copy the session IDw s",
    "Copy the folderw d",
    "Copy the namew n",
    "View runner log",
    "Refresh the summaryg",
    "✓Show summaryt s",
    "Progress timelineC-x p",
    "Show contextt c",
    "✓Show tool calls and thinkingt t",
    "✓Show tool calls",
    "✓Show thinkingt T",
    "✓Collapse agent messagest m",
    "Expand allS-TAB",
  ]);
  // The view's toggles have a heading of their own.
  expect(await text(".menu-section")).toBe("View");
  await js(`navigator.clipboard.writeText("")`);
  await press("C-n");
  await press("RET");
  await untilClipboard(pane);
  expect(await isFocused("#name")).toBe(true);
  // The closed menu draws nothing, although the header line's .toggles rule
  // once matched it and kept it under the head.
  expect(
    await js<string>(
      `getComputedStyle(document.querySelector(".menu")).display`,
    ),
  ).toBe("none");
  await js(`document.activeElement.blur()`);
});

test("the status's menu sets the status by hand and says how long that lasts", async () => {
  await js(`document.getElementById("status").click()`);
  await until(`document.querySelector(".menu")?.matches(":popover-open")`);
  expect(await text(".menu-note")).toBe(
    "A status set by hand lasts until the next summary, and ends a silence.",
  );
  expect(
    await js<string[]>(
      `[...document.querySelectorAll(".menu-item")].map((b) => b.textContent)`,
    ),
  ).toEqual(["Needs you", "In progress", "Done", "Silence"]);
  await press("C-n");
  await press("RET");
  await until(
    `document.querySelector("#status .word").textContent === "In progress"`,
  );
  await js(`document.activeElement.blur()`);
});

test("config.yaml's keys rebind the conversation without a reload, and the line under the prompt box names them", async () => {
  // The server checks the file each second, so each step presses its key
  // until it works.
  const file = join(session.dir, "config.yaml");
  const saved = await Bun.file(file).text();
  const moves = async (key: string) => {
    const before = await selected();
    await press(key);
    return JSON.stringify(await selected()) !== JSON.stringify(before);
  };
  await Bun.write(
    file,
    `${saved}keys:\n  conversation:\n    previous-block: [j]\n    send: [C-RET, C-c C-c]\n`,
  );
  try {
    await waitFor(() => moves("j"), "j to move the selection");
    expect(await moves("p")).toBe(false);
    expect(await text("#send-key")).toBe("C-RET");
  } finally {
    await Bun.write(file, saved);
  }
  // The other tests expect the default keys.
  await waitFor(() => moves("p"), "p to move the selection again");
  expect(await text("#send-key")).toBe("RET");
});

test("the line under the prompt box names its keys, and its Commands and Keys open the palette and the help", async () => {
  expect(await text("#dock .hints .keys")).toBe(
    "RET send C-j newline C-c C-r reply M-r history",
  );
  await js(`document.querySelector('#dock [data-command="palette"]').click()`);
  await until(`document.getElementById("palette").open`);
  await press("C-g");
  expect(await isOpen("palette")).toBe(false);
  await js(`document.querySelector('#dock [data-command="help"]').click()`);
  expect(await isOpen("help")).toBe(true);
  await press("ESC");
  expect(await isOpen("help")).toBe(false);
});

test("on a phone, the top line holds back, the name, the status, Unread while idle, and Commands, and the model and the subagents sit above the prompt box", async () => {
  const parent = (id: string) =>
    js<string>(
      `document.getElementById("${id}").parentElement.closest("[id], .zone").id || "mode line"`,
    );
  expect(
    await js<string>(
      `getComputedStyle(document.getElementById("unread")).display`,
    ),
  ).toBe("none");
  await cdp("Emulation.setDeviceMetricsOverride", {
    width: 390,
    height: 844,
    deviceScaleFactor: 1,
    mobile: true,
  });
  try {
    await waitFor(
      async () => (await parent("model")) === "dock-line",
      "the line above the box",
    );
    expect(await parent("subagents-button")).toBe("dock-line");
    expect(
      await js<string[]>(
        `["back", "name", "status", "unread", "fold-all", "commands", "folder"].map((id) => getComputedStyle(document.getElementById(id)).display)`,
      ),
    ).toEqual(["flex", "flex", "flex", "flex", "flex", "flex", "none"]);
    // One top line, which stays as the transcript scrolls.
    expect(
      await js<number>(
        `document.querySelector(".page-head .mode-line").getBoundingClientRect().height`,
      ),
    ).toBeLessThan(40);
    // The mobile Fold all button expands and collapses all foldable blocks.
    const foldLabel = () =>
      js<string>(`document.getElementById("fold-all").ariaLabel`);
    const openCount = () =>
      js<number>(
        `document.querySelectorAll("#entries details[open], #entries .run-toggle[aria-expanded=true]").length`,
      );
    expect(await foldLabel()).toBe("Expand all");
    expect(await openCount()).toBe(0);
    await js(`document.getElementById("fold-all").click()`);
    await until(
      `document.getElementById("fold-all").ariaLabel === "Collapse all"`,
    );
    expect(await openCount()).toBeGreaterThan(0);
    await js(`document.getElementById("fold-all").click()`);
    await until(
      `document.getElementById("fold-all").ariaLabel === "Expand all"`,
    );
    expect(await openCount()).toBe(0);
    await js(`document.getElementById("commands").click()`);
    await until(`document.getElementById("palette").open`);
    await press("C-g");
    expect(await js<boolean>(FITS)).toBe(true);
  } finally {
    await cdp("Emulation.clearDeviceMetricsOverride");
  }
  await waitFor(
    async () => (await parent("model")) !== "dock-line",
    "the mode line",
  );
});

// ---------------------------------------------------------------------------
// The keys

test("a rewind fold starts closed, selects, toggles with TAB, and copies with w w", async () => {
  const saved = await Bun.file(transcript).text();
  try {
    appendFileSync(
      transcript,
      user("Keep this branch.", { uuid: "fold-base", parentUuid: null }) +
        user("Dropped prompt.", {
          uuid: "fold-drop",
          parentUuid: "fold-base",
        }) +
        line({
          type: "assistant",
          uuid: "fold-reply",
          parentUuid: "fold-drop",
          message: { content: "Dropped reply." },
        }) +
        user("New branch.", { uuid: "fold-new", parentUuid: "fold-base" }),
    );
    await until('document.querySelector(".run.rewound") !== null');
    expect(await text(".run.rewound")).toContain(
      "1 prompt, 1 reply, 0 tool calls",
    );
    expect(
      await js<string>(
        'document.querySelector(".run.rewound button").getAttribute("aria-expanded")',
      ),
    ).toBe("false");
    // Jump to the last prompt and move to its rewind fold.
    for (const _ of await blocks()) await press("n");
    await press("p");
    expect(
      await js<boolean>(
        'document.querySelector(".selected").classList.contains("rewound")',
      ),
    ).toBe(true);
    await press("w w");
    await untilClipboard("Dropped prompt.\n\nDropped reply.");
    await press("TAB");
    expect(
      await js<string>(
        'document.querySelector(".run.rewound button").getAttribute("aria-expanded")',
      ),
    ).toBe("true");
    // A prompt that the rewind dropped has no Rewind button, and r refuses.
    await press("n");
    expect(
      await js<string>(
        'getComputedStyle(document.querySelector(".selected .rewind")).display',
      ),
    ).toBe("none");
    await press("r");
    expect(await text("#echo")).toBe("A rewind dropped this prompt already");
    expect(await isOpen("rewind-dialog")).toBe(false);
    await press("p");
    await press("TAB");
    expect(
      await js<string>(
        'document.querySelector(".run.rewound button").getAttribute("aria-expanded")',
      ),
    ).toBe("false");
  } finally {
    await Bun.write(transcript, saved);
  }
});

// Each block here is one line, so a move by a line selects the next block.
test("the selection starts at the last block, n and p move it, and C-p and the arrows take it along with the cursor", async () => {
  const keys = await blocks();
  expect(keys).toHaveLength(6);
  expect(await selected()).toEqual([keys[LAST]]);
  const steps: [string, number][] = [
    ["p", 4],
    ["p", 3],
    ["n", 4],
    ["C-p", 3],
    ["<up>", 2],
    ["<down>", 3],
  ];
  for (const [key, index] of steps) {
    await press(key);
    expect(await selected(), `after ${key}`).toEqual([keys[index]]);
  }
});

test("M-p and M-n move from prompt to prompt", async () => {
  const keys = await blocks();
  const steps: [string, number][] = [
    ["M-p", 3],
    ["M-p", 0],
    ["M-p", 0],
    ["M-n", 3],
    ["M-n", 3],
  ];
  for (const [key, index] of steps) {
    await press(key);
    expect(await selected(), `after ${key}`).toEqual([keys[index]]);
  }
});

test("TAB folds and unfolds the selected call and the selected run", async () => {
  await selectBlock(RUN);
  await press("TAB");
  // The run's two calls show.
  expect(await blocks()).toHaveLength(8);
  await press("TAB");
  expect(await blocks()).toHaveLength(6);

  await selectBlock(CALL);
  const open = () =>
    js<boolean>(`document.querySelector("#entries > .selected").open`);
  await press("TAB");
  expect(await open()).toBe(true);
  await press("TAB");
  expect(await open()).toBe(false);
});

test("S-TAB at a block that folds expands all when all blocks are folded, and else collapses all", async () => {
  const run = (await blocks())[RUN];
  await selectBlock(RUN);
  await press("S-TAB");
  expect(await count("#entries details:not([open])")).toBe(0);
  expect(await count('.run-toggle[aria-expanded="false"]')).toBe(0);
  // n goes from the run's header to its last call. When the run folds, its
  // header takes the selection.
  await press("n");
  await press("n");
  await press("S-TAB");
  expect(await count("#entries details[open]")).toBe(0);
  expect(await selected()).toEqual([run]);
  // The name's menu does the same, and names what it does now.
  await pickFromName("Expand all");
  expect(await count("#entries details:not([open])")).toBe(0);
  await pickFromName("Collapse all");
  expect(await count("#entries details[open]")).toBe(0);
});

test("TAB and S-TAB away from a fold go to the next and the previous link", async () => {
  const keys = await blocks();
  const link = () =>
    js<string | null>(
      `getSelection().focusNode?.parentElement?.closest("a[href]")?.getAttribute("href") ?? null`,
    );
  await press("M->");
  expect(await selected()).toEqual([keys[LAST]]);
  await press("TAB");
  expect(await text("#echo")).toBe("No link after the cursor");
  // Back through the long reply's two links, and past the folded call to
  // the first prompt's link.
  await press("S-TAB");
  expect([await link(), ...(await selected())]).toEqual([ONE, keys[REPLY]]);
  await press("S-TAB");
  expect([await link(), ...(await selected())]).toEqual([PR, keys[REPLY]]);
  await press("S-TAB");
  expect([await link(), ...(await selected())]).toEqual([ONE, keys[0]]);
  await press("S-TAB");
  expect(await text("#echo")).toBe("No link before the cursor");
  // On a link, TAB goes on to the next link, even in a block that folds.
  await press("TAB");
  expect([await link(), ...(await selected())]).toEqual([PR, keys[REPLY]]);
});

test("t c shows the context, and the selection stays", async () => {
  const before = await selected();
  await press("t");
  expect(await text("#echo")).toContain("t-");
  await press("c");
  expect(await blocks()).toHaveLength(7);
  expect(await selected()).toEqual(before);
  await press("t c");
  expect(await blocks()).toHaveLength(6);
});

test("t t hides tool calls and thinking together, and shows them again", async () => {
  const saved = await Bun.file(transcript).text();
  try {
    appendFileSync(
      transcript,
      line({
        type: "assistant",
        message: {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "A thought.", signature: "s" },
          ],
        },
      }) + reply("After the thought."),
    );
    await waitFor(async () => (await blocks()).length === 8, "the thinking");
    const all = await blocks();
    // Prompts and replies stay: call t1, run of t2 and t3, and thinking go.
    const withoutBoth = [all[0], all[2], all[3], all[5], all[7]];
    await press("t t");
    expect(await blocks()).toEqual(withoutBoth);
    await press("t t");
    expect(await blocks()).toEqual(all);

    // When only one is shown, t t hides both first, then shows both.
    await press("t T");
    expect(await blocks()).toEqual(all.filter((_, i) => i !== 6));
    await press("t t");
    expect(await blocks()).toEqual(withoutBoth);
    await press("t t");
    expect(await blocks()).toEqual(all);

    await press("t t");
    expect(await blocks()).toEqual(withoutBoth);
    await press("t T");
    expect(await blocks()).toEqual([
      all[0],
      all[2],
      all[3],
      all[5],
      all[6],
      all[7],
    ]);
    await press("t t");
    expect(await blocks()).toEqual(withoutBoth);
    await press("t t");
    expect(await blocks()).toEqual(all);

    // Show tool calls in the name's menu still toggles tool calls alone.
    await js(`document.getElementById("name").click()`);
    await until(`document.querySelector(".menu")?.matches(":popover-open")`);
    await js(
      `[...document.querySelectorAll(".menu-item")].find((b) => b.textContent === "✓Show tool calls")?.click()`,
    );
    expect(await blocks()).toEqual([
      all[0],
      all[2],
      all[3],
      all[5],
      all[6],
      all[7],
    ]);
    await js(`document.getElementById("name").click()`);
    await until(`document.querySelector(".menu")?.matches(":popover-open")`);
    await js(
      `[...document.querySelectorAll(".menu-item")].find((b) => b.textContent === "Show tool calls")?.click()`,
    );
    expect(await blocks()).toEqual(all);
    await js(`document.activeElement.blur()`);
  } finally {
    await Bun.write(transcript, saved);
  }
  await waitFor(async () => (await blocks()).length === 6, "blocks restored");
});

test("t T hides the thinking, and shows it again", async () => {
  const saved = await Bun.file(transcript).text();
  try {
    appendFileSync(
      transcript,
      line({
        type: "assistant",
        message: {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "A thought.", signature: "s" },
          ],
        },
      }) + reply("After the thought."),
    );
    await waitFor(async () => (await blocks()).length === 8, "the thinking");
    const all = await blocks();
    await press("t T");
    expect(await blocks()).toEqual(all.filter((_, i) => i !== 6));
    await press("t T");
    expect(await blocks()).toEqual(all);
  } finally {
    await Bun.write(transcript, saved);
  }
  await waitFor(async () => (await blocks()).length === 6, "blocks restored");
});

test("with config.yaml's conversation.show-tools and show-thinking false, a conversation opens without them, and t t shows them", async () => {
  const all = await blocks();
  const file = join(session.dir, "config.yaml");
  const saved = await Bun.file(file).text();
  const savedConv = () =>
    js<{ showTools?: unknown; showThinking?: unknown }>(
      `JSON.parse(localStorage.getItem("herdr-dashboard-view") ?? "{}").conversation ?? {}`,
    );
  await Bun.write(
    file,
    `${saved}conversation:\n  show-tools: false\n  show-thinking: false\n`,
  );
  try {
    await waitFor(async () => {
      const c = await savedConv();
      return c.showTools === false && c.showThinking === false;
    }, "the settings");
    // load clears the saved view, so the page opens without them.
    const detour = new URL("/not-a-page", page).href;
    await cdp("Page.navigate", { url: detour });
    await until(`location.href === ${JSON.stringify(detour)}`);
    await cdp("Page.navigate", { url: page });
    await waitFor(async () => (await blocks()).length === 4, "the blocks");
    expect(await blocks()).toEqual([all[0], all[2], all[3], all[5]]);
    await leavePromptBox();
    await press("t t");
    expect(await blocks()).toEqual(all);
  } finally {
    await Bun.write(file, saved);
  }
  await waitFor(async () => {
    const c = await savedConv();
    return c.showTools === true && c.showThinking === true;
  }, "the settings back");
});

test("g and the summary's time ask for a new summary, also without new activity, and the time shows its progress", async () => {
  refreshes.length = 0;
  const request = {
    scope: "agent",
    machine: "local",
    agent_id: pane,
    force: true,
  };
  await press("g");
  await waitFor(() => refreshes.length === 1, "g's refresh", 3_000);
  expect(refreshes[0]).toMatchObject(request);
  expect(await text("#summary-time")).toBe("summarize");
  await js(`document.getElementById("summary-time").click()`);
  await waitFor(() => refreshes.length === 2, "the click's refresh", 3_000);
  expect(refreshes[1]).toMatchObject(request);
  // The server shows the summary's progress, as on the overview.
  const store = dashboard?.store;
  const agent = store
    ?.state()
    .targets[0]?.agents?.find((a) => a.record.id === pane);
  if (!store || !agent) throw new Error("no agent");
  const key = summaryKey("local", agent.record);
  try {
    store.setProgress(key, "queued");
    await until(
      `document.getElementById("summary-time").textContent === "waiting…"`,
    );
    store.setProgress(key, "running");
    await until(
      `document.getElementById("summary-time").textContent === "summarizing…"`,
    );
  } finally {
    store.setProgress(key, null);
  }
  await until(
    `document.getElementById("summary-time").textContent === "summarize"`,
  );
});

test("t s hides the header line of this conversation only, which a plain reload shows again, and the name's menu shows it again with the view's other toggles", async () => {
  const shows = () =>
    js<boolean>(`!document.getElementById("header-line").hidden`);
  const headHeight = () =>
    js<number>(`document.querySelector("header").offsetHeight`);
  const tall = await headHeight();
  await press("t s");
  expect(await shows()).toBe(false);
  expect(await headHeight()).toBeLessThan(tall - 20);
  // t s keeps no default, so a plain reload shows the header line again.
  await js("window.beforeReload = true");
  await cdp("Page.reload");
  await waitFor(
    () =>
      js<boolean>("!window.beforeReload && document.readyState === 'complete'"),
    "the reload",
  );
  await waitFor(async () => (await blocks()).length >= 6, "the blocks");
  expect(await shows()).toBe(true);
  await leavePromptBox();
  await press("t s");
  expect(await shows()).toBe(false);
  // The view's toggles are in the name's menu, with a check mark while on.
  const shown = (await blocks()).length;
  await pickFromName("Show context");
  expect(await blocks()).toHaveLength(shown + 1);
  await openNameMenu();
  expect(
    await js<string>(
      `${nameMenuItem("Show context")}.getAttribute("aria-checked")`,
    ),
  ).toBe("true");
  await press("ESC");
  await pickFromName("Show context");
  expect(await blocks()).toHaveLength(shown);
  await pickFromName("Expand all");
  expect(await count("#entries details:not([open])")).toBe(0);
  await pickFromName("Show summary");
  expect(await shows()).toBe(true);
  await pickFromName("Show summary");
  expect(await shows()).toBe(false);
  await press("t s");
  expect(await shows()).toBe(true);
  expect(
    await js<string | null>(`localStorage.getItem("herdr-dashboard-summary")`),
  ).toBe(null);
});

test("nothing of the transcript draws over the head while the page scrolls up", async () => {
  await cdp("Emulation.setDeviceMetricsOverride", {
    width: 1060,
    height: 700,
    deviceScaleFactor: 1,
    mobile: false,
  });
  try {
    // #top's line starts 10 px from the window's top, under the head.
    const covered = await js<boolean>(`(() => {
      const top = document.getElementById("top");
      ${SCROLLER}.scrollTop += top.getBoundingClientRect().top - 10;
      const box = top.getBoundingClientRect();
      const at = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
      return Boolean(at?.closest("header"));
    })()`);
    expect(covered).toBe(true);
  } finally {
    await cdp("Emulation.clearDeviceMetricsOverride");
  }
});

test("the view stays still while a block above it grows, as the page scrolls in its window", () =>
  expectViewStill());

/**
 * Checks that Chrome's scroll anchoring keeps the view still while a block
 * above it grows, and makes the block as it was again.
 */
async function expectViewStill(): Promise<void> {
  await cdp("Emulation.setDeviceMetricsOverride", {
    width: 1060,
    height: 400,
    deviceScaleFactor: 1,
    mobile: false,
  });
  try {
    // The page settles at its new size before Robert scrolls.
    await nextFrames();
    await nextFrames();
    // Robert reads a little above the bottom with the wheel, which stops the
    // follow of the bottom. A scroll from a script would not stop it.
    const aboveBottom = () =>
      js<number>(
        `${SCROLLER}.scrollHeight - ${SCROLLER}.clientHeight - ${SCROLLER}.scrollTop`,
      );
    await wheel(-100);
    await waitFor(
      async () => (await aboveBottom()) > 40,
      "the view above the bottom",
    );
    await nextFrames();
    /** The first block's top and height, and the last block's top, in the window. */
    const measure = () =>
      js<number[]>(`(() => {
        const blocks = document.querySelectorAll("#entries > [data-key]");
        const top = ${SCROLLER}.getBoundingClientRect().top;
        const first = blocks[0].getBoundingClientRect();
        return [first.top - top, first.height, blocks[blocks.length - 1].getBoundingClientRect().top - top];
      })()`);
    const [first = 0, height = 0, last = 0] = await measure();
    expect(first).toBeLessThan(0);
    // The first block grows, as when its images load. Chrome's scroll
    // anchoring keeps the last one in place.
    await js(
      `document.querySelector("#entries > [data-key]").style.paddingBottom = "500px"`,
    );
    await nextFrames();
    const [, grown = 0, moved = 0] = await measure();
    expect(grown).toBeGreaterThan(height);
    expect(moved).toBe(last);
    expect(await aboveBottom()).toBeGreaterThan(40);
  } finally {
    await js(
      `document.querySelector("#entries > [data-key]").style.paddingBottom = ""`,
    );
    await cdp("Emulation.clearDeviceMetricsOverride");
  }
}

test("RET goes to the prompt box, C-c C-c sends, and ESC leaves the box", async () => {
  await press("RET");
  expect(await isFocused("#dock textarea")).toBe(true);
  await type("hello");
  await press("C-c C-c");
  // The Send button shows a check, and the result line stays empty.
  await waitFor(
    () =>
      js<boolean>(`document.querySelector("#dock .send").ariaLabel === "Sent"`),
    "the check on Send",
  );
  expect(await text("#dock .result")).toBe("");
  // With selected text, ESC first drops the selection and keeps the focus
  // and the cursor.
  await type("drop me");
  await press("C-x h");
  await press("ESC");
  expect(await isFocused("#dock textarea")).toBe(true);
  expect(
    await js<number[]>(
      `(t => [t.selectionStart, t.selectionEnd])(document.querySelector("#dock textarea"))`,
    ),
  ).toEqual([7, 7]);
  await press("C-x h");
  await press("C-w");
  await press("ESC");
  expect(await isFocused("#dock textarea")).toBe(false);
  // The keys act on the blocks again.
  await press("p");
  expect(await selected()).toEqual([(await blocks())[LAST - 1]]);
  // s-n goes down to the prompt box, and s-p up to the conversation, also
  // with selected text, which stays in the box.
  await press("s-n");
  expect(await isFocused("#dock textarea")).toBe(true);
  await type("keep me");
  await press("C-x h");
  await press("s-p");
  expect(await isFocused("#dock textarea")).toBe(false);
  expect(
    await js<string>(`document.querySelector("#dock textarea").value`),
  ).toBe("keep me");
  await press("n");
  expect(await selected()).toEqual([(await blocks())[LAST]]);
  await press("s-n");
  await press("C-x h");
  await press("C-w");
  await press("ESC");
});

test("with config.yaml's key-hints false, the page hides its keys and the line under the prompt box, and the palette, the help, and the menus keep theirs", async () => {
  const file = join(session.dir, "config.yaml");
  const saved = await Bun.file(file).text();
  /** How many kbd elements in the selector show, of how many. */
  const shownKeys = (selector: string) =>
    js<[number, number]>(`(() => {
      const keys = [...document.querySelectorAll(${JSON.stringify(`${selector} kbd`)})];
      return [keys.filter((k) => k.getClientRects().length).length, keys.length];
    })()`);
  const hintsShow = () =>
    js<boolean>(
      `document.querySelector("#dock .hints").getClientRects().length > 0`,
    );
  /**
   * Whether the selected block's commands show beside it, in a window wide
   * enough for its right margin: the check's own window is narrower.
   */
  const commandsShow = async () => {
    await cdp("Emulation.setDeviceMetricsOverride", {
      width: 1060,
      height: 700,
      deviceScaleFactor: 1,
      mobile: false,
    });
    try {
      await until(`!document.querySelector(".conversation.narrow")`);
      return await js<boolean>(
        `document.querySelector(".block-commands").checkVisibility({ visibilityProperty: true })`,
      );
    } finally {
      await cdp("Emulation.clearDeviceMetricsOverride");
    }
  };
  /** The room under the agent panel, at the dock's bottom. */
  const roomBelow = () =>
    js<number>(`(() => {
      const panel = document.querySelector("#dock .agent-panel");
      return document.getElementById("dock").getBoundingClientRect().bottom - panel.getBoundingClientRect().bottom;
    })()`);
  /** Opens the palette, the help, and the name's menu, and says how many of their keys show. */
  const keptKeys = async () => {
    await press("M-x");
    await until(`document.getElementById("palette").open`);
    const palette = await shownKeys("#palette");
    await press("C-g");
    await press("?");
    const help = await shownKeys("#help");
    await press("ESC");
    await js(`document.getElementById("name").click()`);
    await until(`document.querySelector(".menu kbd") !== null`);
    const menu = await shownKeys(".menu");
    await press("ESC");
    return [palette, help, menu].map(
      ([shown, all]) => shown > 0 && shown === all,
    );
  };

  // A block is selected, so its commands can show.
  await press("p");
  // key-hints true, the default: the line under the box and the buttons' keys show.
  expect(await hintsShow()).toBe(true);
  expect(await text("#dock .hints .keys")).toBe(
    "RET send C-j newline C-c C-r reply M-r history",
  );
  const [shown, all] = await shownKeys(".window");
  expect(shown).toBeGreaterThan(0);
  const roomWithHints = await roomBelow();
  expect(await commandsShow()).toBe(true);
  expect(await keptKeys()).toEqual([true, true, true]);

  await Bun.write(file, `${saved}key-hints: false\n`);
  try {
    // The open page takes the change without a reload.
    await until(`document.documentElement.hasAttribute("data-hide-key-hints")`);
    expect(await hintsShow()).toBe(false);
    expect(await shownKeys(".window")).toEqual([0, all]);
    // Each button with a key keeps its name, and no empty band stays under the box.
    expect(
      await js<string[]>(
        `[...document.querySelectorAll(".window button:has(kbd)")].map((b) => [...b.childNodes].filter((n) => n.nodeType === Node.TEXT_NODE).map((n) => n.textContent).join("").trim())`,
      ),
    ).toEqual([
      "pin",
      "note",
      "copy",
      "edit",
      "view",
      "open a file",
      "↓ New below",
      "Commands",
      "Keys",
    ]);
    const room = await roomBelow();
    expect(room).toBeGreaterThanOrEqual(8);
    expect(room).toBeLessThan(roomWithHints);
    // The selected block's commands hide, but stay on a touch screen, where
    // they show without their keys.
    expect(await commandsShow()).toBe(false);
    await cdp("Emulation.setTouchEmulationEnabled", { enabled: true });
    try {
      expect(await commandsShow()).toBe(true);
      expect((await shownKeys(".block-commands"))[0]).toBe(0);
    } finally {
      await cdp("Emulation.setTouchEmulationEnabled", { enabled: false });
    }
    expect(await commandsShow()).toBe(false);
    expect(await keptKeys()).toEqual([true, true, true]);
    // The overview hides its keys in the same way, and its buttons keep their names.
    await cdp("Page.navigate", { url: base });
    await until(`document.querySelector("#rows tr[data-key]") !== null`);
    await until(`document.documentElement.hasAttribute("data-hide-key-hints")`);
    expect((await shownKeys(".window"))[0]).toBe(0);
    expect(
      await js<boolean>(
        `[...document.querySelectorAll(".window button:has(kbd)")].every((b) => [...b.childNodes].some((n) => n.nodeType === Node.TEXT_NODE && n.textContent.trim()))`,
      ),
    ).toBe(true);
  } finally {
    await Bun.write(file, saved);
  }
  // The other tests expect the keys.
  await waitFor(
    () =>
      js<boolean>(
        `!document.documentElement.hasAttribute("data-hide-key-hints")`,
      ),
    "the keys back",
  );
});

test("with config.yaml's conversation.focus-prompt false, the conversation opens with the keys on its blocks, and RET or s-n goes to the prompt box", async () => {
  // beforeEach saw the box take the focus at load, as focus-prompt true has it.
  // The frame saves config.yaml's settings for its buffers, and the server
  // checks the file each second.
  const file = join(session.dir, "config.yaml");
  const saved = await Bun.file(file).text();
  const focusPrompt = () =>
    js<unknown>(
      `JSON.parse(localStorage.getItem("herdr-dashboard-view") ?? "{}").conversation?.focusPrompt`,
    );
  await Bun.write(file, `${saved}conversation:\n  focus-prompt: false\n`);
  try {
    await waitFor(async () => (await focusPrompt()) === false, "the setting");
    // load clears the saved view, so the page opens without it.
    const detour = new URL("/not-a-page", page).href;
    await cdp("Page.navigate", { url: detour });
    await until(`location.href === ${JSON.stringify(detour)}`);
    await cdp("Page.navigate", { url: page });
    await waitFor(async () => (await blocks()).length >= 6, "the blocks");
    await waitFor(
      () => js<boolean>(`!document.getElementById("dock").hidden`),
      "the panel",
    );
    await nextFrames();
    expect(await isFocused("#dock textarea")).toBe(false);
    await press("p");
    expect(await selected()).toEqual([(await blocks())[LAST - 1]]);
    await press("RET");
    expect(await isFocused("#dock textarea")).toBe(true);
    await press("ESC");
    expect(await isFocused("#dock textarea")).toBe(false);
    await press("s-n");
    expect(await isFocused("#dock textarea")).toBe(true);
    await press("ESC");
    // The page of an agent that the overview just started (openStarted in
    // main.ts) gives the box the focus anyway, and drops the hash.
    await cdp("Page.navigate", { url: detour });
    await until(`location.href === ${JSON.stringify(detour)}`);
    await cdp("Page.navigate", { url: `${page}#started` });
    await waitFor(async () => (await blocks()).length >= 6, "the blocks");
    await waitFor(
      () => js<boolean>(`!document.getElementById("dock").hidden`),
      "the panel",
    );
    await nextFrames();
    expect(await isFocused("#dock textarea")).toBe(true);
    expect(await js<string>("location.hash")).toBe("");
    await press("ESC");
    // An empty conversation has nothing to read, so its box takes the focus
    // too, without the hash.
    await session.workspace("blank", "blank", "/tmp");
    const blank = await session.agent("blank", "blank", { folder: "/tmp" });
    await waitFor(async () => {
      const res = await fetch(new URL("api/agents", base));
      const view = (await res.json()) as AgentsJson;
      const agents = view.groups.flatMap((g) => g.agents);
      return agents.find((a) => a.agentId === blank)?.state === "idle";
    }, "the blank agent");
    await cdp("Page.navigate", { url: detour });
    await until(`location.href === ${JSON.stringify(detour)}`);
    await cdp("Page.navigate", {
      url: new URL(`agents/local/${encodeURIComponent(blank)}`, base).href,
    });
    await waitFor(() => isFocused("#dock textarea"), "the focus in the box");
    expect(await blocks()).toEqual([]);
  } finally {
    await Bun.write(file, saved);
  }
  // The other tests expect the box to take the focus.
  await waitFor(async () => (await focusPrompt()) === true, "the setting back");
});

test("a prompt queued during a turn shows its sent mark only once the queue hands it to the agent, and none after C-c u (Take out) or a stop moves it into the box", async () => {
  const box = "#dock textarea";
  const queued = () =>
    js<string[]>(
      `[...document.querySelectorAll("#dock ul.queue li")].map((li) => li.firstChild.textContent)`,
    );
  const marks = () =>
    js<string[]>(
      `[...document.querySelectorAll("#sent .prompt.sent .markdown")].map((m) => m.textContent.trim())`,
    );
  await press("RET");
  await type("work 20000");
  await press("C-c C-c");
  await waitFor(
    () =>
      js<boolean>(`document.querySelector("#dock .send").ariaLabel === "Sent"`),
    "the check on Send",
  );
  for (const prompt of ["later one", "later two"]) {
    await type(prompt);
    await press("C-c C-c");
    await waitFor(
      async () => (await queued()).includes(`Queued: ${prompt}`),
      `${prompt} in the queue`,
    );
  }
  // Only the panel's queue shows a queued prompt.
  expect(await marks()).toEqual(["work 20000"]);
  // A real harness can take seconds to stop, and the runner saves its empty
  // queue before it answers: the watch then reports the queue first.
  await js(`(() => {
    window.realFetch = window.fetch;
    window.fetch = async (url, init) => {
      const reply = await window.realFetch(url, init);
      if (/\\/(stop|dequeue)$/.test(String(url)))
        await new Promise((resolve) => setTimeout(resolve, 1500));
      return reply;
    };
  })()`);
  try {
    // C-c u takes the newest one out, as its Take out button does.
    await press("C-c u");
    await waitFor(
      async () =>
        (await js<string>(`document.querySelector("${box}").value`)) ===
        "later two",
      "later two in the box",
    );
    expect(await queued()).toEqual(["Queued: later one"]);
    expect(await marks()).toEqual(["work 20000"]);
    await press("C-x h");
    await press("C-w");
    await press("C-c C-k");
    await waitFor(
      async () =>
        (await js<string>(`document.querySelector("${box}").value`)) ===
        "later one",
      "the queued prompt in the box",
    );
    expect(await marks()).toEqual(["work 20000"]);
  } finally {
    await js(`window.fetch = window.realFetch`);
  }
  // A queued prompt gets its mark when the turn's end sends it. The panel
  // sends again once it learned that the stop took.
  await waitFor(
    () => js<boolean>(`document.querySelector("#dock button.stop").hidden`),
    "the end of the stop",
    5_000,
  );
  await press("C-x h");
  await press("C-w");
  await type("work 1500");
  await press("C-c C-c");
  await waitFor(
    async () => (await marks()).includes("work 1500"),
    "the mark of work 1500",
    5_000,
  );
  await type("after the turn");
  await press("C-c C-c");
  await waitFor(
    async () => (await queued()).includes("Queued: after the turn"),
    "after the turn in the queue",
    5_000,
  );
  expect(await marks()).toEqual(["work 20000", "work 1500"]);
  await waitFor(
    async () => (await marks()).includes("after the turn"),
    "the mark of after the turn",
    5_000,
  );
  expect(await queued()).toEqual([]);
});

test("two queued prompts batched into one transcript entry leave no stuck sent mark even when the transcript arrives before the queue clears", async () => {
  const queued = () =>
    js<string[]>(
      `[...document.querySelectorAll("#dock ul.queue li")].map((li) => li.firstChild.textContent)`,
    );
  const marks = () =>
    js<string[]>(
      `[...document.querySelectorAll("#sent .prompt.sent .markdown")].map((m) => m.textContent.trim())`,
    );
  const saved = await Bun.file(transcript).text();
  try {
    await press("RET");
    await type("work 1500");
    await press("C-c C-c");
    await waitFor(
      async () => (await marks()).includes("work 1500"),
      "the mark of work 1500",
      5_000,
    );
    await type("first batched prompt ");
    await press("C-c C-c");
    await waitFor(
      async () => (await queued()).includes("Queued: first batched prompt "),
      "first batched prompt in the queue",
      5_000,
    );
    await type("second batched prompt");
    await press("C-c C-c");
    await waitFor(
      async () => (await queued()).includes("Queued: second batched prompt"),
      "second batched prompt in the queue",
      5_000,
    );
    // Transcript records the batched entry before the queue-empty record arrives.
    appendFileSync(
      transcript,
      user("first batched prompt \n\nsecond batched prompt", {
        uuid: "batched-early",
      }),
    );
    await waitFor(
      () =>
        js<boolean>(
          `document.querySelector("#entries")?.textContent?.includes("second batched prompt") ?? false`,
        ),
      "the batched prompt entry in the conversation",
      5_000,
    );
    await waitFor(
      async () => (await queued()).length === 0,
      "the queue to drain",
      5_000,
    );
    // Let followQueue's microtasks settle and render.
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(await marks()).not.toContain("first batched prompt");
    expect(await marks()).not.toContain("second batched prompt");

    // Reverse ordering: queue drains first so both marks show, then the batched
    // transcript entry arrives and clears both marks.
    await type("work 1500");
    await press("C-c C-c");
    await waitFor(
      async () => (await marks()).filter((m) => m === "work 1500").length >= 2,
      "the second work 1500 mark",
      5_000,
    );
    await type("third batched prompt");
    await press("C-c C-c");
    await waitFor(
      async () => (await queued()).includes("Queued: third batched prompt"),
      "third batched prompt in the queue",
      5_000,
    );
    await type("fourth batched prompt");
    await press("C-c C-c");
    await waitFor(
      async () => (await queued()).includes("Queued: fourth batched prompt"),
      "fourth batched prompt in the queue",
      5_000,
    );
    await waitFor(
      async () =>
        (await marks()).includes("third batched prompt") &&
        (await marks()).includes("fourth batched prompt"),
      "both batched marks to show after the queue drains",
      5_000,
    );
    appendFileSync(
      transcript,
      user("third batched prompt\n\nfourth batched prompt", {
        uuid: "batched-late",
      }),
    );
    await waitFor(
      async () =>
        !(await marks()).includes("third batched prompt") &&
        !(await marks()).includes("fourth batched prompt"),
      "both batched marks to clear once the transcript entry arrives",
      5_000,
    );
  } finally {
    await Bun.write(transcript, saved);
  }
});

test("a rewind of a working agent puts its queued prompts into the box, and marks none of them sent", async () => {
  const box = "#dock textarea";
  const queued = () =>
    js<string[]>(
      `[...document.querySelectorAll("#dock ul.queue li")].map((li) => li.firstChild.textContent)`,
    );
  const marks = () =>
    js<string[]>(
      `[...document.querySelectorAll("#sent .prompt.sent .markdown")].map((m) => m.textContent.trim())`,
    );
  await press("RET");
  await type("work 20001");
  await press("C-c C-c");
  await waitFor(
    () =>
      js<boolean>(`document.querySelector("#dock .send").ariaLabel === "Sent"`),
    "the check on Send",
  );
  await type("queued here");
  await press("C-c C-c");
  await waitFor(
    async () => (await queued()).includes("Queued: queued here"),
    "queued here in the queue",
  );
  // The stand-in rewinds as the server does, with a harness that refuses:
  // the real stop empties the queue, and the answer comes once the watch
  // has reported the empty queue, as after a harness's slow rewind.
  await js(`(() => {
    window.realFetch = window.fetch;
    window.fetch = async (url, init) => {
      if (!String(url).endsWith("/rewind")) return window.realFetch(url, init);
      const stop = await window.realFetch(String(url).replace(/rewind$/, "stop"), {
        ...init,
        body: JSON.stringify({ id: crypto.randomUUID(), at: Date.now() }),
      });
      const { prompts } = await stop.json();
      while (document.querySelector("#dock ul.queue li"))
        await new Promise((resolve) => setTimeout(resolve, 50));
      return Response.json({ error: "Claude refused", prompts }, { status: 409 });
    };
  })()`);
  try {
    await js(`document.querySelectorAll("#entries .rewind")[0].click()`);
    await until(`document.getElementById("rewind-dialog").open`);
    await js(
      `document.querySelector("#rewind-dialog button[value=rewind]").click()`,
    );
    await waitFor(
      async () =>
        (await js<string>(`document.querySelector("${box}").value`)) ===
        "queued here",
      "the queued prompt in the box",
    );
    expect(await text("#notice")).toBe("Rewind failed: Claude refused");
    expect(await marks()).not.toContain("queued here");
  } finally {
    await js(`window.fetch = window.realFetch`);
  }
  await waitFor(
    () => js<boolean>(`document.querySelector("#dock button.stop").hidden`),
    "the end of the stop",
    5_000,
  );
  await press("C-x h");
  await press("C-w");
  await press("ESC");
});

test("stopping a working agent before it replies rewinds the last prompt back into the box before queued prompts", async () => {
  const saved = await Bun.file(transcript).text();
  const box = "#dock textarea";
  const queued = () =>
    js<string[]>(
      `[...document.querySelectorAll("#dock ul.queue li")].map((li) => li.firstChild.textContent)`,
    );
  try {
    appendFileSync(
      transcript,
      user("Prompt with a typo.", {
        uuid: "u-unreplied",
        parentUuid: null,
      }),
    );
    await waitFor(
      async () =>
        (await text("#entries"))?.includes("Prompt with a typo.") ?? false,
      "the unreplied prompt in the transcript",
    );
    await session.prompt(pane, "work 20000");
    await waitFor(
      () => js<boolean>(`!document.querySelector("#dock button.stop").hidden`),
      "the Stop button",
    );
    await press("RET");
    await type("queued follow-up");
    await press("C-c C-c");
    await waitFor(
      async () => (await queued()).includes("Queued: queued follow-up"),
      "queued follow-up in the queue",
    );
    await press("C-c C-k");
    await waitFor(
      async () =>
        (await js<string>(`document.querySelector("${box}").value`)) ===
        "Prompt with a typo.\n\nqueued follow-up",
      "both prompts in the box",
      5_000,
    );
    expect(await isFocused(box)).toBe(true);
    expect(
      await js<string>(
        `document.querySelector("#dock p.result").textContent ?? ""`,
      ),
    ).toBe("Stopped. The prompt and queued prompts are in this box now.");
    expect(await session.log(pane)).toContain("rewound to: u-unreplied");
    await waitFor(
      () =>
        js<boolean>(
          `[...document.querySelectorAll("#entries .prompt")].find((p) => p.textContent.includes("Prompt with a typo."))?.classList.contains("rewound") ?? false`,
        ),
      "the rewound prompt folded",
    );
    await press("C-x h");
    await press("C-w");
    await press("ESC");
  } finally {
    await Bun.write(transcript, saved);
  }
});

test("the reply shows while the agent writes it, and its transcript entry takes its place once, without a jump", async () => {
  const words = "Alpha beta gamma delta epsilon zeta.";
  const streamed = () =>
    js<string>(`document.getElementById("streamed").textContent`);
  // At each change of the page, how often the whole reply shows.
  await js(`(() => {
    window.copies = [];
    const count = () => [...document.querySelectorAll("#entries .reply .markdown, #streamed .markdown")]
      .filter((m) => m.textContent.includes(${JSON.stringify(words)})).length;
    new MutationObserver(() => window.copies.push(count()))
      .observe(document.body, { subtree: true, childList: true, characterData: true });
  })()`);
  const saved = await Bun.file(transcript).text();
  try {
    // The fake writes the message s1 word by word, then works on.
    await session.prompt(pane, `say s1 1200 ${words}; work 20000`);
    await waitFor(
      async () => (await streamed()).includes("Alpha beta"),
      "the reply while it grows",
    );
    expect(await text("#streamed .head")).toBe("writing");
    await waitFor(
      async () => (await streamed()).includes(words),
      "the whole reply",
    );
    // Robert reads further up with the wheel, so the page does not follow
    // the bottom.
    await wheel(-100);
    await nextFrames();
    /** The reply keeps its position and color even when followed by a tool call. */
    const place = (block: string) =>
      js<(number | string)[]>(`(() => {
        const reply = ${block};
        const { top, height } = reply.getBoundingClientRect();
        const root = ${SCROLLER};
        return [top, height, root.scrollTop, root.scrollHeight, getComputedStyle(reply).color];
      })()`);
    const before = await place(`document.querySelector("#streamed article")`);
    // Claude writes the message's line with its ID.
    appendFileSync(
      transcript,
      line({
        type: "assistant",
        message: {
          id: "s1",
          role: "assistant",
          content: [{ type: "text", text: words }],
          stop_reason: "tool_use",
        },
      }),
    );
    await waitFor(
      async () => (await streamed()) === "",
      "the entry in the reply's place",
    );
    await nextFrames();
    expect(
      await place(
        `[...document.querySelectorAll("#entries article.reply")].at(-1)`,
      ),
    ).toEqual(before);
    const copies = await js<number[]>("window.copies");
    expect(copies).toContain(1);
    expect(copies.slice(copies.indexOf(1))).toEqual(
      copies.slice(copies.indexOf(1)).map(() => 1),
    );
  } finally {
    await session.reportAgent(pane, "claude", "idle");
    await Bun.write(transcript, saved);
  }
});

test("a stop drops the reply that the transcript does not hold", async () => {
  const streamed = () =>
    js<string>(`document.getElementById("streamed").textContent`);
  await session.prompt(pane, "say s2 600 Never finished; work 20000");
  await waitFor(
    async () => (await streamed()).includes("Never finished"),
    "the reply while it grows",
  );
  await session.reportAgent(pane, "claude", "idle");
  await waitFor(async () => (await streamed()) === "", "no reply after a stop");
  expect(await text("#entries")).not.toContain("Never finished");
});

test("an agent that closes in the middle of a reply leaves no reply behind", async () => {
  // An agent of its own, since the close ends it.
  const closing = await session.agent("streamer", workspace, {
    folder: "/tmp",
  });
  await waitFor(async () => {
    const res = await fetch(new URL("api/agents", base));
    const view = (await res.json()) as AgentsJson;
    return view.groups.some((g) => g.agents.some((a) => a.agentId === closing));
  }, "the agent on the list");
  await load(new URL(`agents/local/${closing}`, base).href);
  await session.prompt(closing, "say s3 5000 Cut off in the middle of it");
  const streamed = async () => (await text("#streamed")) ?? "";
  await waitFor(
    async () => (await streamed()).includes("Cut off"),
    "the reply while it grows",
  );
  // As a death, a close by another dashboard takes the agent off the list.
  await session.ama(["agent", "close", closing]);
  await waitFor(async () => (await streamed()) === "", "no reply");
});

test("a divider entry, such as an API error, scrolls with the conversation, apart from the frame's window dividers", async () => {
  // The frame's dividers between windows once shared the class, so an
  // entry's divider stood still in its window while the page scrolled.
  const position = await js<string>(`(() => {
    const divider = document.createElement("div");
    divider.className = "divider entry";
    document.getElementById("entries").append(divider);
    const position = getComputedStyle(divider).position;
    divider.remove();
    return position;
  })()`);
  expect(position).toBe("static");
});

test("a question that comes while Robert types in the prompt box takes the focus", async () => {
  await press("RET");
  await type("ask choice");
  await press("C-c C-c");
  await until(`!document.querySelector("#dock .question-form").hidden`);
  await waitFor(
    () => isFocused('#dock .current input.pick[value="0"]'),
    "the focus in the form",
  );
  await press("RET");
  await until(`document.querySelector("#dock .question-form").hidden`);
});

test("with immediate-send off, RET starts a new line, C-RET and C-c RET work, the Send button is an outline, and the line under the box says so", async () => {
  const box = "#dock textarea";
  const prompt = () => js<string>(`document.querySelector("${box}").value`);
  const outline = () =>
    js<boolean>(
      `document.querySelector("#dock .send").classList.contains("outline")`,
    );
  /** Runs the command that the words find in the palette, and goes back to the box. */
  const run = async (words: string, echo: string) => {
    await press("M-x");
    await type(words);
    await press("RET");
    await waitFor(async () => (await text("#echo")) === echo, echo);
    await js(`document.querySelector("${box}").focus()`);
  };
  await press("RET");
  await type("one");
  expect(await outline()).toBe(false);
  await run(
    "immediate-send off",
    "immediate-send is off: RET starts a new line",
  );
  expect(await outline()).toBe(true);
  expect(await text("#dock .hints .keys")).toBe(
    "C-RET send RET newline C-c C-r reply M-r history",
  );
  await press("RET");
  await type("two");
  expect(await prompt()).toBe("one\ntwo");
  // The other keys of send still send.
  await press("C-RET");
  await waitFor(async () => (await prompt()) === "", "the sent prompt");
  // The toggle turns the mode on again, also from a key that ends in RET:
  // the box keeps RET only when it ends no key sequence. The server checks
  // config.yaml each second, so the check presses the key until it works.
  const file = join(session.dir, "config.yaml");
  const saved = await Bun.file(file).text();
  await Bun.write(
    file,
    `${saved}keys:\n  conversation:\n    immediate-send: [C-c RET]\n`,
  );
  try {
    await waitFor(async () => {
      await press("C-c RET");
      return (
        (await text("#echo")) === "immediate-send is on: RET sends the prompt"
      );
    }, "C-c RET to turn immediate-send on");
    expect(await prompt()).toBe("");
  } finally {
    await Bun.write(file, saved);
  }
  await run("immediate-send on", "immediate-send is on: RET sends the prompt");
  expect(await outline()).toBe(false);
  expect(await text("#dock .hints .keys")).toBe(
    "RET send C-j newline C-c C-r reply M-r history",
  );
  await type("three");
  await press("RET");
  await waitFor(async () => (await prompt()) === "", "the sent prompt");
});

/** Reloads the page with its drafts: load() clears them. */
async function reload(): Promise<void> {
  await js("window.before = true");
  await cdp("Page.reload", {});
  await waitFor(
    async () =>
      !(await js("window.before")) && (await isFocused("#dock textarea")),
    "the focus in the reloaded box",
  );
}

test("the prompt box keeps its text and selection over a reload without selecting all text, and a sent prompt leaves none", async () => {
  const box = "#dock textarea";
  const range = () =>
    js<[number, number, string]>(
      `(() => { const t = document.querySelector("${box}"); return [t.selectionStart, t.selectionEnd, t.selectionDirection]; })()`,
    );
  await press("RET");
  await type("keep me");
  await press("C-b C-b");
  expect((await range()).slice(0, 2)).toEqual([5, 5]);
  await reload();
  expect(await js<string>(`document.querySelector("${box}").value`)).toBe(
    "keep me",
  );
  // Without a prior selection, nothing is selected and the cursor stays at 5.
  expect((await range()).slice(0, 2)).toEqual([5, 5]);
  // A selection in the prompt box stays across a reload, with its direction.
  await js(
    `document.querySelector("${box}").setSelectionRange(1, 4, "backward")`,
  );
  await reload();
  expect(await range()).toEqual([1, 4, "backward"]);
  await press("RET");
  await waitFor(
    () =>
      js<boolean>(`document.querySelector("#dock .send").ariaLabel === "Sent"`),
    "the check on Send",
  );
  await reload();
  expect(await js<string>(`document.querySelector("${box}").value`)).toBe("");
});

test("/btw asks a side question, the box asks follow-ups, C-c b sets the chat aside and opens it again, and it lasts over a reload", async () => {
  const box = "#dock textarea";
  const prompt = () => js<string>(`document.querySelector("${box}").value`);
  const answers = () =>
    js<string[]>(
      `[...document.querySelectorAll("#dock .side-a")].map((a) => a.textContent.trim())`,
    );
  const aside = () =>
    js<boolean>(`document.querySelector("#dock .side-box").matches(".aside")`);
  await press("RET");
  await type("/btw Why the cap?");
  await press("RET");
  await waitFor(async () => (await answers()).length === 1, "the answer");
  expect(await answers()).toEqual(["Side answer 1: Why the cap?"]);
  expect(await prompt()).toBe("");
  // The open chat takes the next question, with the first as its history.
  await type("And the reset?");
  await press("RET");
  await waitFor(async () => (await answers()).length === 2, "the follow-up");
  expect((await answers())[1]).toBe("Side answer 2: And the reset?");
  expect(await text("#dock .side-box .side-head")).toContain("Side question");
  // Each question with its answer is a block after the conversation's: the
  // keys select it and copy it, and the head's icon copies the whole chat.
  const selectedSide = () =>
    js<string | undefined>(
      `document.querySelector("#dock .side-exchange.selected")?.dataset.key`,
    );
  await press("ESC");
  // M-> goes to the end of the conversation, and from there of the side chat.
  for (let i = 0; i < 3 && (await selectedSide()) !== "side-1"; i++)
    await press("M->");
  expect(await selectedSide()).toBe("side-1");
  await js(`navigator.clipboard.writeText("")`);
  await press("w w");
  await untilClipboard(
    "Question: And the reset?\n\nSide answer 2: And the reset?",
  );
  await press("p");
  expect(await selectedSide()).toBe("side-0");
  await press("w <");
  await until(
    `navigator.clipboard.readText().then((t) => /, side answer:/.test(t) && t.includes("Side answer 1: Why the cap?"))`,
  );
  await js(`document.querySelector("#dock .side-copy").click()`);
  await untilClipboard(
    "Question: Why the cap?\n\nSide answer 1: Why the cap?\n\n---\n\nQuestion: And the reset?\n\nSide answer 2: And the reset?",
  );
  // The cursor in a block's text goes on from the conversation's last line
  // into the side chat, selects text there as in any block, and from the
  // side chat's last line goes on into the prompt box.
  const pointIn = () =>
    js<string | undefined>(
      `getSelection().focusNode?.parentElement?.closest(".side-exchange")?.dataset.key`,
    );
  await press("p");
  expect(await selectedSide()).toBeUndefined();
  for (let i = 0; i < 6 && (await selectedSide()) !== "side-0"; i++)
    await press("<down>");
  expect(await selectedSide()).toBe("side-0");
  expect(await pointIn()).toBe("side-0");
  await press("C-a");
  await press("C-SPC");
  await press("C-e");
  await press("M-w");
  await untilClipboard("Why the cap?");
  // From the side chat's first line, it goes back up into the conversation.
  await press("<up>");
  expect(await selectedSide()).toBeUndefined();
  expect(await pointIn()).toBeUndefined();
  await press("M->");
  expect(await pointIn()).toBe("side-1");
  await press("<down>");
  expect(await isFocused(box)).toBe(true);
  // Set aside: one line, and the box sends prompts again.
  await press("C-c b");
  expect(await aside()).toBe(true);
  expect(await text("#dock .side-line")).toContain("2 asked");
  expect(await js<string>(`document.querySelector("${box}").placeholder`)).toBe(
    "Prompt for this agent.",
  );
  await reload();
  expect(await aside()).toBe(true);
  // C-c b works from the list too, and the chat that it opens takes the focus into the prompt box.
  await js(`document.activeElement?.blur()`);
  await press("C-c b");
  expect(await aside()).toBe(false);
  expect(await isFocused(box)).toBe(true);
  expect(await answers()).toHaveLength(2);
  // A /btw adds to the open chat, and the close button ends it.
  await type("/btw Third?");
  await press("RET");
  await waitFor(async () => (await answers()).length === 3, "the third");
  await js(`document.querySelector("#dock .side-close").click()`);
  const hidden = () =>
    js<boolean>(`document.querySelector("#dock .side-box").hidden`);
  expect(await hidden()).toBe(true);
  // From the list, C-c b starts a new chat, and C-c B ends it.
  await js(`document.activeElement?.blur()`);
  await press("C-c b");
  expect(await hidden()).toBe(false);
  await js(`document.activeElement?.blur()`);
  await press("C-c B");
  expect(await hidden()).toBe(true);
});

test("C-c b in the question form opens the side chat, whose prompt box asks it while the agent is blocked", async () => {
  const form = "#dock .question-form";
  const box = "#dock textarea";
  const formShown = () =>
    js<boolean>(`!document.querySelector("${form}").hidden`);
  const boxShown = () =>
    js<boolean>(`!document.querySelector("#dock .prompt-form").hidden`);
  await press("RET");
  await type("ask choice");
  await press("C-c C-c");
  await until(`!document.querySelector("${form}").hidden`);
  await waitFor(() => isFocused(`${form} input.pick`), "the focus in the form");
  expect(await boxShown()).toBe(false);
  await press("C-c b");
  expect(await boxShown()).toBe(true);
  expect(await isFocused(box)).toBe(true);
  await type("What does it ask?");
  await press("RET");
  await waitFor(
    async () => (await count("#dock .side-a")) === 1,
    "the side answer",
  );
  expect(await formShown()).toBe(true);
  // Set aside, the box hides again, and the form takes the focus.
  await press("C-c b");
  expect(await boxShown()).toBe(false);
  expect(await isFocused(`${form} input.pick`)).toBe(true);
  await press("RET");
  await until(`document.querySelector("${form}").hidden`);
  expect(await boxShown()).toBe(true);
  await press("RET C-c B");
  expect(
    await js<boolean>(`document.querySelector("#dock .side-box").hidden`),
  ).toBe(true);
});

test("M-w copies selected text from an interactive prompt, and C-y/M-y/C-w work in its Other input", async () => {
  const form = "#dock .question-form";
  await js(`navigator.clipboard.writeText("")`);
  await js(`localStorage.removeItem("kill-ring")`);
  await press("RET");
  await type("ask choice");
  await press("C-c C-c");
  await until(`!document.querySelector("${form}").hidden`);
  await waitFor(() => isFocused(`${form} input.pick`), "the focus in the form");

  // 1. Focus is on a radio button inside .question-form; selecting text in .question-text and pressing M-w copies it.
  const qText = await js<string>(`(() => {
    const el = document.querySelector("${form} .question-text");
    const range = document.createRange();
    range.selectNodeContents(el);
    const sel = document.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
    return String(sel);
  })()`);
  expect(qText.length).toBeGreaterThan(0);
  await press("M-w");
  await untilClipboard(qText);
  expect(await js<boolean>(`document.getSelection().isCollapsed`)).toBe(true);

  // 2. Focus is on body (conversation point active); selecting text in .option-label (outside .block) and pressing M-w copies it.
  const optText = await js<string>(`(() => {
    document.activeElement?.blur();
    const el = document.querySelector("${form} .option-label");
    const range = document.createRange();
    range.selectNodeContents(el);
    const sel = document.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
    return String(sel);
  })()`);
  expect(optText.length).toBeGreaterThan(0);
  await press("M-w");
  await untilClipboard(optText);

  // 3. In the question form's Other input, C-y yanks the option label, M-y cycles to the question text, and C-w kills it.
  await js(`document.querySelector("${form} .other-text").focus()`);
  await press("C-y");
  await until(
    `document.querySelector("${form} .other-text").value === ${JSON.stringify(optText)}`,
  );
  await press("M-y");
  await until(
    `document.querySelector("${form} .other-text").value === ${JSON.stringify(qText)}`,
  );
  await press("C-x h C-w");
  expect(
    await js<string>(`document.querySelector("${form} .other-text").value`),
  ).toBe("");

  // 4. A long answer wraps, and the field grows with it; RET still answers.
  const other = `document.querySelector("${form} .other-text")`;
  const oneLine = await js<number>(`${other}.offsetHeight`);
  await type("a long answer that runs on ".repeat(12));
  await until(`${other}.offsetHeight > ${oneLine * 2}`);
  expect(
    await js<boolean>(`${other}.scrollWidth <= ${other}.clientWidth`),
  ).toBe(true);
  await press("RET");
  await until(`document.querySelector("${form}").hidden`);
});

test("the question form's text is text of the page: a cursor move leaves a row for it, and RET comes back to the option under the cursor", async () => {
  const form = "#dock .question-form";
  const pick = (n: number) => `${form} .current input.pick[value="${n}"]`;
  /** The text of the option or the question that holds the page's cursor. */
  const at = () =>
    js<string>(`(() => {
      const { focusNode } = document.getSelection();
      const parent = focusNode?.parentElement;
      return parent?.closest(".option-label, .question-text")?.textContent ?? "";
    })()`);
  await js(`navigator.clipboard.writeText("")`);
  await press("RET");
  await type("ask choice");
  await press("C-c C-c");
  await until(`!document.querySelector("${form}").hidden`);
  await waitFor(() => isFocused(pick(0)), "the focus on the first option");
  // The arrows stay with the rows, and pick in a single-select question.
  await press("<down>");
  expect(await isFocused(pick(1))).toBe(true);
  // A move of the cursor leaves the row, and starts at its option's text.
  await press("C-f");
  expect(await isFocused(`${form} input`)).toBe(false);
  expect(await at()).toBe("Blue");
  expect(await js<number>(`document.getSelection().focusOffset`)).toBe(1);
  expect(
    await js<boolean>(
      `document.querySelector("${form} .question-page.current").classList.contains("selected")`,
    ),
  ).toBe(true);
  // There the keys select and copy, and the arrows move the cursor too.
  await press("C-a C-SPC C-e M-w");
  await untilClipboard("Blue");
  await press("<up>");
  expect(await at()).toBe("Red");
  await press("C-p");
  expect(await at()).toBe("Which color?");
  // RET in an option's text goes back to its row, and picks it.
  await press("C-n RET");
  await waitFor(() => isFocused(pick(0)), "the focus on the first option");
  expect(
    await js<boolean>(
      `document.querySelector(${JSON.stringify(pick(0))}).checked`,
    ),
  ).toBe(true);
  await press("RET");
  await until(`document.querySelector("${form}").hidden`);
});

test("C-c f, as F, with an open side chat forks with its questions as the first prompt and closes it, and C-c B closes a side chat", async () => {
  const answers = () => count("#dock .side-a");
  const sideShown = () =>
    js<boolean>(`!document.querySelector("#dock .side-box").hidden`);
  // C-c B ends a side chat.
  await press("RET");
  await type("/btw First?");
  await press("RET");
  await waitFor(async () => (await answers()) === 1, "the answer");
  await press("C-c B");
  expect(await sideShown()).toBe(false);

  await type("/btw Why the cap?");
  await press("RET");
  await waitFor(async () => (await answers()) === 1, "the answer");
  expect(await text("#dock .side-fork")).toBe("Keep as a branch");
  // C-c f forks from the prompt box, where F types (as in "First?" above).
  await press("C-c f");
  await until(`document.getElementById("fork-dialog").open`);
  expect(await text("#fork-title")).toBe("New branch with the side questions");
  expect(await js<boolean>(`document.getElementById("fork-side").hidden`)).toBe(
    false,
  );
  expect(await js<string>(`document.getElementById("fork-tab").value`)).toBe(
    "chat side",
  );
  await press("RET");
  await waitFor(
    () => js<boolean>(`location.href !== ${JSON.stringify(page)}`),
    "the conversation page of the fork",
    30_000,
  );
  const fork = decodeURIComponent(
    (await js<string>("location.pathname")).split("/")[3] ?? "",
  );
  // The side chat went to the fork, as its first prompt.
  expect(
    await js<string | null>(
      `sessionStorage.getItem(${JSON.stringify(`ama-side:local/${pane}`)})`,
    ),
  ).toBeNull();
  await waitFor(async () => {
    const record = JSON.parse(await session.ama(["agent", "get", fork]));
    return record.turns === 1;
  }, "the fork's first turn");
  await session.ama(["agent", "close", fork]);
}, 45_000);

test("C-M-s stages the prompt, C-M-S takes the newest back or swaps it with the box's text, and a send brings the next one with its image", async () => {
  const box = "#dock textarea";
  const prompt = () => js<string>(`document.querySelector("${box}").value`);
  const staged = () =>
    js<string>(`(() => {
      const note = document.querySelector("#dock .staged");
      return note.hidden ? "" : note.textContent;
    })()`);
  const thumbnails = () => count("#dock .prompt-image img");
  await press("RET");
  // The first staged prompt names a pasted image.
  await js(`{
    const box = document.querySelector("${box}");
    const bytes = Uint8Array.from(atob("${PNG}"), (c) => c.charCodeAt(0));
    const clipboardData = new DataTransfer();
    clipboardData.items.add(new File([bytes], "a.png", { type: "image/png" }));
    box.dispatchEvent(new ClipboardEvent("paste", { clipboardData, cancelable: true }));
  }`);
  await waitFor(async () => (await thumbnails()) === 1, "the thumbnail");
  await type("first");
  await press("C-M-s");
  expect(await prompt()).toBe("");
  expect(await staged()).toBe("1 staged");
  expect(await thumbnails()).toBe(0);
  await type("second");
  await press("C-M-s");
  expect(await staged()).toBe("2 staged");
  // With text in the box, C-M-S swaps it with the newest staged prompt.
  await type("third");
  await press("C-M-S");
  expect(await prompt()).toBe("second");
  expect(await staged()).toBe("2 staged");
  await press("C-M-S");
  expect(await prompt()).toBe("third");
  // The stack outlives a reload.
  await reload();
  expect(await staged()).toBe("2 staged");
  // A send brings the newest staged prompt.
  await press("RET");
  await waitFor(async () => (await prompt()) === "second", "the next prompt");
  expect(await staged()).toBe("1 staged");
  await press("RET");
  await waitFor(
    async () => (await prompt()) === "[Image #1] first",
    "the prompt with the image",
  );
  expect(await staged()).toBe("");
  // The send of "second" kept the image that a staged prompt names.
  await waitFor(async () => (await thumbnails()) === 1, "the image back");
  await press("C-M-S");
  expect(await prompt()).toBe("[Image #1] first");
});

test("a slash at the start of the prompt or after a space lists the agent's commands, and the list keeps its keys", async () => {
  const menu = "#dock .completion";
  const shown = () => js<boolean>(`!document.querySelector("${menu}").hidden`);
  const names = () =>
    js<string[]>(
      `[...document.querySelectorAll("${menu} .name")].map((n) => n.textContent)`,
    );
  const prompt = () =>
    js<string>(`document.querySelector("#dock textarea").value`);
  const clear = () =>
    js(`{
      const box = document.querySelector("#dock textarea");
      box.value = "";
      box.dispatchEvent(new Event("input", { bubbles: true }));
    }`);
  await press("RET");
  await type("/co");
  await waitFor(shown, "the list");
  // Those that start with the word come first.
  expect(await names()).toEqual(["/compact", "/autocompact"]);
  await press("C-n");
  await press("TAB");
  expect(await prompt()).toBe("/autocompact ");
  expect(await shown()).toBe(false);
  // A slash after a space in the text completes too.
  await type("then /com");
  await waitFor(shown, "the list in the text");
  await press("TAB");
  expect(await prompt()).toBe("/autocompact then /compact ");
  // ESC closes the list, and the box keeps the focus.
  await clear();
  await type("/");
  await waitFor(shown, "the list again");
  await press("ESC");
  expect(await shown()).toBe(false);
  expect(await isFocused("#dock textarea")).toBe(true);
  // RET completes a part of a word.
  await type("c");
  await waitFor(shown, "the list for /c");
  await press("RET");
  expect(await prompt()).toBe("/compact ");
  // RET on a word that names the selected command sends the prompt.
  await clear();
  await type("/compact");
  await waitFor(shown, "the list for /compact");
  await press("RET");
  await waitFor(
    () =>
      js<boolean>(`document.querySelector("#dock .send").ariaLabel === "Sent"`),
    "the check on Send",
  );
});

test("C-x C-f lists the files and folders in the agent's folder, and a folder goes on with what it holds", async () => {
  // A git repository of the test's own, so git lists the files in its order.
  const folder = join(session.dir, "files");
  mkdirSync(join(folder, "src", "page"), { recursive: true });
  for (const file of ["notes.md", "src/main.ts", "src/page/main.ts"])
    writeFileSync(join(folder, file), "");
  await Bun.$`git -C ${folder} init -q`.quiet();
  await session.workspace("filer", "filer", folder);
  const filer = await session.agent("filer", "filer", { folder });
  await waitFor(async () => {
    const res = await fetch(new URL("api/agents", base));
    const view = (await res.json()) as AgentsJson;
    return view.groups.some((g) => g.agents.some((a) => a.agentId === filer));
  }, "the agent");
  await load(new URL(`agents/local/${encodeURIComponent(filer)}`, base).href);
  const box = "#dock textarea";
  await waitFor(() => isFocused(box), "the focus in the box");
  const menu = "#dock .completion";
  const shown = () => js<boolean>(`!document.querySelector("${menu}").hidden`);
  const names = () =>
    js<string[]>(
      `[...document.querySelectorAll("${menu} .name")].map((n) => n.textContent)`,
    );
  const prompt = () => js<string>(`document.querySelector("${box}").value`);
  const listed = (expected: string[]) =>
    waitFor(
      async () => JSON.stringify(await names()) === JSON.stringify(expected),
      `the list ${expected.join(", ")}`,
    );

  // An "@" no longer opens the list.
  await type("see @main");
  await Bun.sleep(300);
  expect(await shown()).toBe(false);
  // C-x C-f lists the files that fit the path at the cursor: a file's own
  // name first, and then the one in fewer folders. A typed "@" stays.
  await press("C-x C-f");
  await listed(["@src/main.ts", "@src/page/main.ts"]);
  await press("TAB");
  expect(await prompt()).toBe("see @src/main.ts ");
  expect(await shown()).toBe(false);
  // Without an "@", a pick puts in the bare path. A folder goes in without
  // a space, and the list shows what it holds.
  await type("pa");
  await press("C-x C-f");
  await listed(["src/page/", "src/page/main.ts"]);
  await press("TAB");
  expect(await prompt()).toBe("see @src/main.ts src/page/");
  await listed(["src/page/main.ts"]);
  await press("RET");
  expect(await prompt()).toBe("see @src/main.ts src/page/main.ts ");
  // The files load again each time the list opens, so a new one shows.
  writeFileSync(join(folder, "src", "new.ts"), "");
  await type("new");
  await press("C-x C-f");
  await listed(["src/new.ts"]);
  // An absolute path lists what its folder holds, and each folder that a
  // pick names loads again.
  // The test folder's path holds characters that type cannot press.
  await js(
    `document.execCommand("insertText", false, ${JSON.stringify(` ${folder}`)})`,
  );
  await type("/sr");
  await press("C-x C-f");
  await listed([`${folder}/src/`]);
  await press("TAB");
  await listed([
    `${folder}/src/main.ts`,
    `${folder}/src/new.ts`,
    `${folder}/src/page/`,
  ]);
  // "$" lists the variables that name folders, and a pick lists what the
  // variable's folder holds, with the variable kept. type cannot press "$".
  await js(`document.execCommand("insertText", false, " $HOM")`);
  await press("C-x C-f");
  await waitFor(
    async () => (await names())[0] === "$HOME/",
    "the variable $HOME",
  );
  await press("TAB");
  expect((await prompt()).endsWith(" $HOME/")).toBe(true);
  await waitFor(async () => {
    const list = await names();
    return list.length > 0 && list.every((n) => n.startsWith("$HOME/"));
  }, "what $HOME holds");
  // A path from "~/" also matches the folders deeper under the home
  // folder, as the Start dialog does. The home folder is the real one, so
  // the check picks a folder of its list.
  const res = await fetch(new URL("api/folders/local", base));
  const { folders } = (await res.json()) as { folders: string[] };
  const deep = folders.find((f) => /^~\/[^\s/]+\/[^\s/]+\/$/.test(f)) ?? "";
  const name = deep.split("/").at(-2) ?? "";
  await js(
    `document.execCommand("insertText", false, ${JSON.stringify(` ~/${name}`)})`,
  );
  await press("C-x C-f");
  await waitFor(
    async () => (await names()).includes(deep),
    `the folder ${deep}`,
  );
  await press("C-g");
  // A path after a backtick completes too, and a file closes the backtick.
  await js("document.execCommand('insertText', false, ' `main')");
  await press("C-x C-f");
  await listed(["src/main.ts", "src/page/main.ts"]);
  await press("TAB");
  expect((await prompt()).endsWith(" `src/main.ts`")).toBe(true);
  expect(await shown()).toBe(false);
});

test("C-x C-f in an empty folder falls back to the home folder and says when no file fits", async () => {
  const empty = join(session.dir, "empty-scratch");
  mkdirSync(empty, { recursive: true });
  await session.workspace("scratch", "*scratch*", empty);
  const scratch = await session.agent("scratch", "scratch", {
    folder: empty,
  });
  await waitFor(async () => {
    const res = await fetch(new URL("api/agents", base));
    const view = (await res.json()) as AgentsJson;
    return view.groups.some((g) => g.agents.some((a) => a.agentId === scratch));
  }, "the scratch agent");
  await load(new URL(`agents/local/${encodeURIComponent(scratch)}`, base).href);
  const box = "#dock textarea";
  await waitFor(() => isFocused(box), "the focus in the box");
  const menu = "#dock .completion";
  const shown = () => js<boolean>(`!document.querySelector("${menu}").hidden`);
  const names = () =>
    js<string[]>(
      `[...document.querySelectorAll("${menu} .name")].map((n) => n.textContent)`,
    );
  const notes = () =>
    js<string[]>(
      `[...document.querySelectorAll("${menu} .description")].map((n) => n.textContent)`,
    );
  const prompt = () => js<string>(`document.querySelector("${box}").value`);

  // The working directory has no files, so C-x C-f opens the home folder's list.
  const res = await fetch(new URL("api/folders/local", base));
  const { folders } = (await res.json()) as { folders: string[] };
  const deep = folders.find((f) => /^~\/[^\s/]+\/[^\s/]+\/$/.test(f)) ?? "";
  const name = deep.split("/").at(-2) ?? "";
  await press("C-x C-f");
  await waitFor(async () => {
    const list = await names();
    return (
      list.length > 0 &&
      list.every((n) => n.startsWith("~/") || n.startsWith('"~/'))
    );
  }, "the home folder fallback");
  // Typing letters without "~/" still matches the folders under the home folder.
  await js(
    `document.execCommand("insertText", false, ${JSON.stringify(name)})`,
  );
  await waitFor(
    async () => (await names()).includes(deep),
    `the home folder ${deep}`,
  );
  // A non-matching path shows a note instead of hiding silently, and C-g closes it.
  await js(`document.execCommand("insertText", false, "zzzznofilehere")`);
  await waitFor(
    async () => (await notes()).includes("No file fits"),
    "the no-file-fits note",
  );
  await press("C-g");
  expect(await shown()).toBe(false);
  // Picking an entry replaces the typed path.
  await js(`document.querySelector("${box}").select()`);
  await js(`document.execCommand("delete")`);
  await press("C-x C-f");
  await waitFor(async () => (await names()).length > 0, "the list again");
  const first = (await names())[0] ?? "";
  await press("TAB");
  expect((await prompt()).trim()).toBe(first);
  await press("C-g");
});

test("C-M-i and M-/ list the words and the symbols of the conversation", async () => {
  const box = "#dock textarea";
  const prompt = () => js<string>(`document.querySelector("${box}").value`);
  const menu = "#dock .completion";
  const listed = (expected: string[]) =>
    waitFor(
      async () =>
        JSON.stringify(
          await js<string[]>(
            `[...document.querySelectorAll("${menu} .name")].map((n) => n.textContent)`,
          ),
        ) === JSON.stringify(expected),
      `the list ${expected.join(", ")}`,
    );
  await press("RET");
  // C-M-i lists the words that hold the typed letters, and typing narrows it.
  await type("about wo");
  await press("C-M-i");
  await listed(["words"]);
  await type("rds");
  await listed(["words"]);
  // RET takes the pick, also on a word that names it already, and sends nothing.
  await press("RET");
  await nextFrames();
  expect(await prompt()).toBe("about words");
  expect(await js<boolean>(`document.querySelector("${menu}").hidden`)).toBe(
    true,
  );
  expect(
    await js<string>(`document.querySelector("#dock .send").ariaLabel`),
  ).toBe("Send");
  // After a backtick, M-/ lists the symbols.
  await type(" `");
  await press("M-/");
  await listed(["test-changes"]);
  await press("TAB");
  expect(await prompt()).toBe("about words `test-changes`");
  // Without the list, TAB indents the line.
  await press("TAB");
  expect(await prompt()).toBe("  about words `test-changes`");
});

test("config.yaml's keys reach an open conversation page without a reload, with the names of the keys", async () => {
  const file = join(session.dir, "config.yaml");
  const before = await Bun.file(file).text();
  const copyKey = () => text(`kbd[data-key="copy-block"]`);
  await js("window.old = true");
  // The server checks the file each second.
  await Bun.write(
    file,
    `${before}keys:\n  conversation:\n    copy-block: [w c]\n`,
  );
  try {
    await waitFor(
      async () => (await copyKey()) === "w c",
      "the new key of copy-block",
      5_000,
    );
    expect(await js<boolean>("window.old === true")).toBe(true);
  } finally {
    await Bun.write(file, before);
  }
  await waitFor(
    async () => (await copyKey()) === "w w",
    "the key of copy-block again",
    5_000,
  );
});

test("Copilot's suggestion shows at the cursor after a pause, the accept commands and on a touch screen the accept button put it in, and ESC, C-g, and a move of the cursor drop it", async () => {
  // The frame saves config.yaml's settings for its buffers, and the open
  // page takes the emacs-selection. The server checks the file each second.
  const file = join(session.dir, "config.yaml");
  const saved = await Bun.file(file).text();
  const savedSetting = (name: string) =>
    js<unknown>(
      `JSON.parse(localStorage.getItem("herdr-dashboard-view") ?? "{}").${name}`,
    );
  await Bun.write(
    file,
    saved.replace(
      "completion:\n  copilot: true\n",
      "completion:\n  copilot: true\n  copilot-idle-delay: 50\n  copilot-inside-text: true\nemacs-selection: true\n",
    ),
  );
  try {
    await waitFor(
      async () =>
        (await savedSetting("emacsSelection")) === true &&
        (await js<boolean>(
          `document.documentElement.hasAttribute("data-emacs-selection")`,
        )),
      "the page with emacs-selection",
    );
    // The reload starts after the command returns, so a mark tells the old
    // page from the new one.
    await js("window.old = true");
    await cdp("Page.reload");
    await waitFor(
      () =>
        js<boolean>(
          `!window.old && document.getElementById("dock")?.hidden === false`,
        ),
      "the panel of the reloaded page",
    );
    const box = "#dock textarea";
    const prompt = () => js<string>(`document.querySelector("${box}").value`);
    const copy = () => text("#dock .overtype-preview");
    const shows = (rest: string | null) =>
      waitFor(
        async () => (await text("#dock .copilot")) === rest,
        `the suggestion ${rest}`,
        3_000,
      );
    await waitFor(async () => (await blocks()).length >= 6, "the blocks");
    await press("RET");
    await waitFor(() => isFocused(box), "the focus in the box");
    // Without a suggestion, → stays with the box.
    expect(await prevented("<right>")).toBe(false);
    // The stand-in saw the conversation's replies.
    await type("Say");
    await shows(" one two\nthree seen");
    expect(await prompt()).toBe("Say");
    // The copy grew for the suggestion's second line.
    expect(
      await js<boolean>(`(() => {
      const copy = document.querySelector("#dock .overtype-preview");
      return copy.scrollHeight <= copy.clientHeight;
    })()`),
    ).toBe(true);
    // A word, then typed on, then the rest of the line.
    await press("C-M-<right>");
    await shows(" two\nthree seen");
    expect(await prompt()).toBe("Say one");
    await type(" t");
    await shows("wo\nthree seen");
    await press("C-c q l");
    await shows("\nthree seen");
    expect(await prompt()).toBe("Say one two");
    // The first move to another suggestion asks for more, at the cursor.
    await press("C-c q n");
    await shows(" one two\nthree seen");
    await press("C-c q n");
    await shows(" uno dos");
    await press("C-c q p");
    await shows(" one two\nthree seen");
    await press("C-c q p");
    await shows(" uno dos");
    // → puts all of it in, and after the pause the next one shows.
    await press("<right>");
    expect(await prompt()).toBe("Say one two uno dos");
    await shows(" one two\nthree seen");
    // ESC drops it and does nothing else: the box keeps the focus.
    expect(await prevented("ESC")).toBe(true);
    await shows(null);
    expect(await isFocused(box)).toBe(true);
    // The accept set the mark where its text went in, without the region, so
    // C-x C-x selects it. C-x C-x and C-g go back to the end.
    const selection = () =>
      js(
        `[document.querySelector("${box}")].flatMap((f) => [f.selectionStart, f.selectionEnd, f.selectionDirection])`,
      );
    await press("C-x C-x");
    expect(await selection()).toEqual([11, 19, "backward"]);
    await press("C-x C-x");
    await press("C-g");
    expect(await selection()).toEqual([19, 19, "forward"]);
    // After a prefix, ESC drops the suggestion and the prefix.
    await type("w");
    await shows(" one two\nthree seen");
    await press("C-c q");
    await press("ESC");
    await shows(null);
    await type("n");
    expect(await prompt()).toBe("Say one two uno doswn");
    // C-g drops it too.
    await type("x");
    await shows(" one two\nthree seen");
    await press("C-g");
    await shows(null);
    await nextFrames();
    expect(await prompt()).toBe("Say one two uno doswnx");
    // A move of the cursor drops it. In the middle of the text, the
    // suggestion moves the copy's text after the cursor aside.
    await type("y");
    await shows(" one two\nthree seen");
    await press("<left>");
    await shows(null);
    await type("z");
    await shows(" one two\nthree seen");
    expect(await copy()).toBe("Say one two uno doswnxz one two\nthree seeny");
    expect(await prompt()).toBe("Say one two uno doswnxzy");
    // In a list item, in a code block, and on an empty line, the suggestion
    // sits at the cursor's place in the copy's line.
    const lineAt = async (value: string, cursor: number) => {
      await js(`{
      const box = document.querySelector("${box}");
      box.value = ${JSON.stringify(value)};
      box.setSelectionRange(${cursor}, ${cursor});
      box.dispatchEvent(new Event("input", { bubbles: true }));
    }`);
      await shows(" one two\nthree seen");
      return js<string>(
        `document.querySelector("#dock .copilot").parentElement.closest("li, pre, div").textContent.replaceAll("\\u00a0", " ")`,
      );
    };
    const lines = "- item\n\n```\nab\ncd\n```\n";
    const rest = " one two\nthree seen";
    expect(await lineAt(lines, 6)).toBe(`- item${rest}`);
    expect(await lineAt(lines, 7)).toBe(`${rest} `);
    expect(await lineAt(lines, 14)).toBe(`ab${rest}\ncd`);
    expect(await lineAt(lines, 17)).toBe(`ab\ncd${rest}`);
    expect(await lineAt("  # Title *b*", 6)).toBe(`  # Ti${rest}tle *b*`);
    // On a touch screen, the accept button takes the paperclip's place while
    // the suggestion shows, and a press on it puts all of it in and leaves the
    // focus in the box.
    const shown = (selector: string) =>
      js<boolean>(
        `getComputedStyle(document.querySelector("#dock ${selector}")).display !== "none"`,
      );
    await cdp("Emulation.setTouchEmulationEnabled", { enabled: true });
    expect([await shown(".accept"), await shown(".attach")]).toEqual([
      true,
      false,
    ]);
    const [x, y] = await js<[number, number]>(`(() => {
    const r = document.querySelector("#dock .accept").getBoundingClientRect();
    return [r.left + r.width / 2, r.top + r.height / 2];
  })()`);
    await cdp("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [{ x, y }],
    });
    await cdp("Input.dispatchTouchEvent", {
      type: "touchEnd",
      touchPoints: [],
    });
    await nextFrames();
    expect(await prompt()).toBe(`  # Ti${rest}tle *b*`);
    expect(
      await js<number>(`document.querySelector("${box}").selectionStart`),
    ).toBe(6 + rest.length);
    expect(await isFocused(box)).toBe(true);
    // Without a suggestion, the paperclip is back. The insert asks for the
    // next one, so a blur drops it.
    await js(`document.querySelector("${box}").blur()`);
    expect([await shown(".accept"), await shown(".attach")]).toEqual([
      false,
      true,
    ]);
    await js(`document.querySelector("${box}").focus()`);
    await cdp("Emulation.setTouchEmulationEnabled", { enabled: false });
    await js(`{
    const box = document.querySelector("${box}");
    box.value = "Say one two uno doswnxzy";
    box.setSelectionRange(23, 23);
    box.dispatchEvent(new Event("input", { bubbles: true }));
  }`);
    await shows(" one two\nthree seen");
    // The completion's list takes the suggestion's place.
    await press("C-M-i");
    await shows(null);
    await press("ESC");
    // A pause after the box got empty asks nothing.
    await press("C-a");
    await press("C-k");
    await Bun.sleep(300);
    expect(await text("#dock .copilot")).toBeNull();
    // copilot-mode turns the suggestions off for this browser.
    await press("M-x");
    await type("copilot-mode");
    await press("RET");
    await waitFor(
      async () =>
        (await text("#echo")) ===
        "Copilot's suggestions are off in this browser",
      "the echo of copilot-mode",
    );
    await js(`document.querySelector("${box}").focus()`);
    await type("q");
    await Bun.sleep(300);
    expect(await text("#dock .copilot")).toBeNull();
  } finally {
    await Bun.write(file, saved);
  }
  // The other tests expect no mark.
  await waitFor(
    async () =>
      (await savedSetting("emacsSelection")) === false &&
      !(await js<boolean>(
        `document.documentElement.hasAttribute("data-emacs-selection")`,
      )),
    "the page without emacs-selection",
  );
});

test("TAB expands a snippet's key, TAB and S-TAB move through its fields, a mirror follows its field, a field lists its values, and insert-snippet lists the snippets", async () => {
  const dir = join(session.dir, "snippets");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "review"),
    // biome-ignore lint/suspicious/noTemplateCurlyInString: a snippet writes its fields as ${1:default}
    "# name: Review\n# key: rv\n# --\nReview ${1:the diff} with ${2|codex,claude,grok|}.\nAsk $2 about $1.$0 Thanks.\n",
  );
  writeFileSync(join(dir, "ship"), "# key: sh\n# --\nCommit and push.");
  writeFileSync(join(dir, "ship-pr"), "# key: sh\n# --\nOpen a `PR` for $1.");
  writeFileSync(
    join(dir, "echo"),
    // biome-ignore lint/suspicious/noTemplateCurlyInString: a snippet writes its fields as ${1:default}
    "# key: ec\n# --\n$1 and ${1:x}, then ${2:y}",
  );
  writeFileSync(
    join(dir, "branch"),
    // biome-ignore lint/suspicious/noTemplateCurlyInString: a snippet writes its fields as ${1|a,b|}
    "# key: br\n# --\nOn ${1|origin/main,main-next,main|} do $2",
  );
  writeFileSync(join(dir, "broken"), "${1:open");
  await waitFor(
    () =>
      js<boolean>(
        `fetch("/api/snippets").then((r) => r.json()).then((j) => j.snippets.length === 5)`,
      ),
    "the server to read the snippets",
  );
  const box = "#dock textarea";
  const prompt = () => js<string>(`document.querySelector("${box}").value`);
  const selection = () =>
    js<string>(
      `(() => { const b = document.querySelector("${box}"); return b.value.slice(0, b.selectionStart) + "[" + b.value.slice(b.selectionStart, b.selectionEnd) + "]" + b.value.slice(b.selectionEnd); })()`,
    );
  const marks = () =>
    js<string[]>(
      `[...document.querySelectorAll("#dock .snippet-field")].map((m) => m.textContent)`,
    );
  const values = () =>
    js<string[]>(
      `document.querySelector("#dock .completion").hidden ? [] : [...document.querySelectorAll("#dock .completion .name")].map((n) => n.textContent)`,
    );
  const clear = () =>
    js(`{
      const box = document.querySelector("${box}");
      box.value = "";
      box.dispatchEvent(new Event("input", { bubbles: true }));
    }`);
  // The box loads the snippets when it gets the focus.
  const loads = () =>
    js<number>(
      `performance.getEntriesByType("resource").filter((e) => e.name.endsWith("/api/snippets")).length`,
    );
  const before = await loads();
  await press("RET");
  await waitFor(async () => (await loads()) > before, "the snippets to load");
  await nextFrames();
  await clear();

  // The key expands, and the first field's default is selected.
  await type("Now rv");
  expect(await prevented("TAB")).toBe(true);
  expect(await selection()).toBe(
    "Now Review [the diff] with codex.\nAsk codex about the diff. Thanks.",
  );
  await nextFrames();
  expect(await marks()).toEqual(["the diff", "codex", "codex", "the diff"]);
  // Each mark lies on its field's text in OverType's copy, also on the second line.
  const gaps = await js<number[]>(`(() => {
    const preview = document.querySelector("#dock .overtype-preview");
    const walker = document.createTreeWalker(preview, NodeFilter.SHOW_TEXT);
    const rects = [];
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (node.parentElement.closest(".snippet-layer")) continue;
      for (const word of ["the diff", "codex"]) {
        const at = node.data.indexOf(word);
        if (at < 0) continue;
        const range = document.createRange();
        range.setStart(node, at);
        range.setEnd(node, at + word.length);
        rects.push([word, range.getBoundingClientRect()]);
      }
    }
    const marks = [...preview.querySelectorAll(".snippet-field")];
    return marks.flatMap((mark) => {
      const box = mark.getBoundingClientRect();
      const fits = rects.filter(([word]) => word === mark.textContent);
      return [Math.min(...fits.map(([, r]) => Math.abs(r.left - box.left) + Math.abs(r.top - box.top) + Math.abs(r.width - box.width)))];
    });
  })()`);
  expect(gaps.length).toBe(4);
  for (const gap of gaps) expect(gap).toBeLessThan(2);
  // Typing replaces the default, and the mirror follows each key.
  await type("it");
  expect(await selection()).toBe(
    "Now Review it[] with codex.\nAsk codex about it. Thanks.",
  );
  // TAB moves to the field with values, which the completion's list shows.
  await press("TAB");
  expect(await selection()).toBe(
    "Now Review it with [codex].\nAsk codex about it. Thanks.",
  );
  expect(await values()).toEqual(["codex", "claude", "grok"]);
  // S-TAB goes back, and the list closes.
  await press("S-TAB");
  expect(await selection()).toBe(
    "Now Review [it] with codex.\nAsk codex about it. Thanks.",
  );
  expect(await values()).toEqual([]);
  await press("TAB");
  // Back on a field with values, a typed text that is no value gets no
  // list, so TAB keeps it. For a value, the list selects that value.
  await type("gemini");
  expect(await values()).toEqual([]);
  await press("S-TAB");
  await press("TAB");
  expect(await values()).toEqual([]);
  expect(await selection()).toStartWith("Now Review it with [gemini].");
  await type("claude");
  await press("S-TAB");
  await press("TAB");
  expect(await values()).toEqual(["codex", "claude", "grok"]);
  expect(await text('#dock .completion [aria-selected="true"] .name')).toBe(
    "claude",
  );
  await press("TAB");
  expect(await selection()).toBe(
    "Now Review it with claude.\nAsk claude about it.[] Thanks.",
  );
  await clear();
  await type("Now rv");
  await press("TAB");
  await type("it");
  await press("TAB");
  // Typed letters narrow the values, and TAB picks one and moves on to the
  // exit, which ends the snippet.
  await type("g");
  expect(await values()).toEqual(["grok"]);
  expect(await prompt()).toBe("Now Review it with g.\nAsk g about it. Thanks.");
  await press("TAB");
  expect(await selection()).toBe(
    "Now Review it with grok.\nAsk grok about it.[] Thanks.",
  );
  await nextFrames();
  expect(await marks()).toEqual([]);
  expect(await values()).toEqual([]);

  // The list keeps the values' order and selects the field's own, so TAB
  // keeps a default with a slash. An emptied field gets no list, and TAB
  // leaves it empty.
  await clear();
  await type("br");
  await press("TAB");
  expect(await values()).toEqual(["origin/main", "main-next", "main"]);
  expect(await text('#dock .completion [aria-selected="true"] .name')).toBe(
    "origin/main",
  );
  await press("TAB");
  expect(await selection()).toBe("On origin/main do []");
  await press("S-TAB");
  await press("C-d");
  expect(await values()).toEqual([]);
  await press("TAB");
  expect(await selection()).toBe("On  do []");
  // A value typed in full is the pick, before a longer one that the
  // snippet lists first.
  await press("S-TAB");
  await type("main");
  expect(await values()).toEqual(["main-next", "main", "origin/main"]);
  await press("TAB");
  expect(await selection()).toBe("On main do []");

  // ESC first ends the snippet and keeps its text and the focus.
  await clear();
  await type("rv");
  await press("TAB");
  await press("ESC");
  await nextFrames();
  expect(await marks()).toEqual([]);
  expect(await prompt()).toStartWith("Review the diff with codex.");
  expect(await js<boolean>(`document.activeElement.matches("${box}")`)).toBe(
    true,
  );
  // In a field with values, the first ESC ends the snippet too, and closes the list.
  await clear();
  await type("rv");
  await press("TAB");
  await press("TAB");
  expect(await values()).toEqual(["codex", "claude", "grok"]);
  await press("ESC");
  await nextFrames();
  expect(await marks()).toEqual([]);
  expect(await values()).toEqual([]);
  expect(await js<boolean>(`document.activeElement.matches("${box}")`)).toBe(
    true,
  );
  // A mirror before its field follows too, and the cursor stays in the field.
  await clear();
  await type("ec");
  await press("TAB");
  expect(await selection()).toBe("x and [x], then y");
  await type("/co");
  expect(await selection()).toBe("/co and /co[], then y");
  // TAB moves on, though the list of commands shows for the field's text.
  expect(await values()).toEqual(["/compact", "/autocompact"]);
  await press("TAB");
  expect(await selection()).toBe("/co and /co, then [y]");
  expect(await values()).toEqual([]);
  // An undo in a field keeps the snippet. An undo of a mirror's edit ends it.
  await type("ab");
  await js(`document.execCommand("undo")`);
  await nextFrames();
  expect(await prompt()).toBe("/co and /co, then a");
  expect((await marks()).length).toBe(3);
  await press("S-TAB");
  await type("z");
  expect(await prompt()).toBe("z and z, then a");
  await js(`document.execCommand("undo")`);
  await nextFrames();
  expect(await marks()).toEqual([]);
  // An edit outside the fields ends it too.
  await clear();
  await type("rv");
  await press("TAB");
  await press("C-a");
  await type("x");
  await nextFrames();
  expect(await marks()).toEqual([]);
  expect(await prompt()).toStartWith("xReview the diff");

  // Two snippets with one key show in the palette, with their keys and the
  // start of their text. Typed words match the name, not the text.
  await clear();
  await type("sh");
  await press("TAB");
  await until(`document.getElementById("palette").open`);
  const entries = () =>
    js<(string | null | undefined)[][]>(
      `[...document.querySelectorAll("#palette-list li")].map((li) => [li.querySelector(".label").firstChild.textContent, li.querySelector("small")?.textContent, li.querySelector("kbd")?.textContent])`,
    );
  expect(await entries()).toEqual([
    ["ship", "Commit and push.", "sh"],
    ["ship-pr", "Open a `PR` for .", "sh"],
  ]);
  await type("commit");
  expect(await entries()).toEqual([]);
  await press("C-a");
  await press("C-k");
  await type("pr");
  await press("RET");
  expect(await selection()).toBe("Open a `PR` for [].");

  // insert-snippet lists all of them, and the pick replaces the selected text.
  await press("C-x h");
  await press("M-x");
  await type("snippet-insert");
  await press("RET");
  await until(
    `document.getElementById("palette-input").placeholder === "Insert a snippet"`,
  );
  expect((await entries()).map(([name]) => name)).toEqual([
    "branch",
    "echo",
    "Review",
    "ship",
    "ship-pr",
  ]);
  await type("ship");
  await press("RET");
  expect(await prompt()).toBe("Commit and push.");

  // new-snippet asks for a name and makes a file with the box's text as its
  // body. The server opens it in the editor, here a stand-in.
  await press("M-x");
  await type("snippet-new");
  await press("RET");
  await until(
    `document.getElementById("palette-input").placeholder === "Name of the new snippet"`,
  );
  expect(await entries()).toEqual([]);
  await type("a/b");
  expect(await entries()).toEqual([
    [
      "Make the snippet a/b",
      "a snippet's name is a file name, without a slash or a line break",
      null,
    ],
  ]);
  await press("C-a");
  await press("C-k");
  await type("Push it");
  await press("RET");
  await waitFor(
    async () => (await text("#echo"))?.startsWith("Made ") ?? false,
    "the echo of the new snippet",
  );
  expect(await text("#echo")).toBe(
    `Made ${join(dir, "Push it")}. It is open in the editor`,
  );
  expect(await Bun.file(join(dir, "Push it")).text()).toBe(
    "# -*- mode: snippet -*-\n# name: Push it\n# key: \n# --\nCommit and push.\n",
  );

  // insert-date puts today's date in place of the selected text.
  await press("C-x h");
  await press("M-x");
  await type("insert today");
  await press("RET");
  // The page's own date: bun test runs in UTC, and Chrome in the machine's
  // zone, so the two dates differ for an hour or more around midnight.
  const today = await js<string>(
    `(() => { const now = new Date(); const pad = (n) => String(n).padStart(2, "0"); return \`\${now.getFullYear()}-\${pad(now.getMonth() + 1)}-\${pad(now.getDate())}\`; })()`,
  );
  expect(await prompt()).toBe(today);
  await clear();
  rmSync(dir, { recursive: true });
});

// A check of the overview's panel, here since this file sets up the agent with a transcript.
test("on the overview, the panel lists the words of the agent's conversation, also after M-n or M-p, and those of the other conversations", async () => {
  // A second agent, without a transcript, whose panel opens first.
  await session.workspace("other", "other", session.dir);
  const other = await session.agent("worder", "other");
  await load(base);
  const rows = () =>
    js<string[]>(
      `[...document.querySelectorAll("#rows tr[data-key]")].map((tr) => tr.dataset.key)`,
    );
  const row = (id: string) => `agent local/${id}`;
  await waitFor(async () => {
    const keys = await rows();
    return keys.includes(row(other)) && keys.includes(row(pane));
  }, "both agents on the overview");
  await press("M-<");
  for (let i = 0; i < (await rows()).length; i++) {
    if ((await selected())[0] === row(other)) break;
    await press("n");
  }
  expect(await selected()).toEqual([row(other)]);
  await press("C-RET");
  await waitFor(() => isFocused("#panel textarea"), "the focus in the box");
  // The words load after the box got the focus, so type until they are there.
  const listedAfter = (typed: string, word: string, what: string) =>
    waitFor(async () => {
      await js(`{
        const box = document.querySelector("#panel textarea");
        box.value = "";
        box.dispatchEvent(new Event("input", { bubbles: true }));
      }`);
      await type(typed);
      await press("C-M-i");
      const first = await text("#panel .completion .name");
      await press("ESC");
      return first === word;
    }, what);
  // This agent has no transcript, so the word is the other conversation's.
  await listedAfter("pro", "prompt", "the word from the other conversation");
  // M-n or M-p shows the agent with the transcript, and the box keeps the focus.
  const keys = await rows();
  const step =
    keys.indexOf(row(other)) < keys.indexOf(row(pane)) ? "M-n" : "M-p";
  for (let i = 0; i < keys.length; i++) {
    if ((await text("#panel-title"))?.includes(` · ${pane} (`)) break;
    await press(step);
  }
  expect(await text("#panel-title")).toContain(` · ${pane} (`);
  expect(await isFocused("#panel textarea")).toBe(true);
  await listedAfter("pro", "prompt", "the word from the conversation");
});

test("C-c C-r and the button above Send insert a recommended reply at the cursor and select it", async () => {
  const box = "#dock textarea";
  const prompt = () => js<string>(`document.querySelector("${box}").value`);
  await press("RET");
  await type("ab");
  await js(`document.querySelector("${box}").setSelectionRange(1, 1)`);
  await press("C-c C-r");
  // The stand-in in test/browser.ts names what it got: the transcript and the draft.
  const reply = "reply(transcript: ab)";
  await waitFor(
    async () => (await prompt()) === `a${reply}b`,
    "the reply at the cursor",
  );
  const selection = () =>
    js<number[]>(
      `(() => { const t = document.querySelector("${box}"); return [t.selectionStart, t.selectionEnd]; })()`,
    );
  expect(await selection()).toEqual([1, 1 + reply.length]);
  // A new reply takes the place of the selected one.
  await js(`document.querySelector("#dock .recommend").click()`);
  const next = `reply(transcript: a${reply}b)`;
  await waitFor(
    async () => (await prompt()) === `a${next}b`,
    "the button's reply",
  );
  expect(await selection()).toEqual([1, 1 + next.length]);
});

test("PgUp and PgDn in the prompt box scroll the conversation, and the focus and the selection stay, also while Robert types", async () => {
  const keys = await blocks();
  await press("RET");
  const bottom = await js<number>(`${SCROLLER}.scrollTop`);
  await press("PgUp");
  const up = await js<number>(`${SCROLLER}.scrollTop`);
  expect(Math.abs(bottom - up - (await screenHeight()))).toBeLessThanOrEqual(1);
  expect(await isFocused("#dock textarea")).toBe(true);
  expect(await selected()).toEqual([keys[LAST]]);
  await type("abc");
  expect(await js<number>(`${SCROLLER}.scrollTop`)).toBe(up);
  await js(`{
    const box = document.querySelector("#dock textarea");
    box.value = "";
    box.dispatchEvent(new Event("input", { bubbles: true }));
  }`);
  await press("PgDn");
  expect(await js<number>(`${SCROLLER}.scrollTop`)).toBe(bottom);
  expect(await isFocused("#dock textarea")).toBe(true);
});

test("S-<up> and S-<down> scroll the conversation a few lines, in the list and in the prompt box, and the focus and the selection stay", async () => {
  const keys = await blocks();
  const bottom = await js<number>(`${SCROLLER}.scrollTop`);
  const scrolled = async () =>
    bottom - (await js<number>(`${SCROLLER}.scrollTop`));
  await press("S-<up>");
  expect(Math.abs((await scrolled()) - 60)).toBeLessThanOrEqual(1);
  await press("RET");
  await type("abc");
  await press("S-<up>");
  expect(Math.abs((await scrolled()) - 120)).toBeLessThanOrEqual(1);
  expect(await isFocused("#dock textarea")).toBe(true);
  // The key selects no text in the box.
  expect(
    await js<number>(`document.querySelector("#dock textarea").selectionStart`),
  ).toBe(3);
  await js(`{
    const box = document.querySelector("#dock textarea");
    box.value = "";
    box.dispatchEvent(new Event("input", { bubbles: true }));
  }`);
  await press("S-<down>");
  await press("S-<down>");
  expect(await scrolled()).toBe(0);
  expect(await selected()).toEqual([keys[LAST]]);
});

test("the prompt box grows with its text up to half the window, keeps its height over a reload, and shrinks when it empties", async () => {
  const fill = (text: string) =>
    js(`{
      const box = document.querySelector("#dock textarea");
      box.value = ${JSON.stringify(text)};
      box.dispatchEvent(new Event("input", { bubbles: true }));
    }`);
  const height = () =>
    js<number>(`document.querySelector("#dock textarea").offsetHeight`);
  const empty = await height();
  await fill("line\n".repeat(8));
  const eight = await height();
  expect(eight).toBeGreaterThan(empty);
  // The page restores the draft while the box hides, before the agent's status arrives.
  await reload();
  expect(await height()).toBe(eight);
  await fill("line\n".repeat(200));
  expect(await height()).toBe(
    Math.floor(await js<number>(`${SCROLLER}.clientHeight / 2`)),
  );
  await fill("");
  expect(await height()).toBe(empty);
});

test("an image pasted or dropped into the prompt box goes in as a placeholder, shows above the box while the text names it, stays over a reload, and Send posts it in its place", async () => {
  const thumbnails = "#dock .prompt-image img";
  const box = () =>
    js<string>(`document.querySelector("#dock textarea").value`);
  await press("RET");
  // dispatchEvent returns whether the page let the default happen: text
  // pastes as before, and an image file goes in as a placeholder.
  const pastes = await js<boolean[]>(`(() => {
    const box = document.querySelector("#dock textarea");
    const bytes = Uint8Array.from(atob("${PNG}"), (c) => c.charCodeAt(0));
    const png = new File([bytes], "a.png", { type: "image/png" });
    const paste = (add) => {
      const clipboardData = new DataTransfer();
      add(clipboardData);
      const e = new ClipboardEvent("paste", { clipboardData, cancelable: true });
      return box.dispatchEvent(e);
    };
    return [
      paste((data) => data.setData("text/plain", "hi")),
      paste((data) => data.items.add(png)),
    ];
  })()`);
  expect(pastes).toEqual([true, false]);
  // A drop as the browser sends it, with a dragover first.
  const file = join(session.dir, "dropped.png");
  await Bun.write(file, Buffer.from(PNG, "base64"));
  const { x, y } = await js<{ x: number; y: number }>(`(() => {
    const { x, y, width, height } = document.querySelector("#dock textarea").getBoundingClientRect();
    return { x: x + width / 2, y: y + height / 2 };
  })()`);
  const data = { items: [], files: [file], dragOperationsMask: 1 };
  for (const type of ["dragEnter", "dragOver", "drop"])
    await cdp("Input.dispatchDragEvent", { type, x, y, data });
  await waitFor(async () => (await count(thumbnails)) === 2, "two thumbnails");
  expect(await box()).toBe("[Image #1] [Image #2] ");
  expect(
    await js<string[]>(
      `[...document.querySelectorAll("#dock .prompt-image .number")].map((n) => n.textContent)`,
    ),
  ).toEqual(["#1", "#2"]);

  // The first thumbnail's button takes its placeholder out of the text, and
  // undo brings it back.
  await js(`document.querySelector("#dock .prompt-image button").click()`);
  expect(await isFocused("#dock textarea")).toBe(true);
  await waitFor(async () => (await count(thumbnails)) === 1, "one thumbnail");
  expect(await box()).toBe("[Image #2] ");
  await js(`document.execCommand("undo")`);
  await waitFor(async () => (await count(thumbnails)) === 2, "the image back");
  // Deleting the placeholder with keys drops the image too.
  await js(`{
    const box = document.querySelector("#dock textarea");
    box.setSelectionRange(0, "[Image #1] ".length);
    document.execCommand("delete");
  }`);
  await waitFor(async () => (await count(thumbnails)) === 1, "one thumbnail");
  expect(await box()).toBe("[Image #2] ");

  // The draft's image goes with a send after a reload. The check reads the
  // body that the page posts.
  await reload();
  await js(`{
    const send = window.fetch;
    window.fetch = (url, init) => {
      if (String(url).endsWith("/prompt")) window.posted = JSON.parse(init.body);
      return send(url, init);
    };
  }`);
  await press("RET");
  await waitFor(
    () =>
      js<boolean>(`document.querySelector("#dock .send").ariaLabel === "Sent"`),
    "the check on Send",
  );
  // The page numbers the placeholders it sends from 1.
  expect(await js<unknown>("window.posted")).toMatchObject({
    text: "[Image #1] ",
    images: [`data:image/png;base64,${PNG}`],
    files: [],
  });
  await waitFor(async () => (await count(thumbnails)) === 0, "no thumbnail");
  expect(await box()).toBe("");
  // The "sent" mark shows the image.
  expect(await count("#sent img")).toBe(1);

  // C-y pastes an image from the clipboard as C-v does.
  await js(`(async () => {
    const bytes = Uint8Array.from(atob("${PNG}"), (c) => c.charCodeAt(0));
    const png = new Blob([bytes], { type: "image/png" });
    await navigator.clipboard.write([new ClipboardItem({ "image/png": png })]);
  })()`);
  await press("C-y");
  await waitFor(
    async () => (await count(thumbnails)) === 1,
    "the yanked image",
  );
  expect(await box()).toMatch(/^\[Image #\d+\] $/);

  // A kill keeps an image that another program put on the clipboard while
  // the page had the focus, as a screenshot does: C-y inserts the kill, and
  // M-y puts the image in its place.
  await press("C-x h");
  await press("C-d");
  await waitFor(async () => (await count(thumbnails)) === 0, "no thumbnail");
  await js(`(async () => {
    const canvas = new OffscreenCanvas(3, 3);
    canvas.getContext("2d").fillRect(0, 0, 2, 2);
    const png = await canvas.convertToBlob();
    await navigator.clipboard.write([new ClipboardItem({ "image/png": png })]);
    window.screenshot = await new Promise((resolve) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.readAsDataURL(png);
    });
  })()`);
  await js(`document.execCommand("insertText", false, "word")`);
  await press("M-Backspace");
  await untilClipboard("word");
  await press("C-y");
  await waitFor(async () => (await box()) === "word", "the yanked kill");
  await press("M-y");
  await waitFor(
    async () => (await count(thumbnails)) === 1,
    "the image in the kill's place",
  );
  expect(await box()).toMatch(/^\[Image #\d+\] $/);
  expect(
    await js<boolean>(
      `document.querySelector("${thumbnails}").src === window.screenshot`,
    ),
  ).toBe(true);
});

test("a file other than an image, pasted or picked with the paperclip button, goes in as a file placeholder, shows by its name, and Send posts it", async () => {
  const chips = "#dock .prompt-image .file";
  const box = () =>
    js<string>(`document.querySelector("#dock textarea").value`);
  await press("RET");
  await js(`(() => {
    const box = document.querySelector("#dock textarea");
    const clipboardData = new DataTransfer();
    clipboardData.items.add(
      new File(["%PDF-1.4 OSPREY 19"], "Field report.pdf", { type: "application/pdf" }),
    );
    box.dispatchEvent(new ClipboardEvent("paste", { clipboardData, cancelable: true }));
  })()`);
  await waitFor(async () => (await count(chips)) === 1, "the file's chip");
  expect(await box()).toBe("[File #1] ");
  expect(await text(chips)).toBe("Field report.pdf");
  // The paperclip button's file input, as on a phone.
  const notes = join(session.dir, "notes.txt");
  await Bun.write(notes, "notes");
  const { root } = await cdp<{ root: { nodeId: number } }>(
    "DOM.getDocument",
    {},
  );
  const { nodeId } = await cdp<{ nodeId: number }>("DOM.querySelector", {
    nodeId: root.nodeId,
    selector: "#dock input.attach-input",
  });
  await cdp("DOM.setFileInputFiles", { files: [notes], nodeId });
  await waitFor(async () => (await count(chips)) === 2, "the picked file");
  expect(await box()).toBe("[File #1] [File #2] ");
  await js(`{
    const send = window.fetch;
    window.fetch = (url, init) => {
      if (String(url).endsWith("/prompt")) window.posted = JSON.parse(init.body);
      return send(url, init);
    };
  }`);
  await press("RET");
  await waitFor(
    () =>
      js<boolean>(`document.querySelector("#dock .send").ariaLabel === "Sent"`),
    "the check on Send",
  );
  expect(await js<unknown>("window.posted")).toMatchObject({
    text: "[File #1] [File #2] ",
    images: [],
    files: [
      {
        name: "Field report.pdf",
        url: `data:application/pdf;base64,${btoa("%PDF-1.4 OSPREY 19")}`,
      },
      { name: "notes.txt", url: `data:text/plain;base64,${btoa("notes")}` },
    ],
  });
  await waitFor(async () => (await count(chips)) === 0, "no chip");
});

test("C-v, PgDn, and M-v scroll one screen, and a reply taller than the screen keeps the selection", async () => {
  const keys = await blocks();
  // At the end of the page, the selection stays.
  await press("C-v");
  expect(await selected()).toEqual([keys[LAST]]);

  await selectBlock(REPLY);
  // The reply's top just below the bar.
  await js(`document.querySelector("#entries > .selected").scrollIntoView()`);
  const before = await js<number>(`${SCROLLER}.scrollTop`);
  await press("C-v");
  const moved = (await js<number>(`${SCROLLER}.scrollTop`)) - before;
  expect(Math.abs(moved - (await screenHeight()))).toBeLessThanOrEqual(1);
  expect(await selected()).toEqual([keys[REPLY]]);
  // The next screens go on to the block after the reply, and skip none.
  for (let i = 0; i < 20 && (await selected())[0] === keys[REPLY]; i++) {
    await press("PgDn");
  }
  expect(await selected()).toEqual([keys[REPLY + 1]]);
  // One screen up is inside the reply again.
  await press("M-v");
  expect(await selected()).toEqual([keys[REPLY]]);
});

test("after a key move, new entries keep the selected block in view", async () => {
  // The page starts at the bottom and follows new entries. p moves the
  // selection without a scroll, and the view then stays.
  await press("p");
  const before = await selected();
  appendFileSync(transcript, reply(LONG));
  await waitFor(async () => (await blocks()).length === 7, "the new entry");
  await nextFrames();
  expect(await selected()).toEqual(before);
  expect(await selectedInView()).toBe(true);
});

test("C-l scrolls the cursor's line to the center, the top, and the bottom between the bar and the panel, keeps the cursor there, and after a move centers again", async () => {
  // The cursor on a line deep in the long reply, which is taller than the
  // screen: a recenter of the whole block would move the cursor away.
  await selectBlock(REPLY);
  // The page shows the reply's end, below line 40.
  await press("C-r");
  await type("Line 40.");
  await press("RET");
  /** Where the cursor is, and where its line is in the reading area. */
  const where = () =>
    js<{ at: string; place: string }>(`(() => {
      const s = getSelection();
      const box = document.querySelector(".point").getBoundingClientRect();
      const top = document.querySelector("header").getBoundingClientRect().bottom;
      const bottom = document.getElementById("dock").getBoundingClientRect().top;
      const near = (a, b) => Math.abs(a - b) <= 2;
      const place = near((box.top + box.bottom) / 2, (top + bottom) / 2)
        ? "center"
        : near(box.top, top + 40)
          ? "top"
          : near(box.bottom, bottom - 40)
            ? "bottom"
            : \`at \${box.top}..\${box.bottom} in \${top}..\${bottom}\`;
      const line = s.focusNode.nodeValue;
      const at = line.slice(0, s.focusOffset) + "|" + line.slice(s.focusOffset);
      return { at, place };
    })()`);
  const at = (await where()).at;
  expect(at).toBe("|Line 40.");
  for (const place of ["center", "top", "bottom", "center"]) {
    await press("C-l");
    expect(await where()).toEqual({ at, place });
  }
  await press("C-n");
  await press("C-l");
  expect((await where()).place).toBe("center");
});

test("w w copies the selected block's text, and loads a clipped text in full first", async () => {
  // An earlier check added entries after the reply.
  await selectBlock(LAST);
  await press("w w");
  await untilClipboard(SECOND_REPLY);
  await selectBlock(CALL);
  // The page builds a call's body at the toggle event after it opens.
  await press("TAB");
  await until(
    `document.querySelector("#entries > .selected").textContent.includes("[…]")`,
  );
  await press("w w");
  await untilClipboard(`Bash: ls\n\n${OUTPUT}`);
  await selectBlock(0);
  expect(await text("#entries > .selected")).not.toContain("[…]");
  await press("w w");
  await untilClipboard(FIRST);
});

test("w b lists the whole block and its code blocks and quotes, and RET copies the whole block", async () => {
  const entries = () =>
    js<(string | null | undefined)[][]>(
      `[...document.querySelectorAll("#palette-list li")].map((li) => [li.querySelector(".label").firstChild.textContent, li.querySelector("small")?.textContent])`,
    );
  // A block without parts lists only itself.
  await selectBlock(LAST);
  await press("w b");
  await until(`document.getElementById("palette").open`);
  expect(await entries()).toEqual([["Whole block", SECOND_REPLY]]);
  await press("C-g");
  const saved = await Bun.file(transcript).text();
  const text = "Run this:\n\n```sh\nls -l\n```\n\n> Quoted line.";
  try {
    appendFileSync(transcript, reply(text));
    await until(
      `document.getElementById("entries").textContent.includes("Quoted line.")`,
    );
    for (const _ of await blocks()) await press("n");
    await press("w b");
    await until(`document.getElementById("palette").open`);
    expect(await entries()).toEqual([
      ["Whole block", "Run this:"],
      ["Code block · sh", "ls -l"],
      ["Quote", "Quoted line."],
    ]);
    await press("RET");
    await untilClipboard(text);
    await press("w b");
    await until(`document.getElementById("palette").open`);
    await press("C-n");
    await press("C-n");
    await press("RET");
    await untilClipboard("Quoted line.");
  } finally {
    await Bun.write(transcript, saved);
  }
});

test("C-c ' opens the selected block's text read-only with block-viewer, and C-g opens nothing and closes the help", async () => {
  // An earlier check added entries after the reply.
  await selectBlock(LAST);
  // C-g only cancels in the list.
  await press("C-g");
  await press("C-c '");
  // The test dashboard's opener is a stand-in that writes down each path.
  const log = join(session.dir, "opened");
  let file = "";
  await waitFor(async () => {
    file = (await Bun.file(log).text()).trim();
    return (await Bun.file(file).text()) === SECOND_REPLY;
  }, "the viewer to get the reply");
  expect(statSync(file).mode & 0o777).toBe(0o444);
  await until(
    `document.getElementById("echo").textContent === ${JSON.stringify(`Opened ${file}`)}`,
  );
  // The file is in Robert's runtime dir, and o's check reads the log.
  rmSync(file);
  rmSync(log);
  await press("?");
  expect(await isOpen("help")).toBe(true);
  await press("C-g");
  expect(await isOpen("help")).toBe(false);
});

test("e opens the selected prompt in the block editor, the prompt box's own editor: C-c C-k, C-c k, and ESC leave it as it was, and C-c C-c saves the edit", async () => {
  const PROMPT_BLOCK = 3;
  const editor = `document.querySelector(".block-editor textarea")`;
  const shownText = `document.querySelector("#entries .selected > .markdown")`;
  await selectBlock(PROMPT_BLOCK);
  for (const cancel of ["C-c C-k", "C-c k", "ESC"]) {
    await press("e");
    await until(`document.activeElement === ${editor}`);
    expect(await js<string>(`${editor}.value`)).toStartWith("Second prompt.");
    expect(await js<boolean>(`${shownText}.hidden`)).toBe(true);
    await press(cancel);
    await until(`${editor} === null`);
    expect(await js<boolean>(`${shownText}.hidden`)).toBe(false);
  }
  // The panel's editing keys apply, and RET starts a new line.
  await press("e");
  await until(`document.activeElement === ${editor}`);
  await press("C-e");
  expect(await js<number>(`${editor}.selectionStart`)).toBe(
    await js<number>(`${editor}.value.split("\\n")[0].length`),
  );
  // The editor is as tall as its text, up to the visible area: a long text
  // scrolls inside it.
  const fits = () =>
    js<boolean>(`${editor}.scrollHeight <= ${editor}.clientHeight`);
  expect(await fits()).toBe(true);
  const shortText = await js<string>(`${editor}.value`);
  await js(`(() => {
    const field = ${editor};
    field.value = "line\\n".repeat(4);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  })()`);
  // Taller than OverType's default of 100 px, at 25 px a line. The headless
  // window is short, and the mode line and the header line take their part.
  await until(`${editor}.clientHeight > 120`);
  expect(await fits()).toBe(true);
  await js(`(() => {
    const field = ${editor};
    field.value = "line\\n".repeat(300);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  })()`);
  await until(`${editor}.scrollHeight > ${editor}.clientHeight`);
  expect(
    await js<boolean>(`${editor}.getBoundingClientRect().height < innerHeight`),
  ).toBe(true);
  await js(`(() => {
    const field = ${editor};
    field.value = ${JSON.stringify(shortText)};
    field.dispatchEvent(new Event("input", { bubbles: true }));
  })()`);
  // It is the prompt box's editor: OverType's, with the block cursor of
  // emacs-selection, and the writing keys act on it, not on the prompt box.
  expect(
    await js<boolean>(`${editor}.classList.contains("overtype-input")`),
  ).toBe(true);
  await js(`document.documentElement.dataset.emacsSelection = ""`);
  expect(await js<string>(`getComputedStyle(${editor}).caretShape`)).toBe(
    "block",
  );
  await js(`delete document.documentElement.dataset.emacsSelection`);
  const prompt = await js<string>(
    `document.querySelector("#dock textarea").value`,
  );
  const before = await js<string>(`${editor}.value`);
  await press("C-j");
  expect(await js<string>(`${editor}.value`)).toBe(`${before}\n`);
  await press("C-o");
  expect(await js<string>(`${editor}.value`)).toBe(`${before}\n\n`);
  expect(await js<number>(`${editor}.selectionStart`)).toBe(before.length + 1);
  // C-c ' opens the block's text in $EDITOR, and its answer comes back into
  // the block editor. A stand-in answers for the editor.
  await js(`(() => {
    const field = ${editor};
    field.value = "a draft";
    field.dispatchEvent(new Event("input", { bubbles: true }));
  })()`);
  await press("C-c '");
  await until(`${editor}.value === "a edited"`);
  expect(
    await js<string>(`document.querySelector("#dock textarea").value`),
  ).toBe(prompt);
  await js(`(() => {
    const field = ${editor};
    field.value = "Edited prompt.";
    window.editBody = undefined;
    window.realFetch = window.fetch;
    window.fetch = (url, init) => {
      if (!String(url).endsWith("/edit")) return window.realFetch(url, init);
      window.editBody = JSON.parse(init.body);
      return Promise.resolve(Response.json({ session: "copy" }));
    };
  })()`);
  try {
    await press("C-c C-c");
    await until(`window.editBody !== undefined`);
    expect(
      await js<{ text: string; n: number }>(`window.editBody`),
    ).toMatchObject({
      text: "Edited prompt.",
      n: 0,
    });
    await until(`${editor} === null`);
    expect(await text("#echo")).toBe(
      "Edited. The agent goes on in a copy of its conversation.",
    );
  } finally {
    await js(`window.fetch = window.realFetch`);
  }
});

test("e keeps the page in place: the block's text in its font, its line at the reading area's top stays there, and the cursor starts on it", async () => {
  const editor = `document.querySelector(".block-editor textarea")`;
  const areaTop = `document.querySelector("header").getBoundingClientRect().bottom`;
  const LINE = "Line 60.";
  const shownLine = `[...document.querySelectorAll("#entries .selected > .markdown p")].find((p) => p.textContent === ${JSON.stringify(LINE)})`;
  await selectBlock(REPLY);
  await js(
    `${SCROLLER}.scrollTop += ${shownLine}.getBoundingClientRect().top - ${areaTop}`,
  );
  const y = await js<number>(`${shownLine}.getBoundingClientRect().top`);
  const font = await js<string>(
    `(({ fontFamily, fontSize, lineHeight, fontWeight }) => [fontFamily, fontSize, lineHeight, fontWeight].join())(getComputedStyle(document.querySelector("#entries .selected > .markdown")))`,
  );
  await press("e");
  await until(`document.activeElement === ${editor}`);
  expect(
    await js<string>(
      `(({ fontFamily, fontSize, lineHeight, fontWeight }) => [fontFamily, fontSize, lineHeight, fontWeight].join())(getComputedStyle(${editor}))`,
    ),
  ).toBe(font);
  // The reply is taller than the editor: the editor starts at the area's top and scrolls inside.
  expect(await js<number>(`${editor}.getBoundingClientRect().top`)).toBeCloseTo(
    await js<number>(areaTop),
    0,
  );
  const editedLine = `[...document.querySelectorAll(".block-editor .overtype-preview div")].find((d) => d.textContent === ${JSON.stringify(LINE)})`;
  expect(
    Math.abs(
      (await js<number>(`${editedLine}.getBoundingClientRect().top`)) - y,
    ),
  ).toBeLessThan(1);
  expect(await js<number>(`${editor}.selectionStart`)).toBe(
    await js<number>(`${editor}.value.indexOf(${JSON.stringify(LINE)})`),
  );
  await press("ESC");
  await until(`${editor} === null`);
});

test("e keeps the rendered cursor's character and line height both ways, like notes (D19)", async () => {
  const editor = `document.querySelector(".block-editor textarea")`;
  /** Puts the rendered cursor `offset` characters into the first text node holding `needle` inside the selected block. */
  const putInBlock = (needle: string, offset: number, blockAlign = "center") =>
    js<number>(`(() => {
      const md = document.querySelector("#entries .selected > .markdown");
      const w = document.createTreeWalker(md, NodeFilter.SHOW_TEXT);
      for (let n = w.nextNode(); n; n = w.nextNode()) {
        const at = n.data.indexOf(${JSON.stringify(needle)});
        if (at < 0) continue;
        const off = at + ${offset};
        const r = document.createRange();
        r.setStart(n, off);
        r.setEnd(n, Math.min(off + 1, n.data.length));
        if (${JSON.stringify(blockAlign)} === "bottom") {
          const dock = document.querySelector("#dock").getBoundingClientRect().top;
          ${SCROLLER}.scrollTop += r.getClientRects()[0].top - (dock - 35);
        } else {
          n.parentElement.scrollIntoView({ block: ${JSON.stringify(blockAlign)} });
        }
        getSelection().collapse(n, off);
        return r.getClientRects()[0].top;
      }
      throw new Error("missing text: " + ${JSON.stringify(needle)});
    })()`);
  const renderedCharTop = () =>
    js<number>(`(() => {
      const s = getSelection();
      const r = document.createRange();
      r.setStart(s.focusNode, s.focusOffset);
      r.setEnd(s.focusNode, Math.min(s.focusOffset + 1, s.focusNode.length));
      return r.getClientRects()[0].top;
    })()`);
  const renderedSuffix = (len: number) =>
    js<string>(
      `getSelection().focusNode.data.slice(getSelection().focusOffset, getSelection().focusOffset + ${len})`,
    );
  const editorCharRect = () =>
    js<{
      top: number;
      bottom: number;
      boxTop: number;
      boxBottom: number;
    }>(`(() => {
      const f = ${editor};
      const p = document.querySelector(".block-editor .overtype-preview");
      const pos = f.selectionStart;
      const before = f.value.slice(0, pos);
      const lineIdx = before.split("\\n").length - 1;
      const col = pos - (before.lastIndexOf("\\n") + 1);
      const lines = [...p.children].flatMap((child) => {
        if (child.matches("pre")) {
          let start = 0;
          return child.textContent.split("\\n").map((t) => {
            const row = { el: child, start };
            start += t.length + 1;
            return row;
          });
        }
        return (child.matches("ul, ol") ? [...child.children] : [child]).map((el) => ({ el, start: 0 }));
      });
      const row = lines[lineIdx];
      let c = row.start + col;
      const w = document.createTreeWalker(row.el, NodeFilter.SHOW_TEXT);
      for (let n = w.nextNode(); n; n = w.nextNode()) {
        if (c < n.data.length) {
          const r = document.createRange();
          r.setStart(n, c);
          r.setEnd(n, c + 1);
          const rect = r.getClientRects()[0];
          const box = f.getBoundingClientRect();
          return { top: rect.top, bottom: rect.bottom, boxTop: box.top, boxBottom: box.bottom };
        }
        c -= n.data.length;
      }
      const rect = row.el.getBoundingClientRect();
      const box = f.getBoundingClientRect();
      return { top: rect.top, bottom: rect.bottom, boxTop: box.top, boxBottom: box.bottom };
    })()`);

  // 1. Various Markdown constructs in the long reply: link label, bare URL after
  //    link, fenced code block, and a line scrolled to the center or near the bottom.
  await js(`document.fonts.ready`);
  await selectBlock(REPLY);
  const places: [string, number, string][] = [
    ["PR #7", 3, "center"],
    ["https://example.com/one", 8, "center"],
    ["just check", 5, "center"],
    ["Line 45.", 5, "center"],
    ["Line 70.", 3, "bottom"],
  ];
  for (const [needle, offset, align] of places) {
    await putInBlock(needle, offset, align);
    await nextFrames();
    const y = await renderedCharTop();
    const expectedSuffix = needle.slice(offset);
    await press("e");
    await until(`document.activeElement === ${editor}`);
    const val = await js<string>(`${editor}.value`);
    const pos = await js<number>(`${editor}.selectionStart`);
    expect(val.slice(pos)).toStartWith(expectedSuffix);
    const rect = await editorCharRect();
    expect(Math.abs(rect.top - y)).toBeLessThan(4);
    // The cursor's character stays inside the textarea's visible box.
    expect(rect.top).toBeGreaterThanOrEqual(rect.boxTop - 1);
    expect(rect.bottom).toBeLessThanOrEqual(rect.boxBottom + 1);
    await press("ESC");
    await until(`${editor} === null`);
    // Closing clears keys-elsewhere immediately so the rendered cursor shows,
    // and keeps the cursor on the same character at the same height.
    expect(
      await js<boolean>(
        `document.querySelector(".part.conversation").classList.contains("keys-elsewhere")`,
      ),
    ).toBe(false);
    expect(await renderedSuffix(expectedSuffix.length)).toBe(expectedSuffix);
    expect(Math.abs((await renderedCharTop()) - rect.top)).toBeLessThan(4);
  }

  // 2. Moving the cursor inside the block editor and closing with C-c C-k
  //    lands the rendered cursor at the new place and height.
  await putInBlock("Line 45.", 2, "center");
  await press("e");
  await until(`document.activeElement === ${editor}`);
  await press("C-n C-n C-n C-n C-a C-f C-f C-f C-f C-f");
  const movedVal = await js<string>(`${editor}.value`);
  const movedPos = await js<number>(`${editor}.selectionStart`);
  expect(movedVal.slice(movedPos)).toStartWith("47.");
  // Wait for Chrome's selectionchange task to scroll the moved cursor into view.
  await waitFor(async () => {
    const r = await editorCharRect();
    return r.top >= r.boxTop - 1 && r.bottom <= r.boxBottom + 1;
  }, "moved cursor scrolled into view");
  const movedRect = await editorCharRect();
  await press("C-c C-k");
  await until(`${editor} === null`);
  expect(await renderedSuffix(3)).toBe("47.");
  expect(Math.abs((await renderedCharTop()) - movedRect.top)).toBeLessThan(4);

  // 3. Short reply with inline code: cursor inside inline code round-trips.
  for (let i = REPLY; i < LAST; i++) await press("n");
  const codeY = await putInBlock("test-changes", 5, "center");
  await press("e");
  await until(`document.activeElement === ${editor}`);
  const codeVal = await js<string>(`${editor}.value`);
  const codePos = await js<number>(`${editor}.selectionStart`);
  expect(codeVal.slice(codePos)).toStartWith("changes`");
  expect(Math.abs((await editorCharRect()).top - codeY)).toBeLessThan(4);
  await press("C-c C-c");
  await until(`${editor} === null`);
  expect(await renderedSuffix(7)).toBe("changes");
  expect(Math.abs((await renderedCharTop()) - codeY)).toBeLessThan(4);
});

test("r asks before it rewinds to the selected prompt: ESC, C-g, and n cancel, y confirms, a failed rewind shows the server's error, and a rewind fills the prompt box and folds", async () => {
  const PROMPT_BLOCK = 3;
  const DIALOG = "rewind-dialog";
  const buttonShows = (index: number) =>
    js<boolean>(
      `getComputedStyle(document.querySelectorAll("#entries > [data-key]:not([hidden])")[${index}].querySelector(".rewind")).visibility === "visible"`,
    );
  // The Rewind button shows on the selected prompt, not on the others.
  await selectBlock(PROMPT_BLOCK);
  await waitFor(
    () => buttonShows(PROMPT_BLOCK),
    "the selected prompt's button",
  );
  expect(await buttonShows(0)).toBe(false);
  // A reply is no prompt.
  await press("p");
  await press("r");
  expect(await text("#echo")).toBe("Select a prompt to rewind to");
  expect(await isOpen(DIALOG)).toBe(false);
  await press("n");

  await press("r");
  await until(`document.getElementById("${DIALOG}").open`);
  expect(await text("#rewind-prompt")).toStartWith('"Second prompt."');
  // Other checks add entries to the transcript, so the counts vary.
  expect(await text("#rewind-drops")).toMatch(
    /forgets this prompt and everything after it: 1 prompt, \d+ repl(y|ies), \d+ tool calls?\./,
  );
  // Only a Claude agent's dialog offers to restore the files. The fake's
  // says, as a Codex or Pi agent's, that they stay.
  expect(
    await js<boolean>(`document.getElementById("rewind-files").hidden`),
  ).toBe(true);
  expect(
    await js<boolean>(`document.getElementById("rewind-files-note").hidden`),
  ).toBe(false);
  // The stand-in does not work, so no stop comes first.
  expect(
    await js<boolean>(`document.getElementById("rewind-stop").hidden`),
  ).toBe(true);
  expect(await isFocused(`#${DIALOG} button[value=cancel]`)).toBe(true);
  await press("ESC");
  await until(`!document.getElementById("${DIALOG}").open`);

  await press("r");
  await until(`document.getElementById("${DIALOG}").open`);
  await press("C-g");
  await until(`!document.getElementById("${DIALOG}").open`);

  await press("r");
  await until(`document.getElementById("${DIALOG}").open`);
  await press("n");
  await until(`!document.getElementById("${DIALOG}").open`);
  expect(
    await js<string>(`document.querySelector("#dock textarea").value`),
  ).toBe("");

  // The button opens the dialog too.
  await js(`document.querySelectorAll("#entries .rewind")[1].click()`);
  await until(`document.getElementById("${DIALOG}").open`);
  // The prompt's line names no ID that a harness goes back to, so the
  // server's rewind fails, and the page shows its error. Nothing folds, and
  // the box stays empty.
  await js(`document.querySelector("#${DIALOG} button[value=rewind]").click()`);
  // The route answers in about 0.3 s, but asks Herdr, which can be slow
  // while other tests run. A timeout here once left nothing to go on, so its
  // message says what the page showed.
  await waitFor(
    () =>
      js<boolean>(
        `document.getElementById("notice").textContent.startsWith("Rewind failed: ")`,
      ),
    "the rewind's error",
    10_000,
  ).catch(async (err) => {
    const shown = await js<string>(`JSON.stringify({
      echo: document.getElementById("echo")?.textContent,
      notice: document.getElementById("notice").textContent,
      dialogOpen: document.getElementById("${DIALOG}").open,
      returnValue: document.getElementById("${DIALOG}").returnValue,
    })`);
    throw new Error(`${err.message}\nThe page showed: ${shown}`);
  });
  // The server's message depends on what earlier checks left on the
  // stand-in's screen, such as "the agent is unknown; rewind it while it
  // waits for a prompt".
  expect(await text("#notice")).toMatch(/^Rewind failed: \w/);
  expect(await count(".run.rewound")).toBe(0);
  expect(
    await js<string>(`document.querySelector("#dock textarea").value`),
  ).toBe("");

  // The page's own answer stands in for a rewind that worked: the prompt and
  // the prompts that the stop took out of the queue go into the prompt box,
  // and the page folds the entries from the prompt on until the transcript
  // records the rewind.
  await js(`(() => {
    const real = window.fetch;
    window.fetch = (url, init) =>
      String(url).endsWith("/rewind")
        ? Promise.resolve(Response.json({ text: "Second prompt.", prompts: [{ id: "q1", text: "queued", images: [], held: false }], files: false }))
        : real(url, init);
  })()`);
  // y confirms, as in the overview's Close dialog.
  await press("r");
  await until(`document.getElementById("${DIALOG}").open`);
  await press("y");
  await until(
    `document.querySelector("#dock textarea").value === "Second prompt.\\n\\nqueued"`,
  );
  // The page writes the echo after the panel filled the prompt box.
  await until(
    `document.getElementById("echo").textContent === "Rewound. The prompt is in the box."`,
  );
  expect(await isFocused("#dock textarea")).toBe(true);
  await until(
    `document.querySelector(".run.rewound")?.textContent.endsWith("The agent records the rewind with your next prompt.") ?? false`,
  );

  // An error answer after the rewind happened holds the prompt's text and
  // the queued prompts, and both go into the prompt box too.
  await js(`window.fetch = (url, init) =>
    Promise.resolve(Response.json(
      { error: "the rewind happened, but the box did not empty", text: "First prompt.", prompts: [{ id: "q2", text: "more", images: [], held: false }] },
      { status: 409 },
    ))`);
  await js(`document.querySelectorAll("#entries .rewind")[0].click()`);
  await until(`document.getElementById("${DIALOG}").open`);
  await js(`document.querySelector("#${DIALOG} button[value=rewind]").click()`);
  await until(
    `document.querySelector("#dock textarea").value.endsWith("\\n\\nFirst prompt.\\n\\nmore")`,
  );
  // The page writes the echo and then the notice after the panel filled the
  // prompt box, in one step.
  await until(
    `document.getElementById("notice").textContent === "Rewind incomplete: the rewind happened, but the box did not empty"`,
  );
  expect(await text("#echo")).toBe("Rewound. The prompt is in the box.");
});

test("a conversation error appears as a toast and clears after its timeout", async () => {
  await js(`(() => {
    const real = window.fetch;
    window.fetch = (url, init) =>
      String(url).endsWith("/rewind")
        ? Promise.resolve(Response.json({ error: "try again" }, { status: 409 }))
        : real(url, init);
  })()`);
  await js(`document.querySelector("#entries .rewind").click()`);
  await until(`document.getElementById("rewind-dialog").open`);
  await press("y");
  await until(
    `document.getElementById("notice").textContent === "Rewind failed: try again"`,
  );
  expect(
    await js<string>(
      `getComputedStyle(document.getElementById("notice")).position`,
    ),
  ).toBe("fixed");
  await waitFor(
    () => js<boolean>(`document.getElementById("notice").textContent === ""`),
    "the notice to clear",
    8_000,
  );
});

test("a rewind to a prompt with an image gives back the image, with its mark as the draft's placeholder", async () => {
  const saved = await Bun.file(transcript).text();
  try {
    appendFileSync(
      transcript,
      user([
        {
          type: "image",
          source: { type: "base64", media_type: "image/png", data: PNG },
        },
        { type: "text", text: "Look at this." },
      ]),
    );
    await until(
      `[...document.querySelectorAll("#entries .prompt img")].length === 1`,
    );
    // The page's own answer stands in for a rewind that worked, as the
    // stand-in shows no rewind menu.
    await js(`window.fetch = () =>
      Promise.resolve(Response.json({ text: "[Image #1] Look at this.", prompts: [], files: false }))`);
    await js(
      `[...document.querySelectorAll("#entries .rewind")].at(-1).click()`,
    );
    await until(`document.getElementById("rewind-dialog").open`);
    await js(
      `document.querySelector("#rewind-dialog button[value=rewind]").click()`,
    );
    // Claude Code's own number, whatever it is, becomes the draft's.
    await until(
      `document.querySelector("#dock textarea").value === "[Image #1] Look at this."`,
    );
    await until(
      `document.querySelectorAll("#dock .prompt-image img").length === 1`,
    );
    // The page writes the echo after the panel filled the prompt box.
    await until(
      `document.getElementById("echo").textContent === "Rewound. The prompt is in the box."`,
    );
  } finally {
    await Bun.write(transcript, saved);
  }
});

test("o lists the links of the prompts and replies in the palette, newest first and each once, and last the working directory", async () => {
  await press("o");
  expect(await isOpen("palette")).toBe(true);
  // The long reply's last link comes first. The first prompt's link is the
  // same one, so it shows once.
  expect(
    await js<string[]>(
      `[...document.querySelectorAll("#palette-list li")].map((li) => li.textContent)`,
    ),
  ).toEqual([ONE, `PR #7: ${PR}`, realpathSync("/tmp")]);
  await press("C-g");
  expect(await isOpen("palette")).toBe(false);
});

test("o lists the files that the prompts and replies name after the links, and opens one on the desktop", async () => {
  const saved = await Bun.file(transcript).text();
  const notes = join(TRANSCRIPT_DIR, "notes.md");
  await Bun.write(notes, "The draft.\n");
  try {
    appendFileSync(
      transcript,
      reply(`Notes are in \`${notes}\`, and none in /no/such/notes.md.`),
    );
    await until(
      `document.getElementById("entries").textContent.includes("Notes are in")`,
    );
    await press("o");
    await until(`document.getElementById("palette").open`);
    expect(
      await js<string[]>(
        `[...document.querySelectorAll("#palette-list li")].map((li) => li.textContent)`,
      ),
    ).toEqual([ONE, `PR #7: ${PR}`, notes, realpathSync("/tmp")]);
    await type("notes");
    await press("RET");
    // The test dashboard's opener is a stand-in that writes down each path.
    await waitFor(
      async () =>
        (await Bun.file(join(session.dir, "opened")).text()) === `${notes}\n`,
      "the opener to get the notes",
    );
    await until(
      `document.getElementById("echo").textContent === ${JSON.stringify(`Opened ${notes}`)}`,
    );
  } finally {
    await Bun.write(transcript, saved);
  }
});

test("a rewind to a prompt after a cut one keeps the page's own fold until the transcript records it", async () => {
  const saved = await Bun.file(transcript).text();
  // As in the live check: a stop before any output cut "Cut prompt.", and
  // Claude records that on the next prompt's line.
  const isFolded = (words: string) =>
    js<boolean>(
      `[...document.querySelectorAll("#entries .prompt")].find((p) => p.textContent.includes(${JSON.stringify(words)}))?.classList.contains("rewound") ?? false`,
    );
  try {
    appendFileSync(
      transcript,
      user("Kept prompt.", { uuid: "cut-kept", parentUuid: null }) +
        user("Cut prompt.", { uuid: "cut-cut", parentUuid: "cut-kept" }) +
        user("Picked prompt.", { uuid: "cut-picked", parentUuid: "cut-kept" }) +
        line({
          type: "assistant",
          uuid: "cut-reply",
          parentUuid: "cut-picked",
          message: { content: "Picked reply." },
        }),
    );
    await until(
      `[...document.querySelectorAll("#entries .prompt")].some((p) => p.textContent.includes("Picked prompt."))`,
    );
    expect(await isFolded("Cut prompt.")).toBe(true);
    expect(await isFolded("Picked prompt.")).toBe(false);
    // The page's own answer stands in for a rewind that worked.
    await js(`window.fetch = () =>
      Promise.resolve(Response.json({ text: "Picked prompt.", box: null, files: false }))`);
    await js(
      `[...document.querySelectorAll("#entries .prompt")].find((p) => p.textContent.includes("Picked prompt.")).querySelector(".rewind").click()`,
    );
    await until(`document.getElementById("rewind-dialog").open`);
    await js(
      `document.querySelector("#rewind-dialog button[value=rewind]").click()`,
    );
    await until(
      `document.querySelector("#dock textarea").value === "Picked prompt."`,
    );
    // The fold holds the cut prompt, the picked one, and its reply, and it
    // stays: the transcript has not recorded this rewind yet.
    await nextFrames();
    expect(await isFolded("Picked prompt.")).toBe(true);
    expect(await isFolded("Cut prompt.")).toBe(true);
    expect(
      await js<boolean>(
        `[...document.querySelectorAll(".run.rewound")].some((r) => r.textContent.endsWith("The agent records the rewind with your next prompt."))`,
      ),
    ).toBe(true);
  } finally {
    await Bun.write(transcript, saved);
  }
});

test("a double click on inline code selects all of the code", async () => {
  await wheelUp();
  const { x, y } = await js<{ x: number; y: number }>(`(() => {
    const code = [...document.querySelectorAll("#entries :not(pre) > code")].at(-1);
    code.scrollIntoView({ block: "center" });
    const { left, top, height } = code.getBoundingClientRect();
    // On "test", which a double click alone would select.
    return { x: left + 4, y: top + height / 2 };
  })()`);
  for (const clickCount of [1, 2]) {
    const click = { x, y, button: "left", clickCount };
    await cdp("Input.dispatchMouseEvent", { ...click, type: "mousePressed" });
    await cdp("Input.dispatchMouseEvent", { ...click, type: "mouseReleased" });
  }
  await until(`getSelection().toString() === "test-changes"`);
});

test("a click on a link leaves the keys with the page, so RET goes to the prompt box", async () => {
  const { x, y } = await js<{ x: number; y: number }>(`(() => {
    const link = document.querySelector('#entries a[href="${ONE}"]');
    link.scrollIntoView({ block: "center" });
    const { left, top, width, height } = link.getBoundingClientRect();
    return { x: left + width / 2, y: top + height / 2 };
  })()`);
  const tabs = async () =>
    (
      await cdp<{ targetInfos: { type: string; targetId: string }[] }>(
        "Target.getTargets",
      )
    ).targetInfos
      .filter((t) => t.type === "page")
      .map((t) => t.targetId);
  const before = await tabs();
  const click = { x, y, button: "left", clickCount: 1 };
  await cdp("Input.dispatchMouseEvent", { ...click, type: "mousePressed" });
  await cdp("Input.dispatchMouseEvent", { ...click, type: "mouseReleased" });
  let opened: string[] = [];
  await waitFor(async () => {
    opened = (await tabs()).filter((id) => !before.includes(id));
    return opened.length > 0;
  }, "the link's tab");
  expect(await js<string>("document.activeElement.tagName")).toBe("BODY");
  await press("RET");
  expect(await isFocused("#dock textarea")).toBe(true);
  // The next checks start in the list.
  await press("ESC");
  // Behind the link's tab, the page would draw about one frame a second.
  for (const targetId of opened) await cdp("Target.closeTarget", { targetId });
  await cdp("Page.bringToFront");
});

test("a code block's button shows on hover and copies the code", async () => {
  await wheelUp();
  const { x, y } = await js<{ x: number; y: number }>(`(() => {
    const button = document.querySelector("#entries [data-copy-code]");
    button.scrollIntoView({ block: "center" });
    const { left, top, width, height } = button.getBoundingClientRect();
    return { x: left + width / 2, y: top + height / 2 };
  })()`);
  const shown = () =>
    js<string>(
      `getComputedStyle(document.querySelector("#entries [data-copy-code]")).visibility`,
    );
  // Off the block: an earlier check left the mouse somewhere.
  await cdp("Input.dispatchMouseEvent", { x: 0, y: 0, type: "mouseMoved" });
  expect(await shown()).toBe("hidden");
  await cdp("Input.dispatchMouseEvent", { x, y, type: "mouseMoved" });
  expect(await shown()).toBe("visible");
  const click = { x, y, button: "left", clickCount: 1 };
  await cdp("Input.dispatchMouseEvent", { ...click, type: "mousePressed" });
  await cdp("Input.dispatchMouseEvent", { ...click, type: "mouseReleased" });
  await untilClipboard(CODE);
});

test("new entries below show a marker while the page does not follow the bottom, a send goes down at once, also for a prompt that waits in the queue, and only Robert's own scroll up stops the following", async () => {
  const marker = () =>
    js<boolean>(`!document.getElementById("new-below").hidden`);
  const atBottom = () =>
    js<boolean>(
      `${SCROLLER}.scrollTop + ${SCROLLER}.clientHeight >= ${SCROLLER}.scrollHeight - 40`,
    );
  const queued = () =>
    js<string[]>(
      `[...document.querySelectorAll("#dock ul.queue li")].map((li) => li.firstChild.textContent)`,
    );
  // The glide is the browser's animation, and headless Chrome draws few
  // frames: with reduced motion, the page goes down at once.
  const motion = (value: string) =>
    cdp("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-reduced-motion", value }],
    });
  await motion("reduce");
  await js("document.activeElement?.blur()");
  // M-< goes to the first block, and the page stops following the bottom.
  await press("M-<");
  await waitFor(async () => !(await atBottom()), "the page at the top");
  appendFileSync(transcript, reply("A reply below."));
  await waitFor(marker, "the marker of new entries below", 5_000);
  expect(await atBottom()).toBe(false);
  expect(await text("#new-below kbd")).toBe("M->");
  // A click on it goes down, as M-> does, and it goes.
  await js(`document.getElementById("new-below").click()`);
  await waitFor(atBottom, "the bottom", 5_000);
  expect(await marker()).toBe(false);
  // Scrolled up, a send goes down at once, also before the agent takes a
  // queued prompt.
  await press("RET");
  await waitFor(() => isFocused("#dock textarea"), "the focus in the box");
  await press("C-x h");
  await press("C-w");
  // A turn that holds until the check makes the file in the agent's folder.
  const release = join("/tmp", `ama-hold-${session.name}`);
  await type(`hold ${basename(release)}`);
  await press("C-c C-c");
  await waitFor(
    () =>
      js<boolean>(`document.querySelector("#dock .send").ariaLabel === "Sent"`),
    "the check on Send",
  );
  // The glide after the send ends first: the wheel stops no glide here.
  await waitFor(atBottom, "the bottom after the first send", 5_000);
  await nextFrames();
  await wheel(-100_000);
  // The wheel's own scroll ends before the send, as Robert's would.
  await waitFor(
    () => js<boolean>(`${SCROLLER}.scrollTop === 0`),
    "the page at the top",
  );
  await nextFrames();
  await type("then this");
  await press("C-c C-c");
  await waitFor(atBottom, "the bottom after the send", 3_000);
  // The queue's line makes the panel taller, and the page stays at the bottom.
  await waitFor(
    async () => (await queued()).includes("Queued: then this"),
    "then this in the queue",
  );
  await nextFrames();
  expect(await atBottom()).toBe(true);
  writeFileSync(release, "");
  try {
    await waitFor(
      async () => (await queued()).length === 0,
      "the agent with the queued prompt",
    );
  } finally {
    rmSync(release, { force: true });
  }
  // A scroll that the browser makes by itself, as when the page shrank for
  // a moment, stops nothing: the next entry brings the page down again.
  await waitFor(atBottom, "the bottom", 5_000);
  await js(`${SCROLLER}.scrollTop -= 200`);
  appendFileSync(transcript, reply("Followed."));
  await waitFor(atBottom, "the bottom after the browser's scroll", 5_000);
  expect(await marker()).toBe(false);
  // Robert's own scroll up, with the wheel, stops the following.
  await nextFrames();
  await wheel(-200);
  await waitFor(async () => !(await atBottom()), "the page above the bottom");
  appendFileSync(transcript, reply("Not followed."));
  await waitFor(marker, "the marker after the wheel", 5_000);
  expect(await atBottom()).toBe(false);
  await motion("");
}, 45_000);

test("a small or smooth upward wheel stays unpinned across content growth, and scrolling down to the bottom follows again", async () => {
  const marker = () =>
    js<boolean>(`!document.getElementById("new-below").hidden`);
  const top = () => js<number>(`${SCROLLER}.scrollTop`);
  const gap = () =>
    js<number>(
      `${SCROLLER}.scrollHeight - ${SCROLLER}.scrollTop - ${SCROLLER}.clientHeight`,
    );
  const append = async (body: string) => {
    appendFileSync(transcript, reply(body));
    await waitFor(
      async () => (await text("#entries"))?.includes(body) ?? false,
      body,
      5_000,
    );
    await nextFrames();
  };
  await js("document.activeElement?.blur()");
  await press("M->");
  await waitFor(async () => (await gap()) < 1, "the bottom");
  await nextFrames();

  // A small upward wheel stays inside atBottom()'s 40 px margin, yet stops
  // following so later content growth does not snap the view back down.
  const atEnd = await top();
  await wheel(-20);
  await waitFor(async () => (await top()) < atEnd, "the small upward wheel");
  await nextFrames();
  expect(await gap()).toBeLessThan(40);
  const kept = await top();
  await append("Small wheel kept.");
  expect(Math.abs((await top()) - kept)).toBeLessThanOrEqual(1);
  expect(await marker()).toBe(true);

  // Scrolling back down to the bottom resumes following.
  await wheel(1000);
  await waitFor(async () => (await gap()) < 1, "back at the bottom");
  await nextFrames();
  expect(await marker()).toBe(false);
  await append("Followed again after wheel down.");
  expect(await gap()).toBeLessThan(1);
  expect(await marker()).toBe(false);

  // A single upward wheel followed by multi-frame smooth scroll steps (first
  // frame still inside the 40 px margin, next frame past it) stays unpinned.
  await js(
    `(() => {
      const s = ${SCROLLER};
      s.dispatchEvent(new WheelEvent("wheel", { deltaY: -120, bubbles: true }));
      s.scrollTop -= 15;
    })()`,
  );
  await nextFrames();
  await js(`${SCROLLER}.scrollTop -= 100`);
  await nextFrames();
  const smoothKept = await top();
  await append("Smooth wheel kept.");
  expect(Math.abs((await top()) - smoothKept)).toBeLessThanOrEqual(1);
  expect(await marker()).toBe(true);
}, 30_000);

test("with config.yaml's conversation.scroll-to-bottom-on-send false, a send keeps a view that Robert scrolled up, and one at the bottom follows on", async () => {
  const top = () => js<number>(`${SCROLLER}.scrollTop`);
  const atBottom = () =>
    js<boolean>(
      `${SCROLLER}.scrollTop + ${SCROLLER}.clientHeight >= ${SCROLLER}.scrollHeight - 40`,
    );
  const file = join(session.dir, "config.yaml");
  const saved = await Bun.file(file).text();
  const setting = () =>
    js<unknown>(
      `JSON.parse(localStorage.getItem("herdr-dashboard-view") ?? "{}").conversation?.scrollToBottomOnSend`,
    );
  /** Sends `prompt` from the prompt box, and waits for the check on Send. */
  const send = async (prompt: string) => {
    await press("RET");
    await waitFor(() => isFocused("#dock textarea"), "the focus in the box");
    await press("C-x h");
    await press("C-w");
    await type(prompt);
    await press("C-c C-c");
    await waitFor(
      () =>
        js<boolean>(
          `document.querySelector("#dock .send").ariaLabel === "Sent"`,
        ),
      "the check on Send",
    );
    await nextFrames();
  };
  // Without the glide's animation, which headless Chrome draws in few frames.
  await cdp("Emulation.setEmulatedMedia", {
    features: [{ name: "prefers-reduced-motion", value: "reduce" }],
  });
  await Bun.write(
    file,
    `${saved}conversation:\n  scroll-to-bottom-on-send: false\n`,
  );
  try {
    await waitFor(async () => (await setting()) === false, "the setting");
    await js("document.activeElement?.blur()");
    await press("M->");
    await waitFor(atBottom, "the bottom");
    // Robert scrolls up with the wheel, and the send keeps the view.
    await nextFrames();
    await wheel(-100_000);
    await waitFor(async () => (await top()) === 0, "the page at the top");
    await nextFrames();
    await send("kept");
    expect(await top()).toBe(0);
    // At the bottom, the send follows the bottom on, also after a key move
    // there, which stops the following.
    await press("ESC");
    await press("M->");
    await waitFor(atBottom, "the bottom again");
    await press("p");
    await press("n");
    await nextFrames();
    expect(await atBottom()).toBe(true);
    await send("followed");
    // The reply comes below, and the page follows it.
    appendFileSync(transcript, reply("The reply to followed."));
    await waitFor(
      async () =>
        (await text("#entries"))?.includes("The reply to followed.") ?? false,
      "the reply",
      5_000,
    );
    await nextFrames();
    expect(await atBottom()).toBe(true);
    expect(
      await js<boolean>(`document.getElementById("new-below").hidden`),
    ).toBe(true);
  } finally {
    await Bun.write(file, saved);
    await cdp("Emulation.setEmulatedMedia", { features: [] });
  }
  await waitFor(async () => (await setting()) === true, "the setting back");
});

test("at the bottom after a key move, an entry that adds nothing below shows no marker, and a key move that reaches the bottom takes the marker away", async () => {
  const marker = () =>
    js<boolean>(`!document.getElementById("new-below").hidden`);
  const gap = () =>
    js<number>(
      `${SCROLLER}.scrollHeight - ${SCROLLER}.scrollTop - ${SCROLLER}.clientHeight`,
    );
  /** Appends to the transcript, and waits until the page holds one more block, also a hidden one. */
  const append = async (text: string) => {
    const before = await count("#entries > [data-key]");
    appendFileSync(transcript, text);
    await waitFor(
      async () => (await count("#entries > [data-key]")) > before,
      "the new block",
      5_000,
    );
    await nextFrames();
  };
  // p and n stop the following, and the view stays at the bottom.
  await press("M->");
  await press("p");
  await press("n");
  await nextFrames();
  expect(await gap()).toBeLessThan(1);
  // Hidden context adds nothing below.
  await append(user("Another system reminder.", { isMeta: true }));
  expect(await marker()).toBe(false);
  // A reply does, also while it counts with its placeholder's height.
  await append(reply("A reply below the view."));
  expect(await gap()).toBeGreaterThan(0);
  expect(await marker()).toBe(true);
  // n goes down onto it, and the view shows the bottom.
  await press("n");
  await waitFor(async () => (await gap()) < 40, "the bottom", 5_000);
  await nextFrames();
  expect(await marker()).toBe(false);
});

test("while the page follows the bottom, a selection on the newest reply moves on to each newer reply, and no other selection moves", async () => {
  const replies = () => keysOf("#entries > .reply:not([hidden])");
  const newest = async () => (await replies()).at(-1);
  /** Appends to the transcript, and waits until the page shows one more reply. */
  const append = async (text: string) => {
    const before = (await replies()).length;
    appendFileSync(transcript, text);
    await waitFor(
      async () => (await replies()).length > before,
      "the new reply",
      5_000,
    );
    await nextFrames();
  };
  // M-> selects the last block, here the newest reply, and follows the bottom.
  await append(reply("The newest reply so far."));
  await press("M->");
  expect(await selected()).toEqual([await newest()]);
  // A call comes before the next reply, and the selection skips it.
  await append(call("toolu_follow", "Bash") + reply("A newer reply."));
  expect(await selected()).toEqual([await newest()]);
  // With an older block selected, the page follows the bottom, and the
  // selection stays.
  await press("M-<");
  const first = await selected();
  // The scroll of M-< ends first, so the wheel's own scroll reaches the bottom.
  await nextFrames();
  await wheel(100_000);
  await waitFor(
    () =>
      js<boolean>(
        `${SCROLLER}.scrollTop + ${SCROLLER}.clientHeight >= ${SCROLLER}.scrollHeight - 40`,
      ),
    "the bottom",
  );
  await nextFrames();
  await append(reply("Followed, not selected."));
  expect(await selected()).toEqual(first);
  expect(await js<boolean>(`document.getElementById("new-below").hidden`)).toBe(
    true,
  );
  // Scrolled up, the selection on the newest reply stays.
  await press("M->");
  await nextFrames();
  await wheel(-200);
  await nextFrames();
  const last = await newest();
  await append(reply("Not selected."));
  expect(await selected()).toEqual([last]);
});

test("q goes back to the overview", async () => {
  await press("q");
  await waitFor(() => js<boolean>(`location.pathname === "/"`), "the overview");
});

// ---------------------------------------------------------------------------
// Subagents

const subagentPath = () => `${new URL(page).pathname}/subagents/a1`;
const listOpen = () =>
  js<boolean>(`document.getElementById("subagents").matches(":popover-open")`);

test("a subagent's page is read-only, lists the agent's subagents, and q goes back to the agent", async () => {
  // The page's requests, recorded before its own script runs. Chrome runs
  // such a script only while the Page domain is on.
  await cdp("Page.enable");
  const { identifier } = await cdp<{ identifier: string }>(
    "Page.addScriptToEvaluateOnNewDocument",
    {
      source: `
        window.requested = [];
        const path = (url) => new URL(String(url), location.href).pathname;
        const fetchUrl = window.fetch;
        window.fetch = (url, init) => {
          requested.push(\`\${init?.method ?? "GET"} \${path(url)}\`);
          return fetchUrl(url, init);
        };
        window.EventSource = class extends EventSource {
          constructor(url, options) {
            requested.push(\`SSE \${path(url)}\`);
            super(url, options);
          }
        };`,
    },
  );
  try {
    await load(new URL(subagentPath(), base).href);
    await waitFor(async () => (await blocks()).length === 2, "the blocks");
    await until(`!document.getElementById("subagents-button").hidden`);
  } finally {
    await cdp("Page.removeScriptToEvaluateOnNewDocument", { identifier });
    await cdp("Page.disable");
  }
  expect(await text("#title")).toBe("Explore");
  expect(await text("#summary .work")).toBe("Look around");
  expect(
    await js<string>(`document.querySelector("#summary a").pathname`),
  ).toBe(new URL(page).pathname);
  expect(await text("#subagents-button")).toBe("1 subagent ▾");
  expect(await text("#status")).toBe("Subagent");
  expect(await js<boolean>(`document.getElementById("status").disabled`)).toBe(
    true,
  );
  expect(await js<boolean>(`document.getElementById("model").hidden`)).toBe(
    false,
  );
  expect(await js<boolean>(`document.getElementById("model").disabled`)).toBe(
    true,
  );
  expect(await text("#model .model-name")).toBe("claude-opus-5-5");
  expect(await text("#model .effort")).toBe(" xhigh");
  expect(await js<boolean>(`document.getElementById("context").hidden`)).toBe(
    false,
  );
  expect(await text("#context")).toContain("25%");
  expect(await text("#context")).toContain("250k of 1000k");
  expect(await text("#back")).toBe("◀");
  expect(await js<string>(`document.getElementById("back").ariaLabel`)).toBe(
    "Parent agent",
  );
  expect(
    await js<string>(
      `document.querySelector('#subagents [aria-current="page"]').pathname`,
    ),
  ).toBe(subagentPath());

  await press("o");
  expect(await text("#echo")).toBe(
    "The loaded conversation has no link or file",
  );
  // No panel, so RET does nothing.
  await press("RET");
  expect(await js<boolean>(`document.getElementById("dock").hidden`)).toBe(
    true,
  );
  expect(await isFocused("body")).toBe(true);
  // A subagent has no pane of its own, so k does not ask the server.
  await press("k");
  expect(await text("#echo")).toBe("Only a live agent's page closes its agent");
  // Only the list, the subagent's newest page, its outline for the radar,
  // and the stream that names new code: no live stream, no pane read, and
  // no action. The page also reads its own script and stylesheet, to hash
  // them (reload.ts).
  const api = `/api${new URL(page).pathname}/subagents`;
  const requested = await js<string[]>("window.requested");
  expect(
    [...new Set(requested)].filter((r) => r.includes(" /api/")).sort(),
  ).toEqual([
    `GET ${api}`,
    `GET ${api}/a1/conversation`,
    `GET ${api}/a1/outline`,
    "SSE /api/events",
  ]);

  await press("q");
  await until(
    `location.pathname === ${JSON.stringify(new URL(page).pathname)}`,
  );
});

test("s opens the list of subagents with the focus on its first row, and RET opens that subagent", async () => {
  await press("s");
  await until(`document.activeElement.matches("#subagents .subagent")`);
  expect(await listOpen()).toBe(true);
  expect(await js<string>("document.activeElement.pathname")).toBe(
    subagentPath(),
  );
  expect(await text("#subagents .subagent .subagent-model")).toBe(
    "claude-opus-5-5 xhigh",
  );
  expect(await text("#subagents .subagent .subagent-context")).toContain(
    "25% (250k of 1000k)",
  );
  await press("ESC");
  await until(`!document.getElementById("subagents").matches(":popover-open")`);
  await press("s");
  await until(`document.activeElement.matches("#subagents .subagent")`);
  await press("RET");
  await until(`location.pathname === ${JSON.stringify(subagentPath())}`);
});

test("the conversation mounts again in the same document after a subagent's and the Recently closed page, through links, Back, and Forward, with one stream, key, and listener each, and it follows the bottom and keeps the view still", async () => {
  await cdp("Page.enable");
  const { identifier } = await cdp<{ identifier: string }>(
    "Page.addScriptToEvaluateOnNewDocument",
    { source: TRACK },
  );
  try {
    await load(page);
    await waitFor(async () => (await blocks()).length >= 6, "the blocks");
    await leavePromptBox();
  } finally {
    await cdp("Page.removeScriptToEvaluateOnNewDocument", { identifier });
    await cdp("Page.disable");
  }
  await js("window.sameDocument = true");
  // The frame's stream of new code, and the agent's live stream.
  expect(await openStreams()).toBe(2);
  const keys = await blocks();
  const title = await js<string>("document.title");
  const agentPath = new URL(page).pathname;
  /** Comes back to the agent's conversation, and checks that it is whole once. */
  const backOnTheAgent = async () => {
    await until(`location.pathname === ${JSON.stringify(agentPath)}`);
    await waitFor(
      async () => (await blocks()).length === keys.length,
      "the blocks",
    );
    await leavePromptBox();
    expect(await js<boolean>("window.sameDocument")).toBe(true);
    expect(await count(".buffer")).toBe(1);
    expect(await count("#dock textarea")).toBe(1);
    expect(await openStreams()).toBe(2);
    expect(await js<string>("document.title")).toBe(title);
  };

  // The list of subagents links to a1.
  await press("s");
  await until(`document.activeElement.matches("#subagents .subagent")`);
  await press("RET");
  await until(`location.pathname === ${JSON.stringify(subagentPath())}`);
  await waitFor(async () => (await blocks()).length === 2, "the subagent");
  // A read-only conversation has no stream of its own.
  expect(await openStreams()).toBe(1);
  expect(await js<string>("document.title")).toStartWith("Explore");
  // q follows the back link to the agent, as a new entry of the history.
  await press("q");
  await backOnTheAgent();
  const listeners = await js<number>("window.listeners()");

  // The Recently closed page, and Back to the agent and the subagent.
  await press("M-x");
  await type("closed-open");
  await press("RET");
  await until(`!!document.querySelector(".buffer.recently-closed")`);
  expect(await openStreams()).toBe(1);
  await js("history.back()");
  await backOnTheAgent();
  await js("history.back()");
  await until(`location.pathname === ${JSON.stringify(subagentPath())}`);
  await waitFor(async () => (await blocks()).length === 2, "the subagent");
  await js("history.forward()");
  await backOnTheAgent();
  expect(await js<number>("window.listeners()")).toBe(listeners);

  // Each key moves the selection once.
  expect(await selected()).toEqual([keys.at(-1)]);
  await press("p");
  expect(await selected()).toEqual([keys.at(-2)]);
  await press("n");
  expect(await selected()).toEqual([keys.at(-1)]);

  await expectViewStill();
  // At the bottom, the page follows a new entry.
  await press("M->");
  const saved = await Bun.file(transcript).text();
  try {
    appendFileSync(transcript, reply(LONG));
    await waitFor(
      async () => (await blocks()).length === keys.length + 1,
      "the new entry",
    );
    await nextFrames();
    expect(
      await js<boolean>(
        `${SCROLLER}.scrollTop + ${SCROLLER}.clientHeight >= ${SCROLLER}.scrollHeight - 1`,
      ),
    ).toBe(true);
  } finally {
    await Bun.write(transcript, saved);
  }
});

test("s-k goes on in a new conversation, from the list and the prompt box, and refuses during a turn", async () => {
  const clearer = await session.agent("clearer", workspace, { folder: "/tmp" });
  const record = async () =>
    JSON.parse(await session.ama(["agent", "get", clearer])) as {
      activity: string;
      conversation: { value: string } | null;
    };
  await waitFor(
    async () => (await record()).activity === "idle",
    "an idle agent",
  );
  const before = (await record()).conversation?.value;
  await load(new URL(`agents/local/${encodeURIComponent(clearer)}`, base).href);
  await leavePromptBox();
  await press("s-k");
  await waitFor(
    async () => (await text("#echo")) === "Started a new conversation",
    "the echo of the new conversation",
  );
  const after = (await record()).conversation?.value;
  expect(after).toBeTruthy();
  expect(after).not.toBe(before);
  // The page shows the new conversation, as after any new session.
  await waitFor(
    async () =>
      (await text("#notice")) ===
      "A new session started. The page shows it from here on.",
    "the notice of the new session",
  );

  // The runner refuses while a turn runs, and the notice says why.
  await session.ama(["agent", "prompt", clearer, "work 20000"]);
  await waitFor(
    async () => (await record()).activity === "working",
    "the working agent",
  );
  // In the prompt box too.
  await press("RET");
  await waitFor(() => isFocused("#dock textarea"), "the focus in the box");
  await press("s-k");
  await waitFor(
    async () =>
      (await text("#notice")) ===
      "The new conversation failed: the agent is working",
    "the notice of the refusal",
  );
  expect((await record()).conversation?.value).toBe(after);
  await session.ama(["agent", "close", clearer]);
});

test("when the agent closes, the window goes back to the buffer before its conversation", async () => {
  const leaver = await session.agent("leaver", workspace, { folder: "/tmp" });
  await waitFor(async () => {
    const res = await fetch(new URL("api/agents", base));
    const view = (await res.json()) as AgentsJson;
    return view.groups.some((g) => g.agents.some((a) => a.agentId === leaver));
  }, "the agent on the list");
  await load(new URL("/closed", base).href);
  await until(`!!document.querySelector(".buffer.recently-closed")`);
  await js("window.sameDocument = true");
  await js(`(() => {
    const link = document.createElement("a");
    link.href = "/agents/local/${encodeURIComponent(leaver)}";
    document.querySelector(".buffer main").append(link);
    link.click();
  })()`);
  await until(`!document.getElementById("dock")?.hidden`);
  // As a close by another dashboard.
  await session.ama(["agent", "close", leaver]);
  await until(`location.pathname === "/closed"`);
  await until(`!!document.querySelector(".buffer.recently-closed")`);
  expect(await js<boolean>("window.sameDocument")).toBe(true);
});

test("when the store only hides a worker, its conversation stays and says so, and comes back when the store lists it again, or moves to its closed page when it closed meanwhile", async () => {
  const setSubAgents = (on: boolean) =>
    js(`fetch("/api/settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ showSubAgents: ${on} }),
    }).then((res) => res.ok)`);
  expect(await setSubAgents(true)).toBe(true);
  const worker = await session.agent("worker", workspace, {
    folder: "/tmp",
    parent: pane,
  });
  let closed = false;
  try {
    await waitFor(async () => {
      const res = await fetch(new URL("api/agents", base));
      const view = (await res.json()) as AgentsJson;
      return view.groups.some((g) =>
        g.agents.some((a) => a.agentId === worker),
      );
    }, "the worker on the list");
    await load(
      new URL(`agents/local/${encodeURIComponent(worker)}`, base).href,
    );
    await until(
      `location.pathname === "/agents/local/${worker}" && !document.getElementById("dock").hidden`,
    );
    await js("window.sameBuffer = document.querySelector('.buffer')");
    // A second window leaves the worker for the overview, so the worker is
    // its previous buffer.
    const second = `document.querySelector('.window[data-window="2"]')`;
    await press("C-x 3");
    await press("s-f");
    await until(`!!${second}?.querySelector("#back")`);
    await js(`${second}.querySelector("#back").click()`);
    await until(`!!${second}.querySelector(":scope > .buffer.overview")`);
    expect(await setSubAgents(false)).toBe(true);
    await until(
      `document.getElementById("end").textContent.startsWith("The dashboard hides this agent")`,
    );
    await Bun.sleep(300);
    expect(
      await js<boolean>(
        `window.sameBuffer === document.querySelector(".buffer")`,
      ),
    ).toBe(true);
    // The worker still runs, so the second window's list keeps it.
    await press("C-x <left>");
    await until(
      `!!${second}.querySelector(":scope > .buffer > .part.conversation")`,
    );
    // A new mount opens the worker's stream and its panel again.
    expect(await setSubAgents(true)).toBe(true);
    await until(
      `window.sameBuffer !== document.querySelector(".buffer") && !document.getElementById("dock").hidden`,
    );
    expect(await js<string>("location.pathname")).toBe(
      `/agents/local/${worker}`,
    );
    expect(await text("#end")).not.toStartWith("The dashboard hides");
    // A worker that closed while hidden: the new mount moves in place to the
    // closed agent's page.
    expect(await setSubAgents(false)).toBe(true);
    await until(
      `document.getElementById("end").textContent.startsWith("The dashboard hides this agent")`,
    );
    await session.ama(["agent", "close", worker]);
    closed = true;
    // The store never lists a hidden worker, not even as closed. The server's
    // watch reads the record every WATCH_MS.
    await Bun.sleep(5 * Number(WATCH_MS));
    await js("window.sameBuffer = document.querySelector('.buffer')");
    expect(await setSubAgents(true)).toBe(true);
    await until(
      `window.sameBuffer !== document.querySelector(".buffer") && location.pathname === "/closed/local/${worker}"`,
    );
  } finally {
    await setSubAgents(false);
    if (!closed) await session.ama(["agent", "close", worker]);
  }
}, 30_000);

// Herdr takes reported states from an omp stand-in. It watches a Claude
// stand-in itself, so this check starts an agent of its own.
test("the page marks an unread agent read only with the focus: when it opens, when the focus comes late, on a key, and when a turn ends", async () => {
  await session.workspace("unread", "unread", "/tmp");
  const omp = await session.agent("unread", "unread", { folder: "/tmp" });
  const unread = async () => {
    const res = await fetch(new URL("api/agents", base));
    const view = (await res.json()) as AgentsJson;
    return view.groups.flatMap((g) => g.agents).find((a) => a.agentId === omp)
      ?.unread;
  };
  await waitFor(async () => (await unread()) !== undefined, "omp");
  // A turn that ends while no page shows the agent stays unread.
  const endTurn = async () => {
    await session.prompt(omp, "hello");
    await waitFor(async () => (await unread()) === true, "unread");
  };
  const ompPage = new URL(`agents/local/${encodeURIComponent(omp)}`, base).href;
  const focus = (on: boolean) => js(`window.focused = ${on}`);

  // A headless page keeps the focus, so the check takes it away in a script
  // that runs before the page's own, and gives it back without a focus
  // event, as Firefox does with a new page. Chrome runs such a script only
  // while the Page domain is on.
  await cdp("Page.enable");
  const { identifier } = await cdp<{ identifier: string }>(
    "Page.addScriptToEvaluateOnNewDocument",
    {
      source:
        "window.focused = false; Document.prototype.hasFocus = () => window.focused;",
    },
  );
  try {
    // The page opens without the focus, as a tab behind another window
    // after a live reload: it marks nothing, also after its look for the
    // focus ended.
    await cdp("Page.navigate", { url: new URL("/not-a-page", base).href });
    await endTurn();
    await load(ompPage);
    await Bun.sleep(PAGE_TIMERS.openFocus + 500);
    expect(await unread()).toBe(true);
    // After that, a focus without an event marks nothing, and a key marks.
    await focus(true);
    await Bun.sleep(500);
    expect(await unread()).toBe(true);
    await press("n");
    await waitFor(async () => (await unread()) === false, "read on a key");

    // The focus comes a moment after the page opened, without an event.
    await focus(false);
    await endTurn();
    await load(ompPage);
    await Bun.sleep(PAGE_TIMERS.openFocus / 4);
    expect(await unread()).toBe(true);
    await focus(true);
    await waitFor(async () => (await unread()) === false, "read at the focus");

    // A turn that ends without the focus waits for it.
    await focus(false);
    await endTurn();
    await Bun.sleep(1_000);
    expect(await unread()).toBe(true);
  } finally {
    await cdp("Page.removeScriptToEvaluateOnNewDocument", { identifier });
    await cdp("Page.disable");
  }

  // With the focus, the page marks at once when it opens and when a turn
  // ends. The agent is read before the prompt, so the check waits for the
  // turn's end in the server's state first.
  await load(ompPage);
  await waitFor(async () => (await unread()) === false, "read on open");
  const turns = async () => {
    const res = await fetch(new URL("api/state", base));
    const state = (await res.json()) as State;
    return state.targets
      .flatMap((t) => t.agents)
      .find((a) => a.record.id === omp)?.record.runner.turns;
  };
  const before = (await turns()) ?? 0;
  await session.prompt(omp, "hello");
  await waitFor(async () => ((await turns()) ?? 0) > before, "the turn's end");
  await waitFor(async () => (await unread()) === false, "read again");
});

test("C-M-u marks an idle agent unread and goes back to the overview, which selects it also under Unread only, and the agent stays unread", async () => {
  await session.workspace("marked", "marked", "/tmp");
  const marked = await session.agent("marked", "marked", { folder: "/tmp" });
  const unread = async (id = marked) => {
    const res = await fetch(new URL("api/agents", base));
    const view = (await res.json()) as AgentsJson;
    return view.groups.flatMap((g) => g.agents).find((a) => a.agentId === id)
      ?.unread;
  };
  // Only a turn makes an agent unread, and the page marks it read.
  await waitFor(async () => (await unread()) !== undefined, "marked");
  await session.prompt(marked, "hello");
  await waitFor(async () => (await unread()) === true, "the turn");
  // Another unread agent, whose row the selection could move to.
  const other = await session.agent("marked-other", "marked", {
    folder: "/tmp",
  });
  await waitFor(async () => (await unread(other)) !== undefined, "other");
  await session.prompt(other, "hello");
  await waitFor(async () => (await unread(other)) === true, "other's turn");
  // The tab's overview shows only the unread agents, and opens the agent.
  await load(new URL("?unread=only", base).href);
  const link = `#rows tr[data-key="agent local/${marked}"] a[data-act="conversation"]`;
  await until(`!!document.querySelector('${link}')`);
  await js(`document.querySelector('${link}').click()`);
  await waitFor(async () => (await unread()) === false, "read on open");
  await press("C-M-u");
  await waitFor(
    () => js<boolean>(`location.search.includes("unread=only")`),
    "the overview under Unread only",
  );
  // The overview lists the agent at once and selects it, before the server's mark comes.
  await waitFor(
    async () => (await selected()).includes(`agent local/${marked}`),
    "the agent selected",
  );
  await waitFor(async () => (await unread()) === true, "unread");
  // The conversation is gone, so nothing marks it read again.
  await Bun.sleep(1_000);
  expect(await unread()).toBe(true);
  // On a phone, the Unread button in the top bar does the same.
  await cdp("Emulation.setDeviceMetricsOverride", {
    width: 390,
    height: 844,
    deviceScaleFactor: 1,
    mobile: true,
  });
  try {
    const otherLink = `#rows tr[data-key="agent local/${other}"] a[data-act="conversation"]`;
    await until(`!!document.querySelector('${otherLink}')`);
    await js(`document.querySelector('${otherLink}').click()`);
    await waitFor(async () => (await unread(other)) === false, "other read");
    await until(
      `getComputedStyle(document.getElementById("unread")).display === "flex"`,
    );
    await js(`document.getElementById("unread").click()`);
    await waitFor(
      () => js<boolean>(`location.search.includes("unread=only")`),
      "back to overview from phone Unread",
    );
    await waitFor(async () => (await unread(other)) === true, "other unread");
  } finally {
    await cdp("Emulation.clearDeviceMetricsOverride");
  }
});

test("C-u C-M-u marks an idle agent unread and stays on the conversation page, from both the prompt box and the list, until a new turn ends", async () => {
  await session.workspace("marked-stay", "marked-stay", "/tmp");
  const stay = await session.agent("marked-stay", "marked-stay", {
    folder: "/tmp",
  });
  const agentInfo = async () => {
    const res = await fetch(new URL("api/agents", base));
    const view = (await res.json()) as AgentsJson;
    return view.groups.flatMap((g) => g.agents).find((a) => a.agentId === stay);
  };
  const unread = async () => (await agentInfo())?.unread;
  await waitFor(async () => (await unread()) !== undefined, "stay");
  await session.prompt(stay, "hello");
  await waitFor(async () => (await unread()) === true, "first turn");

  const pageUrl = new URL(`agents/local/${encodeURIComponent(stay)}`, base)
    .href;
  await load(pageUrl);
  await waitFor(async () => (await unread()) === false, "read on open");

  // Focus starts in the prompt box: C-u C-M-u marks unread and stays on the page.
  await press("C-u C-M-u");
  await waitFor(
    async () => (await unread()) === true,
    "unread from prompt box",
  );
  expect(await js<string>("location.pathname")).toBe(
    `/agents/local/${encodeURIComponent(stay)}`,
  );
  // Leaving the prompt box and moving around must not mark it read again.
  await leavePromptBox();
  await press("p");
  await Bun.sleep(400);
  expect(await unread()).toBe(true);

  // A new turn finishes while the page is focused, so markRead resumes and marks it read.
  await session.prompt(stay, "second");
  await waitFor(async () => {
    const a = await agentInfo();
    return a?.context?.tokens === 2000 && a.unread === false;
  }, "second turn read");

  // From the list (outside the prompt box), C-u C-M-u also marks unread and stays.
  await press("C-u C-M-u");
  await waitFor(async () => (await unread()) === true, "unread from list");
  expect(await js<string>("location.pathname")).toBe(
    `/agents/local/${encodeURIComponent(stay)}`,
  );
  await press("n");
  await Bun.sleep(400);
  expect(await unread()).toBe(true);
});

test("a click on the model's segment picks a model and then its effort in its menu, the agent gets its commands, and m lists the models in the palette", async () => {
  await session.workspace("switcher", "switcher", "/tmp");
  const switcher = await session.agent("switcher", "switcher", {
    folder: "/tmp",
  });
  const herdrStatus = async () => {
    const res = await fetch(new URL("api/agents", base));
    const view = (await res.json()) as AgentsJson;
    return view.groups
      .flatMap((g) => g.agents)
      .find((a) => a.agentId === switcher)?.state;
  };
  await waitFor(async () => (await herdrStatus()) === "idle", "an idle agent");

  await load(
    new URL(`agents/local/${encodeURIComponent(switcher)}`, base).href,
  );
  await leavePromptBox();
  const items = () =>
    js<string[]>(
      `[...document.querySelectorAll(".menu-item .label")].map((l) => l.textContent)`,
    );
  const active = () =>
    js<string | null>(
      `document.activeElement.closest(".menu-item")?.querySelector(".label").textContent ?? null`,
    );
  const menuOpen = () =>
    js<boolean>(`!!document.querySelector(".menu:popover-open")`);
  // A click opens the menu under the segment, and a second click closes it.
  await js(`document.getElementById("model").click()`);
  await until(`document.querySelector(".menu:popover-open")`);
  await js(`document.getElementById("model").click()`);
  expect(await menuOpen()).toBe(false);
  // The agent's record names no model yet, so the list starts at its top.
  // After the program's models come config.yaml's other profiles, for a
  // harness switch (test/keys-switch.ts).
  await js(`document.getElementById("model").click()`);
  await until(`document.querySelector(".menu:popover-open")`);
  expect(await items()).toEqual([
    "opus (claude-opus-5-5)",
    "haiku (claude-haiku-5-5)",
    "claude (Claude Code)",
    "codex (Codex)",
    "pi (Pi)",
  ]);
  expect(await active()).toBe("opus (claude-opus-5-5)");
  // The efforts start on the model's default.
  await press("RET");
  await until(
    `document.querySelector(".menu-item .label")?.textContent === "low"`,
  );
  expect(await items()).toEqual(["low", "high · default"]);
  expect(await active()).toBe("high · default");
  await press("RET");
  await until(
    `document.getElementById("echo").textContent === "Switched to opus with high"`,
  );
  expect(await menuOpen()).toBe(false);
  expect(await isFocused("#model")).toBe(true);
  // The runner sets them, and its record names them.
  const record = JSON.parse(
    await session.ama(["agent", "call", switcher], '{"type":"get"}'),
  ).record;
  expect([record.model, record.effort]).toEqual(["opus", "high"]);

  // m lists the models in the palette, where typing filters them.
  const entries = () =>
    js<string[]>(
      `[...document.querySelectorAll("#palette-list li[role=option]")].map((li) => li.textContent)`,
    );
  await press("m");
  await until(`document.getElementById("palette").open`);
  // Whether the list names opus current yet depends on when the agent's
  // program reports the switch, so the check reads only the models.
  await waitFor(async () => (await entries()).length === 5, "the models");
  expect(
    (await entries()).slice(0, 2).map((e) => e.replace(" · current", "")),
  ).toEqual(["opus (claude-opus-5-5)", "haiku (claude-haiku-5-5)"]);
  await type("haiku");
  expect(await entries()).toEqual(["haiku (claude-haiku-5-5)"]);
  await press("C-g");
  expect(await js<boolean>(`document.getElementById("palette").open`)).toBe(
    false,
  );
});

test("l labels the agent in the palette, and the mode line shows its labels", async () => {
  const entries = () =>
    js<string[]>(
      `[...document.querySelectorAll("#palette-list li")].map((li) => (li.ariaChecked === "true" ? "✓ " : "") + li.textContent)`,
    );
  await press("l");
  await until(`document.getElementById("palette").open`);
  await type("review");
  expect(await entries()).toEqual(["Create review"]);
  await press("RET");
  expect(await entries()).toEqual(["✓ review"]);
  await until(`document.getElementById("labels").textContent === ":review:"`);
  // RET turns the label off again, and the picker stays open.
  await press("RET");
  expect(await entries()).toEqual(["review"]);
  await until(`document.getElementById("labels").textContent === ""`);
  await press("ESC");
  expect(await isOpen("palette")).toBe(false);

  // The mode line shows a label of the agent's workspace too, and the picker
  // says where it comes from.
  const change = (body: object) =>
    js<number>(
      `fetch("/api/workspaces/local/${workspace}/labels", { method: "POST", headers: { "Content-Type": "application/json" }, body: ${JSON.stringify(JSON.stringify(body))} }).then((res) => res.status)`,
    );
  expect(await change({ add: ["chat"] })).toBe(200);
  await until(`document.getElementById("labels").textContent === ":chat:"`);
  await press("l");
  await until(`document.getElementById("palette").open`);
  expect(await entries()).toEqual(["✓ chatfrom the workspace"]);
  await press("ESC");
  expect(await change({ remove: ["chat"] })).toBe(200);
  await until(`document.getElementById("labels").textContent === ""`);
});

test("M-r lists the prompts of the agent's folder, TAB those of all folders, RET puts one in the box, and ↑ and ↓ step through the conversation's prompts", async () => {
  // The agent's folder is the test's own, so no prompt of Robert's is in it.
  const folder = join(session.dir, "project");
  mkdirSync(join(folder, "sub"), { recursive: true });
  const message = (id: string, minutes: number, text: string) => ({
    type: "message",
    id,
    parentId: null,
    timestamp: new Date(Date.now() - minutes * 60_000).toISOString(),
    message: { role: "user", content: [{ type: "text", text }] },
  });
  const piSession = (cwd: string, ...records: object[]) =>
    [{ type: "session", version: 3, id: "x", cwd }, ...records]
      .map((r) => `${JSON.stringify(r)}\n`)
      .join("");
  const marker = `zq${process.pid}`;
  await Bun.write(
    join(PI_DIR, "a.jsonl"),
    piSession(
      folder,
      message("m1", 90, `First prompt ${marker}`),
      message("m2", 30, "Second prompt"),
    ),
  );
  await Bun.write(
    join(PI_DIR, "b.jsonl"),
    piSession(join(folder, "sub"), message("m3", 60, "In a subfolder")),
  );
  // Two fake agents continue the sessions, which the search reads. The
  // watch shows the first one by the time it shows the second.
  await session.workspace("searcher", "searcher", folder);
  const transcript = { agent: "pi", configDir: join(session.dir, "pi-config") };
  await session.agent("searcher-sub", "searcher", {
    folder: join(folder, "sub"),
    continue: join(PI_DIR, "b.jsonl"),
    transcript,
  });
  const searcher = await session.agent("searcher", "searcher", {
    folder,
    continue: join(PI_DIR, "a.jsonl"),
    transcript,
  });
  // Until the harness runs, the record names the session as the start had it.
  await waitFor(async () => {
    const res = await fetch(new URL("api/agents", base));
    const view = (await res.json()) as AgentsJson;
    return view.groups.some((g) =>
      g.agents.some((a) => a.agentId === searcher && a.session?.agent === "pi"),
    );
  }, "the agent");

  await load(
    new URL(`agents/local/${encodeURIComponent(searcher)}`, base).href,
  );
  const box = "#dock textarea";
  await waitFor(() => isFocused(box), "the focus in the box");
  await type("draft");
  const entries = () =>
    js<string[][]>(
      `[...document.querySelectorAll("#palette-list .label")].map((l) => [l.firstChild.textContent, l.querySelector("small")?.textContent])`,
    );
  const active = () =>
    js<string | null>(
      `document.querySelector('#palette-list li[aria-selected="true"] .label')?.firstChild.textContent ?? null`,
    );
  const placeholder = () =>
    js<string>(`document.getElementById("palette-input").placeholder`);
  // The search greps the machine's own history files too, such as Pi's
  // sessions: on storm on 2026-11-19, 3.5 s without load.
  const listed = (expression: string) =>
    waitFor(() => js<boolean>(expression), expression, 30_000);
  await press("M-r");
  await listed(`document.getElementById("palette").open`);
  expect(await placeholder()).toBe(`Prompts sent in ${folder}`);
  // Newest first. A prompt from below the folder names its folder.
  expect(await entries()).toEqual([
    ["Second prompt", "30 min ago · pi"],
    ["In a subfolder", `1 h ago · pi · ${join(folder, "sub")}`],
    [`First prompt ${marker}`, "2 h ago · pi"],
  ]);
  expect(await active()).toBe("Second prompt");
  await press("M->");
  expect(await active()).toBe(`First prompt ${marker}`);
  await press("M-<");
  expect(await active()).toBe("Second prompt");

  // The typed words stay when TAB switches to all folders.
  await type(marker);
  expect(await entries()).toEqual([[`First prompt ${marker}`, "2 h ago · pi"]]);
  await press("TAB");
  await listed(
    `document.getElementById("palette-input").placeholder === "Prompts sent in all folders"`,
  );
  expect(
    await js<string>(`document.getElementById("palette-input").value`),
  ).toBe(marker);
  expect(await entries()).toEqual([
    [`First prompt ${marker}`, `2 h ago · pi · ${folder}`],
  ]);
  await press("TAB");
  await listed(
    `document.getElementById("palette-input").placeholder === ${JSON.stringify(`Prompts sent in ${folder}`)}`,
  );

  // The picked prompt takes the place of the draft, and undo brings it back.
  await press("RET");
  expect(await isOpen("palette")).toBe(false);
  expect(await isFocused(box)).toBe(true);
  const prompt = () => js<string>(`document.querySelector("${box}").value`);
  expect(await prompt()).toBe(`First prompt ${marker}`);
  await js(`document.execCommand("undo")`);
  expect(await prompt()).toBe("draft");

  // M-↑ steps back through the conversation's prompts, not those of the
  // folder that M-r lists, M-↓ forward, and past the newest the draft comes
  // back. Without a walk, M-↓ starts none.
  await press("M-<down>");
  expect(await prompt()).toBe("draft");
  await press("M-<up>");
  expect(await prompt()).toBe("Second prompt");
  await press("M-<up>");
  expect(await prompt()).toBe(`First prompt ${marker}`);
  await press("M-<up>");
  expect(await prompt()).toBe(`First prompt ${marker}`);
  await press("M-<down>");
  expect(await prompt()).toBe("Second prompt");
  await press("M-<down>");
  expect(await prompt()).toBe("draft");
  // The walk ended, so M-↓ starts none.
  await press("M-<down>");
  expect(await prompt()).toBe("draft");
});

test("/resume and R list the conversations to resume, and a pick sends /resume with the session", async () => {
  await session.workspace("resumer", "resumer", "/tmp");
  const resumer = await session.agent("resumer", "resumer", { folder: "/tmp" });
  const agent = async () => {
    const res = await fetch(new URL("api/agents", base));
    const view = (await res.json()) as AgentsJson;
    return view.groups
      .flatMap((g) => g.agents)
      .find((a) => a.agentId === resumer);
  };
  await waitFor(async () => (await agent())?.state === "idle", "an idle agent");
  await load(new URL(`agents/local/${encodeURIComponent(resumer)}`, base).href);
  const entries = () =>
    js<string[]>(
      `[...document.querySelectorAll("#palette-list li")].map((li) => li.textContent)`,
    );
  const box = () =>
    js<string>(`document.querySelector("#dock textarea").value`);
  // /resume alone opens the list in place of the program's own picker.
  await waitFor(() => isFocused("#dock textarea"), "the focus in the box");
  await type("/resume");
  await press("RET");
  await until(`document.getElementById("palette").open`);
  expect(await entries()).toEqual([
    "Fix the login page · 2 h agoPlease fix the login page · 0a8c41da",
    "Write the tests · 5 min ago2871addb",
  ]);
  expect(await box()).toBe("");
  // ESC gives the focus back to the box, and a second one leaves it.
  await press("ESC");
  await leavePromptBox();
  // So does R, and typed words find a session by its ID or its first prompt.
  await press("R");
  await until(`document.getElementById("palette").open`);
  await type("2871 tests");
  expect(await entries()).toEqual(["Write the tests · 5 min ago2871addb"]);
  await press("RET");
  // The runner switches the agent to the conversation.
  await until(
    `document.getElementById("echo").textContent === 'Resumed "Write the tests"'`,
  );
  await waitFor(
    async () =>
      (await agent())?.session?.value ===
      "2871addb-7e5a-406f-ba66-466cdae8c770",
    "the agent on the conversation",
  );
  // The agent got no /resume as a prompt.
  expect(await session.log(resumer)).not.toContain("got: /resume");
}, 40_000);

test("an agent without a transcript has no Subagents button, and s says why", async () => {
  await session.workspace("plain", "plain", "/tmp");
  const plain = await session.agent("plain", "plain", { folder: "/tmp" });
  await waitFor(async () => {
    const res = await fetch(new URL("api/agents", base));
    const view = (await res.json()) as AgentsJson;
    return view.groups.some((g) => g.agents.some((a) => a.agentId === plain));
  }, "the omp agent");
  await load(new URL(`agents/local/${encodeURIComponent(plain)}`, base).href);
  await until(
    `document.getElementById("top").textContent.startsWith("No transcript")`,
  );
  expect(
    await js<boolean>(`document.getElementById("subagents-button").hidden`),
  ).toBe(true);
  await leavePromptBox();
  await press("s");
  expect(await text("#echo")).toBe(
    "Without a transcript, the page lists no subagents",
  );
  expect(await listOpen()).toBe(false);
});

test("a call that starts a subagent loads the list again, and the call links to its subagent", async () => {
  await until(
    `document.getElementById("subagents-button").textContent === "1 subagent ▾"`,
  );
  await writeSubagent("a2", {
    agentType: "general-purpose",
    description: "Write the tests",
    toolUseId: "t9",
    finished: true,
  });
  appendFileSync(transcript, call("t9", "Agent"));
  await until(
    `document.getElementById("subagents-button").textContent === "2 subagents ▾"`,
  );
  await until(
    `document.querySelector(".open-subagent")?.pathname === ${JSON.stringify(`${new URL(page).pathname}/subagents/a2`)}`,
  );
});

/**
 * Starts an agent on a conversation of `turns` turns, each with a tool
 * output of 12 kB, so about 4 MB in pages of about 1 MB each (read.ts),
 * whose prompt i says `prompt(i)`, and opens its page.
 */
async function openLong(
  name: string,
  prompt: (i: number) => string,
): Promise<string> {
  const turns = 300;
  const output = "x".repeat(12_000);
  const id = crypto.randomUUID();
  await Bun.write(
    join(TRANSCRIPT_DIR, `${id}.jsonl`),
    Array.from(
      { length: turns },
      (_, i) =>
        user(prompt(i)) + call(`c${i}`, "Bash", output) + reply(`Reply ${i}.`),
    ).join(""),
  );
  const long = await session.agent(name, workspace, {
    folder: "/tmp",
    continue: id,
    transcript: { agent: "claude", configDir: CLAUDE_DIR },
  });
  await waitFor(async () => {
    const res = await fetch(new URL("api/agents", base));
    const view = (await res.json()) as AgentsJson;
    return view.groups.some((g) =>
      g.agents.some((a) => a.agentId === long && a.session?.agent === "claude"),
    );
  }, "the long conversation's session");
  await load(new URL(`agents/local/${encodeURIComponent(long)}`, base).href);
  await until(`!!document.querySelector("#entries > .gap")`);
  return long;
}

test("Load all loads the whole conversation a page at a time, the mode line shows how much came, and its Cancel stops the load and keeps what came", async () => {
  const turns = 300;
  const long = await openLong("long", (i) => `Prompt ${i}.`);
  const marker = `document.querySelector("#entries > .gap")`;
  const loadAll = `[...${marker}.querySelectorAll("button")].find((b) => b.textContent === "Load all")`;
  await until(`!!${marker} && !!${loadAll}`);
  const prompts = () => count("#entries > .prompt");
  const first = await prompts();
  const shows = () =>
    js<boolean>(`!document.getElementById("load-all").hidden`);

  // Slow pages, so that the Cancel comes while they load.
  await cdp("Network.enable");
  await cdp("Network.emulateNetworkConditions", {
    offline: false,
    latency: 800,
    downloadThroughput: -1,
    uploadThroughput: -1,
  });
  try {
    await js(`${loadAll}.click()`);
    await waitFor(async () => (await prompts()) > first, "the first page");
    expect(await shows()).toBe(true);
    expect(await text("#load-all-size")).toMatch(/^[\d.]+ MB of [\d.]+ MB$/);
    await js(`document.getElementById("load-all-cancel").click()`);
    expect(await shows()).toBe(false);
    // The page that loaded at the Cancel still comes, and no other.
    await until(`!${marker}.textContent.includes("Loading")`);
    await Bun.sleep(1_000);
    const kept = await prompts();
    expect(kept).toBeGreaterThan(first);
    expect(kept).toBeLessThan(turns);
    expect(await count("#entries > .gap")).toBe(1);
  } finally {
    await cdp("Network.emulateNetworkConditions", {
      offline: false,
      latency: 0,
      downloadThroughput: -1,
      uploadThroughput: -1,
    });
    await cdp("Network.disable");
  }

  // The command loads the rest, and says when nothing is left.
  await press("M-x");
  await type("conversation-load-all");
  await press("RET");
  await until(
    `document.getElementById("top").textContent === "The start of the conversation."`,
  );
  await waitFor(async () => !(await shows()), "the end of the load");
  expect(await prompts()).toBe(turns);
  expect(await count("#entries > .gap")).toBe(0);
  await press("M-x");
  await type("conversation-load-all");
  await press("RET");
  await waitFor(
    async () =>
      (await text("#echo")) === "The page holds the whole conversation",
    "the echo",
  );

  // The other checks expect the one agent.
  await session.ama(["agent", "close", long]);
});

test("C-r after a search failed in the loaded part offers the whole conversation, and the next C-r loads the older parts until the first match", async () => {
  // The newest page starts after prompt 200, and the oldest ends before 100.
  const long = await openLong("needles", (i) =>
    [3, 150, 290].includes(i)
      ? `Prompt ${i} about the needle.`
      : `Prompt ${i}.`,
  );
  await leavePromptBox();
  const entries = () => text("#entries");
  /** The text of the block that holds the search's match. */
  const matched = () =>
    js<string>(
      `document.getSelection().anchorNode?.parentElement?.closest("[data-key]")?.textContent ?? ""`,
    );
  await press("C-r");
  await type("needle");
  expect(await text("#echo")).toBe("I-search backward: needle");
  expect(await matched()).toContain("Prompt 290 about");
  expect(await entries()).not.toContain("Prompt 150 about");

  await press("C-r");
  expect(await text("#echo")).toStartWith("Failing I-search backward: needle");
  expect(await text("#echo")).toContain(
    "[No match in the loaded part. C-r searches the whole conversation]",
  );
  await press("C-r");
  await waitFor(
    async () => (await text("#echo")) === "I-search backward: needle",
    "the match in an older part",
  );
  expect(await matched()).toContain("Prompt 150 about");
  // The load stopped at the first match.
  expect(await entries()).not.toContain("Prompt 3 about");
  expect(await count("#entries > .gap")).toBeGreaterThan(0);
  // Backspace goes back to the match in the newest page.
  await press("Backspace");
  expect(await matched()).toContain("Prompt 290 about");
  await press("RET");

  // After M-<, a gap parts the start from the rest. C-s does not pass it
  // to the match after it, but loads it first.
  await press("M-<");
  await until(
    `document.getElementById("top").textContent === "The start of the conversation."`,
  );
  await press("C-s");
  await type("needle");
  expect(await matched()).toContain("Prompt 3 about");
  await press("C-s");
  expect(await text("#echo")).toContain(
    "[No match in the loaded part. C-s searches the whole conversation]",
  );
  await press("C-s");
  await waitFor(
    async () => (await text("#echo")) === "I-search: needle",
    "the match after the gap",
  );
  expect(await matched()).toContain("Prompt 150 about");
  expect(await count("#entries > .gap")).toBe(0);
  await press("RET");

  // The other checks expect the one agent.
  await session.ama(["agent", "close", long]);
});

test("↓, ↑, C-n, and C-p move the focus over the list of subagents, and the page stays", async () => {
  await load(page);
  await leavePromptBox();
  await press("s");
  await until(`document.activeElement.matches("#subagents .subagent")`);
  const scrollY = await js<number>(`${SCROLLER}.scrollTop`);
  const focusedSubagent = () =>
    js<string>(`document.activeElement.pathname.split("/").at(-1)`);
  expect(await focusedSubagent()).toBe("a1");
  expect(await prevented("<down>")).toBe(true);
  expect(await focusedSubagent()).toBe("a2");
  // The last row keeps the focus.
  await press("<down>");
  expect(await focusedSubagent()).toBe("a2");
  await press("<up>");
  expect(await focusedSubagent()).toBe("a1");
  await press("C-n");
  expect(await focusedSubagent()).toBe("a2");
  await press("C-p");
  expect(await focusedSubagent()).toBe("a1");
  expect(await js<number>(`${SCROLLER}.scrollTop`)).toBe(scrollY);
  expect(await listOpen()).toBe(true);
  await press("ESC");
});

test("loading a clipped call in full keeps the divider of its cache miss", async () => {
  // A subagent without a meta file: its page opens, and no list names it.
  const sidechain = { isSidechain: true, agentId: "miss" };
  const file = join(SUBAGENTS, "agent-miss.jsonl");
  const assistant = (minute: number, id: string, content: unknown[]) =>
    line({
      ...sidechain,
      timestamp: new Date(Date.UTC(2026, 11, 5, 19, minute)).toISOString(),
      type: "assistant",
      message: {
        id,
        role: "assistant",
        model: "claude-opus-5-5",
        content,
        stop_reason: "end_turn",
        // Each call writes its prompt again: the second, after a pause, misses.
        usage: {
          input_tokens: 10,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 50_000 + minute,
          output_tokens: 5,
          cache_creation: { ephemeral_5m_input_tokens: 50_000 + minute },
        },
      },
    });
  const command = `echo ${"x".repeat(5000)}`;
  await Bun.write(
    file,
    user("The task of miss.", sidechain) +
      assistant(0, "m1", [{ type: "text", text: "First." }]) +
      assistant(48, "m2", [
        { type: "tool_use", id: "long", name: "Bash", input: { command } },
      ]),
  );
  try {
    await load(new URL(`${new URL(page).pathname}/subagents/miss`, base).href);
    const misses = () =>
      js<number>(`document.querySelectorAll("#entries .cache-miss").length`);
    await waitFor(async () => (await misses()) === 1, "the divider");
    // The call is the last block. w w loads its line in full first.
    const keys = await blocks();
    await selectBlock(keys.length - 1);
    await press("w w");
    await untilClipboard(`Bash: ${command}`);
    expect(await misses()).toBe(1);
  } finally {
    rmSync(file, { force: true });
  }
});

// ---------------------------------------------------------------------------
// Closing. Runs last: y closes the stand-in, which the other checks use.

test("a late fork or close plan and an open Fork or Close dialog stay with the buffer that asked", async () => {
  // The fork's answer and the close plan wait until the check lets them go.
  await js(`(() => {
    window.realFetch = window.fetch;
    window.fetch = (url, init) => {
      const action = String(url).split("/").at(-1);
      if (action === "fork")
        return new Promise((done) => {
          window.answer = () => done(Response.json({ conversation: "/agents/local/forked" }));
        });
      if (action === "close" && !init?.method)
        return new Promise((done) => {
          window.answer = () => window.realFetch(url, init).then(done);
        });
      return window.realFetch(url, init);
    };
  })()`);
  const away = async () => {
    await js(`document.getElementById("back").click()`);
    await until(`location.pathname === "/"`);
  };
  const toPage = async () => {
    await js("history.back()");
    await until(
      `location.href === ${JSON.stringify(page)} && !!document.getElementById("fork-dialog")`,
    );
    // The conversation's mount puts the focus in its prompt box.
    await until(`document.activeElement?.matches("#dock textarea")`);
    await press("ESC");
  };

  await press("F");
  await until(`document.getElementById("fork-dialog").open`);
  await press("RET");
  await until(`typeof window.answer === "function"`);
  await away();
  await js("window.answer(); delete window.answer");
  await Bun.sleep(500);
  expect(await js<string>("location.pathname")).toBe("/");

  await toPage();
  await press("k");
  await until(`typeof window.answer === "function"`);
  await away();
  await js("window.answer(); delete window.answer");
  await Bun.sleep(500);
  expect(await isOpen("close-dialog")).toBe(false);

  // Forward and Back end the buffer under an open dialog.
  await toPage();
  await press("F");
  await until(`document.getElementById("fork-dialog").open`);
  await js("history.forward()");
  await until(`location.pathname === "/"`);
  expect(await isOpen("fork-dialog")).toBe(false);
  await toPage();
  await press("k");
  await until(`typeof window.answer === "function"`);
  await js("window.answer(); delete window.answer");
  await until(`document.getElementById("close-dialog").open`);
  await js("history.forward()");
  await until(`location.pathname === "/"`);
  expect(await isOpen("close-dialog")).toBe(false);
});

test("a late list and an open palette stay with the buffer that asked", async () => {
  // The conversations that R lists wait until the check lets them go.
  await js(`(() => {
    window.realFetch = window.fetch;
    window.fetch = (url, init) =>
      String(url).endsWith("/sessions")
        ? new Promise((done) => {
            window.answer = () => done(Response.json({
              program: "claude",
              sessions: [{ id: "s1", title: "Old", prompt: null, updatedAt: Date.now(), running: false }],
            }));
          })
        : window.realFetch(url, init);
  })()`);
  await press("R");
  await until(`typeof window.answer === "function"`);
  await js(`document.getElementById("back").click()`);
  await until(`location.pathname === "/"`);
  await js("window.answer(); delete window.answer");
  await Bun.sleep(500);
  expect(await isOpen("palette")).toBe(false);

  // An open M-x closes when Back ends its buffer.
  await js("history.back()");
  await until(
    `location.href === ${JSON.stringify(page)} && !!document.querySelector("#dock textarea")`,
  );
  await until(`document.activeElement?.matches("#dock textarea")`);
  await press("ESC");
  await press("M-x");
  await until(`document.getElementById("palette").open`);
  await js("history.forward()");
  await until(`location.pathname === "/"`);
  expect(await isOpen("palette")).toBe(false);
});

test("the prompt box's late answer writes nothing into the echo area of the next buffer", async () => {
  // The prompts that M-r lists wait until the check lets them go.
  await js(`(() => {
    window.realFetch = window.fetch;
    window.fetch = (url, init) =>
      String(url).endsWith("/prompts")
        ? new Promise((done) => {
            window.answer = () => done(Response.json({ folder: "/tmp", prompts: [] }));
          })
        : window.realFetch(url, init);
  })()`);
  await js(`document.querySelector("#dock textarea").focus()`);
  await press("M-r");
  await until(`typeof window.answer === "function"`);
  await js(`document.getElementById("back").click()`);
  await until(`location.pathname === "/"`);
  await js(`document.getElementById("echo").textContent = "The overview's"`);
  await js("window.answer(); delete window.answer");
  await Bun.sleep(300);
  expect(await text("#echo")).toBe("The overview's");
});

test("a buffer's sticky echo goes with the buffer, and another text stays", async () => {
  // The prompts that M-r lists never come.
  await js(`(() => {
    window.realFetch = window.fetch;
    window.fetch = (url, init) =>
      String(url).endsWith("/prompts")
        ? new Promise(() => {})
        : window.realFetch(url, init);
  })()`);
  await js(`document.querySelector("#dock textarea").focus()`);
  await press("M-r");
  await until(
    `document.getElementById("echo").textContent === "Reading the prompts…"`,
  );
  await js(`document.getElementById("back").click()`);
  await until(`location.pathname === "/"`);
  expect(await text("#echo")).toBe("");

  // A text that replaced the sticky one is no longer the buffer's.
  await js("history.back()");
  await until(
    `location.href === ${JSON.stringify(page)} && document.getElementById("dock")?.hidden === false`,
  );
  await js(`document.querySelector("#dock textarea").focus()`);
  await press("M-r");
  await until(
    `document.getElementById("echo").textContent === "Reading the prompts…"`,
  );
  await press("ESC");
  await press("w i");
  await until(
    `document.getElementById("echo").textContent.startsWith("Copied")`,
  );
  await js(`document.getElementById("back").click()`);
  await until(`location.pathname === "/"`);
  expect(await text("#echo")).toStartWith("Copied");
});

test("open-skill lists the agent's skills, a skill without a file grayed, and s-R opens the same list again without asking anew", async () => {
  await js(`(() => {
    window.skillAsks = 0;
    window.realFetch = window.fetch;
    window.fetch = (url, init) => {
      if (!String(url).endsWith("/skills")) return window.realFetch(url, init);
      window.skillAsks++;
      return Promise.resolve(Response.json([
        { name: "/compact", description: "Compact", machine: "local", path: null, builtin: true },
        { name: "/handoff", description: "Hand off", machine: "local", path: "/skills/handoff/SKILL.md" },
      ]));
    };
  })()`);
  const shown = () =>
    js<{ label: string; muted: boolean }[]>(
      `[...document.querySelectorAll("#palette-list li[role=option]")].map((li) => ({ label: li.querySelector(".label").firstChild.textContent, muted: li.classList.contains("muted") }))`,
    );
  await press("M-x");
  await type("nav-open-skill");
  await press("RET");
  await until(
    `document.getElementById("palette-input").placeholder === "Open a skill's or command's file"`,
  );
  // Those with a file first.
  expect(await shown()).toEqual([
    { label: "/handoff", muted: false },
    { label: "/compact", muted: true },
  ]);
  await type("hand");
  await press("C-g");
  await until(`!document.getElementById("palette").open`);
  await press("s-R");
  await until(
    `document.getElementById("palette-input").placeholder === "Open a skill's or command's file"`,
  );
  expect(
    await js<string>(`document.getElementById("palette-input").value`),
  ).toBe("hand");
  expect(await js<number>("window.skillAsks")).toBe(1);
  await press("C-g");
  await js("window.fetch = window.realFetch");
});

test("resume-list forgets the lists of a buffer that went, and keeps M-x", async () => {
  await js(`(() => {
    window.realFetch = window.fetch;
    window.fetch = (url, init) =>
      String(url).endsWith("/prompts")
        ? Promise.resolve(Response.json({ folder: "/tmp", prompts: [] }))
        : window.realFetch(url, init);
  })()`);
  await press("M-x");
  await until(`document.getElementById("palette").open`);
  await press("C-g");
  await js(`document.querySelector("#dock textarea").focus()`);
  await press("M-r");
  await until(
    `document.getElementById("palette-input").placeholder === "Prompts sent in /tmp"`,
  );
  await press("C-g");
  await js(`document.getElementById("back").click()`);
  await until(`location.pathname === "/"`);
  await press("C-u s-R");
  await until(
    `document.getElementById("palette-input").placeholder === "Resume a list"`,
  );
  const lists = await js<string[]>(
    `[...document.querySelectorAll("#palette-list .label")].map((l) => l.firstChild.textContent)`,
  );
  expect(lists).toContain("M-x");
  expect(lists).not.toContain("Prompts sent in /tmp");
});

// K only asks: a confirmed cleanup would prompt the stand-in and call Codex.
test("F asks for a tab name, forks the agent into a new tab of its workspace, and opens the new agent's conversation", async () => {
  const agents = async () => {
    const res = await fetch(new URL("api/agents", base));
    const view = (await res.json()) as AgentsJson;
    return view.groups.flatMap((g) => g.agents);
  };
  const before = (await agents()).length;
  await press("F");
  await until(`document.getElementById("fork-dialog").open`);
  expect(await text("#fork-where")).toContain(`"chat"`);
  // The name is selected, so typing replaces it.
  expect(await js<string>(`document.getElementById("fork-tab").value`)).toBe(
    "chat branch",
  );
  expect(await js<string>("document.activeElement.id")).toBe("fork-tab");
  await press("C-g");
  expect(await isOpen("fork-dialog")).toBe(false);
  expect(await agents()).toHaveLength(before);

  await press("F");
  await until(`document.getElementById("fork-dialog").open`);
  await type("branch");
  await press("RET");
  await waitFor(
    () => js<boolean>(`location.href !== ${JSON.stringify(page)}`),
    "the conversation page of the fork",
    30_000,
  );
  const fork = decodeURIComponent(
    (await js<string>("location.pathname")).split("/")[3] ?? "",
  );
  expect(fork).not.toBe(pane);
  // A new agent of the workspace, named as typed.
  const forked = (await agents()).find((a) => a.agentId === fork);
  expect([forked?.workspace, forked?.name]).toEqual([
    `local:${workspace}`,
    "branch",
  ]);

  // The other checks expect the one agent.
  await session.ama(["agent", "close", fork]);
}, 45_000);

test("K and k ask before they close the agent, n cancels, and y closes it and returns to its workspace", async () => {
  // A second agent keeps the workspace open after the close.
  const other = await session.agent("closer", workspace, { folder: "/tmp" });
  await waitFor(async () => {
    const res = await fetch(new URL("api/agents", base));
    const view = (await res.json()) as AgentsJson;
    return view.groups.some((g) => g.agents.some((a) => a.agentId === other));
  }, "the second agent");

  await press("K");
  await until(`document.getElementById("close-dialog").open`);
  expect(await text("#close-title")).toBe("Clean up and close this agent?");
  expect(await text("#close-confirm")).toBe("Clean up and close");
  expect(await text("#close-where")).toContain(`ID ${pane} on `);
  await press("n");
  expect(await isOpen("close-dialog")).toBe(false);
  await press("k");
  await until(`document.getElementById("close-dialog").open`);
  expect(await text("#close-title")).toBe("Close this agent?");
  await press("y");
  // The overview takes the conversation page's place and drops the hash.
  await until(`location.pathname === "/" && location.hash === ""`);
  await until(
    `document.querySelector("#rows .selected")?.dataset.key === "group workspace local ${workspace}"`,
  );
});
