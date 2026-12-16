// Browser check of the cursor in a block's text (BRIEF.org, "The cursor in a
// block's text"; src/page/point.ts), in headless Chrome. Run it with
// `just keys`.
//
// It starts a session with one fake agent (test/fake-session.ts), whose
// Claude conversation the check writes: two prompts and two replies, the
// first reply with a paragraph, a code block, and a list. The cursor shows
// in the selected block while the list has the keys, and the editing keys
// move it, also into the next block and by sentences and paragraphs, and
// select text from the mark and by words, lines, and paragraphs, which M-w
// copies and w < copies as a quote, as Markdown where the selection holds
// more than plain text. C-n below the last line goes into the
// prompt box, and C-p on the box's first line comes back. C-u C-SPC goes
// back through the marks, and the chords v m and d h expand and contract the
// selection. C-s and C-r search all blocks and leave the cursor at the
// match. RET follows a link at the cursor, but not where the cursor only
// rests after a move by blocks, until a key moves it, also back there. It
// stops only its own units.

import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  prompt as renderPrompt,
  reply as renderReply,
} from "../src/page/markdown.ts";
import type { AgentsJson } from "../src/view/view.ts";
import {
  js,
  load,
  press,
  SCROLLER,
  selected,
  startChrome,
  startTestDashboard,
  stopChrome,
  text,
  type,
  until,
  untilClipboard,
} from "./browser.ts";
import { CHECK_MS, fakeSession, waitFor } from "./fake-session.ts";

const session = fakeSession("point");
const CLAUDE_DIR = join(session.dir, "claude");
const conversation = crypto.randomUUID();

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

const FIRST =
  "alpha beta gamma delta\n\n```\nline one\nline two\n```\n\n- item one\n- item two";

let dashboard: Awaited<ReturnType<typeof startTestDashboard>> | undefined;
let page = "";

beforeAll(async () => {
  session.start();
  const workspace = await session.workspace("point", "point", "/tmp");
  const agent = await session.agent("reader", workspace, {
    folder: "/tmp",
    continue: conversation,
    transcript: { agent: "claude", configDir: CLAUDE_DIR },
  });
  const transcripts = join(CLAUDE_DIR, "projects", "-tmp");
  mkdirSync(transcripts, { recursive: true });
  await Bun.write(
    join(transcripts, `${conversation}.jsonl`),
    prompt("First question") +
      reply(FIRST) +
      prompt("Second question. Is it clear? Yes.") +
      reply("The last answer."),
  );
  dashboard = await startTestDashboard(session);
  const base = dashboard.url.href;
  page = new URL(`/agents/local/${agent}`, base).href;
  await waitFor(async () => {
    const res = await fetch(new URL("api/agents", base));
    const view = (await res.json()) as AgentsJson;
    const agents = view.groups.flatMap((g) => g.agents);
    return agents.some((a) => a.session?.agent === "claude");
  }, "the agent");
  await startChrome(join(session.dir, "chrome"), dashboard.url.origin);
}, 60_000);

afterAll(async () => {
  await stopChrome();
  await dashboard?.stop();
  await session.stop();
}, 30_000);

/** The block whose text holds `words`, as a JS expression. */
const blockWith = (words: string) =>
  `[...document.querySelectorAll("#entries > .entry")].find((b) => b.textContent.includes(${JSON.stringify(words)}))`;
const keyOf = (words: string) => js<string>(`${blockWith(words)}.dataset.key`);

/**
 * The point: the text of its node before and after it, with | between,
 * the selected text, and whether the page draws the cursor.
 */
const point = () =>
  js<{ at: string; region: string; cursor: boolean }>(`(() => {
    const s = getSelection();
    const text = s.focusNode?.nodeValue;
    return {
      at: text == null ? "" : text.slice(0, s.focusOffset) + "|" + text.slice(s.focusOffset),
      region: String(s),
      cursor: !document.querySelector(".point").hidden,
    };
  })()`);

/** Opens the conversation with the first reply selected and the keys in the list. */
async function open() {
  await load(page);
  await until(`!!${blockWith("The last answer.")}`);
  await until(`document.activeElement?.matches("#dock textarea")`);
  await press("ESC");
  // A move by keys brings the block into view, and ends the following of
  // the bottom, which would scroll the block's first lines away again.
  await press("p p");
  expect(await selected()).toEqual([await keyOf("alpha beta")]);
}

test("the cursor shows in the selected block, the editing keys move it, and it comes back where it was after the prompt box", async () => {
  await open();
  expect(await point()).toEqual({
    at: "|alpha beta gamma delta",
    region: "",
    cursor: true,
  });
  await press("C-f");
  expect((await point()).at).toBe("a|lpha beta gamma delta");
  await press("M-f");
  expect((await point()).at).toBe("alpha| beta gamma delta");
  await press("C-e");
  expect((await point()).at).toBe("alpha beta gamma delta|");
  await press("M-b");
  expect((await point()).at).toBe("alpha beta gamma |delta");
  await press("C-a");
  expect((await point()).at).toBe("|alpha beta gamma delta");
  await press("M-f RET");
  await until(`document.activeElement?.matches("#dock textarea")`);
  await press("ESC");
  await until(`getSelection().focusOffset === 5`);
  expect(await point()).toEqual({
    at: "alpha| beta gamma delta",
    region: "",
    cursor: true,
  });
});

test("C-SPC sets the mark, the moves select from it, M-w copies, and C-g and ESC drop the region and keep the cursor", async () => {
  await open();
  await press("C-SPC");
  expect(await point()).toEqual({
    at: "|alpha beta gamma delta",
    region: "",
    cursor: true,
  });
  await press("M-f M-f");
  expect(await point()).toEqual({
    at: "alpha beta| gamma delta",
    region: "alpha beta",
    cursor: true,
  });
  await press("C-x C-x");
  expect(await point()).toEqual({
    at: "|alpha beta gamma delta",
    region: "alpha beta",
    cursor: true,
  });
  await js(`navigator.clipboard.writeText("")`);
  await press("M-w");
  await untilClipboard("alpha beta");
  expect((await point()).region).toBe("");
  // After the copy, a move selects nothing.
  await press("C-f");
  expect((await point()).region).toBe("");
  await press("C-SPC C-f");
  expect((await point()).region).toBe("l");
  await press("C-g");
  expect(await point()).toMatchObject({ region: "", cursor: true });
  await press("C-SPC C-f ESC");
  expect(await point()).toMatchObject({ region: "", cursor: true });
  // Without a region, ESC is the page's cancel, and the cursor stays.
  await press("ESC");
  expect(await point()).toMatchObject({
    at: "alp|ha beta gamma delta",
    cursor: true,
  });
});

/**
 * What the page puts on the clipboard for the browser's copy of the
 * selection, or null when it leaves the copy to the browser.
 */
const copied = () =>
  js<string | null>(`(() => {
    const event = new ClipboardEvent("copy", { clipboardData: new DataTransfer(), cancelable: true });
    document.dispatchEvent(event);
    return event.defaultPrevented ? event.clipboardData.getData("text/plain") : null;
  })()`);

