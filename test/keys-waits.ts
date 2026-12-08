// Browser check of agents' waits (SCHEDULES.org, "Agent waits"): the
// overview's row, the conversation page's mode line and C-c w, the Close
// dialog's count, and the Recently closed entry of an agent that closed
// with a wait. Run it with `just keys ./test/keys-waits.ts`. With
// AMA_SHOTS=DIR, it saves a screenshot of each page into DIR.
//
// The waits are files in the session's waits folder, as `ama wait` writes
// them; no tick runs, so none fires. It stops only its own units.

import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { writeWhole } from "../src/runner/record.ts";
import { readWaits, type StoredWait, waitsDir } from "../src/runner/waits.ts";
import type { ClosedAgentsJson } from "../src/view/closed.ts";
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

/** Writes a wait of the agent, as `ama wait` does. */
async function addWait(
  over: Partial<StoredWait> & { id: string; agent: string },
) {
  const now = Date.now();
  const wait: StoredWait = {
    setAt: now - 600_000,
    by: now + 3 * 3_600_000,
    check: null,
    every: 120_000,
    prompt: "Look again.",
    nextCheck: now,
    fired: null,
    error: null,
    path: null,
    sent: null,
    ...over,
  };
  const dir = waitsDir(session.name, process.env);
  await mkdir(dir, { recursive: true });
  await writeWhole(join(dir, `${wait.id}.json`), wait);
}

async function shot(name: string): Promise<void> {
  const dir = process.env.AMA_SHOTS;
  if (!dir) return;
  const { data } = await cdp<{ data: string }>("Page.captureScreenshot", {
    format: "png",
  });
  await mkdir(dir, { recursive: true });
  await Bun.write(join(dir, `${name}.png`), Buffer.from(data, "base64"));
}

beforeAll(async () => {
  session.start();
  const workspace = await session.workspace("w1", "schedules");
  await session.agent("waiter", workspace, { name: "merge PR 12" });
  await session.agent("sleeper", workspace, { name: "deploy storm" });
  await addWait({
    id: "ci12ab",
    agent: "waiter",
    check: "gh pr checks 12 --required | grep -q pass",
    prompt: "CI of PR 12 has a result. Read it and go on with the merge.",
  });
  await addWait({
    id: "rem34c",
    agent: "waiter",
    by: Date.now() + 26 * 3_600_000,
    prompt: "Look at the deploy of storm.",
  });
  await addWait({
    id: "sl56de",
    agent: "sleeper",
    prompt: "Check that storm came back after the deploy.",
  });
  dashboard = await startTestDashboard(session);
  base = dashboard.url.href;
  await startChrome(join(session.dir, "chrome"), dashboard.url.origin);
  // Wide enough for the overview's column of the state and the next step.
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
}, 30_000);

const waitLines = (selector: string) =>
  js<string[]>(
    `[...document.querySelectorAll(${JSON.stringify(selector)})].map((e) => e.textContent)`,
  );

test("the overview's row shows each wait of its agent", async () => {
  await load(base);
  await until(`document.querySelectorAll("tr.agent .wait").length === 3`);
  const lines = await waitLines(`tr.agent[data-key$="waiter"] .wait`);
  expect(lines[0]).toMatch(
    /^waits until \d\d:\d\d: CI of PR 12 has a result\. Read it and go on with the merge\.$/,
  );
  expect(lines[1]).toMatch(/^waits until \w{3} \d+ \w{3}, \d\d:\d\d: Look at/);
  await shot("overview");
});

test("the conversation page's mode line shows the waits, and C-c w cancels one from a menu, then the last after a question", async () => {
  await load(new URL("agents/local/waiter", base).href);
  await until(`!document.getElementById("waits").hidden`);
  expect(await text("#waits")).toMatch(
    /^waits until \d\d:\d\d \(\+1\)CI of PR 12/,
  );
  await shot("conversation-head");
  await press("C-c w");
  await until(`document.querySelectorAll(".menu button").length === 2`);
  await shot("conversation-cancel-menu");
  // The first item has the focus: RET cancels the CI wait.
  await press("RET");
  await until(
    `document.getElementById("waits").textContent.startsWith("waits until") && !document.getElementById("waits").textContent.includes("+1")`,
  );
  expect((await readWaits(session.name, process.env)).map((w) => w.id)).toEqual(
    ["rem34c", "sl56de"],
  );
  await press("C-c w");
  await until(`document.querySelector("dialog.confirm[open]") !== null`);
  await shot("conversation-cancel-confirm");
  await press("y");
  await until(`document.getElementById("waits").hidden`);
  expect((await readWaits(session.name, process.env)).map((w) => w.id)).toEqual(
    ["sl56de"],
  );
});

test("the Close dialog counts the waits, which a close keeps and Recently closed shows", async () => {
  await load(new URL("agents/local/sleeper", base).href);
  await until(`!document.getElementById("waits").hidden`);
  // The mount puts the focus in the prompt box, where k is a letter.
  await until(`document.activeElement?.matches("#dock textarea")`);
  await press("ESC");
  await press("k");
  await until(`document.getElementById("close-dialog").open`);
  expect(await text("#close-waits")).toBe(
    "It has 1 open wait, which stays: when a wait fires, ama resumes its agent and prompts it.",
  );
  await shot("close-dialog");
  await press("y");
  await waitFor(async () => {
    const res = await fetch(new URL("api/closed", base));
    const { entries } = (await res.json()) as ClosedAgentsJson;
    return entries.some((e) => e.agentId === "sleeper" && e.waits.length > 0);
  }, "the closed agent's entry with its wait");
  await load(new URL("closed", base).href);
  await until(`document.querySelector("tr.agent .wait") !== null`);
  expect(await waitLines("tr.agent .wait")).toEqual([
    expect.stringMatching(/^waits until \d\d:\d\d: Check that storm came back/),
  ]);
  await shot("closed-list");
  // The closed agent's page shows it too, and C-c w cancels it there.
  await load(new URL("closed/local/sleeper", base).href);
  await until(`!document.getElementById("waits").hidden`);
  await shot("closed-conversation-head");
  await press("C-c w");
  await until(`document.querySelector("dialog.confirm[open]") !== null`);
  await press("y");
  await until(`document.getElementById("waits").hidden`);
  expect(await readWaits(session.name, process.env)).toEqual([]);
});
