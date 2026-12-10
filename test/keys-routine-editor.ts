// Keyboard and mouse check of the routine editor (routines-editor.ts,
// ROUTINES.org D85), in headless Chrome: a new routine at /routines/new,
// from its openers to its start with or without a trigger (D83), and an
// existing one at /routines/<machine>/<name>/edit, beside its log book,
// from its openers to its save; then the workspaces: the Setup row's, and
// the rename of a workspace across its routines (D79).
//
// The test dashboard serves the fixture routines (fixtureRoutinesBackend in
// src/server/fixtures/routines.ts) on its one machine, "local"; its `sent`
// shows what the page posted, in order. config.yaml's routines.new gives a
// new routine sonnet · low and the limits 12, $5, $0.25, and 10 minutes.
//
// With AMA_SHOTS set to a folder, it saves screenshots of the editor there.

import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { fixtureRoutinesBackend } from "../src/server/fixtures/routines.ts";
import { NO_WORKSPACE, workspaceOf } from "../src/view/routines.ts";
import {
  cdp,
  js,
  keysOf,
  load,
  press,
  splitWindow,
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
const backend = fixtureRoutinesBackend();
// The stand-in writes down the trial's and the limits' switches too, so
// that `sent` holds a save's every request in its order.
for (const action of ["trial", "limits"] as const) {
  const real = backend[action];
  backend[action] = async (target, name, on) => {
    backend.sent.push({ action, name, args: [on] });
    return real(target, name, on);
  };
}

/** The window's size in the checks, which shot() comes back to. */
const WIDTH = 1280;
const HEIGHT = 900;

async function viewport(width: number, height: number): Promise<void> {
  await cdp("Emulation.setDeviceMetricsOverride", {
    width,
    height,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await js(
    "new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))",
  );
}

beforeAll(async () => {
  await session.start();
  dashboard = await startTestDashboard(session, 0, [], {
    routines: backend,
    // A stand-in, so that the routines' timer is a test unit's, which
    // does not exist, and never Robert's.
    probeLocal: async () => ({
      platform: process.platform,
      load: null,
      diskFreeBytes: null,
      diskTotalBytes: null,
      liveCurrent: null,
      liveLastGood: null,
      service: null,
      processes: {},
      runnerUnitErrors: {},
      routines: null,
    }),
  });
  base = dashboard.url.href;
  await startChrome(join(session.dir, "chrome"), dashboard.url.origin);
  await viewport(WIDTH, HEIGHT);
}, 60_000);

afterAll(async () => {
  await stopChrome();
  await dashboard?.stop();
  await session.stop();
}, 30_000);

/** With AMA_SHOTS set to a folder, saves a screenshot of the page there at this size, and comes back to the checks' size. */
async function shot(name: string, width: number, height: number) {
  const dir = process.env.AMA_SHOTS;
  if (!dir) return;
  await viewport(width, height);
  const { data } = await cdp<{ data: string }>("Page.captureScreenshot", {
    format: "png",
  });
  await mkdir(dir, { recursive: true });
  await Bun.write(join(dir, `${name}.png`), Buffer.from(data, "base64"));
  await viewport(WIDTH, HEIGHT);
}

// ---------------------------------------------------------------------------
// The page

const LEDGER =
  ".window.active .routines:not(.routines-log):not(.routine-open):not(.routine-editor)";
const OPENED = ".window.active .routine-open";
const LOG = ".window.active .routines-log";
/** The editor in the active window: the buffer of a new routine, or the first part of an edit. */
const ED = ".window.active .routine-editor";
const FIELD = (name: string) => `${ED} [data-field="${name}"]`;
const ACT = (act: string, arg?: string) =>
  `${ED} [data-act="${act}"]${arg === undefined ? "" : `[data-arg="${arg}"]`}`;
/** Remove… of the trigger, before its yes. */
const REMOVE = `${ED} [data-act="remove-trigger"]:not([data-arg])`;
const CONFIRM = `document.querySelector("dialog:has(#confirm-question)").open`;

/** Clicks the element that `selector` names, which must be there. */
async function click(selector: string): Promise<void> {
  await js(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) throw new Error("nothing at " + ${JSON.stringify(selector)});
    el.click();
  })()`);
}
const has = (selector: string) =>
  js<boolean>(`!!document.querySelector(${JSON.stringify(selector)})`);
const value = (name: string) =>
  js<string | null>(
    `document.querySelector(${JSON.stringify(FIELD(name))})?.value ?? null`,
  );
/** The text of an output place, such as the summary or the footer's error. */
const out = (name: string) =>
  js<string>(
    `document.querySelector('${ED} [data-out="${name}"]')?.textContent ?? ""`,
  );
/** The value of a row of buttons whose button is on, such as the kind's. */
const onIn = (act: string) =>
  js<string | null>(
    `document.querySelector('${ED} [data-act="${act}"].on')?.dataset.arg ?? null`,
  );
const focusedField = () =>
  js<string | null>(
    `document.activeElement?.closest("${ED}") ? (document.activeElement.dataset.field ?? null) : null`,
  );
const task = () =>
  js<string>(`document.querySelector("${ED} .task-editor textarea").value`);
/** The rows of the Properties box, by their keys. */
const rows = () =>
  js<string[]>(
    `[...document.querySelectorAll("${ED} .re-rows > [data-row]")].map((r) => r.dataset.row)`,
  );
/** The sections that show a dirty mark. */
const dirty = () =>
  js<string[]>(
    `[...document.querySelectorAll("${ED} .dirty[data-section]")].map((r) => r.dataset.section)`,
  );
const yaml = (kind: string) =>
  js<string[]>(
    `[...document.querySelectorAll("${ED} .re-yaml .re-y-${kind}")].map((l) => l.textContent.slice(2))`,
  );

/** Puts text into a field as a paste would, and leaves the focus there. */
async function fill(name: string, text: string): Promise<void> {
  await js(`(() => {
    const el = document.querySelector(${JSON.stringify(FIELD(name))});
    if (!el) throw new Error("no field ${name}");
    el.focus();
    el.value = ${JSON.stringify(text)};
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  })()`);
}
/** The labels of ama's open popover menu (.menu:popover-open). */
const menuItems = () =>
  js<string[]>(
    `[...document.querySelectorAll(".menu:popover-open .menu-item .label")].map((el) => el.childNodes[0]?.textContent?.trim() ?? "")`,
  );
/** Opens the picker menu of `name` and clicks the item whose label matches `label`. */
async function pick(name: string, label: string): Promise<void> {
  await click(FIELD(name));
  await until(`document.querySelector(".menu:popover-open .menu-item")`);
  await js(`(() => {
    const items = [...document.querySelectorAll(".menu:popover-open .menu-item")];
    const target = items.find((b) => {
      const l = b.querySelector(".label");
      const head = l?.childNodes[0]?.textContent?.trim() ?? "";
      return head === ${JSON.stringify(label)};
    });
    if (!target) {
      const got = items.map((b) => b.querySelector(".label")?.childNodes[0]?.textContent?.trim());
      throw new Error("no menu item " + ${JSON.stringify(label)} + " in " + JSON.stringify(got));
    }
    target.click();
  })()`);
}
/** Focuses a field with its text selected, so that typing replaces it. */
const select = (name: string) =>
  js(`document.querySelector(${JSON.stringify(FIELD(name))}).select()`);
/** Focuses the task's editor with the cursor at its end. */
const toTaskEnd = () =>
  js(`(() => {
    const box = document.querySelector("${ED} .task-editor textarea");
    box.focus();
    box.setSelectionRange(box.value.length, box.value.length);
  })()`);

const echoes = (words: string) =>
  until(
    `document.querySelector("#echo")?.textContent.includes(${JSON.stringify(words)})`,
  );
const at = (path: string) =>
  until(`location.pathname === ${JSON.stringify(path)}`);

/** The last post of `action` that the page sent, once it came. */
async function sentNext(action: string) {
  for (let i = 0; i < 100 && backend.sent.at(-1)?.action !== action; i++)
    await Bun.sleep(50);
  return backend.sent.at(-1);
}

/** Waits until the editor at `path` shows its properties. */
async function ready(path: string): Promise<void> {
  await at(path);
  await until(`document.querySelector('${ED} .re-rows [data-row="when"]')`);
}

/** Loads /routines/new afresh, waits for routines.new, and writes `words` as the task. */
async function openNew(words: string): Promise<void> {
  await load(new URL("routines/new", base).href);
  await ready("/routines/new");
  await until(
    `document.querySelector('${FIELD("runs-per-day")}')?.value === "12"`,
  );
  await toTaskEnd();
  await type(words);
}

async function openLedger(): Promise<void> {
  await load(new URL("routines", base).href);
  await until(`document.querySelectorAll("${LEDGER} #rows .routine").length`);
}

// ---------------------------------------------------------------------------
// A new routine

test("c on the Ledger and M-x routine-start open /routines/new at its task with routines.new's runs and limits, a row or a heading gives it the workspace, and ESC q goes back", async () => {
  await openLedger();
  await press("c");
  await ready("/routines/new");
  expect(await text(`${ED} [data-out="title"]`)).toBe("New routine");
  await until(`document.activeElement?.closest("${ED} .task-editor")`);
  // routines.new comes with the config, after the first render.
  await until(
    `document.querySelector('${FIELD("runs-per-day")}')?.value === "12"`,
  );
  expect(
    await Promise.all(
      [
        "runs-per-day",
        "dollars-per-week",
        "dollars-per-run",
        "max-minutes",
      ].map(value),
    ),
  ).toEqual(["12", "5", "0.25", "10"]);
  expect(await value("profile")).toBe("routine");
  expect(await value("model")).toBe("sonnet");
  expect(await onIn("effort")).toBe("low");
  expect(await value("machine")).toBe("local");
  expect(await value("workspace")).toBe("");
  expect(await onIn("kind")).toBe("times");
  expect(await out("status")).toBe("turns on at once");
  // More properties is folded on a new routine.
  expect(await rows()).toEqual([
    "when",
    "trigger",
    "runs-on",
    "limits",
    "access",
    "more",
  ]);
  // ESC leaves the task, and q goes back, with no draft to keep.
  await press("ESC");
  expect(
    await js<boolean>(
      `!!document.activeElement?.closest("${ED} .task-editor")`,
    ),
  ).toBe(false);
  await press("q");
  await at("/routines");
  await until(`document.querySelector("${LEDGER} #rows .routine")`);

  await press("M-x");
  await until(`document.getElementById("palette").open`);
  await type("routine-start");
  await press("RET");
  await ready("/routines/new");
  await press("ESC q");
  await at("/routines");

  // c on a routine's row takes its workspace, and the address drops it.
  await until(
    `document.querySelector('${LEDGER} [data-key="local/mail-filer"]')`,
  );
  await click(`${LEDGER} [data-key="local/mail-filer"]`);
  await press("c");
  await ready("/routines/new");
  await until(
    `document.querySelector('${FIELD("workspace")}').value === "mail"`,
  );
  expect(await js<string>("location.hash")).toBe("");
  await press("ESC q");
  await at("/routines");
  // c on a workspace's heading takes its name.
  await until(
    `document.querySelector('${LEDGER} [data-key="local/rss-digest"]')`,
  );
  await click(`${LEDGER} [data-key="local/rss-digest"]`);
  await press("u");
  expect(await keysOf(`${LEDGER} .selected`)).toEqual(["workspace news"]);
  await press("c");
  await ready("/routines/new");
  await until(
    `document.querySelector('${FIELD("workspace")}').value === "news"`,
  );
});

test("the task is Markdown where RET starts a line and never starts the routine, and the name follows the task until he types one", async () => {
  const starts = backend.sent.filter((s) => s.action === "start").length;
  await openNew("Read the Hacker News front page.");
  expect(
    await js<string>(`document.querySelector('${FIELD("name")}').placeholder`),
  ).toBe("hacker-news-front");
  expect(await value("name")).toBe("");
  expect(await out("readback")).toBe(
    "Creates and starts hacker-news-front on local · Mon to Fri at 7am.",
  );
  await press("RET");
  await type("Sum up the top stories.");
  expect(await task()).toBe(
    "Read the Hacker News front page.\nSum up the top stories.",
  );
  expect(await out("counts")).toStartWith("2 lines · 56 of 4000 characters");
  expect(await js<string>("location.pathname")).toBe("/routines/new");
  expect(backend.sent.filter((s) => s.action === "start")).toHaveLength(starts);
  // A name that he types wins, and one that breaks the rule says so.
  await select("name");
  await type("HN");
  expect(await out("err-head")).toStartWith("The name: ");
  expect(
    await js<boolean>(
      `document.querySelector('${FIELD("name")}').classList.contains("re-bad")`,
    ),
  ).toBe(true);
  await select("name");
  await type("hn-brief");
  expect(await out("err-head")).toBe("");
  expect(await out("readback")).toStartWith("Creates and starts hn-brief on");
});

test("At times takes several sets of days with several times, which the summary reads live and the YAML writes as a cron list, by C-c v and by its button", async () => {
  await openNew("Check the bike shop's page.");
  expect(await out("summary")).toStartWith("Mon to Fri at 7am.");
  // A day's button adds it to the set.
  await click(ACT("set-day", "0.5"));
  expect(await out("summary")).toStartWith("Mon to Sat at 7am.");
  // + time adds a time, focused and selected, which typing replaces.
  await click(ACT("add-time", "0"));
  expect(await focusedField()).toBe("t0.1");
  await type("18:30");
  // + other days adds a set of the days that no set has, at 10:00.
  await click(ACT("add-set"));
  expect(await focusedField()).toBe("t1.0");
  expect(await value("t1.0")).toBe("10:00");
  expect(
    await js<boolean[]>(
      `[...document.querySelectorAll('${ED} [data-at="days1"] .re-day')].map((d) => d.classList.contains("on"))`,
    ),
  ).toEqual([false, false, false, false, false, false, true]);
  const words = await out("summary");
  expect(words).toContain("6:30pm");
  expect(words).toContain("Sun at 10am");
  expect(words).toContain("2 runs a day · the limit is 12");

  // C-c v shows the YAML, also from a field, and again the form. (With
  // text selected, C-c copies it.)
  await js(`document.activeElement.setSelectionRange(5, 5)`);
  await press("C-c v");
  await until(`document.querySelector("${ED} .re-yaml")`);
  const lines = await js<string[]>(
    `[...document.querySelectorAll("${ED} .re-yaml > div")].map((l) => l.textContent.trim())`,
  );
  const cron = lines.indexOf("cron:");
  expect(cron).toBeGreaterThan(0);
  expect(lines.slice(cron + 1, cron + 4)).toEqual([
    '- "0 7 * * 1-6"',
    '- "30 18 * * 1-6"',
    '- "0 10 * * 0"',
  ]);
  expect(
    await js<string>(
      `document.querySelector('${ACT("view", "yaml")}').ariaPressed`,
    ),
  ).toBe("true");
  await press("C-c v");
  await until(`document.querySelector('${ED} .re-rows [data-row="when"]')`);
  await click(ACT("view", "yaml"));
  expect(await has(`${ED} .re-yaml`)).toBe(true);
  await click(ACT("view", "form"));
  expect(await has(`${ED} .re-yaml`)).toBe(false);

  // × removes a time and a set.
  await click(ACT("del-time", "0.1"));
  await click(ACT("del-set", "1"));
  expect(await out("summary")).toStartWith("Mon to Sat at 7am.");
  expect(await has(ACT("del-set"))).toBe(false);
});

test("Cron takes the lines that At times made, adds a line, reads each back in words or says why it does not read, and drops a line", async () => {
  await openNew("Brief me on the news.");
  await click(ACT("add-set"));
  await type("9:30");
  await click(ACT("kind", "cron"));
  expect(await onIn("kind")).toBe("cron");
  expect([await value("cron0"), await value("cron1")]).toEqual([
    "0 7 * * 1-5",
    "30 9 * * 0,6",
  ]);
  expect(await out("says0")).toBe("Mon to Fri at 7am");
  expect(await out("says1")).toBe("Sat and Sun at 9:30am");
  // + cron line adds an empty line with the focus, which reads as typed.
  await click(ACT("add-cron"));
  expect(await focusedField()).toBe("cron2");
  expect(await out("says2")).toBe("minute hour day month weekday");
  await type("*/15 9-17 * * 1-5");
  expect(await out("says2")).toStartWith("Every 15 minutes");
  // A line that does not read says why, beside it and under the schedule.
  await select("cron2");
  await type("61 * * * *");
  expect(
    await js<boolean>(
      `!!document.querySelector('${ED} [data-out="says2"] .re-bad-text')`,
    ),
  ).toBe(true);
  expect(
    await js<boolean>(
      `document.querySelector('${FIELD("cron2")}').classList.contains("re-bad")`,
    ),
  ).toBe(true);
  expect(await out("err-when")).not.toBe("");
  expect(await out("summary")).toBe("");
  // × drops it, and the schedule reads again.
  await click(ACT("del-cron", "2"));
  expect(await has(FIELD("cron2"))).toBe(false);
  expect(await out("err-when")).toBe("");
  expect(await out("summary")).toStartWith("Mon to Fri at 7am");
  // A preset adds its line.
  await click(`${ED} .re-chip[data-act="cron-pick"][data-arg="0 10 * * 0,6"]`);
  expect(await value("cron2")).toBe("0 10 * * 0,6");
  // Back in At times, the lines read as sets again.
  await click(ACT("del-cron", "2"));
  await click(ACT("kind", "times"));
  expect([await value("t0.0"), await value("t1.0")]).toEqual([
    "07:00",
    "09:30",
  ]);
});

test("Every … takes a window and days, a quick pick, and Allow N past the runs a day; Once takes a deadline, and a repeating schedule runs until one", async () => {
  await openNew("Watch the queue.");
  await click(ACT("kind", "every"));
  expect([await value("n"), await onIn("unit")]).toEqual(["1", "h"]);
  await click(ACT("window"));
  expect(await focusedField()).toBe("from");
  expect([await value("from"), await value("to")]).toEqual(["09:00", "17:00"]);
  await click(ACT("every-day", "5"));
  await click(ACT("every-day", "6"));
  const words = await out("summary");
  expect(words).toContain("9am");
  expect(words).toContain("Mon to Fri");
  await click(ACT("no-window"));
  expect(await has(FIELD("from"))).toBe(false);
  expect(await has(ACT("window"))).toBe(true);

  // A quick pick sets all of it, here more often than the runs a day.
  await click(`${ED} .re-chip[data-act="every-pick"][data-arg="15m"]`);
  expect([await value("n"), await onIn("unit")]).toEqual(["15", "m"]);
  expect(await out("over")).toContain("96 runs a day");
  expect(await out("over")).toContain("the limit is 12");
  await click(ACT("allow", "96"));
  expect(await value("runs-per-day")).toBe("96");
  expect(await out("over")).toBe("");
  expect(await has(`${ED} [data-out="over"] .re-warn`)).toBe(false);

  // Once: a deadline, from a pick, and no trigger.
  await click(ACT("kind", "once"));
  expect(await focusedField()).toBe("by");
  expect(await rows()).not.toContain("trigger");
  await click(`${ED} .re-chip[data-act="by-pick"][data-arg="tomorrow 9"]`);
  const by = await value("by");
  expect(by).toMatch(/^\d{4}-\d\d-\d\d 09:00$/);
  expect(await out("summary")).toContain("one run, at its time");

  // A repeating schedule until that deadline.
  await click(ACT("kind", "times"));
  expect(await rows()).toContain("trigger");
  await click(FIELD("has-by"));
  expect(await value("by")).toBe(by);
  await press("C-c v");
  await until(`document.querySelector("${ED} .re-yaml")`);
  const lines = await js<string>(
    `document.querySelector("${ED} .re-yaml").textContent`,
  );
  expect(lines).toContain('cron: "0 7 * * 1-5"');
  expect(lines).toContain("once: true");
  expect(lines).toContain(`by: "${by}"`);
});

test("Add trigger (via keeper) leaves the runs, limits, and More to the keeper, asks what it watches, and Start & open keeper posts the trigger and the schedule and shows the keeper", async () => {
  await openNew("Tell me about the invoices that come in.");
  await fill("name", "invoice-watch");
  // Two cron lines: the one that At times made, and a preset.
  await click(ACT("kind", "cron"));
  await click(`${ED} .re-chip[data-act="cron-pick"][data-arg="0 10 * * 0,6"]`);
  expect([await value("cron0"), await value("cron1")]).toEqual([
    "0 7 * * 1-5",
    "0 10 * * 0,6",
  ]);
  expect(
    await js<string>(
      `document.querySelector('${ACT("want-trigger", "0")}').textContent`,
    ),
  ).toBe("None (run on schedule)");
  await click(ACT("want-trigger", "1"));
  expect(await focusedField()).toBe("hint");
  expect(await rows()).toEqual(["when", "trigger", "runs", "access"]);
  expect(await text(`${ED} [data-row="runs"]`)).toContain(
    "The keeper proposes them",
  );
  expect(await text(`${ED} [data-row="access"]`)).toContain(
    "The keeper adds the hosts that its trigger needs.",
  );
  expect(await out("summary")).toContain(
    "1 check a day: a run wakes only when events pass the gate",
  );
  expect(await out("commit-label")).toBe("Start & open keeper");
  expect(
    await js<boolean>(
      `document.querySelector("${ED} .re-primary").classList.contains("re-keeper")`,
    ),
  ).toBe(true);
  expect(await out("status")).toBe("built by its keeper");
  expect(await out("readback")).toBe(
    "Creates invoice-watch on local, and opens its keeper to build the trigger with you.",
  );

  // Without a hint, C-c C-c says what is missing, at the hint.
  await press("C-c C-c");
  expect(await out("err-trigger")).toStartWith(
    "Say what the trigger should watch",
  );
  expect(await out("footer-error")).toStartWith(
    "Say what the trigger should watch",
  );
  await until(`document.activeElement?.dataset.field === "hint"`);
  // A chip picks what it watches; his own words go over it.
  await click(`${ED} .re-chip[data-act="hint"][data-arg="mail"]`);
  expect(await value("hint")).toBe("mail");
  expect(await has(`${ED} .re-chip.on[data-act="hint"][data-arg="mail"]`)).toBe(
    true,
  );
  expect(await out("err-trigger")).toBe("");
  await js(`document.activeElement.blur()`);
  await js(`document.querySelector("${ED}").scrollTop = 0`);
  await shot("create-wide", 1280, 900);
  await select("hint");
  await type("invoices from my landlord");
  expect(await has(`${ED} .re-chip.on[data-act="hint"]`)).toBe(false);

  await press("C-c C-c");
  await at("/agents/local/invoice-watch-keeper");
  const start = backend.sent.findLast((s) => s.action === "start");
  expect(start?.name).toBe("invoice-watch");
  expect(start?.args[0]).toMatchObject({
    sandbox: true,
    task: "Tell me about the invoices that come in.",
    workspace: null,
    trigger: "invoices from my landlord",
    schedule: {
      every: null,
      cron: ["0 7 * * 1-5", "0 10 * * 0,6"],
      by: null,
    },
  });
  await echoes("Started invoice-watch: its keeper invoice-watch-keeper");
});

test("Start routine without a trigger: Codex leaves the sandbox with a warning and Claude Code takes it back with its hosts, More properties sets the trial and memory, and C-c C-c starts it and opens it", async () => {
  await openNew("Read the Hacker News front page.");
  await fill("name", "hn-brief");
  // Hosts: an address reads as its host, a word that is none stays.
  await js(`document.querySelector('${FIELD("host")}').focus()`);
  await type("https://news.ycombinator.com/news");
  await press("RET");
  await type("hn.algolia.com localhost");
  await press("RET");
  const hosts = () =>
    js<string[]>(
      `[...document.querySelectorAll("${ED} .re-host")].map((h) => h.firstChild.textContent)`,
    );
  expect(await hosts()).toEqual(["news.ycombinator.com", "hn.algolia.com"]);
  expect(await value("host")).toBe("localhost");
  expect(await out("err-access")).toBe(
    "localhost: no host name, as news.ycombinator.com",
  );
  await click(`${ED} [data-act="del-host"][data-arg="hn.algolia.com"]`);
  expect(await hosts()).toEqual(["news.ycombinator.com"]);
  await fill("host", "");
  expect(await out("err-access")).toBe("");

  // lean (Codex) has no sandbox: the runs go outside it, with a warning,
  // and take the profile's own model and effort.
  await pick("profile", "lean (Codex)");
  expect(await value("model")).toBe("");
  expect(await onIn("effort")).toBe("");
  expect(await text(`${ED} [data-row="access"] .re-warn`)).toStartWith(
    "Only Claude Code has a sandbox: a run on codex starts outside it",
  );
  expect(await onIn("sandbox")).toBe("1");
  await press("C-c v");
  await until(`document.querySelector("${ED} .re-yaml")`);
  expect(await text(`${ED} .re-yaml`)).toContain("sandbox: off");
  await press("C-c v");
  // Back on Claude Code, the sandbox holds again, with its hosts, and
  // routines.new's model and effort.
  await pick("profile", "lean (Claude Code)");
  expect(await value("model")).toBe("sonnet");
  expect(await onIn("effort")).toBe("low");
  expect(await has(`${ED} [data-row="access"] .re-warn`)).toBe(false);
  expect(await hosts()).toEqual(["news.ycombinator.com"]);

  // More properties: the trial and the tidy of memory.md.
  expect(await text(`${ED} .re-more`)).toStartWith("▸ More properties");
  await click(`${ED} .re-more`);
  expect(await rows()).toEqual([
    "when",
    "trigger",
    "runs-on",
    "limits",
    "access",
    "more",
    "trial",
    "memory",
  ]);
  await click(ACT("trial", "0"));
  await pick("tidy", "tidy every 30 days");
  await click(ACT("tidy-mode", "ask"));
  expect(await out("more-words")).toBe(
    "trial off · memory every 30 d, asks first",
  );
  await fill("dollars-per-run", "0.5");
  await click(ACT("soft", "1"));
  expect(await out("limits-note")).toStartWith("Soft:");

  const from = backend.sent.length;
  await press("C-c C-c");
  await at("/routines/local/hn-brief");
  await echoes("Started hn-brief");
  expect(backend.sent.slice(from).map((s) => s.action)).toEqual([
    "start",
    "memory",
    "limits",
  ]);
  const [start, memory, limits] = backend.sent.slice(from);
  expect(start?.args[0]).toMatchObject({
    sandbox: true,
    task: "Read the Hacker News front page.",
    workspace: null,
    trigger: null,
    schedule: {
      every: null,
      cron: ["0 7 * * 1-5"],
      by: null,
      domains: ["news.ycombinator.com"],
      trial: false,
      profile: null,
      model: "sonnet",
      effort: "low",
      limits: {
        "runs-per-day": 12,
        "dollars-per-week": 5,
        "dollars-per-run": 0.5,
        "max-minutes": 10,
      },
    },
  });
  expect(memory?.args).toEqual([{ mode: "ask", schedule: { every: "30d" } }]);
  expect(limits?.args).toEqual([true]);
  expect(await text("#echo")).not.toContain("could not");
});

test("q keeps a new routine's draft, which c brings back, and C-c C-k drops it after a yes", async () => {
  await openLedger();
  await press("c");
  await ready("/routines/new");
  await until(`document.activeElement?.closest("${ED} .task-editor")`);
  await type("Keep this draft.");
  await fill("name", "kept-draft");
  await click(ACT("kind", "every"));
  await press("ESC q");
  await echoes(
    "Your draft of the new routine stays until you start, save, or drop it",
  );
  await at("/routines");
  await until(`document.querySelector("${LEDGER} #rows .routine")`);

  await press("c");
  await ready("/routines/new");
  expect(await task()).toBe("Keep this draft.");
  expect(await value("name")).toBe("kept-draft");
  expect(await onIn("kind")).toBe("every");

  // C-c C-k asks first: n keeps it, y drops it.
  await press("C-c C-k");
  await until(CONFIRM);
  expect(await text("#confirm-question")).toBe("Drop the new routine?");
  await press("n");
  await until(`!(${CONFIRM})`);
  expect(await value("name")).toBe("kept-draft");
  await press("C-c C-k");
  await until(CONFIRM);
  await press("y");
  await at("/routines");
  await press("c");
  await ready("/routines/new");
  expect(await task()).toBe("");
  expect(await value("name")).toBe("");
});

test("a refused start shows in the footer and keeps every answer, and a refusal that names the runs a day offers Allow N", async () => {
  const start = backend.start;
  try {
    backend.start = async () => {
      throw new Error("the machine's disk is full");
    };
    await openNew("Water the plants.");
    await fill("name", "plants");
    await pick("model", "opus");
    await press("C-c C-c");
    await until(
      `document.querySelector('${ED} [data-out="footer-error"]').textContent.includes("disk is full")`,
    );
    expect(await out("footer-error")).toStartWith("Could not start plants: ");
    expect(await js<string>("location.pathname")).toBe("/routines/new");
    expect(await task()).toBe("Water the plants.");
    expect(await value("name")).toBe("plants");
    expect(await value("model")).toBe("opus");
    expect(await js<boolean>(`document.querySelector("${ED}").inert`)).toBe(
      false,
    );
    expect(
      await js<boolean>(`document.querySelector("${ED} .re-primary").disabled`),
    ).toBe(false);

    backend.start = async () => {
      throw new Error(
        "the schedule is due 24 times a day, above the 12 runs a day that plants gets: allow 24 with --runs-per-day 24, or change the schedule first",
      );
    };
    await press("C-c C-c");
    await until(
      `document.querySelector('${ED} [data-out="footer-error"] [data-act="allow"]')`,
    );
    await click(`${ED} [data-out="footer-error"] [data-act="allow"]`);
    expect(await value("runs-per-day")).toBe("24");
    expect(await out("footer-error")).toBe("");
  } finally {
    backend.start = start;
  }
});

// ---------------------------------------------------------------------------
// An existing routine

test("e on the Ledger and on the opened routine opens the editor beside the log book, s-f and s-b step between them, q goes back, and a Setup row or a tile opens it at its property", async () => {
  await openLedger();
  await until(
    `document.querySelector('${LEDGER} [data-key="local/morning-brief"]')`,
  );
  await click(`${LEDGER} [data-key="local/morning-brief"]`);
  await press("e");
  await ready("/routines/local/morning-brief/edit");
  expect(await text(`${ED} [data-out="title"]`)).toBe("Edit morning-brief");
  expect(await value("name")).toBe("morning-brief");
  expect(
    await js<boolean>(`document.querySelector('${FIELD("name")}').readOnly`),
  ).toBe(true);
  expect(
    await js<boolean>(`document.querySelector('${FIELD("machine")}').disabled`),
  ).toBe(false);
  expect(await value("machine")).toBe("local");
  expect(await value("workspace")).toBe("news");
  // The log book of the routine is beside it, and More properties is open.
  expect(await text(`${LOG} #scope`)).toBe("local/morning-brief");
  expect(
    await has(
      ".window.active .routines-page > .routine-editor + .part-divider + .routines-log",
    ),
  ).toBe(true);
  expect(await rows()).toContain("memory");
  expect(await rows()).toContain("approver");
  expect(await out("readback")).toBe(
    "Editing morning-brief beside its log book: s-f goes there.",
  );
  const activePart = () =>
    js<string>(
      `[...document.querySelector(".window.active .part:not(.inactive-part)").classList].join(" ")`,
    );
  expect(await activePart()).toContain("routine-editor");
  await press("s-f");
  expect(await activePart()).toContain("routines-log");
  await press("s-b");
  expect(await activePart()).toContain("routine-editor");
  // q goes back where it came from: the Ledger.
  await press("q");
  await at("/routines");

  // From the opened routine, e opens it and q goes back there.
  await load(new URL("routines/local/morning-brief", base).href);
  await until(`document.querySelector('${OPENED} [data-key="setup runs on"]')`);
  await press("e");
  await ready("/routines/local/morning-brief/edit");
  await press("q");
  await at("/routines/local/morning-brief");

  // A Setup row opens the editor at its property, by a click and by RET.
  /** Opens the editor from the opened routine by `how`, and gives the property that has the focus. */
  const focusFrom = async (how: () => Promise<unknown>) => {
    await until(
      `document.querySelector('${OPENED} [data-key="setup runs on"]')`,
    );
    await how();
    await ready("/routines/local/morning-brief/edit");
    await until(`document.activeElement?.closest("${ED}")`);
    const section = await js<string>(
      `document.activeElement.closest("[data-section]")?.dataset.section ?? ""`,
    );
    await press("ESC q");
    await at("/routines/local/morning-brief");
    return section;
  };
  expect(
    await focusFrom(() => click(`${OPENED} [data-key="setup runs on"]`)),
  ).toBe("runs-on");
  expect(
    await focusFrom(async () => {
      await click(`${OPENED} [data-key="setup limits"]`);
    }),
  ).toBe("limits");
  expect(
    await focusFrom(async () => {
      await js(
        `document.querySelector('${OPENED} [data-key="setup task"]').click()`,
      );
    }),
  ).toBe("task");
  expect(
    await focusFrom(() => click(`${OPENED} [data-key="setup trial"]`)),
  ).toBe("trial");
  // RET on a selected Setup row does the same.
  expect(
    await focusFrom(async () => {
      await press("1 n n");
      expect(await keysOf(`${OPENED} .selected`)).toEqual(["setup when"]);
      await press("RET");
    }),
  ).toBe("when");
  // The tiles: Next opens it at the schedule, Budget at the limits.
  expect(
    await focusFrom(() => click(`${OPENED} .tile[data-step="when"]`)),
  ).toBe("when");
  expect(
    await focusFrom(() => click(`${OPENED} .tile[data-step="limits"]`)),
  ).toBe("limits");
});

