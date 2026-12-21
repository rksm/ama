// Keyboard check of the stats page in headless Chrome. `just keys` runs it
// with the other key checks.
//
// The turns come from two closed agents, whose records the check writes into
// its session of fake agents (test/fake-session.ts) and whose entries it
// writes into the dashboard's closed.json: a Pi agent and a Claude agent,
// each with a test fixture as its transcript. The Claude agent's transcript
// is a copy with a subagent's transcript in the folder next to it, as Claude
// Code keeps it. The server reads them as it reads any transcript. The
// fixtures' turns are old, so the page shows all time.

import {
  afterAll,
  beforeAll,
  beforeEach,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { cpSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentRecord } from "../src/runner/record.ts";
import type { ClosedEntry } from "../src/server/closed.ts";
import { record } from "../src/server/fixtures/record.ts";
import { fixtureRoutinesBackend } from "../src/server/fixtures/routines.ts";
import { agentOf } from "../src/server/records.ts";
import {
  DEFAULT_FILTER,
  fmt,
  type PricesJson,
  readTurns,
  type StatsJson,
} from "../src/view/stats.ts";
import {
  ROUTINE_MEASURES,
  type RoutinesStatsJson,
  readRoutineRows,
  routineLines,
  selectRoutineRows,
} from "../src/view/stats-routines.ts";
import {
  cdp,
  js,
  keysOf,
  load,
  press,
  SCROLLER,
  selected,
  startChrome,
  startTestDashboard,
  stopChrome,
  text,
  until,
} from "./browser.ts";
import { CHECK_MS, fakeSession } from "./fake-session.ts";

const session = fakeSession("keys");

setDefaultTimeout(CHECK_MS);

const FIXTURES = join(import.meta.dir, "..", "src", "conversation", "fixtures");
const RECORDS: AgentRecord[] = [];

/** A closed agent of a harness, with a fixture as its transcript: its record, and its entry as closed.json holds it. */
function entry(
  id: string,
  harness: "pi" | "claude",
  transcript: string,
): ClosedEntry {
  const closedAt = Date.now() - 60_000;
  const closed = record({
    id,
    session: session.name,
    name: id,
    cwd: `/tmp/${id}`,
    workspace: { id: "keys", name: "keys", folder: "/tmp" },
    activity: "closed",
    harness,
    profile: { name: harness, command: harness, args: [], env: {} },
    conversation: {
      source: `ama:${harness}`,
      agent: harness,
      kind: "path",
      value: transcript,
      configDir: "",
    },
    closed: {
      at: closedAt,
      by: "request",
      reason: "closed on request",
      turn: false,
      call: null,
    },
  });
  RECORDS.push(closed);
  return {
    closedAt,
    target: "local",
    machine: "local",
    record: agentOf(closed),
    workspaceLabel: "keys",
    labels: [],
    summary: null,
    manualStatus: null,
    lastActivity: null,
    outdated: false,
  };
}

/** The Claude agent's transcript, and the folder of its subagents. */
const CLAUDE = join(session.dir, "claude", "conversation.jsonl");
const SUBAGENT = "a1b2c3d4e5f60718";

const ENTRIES = [
  entry("with-pi", "pi", join(FIXTURES, "pi", "session.jsonl")),
  entry("with-claude", "claude", CLAUDE),
];

let dashboard: Awaited<ReturnType<typeof startTestDashboard>> | undefined;
let base = "";
/** The turns as the server has them once its read ended. */
let turns: ReturnType<typeof readTurns> = [];
/** The turns that a prompt of Robert's started: all but the subagent's. */
let mine: typeof turns = [];

/** A data attribute of each element that a selector matches. */
const dataOf = (selector: string, name: string) =>
  js<(string | undefined)[]>(
    `[...document.querySelectorAll(${JSON.stringify(selector)})].map((el) => el.dataset[${JSON.stringify(name)}])`,
  );
const stats = () => keysOf("#rows .stat[data-key]");
const details = () => dataOf("#rows .detail[data-detail]", "detail");
const agents = () => keysOf("#agents .agent-row[data-key]");
const address = () => js<string>("location.pathname + location.search");

beforeAll(async () => {
  await session.start();
  mkdirSync(join(session.dir, "state"));
  const subagents = join(session.dir, "claude", "conversation", "subagents");
  mkdirSync(subagents, { recursive: true });
  cpSync(join(FIXTURES, "claude", "conversation.jsonl"), CLAUDE);
  cpSync(
    join(FIXTURES, "claude", "subagent.jsonl"),
    join(subagents, `agent-${SUBAGENT}.jsonl`),
  );
  writeFileSync(
    join(subagents, `agent-${SUBAGENT}.meta.json`),
    JSON.stringify({ agentType: "Explore" }),
  );
  for (const closed of RECORDS) await session.closedRecord(closed);
  await Bun.write(
    join(session.dir, "state", "closed.json"),
    JSON.stringify(ENTRIES),
  );
  await Bun.write(
    join(session.dir, "config.yaml"),
    `stats:
  prices:
    gpt-test: {input: 1, cache-read: 0.1, cache-write: 1, output: 5}
`,
  );
  const call = {
    at: Date.now() - 10000,
    model: "gpt-test",
    machine: "local",
    effort: "low",
    fast: true,
    failed: false,
    tokens: { input: 400, cacheRead: 600, cacheWrite: 40, output: 100 },
  };
  await Bun.write(
    join(session.dir, "state", "summary-usage.jsonl"),
    [
      { ...call, use: "workers", trigger: "periodic" },
      { ...call, use: "workspace", trigger: "auto" },
      {
        ...call,
        use: "closed",
        trigger: "manual",
        machine: "other",
        tokens: null,
        failed: true,
      },
    ]
      .map((c) => JSON.stringify(c))
      .join("\n"),
  );
  dashboard = await startTestDashboard(session, 0, [], {
    routines: fixtureRoutinesBackend(),
  });
  base = dashboard.url.href;
  // The first request starts the read, and the answers after it hold the turns.
  let json: StatsJson | undefined;
  for (
    let i = 0;
    i < 100 && (!json || json.scan.running || !json.turns.length);
    i++
  ) {
    json = await (
      await fetch(new URL(`api/stats${i ? "" : "?refresh"}`, base))
    ).json();
    await Bun.sleep(100);
  }
  if (!json) throw new Error("no stats");
  turns = readTurns(json);
  mine = turns.filter((t) => t.sub === 0);
  await startChrome(join(session.dir, "chrome"), dashboard.url.origin);
}, 60_000);

// Each test starts on a fresh page with all turns, once the server's read ended.
beforeEach(async () => {
  await load(new URL("stats?days=0", base).href);
  await until(
    `document.querySelectorAll("#rows .stat").length > 0 && document.getElementById("scan").textContent.includes("turns")`,
  );
});

afterAll(async () => {
  await stopChrome();
  await dashboard?.stop();
  await session.stop();
}, 30_000);

test("the server reads the turns of both harnesses from their transcripts", () => {
  expect(new Set(turns.map((t) => t.harness))).toEqual(
    new Set(["pi", "claude"]),
  );
  expect(turns.every((t) => t.took >= 0 && t.chars > 0)).toBe(true);
  // Both fixtures hold model calls with their tokens.
  expect(turns.some((t) => t.harness === "pi" && t.output > 0)).toBe(true);
  expect(turns.some((t) => t.harness === "claude" && t.output > 0)).toBe(true);
});

test("the ledger counts the turns, alive agents, and the first stat's chart shows", async () => {
  expect(await text('#rows .fact[data-fact="aliveNow"] .value')).toBe("0");
  expect(await text('#rows .fact[data-fact="peakConcurrent"] .value')).toBe(
    "2",
  );
  expect(await text('#rows .stat[data-key="agentAge"] .value')).not.toBe("–");
  expect(await text('#rows .fact[data-fact="openAge"] .value')).toBe("–");
  expect(await text('#rows .fact[data-fact="longestLived"] .value')).not.toBe(
    "–",
  );
  expect(await text('#rows .fact[data-fact="longestLived"] .note')).toContain(
    "closed",
  );
  expect(await text('#rows .stat[data-key="prompts"] .value')).toBe(
    String(mine.length),
  );
  expect(await text('#rows .stat[data-key="agents"] .value')).toBe("2");
  expect(await text("#lede")).toContain("0 agents alive now");
  expect(await text("#lede")).toContain(
    `${mine.length} prompts to 2 agents, all time`,
  );
  expect(await details()).toEqual(["alive"]);
  expect(
    await js<number>(
      `document.querySelectorAll("#rows .detail svg.chart").length`,
    ),
  ).toBe(1);
  // Alive's chart draws both Alive and Actively working lines.
  expect(
    await js<number>(
      `document.querySelectorAll('#rows .detail[data-detail="alive"] svg.chart path.line').length`,
    ),
  ).toBe(2);
  // The week holds every prompt once.
  expect(
    await js<number>(
      `[...document.querySelectorAll("#week i")].reduce((sum, cell) => sum + Number(cell.dataset.n), 0)`,
    ),
  ).toBe(mine.length);
});

test("dashboard summary costs split by work, trigger and model without adding agent turns", async () => {
  const stat = '#rows .stat[data-key="summaries"]';
  const detail = '#rows [data-detail="summaries"]';
  expect(await text(`${stat} .value`)).toContain("≥$0.00200");
  expect(await text("#summary-jump")).toContain("3 calls · ≥$0.00200");
  await js(`document.querySelector('#summary-jump').click()`);
  expect(await selected()).toEqual(["summaries"]);
  expect(await js<number>(`${SCROLLER}.scrollTop`)).toBeGreaterThan(0);
  const cells = () =>
    js<string[][]>(
      `[...document.querySelectorAll('.summary-costs tr')].map(r=>[...r.cells].map(c=>c.textContent))`,
    );
  const rows = await cells();
  expect(rows).toContainEqual([
    "Agent + progress + worker reports",
    "1",
    "400",
    "600",
    "40",
    "100",
    "1,140",
    "$0.00100",
    "$0.00100",
  ]);
  expect(rows).toContainEqual([
    "Total",
    "3",
    "≥800",
    "≥1,200",
    "≥80",
    "≥200",
    "≥2,280",
    "≥$0.00200",
    "$0.00100",
  ]);
  expect(rows.map((r) => r[0])).toContain("15-minute refresh");
  expect(rows.map((r) => r[0])).toContain("Manual refresh");
  expect(rows.map((r) => r[0])).toContain("gpt-test · low · fast");
  expect(await text(detail)).toContain("1 without token counts");
  await press("TAB");
  expect(await details()).not.toContain("summaries");
  await press("RET");
  expect(await details()).toContain("summaries");
  await load(
    new URL("stats?days=1&model=gpt-test&machine=local&open=summaries", base)
      .href,
  );
  await until(`!!document.querySelector('${detail} svg.chart')`);
  expect(await text(`${stat} .value`)).toContain("2 calls");
  expect(await text('#rows .stat[data-key="prompts"] .value')).toBe("0");
  expect(await text(detail)).not.toContain("Closed agent");
});

test("n and p move over the stats, TAB folds one, and S-TAB all", async () => {
  await press("n");
  expect(await selected()).toEqual(["alive"]);
  await press("TAB");
  expect(await details()).toEqual([]);
  await press("n");
  expect(await selected()).toEqual(["working"]);
  await press("RET");
  expect(await details()).toEqual(["working"]);
  await press("p");
  expect(await selected()).toEqual(["alive"]);
  await press("S-TAB");
  expect(await details()).toEqual(await stats());
  await press("S-TAB");
  expect(await details()).toEqual([]);
});

test("a click on a bar filters by it, and the chip's × takes the filter off", async () => {
  await js(
    `document.querySelector('#rows [data-dimension="harness"] [data-pick="pi"]').click()`,
  );
  const pi = mine.filter((t) => t.harness === "pi").length;
  await until(
    `document.querySelector('#rows .stat[data-key="prompts"] .value').textContent === ${JSON.stringify(String(pi))}`,
  );
  expect(await address()).toBe("/stats?days=0&harness=pi");
  expect(await text('#chips [data-chip="harness"]')).toContain("Pi");
  // The harness's own chart still shows both, so the filter can widen again.
  expect(
    await dataOf('#rows [data-dimension="harness"] .bar-row', "pick"),
  ).toEqual(expect.arrayContaining(["pi", "claude"]));
  expect(await agents()).toEqual(["agent:local:with-pi"]);
  await js(`document.querySelector('#chips [data-remove="harness"]').click()`);
  await until(
    `document.querySelector('#rows .stat[data-key="prompts"] .value').textContent === ${JSON.stringify(String(mine.length))}`,
  );
  expect(await address()).toBe("/stats?days=0");
});

test("F clears active dimension filters and brushed span while keeping range and sub-agents", async () => {
  await load(
    new URL("stats?days=0&from=1000000&to=2000000&harness=pi&subs=0", base)
      .href,
  );
  await until(
    `!!document.querySelector('#chips [data-chip="harness"]') && !!document.querySelector('#chips [data-remove="range"]')`,
  );
  await press("F");
  await until(
    `!document.querySelector('#chips [data-chip="harness"]') && !document.querySelector('#chips [data-remove="range"]')`,
  );
  expect(await address()).toBe("/stats?days=0&subs=0");
  expect(await text('#rows .stat[data-key="prompts"] .value')).toBe(
    String(mine.length),
  );
});

test("t r picks the range, and the address keeps it", async () => {
  await press("t r");
  await until(`!!document.querySelector(".menu:popover-open")`);
  await js(
    `[...document.querySelectorAll(".menu:popover-open .menu-item")].find((item) => item.textContent.includes("last 7 days")).click()`,
  );
  await until(
    `document.getElementById("chips").textContent.includes("last 7 days")`,
  );
  expect(await address()).toBe("/stats?days=7");
  // The fixtures' turns are older than a week.
  expect(await text('#rows .stat[data-key="prompts"] .value')).toBe("0");
  await load(new URL("stats", base).href);
  await until(
    `document.getElementById("chips").textContent.includes("last 30 days")`,
  );
});

test("the agents of the span show by the share that the slider sets, up to all", async () => {
  // 10% of two agents is the one that worked the longest.
  expect(await agents()).toHaveLength(1);
  await js(
    `(() => { const box = document.getElementById("share"); box.value = "100"; box.dispatchEvent(new Event("input", { bubbles: true })); })()`,
  );
  await until(`document.querySelectorAll("#agents .agent-row").length === 2`);
  expect(await text("#share-value")).toBe("100%");
  expect(await address()).toBe("/stats?days=0&agents=100");
  expect(
    await js<number>(
      `document.querySelectorAll("#agents .agent-row rect").length`,
    ),
  ).toBe(mine.length);
  // The stat's chart stayed as it was: only the agents rendered again.
  expect(await details()).toEqual(["alive"]);
});

test("RET on an agent's row opens the agent's page, and Back shows the stats page as it was", async () => {
  // Open stats, all agents, a selected agent, and a scroll position.
  await press("n");
  await press("n");
  await press("<right>");
  await js(`document.getElementById("share-all").click()`);
  await until(`document.querySelectorAll("#agents .agent-row").length === 2`);
  // The last item is the last routine; the last agent's row is above them.
  await press("M->");
  const routines = await js<number>(
    `document.querySelectorAll("#routine-lines .routine-line[data-key]").length`,
  );
  for (let i = 0; i < routines; i++) await press("p");
  const [key] = await selected();
  expect(key).toMatch(/^agent:local:with-/);
  const before = {
    address: await address(),
    details: await details(),
    scroll: await js<number>(`${SCROLLER}.scrollTop`),
  };
  expect(before.address).toBe("/stats?days=0&agents=100&open=alive%2Cworking");
  expect(before.scroll).toBeGreaterThan(0);
  await press("RET");
  await until(`location.pathname.startsWith("/closed/")`);
  expect(await address()).toBe(
    `/closed/local/${key?.slice("agent:local:".length)}`,
  );
  await js("history.back()");
  await until(
    `location.pathname === "/stats" && document.querySelectorAll("#agents .agent-row").length === 2`,
  );
  expect(await selected()).toEqual([key]);
  expect({
    address: await address(),
    details: await details(),
    scroll: await js<number>(`${SCROLLER}.scrollTop`),
  }).toEqual(before);
  await press("q");
  await until(`location.pathname === "/"`);
});

test("← and → close and open the selected stat's chart", async () => {
  await press("n");
  await press("<left>");
  expect(await details()).toEqual([]);
  // A second ← changes nothing.
  await press("<left>");
  expect(await details()).toEqual([]);
  await press("<right>");
  await press("<right>");
  expect(await details()).toEqual(["alive"]);
});

test("the hit rate names what was possible, and the misses' row opens into its causes", async () => {
  expect(await text('#rows .stat[data-key="cache"] .value .second')).toMatch(
    /^of .+% possible$/,
  );
  expect(await text('#rows .stat[data-key="lost"] .value .second')).toMatch(
    /^\d+ miss(es)?$/,
  );
  await js(`document.querySelector('#rows .stat[data-key="lost"]').click()`);
  await until(
    `document.querySelector('#rows .detail[data-detail="lost"] svg.chart') !== null`,
  );
  expect(await text('#rows .detail[data-detail="lost"] .splits h3')).toBe(
    "By cause",
  );
  expect(await text('#rows .detail[data-detail="lost"] .legend')).toContain(
    "branch start",
  );
});

test("Most used tool expands into top tools, breaks down by any dimension, and filters from splits", async () => {
  await js(`document.querySelector('#rows .stat[data-key="tools"]').click()`);
  await until(
    `document.querySelector('#rows .detail[data-detail="tools"] .tool-row') !== null`,
  );
  expect(await details()).toContain("tools");
  expect(
    await js<number>(
      `document.querySelectorAll('#rows .detail[data-detail="tools"] .tool-row').length`,
    ),
  ).toBeGreaterThan(0);
  // Break down by harness shows a color legend and updates the query.
  await js(
    `document.querySelector('#rows .detail[data-detail="tools"] [data-tools-by="harness"]').click()`,
  );
  await until(
    `new URLSearchParams(location.search).get("toolsBy") === "harness"`,
  );
  expect(
    await js<number>(
      `document.querySelectorAll('#rows .detail[data-detail="tools"] .legend .legend-pick').length`,
    ),
  ).toBeGreaterThan(0);
  // Break down by model also works.
  await js(
    `document.querySelector('#rows .detail[data-detail="tools"] [data-tools-by="model"]').click()`,
  );
  await until(
    `new URLSearchParams(location.search).get("toolsBy") === "model"`,
  );
  // Clicking a dimension row in the splits filters the page by that dimension.
  await js(
    `document.querySelector('#rows .detail[data-detail="tools"] .splits [data-dimension="harness"] [data-pick="pi"]').click()`,
  );
  await until(`new URLSearchParams(location.search).get("harness") === "pi"`);
});

test("Routines counts the routines' own rows, opens its cost by routine and its runs by verdict, and its table opens a routine", async () => {
  // The stand-in's made-up rows (src/view/fixtures/stats-routines.ts).
  const json = (await (
    await fetch(new URL("api/routines/stats", base))
  ).json()) as RoutinesStatsJson;
  const filter = { ...DEFAULT_FILTER, days: 0 };
  const all = selectRoutineRows(readRoutineRows(json.routines), filter, null);
  const value = (id: string) => text(`#rows .stat[data-key="${id}"] .value`);
  await until(
    `document.querySelector('#rows .stat[data-key="routineRuns"] .value').textContent !== "0"`,
  );
  expect(await value("routineCost")).toBe(
    fmt.usd(ROUTINE_MEASURES.routineCost.value(all)),
  );
  expect(await value("routineRuns")).toStartWith(
    fmt.num(ROUTINE_MEASURES.routineRuns.value(all)),
  );
  expect(await text("#rows")).toContain("the model only to the calls' cost");
  // infra-guard's preview model has no price.
  expect(await text("#rows")).toContain("claude-opus-5-5-preview");

  await js(
    `document.querySelector('#rows .stat[data-key="routineCost"]').click()`,
  );
  await until(
    `document.querySelector('#rows .detail[data-detail="routineCost"] svg.chart')`,
  );
  expect(
    await dataOf(
      '#rows .detail[data-detail="routineCost"] [data-split]',
      "split",
    ),
  ).toEqual(["routine", "kind", "model", "machine"]);
  expect(
    await text('#rows .detail[data-detail="routineCost"] .legend'),
  ).toContain("mail-filer");
  await js(
    `document.querySelector('#rows .stat[data-key="routineRuns"]').click()`,
  );
  await until(
    `document.querySelector('#rows .detail[data-detail="routineRuns"] svg.chart')`,
  );
  // bike-watch's run waits for an answer.
  const legend = await text('#rows .detail[data-detail="routineRuns"] .legend');
  expect(legend).toContain("done");
  expect(legend).toContain("needs-you");
  // The machine's split filters the routines too.
  await js(
    `document.querySelector('#rows .detail[data-detail="routineRuns"] [data-split="machine"] [data-pick="local"]').click()`,
  );
  await until(
    `new URLSearchParams(location.search).get("machine") === "local"`,
  );

  // The table: the costliest first, each a link to its page.
  const lines = routineLines(json.routines, all, all, filter);
  expect(await keysOf("#routine-lines .routine-line[data-key]")).toEqual(
    lines.map((l) => `routine:${l.key}`),
  );
  const first = lines[0]?.name ?? "";
  await js(
    `document.querySelector('#routine-lines .routine-line[data-key="routine:local/${first}"]').click()`,
  );
  await press("RET");
  await until(`location.pathname === "/routines/local/${first}"`);
});

test("Most used shell command expands into extracted commands, toggles subcommands vs programs, and breaks down by dimension", async () => {
  expect(await text('#rows .stat[data-key="commands"] .value')).toContain(
    "git status",
  );
  await js(
    `document.querySelector('#rows .stat[data-key="commands"]').click()`,
  );
  await until(
    `document.querySelector('#rows .detail[data-detail="commands"] .tool-row') !== null`,
  );
  const subNames = await js<string[]>(
    `[...document.querySelectorAll('#rows .detail[data-detail="commands"] .tool-row .name')].map((el) => el.textContent)`,
  );
  expect(subNames).toContain("git status");
  expect(subNames).toContain("git log");
  expect(subNames).toContain("cat");
  expect(subNames).toContain("identify");
  // Heredoc body line ("retry three times") must not be counted as a command.
  expect(subNames).not.toContain("retry");

  // Switching to programs rolls `git status` and `git log` into `git`.
  await js(
    `document.querySelector('#rows .detail[data-detail="commands"] [data-cmd-group="program"]').click()`,
  );
  await until(
    `new URLSearchParams(location.search).get("cmdGroup") === "program"`,
  );
  expect(
    await text('#rows .detail[data-detail="commands"] .tool-row .name'),
  ).toBe("git");
  expect(await text('#rows .stat[data-key="commands"] .value .second')).toBe(
    "4 calls",
  );

  // Break down by harness shows clickable legend groups for both Claude and Pi.
  await js(
    `document.querySelector('#rows .detail[data-detail="commands"] [data-commands-by="harness"]').click()`,
  );
  await until(
    `new URLSearchParams(location.search).get("commandsBy") === "harness"`,
  );
  expect(
    await js<number>(
      `document.querySelectorAll('#rows .detail[data-detail="commands"] .legend .legend-pick').length`,
    ),
  ).toBe(2);
});

test("Ctrl-click on a bar keeps only its value, and again shows all", async () => {
  const click = (value: string, ctrlKey: boolean) =>
    js(
      `document.querySelector('#rows [data-dimension="harness"] [data-pick="${value}"]').dispatchEvent(new MouseEvent("click", { bubbles: true, ctrlKey: ${ctrlKey} }))`,
    );
  const only = () =>
    js<string | null>(`new URLSearchParams(location.search).get("harness")`);
  await click("pi", false);
  await click("claude", false);
  expect(await only()).toBe("pi,claude");
  await click("claude", true);
  expect(await only()).toBe("claude");
  await click("pi", true);
  expect(await only()).toBe("pi");
  await click("pi", true);
  expect(await only()).toBeNull();
});

test("the sub-agents switch counts the subagent's tokens in or leaves them out, and never its prompt", async () => {
  // The server read the subagent's transcript from the folder next to the agent's.
  const subagent = turns.filter((t) => t.sub === 2);
  expect(subagent).toHaveLength(1);
  expect(subagent[0]?.agent.name).toBe("with-claude");
  const value = (id: string) => text(`#rows .stat[data-key="${id}"] .value`);
  const prompts = String(mine.length);
  expect(await value("prompts")).toBe(prompts);
  expect(await value("subTokens")).not.toBe("0");
  const tokens = await value("tokens");
  await press("t s");
  await until(
    `document.getElementById("subs").getAttribute("aria-pressed") === "false"`,
  );
  expect(await value("subTokens")).toBe("0");
  expect(await value("tokens")).not.toBe(tokens);
  expect(await value("prompts")).toBe(prompts);
  expect(await address()).toBe("/stats?days=0&subs=0");
  await js(`document.getElementById("subs").click()`);
  await until(
    `document.getElementById("subs").getAttribute("aria-pressed") === "true"`,
  );
  expect(await value("tokens")).toBe(tokens);
});

test("the page scrolls in its window, and a narrow window keeps it inside", async () => {
  await press("S-TAB");
  await until(`document.querySelectorAll("#rows .detail").length > 3`);
  expect(
    await js<boolean>(`${SCROLLER}.scrollHeight > ${SCROLLER}.clientHeight`),
  ).toBe(true);
  expect(
    await js<boolean>(`${SCROLLER}.scrollWidth <= ${SCROLLER}.clientWidth`),
  ).toBe(true);
});

// Last: the fetched list stays in the dashboard for what runs after it.
test("Fetch prices gets the price list, and the models' turns then have a cost", async () => {
  const row = (model: string) =>
    js<string[]>(
      `[...[...document.querySelectorAll("#prices .price")].find((row) => row.querySelector(".model").textContent === ${JSON.stringify(model)}).children].map((cell) => cell.textContent)`,
    );
  const cost = () => text('#rows .stat[data-key="cost"] .value');
  expect(await text("#prices-note")).toContain("No price list yet");
  const [, , , , , from, , costBefore] = await row("claude-opus-5-5");
  expect([from, costBefore]).toEqual(["no price", "–"]);
  // Pi counted its turns' cost itself, and the dedicated Pi cost row matches it.
  const pi = mine.find((t) => t.harness === "pi")?.model ?? "";
  expect((await row(pi))[5]).toBe("the harness's own cost");
  const piCostBefore = await text('#rows .stat[data-key="piCost"] .value');
  expect(piCostBefore).toBe((await row(pi))[7] ?? null);
  const before = await cost();
  await js(`document.getElementById("fetch-prices").click()`);
  await until(
    `document.getElementById("prices-note").textContent.includes("openrouter.ai")`,
  );
  expect((await row("claude-opus-5-5")).slice(1, 6)).toEqual([
    "4",
    "0.2",
    "5",
    "20",
    "anthropic/claude-opus-5.5",
  ]);
  expect((await row("claude-opus-5-5"))[7]).not.toBe("–");
  expect(await cost()).not.toBe(before);
  expect(await text('#rows .stat[data-key="piCost"] .value')).toBe(
    piCostBefore,
  );
  // The CLI's route answers the same prices.
  const prices = (await (
    await fetch(new URL("api/stats/prices", base))
  ).json()) as PricesJson;
  expect(prices.listed).toBe(1);
  expect(
    prices.models.find((m) => m.model === "claude-opus-5-5")?.price?.from,
  ).toBe("anthropic/claude-opus-5.5");
  expect(prices.unpriced).toEqual([]);
});

test("g reads the transcripts again and says so, also after a click on the slider", async () => {
  // The requests of the page from here on.
  await js(
    `(() => { window.__gets = []; const real = window.fetch; window.fetch = (input, init) => { window.__gets.push(String(input)); return real(input, init); }; })()`,
  );
  const reads = () =>
    js<number>(
      `window.__gets.filter((url) => url === "/api/stats?refresh").length`,
    );
  await press("g");
  await until(
    `document.getElementById("echo").textContent.startsWith("Read the transcripts of 2 agents")`,
  );
  expect(await reads()).toBe(1);
  // A click on the slider leaves the focus on the page, so the keys go on.
  const at = await js<{ x: number; y: number }>(
    `(() => { const box = document.getElementById("share"); box.scrollIntoView({ block: "center" }); const r = box.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`,
  );
  for (const type of ["mousePressed", "mouseReleased"])
    await cdp("Input.dispatchMouseEvent", {
      type,
      ...at,
      button: "left",
      clickCount: 1,
    });
  expect(await js<string>(`document.getElementById("share").value`)).not.toBe(
    "10",
  );
  expect(await js<string>(`document.activeElement.tagName`)).toBe("BODY");
  await press("g");
  await until(
    `window.__gets.filter((url) => url === "/api/stats?refresh").length === 2`,
  );
});
