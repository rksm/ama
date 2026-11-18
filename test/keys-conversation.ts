// Keyboard check of an agent's conversation page in headless Chrome. Run it
// with `just keys`.
//
// It starts `herdr --session hd-keys-<pid>-<n> server` with one stand-in
// Claude agent, runs the dashboard against it, and opens the agent's page in
// headless Chrome (test/browser.ts). The dashboard finds a Claude transcript
// by its session ID in ~/.claude/projects/*/, so the check writes a fake one
// into ~/.claude/projects/-tmp-<session>/ and deletes that folder at the end,
// as test/smoke.ts does. A subagent's transcript and meta file sit in that
// folder too, as Claude writes them. For the prompt search, it writes a Pi
// session into ~/.pi/agent/sessions/--hd-<session>--/ and deletes that
// folder at the end too. It stops and deletes only its own session.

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
import { homedir } from "node:os";
import { join } from "node:path";
import type { AgentsJson } from "../src/view/view.ts";
import {
  cdp,
  isOpen,
  js,
  keysOf,
  load,
  press,
  prevented,
  selected,
  startChrome,
  startTestDashboard,
  stopChrome,
  text,
  type,
  until,
  untilClipboard,
} from "./browser.ts";
import { testSession, waitFor } from "./session.ts";

const session = testSession("keys");
const { herdr } = session;
const TRANSCRIPT_DIR = join(
  homedir(),
  ".claude",
  "projects",
  `-tmp-${session.name}`,
);
const sessionId = crypto.randomUUID();
const transcript = join(TRANSCRIPT_DIR, `${sessionId}.jsonl`);
const SUBAGENTS = join(TRANSCRIPT_DIR, sessionId, "subagents");
/** The prompt search's Pi session, in a folder that no real Pi session uses. */
const PI_DIR = join(
  homedir(),
  ".pi",
  "agent",
  "sessions",
  `--hd-${session.name}--`,
);

setDefaultTimeout(15_000);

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
    user(`The task of ${id}.`, sidechain) + reply(`${id} is done.`),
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
// The places of some blocks while the context and the run's calls do not show.
const CALL = 1;
const REPLY = 2;
const RUN = 4;
const LAST = 5;
const isFocused = (selector: string) =>
  js<boolean>(`document.activeElement.matches(${JSON.stringify(selector)})`);
const count = (selector: string) =>
  js<number>(`document.querySelectorAll(${JSON.stringify(selector)}).length`);
