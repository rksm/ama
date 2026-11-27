// Keyboard check of the stats page in headless Chrome. `just keys` runs it
// with the other key checks.
//
// The turns come from two closed agents, whose records the check writes into
// its session of fake agents (test/fake-session.ts) and whose entries it
// writes into the dashboard's closed.json: a Pi agent and a Claude agent,
// each with a test fixture as its transcript. The server reads them as it
// reads any transcript. The fixtures' turns are old, so the page shows all
// time.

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
import { readTurns, type StatsJson } from "../src/view/stats.ts";
import {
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
      value: join(FIXTURES, transcript),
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
    id,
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

const ENTRIES = [
  entry("with-pi", "pi", "pi/session.jsonl"),
  entry("with-claude", "claude", "claude/conversation.jsonl"),
];

let dashboard: Awaited<ReturnType<typeof startTestDashboard>> | undefined;
let base = "";
/** The turns as the server has them once its read ended. */
let turns: ReturnType<typeof readTurns> = [];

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
  for (const closed of RECORDS) await session.closedRecord(closed);
  await Bun.write(
    join(session.dir, "state", "closed.json"),
    JSON.stringify(ENTRIES),
  );
  dashboard = await startTestDashboard(session);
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

test("the ledger counts the turns, and the first stat's chart shows", async () => {
  expect(await text('#rows .stat[data-key="prompts"] .value')).toBe(
    String(turns.length),
  );
  expect(await text('#rows .stat[data-key="agents"] .value')).toBe("2");
  expect(await text("#lede")).toContain(
    `${turns.length} prompts to 2 agents, all time`,
  );
  expect(await details()).toEqual(["prompts"]);
  expect(
    await js<number>(
      `document.querySelectorAll("#rows .detail svg.chart").length`,
    ),
  ).toBe(1);
  // The week holds every prompt once.
  expect(
    await js<number>(
      `[...document.querySelectorAll("#week i")].reduce((sum, cell) => sum + Number(cell.dataset.n), 0)`,
    ),
  ).toBe(turns.length);
});

test("n and p move over the stats, TAB folds one, and S-TAB all", async () => {
  await press("n");
  expect(await selected()).toEqual(["prompts"]);
  await press("TAB");
  expect(await details()).toEqual([]);
  await press("n");
  expect(await selected()).toEqual(["agents"]);
  await press("RET");
  expect(await details()).toEqual(["agents"]);
  await press("p");
  expect(await selected()).toEqual(["prompts"]);
  await press("S-TAB");
  expect(await details()).toEqual(await stats());
  await press("S-TAB");
  expect(await details()).toEqual([]);
});

test("a click on a bar filters by it, and the chip's × takes the filter off", async () => {
  await js(
    `document.querySelector('#rows [data-dimension="harness"] [data-pick="pi"]').click()`,
  );
  const pi = turns.filter((t) => t.harness === "pi").length;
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
    `document.querySelector('#rows .stat[data-key="prompts"] .value').textContent === ${JSON.stringify(String(turns.length))}`,
  );
  expect(await address()).toBe("/stats?days=0");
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
  ).toBe(turns.length);
  // The stat's chart stayed as it was: only the agents rendered again.
  expect(await details()).toEqual(["prompts"]);
});

test("RET on an agent's row opens the agent's page, and q goes back to the overview", async () => {
  await js(`document.getElementById("share-all").click()`);
  await until(`document.querySelectorAll("#agents .agent-row").length === 2`);
  // Without a selection, a move selects the first row.
  await press("n");
  await press("M->");
  const [key] = await selected();
  expect(key).toMatch(/^agent:local:with-/);
  await press("RET");
  await until(`location.pathname.startsWith("/closed/")`);
  expect(await address()).toBe(`/closed/${key?.slice("agent:local:".length)}`);
  await load(new URL("stats?days=0", base).href);
  await until(`document.querySelectorAll("#rows .stat").length > 0`);
  await press("q");
  await until(`location.pathname === "/"`);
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
