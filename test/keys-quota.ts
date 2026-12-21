// Keyboard check of the quota page and of the quota in a conversation's mode
// line, in headless Chrome. `just keys` runs it with the other key checks.
//
// The test dashboard asks a stand-in for CLIProxyAPI (cannedProxy in
// src/server/fixtures/quota.ts): the proxy's answers of 2026-11-28, moved
// to now. Its first Claude account named the only 5-hour window, at 101%,
// and its provider does not answer, so the Claude pool's 5 hours are at
// 100% while its week is at 9%; both Codex accounts used their week and go
// on with credits. The config turns the quota on with a key file that the
// stand-in never reads. Two fake agents run models of the two pools. The
// state folder holds 30 hours of history for Claude's week, a quarter of
// an account an hour, so the forecast's last 24 hours run that pool dry, and
// the seed estimates the weeks before it from the stand-in's Claude Code
// calls (cannedCalls). Codex's routing went on 3 days ago, and the history
// holds the ends of its accounts' weeks 8 days and 1 day ago.

import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { join } from "node:path";
import { cannedUsage } from "../src/server/fixtures/quota.ts";
import type { QuotaJson } from "../src/view/quota.ts";
import type { AgentsJson } from "../src/view/view.ts";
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
  type,
  until,
} from "./browser.ts";
import { CHECK_MS, fakeProfile, fakeSession } from "./fake-session.ts";

const session = fakeSession("keys");
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

setDefaultTimeout(CHECK_MS);

let dashboard: Awaited<ReturnType<typeof startTestDashboard>> | undefined;
let base = "";

/** The server's last answer. */
const answer = async (): Promise<QuotaJson> =>
  (await fetch(new URL("api/quota", base))).json();
const rows = () => keysOf("#rows .stat[data-key]");
const pressed = (id: string) =>
  js<string | null>(
    `document.getElementById(${JSON.stringify(id)}).getAttribute("aria-pressed")`,
  );

/** Starts a fake agent that names `model`, as the record of a real one does. */
async function agent(id: string, model: string): Promise<void> {
  await session.ama(
    [
      "agent",
      "start",
      "--id",
      id,
      "--name",
      id,
      "--profile",
      "-",
      "--folder",
      session.dir,
      "--workspace",
      "keys",
      "--model",
      model,
    ],
    JSON.stringify(fakeProfile()),
  );
}

beforeAll(async () => {
  await session.start();
  await session.workspace("keys", "keys");
  await agent("fable", "claude-fable-5-2");
  await agent("sol", "gpt-6.2-sol");
  await Bun.write(
    join(session.dir, "config.yaml"),
    "quota:\n  key-file: /no/key/needed\n",
  );
  const now = Date.now();
  await Bun.write(
    join(session.dir, "state", "quota-history.json"),
    JSON.stringify({
      last: {},
      samples: {
        "claude 7d": Array.from({ length: 31 }, (_, k) => [
          now - (30 - k) * HOUR,
          0.09,
          k ? 0.25 : null,
        ]),
      },
      ends: {
        "codex 7d": [
          [now - 8 * DAY, "codex-5.json", 0.6],
          [now - DAY, "codex-5.json", 0.9],
          [now - DAY, "codex-6.json", 0.8],
        ],
      },
    }),
  );
  await Bun.write(
    join(session.dir, "state", "quota-policy.json"),
    JSON.stringify({
      enabled: { codex: true },
      resetPending: {},
      managedExclusions: {},
      enabledSince: { codex: now - 3 * DAY },
    }),
  );
  dashboard = await startTestDashboard(session, 0, [], {
    // The proxy's usage stream: the fake agent fable's conversation and a
    // session without an agent, both last served from claude-2.json.
    watchUsage: cannedUsage(async () => {
      // The first fetch can start the stream before the dashboard's URL is known.
      while (!base) await Bun.sleep(10);
      const view = (await (
        await fetch(new URL("api/agents", base))
      ).json()) as AgentsJson;
      const fable = view.groups
        .flatMap((g) => g.agents)
        .find((a) => a.agentId === "fable");
      return [fable?.session?.value, "outside"].map((id) => ({
        session_id: id,
        auth_id: "claude-2.json",
        model: "claude-fable-5-2",
        timestamp: new Date().toISOString(),
      }));
    }),
  });
  base = dashboard.url.href;
  await startChrome(join(session.dir, "chrome"), dashboard.url.origin);
}, 60_000);

