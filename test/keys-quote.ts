// Browser check of Quote into prompt (BRIEF.org, "Agent conversation page"),
// in headless Chrome. Run it with `just keys`.
//
// It starts a session of fake agents (test/fake-session.ts): "source", whose
// Claude conversation the check writes, with more prompts than the newest
// page holds, an Edit with its diff, and a last reply; "target", which takes
// quotes; and "old", which closes with a conversation of its own. > quotes
// the selected block or the selected text into the prompt box, C-u > into a
// picked agent's draft, also across windows, and a quote's block link opens
// the conversation at its block, also on an older page and for a closed
// agent. Nothing gets sent. It stops only its own units.

import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { blockPart } from "../src/page/agent-links.ts";
import type { ClosedAgentsJson } from "../src/view/closed.ts";
import type { AgentsJson } from "../src/view/view.ts";
import {
  cdp,
  js,
  load,
  press,
  rootIn,
  selected,
  splitWindow,
  startChrome,
  startTestDashboard,
  stopChrome,
  text,
  type,
  until,
} from "./browser.ts";
import {
  CHECK_MS,
  fakeConfigProfile,
  fakeSession,
  waitFor,
} from "./fake-session.ts";

const session = fakeSession("quote");
const CLAUDE_DIR = join(session.dir, "claude");
const sourceSession = crypto.randomUUID();
const oldSession = crypto.randomUUID();

setDefaultTimeout(CHECK_MS);

const line = (record: object) =>
  `${JSON.stringify({ timestamp: new Date().toISOString(), ...record })}\n`;
const prompt = (text: string) =>
  line({ type: "user", message: { role: "user", content: text } });
const reply = (text: string) =>
  line({
    type: "assistant",
    message: {
      role: "assistant",
      content: [{ type: "text", text }],
      stop_reason: "end_turn",
    },
  });

/** An output longer than the 4,000 characters that the page shows of it. */
const LONG = Array.from({ length: 300 }, (_, i) => `line ${i} of the log`).join(
  "\n",
);

/** 70 turns, more than the newest page's 100 entries. */
const TURNS = Array.from(
  { length: 70 },
  (_, i) => prompt(`Question ${i}`) + reply(`Answer ${i}`),
).join("");

/**
 * A reply over 1 MB with a call in the same line, which the reader cuts, so
 * the page shows the line as one placeholder until it loads in full.
 */
const BIG = line({
  type: "assistant",
  message: {
    role: "assistant",
    content: [
      { type: "text", text: "x".repeat(1_100_000) },
      {
        type: "tool_use",
        id: "big-1",
        name: "Read",
        input: { file_path: "/tmp/b" },
      },
    ],
  },
});

/** TURNS, BIG, then an Edit, a Bash call with a long output, and a last reply. */
const SOURCE = [
  TURNS,
  BIG,
  line({
    type: "assistant",
    message: {
      role: "assistant",
      content: [
        {
          type: "tool_use",
          id: "edit-1",
          name: "Edit",
          input: { file_path: "/tmp/a.ts", old_string: "a", new_string: "b" },
        },
      ],
    },
  }),
  line({
    type: "user",
    message: {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: "edit-1", content: "ok" }],
    },
    toolUseResult: {
      structuredPatch: [
        {
          oldStart: 1,
          oldLines: 2,
          newStart: 1,
          newLines: 2,
          lines: ["-  old line  ", "+    new line", "   same"],
        },
      ],
    },
  }),
  // A reply between the two calls keeps each a block of its own, not a run.
  reply("Now the log."),
  line({
    type: "assistant",
    message: {
      role: "assistant",
      content: [
        {
          type: "tool_use",
          id: "bash-1",
          name: "Bash",
          input: { command: "cat log" },
        },
      ],
    },
  }),
  line({
    type: "user",
    message: {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: "bash-1", content: LONG }],
    },
  }),
  reply("The fix is in."),
].join("");

let dashboard: Awaited<ReturnType<typeof startTestDashboard>> | undefined;
let base = "";
let source = "";
let target = "";
let closedPage = "";

