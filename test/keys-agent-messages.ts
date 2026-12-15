// Browser check of agents' messages on the conversation page (BRIEF.org,
// "The conversation page"): a prompt's messages of other agents show each
// under its sender, not as Robert's text, a notice shows as ama's, and the
// messages start collapsed to one line each, which t m opens and collapses. Run it with
// `just keys ./test/keys-agent-messages.ts`. With AMA_SHOTS=DIR, it saves a
// screenshot of each state into DIR.

import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { batchText } from "../src/runner/queue.ts";
import type { QueuedPrompt } from "../src/runner/record.ts";
import { noticeText } from "../src/view/agent-messages.ts";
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

const session = fakeSession("keys");
const CLAUDE_DIR = join(session.dir, "claude");
const TRANSCRIPT_DIR = join(CLAUDE_DIR, "projects", `-tmp-${session.name}`);
const sessionId = crypto.randomUUID();
setDefaultTimeout(CHECK_MS);

const line = (record: object) =>
  `${JSON.stringify({ timestamp: new Date().toISOString(), ...record })}\n`;
const user = (content: string) =>
  line({ type: "user", message: { role: "user", content } });
const reply = (text: string) =>
  line({
    type: "assistant",
    message: {
      role: "assistant",
      content: [{ type: "text", text }],
      stop_reason: "end_turn",
    },
  });
const steer = (text: string) =>
  line({
    type: "attachment",
    attachment: {
      type: "queued_command",
      prompt: text,
      commandMode: "prompt",
      origin: { kind: "human" },
    },
  });

const now = Date.now();
const queued = (text: string, agent?: string, machine?: string) =>
  ({
    id: text,
    text,
    images: [],
    held: false,
    ...(agent && {
      from: { agent, ...(machine && { machine }), at: now - 4 * 60_000 },
    }),
  }) satisfies QueuedPrompt;

/** Robert's prompt with two agents' messages, as the runner sends a queue. */
const BATCH = batchText(
  [
    queued("Also check the gate's verdict."),
    queued(
      "The route step is committed: `2e62b9f` on ae38b11.\n\n- 73 tests pass\n- reviewed against the rule",
      "cc-flow",
    ),
    queued("Route confirmed and handed to flow-gate.", "flow-port", "agent-1"),
  ],
  now,
);

beforeAll(async () => {
  session.start();
  mkdirSync(TRANSCRIPT_DIR, { recursive: true });
  await Bun.write(
    join(TRANSCRIPT_DIR, `${sessionId}.jsonl`),
    [
      user("Plan the relay change."),
      reply("On it."),
      user(BATCH),
      reply("Noted both."),
      steer(noticeText([{ agent: "cc-score" }, { agent: "cc-tune" }], "chat")),
      reply("Read them."),
      user(batchText([queued("Freed 8 GiB of build cache.", "cc-score")], now)),
      reply("Thanks."),
    ].join(""),
  );
  const workspace = await session.workspace("chat", "chat", "/tmp");
  await session.agent("chat", workspace, {
    folder: "/tmp",
    continue: sessionId,
    transcript: { agent: "claude", configDir: CLAUDE_DIR },
  });
  dashboard = await startTestDashboard(session);
  await startChrome(join(session.dir, "chrome"), dashboard.url.origin);
  await cdp("Emulation.setDeviceMetricsOverride", {
    width: 1200,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false,
  });
}, 60_000);

let dashboard: Awaited<ReturnType<typeof startTestDashboard>> | undefined;

afterAll(async () => {
  await stopChrome();
  await dashboard?.stop();
  await session.stop();
}, 30_000);

async function shot(name: string): Promise<void> {
  const dir = process.env.AMA_SHOTS;
  if (!dir) return;
  const { data } = await cdp<{ data: string }>("Page.captureScreenshot", {
    format: "png",
  });
  await mkdir(dir, { recursive: true });
  await Bun.write(join(dir, `${name}.png`), Buffer.from(data, "base64"));
}

const all = (selector: string, what = "innerText") =>
  js<string[]>(
    `[...document.querySelectorAll(${JSON.stringify(selector)})].map((e) => e.${what})`,
  );

const collapsed = () =>
  js<boolean>(
    `document.querySelector(".conversation").classList.contains("collapse-messages")`,
  );

test("agents' messages show under their senders, collapsed until t m opens them", async () => {
  if (!dashboard) throw new Error("no dashboard");
  await load(new URL("agents/local/chat", dashboard.url).href);
  await until(`document.querySelectorAll("#entries .prompt").length === 4`);
  expect(await all("#entries .prompt > .head .who", "textContent")).toEqual([
    "you",
    "you",
    "ama",
    "agent",
  ]);
  // Collapsed at load: each message is its sender's line and its first line.
  expect(await collapsed()).toBe(true);
  expect(await all("#entries .message-head")).toEqual([
    expect.stringMatching(/^cc-flow · sent .* The route step is committed/),
    expect.stringMatching(/flow-port · sent .* Route confirmed/),
    expect.stringMatching(/^cc-score · sent .* Freed 8 GiB/),
  ]);
  expect(
    await js<boolean>(
      `[...document.querySelectorAll("#entries .message > :not(.message-head)")].every((e) => e.offsetParent === null)`,
    ),
  ).toBe(true);
  await shot("agent-messages-collapsed");

  await until(`document.activeElement?.matches("#dock textarea")`);
  await press("ESC");
  await press("t m");
  await waitFor(async () => !(await collapsed()), "the messages open");
  const heads = await all("#entries .message-head");
  expect(heads).toHaveLength(3);
  expect(heads[0]).toMatch(/^cc-flow · sent \d\d:\d\d, waited 4 min$/);
  expect(heads[1]).toMatch(
    /^agent-1:flow-port · sent \d\d:\d\d, waited 4 min$/,
  );
  // The prompt shows Robert's text and the messages, not the lines around them.
  const batch = (await all("#entries .prompt.agents > .markdown"))[0] ?? "";
  expect(batch).toContain("Also check the gate's verdict.");
  expect(batch).toContain("73 tests pass");
  expect(batch).not.toContain("From [");
  expect(batch).not.toContain("waited in your queue");
  await shot("agent-messages-open");
  await press("t m");
  await waitFor(collapsed, "the messages collapsed again");
});
