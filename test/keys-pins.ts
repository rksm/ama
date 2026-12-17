// Browser check of pins (BRIEF.org, "Pins"), in headless Chrome. Run it
// with `just keys`.
//
// It starts a session of fake agents (test/fake-session.ts): "work", whose
// Claude conversation the check writes, with more turns than the newest
// page holds, and "old", which closes with a pin. C-x r m pins the
// selected block, the gutter marks it, and the pin box above the prompt box
// names it. C-x r b opens the box from the prompt box, which keeps the
// focus and the draft, and the selection and the cursor in a block's text
// go through the pin's block between the conversation's blocks and the side
// chat's. M-. goes to the pinned block, M-, comes back, and e there edits
// the conversation's block. A pin on an older page and a closed agent's pin
// show too. It stops only its own units.

import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { setAgentSummary } from "../src/runner/meta.ts";
import { sessionPaths } from "../src/runner/paths.ts";
import type { ClosedAgentJson } from "../src/view/closed.ts";
import type { AgentsJson } from "../src/view/view.ts";
import {
  cdp,
  js,
  load,
  press,
  selected,
  startChrome,
  startTestDashboard,
  stopChrome,
  text,
  type,
  until,
  untilClipboard,
} from "./browser.ts";
import {
  CHECK_MS,
  fakeConfigProfile,
  fakeSession,
  waitFor,
} from "./fake-session.ts";

const session = fakeSession("pins");
const CLAUDE_DIR = join(session.dir, "claude");
const workSession = crypto.randomUUID();
const oldSession = crypto.randomUUID();

setDefaultTimeout(CHECK_MS);

/** Each line's time, a second apart, so that each line stamps apart. */
let clock = Date.parse("2026-12-02T07:00:00Z");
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

/** The address of the block that starts the line at `at`: its offset, its place, and its time in base 36. */
const addressOf = (lines: string[], index: number) => {
  const at = Buffer.byteLength(lines.slice(0, index).join(""));
  const time = Date.parse(JSON.parse(lines[index] as string).timestamp);
  return `${at}.0.${time.toString(36)}`;
};

/** The list to work through, long enough that the pin box scrolls when it is short. */
const LIST = `Here is the list. Most urgent first.\n\n${[
  "Pay the salary",
  "Cancel the subscription",
  ...Array.from({ length: 9 }, (_, i) => `Check invoice ${i + 1}`),
  "Move the money",
]
  .map((item, i) => `${i + 1}. ${item}`)
  .join("\n")}`;

/** The oldest turn, a reply over 1 MB, 60 turns, more than the newest page's 100 entries, then the list to work through and two turns about it. */
const WORK = [
  prompt("The oldest question"),
  reply("The oldest answer"),
  // Over 1 MB, so the newest page, read back from the end, stops after it.
  reply("x".repeat(1_100_000)),
  ...Array.from({ length: 60 }, (_, i) => [
    prompt(`Question ${i}`),
    reply(`Answer ${i}`),
  ]).flat(),
  prompt("What needs doing now?"),
  reply(LIST),
  prompt("Do the first one."),
  reply("The salary is paid."),
];

let dashboard: Awaited<ReturnType<typeof startTestDashboard>> | undefined;
let base = "";
let closedPage = "";
let oldPinBlock = "";

async function saveSummary(
  id: string,
  conversation: string,
  lines: string[],
  index?: number,
) {
  await setAgentSummary(sessionPaths(session.name, process.env), id, {
    conversation,
    summary: {
      work: "Review the list",
      status: "done",
      next: "Finished",
      links: [],
    },
    milestone:
      index !== undefined
        ? {
            at: Date.parse(JSON.parse(lines[index] as string).timestamp),
            block: addressOf(lines, index),
            text: index === 1 ? "First answer received" : "Salary paid",
          }
        : undefined,
    ranAt: Date.now(),
    lastActivity: null,
    stateChangeSeq: 1,
    effort: "low",
    runMs: 1,
  });
}

beforeAll(async () => {
  session.start();
  const workspace = await session.workspace("pins", "pins", "/tmp");
  for (const [id, conversation] of [
    ["work", workSession],
    ["old", oldSession],
  ] as const)
    await session.agent(id, workspace, {
      folder: "/tmp",
      continue: conversation,
      transcript: { agent: "claude", configDir: CLAUDE_DIR },
    });
  const transcripts = join(CLAUDE_DIR, "projects", "-tmp");
  mkdirSync(transcripts, { recursive: true });
  await Bun.write(join(transcripts, `${workSession}.jsonl`), WORK.join(""));
  const OLD = [prompt("Old question"), reply("Old answer to keep")];
  await Bun.write(join(transcripts, `${oldSession}.jsonl`), OLD.join(""));
  await Bun.write(
    join(session.dir, "config.yaml"),
    `clippy-profile: fake\nemacs-selection: true\nprofiles:\n  fake: ${fakeConfigProfile()}\n`,
  );
  await saveSummary("old", oldSession, OLD, 1);
  dashboard = await startTestDashboard(session);
  base = dashboard.url.href;
  await waitFor(async () => {
    const res = await fetch(new URL("api/agents", base));
    const view = (await res.json()) as AgentsJson;
    const agents = view.groups.flatMap((g) => g.agents);
    return ["work", "old"].every(
      (id) => agents.find((a) => a.agentId === id)?.session?.agent === "claude",
    );
  }, "the agents");
  // The old agent's answer gets a pin of its own, which outlives its close.
  oldPinBlock = addressOf(OLD, 1);
  const pinned = await fetch(new URL("api/agents/local/old/pins", base), {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: dashboard.url.origin,
    },
    body: JSON.stringify({
      action: "pin",
      block: oldPinBlock,
      title: "Old answer to keep",
    }),
  });
  expect(pinned.status).toBe(200);
  await session.ama(["agent", "close", "old"]);
  await waitFor(async () => {
    const res = await fetch(new URL("api/closed", base));
    const { entries } = (await res.json()) as { entries: ClosedAgentJson[] };
    closedPage = entries.find((e) => e.name === "old")?.conversation ?? "";
    return closedPage !== "";
  }, "the closed agent");
  await startChrome(join(session.dir, "chrome"), dashboard.url.origin);
}, 60_000);