beforeAll(async () => {
  session.start();
  const workspace = await session.workspace("quote", "quote", "/tmp");
  source = await session.agent("source", workspace, {
    folder: "/tmp",
    continue: sourceSession,
    transcript: { agent: "claude", configDir: CLAUDE_DIR },
  });
  target = await session.agent("target", workspace);
  await session.agent("old", workspace, {
    folder: "/tmp",
    continue: oldSession,
    transcript: { agent: "claude", configDir: CLAUDE_DIR },
  });
  const transcripts = join(CLAUDE_DIR, "projects", "-tmp");
  mkdirSync(transcripts, { recursive: true });
  await Bun.write(join(transcripts, `${sourceSession}.jsonl`), SOURCE);
  await Bun.write(
    join(transcripts, `${oldSession}.jsonl`),
    prompt("Old question") + reply("Old answer"),
  );
  await Bun.write(
    join(session.dir, "config.yaml"),
    `clippy-profile: fake\nprofiles:\n  fake: ${fakeConfigProfile()}\n`,
  );
  dashboard = await startTestDashboard(session);
  base = dashboard.url.href;
  await waitFor(async () => {
    const res = await fetch(new URL("api/agents", base));
    const view = (await res.json()) as AgentsJson;
    const agents = view.groups.flatMap((g) => g.agents);
    return ["source", "old"].every(
      (id) => agents.find((a) => a.agentId === id)?.session?.agent === "claude",
    );
  }, "the agents");
  await session.ama(["agent", "close", "old"]);
  await waitFor(async () => {
    const res = await fetch(new URL("api/closed", base));
    const { entries } = (await res.json()) as ClosedAgentsJson;
    const entry = entries.find((e) => e.name === "old");
    closedPage = entry?.conversation ?? "";
    return closedPage !== "";
  }, "the closed agent");
  await startChrome(join(session.dir, "chrome"), dashboard.url.origin);
}, 60_000);

afterAll(async () => {
  await stopChrome();
  await dashboard?.stop();
  await session.stop();
}, 30_000);

/** The prompt box of the window `id`, as a JS expression. */
const box = (id = "1") => `${rootIn(id)}.querySelector("#dock textarea")`;
/** The block of the window `id` whose text holds `words`, as a JS expression. */
const blockWith = (words: string, id = "1") =>
  `[...${rootIn(id)}.querySelectorAll("#entries > .entry")].findLast((b) => b.textContent.includes(${JSON.stringify(words)}))`;
/** Selects the text of `node` in the page, from `start` to `end`, both JS expressions of [node, offset]. */
const selectText = (start: string, end: string) =>
  js(`(() => {
    const range = document.createRange();
    range.setStart(...${start});
    range.setEnd(...${end});
    getSelection().removeAllRanges();
    getSelection().addRange(range);
  })()`);
/** The link of a quote of the block with this key in window 1, with its line's stamp. */
const linkOf = async (agent: string, key: string) =>
  `(ama:local:${agent}#${await js<string>(
    `${rootIn("1")}.querySelector('#entries > [data-key=${JSON.stringify(key)}]').dataset.block`,
  )})`;

/** Opens the conversation of `agent`, once its prompt box has the focus, and for source its last reply shows. */
async function open(agent: string) {
  await load(new URL(`/agents/local/${agent}`, base).href);
  if (agent === source) await until(`!!${blockWith("The fix is in.")}`);
  await until(`document.activeElement === ${box()}`);
}

test("> quotes the selected block after the draft into this agent's prompt box, and sends nothing", async () => {
  await open(source);
  await type("My draft");
  await press("ESC");
  const [key] = await selected();
  expect(await js<string>(`${blockWith("The fix is in.")}.dataset.key`)).toBe(
    key ?? "",
  );
  await press(">");
  await until(`document.activeElement === ${box()}`);
  const value = await js<string>(`${box()}.value`);
  expect(value).toStartWith(
    `My draft\n\nFrom [quote · source]${await linkOf(source, key ?? "")}, reply at `,
  );
  expect(value).toEndWith(":\n\n```quote\nThe fix is in.\n```\n\n");
  expect(
    await js<boolean>(
      `${box()}.selectionStart === ${box()}.value.length && ${box()}.selectionEnd === ${box()}.value.length`,
    ),
  ).toBe(true);
  // A send would empty the box.
  await new Promise((done) => setTimeout(done, 500));
  expect(await js<string>(`${box()}.value`)).toBe(value);
  // Undo takes the quote back.
  await press("C-z");
  await until(`${box()}.value === "My draft"`);
});