afterAll(async () => {
  await stopChrome();
  await dashboard?.stop();
  await session.stop();
}, 30_000);

/** Opens the quota page once its Ledger shows. */
async function quotaPage(): Promise<void> {
  await load(new URL("quota", base).href);
  await until(`document.querySelectorAll("#rows .stat").length > 0`);
}

/** Opens an agent's conversation once its quota shows. */
async function conversation(id: string): Promise<void> {
  await load(new URL(`agents/local/${id}`, base).href);
  await until(`!document.getElementById("quota").hidden`);
}

test("the Ledger shows each pool's windows, and TAB opens one into its accounts", async () => {
  await quotaPage();
  expect(await rows()).toEqual([
    "claude 5h",
    "claude 7d",
    "claude 7d_fable",
    "claude 7d_opus",
    "codex 7d",
    "antigravity gemini 5h",
    "antigravity gemini 7d",
    "antigravity claude 5h",
    "antigravity claude 7d",
  ]);
  expect(await text('#rows .stat[data-key="claude 7d"] .value')).toBe("9%");
  expect(await text('#rows .stat[data-key="claude 5h"] .cover')).toBe("1 of 4");
  // The account whose provider did not answer, with its cooldown.
  expect(await text("#rows")).toContain("api.anthropic.com answered 500");
  expect(await text("#rows")).toContain("in cooldown");
  // xai names no quota.
  expect(await text("#rows")).toContain("xAI names no quota");
  expect(await text("#rows")).toContain("2.5× Pro 200, based on price");

  await press("n");
  expect(await selected()).toEqual(["claude 5h"]);
  await press("n");
  await press("TAB");
  expect(await text("#rows .detail .sum")).toContain(
    "(25% + 4% + 4% + 4%) ÷ 4 = 9%",
  );
  await press("<left>");
  expect(
    await js<number>(`document.querySelectorAll("#rows .detail").length`),
  ).toBe(0);
  await press("S-TAB");
  expect(
    await js<number>(`document.querySelectorAll("#rows .detail").length`),
  ).toBe(9);
  expect(await text("#rows")).toContain("(100% + 100% × 2.5) ÷ 3.5 = 100%");
  await press("S-TAB");
  expect(
    await js<number>(`document.querySelectorAll("#rows .detail").length`),
  ).toBe(0);
});

test("PgDn, PgUp, S-down, and S-up scroll the page and keep the selection", async () => {
  await quotaPage();
  // Two windows' accounts make the page taller than the screen.
  await press("n");
  await press("TAB");
  await press("n");
  await press("TAB");
  const scroll = () => js<number>(`${SCROLLER}.scrollTop`);
  const room = await js<number>(
    `${SCROLLER}.scrollHeight - ${SCROLLER}.clientHeight`,
  );
  expect(room).toBeGreaterThan(120);
  await js(`${SCROLLER}.scrollTop = 0`);
  const row = await selected();
  await press("PgDn");
  const screen = await scroll();
  expect(screen).toBeGreaterThan(60);
  expect(await selected()).toEqual(row);
  await press("PgUp");
  expect(await scroll()).toBe(0);
  await press("S-<down>");
  await press("S-<down>");
  expect(await scroll()).toBe(Math.min(120, room));
  await press("S-<up>");
  expect(await scroll()).toBe(Math.min(60, room));
  expect(await selected()).toEqual(row);
});

test("the windows lie on a time axis, weekly or 5 hours, and move", async () => {
  await quotaPage();
  expect(await pressed("span-7d")).toBe("true");
  expect(
    await js<number>(
      `document.querySelectorAll("#windows .bar.current").length`,
    ),
  ).toBeGreaterThan(5);
  // The time axis is as tall as its rows, so the legend follows the last
  // one, without the screen's height of room that the frame's .windows
  // class once gave it.
  expect(
    await js<number>(`Math.abs(document.querySelector(".quota .legend").getBoundingClientRect().top -
      [...document.querySelectorAll("#windows > *")].at(-1).getBoundingClientRect().bottom)`),
  ).toBeLessThan(20);
  // The first Claude account rests, so its row shows its cooldown.
  expect(
    await js<number>(`document.querySelectorAll("#windows .cool").length`),
  ).toBe(1);
  const week = await text("#span-note");
  await press("v");
  expect(await pressed("span-5h")).toBe("true");
  const hours = await text("#span-note");
  expect(hours).not.toBe(week);
  await press("[");
  expect(await text("#span-note")).not.toBe(hours);
  await press(".");
  expect(await text("#span-note")).toBe(hours);
  await press("v");
  expect(await text("#span-note")).toBe(week);
});

