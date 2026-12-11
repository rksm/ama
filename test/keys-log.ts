// Keyboard check of the log of a conversation's branches in headless Chrome
// (src/page/log.ts, BRIEF.org, "The log"). `just keys` runs it with the
// other key checks.
//
// The family is real: a fake agent on a Claude Code transcript that the
// check writes, and branches that the fork route starts at its blocks, whose
// transcripts the check writes too, since the fake writes none. The log
// reads it through GET /api/branches, as on Robert's dashboard.

import {
  afterAll,
  beforeAll,
  beforeEach,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { OlderPage } from "../src/server/conversation.ts";
import type { FamilyJson } from "../src/view/branches.ts";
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
  until,
} from "./browser.ts";
import {
  CHECK_MS,
  fakeConfigProfile,
  fakeSession,
  waitFor,
} from "./fake-session.ts";

const session = fakeSession("branches");
/** The config folder of the agents' Claude. */
const CLAUDE_DIR = join(session.dir, "claude");
const PROJECT = join(CLAUDE_DIR, "projects", "-tmp");
const TRANSCRIPT = { agent: "claude", configDir: CLAUDE_DIR };

setDefaultTimeout(CHECK_MS);

// ---------------------------------------------------------------------------
// The transcripts, as Claude writes them

/** The family's turns: their prompts, their replies, and their minutes before now. */
const R1 = ["Calls drop for good when the relay restarts. Find out why.", 60];
const R2 = ["What does B need on the relay's side?", 53];
const R3 = ["Start with A. Keep the patch small.", 47];
const R4 = ["Fix the flaky test of the drain step.", 35];
const B3 = [
  "Build B instead of A: the going-away frame with a resume token.",
  46,
];
const B4 = ["Make the token stateless, signed with the relay's key.", 30];
const B5 = ["Add a test of a token that the relay did not sign.", 20];
const B6 = ["Name the test after the case that it checks.", 10];
const C4 = ["Does it need Redis? Could the token be stateless?", 44];
type Turn = typeof R1;

/**
 * A transcript of the turns, each a prompt and a reply a minute later, with
 * the context's use, after the line `parent`. A turn's third item is its
 * reply, or else "Done: <prompt>".
 */
function transcript(
  sessionId: string,
  turns: Turn[],
  parent: string | null = null,
): string {
  let used = 20_000;
  const line = (minutes: number, record: object) => {
    const uuid = crypto.randomUUID();
    const text = `${JSON.stringify({
      ...record,
      uuid,
      parentUuid: parent,
      sessionId,
      cwd: "/tmp",
      timestamp: new Date(Date.now() - minutes * 60_000).toISOString(),
    })}\n`;
    parent = uuid;
    return text;
  };
  return turns
    .map(([prompt, minutes, reply]) => {
      used += 15_000;
      return (
        line(Number(minutes), {
          type: "user",
          message: { role: "user", content: String(prompt) },
        }) +
        line(Number(minutes) - 1, {
          type: "assistant",
          message: {
            role: "assistant",
            model: "claude-opus-5-5",
            content: [{ type: "text", text: `${reply ?? `Done: ${prompt}`}` }],
            stop_reason: "end_turn",
            usage: { input_tokens: used, output_tokens: 500 },
          },
        })
      );
    })
    .join("");
}

let dashboard: Awaited<ReturnType<typeof startTestDashboard>>;
let base = "";
const root = "relay";
let b = "";
let c = "";

const post = (path: string, body: object) =>
  fetch(new URL(path, base), {
    method: "POST",
    headers: { "content-type": "application/json", origin: base.slice(0, -1) },
    body: JSON.stringify(body),
  });

/** The agent's view in GET /api/agents. */
async function agentView(id: string) {
  const res = await fetch(new URL("api/agents", base));
  const view = (await res.json()) as AgentsJson;
  return view.groups.flatMap((g) => g.agents).find((a) => a.agentId === id);
}

/** The entry of `agent`'s page that holds `text`. */
async function entryOf(agent: string, kind: string, text: string) {
  const res = await fetch(
    new URL(`api/agents/local/${agent}/conversation`, base),
  );
  const { entries } = (await res.json()) as OlderPage;
  const found = entries.find(
    (e) => e.kind === kind && "text" in e && e.text === text,
  );
  if (!found) throw new Error(`no ${kind} "${text}" in ${agent}`);
  return found;
}

/**
 * Forks `source` after the turn whose reply is `reply`, names the branch,
 * and writes its transcript of `turns`. Returns its ID.
 */
async function branch(
  source: string,
  name: string,
  reply: string | null,
  turns: Turn[] | null,
): Promise<string> {
  const at =
    reply === null ? undefined : (await entryOf(source, "reply", reply)).at;
  const res = await post(`api/agents/local/${source}/fork`, {
    name,
    id: crypto.randomUUID(),
    ...(at !== undefined && { at }),
  });
  if (!res.ok) throw new Error(`fork: ${await res.text()}`);
  const { agentId } = (await res.json()) as { agentId: string };
  await waitFor(
    async () => !!(await agentView(agentId))?.session?.value,
    "the branch's conversation",
  );
  const own = (await agentView(agentId))?.session?.value ?? "";
  if (turns)
    await Bun.write(join(PROJECT, `${own}.jsonl`), transcript(own, turns));
  return agentId;
}

