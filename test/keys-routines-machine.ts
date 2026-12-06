// The Routines pages over the machine's real side (ROUTINES.org, step 4), in
// headless Chrome: a test dashboard reads a scratch repo of routines with
// `ama routine list --json` (machineRoutines in src/server/routines.ts), and
// the page's pause, run, and trial switch run `ama routine` there.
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
import { CHECK_MS, fakeSession } from "./fake-session.ts";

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

/** The routine as the server read it last. */
const errand = async () =>
  ((await (await fetch(new URL("api/routines", base))).json()) as RoutinesJson)
    .routines[0];

beforeAll(async () => {
  await session.start();
  const repo = join(session.dir, "routines");
  const config = join(session.dir, "machine-config.yaml");
  await writeFile(
    config,
    `profiles:\n  routine-fake:\n    harness: fake\n    command: ${JSON.stringify(process.execPath)}\n    args: [${JSON.stringify(FAKE_HARNESS)}]\n`,
  );
  Object.assign(process.env, {
    HOME: session.dir,
    AMA_CONFIG: config,
    AMA_ROUTINES_DIR: repo,
  });
  const folder = await createRoutine(repo, "errand", process.env);
  await writeFile(
    join(folder, "ROUTINE.md"),
    "---\nevery: 5m\nrun:\n  profile: routine-fake\n  max-minutes: 10\nbudget:\n  runs-per-day: 5\n  dollars-per-week: 1\n---\nDo the errand.\n",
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
  expect((await errand())?.record?.paused?.until).toBeGreaterThan(Date.now());
  await until(
    `document.querySelector("${LOG} #rows")?.textContent.includes("Paused until")`,
  );

  // r runs it now, past the pause: a run's agent starts, which the
  // overview hides.
  await press("r");
  await until(
    `fetch("/api/routines").then((r) => r.json()).then((j) => j.routines[0]?.record?.openRun === 1)`,
  );
  expect((await errand())?.runs.map((r) => r.agent)).toEqual(["errand-r1"]);

  // RET opens it, and t t takes it off trial on the machine.
  await press("RET");
  await until(`document.querySelector("${OPENED} .switch")`);
  await press("t t");
  await until(
    `document.querySelector("${OPENED} .switch")?.getAttribute("aria-pressed") === "false"`,
  );
  expect((await errand())?.record?.trial).toBeNull();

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