test("an edit marks each changed property, reads the changes back, shows them in the YAML, and C-c C-c turns the trigger on first and then saves the rest", async () => {
  await load(new URL("routines/local/morning-brief/edit", base).href);
  await ready("/routines/local/morning-brief/edit");
  expect(await out("status")).toBe("no changes");
  expect(
    await js<boolean>(`document.querySelector("${ED} .re-primary").disabled`),
  ).toBe(true);
  expect(await dirty()).toEqual([]);
  // Two sets of days, each with its time.
  expect(await onIn("kind")).toBe("times");
  expect([await value("t0.0"), await value("t1.0")]).toEqual([
    "07:00",
    "09:00",
  ]);
  await click(ACT("add-time", "0"));
  await type("12:30");
  await js(`document.activeElement.blur()`);
  expect(await dirty()).toEqual(["when"]);
  expect(await out("status")).toBe("1 changed");
  expect(await out("commit-label")).toBe("Save 1 change");
  await shot("edit-wide", 1440, 900);

  await pick("model", "opus");
  await click(ACT("effort", "high"));
  await fill("dollars-per-week", "8");
  await click(ACT("soft", "1"));
  await click(ACT("trial", "1"));
  await click(ACT("tidy-mode", "ask"));
  await pick("approver", "opus · high");
  await toTaskEnd();
  await type(" Add the weather.");
  await click(ACT("trigger-state", "on"));
  expect(await dirty()).toEqual([
    "when",
    "trigger",
    "runs-on",
    "limits",
    "trial",
    "memory",
    "approver",
    "task",
  ]);
  expect(await out("status")).toBe("10 changed");
  expect(await out("commit-label")).toBe("Save 10 changes");
  expect(await out("readback")).toStartWith("10 changes: ");
  expect(await out("readback")).toContain("trigger off → on");

  // Cron carries the four lines over, and takes a fifth.
  await click(ACT("kind", "cron"));
  expect(await Promise.all(["cron0", "cron1", "cron2"].map(value))).toEqual([
    "0 7 * * 1-5",
    "30 12 * * 1-5",
    "0 9 * * 0,6",
  ]);
  await click(ACT("add-cron"));
  await type("0 18 * * 5");
  await js(`document.activeElement.blur()`);

  // The YAML marks what goes and what comes, and the lines that stay.
  await press("C-c v");
  await until(`document.querySelector("${ED} .re-yaml")`);
  expect(await out("yaml-dot")).toBe(" ●");
  const adds = await yaml("add");
  const drops = await yaml("del");
  const stays = await yaml("plain");
  for (const line of [
    "workspace: news",
    "cron:",
    '  - "0 7 * * 1-5"',
    '  - "0 9 * * 0,6"',
    "  max-minutes: 10",
    "  runs-per-day: 12",
  ])
    expect(stays).toContain(line);
  for (const line of [
    '  - "30 12 * * 1-5"',
    '  - "0 18 * * 5"',
    "  model: opus",
    "  effort: high",
    "  dollars-per-week: 8",
    "trigger: on",
    "trial: on",
    "limits: soft",
    "approver: opus · high",
  ])
    expect(adds).toContain(line);
  for (const line of [
    "  model: sonnet",
    "  effort: low",
    "trigger: off",
    "trial: off",
    "limits: hard",
    "approver: the machine's",
  ])
    expect(drops).toContain(line);
  await shot("edit-cron-yaml", 1440, 900);

  const from = backend.sent.length;
  await press("C-c C-c");
  await at("/routines/local/morning-brief");
  expect(backend.sent.slice(from).map((s) => s.action)).toEqual([
    "trigger",
    "set",
    "trial",
    "limits",
    "approver",
    "memory",
  ]);
  const [trigger, set, trial, limits, approver, memory] =
    backend.sent.slice(from);
  expect(trigger?.args).toEqual([{ do: "on", runsPerDay: null }]);
  expect(set?.args[0]).toEqual({
    task: "What a run of morning-brief does. Add the weather.",
    every: null,
    cron: ["0 7 * * 1-5", "30 12 * * 1-5", "0 9 * * 0,6", "0 18 * * 5"],
    model: "opus",
    effort: "high",
    limits: { "dollars-per-week": 8 },
  });
  expect(trial?.args).toEqual([true]);
  expect(limits?.args).toEqual([true]);
  expect(approver?.args).toEqual([{ model: "opus", effort: "high" }]);
  expect(memory?.args).toEqual([{ mode: "ask" }]);
  await echoes("Changed morning-brief: ");
  // The draft went with the save: the editor shows the routine as it is now.
  await press("e");
  await ready("/routines/local/morning-brief/edit");
  expect(await out("status")).toBe("no changes");
  expect(await onIn("trigger-state")).toBe("on");
  await press("q");
  await at("/routines/local/morning-brief");
});