afterAll(async () => {
  await stopChrome();
  await dashboard?.stop();
  await session.stop();
}, 30_000);

const box = `document.querySelector("#dock textarea")`;
/** The key of the conversation's block whose text holds `words`. */
const keyWith = (words: string) =>
  js<string | undefined>(
    `[...document.querySelectorAll("#entries > .entry")].findLast((b) => b.textContent.includes(${JSON.stringify(words)}))?.dataset.key`,
  );
const pinLine = () => text("#dock .pin-box .pin-line .pin-name");
const boxOpen = () =>
  js<boolean>(`!!document.querySelector("#dock .pin-box.open .pin-block")`);

test("C-x r m pins the selected block, its gutter says so, and the pin box names it", async () => {
  await load(new URL("/agents/local/work", base).href);
  await until(`${box} === document.activeElement`);
  await until(
    `[...document.querySelectorAll("#entries > .entry")].some((b) => b.textContent.includes("The salary is paid."))`,
  );
  expect(
    await js<boolean>(`document.querySelector("#dock .pin-box").hidden`),
  ).toBe(true);
  await press("ESC");
  // From the last reply, two blocks up: the list.
  await press("M->");
  await press("p");
  await press("p");
  const list = await keyWith("Here is the list");
  expect(await selected()).toEqual([list]);
  await press("C-x r m");
  await until(`!!document.querySelector("#entries > .entry.pinned")`);
  expect(
    await js<string | undefined>(
      `document.querySelector("#entries > .entry.pinned")?.dataset.key`,
    ),
  ).toBe(list);
  await until(`!document.querySelector("#dock .pin-box").hidden`);
  // The block's own command now unpins it.
  expect(await text(".block-commands .pin")).toStartWith("unpin");
  expect(await pinLine()).toBe("Here is the list.");
  expect(await text("#dock .pin-box .pin-first")).toBe("Most urgent first.");
  expect(await boxOpen()).toBe(false);
});

test("C-x r b opens the box from the prompt box, which keeps the focus and the draft, and the moves go through the pin's block", async () => {
  // A side question with its answer, so the dock holds both boxes.
  await press("RET");
  await type("/btw Why so urgent?");
  await press("RET");
  await until(`!!document.querySelector("#dock .side-exchange")`);
  await type("Next: the subscription");
  await press("C-x r b");
  await until(`!!document.querySelector("#dock .pin-box.open .pin-block")`);
  expect(await js<boolean>(`${box} === document.activeElement`)).toBe(true);
  expect(await js<string>(`${box}.value`)).toBe("Next: the subscription");
  // The pin box sits above the side chat, and both above the prompt box.
  expect(
    await js<string[]>(
      `[...document.querySelectorAll("#dock .pin-box, #dock .side-box, #dock .prompt-box")].map((n) => n.className.split(" ")[0])`,
    ),
  ).toEqual(["pin-box", "side-box", "prompt-box"]);
  const last = await keyWith("The salary is paid.");
  await press("ESC");
  // M-> goes to the end of the conversation, of the pin, and of the side chat.
  await press("M->");
  expect(await selected()).toEqual([last]);
  await press("M->");
  expect(await selected()).toEqual(["pin"]);
  await press("M->");
  expect(await selected()).toEqual(["side-0"]);
  await press("p");
  expect(await selected()).toEqual(["pin"]);
  await press("p");
  expect(await selected()).toEqual([last]);
  await press("n");
  expect(await selected()).toEqual(["pin"]);
  // w w copies the pinned block's text.
  await js(`navigator.clipboard.writeText("")`);
  await press("w w");
  await untilClipboard(LIST);
  // The cursor in a block's text goes from the pin's block into the side
  // chat's, and back up into the conversation.
  for (let i = 0; i < 40 && (await selected())[0] !== "side-0"; i++)
    await lineMove("<down>");
  expect(await selected()).toEqual(["side-0"]);
  for (let i = 0; i < 40 && (await selected())[0] !== last; i++)
    await lineMove("<up>");
  expect(await selected()).toEqual([last]);
});

