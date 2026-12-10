// Keyboard check of the routine question box (routine-ask.ts) and its
// flows (routines-forms.ts), in headless Chrome: Start's questions from
// the task to the review, the keeper's path, a schedule over the runs a
// day with its way past, refusals that keep the box open, answers that a
// leave keeps, and Change's list, steps, and save.
//
// The test dashboard serves the fixture routines (fixtureRoutinesBackend
// in src/server/fixtures/routines.ts) on its one machine, "local"; its
// `sent` shows what the page posted. config.yaml's routines.new gives a
// new routine sonnet · low and the limits 12, $5, $0.25, and 10 minutes.
//
// With AMA_SHOTS set to a folder, it saves screenshots of the box there.

import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { fixtureRoutinesBackend } from "../src/server/fixtures/routines.ts";
import { NO_WORKSPACE, workspaceOf } from "../src/view/routines.ts";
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
import { CHECK_MS, fakeSession } from "./fake-session.ts";

const session = fakeSession("keys");

setDefaultTimeout(CHECK_MS);

let dashboard: Awaited<ReturnType<typeof startTestDashboard>> | undefined;
let base = "";
const backend = fixtureRoutinesBackend();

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
}, 60_000);

afterAll(async () => {
  await stopChrome();
  await dashboard?.stop();
  await session.stop();
}, 30_000);

const BOX = `document.getElementById("routine-ask")`;
const open = () => js<boolean>(`${BOX}.open`);
/** Waits until the box asks the question that starts with `prompt`. */
const asks = (prompt: string) =>
  until(
    `${BOX}.open && ${BOX}.querySelector(".ask-prompt").textContent.startsWith(${JSON.stringify(prompt)})`,
  );
/** The text of the active choice. */
const active = () =>
  js<string>(
    `${BOX}.querySelector('.ask-list li[aria-selected="true"]')?.textContent ?? ""`,
  );
const said = () => js<string>(`${BOX}.querySelector(".ask-say").textContent`);
const foot = () =>
  js<string>(
    `${BOX}.querySelector(".ask-foot:not([hidden])")?.textContent ?? ""`,
  );
const echoed = () => text("#echo");
/** Puts text into the box's focused field as a paste would. */
const fill = (value: string) =>
  js(
    `(() => { const f = document.activeElement; f.value = ${JSON.stringify(value)}; f.dispatchEvent(new Event("input", { bubbles: true })); })()`,
  );

/** The last post of `action` that the page sent. */
async function sentNext(action: string) {
  for (let i = 0; i < 100 && backend.sent.at(-1)?.action !== action; i++)
    await Bun.sleep(50);
  return backend.sent.at(-1);
}