test("the forecast's gauges say where each pace takes a pool, and a chart shows it on the time axis", async () => {
  await quotaPage();
  const ends = (key: string) =>
    js<string[]>(
      `[...document.querySelectorAll('#rows .stat[data-key="${key}"] .forecast .end')].map((e) => e.textContent)`,
    );
  const [recent, week] = await ends("claude 7d");
  expect(recent).toStartWith("dry ");
  expect(week).toStartWith("≤ ");
  // Codex's accounts used their week, so it goes on with its credits.
  expect((await ends("codex 7d"))[1]).toStartWith("credits ");
  // A chart under each pool's accounts, and Claude's draws its saved means.
  expect(
    await js<number>(
      `document.querySelectorAll("#windows .axis-row.chart").length`,
    ),
  ).toBeGreaterThan(2);
  expect(
    await js<number>(
      `document.querySelector("#windows .axis-row.chart .past").getAttribute("d").split("L").length`,
    ),
  ).toBeGreaterThan(20);
  expect(
    await js<number>(
      `document.querySelectorAll("#windows .axis-row.chart rect.dry").length`,
    ),
  ).toBeGreaterThan(0);
});

test("the seed estimates the weeks before the history from the transcripts' calls", async () => {
  await quotaPage();
  // The stand-in's calls go back 8 days, so the usual week has a pace.
  await until(`document.querySelector("#windows .axis-row.chart .estimated")`);
  await until(
    `document.querySelector('#rows .stat[data-key="claude 7d"] .forecast .end:last-child').textContent !== "—"`,
  );
  expect(await text("#windows .axis-row.chart .who")).toContain("Estimated");
  // Codex's calls are not in the stand-in, so its usual week still waits.
  expect(
    await js<string>(
      `document.querySelector('#rows .stat[data-key="codex 7d"] .forecast').title`,
    ),
  ).toContain("Usual week: needs a week of history");
});

test("the Ledger says how much of their weekly limits each pool and account use", async () => {
  await quotaPage();
  // The seed's estimates cover the last week of the stand-in's calls.
  await until(
    `[...document.querySelectorAll("#rows .weekly")].some((w) => w.textContent.includes("in the last 4 weeks"))`,
  );
  expect(await text("#rows .fact .name")).toBe("Weekly use");
  expect(await text("#rows .weekly")).toContain("this week's windows end at");
  // An open weekly row: where each account's window ends, and its past
  // weeks, of which the history saw none yet.
  await js(
    `document.querySelector('#rows .stat[data-key="claude 7d"]').click()`,
  );
  await until(`document.querySelector("#rows .detail .col-end[title]")`);
  const ends = await js<string[]>(
    `[...document.querySelectorAll("#rows .detail .accounts .col-end[title]")].map((e) => e.textContent)`,
  );
  expect(ends).toHaveLength(4);
  for (const end of ends) expect(end).toMatch(/^\d+(–\d+)?%$/);
  expect(await text("#rows .detail .col-past:not(.head)")).toBe("—");
  await js(
    `document.querySelector('#rows .stat[data-key="claude 7d"]').click()`,
  );
});

test("g asks the providers now, as the mode line's segment says", async () => {
  await quotaPage();
  const before = (await answer()).fetchedAt;
  expect(await text("#fetch")).toContain("asked");
  await press("g");
  await until(
    `fetch("/api/quota").then((r) => r.json()).then((j) => j.fetchedAt > ${before})`,
  );
  await until(
    `document.getElementById("echo").textContent.includes("Asked the providers")`,
  );
});