/** The family as the server answers it. */
const family = async () =>
  (await (
    await fetch(new URL(`api/branches?agent=local:${root}`, base))
  ).json()) as FamilyJson;

beforeAll(async () => {
  session.start();
  mkdirSync(PROJECT, { recursive: true });
  const conversation = crypto.randomUUID();
  await Bun.write(
    join(PROJECT, `${conversation}.jsonl`),
    transcript(conversation, [R1, R2, R3, R4]),
  );
  const workspace = await session.workspace("relay", "relay", "/tmp");
  await session.agent(root, workspace, {
    name: "relay reconnect",
    folder: "/tmp",
    continue: conversation,
    transcript: TRANSCRIPT,
  });
  // A fork runs the agent's profile as config.yaml names it.
  await Bun.write(
    join(session.dir, "config.yaml"),
    `profiles:\n  fake: ${fakeConfigProfile(TRANSCRIPT)}\n`,
  );
  dashboard = await startTestDashboard(session);
  base = dashboard.url.href;
  await waitFor(
    async () => (await agentView(root))?.session?.agent === "claude",
    "the root's session",
  );
  b = await branch(root, "reconnect B", `Done: ${R2[0]}`, [R1, R2, B3, B4]);
  c = await branch(b, "stateless token", `Done: ${B3[0]}`, [R1, R2, B3, C4]);
  await waitFor(async () => {
    const answer = await family();
    return (
      answer.branches.length === 3 &&
      answer.branches.every((branch) => branch.turns.length > 0)
    );
  }, "the family of three");
  await startChrome(join(session.dir, "chrome"), base);
}, 120_000);

afterAll(async () => {
  await stopChrome();
  await dashboard?.stop();
  await session.stop();
});

/** The windows' addresses, from the layout that the tab keeps (frame.ts). */
const addresses = () =>
  js<string[]>(`(() => {
    const walk = (n) => "split" in n ? n.children.flatMap((c) => walk(c.node)) : [n.address];
    return walk(JSON.parse(sessionStorage.getItem("ama-layout")));
  })()`);
/** The address of the active window. */
const activeAddress = () =>
  js<string>(`(() => {
    const id = sessionStorage.getItem("ama-active-window");
    const walk = (n) => "split" in n ? n.children.flatMap((c) => walk(c.node)) : [n];
    return walk(JSON.parse(sessionStorage.getItem("ama-layout"))).find((w) => w.id === id)?.address;
  })()`);
/** The log's part of the conversation page. */
const LOG = `document.querySelector(".window .part.log")`;
/** Whether the log shows and has the keys, not the conversation beside it. */
const logHasKeys = () =>
  js<boolean>(
    `!!${LOG} && !${LOG}.classList.contains("inactive-part") && document.querySelector(".part.conversation").classList.contains("inactive-part")`,
  );
/** The address that the window shows, without its hash. */
const shownAddress = async () => (await addresses())[0]?.split("#")[0];
/** The selected row's key in the log. */
const logRow = () =>
  js<string | undefined>(
    `${LOG}?.querySelector(".log-row.selected")?.dataset.key`,
  );
/** The row's key for a lane and the offset of its entry. */
const rowKey = async (lane: string, kind: string, text: string) =>
  `${lane}#${(await entryOf(lane, kind, text)).at}.0`;
/** The selected block of the conversation beside the log. */
const conversationBlock = () =>
  js<string | undefined>(
    `document.querySelector(".window .part.conversation .selected")?.dataset.key`,
  );

/** Opens b's page, selects its last prompt, and opens the log with C-x g. */
async function openLog(): Promise<void> {
  await load(new URL(`agents/local/${b}`, base).href);
  await until(`!!document.querySelector(".part.conversation [data-prompt]")`);
  await press("M->");
  await press("M-p");
  await press("C-x g");
  await until(`!!${LOG}?.querySelector(".log-row.selected")`);
}

beforeEach(async () => {
  await cdp("Emulation.clearDeviceMetricsOverride");
});

test("C-x g opens the log on the left of the conversation, with the keys, at the row of the selected block", async () => {
  await openLog();
  // One window, whose page holds the log's part first.
  expect(await addresses()).toEqual([`/agents/local/${b}`]);
  expect(
    await js<string[]>(
      `[...document.querySelector(".window .conversation-page").children].map((part) => part.className.split(" ").slice(0, 2).join(" "))`,
    ),
  ).toEqual(["part log", "part-divider row", "part conversation"]);
  expect(await logHasKeys()).toBe(true);
  expect(await logRow()).toBe(await rowKey(b, "prompt", String(B4[0])));
  // Oldest first, across the branches: the root's turns and b's and c's own.
  const rows = await js<string[]>(
    `[...${LOG}.querySelectorAll(".log-row .text")].map((t) => t.textContent)`,
  );
  expect(rows).toEqual([R1, R2, R3, B3, C4, R4, B4].map(([p]) => String(p)));
  // The labels with their status, and b's filled as the current branch.
  const labels = await js<string[]>(
    `[...${LOG}.querySelectorAll(".ref")].map((r) => r.textContent + (r.classList.contains("current") ? "*" : ""))`,
  );
  expect(labels.sort()).toEqual(
    ["relay reconnect", "reconnect B*", "stateless token"].sort(),
  );
});