test("Off over the runs a day offers Allow N in place, and a save with more changes sends set before the trigger's off, then the record's switches", async () => {
  await load(new URL("routines/local/mail-filer/edit", base).href);
  await ready("/routines/local/mail-filer/edit");
  expect(await onIn("trigger-state")).toBe("on");
  expect(await out("over")).toBe("");
  await click(ACT("trigger-state", "off"));
  expect(await text(`${ED} [data-row="trigger"] .re-info`)).toStartWith(
    "Off: each due time wakes a run",
  );
  expect(await out("over")).toContain("288 runs a day");
  await click(ACT("allow", "288"));
  expect(await value("runs-per-day")).toBe("288");
  expect(await out("over")).toBe("");
  await pick("model", "opus");
  await click(ACT("trial", "1"));
  await click(ACT("soft", "0"));
  await pick("approver", "opus · low");
  await click(ACT("tidy-mode", "ask"));

  const from = backend.sent.length;
  await press("C-c C-c");
  await at("/routines/local/mail-filer");
  expect(backend.sent.slice(from).map((s) => s.action)).toEqual([
    "set",
    "trigger",
    "trial",
    "limits",
    "approver",
    "memory",
  ]);
  const [set, trigger, trial, limits] = backend.sent.slice(from);
  expect(set?.args[0]).toEqual({
    model: "opus",
    limits: { "runs-per-day": 288 },
  });
  expect(trigger?.args).toEqual([{ do: "off", runsPerDay: null }]);
  expect(trial?.args).toEqual([true]);
  expect(limits?.args).toEqual([false]);

  // With only the runs a day besides, they go with the trigger in one act.
  await load(new URL("routines/local/rss-digest/edit", base).href);
  await ready("/routines/local/rss-digest/edit");
  await click(ACT("trigger-state", "off"));
  await click(ACT("allow", "24"));
  const one = backend.sent.length;
  await press("C-c C-c");
  await at("/routines/local/rss-digest");
  expect(backend.sent.slice(one)).toEqual([
    {
      action: "trigger",
      name: "rss-digest",
      args: [{ do: "off", runsPerDay: 24 }],
    },
  ]);
});