test("the Routing section below Windows shows the pace plane, toggles per-pool priority routing, and keeps The rules open", async () => {
  await quotaPage();
  await until(`!document.getElementById("routing-section").hidden`);
  // Routing sits below Windows.
  expect(
    await js<boolean>(
      `document.getElementById("windows").getBoundingClientRect().bottom <= document.getElementById("routing-section").getBoundingClientRect().top + 80`,
    ),
  ).toBe(true);
  // Both multi-account pools render toggles (off by default) and dots on the pace plane.
  expect(
    await js<string | null>(
      `document.querySelector('#routing [data-toggle="claude"]')?.getAttribute("aria-pressed")`,
    ),
  ).toBe("false");
  expect(
    await js<number>(
      `document.querySelectorAll("#routing .plane .acc").length`,
    ),
  ).toBeGreaterThanOrEqual(4);
  // Single-account Antigravity shows its groups on the pace plane and in a pace-only console without a routing toggle, while xAI stays quiet.
  expect(
    await js<number>(
      `document.querySelectorAll("#routing .plane .acc.p-antigravity").length`,
    ),
  ).toBe(2);
  expect(
    await js<boolean>(
      `Boolean(document.querySelector('#routing [data-filter="antigravity"]'))`,
    ),
  ).toBe(true);
  expect(
    await js<boolean>(
      `Boolean(document.querySelector('#routing [data-toggle="antigravity"]'))`,
    ),
  ).toBe(false);
  expect(await text("#routing .con.p-antigravity .state")).toBe("pace only");
  expect(await text("#routing .quiet-pools")).toContain("xAI");
  expect(await text("#routing .quiet-pools")).not.toContain("Antigravity");
  // What the stand-in proxy says of its routing, from its config.
  await until(
    `document.querySelector("#routing .proxy-line")?.textContent.includes("weighted-round-robin")`,
  );
  expect(await text("#routing .proxy-line")).toContain("affinity 1 d");
  expect(
    await js<boolean>(
      `document.querySelector("#routing .proxy-line").classList.contains("drift")`,
    ),
  ).toBe(false);
  // Open "The rules" and toggle Claude routing on; rules stays open across the re-render.
  await js(`document.querySelector("#routing-rules summary").click()`);
  expect(
    await js<boolean>(`document.getElementById("routing-rules").open`),
  ).toBe(true);
  await js(`document.querySelector('#routing [data-toggle="claude"]').click()`);
  await until(
    `document.querySelector('#routing [data-toggle="claude"]')?.getAttribute("aria-pressed") === "true"`,
  );
  expect(
    await js<boolean>(`document.getElementById("routing-rules").open`),
  ).toBe(true);
  // The apply's patches show in the console's 7 days and in the routing
  // log, which stays open across a re-render and fits the window.
  await until(
    `[...document.querySelectorAll("#routing .con-events")].some((e) => /Last 7 d: [1-9]/.test(e.textContent))`,
  );
  await until(`!document.querySelector("#routing .events-box").hidden`);
  await js(`document.querySelector("#routing .events-box summary").click()`);
  await until(`document.querySelector("#routing .events .ev-patch")`);
  expect(await text("#routing .events .ev-patch")).toContain("priority");
  await js(`document.querySelector("#routing .crow[data-id]").click()`);
  await js(`document.querySelector("#routing .crow[data-id]").click()`);
  expect(
    await js<boolean>(`document.querySelector("#routing .events-box").open`),
  ).toBe(true);
  expect(
    await js<number>(`(() => {
      const box = document.querySelector("#routing .events-box");
      return Math.max(box.scrollWidth - box.clientWidth, ${SCROLLER}.scrollWidth - ${SCROLLER}.clientWidth);
    })()`),
  ).toBeLessThanOrEqual(0);
  await js(`document.querySelector("#routing .events-box summary").click()`);
  // Picking an account row opens its trace readout.
  await js(`document.querySelector('#routing .crow[data-id]').click()`);
  await until(`document.querySelector("#routing .readout .trace li")`);
  // Look-ahead slider scrubs forward without moving the diagram and resets via Back to now.
  const planeTopBefore = await js<number>(
    `document.querySelector("#routing .plane").getBoundingClientRect().top`,
  );
  await js(`(() => {
    const r = document.querySelector("#routing .ahead-range");
    r.value = "24";
    r.dispatchEvent(new Event("input", { bubbles: true }));
  })()`);
  await until(`!document.querySelector("#routing .ahead-note").hidden`);
  expect(
    await js<number>(
      `document.querySelector("#routing .plane").getBoundingClientRect().top`,
    ),
  ).toBe(planeTopBefore);
  expect(await text("#routing .ahead-val")).toBe("+1 d");
  expect(await text("#routing .ahead-note")).toContain("24 h pace");
  await js(`document.querySelector('#routing [data-pace="idle"]').click()`);
  await until(
    `document.querySelector("#routing .ahead-note").textContent.includes("no further usage")`,
  );
  await js(`document.querySelector('#routing [data-ahead="0"]').click()`);
  await until(`document.querySelector("#routing .ahead-note").hidden`);
  // Splitter resizes the pace plane via keyboard and resets on double-click.
  await js(`(() => {
    const s = document.querySelector("#routing .deck-split");
    s.focus();
    s.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
  })()`);
  expect(
    await js<string>(
      `document.getElementById("routing-section").style.getPropertyValue("--plane-w")`,
    ),
  ).toMatch(/^\d+px$/);
  await js(
    `document.querySelector("#routing .deck-split").dispatchEvent(new MouseEvent("dblclick", { bubbles: true }))`,
  );
  expect(
    await js<string>(
      `document.getElementById("routing-section").style.getPropertyValue("--plane-w")`,
    ),
  ).toBe("");
  // Turn Claude routing back off (resets priorities to 0).
  await js(`document.querySelector('#routing [data-toggle="claude"]').click()`);
  await until(
    `document.querySelector('#routing [data-toggle="claude"]')?.getAttribute("aria-pressed") === "false"`,
  );
});

