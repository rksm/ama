// Keyboard & UI check of the Internal Status & Logs page (/status and
// /status/log/...) in headless Chrome. `just keys` runs it with the other
// key checks once merged with the server's /api/status routes.

import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { appendFile } from "node:fs/promises";
import { join } from "node:path";
import {
  js,
  keysOf,
  load,
  press,
  selected,
  startChrome,
  startTestDashboard,
  stopChrome,
  text,
  type,
  until,
} from "./browser.ts";
import { CHECK_MS, fakeProfile, fakeSession } from "./fake-session.ts";

const session = fakeSession("keys-status");

setDefaultTimeout(CHECK_MS);

let dashboard: Awaited<ReturnType<typeof startTestDashboard>> | undefined;
let base = "";

const rows = () => keysOf("#status-sections .comp-row[data-key]");

async function startAgent(id: string): Promise<void> {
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
      "status-ws",
    ],
    JSON.stringify(fakeProfile()),
  );
}

beforeAll(async () => {
  await session.start();
  await session.workspace("status-ws", "status-ws");
  await startAgent("alpha");
  dashboard = await startTestDashboard(session, 0);
  base = dashboard.url.href;
  await startChrome(join(session.dir, "chrome"), dashboard.url.origin);
}, 60_000);

afterAll(async () => {
  await stopChrome();
  await dashboard?.stop();
  await session.stop();
}, 30_000);

async function statusPage(): Promise<void> {
  await load(new URL("status", base).href);
  await until(
    `document.querySelectorAll("#status-sections .comp-row").length > 0`,
  );
}

test("/status lists servers, machines, subsystems, and runners and navigates with n/p/RET/o/q", async () => {
  await statusPage();
  const keys = await rows();
  expect(keys.length).toBeGreaterThan(0);
  expect(keys.some((k) => Boolean(k?.startsWith("ama:log:runner:")))).toBe(
    true,
  );
  expect(await text("#status-sections")).toContain("Machines & Servers");
  expect(await text("#status-sections")).toContain("Subsystems");
  expect(await text("#status-sections")).toContain("Runners");
  expect(await text("#status-sections")).toContain("alpha");

  // Select first component and open inline log pane with RET.
  await press("n");
  const first = (await selected())[0];
  expect(first).toBeTruthy();
  await press("RET");
  await until(`!document.getElementById("status-detail").hidden`);
  expect(await text("#status-detail .log-title")).toBeTruthy();
  expect(
    await js<boolean>(
      `document.activeElement === document.querySelector("#status-detail .log-body")`,
    ),
  ).toBe(true);
  expect(
    await js<boolean>(
      `document.getElementById("status-detail").classList.contains("is-focused")`,
    ),
  ).toBe(true);

  // Toggle line wrap (W) and Follow (f) in inline pane.
  await press("W");
  expect(
    await js<boolean>(
      `document.querySelector("#status-detail .log-body").classList.contains("wrap")`,
    ),
  ).toBe(true);
  await press("f");
  expect(
    await js<string>(
      `document.querySelector('#status-detail [data-act="follow"]').textContent`,
    ),
  ).toBeTruthy();

  // Close inline log pane with q.
  await press("q");
  await until(`document.getElementById("status-detail").hidden`);

  // Pop out into standalone /status/log/... buffer in other window with M-RET.
  await press("M-RET");
  await until(`document.querySelectorAll(".windows > .window").length === 2`);
  await until(`document.querySelector(".status-log-page") !== null`);
  expect(await js<string>("location.pathname")).toStartWith("/status/log/");

  // Close the popped-out window, open alpha's inline log, switch to Unit journal,
  // and verify pressing M-RET preserves ?source=unit in the standalone window.
  await press("C-x");
  await press("0");
  await until(`document.querySelectorAll(".windows > .window").length === 1`);
  await js(
    `document.querySelector('#status-sections .comp-row[data-key="ama:log:runner:local:alpha"]').click()`,
  );
  await until(`!document.getElementById("status-detail").hidden`);
  await js(
    `document.querySelector('#status-detail .log-tab[data-source="unit"]').click()`,
  );
  await until(
    `document.querySelector('#status-detail .log-tab[data-source="unit"]')?.getAttribute("aria-selected") === "true"`,
  );
  await press("M-RET");
  await until(`document.querySelectorAll(".windows > .window").length === 2`);
  await until(`document.querySelector(".status-log-page") !== null`);
  expect(await js<string>("location.pathname")).toBe(
    "/status/log/runner/local/alpha",
  );
  expect(await js<string>("location.search")).toBe("?source=unit");
});

