// Browser check of Keep cache warm (BRIEF.org, "Keep cache warm"):
// W / C-c W on overview and conversation page, Keep cache warm dialog (presets,
// duration input, live estimate, Stop), green pill & mode-line segment, and
// warnings on unsupported harnesses, models and agents without a warm cache.
// Run it with `just keys ./test/keys-keep-warm.ts`.

import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { join } from "node:path";
import { codexLife } from "../src/conversation/cache.ts";
import { agentDir, sessionPaths } from "../src/runner/paths.ts";
import { readRecord, writeRecord } from "../src/runner/record.ts";
import {
  UNSUPPORTED_CODEX_KEEP_WARM,
  UNSUPPORTED_KEEP_WARM,
} from "../src/view/keep-warm.ts";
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
  const workspace = await session.workspace("w1", "warming");
  await session.agent("fresh", workspace, { name: "fresh claude" });

  // Give the fake runners a warm cache so they can accept a schedule. The
  // dashboard reads the harness and model under test from their records.
  for (const [id, name, harness, model] of [
    ["warm", "warm claude", "claude", "claude-opus-4-8"],
    ["pi", "pi worker", "pi", "openai/gpt-6.3-astra"],
    ["luna", "luna worker", "codex", "gpt-6-luna"],
  ] as const) {
    await session.agent(id, workspace, { name });
    await session.prompt(id, "hi");
    const dir = agentDir(paths, id);
    await waitFor(async () => {
      const rec = await readRecord(dir);
      return rec?.activity === "idle" && rec.cache !== undefined;
    }, `${id} first turn`);
    const rec = await readRecord(dir);
    if (!rec) throw new Error(`missing ${id} record`);
    await writeRecord(dir, {
      ...rec,
      rev: rec.rev + 1,
      harness,
      model,
      cache: {
        at: Date.now(),
        prompt: 120_000,
        read: 118_000,
        life: harness === "codex" ? codexLife(model) : 3600,
        estimated: harness === "codex",
      },
    });
  }

  // A fake runner would overwrite the edited harness on the first schedule
  // change. Replay a Codex turn so the runner keeps reporting Astra's cadence.
  await session.ama(
    [
      "agent",
      "start",
      "--id",
      "astra",
      "--name",
      "astra worker",
      "--workspace",
      workspace,
      "--folder",
      session.dir,
      "--model",
      "gpt-6.3-astra",
      "--profile",
      "-",
    ],
    JSON.stringify({
      harness: "codex",
      name: "codex",
      command: process.execPath,
      args: [
        new URL("../src/runner/codex-replay.ts", import.meta.url).pathname,
        new URL(
          "../src/runner/fixtures/codex/new-thread.jsonl",
          import.meta.url,
        ).pathname,
      ],
      env: { CODEX_HOME: join(session.dir, "codex") },
    }),
  );
  await session.prompt("astra", "hi");
  await waitFor(async () => {
    const record = await readRecord(agentDir(paths, "astra"));
    return record?.activity === "idle" && record.cache !== undefined;
  }, "Astra first turn");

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

async function expectRefusal(id: string, hours: number, message: string) {
  const res = await fetch(`${base}api/agents/local/${id}/keep-warm`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: new URL(base).origin,
    },
    body: JSON.stringify({ until: Date.now() + hours * 3_600_000 }),
  });
  expect(res.status).toBe(400);
  expect((await res.json()).error).toBe(message);
}

test("W and HTTP refuse Pi and non-Astra Codex, and W warns without a warm cache", async () => {
  await load(base);
  for (const [id, message] of [
    ["pi", UNSUPPORTED_KEEP_WARM],
    ["luna", UNSUPPORTED_CODEX_KEEP_WARM],
  ] as const) {
    await selectAgentRow(`${id} worker`);
    await press("W");
    await until(
      `document.querySelector('#echo')?.textContent.includes(${JSON.stringify(message)})`,
    );
    expect(
      await js<boolean>("document.querySelector('#keep-warm-dialog')?.open"),
    ).toBe(false);
    await expectRefusal(id, 1, message);
  }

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

test("Codex Astra accepts 4h, shows the next refresh and restores Claude presets on switching", async () => {
  const presets = () =>
    js<string[]>(
      "[...document.querySelectorAll('.keep-warm-preset')].map(b => b.textContent)",
    );
  await load(base);
  await selectAgentRow("astra worker");
  await press("W");
  await until("document.querySelector('#keep-warm-dialog')?.open");
  expect(await presets()).toEqual(["1h", "2h", "3h", "4h"]);
  expect(await text("#keep-warm-status")).toContain(
    "is estimated warm until ~",
  );
  expect(await text("#keep-warm-hint")).toContain("4 refreshes");
  await type("5h");
  expect(await text("#keep-warm-hint")).toContain("up to 4h");
  await press("RET");
  expect(await text("#keep-warm-error")).toContain("at most 4 hours");
  await expectRefusal(
    "astra",
    5,
    "keep-warm on Codex can be set for at most 4 hours at once",
  );
  await js(
    `document.querySelector('#keep-warm-dialog button[data-preset="4h"]')?.click()`,
  );
  await until("!document.querySelector('#keep-warm-dialog')?.open");
  await until(
    "document.querySelector('#echo')?.textContent.includes('Keeping astra worker warm until') && document.querySelector('#echo').textContent.includes('(4h)')",
  );

  const dir = agentDir(sessionPaths(session.name, process.env), "astra");
  const record = await readRecord(dir);
  if (!record?.cache) throw new Error("missing Astra cache");
  // Bun tests use UTC. Check the clock in the browser's time zone.
  const next = await js<string>(
    `new Date(${record.cache.at + 50 * 60_000}).toLocaleTimeString("en-GB", {hour: "2-digit", minute: "2-digit"})`,
  );
  const pill = '.cache-pill.keeping[data-pane="astra"]';
  await until(
    `document.querySelector('${pill}')?.title.includes('next refresh around ${next}')`,
  );
  expect(await text(pill)).toMatch(/^warm → /);

  await selectAgentRow("warm claude");
  await press("W");
  await until("document.querySelector('#keep-warm-dialog')?.open");
  expect(await presets()).toEqual(["2h", "4h", "8h", "12h"]);
  await press("C-g");

  await load(`${base}agents/local/astra`);
  await until(
    `document.querySelector('#cache.cache-keeping')?.title.includes('next refresh around ${next}')`,
  );
  await js("document.querySelector('#cache')?.click()");
  await until("document.querySelector('#keep-warm-dialog')?.open");
  await js("document.querySelector('#keep-warm-stop')?.click()");
  await until(
    "document.querySelector('#echo')?.textContent.includes('Stopped keeping astra worker warm')",
  );
  await until(
    "!document.querySelector('#cache')?.classList.contains('cache-keeping')",
  );
  expect((await readRecord(dir))?.keepWarm).toBeUndefined();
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
