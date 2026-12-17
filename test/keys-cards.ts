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
// writes into a file while the page is open. Then the commands of a note in
// its card and its ⋯ menu, with the file's text after each, and the card's
// edit: its accept, an overlap with its marks, the reject with and without
// the question, a change of the note by another process during the edit,
// and a reload during the edit. Then a new note: its draft with the quote
// selected, the note on a block, the file's picker and C-u N, the dropped
// draft, and a reload during a draft. Then the narrow window: the box of a
// note by click and by touch, with a command and an edit in it, the line of
// the notes on the whole conversation, s-f, n, and p, and the capture box
// at 800 and 390 px. Last, the agent closes, and its closed page shows its
// cards, with the commands and the edit. It stops only its own units.

import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { AgentsJson } from "../src/view/view.ts";
import {
  cdp,
  js,
  load,
  press,
  prevented,
  startChrome,
  startTestDashboard,
  stopChrome,
  text,
  type,
  until,
  untilClipboard,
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

/** Where the file-opener of the check's config writes its arguments. */
const EMACS = join(session.dir, "emacs");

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
  // The file-opener is a command that writes its arguments down, in place of Emacs.
  await Bun.write(
    join(session.dir, "config.yaml"),
    `file-opener: "printf '%s\\n' >>${EMACS}"\n`,
  );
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

/**
 * Selects the conversation's block at `address`, with the keys in the
 * blocks: from the last block up. M-> on the last block would go on into
 * the prompt box, so it comes only from another block.
 */
async function selectBlock(address: string) {
  // Blurring a draft can leave its text selected. Start with just a block
  // selected, so N quotes text only when selectText sets a range.
  await js("document.activeElement?.blur(); getSelection().removeAllRanges()");
  const away = () =>
    js<number>(`(() => {
      const all = [...document.querySelectorAll("#entries > .entry")];
      const at = all.indexOf(document.querySelector("#entries > .selected"));
      return at < 0 ? -1 : at - all.indexOf(${entryOf(address)});
    })()`);
  const last = await js<boolean>(
    `!!document.querySelector("#entries > .entry:last-child.selected")`,
  );
  if (last && (await away()) === 0) return;
  if (!last) await press("M->");
  for (let i = 0; i < 12 && (await away()) > 0; i++) await press("p");
  expect(await away()).toBe(0);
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
      `document.querySelector(".part.conversation").classList.contains("with-margin")`,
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

// ---------------------------------------------------------------------------
// The commands of a note in its card, and the card's edit

const EDITS = join(FOLDER, "edits.org");
const edits = () => Bun.file(EDITS).text();
const untilDisk = (check: (text: string) => boolean, what: string) =>
  waitFor(async () => check(await edits()), what);

const EDITS_FILE = `#+TITLE: Edits

* TODO Edit me                                                      :tests:
:PROPERTIES:
:ID:       edit-me
:AMA_SOURCE: ama:local:work#${DONE}
:AMA_FROM: reply · work
:END:
First line.
- [ ] A task
Last line.
* Delete me
:PROPERTIES:
:ID:       delete-me
:AMA_SOURCE: ama:local:work#${DONE}
:END:
Goes to the trash.
`;

const echoText = () =>
  js<string>(`document.querySelector("#echo").textContent`);
const FIELD = `document.querySelector(".card-edit textarea")`;
const field = () => js<string | null>(`${FIELD}?.value ?? null`);
const untilEditing = (on: boolean) =>
  until(
    on
      ? `document.activeElement === ${FIELD}`
      : `!document.querySelector(".card-edit")`,
  );
const dialogOpen = () =>
  js<boolean>(`!!document.querySelector("dialog.confirm[open]")`);

/** Steps into the card with the title, beside the block DONE, with the keys: the cursor stands at the start of its text. */
async function intoCard(title: string) {
  await selectBlock(DONE);
  await press("s-f");
  for (let i = 0; i < 8 && (await current()) !== title; i++) await press("n");
  expect(await current()).toBe(title);
}

test("a card's ⋯ menu lists the note's commands with their keys", async () => {
  await Bun.write(EDITS, EDITS_FILE);
  await load(new URL("/agents/local/work", base).href);
  await until(`!!${cardOf("Edit me")} && !!${cardOf("Delete me")}`);
  await js(`${cardOf("Edit me")}.querySelector(".card-actions").click()`);
  await until(`document.querySelector(".menu")?.checkVisibility() ?? false`);
  const items = await js<string[]>(
    `[...document.querySelectorAll(".menu button")].map((b) => b.textContent.replace(/\\s+/g, " ").trim())`,
  );
  for (const label of [
    "Edit",
    "Done",
    "Tags…",
    "Copy its link",
    "Copy a quote",
    "Quote into the prompt",
    "Open in Emacs",
    "Delete…",
  ])
    expect(items.some((item) => item.startsWith(label))).toBe(true);
  await press("ESC");
  await until(`!(document.querySelector(".menu")?.checkVisibility() ?? false)`);
});

test("x marks the note done, and open again", async () => {
  await intoCard("Edit me");
  await press("x");
  await untilDisk(
    (t) => t.includes("* DONE Edit me") && t.includes("CLOSED: ["),
    "the note done",
  );
  await until(`${cardOf("Edit me")}.classList.contains("is-done")`);
  await press("x");
  await untilDisk(
    (t) => t.includes("* TODO Edit me") && !t.includes("CLOSED"),
    "the note open again",
  );
});

test("l edits the note's tags in the picker", async () => {
  await press("l");
  await until(`!!document.querySelector("#palette[open]")`);
  await type("relay");
  await press("RET");
  await untilDisk((t) => t.includes(":tests:relay:\n"), "the new tag");
  await press("ESC");
  await until(`!document.querySelector("#palette[open]")`);
});

test("w l copies the note's link, w < a quote of it as org, and w > puts the quote into the prompt box", async () => {
  await intoCard("Edit me");
  await press("w l");
  await untilClipboard("[Edit me](ama:note:edit-me)");
  await press("w <");
  await until(
    `navigator.clipboard.readText().then((t) => t.startsWith("From [Edit me](ama:note:edit-me):") && t.includes("- [ ] A task\\nLast line."))`,
  );
  await press("w >");
  await until(
    `[...document.querySelectorAll("#dock textarea")].some((f) => f.value.includes("From [Edit me](ama:note:edit-me):"))`,
  );
});

test("C-c C-c ticks the task at the cursor's line, and a click on its box clears it", async () => {
  await intoCard("Edit me");
  await press("C-n C-n");
  await press("C-c C-c");
  await untilDisk((t) => t.includes("- [X] A task"), "the task ticked");
  await until(
    `${cardOf("Edit me")}.querySelector(".org-box").dataset.box === "X"`,
  );
  await js(`${cardOf("Edit me")}.querySelector(".org-box").click()`);
  await untilDisk((t) => t.includes("- [ ] A task"), "the task cleared");
});

test("C-u C-c ' opens the note's file in Emacs at the note's line", async () => {
  await intoCard("Edit me");
  await press("C-u C-c '");
  await waitFor(
    async () =>
      (await Bun.file(EMACS)
        .text()
        .catch(() => "")) === `+3\n${EDITS}\n`,
    "the file at the note's line",
  );
});

test("e opens the edit at the card's cursor, and C-c C-c writes only the title and the text", async () => {
  await intoCard("Edit me");
  await press("C-n C-a C-f C-f");
  await press("e");
  await untilEditing(true);
  expect(await field()).toBe("Edit me\nFirst line.\n- [ ] A task\nLast line.");
  expect(await js<number>(`${FIELD}.selectionStart`)).toBe(10);
  await press("C-e");
  await type(" More.");
  await press("C-c C-c");
  await untilEditing(false);
  // The card shows the new text at once.
  await until(`${cardOf("Edit me")}.textContent.includes("First line. More.")`);
  const text = await edits();
  // The heading keeps its TODO word, its tags, and its drawer.
  expect(text).toMatch(
    /\* TODO Edit me +:tests:relay:\n:PROPERTIES:\n:ID: +edit-me\n/,
  );
  expect(text).toContain(
    ":END:\nFirst line. More.\n- [ ] A task\nLast line.\n* Delete me",
  );
});

test("an overlap keeps the edit open with both versions marked, and C-c C-c refuses while a mark is left", async () => {
  await intoCard("Edit me");
  await press("e");
  await untilEditing(true);
  await press("M-> C-a C-k");
  await type("Last line, mine.");
  await Bun.write(
    EDITS,
    (await edits()).replace("Last line.", "Last line, theirs."),
  );
  // The card keeps its edit while its note changes.
  await waitFor(
    async () =>
      (await js<string>(
        `${cardOf("Edit me")}.querySelector(".card-file").href`,
      )) !== "" &&
      (await fetch(new URL("api/org/notes?agent=local:work", base))
        .then((r) => r.json())
        .then((j: { notes: { text: string }[] }) =>
          j.notes.some((n) => n.text.includes("theirs")),
        )),
    "the note changed on disk",
  );
  expect(await field()).toContain("Last line, mine.");
  await press("C-c C-c");
  await until(`${FIELD}?.value.includes("<<<<<<< yours") ?? false`);
  expect(await field()).toContain("Last line, theirs.");
  expect(await echoText()).toContain(
    "Both versions stand between marks from line 4",
  );
  await press("C-c C-c");
  await until(
    `document.querySelector("#echo").textContent.startsWith("Line 4 holds a conflict mark")`,
  );
  expect(await field()).not.toBeNull();
  await press("C-c C-k");
  await untilEditing(false);
  expect(await edits()).toContain("Last line, theirs.");
});

test("ESC asks before it drops a changed edit, and C-c C-k drops it without a question", async () => {
  await intoCard("Edit me");
  await press("e");
  await untilEditing(true);
  // An unchanged edit goes without a question.
  await press("ESC");
  await untilEditing(false);
  expect(await dialogOpen()).toBe(false);
  await intoCard("Edit me");
  await press("e");
  await untilEditing(true);
  await type("Q");
  await press("ESC");
  await until(`!!document.querySelector("dialog.confirm[open]")`);
  await press("n");
  await untilEditing(true);
  await press("ESC");
  await until(`!!document.querySelector("dialog.confirm[open]")`);
  await press("y");
  await untilEditing(false);
  await intoCard("Edit me");
  await press("e");
  await untilEditing(true);
  await type("Q");
  await press("C-c C-k");
  await untilEditing(false);
  expect(await dialogOpen()).toBe(false);
  expect(await edits()).not.toContain("Q");
});

test("a change of the note by another process during the edit stays, and the accept merges both", async () => {
  await intoCard("Edit me");
  await press("e");
  await untilEditing(true);
  await press("M-< C-e");
  await type(" too");
  await Bun.write(
    EDITS,
    (await edits()).replace("Last line, theirs.", "Last line, changed."),
  );
  await waitFor(
    async () =>
      await fetch(new URL("api/org/notes?agent=local:work", base))
        .then((r) => r.json())
        .then((j: { notes: { text: string }[] }) =>
          j.notes.some((n) => n.text.includes("changed")),
        ),
    "the note changed on disk",
  );
  // The stream's event reaches the page, which keeps the edit as it is.
  await Bun.sleep(400);
  expect(await field()).toBe(
    "Edit me too\nFirst line. More.\n- [ ] A task\nLast line, theirs.",
  );
  await press("C-c C-c");
  await untilEditing(false);
  await untilDisk(
    (t) =>
      t.includes("* TODO Edit me too ") && t.includes("Last line, changed."),
    "both changes",
  );
});

test("a reload during an edit comes back into the edit", async () => {
  await intoCard("Edit me too");
  await press("e");
  await untilEditing(true);
  await press("M-> C-e");
  await type(" Kept.");
  const kept = await field();
  // The window keeps the edit at a pause in the typing.
  await Bun.sleep(400);
  await js("window.old = true; location.reload()");
  await until(`!window.old`);
  await untilEditing(true);
  expect(await field()).toBe(kept);
  await press("C-c C-k");
  await untilEditing(false);
});

test("Back and a switch of the buffer keep an open edit", async () => {
  await intoCard("Edit me too");
  await press("e");
  await untilEditing(true);
  await press("M-> C-e");
  await type(" Away.");
  const kept = await field();
  const at = await js<number>(`${FIELD}.selectionStart`);
  // The window keeps the edit at a pause in the typing.
  await Bun.sleep(700);
  await press("C-x b");
  await until(`document.getElementById("palette").open`);
  await type("Overview");
  await press("RET");
  await until(`location.pathname === "/"`);
  await press("C-x <left>");
  await until(`location.pathname === "/agents/local/work"`);
  await untilEditing(true);
  expect(await field()).toBe(kept);
  expect(await js<number>(`${FIELD}.selectionStart`)).toBe(at);
  await js(`document.activeElement.blur(); location.assign("/notes")`);
  await until(`location.pathname === "/notes"`);
  await js("history.back()");
  await until(`location.pathname === "/agents/local/work"`);
  await untilEditing(true);
  expect(await field()).toBe(kept);
  await press("C-c C-k");
  await untilEditing(false);
});

test("k deletes the note into trash.org after the question, and its card goes", async () => {
  await intoCard("Delete me");
  await press("k");
  await until(`!!document.querySelector("dialog.confirm[open]")`);
  expect(await text("dialog.confirm[open] .close-work")).toBe("Delete me");
  await press("y");
  await untilDisk((t) => !t.includes("Delete me"), "the note gone");
  expect(await Bun.file(join(FOLDER, "trash.org")).text()).toContain(
    "Delete me",
  );
  await until(`!${cardOf("Delete me")}`);
});

/** The file that the card with the title names. */
const cardFile = (title: string) =>
  js<string>(
    `${cardOf(title)}?.querySelector(".card-file")?.textContent ?? ""`,
  );

test("C-c C-w moves the note from its card to another file and back, and its card stays beside its block with the keys", async () => {
  await intoCard("Edit me too");
  await press("C-c C-w");
  await until(`document.getElementById("palette").open`);
  expect(
    await js<string[]>(
      `[...document.querySelectorAll("#palette-list li .label")].map((l) => l.firstChild.textContent)`,
    ),
  ).toEqual(
    expect.arrayContaining(["projects/relay.org", "The relay as a whole"]),
  );
  await type("relay.org");
  await press("RET");
  await waitFor(
    async () =>
      !(await edits()).includes("Edit me too") &&
      (await noteFile("projects/relay.org")).includes("* TODO Edit me too"),
    "the note in relay.org",
  );
  await waitFor(
    async () => (await cardFile("Edit me too")) === "projects/relay.org",
    "the card of the moved note",
  );
  expect(await current()).toBe("Edit me too");
  expect(
    await js<boolean>(`${entryOf(DONE)}.contains(${cardOf("Edit me too")})`),
  ).toBe(true);
  // Back to the end of edits.org, from the card's ⋯ menu.
  await js(`${cardOf("Edit me too")}.querySelector(".card-actions").click()`);
  await until(`document.querySelector(".menu")?.checkVisibility() ?? false`);
  await js(
    `[...document.querySelectorAll(".menu button")].find((b) => b.textContent.startsWith("Move")).click()`,
  );
  await until(`document.getElementById("palette").open`);
  await type("edits.org");
  await press("RET");
  await untilDisk((t) => t.includes("* TODO Edit me too"), "the note back");
  await waitFor(
    async () => (await cardFile("Edit me too")) === "edits.org",
    "the card back in edits.org",
  );
});

test("the outline keys work on the headings of a card's edit, below its title, and keep them under the note", async () => {
  await intoCard("Edit me too");
  await press("e");
  await untilEditing(true);
  await press("M-RET");
  expect(await echoText()).toBe(
    "The first line is the note's title: the keys work below it",
  );
  await press("M->");
  await press("M-RET");
  await type("Sub one");
  await press("M-RET");
  await type("Sub two");
  expect(await field()).toEndWith("\n** Sub one\n** Sub two");
  await press("M-<up>");
  expect(await field()).toEndWith("\n** Sub two\n** Sub one\n");
  await press("M-<left>");
  expect(await echoText()).toBe("the heading cannot go above level 2");
  // S-→ and S-← cycle a child's TODO word. On the title's line, S-← selects
  // as in any text field, and S-↓ scrolls the page.
  await press("S-<right>");
  expect(await field()).toEndWith("\n** TODO Sub two\n** Sub one\n");
  await press("S-<left>");
  expect(await field()).toEndWith("\n** Sub two\n** Sub one\n");
  await press("M-<");
  expect(await prevented("S-<left>")).toBe(false);
  expect(await prevented("S-<down>")).toBe(true);
  expect(await field()).toEndWith("\n** Sub two\n** Sub one\n");
  await press("C-c C-c");
  await untilEditing(false);
  await untilDisk(
    (t) => t.includes("\n** Sub two\n** Sub one\n"),
    "the children on disk",
  );
  // The checks after this one edit the note's last line.
  await Bun.write(
    EDITS,
    (await edits()).replace("\n** Sub two\n** Sub one\n", "\n"),
  );
  await until(`!${cardOf("Edit me too")}.textContent.includes("Sub one")`);
});

// ---------------------------------------------------------------------------
// A new note: its draft beside the block, its file, and its accept

const DRAFT_FIELD = `document.querySelector(".card.draft .card-edit textarea")`;
const draftField = () => js<string | null>(`${DRAFT_FIELD}?.value ?? null`);
/** Waits until the draft has the keys, or is gone. A timeout names what the echo area said meanwhile, which it shows for 3 s only, and where the keys are. */
async function untilDraft(on: boolean) {
  const said = new Set<string>();
  try {
    await waitFor(
      async () => {
        const echo = await echoText();
        if (echo) said.add(echo);
        return js<boolean>(
          on
            ? `document.activeElement === ${DRAFT_FIELD}`
            : `!document.querySelector(".card.draft")`,
        );
      },
      `the draft ${on ? "with the keys" : "to go"}`,
      3_000,
    );
  } catch (err) {
    const state = await js<string>(
      `(() => { const a = document.activeElement; return (document.querySelector(".card.draft") ? "a draft shows" : "no draft shows") + ", the keys are in " + (a ? a.tagName + "." + a.className : "nothing"); })()`,
    );
    throw new Error(
      `${err}; the echo area said: ${[...said].join(" | ")}; ${state}`,
    );
  }
}
/** The file that the draft's card names. */
const draftFile = () =>
  js<string>(
    `document.querySelector(".card.draft .card-pick").textContent.replace(/ ▾$/, "")`,
  );
const noteFile = (path: string) => Bun.file(join(FOLDER, path)).text();
/** The default file of a new note on the agent (D7). */
const defaultFile = () =>
  fetch(new URL("api/org/notes?agent=local:work", base))
    .then((r) => r.json())
    .then((j: { defaultFile: string }) => j.defaultFile);
const QUOTED = (text: string) => `#+begin_quote\n${text}\n#+end_quote`;

/** Selects the block at `address`, and in it the text `text`. */
async function selectText(address: string, text: string) {
  await selectBlock(address);
  await js(`(() => {
    const walker = document.createTreeWalker(${entryOf(address)}.querySelector(".markdown"), NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const at = node.data.indexOf(${JSON.stringify(text)});
      if (at < 0) continue;
      const range = document.createRange();
      range.setStart(node, at);
      range.setEnd(node, at + ${text.length});
      getSelection().removeAllRanges();
      getSelection().addRange(range);
      return;
    }
  })()`);
}

/** The file of the first new note, which the checks of the narrow window change. */
let harnessFile = "";

test("N on selected text starts a draft beside its block with the quote selected, and a typed character replaces the quote", async () => {
  await load(new URL("/agents/local/work", base).href);
  await until(`!!${cardOf("Edit me too")}`);
  const file = await defaultFile();
  harnessFile = file;
  await selectText(TESTS, "the fake harness");
  await press("N");
  await untilDraft(true);
  const start = `\n${QUOTED("the fake harness")}\n`;
  expect(await draftField()).toBe(start);
  expect(
    await js<number[]>(
      `[${DRAFT_FIELD}.selectionStart, ${DRAFT_FIELD}.selectionEnd]`,
    ),
  ).toEqual([0, start.length]);
  // The card names the default file, stands beside the block, and its text stays marked.
  expect(await draftFile()).toBe(file);
  expect(
    await js<boolean>(
      `${entryOf(TESTS)}.contains(document.querySelector(".card.draft"))`,
    ),
  ).toBe(true);
  expect(await highlighted("ama-noted")).toContain("the fake harness");
  await type("H");
  expect(await draftField()).toBe("H");
  await type("arness speed");
  await press("C-c C-c");
  await untilDraft(false);
  // The new card stands where the draft stood, with the keys, at once.
  expect(await current()).toBe("Harness speed");
  expect(
    await js<boolean>(`${entryOf(TESTS)}.contains(${cardOf("Harness speed")})`),
  ).toBe(true);
  const text = await noteFile(file);
  expect(text).toMatch(
    new RegExp(
      `\\* Harness speed\\n:PROPERTIES:\\n:ID: +\\S+\\n:CREATED: +\\[[^\\]]+\\]\\n:AMA_SOURCE: ama:local:work#${TESTS}\\n:AMA_RANGE: 17-33\\n:AMA_FROM: .+ · work\\n:END:\\n`,
    ),
  );
  expect(text).not.toContain("begin_quote");
});

test("a move of the cursor keeps the quote under Robert's own title, and a quote alone gives its first words", async () => {
  const file = await defaultFile();
  await selectText(TESTS, "one by one");
  await press("N");
  await untilDraft(true);
  await press("M->");
  await type("Why in order?");
  await press("C-c C-c");
  await untilDraft(false);
  expect(await current()).toBe("Why in order?");
  expect(await noteFile(file)).toMatch(
    new RegExp(
      `\\* Why in order\\?\\n:PROPERTIES:\\n[^]*?:AMA_RANGE: 35-45\\n[^]*?:END:\\n${QUOTED("one by one").replaceAll("+", "\\+")}\\n`,
    ),
  );
  await press("ESC");
  await selectText(RELAY, "waits for the token");
  await press("N");
  await untilDraft(true);
  // Without emacs-selection, C-c copies the selected quote, as it copies any
  // selected text: a move of the cursor first.
  await press("M->");
  await press("C-c C-c");
  await untilDraft(false);
  expect(await current()).toBe("waits for the token");
  expect(await noteFile(file)).toContain(
    `:END:\n${QUOTED("waits for the token")}\n`,
  );
});

test("N without selected text starts a draft on the selected block, without a quote", async () => {
  await press("ESC");
  await selectBlock(DONE);
  await press("N");
  await untilDraft(true);
  expect(await draftField()).toBe("");
  await type("Done for today");
  await js(`document.execCommand("insertText", false, "\\nThe rest waits.")`);
  await press("C-c C-c");
  await untilDraft(false);
  expect(await current()).toBe("Done for today");
  const text = await noteFile(await defaultFile());
  expect(text).toMatch(
    new RegExp(
      `\\* Done for today\\n:PROPERTIES:\\n[^]*?:AMA_SOURCE: ama:local:work#${DONE}\\n:AMA_FROM: [^\\n]+\\n:END:\\nThe rest waits\\.\\n`,
    ),
  );
});

test("a suggestion of Copilot in a draft grows the box by the lines that it adds, with the card's foot below it", async () => {
  const file = join(session.dir, "config.yaml");
  const saved = await Bun.file(file).text();
  const copilot = async (on: boolean) => {
    await Bun.write(
      file,
      on
        ? `${saved}completion:\n  copilot: true\n  copilot-idle-delay: 50\n`
        : saved,
    );
    await until(
      `(JSON.parse(localStorage.getItem("herdr-dashboard-view") ?? "{}").completion?.copilot === true) === ${on}`,
    );
  };
  /** The height of the edit's frame, and how far the card's foot stands below it. */
  const frame = () =>
    js<[number, number]>(`(() => {
      const box = document.querySelector(".card.draft .prompt-editor").getBoundingClientRect();
      return [box.height, document.querySelector(".card.draft .card-foot").getBoundingClientRect().top - box.bottom];
    })()`);
  await copilot(true);
  try {
    await press("ESC");
    await selectBlock(DONE);
    await press("N");
    await untilDraft(true);
    await type("A note");
    await js(
      `document.execCommand("insertText", false, "\\nSecond line\\nThird line")`,
    );
    const before = await frame();
    // The stand-in's suggestion has two lines: one more than the text.
    await waitFor(
      async () =>
        (await text(".card.draft .copilot")) === " one two\nthree blind",
      "the suggestion in the draft",
    );
    const line = await js<number>(
      `Number.parseFloat(getComputedStyle(${DRAFT_FIELD}).lineHeight)`,
    );
    expect(before[0]).toBeGreaterThanOrEqual(3 * line);
    const grown = await frame();
    expect(Math.round(grown[0] - before[0])).toBe(Math.round(line));
    expect(grown[1]).toBe(before[1]);
    // C-g drops the suggestion, and the box fits its text again.
    await press("C-g");
    await until(`!document.querySelector(".card.draft .copilot")`);
    expect(await frame()).toEqual(before);
    expect(await draftField()).toBe("A note\nSecond line\nThird line");
    await press("C-c C-k");
    await untilDraft(false);
  } finally {
    await copilot(false);
  }
});

test("the draft's picker names another file of the notes folder, and C-u N asks for the file first", async () => {
  await press("ESC");
  await selectBlock(DONE);
  await press("N");
  await untilDraft(true);
  await js(`document.querySelector(".card.draft .card-pick").click()`);
  await until(`document.getElementById("palette").open`);
  expect(
    await js<string[]>(
      `[...document.querySelectorAll("#palette-list li .label")].map((l) => l.firstChild.textContent)`,
    ),
  ).toEqual(expect.arrayContaining(["edits.org", "projects/relay.org"]));
  await type("relay");
  await press("RET");
  await untilDraft(true);
  expect(await draftFile()).toBe("projects/relay.org");
  // C-c C-w in the draft opens the same picker.
  await press("C-c C-w");
  await until(`document.getElementById("palette").open`);
  await type("edits");
  await press("RET");
  await untilDraft(true);
  expect(await draftFile()).toBe("edits.org");
  await type("Into edits");
  await press("C-c C-c");
  await untilDraft(false);
  await untilDisk((t) => t.includes("* Into edits\n"), "the note in edits.org");
  await press("ESC");
  await selectBlock(DONE);
  await press("C-u N");
  await until(`document.getElementById("palette").open`);
  expect(await js<boolean>(`!document.querySelector(".card.draft")`)).toBe(
    true,
  );
  await type("relay");
  await press("RET");
  await untilDraft(true);
  expect(await draftFile()).toBe("projects/relay.org");
  await press("C-c C-k");
  await untilDraft(false);
});

test("ESC drops an unchanged draft at once and asks before a changed one, and C-c C-k drops it: nothing is written", async () => {
  await press("ESC");
  const before = await noteFile("projects/relay.org");
  await selectText(TESTS, "the fake harness");
  await press("N");
  await untilDraft(true);
  // The first ESC drops the selection of the quote, as in every edit.
  await press("ESC");
  expect(await draftField()).toBe(`\n${QUOTED("the fake harness")}\n`);
  await press("ESC");
  await untilDraft(false);
  expect(await dialogOpen()).toBe(false);
  await selectBlock(DONE);
  await press("N");
  await untilDraft(true);
  await type("Not this one");
  await press("ESC");
  await until(`!!document.querySelector("dialog.confirm[open]")`);
  await press("n");
  await untilDraft(true);
  await press("C-c C-k");
  await untilDraft(false);
  expect(await dialogOpen()).toBe(false);
  expect(await noteFile("projects/relay.org")).toBe(before);
  expect(await edits()).not.toContain("Not this one");
});

test("a reload during a draft comes back into the draft, with its file", async () => {
  await press("ESC");
  await selectBlock(DONE);
  await press("C-u N");
  await until(`document.getElementById("palette").open`);
  await type("relay");
  await press("RET");
  await untilDraft(true);
  await type("Kept across");
  // The window keeps the draft at a pause in the typing.
  await Bun.sleep(400);
  await js("window.old = true; location.reload()");
  await until(`!window.old`);
  await untilDraft(true);
  expect(await draftField()).toBe("Kept across");
  expect(await draftFile()).toBe("projects/relay.org");
  await type(" a reload");
  await press("C-c C-c");
  await untilDraft(false);
  expect(await noteFile("projects/relay.org")).toContain(
    "* Kept across a reload\n",
  );
});

// ---------------------------------------------------------------------------
// The narrow window: the box of a note over its text, and the capture box

/** The titles of the cards in the open box. */
const boxed = () =>
  js<string[]>(
    `[...document.querySelectorAll(".card-box > .card .org-note-title")].map((t) => t.textContent)`,
  );
/** The middle of the first line of `text` in the block at `address`, in the window. */
const textPoint = (address: string, text: string) =>
  js<[number, number]>(`(() => {
    const walker = document.createTreeWalker(${entryOf(address)}.querySelector(".markdown"), NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const at = node.data.indexOf(${JSON.stringify(text)});
      if (at < 0) continue;
      const range = document.createRange();
      range.setStart(node, at + 1);
      range.setEnd(node, at + 2);
      const r = range.getClientRects()[0];
      return [r.left + r.width / 2, r.top + r.height / 2];
    }
  })()`);
async function click([x, y]: [number, number]) {
  for (const type of ["mousePressed", "mouseReleased"])
    await cdp("Input.dispatchMouseEvent", {
      type,
      x,
      y,
      button: "left",
      clickCount: 1,
    });
}
async function tap([x, y]: [number, number]) {
  await cdp("Input.dispatchTouchEvent", {
    type: "touchStart",
    touchPoints: [{ x, y }],
  });
  await cdp("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
}
const middleOf = (selector: string) =>
  js<[number, number]>(`(() => {
    const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();
    return [r.left + r.width / 2, r.top + r.height / 2];
  })()`);

test("in a narrow window a click on marked text shows its notes in a box, where the commands and the edit work, and ESC closes it", async () => {
  await press("ESC");
  await setWidth(800);
  await until(`document.querySelectorAll(".card").length === 0`);
  await click(await textPoint(TESTS, "the fake harness"));
  await until(`!!document.querySelector(".card-box")`);
  expect(await boxed()).toEqual(["Check the harness", "Harness speed"]);
  // The box stands under the marked text, inside the window.
  const [, y] = await textPoint(TESTS, "the fake harness");
  expect(await top(`document.querySelector(".card-box")`)).toBeGreaterThan(y);
  expect(
    await js<number>(
      `document.querySelector(".card-box").getBoundingClientRect().right`,
    ),
  ).toBeLessThanOrEqual(800);
  expect(await current()).toBe("Check the harness");
  await press("n");
  expect(await current()).toBe("Harness speed");
  await press("x");
  await until(`!!${cardOf("Harness speed")}?.classList.contains("is-done")`);
  expect(await noteFile(harnessFile)).toContain("* DONE Harness speed\n");
  await press("x");
  await until(`!${cardOf("Harness speed")}?.classList.contains("is-done")`);
  await press("e");
  await untilEditing(true);
  await press("M-> C-e");
  await type(" In a box.");
  await press("C-c C-c");
  await untilEditing(false);
  expect(await noteFile(harnessFile)).toContain(
    "* TODO Harness speed In a box.\n",
  );
  await press("ESC");
  await until(`!document.querySelector(".card-box")`);
});

test("in a narrow window a tap on noted or on the row's line shows the notes there, and s-f, n, and p step through the boxes", async () => {
  await cdp("Emulation.setTouchEmulationEnabled", { enabled: true });
  try {
    // The notes on the whole conversation show as a line above the first block.
    expect(
      await js<string>(
        `document.querySelector("#conversation-notes > .card-line").textContent`,
      ),
    ).toBe("1 note on the whole conversation");
    await tap(await middleOf("#conversation-notes > .card-line"));
    await until(`!!document.querySelector("#conversation-notes > .card-box")`);
    expect(await boxed()).toEqual(["The relay as a whole"]);
    // On a touch screen, the ⋯ of a card always shows.
    expect(
      await js<string>(
        `getComputedStyle(document.querySelector(".card-box .card-actions")).opacity`,
      ),
    ).toBe("1");
    await tap(await middleOf(`[data-block="${RELAY}"] > .head > .noted`));
    await until(`!!${entryOf(RELAY)}.querySelector(":scope > .card-box")`);
    expect(await boxed()).toEqual(["The token"]);
    expect(
      await js<number>(`document.querySelectorAll(".card-box").length`),
    ).toBe(1);
  } finally {
    await cdp("Emulation.setTouchEmulationEnabled", { enabled: false });
  }
  await press("ESC");
  await until(`!document.querySelector(".card-box")`);
  // s-f opens the box of the note at the cursor's text, and n and p step on.
  await selectText(TESTS, "one by one");
  await js("getSelection().collapseToStart()");
  await press("s-f");
  await until(`!!document.querySelector(".card-box")`);
  expect(await current()).toBe("One at a time");
  expect(await boxed()).toEqual(["One at a time", "Why in order?"]);
  await press("p");
  expect(await current()).toBe("Harness speed In a box.");
  expect(await boxed()).toEqual([
    "Check the harness",
    "Harness speed In a box.",
  ]);
  await press("ESC");
  await until(`!document.querySelector(".card-box")`);
});

test("in a narrow window a new note opens in the capture box at the bottom, with its file, and its text above it", async () => {
  for (const width of [800, 390]) {
    await setWidth(width);
    await selectText(TESTS, "the fake harness");
    await press("N");
    await untilDraft(true);
    expect(
      await js<boolean>(
        `!!document.querySelector(".card-capture > .card.draft")`,
      ),
    ).toBe(true);
    expect(await draftFile()).toBe(await defaultFile());
    const capture = await top(`document.querySelector(".card-capture")`);
    const [, y] = await textPoint(TESTS, "the fake harness");
    expect(y).toBeLessThan(capture);
    expect(y).toBeGreaterThan(0);
    expect(
      await js<number>(
        `document.querySelector(".card-capture").getBoundingClientRect().right`,
      ),
    ).toBeLessThanOrEqual(width);
    // The first ESC drops the quote's selection, and the second the unchanged draft.
    await press("ESC ESC");
    await untilDraft(false);
    await press("ESC");
  }
  await setWidth(1400);
  await until(`!!${cardOf("Check the harness")}`);
});

test("a closed agent's page shows its cards, and their commands and edit work there", async () => {
  await session.ama(["agent", "close", "work"]);
  await waitFor(async () => {
    const res = await fetch(new URL("api/agents/local/work/address", base));
    const body = (await res.json()) as { address?: string };
    return body.address === "/closed/local/work";
  }, "the closed agent's address");
  await load(new URL("/closed/local/work", base).href);
  // The closed agent's conversation loads from its transcript.
  await waitFor(
    () =>
      js<boolean>(
        `!!${cardOf("Edit me too")} && !!${cardOf("Check the harness")}`,
      ),
    "the closed page's cards",
  );
  await intoCard("Edit me too");
  await press("x");
  await untilDisk((t) => t.includes("* DONE Edit me too"), "the note done");
  await intoCard("Edit me too");
  await press("e");
  await untilEditing(true);
  await press("M-> C-e");
  await type(" Closed.");
  await press("C-c C-c");
  await untilEditing(false);
  await untilDisk((t) => t.includes("Last line, changed. Closed."), "the edit");
});