test("o opens a target menu for any status item, including going to a runner's agent", async () => {
  await statusPage();

  // Select the first row (server) and press o: target menu lists server log targets.
  await press("n");
  await press("o");
  await until(`document.getElementById("palette")?.open === true`);
  const serverChoices = await js<string[]>(
    `[...document.querySelectorAll("#palette-list li .label")].map((el) => el.textContent ?? "")`,
  );
  expect(serverChoices.some((t) => t.includes("Log in other window"))).toBe(
    true,
  );
  expect(serverChoices.some((t) => t.includes("Service journal"))).toBe(true);
  expect(serverChoices.some((t) => t.includes("Live log"))).toBe(true);
  await press("ESC");
  await until(`document.getElementById("palette")?.open === false`);

  // Filter to runner alpha, select it, and press o: first option is Open agent.
  await press("/");
  await type("alpha");
  await until(
    `document.querySelectorAll("#status-sections .comp-row").length === 1`,
  );
  await press("RET");
  await press("n");
  await press("o");
  await until(`document.getElementById("palette")?.open === true`);
  const runnerChoices = await js<string[]>(
    `[...document.querySelectorAll("#palette-list li .label")].map((el) => el.textContent ?? "")`,
  );
  expect(runnerChoices[0]).toContain("Open agent:");
  expect(runnerChoices.some((t) => t.includes("Unit journal"))).toBe(true);
  expect(runnerChoices.some((t) => t.includes("Merged log"))).toBe(true);

  // Pressing RET on the first option navigates to the runner's agent page.
  await press("RET");
  await until(`location.pathname.startsWith("/agents/")`);
  expect(await js<string>("location.pathname")).toContain("/alpha");
});

test("standalone /status/log/... switches runner sources and returns to /status with q", async () => {
  await load(new URL("status/log/runner/local/alpha", base).href);
  await until(
    `document.querySelector(".status-log-page .log-viewer") !== null`,
  );
  expect(await text(".status-log-page #log-page-title")).toContain(
    "local:alpha",
  );

  // Default source is runner.log; cycle through Unit journal and Merged with s.
  await until(
    `document.querySelector('.status-log-page .log-tab[data-source="runner"]')?.getAttribute("aria-selected") === "true"`,
  );
  await press("s");
  await until(
    `document.querySelector('.status-log-page .log-tab[data-source="unit"]')?.getAttribute("aria-selected") === "true"`,
  );
  expect(await js<string>("location.search")).toBe("?source=unit");

  await press("s");
  await until(
    `document.querySelector('.status-log-page .log-tab[data-source="merged"]')?.getAttribute("aria-selected") === "true"`,
  );
  expect(await js<string>("location.search")).toBe("?source=merged");

  // Click runner.log tab directly to switch back.
  await js(
    `document.querySelector('.status-log-page .log-tab[data-source="runner"]').click()`,
  );
  await until(
    `document.querySelector('.status-log-page .log-tab[data-source="runner"]')?.getAttribute("aria-selected") === "true"`,
  );
  expect(await js<string>("location.search")).toBe("");

  // Press q to return to /status.
  await press("q");
  await until(`location.pathname === "/status"`);
  await until(
    `document.querySelectorAll("#status-sections .comp-row").length > 0`,
  );
});

test("ambient health badge appears on page error ingest and clears when acknowledged", async () => {
  const origin = new URL(base).origin;
  // Clear any pre-existing issues (including test-session tick-timer-missing) from earlier tests.
  const initAck = await fetch(new URL("api/status/issues/ack", base), {
    method: "POST",
    headers: { "content-type": "application/json", origin },
    body: JSON.stringify({ all: true }),
  });
  expect(initAck.ok).toBe(true);

  await load(new URL("/", base).href);
  await until(`document.querySelector("#mode-line") !== null`);
  await until(`document.querySelector('[data-ctl="status-health"]') === null`);

  // Ingest a page error and verify the ambient badge appears on the overview.
  const ingestRes = await fetch(new URL("api/pages/test-page-1/logs", base), {
    method: "POST",
    headers: { "content-type": "application/json", origin },
    body: JSON.stringify({
      path: "/",
      items: [
        {
          level: "error",
          source: "window.onerror",
          text: "Synthetic browser error for badge check",
        },
      ],
    }),
  });
  expect(ingestRes.ok).toBe(true);
  await until(
    `document.querySelector('[data-ctl="status-health"]')?.textContent?.includes("1 issue")`,
  );
  expect(
    await js<string>(
      `document.querySelector('[data-ctl="status-health"]')?.getAttribute("title") ?? ""`,
    ),
  ).toContain("test-page-1");

  // Acknowledge transient errors and verify the badge clears.
  const ackRes = await fetch(new URL("api/status/issues/ack", base), {
    method: "POST",
    headers: { "content-type": "application/json", origin },
    body: JSON.stringify({}),
  });
  expect(ackRes.ok).toBe(true);
  await until(`document.querySelector('[data-ctl="status-health"]') === null`);
});