test("M-. goes to the pinned block, M-, comes back, and e on the pin's block edits the conversation's", async () => {
  await press("n");
  expect(await selected()).toEqual(["pin"]);
  const list = await keyWith("Here is the list");
  await press("M-.");
  await until(
    `document.querySelector("#entries > .selected")?.dataset.key === ${JSON.stringify(list)}`,
  );
  await press("M-,");
  expect(await selected()).toEqual(["pin"]);
  await press("e");
  await until(`!!document.querySelector("#entries .block-editor")`);
  expect(
    await js<string | undefined>(
      `document.querySelector("#entries .block-editor")?.closest(".entry")?.dataset.key`,
    ),
  ).toBe(list);
  await press("ESC");
  await until(`!document.querySelector("#entries .block-editor")`);
});

/** The selected block's key, the point's text and offset, and whether the prompt box has the keys. */
/** The point's place as text, which a line move changes. */
const POINT = `(() => { const s = getSelection(); return [s.focusNode?.textContent, s.focusOffset].join("|"); })()`;

/** Presses a key that moves the point by a line, and waits until the point moved. */
async function lineMove(key: string) {
  const before = await js<string>(POINT);
  await press(key);
  await until(`${POINT} !== ${JSON.stringify(before)}`);
}

const where = () =>
  js<{
    key: string | undefined;
    text: string;
    offset: number;
    atEnd: boolean;
    box: boolean;
    caret: number;
  }>(`(() => {
    const s = getSelection();
    const box = document.querySelector("#dock textarea");
    return {
      key: document.querySelector(".selected")?.dataset.key,
      text: s.focusNode?.textContent ?? "",
      offset: s.focusOffset,
      atEnd: s.focusOffset === (s.focusNode?.textContent ?? "").length,
      box: document.activeElement === box,
      caret: box.selectionStart,
    };
  })()`);

test("M-> and M-< go to the end and the start of each part, and on through the pin box and the side chat into the prompt box", async () => {
  const first = await js<string>(
    `document.querySelector("#entries > .entry:not([hidden])").dataset.key`,
  );
  const last = await keyWith("The salary is paid.");
  // From inside the conversation, M-> goes to its end first.
  await press("M->");
  expect(await where()).toMatchObject({ key: last, atEnd: true, box: false });
  await press("M->");
  expect(await where()).toMatchObject({ key: "pin", atEnd: true });
  expect((await where()).text).toContain("Move the money");
  // Inside a part, M-> goes to the part's end before the next part.
  await press("<up>");
  expect((await where()).key).toBe("pin");
  await press("M->");
  expect(await where()).toMatchObject({ key: "pin", atEnd: true });
  await press("M->");
  expect(await where()).toMatchObject({ key: "side-0", atEnd: true });
  await press("M->");
  const draft = "Next: the subscription";
  expect(await where()).toMatchObject({ box: true, caret: draft.length });
  // M-< in the box goes to its start, and from there through the parts' starts.
  await press("M-<");
  expect(await where()).toMatchObject({ box: true, caret: 0 });
  await press("M-<");
  expect(await where()).toMatchObject({ key: "side-0", offset: 0, box: false });
  await press("M-<");
  expect(await where()).toMatchObject({ key: "pin", offset: 0 });
  await press("<down>");
  await press("M-<");
  expect(await where()).toMatchObject({ key: "pin", offset: 0 });
  await press("M-<");
  expect(await where()).toMatchObject({ key: first, offset: 0 });
});

test("s-p and s-n step between the conversation, the pin box, the side chat, and the prompt box, back to where the cursor was, and windmove beyond them", async () => {
  // The conversation's point, which s-n leaves and s-p comes back to.
  await press("M->");
  const inConversation = await where();
  await press("RET");
  await js(`document.querySelector("#dock textarea").setSelectionRange(4, 4)`);
  await press("s-p");
  expect(await where()).toMatchObject({ key: "side-0", box: false });
  await press("s-p");
  expect((await where()).key).toBe("pin");
  // A place inside the pin's block, which the next visit comes back to.
  await press("<down>");
  await press("C-f");
  await press("C-f");
  const inPin = await where();
  expect(inPin.key).toBe("pin");
  await press("s-p");
  expect(await where()).toMatchObject({
    key: inConversation.key,
    text: inConversation.text,
    offset: inConversation.offset,
  });
  await press("s-p");
  await until(
    `document.getElementById("echo").textContent === "No window above"`,
  );
  await press("s-n");
  expect(await where()).toMatchObject({
    key: "pin",
    text: inPin.text,
    offset: inPin.offset,
  });
  await press("s-n");
  expect((await where()).key).toBe("side-0");
  await press("s-n");
  expect(await where()).toMatchObject({ box: true, caret: 4 });
  await press("s-n");
  await until(
    `document.getElementById("echo").textContent === "No window below"`,
  );
  await press("ESC");
});

test("the cursor stands at its text in the pin box, also while the box scrolls", async () => {
  const pinBox = `document.querySelector("#dock .pin-box")`;
  // A box shorter than the pin's block, so that it scrolls.
  await js(`${pinBox}.style.maxHeight = "160px"`);
  try {
    if (!(await where()).box) await press("RET");
    await until(`${box} === document.activeElement`);
    // From the prompt box, s-p goes into the side chat, and then the pin box.
    await press("s-p");
    await press("s-p");
    expect((await where()).key).toBe("pin");
    await press("M-<");
    await press("M->");
    expect(await where()).toMatchObject({ key: "pin", atEnd: true });
    const at = await js<{ scrolled: number; off: number }>(`(() => {
      const s = getSelection();
      const range = document.createRange();
      range.setStart(s.focusNode, s.focusOffset - 1);
      range.setEnd(s.focusNode, s.focusOffset);
      const text = range.getBoundingClientRect();
      const cursor = ${pinBox}.querySelector(".point").getBoundingClientRect();
      return { scrolled: ${pinBox}.scrollTop, off: Math.abs(cursor.top - text.top) };
    })()`);
    expect(at.scrolled).toBeGreaterThan(0);
    expect(at.off).toBeLessThan(4);
  } finally {
    await js(`${pinBox}.style.maxHeight = ""`);
  }
});