test("Remove… asks its yes in place and the save removes the trigger, and + Add trigger via keeper takes a hint and opens the keeper", async () => {
  await load(new URL("routines/local/mail-filer/edit", base).href);
  await ready("/routines/local/mail-filer/edit");
  expect(
    await js<string[]>(
      `[...document.querySelectorAll('${ED} [data-row="trigger"] button')].map((b) => b.textContent)`,
    ),
  ).toEqual(["On (script + triage)", "Off", "Talk to keeper", "Remove…"]);
  await click(REMOVE);
  expect(await text(`${ED} [data-row="trigger"] .re-warn`)).toStartWith(
    "Remove the trigger, its script, its listener, and its triage when you save?",
  );
  expect(await dirty()).toEqual([]);
  // Cancel keeps it.
  await click(ACT("remove-trigger", "no"));
  expect(await has(ACT("trigger-state", "on"))).toBe(true);
  expect(await dirty()).toEqual([]);
  // Yes marks the removal, and Keep it takes it back.
  await click(REMOVE);
  await click(ACT("remove-trigger", "yes"));
  expect(await text(`${ED} [data-row="trigger"] .re-warn`)).toStartWith(
    "The save removes the trigger and its triage",
  );
  expect(await dirty()).toEqual(["trigger"]);
  expect(await out("readback")).toBe("1 change: trigger removed");
  await click(ACT("keep-trigger"));
  expect(await dirty()).toEqual([]);
  await click(REMOVE);
  await click(ACT("remove-trigger", "yes"));
  await press("C-c C-c");
  await at("/routines/local/mail-filer");
  expect(await sentNext("trigger")).toEqual({
    action: "trigger",
    name: "mail-filer",
    args: [{ do: "remove", runsPerDay: null }],
  });

  // None: + Add trigger via keeper asks what it should watch.
  await load(new URL("routines/local/backup-check/edit", base).href);
  await ready("/routines/local/backup-check/edit");
  expect(await text(`${ED} [data-row="trigger"]`)).toContain(
    "None: each due time wakes a run.",
  );
  await click(ACT("add-trigger"));
  expect(await focusedField()).toBe("hint");
  expect(
    await js<string[]>(
      `[...document.querySelectorAll('${ED} [data-row="trigger"] .re-chip')].map((b) => b.textContent)`,
    ),
  ).toEqual(["mail", "Slack", "a web page", "a command's output"]);
  // Its Cancel folds it, and the keeper needs a hint.
  await click(`${ED} [data-row="trigger"] .re-line [data-act="add-trigger"]`);
  expect(await has(FIELD("hint"))).toBe(false);
  await click(ACT("add-trigger"));
  await click(ACT("ask-keeper"));
  expect(await out("footer-error")).toBe(
    "Say what the trigger should watch: pick one, or write a hint.",
  );
  await select("hint");
  await type("a new backup");
  await click(ACT("ask-keeper"));
  await at("/agents/local/backup-check-keeper");
  expect(await sentNext("keeper")).toEqual({
    action: "keeper",
    name: "backup-check",
    args: ["a new backup"],
  });
});

