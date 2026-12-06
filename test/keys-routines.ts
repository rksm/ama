// Keyboard check of the Routines pages (ROUTINES.org, step 4), in headless
// Chrome: the Ledger with the log book beside it, an opened routine, the
// answers in the log book, and the overview's heading and segment.
//
// The test dashboard serves the fixture routines (fixtureRoutinesBackend in
// src/server/fixtures/routines.ts) on its one machine, "local". Two fake
// agents stand for runs that the fixtures name, each with its record's
// routine as a tick starts it: bike-watch run 7 asks a
// question (the fake harness's Red or Blue), and mail-filer-r31 ended.

import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { join } from "node:path";
import { fixtureRoutinesBackend } from "../src/server/fixtures/routines.ts";
import { WAITING_RUNS } from "../src/view/view.ts";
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
import { CHECK_MS, fakeProfile, fakeSession } from "./fake-session.ts";

const session = fakeSession("keys");

setDefaultTimeout(CHECK_MS);

let dashboard: Awaited<ReturnType<typeof startTestDashboard>> | undefined;
let base = "";

const LEDGER = ".routines:not(.routines-log):not(.routine-open)";
const LOG = ".routines-log";
const OPENED = ".routine-open";
const active = () =>
  js<string>(
    `[...document.querySelector(".window.active > .buffer").classList].join(" ")`,
  );

/** Starts a fake agent whose record names its routine and run, as a routine's tick starts one. */
async function run(routine: string, n: number): Promise<void> {
  await session.ama(
    ["agent", "start", "--json"],
    JSON.stringify({
      id: `${routine}-r${n}`,
      name: `${routine} run ${n}`,
      folder: session.dir,
      workspace: "routines",
      profile: fakeProfile(),
      routine: { name: routine, run: n },
      sandbox: { sandbox: false, write: [], domains: [] },
    }),
  );
}

beforeAll(async () => {
  await session.start();
  await session.workspace("work", "work");
  await session.workspace("routines", "routines");
  await session.agent("helper", "work", { name: "Fix the login page" });
  await run("bike-watch", 7);
  await run("mail-filer", 31);
  await session.reportAgent("bike-watch-r7", "fake", "blocked");
  dashboard = await startTestDashboard(session, 0, [], {
    routines: fixtureRoutinesBackend(),
  });
  base = dashboard.url.href;
  await startChrome(join(session.dir, "chrome"), dashboard.url.origin);
}, 60_000);

afterAll(async () => {
  await stopChrome();
  await dashboard?.stop();
  await session.stop();
}, 30_000);

/** Opens the Routines page from the overview with the palette's command. */
async function routinesPage(): Promise<void> {
  await load(base);
  await until(`document.querySelector(".overview #rows tr.agent")`);
  await press("M-x");
  await until(`document.getElementById("palette").open`);
  await type("routines-open");
  await press("RET");
  await until(`document.querySelectorAll("${LEDGER} #rows .routine").length`);
}

test("the palette opens the Ledger beside the log book, which follows the cursor", async () => {
  await routinesPage();
  expect(
    await js<number>(`document.querySelectorAll(".windows > .window").length`),
  ).toBe(2);
  expect(await active()).toContain("routines");
  expect(await keysOf(`${LEDGER} #rows .routine`)).toEqual([
    "local/mail-filer",
    "local/bike-watch",
    "local/infra-guard",
    "local/morning-brief",
    "local/rss-digest",
    "local/backup-check",
    "local/photo-sorter",
    "local/feed-watch",
  ]);
  expect(await text(`${LOG} #scope`)).toBe("all routines");

  await press("n n");
  expect(await keysOf(`${LEDGER} .selected`)).toEqual(["local/bike-watch"]);
  await until(
    `document.querySelector("${LOG} #scope")?.textContent === "local/bike-watch"`,
  );
  expect(await text(`${LOG} #rows`)).not.toContain("mail-filer");
});

test("RET opens a routine, t t switches its trial, and q goes back", async () => {
  await routinesPage();
  await press("n n RET");
  await until(`document.querySelector("${OPENED} #title")`);
  expect(await text(`${OPENED} #title`)).toBe("bike-watch");
  const trial = () =>
    js<string | null>(
      `document.querySelector("${OPENED} .switch")?.getAttribute("aria-pressed") ?? null`,
    );
  expect(await trial()).toBe("true");
  await press("t t");
  await until(
    `document.querySelector("${OPENED} .switch")?.getAttribute("aria-pressed") === "false"`,
  );
  await press("t t");
  await until(
    `document.querySelector("${OPENED} .switch")?.getAttribute("aria-pressed") === "true"`,
  );
  await press("q");
  await until(`document.querySelector(".window.active > ${LEDGER}")`);
  // q on the Ledger goes to the overview.
  await press("q");
  await until(`document.querySelector(".window.active > .overview")`);
});

test("the overview heads the run that waits and hides the other, and its segment opens the page", async () => {
  await load(base);
  await until(`document.querySelector(".overview #rows tr.agent")`);
  const agents = await keysOf(".overview #rows tr.agent");
  expect(agents.some((k) => k?.includes("bike-watch-r7"))).toBe(true);
  expect(agents.some((k) => k?.includes("mail-filer-r31"))).toBe(false);
  expect(await text(".overview #rows tr.group .title")).toBe(WAITING_RUNS);
  expect(await text('[data-ctl="routines"]')).toContain("2 wait");
  await js(`document.querySelector('[data-ctl="routines"]').click()`);
  await until(`document.querySelectorAll("${LEDGER} #rows .routine").length`);
});

test("a in the log book answers a run's question in place, and RET opens the run", async () => {
  await routinesPage();
  await press("C-x o");
  await until(`document.querySelector(".window.active > ${LOG}")`);
  // The run's question shows its answers in place.
  const run = `${LOG} #rows .entry.k-run.waits`;
  await until(`document.querySelectorAll("${run} [data-answer]").length === 2`);
  await js(`document.querySelector("${run}").click()`);
  await press("a");
  await until(`document.getElementById("palette").open`);
  expect(await text("#palette")).toContain("Blue");
  await press("RET");
  await until(`!document.querySelector("${run} [data-answer]")`);
  await js(
    `document.querySelector("${LOG} #rows .entry.k-run [data-act='open-run']").closest(".entry").click()`,
  );
  await press("RET");
  await until(`document.querySelector(".conversation #run-woke:not(:empty)")`);
  expect(await text(".conversation #run-woke")).toContain("What woke run");
});
