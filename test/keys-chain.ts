// Browser check of a conversation after two harness switches. Run it with
// `just keys ./test/keys-chain.ts`.
//
// One fake agent continues a chain of three stints in mixed formats: Claude
// Code, then Codex, then Pi (test/fake-chain.ts). The check scrolls the
// conversation to its top, which loads an older page per stint, and checks
// each reply's program, the switches' dividers, and that Rewind and Edit
// refuse an entry of an earlier stint. Then it appends to the Pi session,
// and the page follows the newest stint live. It stops only its own units.

import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { appendFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import {
  cdp,
  js,
  load,
  press,
  SCROLLER,
  startChrome,
  startTestDashboard,
  stopChrome,
  text,
  until,
} from "./browser.ts";
import { chainAgent } from "./fake-chain.ts";
import { CHECK_MS, fakeSession } from "./fake-session.ts";

const session = fakeSession("keys");
setDefaultTimeout(CHECK_MS);

let dashboard: Awaited<ReturnType<typeof startTestDashboard>> | undefined;
let page = "";
let pi = "";

beforeAll(async () => {
  session.start();
  const folder = join(session.dir, "chain");
  await mkdir(folder, { recursive: true });
  const workspace = await session.workspace("chain", "chain", folder);
  pi = await chainAgent(session, {
    id: "chain",
    name: "chain",
    workspace,
    folder,
  });
  dashboard = await startTestDashboard(session);
  page = new URL("agents/local/chain", dashboard.url).href;
  await startChrome(join(session.dir, "chrome"), dashboard.url.origin);
}, 60_000);

afterAll(async () => {
  await stopChrome();
  await dashboard?.stop();
  await session.stop();
}, 30_000);

const SWITCH_TO_CODEX =
  "Switched from Claude Code · claude-opus-5-5 to Codex · gpt-6.2-sol";
const SWITCH_TO_PI =
  "Switched from Codex · gpt-6.2-sol to Pi · openrouter/xiaomi/mimo";

/** The block that shows `text` first, as a JS expression. */
const blockWith = (text: string) =>
  `[...document.querySelectorAll("#entries > [data-key]")].find((b) => b.textContent.includes(${JSON.stringify(text)}))`;
/** The program that the gutter of the reply with `text` names. */
const programOf = (text: string) =>
  js<string>(
    `getComputedStyle(${blockWith(text)}.querySelector(".harness"), "::before").content`,
  );
/** How many blocks show `text`. */
const blocksWith = (text: string) =>
  js<number>(
    `[...document.querySelectorAll("#entries > [data-key]")].filter((b) => b.textContent.includes(${JSON.stringify(text)})).length`,
  );

test("a chain of three stints scrolls to its top, each reply names its stint's program, Rewind and Edit refuse an earlier stint, and the newest stint follows live", async () => {
  await load(page);
  await until(`!!${blockWith("Is the changelog right?")}`);
  // Each scroll to the top loads the next older page, one per stint. The
  // page loads one by itself too while its top is within a screen.
  await until(
    `(${SCROLLER}.scrollTop = 0, !!${blockWith("Find the flaky test.")})`,
  );
  await until(
    `document.getElementById("top").textContent === "The start of the conversation."`,
  );

  // An older page that ends at a stint's start adds no line twice.
  for (const line of [
    "Find the flaky test.",
    "Now fix it.",
    "Fixed the retry delay.",
    "Add a changelog line.",
    "Yes, it names the fix.",
  ])
    expect(await blocksWith(line)).toBe(1);

  expect(await programOf("Fixed the retry delay.")).toBe('"codex"');
  expect(await programOf("Added.")).toBe('"codex"');
  expect(await programOf("Yes, it names the fix.")).toBe('"pi"');
  expect(await programOf("Got the screenshot.")).toBe('"claude"');

  // Each switch has its divider, whose fold holds the note that the next
  // model got. The Codex stint's compaction keeps its own.
  const dividers = await js<{ label: string; fold: string }[]>(
    `[...document.querySelectorAll("#entries > .divider")].map((d) => ({
      label: d.querySelector(".head .who").textContent,
      fold: d.querySelector("summary")?.textContent ?? "",
    }))`,
  );
  expect(dividers).toContainEqual({
    label: `${SWITCH_TO_CODEX}→ Codex · gpt-6.2-sol`,
    fold: "What the next model got",
  });
  expect(dividers).toContainEqual({
    label: `${SWITCH_TO_PI}→ Pi · openrouter/xiaomi/mimo`,
    fold: "What the next model got",
  });
  expect(dividers).toContainEqual({ label: "Compacted", fold: "Details" });
  await js(`${blockWith(SWITCH_TO_PI)}.querySelector("summary").click()`);
  await until(
    `${blockWith(SWITCH_TO_PI)}.querySelector(".text")?.textContent.includes("You go on with it now.")`,
  );

  // Only the newest stint's prompts can be rewound to.
  const rewinds = await js<boolean[]>(
    `[...document.querySelectorAll("#entries > .prompt")].map((p) => !!p.querySelector(".rewind"))`,
  );
  expect(rewinds.at(-1)).toBe(true);
  expect(rewinds.slice(0, -1).every((r) => !r)).toBe(true);
  // The prompt box has the focus at first.
  await until(`document.activeElement.matches("#dock textarea")`);
  await press("ESC");
  await press("M-<");
  await until(
    `document.querySelector("#entries > .selected")?.textContent.includes("Find the flaky test.")`,
  );
  await press("r");
  await until(
    `document.getElementById("echo").textContent === "This prompt ran in Claude Code · claude-opus-5-5, before a harness switch: a rewind goes back only to a prompt since the newest switch"`,
  );
  expect(
    await js<boolean>(`document.getElementById("rewind-dialog").open`),
  ).toBe(false);
  await press("e");
  await until(`!!document.querySelector(".block-editor")`);
  expect(await text(".block-editor .editor-bar .muted")).toBe(
    "This entry ran in Claude Code · claude-opus-5-5, before a harness switch: an edit changes only an entry since the newest switch. Copy from the text, or close the editor.",
  );
  expect(
    await js<number>(`document.querySelectorAll(".block-editor .save").length`),
  ).toBe(0);
  expect(
    await js<boolean>(
      `document.querySelector(".block-editor textarea").readOnly`,
    ),
  ).toBe(true);
  await js(`document.querySelector(".block-editor .close").click()`);
  await until(`!document.querySelector(".block-editor")`);

  // The Pi session goes on, and the page follows it.
  await press("M->");
  const line = (record: object) => `${JSON.stringify(record)}\n`;
  await appendFile(
    pi,
    line({
      id: "p8",
      parentId: "p7",
      timestamp: "2026-11-25T10:38:00.000Z",
      type: "message",
      message: {
        role: "user",
        content: [{ type: "text", text: "Does it need a date?" }],
        timestamp: 8,
      },
    }) +
      line({
        id: "p9",
        parentId: "p8",
        timestamp: "2026-11-25T10:39:00.000Z",
        type: "message",
        message: {
          role: "assistant",
          provider: "openrouter",
          model: "xiaomi/mimo",
          content: [{ type: "text", text: "No, the release adds it." }],
          stopReason: "stop",
          timestamp: 9,
        },
      }),
  );
  await until(`!!${blockWith("No, the release adds it.")}`);
  // The view follows the bottom.
  await until(
    `${SCROLLER}.scrollTop + ${SCROLLER}.clientHeight >= ${SCROLLER}.scrollHeight - 2`,
  );
  expect(await programOf("No, the release adds it.")).toBe('"pi"');
  // The new prompt is the newest stint's, so it can be rewound to.
  expect(
    await js<boolean>(
      `!!${blockWith("Does it need a date?")}.querySelector(".rewind")`,
    ),
  ).toBe(true);
});

test("on a phone, a switch's divider names only the side that it went to", async () => {
  await load(page);
  await until(`!!${blockWith(SWITCH_TO_PI)}`);
  try {
    await cdp("Emulation.setDeviceMetricsOverride", {
      width: 390,
      height: 844,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await until(
      `${blockWith(SWITCH_TO_PI)}.querySelector(".long").offsetWidth === 0`,
    );
    expect(
      await js<string>(
        `${blockWith(SWITCH_TO_PI)}.querySelector(".head .who").innerText`,
      ),
    ).toBe("→ Pi · openrouter/xiaomi/mimo");
  } finally {
    await cdp("Emulation.clearDeviceMetricsOverride");
  }
});