test("an editor in a narrow window stacks over its log book and never scrolls sideways", async () => {
  try {
    await viewport(680, 1000);
    await load(new URL("routines/local/morning-brief/edit", base).href);
    await ready("/routines/local/morning-brief/edit");
    expect(
      await js<string>(
        `getComputedStyle(document.querySelector(".window.active .routines-page")).flexDirection`,
      ),
    ).toBe("column");
    // A third time beside the weekend's.
    await click(ACT("add-time", "1"));
    await type("11:00");
    await js(`document.activeElement.blur()`);
    expect(await out("status")).toBe("1 changed");
    /** The elements of the editor that reach past its sides, other than in a part that scrolls by itself. */
    const wide = () =>
      js<string[]>(`(() => {
        const root = document.querySelector("${ED}");
        const box = root.getBoundingClientRect();
        return [...root.querySelectorAll("*")]
          .filter((el) => !el.closest(".re-yaml, [hidden]"))
          .filter((el) => {
            const b = el.getBoundingClientRect();
            return b.width > 0 && (b.left < box.left - 1 || b.right > box.right + 1);
          })
          .map((el) => el.className || el.tagName);
      })()`);
    expect(await wide()).toEqual([]);
    expect(
      await js<boolean>(
        `(() => { const r = document.querySelector("${ED}"); return r.scrollWidth <= r.clientWidth; })()`,
      ),
    ).toBe(true);
    await press("C-c v");
    await until(`document.querySelector("${ED} .re-yaml")`);
    expect(await wide()).toEqual([]);
    await press("C-c v");
    await shot("edit-narrow", 680, 1000);
    // A phone's width stacks each row's key over its value.
    await viewport(400, 900);
    expect(
      await js<number>(
        `getComputedStyle(document.querySelector("${ED} .re-row")).gridTemplateColumns.split(" ").length`,
      ),
    ).toBe(1);
    expect(await wide()).toEqual([]);
  } finally {
    await viewport(WIDTH, HEIGHT);
  }
});

