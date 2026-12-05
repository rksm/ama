// Keyboard & UI check of the Internal Status & Logs page (/status and
// /status/log/...) in headless Chrome. `just keys` runs it with the other
// key checks once merged with the server's /api/status routes.

import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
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

  // Pop out into standalone /status/log/... buffer in other window with o.
  await press("o");
  await until(`document.querySelectorAll(".window").length === 2`);
  await until(`document.querySelector(".status-log-page") !== null`);
  expect(await js<string>("location.pathname")).toStartWith("/status/log/");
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