test("a copy of text in a reply gives its Markdown: the browser's copy, w <, and M-w", async () => {
  await open();
  // By the block's key, since the check replaces its text below.
  const markdown = `[...document.querySelectorAll("#entries > .entry")].find((b) => b.dataset.key === ${JSON.stringify(await keyOf("alpha beta"))}).querySelector(".markdown")`;
  // From "gamma" to the reply's end, as a triple-click on its last item
  // selects it: up to the start of the next block's text.
  await js(`getSelection().setBaseAndExtent(
    ${markdown}.querySelector("p").firstChild, 11,
    ${blockWith("Second question")}.querySelector(".markdown p").firstChild, 0)`);
  const text =
    "gamma delta\n\n```\nline one\nline two\n```\n\n- item one\n- item two";
  expect(await copied()).toBe(text);
  await js(`navigator.clipboard.writeText("")`);
  await press("w <");
  await until(`navigator.clipboard.readText().then((t) => t !== "")`);
  expect(await js<string>("navigator.clipboard.readText()")).toEndWith(
    `:\n\n\`\`\`\`quote\n${text}\n\`\`\`\`\n\n`,
  );
  await press("M-w");
  await untilClipboard(text);
  // A part of a code block is its code, for the browser to copy.
  await js(`(() => {
    const code = ${markdown}.querySelector("pre code").firstChild;
    getSelection().setBaseAndExtent(code, 0, code, 8);
  })()`);
  expect(await copied()).toBeNull();
  // The renderer's other elements come back as the text had them.
  const rich = [
    "Run **just test**, see [the docs](https://example.com/docs) and [the reviewer](ama:storm:quiet-otter-k7m2x).",
    "1. first `step`\n2. second *step*\n   - nested",
    // A table comes back aligned (alignTables in src/page/markdown.ts).
    "| Name   | Size |\n| :----- | ---: |\n| a \\| b |    1 |",
    "> quoted **line**",
    "```ts\nconst x = 1;\n```",
  ].join("\n\n");
  const copyOf = async (html: string) => {
    await js(`(() => {
      const text = ${markdown};
      text.innerHTML = ${JSON.stringify(html)};
      getSelection().selectAllChildren(text);
    })()`);
    return copied();
  };
  expect(await copyOf(renderReply(rich))).toBe(rich);
  // A prompt's line ends, which the page renders as <br>, stay line ends.
  const lines = "First line\nsecond **line**";
  expect(await copyOf(renderPrompt(lines))).toBe(lines);
});

test("C-u C-SPC goes back through the marks that C-SPC and a search set", async () => {
  await open();
  await press("C-SPC C-e C-SPC C-n C-SPC C-SPC C-a");
  expect((await point()).at).toBe("|line one\nline two\n");
  const seen: string[] = [];
  for (let i = 0; i < 4; i++) {
    await press("C-u C-SPC");
    seen.push((await point()).at);
  }
  expect(seen).toEqual([
    "line one|\nline two\n",
    "alpha beta gamma delta|",
    "|alpha beta gamma delta",
    "line one|\nline two\n",
  ]);
  expect((await point()).region).toBe("");
  // A search sets the mark where it started.
  await press("C-s");
  await type("item");
  await press("RET C-u C-SPC");
  expect((await point()).at).toBe("line one|\nline two\n");
});

test("C-n and C-p move by lines and into the next block, n takes the cursor along, and C-n below the last line goes into the prompt box, from which C-p comes back", async () => {
  await open();
  const [second, last] = [
    await keyOf("Second question"),
    await keyOf("The last answer."),
  ];
  const seen: string[] = [];
  for (let i = 0; i < 5; i++) {
    await press("C-n");
    seen.push((await point()).at);
  }
  expect(seen).toEqual([
    "|line one\nline two\n",
    "line one\n|line two\n",
    "|item one",
    "|item two",
    "|Second question. Is it clear? Yes.",
  ]);
  expect(await selected()).toEqual([second]);
  // Chrome's own move up would jump over the code block. The column is the
  // list's, so only the text and its line count here.
  const up: [string, number][] = [];
  for (let i = 0; i < 5; i++) {
    await press("C-p");
    const [before = "", after = ""] = (await point()).at.split("|");
    up.push([before + after, before.split("\n").length - 1]);
  }
  expect(up).toEqual([
    ["item two", 0],
    ["item one", 0],
    ["line one\nline two\n", 1],
    ["line one\nline two\n", 0],
    ["alpha beta gamma delta", 0],
  ]);
  await press("C-n C-n C-n C-n C-n");
  expect(await selected()).toEqual([second]);
  await press("n");
  expect(await selected()).toEqual([last]);
  expect(await point()).toMatchObject({
    at: "|The last answer.",
    cursor: true,
  });
  // The prompt box stands below the last line.
  const inBox = `document.activeElement?.matches("#dock textarea")`;
  await press("C-e C-n");
  await until(inBox);
  await type("one");
  await press("C-j");
  await type("two");
  await press("C-b C-p");
  expect(await js<boolean>(inBox)).toBe(true);
  expect(await js<number>("document.activeElement.selectionStart")).toBe(2);
  await press("C-p");
  await until(`!${inBox}`);
  expect(await selected()).toEqual([last]);
  expect(await point()).toEqual({
    at: "|The last answer.",
    region: "",
    cursor: true,
  });
  // C-n goes on at the box's start, and the box kept its text.
  await press("C-n");
  await until(inBox);
  expect(
    await js<[string, number]>(
      "[document.activeElement.value, document.activeElement.selectionStart]",
    ),
  ).toEqual(["one\ntwo", 0]);
  // ↑ on the box's first line goes up as C-p does.
  await press("<up>");
  await until(`!${inBox}`);
  expect((await point()).at).toBe("|The last answer.");
  await press("C-n");
  await until(inBox);
  // The draft would stay for the next checks.
  await press("C-x h Backspace");
});

test("the cursor skips a block's head, and w < copies the region as a quote", async () => {
  await open();
  await press("C-b");
  expect((await point()).at).toBe("First question|");
  expect(await selected()).toEqual([await keyOf("First question")]);
  await press("C-f C-SPC C-e");
  expect((await point()).region).toBe("alpha beta gamma delta");
  await js(`navigator.clipboard.writeText("")`);
  await press("w <");
  await until(`navigator.clipboard.readText().then((t) => t !== "")`);
  expect(await js<string>("navigator.clipboard.readText()")).toEndWith(
    ", reply at " +
      (await js<string>(
        `${blockWith("alpha beta")}.querySelector("time").textContent`,
      )) +
      ":\n\n```quote\nalpha beta gamma delta\n```\n\n",
  );
});