test("> on a block whose output the page clips quotes the whole output", async () => {
  await open(source);
  await press("ESC");
  const call = blockWith("cat log");
  const key = await js<string>(`${call}.dataset.key`);
  await js(`${call}.querySelector("summary").click()`);
  await js(`getSelection().removeAllRanges(); document.activeElement.blur()`);
  expect(await selected()).toEqual([key]);
  await press(">");
  await until(`${box()}.value !== ""`);
  const value = await js<string>(`${box()}.value`);
  expect(value).toStartWith(
    `From [quote · source]${await linkOf(source, key)}, Bash call at `,
  );
  expect(value).toContain(`\n${LONG}\n`);
});

test("a triple-click on a reply quotes its text, though the selection reaches the next block", async () => {
  await open(source);
  await press("ESC");
  const answer = blockWith("Answer 68");
  const key = await js<string>(`${answer}.dataset.key`);
  const [x, y] = await js<[number, number]>(`(() => {
    const p = ${answer}.querySelector(".markdown p");
    p.scrollIntoView({ block: "center" });
    const r = p.getBoundingClientRect();
    return [r.left + 10, r.top + r.height / 2];
  })()`);
  for (const clickCount of [1, 2, 3]) {
    for (const type of ["mousePressed", "mouseReleased"])
      await cdp("Input.dispatchMouseEvent", {
        type,
        x,
        y,
        button: "left",
        clickCount,
      });
  }
  // The selection reaches into the next block, without its text.
  expect(
    await js<boolean>(
      `!${answer}.contains(getSelection().getRangeAt(0).endContainer)`,
    ),
  ).toBe(true);
  const quoted = await js<string>("String(getSelection())");
  expect(quoted).toStartWith("Answer 68");
  await js(`document.activeElement.blur()`);
  await press(">");
  await until(`${box()}.value !== ""`);
  const value = await js<string>(`${box()}.value`);
  expect(value).toStartWith(
    `From [quote · source]${await linkOf(source, key)}, reply at `,
  );
  expect(value).toEndWith(`:\n\n\`\`\`quote\n${quoted}\n\`\`\`\n\n`);
});

test("a selection of diff lines quotes those lines, with their spaces, linked to the Edit's block", async () => {
  await open(source);
  await press("ESC");
  const call = blockWith("Edit");
  await js(`${call}.querySelector("summary").click()`);
  await until(`!!${call}.querySelector("pre.diff")`);
  const span = (i: number) => `${call}.querySelectorAll("pre.diff span")[${i}]`;
  await selectText(
    `[${span(1)}.firstChild, 0]`,
    `[${span(2)}.firstChild, ${span(2)}.textContent.length]`,
  );
  await js(`document.activeElement.blur()`);
  const key = await js<string>(`${call}.dataset.key`);
  await press(">");
  await until(`${box()}.value !== ""`);
  const value = await js<string>(`${box()}.value`);
  expect(value).toStartWith(
    `From [quote · source]${await linkOf(source, key)}, Edit call at `,
  );
  expect(value).toEndWith(
    ":\n\n```quote\n-  old line  \n+    new line\n\n```\n\n",
  );
});

test("a selection of spaces alone quotes the spaces, not the whole block", async () => {
  await open(source);
  await press("ESC");
  const call = blockWith("Edit");
  await js(`${call}.querySelector("summary").click()`);
  await until(`!!${call}.querySelector("pre.diff")`);
  // The two spaces at the end of "-  old line  ".
  const old = `${call}.querySelectorAll("pre.diff span")[1].firstChild`;
  await selectText(`[${old}, 11]`, `[${old}, 13]`);
  await js(`document.activeElement.blur()`);
  await press(">");
  await until(`${box()}.value !== ""`);
  expect(await js<string>(`${box()}.value`)).toEndWith(
    ":\n\n```quote\n  \n```\n\n",
  );
});

test("a selection across two blocks quotes nothing and says why", async () => {
  await open(source);
  await press("ESC");
  await selectText(
    `[${blockWith("Answer 68")}.querySelector(".markdown p").firstChild, 0]`,
    `[${blockWith("Answer 69")}.querySelector(".markdown p").firstChild, 3]`,
  );
  await press(">");
  await waitFor(
    async () =>
      (await text("#echo")) === "Select text inside one block to quote it",
    "the echo",
  );
  expect(await js<string>(`${box()}.value`)).toBe("");
});