test("issues can be dismissed individually with × on /status", async () => {
  const origin = new URL(base).origin;
  await fetch(new URL("api/status/issues/ack", base), {
    method: "POST",
    headers: { "content-type": "application/json", origin },
    body: JSON.stringify({ all: true }),
  });
  await Bun.sleep(5);

  // Ingest errors from two distinct pages so two pills appear.
  for (const id of ["dismiss-p1", "dismiss-p2"]) {
    const res = await fetch(new URL(`api/pages/${id}/logs`, base), {
      method: "POST",
      headers: { "content-type": "application/json", origin },
      body: JSON.stringify({
        path: "/",
        items: [{ level: "error", source: "window", text: `err ${id}` }],
      }),
    });
    expect(res.ok).toBe(true);
  }

  await statusPage();
  await until(`document.querySelectorAll(".issue-pill").length === 2`);

  // Dismiss just the first pill using its × button.
  await js(
    `document.querySelector('.issue-dismiss[data-issue-id="page-error:dismiss-p1"]').click()`,
  );
  await until(`document.querySelectorAll(".issue-pill").length === 1`);
  expect(
    await js<string>(
      `document.querySelector(".issue-pill")?.dataset.issueId ?? ""`,
    ),
  ).toBe("page-error:dismiss-p2");

  // Dismiss the remaining pill with a.
  await press("a");
  await until(`document.querySelectorAll(".issue-pill").length === 0`);
  await until(`document.getElementById("issues-strip")?.hidden === true`);
});

test("confirm dialog cancels cleanly on n and / filters components on /status", async () => {
  await statusPage();
  await press("/");
  await type("alpha");
  await until(
    `document.querySelectorAll("#status-sections .comp-row").length === 1`,
  );
  expect(await text("#status-sections")).toContain("alpha");

  // Leave the search box keeping the "alpha" filter, select alpha, trigger Restart (R), and cancel with n.
  await press("RET");
  await press("n");
  await press("R");
  await until(`document.getElementById("status-confirm").open`);
  await press("n");
  await until(`!document.getElementById("status-confirm").open`);

  // Switch via C-x b buffer menu and confirm Status is listed.
  await press("C-x");
  await press("b");
  await until(`document.querySelector("#palette[open]") !== null`);
  await type("Status");
  expect(await text("#palette")).toContain(
    "Runtime components, health, and logs",
  );
  await press("ESC");
});

