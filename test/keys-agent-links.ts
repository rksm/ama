// Browser check of the agent links of a conversation (BRIEF.org, "Agent
// links"), in headless Chrome. Run it with `just keys`.
//
// It starts a session of fake agents (test/fake-session.ts): one whose
// Claude conversation, which the check writes, links four agents, an open
// one, a closed one, a sub-agent that the dashboard hides, and one that
// never was. A click on a link shows the agent's page in the link's window,
// o lists the links and opens one, also in the other window, as M-RET on a
// link at the cursor does, and a link in Clippy's box opens in the layout's
// window. It stops only its own units.

import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import type { ClosedAgentsJson } from "../src/view/closed.ts";
import type { AgentsJson } from "../src/view/view.ts";
import {
  isOpen,
  js,
  load,
  press,
  rootIn,
  splitWindow,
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

const session = fakeSession("links");
const CLAUDE_DIR = join(session.dir, "claude");
const sessionId = crypto.randomUUID();

setDefaultTimeout(CHECK_MS);

const line = (record: object) =>
  `${JSON.stringify({ timestamp: new Date().toISOString(), ...record })}\n`;

/** The reply that links the four agents, as an agent of ama writes it. */
const REPLY = [
  "The [helper](ama:helper) runs,",
  "[the one that finished](ama:done) closed,",
  "[the worker](ama:local:worker) is a sub-agent,",
  "and [nobody](ama:nobody) never was.",
].join(" ");

let dashboard: Awaited<ReturnType<typeof startTestDashboard>> | undefined;
let base = "";
let talker = "";
/** The closed agent's page. */
let closedPage = "";

beforeAll(async () => {
  session.start();
  const workspace = await session.workspace("links", "links", "/tmp");
  talker = await session.agent("talker", workspace, {
    folder: "/tmp",
    continue: sessionId,
    transcript: { agent: "claude", configDir: CLAUDE_DIR },
  });
  await session.agent("helper", workspace);
  await session.agent("done", workspace);
  await session.agent("worker", workspace, { parent: talker });
  const transcripts = join(CLAUDE_DIR, "projects", "-tmp");
  mkdirSync(transcripts, { recursive: true });
  await Bun.write(
    join(transcripts, `${sessionId}.jsonl`),
    line({
      type: "user",
      message: { role: "user", content: "Who works on what?" },
    }) +
      line({
        type: "assistant",
        message: {
          role: "assistant",
          content: [{ type: "text", text: REPLY }],
          stop_reason: "end_turn",
        },
      }),
  );
  await Bun.write(
    join(session.dir, "config.yaml"),
    `clippy-profile: fake\nprofiles:\n  fake: ${fakeConfigProfile()}\n`,
  );
  dashboard = await startTestDashboard(session);
  base = dashboard.url.href;
  await waitFor(async () => {
    const res = await fetch(new URL("api/agents", base));
    const view = (await res.json()) as AgentsJson;
    const agents = view.groups.flatMap((g) => g.agents);
    return (
      agents.find((a) => a.agentId === talker)?.session?.agent === "claude" &&
      agents.some((a) => a.agentId === "done")
    );
  }, "the agents");
  await session.ama(["agent", "close", "done"]);
  await waitFor(async () => {
    const res = await fetch(new URL("api/closed", base));
    const { entries } = (await res.json()) as ClosedAgentsJson;
    const entry = entries.find((e) => e.name === "done");
    closedPage = entry
      ? `/closed/${encodeURIComponent(entry.machine)}/${encodeURIComponent(entry.agentId)}`
      : "";
    return closedPage !== "";
  }, "the closed agent");
  await startChrome(join(session.dir, "chrome"), dashboard.url.origin);
}, 60_000);

afterAll(async () => {
  await stopChrome();
  await dashboard?.stop();
  await session.stop();
}, 30_000);

/** The agent link with this text, in the window `id`, as a JS expression. */
const link = (label: string, id = "1") =>
  `[...${rootIn(id)}.querySelectorAll("#entries a[data-agent]")].find((a) => a.textContent === ${JSON.stringify(label)})`;
/** The address that the window `id` shows, from the layout that the tab keeps. */
const shown = (id: string) =>
  js<string | undefined>(
    `(() => { const find = (node) => node.children ? node.children.map((c) => find(c.node)).find(Boolean) : node.id === ${JSON.stringify(id)} ? node.address : undefined; return find(JSON.parse(sessionStorage.getItem("ama-layout") ?? "null") ?? {}); })()`,
  );

/** Opens the talker's conversation in one window, with its links, and gives the keys to its blocks. */
async function openTalker() {
  await load(new URL(`/agents/local/${talker}`, base).href);
  await until(`!!${link("helper")}`);
  await js(`document.activeElement.blur()`);
}

test("a click on an agent link shows the agent's conversation in the same window", async () => {
  await openTalker();
  expect(await js<string>(`${link("helper")}.getAttribute("href")`)).toBe(
    "/agents/local/helper",
  );
  await js(`${link("helper")}.click()`);
  await until(`location.pathname === "/agents/local/helper"`);
  expect(
    await js<number>(`document.querySelectorAll(".windows > .window").length`),
  ).toBe(1);
});

test("a closed agent's link shows its page on the Recently closed page, and a hidden sub-agent's says that it hides until t a", async () => {
  await openTalker();
  await js(`${link("the one that finished")}.click()`);
  await until(`location.pathname === ${JSON.stringify(closedPage)}`);
  await openTalker();
  await js(`${link("the worker")}.click()`);
  await until(`location.pathname === "/agents/local/worker"`);
  const hides = async (yes: boolean) =>
    waitFor(
      async () =>
        (await text(".buffer"))?.includes(
          'The dashboard hides this agent while "Show sub-agents" is off',
        ) === yes,
      yes ? "the note of a hidden agent" : "the page without the note",
    );
  await hides(true);
  // t a turns the switch on from the conversation page too, and back off.
  await press("t a");
  await hides(false);
  // The echo follows the request's answer, and the page the store's change,
  // which can come first.
  await until(
    `document.querySelector("#echo")?.textContent === "Sub-agents shown"`,
  );
  // The page that came back puts the focus in its prompt box.
  await until(`document.activeElement?.classList.contains("overtype-input")`);
  await js(`document.activeElement.blur()`);
  await press("t a");
  await hides(true);
  await until(
    `document.querySelector("#echo")?.textContent === "Sub-agents hidden"`,
  );
});

test("a link to no agent stays where it is and says why", async () => {
  await openTalker();
  await js(`${link("nobody")}.click()`);
  await waitFor(
    async () =>
      (await text("#echo")) ===
      "Cannot open local:nobody: no agent nobody on any machine",
    "the echo",
  );
  expect(await js<string>("location.pathname")).toBe(`/agents/local/${talker}`);
});

test("with two windows, a link shows the agent in its own window", async () => {
  await openTalker();
  const other = await splitWindow();
  await until(`!!${link("helper", other)}`);
  await js(`${link("helper", other)}.click()`);
  await waitFor(
    async () => (await shown(other)) === "/agents/local/helper",
    "the helper in the other window",
  );
  expect(await shown("1")).toBe(`/agents/local/${talker}`);
});

test("o lists the agent links first and opens the one picked here", async () => {
  await openTalker();
  await press("o");
  await until(`document.getElementById("palette").open`);
  expect(
    await js<string[]>(
      `[...document.querySelectorAll("#palette-list li")].map((li) => li.textContent)`,
    ),
  ).toEqual([
    "nobody",
    "the worker: local:worker",
    "the one that finished: done",
    "helper",
    realpathSync("/tmp"),
  ]);
  await press("C-g");
  await press("o");
  await until(`document.getElementById("palette").open`);
  await press("<down>");
  await press("<down>");
  await press("<down>");
  await press("RET");
  await until(`location.pathname === "/agents/local/helper"`);
  expect(await isOpen("palette")).toBe(false);
});

/** The IDs of the layout's windows. */
const windowIds = () =>
  js<string[]>(
    `[...document.querySelectorAll(".windows > .window")].map((w) => w.dataset.window)`,
  );

test("o's Open in other ama window splits a lone window and shows the agent beside", async () => {
  await openTalker();
  await press("o");
  await until(`document.getElementById("palette").open`);
  await press("<down> <down> <down>");
  await press("TAB");
  expect(
    await js<string[]>(
      `[...document.querySelectorAll("#palette-list li .label")].map((l) => l.textContent)`,
    ),
  ).toEqual([
    "Open",
    "Open in other ama window",
    "Open in the browser",
    "Copy",
  ]);
  await press("<down>");
  await press("RET");
  await waitFor(async () => (await windowIds()).length === 2, "the split");
  const other = (await windowIds()).find((id) => id !== "1") ?? "";
  await waitFor(
    async () => (await shown(other)) === "/agents/local/helper",
    "the helper in the new window",
  );
  // The talker's window keeps the keys.
  expect(await shown("1")).toBe(`/agents/local/${talker}`);
  expect(await js<string>("location.pathname")).toBe(`/agents/local/${talker}`);
});

test("M-RET on an agent link at the cursor shows the agent in the other window and focuses it", async () => {
  await openTalker();
  const other = await splitWindow();
  await until(`!!${link("helper", other)}`);
  await press("M->");
  await js(
    `getSelection().collapse(${link("the one that finished")}.firstChild, 2)`,
  );
  await press("M-RET");
  await waitFor(
    async () => (await shown(other)) === closedPage,
    "the closed agent's page in the other window",
  );
  expect(await windowIds()).toHaveLength(2);
  expect(await shown("1")).toBe(`/agents/local/${talker}`);
  expect(
    await js<string | undefined>(
      `document.querySelector(".window.active")?.dataset.window`,
    ),
  ).toBe(other);
  expect(await js<string>("location.pathname")).toBe(closedPage);
});

test("a link in Clippy's box shows the agent in the layout's window, and the box stays", async () => {
  await openTalker();
  await press("C-c c");
  await until(
    `!!document.querySelector('.window[data-window="clippy"] .buffer')`,
  );
  // A link of Clippy's reply, which the fake Clippy cannot write.
  await js(`(() => {
    const a = document.createElement("a");
    a.href = "/agents/local/helper";
    a.dataset.agent = "helper";
    a.id = "clippy-link";
    document.querySelector('.window[data-window="clippy"] .buffer').append(a);
    a.click();
  })()`);
  await until(`location.pathname === "/agents/local/helper"`);
  expect(await shown("1")).toBe("/agents/local/helper");
  expect(
    await js<boolean>(
      `document.querySelector(".clippy-box")?.checkVisibility() === true`,
    ),
  ).toBe(true);
});

test("opening /closed/<machine>/<id> for an open agent moves in place to its live page", async () => {
  await load(new URL("/closed/local/helper", base).href);
  await until(`location.pathname === "/agents/local/helper"`);
});

test("a closed sub-agent stays hidden from /api/closed, yet its link and direct URL open /closed/<machine>/<id>", async () => {
  await session.ama(["agent", "close", "worker"]);
  await waitFor(async () => {
    const res = await fetch(new URL("api/agents/local/worker/address", base));
    const body = (await res.json()) as { address?: string };
    return body.address === "/closed/local/worker";
  }, "the closed sub-agent's address");
  // The Recently closed list still hides sub-agents.
  const listed = (await (
    await fetch(new URL("api/closed", base))
  ).json()) as ClosedAgentsJson;
  expect(listed.entries.some((e) => e.agentId === "worker")).toBe(false);
  // Plain click from the parent's conversation opens the closed sub-agent.
  await openTalker();
  await js(`${link("the worker")}.click()`);
  await until(`location.pathname === "/closed/local/worker"`);
  // Direct navigation (as from Ctrl/Cmd-click) moves in place to /closed/local/worker.
  await load(new URL("/agents/local/worker", base).href);
  await until(`location.pathname === "/closed/local/worker"`);
});
