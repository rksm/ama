// The Routines pages over the machine's real side (ROUTINES.org, step 4), in
// headless Chrome: a test dashboard reads a scratch repo of routines with
// `ama routine list --json` (machineRoutines in src/server/routines.ts), and
// the page's pause, run, trial switch, correction, undo, "Start routine",
// and talk to the keeper run `ama routine` there.
//
// The repo ($AMA_ROUTINES_DIR) holds one made-up routine, errand, whose
// watch script finds nothing, and whose runs are fake agents. It is on, on
// trial, and one tick has checked it. This process points HOME,
// AMA_CONFIG, and AMA_ROUTINES_DIR at the session's folder, so the
// dashboard's machine commands read nothing of Robert's.

import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { chmod, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { FAKE_HARNESS } from "../src/runner/fake.ts";
import { createRoutine } from "../src/runner/routines/files.ts";
import { SELF } from "../src/runner/units.ts";
import type { RoutinesJson } from "../src/server/routines.ts";
import {
  js,
  keysOf,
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

const LEDGER = ".routines:not(.routines-log):not(.routine-open)";
const LOG = ".routines-log";
const OPENED = ".routine-open";

/** Runs `ama routine …` in the session, as Robert does on the machine. */
async function routine(...args: string[]): Promise<void> {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) => !["AMA_AGENT", "AMA_SESSION", "AMA_WORKSPACE"].includes(key),
    ),
  );
  const child = Bun.spawn(
    [...SELF, "routine", ...args, "--session", session.name],
    { env, stdout: "pipe", stderr: "pipe" },
  );
  const [err, code] = await Promise.all([
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code !== 0) throw new Error(`ama routine ${args.join(" ")}: ${err}`);
}

/** The routine `name` as the server read it last. */
const routineView = async (name = "errand") =>
  (
    (await (await fetch(new URL("api/routines", base))).json()) as RoutinesJson
  ).routines.find((r) => r.name === name);

beforeAll(async () => {
  await session.start();
  const repo = join(session.dir, "routines");
  const config = join(session.dir, "machine-config.yaml");
  await writeFile(
    config,
    // The keeper runs on the profile claude, which runs the fake harness here.
    `profiles:\n${["routine-fake", "claude"].map((p) => `  ${p}:\n    harness: fake\n    command: ${JSON.stringify(process.execPath)}\n    args: [${JSON.stringify(FAKE_HARNESS)}]\n`).join("")}`,
  );
  Object.assign(process.env, {
    HOME: session.dir,
    AMA_CONFIG: config,
    AMA_ROUTINES_DIR: repo,
  });
  const folder = await createRoutine(repo, "errand", process.env);
  await writeFile(
    join(folder, "ROUTINE.md"),
    "---\nevery: 5m\nrun:\n  profile: routine-fake\n  max-minutes: 10\nbudget:\n  runs-per-day: 5\n  dollars-per-week: 1\n  dollars-per-run: 0.5\n---\nDo the errand.\n",
  );
  await writeFile(join(folder, "watch"), "#!/bin/sh\n");
  await chmod(join(folder, "watch"), 0o755);
  await routine("resume", "errand");
  await routine("tick");
  dashboard = await startTestDashboard(session);
  base = dashboard.url.href;
  await startChrome(join(session.dir, "chrome"), dashboard.url.origin);
}, 60_000);

afterAll(async () => {
  await stopChrome();
  await dashboard?.stop();
  await session.stop();
}, 30_000);

test("the Ledger and the log book show the machine's routine, and pause, run, and the trial work from the page", async () => {
  await load(base);
  await until(`document.querySelector(".overview")`);
  await press("M-x");
  await until(`document.getElementById("palette").open`);
  await type("routines-open");
  await press("RET");
  await until(`document.querySelectorAll("${LEDGER} #rows .routine").length`);
  expect(await keysOf(`${LEDGER} #rows .routine`)).toEqual(["local/errand"]);
  expect(await text(`${LEDGER} #rows .routine .state`)).toBe("on");
  expect(await text(`${LEDGER} #rows .routine .trial`)).toBe("trial");

  // The log book follows the cursor: the routine's turn-on and its quiet check.
  await press("n");
  await until(
    `document.querySelector("${LOG} #scope")?.textContent === "local/errand"`,
  );
  expect(await text(`${LOG} #rows`)).toContain("Turned errand on, on trial.");
  expect(await text(`${LOG} #rows`)).toContain("1 check");

  // P pauses it for an hour on the machine.
  await press("P");
  await until(`document.getElementById("palette").open`);
  await press("RET");
  await until(
    `document.querySelector("${LEDGER} #rows .routine .state")?.textContent === "paused"`,
  );
  expect((await routineView())?.record?.paused?.until).toBeGreaterThan(
    Date.now(),
  );
  await until(
    `document.querySelector("${LOG} #rows")?.textContent.includes("Paused until")`,
  );

  // r runs it now, past the pause: a run's agent starts, which the
  // overview hides.
  await press("r");
  await until(
    `fetch("/api/routines").then((r) => r.json()).then((j) => j.routines[0]?.record?.openRun === 1)`,
  );
  expect((await routineView())?.runs.map((r) => r.agent)).toEqual([
    "errand-r1",
  ]);

  // RET opens it, and t t takes it off trial on the machine.
  await press("RET");
  await until(`document.querySelector("${OPENED} .switch")`);
  await press("t t");
  await until(
    `document.querySelector("${OPENED} .switch")?.getAttribute("aria-pressed") === "false"`,
  );
  expect((await routineView())?.record?.trial).toBeNull();

  await load(base);
  await until(`document.querySelector(".overview")`);
  await until(
    `fetch("/api/agents").then((r) => r.json()).then((v) => v.groups.flatMap((g) => g.agents).some((a) => a.agentId === "errand-r1"))`,
  );
  const shown = await js<string[]>(
    `[...document.querySelectorAll(".overview #rows tr.agent")].map((tr) => tr.dataset.key)`,
  );
  expect(shown.some((k) => k?.includes("errand-r1"))).toBe(false);
});