test("RET focuses inline log pane; arrow/M-</M-> move line selection while C-v/M-v only scroll", async () => {
  const logFile = join(
    session.dir,
    "ama-state",
    "sessions",
    session.name,
    "agents",
    "alpha",
    "runner.log",
  );
  const extra = Array.from(
    { length: 140 },
    (_, i) =>
      `2026-12-05T18:00:${String(i % 60).padStart(2, "0")}.000Z synthetic line ${String(i + 1).padStart(3, "0")} ${"x".repeat(40)}`,
  ).join("\n");
  await appendFile(logFile, `\n${extra}\n`);

  await statusPage();
  // Filter to alpha so pressing n selects alpha cleanly.
  await press("/");
  await type("alpha");
  await until(
    `document.querySelectorAll("#status-sections .comp-row").length === 1`,
  );
  await press("RET");
  await press("n");
  expect((await selected())[0]).toBe("ama:log:runner:local:alpha");

  // RET opens inline log pane and focuses .log-body.
  await press("RET");
  await until(
    `document.querySelectorAll("#status-detail .log-line").length >= 140`,
  );
  expect(
    await js<boolean>(
      `document.activeElement === document.querySelector("#status-detail .log-body")`,
    ),
  ).toBe(true);

  // M-< jumps to top and selects the first log line.
  await press("M-<");
  await until(
    `document.querySelector("#status-detail .log-body").scrollTop === 0`,
  );
  const firstUid = await js<string>(
    `document.querySelector("#status-detail .log-line.selected")?.dataset.uid ?? ""`,
  );
  expect(firstUid).toBeTruthy();

  // Arrow down / up move selected log line without moving the component list.
  await press("<down>");
  const secondUid = await js<string>(
    `document.querySelector("#status-detail .log-line.selected")?.dataset.uid ?? ""`,
  );
  expect(secondUid).not.toBe(firstUid);
  expect((await selected())[0]).toBe("ama:log:runner:local:alpha");
  await press("<up>");
  expect(
    await js<string>(
      `document.querySelector("#status-detail .log-line.selected")?.dataset.uid ?? ""`,
    ),
  ).toBe(firstUid);
  await press("<down>");
  expect(
    await js<string>(
      `document.querySelector("#status-detail .log-line.selected")?.dataset.uid ?? ""`,
    ),
  ).toBe(secondUid);

  // C-v scrolls down without changing the selected log line.
  const scrollBefore = await js<number>(
    `document.querySelector("#status-detail .log-body").scrollTop`,
  );
  await press("C-v");
  await until(
    `document.querySelector("#status-detail .log-body").scrollTop > ${scrollBefore}`,
  );
  const scrollAfterDown = await js<number>(
    `document.querySelector("#status-detail .log-body").scrollTop`,
  );
  expect(
    await js<string>(
      `document.querySelector("#status-detail .log-line.selected")?.dataset.uid ?? ""`,
    ),
  ).toBe(secondUid);

  // M-v scrolls back up without changing the selected log line.
  await press("M-v");
  await until(
    `document.querySelector("#status-detail .log-body").scrollTop < ${scrollAfterDown}`,
  );
  expect(
    await js<string>(
      `document.querySelector("#status-detail .log-line.selected")?.dataset.uid ?? ""`,
    ),
  ).toBe(secondUid);

  // M-> jumps to bottom and selects the last log line.
  await press("M->");
  const lastUid = await js<string>(
    `document.querySelector("#status-detail .log-line:last-child")?.dataset.uid ?? ""`,
  );
  expect(
    await js<string>(
      `document.querySelector("#status-detail .log-line.selected")?.dataset.uid ?? ""`,
    ),
  ).toBe(lastUid);

  // ESC returns focus to the component list while keeping the inline log open.
  await press("ESC");
  expect(
    await js<boolean>(
      `!document.getElementById("status-detail").hidden && !document.getElementById("status-detail").classList.contains("is-focused")`,
    ),
  ).toBe(true);

  // s-n steps from component list into inline log pane; s-p steps back to component list.
  await press("s-n");
  expect(
    await js<boolean>(
      `document.getElementById("status-detail").classList.contains("is-focused") && document.activeElement === document.querySelector("#status-detail .log-body")`,
    ),
  ).toBe(true);
  await press("s-p");
  expect(
    await js<boolean>(
      `!document.getElementById("status-detail").hidden && !document.getElementById("status-detail").classList.contains("is-focused")`,
    ),
  ).toBe(true);
  // s-f and s-b also step side-by-side between component list and inline log pane.
  await press("s-f");
  expect(
    await js<boolean>(
      `document.getElementById("status-detail").classList.contains("is-focused")`,
    ),
  ).toBe(true);
  await press("s-b");
  expect(
    await js<boolean>(
      `!document.getElementById("status-detail").classList.contains("is-focused")`,
    ),
  ).toBe(true);

  // Same behavior on standalone /status/log/... buffer: C-v/M-v scroll only.
  await load(new URL("status/log/runner/local/alpha", base).href);
  await until(
    `document.querySelectorAll(".status-log-page .log-line").length >= 140`,
  );
  expect(
    await js<boolean>(
      `document.activeElement === document.querySelector(".status-log-page .log-body")`,
    ),
  ).toBe(true);
  await press("M-<");
  await press("<down>");
  const standaloneSel = await js<string>(
    `document.querySelector(".status-log-page .log-line.selected")?.dataset.uid ?? ""`,
  );
  expect(standaloneSel).toBeTruthy();
  const sBefore = await js<number>(
    `document.querySelector(".status-log-page .log-body").scrollTop`,
  );
  await press("C-v");
  await until(
    `document.querySelector(".status-log-page .log-body").scrollTop > ${sBefore}`,
  );
  expect(
    await js<string>(
      `document.querySelector(".status-log-page .log-line.selected")?.dataset.uid ?? ""`,
    ),
  ).toBe(standaloneSel);
  const sAfter = await js<number>(
    `document.querySelector(".status-log-page .log-body").scrollTop`,
  );
  await press("M-v");
  await until(
    `document.querySelector(".status-log-page .log-body").scrollTop < ${sAfter}`,
  );
  expect(
    await js<string>(
      `document.querySelector(".status-log-page .log-line.selected")?.dataset.uid ?? ""`,
    ),
  ).toBe(standaloneSel);
});

test("C-SPC toggles log line region selection, C-x h selects all, C-g unselects, and w w copies selected or all lines", async () => {
  await load(new URL("status/log/runner/local/alpha", base).href);
  await until(
    `document.querySelectorAll(".status-log-page .log-line").length >= 140`,
  );

  // Stub clipboard.writeText to capture copied output deterministically.
  await js(`(() => {
    window.__copiedLog = "";
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: (t) => {
          window.__copiedLog = t;
          return Promise.resolve();
        },
      },
    });
  })()`);

  const totalLines = await js<number>(
    `document.querySelectorAll(".status-log-page .log-line").length`,
  );

  // Without a line selection, w w copies all visible lines.
  await press("w");
  await press("w");
  await until(`window.__copiedLog.length > 0`);
  expect(await js<number>(`window.__copiedLog.split("\\n").length`)).toBe(
    totalLines,
  );

  // Move to top, start region with C-SPC, extend 2 lines down (3 lines selected).
  await press("M-<");
  await press("C-SPC");
  expect(
    await js<number>(
      `document.querySelectorAll(".status-log-page .log-line.in-region").length`,
    ),
  ).toBe(1);
  await press("<down>");
  await press("<down>");
  expect(
    await js<number>(
      `document.querySelectorAll(".status-log-page .log-line.in-region").length`,
    ),
  ).toBe(3);

  // w w copies only the 3 selected lines.
  await js(`window.__copiedLog = ""`);
  await press("w");
  await press("w");
  await until(`window.__copiedLog.length > 0`);
  expect(await js<number>(`window.__copiedLog.split("\\n").length`)).toBe(3);

  // C-g clears the selection.
  await press("C-g");
  expect(
    await js<number>(
      `document.querySelectorAll(".status-log-page .log-line.in-region").length`,
    ),
  ).toBe(0);

  // C-x h selects all visible lines, and C-SPC toggles selection off.
  await press("C-x");
  await press("h");
  expect(
    await js<number>(
      `document.querySelectorAll(".status-log-page .log-line.in-region").length`,
    ),
  ).toBe(totalLines);
  await press("C-SPC");
  expect(
    await js<number>(
      `document.querySelectorAll(".status-log-page .log-line.in-region").length`,
    ),
  ).toBe(0);
});