async function shot(name: string, width: number): Promise<void> {
  const dir = process.env.AMA_SHOTS;
  if (!dir) return;
  await cdp("Emulation.setDeviceMetricsOverride", {
    width,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await js(
    "new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))",
  );
  const { data } = await cdp<{ data: string }>("Page.captureScreenshot", {
    format: "png",
  });
  await mkdir(dir, { recursive: true });
  await Bun.write(join(dir, `${name}.png`), Buffer.from(data, "base64"));
  await cdp("Emulation.clearDeviceMetricsOverride", {});
}

/** Opens the Routines page, and the start's questions with the palette's routine-start. */
async function startRoutine(): Promise<void> {
  await load(new URL("routines", base).href);
  await until(`document.querySelectorAll(".routines #rows .routine").length`);
  await press("M-x");
  await until(`document.getElementById("palette").open`);
  await type("routine-start");
  await press("RET");
  await asks("What should it do?");
}

test("routine-start asks the task, the name, how it repeats, whether it gets a trigger, when, runs on, limits, and access, shows a review, and RET walks the quick path", async () => {
  await startRoutine();
  // A default is a value, never a placeholder, and the box says why an
  // answer waits.
  expect(
    await js<number>(
      `${BOX}.querySelectorAll("[placeholder]:not([placeholder=''])").length`,
    ),
  ).toBe(0);
  await press("RET");
  await until(`${BOX}.querySelector(".ask-say").textContent !== ""`);
  expect(await said()).toBe(
    "Say what it should do first: a run starts from this text.",
  );
  await type("Read the Hacker News front page.");
  await press("RET");
  // The name comes from the task; a name that breaks the rule warns at
  // once, and RET keeps the box with what he typed.
  await asks("What do we call it?");
  expect(await js<string>("document.activeElement.value")).toBe(
    "hacker-news-front",
  );
  await type("Tax");
  expect(await active()).toContain("lowercase");
  await press("RET");
  expect(await said()).toStartWith("The name: ");
  expect(await js<string>("document.activeElement.value")).toBe("Tax");
  await fill("hn-brief");
  await press("RET");
  await asks("Which workspace?");
  await press("RET");
  await asks("How does it repeat?");
  await press("RET");
  await asks("Add a trigger?");
  await press("RET");
  // When reads what he types, with its words, its cron line, its next
  // times, and its count against the runs a day.
  await asks("When should it run?");
  await type("weekdays 7");
  expect(await active()).toContain("Your reading:");
  expect(await active()).toContain("cron: 0 7 * * 1-5");
  expect(await foot()).toContain("1 run a day · the limit is 12");
  await shot("start-when-1400", 1400);
  await shot("start-when-680", 680);
  await press("RET");
  // Runs on, the limits, and access start on their defaults.
  await asks("What should its runs use?");
  expect(await active()).toContain("lean (Claude Code) · sonnet · low");
  await press("RET");
  await asks("What may it spend?");
  expect(
    await js<string[]>(
      `[...${BOX}.querySelectorAll(".ask-limits input")].map((i) => i.value)`,
    ),
  ).toEqual(["12", "5", "0.25", "10"]);
  expect(await text("#routine-ask .ask-note")).toBe(
    "This schedule wakes 1 time a day.",
  );
  await press("RET");
  // A host that is no plain name reads as one, with a warning.
  await asks("What may its runs reach?");
  await type("https://news.ycombinator.com/news");
  expect(await active()).toContain(
    "A host is a plain name: this reads https://news.ycombinator.com/news as news.ycombinator.com",
  );
  await press("RET");
  // The review: a row per answer, t switches the trial, a digit goes back.
  await asks("Start hn-brief?");
  expect(await active()).toContain("Start routine");
  expect(await text("#routine-ask .ask-list")).toContain(
    "in the sandbox, reaching news.ycombinator.com",
  );
  await press("t");
  await until(
    `${BOX}.querySelector(".ask-list").textContent.includes("off: quiet runs")`,
  );
  await press("t");
  await shot("start-review-1400", 1400);
  await press("8");
  await asks("What may it spend?");
  await press("RET");
  await asks("Start hn-brief?");
  await press("RET");
  await until(`!${BOX}.open`);
  await until(`location.pathname.endsWith("/routines/local/hn-brief")`);
  expect(await sentNext("start")).toEqual({
    action: "start",
    name: "hn-brief",
    args: [
      {
        sandbox: true,
        task: "Read the Hacker News front page.",
        workspace: null,
        trigger: null,
        schedule: {
          every: null,
          cron: ["0 7 * * 1-5"],
          late: null,
          by: null,
          domains: ["news.ycombinator.com"],
          trial: true,
          profile: null,
          model: "sonnet",
          effort: "low",
          limits: {
            "runs-per-day": 12,
            "dollars-per-week": 5,
            "dollars-per-run": 0.25,
            "max-minutes": 10,
          },
        },
      },
    ],
  });
});

test("a schedule over the runs a day offers Allow N where it holds, a refusal keeps the answers, a leave keeps them for routine-start, and C-c C-k drops them", async () => {
  await startRoutine();
  await type("Check the feed.");
  await press("RET");
  // A name that its machine has already is refused, with what he typed.
  await asks("What do we call it?");
  await fill("mail-filer");
  expect(await active()).toContain("local has a routine mail-filer already");
  await press("RET");
  expect(await said()).toBe("The name: local has a routine mail-filer already");
  await fill("feed-check");
  await press("RET");
  await asks("Which workspace?");
  await press("RET");
  await asks("How does it repeat?");
  await press("1");
  await asks("Add a trigger?");
  await press("RET");
  await asks("When should it run?");
  await type("1h");
  // Every hour is 24 runs a day: the foot warns, and a choice allows them.
  expect(await foot()).toContain("is 24 runs a day, and the limit is 12.");
  await press("C-n");
  expect(await active()).toContain("Allow 24 runs a day");
  await press("RET");
  await asks("What should its runs use?");
  await press("RET");
  await asks("What may it spend?");
  expect(
    await js<string>(`${BOX}.querySelector('[name="runs-per-day"]').value`),
  ).toBe("24");
  // A limit that is no number keeps the box, with the cursor on it.
  await js(`${BOX}.querySelector('[name="dollars-per-week"]').focus()`);
  await fill("many");
  await press("RET");
  expect(await said()).toBe("A limit is a number above 0, not many.");
  expect(await js<string>("document.activeElement.name")).toBe(
    "dollars-per-week",
  );
  await fill("5");
  await press("RET");
  await asks("What may its runs reach?");
  // A leave keeps the answers; routine-start brings them back where he was.
  await press("C-g");
  await until(`!${BOX}.open`);
  expect(await echoed()).toStartWith("Your answers stay: routine-start");
  await press("M-x");
  await until(`document.getElementById("palette").open`);
  await type("routine-start");
  await press("RET");
  await asks("What may its runs reach?");
  expect(await echoed()).toStartWith(
    "Your answers came back: feed-check, at access.",
  );
  // M-p steps back to the limits as he left them.
  await press("M-p");
  await asks("What may it spend?");
  expect(
    await js<string>(`${BOX}.querySelector('[name="runs-per-day"]').value`),
  ).toBe("24");
  // C-c C-k drops them: the next start asks the task anew.
  await press("C-c C-k");
  await until(`!${BOX}.open`);
  await press("M-x");
  await until(`document.getElementById("palette").open`);
  await type("routine-start");
  await press("RET");
  await asks("What should it do?");
  expect(await js<string>("document.activeElement.value")).toBe("");
  await press("C-c C-k");
  await until(`!${BOX}.open`);
});

test("a routine with a trigger asks what it should watch and how often it looks, skips the runs and the limits, and Start shows its keeper's conversation", async () => {
  await startRoutine();
  await type("Tell me when a parcel comes.");
  await press("RET");
  await asks("What do we call it?");
  await fill("parcel-mail");
  await press("RET");
  await asks("Which workspace?");
  await press("RET");
  await asks("How does it repeat?");
  expect(await active()).toContain("On a schedule");
  await shot("start-repeats-1400", 1400);
  await press("RET");
  // No is the default, as today's way.
  await asks("Add a trigger?");
  expect(await active()).toContain("No");
  await shot("start-trigger-1400", 1400);
  await press("1");
  await asks("What should the trigger watch?");
  await type("mail");
  await press("RET");
  // The schedule is how often the trigger looks: no runs a day warn.
  await asks("How often should the trigger look?");
  expect(await text("#routine-ask .ask-prompt")).toContain(
    "the keeper may propose another",
  );
  await type("15m");
  expect(await foot()).toContain(
    "96 checks a day: a run wakes only when events pass the gate",
  );
  expect(await foot()).not.toContain("Allow");
  await shot("start-trigger-when-1400", 1400);
  await press("RET");
  await asks("Where should its runs work?");
  await press("RET");
  await asks("Start parcel-mail with a keeper?");
  const list = await text("#routine-ask .ask-list");
  expect(list).toContain("keeper");
  expect(list).toContain("mail");
  expect(list).toContain("Every 15 minutes");
  // The keeper proposes the runs and the limits: no row of theirs.
  expect(list).not.toMatch(/\druns on/);
  expect(list).not.toMatch(/\dlimits/);
  await shot("start-trigger-review-1400", 1400);
  await press("RET");
  await until(`!${BOX}.open`);
  await until(`location.pathname.includes("parcel-mail-keeper")`);
  expect(await sentNext("start")).toMatchObject({
    action: "start",
    name: "parcel-mail",
    args: [
      {
        sandbox: true,
        task: "Tell me when a parcel comes.",
        workspace: null,
        trigger: "mail: new mails in your inboxes",
        schedule: { every: "15m", cron: [], by: null },
      },
    ],
  });
});

test("e lists a routine's settings, a step's RET comes back to the list, a leave keeps the changes, and Save sends only what changed", async () => {
  await load(new URL("routines/local/rss-digest", base).href);
  await until(
    `document.querySelector(".routine-open [data-key='setup when']")`,
  );
  await press("e");
  await asks("Change rss-digest:");
  expect(await active()).not.toContain("Save");
  // Its due times are checks of its trigger.
  await type("when");
  await press("RET");
  await asks("When should rss-digest check?");
  await type("weekdays 7");
  expect(await active()).toContain("1 check a day");
  await press("RET");
  await asks("Change rss-digest:");
  expect(await active()).toContain("Save 1 change: schedule 60m → 0 7 * * 1-5");
  // A model by its name, and a limit.
  await type("runs on");
  await press("RET");
  await asks("What should its runs use?");
  await type("opus");
  expect(await active()).toContain("Your reading:");
  await press("RET");
  await asks("Change rss-digest:");
  await type("limits");
  await press("RET");
  await asks("What may it spend?");
  await fill("3");
  await press("RET");
  await asks("Change rss-digest:");
  expect(await text("#routine-ask .ask-list li.changed")).toContain("was ");
  await shot("change-pending-1400", 1400);
  await shot("change-pending-680", 680);
  // A leave keeps the changes, and e brings them back.
  await press("C-g");
  await until(`!${BOX}.open`);
  expect(await echoed()).toStartWith("Your changes of rss-digest stay");
  await press("e");
  await asks("Change rss-digest:");
  expect(await active()).toContain("Save 3 changes");
  await press("C-c C-c");
  await until(`!${BOX}.open`);
  expect(await sentNext("set")).toEqual({
    action: "set",
    name: "rss-digest",
    args: [
      {
        every: null,
        cron: ["0 7 * * 1-5"],
        model: "opus",
        limits: { "runs-per-day": 3 },
      },
    ],
  });
  await until(
    `document.getElementById("echo").textContent === "Changed rss-digest: schedule 60m → 0 7 * * 1-5, model sonnet → opus, runs-per-day 2 → 3"`,
  );

  // The tidy of memory.md is a step too, sent as its own action.
  await press("e");
  await asks("Change rss-digest:");
  await type("memory");
  await press("RET");
  await asks("How should it tidy memory.md?");
  // rss-digest tidies only on his word.
  expect(await active()).toContain("only on your word");
  await press("C-p C-p C-p");
  expect(await active()).toContain("every 1 d");
  await press("RET");
  await asks("Change rss-digest:");
  await press("RET");
  await until(`!${BOX}.open`);
  expect(await sentNext("memory")).toEqual({
    action: "memory",
    name: "rss-digest",
    args: [{ schedule: { every: "1d" } }],
  });
  expect(await open()).toBe(false);
});

test("a deadline typed in When wakes it by that deadline, limits typed go with C-c C-c, and the machine's refusal of Start keeps the box with every answer", async () => {
  await startRoutine();
  await type("Watch the sale.");
  await press("RET");
  await asks("What do we call it?");
  await fill("sale-watch");
  await press("RET");
  await asks("Which workspace?");
  await press("RET");
  await asks("How does it repeat?");
  // An empty reminder says why RET waits.
  await press("3");
  await asks("When should it remind you?");
  await press("RET");
  expect(await said()).toStartWith("Give a day and a time");
  await press("M-p");
  await asks("How does it repeat?");
  await press("1");
  await asks("Add a trigger?");
  await press("RET");
  await asks("When should it run?");
  await type("every 2h until fri 18:00");
  expect(await active()).toContain("by: ");
  await press("RET");
  // The deadline made it a routine that checks until it, whose next
  // step is the deadline, with the one he typed.
  await asks("By when?");
  expect(await active()).toContain("Now:");
  await press("RET");
  await asks("What should its runs use?");
  // On a schedule again, it has no deadline.
  await press("M-p M-p M-p M-p");
  await asks("How does it repeat?");
  await press("1");
  await asks("Add a trigger?");
  await press("RET");
  await asks("When should it run?");
  await fill("");
  expect(await active()).toContain("Now:");
  expect(await active()).not.toContain("by: ");
  await fill("every 2h until fri 18:00");
  await press("RET");
  await asks("By when?");
  await press("RET");
  await asks("What should its runs use?");
  await press("RET");
  await asks("What may it spend?");
  await js(`${BOX}.querySelector('[name="dollars-per-week"]').focus()`);
  await fill("3");
  const start = backend.start;
  backend.start = async () => {
    throw new Error("the machine is busy");
  };
  try {
    await press("C-c C-c");
    await until(`${BOX}.querySelector(".ask-say").textContent !== ""`);
    expect(await said()).toStartWith("Could not start sale-watch: ");
    expect(await said()).toContain("the machine is busy");
    expect(await open()).toBe(true);
    expect(
      await js<string>(
        `${BOX}.querySelector('[name="dollars-per-week"]').value`,
      ),
    ).toBe("3");
  } finally {
    backend.start = start;
  }
  await press("C-c C-c");
  await until(`!${BOX}.open`);
  const sent = (await sentNext("start"))?.args[0] as {
    schedule: { every: string; by: string | null; limits: object };
  };
  expect(sent.schedule.every).toBe("2h");
  expect(sent.schedule.by).toMatch(/^\d{4}-\d\d-\d\d 18:00$/);
  expect(sent.schedule.limits).toMatchObject({ "dollars-per-week": 3 });
});

test("a Change whose second action fails keeps the box with the change that the machine did not take, and C-c C-c sends only that one", async () => {
  await load(new URL("routines/local/rss-digest", base).href);
  await until(
    `document.querySelector(".routine-open [data-key='setup when']")`,
  );
  await press("e");
  await asks("Change rss-digest:");
  // A limit typed and left with C-g is a change too.
  await type("limits");
  await press("RET");
  await asks("What may it spend?");
  await fill("4");
  await press("C-g");
  await asks("Change rss-digest:");
  await type("trial");
  await press("RET");
  await asks("Should rss-digest be on trial?");
  const on = (await active()).startsWith("1On");
  await press(on ? "2" : "1");
  await asks("Change rss-digest:");
  expect(await active()).toContain("Save 2 changes");
  const trial = backend.trial;
  backend.trial = async () => {
    throw new Error("the record is locked");
  };
  try {
    await press("C-c C-c");
    await until(`${BOX}.querySelector(".ask-say").textContent !== ""`);
    expect(await said()).toContain("the record is locked");
    expect(await sentNext("set")).toEqual({
      action: "set",
      name: "rss-digest",
      args: [{ limits: { "runs-per-day": 4 } }],
    });
    // The machine took the limit: only the trial waits.
    expect(await open()).toBe(true);
    await until(
      `${BOX}.querySelector(".ask-list").textContent.includes("Save 1 change: trial")`,
    );
  } finally {
    backend.trial = trial;
  }
  const sets = backend.sent.filter((s) => s.action === "set").length;
  await press("C-c C-c");
  await until(`!${BOX}.open`);
  await until(
    `document.getElementById("echo").textContent.startsWith("Changed rss-digest: trial")`,
  );
  expect(backend.sent.filter((s) => s.action === "set").length).toBe(sets);
});

/** Clicks the middle of the element that `element` finds, as a mouse does. */
async function clickOn(element: string): Promise<void> {
  const [x, y] = await js<[number, number]>(`(() => {
    const e = ${element};
    e.scrollIntoView({ block: "nearest" });
    const r = e.getBoundingClientRect();
    return [r.left + r.width / 2, r.top + r.height / 2];
  })()`);
  for (const type of ["mousePressed", "mouseReleased"])
    await cdp("Input.dispatchMouseEvent", {
      type,
      x,
      y,
      button: "left",
      clickCount: 1,
    });
}
/** The button of the keys' line that names `key`. */
const keyButton = (key: string) =>
  `[...${BOX}.querySelectorAll(".ask-keys button")].find((b) => b.querySelector("kbd").textContent === ${JSON.stringify(key)})`;
/** The choice whose text has `words`. */
const choice = (words: string) =>
  `[...${BOX}.querySelectorAll(".ask-list li")].find((li) => li.textContent.includes(${JSON.stringify(words)}))`;
const keyButtons = () =>
  js<string[]>(
    `[...${BOX}.querySelectorAll(".ask-keys button")].map((b) => b.textContent)`,
  );

test("a mouse starts a routine from the Ledger's button with clicks only: the keys' buttons take, the builder opens from When's button and goes back, and the limits take", async () => {
  await load(new URL("routines", base).href);
  await until(`document.querySelectorAll(".routines #rows .routine").length`);
  await clickOn(`document.querySelector('[data-command="start-routine"]')`);
  await asks("What should it do?");
  // Only the keys of an action are buttons: S-RET is a key, not a button.
  expect(await keyButtons()).toEqual([
    "RET take",
    "C-c C-c start",
    "C-g leave (answers stay)",
  ]);
  // RET's button refuses an empty task, and the box keeps its field's focus.
  await clickOn(keyButton("RET"));
  await until(`${BOX}.querySelector(".ask-say").textContent !== ""`);
  expect(await js<string>("document.activeElement.tagName")).toBe("TEXTAREA");
  await fill("Read the Hacker News front page.");
  await shot("click-task-1400", 1400);
  await clickOn(keyButton("RET"));
  await asks("What do we call it?");
  await clickOn(keyButton("RET"));
  await asks("Which workspace?");
  await clickOn(keyButton("RET"));
  await asks("How does it repeat?");
  await clickOn(choice("On a schedule"));
  await asks("Add a trigger?");
  await clickOn(choice("you can add a trigger later"));
  await asks("When should it run?");
  await fill("weekdays 7");
  await shot("click-when-1400", 1400);
  // A click on a choice's button builds it in segments, not takes it.
  await clickOn(`${choice("Your reading:")}.querySelector("button.tab")`);
  await asks("When should it run?");
  await until(`${BOX}.querySelector(".ask-body .schedule-builder")`);
  // Its ESC button goes back to the choices, and only one button leaves.
  expect(await keyButtons()).toEqual([
    "RET take it",
    "ESC back to the choices",
    "C-c C-c start",
  ]);
  await clickOn(keyButton("ESC"));
  await until(`!${BOX}.querySelector(".ask-body .schedule-builder")`);
  await clickOn(`${choice("Your reading:")}.querySelector("button.tab")`);
  await until(`${BOX}.querySelector(".ask-body .schedule-builder")`);
  await clickOn(keyButton("RET"));
  await asks("What should its runs use?");
  await clickOn(choice("lean (Claude Code) · sonnet · low"));
  await asks("What may it spend?");
  await shot("click-limits-1400", 1400);
  await clickOn(keyButton("RET"));
  await asks("What may its runs reach?");
  await clickOn(keyButton("RET"));
  await asks("Start hacker-news-front?");
  await clickOn(choice("Start routine"));
  await until(`!${BOX}.open`);
  await until(
    `location.pathname.endsWith("/routines/local/hacker-news-front")`,
  );
  expect(await sentNext("start")).toMatchObject({
    action: "start",
    name: "hacker-news-front",
    args: [
      {
        task: "Read the Hacker News front page.",
        schedule: { cron: ["0 7 * * 1-5"], model: "sonnet", effort: "low" },
      },
    ],
  });
});

test("a click on Allow N, the trail's step, or the prompt keeps the field's focus, and the box's keys work wherever the focus is", async () => {
  await startRoutine();
  await type("Check the feed.");
  await press("RET");
  await asks("What do we call it?");
  await fill("focus-check");
  await press("RET");
  await asks("Which workspace?");
  await press("RET");
  await asks("How does it repeat?");
  await press("1");
  await asks("Add a trigger?");
  await press("RET");
  await asks("When should it run?");
  await type("1h");
  const inField = () =>
    js<boolean>(
      `document.activeElement === ${BOX}.querySelector("input.ask-field")`,
    );
  // The foot's button replaces itself; the focus stays in the field.
  await clickOn(
    `[...${BOX}.querySelectorAll(".ask-foot button")].find((b) => b.textContent === "Allow 24")`,
  );
  await until(
    `!${BOX}.querySelector(".ask-foot").textContent.includes("Allow 24")`,
  );
  expect(await inField()).toBe(true);
  await clickOn(`${BOX}.querySelector('.ask-trail [aria-current="step"]')`);
  expect(await inField()).toBe(true);
  await clickOn(`${BOX}.querySelector(".ask-prompt")`);
  expect(await inField()).toBe(true);
  await type(" ");
  expect(await js<string>("document.activeElement.value")).toBe("1h ");
  // With the focus off the field, the box's keys still work.
  await js(`document.activeElement.blur()`);
  expect(await js<string>("document.activeElement.tagName")).toBe("BODY");
  await press("RET");
  await asks("What should its runs use?");
  await js(`document.activeElement.blur()`);
  await press("M-p");
  await asks("When should it run?");
  await press("C-c C-k");
  await until(`!${BOX}.open`);
});

test("Change takes back what it changed by the way: Keep: on Claude Code puts the sandbox back, When reaches back from a reminder to Keep:, a limit that is no number keeps the others, and a save that ends while he types keeps the box and his text", async () => {
  await load(new URL("routines/local/mail-filer", base).href);
  await until(
    `document.querySelector(".routine-open [data-key='setup when']")`,
  );
  await press("e");
  await asks("Change mail-filer:");
  // A run on Codex takes it out of the sandbox; Keep: on Claude Code puts
  // it back.
  await type("runs on");
  await press("RET");
  await asks("What should its runs use?");
  await type("lean codex");
  await press("RET");
  await asks("Change mail-filer:");
  expect(await text("#routine-ask .ask-list")).toContain("outside the sandbox");
  await type("runs on");
  await press("RET");
  await asks("What should its runs use?");
  await fill("");
  await press("C-n");
  expect(await active()).toContain("Keep:");
  await press("RET");
  await asks("Change mail-filer:");
  expect(await text("#routine-ask .ask-list")).not.toContain("Save");
  // A reminder has no segments to build, and When stays reachable after
  // it, with Keep: back to the schedule without a deadline.
  await type("when");
  await press("RET");
  await asks("When should mail-filer");
  await type("once fri 18:00");
  expect(await active()).toContain("Your reading:");
  expect(
    await js<boolean>(
      `${BOX}.querySelector('.ask-list li[aria-selected="true"] button.tab') === null`,
    ),
  ).toBe(true);
  await press("RET");
  await asks("By when?");
  await press("RET");
  await asks("Change mail-filer:");
  await type("when");
  await press("RET");
  await asks("When should mail-filer");
  await fill("");
  await press("C-n");
  expect(await active()).toContain("Keep:");
  await press("RET");
  await asks("Change mail-filer:");
  expect(await text("#routine-ask .ask-list")).not.toContain("Save");
  // A field that is no number keeps the box's other limits.
  await type("limits");
  await press("RET");
  await asks("What may it spend?");
  await fill("3");
  await js(`${BOX}.querySelector('[name="dollars-per-week"]').focus()`);
  await fill("abc");
  await press("C-g");
  await asks("Change mail-filer:");
  expect(await text("#routine-ask .ask-list")).toContain(
    "Save 1 change: runs-per-day",
  );
  await type("limits");
  await press("RET");
  await asks("What may it spend?");
  expect(await js<string>("document.activeElement.name")).toBe(
    "dollars-per-week",
  );
  await fill("");
  await press("C-g");
  await asks("Change mail-filer:");
  // A save that ends while he types in When keeps the box, and a leave
  // keeps what he typed.
  const set = backend.set;
  let release = () => {};
  let held = false;
  backend.set = async (...args) => {
    held = true;
    await new Promise<void>((done) => {
      release = done;
    });
    return set(...args);
  };
  try {
    await press("C-c C-c");
    for (let i = 0; i < 100 && !held; i++) await Bun.sleep(50);
    expect(held).toBe(true);
    await type("when");
    await press("RET");
    await asks("When should mail-filer");
    await type("weekdays 7");
    release();
    await until(
      `${BOX}.querySelector(".ask-say").textContent.startsWith("Changed mail-filer")`,
    );
  } finally {
    backend.set = set;
  }
  expect(await open()).toBe(true);
  expect(await js<string>("document.activeElement.value")).toBe("weekdays 7");
  expect(await sentNext("set")).toEqual({
    action: "set",
    name: "mail-filer",
    args: [{ limits: { "runs-per-day": 3 } }],
  });
  await press("C-g");
  await asks("Change mail-filer:");
  await press("C-g");
  await until(`!${BOX}.open`);
  expect(await echoed()).toStartWith("Your changes of mail-filer stay");
  await press("e");
  await asks("Change mail-filer:");
  await type("when");
  await press("RET");
  await asks("When should mail-filer");
  expect(await js<string>("document.activeElement.value")).toBe("weekdays 7");
  await press("C-c C-k");
  await until(`!${BOX}.open`);
});

test("Change: a taken choice and an emptied limit leave nothing to keep, C-c C-c in the segments waits while one does not read and saves what they build, and a left draft comes back on top of a t t", async () => {
  await load(new URL("routines/local/mail-filer", base).href);
  await until(
    `document.querySelector(".routine-open [data-key='setup when']")`,
  );
  await press("e");
  await asks("Change mail-filer:");
  await type("when");
  await press("RET");
  await asks("When should mail-filer");
  await type("weekdays 7");
  await press("C-n");
  expect(await active()).toContain("Now:");
  await press("RET");
  await asks("Change mail-filer:");
  await type("limits");
  await press("RET");
  await asks("What may it spend?");
  await fill("");
  await press("RET");
  await asks("Change mail-filer:");
  await press("C-g");
  await until(`!${BOX}.open`);
  expect(await echoed()).not.toStartWith("Your changes of mail-filer stay");
  // The segments' C-c C-c.
  await press("e");
  await asks("Change mail-filer:");
  expect(await echoed()).not.toContain("came back");
  await type("when");
  await press("RET");
  await asks("When should mail-filer");
  expect(await active()).toContain("Now:");
  await press("TAB");
  await until(`${BOX}.querySelector(".ask-body .schedule-builder")`);
  await js(`${BOX}.querySelector('[data-seg="n"]').focus()`);
  await fill("");
  await press("C-c C-c");
  await until(`${BOX}.querySelector(".ask-say").textContent !== ""`);
  expect(await said()).toStartWith("The schedule does not read yet");
  await fill("15");
  await press("C-c C-c");
  await until(`!${BOX}.open`);
  await until(
    `document.getElementById("echo").textContent.startsWith("Changed mail-filer")`,
  );
  expect(backend.sent.at(-1)).toEqual({
    action: "set",
    name: "mail-filer",
    args: [{ every: "15m", cron: [] }],
  });
  // A draft that he left, and t t on the page meanwhile.
  await press("e");
  await asks("Change mail-filer:");
  await type("limits");
  await press("RET");
  await asks("What may it spend?");
  await fill("300");
  await press("RET");
  await asks("Change mail-filer:");
  await press("C-g");
  await until(`!${BOX}.open`);
  const trial = await js<string>(
    `document.querySelector('.routine-open [data-key="setup trial"] .v').textContent`,
  );
  await press("t t");
  await until(
    `document.querySelector('.routine-open [data-key="setup trial"] .v').textContent !== ${JSON.stringify(trial)}`,
  );
  // t t's own echo, which may come after the page shows the switch.
  await until(`document.getElementById("echo").textContent.includes("trial")`);
  await press("e");
  await asks("Change mail-filer:");
  expect(await echoed()).toContain("came back, on top of its settings now");
  // Only his change: the trial stays as the page switched it.
  expect(await active()).toMatch(/Save 1 change: runs-per-day \d+ → 300/);
  await press("C-c C-c");
  await until(`!${BOX}.open`);
  await until(
    `document.getElementById("echo").textContent.startsWith("Changed mail-filer")`,
  );
  expect(backend.sent.at(-1)).toEqual({
    action: "set",
    name: "mail-filer",
    args: [{ limits: { "runs-per-day": 300 } }],
  });
});

test("Start: an empty runs a day warns against routines.new, a keeper's routine after a run on Codex keeps the sandbox, and a start that he leaves takes no answer and leaves his page", async () => {
  await startRoutine();
  await type("Sort the parcels.");
  await press("RET");
  await asks("What do we call it?");
  await fill("parcel-sort");
  await press("RET");
  await asks("Which workspace?");
  await press("RET");
  await asks("How does it repeat?");
  await press("1");
  await asks("Add a trigger?");
  await press("RET");
  await asks("When should it run?");
  await type("1h");
  await press("RET");
  await asks("What should its runs use?");
  // A second word that is no profile or effort warns, and leaves the model.
  await fill("lean sonnet hihg");
  await until(
    `${BOX}.querySelector(".ask-list").textContent.includes("hihg is no profile or effort, and sonnet is its model")`,
  );
  await fill("lean codex");
  await press("RET");
  // An empty runs a day takes routines.new's 12, which 24 runs pass.
  await asks("What may it spend?");
  await fill("");
  expect(await js<boolean>(`${BOX}.querySelector(".ask-warn").hidden`)).toBe(
    false,
  );
  expect(await text("#routine-ask .ask-warn")).toContain("the limit is 12");
  await press("RET");
  await asks("What may its runs reach?");
  await press("RET");
  await asks("Start parcel-sort?");
  expect(await active()).toContain("Allow 24 runs a day");
  // A keeper's routine runs on Claude Code: the sandbox that he picked holds.
  await press("5");
  await asks("Add a trigger?");
  await press("1");
  await asks("What should the trigger watch?");
  await type("mail");
  await press("RET");
  await asks("Start parcel-sort with a keeper?");
  expect(await text("#routine-ask .ask-list")).toContain("in the sandbox");
  const start = backend.start;
  let release = () => {};
  let held = false;
  backend.start = async (...args) => {
    held = true;
    await new Promise<void>((done) => {
      release = done;
    });
    return start(...args);
  };
  try {
    await press("RET");
    await asks("Starting parcel-sort on local");
    for (let i = 0; i < 100 && !held; i++) await Bun.sleep(50);
    expect(held).toBe(true);
    // While the machine starts it, only C-g acts.
    await press("1");
    await press("C-c C-k");
    await until(`${BOX}.querySelector(".ask-say").textContent !== ""`);
    expect(await said()).toStartWith("The machine has its answers now");
    await asks("Starting parcel-sort on local");
    await press("C-g");
    await until(`!${BOX}.open`);
    expect(await echoed()).toContain("parcel-sort is still starting");
    release();
    await until(
      `document.getElementById("echo").textContent.startsWith("Started parcel-sort")`,
    );
  } finally {
    backend.start = start;
  }
  expect(await js<string>("location.pathname")).not.toContain("parcel-sort");
  // The keeper gets the schedule as how often the trigger looks.
  expect(backend.sent.at(-1)).toMatchObject({
    action: "start",
    name: "parcel-sort",
    args: [
      {
        sandbox: true,
        task: "Sort the parcels.",
        workspace: null,
        trigger: "mail: new mails in your inboxes",
        schedule: { every: "1h", cron: [], by: null },
      },
    ],
  });
});

test("the task is written in the prompt box's editor: C-j and S-RET start a line, TAB indents, and the editor grows with the text within the window", async () => {
  await startRoutine();
  expect(
    await js<boolean>(`!!${BOX}.querySelector(".ask-text .overtype-wrapper")`),
  ).toBe(true);
  await type("Read the front page.");
  await press("C-j");
  await type("Sum it up.");
  await press("S-RET");
  await press("TAB");
  await type("Plainly.");
  expect(await js<string>("document.activeElement.value")).toBe(
    "Read the front page.\nSum it up.\n  Plainly.",
  );
  // A long text fills the box up to most of the window, and scrolls there.
  const editor = `${BOX}.querySelector(".ask-text textarea")`;
  const short = await js<number>(`${editor}.offsetHeight`);
  await fill(
    `${"A sentence of the task that wraps on its line. ".repeat(12)}\n`.repeat(
      12,
    ),
  );
  await until(`${editor}.offsetHeight > ${short} + 100`);
  // The box takes the window's share (BOX_HEIGHT), and no more.
  const [height, share] = await js<[number, number]>(
    `[${BOX}.offsetHeight, innerHeight * 0.88]`,
  );
  expect(height).toBeGreaterThan(share - 4);
  expect(height).toBeLessThan(share + 2);
  expect(
    await js<boolean>(`${editor}.scrollHeight > ${editor}.clientHeight`),
  ).toBe(true);
  await fill("Read the front page.\nSum it up.");
  await press("RET");
  await asks("What do we call it?");
  await press("M-p");
  await asks("What should it do?");
  expect(await js<string>("document.activeElement.value")).toBe(
    "Read the front page.\nSum it up.",
  );
  await press("C-c C-k");
  await until(`!${BOX}.open`);
});

/** The text of the trail's step `label`, with its answer. */
const step = (label: string) =>
  js<string>(
    `[...${BOX}.querySelectorAll(".ask-trail > *")].find((s) => s.textContent.startsWith(${JSON.stringify(label)}))?.textContent ?? ""`,
  );

test("Start asks which workspace after the name, from the opened routine's workspace: a new name, a refused one, the review's digit, and answers that come back keep it", async () => {
  await load(new URL("routines/local/rss-digest", base).href);
  await until(
    `document.querySelector(".routine-open [data-key='setup workspace']")`,
  );
  // c on the opened routine starts in its workspace.
  await press("c");
  await asks("What should it do?");
  await type("Sum up the tech news.");
  await press("RET");
  await asks("What do we call it?");
  await fill("tech-news");
  await press("RET");
  await asks("Which workspace?");
  expect(await text("#routine-ask .ask-prompt small")).toBe(
    "It groups the routine on the Ledger. Type a new name to start one.",
  );
  expect(await active()).toStartWith("news");
  expect(await active()).toContain(
    "morning-brief, rss-digest, feed-watch · local",
  );
  // The workspaces by name, and No workspace last.
  expect(
    await js<string[]>(
      `[...${BOX}.querySelectorAll(".ask-list li .label")].map((l) => l.textContent.slice(0, -(l.querySelector("small")?.textContent.length ?? 0) || undefined))`,
    ),
  ).toEqual(["infra", "mail", "news", "No workspace"]);
  await shot("ws-start-1366", 1366);
  // A name that a workspace cannot have says why, and RET refuses it.
  await fill("x".repeat(41));
  expect(await active()).toContain(
    "a workspace's name has at most 40 characters",
  );
  await press("RET");
  expect(await said()).toBe(
    "The workspace: a workspace's name has at most 40 characters",
  );
  // No workspace's name, typed in any case, is its choice.
  await fill("no workspace");
  expect(await active()).toStartWith("No workspace");
  // Typed words filter the list, and a name that no workspace has comes
  // first as a new one.
  await fill("travel");
  expect(await active()).toStartWith("New workspace: travel");
  await fill("ne");
  expect(await active()).toStartWith("New workspace: ne");
  expect(await text("#routine-ask .ask-list")).toContain("news");
  expect(await text("#routine-ask .ask-list")).not.toContain("mail");
  await fill("daily news");
  await shot("ws-start-new-1366", 1366);
  await press("RET");
  await asks("How does it repeat?");
  expect(await step("workspace")).toContain("daily news");
  // A leave keeps the answers, also when the next start comes from the
  // Ledger, whose c may name another workspace.
  await press("C-g");
  await until(`!${BOX}.open`);
  await press("C-x C-j");
  await until(
    `document.querySelector(".window.active .routines #rows .routine.selected")`,
  );
  await press("c");
  await asks("How does it repeat?");
  await press("RET");
  await asks("Add a trigger?");
  await press("RET");
  await asks("When should it run?");
  await type("weekdays 7");
  await press("RET");
  await asks("What should its runs use?");
  await press("RET");
  await asks("What may it spend?");
  await press("RET");
  await asks("What may its runs reach?");
  await press("RET");
  // The review lists the workspace, and its digit goes back to it.
  await asks("Start tech-news?");
  expect(await text("#routine-ask .ask-list")).toContain("workspacedaily news");
  await press("3");
  await asks("Which workspace?");
  expect(await active()).toStartWith("daily news");
  expect(await active()).toContain("a new workspace");
  // A workspace's name typed in full is the pick, also below daily news
  // that holds it.
  await fill("news");
  expect(await active()).toStartWith("news");
  await press("RET");
  await asks("Start tech-news?");
  await press("RET");
  await until(`!${BOX}.open`);
  await until(`location.pathname.endsWith("/routines/local/tech-news")`);
  expect((await sentNext("start"))?.args[0]).toMatchObject({
    workspace: "news",
  });
  await until(
    `document.querySelector(".routine-open [data-key='setup workspace']")?.textContent.includes("news")`,
  );
});

test("the opened routine's Setup row workspace opens Change at its step, whose list shows it after runs on, and Save sends it", async () => {
  await load(new URL("routines/local/mail-filer", base).href);
  const row = `document.querySelector(".routine-open [data-key='setup workspace']")`;
  await until(row);
  expect(await js<string>(`${row}.textContent`)).toContain("mail");
  expect(await js<string>(`${row}.textContent`)).toContain("with parcel-wait");
  await clickOn(row);
  await asks("Which workspace?");
  expect(await active()).toStartWith("mail");
  await fill("news");
  await press("RET");
  await asks("Change mail-filer:");
  const names = await js<string[]>(
    `[...${BOX}.querySelectorAll(".ask-list li .name")].map((n) => n.textContent)`,
  );
  expect(
    names.slice(names.indexOf("runs on"), names.indexOf("runs on") + 3),
  ).toEqual(["runs on", "workspace", "limits"]);
  expect(await text("#routine-ask .ask-list li.changed")).toContain(
    "workspacenews",
  );
  expect(await text("#routine-ask .ask-list li.changed")).toContain("was mail");
  expect(await active()).toContain("Save 1 change: workspace mail → news");
  expect(await step("workspace")).toContain("news");
  await shot("ws-change-1366", 1366);
  await press("C-c C-c");
  await until(`!${BOX}.open`);
  expect(await sentNext("set")).toEqual({
    action: "set",
    name: "mail-filer",
    args: [{ workspace: "news" }],
  });
  await until(`${row}.textContent.includes("news")`);
  // No workspace takes the line out.
  await clickOn(row);
  await asks("Which workspace?");
  await fill("no work");
  expect(await active()).toStartWith("New workspace: no work");
  await press("C-n");
  expect(await active()).toStartWith("No workspace");
  await press("RET");
  await asks("Change mail-filer:");
  await press("C-c C-c");
  await until(`!${BOX}.open`);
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
  await shot("ws-rename-1366", 1366);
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
  expect(await echoed()).toContain("backup-check on local");
  expect(await echoed()).toContain("kept infra");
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
