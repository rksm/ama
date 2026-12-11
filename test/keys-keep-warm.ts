// Browser check of Keep cache warm (BRIEF.org, "Keep cache warm"):
// W / C-c W on overview and conversation page, Keep cache warm dialog (presets,
// duration input, live estimate, Stop), green pill & mode-line segment, and
// warning on unsupported harnesses (Codex) and agents without a warm cache.
// Run it with `just keys ./test/keys-keep-warm.ts`.

import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { join } from "node:path";
import { agentDir, sessionPaths } from "../src/runner/paths.ts";
import { readRecord, writeRecord } from "../src/runner/record.ts";
import { UNSUPPORTED_KEEP_WARM } from "../src/view/keep-warm.ts";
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
  const paths = sessionPaths(session.name, process.env);
  const workspace = await session.workspace("w1", "warming");
  await session.agent("warm", workspace, { name: "warm claude" });
  await session.agent("fresh", workspace, { name: "fresh claude" });
  await session.agent("other", workspace, { name: "codex worker" });

  // Give `warm` one turn so it has a warm 1h cache.
  await session.prompt("warm", "hi");
  await waitFor(async () => {
    const rec = await readRecord(agentDir(paths, "warm"));
    return (
      rec !== null &&
      rec.turns === 1 &&
      rec.activity === "idle" &&
      rec.cache !== undefined
    );
  }, "warm agent first turn");

  // Mark `other` as a Codex agent with a warm cache so we test the harness warning.
  const otherDir = agentDir(paths, "other");
  const otherRec = await readRecord(otherDir);
  if (!otherRec) throw new Error("missing other record");
  await writeRecord(otherDir, {
    ...otherRec,
    rev: otherRec.rev + 1,
    harness: "codex",
    cache: { at: Date.now(), prompt: 120_000, read: 118_000, life: 3600 },
  });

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

async function selectAgentRow(name: string): Promise<void> {
  await until(
    `[...document.querySelectorAll("tr[data-key]")].some(r => r.textContent?.includes(${JSON.stringify(name)}))`,
  );
  await js(`(() => {
    const rows = [...document.querySelectorAll("tr[data-key]")];
    const row = rows.find(r => r.textContent?.includes(${JSON.stringify(name)}));
    row?.querySelector("td.pane")?.click();
  })()`);
}

test("W warns on unsupported harness and on agent without a warm cache", async () => {
  await load(base);

  // Unsupported harness (Codex): warns in echo area and does not open dialog.
  await selectAgentRow("codex worker");
  await press("W");
  await until(
    `(document.querySelector('#echo')?.textContent ?? '').includes(${JSON.stringify(UNSUPPORTED_KEEP_WARM)})`,
  );
  expect(
    await js<boolean>(
      "Boolean(document.querySelector('#keep-warm-dialog')?.open)",
    ),
  ).toBe(false);

  // HTTP route also rejects non-Claude harness directly.
  const res = await fetch(`${base}api/agents/local/other/keep-warm`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: new URL(base).origin,
    },
    body: JSON.stringify({ until: Date.now() + 3_600_000 }),
  });
  expect(res.status).toBe(400);
  expect((await res.json()).error).toBe(UNSUPPORTED_KEEP_WARM);

  // Agent without a warm cache yet: warns without opening dialog.
  await selectAgentRow("fresh claude");
  await press("W");
  await until(
    `(document.querySelector('#echo')?.textContent ?? '').includes('no warm prompt cache')`,
  );
  expect(
    await js<boolean>(
      "Boolean(document.querySelector('#keep-warm-dialog')?.open)",
    ),
  ).toBe(false);
});

test("W opens Keep cache warm dialog, sets schedule, updates overview pill and conversation mode line, and stops cleanly", async () => {
  await load(base);

  await selectAgentRow("warm claude");
  await press("W");
  await until("Boolean(document.querySelector('#keep-warm-dialog')?.open)");
  expect(await text("#keep-warm-title")).toContain("warm claude");
  expect(await text("#keep-warm-hint")).toContain("refresh");
  expect(
    await js<boolean>(
      "Boolean(document.querySelector('#keep-warm-stop')?.hidden)",
    ),
  ).toBe(true);

  // Click the 4h preset button to activate keep-warm.
  await js(
    `document.querySelector('#keep-warm-dialog button[data-preset="4h"]')?.click()`,
  );
  await until("!document.querySelector('#keep-warm-dialog')?.open");
  await until(
    `(document.querySelector('#echo')?.textContent ?? '').includes('Keeping warm claude warm until')`,
  );

  // Overview shows the green keeping pill (even without t C).
  await until(
    `(document.querySelector('.cache-pill.keeping')?.textContent ?? '').startsWith('warm → ')`,
  );

  // Open conversation page and verify mode-line segment shows keeping state.
  await load(`${base}agents/local/warm`);
  await until(
    `(document.querySelector('#cache.cache-keeping')?.textContent ?? '').includes('warm')`,
  );
  expect(await text("#cache")).toContain("→");

  // C-c W works from inside the prompt box (panel focus) and shows the Stop button.
  await js("document.querySelector('.agent-panel textarea')?.focus()");
  await press("C-c");
  await press("W");
  await until("Boolean(document.querySelector('#keep-warm-dialog')?.open)");
  expect(
    await js<boolean>(
      "Boolean(document.querySelector('#keep-warm-stop')?.hidden)",
    ),
  ).toBe(false);

  // Stop keeping warm via the Stop button.
  await js("document.querySelector('#keep-warm-stop')?.click()");
  await until("!document.querySelector('#keep-warm-dialog')?.open");
  await until(
    `(document.querySelector('#echo')?.textContent ?? '').includes('Stopped keeping warm claude warm')`,
  );
  await until(
    `!document.querySelector('#cache')?.classList.contains('cache-keeping')`,
  );
});