/** The height between the bar and the panel. */
const screenHeight = () =>
  js<number>(
    `document.documentElement.clientHeight - document.querySelector("header").offsetHeight - document.getElementById("dock").offsetHeight`,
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
/** The stand-in agent's pane, and its workspace's ID. */
let pane = "";
let workspace = "";

beforeAll(async () => {
  await session.start();
  const created = (
    await herdr("workspace", "create", "--cwd", "/tmp", "--label", "chat")
  ).result;
  pane = created.root_pane.pane_id;
  workspace = created.workspace.workspace_id;
  // Herdr takes a reported session only for an agent it knows, such as claude.
  await session.runStandIn(pane, "claude");
  // The Fork check starts config.yaml's claude line. This one runs the
  // stand-in, which ignores the fork arguments, so no real agent starts.
  await Bun.write(
    join(session.dir, "config.yaml"),
    `agent-commands:\n  claude: exec bash ${join(session.dir, "claude.sh")}\ncompletion:\n  copilot: true\n`,
  );
  dashboard = await startTestDashboard(session);
  base = dashboard.url.href;
  page = new URL(`agents/local/${encodeURIComponent(pane)}`, base).href;
  const agent = async () => {
    const res = await fetch(new URL("api/agents", base));
    const view = (await res.json()) as AgentsJson;
    return view.groups.flatMap((g) => g.agents).find((a) => a.pane === pane);
  };
  await waitFor(async () => (await agent())?.agent === "claude", "the agent");

  mkdirSync(SUBAGENTS, { recursive: true });
  await Bun.write(transcript, TRANSCRIPT);
  // No call in the transcript started it, as for a teammate.
  await writeSubagent("a1", {
    agentType: "Explore",
    description: "Look around",
  });
  await herdr(
    "pane",
    "report-agent-session",
    pane,
    "--source",
    "herdr:claude",
    "--agent",
    "claude",
    "--agent-session-id",
    sessionId,
  );
  await waitFor(
    async () => (await agent())?.session?.value === sessionId,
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
}, 30_000); // `herdr server stop` may wait up to 15 s

// The stand-in runs in the folder of its workspace.
test("the header names the working directory, and a click or w d copies it", async () => {
  const cwd = realpathSync("/tmp");
  const folder = `[...document.querySelectorAll("#state button.tag")].find((t) => t.textContent === ${JSON.stringify(cwd)})`;
  await until(
    `${folder}?.title === ${JSON.stringify(`Copy the working directory\n${cwd}`)}`,
  );
  await js(`navigator.clipboard.writeText("")`);
  await js(`${folder}.click()`);
  await untilClipboard(cwd);
  await js(`navigator.clipboard.writeText("")`);
  await press("w d");
  await untilClipboard(cwd);
});

test("w p copies the pane ID, and w s the session ID", async () => {
  await press("w p");
  await untilClipboard(pane);
  await press("w s");
  await untilClipboard(sessionId);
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

test("the selection starts at the last block, and n, p, C-p, and the arrows move it", async () => {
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

test("S-TAB expands all when all blocks are folded, and else collapses all", async () => {
  const run = (await blocks())[RUN];
  await press("S-TAB");
  expect(await count("#entries details:not([open])")).toBe(0);
  expect(await count('.run-toggle[aria-expanded="false"]')).toBe(0);
  // p goes from the last block to the run's last call. When the run folds,
  // its header takes the selection.
  await press("p");
  await press("S-TAB");
  expect(await count("#entries details[open]")).toBe(0);
  expect(await selected()).toEqual([run]);
});

test("t c shows the context, and the selection stays", async () => {
  const before = await selected();
  await press("t");
  expect(await text("#echo")).toContain("t-");
  await press("c");
  expect(
    await js<boolean>(`document.getElementById("show-context").checked`),
  ).toBe(true);
  expect(await blocks()).toHaveLength(7);
  expect(await selected()).toEqual(before);
  await press("t c");
  expect(await blocks()).toHaveLength(6);
});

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
});

test("with immediate-send off, RET starts a new line, C-RET sends, and the Send button is an outline", async () => {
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
  await press("RET");
  await type("two");
  expect(await prompt()).toBe("one\ntwo");
  // The other keys of send still send.
  await press("C-RET");
  await waitFor(async () => (await prompt()) === "", "the sent prompt");
  // The toggle turns the mode on again, and immediate-send-on keeps it on.
  await run(
    "toggle immediate-send",
    "immediate-send is on: RET sends the prompt",
  );
  await run("immediate-send on", "immediate-send is on: RET sends the prompt");
  expect(await outline()).toBe(false);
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

test("the prompt box keeps its text over a reload and selects it, and a sent prompt leaves none", async () => {
  const box = "#dock textarea";
  await press("RET");
  await type("keep me");
  await reload();
  expect(
    await js<string>(
      `(() => { const t = document.querySelector("${box}"); return t.value.slice(t.selectionStart, t.selectionEnd); })()`,
    ),
  ).toBe("keep me");
  // C-c would copy the selected text, so RET sends.
  await press("RET");
  await waitFor(
    () =>
      js<boolean>(`document.querySelector("#dock .send").ariaLabel === "Sent"`),
    "the check on Send",
  );
  await reload();
  expect(await js<string>(`document.querySelector("${box}").value`)).toBe("");
});

test("C-M-s stages the prompt, C-M-p takes the newest back or swaps it with the box's text, and a send brings the next one with its image", async () => {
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
  // With text in the box, C-M-p swaps it with the newest staged prompt.
  await type("third");
  await press("C-M-p");
  expect(await prompt()).toBe("second");
  expect(await staged()).toBe("2 staged");
  await press("C-M-p");
  expect(await prompt()).toBe("third");
  // The stack outlives a reload, which selects the draft.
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
  await press("C-M-p");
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

test("an @ lists the files and folders in the agent's folder, and a folder goes on with what it holds", async () => {
  // A git repository of the test's own, so git lists the files in its order.
  const folder = join(session.dir, "files");
  mkdirSync(join(folder, "src", "page"), { recursive: true });
  for (const file of ["notes.md", "src/main.ts", "src/page/main.ts"])
    writeFileSync(join(folder, file), "");
  await Bun.$`git -C ${folder} init -q`.quiet();
  const filer = (
    await herdr("workspace", "create", "--cwd", folder, "--label", "filer")
  ).result.root_pane.pane_id;
  await session.runStandIn(filer, "claude");
  await waitFor(async () => {
    const res = await fetch(new URL("api/agents", base));
    const view = (await res.json()) as AgentsJson;
    return view.groups.some((g) => g.agents.some((a) => a.pane === filer));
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

  // A file's own name comes first, and then the one in fewer folders.
  await type("see @main");
  await listed(["@src/main.ts", "@src/page/main.ts"]);
  await press("TAB");
  expect(await prompt()).toBe("see @src/main.ts ");
  expect(await shown()).toBe(false);
  // A folder goes in without a space, and the list shows what it holds.
  await type("@pa");
  await listed(["@src/page/", "@src/page/main.ts"]);
  await press("TAB");
  expect(await prompt()).toBe("see @src/main.ts @src/page/");
  await listed(["@src/page/main.ts"]);
  await press("RET");
  expect(await prompt()).toBe("see @src/main.ts @src/page/main.ts ");
  // The files load again each time the list opens, so a new one shows.
  writeFileSync(join(folder, "src", "new.ts"), "");
  await type("@new");
  await listed(["@src/new.ts"]);
  // An absolute path lists what its folder holds, and each folder that a
  // pick names loads again.
  // The test folder's path holds characters that type cannot press.
  await js(
    `document.execCommand("insertText", false, ${JSON.stringify(` @${folder}`)})`,
  );
  await type("/sr");
  await listed([`@${folder}/src/`]);
  await press("TAB");
  await listed([
    `@${folder}/src/main.ts`,
    `@${folder}/src/new.ts`,
    `@${folder}/src/page/`,
  ]);
  // "@$" lists the variables that name folders, and a pick lists what the
  // variable's folder holds, with the variable kept. type cannot press "$".
  await js(`document.execCommand("insertText", false, " @$HOM")`);
  await waitFor(
    async () => (await names())[0] === "@$HOME/",
    "the variable $HOME",
  );
  await press("TAB");
  expect((await prompt()).endsWith(" @$HOME/")).toBe(true);
  await waitFor(async () => {
    const list = await names();
    return list.length > 0 && list.every((n) => n.startsWith("@$HOME/"));
  }, "what $HOME holds");
  // An "@" after a backtick completes too, and a file closes the backtick.
  await js("document.execCommand('insertText', false, ' `@main')");
  await listed(["@src/main.ts", "@src/page/main.ts"]);
  await press("TAB");
  expect((await prompt()).endsWith(" `@src/main.ts`")).toBe(true);
  expect(await shown()).toBe(false);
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

test("Copilot's suggestion shows at the cursor after a pause, the accept commands and on a touch screen the accept button put it in, and ESC, C-g, and a move of the cursor drop it", async () => {
  // The conversation page takes the completion settings that the overview saved.
  await js(
    `localStorage.setItem("herdr-dashboard-view", JSON.stringify({ completion: { copilot: true, copilotIdleDelay: 50 }, emacsSelection: true }))`,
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
  // C-g drops it too, and opens no editor.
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
  await cdp("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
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
  await type("Turn Copilot");
  await press("RET");
  await waitFor(
    async () =>
      (await text("#echo")) === "Copilot's suggestions are off in this browser",
    "the echo of copilot-mode",
  );
  await js(`document.querySelector("${box}").focus()`);
  await type("q");
  await Bun.sleep(300);
  expect(await text("#dock .copilot")).toBeNull();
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
  await type("insert a snippet");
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
  await type("make a new snippet");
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
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  expect(await prompt()).toBe(
    `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`,
  );
  await clear();
  rmSync(dir, { recursive: true });
});

// A check of the overview's panel, here since this file sets up the agent with a transcript.
test("on the overview, the panel lists the words of the agent's conversation, also after M-n or M-p, and those of the other conversations", async () => {
  // A second agent, without a transcript, whose panel opens first.
  const other = (
    await herdr("workspace", "create", "--cwd", session.dir, "--label", "other")
  ).result.root_pane.pane_id;
  await session.runStandIn(other, "claude");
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
    if ((await text("#panel-title"))?.endsWith(` · ${pane}`)) break;
    await press(step);
  }
  expect(await text("#panel-title")).toEndWith(` · ${pane}`);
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
  const bottom = await js<number>("scrollY");
  await press("PgUp");
  const up = await js<number>("scrollY");
  expect(Math.abs(bottom - up - (await screenHeight()))).toBeLessThanOrEqual(1);
  expect(await isFocused("#dock textarea")).toBe(true);
  expect(await selected()).toEqual([keys[LAST]]);
  await type("abc");
  expect(await js<number>("scrollY")).toBe(up);
  await js(`{
    const box = document.querySelector("#dock textarea");
    box.value = "";
    box.dispatchEvent(new Event("input", { bubbles: true }));
  }`);
  await press("PgDn");
  expect(await js<number>("scrollY")).toBe(bottom);
  expect(await isFocused("#dock textarea")).toBe(true);
});

test("S-<up> and S-<down> scroll the conversation a few lines, smoothly, in the list and in the prompt box, and the focus and the selection stay", async () => {
  const keys = await blocks();
  const bottom = await js<number>("scrollY");
  /** Waits until the page is that far above the bottom. */
  const scrolled = (px: number) =>
    waitFor(
      async () => Math.abs(bottom - (await js<number>("scrollY")) - px) <= 1,
      `the scroll to ${px} px above the bottom`,
    );
  await js(`{
    window.scrolls = 0;
    addEventListener("scroll", () => window.scrolls++);
  }`);
  await press("S-<up>");
  await scrolled(60);
  // Smooth: the page got there in several steps.
  expect(await js<number>("window.scrolls")).toBeGreaterThan(2);
  await press("RET");
  await type("abc");
  // Presses before the scroll ends add up, as those of a held key do.
  await press("S-<up>");
  await press("S-<up>");
  await scrolled(180);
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
  for (let i = 0; i < 3; i++) await press("S-<down>");
  await scrolled(0);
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
  expect(await height()).toBe(Math.floor(await js<number>("innerHeight / 2")));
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
  expect(await js<unknown>("window.posted")).toEqual({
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
  expect(await js<unknown>("window.posted")).toEqual({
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

test("f focuses the agent in Herdr", async () => {
  const other = await herdr(
    "workspace",
    "create",
    "--cwd",
    "/tmp",
    "--label",
    "other",
  );
  await herdr("workspace", "focus", other.result.workspace.workspace_id);
  const focusedPane = async () =>
    (await herdr("api", "snapshot")).result.snapshot.focused_pane_id;
  expect(await focusedPane()).not.toBe(pane);
  await press("f");
  await waitFor(async () => (await focusedPane()) === pane, "the focus");
});

test("C-v, PgDn, and M-v scroll one screen, and a reply taller than the screen keeps the selection", async () => {
  const keys = await blocks();
  // At the end of the page, the selection stays.
  await press("C-v");
  expect(await selected()).toEqual([keys[LAST]]);

  await selectBlock(REPLY);
  // The reply's top just below the bar.
  await js(`document.querySelector("#entries > .selected").scrollIntoView()`);
  const before = await js<number>("scrollY");
  await press("C-v");
  const moved = (await js<number>("scrollY")) - before;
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

test("C-l scrolls the selected block to the center, the top, and the bottom between the bar and the panel, and after a move to the center again", async () => {
  // The long reply before the prompt, and the one that the check above
  // added at the end, give the prompt room to reach each place.
  await selectBlock(3);
  /** Where the selected block is between the bar and the panel, or else its top edge. */
  const place = () =>
    js<string>(`(() => {
      const { top, bottom } = document.querySelector("#entries > .selected").getBoundingClientRect();
      const barBottom = document.querySelector("header").getBoundingClientRect().bottom;
      const dockTop = document.getElementById("dock").getBoundingClientRect().top;
      const near = (a, b) => Math.abs(a - b) <= 1;
      if (near((top + bottom) / 2, (barBottom + dockTop) / 2)) return "center";
      if (near(top, barBottom)) return "top";
      if (near(bottom, dockTop)) return "bottom";
      return \`top at \${top}\`;
    })()`);
  for (const want of ["center", "top", "bottom", "center"]) {
    await press("C-l");
    expect(await place()).toBe(want);
  }
  await press("n");
  await press("C-l");
  expect(await place()).toBe("center");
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

test("C-g opens the selected block's text read-only with block-viewer, and still closes the help", async () => {
  // An earlier check added entries after the reply.
  await selectBlock(LAST);
  await press("C-g");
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
    field.value = "line\\n".repeat(10);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  })()`);
  // Taller than OverType's default of 100 px. The headless window is short.
  await until(`${editor}.clientHeight > 150`);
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
  // C-g opens the block's text in $EDITOR, and its answer comes back into
  // the block editor. A stand-in answers for the editor.
  await js(`(() => {
    const field = ${editor};
    field.value = "a draft";
    field.dispatchEvent(new Event("input", { bubbles: true }));
    window.realFetch = window.fetch;
    window.fetch = (url, init) => {
      if (url !== "https://rp2.alfred511.top/huggingface/api/edit") return window.realFetch(url, init);
      const { text } = JSON.parse(init.body);
      return Promise.resolve(Response.json({ text: text.replace("draft", "edited") }));
    };
  })()`);
  try {
    await press("C-g");
    await until(`${editor}.value === "a edited"`);
  } finally {
    await js(`window.fetch = window.realFetch`);
  }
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
  // A Claude agent's dialog offers to restore the files, and keeps them.
  expect(
    await js<boolean>(`document.getElementById("rewind-files").hidden`),
  ).toBe(false);
  expect(
    await js<boolean>(`document.querySelector("input[value=keep]").checked`),
  ).toBe(true);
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
  // The stand-in shows no rewind menu, so the server's rewind fails, and
  // the page shows its error. Nothing folds, and the box stays empty.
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
  // the text of the program's box go into the prompt box, and the page folds
  // the entries from the prompt on until the transcript records the rewind.
  await js(`(() => {
    const real = window.fetch;
    window.fetch = (url, init) =>
      String(url).endsWith("/rewind")
        ? Promise.resolve(Response.json({ text: "Second prompt.", box: "typed in Herdr", files: false }))
        : real(url, init);
  })()`);
  // y confirms, as in the overview's Close dialog.
  await press("r");
  await until(`document.getElementById("${DIALOG}").open`);
  await press("y");
  await until(
    `document.querySelector("#dock textarea").value === "Second prompt.\\n\\ntyped in Herdr"`,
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
  // the box's text, and both go into the prompt box too.
  await js(`window.fetch = (url, init) =>
    Promise.resolve(Response.json(
      { error: "the rewind happened, but the box did not empty", text: "First prompt.", box: "more" },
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
      Promise.resolve(Response.json({ text: "[Image #1] Look at this.", box: null, files: false }))`);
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
      await cdp<{ targetInfos: { type: string }[] }>("Target.getTargets")
    ).targetInfos.filter((t) => t.type === "page").length;
  const before = await tabs();
  const click = { x, y, button: "left", clickCount: 1 };
  await cdp("Input.dispatchMouseEvent", { ...click, type: "mousePressed" });
  await cdp("Input.dispatchMouseEvent", { ...click, type: "mouseReleased" });
  await waitFor(async () => (await tabs()) > before, "the link's tab");
  expect(await js<string>("document.activeElement.tagName")).toBe("BODY");
  await press("RET");
  expect(await isFocused("#dock textarea")).toBe(true);
  // The next checks start in the list.
  await press("ESC");
});

test("a code block's button shows on hover and copies the code", async () => {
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
  expect(await text("#subagents-button")).toBe("Subagents (1)");
  expect(
    await js<string>(
      `document.querySelector('#subagents [aria-current="page"]').pathname`,
    ),
  ).toBe(subagentPath());

  await press("t t");
  expect(await text("#echo")).toBe("A subagent has no terminal");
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
  // Only the list and the subagent's newest page: no live stream, no pane
  // read, and no action.
  const api = `/api${new URL(page).pathname}/subagents`;
  const requested = await js<string[]>("window.requested");
  expect([...new Set(requested)].sort()).toEqual([
    `GET ${api}`,
    `GET ${api}/a1/conversation`,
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
  await press("ESC");
  await until(`!document.getElementById("subagents").matches(":popover-open")`);
  await press("s");
  await until(`document.activeElement.matches("#subagents .subagent")`);
  await press("RET");
  await until(`location.pathname === ${JSON.stringify(subagentPath())}`);
});

// Herdr takes reported states from an omp stand-in. It watches a Claude
// stand-in itself, so this check starts an agent of its own.
test("the page marks an unread agent read when it opens, on a key, and when a turn ends while it has the focus", async () => {
  const created = await herdr(
    "workspace",
    "create",
    "--cwd",
    "/tmp",
    "--label",
    "unread",
  );
  const omp = created.result.root_pane.pane_id;
  const other = await herdr(
    "workspace",
    "create",
    "--cwd",
    "/tmp",
    "--label",
    "elsewhere",
  );
  const elsewhere = other.result.workspace.workspace_id;
  await session.runStandIn(omp, "omp");
  const herdrStatus = async () => {
    const res = await fetch(new URL("api/agents", base));
    const view = (await res.json()) as AgentsJson;
    return view.groups.flatMap((g) => g.agents).find((a) => a.pane === omp)
      ?.herdrStatus;
  };
  await waitFor(async () => (await herdrStatus()) !== undefined, "omp");
  const focusedPane = async () =>
    (await herdr("api", "snapshot")).result.snapshot.focused_pane_id;
  // A turn that ends while Herdr shows another workspace stays unread.
  const endTurn = async () => {
    await herdr("workspace", "focus", elsewhere);
    await session.reportAgent(omp, "omp", "working");
    await session.reportAgent(omp, "omp", "idle");
  };

  const ompPage = new URL(`agents/local/${encodeURIComponent(omp)}`, base).href;

  // Without the window's focus, as when Firefox focuses a new page late, the
  // page still marks the agent read when it opens, and a turn that ends waits
  // for a key on the page. A headless page keeps the focus, so the check
  // takes it away in a script that runs before the page's own. Chrome runs
  // such a script only while the Page domain is on.
  await cdp("Page.enable");
  const { identifier } = await cdp<{ identifier: string }>(
    "Page.addScriptToEvaluateOnNewDocument",
    { source: "Document.prototype.hasFocus = () => false;" },
  );
  try {
    await cdp("Page.navigate", { url: new URL("/not-a-page", base).href });
    await endTurn();
    await waitFor(async () => (await herdrStatus()) === "done", "unread");
    await load(ompPage);
    await waitFor(async () => (await herdrStatus()) === "idle", "read on open");
    expect(await js<boolean>("document.hasFocus()")).toBe(false);
    expect(await focusedPane()).toBe(omp);

    await endTurn();
    await waitFor(async () => (await herdrStatus()) === "done", "unread");
    await Bun.sleep(1000);
    expect(await herdrStatus()).toBe("done");
    expect(await focusedPane()).not.toBe(omp);
    await press("n");
    await waitFor(
      async () => (await herdrStatus()) === "idle",
      "read on a key",
    );
  } finally {
    await cdp("Page.removeScriptToEvaluateOnNewDocument", { identifier });
    await cdp("Page.disable");
  }

  // With the focus, a turn that ends is read at once.
  await load(ompPage);
  await endTurn();
  await waitFor(async () => (await focusedPane()) === omp, "the focus");
  await waitFor(async () => (await herdrStatus()) === "idle", "read again");
});

test("m picks a model and then its effort in the palette, and the agent gets its commands", async () => {
  const switcher = (
    await herdr("workspace", "create", "--cwd", "/tmp", "--label", "switcher")
  ).result.root_pane.pane_id;
  await session.runStandIn(switcher, "claude");
  const herdrStatus = async () => {
    const res = await fetch(new URL("api/agents", base));
    const view = (await res.json()) as AgentsJson;
    return view.groups.flatMap((g) => g.agents).find((a) => a.pane === switcher)
      ?.herdrStatus;
  };
  await waitFor(async () => (await herdrStatus()) !== undefined, "claude");
  // A model switch waits for an idle agent. Herdr reads a Claude stand-in's
  // screen: a dialog's footer, and then a rule line, leave it idle.
  await herdr(
    "pane",
    "send-text",
    switcher,
    "Enter to confirm · Esc to cancel\n",
  );
  await herdr("pane", "send-text", switcher, "────────\n");
  await waitFor(async () => (await herdrStatus()) === "idle", "an idle agent");

  await load(
    new URL(`agents/local/${encodeURIComponent(switcher)}`, base).href,
  );
  await leavePromptBox();
  const entries = () =>
    js<string[]>(
      `[...document.querySelectorAll("#palette-list li")].map((li) => li.textContent)`,
    );
  const active = () =>
    js<string | null>(
      `document.querySelector('#palette-list li[aria-selected="true"]')?.textContent ?? null`,
    );
  // The stand-in's transcript names no model, so the list starts at its top.
  await press("m");
  await until(`document.getElementById("palette").open`);
  expect(await entries()).toEqual([
    "opus (claude-opus-5-5)",
    "haiku (claude-haiku-5-5)",
  ]);
  expect(await active()).toBe("opus (claude-opus-5-5)");
  // The efforts start on the model's default.
  await press("RET");
  await until(
    `document.querySelector("#palette-list li")?.textContent === "low"`,
  );
  expect(await entries()).toEqual(["low", "high · default"]);
  expect(await active()).toBe("high · default");
  await press("RET");
  await until(
    `document.getElementById("echo").textContent === "Sent /model opus and /effort high"`,
  );
  // The stand-in echoes each line it gets.
  await waitFor(async () => {
    const res = await fetch(
      new URL(
        `api/agents/local/${encodeURIComponent(switcher)}/screen?source=recent`,
        base,
      ),
    );
    const { text } = (await res.json()) as { text: string };
    return /got: \/model opus[\s\S]*got: \/effort high/.test(text);
  }, "the commands");
});

test("l labels the agent in the palette, and the header shows its labels", async () => {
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
  await until(
    `document.querySelector("#state .label-chip")?.textContent === "review"`,
  );
  // RET turns the label off again, and the picker stays open.
  await press("RET");
  expect(await entries()).toEqual(["review"]);
  await until(`!document.querySelector("#state .label-chip")`);
  await press("ESC");
  expect(await isOpen("palette")).toBe(false);

  // The header shows a label of the agent's workspace too, and the picker
  // says where it comes from.
  const change = (body: object) =>
    js<number>(
      `fetch("/api/workspaces/local/${workspace}/labels", { method: "POST", headers: { "Content-Type": "application/json" }, body: ${JSON.stringify(JSON.stringify(body))} }).then((res) => res.status)`,
    );
  expect(await change({ add: ["chat"] })).toBe(200);
  await until(
    `document.querySelector("#state .label-chip")?.textContent === "chat"`,
  );
  await press("l");
  await until(`document.getElementById("palette").open`);
  expect(await entries()).toEqual(["✓ chatfrom the workspace"]);
  await press("ESC");
  expect(await change({ remove: ["chat"] })).toBe(200);
  await until(`!document.querySelector("#state .label-chip")`);
});

test("M-r lists the prompts of the agent's folder, M-r again those of all folders, and RET puts one in the box", async () => {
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
  const searcher = (
    await herdr("workspace", "create", "--cwd", folder, "--label", "searcher")
  ).result.root_pane.pane_id;
  await session.runStandIn(searcher, "claude");
  await waitFor(async () => {
    const res = await fetch(new URL("api/agents", base));
    const view = (await res.json()) as AgentsJson;
    return view.groups.some((g) => g.agents.some((a) => a.pane === searcher));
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
  await press("M-r");
  await until(`document.getElementById("palette").open`);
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

  // The typed words stay when M-r switches to all folders.
  await type(marker);
  expect(await entries()).toEqual([[`First prompt ${marker}`, "2 h ago · pi"]]);
  await press("M-r");
  await until(
    `document.getElementById("palette-input").placeholder === "Prompts sent in all folders"`,
  );
  expect(
    await js<string>(`document.getElementById("palette-input").value`),
  ).toBe(marker);
  expect(await entries()).toEqual([
    [`First prompt ${marker}`, `2 h ago · pi · ${folder}`],
  ]);
  await press("M-r");
  await until(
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
});

test("/resume and R list the conversations to resume, and a pick sends /resume with the session", async () => {
  const resumer = (
    await herdr("workspace", "create", "--cwd", "/tmp", "--label", "resumer")
  ).result.root_pane.pane_id;
  // A Claude stand-in that draws an empty prompt box, as the server checks
  // before /resume, without echoing what it gets. Herdr reads its screen:
  // the dialog's footer, and then a rule line, leave it idle.
  const rule = "─".repeat(30);
  const script = join(session.dir, "resumer.sh");
  await Bun.write(
    script,
    `stty -echo
exec -a claude bash -c 'echo "claude stand-in"; echo "Enter to confirm · Esc to cancel"; sleep 1; printf "%s\\n" "${rule}" "❯ " "${rule}"; while IFS= read -r line; do echo "got: $line"; done'\n`,
  );
  await herdr("pane", "run", resumer, `exec bash ${script}`);
  const agent = async () => {
    const res = await fetch(new URL("api/agents", base));
    const view = (await res.json()) as AgentsJson;
    return view.groups.flatMap((g) => g.agents).find((a) => a.pane === resumer);
  };
  await waitFor(
    async () => (await agent())?.herdrStatus === "idle",
    "an idle claude",
  );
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
  await until(
    `document.getElementById("echo").textContent === 'Resuming "Write the tests"…'`,
  );
  const screen = async () => {
    const res = await fetch(
      new URL(
        `api/agents/local/${encodeURIComponent(resumer)}/screen?source=recent`,
        base,
      ),
    );
    return ((await res.json()) as { text: string }).text;
  };
  await waitFor(
    async () =>
      (await screen()).includes(
        "got: /resume 2871addb-7e5a-406f-ba66-466cdae8c770",
      ),
    "the /resume command",
  );
  // The stand-in reports no session to Herdr, so the server gives up.
  await waitFor(
    () =>
      js<boolean>(
        `document.getElementById("notice").textContent.includes("did not report session 2871addb")`,
      ),
    "the server's answer",
    20_000,
  );
  // The agent got no /resume as a prompt of its own.
  expect((await screen()).match(/got: \/resume/g)?.length).toBe(1);
}, 40_000);

test("an agent without a transcript has no Subagents button, and s says why", async () => {
  const plain = (
    await herdr("workspace", "create", "--cwd", "/tmp", "--label", "plain")
  ).result.root_pane.pane_id;
  await session.runStandIn(plain, "omp");
  await waitFor(async () => {
    const res = await fetch(new URL("api/agents", base));
    const view = (await res.json()) as AgentsJson;
    return view.groups.some((g) => g.agents.some((a) => a.pane === plain));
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

test("a blocked agent's question shows as a form, and its answer reaches the agent's dialog as keys", async () => {
  const asker = (
    await herdr("workspace", "create", "--cwd", "/tmp", "--label", "asks")
  ).result.root_pane.pane_id;
  await session.runStandIn(asker, "claude");
  const view = async () => {
    const res = await fetch(new URL("api/agents", base));
    const agents = ((await res.json()) as AgentsJson).groups.flatMap(
      (g) => g.agents,
    );
    return agents.find((a) => a.pane === asker);
  };
  await waitFor(async () => (await view())?.agent === "claude", "the agent");
  const id = crypto.randomUUID();
  const option = (label: string) => ({ label, description: `${label}.` });
  const ask = line({
    type: "assistant",
    message: {
      role: "assistant",
      stop_reason: "tool_use",
      content: [
        {
          type: "tool_use",
          id: "toolu_keys_ask",
          name: "AskUserQuestion",
          input: {
            questions: [
              // Claude shows a question with previews in its preview
              // layout, without "Other".
              {
                question: "Which style?",
                header: "Style",
                options: [
                  { ...option("Tabs"), preview: "\tindent()" },
                  { ...option("Spaces"), preview: "  indent()" },
                ],
                multiSelect: false,
              },
              {
                question: "Which mode?",
                header: "Mode",
                options: [option("Echo"), option("Reverse")],
                multiSelect: false,
              },
              {
                question: "Which greetings?",
                header: "Greetings",
                options: [option("Hi"), option("Ho")],
                multiSelect: true,
              },
            ],
          },
        },
      ],
    },
  });
  await Bun.write(join(TRANSCRIPT_DIR, `${id}.jsonl`), user("Ask me.") + ask);
  await herdr(
    "pane",
    "report-agent-session",
    asker,
    "--source",
    "herdr:claude",
    "--agent",
    "claude",
    "--agent-session-id",
    id,
  );
  await waitFor(
    async () => (await view())?.session?.value === id,
    "the session",
  );
  // Herdr reads a Claude stand-in's screen: a dialog's footer means blocked.
  await herdr("pane", "send-text", asker, "Enter to confirm · Esc to cancel\n");
  await waitFor(
    async () => (await view())?.question?.callId === "toolu_keys_ask",
    "the question",
  );

  await load(new URL(`agents/local/${encodeURIComponent(asker)}`, base).href);
  await until(`!document.querySelector("#dock .question-form").hidden`);
  expect(await text("#dock .question-head strong")).toBe(
    "Claude asks · 3 questions",
  );
  // Claude's dialog has a row "Chat about this", so the form has its button.
  expect(await text("#dock button.chat")).toBe("Chat about this");
  // The focus is on the first option, so the form's keys apply.
  await waitFor(() => isFocused("#dock input.pick"), "the focus in the form");
  const block = await selected();
  const tab = () => text('#dock .question-tab[aria-selected="true"]');
  /** The focused row of the current question: an option's index, or "other". */
  const focusedRow = () =>
    js<string>(`(() => {
      const el = document.activeElement;
      if (!el.closest("#dock .current .option")) return "outside";
      return el.matches(".other-text") ? "other" : el.value;
    })()`);
  // A single-select question starts with its first option picked.
  expect(await tab()).toBe("Style");
  expect(await isFocused('#dock .current input.pick[value="0"]:checked')).toBe(
    true,
  );
  // ↓ picks in a single-select question, as radio buttons do, and RET goes
  // on with the focus, also from a question with previews.
  await press("<down>");
  expect(await focusedRow()).toBe("1");
  await press("RET");
  expect(await tab()).toBe("Mode");
  expect(await focusedRow()).toBe("0");
  // A flicker of Herdr's status hides the form for a moment. When the same
  // question comes back, the focus goes back to it.
  await herdr("pane", "send-text", asker, "────────\n");
  await until(`document.querySelector("#dock .question-form").hidden`);
  await herdr("pane", "send-text", asker, "Enter to confirm · Esc to cancel\n");
  await until(`!document.querySelector("#dock .question-form").hidden`);
  expect(await tab()).toBe("Mode");
  expect(await focusedRow()).toBe("0");
  // ↓ and ↑ move between the options, with "Other" as the last row.
  await press("<down>");
  expect(await isFocused('#dock .current input.pick[value="1"]:checked')).toBe(
    true,
  );
  await press("<down>");
  await press("<down>");
  expect(await focusedRow()).toBe("other");
  await press("<up>");
  await press("2");
  expect(await isFocused('#dock .current input.pick[value="1"]:checked')).toBe(
    true,
  );
  // RET goes on, and the focus goes along to the next question.
  await press("RET");
  expect(await tab()).toBe("Greetings");
  expect(await text("#dock button.next")).toBe("Submit");
  expect(await focusedRow()).toBe("0");
  // In a multi-select question, ↓ and ↑ move without picking.
  await press("<down>");
  expect(await focusedRow()).toBe("1");
  await press("<up>");
  expect(await focusedRow()).toBe("0");
  expect(await count("#dock .current input.pick:checked")).toBe(0);
  // ← and → switch questions, and the focus goes along.
  await press("<left>");
  expect(await tab()).toBe("Mode");
  expect(await focusedRow()).toBe("1");
  await press("<left>");
  expect(await tab()).toBe("Style");
  expect(await focusedRow()).toBe("1");
  await press("<right>");
  await press("<right>");
  expect(await tab()).toBe("Greetings");
  expect(await focusedRow()).toBe("0");
  // The form's keys leave the page's block selection alone.
  expect(await selected()).toEqual(block);
  // ESC leaves the form, also from a check box, and RET goes back to it.
  await press("ESC");
  expect(await isFocused("#dock input.pick")).toBe(false);
  await press("RET");
  expect(await focusedRow()).toBe("0");
  // The number after the options goes to the "Other" field, where ← and →
  // stay with the text.
  await press("3");
  expect(await isFocused("#dock .current input.other-text")).toBe(true);
  await type("hello");
  await press("<left>");
  expect(await tab()).toBe("Greetings");
  expect(await focusedRow()).toBe("other");
  await press("RET");
  // For Claude's dialog: "2" and Enter pick in the preview layout, "2"
  // picks, the paste goes to "Other", Tab moves on to the Next row, and
  // Enter twice goes on and submits. The stand-in's terminal echoes each
  // line it read.
  await waitFor(async () => {
    const url = new URL(`api/agents/local/${asker}/screen?source=recent`, base);
    const screen = (await (await fetch(url)).json()) as { text: string };
    return /got: 2\s*\n[\s\S]*got: 2hello/.test(screen.text);
  }, "the answer in the terminal");
  await until(
    `document.querySelector("#dock .sent-notice").textContent === "Sent the answer."`,
  );
  expect(await text("#dock .result")).toBe("");
  expect(
    await js<string>(
      `getComputedStyle(document.querySelector("#dock .sent-notice")).position`,
    ),
  ).toBe("fixed");
  // A rule line ends the dialog, and the prompt box comes back.
  await herdr("pane", "send-text", asker, "────────\n");
  await until(`!document.querySelector("#dock .prompt-form").hidden`);
  expect(
    await js<boolean>(`document.querySelector("#dock .question-form").hidden`),
  ).toBe(true);
});

test("a dialog on a blocked agent's screen shows as a form, and its answer moves the dialog's mark and picks", async () => {
  const pane = (
    await herdr("workspace", "create", "--cwd", "/tmp", "--label", "permits")
  ).result.root_pane.pane_id;
  // A stand-in Claude without a transcript that shows a permission prompt.
  // ↓ and ↑ move its mark, and Enter names the marked row.
  const rows = ["Yes", "Yes, and don't ask again for touch commands", "No"];
  for (const mark of rows.keys()) {
    const lines = [
      "─".repeat(40),
      " Bash command",
      "",
      " touch notes.txt",
      "",
      " Do you want to proceed?",
      ...rows.map((row, i) => ` ${i === mark ? "❯" : " "} ${i + 1}. ${row}`),
      "",
      " Enter to confirm · Esc to cancel",
    ];
    await Bun.write(join(session.dir, `dialog${mark}.txt`), lines.join("\n"));
  }
  const script = join(session.dir, "dialog.sh");
  await Bun.write(
    script,
    `exec -a claude bash -c '
at=0
show() { printf "\\033[H\\033[2J"; cat ${session.dir}/dialog$at.txt; }
show
while IFS= read -rsn1 key; do
  if [ "$key" = $(printf "\\033") ]; then
    read -rsn2 rest
    if [ "$rest" = "[B" ] && [ $at -lt 2 ]; then at=$((at + 1)); fi
    if [ "$rest" = "[A" ] && [ $at -gt 0 ]; then at=$((at - 1)); fi
    show
  elif [ -z "$key" ]; then
    printf "\\033[H\\033[2Jpicked %s\\n────────\\n" $((at + 1))
  fi
done'\n`,
  );
  await herdr("pane", "run", pane, `exec bash ${script}`);
  const view = async () => {
    const res = await fetch(new URL("api/agents", base));
    const agents = ((await res.json()) as AgentsJson).groups.flatMap(
      (g) => g.agents,
    );
    return agents.find((a) => a.pane === pane);
  };
  await waitFor(
    async () => (await view())?.question?.tool === "dialog",
    "the dialog",
  );

  await load(new URL(`agents/local/${encodeURIComponent(pane)}`, base).href);
  await until(`!document.querySelector("#dock .question-form").hidden`);
  expect(await text("#dock .question-head strong")).toBe("Claude asks");
  // A dialog on the screen has no such row.
  expect(await count("#dock button.chat")).toBe(0);
  expect(await text("#dock .question-text")).toBe(
    "Bash command\n\ntouch notes.txt\n\nDo you want to proceed?",
  );
  expect(await count("#dock .current .option")).toBe(3);
  await waitFor(() => isFocused("#dock input.pick"), "the focus in the form");
  // The server moves the mark down one row, sees it there, and sends Enter.
  await press("2");
  await press("RET");
  await waitFor(async () => {
    const url = new URL(`api/agents/local/${pane}/screen`, base);
    const screen = (await (await fetch(url)).json()) as { text: string };
    return screen.text.includes("picked 2");
  }, "the pick in the terminal");
  await until(
    `document.querySelector("#dock .sent-notice").textContent === "Sent the answer."`,
  );
});

// Last, since it adds a call to the transcript.
test("a call that starts a subagent loads the list again, and the call links to its subagent", async () => {
  await until(
    `document.getElementById("subagents-button").textContent === "Subagents (1)"`,
  );
  await writeSubagent("a2", {
    agentType: "general-purpose",
    description: "Write the tests",
    toolUseId: "t9",
    finished: true,
  });
  appendFileSync(transcript, call("t9", "Agent"));
  await until(
    `document.getElementById("subagents-button").textContent === "Subagents (2)"`,
  );
  await until(
    `document.querySelector(".open-subagent")?.pathname === ${JSON.stringify(`${new URL(page).pathname}/subagents/a2`)}`,
  );
});

test("↓, ↑, C-n, and C-p move the focus over the list of subagents, and the page stays", async () => {
  await load(page);
  await leavePromptBox();
  await press("s");
  await until(`document.activeElement.matches("#subagents .subagent")`);
  const scrollY = await js<number>("scrollY");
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
  expect(await js<number>("scrollY")).toBe(scrollY);
  expect(await listOpen()).toBe(true);
  await press("ESC");
});

// ---------------------------------------------------------------------------
// Closing. Runs last: y closes the stand-in, which the other checks use.

// K only asks: a confirmed cleanup would prompt the stand-in and call Codex.
test("F asks for a tab name, forks the agent into a new tab of its workspace, and opens the new agent's conversation", async () => {
  type Tab = { tab_id: string; label: string };
  const tabs = async () =>
    (await herdr("tab", "list", "--workspace", workspace)).result.tabs as Tab[];
  const [own] = await tabs();
  await press("F");
  await until(`document.getElementById("fork-dialog").open`);
  expect(await text("#fork-where")).toContain(`"chat"`);
  // The name is selected, so typing replaces it.
  expect(await js<string>(`document.getElementById("fork-tab").value`)).toBe(
    `${own?.label} fork`,
  );
  expect(await js<string>("document.activeElement.id")).toBe("fork-tab");
  await press("C-g");
  expect(await isOpen("fork-dialog")).toBe(false);
  expect((await tabs()).length).toBe(1);

  await press("F");
  await until(`document.getElementById("fork-dialog").open`);
  await type("branch");
  await press("RET");
  // Herdr may take several seconds to see the stand-in.
  await waitFor(
    () => js<boolean>(`location.href !== ${JSON.stringify(page)}`),
    "the conversation page of the fork",
    30_000,
  );
  const fork = decodeURIComponent(
    (await js<string>("location.pathname")).split("/")[3] ?? "",
  );
  expect(fork).toStartWith(`${workspace}:`);
  expect(fork).not.toBe(pane);
  const branch = (await tabs()).find((t) => t.label === "branch");
  expect(branch).toBeDefined();
  // Herdr's view moved to the fork's tab.
  const shown = (await herdr("pane", "get", fork)).result.pane as {
    tab_id: string;
    focused: boolean;
  };
  expect([shown.tab_id, shown.focused]).toEqual([branch?.tab_id ?? "", true]);

  // The other checks expect the one stand-in.
  await herdr("pane", "close", fork);
}, 45_000);

test("K and k ask before they close the agent, n cancels, and y closes it and returns to its workspace", async () => {
  // A second agent keeps the workspace open after the close.
  const other = (
    await herdr(
      "tab",
      "create",
      "--workspace",
      workspace,
      "--cwd",
      "/tmp",
      "--no-focus",
    )
  ).result.root_pane.pane_id;
  await session.runStandIn(other, "omp");
  await waitFor(async () => {
    const res = await fetch(new URL("api/agents", base));
    const view = (await res.json()) as AgentsJson;
    return view.groups.some((g) => g.agents.some((a) => a.pane === other));
  }, "the second agent");

  await press("K");
  await until(`document.getElementById("close-dialog").open`);
  expect(await text("#close-title")).toBe("Clean up and close this agent?");
  expect(await text("#close-confirm")).toBe("Clean up and close");
  expect(await text("#close-where")).toContain(`pane ${pane} on `);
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
