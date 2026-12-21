// Keyboard check of the Recently closed page in headless Chrome. `just keys`
// runs it with the other key checks.
//
// No agent has to close: the check writes closed records into its own
// session of fake agents (test/fake-session.ts), and the dashboard's
// closed.json with their entries, before the dashboard starts. They are a
// Pi agent whose session file is a test fixture, so the entry has a resume
// command and a conversation; an agent without a conversation, which has
// neither; a fake agent, which Resume starts again; and older agents,
// enough for a second page. The session holds no open agents.

import {
  afterAll,
  beforeAll,
  beforeEach,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { AgentRecord } from "../src/runner/record.ts";
import type { ClosedEntry } from "../src/server/closed.ts";
import { record } from "../src/server/fixtures/record.ts";
import { agentOf } from "../src/server/records.ts";
import type { StoredSummary } from "../src/server/state.ts";
import type { ClosedAgentsJson } from "../src/view/closed.ts";
import type { AgentsJson } from "../src/view/view.ts";
import {
  focused,
  isOpen,
  js,
  keysOf,
  load,
  press,
  rootIn,
  SCROLLER,
  selected,
  splitWindow,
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

const session = fakeSession("keys");

setDefaultTimeout(CHECK_MS);

// ---------------------------------------------------------------------------
// The closed agents

const PI_SESSION = join(
  import.meta.dir,
  "..",
  "src",
  "conversation",
  "fixtures",
  "pi",
  "session.jsonl",
);
const NOW = Date.now();

/** The records of the closed agents, which the check writes into its session. */
const RECORDS: AgentRecord[] = [];

/**
 * A closed agent that closed `minutes` ago, in a workspace "keys" whose file
 * is gone: its record, and its entry as closed.json holds it.
 */
function entry(
  id: string,
  minutes: number,
  fields: Partial<AgentRecord> = {},
  summary: StoredSummary | null = null,
): ClosedEntry {
  const closedAt = NOW - minutes * 60_000;
  const workspace = fields.workspace ?? {
    id: "keys",
    name: "keys",
    folder: "/tmp",
  };
  const closed = record({
    id,
    session: session.name,
    name: id,
    cwd: "/tmp",
    workspace,
    activity: "closed",
    closed: {
      at: closedAt,
      by: "request",
      reason: "closed on request",
      turn: false,
      call: null,
    },
    ...fields,
  });
  RECORDS.push(closed);
  return {
    closedAt,
    target: "local",
    machine: "local",
    record: agentOf(closed),
    workspaceLabel: workspace.name,
    labels: [],
    summary,
    manualStatus: null,
    lastActivity: null,
    outdated: false,
  };
}

const TEAM_WORKSPACE = { id: "team", name: "team", folder: "/tmp" };

const LINKS = [
  { label: "First", url: "https://example.com/1" },
  { label: "Second", url: "https://example.com/2" },
];
/** Newest first. The first page holds the newest 100, so older-97 is on the second. */
const ENTRIES = [
  {
    ...entry(
      "resumable",
      1,
      {
        harness: "pi",
        profile: { name: "pi", command: "pi", args: [], env: {} },
        context: { tokens: 120_000, window: 1_000_000 },
        cost: {
          usd: 0.042,
          input: 12_000,
          cacheRead: 8_000,
          cacheWrite: 0,
          output: 500,
        },
        conversation: {
          source: "ama:pi",
          agent: "pi",
          kind: "path",
          value: PI_SESSION,
          configDir: "",
        },
      },
      {
        summary: {
          work: "Read a fixture",
          status: "done",
          next: "",
          links: LINKS,
        },
        ranAt: NOW,
        lastActivity: null,
        stateChangeSeq: 1,
        effort: "low",
        runMs: 1,
      },
    ),
    model: { model: "anthropic/claude-opus-5-5", effort: "high" },
  },
  entry("plain", 2),
  entry("fake", 3, {
    conversation: {
      source: "ama:fake",
      agent: "fake",
      kind: "id",
      value: "4c1f0e7a-5b2d-4e8a-9f3c-6d7e8f9a0b1c",
      configDir: "",
    },
  }),
  ...Array.from({ length: 98 }, (_, i) => {
    if (i === 1)
      return entry("ws-one", 10 + i, {
        workspace: TEAM_WORKSPACE,
        conversation: {
          source: "ama:fake",
          agent: "fake",
          kind: "id",
          value: "11111111-1111-4111-8111-111111111111",
          configDir: "",
        },
      });
    if (i === 2)
      return entry("ws-two", 10 + i, {
        workspace: TEAM_WORKSPACE,
        conversation: {
          source: "ama:fake",
          agent: "fake",
          kind: "id",
          value: "22222222-2222-4222-8222-222222222222",
          configDir: "",
        },
      });
    if (i === 95) return entry(`older-${i}`, 2 * 1440);
    if (i === 96) return entry(`older-${i}`, 10 * 1440);
    if (i === 97) return entry(`older-${i}`, 11 * 1440);
    return entry(`older-${i}`, 10 + i);
  }),
  // A routine's run, which the list leaves out until t r.
  entry("hn-r1", 3, { routine: { name: "hn", run: 1 } }),
];

const rows = () => keysOf("#rows tr.agent[data-key]");
const allItems = () => keysOf("#rows tr[data-key]");

// ---------------------------------------------------------------------------
// Setup

let dashboard: Awaited<ReturnType<typeof startTestDashboard>> | undefined;
let base = "";

/** GET /api/closed, as the page loads it. */
const closedJson = async () =>
  (await (await fetch(new URL("api/closed", base))).json()) as ClosedAgentsJson;

beforeAll(async () => {
  await session.start();
  // config.yaml's profile pi runs the fake harness too, so no Resume starts a real agent.
  await Bun.write(
    join(session.dir, "config.yaml"),
    `profiles:\n  pi: ${fakeConfigProfile()}\n  fake: ${fakeConfigProfile()}\n`,
  );
  mkdirSync(join(session.dir, "state"));
  for (const closed of RECORDS) await session.closedRecord(closed);
  for (const { record, summary } of ENTRIES) {
    if (summary)
      await session.ama(
        ["agent", "meta", "set", record.id],
        JSON.stringify({ action: "summary", summary }),
      );
  }
  await Bun.write(
    join(session.dir, "state", "closed.json"),
    JSON.stringify(ENTRIES),
  );
  dashboard = await startTestDashboard(session);
  base = dashboard.url.href;
  await startChrome(join(session.dir, "chrome"), dashboard.url.origin);
}, 60_000);

// Each test starts on a fresh page: no selection, the first page loaded.
beforeEach(async () => {
  await load(new URL("closed", base).href);
  await until(`document.querySelectorAll("#rows tr[data-key]").length > 0`);
});

afterAll(async () => {
  await stopChrome();
  await dashboard?.stop();
  await session.stop();
}, 30_000);

// ---------------------------------------------------------------------------
// The keys

test("n, p, and the arrows move the selection", async () => {
  expect(await selected()).toEqual([]);
  const [firstGroup] = await keysOf("#rows tr.group[data-header]");
  expect(firstGroup).toMatch(/^group day:/);
  const steps: [string, string][] = [
    ["n", firstGroup ?? ""],
    ["n", "local:resumable"],
    ["n", "local:plain"],
    ["p", "local:resumable"],
    ["<down>", "local:plain"],
    ["<up>", "local:resumable"],
  ];
  for (const [key, entry] of steps) {
    await press(key);
    expect(await selected(), `after ${key}`).toEqual([entry]);
  }
  expect(await keysOf('#rows tr[aria-current="true"]')).toEqual([
    "local:resumable",
  ]);
});

test("SPC and S-SPC, which no command binds, scroll the page without a click into it", async () => {
  const top = () => js<number>(`${SCROLLER}.scrollTop`);
  expect(await top()).toBe(0);
  await press("SPC");
  await until(`${SCROLLER}.scrollTop > 0`);
  await press("S-SPC");
  await until(`${SCROLLER}.scrollTop === 0`);
  // In a text field, SPC types.
  await press("/");
  await press("SPC");
  expect(await js<string>(`document.getElementById("q").value`)).toBe(" ");
  expect(await top()).toBe(0);
});

test("C-l scrolls the selected entry to the center, then the top", async () => {
  await js(
    `document.querySelector('#rows tr[data-key="local:older-50"]').click()`,
  );
  /** Where the selected entry is in the window: its center's or its top's distance from the window's. */
  const offset = (edge: "center" | "top") =>
    js<number>(`(() => {
      const row = document.querySelector("#rows tr.selected").getBoundingClientRect();
      const view = ${SCROLLER}.getBoundingClientRect();
      // A rounded -0.4 is -0, which the DevTools protocol sends as no value.
      return Math.round(${
        edge === "center"
          ? "(row.top + row.bottom - view.top - view.bottom) / 2"
          : "row.top - view.top"
      }) || 0;
    })()`);
  await press("C-l");
  expect(await offset("center")).toBe(0);
  await press("C-l");
  expect(await offset("top")).toBe(0);
});

test("n on the last loaded entry loads older entries, and the next n goes on", async () => {
  expect(await rows()).toHaveLength(100);
  await js(
    `document.querySelector('#rows tr[data-key="local:older-96"]').click()`,
  );
  expect(await selected()).toEqual(["local:older-96"]);
  await press("n");
  await until(
    `document.querySelectorAll("#rows tr.agent[data-key]").length === 101`,
  );
  expect(await selected()).toEqual(["local:older-96"]);
  // older-97 is on an earlier day, so the next n selects its day header, then older-97.
  await press("n");
  expect((await selected())[0]).toMatch(/^group day:/);
  await press("n");
  expect(await selected()).toEqual(["local:older-97"]);
});

// ---------------------------------------------------------------------------
// Two windows on the buffer (BRIEF.org, "Frame and buffers"). It runs before
// the tests that resume or forget entries, so that a second page remains.

test("two windows on the page share its filters, entries, forgets, and summaries, fetch once per change, and keep their own selection and scroll", async () => {
  await js(COUNT_LOADS);
  const other = await splitWindow();
  const [one, two] = [rootIn("1"), rootIn(other)];
  const rowsOf = (root: string) =>
    js<string[]>(
      `[...${root}.querySelectorAll("#rows tr.agent[data-key]")].map((tr) => tr.dataset.key)`,
    );
  const selectedOf = (root: string) =>
    js<string[]>(
      `[...${root}.querySelectorAll(".selected")].map((el) => el.dataset.key)`,
    );
  const loads = () => js<number>("window.loads");
  // The new window shows the loaded entries without a fetch of its own.
  expect(await rowsOf(two)).toEqual(await rowsOf(one));
  expect(await loads()).toBe(0);

  // A search in one window shows in both, and goes into both addresses.
  await press("/");
  await type("fixture");
  await until(
    `${two}.querySelectorAll("#rows tr.agent[data-key]").length === 1`,
  );
  expect(await rowsOf(one)).toEqual(["local:resumable"]);
  expect(await js<string>(`${two}.querySelector("#q").value`)).toBe("fixture");
  expect(await loads()).toBe(1);
  await press("RET");
  await press("C-x o");
  await until(`location.search === "?search=fixture"`);
  await press("C-x o");
  await press("/");
  await press("ESC");
  await press("ESC");
  await until(`${two}.querySelectorAll("#rows tr.agent[data-key]").length > 1`);
  expect(await loads()).toBe(2);

  // Each window keeps its own selection and scroll.
  await press("n n");
  const scrollOne = await js<number>(`${one}.scrollTop`);
  await press("C-x o");
  await press("n n n");
  await press("SPC");
  await until(`${two}.scrollTop > 0`);
  expect(await selectedOf(one)).toEqual(["local:resumable"]);
  expect(await selectedOf(two)).toEqual(["local:plain"]);
  expect(await js<number>(`${one}.scrollTop`)).toBe(scrollOne);

  // A Forget in one window takes the entry out of both.
  await js(
    `${two}.querySelector('#rows tr[data-key="local:older-5"]').click()`,
  );
  await press("k y");
  await until(`!${one}.querySelector('#rows tr[data-key="local:older-5"]')`);
  expect(await rowsOf(two)).toEqual(await rowsOf(one));

  // Older entries that one window loads show in both, after one fetch.
  const shown = (await rowsOf(one)).length;
  await js(`${two}.querySelector("#older").click()`);
  await until(
    `${one}.querySelectorAll("#rows tr.agent[data-key]").length > ${shown}`,
  );
  expect(await rowsOf(two)).toEqual(await rowsOf(one));
  expect(await loads()).toBe(3);

  // A summary that one window asks for shows in both. The page's fetch
  // answers it here, so that no Codex runs.
  const entry = (await closedJson()).entries.find(
    (e) => e.id === "local:resumable",
  );
  const summarized = JSON.stringify({ ...entry, work: "Summarized again" });
  await js(`(() => {
    const fetch = window.fetch;
    window.fetch = (url, init) =>
      String(url).endsWith("/resumable/refresh")
        ? Promise.resolve(new Response(${JSON.stringify(summarized)}, { headers: { "Content-Type": "application/json" } }))
        : fetch(url, init);
  })()`);
  await press("C-x o");
  await press("r");
  await until(
    `${two}.querySelector('#rows tr[data-key="local:resumable"] .work').textContent.includes("Summarized again")`,
  );
  expect(
    await text(
      '.window[data-window="1"] #rows tr[data-key="local:resumable"] .work',
    ),
  ).toContain("Summarized again");
  expect(await loads()).toBe(3);

  // Neither window's selection or scroll moved.
  expect(await selectedOf(one)).toEqual(["local:resumable"]);
  expect(await selectedOf(two)).toEqual(["local:older-6"]);
  expect(await js<number>(`${one}.scrollTop`)).toBe(scrollOne);
});

test("/ goes to the search field and selects its text, RET leaves it, ESC empties it, and ESC leaves it", async () => {
  const search = () => js<string>(`document.getElementById("q").value`);
  await press("n n");
  await press("/");
  expect(await focused()).toBe("q");
  // Only the selected entry's summary holds the word, so it stays selected.
  await type("fixture");
  await press("RET");
  expect(await focused()).not.toBe("q");
  expect(await search()).toBe("fixture");
  await until(`location.search.includes("search=fixture")`);
  await press("/");
  expect(
    await js<number[]>(
      `[document.getElementById("q").selectionStart, document.getElementById("q").selectionEnd]`,
    ),
  ).toEqual([0, 7]);
  await press("ESC");
  expect(await focused()).toBe("q");
  expect(await search()).toBe("");
  await press("ESC");
  expect(await focused()).not.toBe("q");
  await until(`!location.search.includes("search=")`);
  expect(await selected()).toEqual(["local:resumable"]);
});

test("the machine segment's menu filters by machine, and the chip line's Commands and Keys open the palette and the help", async () => {
  const items = () =>
    js<string[]>(
      `[...document.querySelectorAll(".menu .menu-item .label")].map((l) => l.textContent)`,
    );
  expect(await text("#machine")).toBe("all machines ▾");
  await js(`document.getElementById("machine").click()`);
  await until(`document.querySelector(".menu:popover-open")`);
  expect(await items()).toEqual(["All machines", "local"]);
  await press("C-n");
  await press("RET");
  await until(`location.search.includes("machine=local")`);
  expect(await text("#machine")).toBe("local only ▾");
  await js(`document.getElementById("machine").click()`);
  await until(`document.querySelector(".menu:popover-open")`);
  await press("RET");
  await until(`!location.search.includes("machine=")`);
  await js(`document.querySelector('[data-command="palette"]').click()`);
  await until(`document.getElementById("palette").open`);
  await press("C-g");
  await js(`document.querySelector('[data-command="help"]').click()`);
  expect(await isOpen("help")).toBe(true);
  await press("ESC");
});

test("w r copies the resume command, w s the session ID, or each says that the entry has none, and w d the working directory", async () => {
  const [entry] = (await closedJson()).entries;
  expect(entry?.resume).toContain("pi --session");
  await press("n n");
  await press("w r");
  await untilClipboard(entry?.resume ?? "");
  await press("w s");
  await untilClipboard(PI_SESSION);
  await press("w d");
  await untilClipboard(entry?.cwd ?? "");
  await press("n");
  await press("w r");
  expect(await text("#echo")).toBe("This agent has no resume command");
  await press("w s");
  expect(await text("#echo")).toBe("This agent has no session");
});

test("r says why it cannot summarize an entry without a transcript", async () => {
  // The resumable entry has a transcript, and its r would run Codex.
  await press("n n n");
  await press("r");
  expect(await text("#echo")).toBe("This agent has no transcript to summarize");
});

test("R resumes the agent in a new workspace of its old name and opens its conversation", async () => {
  await press("n n n n");
  await press("R");
  // The session has no workspace "keys" yet, so Resume makes one.
  await waitFor(
    () => js<boolean>(`location.pathname.startsWith("/agents/")`),
    "the conversation page of the resumed agent",
    30_000,
  );
  const pane = decodeURIComponent(
    (await js<string>("location.pathname")).split("/")[3] ?? "",
  );
  const res = await fetch(new URL("api/agents", base));
  const agents = ((await res.json()) as AgentsJson).groups.flatMap(
    (g) => g.agents,
  );
  const resumed = agents.find((a) => a.agentId === pane);
  expect([resumed?.workspaceLabel, resumed?.name]).toEqual(["keys", "fake"]);
  expect(resumed?.session?.value).toBe("4c1f0e7a-5b2d-4e8a-9f3c-6d7e8f9a0b1c");
}, 45_000);

test("o opens the working directory of an entry without links, or lists the links and then the working directory in the palette", async () => {
  await press("n n n");
  await press("o");
  // The test dashboard's opener is a stand-in that writes down each path.
  await until(`document.getElementById("echo").textContent === "Opened /tmp"`);
  expect(await Bun.file(join(session.dir, "opened")).text()).toBe("/tmp\n");
  await press("p");
  await press("o");
  expect(await isOpen("palette")).toBe(true);
  expect(
    await js<string[]>(
      `[...document.querySelectorAll("#palette-list li")].map((li) => li.textContent)`,
    ),
  ).toEqual([...LINKS.map((l) => `${l.label}: ${l.url}`), "/tmp"]);
  // TAB lists the active entry's actions with their keys, and goes back.
  const entries = () =>
    js<[string, string | undefined][]>(
      `[...document.querySelectorAll("#palette-list li")].map((li) => [li.querySelector(".label").textContent, li.querySelector("kbd")?.textContent])`,
    );
  const links = await entries();
  await press("TAB");
  expect(await entries()).toEqual([
    ["Open", "RET"],
    ["Open in the browser", "C-RET"],
    ["Copy", "M-w"],
  ]);
  await press("TAB");
  expect(await entries()).toEqual(links);
  // M-w copies the active entry, the first link.
  await press("M-w");
  expect(await isOpen("palette")).toBe(false);
  await untilClipboard(LINKS[0]?.url ?? "");
  // C-SPC marks the active entry and goes to the next, C-x h marks all,
  // and C-g takes the marks off before it closes the palette.
  await press("o");
  const marked = () =>
    js<number[]>(
      `[...document.querySelectorAll("#palette-list li")].flatMap((li, i) => "marked" in li.dataset ? [i] : [])`,
    );
  await press("C-SPC");
  expect(await marked()).toEqual([0]);
  await press("C-x h");
  expect(await marked()).toEqual(links.map((_, i) => i));
  await press("C-g");
  expect(await marked()).toEqual([]);
  expect(await isOpen("palette")).toBe(true);
  // TAB acts on the marked entries, and M-w copies them, one per line.
  await press("M-<");
  await press("C-SPC");
  await press("C-SPC");
  await press("TAB");
  expect(
    await js<string>(`document.getElementById("palette-input").placeholder`),
  ).toBe("Actions on 2 marked entries");
  await press("TAB");
  expect(await marked()).toEqual([0, 1]);
  await press("M-w");
  await untilClipboard(
    LINKS.slice(0, 2)
      .map((l) => l.url)
      .join("\n"),
  );
  // C-RET opens the active entry, the first link, with the test
  // dashboard's stand-in for the browser, and the working directory too.
  await press("o");
  await press("C-RET");
  await until(
    `document.getElementById("echo").textContent === "Opened ${LINKS[0]?.url} in the browser"`,
  );
  await press("o");
  await press("M->");
  await press("C-RET");
  await until(
    `document.getElementById("echo").textContent === "Opened /tmp in the browser"`,
  );
  expect(await Bun.file(join(session.dir, "browsed")).text()).toBe(
    `${LINKS[0]?.url}\n/tmp\n`,
  );
  await press("o");
  await press("C-g");
  expect(await isOpen("palette")).toBe(false);
});

test("keys act at once after C-g or ESC closes the palette, or RET runs an entry", async () => {
  // While the closed palette's field keeps the focus, keys go there, and a
  // late blur can take the focus from the palette when it opens again. Both
  // are races in the browser, so the check runs a few rounds.
  const keys = await allItems();
  const rounds = ["C-g", "ESC", "RET", "C-g", "ESC", "RET", "C-g", "ESC"];
  for (const [i, key] of rounds.entries()) {
    await press("M-x");
    // An entry that leaves the focus alone, unlike a move.
    if (key === "RET") await type("view-reload");
    expect(await isOpen("palette")).toBe(true);
    await press(key);
    await press("n");
    expect(await selected(), `${key} in round ${i + 1}`).toEqual([keys[i]]);
  }
});

test("RET opens the entry's conversation, read-only, and q there goes back to it", async () => {
  // The entry names the model and effort that the agent closed with.
  expect(
    await js<string[]>(
      `[...document.querySelectorAll('#rows tr[data-key="local:resumable"] .pane .detail')].map((d) => d.textContent)`,
    ),
  ).toContain("anthropic/claude-opus-5-5 high");
  await press("n n");
  const entry = await selected();
  await press("RET");
  await until(`location.pathname === "/closed/local/resumable"`);
  // The conversation page, once it shows the transcript's entries.
  await until(`!!document.querySelector("#entries > [data-key]")`);
  // The mode line says that the agent closed, and offers no status menu.
  // It shows the model it closed with, without the switch.
  expect(await js<string>(`document.getElementById("back").ariaLabel`)).toBe(
    "Recently closed",
  );
  expect(await text("#status .word")).toBe("Closed");
  expect(await js<boolean>(`document.getElementById("status").disabled`)).toBe(
    true,
  );
  expect(
    await js<[boolean, boolean, string]>(
      `(() => { const m = document.getElementById("model"); return [m.hidden, m.disabled, m.querySelector(".clip").title]; })()`,
    ),
  ).toEqual([false, true, "anthropic/claude-opus-5-5 high"]);
  expect(
    await js<[boolean, string, string]>(
      `(() => { const c = document.getElementById("context"); return [c.hidden, c.textContent, c.title]; })()`,
    ),
  ).toEqual([
    false,
    "context12%120k of 1000k",
    "Context: 120k of 1000k. 120,000 of 1,000,000 tokens in the model's context window, after its newest call",
  ]);
  expect(
    await js<[boolean, string, string]>(
      `(() => { const c = document.getElementById("cost"); return [c.hidden, c.textContent, c.title]; })()`,
    ),
  ).toEqual([
    false,
    "cost$0.042",
    "Session cost: $0.042\nTokens: 12.0k in, 8,000 cache read, 500 out",
  ]);
  // No panel: RET has nowhere to go.
  await press("RET");
  expect(await js<boolean>("document.activeElement === document.body")).toBe(
    true,
  );
  await press("q");
  await until(`location.pathname === "/closed"`);
  await until(`!!document.querySelector("#rows tr.selected")`);
  expect(await selected()).toEqual(entry);
});

test("M-RET opens the archived conversation in the next window and focuses it, while C-o keeps this window active", async () => {
  await press("n n");
  expect(await selected()).toEqual(["local:resumable"]);
  // C-o opens in the other window (splitting side by side) and keeps window 1 active.
  await press("C-o");
  await until(`document.querySelectorAll(".windows > .window").length === 2`);
  await until(
    `!!document.querySelector('.window[data-window="2"] #entries > [data-key]')`,
  );
  expect(
    await js<string | undefined>(
      `document.querySelector(".windows > .window.active")?.dataset.window`,
    ),
  ).toBe("1");
  expect(await js<string>("location.pathname")).toBe("/closed");
  // Close window 2, then M-RET splits side by side, opens the conversation, and focuses window 2.
  await press("C-x 1");
  await until(`document.querySelectorAll(".windows > .window").length === 1`);
  await press("M-RET");
  await until(`document.querySelectorAll(".windows > .window").length === 2`);
  await until(`location.pathname === "/closed/local/resumable"`);
  await until(
    `!!document.querySelector('.window[data-window="2"] #entries > [data-key]')`,
  );
  expect(
    await js<string | undefined>(
      `document.querySelector(".windows > .window.active")?.dataset.window`,
    ),
  ).toBe("2");
  // Back in window 1, M-RET reuses the existing next window and focuses it.
  await press("C-x o");
  await until(`location.pathname === "/closed"`);
  await press("M-RET");
  await until(`location.pathname === "/closed/local/resumable"`);
  expect(
    await js<number>(`document.querySelectorAll(".windows > .window").length`),
  ).toBe(2);
  expect(
    await js<string | undefined>(
      `document.querySelector(".windows > .window.active")?.dataset.window`,
    ),
  ).toBe("2");
});

test("rename-tab names the browser tab on each page of the tab, and an empty name brings the page's own title back", async () => {
  const title = () => js<string>("document.title");
  await press("M-x");
  await type("tab-rename");
  await press("RET");
  await type("Reviews");
  await press("RET");
  expect(await title()).toBe("Reviews");
  // The old page's rows do not count: the new page shows its own title until its script runs.
  await js("window.old = true; location.reload()");
  await until(`!window.old && !!document.querySelector("#rows tr[data-key]")`);
  expect(await title()).toBe("Reviews");
  // The conversation page sets its own title after it loads.
  await press("n n");
  await press("RET");
  await until(`!!document.querySelector("#entries > [data-key]")`);
  expect(await title()).toBe("Reviews");
  await press("M-x");
  await type("tab-rename");
  await press("RET");
  // The field starts with the old name selected; Backspace clears it.
  await press("Backspace");
  await press("RET");
  expect(await title()).not.toBe("Reviews");
  await press("q");
  await until(`location.pathname === "/closed"`);
  await until(`document.title === "Recently closed agents"`);
});

test("t r lists the agents of routines' runs too, and again leaves them out", async () => {
  const run = `#rows tr[data-key="local:hn-r1"]`;
  const pressed = () =>
    js<string>(`document.getElementById("runs").ariaPressed`);
  expect(await js<boolean>(`!!document.querySelector('${run}')`)).toBe(false);
  expect(await pressed()).toBe("false");
  await press("t r");
  await until(`location.search.includes("runs=1")`);
  await until(`document.querySelector('${run}')`);
  expect(await pressed()).toBe("true");
  await press("t r");
  await until(`!location.search.includes("runs=")`);
  await until(`!document.querySelector('${run}')`);
});

test("q goes back to the overview", async () => {
  await press("q");
  await until(`location.pathname === "/"`);
});

test("g loads the list again", async () => {
  // A Forget in another tab. The page does not update live.
  const res = await fetch(new URL("api/closed/local/older-0/forget", base), {
    method: "POST",
    headers: {
      Origin: new URL(base).origin,
      "Content-Type": "application/json",
    },
    body: "{}",
  });
  expect(res.status).toBe(200);
  expect(await rows()).toContain("local:older-0");
  await press("g");
  await until(`!document.querySelector('#rows tr[data-key="local:older-0"]')`);
});

// ---------------------------------------------------------------------------
// The frame (src/page/frame.ts): /closed is its buffer, and a link to it
// mounts the buffer again in the same document.

/** Clicks a link to `href` that a buffer could hold, as a plain click does. */
const clickLink = (href: string) =>
  js(`(() => {
    const link = document.createElement("a");
    link.href = ${JSON.stringify(href)};
    document.querySelector(".buffer main").append(link);
    link.click();
  })()`);

/** Counts the page's requests of GET /api/closed in window.loads. */
const COUNT_LOADS = `(() => {
  window.loads = 0;
  const fetch = window.fetch;
  window.fetch = (url, init) => {
    if (String(url).startsWith("/api/closed?")) window.loads++;
    return fetch(url, init);
  };
})()`;

test("a link to the closed page with a filter mounts it again in the same document, without a history entry", async () => {
  await js(`window.sameDocument = true; ${COUNT_LOADS}`);
  // The palette's table has a "Next entry" too.
  const nextInHelp = async () => {
    await press("?");
    const count = await js<number>(
      `[...document.querySelectorAll("#help dd")].filter((dd) => dd.textContent === "Select next entry").length`,
    );
    await press("ESC");
    return count;
  };
  const inHelp = await nextInHelp();
  await press("n n");
  expect(await selected()).toEqual(["local:resumable"]);
  const length = await js<number>("history.length");

  await clickLink("/closed?search=fixture");
  await until(`location.search === "?search=fixture"`);
  await until(
    `document.querySelectorAll("#rows tr.agent[data-key]").length === 1`,
  );
  expect(await js<boolean>("window.sameDocument")).toBe(true);
  // The filter is an argument of the same buffer, so Back does not step
  // back to the page without it (BRIEF.org, "Frame and buffers").
  expect(await js<number>("history.length")).toBe(length);
  expect(await js<string>(`document.getElementById("q").value`)).toBe(
    "fixture",
  );
  expect(await js<number>(`document.querySelectorAll(".buffer").length`)).toBe(
    1,
  );
  expect(await js<string>("document.title")).toBe("Recently closed agents");
  // The new buffer keeps the place of the old one, which shows the same path.
  expect(await selected()).toEqual(["local:resumable"]);

  await clickLink("/closed");
  await until(`location.search === ""`);
  await until(
    `document.querySelectorAll("#rows tr.agent[data-key]").length > 1`,
  );
  expect(await js<string>(`document.getElementById("q").value`)).toBe("");
  // Each key, listener, and selection runs once, as before the remounts.
  await press("n");
  expect(await selected()).toEqual(["local:plain"]);
  const loads = await js<number>("window.loads");
  await press("g");
  await until(`window.loads === ${loads + 1}`);
  expect(await nextInHelp()).toBe(inHelp);
  // The scroll keys go to the new root.
  await press("SPC");
  await until(`${SCROLLER}.scrollTop > 0`);

  await clickLink("/closed?search=fixture");
  await until(`location.search === "?search=fixture"`);
  await until(
    `document.querySelectorAll("#rows tr.agent[data-key]").length === 1`,
  );
  // A filter that changes puts the address in place of the entry, and
  // fetches once.
  const before = await js<number>("window.loads");
  await press("/");
  await type("x");
  await until(`location.search === "?search=x"`);
  await until(`window.loads === ${before + 1}`);
  expect(await js<number>("history.length")).toBe(length);
  expect(await js<boolean>("window.sameDocument")).toBe(true);
});

test("a link with a modifier key, or to an address that is no buffer, loads its own document", async () => {
  await js("window.sameDocument = true");
  await js(`(() => {
    const link = document.createElement("a");
    link.href = "/closed?search=fixture";
    document.querySelector(".buffer main").append(link);
    link.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, ctrlKey: true }));
  })()`);
  // Chrome opens a C-click in a new tab, and this tab stays.
  expect(await js<string>("location.search")).toBe("");
  // The server's 404 page.
  await clickLink("/not-a-page");
  await until(`location.pathname === "/not-a-page"`);
  await until("!window.sameDocument");
});

test("rename-tab's name wins over the title of a buffer that mounts", async () => {
  await press("M-x");
  await type("tab-rename");
  await press("RET");
  await type("Reviews");
  await press("RET");
  await clickLink("/closed?machine=local");
  await until(`location.search === "?machine=local"`);
  expect(await js<string>("document.title")).toBe("Reviews");
});

test("ama live eval page/<id> reaches the mounted buffer's live object", async () => {
  await clickLink("/closed?search=fixture");
  await until(
    `document.querySelectorAll("#rows tr.agent[data-key]").length === 1`,
  );
  const open = () =>
    dashboard?.pages.list().open.filter((p) => p.page === "frame") ?? [];
  await waitFor(() => open().length === 1, "the frame's stream");
  const answer = await dashboard?.pages.evaluate(
    open()[0]?.id ?? "",
    "export default (live) => [live.filters.search, live.entries.map((e) => e.id)];\n",
  );
  expect(answer).toEqual({
    ok: true,
    result: ["fixture", ["local:resumable"]],
  });
});

// Runs last, after the tests that need "plain".
test("k then y forgets the entry, and k then another key keeps it", async () => {
  await press("n n n");
  expect(await selected()).toEqual(["local:plain"]);
  const keys = await rows();
  const next = keys[keys.indexOf("local:plain") + 1];
  await press("k");
  expect(await text("#echo")).toContain("y Forget closed agent");
  await press("n");
  expect(await text("#echo")).toBe("k n is undefined");
  expect(await selected()).toEqual(["local:plain"]);
  await press("k y");
  await until(`!document.querySelector('#rows tr[data-key="local:plain"]')`);
  // The next entry takes the selection, and no Forget button the focus, so
  // RET would open its conversation.
  expect(await selected()).toEqual([next]);
  expect(await js<boolean>("document.activeElement === document.body")).toBe(
    true,
  );
  expect((await closedJson()).entries.map((e) => e.id)).not.toContain(
    "local:plain",
  );
});

// Runs last: it closes the agent "fake", which R above resumed, and resumes it again.
test("R on a closed agent's conversation resumes the agent and opens its live conversation", async () => {
  await session.ama(["agent", "close", "fake"]);
  let id = "";
  let path = "";
  await waitFor(async () => {
    const found = (await closedJson()).entries.find((e) => e.name === "fake");
    id = found?.id ?? "";
    path = found ? `/closed/${found.machine}/${found.agentId}` : "";
    return path !== "";
  }, "the closed entry of the agent");
  await load(new URL(path, base).href);
  await until(`document.getElementById("back")?.href.endsWith("/closed")`);
  await press("R");
  await waitFor(
    () => js<boolean>(`location.pathname === "/agents/local/fake"`),
    "the conversation page of the resumed agent",
    30_000,
  );
  expect((await closedJson()).entries.map((e) => e.id)).not.toContain(id);
}, 45_000);

test("day grouping folds and navigates day headers, and week grouping groups and folds by week", async () => {
  const foldedGroups = () =>
    js<string[]>(
      `[...document.querySelectorAll("#rows tr.group.folded")].map((tr) => tr.dataset.group)`,
    );
  const groupKeys = () =>
    js<string[]>(
      `[...document.querySelectorAll("#rows tr.group[data-header]")].map((tr) => tr.dataset.group)`,
    );

  // Day view has collapsible headers for Today, 2 days ago, and 10 days ago.
  const days = await groupKeys();
  expect(days.length).toBeGreaterThanOrEqual(3);
  expect(days.every((k) => k.startsWith("day:"))).toBe(true);
  expect(await js<boolean>(`document.getElementById("fold-all").hidden`)).toBe(
    false,
  );

  // TAB folds the selected day group, <right> unfolds it, <left> from an entry jumps to its header.
  await press("n");
  expect(await selected()).toEqual([`group ${days[0]}`]);
  await press("TAB");
  expect(await foldedGroups()).toEqual([days[0] ?? ""]);
  expect(
    await js<boolean>(
      `!document.querySelector('#rows tr[data-key="local:resumable"]')`,
    ),
  ).toBe(true);
  await press("<right>");
  expect(await foldedGroups()).toEqual([]);
  await press("n");
  expect(await selected()).toEqual(["local:resumable"]);
  await press("<left>");
  expect(await selected()).toEqual([`group ${days[0]}`]);
  await press("M-n");
  expect(await selected()).toEqual([`group ${days[1]}`]);

  // S-TAB folds all day groups, then unfolds all.
  await press("S-TAB");
  expect(await foldedGroups()).toEqual(days);
  expect(await text("#fold-all-label")).toBe("Expand all");
  await press("S-TAB");
  expect(await foldedGroups()).toEqual([]);
  expect(await text("#fold-all-label")).toBe("Collapse all");

  // Switch to week grouping via the group chip menu.
  await js(`document.getElementById("group").click()`);
  await until(`document.querySelector(".menu:popover-open")`);
  await press("C-n");
  await press("RET");
  await until(`location.search.includes("group=week")`);
  expect(await text("#group")).toBe("group:week ▾");
  // Workspace column stays visible in week view.
  expect(
    await js<boolean>(
      `document.querySelector('th[data-col="workspace"]').hidden`,
    ),
  ).toBe(false);
  const weeks = await groupKeys();
  expect(weeks.length).toBeGreaterThanOrEqual(2);
  expect(weeks.every((k) => k.startsWith("week:"))).toBe(true);
  expect(
    await js<string>(
      `document.querySelector('#rows tr.group .title').textContent`,
    ),
  ).toBe("This week");

  // Fold the first week, unfold it, and switch back to day via t g.
  await press("M-<");
  expect(await selected()).toEqual([`group ${weeks[0]}`]);
  await press("TAB");
  expect(await foldedGroups()).toEqual([weeks[0] ?? ""]);
  await press("TAB");
  expect(await foldedGroups()).toEqual([]);

  await press("t g");
  await until(`document.getElementById("palette").open`);
  await press("C-p");
  await press("RET");
  await until(`!location.search.includes("group=")`);
  expect(await text("#group")).toBe("group:day ▾");
});

test("group by workspace switches via chip menu and t g, hides the Workspace column, and folds and navigates headers", async () => {
  expect(await text("#group")).toBe("group:day ▾");
  expect(
    await js<boolean>(
      `document.querySelector('th[data-col="workspace"]').hidden`,
    ),
  ).toBe(false);
  // Switch to workspace grouping via the group chip menu.
  await js(`document.getElementById("group").click()`);
  await until(`document.querySelector(".menu:popover-open")`);
  await press("C-n");
  await press("C-n");
  await press("RET");
  await until(`location.search.includes("group=workspace")`);
  expect(await text("#group")).toBe("group:workspace ▾");
  expect(
    await js<boolean>(
      `document.querySelector('th[data-col="workspace"]').hidden`,
    ),
  ).toBe(true);
  expect(await keysOf("#rows tr.group[data-header]")).toEqual([
    "group local/keys",
    "group local/team",
  ]);
  // M-n and M-p move between workspace headers; TAB folds and unfolds.
  await press("n");
  expect(await selected()).toEqual(["group local/keys"]);
  await press("M-n");
  expect(await selected()).toEqual(["group local/team"]);
  expect(
    await js<boolean>(
      `!!document.querySelector('#rows tr[data-key="local:ws-one"]')`,
    ),
  ).toBe(true);
  await press("TAB");
  expect(
    await js<boolean>(
      `!document.querySelector('#rows tr[data-key="local:ws-one"]')`,
    ),
  ).toBe(true);
  await press("<right>");
  expect(
    await js<boolean>(
      `!!document.querySelector('#rows tr[data-key="local:ws-one"]')`,
    ),
  ).toBe(true);
  await press("n");
  expect(await selected()).toEqual(["local:ws-one"]);
  await press("u");
  expect(await selected()).toEqual(["group local/team"]);
  // t g switches back to day grouping.
  await press("t g");
  await until(`document.getElementById("palette").open`);
  await press("C-p");
  await press("C-p");
  await press("RET");
  await until(`!location.search.includes("group=")`);
  expect(await text("#group")).toBe("group:day ▾");
  expect(
    await js<boolean>(
      `document.querySelector('th[data-col="workspace"]').hidden`,
    ),
  ).toBe(false);
});

test("Collapse all button folds and unfolds workspace groups, and collapse state persists across forward and back navigation", async () => {
  const foldedGroups = () =>
    js<string[]>(
      `[...document.querySelectorAll("#rows tr.group.folded")].map((tr) => tr.dataset.group)`,
    );
  const foldButtonHidden = () =>
    js<boolean>(`document.getElementById("fold-all").hidden`);
  const foldButtonLabel = () => text("#fold-all-label");

  // Visible in day grouping too.
  expect(await foldButtonHidden()).toBe(false);

  // Switch to workspace grouping.
  await js(`document.getElementById("group").click()`);
  await until(`document.querySelector(".menu:popover-open")`);
  await press("C-n");
  await press("C-n");
  await press("RET");
  await until(`location.search.includes("group=workspace")`);

  expect(await foldButtonHidden()).toBe(false);
  expect(await foldButtonLabel()).toBe("Collapse all");
  expect(await foldedGroups()).toEqual([]);

  // Click Collapse all: every workspace folds and label switches to Expand all.
  await js(`document.getElementById("fold-all").click()`);
  expect(await foldedGroups()).toEqual(["local/keys", "local/team"]);
  expect(
    await js<number>(`document.querySelectorAll("#rows tr.agent").length`),
  ).toBe(0);
  expect(await foldButtonLabel()).toBe("Expand all");

  // Unfold only local/keys, leave local/team folded, and open an agent conversation.
  await press("n");
  expect(await selected()).toEqual(["group local/keys"]);
  await press("TAB");
  expect(await foldedGroups()).toEqual(["local/team"]);
  expect(await foldButtonLabel()).toBe("Collapse all");

  await press("n");
  expect(await selected()).toEqual(["local:resumable"]);
  await press("RET");
  await until(`location.pathname === "/closed/local/resumable"`);

  // Browser Back restores /closed?group=workspace with local/team still folded.
  await js("history.back()");
  await until(`location.pathname === "/closed"`);
  await until(`document.querySelectorAll("#rows tr.group").length === 2`);
  expect(await foldedGroups()).toEqual(["local/team"]);

  // Browser Forward and Back again still preserve the collapsed state.
  await js("history.forward()");
  await until(`location.pathname === "/closed/local/resumable"`);
  await js("history.back()");
  await until(`location.pathname === "/closed"`);
  await until(`document.querySelectorAll("#rows tr.group").length === 2`);
  expect(await foldedGroups()).toEqual(["local/team"]);

  // Pressing q on the closed agent page also returns to workspace view with folds kept.
  await js("history.forward()");
  await until(`location.pathname === "/closed/local/resumable"`);
  await press("q");
  await until(`location.pathname === "/closed"`);
  await until(`document.querySelectorAll("#rows tr.group").length === 2`);
  expect(await foldedGroups()).toEqual(["local/team"]);

  // Collapse all, then Expand all restores everything.
  await js(`document.getElementById("fold-all").click()`);
  expect(await foldedGroups()).toEqual(["local/keys", "local/team"]);
  expect(await foldButtonLabel()).toBe("Expand all");
  await js(`document.getElementById("fold-all").click()`);
  expect(await foldedGroups()).toEqual([]);
  expect(await foldButtonLabel()).toBe("Collapse all");

  // Reset grouping to day for subsequent tests.
  await press("t g");
  await until(`document.getElementById("palette").open`);
  await press("C-p");
  await press("C-p");
  await press("RET");
  await until(`!location.search.includes("group=")`);
});

test("R on a workspace header resurrects all of its agents and opens the overview with that workspace selected and open", async () => {
  await load(new URL("closed?group=workspace", base).href);
  await until(`document.querySelectorAll("#rows tr.group").length === 2`);
  // The window has no overview yet, so the overview starts from the saved
  // view: with local team collapsed, so we verify resurrection unfolds it.
  await js(`(() => {
    const saved = JSON.parse(localStorage.getItem("herdr-dashboard-view") ?? "{}");
    saved.collapsed = ["workspace local team"];
    localStorage.setItem("herdr-dashboard-view", JSON.stringify(saved));
  })()`);
  await press("n");
  await press("M-n");
  expect(await selected()).toEqual(["group local/team"]);
  await press("R");
  await waitFor(
    () =>
      js<boolean>(
        `location.pathname === "/" && document.querySelector('#rows tr.group.selected')?.dataset.key === "group workspace local team"`,
      ),
    "overview with team workspace selected",
    30_000,
  );
  // The workspace is open (not folded) and both resurrected agents are visible under it.
  expect(
    await js<boolean>(
      `!document.querySelector('#rows tr.group[data-key="group workspace local team"]').classList.contains("folded")`,
    ),
  ).toBe(true);
  await waitFor(
    () =>
      js<boolean>(
        `!!document.querySelector('#rows tr[data-key="agent local/ws-one"]') && !!document.querySelector('#rows tr[data-key="agent local/ws-two"]')`,
      ),
    "both resurrected agents shown under the open workspace",
    10_000,
  );
  const res = await fetch(new URL("api/agents", base));
  const agents = ((await res.json()) as AgentsJson).groups.flatMap(
    (g) => g.agents,
  );
  const team = agents
    .filter((a) => a.workspaceLabel === "team")
    .map((a) => a.agentId)
    .sort();
  expect(team).toEqual(["ws-one", "ws-two"]);
}, 45_000);

test("global pin and note shortcuts work on /closed, also from the search field", async () => {
  // C-c n l lists all notes here, as outside a conversation.
  await waitFor(async () => {
    await press("C-c n l");
    return isOpen("palette");
  }, "note list palette via C-c n l");
  expect(
    await js<string>(`document.getElementById("palette-input").placeholder`),
  ).toBe("All notes");
  await press("C-g");
  expect(await isOpen("palette")).toBe(false);

  // In the search field (#q), C-x r l, C-c n L, and C-c n a all work.
  await press("/");
  expect(await focused()).toBe("q");
  await press("C-x r l");
  await until(
    `document.getElementById("echo").textContent.includes("No pins.")`,
  );
  await press("C-c n L");
  await until(`document.getElementById("palette").open`);
  expect(
    await js<string>(`document.getElementById("palette-input").placeholder`),
  ).toBe("All notes");
  await press("C-g");
  await press("/");
  expect(await focused()).toBe("q");
  await press("C-c n a");
  await until(`location.pathname === "/notes"`);
});