/** Shows source in window 1 and target in a second window, with the keys on window 1's blocks. */
async function twoWindows(): Promise<string> {
  await open(target);
  const other = await splitWindow();
  await press("ESC");
  await press("C-x b");
  await until(`document.getElementById("palette").open`);
  await type("source");
  await press("RET");
  await until(`!!${blockWith("The fix is in.")}`);
  await until(`!!${box(other)}`);
  await js(`document.activeElement.blur()`);
  return other;
}

test("C-u > puts the quote into the draft of the agent picked in the buffer menu, which the other window's box shows", async () => {
  const other = await twoWindows();
  await press("C-u >");
  await until(`document.getElementById("palette").open`);
  await type("target");
  await press("RET");
  await waitFor(
    async () => (await text("#echo")) === `Quoted into the prompt of ${target}`,
    "the echo",
  );
  const draft = await js<string>(
    `localStorage.getItem("herdr-dashboard-draft:local/${target}")`,
  );
  expect(draft).toContain("```quote\nThe fix is in.\n```");
  await until(`${box(other)}.value === ${JSON.stringify(draft)}`);
  expect(await js<string>(`${box()}.value`)).toBe("");
});

test("text selected in another window goes into the prompt of the active window's agent", async () => {
  const other = await twoWindows();
  const answer = blockWith("Answer 69");
  await selectText(
    `[${answer}.querySelector(".markdown p").firstChild, 0]`,
    `[${answer}.querySelector(".markdown p").firstChild, 6]`,
  );
  const key = await js<string>(`${answer}.dataset.key`);
  await press("C-x o");
  await press(">");
  await until(`${box(other)}.value !== ""`);
  const value = await js<string>(`${box(other)}.value`);
  expect(value).toStartWith(
    `From [quote · source]${await linkOf(source, key)}, reply at `,
  );
  expect(value).toEndWith(":\n\n```quote\nAnswer\n```\n\n");
  expect(await js<boolean>(`document.activeElement === ${box(other)}`)).toBe(
    true,
  );
});

/** The first prompt's link part, from its line's time in the transcript. */
const firstPart = () =>
  blockPart({
    at: 0,
    n: 0,
    time: (
      JSON.parse(SOURCE.split("\n", 1)[0] ?? "{}") as { timestamp: string }
    ).timestamp,
  });

test("quote-into-other-prompt from M-x quotes the text selected before the palette opened", async () => {
  await open(source);
  await press("ESC");
  const answer = blockWith("Answer 69");
  await selectText(
    `[${answer}.querySelector(".markdown p").firstChild, 0]`,
    `[${answer}.querySelector(".markdown p").firstChild, 6]`,
  );
  const key = await js<string>(`${answer}.dataset.key`);
  const link = await linkOf(source, key);
  await press("M-x");
  await until(`document.getElementById("palette").open`);
  await type("into another open");
  await press("RET");
  await until(
    `document.getElementById("palette-input").placeholder === "Quote into the prompt of"`,
  );
  await type("target");
  await press("RET");
  await waitFor(
    async () => (await text("#echo")) === `Quoted into the prompt of ${target}`,
    "the echo",
  );
  const draft = await js<string>(
    `localStorage.getItem("herdr-dashboard-draft:local/${target}")`,
  );
  expect(draft).toStartWith(`From [quote · source]${link}, reply at `);
  expect(draft).toEndWith(":\n\n```quote\nAnswer\n```\n\n");
});

test("M-x also quotes the selected text while a call's header has the focus", async () => {
  await open(source);
  await press("ESC");
  const call = blockWith("Edit");
  await js(`${call}.querySelector("summary").click()`);
  await until(`!!${call}.querySelector("pre.diff")`);
  const line = `${call}.querySelectorAll("pre.diff span")[2].firstChild`;
  await selectText(`[${line}, 0]`, `[${line}, 6]`);
  await js(`${call}.querySelector("summary").focus()`);
  await press("M-x");
  await until(`document.getElementById("palette").open`);
  await type("into another open");
  await press("RET");
  await until(
    `document.getElementById("palette-input").placeholder === "Quote into the prompt of"`,
  );
  await type("target");
  await press("RET");
  await waitFor(
    async () => (await text("#echo")) === `Quoted into the prompt of ${target}`,
    "the echo",
  );
  expect(
    await js<string>(
      `localStorage.getItem("herdr-dashboard-draft:local/${target}")`,
    ),
  ).toEndWith(":\n\n```quote\n+    n\n```\n\n");
});