test("the arrows move the cursor, M-> and M-< take it to the end of the last block and to the first block, and SPC scrolls", async () => {
  await open();
  await press("<right>");
  expect((await point()).at).toBe("a|lpha beta gamma delta");
  await press("<left> <down>");
  expect((await point()).at).toBe("|line one\nline two\n");
  await press("<up>");
  expect((await point()).at).toBe("|alpha beta gamma delta");
  // M-> is the end of the blocks, and from there the end of the prompt box.
  await press("M->");
  expect(await selected()).toEqual([await keyOf("The last answer.")]);
  expect(await point()).toMatchObject({
    at: "The last answer.|",
    cursor: true,
  });
  await press("M->");
  await until(`document.activeElement?.matches("#dock textarea")`);
  await type("end");
  await press("ESC M-> M->");
  await until(`document.activeElement?.matches("#dock textarea")`);
  expect(await js<number>("document.activeElement.selectionStart")).toBe(3);
  // M-< is the start of the box's text, and from there of the conversation.
  await press("M-<");
  expect(await js<number>("document.activeElement.selectionStart")).toBe(0);
  await press("M-<");
  await until(`!document.activeElement?.matches("#dock textarea")`);
  expect(await selected()).toEqual([await keyOf("First question")]);
  expect(await point()).toMatchObject({ at: "|First question", cursor: true });
  await press("RET C-x h Backspace ESC");
  await press("M-<");
  expect(await selected()).toEqual([await keyOf("First question")]);
  expect(await point()).toMatchObject({ at: "|First question", cursor: true });
  // SPC is no key of the list, so it scrolls, as in the browser.
  await press("SPC");
  expect(await point()).toMatchObject({ at: "|First question", region: "" });
});

test("M-@, M-l, M-h, and C-x h select a word, a line, a paragraph, and the block, and C-<down> and C-<up> move by paragraphs", async () => {
  await open();
  await press("M-@ M-@");
  expect(await point()).toEqual({
    at: "alpha beta| gamma delta",
    region: "alpha beta",
    cursor: true,
  });
  await press("C-g M-l");
  expect((await point()).region).toBe("alpha beta gamma delta");
  await press("C-g C-a M-h");
  expect((await point()).region).toBe("alpha beta gamma delta");
  await press("M-h");
  const two = (await point()).region;
  expect(two).toStartWith("alpha beta gamma delta");
  expect(two).toEndWith("line one\nline two");
  await press("C-x h");
  const all = (await point()).region;
  expect(all).toStartWith("alpha beta gamma delta");
  expect(all).toEndWith("item two");
  // A move to another block and back leaves the cursor at the block's start.
  await press("ESC p n");
  expect((await point()).at).toBe("|alpha beta gamma delta");
  const seen: string[] = [];
  for (const key of ["C-<down>", "C-<down>", "C-<down>", "C-<up>", "C-<up>"]) {
    await press(key);
    seen.push((await point()).at);
  }
  expect(seen).toEqual([
    "alpha beta gamma delta|",
    "line one\nline two|\n",
    "item one|",
    "|item one",
    "|line one\nline two\n",
  ]);
});

test("M-e and M-a move by sentences, also into the next and the previous block", async () => {
  await open();
  await press("n");
  expect((await point()).at).toBe("|Second question. Is it clear? Yes.");
  const seen: string[] = [];
  for (const key of ["M-e", "M-e", "M-e", "M-e", "M-a", "M-a", "M-a", "M-a"]) {
    await press(key);
    seen.push((await point()).at);
  }
  expect(seen).toEqual([
    "Second question.| Is it clear? Yes.",
    "Second question. Is it clear?| Yes.",
    "Second question. Is it clear? Yes.|",
    "The last answer.|",
    "|The last answer.",
    "Second question. Is it clear? |Yes.",
    "Second question. |Is it clear? Yes.",
    "|Second question. Is it clear? Yes.",
  ]);
});

test("the chords v m and d h expand and contract the selection, and m alone still runs its command", async () => {
  await open();
  await press("C-f");
  const seen: string[] = [];
  for (const chord of ["v m", "m v", "v m", "d h", "h d", "d h"]) {
    await press(chord);
    seen.push((await point()).region);
  }
  expect(seen[0]).toBe("alpha");
  expect(seen[1]).toBe("alpha beta gamma delta");
  expect(seen[2]).toStartWith("alpha beta gamma delta");
  expect(seen[2]).toEndWith("item two");
  expect(seen.slice(3)).toEqual(["alpha beta gamma delta", "alpha", ""]);
  // The last contract leaves the cursor where it was before the expands.
  expect((await point()).at).toBe("a|lpha beta gamma delta");
  // A lone key of a chord runs its own command after the wait.
  await press("m");
  await until(`document.getElementById("palette").open`);
  await press("ESC");
});

test("C-s and C-r search all blocks, an accepted search leaves the cursor at its match, and a quit goes back", async () => {
  await open();
  const [first, last] = [
    await keyOf("alpha beta"),
    await keyOf("The last answer."),
  ];
  await press("C-s");
  await type("last");
  expect(await text("#echo")).toBe("I-search: last");
  expect(await point()).toEqual({
    at: "The last| answer.",
    region: "last",
    cursor: true,
  });
  expect(await selected()).toEqual([last]);
  await press("RET");
  expect(await point()).toEqual({
    at: "The last| answer.",
    region: "",
    cursor: true,
  });
  // Backward from the cursor, with the match's start as the cursor.
  await press("C-r");
  await type("gamma");
  expect(await point()).toMatchObject({
    at: "alpha beta |gamma delta",
    region: "gamma",
  });
  expect(await selected()).toEqual([first]);
  await press("C-g");
  expect(await point()).toEqual({
    at: "The last| answer.",
    region: "",
    cursor: true,
  });
  expect(await selected()).toEqual([last]);
  await press("p p C-s");
  await type("item two");
  expect((await point()).region).toBe("item two");
  await press("C-g");
  expect(await point()).toEqual({
    at: "|alpha beta gamma delta",
    region: "",
    cursor: true,
  });
  expect(await selected()).toEqual([first]);
  // The key that ends a search acts at the match.
  await press("C-s");
  await type("beta");
  await press("M-f");
  expect(await point()).toEqual({
    at: "alpha beta gamma| delta",
    region: "",
    cursor: true,
  });
});

test("isearch in conversation blocks supports C-w, M-s M-</>, and C-y/M-y from the kill ring", async () => {
  await open();
  // Cursor starts at "|alpha beta gamma delta": C-s C-w yanks "alpha", second C-w yanks " beta".
  await press("C-s C-w");
  expect(await text("#echo")).toBe("I-search: alpha");
  expect(await point()).toMatchObject({
    at: "alpha| beta gamma delta",
    region: "alpha",
  });
  await press("C-w");
  expect(await text("#echo")).toBe("I-search: alpha beta");
  expect(await point()).toMatchObject({
    at: "alpha beta| gamma delta",
    region: "alpha beta",
  });
  await press("RET");

  // Search "one" (appears in "line one" and "item one"): M-s M-> jumps to last match, M-s M-< to first.
  await press("C-s");
  await type("one");
  expect(await point()).toMatchObject({
    at: "line one|\nline two\n",
    region: "one",
  });
  await press("M-s M->");
  expect(await text("#echo")).toBe("I-search backward: one");
  expect(await point()).toMatchObject({ at: "item |one", region: "one" });
  await press("M-s M-<");
  expect(await text("#echo")).toBe("I-search: one");
  expect(await point()).toMatchObject({
    at: "line one|\nline two\n",
    region: "one",
  });
  await press("RET");

  // Copy two words with M-w, then yank and cycle them inside isearch with C-y and M-y.
  await js(`navigator.clipboard.writeText("")`);
  await js(`localStorage.removeItem("kill-ring")`);
  await open();
  await press("C-SPC M-f M-w"); // "alpha"
  await untilClipboard("alpha");
  await press("C-f C-SPC M-f M-w"); // "beta"
  await untilClipboard("beta");
  await press("M-< C-s C-y");
  await until(
    `document.getElementById("echo").textContent === "I-search: beta"`,
  );
  expect(await point()).toMatchObject({
    at: "alpha beta| gamma delta",
    region: "beta",
  });
  await press("M-y");
  await until(
    `document.getElementById("echo").textContent === "I-search: alpha"`,
  );
  expect(await point()).toMatchObject({
    at: "alpha| beta gamma delta",
    region: "alpha",
  });
  await press("RET");
});