test("an open account names the sessions that the proxy served from it last", async () => {
  await quotaPage();
  // The first answer can come before the stream's records.
  await press("g");
  await until(
    `fetch("/api/quota").then((r) => r.json()).then((j) => j.sessions?.length === 2)`,
  );
  await until(
    `document.querySelector('#routing .crow[data-id="claude-2.json"]')`,
  );
  await js(`(() => {
    const row = document.querySelector('#routing .crow[data-id="claude-2.json"]');
    if (!row.classList.contains("sel")) row.click();
  })()`);
  await until(`document.querySelector("#routing .readout .sessions")`);
  expect(await text("#routing .readout .sessions")).toBe(
    "Sessions: keys · fable (claude-fable-5-2, just now), 1 without an agent.",
  );
  expect(
    await js<string>(
      `document.querySelector("#routing .readout .sessions a").getAttribute("href")`,
    ),
  ).toBe("/agents/local/fable");
});

test("an open account's override sets its priority until its week resets, and Remove lets the policy decide again", async () => {
  await quotaPage();
  const toggle = `document.querySelector('#routing [data-toggle="claude"]')`;
  const routing = (on: boolean) =>
    until(`${toggle}?.getAttribute("aria-pressed") === "${on}"`);
  await until(toggle);
  // Overrides need the pool's routing on; the check leaves it as it was.
  const wasOn =
    (await js<string>(`${toggle}.getAttribute("aria-pressed")`)) === "true";
  if (!wasOn) {
    await js(`${toggle}.click()`);
    await routing(true);
  }
  const row = `#routing .crow[data-id="claude-3.json"]`;
  await js(`(() => {
    const row = document.querySelector('${row}');
    if (!row.classList.contains("sel")) row.click();
  })()`);
  await until(`document.querySelector("#routing .readout .override")`);
  expect(await text("#routing .readout .override")).toStartWith(
    "Override the policy until the week resets:",
  );
  expect(
    await js<string[]>(
      `[...document.querySelectorAll("#routing .readout .override [data-override]")].map((b) => b.dataset.override)`,
    ),
  ).toEqual(["3", "2", "1", "0", "-1", "-2", "-3"]);
  await js(
    `document.querySelector('#routing .readout .override [data-override="3"]').click()`,
  );
  await until(
    `document.querySelector('#routing .readout .override [data-override="3"]')?.getAttribute("aria-pressed") === "true"`,
  );
  expect(await text("#routing .readout .override")).toMatch(
    /^Manual \+3 until .+\. The policy says 0\./,
  );
  const policy = (await answer()).policy?.pools.find(
    (p) => p.provider === "claude",
  );
  const decision = policy?.accounts.find((a) => a.id === "claude-3.json");
  expect([decision?.currentPriority, decision?.override?.priority]).toEqual([
    3, 3,
  ]);
  // A closed row names the override in its note.
  await js(`document.querySelector('${row}').click()`);
  await until(`document.querySelector('${row} .note.manual')`);
  expect(await text(`${row} .note.manual`)).toStartWith("Manual +3 until ");
  await js(`document.querySelector('${row}').click()`);
  await until(`document.querySelector("#routing .readout .override")`);
  await js(
    `document.querySelector('#routing .readout .override [data-override="-3"]').click()`,
  );
  await until(
    `document.querySelector('#routing .readout .override [data-override="-3"]')?.getAttribute("aria-pressed") === "true"`,
  );
  expect(await text("#routing .readout .override")).toMatch(
    /^Manual −3 until .+\. The policy says 0\./,
  );
  await js(
    `document.querySelector('#routing .readout .override [data-override="remove"]').click()`,
  );
  await until(
    `document.querySelector("#routing .readout .override")?.textContent.startsWith("Override the policy")`,
  );
  expect(
    (await answer()).policy?.pools
      .find((p) => p.provider === "claude")
      ?.accounts.find((a) => a.id === "claude-3.json")?.override,
  ).toBeNull();
  if (!wasOn) {
    await js(`${toggle}.click()`);
    await routing(false);
  }
});