test("browser back restores /status and /status/log/... selection, filter, focus, and scroll state", async () => {
  await statusPage();

  // Filter to alpha, select it, and open its inline log pane with RET.
  await press("/");
  await type("alpha");
  await until(
    `document.querySelectorAll("#status-sections .comp-row").length === 1`,
  );
  await press("RET");
  await press("n");
  expect((await selected())[0]).toBe("ama:log:runner:local:alpha");
  await press("RET");
  await until(
    `document.querySelectorAll("#status-detail .log-line").length >= 140`,
  );

  // Customize inline log state: wrap on, select a 3-line region, scroll down via C-v.
  await press("W");
  await press("M-<");
  await press("<down>");
  await press("C-SPC");
  await press("<down>");
  await press("<down>");
  await press("C-v");
  await until(
    `document.querySelector("#status-detail .log-body").scrollTop > 0`,
  );

  const beforeInline = await js<{
    scrollTop: number;
    wrap: boolean;
    paused: boolean;
    selectedText: string;
    regionTexts: string[];
  }>(`(() => ({
    scrollTop: document.querySelector("#status-detail .log-body").scrollTop,
    wrap: document.querySelector("#status-detail .log-body").classList.contains("wrap"),
    paused: document.querySelector('#status-detail [data-act="follow"]').classList.contains("is-paused"),
    selectedText: document.querySelector("#status-detail .log-line.selected .log-text")?.textContent ?? "",
    regionTexts: [...document.querySelectorAll("#status-detail .log-line.in-region .log-text")].map((el) => el.textContent ?? ""),
  }))()`);
  expect(beforeInline.scrollTop).toBeGreaterThan(0);
  expect(beforeInline.wrap).toBe(true);
  expect(beforeInline.regionTexts.length).toBe(3);

  // Click the runner's Open button to navigate to its conversation buffer.
  await js(
    `document.querySelector('#status-sections .comp-row[data-key="ama:log:runner:local:alpha"] button[data-act="open-agent"]').click()`,
  );
  await until(`location.pathname.startsWith("/agents/")`);

  // Navigate back with browser Back and verify /status + inline log state are restored.
  await js(`history.back()`);
  await until(`location.pathname === "/status"`);
  await until(
    `document.querySelectorAll("#status-detail .log-line").length >= 140`,
  );
  await until(
    `document.querySelectorAll("#status-detail .log-line.in-region").length === 3`,
  );
  await until(
    `document.querySelectorAll("#status-sections .comp-row").length === 1`,
  );

  const afterInline = await js<{
    search: string;
    selectedRow: string;
    detailFocused: boolean;
    bodyFocused: boolean;
    scrollTop: number;
    wrap: boolean;
    paused: boolean;
    selectedText: string;
    regionTexts: string[];
  }>(`(() => ({
    search: document.getElementById("status-search").value,
    selectedRow: document.querySelector('#status-sections .comp-row.selected')?.dataset.key ?? "",
    detailFocused: document.getElementById("status-detail").classList.contains("is-focused"),
    bodyFocused: document.activeElement === document.querySelector("#status-detail .log-body"),
    scrollTop: document.querySelector("#status-detail .log-body").scrollTop,
    wrap: document.querySelector("#status-detail .log-body").classList.contains("wrap"),
    paused: document.querySelector('#status-detail [data-act="follow"]').classList.contains("is-paused"),
    selectedText: document.querySelector("#status-detail .log-line.selected .log-text")?.textContent ?? "",
    regionTexts: [...document.querySelectorAll("#status-detail .log-line.in-region .log-text")].map((el) => el.textContent ?? ""),
  }))()`);

  expect(afterInline.search).toBe("alpha");
  expect(afterInline.selectedRow).toBe("ama:log:runner:local:alpha");
  expect(afterInline.detailFocused).toBe(true);
  expect(afterInline.bodyFocused).toBe(true);
  expect(afterInline.wrap).toBe(true);
  expect(afterInline.paused).toBe(beforeInline.paused);
  expect(afterInline.scrollTop).toBe(beforeInline.scrollTop);
  expect(afterInline.selectedText).toBe(beforeInline.selectedText);
  expect(afterInline.regionTexts).toEqual(beforeInline.regionTexts);

  // Also verify standalone /status/log/... restores region and scroll on browser Back.
  await load(new URL("status/log/runner/local/alpha", base).href);
  await until(
    `document.querySelectorAll(".status-log-page .log-line").length >= 140`,
  );
  await press("M-<");
  await press("C-SPC");
  await press("<down>");
  await press("<down>");
  await press("C-v");
  await until(
    `document.querySelector(".status-log-page .log-body").scrollTop > 0`,
  );
  const beforeStandalone = await js<{
    scrollTop: number;
    regionTexts: string[];
  }>(`(() => ({
    scrollTop: document.querySelector(".status-log-page .log-body").scrollTop,
    regionTexts: [...document.querySelectorAll(".status-log-page .log-line.in-region .log-text")].map((el) => el.textContent ?? ""),
  }))()`);
  expect(beforeStandalone.regionTexts.length).toBe(3);

  await press("q");
  await until(`location.pathname === "/status"`);
  await js(`history.back()`);
  await until(`location.pathname === "/status/log/runner/local/alpha"`);
  await until(
    `document.querySelectorAll(".status-log-page .log-line.in-region").length === 3`,
  );

  const afterStandalone = await js<{
    scrollTop: number;
    regionTexts: string[];
  }>(`(() => ({
    scrollTop: document.querySelector(".status-log-page .log-body").scrollTop,
    regionTexts: [...document.querySelectorAll(".status-log-page .log-line.in-region .log-text")].map((el) => el.textContent ?? ""),
  }))()`);
  expect(afterStandalone.scrollTop).toBe(beforeStandalone.scrollTop);
  expect(afterStandalone.regionTexts).toEqual(beforeStandalone.regionTexts);
});

