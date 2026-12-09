// Browser check of the Routines timeline page (/routines/timeline), in
// headless Chrome: opening from the Routines Ledger (button and T), swimlanes
// with past runs, non-run watch checks (filtered, quiet clusters, failed),
// silent/paused bands, future projections, zoom/pan/layer toggles, inspector
// JSON fetch, cluster zoom, and navigation back to the Ledger.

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
  text,
  until,
} from "./browser.ts";
import { CHECK_MS, fakeSession } from "./fake-session.ts";

const session = fakeSession("timeline");

setDefaultTimeout(CHECK_MS);

let dashboard: Awaited<ReturnType<typeof startTestDashboard>> | undefined;
let base = "";
const backend = fixtureRoutinesBackend();

const TL = ".routines-timeline";
const LEDGER = ".routines:not(.routines-log):not(.routine-open)";

async function shot(name: string, width: number, height: number) {
  const dir = process.env.AMA_SHOTS;
  if (!dir) return;
  await cdp("Emulation.setDeviceMetricsOverride", {
    width,
    height,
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

beforeAll(async () => {
  await session.start();
  dashboard = await startTestDashboard(session, 0, [], {
    routines: backend,
  });
  base = dashboard.url.href;
  await startChrome(join(session.dir, "chrome"), dashboard.url.origin);
}, 60_000);

afterAll(async () => {
  await stopChrome();
  await dashboard?.stop();
  await session.stop();
}, 30_000);

test("opens from the Routines overview via button and T, and q returns to the Ledger", async () => {
  await load(`${base}routines`);
  await until(`document.querySelectorAll("${LEDGER} #rows .routine").length`);

  // Open via mode-line button
  await js(
    `document.querySelector('${LEDGER} [data-command="show-timeline"]').click()`,
  );
  await until(`document.querySelectorAll("${TL} .tl-lane").length > 0`);
  expect(await js<string>("location.pathname")).toBe("/routines/timeline");
  await shot("timeline-wide", 1280, 900);
  await shot("timeline-narrow", 680, 900);

  // Return to Ledger with q
  await press("q");
  await until(`document.querySelectorAll("${LEDGER} #rows .routine").length`);
  expect(await js<string>("location.pathname")).toBe("/routines");

  // Open again via keyboard shortcut T
  await press("T");
  await until(`document.querySelectorAll("${TL} .tl-lane").length > 0`);
  expect(await js<string>("location.pathname")).toBe("/routines/timeline");
});

test("renders past runs, non-run watch activations, status bands, and future triggers with layer and zoom controls", async () => {
  await load(`${base}routines/timeline`);
  await until(`document.querySelectorAll("${TL} .tl-lane").length > 0`);

  // Runs, filtered watch diamonds, failed checks, status bands, and future markers all appear.
  const counts = await js<{
    lanes: number;
    runs: number;
    filtered: number;
    clusters: number;
    failed: number;
    bands: number;
    future: number;
  }>(`({
    lanes: document.querySelectorAll("${TL} .tl-lane").length,
    runs: document.querySelectorAll("${TL} .mk-run").length,
    filtered: document.querySelectorAll("${TL} .mk-filtered").length,
    clusters: document.querySelectorAll("${TL} .mk-cluster").length,
    failed: document.querySelectorAll("${TL} .mk-failed").length,
    bands: document.querySelectorAll("${TL} .status-band").length,
    future: document.querySelectorAll("${TL} .mk-future, ${TL} .mk-deadline").length,
  })`);
  expect(counts.lanes).toBeGreaterThanOrEqual(8);
  expect(counts.runs).toBeGreaterThan(0);
  expect(counts.filtered).toBeGreaterThan(0);
  expect(counts.clusters).toBeGreaterThan(0);
  expect(counts.failed).toBeGreaterThan(0);
  expect(counts.bands).toBeGreaterThanOrEqual(2);
  expect(counts.future).toBeGreaterThan(0);

  // Zoom 1 (6h) shows individual quiet ticks without clustering
  await press("1");
  await until(`document.querySelector("${TL} #z-6h.on")`);
  expect(
    await js<number>(`document.querySelectorAll("${TL} .mk-quiet").length`),
  ).toBeGreaterThan(0);
  expect(
    await js<number>(`document.querySelectorAll("${TL} .mk-cluster").length`),
  ).toBe(0);

  // Zoom 3 (7d) and back to 2 (24h)
  await press("3");
  await until(`document.querySelector("${TL} #z-7d.on")`);
  await press("2");
  await until(`document.querySelector("${TL} #z-24h.on")`);

  // Cycle watch layer (w): all -> filtered -> off -> all
  expect(await text(`${TL} #watch-lbl`)).toBe("Watch: all");
  await press("w");
  expect(await text(`${TL} #watch-lbl`)).toBe("Watch: filtered");
  expect(
    await js<number>(`document.querySelectorAll("${TL} .mk-cluster").length`),
  ).toBe(0);
  expect(
    await js<number>(`document.querySelectorAll("${TL} .mk-filtered").length`),
  ).toBeGreaterThan(0);

  await press("w");
  expect(await text(`${TL} #watch-lbl`)).toBe("Watch: off");
  expect(
    await js<number>(`document.querySelectorAll("${TL} .mk-filtered").length`),
  ).toBe(0);

  await press("w");
  expect(await text(`${TL} #watch-lbl`)).toBe("Watch: all");

  // Toggle future layer (u)
  await press("u");
  expect(
    await js<number>(`document.querySelectorAll("${TL} .mk-future").length`),
  ).toBe(0);
  await press("u");
  expect(
    await js<number>(`document.querySelectorAll("${TL} .mk-future").length`),
  ).toBeGreaterThan(0);

  // Pan earlier, later, and recenter on now
  const beforeRange = await text(`${TL} #range-summary`);
  await press("[");
  expect(await text(`${TL} #range-summary`)).not.toBe(beforeRange);
  await press(".");
  expect(await text(`${TL} #range-summary`)).toBe(beforeRange);
});

test("navigates lanes and items, inspects filtered watch check JSON on TAB, zooms clusters on RET, and opens routine on o", async () => {
  await load(`${base}routines/timeline`);
  await until(`document.querySelectorAll("${TL} .tl-lane").length > 0`);

  // Click the newest filtered watch check on mail-filer (matched to msg-8818) and expand its event JSON with TAB
  await js(
    `[...document.querySelectorAll('${TL} [data-lane="local/mail-filer"].mk-filtered')].at(-1).click()`,
  );
  await until(
    `document.querySelector("${TL} #inspector").textContent.includes("no run started")`,
  );
  expect(await text(`${TL} #inspector`)).toContain("mail-filer");
  expect(await text(`${TL} #inspector`)).toContain("no run started");

  await press("TAB");
  await until(
    `document.querySelector("${TL} #inspector .insp-event pre.insp-pre")`,
  );
  expect(await text(`${TL} #inspector .insp-event pre.insp-pre`)).toContain(
    '"id"',
  );

  // Step to another item with arrows
  const beforeItem = await js<string>(
    `document.querySelector("${TL} .tl-mark.active")?.dataset.item ?? ""`,
  );
  await press("<right>");
  const afterItem = await js<string>(
    `document.querySelector("${TL} .tl-mark.active")?.dataset.item ?? ""`,
  );
  expect(afterItem).not.toBe(beforeItem);

  // Clicking a quiet-check cluster and pressing RET zooms into 6h
  await js(
    `document.querySelector('${TL} [data-lane="local/mail-filer"].mk-cluster').click()`,
  );
  await until(
    `document.querySelector("${TL} #inspector").textContent.includes("quiet checks")`,
  );
  await press("RET");
  await until(`document.querySelector("${TL} #z-6h.on")`);

  // Pressing o opens the selected routine's detail page
  await press("o");
  await until(`document.querySelector(".routine-open")`);
  expect(await js<string>("location.pathname")).toBe(
    "/routines/local/mail-filer",
  );
});