test("an open account's capacity field sets the share of the quota that routing plans on, warns of a value out of range, and Remove plans on the full quota again", async () => {
  await quotaPage();
  const row = `#routing .crow[data-id="claude-3.json"]`;
  const line = "#routing .readout .capacity";
  const field = `document.querySelector("${line} .capacity-field")`;
  const capacity = async () =>
    (await answer()).accounts.find((a) => a.id === "claude-3.json")?.capacity;
  await until(`document.querySelector('${row}')`);
  await js(`(() => {
    const row = document.querySelector('${row}');
    if (!row.classList.contains("sel")) row.click();
  })()`);
  await until(`document.querySelector("${line}")`);
  expect(await text(line)).toStartWith(
    "Routing plans on the full quota. Capacity:",
  );
  expect(await js<string>(`${field}.value`)).toBe("100");
  // Typed keys go into the field, and Enter sends it.
  await js(`${field}.focus(); ${field}.select()`);
  await type("60");
  await press("RET");
  await until(
    `document.querySelector("${line}")?.textContent.startsWith("Routing reads each window against 60% of the quota.")`,
  );
  expect(await capacity()).toBe(0.6);
  expect(await js<string>(`${field}.value`)).toBe("60");
  // A value out of range stays in the field with a warning.
  await js(`${field}.focus(); ${field}.select()`);
  await type("0");
  await js(`document.querySelector('${line} [data-capacity="set"]').click()`);
  await until(
    `document.getElementById("echo").textContent.includes("Capacity takes a whole percent from 1 to 100")`,
  );
  expect(await js<string>(`${field}.value`)).toBe("0");
  expect(await capacity()).toBe(0.6);
  // A closed row names the capacity in its note.
  await js(`document.querySelector('${row}').click()`);
  await until(`document.querySelector('${row} .note.manual')`);
  expect(await text(`${row} .note.manual`)).toContain("Capacity 60%");
  await js(`document.querySelector('${row}').click()`);
  await until(`document.querySelector("${line}")`);
  // 100% is the full quota, so it removes the capacity.
  await js(`${field}.focus(); ${field}.select()`);
  await type("100");
  await press("RET");
  await until(
    `document.querySelector("${line}")?.textContent.startsWith("Routing plans on the full quota.")`,
  );
  expect(await capacity()).toBeUndefined();
  await js(`${field}.focus(); ${field}.select()`);
  await type("50");
  await js(`document.querySelector('${line} [data-capacity="set"]').click()`);
  await until(
    `document.querySelector("${line}")?.textContent.startsWith("Routing reads each window against 50% of the quota.")`,
  );
  await js(
    `document.querySelector('${line} [data-capacity="remove"]').click()`,
  );
  await until(
    `document.querySelector("${line}")?.textContent.startsWith("Routing plans on the full quota.")`,
  );
  expect(await capacity()).toBeUndefined();
  expect(await js<string>(`${field}.value`)).toBe("100");
});

