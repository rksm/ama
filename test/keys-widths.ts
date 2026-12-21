// Width check of every page in headless Chrome. Run it with `just keys`.
//
// No page scrolls sideways, at any width, with any content. The check gives
// one fake agent (test/fake-session.ts) long values: its name, workspace,
// labels, and folder, and through a Claude transcript that the check writes,
// a long model name and a full context. A closed agent, its record in the
// session and its entry in closed.json, gets long values too. It loads each
// page at widths from 360 to 1920 px, and asserts that the page is no wider
// than its window. A second agent in the workspace makes the overview show
// the labels on the first agent's row, not in the heading. It also checks
// the overview's one-line rows and short header in a narrow window, and
// that at full width the second agent's long refresh error leaves the work
// column its share of the table. A third agent switched its harness twice,
// with long model names, so its page shows the switches' dividers
// (test/fake-chain.ts). The quota is on, with the test dashboard's stand-in
// for the proxy, so the quota page loads too, and the conversations' mode
// lines hold their quota segment. It stops only its own units.

import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { FAKE_HARNESS } from "../src/runner/fake.ts";
import type { ClosedEntry } from "../src/server/closed.ts";
import { record as recordOf } from "../src/server/fixtures/record.ts";
import { agentOf } from "../src/server/records.ts";
import { summaryKey } from "../src/server/state.ts";
import {
  cdp,
  FITS,
  js,
  load,
  press,
  startChrome,
  startTestDashboard,
  stopChrome,
  type,
  until,
} from "./browser.ts";
import { chainAgent } from "./fake-chain.ts";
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
const PROFILE = "aprofilenamewithoutanyplacetobreakthatgoesonandonandon";
/** A second agent, which needs Robert: its summary's work and next step. */
const WORK = "Plans the storage of the new service, with its tables.";
const NEXT = "Waits for Robert to pick the database for the new service.";
/** A refresh's error, as long as Codex's output can make it. */
const LONG_ERROR = `codex exited 1: ${"the stream ended before the turn completed, so the request ran again. ".repeat(15)}`;
const WIDTHS = [
  360, 390, 420, 480, 520, 600, 700, 800, 900, 901, 1024, 1170, 1280, 1440,
  1600, 1920,
];

const line = (record: object) =>
  `${JSON.stringify({ timestamp: new Date().toISOString(), ...record })}\n`;
/** A turn whose request names the model, and whose reply fills 681k of the 1000k context. */
const LINES = [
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
];
const TRANSCRIPT = LINES.join("");
/** The reply's block address, which a note names: its offset, its place, and its time in base 36. */
const REPLY = `${Buffer.byteLength(LINES.slice(0, 2).join(""))}.0.${Date.parse(JSON.parse(LINES[2] as string).timestamp).toString(36)}`;
/** A note with long values, beside the reply and on the notes page. */
/** An org note on a reply, as a card beside it (cards.ts). */
const NOTE_TITLE = "a-note-title-without-any-place-to-break-".repeat(3);
const NOTE_TEXT = `See https://example.com/${"a-long-path-segment/".repeat(8)} and the list:

- [ ] ${"a-task-without-any-place-to-break-".repeat(3)}
`;

/** An org file with long values in long folders, on the notes page (ORG-NOTES.org). */
const ORG_PATH = `${"a-folder-with-a-long-name-".repeat(3)}/${"a-file-with-a-long-name-".repeat(3)}.org`;
const ORG = `#+TITLE: ${"a-title-without-any-place-to-break-".repeat(3)}

* TODO ${"a-heading-without-any-place-to-break-".repeat(3)} :${"a-long-tag-".repeat(4)}x:another:
:PROPERTIES:
:AMA_SOURCE: ama:local:gone#1.0.a
:AMA_FROM: ${"a-long-origin-".repeat(6)}
:END:
See [[https://example.com/${"a-long-path-segment/".repeat(8)}][a link]] and https://example.com/${"a-long-path-segment/".repeat(8)}.
- [ ] ${"a-task-without-any-place-to-break-".repeat(3)}
| ${"a-cell-without-any-place-to-break-".repeat(2)} | ${"another-cell-".repeat(6)} |
#+begin_src sh
echo ${"a-long-argument-".repeat(10)}
#+end_src
`;
const ORG_PAGE = `/notes#${new URLSearchParams({ file: ORG_PATH })}`;