test("C-x g in the prompt box gives the new log the keys", async () => {
  await load(new URL(`agents/local/${b}`, base).href);
  await until(`!!document.querySelector(".part.conversation [data-prompt]")`);
  await js(`document.querySelector("#dock textarea").focus()`);
  await press("C-x g");
  await until(`!!${LOG}?.querySelector(".log-row.selected")`);
  expect(await logHasKeys()).toBe(true);
  expect(
    await js<boolean>(`document.activeElement instanceof HTMLTextAreaElement`),
  ).toBe(false);
  const was = await logRow();
  await press("p");
  expect(await logRow()).not.toBe(was);
});

test("n and p move the cursor and leave the conversation beside as it is, and SPC shows the row's block there", async () => {
  await openLog();
  await press("p");
  expect(await logRow()).toBe(await rowKey(root, "prompt", String(R4[0])));
  // A click selects too, and the conversation stays b's.
  const r3 = await rowKey(root, "prompt", String(R3[0]));
  const r4Row = await rowKey(root, "prompt", String(R4[0]));
  await js(`${LOG}.querySelector('.log-row[data-key="${r3}"]').click()`);
  expect(await logRow()).toBe(r3);
  await js(`${LOG}.querySelector('.log-row[data-key="${r4Row}"]').click()`);
  expect(await logRow()).toBe(r4Row);
  expect(await shownAddress()).toBe(`/agents/local/${b}`);
  await press("SPC");
  await waitFor(
    async () => (await shownAddress()) === `/agents/local/${root}`,
    "the root's conversation beside the log",
  );
  const r4 = await entryOf(root, "prompt", String(R4[0]));
  await waitFor(
    async () => (await conversationBlock()) === `${r4.at} 0`,
    "the root's conversation at R4",
  );
  // The log keeps the keys and its cursor, and the root is the current
  // branch now, the conversation beside the log.
  expect(await logHasKeys()).toBe(true);
  expect(await logRow()).toBe(r4Row);
  expect(
    await js<string>(`${LOG}.querySelector(".ref.current").textContent`),
  ).toContain("relay reconnect");
  await press("n");
  expect(await logRow()).toBe(await rowKey(b, "prompt", String(B4[0])));
});

test("M-n and M-p go from branch tip to branch tip, and ^ to the branch point", async () => {
  await openLog();
  const tips = [
    await rowKey(c, "prompt", String(C4[0])),
    await rowKey(root, "prompt", String(R4[0])),
    await rowKey(b, "prompt", String(B4[0])),
  ];
  await press("M-n");
  expect(await logRow()).toBe(tips[0]);
  await press("M-n");
  expect(await logRow()).toBe(tips[1]);
  await press("M-p");
  expect(await logRow()).toBe(tips[0]);
  // c left b after b's turn 3.
  await press("^");
  expect(await logRow()).toBe(await rowKey(b, "prompt", String(B3[0])));
  await press("^");
  expect(await logRow()).toBe(await rowKey(root, "prompt", String(R2[0])));
});

test("the levels show the branch points or the replies, and TAB folds a branch", async () => {
  await openLog();
  const count = () => js<number>(`${LOG}.querySelectorAll(".log-row").length`);
  expect(await count()).toBe(7);
  await press("3");
  expect(await count()).toBe(14);
  expect(await logRow()).toBe(await rowKey(b, "prompt", String(B4[0])));
  await press("1");
  // R1, R2 where b leaves, B3 where c leaves, C4, R4, B4.
  expect(await count()).toBe(6);
  await press("2");
  // b folds into its newest row, and c, which left it, hides.
  await press("TAB");
  expect(await count()).toBe(5);
  expect(
    await js<string>(`${LOG}.querySelector(".ref .more")?.textContent`),
  ).toBe("+1");
  await press("TAB");
  expect(await count()).toBe(7);
  // The root does not fold.
  await press("M-<");
  await press("TAB");
  expect(await count()).toBe(7);
});