test("two windows of an editor show one draft: an edit in either shows in both, and a save sends both back", async () => {
  await load(new URL("routines/local/slack-watch/edit", base).href);
  await ready("/routines/local/slack-watch/edit");
  const other = await splitWindow();
  /** The element of the other window's editor that `selector` names, as a JS expression. */
  const inOther = (selector: string) =>
    `document.querySelector(${JSON.stringify(`.window[data-window="${other}"] .routine-editor ${selector}`)})`;
  try {
    await until(inOther('.re-rows [data-row="when"]'));
    const otherValue = (name: string) =>
      js<string>(`${inOther(`[data-field="${name}"]`)}.value`);
    const otherTask = () =>
      js<string>(`${inOther(".task-editor textarea")}.value`);
    // An edit in the active window shows in the other.
    await pick("model", "opus");
    expect(await otherValue("model")).toBe("opus");
    await toTaskEnd();
    await type(" Twice.");
    expect(await otherTask()).toBe("What a run of slack-watch does. Twice.");
    // And one in the other window shows in the active one, without its
    // task's editor writing an older text back.
    await js(`document.activeElement.blur()`);
    await js(`(() => {
      const el = ${inOther('[data-field="dollars-per-week"]')};
      el.value = "9";
      el.dispatchEvent(new Event("input", { bubbles: true }));
      const box = ${inOther(".task-editor textarea")};
      box.value += " Thrice.";
      box.dispatchEvent(new Event("input", { bubbles: true }));
    })()`);
    expect(await value("dollars-per-week")).toBe("9");
    expect(await task()).toBe("What a run of slack-watch does. Twice. Thrice.");
    expect(await out("status")).toBe(
      await js<string>(`${inOther('[data-out="status"]')}.textContent`),
    );
    // A save from one window sends both back.
    const from = backend.sent.length;
    await press("C-c C-c");
    await at("/routines/local/slack-watch");
    await until(`!document.querySelector(".routine-editor")`);
    expect(backend.sent.slice(from)).toEqual([
      {
        action: "set",
        name: "slack-watch",
        args: [
          {
            task: "What a run of slack-watch does. Twice. Thrice.",
            model: "opus",
            limits: { "dollars-per-week": 9 },
          },
        ],
      },
    ]);
  } finally {
    await press("C-x 1");
  }
});