/** A closed agent with long values: its record, and its entry as closed.json holds it. */
const CLOSED_AT = Date.now() - 60_000;
const CLOSED_RECORD = recordOf({
  id: "long-closed",
  session: session.name,
  name: NAME,
  cwd: FOLDER,
  workspace: { id: "gone", name: WORKSPACE, folder: FOLDER },
  model: "anthropic/claude-opus-5-5",
  effort: "high",
  context: { tokens: 120_000, window: 1_000_000 },
  cost: {
    usd: 0.142,
    input: 42_000,
    cacheRead: 18_000,
    cacheWrite: 0,
    output: 1_200,
  },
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
  closedAt: CLOSED_AT,
  target: "local",
  machine: "local",
  record: agentOf(CLOSED_RECORD),
  workspaceLabel: WORKSPACE,
  labels: LABELS,
  summary: null,
  manualStatus: null,
  lastActivity: null,
  outdated: false,
};

let dashboard: Awaited<ReturnType<typeof startTestDashboard>> | undefined;
let base = "";
let pane = "";
let waits = "";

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
  waits = await session.agent("waits", workspace, { name: "waits" });
  const chainFolder = join(session.dir, "chain");
  mkdirSync(chainFolder);
  await chainAgent(session, {
    id: "chain",
    name: "chain",
    workspace,
    folder: chainFolder,
    replace: [
      ["gpt-6.2-sol", "gpt-6.2-sol-with-a-model-name-longer-than-any"],
      ["xiaomi/mimo", "xiaomi/mimo-with-a-model-name-longer-than-any"],
    ],
  });
  await session.closedRecord(CLOSED_RECORD);
  await Bun.write(
    join(session.dir, "state", "closed.json"),
    JSON.stringify([CLOSED]),
  );
  // A profile with a long name that has no place to break, for the
  // confirmation of a harness switch.
  await Bun.write(
    join(session.dir, "config.yaml"),
    // The quota is on, with the stand-in for the proxy, which reads no key.
    `profiles:\n  ${PROFILE}:\n    harness: fake\n    command: ${JSON.stringify(process.execPath)}\n    args: [${JSON.stringify(FAKE_HARNESS)}]\nquota:\n  key-file: /no/key/needed\n`,
  );
  const orgFile = join(session.dir, "state", "notes", ORG_PATH);
  mkdirSync(join(orgFile, ".."), { recursive: true });
  await Bun.write(orgFile, ORG);
  dashboard = await startTestDashboard(session);
  base = dashboard.url.href;
  const store = dashboard.store;
  const listed = (id: string) =>
    store.state().targets[0]?.agents?.find((a) => a.record.id === id);
  const agent = () => listed(pane);
  // A turn gives the agent a context, and the transcript its model.
  await session.prompt(pane, "a turn");
  await waitFor(
    () => agent()?.model?.model === MODEL && agent()?.context !== null,
    "the model and the context",
  );
  const record = agent()?.record;
  if (!record) throw new Error("no agent");
  store.applyAgentMeta("local", record.id, { labels: LABELS });
  await waitFor(() => !!listed(waits), "the second agent");
  const second = listed(waits)?.record;
  if (!second) throw new Error("no second agent");
  store.applyAgentMeta("local", second.id, {
    labels: ["urgent"],
    summary: {
      summary: { work: WORK, status: "needs_you", next: NEXT, links: [] },
      ranAt: Date.now(),
      lastActivity: null,
      stateChangeSeq: 0,
      effort: "low",
      runMs: 1000,
    },
  });
  store.setError(summaryKey("local", second), LONG_ERROR);
  await session.reportAgent(pane, "fake", "blocked");
  const post = (path: string, body: object) =>
    fetch(new URL(path, base), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: dashboard?.url.origin ?? "",
      },
      body: JSON.stringify(body),
    });
  const noted = await post("api/org/notes", {
    title: NOTE_TITLE,
    text: NOTE_TEXT,
    todo: "TODO",
    labels: LABELS,
    to: null,
    tie: { source: `ama:local:${pane}#${REPLY}`, range: null, what: "reply" },
  });
  if (!noted.ok) throw new Error(`no note: ${await noted.text()}`);
  await startChrome(join(session.dir, "chrome"), dashboard.url.origin);
}, 60_000);