test("C-M-, and C-M-. step log cursor through visible top, center, and bottom without scrolling", async () => {
  await load(new URL("status/log/runner/local/alpha", base).href);
  await until(
    `document.querySelectorAll(".status-log-page .log-line").length >= 140`,
  );
  // Scroll into the middle of the log.
  const scrollTop = await js<number>(`(() => {
    const body = document.querySelector(".status-log-page .log-body");
    body.scrollTop = Math.round((body.scrollHeight - body.clientHeight) / 2);
    return body.scrollTop;
  })()`);
  expect(scrollTop).toBeGreaterThan(0);

  const state = () =>
    js<{ scrollTop: number; index: number }>(`(() => {
      const body = document.querySelector(".status-log-page .log-body");
      const lines = [...document.querySelectorAll(".status-log-page .log-line")];
      const index = lines.findIndex((el) => el.classList.contains("selected"));
      return { scrollTop: body.scrollTop, index };
    })()`);

  // No selection yet: C-M-. selects top visible line, then center, then bottom, without scrolling.
  await press("C-M-.");
  const top = await state();
  expect(top.scrollTop).toBe(scrollTop);
  expect(top.index).toBeGreaterThan(0);

  await press("C-M-.");
  const center = await state();
  expect(center.scrollTop).toBe(scrollTop);
  expect(center.index).toBeGreaterThan(top.index);

  await press("C-M-.");
  const bottom = await state();
  expect(bottom.scrollTop).toBe(scrollTop);
  expect(bottom.index).toBeGreaterThan(center.index);

  // C-M-, steps back up: bottom -> center -> top, without scrolling.
  await press("C-M-,");
  expect(await state()).toEqual({ scrollTop, index: center.index });

  await press("C-M-,");
  expect(await state()).toEqual({ scrollTop, index: top.index });
});