test("while a save runs, no window edits, saves, or drops the draft, and an editor opened again waits for it and goes back with it", async () => {
  const set = backend.set;
  let release = () => {};
  const held = new Promise<void>((done) => {
    release = done;
  });
  try {
    backend.set = async (...args) => {
      await held;
      return set(...args);
    };
    await load(new URL("routines/local/bike-watch/edit", base).href);
    await ready("/routines/local/bike-watch/edit");
    await pick("model", "opus");
    const from = backend.sent.length;
    await press("C-c C-c");
    await until(
      `document.querySelector('${ED} [data-out="status"]').textContent === "saving…"`,
    );
    expect(await js<boolean>(`document.querySelector("${ED}").inert`)).toBe(
      true,
    );
    // An edit does not take, C-c C-c sends nothing more, and C-c C-k asks
    // nothing.
    await click(FIELD("model"));
    expect(await has(".menu:popover-open")).toBe(false);
    await press("C-c C-c");
    await press("C-c C-k");
    expect(await js<boolean>(CONFIRM)).toBe(false);
    // q leaves the save running; e opens the editor again, which waits.
    await press("q");
    await at("/routines/local/bike-watch");
    await until(
      `document.querySelector('${OPENED} [data-key="setup runs on"]')`,
    );
    await press("e");
    await ready("/routines/local/bike-watch/edit");
    expect(await out("status")).toBe("saving…");
    expect(await js<boolean>(`document.querySelector("${ED}").inert`)).toBe(
      true,
    );
    release();
    await until(`!document.querySelector("${ED}")`);
    await at("/routines/local/bike-watch");
    expect(backend.sent.slice(from)).toEqual([
      { action: "set", name: "bike-watch", args: [{ model: "opus" }] },
    ]);
  } finally {
    release();
    backend.set = set;
  }
});

test("a parked draft takes the routine's changes that came while no window showed it, and keeps a trigger's hint", async () => {
  await load(new URL("routines/local/slack-watch/edit", base).href);
  await ready("/routines/local/slack-watch/edit");
  await toTaskEnd();
  await type(" Parked.");
  await press("C-x C-j");
  await echoes("Your draft of slack-watch stays");
  await at("/routines/local/slack-watch");
  // Another page sets its runs a day.
  expect(
    await js<boolean>(
      `fetch("/api/routines/local/slack-watch/set", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ change: { limits: { "runs-per-day": 7 } } }) }).then((r) => r.ok)`,
    ),
  ).toBe(true);
  await until(
    `document.querySelector('${OPENED} [data-key="setup limits"]')?.textContent.includes("7 a day")`,
  );
  await press("e");
  await ready("/routines/local/slack-watch/edit");
  expect(await value("runs-per-day")).toBe("7");
  expect(await task()).toEndWith(" Parked.");
  expect(await dirty()).toEqual(["task"]);
  await press("C-c C-k");
  await until(CONFIRM);
  await press("y");
  await at("/routines/local/slack-watch");

  // A hint for a trigger to add is a draft too: photo-sorter has no trigger.
  await load(new URL("routines/local/photo-sorter/edit", base).href);
  await ready("/routines/local/photo-sorter/edit");
  await click(ACT("add-trigger"));
  await type("new photos in the inbox");
  await press("C-x C-j");
  await echoes("Your draft of photo-sorter stays");
  await at("/routines/local/photo-sorter");
  await press("C-x <left>");
  await ready("/routines/local/photo-sorter/edit");
  expect(await value("hint")).toBe("new photos in the inbox");
  expect(
    await js<boolean>(
      `document.querySelector('${ACT("ask-keeper")}').disabled`,
    ),
  ).toBe(false);
  await press("C-c C-k");
  await until(CONFIRM);
  await press("y");
  await at("/routines/local/photo-sorter");
});

test("#focus=by goes to the deadline's field, on a routine that repeats until a deadline and on a once routine", async () => {
  await load(new URL("routines/local/parcel-wait/edit#focus=by", base).href);
  await ready("/routines/local/parcel-wait/edit");
  await until(`document.activeElement?.dataset.field === "by"`);
  expect(await onIn("kind")).toBe("every");

  // bike-watch becomes a once routine.
  await load(new URL("routines/local/bike-watch/edit", base).href);
  await ready("/routines/local/bike-watch/edit");
  await click(ACT("kind", "once"));
  await type("fri 18:00");
  await press("C-c C-c");
  await at("/routines/local/bike-watch");
  await load(new URL("routines/local/bike-watch/edit#focus=by", base).href);
  await ready("/routines/local/bike-watch/edit");
  expect(await onIn("kind")).toBe("once");
  await until(`document.activeElement?.dataset.field === "by"`);
});

test("a routine whose ROUTINE.md does not parse says why", async () => {
  await load(new URL("routines/local/feed-watch/edit", base).href);
  await until(
    `document.querySelector('${ED} [data-out="notice"]')?.textContent`,
  );
  expect(await out("notice")).toBe(
    `feed-watch's ROUTINE.md does not parse: ROUTINE.md, line 3: every must be a duration such as 5m, not "often"`,
  );
});

test("a word in the host field that is no host name keeps a new routine from starting, also after C-c v, and a host there counts without RET", async () => {
  await openNew("Check the shop for the blue kettle.");
  await fill("name", "kettle-check");
  // The key column holds its longest key on one line.
  await click(ACT("want-trigger", "1"));
  expect(
    await js<boolean>(`(() => {
      const height = (row) => document.querySelector('${ED} [data-row="' + row + '"] .re-key').getBoundingClientRect().height;
      return height("runs") === height("access");
    })()`),
  ).toBe(true);
  await click(ACT("want-trigger", "0"));
  await js(`document.querySelector('${FIELD("host")}').focus()`);
  await type("github");
  await press("C-c v");
  await until(`document.querySelector("${ED} .re-yaml")`);
  await press("C-c v");
  await until(`document.querySelector('${FIELD("host")}')`);
  expect(await value("host")).toBe("github");
  expect(await out("err-access")).toBe(
    "github: no host name, as news.ycombinator.com",
  );
  const from = backend.sent.length;
  await press("C-c C-c");
  await until(
    `document.querySelector('${ED} [data-out="footer-error"]').textContent.includes("github: no host name")`,
  );
  expect(await focusedField()).toBe("host");
  expect(backend.sent.length).toBe(from);
  await select("host");
  await type("github.com");
  await press("C-c C-c");
  await at("/routines/local/kettle-check");
  expect(await sentNext("start")).toMatchObject({
    args: [{ schedule: { domains: ["github.com"] } }],
  });
});

// ---------------------------------------------------------------------------
// Workspaces