afterAll(async () => {
  await stopChrome();
  await dashboard?.stop();
  await session.stop();
}, 30_000);

/** Gives the page a window of this width, and waits until it rendered twice. */
async function setWidth(width: number) {
  await cdp("Emulation.setDeviceMetricsOverride", {
    width,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await nextFrames();
}

const nextFrames = () =>
  js(
    "new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))",
  );

/**
 * The widths at which the page is wider than its window, or the document
 * scrolls, or a part that scrolls by itself, as `parts` selects them,
 * scrolls sideways.
 */
async function tooWide(parts = ""): Promise<number[]> {
  const wide: number[] = [];
  for (const width of WIDTHS) {
    await setWidth(width);
    const fits = await js<boolean>(
      `${FITS} && [...document.querySelectorAll(${JSON.stringify(parts || ":not(*)")})].every((e) => e.scrollWidth <= e.clientWidth)`,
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
    `!document.getElementById("context").hidden && document.getElementById("status").textContent.includes("Blocked") && !!document.querySelector("#entries .card")`,
  ],
  [
    "a conversation after two harness switches",
    () => "/agents/local/chain",
    `!!document.querySelector("#entries > .divider .long")`,
  ],
  [
    "the notes page's tree",
    () => ORG_PAGE,
    `!!document.querySelector("#doc .org-section")`,
  ],
  [
    "the closed agents",
    () => "/closed",
    `document.body.textContent.includes(${JSON.stringify(NAME)})`,
  ],
  [
    "the closed agents by week",
    () => "/closed?group=week",
    `document.body.textContent.includes(${JSON.stringify(NAME)})`,
  ],
  [
    "the closed agents by workspace",
    () => "/closed?group=workspace",
    `document.body.textContent.includes(${JSON.stringify(NAME)})`,
  ],
  [
    "the quota page",
    () => "/quota",
    `document.querySelectorAll("#rows .stat").length > 0 && document.querySelectorAll("#windows .axis-row").length > 1`,
  ],
  [
    "the stats page",
    () => "/stats?days=0",
    `document.querySelectorAll("#rows .stat").length > 0 && document.getElementById("scan").textContent.includes("turns")`,
  ],
  [
    "a closed agent's page",
    () => `/closed/local/${CLOSED.record.id}`,
    `document.getElementById("title").textContent === ${JSON.stringify(NAME)}`,
  ],
  [
    "the status page",
    () => "/status",
    `document.querySelectorAll("#status-sections .comp-row").length > 0`,
  ],
  [
    "a standalone status log page",
    () => `/status/log/runner/local/${pane}`,
    `document.querySelector(".status-log-page .log-viewer") !== null`,
  ],
];

for (const [name, path, loaded] of PAGES) {
  test(`${name} never scrolls sideways`, async () => {
    await load(new URL(path(), base).href);
    await until(loaded);
    expect(await tooWide()).toEqual([]);
  });
}

test("the notes page's document and its edit never scroll sideways", async () => {
  await load(new URL(ORG_PAGE, base).href);
  await until(`!!document.querySelector("#doc .org-section")`);
  await press("RET");
  await until(
    `document.querySelector(".notes-page").classList.contains("in-document")`,
  );
  // Each part of the page scrolls by itself, but not sideways.
  expect(await tooWide(".tree, .doc")).toEqual([]);
  await press("e");
  await until(`!!document.querySelector(".edit textarea")`);
  expect(await tooWide(".tree, .edit textarea")).toEqual([]);
});

// The page's own width is the check of the conversation page above. Here
// the box and the draft stay inside the window and do not scroll sideways.
// The whole page is no measure here: the mode line's subagents button,
// which shows once the subagents load, makes a window of 520 px scroll
// sideways by itself.
test("a conversation's new note, the box of a note, and the capture box never scroll sideways", async () => {
  await setWidth(1440);
  await load(new URL(`/agents/local/${pane}`, base).href);
  await until(`!!document.querySelector("#entries .card")`);
  const reply = `document.querySelector('#entries > .entry[data-block="${REPLY}"]')`;
  /** Whether the element is inside the window and does not scroll sideways itself. */
  const fits = (selector: string, width: number) =>
    `(() => { const e = document.querySelector("${selector}"); return !!e && e.getBoundingClientRect().right <= ${width} && e.scrollWidth <= e.clientWidth; })()`;
  // Under 1000 px, the note on the reply shows in a box over it.
  for (const width of WIDTHS.filter((w) => w < 1000)) {
    await setWidth(width);
    await js(`${reply}.querySelector(":scope > .head > .noted").click()`);
    await until(fits(".card-box", width));
    await press("ESC");
    await until(`!document.querySelector(".card-box")`);
  }
  // A new note's draft on the reply: beside it, or in the capture box.
  await js(`document.activeElement?.blur(); ${reply}.click()`);
  await until(`${reply}.classList.contains("selected")`);
  for (const width of WIDTHS) {
    await setWidth(width);
    if (!(await js<boolean>(`!!document.querySelector(".card.draft")`))) {
      await press("N");
      await until(`!!document.activeElement?.closest(".card.draft")`);
    }
    await until(fits(".card.draft", width));
    await until(fits(".card.draft textarea", width));
  }
  await until(`!!document.activeElement?.closest(".card.draft")`);
  await press("C-c C-k");
  await until(`!document.querySelector(".card.draft")`);
});

test("the confirmation of a harness switch never scrolls sideways", async () => {
  await load(new URL("/agents/local/chain", base).href);
  await until(`!!document.querySelector("#entries > .divider .long")`);
  await until(`document.activeElement.matches("#dock textarea")`);
  await press("ESC");
  // A plan over 90% of the window shows the most: the warning and the choice.
  await js(`(() => {
    const real = window.fetch;
    window.fetch = async (url, init) => {
      const res = await real(url, init);
      if (!String(url).includes("/harness?")) return res;
      const plan = { ...(await res.json()), window: 1000, estimate: 950, tooLarge: true };
      return new Response(JSON.stringify(plan), { headers: { "Content-Type": "application/json" } });
    };
    return true;
  })()`);
  const asks = (prompt: string) =>
    until(
      `document.getElementById("palette").open && document.querySelector("#palette input").placeholder === ${JSON.stringify(prompt)}`,
    );
  // m, the profile with the long name, its model opus, and its default effort.
  await press("m");
  await asks("Switch fake to a model");
  await type(PROFILE);
  await press("RET");
  await asks(
    `Move the conversation to ${PROFILE} (the fake harness): pick a model`,
  );
  await type("opus");
  await press("RET");
  await asks("Effort for opus");
  await press("RET");
  await waitFor(
    () =>
      js<boolean>(
        `document.getElementById("switch-dialog").open && !document.getElementById("switch-choice").hidden`,
      ),
    "the confirmation with its choice",
  );
  // A dialog sits in the top layer, so it adds nothing to the page's
  // width: the check measures the dialog too.
  const dialogFits = `(() => {
    const d = document.getElementById("switch-dialog");
    const box = d.getBoundingClientRect();
    return d.scrollWidth <= d.clientWidth && box.left >= 0 && box.right <= innerWidth;
  })()`;
  try {
    const wide: number[] = [];
    for (const width of WIDTHS) {
      await setWidth(width);
      if (!(await js<boolean>(FITS)) || !(await js<boolean>(dialogFits)))
        wide.push(width);
    }
    expect(wide).toEqual([]);
  } finally {
    await press("n");
    await cdp("Emulation.clearDeviceMetricsOverride");
  }
});

/** The row of the agent `id` on the overview, as a JS expression. */
const rowOf = (id: string) =>
  `document.querySelector('#rows tr[data-key="agent local/${id}"]')`;

test("in a narrow window, each agent takes one line under a header of two lines, an agent that needs Robert shows its next step, and labels show down to 541 px", async () => {
  await load(new URL("/", base).href);
  await until(
    `${rowOf(waits)}?.querySelector("td.text")?.textContent === ${JSON.stringify(`Needs you · inferred · ${NEXT}`)}`,
  );
  try {
    for (const width of [760, 560]) {
      await setWidth(width);
      const shape = await js<{
        rows: number[];
        mode: number;
        chips: number;
        blocked: string;
        title: string;
        labels: { shown: boolean; whole: boolean };
      }>(`(() => {
        const labels = ${rowOf(waits)}.querySelector(".labels");
        return {
          rows: [...document.querySelectorAll("#rows tr.agent")].map((r) => r.offsetHeight),
          mode: document.getElementById("mode-line").offsetHeight,
          chips: document.querySelector(".chip-line").offsetHeight,
          blocked: ${rowOf(pane)}.querySelector("td.text").textContent,
          title: ${rowOf(waits)}.querySelector("td.text a").title,
          labels: { shown: labels.offsetWidth > 0, whole: labels.scrollWidth <= labels.clientWidth },
        };
      })()`);
      // One line of text and its padding, not two, for each of the three agents.
      expect(shape.rows.length).toBe(3);
      for (const height of shape.rows) expect(height).toBeLessThan(40);
      // The mode line and the chip line take one line each.
      expect(shape.mode).toBeLessThan(40);
      expect(shape.chips).toBeLessThan(40);
      // The blocked agent shows its question, and the text's title holds the work and the next step.
      expect(shape.blocked).toStartWith("1 request · Asks: ");
      expect(shape.title).toBe(`${WORK}\nNext: ${NEXT}`);
      expect(shape.labels.shown).toBe(true);
      if (width === 760) expect(shape.labels.whole).toBe(true);
    }
    // The labels go only at the narrowest widths.
    await setWidth(520);
    expect(
      await js<number>(`${rowOf(waits)}.querySelector(".labels").offsetWidth`),
    ).toBe(0);
  } finally {
    await cdp("Emulation.clearDeviceMetricsOverride");
  }
});

test("at full width, one long error leaves every agent's work its share of the table", async () => {
  await load(new URL("/", base).href);
  await until(`!!${rowOf(pane)} && !!${rowOf(waits)}?.querySelector(".error")`);
  try {
    await setWidth(1600);
    const { work, table } = await js<{ work: number; table: number }>(`({
      work: ${rowOf(pane)}.querySelector("td.work").offsetWidth,
      table: document.getElementById("agents").offsetWidth,
    })`);
    // Without its share, the work shrinks to its longest word.
    expect(work / table).toBeGreaterThan(0.25);
  } finally {
    await cdp("Emulation.clearDeviceMetricsOverride");
  }
});

test("an idle handoff links to its evidence and reappears in Check on after a day", async () => {
  const store = dashboard?.store;
  const agent = store?.agent("local", waits);
  if (!store || !agent?.summary) throw new Error("no summary");
  const stored = agent.summary;
  const showWait = (hours: number) =>
    store.applyAgentMeta("local", waits, {
      summary: {
        ...stored,
        lastActivity: agent.lastActivity,
        stateChangeSeq: agent.record.seq,
        summary: {
          work: WORK,
          next: "Review the result.",
          status: "in_progress",
          links: [],
          waitingOn: {
            text: "CI for PR 42",
            block: "12.0.a",
            at: Date.now() - hours * 3_600_000,
          },
        },
      },
    });
  showWait(1);
  await load(new URL("/?show=all", base).href);
  await until(
    `${rowOf(waits)}?.querySelector("td.text")?.textContent === "Waiting on CI for PR 42"`,
  );
  expect(
    await js<string>(`${rowOf(waits)}.querySelector("td.note .wait a").hash`),
  ).toBe("#block=12.0.a");
  await load(new URL("/?show=all&check=only", base).href);
  await until(`!!document.querySelector('[data-ctl="remove-check"]')`);
  expect(await js<boolean>(`!!${rowOf(waits)}`)).toBe(false);
  showWait(25);
  await until(
    `${rowOf(waits)}?.querySelector("td.text")?.textContent.includes("No update on this wait")`,
  );
});
