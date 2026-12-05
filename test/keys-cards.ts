// Browser check of the org notes beside a conversation, as cards
// (ORG-NOTES.org, "Notes beside a conversation"), in headless Chrome. Run it
// with `just keys`.
//
// A test dashboard reads made-up org files from its own notes folder, the
// folder "notes" of its state folder, with notes tied to the fake agent
// "work", whose Claude conversation the check writes. The check sees the
// marks of the ranges, the cards at the heights of their text, the row of
// the notes on the whole conversation above the first block, a card's ten
// lines and all of it with the keys in it, a done note's title, the light
// of a card and its text under the pointer, the keys that move, j to the
// notes page, a window under 1000 px, and a note that another process
// writes into a file while the page is open. It stops only its own units.

import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { appendFileSync, mkdirSync } from "node:fs";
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
  until,
} from "./browser.ts";
import { CHECK_MS, fakeSession, waitFor } from "./fake-session.ts";

const session = fakeSession("cards");
const CLAUDE_DIR = join(session.dir, "claude");
const FOLDER = join(session.dir, "state", "notes");
const workSession = crypto.randomUUID();

setDefaultTimeout(CHECK_MS);

let clock = Date.parse("2026-12-03T07:00:00Z");
const line = (record: object) => {
  clock += 1000;
  return `${JSON.stringify({ timestamp: new Date(clock).toISOString(), ...record })}\n`;
};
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

/** The address of the block that starts the line at `index`: its offset, its place, and its time in base 36. */
const addressOf = (lines: string[], index: number) => {
  const at = Buffer.byteLength(lines.slice(0, index).join(""));
  const time = Date.parse(JSON.parse(lines[index] as string).timestamp);
  return `${at}.0.${time.toString(36)}`;
};

const WORK = [
  prompt("Plan the relay"),
  reply("The relay waits for the token, and then it sends."),
  prompt("And the tests?"),
  reply("The tests run on the fake harness, one by one."),
  prompt("Thanks"),
  reply("Done."),
];
const RELAY = addressOf(WORK, 1);
const TESTS = addressOf(WORK, 3);
const DONE = addressOf(WORK, 5);
// A range counts in the block's rendered text: "the fake harness" is 17-33
// in the reply at TESTS, and "one by one" 35-45.
const tie = (block: string | null, range = "") =>
  `:PROPERTIES:
:ID:       ${crypto.randomUUID().slice(0, 8)}
:AMA_SOURCE: ama:local:work${block ? `#${block}` : ""}
${range ? `:AMA_RANGE: ${range}\n` : ""}:AMA_FROM: reply · work
:END:`;

/** Fourteen steps, so that the card leaves out the last ones (D32). */
const STEPS = Array.from({ length: 14 }, (_, k) => `- Step ${k + 1}`).join(
  "\n",
);

const RELAY_FILE = `#+TITLE: Relay