test("the plain moves go on from the last block into the prompt box and back, and so do the arrows", async () => {
  await open();
  const inBox = `document.activeElement?.matches("#dock textarea")`;
  const box = () =>
    js<[string, number]>(
      "[document.activeElement.value, document.activeElement.selectionStart]",
    );
  await press("RET");
  await until(inBox);
  await type("one two three");
  await press("ESC M-> C-e");
  expect((await point()).at).toBe("The last answer.|");
  // C-f goes on at the box's start, and C-b comes back to the text's end.
  await press("C-f");
  await until(inBox);
  expect(await box()).toEqual(["one two three", 0]);
  await press("C-b");
  await until(`!${inBox}`);
  expect((await point()).at).toBe("The last answer.|");
  // A longer move goes on from the edge: by a word, and by a sentence.
  await press("M-f");
  await until(inBox);
  expect(await box()).toEqual(["one two three", 3]);
  // The browser's move by a word stops at the period.
  await press("M-b M-b");
  await until(`!${inBox}`);
  expect((await point()).at).toBe("The last answer|.");
  await press("M-e M-e");
  await until(inBox);
  expect(await box()).toEqual(["one two three", 13]);
  await press("M-a M-a");
  await until(`!${inBox}`);
  expect((await point()).at).toBe("|The last answer.");
  // The arrows cross as C-f and C-b do.
  await press("C-e <right>");
  await until(inBox);
  expect((await box())[1]).toBe(0);
  await press("<left>");
  await until(`!${inBox}`);
  expect((await point()).at).toBe("The last answer.|");
  // With a region, a move stays in its text.
  await press("C-SPC C-f");
  expect(await js<boolean>(inBox)).toBe(false);
  await press("C-g C-n");
  await until(inBox);
  await press("C-x h C-b");
  expect(await js<boolean>(inBox)).toBe(true);
  // The draft would stay for the next checks.
  await press("C-x h Backspace");
});

test("a search goes on from the blocks into the prompt box, and from the box back into the blocks", async () => {
  await open();
  const inBox = `document.activeElement?.matches("#dock textarea")`;
  await press("RET");
  await until(inBox);
  await type("the answer in the box");
  await press("ESC C-s");
  await type("answer");
  expect(await point()).toMatchObject({
    at: "The last answer|.",
    region: "answer",
  });
  // The next match is in the box, which takes the keys.
  await press("C-s");
  await until(inBox);
  expect(
    await js<[number, number]>(
      "[document.activeElement.selectionStart, document.activeElement.selectionEnd]",
    ),
  ).toEqual([4, 10]);
  expect(await text("#echo")).toBe("I-search: answer");
  // Backward again, the match in the blocks, and a quit goes back to the start.
  await press("C-r C-r");
  await until(`!${inBox}`);
  expect((await point()).region).toBe("answer");
  await press("C-g");
  expect(await point()).toMatchObject({
    at: "|alpha beta gamma delta",
    region: "",
  });
  // From the box, backward into the blocks, where RET leaves the cursor.
  await press("M-> C-n");
  await until(inBox);
  await press("C-r");
  await type("gamma");
  await until(`!${inBox}`);
  await press("RET");
  expect(await point()).toMatchObject({
    at: "alpha beta |gamma delta",
    region: "",
    cursor: true,
  });
  await press("M-> C-n");
  await until(inBox);
  await press("C-x h Backspace");
});

test("a search highlights the other matches on screen, in the blocks and in the prompt box, until it ends", async () => {
  await open();
  const inBox = `document.activeElement?.matches("#dock textarea")`;
  /** Each highlight's text, and whether it is in the prompt box's copy. */
  const highlights = () =>
    js<[string, boolean][]>(
      `[...(CSS.highlights.get("isearch") ?? [])].map((range) => [String(range), !!range.startContainer.parentElement.closest(".overtype-preview")])`,
    );
  await press("RET");
  await until(inBox);
  await type("a Line in the box");
  await press("ESC C-s");
  await type("line");
  expect((await point()).region).toBe("line");
  // OverType builds its copy of the box again soon after a step.
  await Bun.sleep(200);
  expect(await highlights()).toEqual([
    ["line", false],
    ["Line", true],
  ]);
  await press("RET");
  expect(await highlights()).toEqual([]);
  await press("M-> C-n");
  await until(inBox);
  await press("C-x h Backspace");
});

test("the chords h , and m h go to a character in the blocks' text, also in the next block and in the prompt box", async () => {
  await open();
  const [first, second] = [
    await keyOf("alpha beta"),
    await keyOf("Second question"),
  ];
  await press("h ,");
  expect(await text("#echo")).toBe("Go to char: ");
  await type("d");
  expect((await point()).at).toBe("alpha beta gamma d|elta");
  // Typed again, the character goes on, here into the next block.
  await type("d");
  expect((await point()).at).toBe("Second| question. Is it clear? Yes.");
  expect(await selected()).toEqual([second]);
  // A quit goes back to where it started.
  await press("C-g");
  expect((await point()).at).toBe("|alpha beta gamma delta");
  expect(await selected()).toEqual([first]);
  // Backward, and another key ends it and does what it does.
  await press("C-e m h");
  expect(await text("#echo")).toBe("Go back up to char: ");
  await type("b");
  expect((await point()).at).toBe("alpha b|eta gamma delta");
  await press("C-f");
  expect((await point()).at).toBe("alpha be|ta gamma delta");
  // From the last block, it goes on into the prompt box.
  const inBox = `document.activeElement?.matches("#dock textarea")`;
  await press("RET");
  await until(inBox);
  await type("xyz");
  await press("ESC M-> h ,");
  await type("z");
  await until(inBox);
  expect(await js<number>("document.activeElement.selectionStart")).toBe(3);
  await press("C-b");
  expect(await js<number>("document.activeElement.selectionStart")).toBe(2);
  await press("C-x h Backspace");
});

