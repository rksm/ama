// Browser check of the conversation page's side of branches and merges
// (BRIEF.org, "On the conversation page" and "The menus"). Run it with
// `just keys ./test/keys-branches.ts`.
//
// A fake agent "root" continues a Claude Code conversation that the check
// writes: three turns, and a merge by message from an earlier branch. F on
// its second reply opens the branch dialog, which starts the branch "try b"
// after that turn. The check then writes the branch's transcript: the two
// shared turns and one of its own. The root's page shows the line of the
// branch that leaves after its second turn, and the branch's page folds the
// shared blocks. The menus of C-c g open, the side chat starts at a block,
// and the merge box shows each way and merges all of the branch's turns
// into the root, as history, which the fake appends to the transcript. It
// stops only its own units.

import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  branchStartText,
  mergeMarkerText,
} from "../src/conversation/marker.ts";
import type { AgentsJson } from "../src/view/view.ts";
import {
  cdp,
  js,
  load,
  press,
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

const session = fakeSession("branches");
const CLAUDE_DIR = join(session.dir, "claude");
const TRANSCRIPTS = join(CLAUDE_DIR, "projects", "-tmp");
const rootSession = crypto.randomUUID();

setDefaultTimeout(CHECK_MS);

/** Each line's time, a minute apart, and its uuid after the one before. */
let clock = Date.parse("2026-12-05T10:00:00Z");
let parent: string | null = null;
const line = (record: object) => {
  clock += 60_000;
  const uuid = crypto.randomUUID();
  const text = `${JSON.stringify({
    timestamp: new Date(clock).toISOString(),
    uuid,
    parentUuid: parent,
    sessionId: rootSession,
    ...record,
  })}\n`;
  parent = uuid;
  return text;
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

/** The merge by message that the root got from an earlier branch, before the check starts. */
const MESSAGE = `${mergeMarkerText({
  id: "bm-00000000-0000-4000-8000-000000000001",
  way: "message",
  source: {
    agent: "early",
    name: "early idea",
    harness: "claude",
    model: null,
  },
  upto: 100,
})}\n\nThe token can be stateless.`;

const SHARED = [
  prompt("Calls drop when the relay restarts."),
  reply("The relay closes every socket at once."),
  prompt("Start with A. Keep the patch small."),
  reply("A is in, with retries and backoff."),
];
const ROOT = [
  ...SHARED,
  prompt("Fix the flaky test."),
  reply("The test waits on a fake clock now."),
  prompt(MESSAGE),
  reply("Noted: the token becomes stateless."),
];

let dashboard: Awaited<ReturnType<typeof startTestDashboard>> | undefined;
let base = "";
/** The branch's agent ID, once the dialog started it. */
let branchId = "";

const agents = async () => {
  const res = await fetch(new URL("api/agents", base));
  const view = (await res.json()) as AgentsJson;
  return view.groups.flatMap((g) => g.agents);
};

beforeAll(async () => {
  session.start();
  const workspace = await session.workspace("fam", "fam", "/tmp");
  mkdirSync(TRANSCRIPTS, { recursive: true });
  await Bun.write(join(TRANSCRIPTS, `${rootSession}.jsonl`), ROOT.join(""));
  await session.agent("root", workspace, {
    name: "root",
    folder: "/tmp",
    continue: rootSession,
    transcript: { agent: "claude", configDir: CLAUDE_DIR },
  });
  await Bun.write(
    join(session.dir, "config.yaml"),
    `clippy-profile: fake\nprofiles:\n  fake: ${fakeConfigProfile({ agent: "claude", configDir: CLAUDE_DIR })}\n`,
  );
  dashboard = await startTestDashboard(session);
  base = dashboard.url.href;
  await waitFor(
    async () =>
      (await agents()).find((a) => a.agentId === "root")?.session?.agent ===
      "claude",
    "the root agent",
  );
  await startChrome(join(session.dir, "chrome"), dashboard.url.origin);
}, 60_000);

afterAll(async () => {
  await stopChrome();
  await dashboard?.stop();
  await session.stop();
}, 30_000);

/** The block whose text holds `words`, as a JS expression. */
const blockWith = (words: string) =>
  `[...document.querySelectorAll("#entries > [data-key]")].find((b) => b.textContent.includes(${JSON.stringify(words)}))`;
const echoText = () => text("#echo");
/** The items of the open menu, as their labels and keys. */
const menuItems = () =>
  js<string[]>(
    `[...document.querySelectorAll(".menu:popover-open .menu-item")].map((b) => b.textContent)`,
  );

/**
 * Whether the open menu shows each item whole within its width, with the
 * item's key in sight, without scrolling sideways.
 */
const menuFits = () =>
  js<boolean>(`(() => {
    const menu = document.querySelector(".menu:popover-open");
    const right = menu.getBoundingClientRect().right;
    return menu.scrollWidth <= menu.clientWidth &&
      [...menu.querySelectorAll(".menu-item kbd")].every(
        (k) => k.getClientRects().length === 0 || k.getBoundingClientRect().right <= right,
      );
  })()`);

/** Selects the block that holds `words`, by n and p from the top. */
async function selectBlock(words: string): Promise<void> {
  await press("M-<");
  for (let i = 0; i < 40; i++) {
    if (
      await js<boolean>(
        `!!document.querySelector("#entries > .selected")?.textContent.includes(${JSON.stringify(words)})`,
      )
    )
      return;
    await press("n");
  }
  throw new Error(`no block with "${words}"`);
}

test("F on a reply starts a branch after its turn, the root shows the line of the branch that leaves there, and the branch folds the blocks that it shares", async () => {
  await load(new URL("agents/local/root", base).href);
  await until(`!!${blockWith("Noted: the token becomes stateless.")}`);
  // A merge by message shows as one entry, with its source as a chip and its body.
  await until(
    `${blockWith("The token can be stateless.")}?.matches(".merge-divider")`,
  );
  expect(
    await js<string>(
      `${blockWith("The token can be stateless.")}.querySelector(".branch-chip").textContent`,
    ),
  ).toBe("early idea");
  expect(
    await js<boolean>(
      `!!${blockWith("The token can be stateless.")}.querySelector(".rewind")`,
    ),
  ).toBe(false);

  await press("ESC");
  await selectBlock("A is in, with retries and backoff.");
  await press("F");
  await until(`document.getElementById("fork-dialog").open`);
  expect(await text("#fork-title")).toBe("New branch");
  expect(await text("#fork-after")).toBe(
    'After turn 2, "Start with A. Keep the patch small.".',
  );
  await js(`document.getElementById("fork-tab").select()`);
  await type("try b");
  await press("RET");
  await until(`location.pathname !== "/agents/local/root"`);
  branchId = await js<string>(`location.pathname.split("/").at(-1)`);
  const branch = (await agents()).find((a) => a.agentId === branchId);
  expect(branch?.branch).toEqual({ parent: "root", turns: 2, told: false });

  // The fake writes no transcript: the check writes the branch's, with the
  // shared turns and one of its own.
  await waitFor(
    async () =>
      !!(await agents()).find((a) => a.agentId === branchId)?.session?.value,
    "the branch's conversation",
  );
  const own = (await agents()).find((a) => a.agentId === branchId)?.session
    ?.value as string;
  await Bun.write(
    join(TRANSCRIPTS, `${own}.jsonl`),
    [
      ...SHARED,
      // The branch's first prompt, as the runner sends it: with the marker
      // of its start.
      prompt(
        `${branchStartText({ agent: branchId, name: "try b", parent: "root", parentName: "root", turns: 2, folder: "/tmp" })}\n\nBuild B instead of A.`,
      ),
      reply("B is in: a going-away frame."),
    ].join(""),
  );
  // A prompt that the fake takes makes the family ask again.
  await session.prompt(branchId, "hello");
  await load(new URL(`agents/local/${branchId}`, base).href);
  await until(`!!${blockWith("B is in: a going-away frame.")}`);
  await until(
    `document.querySelector("#entries > .run[data-fold='shared']")?.textContent === "4 blocks from root"`,
  );
  // The branch's first prompt reads as typed, with the marker of its start
  // folded above it, closed.
  const START = `${blockWith("Build B instead of A.")}.querySelector("details.branch-start")`;
  expect(
    await js<string>(`${START}.querySelector("summary").textContent`),
  ).toBe("branch of root");
  expect(await js<boolean>(`${START}.open`)).toBe(false);
  expect(
    await js<string>(`${START}.querySelector("pre").textContent`),
  ).toStartWith('You are a new agent from here on: "try b"');
  expect(
    await js<string>(
      `${blockWith("Build B instead of A.")}.querySelector(".markdown").textContent.trim()`,
    ),
  ).toBe("Build B instead of A.");
  // A click on its line opens it, and another closes it.
  await js(`${START}.querySelector("summary").click()`);
  expect(await js<boolean>(`${START}.open`)).toBe(true);
  await js(`${START}.querySelector("summary").click()`);
  expect(await js<boolean>(`${START}.open`)).toBe(false);
  // The shared blocks hide until TAB opens their fold: they take no room.
  expect(
    await js<boolean>(`${blockWith("Start with A.")}?.hidden ?? true`),
  ).toBe(true);
  expect(
    await js<number>(
      `${blockWith("Start with A.")}.getBoundingClientRect().height`,
    ),
  ).toBe(0);
  await press("ESC");
  await press("M-<");
  await press("TAB");
  await until(`${blockWith("Start with A.")}?.hidden === false`);
  // The open fold's line stays a block of the list: the moves by a block
  // and by a line come back to it, and TAB closes it again.
  const onFold = () =>
    js<boolean>(
      `document.querySelector("#entries > .selected")?.dataset.fold === "shared"`,
    );
  await press("n");
  expect(await onFold()).toBe(false);
  await press("p");
  expect(await onFold()).toBe(true);
  await press("<down>");
  expect(await onFold()).toBe(false);
  await press("<up>");
  expect(await onFold()).toBe(true);
  await press("TAB");
  await until(`${blockWith("Start with A.")}?.hidden === true`);
  expect(await onFold()).toBe(true);
  // M-< from the end of a long page selects the fold's line, scrolls it
  // into view, and leaves no cursor behind in the last block.
  await js(
    `(() => { const sheet = new CSSStyleSheet(); sheet.replaceSync("#entries > .entry { min-height: 60vh }"); document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet]; })()`,
  );
  await press("M->");
  await until(`document.querySelector(".buffer.conversation").scrollTop > 100`);
  await press("M-<");
  expect(await onFold()).toBe(true);
  expect(
    await js<boolean>(
      `(() => { const fold = document.querySelector("#entries > .selected").getBoundingClientRect(); const view = document.querySelector(".buffer.conversation").getBoundingClientRect(); return fold.top >= view.top && fold.bottom <= view.bottom; })()`,
    ),
  ).toBe(true);
  expect(await js<number>(`getSelection().rangeCount`)).toBe(0);
  // From the first block under the closed fold, a move by a line reaches it
  // too, over the line of the marker's fold.
  await press("<down>");
  expect(await onFold()).toBe(false);
  await press("<up>");
  expect(await onFold()).toBe(false);
  await press("<up>");
  expect(await onFold()).toBe(true);
  await press("TAB");
  await until(`${blockWith("Start with A.")}?.hidden === false`);

  await load(new URL("agents/local/root", base).href);
  await until(`!!document.querySelector(".branch-line")`);
  expect(await text(".branch-line")).toBe("a branch leaves here try b");
  expect(
    await js<string>(
      `document.querySelector(".branch-line").previousElementSibling.textContent`,
    ),
  ).toContain("A is in, with retries and backoff.");
});

test("C-c g b and C-c g z open the branch and the side chat menus for the selected block, and a side chat remembers its block", async () => {
  await load(new URL("agents/local/root", base).href);
  await until(`!!${blockWith("Noted: the token becomes stateless.")}`);
  await press("ESC");
  await selectBlock("A is in, with retries and backoff.");
  await press("C-c g b");
  await until(`!!document.querySelector(".menu:popover-open")`);
  const items = await menuItems();
  expect(items[0]).toMatch(/^New branch after turn 2, .*c$/);
  expect(items.slice(1)).toEqual(["Rename branchm"]);
  // The block's long quote ends in an ellipsis, so the key stays in sight,
  // also in a phone's bottom sheet.
  expect(await menuFits()).toBe(true);
  await cdp("Emulation.setDeviceMetricsOverride", {
    width: 390,
    height: 844,
    deviceScaleFactor: 1,
    mobile: true,
  });
  expect(await menuFits()).toBe(true);
  await cdp("Emulation.clearDeviceMetricsOverride");
  await press("c");
  await until(`document.getElementById("fork-dialog").open`);
  await press("ESC");
  await until(`!document.getElementById("fork-dialog").open`);

  // x resets the branch to the block's turn: a rewind to the next turn's
  // prompt.
  await press("x");
  await until(`document.getElementById("rewind-dialog").open`);
  await press("ESC");
  await until(`!document.getElementById("rewind-dialog").open`);

  await press("C-c g z");
  await until(`!!document.querySelector(".menu:popover-open")`);
  expect(await menuFits()).toBe(true);
  await press("z");
  await until(`!!document.querySelector(".side-box:not([hidden])")`);
  expect(await text(".side-box .side-title .muted")).toMatch(
    /^at turn 2, "Start with A\. Keep the patch small\.", not kept/,
  );
  // From the prompt box, which asks the side chat, C-c g m offers to keep it.
  await js(`document.querySelector("#dock textarea").focus()`);
  await press("C-c g m");
  await until(`!!document.querySelector(".menu:popover-open")`);
  expect(await text(".menu:popover-open .menu-note")).toBe(
    "A side chat is no merge source until it is kept as a branch",
  );
  expect(await menuItems()).toEqual(["Promote side chat to branchb"]);
  await press("ESC");
  await until(`!document.querySelector(".menu:popover-open")`);
  await js(`document.activeElement?.blur()`);
  await press("ESC");
  await press("C-c g z");
  await until(`!!document.querySelector(".menu:popover-open")`);
  await press("k");
  await until(`!!document.querySelector(".side-box[hidden]")`);
});

test("a merge by message keeps its draft once over a reload, a second merge keeps the waiting message, and C-c C-c sends it", async () => {
  await load(new URL("agents/local/root", base).href);
  await until(`!!${blockWith("Noted: the token becomes stateless.")}`);
  await press("ESC");
  await press("C-c g m");
  await until(`!!document.querySelector(".menu:popover-open")`);
  await press("m");
  await until(`document.getElementById("palette").open`);
  await type("try b");
  await press("RET");
  await until(
    `document.querySelector(".merge-text")?.value.startsWith("Side answer")`,
  );
  const draft = await js<string>(`document.querySelector(".merge-text").value`);
  // A reload asks for no second draft.
  await js("location.reload()");
  await until(`!!document.querySelector(".merge-share")?.textContent`);
  await Bun.sleep(1000);
  expect(await js<string>(`document.querySelector(".merge-text").value`)).toBe(
    draft,
  );
  // A merge from the same branch takes the waiting message's box, with its text.
  await js(`document.activeElement?.blur()`);
  await press("C-c g m");
  await until(`!!document.querySelector(".menu:popover-open")`);
  await press("t");
  await until(`document.getElementById("palette").open`);
  await type("try b");
  await press("RET");
  await until(
    `document.querySelector(".merge-way[aria-checked=true]")?.textContent === "all its turns"`,
  );
  await press("C-c C-t");
  await until(
    `document.querySelector(".merge-text")?.value === ${JSON.stringify(draft)}`,
  );
  await press("C-c C-c");
  await until(`!!document.querySelector(".merge-box[hidden]")`);
  await until(
    `(document.getElementById("echo").textContent ?? "").startsWith("Merged try b into root as a message")`,
  );
  // The prompt box takes the focus back.
  await until(`!!document.activeElement?.closest("#dock .prompt-box")`);
});

test("the merge box shows each way, steps with C-c C-t, and merges all of the branch's turns as history, which fold under the merge's entry", async () => {
  await load(new URL("agents/local/root", base).href);
  await until(`!!${blockWith("Noted: the token becomes stateless.")}`);
  await press("ESC");
  await press("C-c g m");
  await until(`!!document.querySelector(".menu:popover-open")`);
  expect(await menuFits()).toBe(true);
  // The switch flips, and the menu stays.
  await press("- k");
  await until(
    `document.querySelector(".menu:popover-open [role=menuitemcheckbox]")?.getAttribute("aria-checked") === "true"`,
  );
  await press("- k");
  await until(
    `document.querySelector(".menu:popover-open [role=menuitemcheckbox]")?.getAttribute("aria-checked") === "false"`,
  );
  // The root is the current branch, so the palette asks for the source.
  await press("m");
  await until(`document.getElementById("palette").open`);
  await type("try b");
  await press("RET");
  await until(`!!document.querySelector(".merge-box:not([hidden])")`);
  expect(await text(".merge-head")).toBe("Mergetry bintoroot✕");
  // The draft comes from the fake's side answer, and the message takes it.
  await until(
    `document.querySelector(".merge-text")?.value.startsWith("Side answer")`,
  );
  await until(`document.activeElement.matches(".merge-text")`);
  await until(
    `/^about [\\d,]+( tokens$|% of root's context)/.test(document.querySelector(".merge-share").textContent)`,
  );

  await press("C-c C-t");
  await until(
    `document.querySelector(".merge-way[aria-checked=true]")?.textContent === "picked blocks"`,
  );
  // The source's own blocks, with its last reply ticked.
  await until(`document.querySelectorAll(".merge-pick").length === 2`);
  const ticks = await js<boolean[]>(
    `[...document.querySelectorAll(".merge-pick input")].map((b) => b.checked)`,
  );
  expect(ticks.at(-1)).toBe(true);
  expect(ticks.slice(0, -1).every((t) => !t)).toBe(true);
  expect(await text(".merge-pick:last-child .text")).toBe(
    "B is in: a going-away frame.",
  );

  await press("C-c C-t");
  await until(
    `document.querySelector(".merge-way[aria-checked=true]")?.textContent === "all its turns"`,
  );
  expect(await text(".merge-count")).toBe("1 prompt, 1 reply");

  // A reload keeps the box and its way.
  await js("location.reload()");
  await until(
    `document.querySelector(".merge-way[aria-checked=true]")?.textContent === "all its turns"`,
  );
  await until(`!!document.querySelector(".merge-count")`);
  await js(`document.querySelector(".merge-way[aria-checked=true]").focus()`);
  await press("C-c C-c");
  await until(`!!document.querySelector(".merge-box[hidden]")`);
  await until(
    `(document.getElementById("echo").textContent ?? "").startsWith("Merged try b into root as history")`,
  );
  await until(
    `!!document.querySelector("#entries > .run[data-fold='merged']")`,
  );
  expect(await text("#entries > .run[data-fold='merged'] .run-toggle")).toMatch(
    "1 prompt, 1 reply, 0 tool calls, merged from try b",
  );
  const divider = await js<string>(
    `document.querySelector("#entries > .run[data-fold='merged']").previousElementSibling.textContent`,
  );
  expect(divider).toContain("Merged from");
  expect(divider).toContain("try b");
  expect(divider).toContain("all its turns, as history");
  // The merged prompt shows only when the fold opens, and offers no rewind.
  expect(
    await js<boolean>(`${blockWith("Build B instead of A.")}?.hidden ?? true`),
  ).toBe(true);
  await js(
    `document.querySelector("#entries > .run[data-fold='merged'] .run-toggle").click()`,
  );
  await until(`${blockWith("Build B instead of A.")}?.hidden === false`);
  await selectBlock("Build B instead of A.");
  await press("r");
  await until(
    `document.getElementById("echo").textContent.startsWith("A merge brought this prompt")`,
  );
  expect(await echoText()).toBe(
    "A merge brought this prompt: a rewind goes back only to a prompt of the conversation's own",
  );
});