test("C-s and C-r search the rows' labels and texts: a match selects its row, C-g goes back, and RET stays", async () => {
  await openLog();
  const echoed = () =>
    js<string>(`document.querySelector("#echo").textContent`);
  const marked = () => js<string>(`getSelection().toString()`);
  const keys = async (text: string) => {
    for (const key of text) await press(key === " " ? "SPC" : key);
  };
  const row = (lane: string, turn: Turn) =>
    rowKey(lane, "prompt", String(turn[0]));
  await press("M-<");
  await press("C-s");
  // The search takes each key: k closes no branch, and n moves no cursor.
  await keys("token");
  expect(await echoed()).toBe("I-search: token");
  expect(await logRow()).toBe(await row(b, B3));
  expect(await marked()).toBe("token");
  expect(
    await js<boolean>(`document.getElementById("close-dialog").open`),
  ).toBe(false);
  // C-s goes on: c's label "stateless token" stands on C4's row.
  await press("C-s");
  expect(await logRow()).toBe(await row(c, C4));
  await press("C-g");
  expect(await echoed()).toBe("Quit");
  expect(await logRow()).toBe(await row(root, R1));
  expect(await marked()).toBe("");
  // A label finds its branch's newest row, and RET ends the search there.
  await press("C-s");
  await keys("reconnect b");
  expect(await logRow()).toBe(await row(b, B4));
  await press("RET");
  expect(await logRow()).toBe(await row(b, B4));
  expect(await marked()).toBe("");
  expect(await logHasKeys()).toBe(true);
  // Backward from there.
  await press("C-r");
  await keys("drain");
  expect(await logRow()).toBe(await row(root, R4));
  await press("RET");
});

test("with key-hints off, the line of keys under the rows hides, and the rows take its room", async () => {
  await openLog();
  const hint = () =>
    js<string>(
      `${LOG}.querySelector(".log-hint").offsetHeight + " " + ${LOG}.style.getPropertyValue("--hint-height")`,
    );
  expect(await hint()).not.toStartWith("0 ");
  // What config.yaml's key-hints false sets (showKeyHints in start.ts).
  await js(
    `document.documentElement.toggleAttribute("data-hide-key-hints", true)`,
  );
  await waitFor(async () => (await hint()) === "0 0px", "no hint");
  await js(
    `document.documentElement.toggleAttribute("data-hide-key-hints", false)`,
  );
  await waitFor(async () => !(await hint()).startsWith("0 "), "the hint again");
});

test("avy jumps to a row by text that it shows", async () => {
  await openLog();
  await press("M-<");
  await press("C-'");
  for (const key of "flaky") await press(key);
  await press("RET");
  await waitFor(
    async () =>
      (await logRow()) === (await rowKey(root, "prompt", String(R4[0]))),
    "the cursor on R4",
  );
  // B3's row cuts its text before "resume": avy jumps only to text that shows.
  await press("M-<");
  const first = await logRow();
  await press("C-'");
  for (const key of "resume") await press(key);
  await press("RET");
  await Bun.sleep(300);
  expect(await logRow()).toBe(first);
  await press("C-'");
  for (const key of "instead") await press(key);
  await press("RET");
  await waitFor(
    async () => (await logRow()) === (await rowKey(b, "prompt", String(B3[0]))),
    "the cursor on B3",
  );
});