test("C-c C-p goes to the start of the block and then of the block before, C-c C-n to the start of the next block, and both know the prompt box", async () => {
  await open();
  const inBox = `document.activeElement?.matches("#dock textarea")`;
  const last = await keyOf("The last answer.");
  await press("C-f C-f");
  expect((await point()).at).toBe("al|pha beta gamma delta");
  await press("C-c C-p");
  expect((await point()).at).toBe("|alpha beta gamma delta");
  expect(await selected()).toEqual([await keyOf("alpha beta")]);
  await press("C-c C-p");
  expect((await point()).at).toBe("|First question");
  expect(await selected()).toEqual([await keyOf("First question")]);
  await press("M-f C-c C-n");
  expect((await point()).at).toBe("|alpha beta gamma delta");
  await press("C-c C-n C-c C-n");
  expect((await point()).at).toBe("|The last answer.");
  expect(await selected()).toEqual([last]);
  // After the last block comes the prompt box.
  await press("C-c C-n");
  await until(inBox);
  await type("ab");
  await press("C-c C-n");
  expect(await js<number>("document.activeElement.selectionStart")).toBe(2);
  await press("C-c C-p");
  expect(await js<boolean>(inBox)).toBe(true);
  expect(await js<number>("document.activeElement.selectionStart")).toBe(0);
  await press("C-c C-p");
  await until(`!${inBox}`);
  expect((await point()).at).toBe("|The last answer.");
  expect(await selected()).toEqual([last]);
  await press("RET C-x h Backspace");
});

test("M-p in the prompt box goes to the last prompt, and M-n after the last prompt into the box", async () => {
  await open();
  const inBox = `document.activeElement?.matches("#dock textarea")`;
  await press("RET");
  await until(inBox);
  await press("M-p");
  await until(`!${inBox}`);
  expect(await selected()).toEqual([await keyOf("Second question")]);
  expect((await point()).at).toBe("|Second question. Is it clear? Yes.");
  await press("M-p");
  expect(await selected()).toEqual([await keyOf("First question")]);
  await press("M-n M-n");
  await until(inBox);
  expect(await selected()).toEqual([await keyOf("Second question")]);
});

test("each M-w in a block's text goes to the kill ring, so C-y in the prompt box puts the last copy in and M-y the one before", async () => {
  await open();
  const inBox = `document.activeElement?.matches("#dock textarea")`;
  await press("C-SPC M-f M-w");
  await untilClipboard("alpha");
  await press("C-f C-SPC M-f M-w");
  await untilClipboard("beta");
  // A copy of the whole block goes there too.
  await press("n w w");
  await untilClipboard("Second question. Is it clear? Yes.");
  await press("RET");
  await until(inBox);
  const box = () => js<string>("document.activeElement.value");
  await press("C-y");
  await until(`document.activeElement.value !== ""`);
  expect(await box()).toBe("Second question. Is it clear? Yes.");
  await press("M-y");
  expect(await box()).toBe("beta");
  await press("M-y");
  expect(await box()).toBe("alpha");
  await press("C-x h Backspace");
});

test("leaving a conversation and returning preserves a block text selection and the prompt box selection without selecting all text", async () => {
  await open();
  const inBox = `document.activeElement?.matches("#dock textarea")`;
  const boxRange = () =>
    js<[string, number, number, string]>(
      `(() => { const t = document.querySelector("#dock textarea"); return [t.value, t.selectionStart, t.selectionEnd, t.selectionDirection]; })()`,
    );

  // 1. Prompt box cursor (no selection) stays across buffer navigation without selecting all text.
  await press("RET");
  await until(inBox);
  await type("hello world");
  await press("C-b C-b C-b");
  expect((await boxRange()).slice(0, 3)).toEqual(["hello world", 8, 8]);
  await press("C-x b");
  await until(`document.getElementById("palette").open`);
  await type("Overview");
  await press("RET");
  await until(`!!document.querySelector(".buffer.overview")`);
  await press("C-x <left>");
  await until(`!!${blockWith("alpha beta")}`);
  await until(inBox);
  expect((await boxRange()).slice(0, 3)).toEqual(["hello world", 8, 8]);

  // 2. Prompt box selection (backward) stays across buffer navigation.
  await js(
    `document.querySelector("#dock textarea").setSelectionRange(2, 7, "backward")`,
  );
  await press("C-x <right>");
  await until(`!!document.querySelector(".buffer.overview")`);
  await press("C-x <left>");
  await until(`!!${blockWith("alpha beta")}`);
  await until(inBox);
  expect(await boxRange()).toEqual(["hello world", 2, 7, "backward"]);

  // 3. Selecting text in a conversation block stays when visiting the prompt box and coming back,
  // and stays when navigating away to the overview (q) and returning (C-x <left>).
  // s-p leaves the prompt box while keeping its selection.
  await press("s-p");
  await until(`!${inBox}`);
  await press("M-< n");
  expect(await selected()).toEqual([await keyOf("alpha beta")]);
  await press("C-SPC M-f M-f");
  expect(await point()).toEqual({
    at: "alpha beta| gamma delta",
    region: "alpha beta",
    cursor: true,
  });
  // Going to the prompt box keeps the prompt selection, and s-p brings the block selection back.
  await press("RET");
  await until(inBox);
  expect(await boxRange()).toEqual(["hello world", 2, 7, "backward"]);
  await press("s-p");
  await until(`!${inBox}`);
  await until(`String(getSelection()) === "alpha beta"`);
  expect(await point()).toEqual({
    at: "alpha beta| gamma delta",
    region: "alpha beta",
    cursor: true,
  });
  // Leaving to the overview (q) and coming back (C-x <left>) preserves the block selection
  // and does not steal focus into the prompt box; the prompt box also kept its own selection.
  await press("q");
  await until(`!!document.querySelector(".buffer.overview")`);
  await press("C-x <left>");
  await until(`!!${blockWith("alpha beta")}`);
  await until(`String(getSelection()) === "alpha beta"`);
  expect(await js<boolean>(inBox)).toBe(false);
  expect(await point()).toEqual({
    at: "alpha beta| gamma delta",
    region: "alpha beta",
    cursor: true,
  });
  // The mark stayed active too, so another move extends the restored selection.
  await press("M-f");
  expect(await point()).toEqual({
    at: "alpha beta gamma| delta",
    region: "alpha beta gamma",
    cursor: true,
  });
  // Backward selection via C-x b (palette) also preserves direction.
  await press("C-x C-x");
  expect(await point()).toEqual({
    at: "|alpha beta gamma delta",
    region: "alpha beta gamma",
    cursor: true,
  });
  await press("C-x b");
  await until(`document.getElementById("palette").open`);
  await type("Overview");
  await press("RET");
  await until(`!!document.querySelector(".buffer.overview")`);
  await press("C-x <left>");
  await until(`!!${blockWith("alpha beta")}`);
  await until(`String(getSelection()) === "alpha beta gamma"`);
  expect(await point()).toEqual({
    at: "|alpha beta gamma delta",
    region: "alpha beta gamma",
    cursor: true,
  });
  // Entering the prompt box still has its earlier selection, not the whole draft.
  await press("RET");
  await until(inBox);
  expect(await boxRange()).toEqual(["hello world", 2, 7, "backward"]);
  await press("C-x h Backspace");

  // 4. A mouse-style selection (without active mark) while following the bottom
  // also stays across leaving and returning.
  await press("s-p");
  await until(`!${inBox}`);
  await press("M->");
  await js(`(() => {
    const p = ${blockWith("The last answer.")}.querySelector(".markdown p");
    getSelection().setBaseAndExtent(p.firstChild, 4, p.firstChild, 15);
  })()`);
  expect((await point()).region).toBe("last answer");
  await press("q");
  await until(`!!document.querySelector(".buffer.overview")`);
  await press("C-x <left>");
  await until(`!!${blockWith("The last answer.")}`);
  await until(`String(getSelection()) === "last answer"`);
  expect(await js<boolean>(inBox)).toBe(false);
  expect(await point()).toEqual({
    at: "The last answer|.",
    region: "last answer",
    cursor: true,
  });
});

