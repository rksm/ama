// Browser check of inter-agent communication policies (BRIEF.org, "Communication policies"):
// - Overview row clickable policy pill (shown only when a policy is active)
// - Live edit modal (#policy-dialog) with presets, cooldown status, wait-pruning preview, Save, and Clear all
// - Conversation page clickable #policy mode-line segment
// - Collapsible Communication policy section inside the Start Agent dialog (#start-dialog)
// Run it with `just keys ./test/keys-policy.ts`.

import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { agentDir, sessionPaths } from "../src/runner/paths.ts";
import { readRecord, writeWhole } from "../src/runner/record.ts";
import { waitsDir } from "../src/runner/waits.ts";
import {
  cdp,
  js,
  load,
  press,
  startChrome,
  startTestDashboard,
  stopChrome,
  text,
  until,
} from "./browser.ts";
import { CHECK_MS, fakeSession, waitFor } from "./fake-session.ts";

const session = fakeSession("keys");
setDefaultTimeout(CHECK_MS);

let dashboard: Awaited<ReturnType<typeof startTestDashboard>> | undefined;
let base = "";

beforeAll(async () => {
  session.start();
  const workspace = await session.workspace("w1", "policy-test");
  await session.agent("lead", workspace, { name: "lead agent" });
  await session.agent("auditor", workspace, { name: "auditor agent" });

  // Give auditor an initial policy and a short-interval active wait so we can
  // verify both the overview pill and the wait-pruning preview in #policy-dialog.
  await session.ama([
    "agent",
    "policy",
    "auditor",
    "--allow-prompt",
    "lead",
    "--prompt-cooldown",
    "30m",
    "--no-steer",
  ]);
  const dir = waitsDir(session.name, process.env);
  await mkdir(dir, { recursive: true });
  const now = Date.now();
  await writeWhole(join(dir, "wshort.json"), {
    id: "wshort",
    agent: "auditor",
    setAt: now,
    by: now + 3_600_000,
    check: "false",
    every: 120_000,
    prompt: "fast poll",
    nextCheck: now + 120_000,
    fired: null,
    error: null,
    path: null,
    sent: null,
  });

  dashboard = await startTestDashboard(session);
  base = dashboard.url.href;
  await startChrome(join(session.dir, "chrome"), dashboard.url.origin);
  await cdp("Emulation.setDeviceMetricsOverride", {
    width: 1400,
    height: 800,
    deviceScaleFactor: 1,
    mobile: false,
  });
}, 60_000);

afterAll(async () => {
  await stopChrome();
  await dashboard?.stop();
  await session.stop();
});