test("a row that the cursor reaches shows between the head and the hint, also the first and the last", async () => {
  // A window too low for the rows with their replies: the log scrolls
  // under its head and hint, and has room for some rows also where the
  // hint wraps to more lines.
  await cdp("Emulation.setDeviceMetricsOverride", {
    width: 1280,
    height: 400,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await openLog();
  await press("3");
  const clear = () =>
    js<boolean>(`(() => {
      const row = ${LOG}.querySelector(".log-row.selected").getBoundingClientRect();
      const head = ${LOG}.querySelector(".page-head").getBoundingClientRect();
      const hint = ${LOG}.querySelector(".log-hint").getBoundingClientRect();
      return row.top >= head.bottom - 1 && row.bottom <= hint.top + 1;
    })()`);
  expect(
    await js<boolean>(`${LOG}.scrollHeight > ${LOG}.clientHeight + 24`),
  ).toBe(true);
  for (const key of ["M-<", "M->", "p", "p", "M-<", "n", "M->"]) {
    await press(key);
    await waitFor(
      clear,
      `the row after ${key}, clear of the head and the hint`,
    );
  }
  await press("2");
});

test("M-RET shows the row's branch and keeps the keys, RET gives them to its conversation, s-b back, and q only closes the log", async () => {
  await openLog();
  await press("M-n");
  await press("M-RET");
  await until(
    `${LOG}?.querySelector(".ref.current")?.textContent === "stateless token"`,
  );
  expect(await shownAddress()).toBe(`/agents/local/${c}`);
  expect(await logHasKeys()).toBe(true);
  await press("RET");
  await waitFor(async () => !(await logHasKeys()), "the conversation's keys");
  expect(await shownAddress()).toBe(`/agents/local/${c}`);
  expect(
    await js<string>(`${LOG}.querySelector(".ref.current")?.textContent`),
  ).toBe("stateless token");
  // s-b gives the keys back to the log, at C4. SPC on B3 shows b, and q
  // closes the log and leaves b there, with the keys.
  await press("s-b");
  await waitFor(logHasKeys, "the log's keys");
  await press("p");
  await press("SPC");
  await waitFor(
    async () => (await shownAddress()) === `/agents/local/${b}`,
    "b beside the log",
  );
  await until(`!!${LOG}?.querySelector(".log-row.selected")`);
  await press("q");
  await until(`!${LOG}`);
  expect(await addresses()).toHaveLength(1);
  expect(await shownAddress()).toBe(`/agents/local/${b}`);
  expect(
    await js<boolean>(
      `document.querySelector(".part.conversation").classList.contains("inactive-part")`,
    ),
  ).toBe(false);
});

test("on a branch's newest row, RET and M-RET show the end of its conversation, and SPC its prompt", async () => {
  await openLog();
  // The cursor is on B4, b's newest row. b's conversation ends with its reply.
  const prompt = await entryOf(b, "prompt", String(B4[0]));
  const reply = await entryOf(b, "reply", `Done: ${B4[0]}`);
  const shows = (entry: { at: number }, what: string) =>
    waitFor(async () => (await conversationBlock()) === `${entry.at} 0`, what);
  await press("M-RET");
  await shows(reply, "b's last block after M-RET");
  expect(await logHasKeys()).toBe(true);
  await press("SPC");
  await shows(prompt, "B4's prompt after SPC");
  await press("RET");
  await shows(reply, "b's last block after RET");
  expect(await logHasKeys()).toBe(false);
  // The prompt box does not take the keys from the selected block.
  expect(
    await js<boolean>(`document.activeElement instanceof HTMLTextAreaElement`),
  ).toBe(false);
  // On a row before the newest one, RET goes to the row's prompt. A click
  // gives the log the keys.
  await until(`!!${LOG}?.querySelector(".log-row.selected")`);
  await js(
    `${LOG}.querySelector('.log-row[data-key="${await rowKey(b, "prompt", String(B3[0]))}"]').click()`,
  );
  await press("RET");
  await shows(await entryOf(b, "prompt", String(B3[0])), "B3's prompt");
});

test("the log takes its width from the conversation's part, and q gives it back, also beside another window", async () => {
  await load(new URL(`agents/local/${b}`, base).href);
  await until(`!!document.querySelector(".part.conversation [data-prompt]")`);
  // Two windows side by side, with the cursor in the right one.
  await press("C-x 3");
  await press("C-x o");
  const widths = () =>
    js<number[]>(
      `[...document.querySelectorAll(".windows > .window")].map((w) => w.getBoundingClientRect()).sort((a, b) => a.left - b.left).map((box) => Math.round(box.width))`,
    );
  const conversation = `document.querySelector(".window.active .part.conversation")`;
  const before = await widths();
  const own = await js<number>(`${conversation}.offsetWidth`);
  expect(before).toHaveLength(2);
  await press("C-x g");
  await until(`!!document.querySelector(".window.active .part.log")`);
  expect(await widths()).toEqual(before);
  expect(await js<number>(`${conversation}.offsetWidth`)).toBeLessThan(own);
  await press("q");
  await until(`!document.querySelector(".window.active .part.log")`);
  expect(await widths()).toEqual(before);
  expect(await js<number>(`${conversation}.offsetWidth`)).toBe(own);
});

test("x resets the row's branch to the row's turn: the Rewind dialog asks about the turn after it", async () => {
  await openLog();
  // The cursor is on b's last turn, B4: nothing comes after it.
  await press("x");
  await until(
    `document.querySelector("#echo")?.textContent.includes("ends with this turn already")`,
  );
  // On B3, the reset rewinds to B4's prompt, in b's conversation.
  await js(
    `${LOG}.querySelector('.log-row[data-key="${await rowKey(b, "prompt", String(B3[0]))}"]').click()`,
  );
  await until(
    `${LOG}.querySelector(".log-row.selected")?.textContent.includes(${JSON.stringify(String(B3[0]).slice(0, 20))})`,
  );
  await press("x");
  await until(`!!document.querySelector("dialog#rewind-dialog[open]")`);
  expect(await text("dialog#rewind-dialog[open] #rewind-prompt")).toContain(
    String(B4[0]),
  );
  await press("ESC");
  await until(`!document.querySelector("dialog#rewind-dialog[open]")`);
});

test("the log stays while the window shows its family: M-N in the conversation keeps it, with its keys where they were", async () => {
  await openLog();
  // A click in the conversation gives it the keys.
  await js(`document.querySelector(".part.conversation main").click()`);
  expect(await logHasKeys()).toBe(false);
  await press("M-p");
  await press("M-N");
  await waitFor(
    async () => (await shownAddress()) === `/agents/local/${c}`,
    "c, the next tip after b",
  );
  await until(
    `${LOG}?.querySelector(".ref.current")?.textContent === "stateless token"`,
  );
  expect(await logHasKeys()).toBe(false);
  // The overview, and Back to c: the window's log shows again.
  await press("q");
  await until(`!!document.querySelector(".buffer.overview")`);
  await js("history.back()");
  await until(`!!${LOG}?.querySelector(".log-row.selected")`);
  expect(await shownAddress()).toBe(`/agents/local/${c}`);
});

test("M-N, M-P, and ^ in the conversation show the other branches here", async () => {
  await load(new URL(`agents/local/${b}`, base).href);
  await until(`!!document.querySelector(".part.conversation [data-prompt]")`);
  // The tips in their order: c's, the root's, and b's, which wraps to c.
  // The blocks take the keys, as after M-p from the prompt box.
  await press("M-p");
  await press("M-N");
  await waitFor(
    async () => (await activeAddress()) === `/agents/local/${c}`,
    "c, the next tip after b",
  );
  await until(`!!document.querySelector(".part.conversation [data-prompt]")`);
  await press("M-p");
  await press("M-P");
  await waitFor(
    async () => (await activeAddress()) === `/agents/local/${b}`,
    "b again",
  );
  await until(`!!document.querySelector(".part.conversation [data-prompt]")`);
  await press("M-p");
  await press("^");
  const r2 = await entryOf(root, "prompt", String(R2[0]));
  await waitFor(
    async () =>
      (await activeAddress())?.split("#")[0] === `/agents/local/${root}`,
    "the root at b's branch point",
  );
  await waitFor(
    async () => (await conversationBlock()) === `${r2.at} 0`,
    "the root's block where b left",
  );
});

test("a side chat is a dotted lane, and a new branch shows as it appears", async () => {
  await openLog();
  // The tab's side chat of b (side.ts), which the log reads as it changes.
  await js(
    `sessionStorage.setItem("ama-side:local/${b}", JSON.stringify({ exchanges: [{ question: "Which commit added the single retry?", response: "a1b2c3" }], aside: true, error: null, turns: 0 }))`,
  );
  await press("1");
  await press("2");
  await until(`!!${LOG}.querySelector(".log-row.k-side")`);
  expect(
    await js<string>(
      `${LOG}.querySelector(".log-row.k-side .text")?.textContent`,
    ),
  ).toBe("Which commit added the single retry?");
  // A new branch of the root after R3, which took no turn: a row of its own.
  const drain = await branch(root, "drain timeout", `Done: ${R3[0]}`, [
    R1,
    R2,
    R3,
  ]);
  await until(
    `${LOG}.querySelector('.log-row[data-key="${drain}#start"] .ref')?.textContent === "drain timeout"`,
  );
});

test("b, m, and z open the menus for the row, and m on a side chat's row offers to keep it", async () => {
  await openLog();
  const menu = `document.querySelector(".menu:popover-open")`;
  const items = () =>
    js<string[]>(
      `[...document.querySelectorAll(".menu:popover-open .menu-item")].map((b) => b.textContent)`,
    );
  await press("b");
  await until(`!!${menu}`);
  expect((await items())[0]).toMatch(/^New branch after turn 4, .*c$/);
  await press("c");
  await until(`document.getElementById("fork-dialog").open`);
  await press("ESC");
  await until(`!document.getElementById("fork-dialog").open`);
  // At the root's R2, the root merges into b, the current branch.
  await js(
    `${LOG}.querySelector('.log-row[data-key="${await rowKey(root, "prompt", String(R2[0]))}"]').click()`,
  );
  await press("m");
  await until(`!!${menu}`);
  expect((await items())[0]).toMatch(
    /^relay reconnect into reconnect B, as a message/,
  );
  await press("ESC");
  await until(`!${menu}`);
  await press("z");
  await until(`!!${menu}`);
  expect((await items())[0]).toMatch(/^Ask a side question at turn 2/);
  await press("ESC");
  await until(`!${menu}`);
  // A side chat's row: m and z offer to keep it as a branch.
  await js(
    `sessionStorage.setItem("ama-side:local/${b}", JSON.stringify({ exchanges: [{ question: "Which commit added the single retry?", response: "a1b2c3" }], aside: true, error: null, turns: 0 }))`,
  );
  await press("1");
  await press("2");
  await until(`!!${LOG}.querySelector(".log-row.k-side")`);
  await js(`${LOG}.querySelector(".log-row.k-side").click()`);
  await press("m");
  await until(`!!${menu}`);
  expect(await items()).toEqual([expect.stringMatching(/^Promote/)]);
  await press("ESC");
  await until(`!${menu}`);
  await press("z");
  await until(`!!${menu}`);
  expect(await items()).toContainEqual(expect.stringMatching(/^Promote/));
  await press("ESC");
});

test("the conversation beside the log narrows without a ResizeObserver loop", async () => {
  await cdp("Emulation.setDeviceMetricsOverride", {
    width: 1280,
    height: 860,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await load(new URL(`agents/local/${b}`, base).href);
  const conversation = `document.querySelector(".part.conversation")`;
  await until(`!!${conversation}?.querySelector("[data-prompt]")`);
  // The narrow layout is taller than the wide one, as with a conversation
  // that just fits: here a sheet of the check's own makes it so.
  await js(
    `(() => { const sheet = new CSSStyleSheet(); sheet.replaceSync(".part.conversation.narrow main { min-height: 200vh }"); document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet]; })()`,
  );
  expect(
    await js<boolean>(
      `${conversation}.scrollHeight <= ${conversation}.clientHeight`,
    ),
  ).toBe(true);
  await js(
    `window.loops = []; window.addEventListener("error", (e) => window.loops.push(e.message))`,
  );
  await press("M->");
  await press("M-p");
  await press("C-x g");
  await until(`!!${LOG}?.querySelector(".log-row.selected")`);
  // The log leaves the conversation narrower than its frame, where the
  // narrow layout takes a scrollbar.
  await until(
    `${conversation}.offsetWidth < 928 && ${conversation}.clientWidth < ${conversation}.offsetWidth`,
  );
  await js(
    "new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))",
  );
  expect(await js<string[]>("window.loops")).toEqual([]);
});

test("at a phone's width the log shows in place of the conversation, and RET and q go back to it", async () => {
  await cdp("Emulation.setDeviceMetricsOverride", {
    width: 390,
    height: 800,
    deviceScaleFactor: 1,
    mobile: true,
  });
  await openLog();
  /** The parts of the page that show. */
  const parts = () =>
    js<string[]>(
      `[...document.querySelector(".window .conversation-page").children].filter((part) => part.checkVisibility()).map((part) => part.classList[1])`,
    );
  expect(await parts()).toEqual(["log"]);
  // A move does not follow: the conversation stays b's.
  await press("p");
  expect(await shownAddress()).toBe(`/agents/local/${b}`);
  await press("RET");
  await waitFor(
    async () => (await shownAddress()) === `/agents/local/${root}`,
    "the root's conversation",
  );
  await waitFor(
    async () => (await parts()).join() === "conversation",
    "only the conversation",
  );
  await press("C-x g");
  await waitFor(
    async () => (await parts()).join() === "log",
    "only the log again",
  );
  await press("q");
  await until(`!${LOG}`);
  expect(await parts()).toEqual(["conversation"]);
  expect(await shownAddress()).toBe(`/agents/local/${root}`);
  expect(await selected()).toBeDefined();
});

test("after a rewind, the log asks for the family again, though the agent's record shows no change", async () => {
  await openLog();
  // The family asks a second time, a second after its first answer named
  // its agents. A turn after that only the transcript holds: no record
  // changes, so nothing tells the log of it.
  await Bun.sleep(2500);
  const own = (await agentView(b))?.session?.value ?? "";
  const file = join(PROJECT, `${own}.jsonl`);
  const lines = (await Bun.file(file).text()).trimEnd().split("\n");
  const { uuid } = JSON.parse(lines.at(-1) ?? "{}") as { uuid: string };
  appendFileSync(file, transcript(own, [B5], uuid));
  await until(
    `!!document.querySelector(".part.conversation")?.textContent.includes(${JSON.stringify(String(B5[0]))})`,
  );
  const logShows = () =>
    js<boolean>(
      `${LOG}.textContent.includes(${JSON.stringify(String(B5[0]).slice(0, 20))})`,
    );
  // The reset of b to B3 rewinds to B4's prompt.
  await js(
    `${LOG}.querySelector('.log-row[data-key="${await rowKey(b, "prompt", String(B3[0]))}"]').click()`,
  );
  await until(
    `${LOG}.querySelector(".log-row.selected")?.textContent.includes(${JSON.stringify(String(B3[0]).slice(0, 20))})`,
  );
  await press("x");
  await until(`!!document.querySelector("dialog#rewind-dialog[open]")`);
  expect(await logShows()).toBe(false);
  await js(
    `document.querySelector('#rewind-dialog button[value="rewind"]').click()`,
  );
  await waitFor(logShows, "the new turn in the log");
});

test("the cursor on a branch's newest row follows the branch to its next turn", async () => {
  await openLog();
  // The cursor is on b's newest row. b gets a turn, and its record changes.
  const own = (await agentView(b))?.session?.value ?? "";
  const file = join(PROJECT, `${own}.jsonl`);
  const lines = (await Bun.file(file).text()).trimEnd().split("\n");
  const { uuid } = JSON.parse(lines.at(-1) ?? "{}") as { uuid: string };
  const before = await logRow();
  appendFileSync(file, transcript(own, [B6], uuid));
  await session.prompt(b, "work 100");
  await waitFor(async () => {
    const row = await logRow();
    return row !== before && row === (await rowKey(b, "prompt", String(B6[0])));
  }, "the cursor on b's new turn");
  // An idle report marks b read again, for the checks after this one.
  await session.reportAgent(b, "", "idle");
});

test("a blue dot after a branch's label says that its agent is unread, and goes once it is read", async () => {
  await openLog();
  const unread = () =>
    js<string[]>(
      `[...${LOG}.querySelectorAll(".unread-dot")].map((m) => m.previousElementSibling.textContent)`,
    );
  expect(await unread()).toEqual([]);
  // c ends a turn while b's conversation shows beside the log.
  await session.prompt(c, "work 100");
  await waitFor(
    async () => (await unread()).join() === "stateless token",
    "c's dot",
  );
  // An idle report marks the agent read.
  await session.reportAgent(c, "", "idle");
  await waitFor(async () => (await unread()).length === 0, "no dot");
});

test("k closes the row's branch after the Close dialog, and C-u k also forgets it, so it leaves the log", async () => {
  await openLog();
  const row = `${LOG}.querySelector('.log-row[data-key="${await rowKey(c, "prompt", String(C4[0]))}"]')`;
  await js(`${row}.click()`);
  await until(`${row}.classList.contains("selected")`);
  await press("k");
  await until(`document.getElementById("close-dialog").open`);
  expect(await text("#close-title")).toBe("Close this agent?");
  expect(await text("#close-where")).toContain(`ID ${c} on `);
  await press("n");
  await until(`!document.getElementById("close-dialog").open`);
  await press("C-u");
  await press("k");
  await until(`document.getElementById("close-dialog").open`);
  expect(await text("#close-title")).toBe("Close and forget this agent?");
  await press("y");
  await until(
    `!${LOG}.textContent.includes(${JSON.stringify(String(C4[0]).slice(0, 20))})`,
  );
});

test("on a closed branch, k only says so, and C-u k forgets it at once, so it leaves the log", async () => {
  await openLog();
  const turn = JSON.stringify(String(B4[0]).slice(0, 20));
  const row = `${LOG}.querySelector('.log-row[data-key="${await rowKey(b, "prompt", String(B4[0]))}"]')`;
  await js(`${row}.click()`);
  await until(`${row}.classList.contains("selected")`);
  await press("k");
  await until(`document.getElementById("close-dialog").open`);
  await press("y");
  // The closed branch's page takes its place, and the log stays, where
  // the closed branch stays too, and a plain k closes nothing.
  await waitFor(
    async () => (await shownAddress()) === `/closed/local/${b}`,
    "b's closed page",
  );
  await until(
    `[...${LOG}.querySelectorAll(".ref.closed")].some((r) => r.textContent.includes("reconnect B"))`,
  );
  await js(`${row}.click()`);
  await until(`${row}.classList.contains("selected")`);
  await press("k");
  await until(
    `document.querySelector("#echo")?.textContent.includes("is closed already")`,
  );
  expect(
    await js<boolean>(`document.getElementById("close-dialog").open`),
  ).toBe(false);
  expect(await js<boolean>(`${LOG}.textContent.includes(${turn})`)).toBe(true);
  await press("C-u");
  await press("k");
  await until(`!${LOG}.textContent.includes(${turn})`);
  expect(
    await js<boolean>(`document.getElementById("close-dialog").open`),
  ).toBe(false);
});

test("SPC shows the row's prompt in view on a page that is taller than its window", async () => {
  // A branch whose own turns are tall: a view that just started holds
  // placeholders for them, and they take their height a frame later. Its
  // prompts are short under tall replies, but for the third, which is
  // taller than the window itself.
  const lines = (what: string) =>
    Array.from({ length: 24 }, (_, i) => `Line ${i + 1} of the ${what}.`).join(
      "\n\n",
    );
  const turns = Array.from({ length: 8 }, (_, i): Turn => {
    const n = i + 1;
    return n === 3
      ? [`Tall turn ${n}.\n\n${lines("prompt")}`, 20 - n]
      : [`Tall turn ${n}.`, 20 - n, `Reply ${n}.\n\n${lines("reply")}`];
  });
  const long = await branch(root, "tall branch", `Done: ${R2[0]}`, [
    R1,
    R2,
    ...turns,
  ]);
  await waitFor(
    async () =>
      (await family()).branches.find((x) => x.id === long)?.turns.length === 8,
    "the tall branch's turns",
  );
  await load(new URL(`agents/local/${long}`, base).href);
  await until(`!!document.querySelector(".part.conversation [data-prompt]")`);
  await press("C-x g");
  await until(`!!${LOG}?.querySelector(".log-row.selected")`);
  /**
   * Whether the conversation's selected block is the prompt and lies in the
   * middle of the reading area, between the bar and the dock, or starts at
   * the area's top when it is taller than the area.
   */
  const inView = (text: string) =>
    js<boolean>(`(() => {
      const view = document.querySelector(".window .part.conversation");
      const block = view?.querySelector(".selected");
      if (!block?.textContent.includes(${JSON.stringify(text)})) return false;
      const box = view.getBoundingClientRect();
      const at = block.getBoundingClientRect();
      const style = getComputedStyle(block);
      const top = box.top + parseFloat(style.scrollMarginTop);
      const bottom = box.bottom - parseFloat(style.scrollMarginBottom);
      return at.height > bottom - top
        ? Math.abs(at.top - top) < 4
        : Math.abs((at.top + at.bottom) / 2 - (top + bottom) / 2) < 4;
    })()`);
  for (const n of [5, 7, 3, 2]) {
    const text = `Tall turn ${n}.`;
    await js(
      `[...${LOG}.querySelectorAll(".log-row")].find((r) => r.textContent.includes(${JSON.stringify(text)})).click()`,
    );
    await press("SPC");
    await waitFor(() => inView(text), `${text} in view`);
    // It stays there once the page has laid out.
    await Bun.sleep(500);
    expect(await inView(text)).toBe(true);
  }
});
