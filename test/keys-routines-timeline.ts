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

test("overview shows top-left list, top-right log book, and bottom timeline with toggles, focus stepping, and full-page expand", async () => {
  await cdp("Emulation.setDeviceMetricsOverride", {
    width: 1400,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false,
  });
  try {
    await load(`${base}routines`);
    await until(`document.querySelectorAll("${LEDGER} #rows .routine").length`);
    await until(
      `document.querySelectorAll("${TL}.embedded .tl-lane").length > 0`,
    );

    // Verify 3-pane geometry: list (top-left), log book (top-right), timeline (bottom)
    const geom = await js<{
      list: DOMRect;
      log: DOMRect;
      tl: DOMRect;
    }>(`({
      list: document.querySelector("${LEDGER}").getBoundingClientRect().toJSON(),
      log: document.querySelector(".routines-log").getBoundingClientRect().toJSON(),
      tl: document.querySelector("${TL}.embedded").getBoundingClientRect().toJSON(),
    })`);
    expect(geom.log.left).toBeGreaterThan(geom.list.left);
    expect(geom.tl.top).toBeGreaterThanOrEqual(geom.list.bottom - 2);
    expect(geom.tl.top).toBeGreaterThanOrEqual(geom.log.bottom - 2);
    expect(geom.tl.width).toBeGreaterThan(geom.list.width);

    // s-n moves focus from top-left list to bottom timeline; s-p returns to list
    await press("s-n");
    expect(
      await js<boolean>(
        `!document.querySelector("${TL}.embedded").classList.contains("inactive-part")`,
      ),
    ).toBe(true);
    await press("s-p");
    expect(
      await js<boolean>(
        `!document.querySelector("${LEDGER}").classList.contains("inactive-part")`,
      ),
    ).toBe(true);

    // Toggle log book off (t b) -> top-left list expands across top while bottom timeline stays visible
    await press("t b");
    expect(
      await js<boolean>(`document.querySelector(".routines-log").hidden`),
    ).toBe(true);
    expect(
      await js<string>(
        `document.querySelector("${LEDGER} #toggle-log").getAttribute("aria-pressed")`,
      ),
    ).toBe("false");
    expect(
      await js<boolean>(`document.querySelector("${TL}.embedded").hidden`),
    ).toBe(false);

    // Toggle timeline off (t i) -> bottom timeline hides, and both pane toggles persist across reload
    await press("t i");
    expect(
      await js<boolean>(`document.querySelector("${TL}.embedded").hidden`),
    ).toBe(true);
    // The list alone fills the page, though its divider shares stay under 1.
    const alone = await js<{ page: DOMRect; list: DOMRect }>(`({
      page: document.querySelector(".routines-page").getBoundingClientRect().toJSON(),
      list: document.querySelector("${LEDGER}").getBoundingClientRect().toJSON(),
    })`);
    expect(alone.list.width).toBeGreaterThan(alone.page.width - 2);
    expect(alone.list.height).toBeGreaterThan(alone.page.height - 2);
    await js("window.old = true; location.reload()");
    await until(
      `!window.old && document.querySelectorAll("${LEDGER} #rows .routine").length > 0`,
    );
    expect(
      await js<boolean>(`document.querySelector(".routines-log").hidden`),
    ).toBe(true);
    expect(
      await js<boolean>(`document.querySelector("${TL}.embedded").hidden`),
    ).toBe(true);

    // Re-enable both via mode-line toggle buttons
    await js(`document.querySelector("${LEDGER} #toggle-log").click()`);
    await js(`document.querySelector("${LEDGER} #toggle-timeline").click()`);
    await until(
      `document.querySelectorAll("${TL}.embedded .tl-lane").length > 0`,
    );
    expect(
      await js<boolean>(`document.querySelector(".routines-log").hidden`),
    ).toBe(false);
    expect(
      await js<boolean>(`document.querySelector("${TL}.embedded").hidden`),
    ).toBe(false);

    // Expand embedded timeline to standalone /routines/timeline via "full" button
    await js(
      `document.querySelector("${TL}.embedded #expand-timeline").click()`,
    );
    await until(
      `location.pathname === "/routines/timeline" && document.querySelectorAll("${TL}:not(.embedded) .tl-lane").length > 0`,
    );
    await shot("timeline-wide", 1280, 900);
    await shot("timeline-narrow", 680, 900);

    // Return to Ledger with q
    await press("q");
    await until(`document.querySelectorAll("${LEDGER} #rows .routine").length`);
    expect(await js<string>("location.pathname")).toBe("/routines");

    // Open full-page timeline again via keyboard shortcut T
    await press("T");
    await until(
      `location.pathname === "/routines/timeline" && document.querySelectorAll("${TL}:not(.embedded) .tl-lane").length > 0`,
    );
  } finally {
    await cdp("Emulation.clearDeviceMetricsOverride");
  }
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
  expect(await text(`${TL} #watch-lbl`)).toBe("Checks: all");
  await press("w");
  expect(await text(`${TL} #watch-lbl`)).toBe("Checks: filtered");
  expect(
    await js<number>(`document.querySelectorAll("${TL} .mk-cluster").length`),
  ).toBe(0);
  expect(
    await js<number>(`document.querySelectorAll("${TL} .mk-filtered").length`),
  ).toBeGreaterThan(0);

  await press("w");
  expect(await text(`${TL} #watch-lbl`)).toBe("Checks: off");
  expect(
    await js<number>(`document.querySelectorAll("${TL} .mk-filtered").length`),
  ).toBe(0);

  await press("w");
  expect(await text(`${TL} #watch-lbl`)).toBe("Checks: all");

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

test("initial lane selection, kbd hints, double-click on run, drag-to-pan release, and reload persistence", async () => {
  await load(`${base}routines/timeline`);
  await until(`document.querySelectorAll("${TL} .tl-lane").length > 1`);

  // First lane is selected on load, and pressing n immediately moves to the second lane
  const laneKeys = await js<string[]>(
    `[...document.querySelectorAll("${TL} .tl-lane")].map((el) => el.dataset.key)`,
  );
  expect(
    await js<string>(
      `document.querySelector("${TL} .tl-lane.selected")?.dataset.key ?? ""`,
    ),
  ).toBe(laneKeys[0] ?? "");

  await press("n");
  expect(
    await js<string>(
      `document.querySelector("${TL} .tl-lane.selected")?.dataset.key ?? ""`,
    ),
  ).toBe(laneKeys[1] ?? "");

  // Inspector <kbd data-key> hints stay populated after lane stepping and marker clicks
  await js(
    `[...document.querySelectorAll('${TL} [data-lane="local/mail-filer"].mk-filtered')].at(-1).click()`,
  );
  await until(
    `document.querySelector("${TL} #inspector").textContent.includes("no run started")`,
  );
  const kbdTexts = await js<string[]>(
    `[...document.querySelectorAll("${TL} #inspector kbd[data-key]")].map((k) => k.textContent.trim())`,
  );
  expect(kbdTexts.length).toBeGreaterThan(0);
  expect(kbdTexts.every((t) => t.length > 0)).toBe(true);

  // Plain clicking empty track on the third lane selects that lane (pointer capture is deferred until drag)
  const thirdTrack = await js<{ x: number; y: number }>(
    `(() => { const r = document.querySelectorAll("${TL} .tl-lane")[2].querySelector(".lane-track").getBoundingClientRect(); return { x: r.left + r.width * 0.3, y: r.top + 4 }; })()`,
  );
  await cdp("Input.dispatchMouseEvent", {
    type: "mousePressed",
    x: thirdTrack.x,
    y: thirdTrack.y,
    button: "left",
    buttons: 1,
    clickCount: 1,
  });
  await cdp("Input.dispatchMouseEvent", {
    type: "mouseReleased",
    x: thirdTrack.x,
    y: thirdTrack.y,
    button: "left",
    buttons: 0,
    clickCount: 1,
  });
  expect(
    await js<string>(
      `document.querySelector("${TL} .tl-lane.selected")?.dataset.key ?? ""`,
    ),
  ).toBe(laneKeys[2] ?? "");

  // Drag-to-pan across lanes pans range and releasing outside #lanes does not stick
  const beforeRange = await text(`${TL} #range-summary`);
  const trackRect = await js<{ x: number; y: number; w: number; h: number }>(
    `(() => { const r = document.querySelector("${TL} .lane-track").getBoundingClientRect(); return { x: r.left + r.width * 0.3, y: r.top + 4, w: r.width, h: r.height }; })()`,
  );
  await cdp("Input.dispatchMouseEvent", {
    type: "mousePressed",
    x: trackRect.x,
    y: trackRect.y,
    button: "left",
    buttons: 1,
    clickCount: 1,
  });
  await cdp("Input.dispatchMouseEvent", {
    type: "mouseMoved",
    x: trackRect.x + 140,
    y: trackRect.y,
    button: "left",
    buttons: 1,
  });
  // Release pointer outside the lanes element (near top of viewport)
  await cdp("Input.dispatchMouseEvent", {
    type: "mouseReleased",
    x: trackRect.x + 140,
    y: 4,
    button: "left",
    buttons: 0,
    clickCount: 1,
  });
  const afterDragRange = await text(`${TL} #range-summary`);
  expect(afterDragRange).not.toBe(beforeRange);

  // Hovering afterwards must NOT keep panning
  await cdp("Input.dispatchMouseEvent", {
    type: "mouseMoved",
    x: trackRect.x - 100,
    y: trackRect.y,
    buttons: 0,
  });
  expect(await text(`${TL} #range-summary`)).toBe(afterDragRange);
  expect(
    await js<boolean>(
      `document.querySelector("${TL} #lanes").classList.contains("dragging")`,
    ),
  ).toBe(false);

  // Clicking a marker immediately after an outside-release drag is NOT swallowed
  const postDragMark = await js<{ id: string; x: number; y: number }>(
    `(() => {
      const m = [...document.querySelectorAll("${TL} .tl-mark")].find((el) => {
        if (el.classList.contains("active")) return false;
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) return false;
        const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        return hit?.closest("[data-item]") === el;
      });
      const r = m.getBoundingClientRect();
      return { id: m.dataset.item, x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`,
  );
  await cdp("Input.dispatchMouseEvent", {
    type: "mousePressed",
    x: postDragMark.x,
    y: postDragMark.y,
    button: "left",
    buttons: 1,
    clickCount: 1,
  });
  await cdp("Input.dispatchMouseEvent", {
    type: "mouseReleased",
    x: postDragMark.x,
    y: postDragMark.y,
    button: "left",
    buttons: 0,
    clickCount: 1,
  });
  expect(
    await js<string>(
      `document.querySelector("${TL} .tl-mark.active")?.dataset.item ?? ""`,
    ),
  ).toBe(postDragMark.id);

  // Reload preserves zoom, pan, watch mode, and active machine filter
  await press("1");
  await press("w");
  await until(`document.querySelector("${TL} #z-6h.on")`);
  await js(`(() => {
    const sel = document.querySelector("${TL} #machine-filter");
    sel.value = "local";
    sel.dispatchEvent(new Event("change", { bubbles: true }));
  })()`);
  const savedRange = await text(`${TL} #range-summary`);
  await js("window.old = true; location.reload()");
  await until(
    `!window.old && document.querySelectorAll("${TL} .tl-lane").length > 0`,
  );
  expect(
    await js<boolean>(`Boolean(document.querySelector("${TL} #z-6h.on"))`),
  ).toBe(true);
  expect(await text(`${TL} #watch-lbl`)).toBe("Checks: filtered");
  expect(await text(`${TL} #range-summary`)).toBe(savedRange);
  expect(
    await js<string>(
      `document.querySelector("${TL} #machine-filter")?.value ?? ""`,
    ),
  ).toBe("local");

  // Reset to 24h & now so a past run marker is visible for real double-click navigation
  await press("2");
  await press(".");
  await until(`document.querySelectorAll("${TL} .mk-run").length > 0`);
  const runRect = await js<{ x: number; y: number }>(
    `(() => { const r = document.querySelector("${TL} .mk-run").getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`,
  );
  for (const clickCount of [1, 2]) {
    await cdp("Input.dispatchMouseEvent", {
      type: "mousePressed",
      x: runRect.x,
      y: runRect.y,
      button: "left",
      buttons: 1,
      clickCount,
    });
    await cdp("Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x: runRect.x,
      y: runRect.y,
      button: "left",
      buttons: 0,
      clickCount,
    });
  }
  await until(
    `location.pathname.startsWith("/agents/") || location.pathname.startsWith("/closed/")`,
  );
});

test("split-window tooltip stays within right pane, M-x exposes timeline commands, and machine errors show a banner", async () => {
  await load(`${base}routines/timeline`);
  await until(`document.querySelectorAll("${TL} .tl-lane").length > 0`);

  // M-x lists canonical routine-timeline-* commands (toggles show checked state)
  await press("M-x");
  await until(`document.querySelector("#palette")?.open === true`);
  const paletteText = await text("#palette-list");
  expect(paletteText).toContain("routine-timeline-zoom-24h");
  expect(paletteText).toContain("routine-timeline-cycle-watch");
  await press("C-g");
  await until(`document.querySelector("#palette")?.open === false`);

  // Machine read error banner renders and can be dismissed until error changes
  try {
    backend.fails = "ssh: connection timed out";
    await press("g");
    await until(
      `document.querySelector("${TL} #errors:not([hidden])")?.textContent.includes("connection timed out")`,
    );
    await js(`document.querySelector("${TL} #dismiss-errors").click()`);
    await until(`document.querySelector("${TL} #errors").hidden`);
  } finally {
    backend.fails = null;
    await press("g");
  }

  // Split side-by-side (C-x 3) and hover a marker in the right pane: tooltip stays inside right pane
  await press("C-x 3");
  await until(
    `document.querySelector('.window[data-window="2"] ${TL} .tl-mark')`,
  );
  const tipBounds = await js<{
    ok: boolean;
    tipLeft: number;
    tipRight: number;
    paneLeft: number;
    paneRight: number;
  }>(`(() => {
    const rightWin = document.querySelector('.window[data-window="2"]');
    const mark = rightWin.querySelector(".tl-mark");
    const mr = mark.getBoundingClientRect();
    mark.dispatchEvent(new PointerEvent("pointermove", {
      bubbles: true,
      clientX: mr.left + mr.width / 2,
      clientY: mr.top + mr.height / 2,
    }));
    const tip = rightWin.querySelector("#tip");
    const tr = tip.getBoundingClientRect();
    const wr = rightWin.getBoundingClientRect();
    return {
      ok: tip.classList.contains("on") && tr.left >= wr.left && tr.right <= wr.right + 1,
      tipLeft: tr.left,
      tipRight: tr.right,
      paneLeft: wr.left,
      paneRight: wr.right,
    };
  })()`);
  expect(tipBounds.ok).toBe(true);
  await press("C-x 1");
});

test("mouse wheel over tracks and touchpad pinch (ctrl+wheel) zoom continuously, while plain wheel on lane gutter does not zoom", async () => {
  await load(`${base}routines/timeline`);
  await until(`document.querySelectorAll("${TL} .tl-lane").length > 0`);
  expect(
    await js<boolean>(`Boolean(document.querySelector("${TL} #z-24h.on"))`),
  ).toBe(true);
  expect(
    await js<boolean>(`document.querySelector("${TL} #zoom-readout").hidden`),
  ).toBe(true);

  // Plain vertical wheel over the left lane-name column must NOT zoom (leaves vertical scrolling intact)
  await js(`(() => {
    const label = document.querySelector("${TL} .lane-label");
    label.dispatchEvent(new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: -120 }));
  })()`);
  expect(
    await js<boolean>(`Boolean(document.querySelector("${TL} #z-24h.on"))`),
  ).toBe(true);
  expect(
    await js<boolean>(`document.querySelector("${TL} #zoom-readout").hidden`),
  ).toBe(true);

  // Mouse wheel over a .lane-track zooms in continuously and displays the custom scale chip
  await js(`(() => {
    const track = document.querySelector("${TL} .lane-track");
    const r = track.getBoundingClientRect();
    track.dispatchEvent(new WheelEvent("wheel", {
      bubbles: true,
      cancelable: true,
      clientX: r.left + r.width * 0.4,
      clientY: r.top + r.height / 2,
      deltaY: -150,
    }));
  })()`);
  expect(
    await js<boolean>(`Boolean(document.querySelector("${TL} #z-24h.on"))`),
  ).toBe(false);
  expect(
    await js<boolean>(`document.querySelector("${TL} #zoom-readout").hidden`),
  ).toBe(false);
  const scaleAfterWheel = await text(`${TL} #zoom-readout`);
  expect(scaleAfterWheel?.length ?? 0).toBeGreaterThan(0);

  // Touchpad pinch (ctrl+wheel) zooms out even from over the left gutter
  await js(`(() => {
    const label = document.querySelector("${TL} .lane-label");
    const r = document.querySelector("${TL} #ruler-wrap").getBoundingClientRect();
    label.dispatchEvent(new WheelEvent("wheel", {
      bubbles: true,
      cancelable: true,
      ctrlKey: true,
      clientX: r.left + r.width * 0.5,
      clientY: r.top + 10,
      deltaY: 90,
    }));
  })()`);
  const scaleAfterPinch = await text(`${TL} #zoom-readout`);
  expect(scaleAfterPinch).not.toBe(scaleAfterWheel);

  // Wait for debounced settle (150ms), then reload and verify custom scale persists
  await Bun.sleep(220);
  await js("window.old = true; location.reload()");
  await until(
    `!window.old && document.querySelectorAll("${TL} .tl-lane").length > 0`,
  );
  expect(
    await js<boolean>(`document.querySelector("${TL} #zoom-readout").hidden`),
  ).toBe(false);
  expect(await text(`${TL} #zoom-readout`)).toBe(scaleAfterPinch);

  // Clicking a preset (24h) snaps back and hides the custom scale chip
  await press("2");
  await until(`document.querySelector("${TL} #z-24h.on")`);
  expect(
    await js<boolean>(`document.querySelector("${TL} #zoom-readout").hidden`),
  ).toBe(true);
});