test("C-v and M-v scroll the part that holds the cursor: the pin box, and not the conversation", async () => {
  const pinBox = `document.querySelector("#dock .pin-box")`;
  const scrolls = () =>
    js<[number, number]>(
      `[${pinBox}.scrollTop, document.querySelector(".part.conversation").scrollTop]`,
    );
  await js(`${pinBox}.style.maxHeight = "160px"`);
  try {
    if (!(await where()).box) await press("RET");
    await until(`${box} === document.activeElement`);
    await press("s-p");
    await press("s-p");
    expect((await where()).key).toBe("pin");
    await press("M-<");
    expect(await where()).toMatchObject({ key: "pin", offset: 0 });
    // The resized dock first fires the page's follow observer. Measure
    // from its settled position so the comparison isolates C-v.
    await js(
      "new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))",
    );
    const [, page] = await scrolls();
    expect((await scrolls())[0]).toBe(0);
    await press("C-v");
    const [down, pageAfter] = await scrolls();
    expect(down).toBeGreaterThan(0);
    expect(pageAfter).toBe(page);
    // The cursor came along into the box's view.
    expect(
      await js<boolean>(`(() => {
        const box = ${pinBox}.getBoundingClientRect();
        const line = ${pinBox}.querySelector(".pin-line").getBoundingClientRect();
        const at = getSelection().getRangeAt(0).getBoundingClientRect();
        return at.top >= box.top && at.bottom <= line.top;
      })()`),
    ).toBe(true);
    expect((await where()).key).toBe("pin");
    await press("M-v");
    expect((await scrolls())[0]).toBe(0);
    // At the top, M-v puts the cursor at the box's start.
    await press("M-v");
    expect(await where()).toMatchObject({ key: "pin", offset: 0 });
  } finally {
    await js(`${pinBox}.style.maxHeight = ""`);
  }
});

test("with emacs-selection, C-v and M-v scroll the prompt box's text, and the cursor comes along", async () => {
  await press("RET");
  await until(`${box} === document.activeElement`);
  const text = Array.from({ length: 60 }, (_, i) => `Line ${i + 1}`).join("\n");
  await js(`(() => {
    const field = ${box};
    field.value = ${JSON.stringify(text)};
    field.dispatchEvent(new Event("input", { bubbles: true }));
    field.setSelectionRange(0, 0);
    field.scrollTop = 0;
  })()`);
  const field = () =>
    js<{ top: number; caret: number; shown: boolean }>(`(() => {
      const field = ${box};
      const line = parseFloat(getComputedStyle(field).lineHeight);
      const row = field.value.slice(0, field.selectionStart).split("\\n").length - 1;
      const y = row * line;
      return {
        top: field.scrollTop,
        caret: field.selectionStart,
        shown: y >= field.scrollTop - 1 && y + line <= field.scrollTop + field.clientHeight + 1,
      };
    })()`);
  await until(`${box}.scrollHeight > ${box}.clientHeight`);
  await press("C-v");
  const down = await field();
  expect(down.top).toBeGreaterThan(0);
  expect(down.caret).toBeGreaterThan(0);
  expect(down.shown).toBe(true);
  await press("M-v");
  expect(await field()).toMatchObject({ top: 0, shown: true });
  // At the top, M-v goes to the text's start, and at the end C-v to its end.
  await press("M-v");
  expect((await field()).caret).toBe(0);
  for (let i = 0; i < 30 && (await field()).caret < text.length; i++)
    await press("C-v");
  expect((await field()).caret).toBe(text.length);
  await js(`(() => {
    const field = ${box};
    field.value = "";
    field.dispatchEvent(new Event("input", { bubbles: true }));
  })()`);
});

test("a pin of a block on an older page shows in the box, and a pin of another conversation nowhere", async () => {
  // A fresh page, since M-< above loaded the older pages.
  await load(new URL("/agents/local/work", base).href);
  await until(`${box} === document.activeElement`);
  const oldest = addressOf(WORK, 1);
  for (const [block, title] of [
    [oldest, "The oldest answer"],
    ["9.0.zzzzzz", undefined],
  ])
    expect(
      (
        await fetch(new URL("api/agents/local/work/pins", base), {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: new URL(base).origin,
          },
          body: JSON.stringify({ action: "pin", block, title }),
        })
      ).status,
    ).toBe(200);
  await until(
    `document.querySelector("#dock .pin-step")?.textContent.includes("/2")`,
  );
  // C-x r l lists the two pins that the conversation holds.
  await press("C-x r l");
  await until(`document.getElementById("palette").open`);
  expect(
    await js<string[]>(
      `[...document.querySelectorAll("#palette-list li .label")].map((l) => l.firstChild.textContent)`,
    ),
  ).toEqual(["Here is the list.", "The oldest answer"]);
  await press("<down>");
  await press("RET");
  await until(
    `document.querySelector("#dock .pin-name")?.textContent === "The oldest answer"`,
  );
  expect(await boxOpen()).toBe(true);
  // The list's block was not loaded: the page holds the newest 100 entries.
  expect(await keyWith("The oldest answer")).toBeUndefined();
  // The list starts on the pin that the box shows.
  await press("C-x r l");
  await until(`document.getElementById("palette").open`);
  expect(
    await text(`#palette-list li[aria-selected="true"] .label`),
  ).toStartWith("The oldest answer");
  await press("C-g");
  await until(`!document.getElementById("palette").open`);
});