test("/status renders system metrics capacity cards, 6 SVG charts, and interactive range/fold/load toggles", async () => {
  await statusPage();
  await until(
    `document.querySelectorAll("#metrics-cards .cap-card").length > 0 && document.querySelectorAll("#metrics-grid svg.m-chart").length === 6`,
  );

  // Switch time range to 15m and verify active button updates cleanly.
  await js(
    `document.querySelector('#metrics-ranges button[data-range="15m"]').click()`,
  );
  await until(
    `document.querySelector('#metrics-ranges button[data-range="15m"]').getAttribute("aria-pressed") === "true"`,
  );

  // Toggle Load chart between Per core and Raw.
  const beforeLoad = await text(
    '#metrics-grid [data-chart="load"] .chart-title',
  );
  expect(beforeLoad).toContain("Load / Core");
  await js(
    `document.querySelector('#metrics-grid button[data-act="toggle-load-mode"]').click()`,
  );
  await until(
    `document.querySelector('#metrics-grid [data-chart="load"] .chart-title').textContent !== ${JSON.stringify(beforeLoad)}`,
  );

  // Collapse and expand System Metrics section.
  await js(`document.getElementById("metrics-fold").click()`);
  await until(`document.getElementById("metrics-body").hidden === true`);
  await js(`document.getElementById("metrics-fold").click()`);
  await until(`document.getElementById("metrics-body").hidden === false`);

  // Keyboard shortcuts: →/←/0 cycle machines, 1..5 & +/- change range, TAB folds, t l toggles load mode, m opens picker.
  await press("<right>");
  await until(
    `document.querySelector('#machine-chips button[data-machine="all"]').getAttribute("aria-pressed") === "false"`,
  );
  await press("0");
  await until(
    `document.querySelector('#machine-chips button[data-machine="all"]').getAttribute("aria-pressed") === "true"`,
  );
  await press("<left>");
  await until(
    `document.querySelector('#machine-chips button[data-machine="all"]').getAttribute("aria-pressed") === "false"`,
  );
  await press("0");
  await until(
    `document.querySelector('#machine-chips button[data-machine="all"]').getAttribute("aria-pressed") === "true"`,
  );

  await press("5");
  await until(
    `document.querySelector('#metrics-ranges button[data-range="7d"]').getAttribute("aria-pressed") === "true"`,
  );
  await press("+");
  await until(
    `document.querySelector('#metrics-ranges button[data-range="24h"]').getAttribute("aria-pressed") === "true"`,
  );
  await press("-");
  await until(
    `document.querySelector('#metrics-ranges button[data-range="7d"]').getAttribute("aria-pressed") === "true"`,
  );
  await press("2");
  await until(
    `document.querySelector('#metrics-ranges button[data-range="1h"]').getAttribute("aria-pressed") === "true"`,
  );

  const loadBefore = await text(
    '#metrics-grid [data-chart="load"] .chart-title',
  );
  await press("t");
  await press("l");
  await until(
    `document.querySelector('#metrics-grid [data-chart="load"] .chart-title').textContent !== ${JSON.stringify(loadBefore)}`,
  );

  await press("TAB");
  await until(`document.getElementById("metrics-body").hidden === true`);
  await press("TAB");
  await until(`document.getElementById("metrics-body").hidden === false`);

  // m opens machine picker palette; ESC closes it cleanly.
  await press("m");
  await until(`document.querySelector("dialog.palette[open]") !== null`);
  await press("ESC");
  await until(`document.querySelector("dialog.palette[open]") === null`);

  // Scrolling down #status-ledger must stay put across live snapshot & metrics redraws.
  const beforeScroll = await js<number>(`(() => {
    const el = document.getElementById("status-ledger");
    el.scrollTop = Math.max(200, el.scrollHeight - el.clientHeight);
    return el.scrollTop;
  })()`);
  expect(beforeScroll).toBeGreaterThan(100);
  // Trigger both a manual refresh (g) and a live SSE poll tick (~3s) and verify zero upward jump.
  await press("g");
  await Bun.sleep(600);
  const afterRefresh = await js<number>(
    `document.getElementById("status-ledger").scrollTop`,
  );
  expect(afterRefresh).toBe(beforeScroll);
  await Bun.sleep(3200);
  const afterLiveTick = await js<number>(
    `document.getElementById("status-ledger").scrollTop`,
  );
  expect(afterLiveTick).toBe(beforeScroll);
});

