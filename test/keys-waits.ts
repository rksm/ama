// Browser check of agents' waits (BRIEF.org, "Agent waits"): the
// overview's row, the conversation page's mode line and C-c w, the Close
// dialog's count, the Recently closed entry of an agent that closed with a
// wait, and the close of a scratch agent, which ends its waits with its
// folder (S28). Run it with `just keys ./test/keys-waits.ts`. With
// AMA_SHOTS=DIR, it saves a screenshot of each page into DIR.
//
// The waits are files in the session's waits folder, as `ama wait` writes
// them; no tick runs, so none fires. It stops only its own units.

import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync } from "node:fs";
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
const scratchFolder = join(session.dir, "scratch", "tmp");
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
  // A scratch agent: its folder is <scratch-dir>/<id>.
  await Bun.write(
    join(session.dir, "config.yaml"),
    `scratch-dir: ${JSON.stringify(join(session.dir, "scratch"))}\n`,
  );
  await mkdir(scratchFolder, { recursive: true });
  await session.agent("tmp", workspace, {
    name: "quick question",
    folder: scratchFolder,
  });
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
    id: "tmp78f",
    agent: "tmp",
    prompt: "Look at the answer of the build.",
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

test("the overview's row shows a compact wait pill with every wait in its title, and the mode line counts the agents with one", async () => {
  await load(base);
  await until(`document.querySelectorAll("tr.agent .wait").length === 3`);
  const pill = await js<{ text: string; title: string }>(
    `(() => { const el = document.querySelector('tr.agent[data-key$="waiter"] .wait'); return { text: el?.textContent ?? "", title: el?.title ?? "" }; })()`,
  );
  expect(pill.text).toMatch(/^until (\w{3} \d+ \w{3}, )?\d\d:\d\d \+1$/);
  expect(pill.title).toContain(
    "CI of PR 12 has a result. Read it and go on with the merge.",
  );
  expect(pill.title).toContain("Look at");
  expect(await text('[data-ctl="waits"]')).toBe("3 waiting");
  await shot("overview");
});

test("a one-line row shows the soonest wait in place of the work, and the mode line's toggle shows only the agents with a wait", async () => {
  await load(base);
  await until(`document.querySelectorAll("tr.agent .wait").length === 3`);
  const lead = `tr.agent[data-key$="waiter"] td.text .wait-lead`;
  expect(await text(lead)).toMatch(/^(\w{3} )?\d\d:\d\d \+1$/);
  expect(await text(`tr.agent[data-key$="waiter"] td.text`)).toContain(
    "CI of PR 12 has a result",
  );
  await press("t c");
  await until(
    `document.querySelector('tr.compact[data-key$="waiter"] .what .wait-lead') !== null`,
  );
  await press("t c");
  // The toggle is a filter, with its chip and its word in the URL.
  await js(`document.querySelector('[data-ctl="waits"]').click()`);
  await until(`location.search.includes("waits=only")`);
  expect(await text('[data-ctl="remove-waits"]')).toBe("×");
  await press("t W");
  await until(`!location.search.includes("waits=only")`);
});

test("the conversation page's mode line shows the waits, and C-c w lists them in a menu, whose pick cancels one after a question", async () => {
  await load(new URL("agents/local/waiter", base).href);
  await until(`!document.getElementById("waits").hidden`);
  expect(await text("#waits")).toMatch(
    /^waits until (\w{3} \d+ \w{3}, )?\d\d:\d\d \(\+1\)CI of PR 12/,
  );
  await shot("conversation-head");
  await press("C-c w");
  await until(`document.querySelectorAll(".menu button").length === 2`);
  await shot("conversation-cancel-menu");
  // The first item has the focus: RET picks the CI wait, y cancels it.
  await press("RET");
  await until(`document.querySelector("dialog.confirm[open]") !== null`);
  await shot("conversation-cancel-confirm");
  await press("y");
  await until(
    `document.getElementById("waits").textContent.startsWith("waits until") && !document.getElementById("waits").textContent.includes("+1")`,
  );
  expect(
    (await readWaits(session.name, process.env)).map((w) => w.id).sort(),
  ).toEqual(["rem34c", "sl56de", "tmp78f"]);
  // The last wait shows in a menu too.
  await press("C-c w");
  await until(`document.querySelectorAll(".menu button").length === 1`);
  await press("RET");
  await until(`document.querySelector("dialog.confirm[open]") !== null`);
  await press("y");
  await until(`document.getElementById("waits").hidden`);
  expect(
    (await readWaits(session.name, process.env)).map((w) => w.id).sort(),
  ).toEqual(["sl56de", "tmp78f"]);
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
    expect.stringMatching(
      /^waits until (\w{3} \d+ \w{3}, )?\d\d:\d\d: Check that storm came back/,
    ),
  ]);
  await shot("closed-list");
  // The closed agent's page shows it too, and C-c w cancels it there.
  await load(new URL("closed/local/sleeper", base).href);
  await until(`!document.getElementById("waits").hidden`);
  await shot("closed-conversation-head");
  await press("C-c w");
  await until(`document.querySelectorAll(".menu button").length === 1`);
  await press("RET");
  await until(`document.querySelector("dialog.confirm[open]") !== null`);
  await press("y");
  await until(`document.getElementById("waits").hidden`);
  expect((await readWaits(session.name, process.env)).map((w) => w.id)).toEqual(
    ["tmp78f"],
  );
});

test("the close of a scratch agent ends its waits with its folder, as the Close dialog says", async () => {
  await load(new URL("agents/local/tmp", base).href);
  await until(`!document.getElementById("waits").hidden`);
  await until(`document.activeElement?.matches("#dock textarea")`);
  await press("ESC");
  await press("k");
  await until(`document.getElementById("close-dialog").open`);
  expect(await text("#close-waits")).toBe(
    "It has 1 open wait, which ends with this close, since the close removes its folder.",
  );
  await shot("close-dialog-scratch");
  await press("y");
  await waitFor(
    async () =>
      !existsSync(scratchFolder) &&
      (await readWaits(session.name, process.env)).length === 0,
    "the scratch folder and its wait gone",
  );
});
