// Width check of every page in headless Chrome. Run it with `just keys`.
//
// No page scrolls sideways, at any width, with any content. The check gives
// one fake agent (test/fake-session.ts) long values: its name, workspace,
// labels, and folder, and through a Claude transcript that the check writes,
// a long model name and a full context. A closed agent, its record in the
// session and its entry in closed.json, gets long values too. It loads each page, and the conversation page in the
// overview's side panel, at widths from 360 to 1920 px, and asserts that the
// page is no wider than its window. It stops only its own units.

import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { ClosedEntry } from "../src/server/closed.ts";
import { record as recordOf } from "../src/server/fixtures/record.ts";
import { agentOf } from "../src/server/records.ts";
import { summaryKey } from "../src/server/state.ts";
import {
  cdp,
  js,
  load,
  startChrome,
  startTestDashboard,
  stopChrome,
  until,
} from "./browser.ts";
import { fakeSession, waitFor } from "./fake-session.ts";

const session = fakeSession("keys");
const CLAUDE_DIR = join(session.dir, "claude");
const sessionId = crypto.randomUUID();

setDefaultTimeout(120_000);

const NAME =
  "meta-979704b93643 redoes the header and the toolbars of every page";
const WORKSPACE = "all-my-agents and a workspace name that goes on and on";
const LABELS = [
  "meta",
  "a-label-of-thirty-characters-x",
  "another-label-of-thirty-chars",
];
const FOLDER = join(
  session.dir,
  "a-folder-with-a-long-name-that-goes-on",
  "and-another-one-that-goes-on-and-on",
);
const MODEL = "claude-opus-5-5-with-a-model-name-longer-than-any";
const WIDTHS = [
  360, 390, 420, 480, 520, 600, 700, 800, 900, 901, 1024, 1170, 1280, 1440,
  1600, 1920,
];

const line = (record: object) =>
  `${JSON.stringify({ timestamp: new Date().toISOString(), ...record })}\n`;
/** A turn whose request names the model, and whose reply fills 681k of the 1000k context. */
const TRANSCRIPT = [
  line({
    type: "api-request",
    querySource: "repl_main_thread",
    params: { model: MODEL, output_config: { effort: "xhigh" } },
  }),
  line({ type: "user", message: { role: "user", content: "A prompt." } }),
  line({
    type: "assistant",
    message: {
      role: "assistant",
      content: [{ type: "text", text: "A reply." }],
      stop_reason: "end_turn",
      usage: { input_tokens: 681_000, output_tokens: 100 },
    },
  }),
].join("");

/** A closed agent with long values: its record, and its entry as closed.json holds it. */
const CLOSED_AT = Date.now() - 60_000;
const CLOSED_RECORD = recordOf({
  id: "long-closed",
  session: session.name,
  name: NAME,
  cwd: FOLDER,
  workspace: { id: "gone", name: WORKSPACE, folder: FOLDER },
  activity: "closed",
  closed: {
    at: CLOSED_AT,
    by: "request",
    reason: "closed on request",
    turn: false,
    call: null,
  },
});
const CLOSED: ClosedEntry = {
  id: "long-closed",
  closedAt: CLOSED_AT,
  closedBy: "dashboard",
  target: "local",
  machine: "local",
  record: agentOf(CLOSED_RECORD),
  workspaceLabel: WORKSPACE,
  labels: LABELS,
  tabLabel: NAME,
  summary: null,
  manualStatus: null,
  lastActivity: null,
  outdated: false,
};

let dashboard: Awaited<ReturnType<typeof startTestDashboard>> | undefined;
let base = "";
let pane = "";