test("overview shows policy pill only for restricted agents and #policy-dialog edits live with wait-pruning preview", async () => {
  await load(base);
  await until(
    `document.querySelector('button.policy-pill[data-pane="auditor"]') !== null`,
  );
  expect(
    await js<boolean>(
      `document.querySelector('button.policy-pill[data-pane="lead"]') === null`,
    ),
  ).toBe(true);
  expect(await text('button.policy-pill[data-pane="auditor"]')).toContain(
    "30m",
  );

  // Click the policy pill to open #policy-dialog
  await js(
    `document.querySelector('button.policy-pill[data-pane="auditor"]')?.click()`,
  );
  await until("Boolean(document.querySelector('#policy-dialog')?.open)");
  expect(
    await js<string>(
      `document.querySelector('#policy-edit-allow-prompt')?.value`,
    ),
  ).toBe("lead");
  expect(
    await js<string>(
      `document.querySelector('#policy-edit-prompt-cooldown')?.value`,
    ),
  ).toBe("30m");
  expect(
    await js<string>(
      `document.querySelector('#policy-edit-allow-steer-mode')?.value`,
    ),
  ).toBe("deny");

  // Set minWaitInterval to 30m: wait-pruning preview should warn about wshort!
  await js(`(() => {
    const el = document.querySelector('#policy-edit-min-wait-interval');
    el.value = '30m';
    el.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await until("!document.querySelector('#policy-wait-preview')?.hidden");
  expect(await text("#policy-wait-preview")).toContain("wshort");

  // Save the tightened policy -> closes modal and prunes wshort
  await js(
    `document.querySelector('#policy-dialog button[value="save"]')?.click()`,
  );
  await until("!document.querySelector('#policy-dialog')?.open");

  const paths = sessionPaths(session.name, process.env);
  await waitFor(async () => {
    const rec = await readRecord(agentDir(paths, "auditor"));
    return rec?.policy?.minWaitInterval === 30 * 60_000;
  }, "auditor minWaitInterval saved");
});

test("conversation page shows clickable #policy segment and Clear all removes policy", async () => {
  await load(`${base}agents/local/auditor`);
  await until(
    "Boolean(document.querySelector('#policy')) && !document.querySelector('#policy').hidden",
  );
  expect(await text("#policy")).toContain("30m");

  // Click #policy segment -> opens #policy-dialog
  await js(`document.querySelector('#policy')?.click()`);
  await until("Boolean(document.querySelector('#policy-dialog')?.open)");
  expect(
    await js<boolean>(
      "Boolean(document.querySelector('#policy-clear')?.hidden)",
    ),
  ).toBe(false);

  // Regression: Steer Cooldown mode rejects non-duration values like "false", "true", "off"
  for (const bad of ["false", "true", "off"]) {
    await js(`(() => {
      const mode = document.querySelector('#policy-edit-allow-steer-mode');
      mode.value = 'cooldown';
      mode.dispatchEvent(new Event('change', { bubbles: true }));
      const dur = document.querySelector('#policy-edit-allow-steer-dur');
      dur.value = ${JSON.stringify(bad)};
      dur.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('#policy-dialog button[value="save"]')?.click();
    })()`);
    await until("!document.querySelector('#policy-edit-error')?.hidden");
    expect(
      await js<boolean>(
        "Boolean(document.querySelector('#policy-dialog')?.open)",
      ),
    ).toBe(true);
  }

  // Valid steer cooldown saves cleanly
  await js(`(() => {
    const dur = document.querySelector('#policy-edit-allow-steer-dur');
    dur.value = '2h';
    dur.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('#policy-dialog button[value="save"]')?.click();
  })()`);
  await until("!document.querySelector('#policy-dialog')?.open");

  const paths = sessionPaths(session.name, process.env);
  await waitFor(async () => {
    const rec = await readRecord(agentDir(paths, "auditor"));
    return rec?.policy?.allowSteer === 2 * 3_600_000;
  }, "auditor allowSteer 2h saved");

  // Re-open and click Clear all -> removes policy and hides #policy segment
  await js(`document.querySelector('#policy')?.click()`);
  await until("Boolean(document.querySelector('#policy-dialog')?.open)");
  await js(`document.querySelector('#policy-clear')?.click()`);
  await until("!document.querySelector('#policy-dialog')?.open");
  await until("Boolean(document.querySelector('#policy')?.hidden)");

  const rec = await readRecord(agentDir(paths, "auditor"));
  expect(rec?.policy).toBeUndefined();
});

test("Start Agent dialog collapsible policy section starts an agent with the chosen policy", async () => {
  await load(base);
  await until(
    `[...document.querySelectorAll("tr[data-key]")].some(r => r.textContent?.includes("lead agent"))`,
  );
  // Select lead agent row and press 'a' to open Start Agent dialog in its workspace
  await js(`(() => {
    const row = [...document.querySelectorAll("tr[data-key]")].find(r => r.textContent?.includes("lead agent"));
    row?.querySelector("td.pane")?.click();
  })()`);
  await press("a");
  await until("Boolean(document.querySelector('#start-dialog')?.open)");

  // Expand Communication policy <details> and click Digest auditor preset
  await js(`(() => {
    const details = document.querySelector('#start-policy-details');
    details.open = true;
    details.querySelector('button[data-preset="auditor"]')?.click();
    const out = document.querySelector('#start-policy-allow-prompt');
    out.value = 'lead';
    out.dispatchEvent(new Event('input', { bubbles: true }));
    const name = document.querySelector('#start-tab');
    name.value = 'scoped-auditor';
  })()`);

  expect(await text("#start-policy-summary")).toContain("5 rules");

  // Submit the first profile button (fake)
  await js(
    `document.querySelector('#start-profiles button[type="submit"]')?.click()`,
  );
  await until("!document.querySelector('#start-dialog')?.open");

  // Wait for the new agent to show up with its policy badge on the overview or conversation page
  await until(
    `Boolean(document.querySelector('#policy') && !document.querySelector('#policy').hidden) || Boolean([...document.querySelectorAll('button.policy-pill')].length > 0)`,
  );
});