test("Past weeks mark the weeks since a pool's routing went on, and a pool that stopped applying raises the alarm", async () => {
  await quotaPage();
  // Of codex-5's two past weeks, only the last ended after its routing went
  // on; codex-6's only one did too, so it needs no line.
  await js(
    `document.querySelector('#rows .stat[data-key="codex 7d"]').click()`,
  );
  await until(`document.querySelector("#rows .detail .col-past i.routed")`);
  expect(
    await js<number[]>(
      `["i.routed", "i.since"].map((s) => document.querySelectorAll("#rows .detail .col-past " + s).length)`,
    ),
  ).toEqual([2, 1]);
  expect(await text("#rows .detail .sum")).toContain("Routing on since");
  await js(
    `document.querySelector('#rows .stat[data-key="codex 7d"]').click()`,
  );
  // The page checks the deadline against its own clock: 11 minutes on, 2
  // refreshes have passed without an apply.
  expect(await js<boolean>(`document.getElementById("notice").hidden`)).toBe(
    true,
  );
  await js(`(() => {
    const real = Date.now;
    Date.now = () => real() + 11 * 60_000;
    document.getElementById("span-7d").click();
  })()`);
  await until(`document.querySelector("#routing .con-alert.stale")`);
  expect(await text("#notice")).toStartWith("Routing stale: Codex");
  expect(await text("#routing .con-alert.stale")).toContain("Routing stale");
  expect(
    await js<boolean>(
      `Boolean(document.querySelector("#routing .con-alert.stale button[data-act=apply]"))`,
    ),
  ).toBe(true);
});

test("the quota command opens the page from another page", async () => {
  await load(base);
  await until(`document.querySelector("#mode-line")`);
  await press("M-x");
  await until(`document.getElementById("palette").open`);
  await type("quota-open");
  await press("RET");
  await until(`location.pathname === "/quota"`);
  await until(`document.querySelectorAll("#rows .stat").length > 0`);
});

test("a conversation shows its pool's week, and the low window in amber and above the prompt box", async () => {
  await conversation("fable");
  const segment = await text("#quota");
  // Fable's own week (7d_oi, from the headers) is fuller than the shared 7d at 9%.
  expect(segment).toContain("27%");
  expect(segment).toContain("7d fable");
  expect(await text("#quota .quota-near")).toBe("5h 100%");
  expect(
    await js<boolean>(`document.getElementById("quota-warning").hidden`),
  ).toBe(false);
  expect(await text("#quota-warning")).toContain(
    "Claude 5 hours: 100% used, 0% left",
  );
});

test("Claude Code on a GPT model shows the Codex pool, which goes on with credits", async () => {
  await conversation("sol");
  expect(await text("#quota .quota-near")).toBe("100%");
  expect(await text("#quota-warning")).toContain(
    "Codex goes on with its credits",
  );
});

test("the segment's menu, and quota-window, pick the window that it shows", async () => {
  await conversation("fable");
  await js(`document.getElementById("quota").click()`);
  await until(`document.querySelector(".menu:popover-open")`);
  expect(
    await js<string[]>(
      `[...document.querySelectorAll(".menu:popover-open .menu-item .label")].map((l) => l.firstChild.textContent)`,
    ),
  ).toEqual([
    "5 hours",
    "7 days",
    "7 days, fable",
    "Ask the providers now",
    "Open the quota page",
  ]);
  await js(
    `[...document.querySelectorAll(".menu:popover-open .menu-item")].find((b) => b.textContent.startsWith("5 hours")).click()`,
  );
  await until(`document.querySelector("#quota .muted")?.textContent === "5h"`);
  // The 5 hours show, so no other window joins the segment.
  expect(
    await js<number>(`document.querySelectorAll("#quota .quota-near").length`),
  ).toBe(1);
  expect(await text("#quota .quota-near")).toBe("100%");
  // The palette's quota-window opens the same menu, without a key.
  await press("M-x");
  await until(`document.getElementById("palette").open`);
  await type("quota-mode-line-window");
  await press("RET");
  await until(
    `document.getElementById("quota").getAttribute("aria-expanded") === "true"`,
  );
  await js(
    `[...document.querySelectorAll(".menu:popover-open .menu-item")].find((b) => b.textContent.startsWith("7 days")).click()`,
  );
  await until(`document.querySelector("#quota .muted")?.textContent === "7d"`);
});