beforeAll(async () => {
  await session.start();
  mkdirSync(FOLDER, { recursive: true });
  const transcripts = join(CLAUDE_DIR, "projects", `-tmp-${session.name}`);
  mkdirSync(transcripts, { recursive: true });
  await Bun.write(join(transcripts, `${sessionId}.jsonl`), TRANSCRIPT);
  const workspace = await session.workspace("long", WORKSPACE, "/tmp");
  pane = await session.agent("long", workspace, {
    name: NAME,
    folder: FOLDER,
    continue: sessionId,
    transcript: { agent: "claude", configDir: CLAUDE_DIR },
  });
  await session.closedRecord(CLOSED_RECORD);
  await Bun.write(
    join(session.dir, "state", "closed.json"),
    JSON.stringify([CLOSED]),
  );
  dashboard = await startTestDashboard(session);
  base = dashboard.url.href;
  const store = dashboard.store;
  const agent = () =>
    store.state().targets[0]?.agents?.find((a) => a.record.id === pane);
  // A turn gives the agent a context, and the transcript its model.
  await session.prompt(pane, "a turn");
  await waitFor(
    () => agent()?.model?.model === MODEL && agent()?.context !== null,
    "the model and the context",
  );
  const record = agent()?.record;
  if (!record) throw new Error("no agent");
  store.changeLabels(summaryKey("local", record), LABELS, []);
  await session.reportAgent(pane, "fake", "blocked");
  await startChrome(join(session.dir, "chrome"), dashboard.url.origin);
}, 60_000);

afterAll(async () => {
  await stopChrome();
  await dashboard?.stop();
  await session.stop();
}, 30_000);

/** The widths at which the document of `doc` is wider than its window. */
async function tooWide(doc: string): Promise<number[]> {
  const wide: number[] = [];
  for (const width of WIDTHS) {
    await cdp("Emulation.setDeviceMetricsOverride", {
      width,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await js(
      "new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))",
    );
    const fits = await js<boolean>(
      `${doc}.documentElement.scrollWidth <= ${doc}.documentElement.clientWidth`,
    );
    if (!fits) wide.push(width);
  }
  return wide;
}

const PAGES: [string, () => string, string][] = [
  [
    "the overview",
    () => "/",
    `document.body.textContent.includes(${JSON.stringify(NAME)})`,
  ],
  [
    "the conversation page",
    () => `/agents/local/${pane}`,
    `!document.getElementById("context").hidden && document.getElementById("status").textContent.includes("Blocked")`,
  ],
  [
    "the closed agents",
    () => "/closed",
    `document.body.textContent.includes(${JSON.stringify(NAME)})`,
  ],
  [
    "a closed agent's page",
    () => `/closed/${CLOSED.id}`,
    `document.getElementById("title").textContent === ${JSON.stringify(NAME)}`,
  ],
];

for (const [name, path, loaded] of PAGES) {
  test(`${name} never scrolls sideways`, async () => {
    await load(new URL(path(), base).href);
    await until(loaded);
    expect(await tooWide("document")).toEqual([]);
  });
}

test("the conversation page in the side panel never scrolls sideways", async () => {
  const url = `/agents/local/${pane}`;
  await load(new URL("/", base).href);
  await until(`document.readyState === "complete"`);
  // The panel at the widths of the check, beside 400 px of the overview.
  const wide: number[] = [];
  for (const width of WIDTHS) {
    // The mark tells the old page from the reloaded one.
    await js(
      `window.old = true; localStorage.setItem("ama-side-panel", ${JSON.stringify(JSON.stringify({ url, title: NAME, open: true, width }))})`,
    );
    await cdp("Emulation.setDeviceMetricsOverride", {
      width: width + 400,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await cdp("Page.reload", {});
    const frame = `document.querySelector("iframe")?.contentDocument`;
    await waitFor(
      () =>
        js<boolean>(
          `!window.old && !!${frame}?.getElementById("context") && !${frame}.getElementById("context").hidden`,
        ),
      "the panel's page",
      10_000,
    );
    const fits = await js<boolean>(
      `${frame}.documentElement.scrollWidth <= ${frame}.documentElement.clientWidth`,
    );
    if (!fits) wide.push(width);
  }
  expect(wide).toEqual([]);
});
