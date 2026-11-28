// Browser check of avy on the conversation page (BRIEF.org, "Avy";
// src/page/avy-ui.ts), in headless Chrome. Run it with `just keys`.
//
// It starts a session with one fake agent (test/fake-session.ts), whose
// Claude conversation the check writes: two prompts and two replies. The
// session's config.yaml sets avy's keys and its background. The check starts
// avy from the list, from the cursor in a block's text, and from the prompt
// box, and jumps by a label into a block and into the prompt box. An action's
// key before the label copies, marks, kills, yanks, zaps, or teleports. C-'
// in a search labels its matches, and C-u C-SPC goes back. It stops only its
// own units.

import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { AgentsJson } from "../src/view/view.ts";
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
  untilClipboard,
} from "./browser.ts";
import { CHECK_MS, fakeSession, waitFor } from "./fake-session.ts";

const session = fakeSession("avy");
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

let dashboard: Awaited<ReturnType<typeof startTestDashboard>> | undefined;
let page = "";

beforeAll(async () => {
  session.start();
  const workspace = await session.workspace("avy", "avy", "/tmp");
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
      reply("alpha beta gamma delta\n\n```\nline one\nline two\n```") +
      prompt("Second question") +
      reply("The last answer."),
  );
  await Bun.write(
    join(session.dir, "config.yaml"),
    "avy:\n  keys: jkl\n  background: true\n",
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

const BOX = `document.querySelector("#dock textarea")`;
/** The block whose text holds `words`, as a JS expression. */
const blockWith = (words: string) =>
  `[...document.querySelectorAll("#entries > .entry")].find((b) => b.textContent.includes(${JSON.stringify(words)}))`;

/** The cursor in the blocks: its text node with | at it, and whether the page draws it. */
const point = () =>
  js<{ at: string; cursor: boolean }>(`(() => {
    const s = getSelection();
    const text = s.focusNode?.nodeValue;
    return {
      at: text == null ? "" : text.slice(0, s.focusOffset) + "|" + text.slice(s.focusOffset),
      cursor: !document.querySelector(".point").hidden,
    };
  })()`);
/** The prompt box: whether it has the focus, and its text with | at the cursor. */
const box = () =>
  js<{ focus: boolean; at: string }>(`(() => {
    const box = ${BOX};
    return {
      focus: document.activeElement === box,
      at: box.value.slice(0, box.selectionStart) + "|" + box.value.slice(box.selectionStart),
    };
  })()`);
/** What avy shows: the labels, the count of marked matches, and whether the veil dims the window. */
const marks = () =>
  js<{
    labels: string[];
    matches: number;
    veil: boolean;
    shown: boolean;
  }>(`(() => {
    const layer = document.getElementById("avy");
    return {
      labels: [...layer.querySelectorAll(".label")].map((l) => l.textContent),
      matches: layer.querySelectorAll(".match").length,
      veil: !!layer.querySelector(".veil"),
      shown: !layer.hidden,
    };
  })()`);

/** Opens the conversation with config.yaml's avy keys, the prompt box with `draft`, and the keys in the list, on the first reply. */
async function open(draft = "") {
  await load(page);
  await until(`!!${blockWith("The last answer.")}`);
  await until(`document.activeElement === ${BOX}`);
  await until(
    `JSON.parse(localStorage.getItem("herdr-dashboard-view") ?? "{}").avy?.keys === "jkl"`,
  );
  if (draft) await type(draft);
  await press("ESC p p");
}

test("C-' marks the matches of the typed characters, RET labels them, and a label's key puts the cursor at its match", async () => {
  await open();
  await press("C-'");
  expect(await text("#echo")).toBe("char: ");
  await type("line");
  expect(await text("#echo")).toBe("char: line");
  expect(await marks()).toEqual({
    labels: [],
    matches: 2,
    veil: false,
    shown: true,
  });
  await press("RET");
  expect(await marks()).toEqual({
    labels: ["j", "k"],
    matches: 0,
    veil: true,
    shown: true,
  });
  // A key that is no label keeps the labels.
  await press("q");
  expect(await text("#echo")).toBe("No such candidate: q");
  await press("k");
  expect((await marks()).shown).toBe(false);
  expect(await point()).toEqual({
    at: "line one\n|line two\n",
    cursor: true,
  });
});

test("after a pause the only match takes the cursor, more matches than keys get longer labels, and C-g quits", async () => {
  await open();
  await press("C-'");
  await type("gam");
  await until(`getSelection().focusOffset === 11`);
  expect((await point()).at).toBe("alpha beta |gamma delta");
  // Backspace takes a character back.
  await press("C-'");
  await type("ez");
  expect((await marks()).matches).toBe(0);
  await press("Backspace");
  const count = (await marks()).matches;
  expect(count).toBeGreaterThan(3);
  await press("RET");
  const { labels } = await marks();
  expect(labels.length).toBe(count);
  expect(labels.some((label) => label.length > 1)).toBe(true);
  // The first key of a longer label leaves the labels that start with it, less that key.
  const long = labels.find((label) => label.length > 1) ?? "";
  await press(long[0] ?? "");
  const left = (await marks()).labels;
  expect(left).toEqual(
    labels.filter((l) => l.startsWith(long[0] ?? "")).map((l) => l.slice(1)),
  );
  await press("C-g");
  expect((await marks()).shown).toBe(false);
  expect((await point()).at).toBe("alpha beta |gamma delta");
  // No match ends it.
  await press("C-'");
  await type("zzz");
  await press("RET");
  expect(await text("#echo")).toBe("zero candidates");
  expect((await marks()).shown).toBe(false);
});

test("the matches are in the blocks and in the prompt box, and a pick goes into either from the other", async () => {
  await open("some alpha here");
  await press("C-'");
  await type("alpha");
  await press("RET");
  expect((await marks()).labels).toEqual(["j", "k"]);
  // From the list into the prompt box.
  await press("k");
  expect(await box()).toEqual({ focus: true, at: "some |alpha here" });
  // From the prompt box into a block, where the cursor then shows.
  await press("C-'");
  await type("alpha");
  await press("RET");
  expect((await marks()).labels).toEqual(["j", "k"]);
  await press("j");
  expect((await box()).focus).toBe(false);
  expect(await point()).toEqual({
    at: "|alpha beta gamma delta",
    cursor: true,
  });
  // From the prompt box to a place in it, with its text as it is.
  await press("RET");
  expect((await box()).focus).toBe(true);
  await press("C-'");
  await type("her");
  await press("RET");
  expect(await box()).toEqual({ focus: true, at: "some alpha |here" });
});

test("C-; labels the matches before the cursor, and the chord p n those after it", async () => {
  await open("one two one");
  // Without a cursor, the selected block's start parts the text: "The last
  // answer." of the selected block lies after it, and the code's lines before.
  await press("n n C-;");
  await type("li");
  expect((await marks()).labels).toEqual(["j", "k"]);
  await press("C-g C-;");
  await type("la");
  expect(await text("#echo")).toBe("zero candidates");
  await press("C-;");
  await type("li");
  await press("k");
  expect(await point()).toEqual({
    at: "line one\n|line two\n",
    cursor: true,
  });
  // In the prompt box, the cursor parts its text, and the blocks lie before it.
  await press("RET");
  await press("C-a M-f");
  expect((await box()).at).toBe("one| two one");
  await press("p");
  await press("n");
  expect(await text("#echo")).toBe("char: ");
  expect((await box()).at).toBe("one| two one");
  await type("on");
  expect((await marks()).shown).toBe(false);
  expect(await box()).toEqual({ focus: true, at: "one two |one" });
  await press("C-;");
  await type("on");
  // "one" before the cursor in the box, and in the blocks: "one" of the code, and the two of "Second question".
  expect((await marks()).labels.length).toBeGreaterThan(2);
  await press("ESC");
  expect((await marks()).shown).toBe(false);
  expect(await box()).toEqual({ focus: true, at: "one two |one" });
});

test("before a label, w copies the symbol at the match and m marks it, and a block's text takes no kill", async () => {
  await open();
  await js(`navigator.clipboard.writeText("")`);
  const avy = async (keys: string) => {
    await press("C-'");
    await type("li");
    await press(`RET ${keys}`);
  };
  await avy("w");
  expect((await marks()).labels).toEqual(["j", "k"]);
  expect(await text("#echo")).toBe("copy");
  await press("k");
  await untilClipboard("line");
  expect(await text("#echo")).toBe("Copied: line");
  // The copy leaves the cursor where it was.
  expect((await point()).at).toBe("|alpha beta gamma delta");
  await avy("m j");
  expect(await point()).toEqual({ at: "line| one\nline two\n", cursor: true });
  expect(await js<string>("String(getSelection())")).toBe("line");
  await avy("x k");
  expect(await text("#echo")).toBe("This text cannot change");
  expect(await js<string>(`${blockWith("line two")}.textContent`)).toContain(
    "line two",
  );
});

test("y and Y put the match's symbol and its line into the prompt box at its cursor", async () => {
  await open("say ");
  await press("RET");
  expect(await box()).toEqual({ focus: true, at: "say |" });
  await press("C-'");
  await type("li");
  await press("RET y k");
  expect(await box()).toEqual({ focus: true, at: "say line|" });
  // The box now holds a match too, the last one.
  await press("C-'");
  await type("li");
  await press("RET");
  expect((await marks()).labels).toEqual(["j", "k", "l"]);
  await press("Y j");
  expect(await box()).toEqual({ focus: true, at: "say lineline one|" });
  // From the list, no text takes the yank.
  await press("ESC C-'");
  await type("li");
  await press("RET y j");
  expect(await text("#echo")).toBe("The cursor is in no text that can change");
});

test("in the prompt box, x and X kill at the match, T moves the match's symbol to the cursor, and z kills up to the match", async () => {
  await open("aa bb aa bb aa");
  await press("RET");
  const avy = async (typed: string, keys: string) => {
    await press("C-'");
    await type(typed);
    await press(`RET ${keys}`);
    return (await box()).at;
  };
  // X kills the second bb and leaves the cursor there.
  expect(await avy("bb", "X k")).toBe("aa bb aa | aa");
  // x kills the first aa, and the cursor stays with its text.
  expect(await avy("aa", "x j")).toBe(" bb aa | aa");
  // T takes the last aa to the cursor.
  expect(await avy("aa", "T k")).toBe(" bb aa aa| ");
  // z kills from the first aa up to the cursor.
  expect(await avy("aa", "z j")).toBe(" bb | ");
  expect((await box()).focus).toBe(true);
});

test("C-' in a search labels the search's matches, and C-u C-SPC goes back to where a pick started", async () => {
  await open("hello");
  await press("C-s");
  await type("line");
  expect(await text("#echo")).toBe("I-search: line");
  await press("C-'");
  expect((await marks()).labels).toEqual(["j", "k"]);
  await press("k");
  expect(await point()).toEqual({
    at: "line one\n|line two\n",
    cursor: true,
  });
  // Back in the blocks: to the search's end, where avy started.
  await press("C-u C-SPC");
  expect((await point()).at).toBe("line| one\nline two\n");
  // The blocks' mark ring holds only that place, so it stays there.
  await press("C-u C-SPC");
  expect((await point()).at).toBe("line| one\nline two\n");
  // From the prompt box into a block, and back into the box.
  await press("RET");
  expect(await box()).toEqual({ focus: true, at: "hello|" });
  await press("C-'");
  await type("gam");
  await press("RET");
  expect((await box()).focus).toBe(false);
  expect((await point()).at).toBe("alpha beta |gamma delta");
  await press("C-u C-SPC");
  expect(await box()).toEqual({ focus: true, at: "hello|" });
});

test("the echo area lists the action keys while the labels show, less the label keys, unless avy.action-help is off", async () => {
  await open();
  await press("C-'");
  await type("li");
  await press("RET");
  const help = (await text("#echo")) ?? "";
  expect(help).toStartWith("A label's keys jump there. Before them:");
  for (const line of ["w Copy it", "T Move it to the cursor", "m Select it"])
    expect(help).toContain(line);
  await press("C-g");
  // A label key is no action key.
  await Bun.write(join(session.dir, "config.yaml"), "avy:\n  keys: jkw\n");
  const saved = (name: string) =>
    `JSON.parse(localStorage.getItem("herdr-dashboard-view") ?? "{}").avy?.${name}`;
  await until(`${saved("keys")} === "jkw"`);
  await press("C-'");
  await type("li");
  await press("RET");
  expect(await text("#echo")).not.toContain("Copy it");
  expect(await text("#echo")).toContain("m Select it");
  await press("C-g");
  await Bun.write(
    join(session.dir, "config.yaml"),
    "avy:\n  keys: jkl\n  action-help: false\n",
  );
  await until(`${saved("actionHelp")} === false`);
  await press("C-'");
  await type("li");
  await press("RET");
  expect((await marks()).labels).toEqual(["j", "k"]);
  expect(await text("#echo")).toBe("");
  await press("C-g");
});