const AMA = `${process.execPath} ${new URL("../src/main.ts", import.meta.url).pathname}`;

/** Ends errand's run `n` with the verdict done after `script`, and ticks until ama closed and committed it. */
async function finish(n: number, script = ""): Promise<void> {
  const id = `errand-r${n}`;
  await session.ama([
    "agent",
    "prompt",
    id,
    `${script}\nrun ${AMA} routine done done errand did it`,
  ]);
  await session.ama(["agent", "wait", id, "--timeout", "30"]);
  await routine("tick");
  await waitFor(
    async () => JSON.parse(await session.ama(["agent", "get", id])).closed,
    `${id} closes`,
  );
  await routine("tick");
  // A GET reads the routines anew, and sends them to the page.
  await fetch(new URL("api/routines", base));
}

/** Waits up to 30 s for an expression in the page, as a keeper's start takes a while. */
const slowly = (expression: string) =>
  waitFor(() => js<boolean>(expression), expression, 30_000);

test("a correction from the page reopens the run, u undoes what it learned, and Start routine opens the new keeper", async () => {
  await routine("resume", "errand");
  await finish(1);
  expect((await routineView())?.record?.openRun).toBeNull();

  // w on the run's result sends the correction to the run, which opens again.
  await load(new URL("routines/log", base).href);
  const wrong = `${LOG} #rows [data-act='wrong-result']`;
  await until(`document.querySelector("${wrong}")`);
  await js(`document.querySelector("${wrong}").closest(".entry").click()`);
  await press("w");
  await until(`document.getElementById("routine-correct-dialog").open`);
  await type("Tidy the desk too");
  await js(
    `document.querySelector("#routine-correct-dialog button[value=send]").click()`,
  );
  await slowly(
    `fetch("/api/routines").then((r) => r.json()).then((j) => j.routines.find((v) => v.name === "errand")?.record?.openRun === 1)`,
  );

  // What the corrected run writes into memory.md is "Learned", and u undoes it.
  await finish(1, "run echo 'tidy the desk' >> memory.md");
  expect((await routineView())?.memory).toBe("tidy the desk\n");
  const learned = `${LOG} #rows .entry.k-change`;
  await slowly(
    `document.querySelector("${learned}")?.textContent.includes("Learned")`,
  );
  await js(`document.querySelector("${learned}").click()`);
  await press("u");
  await until(`document.querySelector("dialog:has(#confirm-question)").open`);
  await press("y");
  await slowly(
    `fetch("/api/routines").then((r) => r.json()).then((j) => j.routines.find((v) => v.name === "errand")?.memory === "")`,
  );

  // Start routine makes chores and opens its keeper's conversation.
  await press("M-x");
  await until(`document.getElementById("palette").open`);
  await type("routine-start");
  await press("RET");
  await until(`document.getElementById("routine-start-dialog").open`);
  await type("chores");
  await press("RET");
  await slowly(`location.pathname.endsWith("/chores-keeper")`);
  expect((await routineView("chores"))?.folder).toBe(
    join(process.env.AMA_ROUTINES_DIR ?? "", "chores"),
  );

  // Talking to the closed keeper from the opened routine resumes it.
  await session.ama(["agent", "close", "chores-keeper"]);
  await load(new URL("routines/local/chores", base).href);
  await until(`document.querySelector("${OPENED} #title")`);
  await press("K");
  await slowly(`location.pathname.endsWith("/chores-keeper")`);
  expect(
    JSON.parse(await session.ama(["agent", "get", "chores-keeper"])).closed,
  ).toBeNull();
}, 180_000);