test("C-x r n and C-x r p show the next and the previous pin, round from the last to the first", async () => {
  const name = () => text("#dock .pin-name");
  expect(await name()).toBe("The oldest answer");
  await press("C-x r n");
  await until(
    `document.querySelector("#dock .pin-name")?.textContent === "Here is the list."`,
  );
  // The box stays open, as it was.
  expect(await boxOpen()).toBe(true);
  await press("C-x r p");
  await until(
    `document.querySelector("#dock .pin-name")?.textContent === "The oldest answer"`,
  );
  await press("C-x r p");
  await until(
    `document.querySelector("#dock .pin-name")?.textContent === "Here is the list."`,
  );
});

test("C-x r L lists the pins of all agents, the newest block first: Open shows a conversation at its block, and Unpin takes a pin off", async () => {
  await load(new URL("/", base).href);
  await until(`!!document.querySelector(".buffer.overview")`);
  const labels = () =>
    js<string[]>(
      `[...document.querySelectorAll("#palette-list li .label")].map((l) => l.firstChild.textContent)`,
    );
  await press("C-x r L");
  await until(`document.getElementById("palette").open`);
  // The old agent's lines were written last. A pin from before titles has none.
  expect(await labels()).toEqual([
    "Old answer to keep",
    "Here is the list.",
    "The oldest answer",
    "A pinned block",
  ]);
  expect(await text("#palette-list li:first-child")).toContain("Closed");
  // Open: the work agent's conversation, at the oldest answer, on an older page.
  await press("<down>");
  await press("<down>");
  await press("RET");
  await until(`location.pathname === "/agents/local/work"`);
  await until(
    `document.querySelector("#entries > .selected")?.textContent.includes("The oldest answer")`,
  );
  // Unpin, the second action, of the pin of no block.
  await press("C-x r L");
  await until(`document.getElementById("palette").open`);
  for (let i = 0; i < 3; i++) await press("<down>");
  await press("TAB");
  await until(
    `[...document.querySelectorAll("#palette-list li")].some((l) => l.textContent.includes("Unpin"))`,
  );
  await press("<down>");
  await press("RET");
  await until(`document.getElementById("echo").textContent === "Unpinned"`);
  const pins = (await (await fetch(new URL("api/pins", base))).json()) as {
    pins: { block: string }[];
  };
  expect(pins.pins.map((p) => p.block)).not.toContain("9.0.zzzzzz");
});

test("a closed agent's page shows its pins without a prompt box, refuses new pins, and unpins them live", async () => {
  const repinOld = async () => {
    const res = await fetch(new URL("api/agents/local/old/pins", base), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: new URL(base).origin,
      },
      body: JSON.stringify({
        action: "pin",
        block: oldPinBlock,
        title: "Old answer to keep",
      }),
    });
    expect(res.status).toBe(200);
  };

  await load(new URL(closedPage, base).href);
  await until(`!document.getElementById("dock").hidden`);
  await until(
    `document.querySelector("#dock .pin-name")?.textContent === "Old answer to keep"`,
  );
  expect(
    await js<boolean>(
      `document.querySelector("#dock .prompt-box")?.checkVisibility() ?? false`,
    ),
  ).toBe(false);
  // The pinned block shows its margin unpin command.
  expect(
    await js<boolean>(`document.querySelector(".block-commands .pin").hidden`),
  ).toBe(false);
  expect(await text(".block-commands .pin")).toStartWith("unpin");

  // Moving to the unpinned prompt hides the pin command and refuses C-x r m.
  await press("p");
  await until(
    `document.querySelector("#entries > .selected")?.textContent.includes("Old question")`,
  );
  expect(
    await js<boolean>(`document.querySelector(".block-commands .pin").hidden`),
  ).toBe(true);
  await press("C-x r m");
  await until(
    `document.getElementById("echo").textContent.includes("Only a live agent's blocks can be pinned")`,
  );

  // Moving back to the pinned block and pressing C-x r m unpins it immediately.
  await press("n");
  await until(
    `document.querySelector("#entries > .selected")?.textContent.includes("Old answer to keep")`,
  );
  await press("C-x r m");
  await until(`document.getElementById("echo").textContent === "Unpinned"`);
  await until(`document.getElementById("dock").hidden`);
  expect(
    await js<boolean>(`!!document.querySelector("#entries > .entry.pinned")`),
  ).toBe(false);
  const afterKey = (await (await fetch(new URL("api/pins", base))).json()) as {
    pins: { block: string }[];
  };
  expect(afterKey.pins.map((p) => p.block)).not.toContain(oldPinBlock);

  // C-x r l unpins on the closed page too, updating it immediately.
  await repinOld();
  await load(new URL(closedPage, base).href);
  await until(`!document.getElementById("dock").hidden`);
  await press("C-x r l");
  await until(`document.getElementById("palette").open`);
  await press("TAB");
  await until(
    `[...document.querySelectorAll("#palette-list li")].some((l) => l.textContent.includes("Unpin"))`,
  );
  // Actions on a closed page: Show it in the pin box, Go to the block, Unpin, Write a note (no Rename).
  expect(
    await js<string[]>(
      `[...document.querySelectorAll("#palette-list li .label")].map((l) => l.firstChild.textContent)`,
    ),
  ).toEqual([
    "Show it in the pin box",
    "Go to the block",
    "Unpin",
    "Write a note",
  ]);
  await press("<down>");
  await press("<down>");
  await press("RET");
  await until(`document.getElementById("echo").textContent === "Unpinned"`);
  await until(`document.getElementById("dock").hidden`);

  // The pin box's unpin button updates the closed page immediately.
  await repinOld();
  await load(new URL(closedPage, base).href);
  await until(`!document.getElementById("dock").hidden`);
  if (!(await boxOpen())) await press("C-x r b");
  await until(`!!document.querySelector('#dock .pin-box [data-pin="unpin"]')`);
  await js(
    `document.querySelector('#dock .pin-box [data-pin="unpin"]').click()`,
  );
  await until(`document.getElementById("echo").textContent === "Unpinned"`);
  await until(`document.getElementById("dock").hidden`);

  // C-x r L unpinning updates an already-open closed page too.
  await repinOld();
  await load(new URL(closedPage, base).href);
  await until(`!document.getElementById("dock").hidden`);
  await press("C-x r L");
  await until(`document.getElementById("palette").open`);
  await press("TAB");
  await until(
    `[...document.querySelectorAll("#palette-list li")].some((l) => l.textContent.includes("Unpin"))`,
  );
  await press("<down>");
  await press("RET");
  await until(`document.getElementById("echo").textContent === "Unpinned"`);
  await until(`document.getElementById("dock").hidden`);
});

