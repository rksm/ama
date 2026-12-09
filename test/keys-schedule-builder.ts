// Keyboard check of the schedule's segment builder (schedule-builder.ts),
// in headless Chrome. The builder sits in the When question of the
// routine question box (routine-ask.ts), where TAB on a schedule opens it;
// this check drives the builder's own keys and reads what it builds from
// the box's foot.
//
// With AMA_SHOTS set to a folder, it saves screenshots of the builder there.

import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { fixtureRoutinesBackend } from "../src/server/fixtures/routines.ts";
import {
  cdp,
  js,
  load,
  press,
  startChrome,
  startTestDashboard,
  stopChrome,
  type,
  until,
} from "./browser.ts";
import { CHECK_MS, fakeSession } from "./fake-session.ts";

const session = fakeSession("keys");

setDefaultTimeout(CHECK_MS);

let dashboard: Awaited<ReturnType<typeof startTestDashboard>> | undefined;

beforeAll(async () => {
  await session.start();
  dashboard = await startTestDashboard(session, 0, [], {
    routines: fixtureRoutinesBackend(),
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
  await startChrome(join(session.dir, "chrome"), dashboard.url.origin);
}, 60_000);

afterAll(async () => {
  await stopChrome();
  await dashboard?.stop();
  await session.stop();
}, 30_000);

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

const BOX = `document.getElementById("routine-ask")`;
const BUILDER = `${BOX}.querySelector(".schedule-builder")`;
const seg = (id: string) => `${BUILDER}.querySelector('[data-seg="${id}"]')`;
/** The schedule that the builder made, as the foot writes it, or "" while it does not read. */
const schedule = () =>
  js<string>(
    `(${BOX}.querySelector(".ask-foot:not([hidden]) code")?.textContent ?? "").replace(/^(cron|every): /, "")`,
  );
const focusedSeg = () =>
  js<string | undefined>("document.activeElement?.dataset.seg");
const error = () =>
  js<string>(`${BUILDER}.querySelector(".sb-error").textContent`);
const days = (id: string) =>
  js<string>(
    `[...${seg(id)}.querySelectorAll('[aria-checked="true"]')].map((d) => d.title.slice(0, 3)).join(" ")`,
  );

test("the builder builds a schedule by keys, keeps a half-typed time, and leaves the box's keys alone", async () => {
  // morning-brief runs on weekdays at 07:00 and on weekends at 09:00.
  await load(new URL("routines/local/morning-brief", dashboard?.url).href);
  await until(
    `document.querySelector('.routine-open [data-key="setup when"]')`,
  );
  await js(
    `document.querySelector('.routine-open [data-key="setup when"]').click()`,
  );
  await until(`${BOX}.open && ${BOX}.querySelector(".ask-list li")`);
  // TAB on the schedule that it has builds it in segments.
  await press("TAB");
  await until(BUILDER);
  // Two day sets, and the keys on the first time's hour.
  expect(await days("days0")).toBe("Mon Tue Wed Thu Fri");
  expect(await days("days1")).toBe("Sat Sun");
  expect(await focusedSeg()).toBe("t0.0.h");

  // Digits type, : goes on to the minutes, and each change writes the field.
  await type("8:30");
  expect(await schedule()).toBe("30 8 * * 1-5; 0 9 * * 0,6");
  // + adds a time an hour later; a half-typed one marks its segment, says
  // why, and stays as typed when d adds a day set and redraws.
  await press("+");
  expect(await focusedSeg()).toBe("t0.1.h");
  expect(await js<string>(`${seg("t0.1.h")}.value`)).toBe("09");
  await type("1x");
  expect(await error()).toBe("I can't read 1x:30 as a time of day yet");
  expect(await js<boolean>(`${seg("t0.1.h")}.classList.contains("bad")`)).toBe(
    true,
  );
  expect(await schedule()).toBe("");
  await press("d");
  expect(await focusedSeg()).toBe("days2");
  expect(await js<string>(`${seg("t0.1.h")}.value`)).toBe("1x");
  // - on a day strip drops its set; the half-typed time gets its fix.
  await press("-");
  expect(await focusedSeg()).toBe("days1");
  await js(`${seg("t0.1.h")}.focus()`);
  await type("18");
  expect(await error()).toBe("");
  expect(await schedule()).toBe("30 8,18 * * 1-5; 0 9 * * 0,6");
  if (process.env.AMA_SHOTS) {
    await shot("builder-times-1400", 1400);
    await shot("builder-times-680", 680);
    await js(`${seg("t0.1.h")}.focus()`);
  }

  // ← moves back to the day strip, where 5 takes Friday out and ↑ steps
  // through the day sets.
  await press("<left> <left> <left>");
  expect(await focusedSeg()).toBe("days0");
  await press("5");
  expect(await days("days0")).toBe("Mon Tue Wed Thu");
  expect(await schedule()).toBe("30 8,18 * * 1-4; 0 9 * * 0,6");
  await press("<up> <up>");
  expect(await days("days0")).toBe("Mon Tue Wed Thu Fri");

  // ↑ on the kind switches to a time between checks, from the days that
  // the times had; TAB moves, digits type, h picks hours, + adds a window.
  await press("<left> <up>");
  expect(await focusedSeg()).toBe("kind");
  expect(await schedule()).toBe("*/15 * * * 1-5");
  await press("TAB");
  await type("2");
  await press("TAB h");
  expect(await schedule()).toBe("0 */2 * * 1-5");
  await press("+");
  expect(await focusedSeg()).toBe("from.h");
  expect(await schedule()).toBe("0 9,11,13,15 * * 1-5");
  await press("<down>");
  expect(await schedule()).toBe("0 8,10,12,14,16 * * 1-5");
  if (process.env.AMA_SHOTS) await shot("builder-every-1400", 1400);

  // A switch back restores the times as they were, and the cron line kind
  // takes the lines as text.
  await js(`${seg("kind")}.focus()`);
  await press("<down>");
  expect(await schedule()).toBe("30 8,18 * * 1-5; 0 9 * * 0,6");
  await press("<down> TAB");
  expect(await focusedSeg()).toBe("cron");
  expect(await js<string>(`${seg("cron")}.value`)).toBe(
    "30 8,18 * * 1-5; 0 9 * * 0,6",
  );
  // In the cron line, - and digits are text, and ← stays in the field.
  await type("0 7 * * 8");
  expect(await error()).toContain(`its weekday "8" does not read`);
  await press("Backspace");
  await type("1-5");
  expect(await schedule()).toBe("0 7 * * 1-5");
  if (process.env.AMA_SHOTS) await shot("builder-cron-1400", 1400);

  // RET, ESC, M-p, M-n, and C-c reach the box's body unhandled.
  await js(`window.reached = [];
    ${BOX}.querySelector(".ask-body").addEventListener("keydown", (e) => {
      window.reached.push((e.defaultPrevented ? "taken " : "") + e.key);
      e.preventDefault();
      e.stopPropagation();
    })`);
  await js(`${seg("cron")}.focus()`);
  await press("RET ESC M-p M-n C-c");
  expect(await js<string[]>("window.reached")).toEqual([
    "Enter",
    "Escape",
    "p",
    "n",
    "c",
  ]);
});