* The relay as a whole
${tie(null)}
What the relay is for.
* TODO Check the harness                                              :tests:
${tie(TESTS, "17-33")}
${STEPS}
* One at a time
${tie(TESTS, "35-45")}
Why not in parallel?
* DONE The token
CLOSED: [2026-12-03 Thu 08:00]
${tie(RELAY)}
The token comes first.
* A range that is gone
${tie(DONE, "200-210")}
The reply was longer once.
`;

let dashboard: Awaited<ReturnType<typeof startTestDashboard>> | undefined;
let base = "";

/** Gives the page a window of this width, and waits until it rendered twice. */
async function setWidth(width: number) {
  await cdp("Emulation.setDeviceMetricsOverride", {
    width,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await js(
    "new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))",
  );
}

beforeAll(async () => {
  session.start();
  const workspace = await session.workspace("cards", "cards", "/tmp");
  await session.agent("work", workspace, {
    folder: "/tmp",
    continue: workSession,
    transcript: { agent: "claude", configDir: CLAUDE_DIR },
  });
  const transcripts = join(CLAUDE_DIR, "projects", "-tmp");
  mkdirSync(transcripts, { recursive: true });
  await Bun.write(join(transcripts, `${workSession}.jsonl`), WORK.join(""));
  mkdirSync(join(FOLDER, "projects"), { recursive: true });
  await Bun.write(join(FOLDER, "projects", "relay.org"), RELAY_FILE);
  dashboard = await startTestDashboard(session);
  base = dashboard.url.href;
  await waitFor(async () => {
    const res = await fetch(new URL("api/agents", base));
    const view = (await res.json()) as AgentsJson;
    return view.groups
      .flatMap((g) => g.agents)
      .some((a) => a.agentId === "work" && a.session?.agent === "claude");
  }, "the agent");
  await startChrome(join(session.dir, "chrome"), dashboard.url.origin);
  await setWidth(1400);
}, 60_000);

afterAll(async () => {
  await stopChrome();
  await dashboard?.stop();
  await session.stop();
}, 30_000);

const entryOf = (address: string) =>
  `document.querySelector('#entries > .entry[data-block="${address}"]')`;
/** The card whose title is `title`. */
const cardOf = (title: string) =>
  `[...document.querySelectorAll(".card")].find((c) => c.querySelector(".org-note-title")?.textContent === ${JSON.stringify(title)})`;
/** The titles of the cards in the page's order. */
const titles = () =>
  js<string[]>(
    `[...document.querySelectorAll(".card")].filter((c) => c.checkVisibility()).map((c) => c.querySelector(".org-note-title").textContent)`,
  );
/** The texts that a highlight holds, sorted. */
const highlighted = (name: string) =>
  js<string[]>(
    `[...(CSS.highlights.get(${JSON.stringify(name)}) ?? [])].map((r) => r.toString()).sort()`,
  );
/** The title of the card with the keys, or null. */
const current = () =>
  js<string | null>(
    `document.querySelector(".card.selected .org-note-title")?.textContent ?? null`,
  );
const top = (expression: string) =>
  js<number>(`(${expression}).getBoundingClientRect().top`);
/** The top of the first line of the text `text` in the block at `address`. */
const textTop = (address: string, text: string) =>
  js<number>(`(() => {
    const node = ${entryOf(address)}.querySelector(".markdown p").firstChild;
    const at = node.data.indexOf(${JSON.stringify(text)});
    const range = document.createRange();
    range.setStart(node, at);
    range.setEnd(node, at + 1);
    return range.getClientRects()[0].top;
  })()`);

/** Selects the conversation's block at `address`, with the keys in the blocks. */
async function selectBlock(address: string) {
  const key = await js<string>(`${entryOf(address)}.dataset.key`);
  // The page opens with the keys in the prompt box.
  await js("document.activeElement?.blur()");
  await press("M->");
  for (
    let i = 0;
    i < 12 &&
    (await js<string>(
      `document.querySelector("#entries > .selected")?.dataset.key`,
    )) !== key;
    i++
  )
    await press("p");
}

/** The cards' titles in the page's order. The TODO words and the tags are marks that CSS draws, without text. */
const ALL = [
  "The relay as a whole",
  "The token",
  "Check the harness",
  "One at a time",
  "A range that is gone",
];

test("a block marks the text of each range, and each note is a card beside its block", async () => {
  await load(new URL("/agents/local/work", base).href);
  await until(`document.querySelectorAll(".card").length === 5`);
  expect(
    await js<boolean>(
      `document.querySelector(".buffer").classList.contains("with-margin")`,
    ),
  ).toBe(true);
  // The range that no longer fits its block's text marks nothing.
  expect(await highlighted("ama-noted")).toEqual([
    "one by one",
    "the fake harness",
  ]);
  expect(await titles()).toEqual(ALL);
  // The TODO word and the tags.
  expect(
    await js<string[]>(
      `[...${cardOf("Check the harness")}.querySelectorAll(".org-note-title [data-mark]")].map((m) => m.dataset.mark)`,
    ),
  ).toEqual(["TODO", "tests"]);
  expect(await js<string>(`document.getElementById("notes").textContent`)).toBe(
    "5 notes",
  );
});

test("a card stands at the height of its text, and cards that would overlap move down", async () => {
  const harness = cardOf("Check the harness");
  const one = cardOf("One at a time");
  const mark = await textTop(TESTS, "the fake harness");
  expect(Math.abs((await top(harness)) - mark)).toBeLessThan(4);
  // "one by one" stands on the same line: its card goes under the first one.
  const bottom = await js<number>(`${harness}.getBoundingClientRect().bottom`);
  expect(await top(one)).toBeGreaterThanOrEqual(bottom);
  expect((await top(one)) - bottom).toBeLessThan(10);
  // The entry is at least as tall as its cards.
  expect(
    await js<number>(`${entryOf(TESTS)}.getBoundingClientRect().bottom`),
  ).toBeGreaterThanOrEqual(
    await js<number>(`${one}.getBoundingClientRect().bottom`),
  );
  // A note on the whole block, and one whose range is gone, stand at the block's top.
  for (const [address, title] of [
    [RELAY, "The token"],
    [DONE, "A range that is gone"],
  ] as const)
    expect(
      Math.abs((await top(cardOf(title))) - (await top(entryOf(address)))),
    ).toBeLessThan(12);
  // Right of the column.
  expect(
    await js<number>(`${harness}.getBoundingClientRect().left`),
  ).toBeGreaterThan(
    await js<number>(
      `${entryOf(TESTS)}.querySelector(".markdown").getBoundingClientRect().right`,
    ),
  );
});

test("the notes on the whole conversation stand in a row above the first block", async () => {
  const card = cardOf("The relay as a whole");
  expect(
    await js<boolean>(`${card}.parentElement.id === "conversation-notes"`),
  ).toBe(true);
  expect(
    await js<number>(`${card}.getBoundingClientRect().bottom`),
  ).toBeLessThanOrEqual(
    await top(`document.querySelector("#entries > .entry")`),
  );
});

test("a card shows its file, about ten lines and how many more, and a done note only its title", async () => {
  const harness = cardOf("Check the harness");
  const step = (n: number) =>
    js<boolean>(
      `[...${harness}.querySelectorAll(".org-li")].find((li) => li.textContent === "Step ${n}")?.checkVisibility() ?? false`,
    );
  expect(await step(9)).toBe(true);
  expect(await step(14)).toBe(false);
  expect(
    await js<string>(`${harness}.querySelector(".card-more").textContent`),
  ).toMatch(/^\d+ more lines$/);
  expect(
    await js<string>(`${harness}.querySelector(".card-file").textContent`),
  ).toBe("projects/relay.org");
  const done = cardOf("The token");
  expect(
    await js<boolean>(
      `[...${done}.querySelectorAll("p")].some((p) => p.checkVisibility())`,
    ),
  ).toBe(false);
  // No heading's ⋯ in a card (O24).
  expect(
    await js<number>(`document.querySelectorAll(".card .org-actions").length`),
  ).toBe(0);
});

test("the pointer over marked text lights its card, and over a card lights its text", async () => {
  const at = await js<{ x: number; y: number }>(`(() => {
    const node = ${entryOf(TESTS)}.querySelector(".markdown p").firstChild;
    const at = node.data.indexOf("fake");
    const range = document.createRange();
    range.setStart(node, at);
    range.setEnd(node, at + 4);
    const r = range.getClientRects()[0];
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`);
  await cdp("Input.dispatchMouseEvent", { type: "mouseMoved", ...at });
  await until(
    `[...document.querySelectorAll(".card.lit .org-note-title")].map((t) => t.textContent).join() === "Check the harness"`,
  );
  const card = await js<{ x: number; y: number }>(`(() => {
    const r = ${cardOf("One at a time")}.getBoundingClientRect();
    return { x: r.left + 20, y: r.top + 10 };
  })()`);
  await cdp("Input.dispatchMouseEvent", { type: "mouseMoved", ...card });
  await waitFor(
    async () => (await highlighted("ama-noted-lit")).join() === "one by one",
    "the card's text lit",
  );
  await cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: 5, y: 5 });
});

test("s-f steps into the card that marks the cursor's text, which shows all of it, and ESC goes back", async () => {
  await selectBlock(TESTS);
  await press("s-f");
  await until(`document.querySelector(".card.selected") !== null`);
  expect(await current()).toBe("Check the harness");
  expect(
    await js<boolean>(
      `[...${cardOf("Check the harness")}.querySelectorAll(".org-li")].every((li) => li.checkVisibility())`,
    ),
  ).toBe(true);
  // The cursor is in the card's text, and moves there.
  await press("C-n");
  expect(
    await js<boolean>(
      `!!getSelection().focusNode?.parentElement?.closest(".card.selected")`,
    ),
  ).toBe(true);
  await press("ESC");
  await until(`document.querySelector(".card.selected") === null`);
  expect(
    await js<string>(
      `document.querySelector("#entries > .selected")?.dataset.block`,
    ),
  ).toBe(TESTS);
});

test("n and p go from card to card in the page's order, and a done card shows all of it with the keys in it", async () => {
  await selectBlock(RELAY);
  await press("C-c n o");
  await until(`document.querySelector(".card.selected") !== null`);
  expect(await current()).toBe("The token");
  expect(
    await js<boolean>(
      `[...${cardOf("The token")}.querySelectorAll("p")].some((p) => p.checkVisibility())`,
    ),
  ).toBe(true);
  for (const [key, title] of [
    ["n", "Check the harness"],
    ["n", "One at a time"],
    ["p", "Check the harness"],
    ["p", "The token"],
    ["p", "The relay as a whole"],
  ] as const) {
    await press(key);
    expect(await current()).toBe(title);
  }
  await press("s-b");
  await until(`document.querySelector(".card.selected") === null`);
});

test("M-. in a card goes to the text that it marks", async () => {
  await selectBlock(TESTS);
  await press("s-f");
  await press("n");
  expect(await current()).toBe("One at a time");
  await press("M-.");
  await until(`document.querySelector(".card.selected") === null`);
  expect(
    await js<string>(
      `(() => { const s = getSelection(); return s.focusNode.data.slice(s.focusOffset); })()`,
    ),
  ).toBe("one by one.");
});

test("C-c n b hides the cards and their marks, and a block with notes says so", async () => {
  await press("C-c n b");
  await until(`document.querySelectorAll(".card").length === 0`);
  expect(await highlighted("ama-noted")).toEqual([]);
  expect(
    await js<string>(
      `${entryOf(TESTS)}.querySelector(".head > .noted").textContent`,
    ),
  ).toBe("2 notes");
  await press("C-c n b");
  await until(`document.querySelectorAll(".card").length === 5`);
});

test("in a window under 1000 px the cards go, the marks stay, and a block with notes on the whole block says noted", async () => {
  await setWidth(900);
  await until(`document.querySelectorAll(".card").length === 0`);
  expect(await highlighted("ama-noted")).toEqual([
    "one by one",
    "the fake harness",
  ]);
  expect(
    await js<string | null>(
      `${entryOf(RELAY)}.querySelector(".head > .noted")?.textContent ?? null`,
    ),
  ).toBe("noted");
  // Its range is gone, so it marks nothing.
  expect(
    await js<string | null>(
      `${entryOf(DONE)}.querySelector(".head > .noted")?.textContent ?? null`,
    ),
  ).toBe("noted");
  expect(
    await js<string | null>(
      `${entryOf(TESTS)}.querySelector(".head > .noted")?.textContent ?? null`,
    ),
  ).toBe(null);
  await setWidth(1400);
  await until(`document.querySelectorAll(".card").length === 5`);
});

test("a note that another process writes into the file shows without a reload", async () => {
  appendFileSync(
    join(FOLDER, "projects", "relay.org"),
    `* Written elsewhere\n${tie(DONE)}\nFrom Emacs.\n`,
  );
  await until(`!!${cardOf("Written elsewhere")}`);
  expect(
    await js<boolean>(
      `${entryOf(DONE)}.contains(${cardOf("Written elsewhere")})`,
    ),
  ).toBe(true);
});

test("j in a card goes to the notes page at the note, and its file's name links there too", async () => {
  await selectBlock(TESTS);
  await press("s-f");
  expect(await current()).toBe("Check the harness");
  await press("j");
  await until(`location.pathname === "/notes"`);
  const hash = await js<Record<string, string>>(
    "Object.fromEntries(new URLSearchParams(location.hash.slice(1)))",
  );
  expect(hash.file).toBe("projects/relay.org");
  expect(hash.heading).toMatch(/^id:/);
  await until(
    `document.querySelector("#rows .row.selected")?.textContent.includes("Check the harness") ?? false`,
  );
});