test("the Setup row workspace opens the editor at the workspace, whose ama menu offers every workspace and New workspace…, and a save sends the new one, or none", async () => {
  const row = `${OPENED} [data-key="setup workspace"]`;
  await load(new URL("routines/local/mail-filer", base).href);
  await until(`document.querySelector('${row}')`);
  expect(await text(row)).toContain("mail");
  await click(row);
  await ready("/routines/local/mail-filer/edit");
  await until(`document.activeElement?.dataset.field === "workspace"`);
  expect(await value("workspace")).toBe("mail");
  // Clicking the workspace pill opens ama's menu showing all workspaces, not
  // just the currently selected one, plus No workspace and New workspace….
  await click(FIELD("workspace"));
  await until(`document.querySelector(".menu:popover-open .menu-item")`);
  expect(await menuItems()).toEqual(
    expect.arrayContaining([
      "infra",
      "mail",
      "news",
      NO_WORKSPACE,
      "New workspace…",
    ]),
  );
  // Close with ESC, then pick New workspace… and cancel with ESC, then type a
  // custom name and confirm with Enter, then pick an existing one from the menu.
  await press("ESC");
  await until(`!document.querySelector(".menu:popover-open")`);
  await pick("workspace", "New workspace…");
  await until(
    `document.activeElement?.matches('input[data-field="workspace"]')`,
  );
  await select("workspace");
  await type("draft-ws");
  await press("ESC");
  expect(await value("workspace")).toBe("mail");
  await pick("workspace", "New workspace…");
  await until(
    `document.activeElement?.matches('input[data-field="workspace"]')`,
  );
  await select("workspace");
  await type("team-ops");
  await press("RET");
  expect(await value("workspace")).toBe("team-ops");
  await pick("workspace", "news");
  expect(await dirty()).toEqual(["workspace"]);
  expect(await out("readback")).toBe("1 change: workspace mail → news");
  await press("C-c C-c");
  await at("/routines/local/mail-filer");
  expect(await sentNext("set")).toEqual({
    action: "set",
    name: "mail-filer",
    args: [{ workspace: "news" }],
  });
  await until(`document.querySelector('${row}')?.textContent.includes("news")`);
  // Picking No workspace from the menu takes the line out.
  await click(row);
  await ready("/routines/local/mail-filer/edit");
  await until(`document.activeElement?.dataset.field === "workspace"`);
  await pick("workspace", NO_WORKSPACE);
  expect(await out("readback")).toBe("1 change: workspace news → No workspace");
  await press("C-c C-c");
  await at("/routines/local/mail-filer");
  expect(await sentNext("set")).toEqual({
    action: "set",
    name: "mail-filer",
    args: [{ workspace: null }],
  });
});

const PALETTE_INPUT = "#palette-input";
const activeEntry = () =>
  js<string>(
    `document.querySelector("#palette-list li[aria-selected=true]")?.textContent ?? ""`,
  );
const entries = () =>
  js<string>(`document.getElementById("palette-list")?.textContent ?? ""`);

/**
 * Opens the rename of the workspace `name` as the Ledger does: C-x C-j from
 * one of its routines puts the cursor on it, u goes to its workspace's
 * heading, and e there renames the workspace (D79).
 */
async function openWorkspaceRename(name: string): Promise<void> {
  const routine = backend.views.find((v) => workspaceOf(v) === name)?.name;
  if (!routine) throw new Error(`No routine is in the workspace ${name}`);
  await load(new URL(`routines/local/${routine}`, base).href);
  await until(
    `document.querySelector(".routine-open [data-key='setup workspace']")`,
  );
  await press("C-x C-j");
  await until(
    `document.querySelector(".window.active .routines #rows .routine.selected")`,
  );
  await press("u");
  await press("e");
}

test("the rename of a workspace sets the new name on each of its routines, says live what RET does, and a routine whose machine refuses keeps the old name until the same rename again", async () => {
  await openWorkspaceRename("infra");
  await until(
    `document.querySelector("${PALETTE_INPUT}").placeholder === "Rename the workspace infra to:"`,
  );
  // The name is filled in and selected, so typing replaces it.
  expect(
    await js<string>(`document.querySelector("${PALETTE_INPUT}").value`),
  ).toBe("infra");
  expect(await activeEntry()).toContain("infra is its name already");
  expect(await entries()).toContain("No workspace: take the line out");
  await type("x".repeat(41));
  expect(await activeEntry()).toContain("at most 40 characters");
  await js(`document.querySelector("${PALETTE_INPUT}").select()`);
  // A name that a workspace has joins the two.
  await type("mail");
  expect(await activeEntry()).toContain("Join mail");
  expect(await activeEntry()).toContain("parcel-wait · local");
  await js(`document.querySelector("${PALETTE_INPUT}").select()`);
  await type("ops");
  expect(await activeEntry()).toContain("Rename to ops");
  expect(await activeEntry()).toContain(
    "its 2 routines (infra-guard, backup-check · local)",
  );
  // backup-check's machine does not answer: it keeps infra, and the echo
  // area says so.
  const set = backend.set;
  backend.set = async (target, name, change) => {
    if (name === "backup-check") throw new Error("ssh: connection refused");
    return set(target, name, change);
  };
  try {
    await press("RET");
    await until(
      `document.getElementById("echo").textContent.startsWith("Renamed 1 of 2")`,
    );
  } finally {
    backend.set = set;
  }
  expect(await text("#echo")).toContain("backup-check on local");
  expect(await text("#echo")).toContain("kept infra");
  expect(await sentNext("set")).toEqual({
    action: "set",
    name: "infra-guard",
    args: [{ workspace: "ops" }],
  });
  const workspace = (name: string) =>
    backend.views.find((v) => v.name === name)?.workspace;
  expect(workspace("infra-guard")).toBe("ops");
  expect(workspace("backup-check")).toBe("infra");
  // The same rename again finishes it: ops is a workspace now, so it joins.
  await openWorkspaceRename("infra");
  await until(
    `document.querySelector("${PALETTE_INPUT}").placeholder === "Rename the workspace infra to:"`,
  );
  await type("ops");
  expect(await activeEntry()).toContain("Join ops");
  expect(await activeEntry()).toContain("its routine (backup-check · local)");
  await press("RET");
  await until(
    `document.getElementById("echo").textContent === "Renamed the workspace infra to ops: 1 routine"`,
  );
  expect(workspace("backup-check")).toBe("ops");
});

test("the rename of a workspace to No workspace takes the line out of its routines, and the rename of No workspace gives the line to each routine without one", async () => {
  const workspace = (name: string) =>
    backend.views.find((v) => v.name === name)?.workspace;
  // infra-guard and backup-check share a workspace: infra, or the name that
  // the test before gave it.
  const shared = workspace("infra-guard");
  if (!shared || workspace("backup-check") !== shared)
    throw new Error("infra-guard and backup-check are in no shared workspace");
  await openWorkspaceRename(shared);
  await until(
    `document.querySelector("${PALETTE_INPUT}").placeholder === "Rename the workspace ${shared} to:"`,
  );
  await type("no workspace");
  expect(await activeEntry()).toContain("No workspace: take the line out");
  await press("RET");
  await until(
    `document.getElementById("echo").textContent === "Renamed the workspace ${shared} to No workspace: 2 routines"`,
  );
  expect(await sentNext("set")).toMatchObject({ args: [{ workspace: null }] });
  expect(workspace("infra-guard")).toBeNull();
  expect(workspace("backup-check")).toBeNull();
  // No workspace's own rename offers no taking out: its routines have no
  // line.
  await openWorkspaceRename(NO_WORKSPACE);
  await until(
    `document.querySelector("${PALETTE_INPUT}").placeholder === "Rename the workspace No workspace to:"`,
  );
  expect(await entries()).not.toContain("take the line out");
  await type("home");
  expect(await activeEntry()).toContain("Rename to home");
  await press("RET");
  await until(
    `document.getElementById("echo").textContent.startsWith("Renamed the workspace No workspace to home:")`,
  );
  expect(await sentNext("set")).toMatchObject({
    args: [{ workspace: "home" }],
  });
  expect(workspace("infra-guard")).toBe("home");
  expect(workspace("backup-check")).toBe("home");
  expect(workspace("parcel-wait")).toBe("mail");
});