test("open pin box, side chat, and a long prompt share the dock without hiding the conversation", async () => {
  await load(new URL("/agents/local/work", base).href);
  await until(
    `[...document.querySelectorAll("#entries > .entry")].some((b) => b.textContent.includes("The salary is paid."))`,
  );
  await until(`!document.querySelector("#dock .pin-box")?.hidden`);
  // Ensure the pin box is open on the long list, and the side chat is open.
  if (!(await boxOpen())) await press("C-x r b");
  await until(`!!document.querySelector("#dock .pin-box.open .pin-block")`);
  if (
    await js<boolean>(
      `document.querySelector("#dock .side-box")?.matches(".aside, [hidden]") ?? true`,
    )
  ) {
    await press("C-c b");
  }
  await until(
    `!document.querySelector("#dock .side-box")?.matches(".aside, [hidden]")`,
  );
  // Fill the prompt box with 50 lines so all three boxes compete for space.
  await js(`(() => {
    const t = document.querySelector("#dock textarea");
    t.value = Array.from({ length: 50 }, (_, i) => "line " + (i + 1)).join("\\n");
    t.dispatchEvent(new Event("input", { bubbles: true }));
  })()`);
  const metrics = () =>
    js<{
      conversation: number;
      dockOverflow: number;
      pinH: number;
      sideH: number;
      promptH: number;
      promptScrolls: boolean;
    }>(`(() => {
      const head = document.querySelector(".page-head").getBoundingClientRect();
      const dock = document.getElementById("dock");
      const dockRect = dock.getBoundingClientRect();
      const pin = dock.querySelector(".pin-box");
      const side = dock.querySelector(".side-box");
      const ta = dock.querySelector("textarea");
      return {
        conversation: Math.round(dockRect.top - head.bottom),
        dockOverflow: Math.round(dock.scrollHeight - dock.clientHeight),
        pinH: Math.round(pin.getBoundingClientRect().height),
        sideH: Math.round(side.getBoundingClientRect().height),
        promptH: Math.round(ta.getBoundingClientRect().height),
        promptScrolls: ta.scrollHeight > ta.clientHeight,
      };
    })()`);
  await until(
    `(() => {
      const head = document.querySelector(".page-head").getBoundingClientRect();
      const dock = document.getElementById("dock");
      const ta = dock.querySelector("textarea");
      return dock.getBoundingClientRect().top - head.bottom >= 100 &&
        dock.scrollHeight <= dock.clientHeight + 2 &&
        ta.scrollHeight > ta.clientHeight;
    })()`,
  );
  const open = await metrics();
  expect(open.conversation).toBeGreaterThanOrEqual(100);
  expect(open.dockOverflow).toBeLessThanOrEqual(2);
  expect(open.pinH).toBeGreaterThanOrEqual(64);
  expect(open.sideH).toBeGreaterThanOrEqual(60);
  expect(open.promptH).toBeGreaterThanOrEqual(87);
  expect(open.promptScrolls).toBe(true);

  // Folding the pin box gives the prompt box room to grow taller.
  await press("C-x r b");
  await until(`!document.querySelector("#dock .pin-box.open .pin-block")`);
  await until(
    `Math.round(document.querySelector("#dock textarea").getBoundingClientRect().height) > ${open.promptH}`,
  );
  const folded = await metrics();
  expect(folded.conversation).toBeGreaterThanOrEqual(100);
  expect(folded.promptH).toBeGreaterThan(open.promptH);
});