test("a block link into the conversation that the window shows keeps its buffer, with its open folds", async () => {
  await open(source);
  await press("ESC");
  const call = blockWith("Edit");
  await js(`${call}.querySelector("summary").click()`);
  await until(`${call}.open`);
  await js(`(() => {
    const a = document.createElement("a");
    a.href = "/";
    a.dataset.agent = ${JSON.stringify(`local:${source}#${firstPart()}`)};
    ${rootIn("1")}.append(a);
    a.click();
  })()`);
  await waitFor(
    async () => (await selected()).includes("0 0"),
    "the first prompt selected",
  );
  expect(await js<boolean>(`${blockWith("Edit")}.open`)).toBe(true);
});

test("a block link opens the conversation at its block, after the older pages that hold it", async () => {
  await load(
    new URL(`/agents/local/${source}#block=${firstPart()}`, base).href,
  );
  await waitFor(
    async () => (await selected()).includes("0 0"),
    "the first prompt selected",
  );
  expect(await js<string>(`${blockWith("Question 0")}.dataset.key`)).toBe(
    "0 0",
  );
  expect(await js<string>("location.hash")).toBe("");
  expect(
    await js<boolean>(`(() => {
      const r = document.querySelector('#entries > [data-key="0 0"]').getBoundingClientRect();
      return r.bottom > 0 && r.top < innerHeight;
    })()`),
  ).toBe(true);
});

test("a link to the call in a line over 1 MB loads the line and selects the call", async () => {
  const at = Buffer.byteLength(TURNS);
  const time = (JSON.parse(BIG) as { timestamp: string }).timestamp;
  await load(
    new URL(
      `/agents/local/${source}#block=${blockPart({ at, n: 1, time })}`,
      base,
    ).href,
  );
  await waitFor(
    async () => (await selected()).includes(`${at} 1`),
    "the call of the large line selected",
  );
});

test("a link to another line at the same offset, as after /clear, says that the block is gone and selects nothing there", async () => {
  // The same offset and place, but the stamp of another line's time.
  const other = blockPart({ at: 0, n: 0, time: "2000-01-01T00:00:00.000Z" });
  expect(other).not.toBe(firstPart());
  await load(new URL(`/agents/local/${source}#block=${other}`, base).href);
  await waitFor(
    async () =>
      (await text("#echo")) ===
      "The conversation no longer holds the quoted block",
    "the echo",
  );
  // The older pages came, so the first prompt shows, but stays unselected.
  expect(await js<boolean>(`!!${blockWith("Question 0")}`)).toBe(true);
  expect(await selected()).not.toContain("0 0");
});

test("a closed agent's page quotes into a picked agent's draft, and the quote's link opens the closed page at the block", async () => {
  await load(new URL(closedPage, base).href);
  await until(`!!${blockWith("Old answer")}`);
  await js(`document.activeElement.blur()`);
  // The prompt before the last reply, which the page does not select by itself.
  await press("p");
  const key = await js<string>(`${blockWith("Old question")}.dataset.key`);
  expect(await selected()).toEqual([key]);
  await press(">");
  await until(`document.getElementById("palette").open`);
  await type("target");
  await press("RET");
  await waitFor(
    async () => (await text("#echo")) === `Quoted into the prompt of ${target}`,
    "the echo",
  );
  const draft = await js<string>(
    `localStorage.getItem("herdr-dashboard-draft:local/${target}")`,
  );
  expect(draft).toStartWith(
    `From [quote · old]${await linkOf("old", key)}, prompt at `,
  );
  // A click on the quote's link, as markdown.ts renders it in a sent
  // prompt, from another agent's page.
  const name = draft.match(/\(ama:([^)]+)\)/)?.[1] ?? "";
  await open(source);
  await js(`(() => {
    const a = document.createElement("a");
    a.href = "/";
    a.dataset.agent = ${JSON.stringify(name)};
    ${rootIn("1")}.append(a);
    a.click();
  })()`);
  await until(`location.pathname === ${JSON.stringify(closedPage)}`);
  await waitFor(
    async () => (await selected()).includes(key),
    "the quoted prompt selected",
  );
  expect(await js<string>("location.hash")).toBe("");
});