// It runs last, since its reply changes which blocks the others select.
test("RET follows the link at the cursor, and goes to the prompt box elsewhere, also on a link where the cursor only rests", async () => {
  appendFileSync(
    join(CLAUDE_DIR, "projects", "-tmp", `${conversation}.jsonl`),
    prompt("Where?") +
      reply("See [the docs](https://example.com/docs) there.") +
      prompt("And?") +
      reply("[Start](https://example.com/start) of it."),
  );
  const inBox = `document.activeElement?.matches("#dock textarea")`;
  await load(page);
  await until(`!!${blockWith("Start of it.")}`);
  await until(inBox);
  // The link's click goes nowhere but into window.followed.
  await js(`window.addEventListener("click", (e) => {
    const link = e.target.closest?.("a[href]");
    if (!link) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    window.followed = link.href;
  }, true)`);
  // A block that starts with a link: after a move by blocks, RET still goes
  // to the prompt box, also when the cursor comes back from there.
  await press("ESC M-> p n");
  expect((await point()).at).toBe("|Start");
  await press("RET");
  await until(inBox);
  await press("ESC");
  await until(`!${inBox}`);
  await press("RET");
  await until(inBox);
  expect(await js<string | undefined>("window.followed")).toBeUndefined();
  // s-p from the prompt box is a step into the blocks: RET follows the link.
  await press("s-p");
  await until(`!${inBox}`);
  expect((await point()).at).toBe("|Start");
  await press("RET");
  expect(await js<string>("window.followed")).toBe("https://example.com/start");
  await js("window.followed = undefined");
  await press("ESC C-f");
  expect((await point()).at).toBe("S|tart");
  await press("RET");
  expect(await js<string>("window.followed")).toBe("https://example.com/start");
  // A key that brings the cursor back to the block's start: RET follows
  // the link there too.
  await js("window.followed = undefined");
  await press("C-b");
  expect((await point()).at).toBe("|Start");
  await press("RET");
  expect(await js<string>("window.followed")).toBe("https://example.com/start");
  await press("p p M-f M-f");
  expect((await point()).at).toBe("the| docs");
  await press("RET");
  expect(await js<string>("window.followed")).toBe("https://example.com/docs");
  await press("C-e");
  expect((await point()).at).toBe(" there.|");
  await press("RET");
  await until(inBox);
});

// After the link check, whose replies it adds to.
test("after a scroll that left the cursor behind, its next key starts at the first text in view", async () => {
  const long = Array.from({ length: 80 }, (_, i) => `para ${i}`).join("\n\n");
  appendFileSync(
    join(CLAUDE_DIR, "projects", "-tmp", `${conversation}.jsonl`),
    prompt("More?") + reply(long),
  );
  await load(page);
  await until(`!!${blockWith("para 79")}`);
  await until(`document.activeElement?.matches("#dock textarea")`);
  await press("ESC M-<");
  expect((await point()).at).toBe("|First question");
  await js(`${SCROLLER}.scrollTop = ${SCROLLER}.scrollHeight`);
  const top = await js<number>(`${SCROLLER}.scrollTop`);
  expect(top).toBeGreaterThan(500);
  await press("C-n");
  expect((await point()).at).toMatch(/^\|?para \d+/);
  expect(await selected()).toEqual([await keyOf("para 79")]);
  expect(
    Math.abs((await js<number>(`${SCROLLER}.scrollTop`)) - top),
  ).toBeLessThan(100);
  // M-v in the prompt box scrolls the conversation a screen up, and the box keeps the keys.
  await press("RET");
  await until(`document.activeElement?.matches("#dock textarea")`);
  const from = await js<number>(`${SCROLLER}.scrollTop`);
  await press("M-v");
  expect(await js<number>(`${SCROLLER}.scrollTop`)).toBeLessThan(from - 100);
  expect(
    await js<boolean>(`document.activeElement?.matches("#dock textarea")`),
  ).toBe(true);
});

// After the checks above, whose replies it adds to.
test("C-p goes up from a prompt whose view folds above its text", async () => {
  appendFileSync(
    join(CLAUDE_DIR, "projects", "-tmp", `${conversation}.jsonl`),
    reply("Before the view.") +
      prompt(
        '<ama-view>\n{"windows":{"a":1}}\n</ama-view>\n\nTell the agent.',
      ) +
      reply("After the view."),
  );
  await load(page);
  await until(`!!${blockWith("After the view.")}`);
  await until(`document.activeElement?.matches("#dock textarea")`);
  await press("ESC M-> p");
  expect((await point()).at).toBe("|Tell the agent.");
  // Chrome lands on the fold's summary as an element, and from the
  // summary's text it moves up nowhere, so the page goes on itself. The
  // column follows the summary's indent, so only the text counts here.
  const seen: string[] = [];
  for (const key of ["C-p", "C-p", "C-n", "C-n"]) {
    await press(key);
    seen.push((await point()).at.replace("|", ""));
  }
  expect(seen).toEqual([
    "view · 1 window",
    "Before the view.",
    "view · 1 window",
    "Tell the agent.",
  ]);
  expect(await selected()).toEqual([await keyOf("Tell the agent.")]);
  await press("C-p C-p");
  expect(await selected()).toEqual([await keyOf("Before the view.")]);
  expect((await point()).cursor).toBe(true);
});