test("clicking a metric chart opens the window-filling view and hovering highlights the closest polyline", async () => {
  await statusPage();
  await until(
    `document.querySelectorAll("#metrics-grid svg.m-chart path.line").length >= 6`,
  );

  // Hover over the Network chart (which has 2 lines: RX and TX in single-machine mode)
  // near the rightmost plotted sample, and verify tooltip + closest-line highlight appear.
  const hoverState = await js<{
    tipHidden: boolean;
    hasHighlight: boolean;
    highlightedLines: number;
    closestTipRows: number;
  }>(`(() => {
    const svg = document.querySelector('#metrics-grid .chart-card[data-chart="net"] svg.m-chart');
    const r = svg.getBoundingClientRect();
    svg.dispatchEvent(new PointerEvent("pointermove", {
      bubbles: true,
      clientX: r.right - 12,
      clientY: r.top + r.height * 0.5,
    }));
    const tip = document.querySelector(".metrics-tip");
    return {
      tipHidden: tip ? tip.hidden : true,
      hasHighlight: svg.classList.contains("has-highlight"),
      highlightedLines: svg.querySelectorAll(".line.is-highlighted").length,
      closestTipRows: document.querySelectorAll(".metrics-tip .row.is-closest").length,
    };
  })()`);
  expect(hoverState.tipHidden).toBe(false);
  expect(hoverState.hasHighlight).toBe(true);
  expect(hoverState.highlightedLines).toBe(1);
  expect(hoverState.closestTipRows).toBe(1);

  // Moving pointer out clears highlight and hides tooltip.
  const leaveState = await js<{
    tipHidden: boolean;
    hasHighlight: boolean;
    highlightedLines: number;
  }>(`(() => {
    const svg = document.querySelector('#metrics-grid .chart-card[data-chart="net"] svg.m-chart');
    svg.dispatchEvent(new PointerEvent("pointerleave", { bubbles: true }));
    const tip = document.querySelector(".metrics-tip");
    return {
      tipHidden: tip ? tip.hidden : true,
      hasHighlight: svg.classList.contains("has-highlight"),
      highlightedLines: svg.querySelectorAll(".line.is-highlighted").length,
    };
  })()`);
  expect(leaveState.tipHidden).toBe(true);
  expect(leaveState.hasHighlight).toBe(false);
  expect(leaveState.highlightedLines).toBe(0);

  // Measure the grid chart size, then click the CPU chart card to expand it.
  const gridRect = await js<{ width: number; height: number }>(`(() => {
    const r = document.querySelector('#metrics-grid .chart-card[data-chart="cpu"] svg.m-chart').getBoundingClientRect();
    return { width: r.width, height: r.height };
  })()`);

  await js(
    `document.querySelector('#metrics-grid .chart-card[data-chart="cpu"]').click()`,
  );
  await until(
    `document.getElementById("chart-expand-overlay")?.hidden === false && document.querySelector("#chart-expand-body svg.m-chart.is-expanded") !== null`,
  );

  // Expanded overlay must fill the window and preserve a landscape aspect ratio inside it.
  const expandedRect = await js<{
    width: number;
    height: number;
    overlayWidth: number;
    overlayHeight: number;
    windowWidth: number;
    windowHeight: number;
    selectedTab: string;
  }>(`(() => {
    const svg = document.querySelector("#chart-expand-body svg.m-chart.is-expanded");
    const r = svg.getBoundingClientRect();
    const ov = document.getElementById("chart-expand-overlay").getBoundingClientRect();
    const win = document.querySelector(".status-page").closest(".window").getBoundingClientRect();
    const tab = document.querySelector('#chart-expand-tabs .expand-tab[aria-selected="true"]');
    return {
      width: r.width,
      height: r.height,
      overlayWidth: ov.width,
      overlayHeight: ov.height,
      windowWidth: win.width,
      windowHeight: win.height,
      selectedTab: tab?.dataset.chart ?? "",
    };
  })()`);
  expect(expandedRect.selectedTab).toBe("cpu");
  expect(expandedRect.overlayWidth).toBeGreaterThanOrEqual(
    expandedRect.windowWidth - 2,
  );
  expect(expandedRect.overlayHeight).toBeGreaterThanOrEqual(
    expandedRect.windowHeight - 2,
  );
  expect(expandedRect.width).toBeGreaterThanOrEqual(gridRect.width);
  expect(expandedRect.height).toBeGreaterThan(gridRect.height * 1.5);
  const expandedRatio = expandedRect.width / expandedRect.height;
  expect(expandedRatio).toBeGreaterThanOrEqual(1.6);
  expect(expandedRatio).toBeLessThanOrEqual(2.85);

  // Switching to the Network tab inside the overlay works and supports closest-line hover.
  await js(
    `document.querySelector('#chart-expand-tabs .expand-tab[data-chart="net"]').click()`,
  );
  await until(
    `document.querySelector('#chart-expand-tabs .expand-tab[aria-selected="true"]')?.dataset.chart === "net"`,
  );
  const expandedHover = await js<{
    tipHidden: boolean;
    highlightedLines: number;
    closestTipRows: number;
  }>(`(() => {
    const svg = document.querySelector("#chart-expand-body svg.m-chart.is-expanded");
    const r = svg.getBoundingClientRect();
    svg.dispatchEvent(new PointerEvent("pointermove", {
      bubbles: true,
      clientX: r.right - 20,
      clientY: r.top + r.height * 0.5,
    }));
    const tip = document.querySelector(".metrics-tip");
    return {
      tipHidden: tip ? tip.hidden : true,
      highlightedLines: svg.querySelectorAll(".line.is-highlighted").length,
      closestTipRows: document.querySelectorAll(".metrics-tip .row.is-closest").length,
    };
  })()`);
  expect(expandedHover.tipHidden).toBe(false);
  expect(expandedHover.highlightedLines).toBe(1);
  expect(expandedHover.closestTipRows).toBe(1);

  // Keyboard time-range shortcuts still work while expanded.
  await press("3");
  await until(
    `document.querySelector('#chart-expand-ranges button[data-range="6h"]')?.getAttribute("aria-pressed") === "true"`,
  );

  // ESC closes the expanded view cleanly.
  await press("ESC");
  await until(
    `document.getElementById("chart-expand-overlay")?.hidden === true`,
  );

  // Re-open via the expand button and verify q also closes it.
  await js(
    `document.querySelector('#metrics-grid button[data-act="expand-chart"][data-chart="mem"]').click()`,
  );
  await until(
    `document.getElementById("chart-expand-overlay")?.hidden === false`,
  );
  await press("q");
  await until(
    `document.getElementById("chart-expand-overlay")?.hidden === true`,
  );
});
