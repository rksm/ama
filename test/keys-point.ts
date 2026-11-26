// Browser check of the cursor in a block's text (BRIEF.org, "The cursor in a
// block's text"; src/page/point.ts), in headless Chrome. Run it with
// `just keys`.
//
// It starts a session with one fake agent (test/fake-session.ts), whose
// Claude conversation the check writes: two prompts and two replies, the
// first reply with a paragraph, a code block, and a list. The editing keys
// show the cursor in the selected block, move it, also into the next block,
// and select text from the mark, which M-w copies and w > quotes. It stops
// only its own units.

import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { AgentsJson } from "../src/view/view.ts";
import {
  js,
  load,
  press,
  selected,
  startChrome,
  startTestDashboard,
  stopChrome,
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
      prompt("Second question") +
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
  await js(
    `${blockWith("alpha beta")}.click(); ${blockWith("alpha beta")}.scrollIntoView({ block: "nearest" })`,
  );
  await js(`getSelection().removeAllRanges()`);
  expect(await selected()).toEqual([await keyOf("alpha beta")]);
}

test("an editing key shows the cursor in the selected block, and the next ones move it", async () => {
  await open();
  expect((await point()).cursor).toBe(false);
  await press("C-f");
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
});

test("C-SPC sets the mark, the moves select from it, M-w copies, and C-g drops the region and then the cursor", async () => {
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
  await press("C-g");
  expect((await point()).cursor).toBe(false);
  expect(await js<number>(`getSelection().rangeCount`)).toBe(0);
});

test("C-n and C-p move by blocks until the cursor shows, then by lines and into the next block, and n takes the cursor along", async () => {
  await open();
  const [first, second, last] = [
    await keyOf("alpha beta"),
    await keyOf("Second question"),
    await keyOf("The last answer."),
  ];
  await press("C-n");
  expect(await selected()).toEqual([second]);
  expect((await point()).cursor).toBe(false);
  await press("C-p");
  expect(await selected()).toEqual([first]);
  await press("C-f");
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
    "|Second question",
  ]);
  expect(await selected()).toEqual([second]);
  await press("n");
  expect(await selected()).toEqual([last]);
  expect(await point()).toMatchObject({
    at: "|The last answer.",
    cursor: true,
  });
  // The cursor stays inside the blocks.
  await press("C-e C-f");
  expect((await point()).at).toBe("The last answer.|");
});

test("the cursor skips a block's head, and w > quotes the region", async () => {
  await open();
  await press("C-f C-b");
  expect((await point()).at).toBe("First question|");
  expect(await selected()).toEqual([await keyOf("First question")]);
  await press("C-f C-SPC C-e");
  expect((await point()).region).toBe("alpha beta gamma delta");
  await js(`navigator.clipboard.writeText("")`);
  await press("w >");
  await until(`navigator.clipboard.readText().then((t) => t !== "")`);
  expect(await js<string>("navigator.clipboard.readText()")).toEndWith(
    ", reply at " +
      (await js<string>(
        `${blockWith("alpha beta")}.querySelector("time").textContent`,
      )) +
      ":\n\n```quote\nalpha beta gamma delta\n```\n\n",
  );
});
