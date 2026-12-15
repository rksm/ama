// Browser check of the compact window (BRIEF.org, "The compact window"): a
// click on a Claude agent's context segment opens the dialog, a bad window
// shows its error, a preset queues Claude's /autocompact with plain tokens,
// and another harness's context segment takes no click.
// Run it with `just keys ./test/keys-compact-window.ts`.

import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { join } from "node:path";
import { agentDir, sessionPaths } from "../src/runner/paths.ts";
import { readRecord, writeRecord } from "../src/runner/record.ts";
import {
  cdp,
  js,
  load,
  press,
  startChrome,
  startTestDashboard,
  stopChrome,
  text,
  type,
  until,
} from "./browser.ts";
import { CHECK_MS, fakeSession, waitFor } from "./fake-session.ts";

const session = fakeSession("keys");
setDefaultTimeout(CHECK_MS);

let dashboard: Awaited<ReturnType<typeof startTestDashboard>> | undefined;
let base = "";

beforeAll(async () => {
  session.start();
  const paths = sessionPaths(session.name, process.env);
  const workspace = await session.workspace("w1", "compacting");
  for (const [id, harness] of [
    ["claude", "claude"],
    ["codex", "codex"],
  ] as const) {
    await session.agent(id, workspace, { name: `${id} agent` });
    await session.prompt(id, "hi");
    const dir = agentDir(paths, id);
    await waitFor(
      async () => (await readRecord(dir))?.activity === "idle",
      `${id} first turn`,
    );
    const record = await readRecord(dir);
    if (!record) throw new Error(`missing ${id} record`);
    // The dashboard takes the harness and the context from the record.
    await writeRecord(dir, {
      ...record,
      rev: record.rev + 1,
      harness,
      context: { tokens: 120_000, window: 1_000_000 },
    });
  }
  dashboard = await startTestDashboard(session);
  base = dashboard.url.href;
  await startChrome(join(session.dir, "chrome"), dashboard.url.origin);
  await cdp("Emulation.setDeviceMetricsOverride", {
    width: 1400,
    height: 700,
    deviceScaleFactor: 1,
    mobile: false,
  });
}, 60_000);

afterAll(async () => {
  await stopChrome();
  await dashboard?.stop();
  await session.stop();
});

/** The texts of the prompts that the page sends from now on. */
const SENT = `(() => {
  window.sentPrompts = [];
  const fetch = window.fetch;
  window.fetch = (url, init) => {
    if (String(url).endsWith("/prompt")) {
      window.sentPrompts.push(JSON.parse(init.body).text);
    }
    return fetch(url, init);
  };
})()`;

test("a click on a Claude agent's context segment sets its window with /autocompact", async () => {
  await load(`${base}agents/local/claude`);
  await until("document.querySelector('#context')?.hidden === false");
  expect(await js<boolean>("document.querySelector('#context').disabled")).toBe(
    false,
  );
  await js(SENT);
  await js("document.querySelector('#context').click()");
  await until("document.querySelector('#compact-window-dialog')?.open");
  expect(await text("#compact-window-title")).toContain("claude agent");
  expect(await text("#compact-window-status")).toContain(
    "Claude compacts near 1000k tokens; the context holds 120k.",
  );
  expect(
    await js<string>("document.querySelector('#compact-window-input').value"),
  ).toBe("1000k");

  await type("50k");
  await press("RET");
  await until(
    "document.querySelector('#compact-window-error')?.hidden === false",
  );
  expect(await text("#compact-window-error")).toBe(
    "Claude takes a window of at least 100k tokens",
  );
  expect(
    await js<boolean>("document.querySelector('#compact-window-dialog').open"),
  ).toBe(true);

  await js(
    `document.querySelector('#compact-window-dialog button[data-preset="300k"]').click()`,
  );
  await until("!document.querySelector('#compact-window-dialog')?.open");
  await until("window.sentPrompts.length === 1");
  expect(await js<string[]>("window.sentPrompts")).toEqual([
    "/autocompact 300000",
  ]);
  await until(
    "(document.querySelector('#echo')?.textContent ?? '').includes('Sent /autocompact 300000')",
  );
});

test("another harness's context segment takes no click", async () => {
  await load(`${base}agents/local/codex`);
  await until("document.querySelector('#context')?.hidden === false");
  expect(await js<boolean>("document.querySelector('#context').disabled")).toBe(
    true,
  );
});