test("horizontal resizers above the prompt, side chat, and pin box resize them and double-click resets", async () => {
  const dragHandle = async (pane: "pin" | "side" | "prompt", dy: number) => {
    const pos = await js<{ x: number; y: number }>(`(() => {
      const r = document.querySelector('#dock .dock-resizer[data-resize="${pane}"]').getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`);
    const mouse = (type: string, y: number, buttons: number) =>
      cdp("Input.dispatchMouseEvent", {
        type,
        x: pos.x,
        y,
        button: "left",
        buttons,
        clickCount: 1,
      });
    await mouse("mousePressed", pos.y, 1);
    for (let i = 1; i <= 5; i++)
      await mouse("mouseMoved", pos.y + (dy * i) / 5, 1);
    await mouse("mouseReleased", pos.y + dy, 0);
  };
  const dblclickHandle = (pane: "pin" | "side" | "prompt") =>
    js(
      `document.querySelector('#dock .dock-resizer[data-resize="${pane}"]').dispatchEvent(new MouseEvent("dblclick", { bubbles: true }))`,
    );
  const heightOf = (selector: string) =>
    js<number>(
      `Math.round(document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect().height)`,
    );

  // Clear the prompt to its short base height and close side chat for a clean prompt-only drag.
  await js(`(() => {
    const t = document.querySelector("#dock textarea");
    t.value = "";
    t.dispatchEvent(new Event("input", { bubbles: true }));
  })()`);
  if (
    !(await js<boolean>(
      `document.querySelector("#dock .side-box")?.matches(".aside, [hidden]") ?? true`,
    ))
  ) {
    await press("C-c b");
  }
  await until(
    `document.querySelector("#dock .side-box")?.matches(".aside, [hidden]") ?? true`,
  );
  await until(
    `Math.round(document.querySelector("#dock textarea").getBoundingClientRect().height) <= 95`,
  );
  const promptBase = await heightOf("#dock textarea");

  // Dragging the prompt resizer up grows even an empty prompt box.
  await dragHandle("prompt", -80);
  await until(
    `Math.round(document.querySelector("#dock textarea").getBoundingClientRect().height) >= ${promptBase + 60}`,
  );
  expect(await heightOf("#dock textarea")).toBeGreaterThanOrEqual(
    promptBase + 60,
  );
  // Double-clicking the prompt resizer resets it back to its base height.
  await dblclickHandle("prompt");
  await until(
    `Math.round(document.querySelector("#dock textarea").getBoundingClientRect().height) <= ${promptBase + 2}`,
  );

  // Open both pin box and side chat, then drag the side and pin resizers.
  if (!(await boxOpen())) await press("C-x r b");
  await until(`!!document.querySelector("#dock .pin-box.open .pin-block")`);
  await press("C-c b");
  await until(
    `!document.querySelector("#dock .side-box")?.matches(".aside, [hidden]")`,
  );
  await until(
    `!document.querySelector('#dock .dock-resizer[data-resize="pin"]').hidden && !document.querySelector('#dock .dock-resizer[data-resize="side"]').hidden`,
  );

  const sideBefore = await heightOf("#dock .side-box");
  await dragHandle("side", -40);
  await until(
    `Math.round(document.querySelector("#dock .side-box").getBoundingClientRect().height) >= ${sideBefore + 25}`,
  );
  const sideAfter = await heightOf("#dock .side-box");
  expect(sideAfter).toBeGreaterThanOrEqual(sideBefore + 25);

  // Reset side chat and drag the pin box taller.
  await dblclickHandle("side");
  await until(
    `Math.round(document.querySelector("#dock .side-box").getBoundingClientRect().height) <= ${sideBefore + 2}`,
  );
  const pinBefore = await heightOf("#dock .pin-box");
  await dragHandle("pin", -40);
  await until(
    `Math.round(document.querySelector("#dock .pin-box").getBoundingClientRect().height) >= ${pinBefore + 20}`,
  );
  const conversation = await js<number>(
    `Math.round(document.getElementById("dock").getBoundingClientRect().top - document.querySelector(".page-head").getBoundingClientRect().bottom)`,
  );
  expect(conversation).toBeGreaterThanOrEqual(90);

  // Clean up manual heights via double-click.
  await dblclickHandle("pin");
});