// After the checks above, for the long reply that they added.
test("the page follows the bottom again once a move goes into the prompt box, or the box takes the keys at the bottom", async () => {
  const file = join(CLAUDE_DIR, "projects", "-tmp", `${conversation}.jsonl`);
  const inBox = `document.activeElement?.matches("#dock textarea")`;
  const gap = () =>
    js<number>(
      `${SCROLLER}.scrollHeight - ${SCROLLER}.scrollTop - ${SCROLLER}.clientHeight`,
    );
  const long = (name: string) =>
    Array.from({ length: 40 }, (_, i) => `${name} ${i}`).join("\n\n");
  /** A new long reply comes, and the view is at the bottom after it. */
  const follows = async (name: string) => {
    appendFileSync(file, prompt(`Ask ${name}`) + reply(long(name)));
    await until(`!!${blockWith(`${name} 39`)}`);
    await until(
      `${SCROLLER}.scrollHeight - ${SCROLLER}.scrollTop - ${SCROLLER}.clientHeight < 40`,
    );
  };
  await load(page);
  await until(`!!${blockWith("After the view.")}`);
  await until(inBox);
  await follows("one");
  // A move by blocks goes up and stops the following. C-c C-n then goes
  // down again, and after the last block into the box.
  await press("ESC p C-c C-n");
  expect(await gap()).toBeGreaterThan(200);
  await press("C-c C-n");
  await until(inBox);
  expect(await gap()).toBeLessThan(40);
  await follows("two");
  // M-n after the last prompt goes into the box too.
  await press("M-p");
  await until(`!${inBox}`);
  expect(await gap()).toBeGreaterThan(200);
  await press("M-n");
  await until(inBox);
  expect(await gap()).toBeLessThan(40);
  await follows("three");
  // C-v pages to the bottom, which starts no following by itself. RET there does.
  await press("ESC M-<");
  for (let i = 0; i < 60 && (await gap()) >= 40; i++) await press("C-v");
  expect(await gap()).toBeLessThan(40);
  await press("RET");
  await until(inBox);
  await follows("four");
});

// It adds a reply, so it runs after the checks above.
test("C-n goes down line by line through a paragraph whose lines start with code, and never jumps into the prompt box", async () => {
  // Words and code of many lengths, so that some line wraps before code:
  // Chrome then puts the cursor at the end of the text before the code.
  const words = Array.from(
    { length: 90 },
    (_, i) => `${"w".repeat(1 + (i % 7))} \`${"c".repeat(2 + (i % 5))}\``,
  ).join(" ");
  appendFileSync(
    join(CLAUDE_DIR, "projects", "-tmp", `${conversation}.jsonl`),
    prompt("Wrap?") + reply(`${words}\n\nThe end of it.`),
  );
  await load(page);
  await until(`!!${blockWith("The end of it.")}`);
  await until(`document.activeElement?.matches("#dock textarea")`);
  await press("ESC M-> C-c C-p");
  const step = () =>
    js<{ box: boolean; top: number; text: string; atEnd: boolean }>(`(() => {
      const s = getSelection();
      const n = s.focusNode;
      const view = ${SCROLLER};
      return {
        box: !!document.activeElement?.matches("#dock textarea"),
        top: document.querySelector(".point").getBoundingClientRect().top + view.scrollTop,
        text: n?.nodeValue ?? "",
        atEnd: n?.nodeType === 3 && s.focusOffset === n.length,
      };
    })()`);
  const steps = [await step()];
  for (let i = 0; i < 40 && steps.at(-1)?.text !== "The end of it."; i++) {
    await press("C-n");
    steps.push(await step());
  }
  expect(steps.at(-1)?.text).toBe("The end of it.");
  expect(steps.length).toBeGreaterThan(4);
  expect(steps.some((s) => s.box)).toBe(false);
  // Each step is a line lower, also in the cursor that the page draws.
  for (let i = 1; i < steps.length; i++)
    expect(steps[i]?.top).toBeGreaterThan((steps[i - 1]?.top ?? 0) + 5);
  // The case under test came up: a line that starts with code.
  expect(steps.some((s) => s.atEnd)).toBe(true);
  // From the last line of the last block, C-n goes into the box.
  await press("C-n");
  await until(`document.activeElement?.matches("#dock textarea")`);
});

// Uses the long 80-paragraph reply added earlier, so it runs after it.
test("C-l during isearch recenters the current match line through center, top, and bottom without ending the search", async () => {
  await load(page);
  await until(`!!${blockWith("para 79")}`);
  await until(`document.activeElement?.matches("#dock textarea")`);
  await press("ESC M-<");
  const place = () =>
    js<string>(`(() => {
      const box = getSelection().getRangeAt(0).getBoundingClientRect();
      const view = ${SCROLLER};
      const top = Math.max(
        view.getBoundingClientRect().top,
        document.querySelector("header").getBoundingClientRect().bottom,
      );
      const bottom =
        view.getBoundingClientRect().top +
        view.clientHeight -
        document.getElementById("dock").offsetHeight;
      const near = (a, b) => Math.abs(a - b) <= 2;
      if (near((box.top + box.bottom) / 2, (top + bottom) / 2)) return "center";
      if (near(box.top, top + 40)) return "top";
      if (near(box.bottom, bottom - 40)) return "bottom";
      return \`at \${box.top}..\${box.bottom} in \${top}..\${bottom}\`;
    })()`);
  await press("C-s");
  await type("para 40");
  expect(await point()).toMatchObject({ at: "para 40|", region: "para 40" });
  expect(await text("#echo")).toBe("I-search: para 40");
  // C-l cycles center -> top -> bottom -> center on the match line while keeping isearch active.
  for (const want of ["center", "top", "bottom", "center"]) {
    await press("C-l");
    expect(await place()).toBe(want);
    expect(await text("#echo")).toBe("I-search: para 40");
    expect(await point()).toMatchObject({ at: "para 40|", region: "para 40" });
  }
  // Stepping to another match still works (isearch never stopped) and resets C-l to center.
  await press("C-l");
  expect(await place()).toBe("top");
  await press("Backspace Backspace");
  await type("50");
  expect(await point()).toMatchObject({ at: "para 50|", region: "para 50" });
  expect(await text("#echo")).toBe("I-search: para 50");
  await press("C-l");
  expect(await place()).toBe("center");
  // Ending at bottom keeps the match where C-l placed it without jumping.
  // The line's place tells, not scrollTop: blocks that render late move
  // scrollTop through the browser's scroll anchoring, but not the line.
  await press("C-l C-l");
  expect(await place()).toBe("bottom");
  const lineTop = () =>
    js<number>(
      "getSelection().focusNode.parentElement.getBoundingClientRect().top",
    );
  const beforeRet = await lineTop();
  await press("RET");
  expect(await text("#echo")).toBe("");
  expect(await point()).toMatchObject({
    at: "para 50|",
    region: "",
    cursor: true,
  });
  expect(Math.abs((await lineTop()) - beforeRet)).toBeLessThanOrEqual(2);
});