test("C-x r N on a pinned block and Write a note in C-x r L on marked pins write notes, in a Markdown block, and then ask whether the pins go", async () => {
  await load(new URL("/agents/local/work", base).href);
  await until(`${box} === document.activeElement`);
  await until(
    `[...document.querySelectorAll("#entries > .entry")].some((b) => b.textContent.includes("The salary is paid."))`,
  );
  await press("ESC");
  await press("M->");
  await press("p");
  await press("p");
  expect(await selected()).toEqual([await keyWith("Here is the list")]);
  await press("C-x r N");
  // The dialog asks whether the pin goes, and n keeps it.
  await until(`!!document.querySelector("dialog.confirm[open]")`);
  expect(await text("dialog.confirm[open] [data-question]")).toBe(
    "Unpin the block too?",
  );
  await press("n");
  await until(
    `document.getElementById("echo").textContent === "Noted in inbox.org: Here is the list."`,
  );
  expect(
    await js<string | null>(
      `document.querySelector("#echo a")?.getAttribute("href") ?? null`,
    ),
  ).toStartWith("/notes#heading=id:");
  const address = addressOf(
    WORK,
    WORK.findIndex((l) => l.includes("Here is the list")),
  );
  const notes = async () => {
    const res = await fetch(new URL("api/org/notes?agent=local:work", base));
    const { notes } = (await res.json()) as {
      notes: { title: string; text: string; tie: { source: string } }[];
    };
    return notes.filter((n) => n.tie.source.endsWith(`#${address}`));
  };
  // The server reads the written file a moment after it answered.
  await waitFor(async () => (await notes()).length === 1, "the note");
  const [note] = await notes();
  expect(note?.title).toBe("Here is the list.");
  // A note's text as a card's edit holds it: the title, then the text.
  expect(note?.text).toStartWith(
    "Here is the list.\n#+begin_src markdown\nHere is the list. Most urgent first.\n\n1. Pay the salary\n",
  );
  expect(note?.text.trimEnd()).toEndWith("12. Move the money\n#+end_src");

  // The list of all pins writes a note from each marked pin, and y unpins them.
  await press("C-x r L");
  await until(`document.getElementById("palette").open`);
  const labels = await js<string[]>(
    `[...document.querySelectorAll("#palette-list li .label")].map((l) => l.firstChild.textContent)`,
  );
  const at = labels.indexOf("Here is the list.");
  expect(labels[at + 1]).toBe("The oldest answer");
  for (let i = 0; i < at; i++) await press("<down>");
  await press("C-SPC");
  await press("C-SPC");
  expect(
    await js<number>(
      `document.querySelectorAll("#palette-list li[data-marked]").length`,
    ),
  ).toBe(2);
  await press("TAB");
  await until(
    `[...document.querySelectorAll("#palette-list li")].some((l) => l.textContent.includes("Write a note"))`,
  );
  await press("<down>");
  await press("<down>");
  await press("RET");
  await until(`!!document.querySelector("dialog.confirm[open]")`);
  expect(await text("dialog.confirm[open] [data-question]")).toBe(
    "Unpin the 2 blocks too?",
  );
  await press("y");
  await until(
    `document.getElementById("echo").textContent === "Noted in inbox.org: Here is the list., The oldest answer. Unpinned"`,
  );
  await waitFor(async () => (await notes()).length === 2, "the second note");
  const pins = (await (await fetch(new URL("api/pins", base))).json()) as {
    pins: { block: string }[];
  };
  expect(pins.pins.map((p) => p.block)).not.toContain(address);
  expect(pins.pins.map((p) => p.block)).not.toContain(addressOf(WORK, 1));
});

test("progress history opens its source, including older pages and closed conversations", async () => {
  const height = () =>
    js<number>(`document.getElementById("header-line").offsetHeight`);
  await saveSummary("work", workSession, WORK);
  for (const [path, block] of [
    ["/agents/local/work", addressOf(WORK, 1)],
    [closedPage, oldPinBlock],
  ] as const) {
    await load(new URL(path, base).href);
    if (path !== closedPage) {
      await until(
        `document.querySelector("#summary .work")?.textContent === "Review the list"`,
      );
      const before = await height();
      await saveSummary("work", workSession, WORK, 1);
      await until(`!document.getElementById("progress-button").hidden`);
      await saveSummary("work", workSession, WORK, WORK.length - 1);
      expect(await height()).toBe(before);
    }
    await until(
      `document.getElementById("progress-button")?.checkVisibility()`,
    );
    const folded = await height();
    const first = `document.activeElement?.matches("#milestones button") && document.activeElement.textContent.includes("First answer received")`;
    if (path === closedPage) {
      await js(`document.getElementById("progress-button").click()`);
    } else {
      const paid = `document.activeElement?.matches("#milestones button") && document.activeElement.textContent.includes("Salary paid")`;
      await js(`document.querySelector("#dock textarea").focus()`);
      await press("C-x p");
      await until(paid);
      await press("C-x p");
      await until(`document.activeElement?.matches("#dock textarea")`);
      await press("C-x p");
      await until(paid);
      await press("n");
      await until(first);
      await press("p");
      await until(paid);
      await press("q");
      await until(`!document.getElementById("progress-history")`);
      await press("C-x p");
      await until(paid);
      await press("M->");
    }
    await until(first);
    expect(await height()).toBe(folded);
    // M-RET jumps to the block in the conversation while keeping Progress open and focused.
    await press("M-RET");
    await until(
      `document.querySelector("#entries > .selected")?.dataset.block === ${JSON.stringify(block)}`,
    );
    expect(
      await js<boolean>('document.getElementById("progress-history") !== null'),
    ).toBe(true);
    await until(first);
    // RET jumps to the block, keeps Progress open, and focuses the conversation.
    await press("RET");
    await until(
      `document.querySelector("#entries > .selected")?.dataset.block === ${JSON.stringify(block)}`,
    );
    expect(
      await js<boolean>(
        'document.getElementById("progress-history")?.classList.contains("inactive-part") === true',
      ),
    ).toBe(true);
    // M-, steps back into Progress, and q closes it.
    await press("M-,");
    await until(first);
    await press("q");
    await until(`!document.getElementById("progress-history")`);
    if (path !== closedPage)
      await until(`document.activeElement?.matches("#dock textarea")`);
  }
});