// Uses the long 80-paragraph reply added earlier, so it runs after it.
test("C-M-, and C-M-. step cursor through top, center, and bottom of visible area without scrolling in blocks and text fields", async () => {
  await load(page);
  await until(`!!${blockWith("para 79")}`);
  await until(`document.activeElement?.matches("#dock textarea")`);
  await press("ESC");
  // Scroll into the middle of the long 80-paragraph reply so both above and
  // below have plenty of off-screen content.
  await js(`(() => {
    const p = [...document.querySelectorAll(".entry p")].find((el) => el.textContent === "para 40");
    const view = ${SCROLLER};
    const top = Math.max(
      view.getBoundingClientRect().top,
      document.querySelector("header").getBoundingClientRect().bottom,
    );
    const bottom =
      view.getBoundingClientRect().top +
      view.clientHeight -
      document.getElementById("dock").offsetHeight;
    const box = p.getBoundingClientRect();
    view.scrollTop += (box.top + box.bottom - top - bottom) / 2;
  })()`);
  const readBlockCursor = () =>
    js<{
      scrollTop: number;
      lineTop: number;
      lineBottom: number;
      areaTop: number;
      areaBottom: number;
      text: string;
      offset: number;
      region: string;
    }>(`(() => {
      const view = ${SCROLLER};
      const areaTop = Math.max(
        view.getBoundingClientRect().top,
        document.querySelector("header").getBoundingClientRect().bottom,
      );
      const areaBottom =
        view.getBoundingClientRect().top +
        view.clientHeight -
        document.getElementById("dock").offsetHeight;
      const cur = document.querySelector(".point");
      const r = cur.getBoundingClientRect();
      const s = getSelection();
      return {
        scrollTop: view.scrollTop,
        lineTop: r.top,
        lineBottom: r.bottom,
        areaTop,
        areaBottom,
        text: s.focusNode?.nodeValue ?? "",
        offset: s.focusOffset,
        region: String(s),
      };
    })()`);

  const startScroll = await js<number>(`${SCROLLER}.scrollTop`);
  // Cursor is currently off-screen below (at the bottom of the conversation).
  // C-M-, brings it to the bottom visible line without scrolling.
  await press("C-M-,");
  const bottom1 = await readBlockCursor();
  expect(bottom1.scrollTop).toBe(startScroll);
  expect(bottom1.lineTop).toBeGreaterThanOrEqual(bottom1.areaTop);
  expect(bottom1.lineBottom).toBeLessThanOrEqual(bottom1.areaBottom + 1);
  expect(bottom1.offset).toBe(0);

  // C-M-, again moves to center, then to top, then stays at top — all without scrolling.
  await press("C-M-,");
  const center1 = await readBlockCursor();
  expect(center1.scrollTop).toBe(startScroll);
  expect(center1.lineTop).toBeLessThan(bottom1.lineTop - 20);

  await press("C-M-,");
  const top1 = await readBlockCursor();
  expect(top1.scrollTop).toBe(startScroll);
  expect(top1.lineTop).toBeLessThan(center1.lineTop - 20);
  expect(top1.lineTop).toBeGreaterThanOrEqual(top1.areaTop);

  // Pressing C-M-, at the top stays at the top without scrolling.
  await press("C-M-,");
  const topAgain = await readBlockCursor();
  expect(topAgain.scrollTop).toBe(startScroll);
  expect(topAgain.text).toBe(top1.text);

  // C-M-. steps back down: top -> center -> bottom -> stays at bottom, without scrolling.
  await press("C-M-.");
  const center2 = await readBlockCursor();
  expect(center2.scrollTop).toBe(startScroll);
  expect(center2.text).toBe(center1.text);

  await press("C-M-.");
  const bottom2 = await readBlockCursor();
  expect(bottom2.scrollTop).toBe(startScroll);
  expect(bottom2.text).toBe(bottom1.text);

  await press("C-M-.");
  const bottomAgain = await readBlockCursor();
  expect(bottomAgain.scrollTop).toBe(startScroll);
  expect(bottomAgain.text).toBe(bottom1.text);

  // With an active mark (C-SPC), C-M-, selects up to the center without scrolling.
  await press("C-SPC");
  const afterMarkScroll = await js<number>(`${SCROLLER}.scrollTop`);
  await press("C-M-,");
  const marked = await readBlockCursor();
  expect(marked.scrollTop).toBe(afterMarkScroll);
  expect(marked.lineTop).toBeLessThan(bottom1.lineTop - 20);
  expect(marked.region.length).toBeGreaterThan(10);
  await press("C-g");

  // Now test inside the prompt box (OverType textarea), scrolled in the middle.
  await press("RET");
  await until(`document.activeElement?.matches("#dock textarea")`);
  await js(`(() => {
    const box = document.querySelector("#dock textarea");
    box.value = Array.from({ length: 40 }, (_, i) => "line " + String(i).padStart(2, "0")).join("\\n");
    box.dispatchEvent(new Event("input", { bubbles: true }));
  })()`);
  await until(
    `document.querySelector("#dock textarea").scrollHeight > document.querySelector("#dock textarea").clientHeight + 40`,
  );
  // Scroll the textarea to the middle and put the cursor near the top visible line.
  await js(`(() => {
    const box = document.querySelector("#dock textarea");
    const preview = box.closest(".overtype-wrapper").querySelector(".overtype-preview");
    box.scrollTop = Math.round((box.scrollHeight - box.clientHeight) / 2);
    preview.scrollTop = box.scrollTop;
    box.setSelectionRange(0, 0);
  })()`);
  // Wait a tick for any selectionchange/scroll sync, then restore mid-scroll without moving cursor.
  const boxScroll = await js<number>(`(() => {
    const box = document.querySelector("#dock textarea");
    const preview = box.closest(".overtype-wrapper").querySelector(".overtype-preview");
    const mid = Math.round((box.scrollHeight - box.clientHeight) / 2);
    box.scrollTop = mid;
    preview.scrollTop = mid;
    return box.scrollTop;
  })()`);
  const boxState = () =>
    js<{ scrollTop: number; line: number; col: number }>(`(() => {
      const box = document.querySelector("#dock textarea");
      const before = box.value.slice(0, box.selectionStart);
      const lines = before.split("\\n");
      return {
        scrollTop: box.scrollTop,
        line: lines.length - 1,
        col: lines.at(-1).length,
      };
    })()`);

  // Cursor is at line 0 (off-screen above). C-M-. moves to top visible line without scrolling.
  await press("C-M-.");
  // Give selectionchange handler a turn to fire so we verify it does not scroll.
  await new Promise((r) => setTimeout(r, 30));
  const fTop = await boxState();
  expect(fTop.scrollTop).toBe(boxScroll);
  expect(fTop.line).toBeGreaterThan(2);
  expect(fTop.col).toBe(0);

  // C-M-. -> center visible line, then -> bottom visible line, without scrolling.
  await press("C-M-.");
  await new Promise((r) => setTimeout(r, 30));
  const fCenter = await boxState();
  expect(fCenter.scrollTop).toBe(boxScroll);
  expect(fCenter.line).toBeGreaterThan(fTop.line);
  expect(fCenter.col).toBe(0);

  await press("C-M-.");
  await new Promise((r) => setTimeout(r, 30));
  const fBottom = await boxState();
  expect(fBottom.scrollTop).toBe(boxScroll);
  expect(fBottom.line).toBeGreaterThan(fCenter.line);
  expect(fBottom.col).toBe(0);

  // C-M-, steps back up: bottom -> center -> top, without scrolling.
  await press("C-M-,");
  await new Promise((r) => setTimeout(r, 30));
  const fCenterBack = await boxState();
  expect(fCenterBack.scrollTop).toBe(boxScroll);
  expect(fCenterBack.line).toBe(fCenter.line);

  await press("C-M-,");
  await new Promise((r) => setTimeout(r, 30));
  const fTopBack = await boxState();
  expect(fTopBack.scrollTop).toBe(boxScroll);
  expect(fTopBack.line).toBe(fTop.line);
});
