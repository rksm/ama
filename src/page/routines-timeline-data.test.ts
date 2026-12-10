import { describe, expect, test } from "bun:test";
import { fixtureRoutines } from "../view/fixtures/routines.ts";
import type { CheckLine, RoutineRun, RoutineView } from "../view/routines.ts";
import {
  buildLane,
  buildLoadStrip,
  buildTimeline,
  CHECKS_SNAPSHOT_CAP,
  clampSpan,
  classifyCheck,
  collidingInBucket,
  collidingRoutines,
  computeTicks,
  DAY,
  formatRelative,
  HOUR,
  itemSummary,
  MAX_SPAN_MS,
  MIN_SPAN_MS,
  MINUTE,
  pastMsForSpan,
  presetForSpan,
  RUNS_SNAPSHOT_CAP,
  scaleForSpan,
  shortSpan,
  ZOOM_CONFIG,
  zonedClock,
  zoomAround,
} from "./routines-timeline-data.ts";

const NOW = Date.UTC(2026, 11, 9, 14, 54, 0); // Wed 9 Dec 2026 15:54 +01:00

function check(over: Partial<CheckLine>): CheckLine {
  return {
    at: NOW - 10 * MINUTE,
    planned: NOW - 10 * MINUTE,
    ms: 150,
    outcome: "ok",
    events: 5,
    seen: 5,
    dropped: {},
    triaged: {},
    triageFailed: 0,
    passed: 0,
    urgent: 0,
    woke: null,
    ...over,
  };
}

describe("classifyCheck", () => {
  test("distinguishes quiet, filtered, failed, and skipped checks", () => {
    expect(classifyCheck(check({}))).toBe("quiet");
    expect(
      classifyCheck(check({ events: 6, seen: 5, dropped: { advert: 1 } })),
    ).toBe("filtered");
    expect(
      classifyCheck(check({ events: 6, seen: 5, triaged: { ignore: 1 } })),
    ).toBe("filtered");
    expect(classifyCheck(check({ stderr: "warn" }))).toBe("filtered");
    expect(
      classifyCheck(
        check({
          outcome: "failed",
          failure: { kind: "exit", detail: "status 1" },
        }),
      ),
    ).toBe("failed");
    expect(
      classifyCheck(check({ outcome: "skipped", skipped: "paused" })),
    ).toBe("skipped");
  });
});

describe("buildLane and buildTimeline on fixtureRoutines", () => {
  const fixtures = fixtureRoutines(NOW);

  test("extracts runs, filtered/quiet checks, failed checks, and future schedules", () => {
    const cfg = ZOOM_CONFIG["24h"];
    const start = NOW - cfg.pastMs;
    const end = NOW + cfg.futureMs;
    const lanes = buildTimeline(fixtures, NOW, start, end, {
      showRuns: true,
      watchMode: "all",
      showFuture: true,
      clusterMs: cfg.clusterMs,
      machine: null,
      activeOnly: false,
    });
    expect(lanes.length).toBe(fixtures.length);

    // mail-filer has runs, clustered quiet checks, filtered checks, and future interval ticks.
    const mail = lanes.find((l) => l.view.name === "mail-filer");
    expect(mail).toBeDefined();
    expect(mail?.items.some((i) => i.kind === "run")).toBe(true);
    expect(
      mail?.items.some((i) => i.kind === "check" && i.checkKind === "filtered"),
    ).toBe(true);
    expect(mail?.items.some((i) => i.kind === "cluster")).toBe(true);
    expect(
      mail?.items.some(
        (i) => i.kind === "future" && i.futureKind === "interval",
      ),
    ).toBe(true);

    // bike-watch has an asking run, whose open wait is its tether.
    const bike = lanes.find((l) => l.view.name === "bike-watch");
    const asking = bike?.items.find((i) => i.kind === "run" && i.asks);
    expect(asking).toBeDefined();
    if (asking?.kind === "run") {
      expect(asking.waits.at(-1)?.[1]).toBe(asking.end);
    }

    // infra-guard is broken -> failed checks in past and retry projections in future.
    const infra = lanes.find((l) => l.view.name === "infra-guard");
    expect(
      infra?.items.some((i) => i.kind === "check" && i.checkKind === "failed"),
    ).toBe(true);
    expect(
      infra?.items.some((i) => i.kind === "future" && i.futureKind === "retry"),
    ).toBe(true);

    // slack-watch is silent and morning-brief is paused -> status bands rendered.
    const slack = lanes.find((l) => l.view.name === "slack-watch");
    expect(slack?.bands.some((b) => b.kind === "silent")).toBe(true);
    const brief = lanes.find((l) => l.view.name === "morning-brief");
    expect(brief?.bands.some((b) => b.kind === "paused")).toBe(true);
  });

  test("watchMode cycles cleanly between all, filtered, and off", () => {
    const mail = fixtures.find((r) => r.name === "mail-filer") as RoutineView;
    const start = NOW - 4 * HOUR;
    const end = NOW + 2 * HOUR;
    const all = buildLane(mail, NOW, start, end, {
      showRuns: true,
      watchMode: "all",
      showFuture: false,
      clusterMs: 0,
    });
    const filtered = buildLane(mail, NOW, start, end, {
      showRuns: true,
      watchMode: "filtered",
      showFuture: false,
      clusterMs: 0,
    });
    const off = buildLane(mail, NOW, start, end, {
      showRuns: true,
      watchMode: "off",
      showFuture: false,
      clusterMs: 0,
    });
    expect(
      all.items.some((i) => i.kind === "check" && i.checkKind === "quiet"),
    ).toBe(true);
    expect(
      filtered.items.some((i) => i.kind === "check" && i.checkKind === "quiet"),
    ).toBe(false);
    expect(
      filtered.items.some(
        (i) => i.kind === "check" && i.checkKind === "filtered",
      ),
    ).toBe(true);
    expect(off.items.every((i) => i.kind === "run")).toBe(true);
  });

  test("silent bands and once deadlines appear on lanes", () => {
    const base = structuredClone(
      fixtures.find((r) => r.name === "mail-filer") as RoutineView,
    );
    if (base.record) {
      base.record.silent = { since: NOW - 2 * HOUR, until: NOW + 4 * HOUR };
    }
    if (base.settings) {
      base.settings.once = true;
      base.settings.by = NOW + 3 * HOUR;
    }
    const lane = buildLane(base, NOW, NOW - 4 * HOUR, NOW + 6 * HOUR, {
      showRuns: true,
      watchMode: "all",
      showFuture: true,
      clusterMs: 0,
    });
    expect(lane.bands.some((b) => b.kind === "silent")).toBe(true);
    expect(
      lane.items.some(
        (i) => i.kind === "future" && i.futureKind === "deadline",
      ),
    ).toBe(true);
  });

  test("load strip flags collisions when two cron routines fire in the same bucket", () => {
    const a = structuredClone(
      fixtures.find((r) => r.name === "mail-filer") as RoutineView,
    );
    const b = structuredClone(a);
    a.name = "alpha";
    b.name = "beta";
    const t = NOW + 2 * HOUR;
    for (const r of [a, b]) {
      if (r.settings) {
        r.settings.every = null;
        r.settings.cron = ["0 7 * * *"];
      }
      r.schedule = { zone: "UTC", next: [t] };
      if (r.record) r.record.nextCheck = t;
    }
    const lanes = [a, b].map((v) =>
      buildLane(v, NOW, NOW - HOUR, NOW + 4 * HOUR, {
        showRuns: true,
        watchMode: "off",
        showFuture: true,
        clusterMs: 0,
      }),
    );
    const strip = buildLoadStrip(
      lanes,
      NOW - HOUR,
      NOW + 4 * HOUR,
      30 * MINUTE,
    );
    expect(strip.some((bucket) => bucket.collision)).toBe(true);
    expect(collidingRoutines(lanes, lanes[0]?.key ?? "", t)).toEqual(["beta"]);
  });

  test("computeTicks and formatRelative behave cleanly across zoom levels", () => {
    for (const zoom of ["6h", "24h", "7d"] as const) {
      const cfg = ZOOM_CONFIG[zoom];
      const ticks = computeTicks(NOW - cfg.pastMs, NOW + cfg.futureMs, zoom);
      expect(ticks.length).toBeGreaterThan(3);
      expect(ticks.every((t) => t.pct >= 0 && t.pct <= 100)).toBe(true);
    }
    expect(formatRelative(NOW + 10_000, NOW)).toBe("now");
    expect(formatRelative(NOW + 15 * MINUTE, NOW)).toBe("in 15m");
    expect(formatRelative(NOW - 2 * DAY, NOW)).toBe("2d ago");
  });

  test("computeTicks handles non-zero seconds and DST spans monotonically with in-range pct", () => {
    const offsets = [
      Date.UTC(2026, 2, 28, 22, 0, 35), // around EU spring DST
      Date.UTC(2026, 9, 24, 22, 30, 15), // around EU fall DST
      Date.UTC(2026, 11, 9, 12, 25, 42),
    ];
    for (const start of offsets) {
      for (const zoom of ["6h", "24h", "7d"] as const) {
        const end = start + ZOOM_CONFIG[zoom].spanMs;
        const ticks = computeTicks(start, end, zoom);
        expect(ticks.length).toBeGreaterThan(2);
        for (let i = 0; i < ticks.length; i++) {
          const t = ticks[i];
          expect(t?.at).toBeGreaterThanOrEqual(start);
          expect(t?.at).toBeLessThanOrEqual(end);
          expect(t?.pct).toBeGreaterThanOrEqual(0);
          expect(t?.pct).toBeLessThanOrEqual(100);
          if (i > 0) {
            expect(t?.at).toBeGreaterThan(ticks[i - 1]?.at ?? 0);
          }
          const d = new Date(t?.at ?? 0);
          if (zoom === "24h") {
            expect(d.getMinutes()).toBe(0);
            expect(d.getHours() % 2).toBe(0);
          } else if (zoom === "7d") {
            expect(d.getMinutes()).toBe(0);
            expect(d.getHours() === 0 || d.getHours() === 12).toBe(true);
          }
        }
      }
    }
  });

  test("high-frequency cron spans full 7d and forward-panned windows without 96-cap truncation", () => {
    const base = structuredClone(
      fixtures.find((r) => r.name === "mail-filer") as RoutineView,
    );
    if (base.settings) {
      base.settings.every = null;
      base.settings.cron = ["*/5 * * * *"];
      base.settings.tz = "UTC";
    }
    base.schedule = { zone: "UTC", next: [] };
    if (base.record) base.record.nextCheck = null;

    // 7d window: 3 future days = 864 occurrences of */5, thinned to <= 36 markers
    const lane7d = buildLane(base, NOW, NOW - 4 * DAY, NOW + 3 * DAY, {
      showRuns: false,
      watchMode: "off",
      showFuture: true,
      clusterMs: 0,
    });
    const futures = lane7d.items.filter((i) => i.kind === "future");
    expect(futures.length).toBeLessThanOrEqual(36);
    expect(lane7d.futurePeerTimes.length).toBeGreaterThan(800);
    // Markers must reach near the end of the 3-day future span, not stop after 8 hours
    expect(futures.at(-1)?.at ?? 0).toBeGreaterThan(NOW + 2.5 * DAY);

    // Forward-panned window (+2d .. +3d) still populates cron occurrences
    const panned = buildLane(base, NOW, NOW + 2 * DAY, NOW + 3 * DAY, {
      showRuns: false,
      watchMode: "off",
      showFuture: true,
      clusterMs: 0,
    });
    expect(
      panned.items.filter((i) => i.kind === "future").length,
    ).toBeGreaterThan(0);
    expect(panned.futurePeerTimes.length).toBe(288);
  });

  test("cron projects in routine timezone and zonedClock formats in that zone", () => {
    const base = structuredClone(
      fixtures.find((r) => r.name === "mail-filer") as RoutineView,
    );
    if (base.settings) {
      base.settings.every = null;
      base.settings.cron = ["0 9 * * *"];
      base.settings.tz = "America/New_York";
    }
    base.schedule = { zone: "America/New_York", next: [] };
    if (base.record) base.record.nextCheck = null;

    // Dec 9 2026 is EST (UTC-5): 09:00 America/New_York == 14:00 UTC.
    // NOW is 14:54 UTC, so next 09:00 EST is Dec 10 14:00 UTC.
    const lane = buildLane(base, NOW, NOW - HOUR, NOW + 26 * HOUR, {
      showRuns: false,
      watchMode: "off",
      showFuture: true,
      clusterMs: 0,
    });
    const future = lane.items.find((i) => i.kind === "future");
    expect(future?.at).toBe(Date.UTC(2026, 11, 10, 14, 0, 0));
    expect(
      zonedClock(Date.UTC(2026, 11, 10, 14, 0, 0), NOW, "America/New_York"),
    ).toContain("09:00");
  });

  test("future hold rules respect pause/silent expiry, soft limits, uncommitted changes, once deadlines, and broken retries", () => {
    // 1. Temporary pause expiring mid-window holds early fires and unholds later ones
    const tempPaused = structuredClone(
      fixtures.find((r) => r.name === "mail-filer") as RoutineView,
    );
    if (tempPaused.settings) {
      tempPaused.settings.every = HOUR;
      tempPaused.settings.cron = null;
    }
    if (tempPaused.record) {
      tempPaused.record.nextCheck = NOW + 30 * MINUTE;
      tempPaused.record.paused = {
        since: NOW - HOUR,
        until: NOW + 90 * MINUTE,
      };
    }
    const pausedLane = buildLane(tempPaused, NOW, NOW - HOUR, NOW + 4 * HOUR, {
      showRuns: false,
      watchMode: "off",
      showFuture: true,
      clusterMs: 0,
    });
    const pFutures = pausedLane.items.filter((i) => i.kind === "future");
    expect(pFutures[0]?.held).toBe(true);
    expect(pFutures[0]?.heldReason).toBe("paused");
    expect(pFutures.some((f) => !f.held)).toBe(true);

    // 2. Broken + paused stays on retry branch (held) and steps cron retries by max(1h, nextCron)
    const broken = structuredClone(
      fixtures.find((r) => r.name === "infra-guard") as RoutineView,
    );
    if (broken.settings) {
      broken.settings.every = null;
      broken.settings.cron = ["0 18 * * *", "0 16 * * *"]; // unsorted crons
      broken.settings.tz = "UTC";
    }
    broken.schedule = { zone: "UTC", next: [] };
    if (broken.record) {
      broken.record.broken = {
        since: NOW - HOUR,
        reason: "exit: boom",
      };
      broken.record.paused = { since: NOW - 10 * MINUTE, until: null };
      broken.record.nextCheck = NOW + 30 * MINUTE; // 15:24 UTC
    }
    const brokenLane = buildLane(broken, NOW, NOW - HOUR, NOW + 6 * HOUR, {
      showRuns: false,
      watchMode: "off",
      showFuture: true,
      clusterMs: 0,
    });
    const retries = brokenLane.items.filter((i) => i.kind === "future");
    expect(retries.length).toBeGreaterThanOrEqual(2);
    expect(retries.every((f) => f.futureKind === "retry" && f.held)).toBe(true);
    // First retry at 15:24 UTC; next cron is 16:00 UTC (< +1h), so second retry is max(16:24, 16:00) = 16:24 UTC.
    expect(retries[0]?.at).toBe(NOW + 30 * MINUTE);
    expect(retries[1]?.at).toBe(NOW + 90 * MINUTE);

    // 3. Soft-mode limit & uncommitted changes & once deadline held rules
    const soft = structuredClone(
      fixtures.find((r) => r.name === "mail-filer") as RoutineView,
    );
    if (soft.settings) {
      soft.settings.once = true;
      soft.settings.by = NOW + 2 * HOUR;
    }
    if (soft.record) {
      soft.record.limit = "quota low";
    }
    const softLane = buildLane(soft, NOW, NOW - HOUR, NOW + 4 * HOUR, {
      showRuns: false,
      watchMode: "off",
      showFuture: true,
      clusterMs: 0,
    });
    const deadline = softLane.items.find(
      (i) => i.kind === "future" && i.futureKind === "deadline",
    );
    expect(deadline?.kind === "future" && deadline.held).toBe(true);
    expect(deadline?.kind === "future" && deadline.heldReason).toContain(
      "quota low",
    );

    if (soft.record) soft.record.limit = null;
    soft.changed = ["mail-filer/watch"];
    const changesLane = buildLane(soft, NOW, NOW - HOUR, NOW + 4 * HOUR, {
      showRuns: false,
      watchMode: "off",
      showFuture: true,
      clusterMs: 0,
    });
    const changesDeadline = changesLane.items.find(
      (i) => i.kind === "future" && i.futureKind === "deadline",
    );
    expect(
      changesDeadline?.kind === "future" && changesDeadline.heldReason,
    ).toBe("held while its folder has changes that are not committed");
  });

  test("contiguous quiet clustering never spans over an intervening run or failure", () => {
    const base = structuredClone(
      fixtures.find((r) => r.name === "mail-filer") as RoutineView,
    );
    base.runs = [];
    base.events = [];
    // All 7 checks fall inside the same 14:00 UTC hour bucket (NOW is 14:54 UTC)
    base.checks = [
      check({ at: NOW - 50 * MINUTE }),
      check({ at: NOW - 45 * MINUTE }),
      check({ at: NOW - 40 * MINUTE }),
      check({
        at: NOW - 35 * MINUTE,
        outcome: "failed",
        failure: { kind: "exit", detail: "err" },
      }),
      check({ at: NOW - 30 * MINUTE }),
      check({ at: NOW - 25 * MINUTE }),
      check({ at: NOW - 20 * MINUTE }),
    ];
    const lane = buildLane(base, NOW, NOW - 2 * HOUR, NOW + HOUR, {
      showRuns: true,
      watchMode: "all",
      showFuture: false,
      clusterMs: HOUR,
    });
    const clusters = lane.items.filter((i) => i.kind === "cluster");
    const failed = lane.items.find(
      (i) => i.kind === "check" && i.checkKind === "failed",
    );
    expect(clusters.length).toBe(2);
    expect(failed).toBeDefined();
    for (const cl of clusters) {
      if (cl.kind === "cluster" && failed) {
        // Neither cluster may straddle the failure timestamp
        expect(cl.start <= failed.at && cl.end >= failed.at).toBe(false);
      }
    }
  });

  test("collision detection uses unsampled futurePeerTimes and ignores held peers", () => {
    const fast = structuredClone(
      fixtures.find((r) => r.name === "mail-filer") as RoutineView,
    );
    const peer = structuredClone(fast);
    const heldPeer = structuredClone(fast);
    fast.name = "fast-cron";
    peer.name = "peer-cron";
    heldPeer.name = "held-cron";

    const hit = Date.UTC(2026, 11, 10, 12, 0, 0);
    if (fast.settings) {
      fast.settings.every = null;
      fast.settings.cron = ["*/5 * * * *"];
      fast.settings.tz = "UTC";
    }
    fast.schedule = { zone: "UTC", next: [] };
    if (fast.record) fast.record.nextCheck = null;

    for (const r of [peer, heldPeer]) {
      if (r.settings) {
        r.settings.every = null;
        r.settings.cron = ["0 12 * * *"];
        r.settings.tz = "UTC";
      }
      r.schedule = { zone: "UTC", next: [hit] };
      if (r.record) r.record.nextCheck = hit;
    }
    if (heldPeer.record) {
      heldPeer.record.paused = { since: NOW - HOUR, until: null };
    }

    const lanes = [fast, peer, heldPeer].map((v) =>
      buildLane(v, NOW, NOW - DAY, NOW + 2 * DAY, {
        showRuns: false,
        watchMode: "off",
        showFuture: true,
        clusterMs: 0,
      }),
    );
    const cols = collidingRoutines(lanes, lanes[1]?.key ?? "", hit);
    expect(cols).toEqual(["fast-cron"]);
    const strip = buildLoadStrip(lanes, NOW - DAY, NOW + 2 * DAY, HOUR);
    const hitBucket = strip.find((b) => hit >= b.start && hit < b.end);
    expect(hitBucket?.collision).toBe(true);
    expect(hitBucket?.futureRoutines).toEqual(["fast-cron", "peer-cron"]);
  });

  test("computes historyFloor at snapshot caps and preserves overlapping BatchItem", () => {
    const capped = structuredClone(
      fixtures.find((r) => r.name === "mail-filer") as RoutineView,
    );
    capped.checks = Array.from({ length: CHECKS_SNAPSHOT_CAP }, (_, i) =>
      check({ at: NOW - (CHECKS_SNAPSHOT_CAP - i) * MINUTE }),
    );
    const laneCapped = buildLane(capped, NOW, NOW - 6 * HOUR, NOW + HOUR, {
      showRuns: true,
      watchMode: "all",
      showFuture: false,
      clusterMs: 0,
    });
    expect(laneCapped.historyFloor).toBe(NOW - CHECKS_SNAPSHOT_CAP * MINUTE);

    const runCapped = structuredClone(
      fixtures.find((r) => r.name === "mail-filer") as RoutineView,
    );
    runCapped.checks = [];
    const sampleRun = runCapped.runs[0];
    if (sampleRun) {
      runCapped.runs = Array.from({ length: RUNS_SNAPSHOT_CAP }, (_, i) => ({
        ...sampleRun,
        n: i + 1,
        startedAt: NOW - (RUNS_SNAPSHOT_CAP - i) * HOUR,
        endedAt: NOW - (RUNS_SNAPSHOT_CAP - i) * HOUR + 5 * MINUTE,
      }));
    }
    const laneRunCapped = buildLane(runCapped, NOW, NOW - DAY, NOW + HOUR, {
      showRuns: true,
      watchMode: "off",
      showFuture: false,
      clusterMs: 0,
    });
    expect(laneRunCapped.historyFloor).toBe(NOW - RUNS_SNAPSHOT_CAP * HOUR);

    // Batch whose first event is before rangeStart and flushAt is after rangeEnd still renders
    const batched = structuredClone(
      fixtures.find((r) => r.name === "mail-filer") as RoutineView,
    );
    if (batched.settings) batched.settings.gate.batch = 2 * HOUR;
    if (batched.record) {
      batched.record.waiting = [
        {
          id: "ev-1",
          at: NOW - 30 * MINUTE,
          planned: NOW - 30 * MINUTE,
          title: "Item 1",
          urgent: false,
          source: "watch",
          line: { id: "ev-1", title: "Item 1" },
          fate: { kind: "waits", label: null },
        },
      ];
    }
    const batchLane = buildLane(batched, NOW, NOW - 10 * MINUTE, NOW + HOUR, {
      showRuns: false,
      watchMode: "filtered",
      showFuture: false,
      clusterMs: 0,
    });
    const batchItem = batchLane.items.find((i) => i.kind === "batch");
    expect(batchItem?.kind).toBe("batch");
    if (batchItem?.kind === "batch") {
      expect(batchItem.flushAt).toBe(NOW - 30 * MINUTE + 2 * HOUR);
    }
  });

  test("shortSpan handles boundary rounding and itemSummary notes woke runs", () => {
    expect(shortSpan(59_600)).toBe("1m");
    expect(shortSpan(59.6 * MINUTE)).toBe("1h");
    expect(shortSpan(HOUR + 59.6 * MINUTE)).toBe("2h");
    expect(shortSpan(DAY + 23.6 * HOUR)).toBe("2d");

    const wokeCheck = check({
      events: 8,
      seen: 5,
      dropped: { noise: 1 },
      triageFailed: 1,
      passed: 1,
      woke: 12,
    });
    const summary = itemSummary(
      {
        kind: "check",
        id: "local/mail-filer:check:1:0",
        routineKey: "local/mail-filer",
        at: wokeCheck.at,
        checkKind: "filtered",
        check: wokeCheck,
        matchedEvents: [],
      },
      "mail-filer",
      NOW,
    );
    expect(summary).toContain("woke run 12");
    expect(summary).toContain("1 triage failed");
    expect(summary).not.toContain("no run");

    // Asking run's open wait leaves its work before it, so the tether has a positive span
    const bike = fixtures.find((r) => r.name === "bike-watch") as RoutineView;
    const bikeLane = buildLane(bike, NOW, NOW - 4 * HOUR, NOW + HOUR, {
      showRuns: true,
      watchMode: "off",
      showFuture: false,
      clusterMs: 0,
    });
    const asking = bikeLane.items.find((i) => i.kind === "run" && i.asks);
    expect(asking?.kind).toBe("run");
    if (asking?.kind === "run") {
      const [asked, until] = asking.waits.at(-1) ?? [0, 0];
      expect(asked).toBeGreaterThanOrEqual(asking.start);
      expect(asked).toBeLessThan(until);
    }
  });

  test("a scheduled time's tooltip names the end of its late window", () => {
    const at = Date.UTC(2026, 11, 10, 8, 0); // 09:00 in Berlin
    const scheduled = (graceMs: number, customGrace: boolean) =>
      itemSummary(
        {
          kind: "future",
          id: "local/prom:cron:1",
          routineKey: "local/prom",
          at,
          futureKind: "cron",
          graceMs,
          customGrace,
          held: false,
          heldReason: null,
          stepCount: 1,
          label: "0 9 * * *",
        },
        "prom",
        NOW,
        "Europe/Berlin",
      );
    expect(scheduled(12 * HOUR, true)).toContain(
      "if missed, it may still run until",
    );
    expect(scheduled(12 * HOUR, true)).toContain("21:00");
    // The default grace draws no visible window, so the tooltip leaves it out.
    expect(scheduled(5 * MINUTE, false)).not.toContain("if missed");
  });

  test("a finished run's answered waits are spans, not work", () => {
    const base = structuredClone(
      fixtures.find((r) => r.name === "mail-filer") as RoutineView,
    );
    const done = (n: number, extra: Partial<RoutineRun>): RoutineRun => ({
      ...(base.runs[0] as RoutineRun),
      n,
      startedAt: NOW - 4 * HOUR,
      endedAt: NOW - HOUR,
      verdict: "done",
      ...extra,
    });
    const asked = NOW - 4 * HOUR + MINUTE;
    const view: RoutineView = {
      ...base,
      runs: [
        // A run that keeps its waits.
        done(1, { waited: HOUR, waits: [[asked, asked + HOUR]] }),
        // A run from before waits: its one question is in the log book.
        done(2, { waited: 2 * HOUR }),
        // Two questions with only their sum: no span to draw.
        done(3, { waited: HOUR }),
      ],
      log: [2, 3, 3].map((run) => ({
        at: asked,
        routine: base.name,
        kind: "run",
        run,
        verdict: "needs-you",
        line: null,
        dollars: null,
      })),
    };
    const lane = buildLane(view, NOW, NOW - 6 * HOUR, NOW + HOUR, {
      showRuns: true,
      watchMode: "off",
      showFuture: false,
      clusterMs: 0,
    });
    const waits = (n: number) => {
      const item = lane.items.find((i) => i.kind === "run" && i.run.n === n);
      return item?.kind === "run" ? item.waits : null;
    };
    expect(waits(1)).toEqual([[asked, asked + HOUR]]);
    expect(waits(2)).toEqual([[asked, asked + 2 * HOUR]]);
    expect(waits(3)).toEqual([]);
  });

  test("CheckItem IDs remain stable across rolling 200-check refreshes", () => {
    const a = structuredClone(
      fixtures.find((r) => r.name === "mail-filer") as RoutineView,
    );
    a.runs = [];
    a.events = [];
    const targetCheck = check({
      at: NOW - 20 * MINUTE,
      planned: NOW - 20 * MINUTE,
      events: 6,
      seen: 5,
      dropped: { noise: 1 },
    });
    a.checks = [
      check({ at: NOW - 30 * MINUTE, planned: NOW - 30 * MINUTE }),
      targetCheck,
    ];
    const b = structuredClone(a);
    // Drop the oldest check (simulating rolling 200-check cap) and append a newer check
    b.checks = [
      targetCheck,
      check({ at: NOW - 10 * MINUTE, planned: NOW - 10 * MINUTE }),
    ];
    const opts = {
      showRuns: false,
      watchMode: "filtered" as const,
      showFuture: false,
      clusterMs: 0,
    };
    const idBefore = buildLane(a, NOW, NOW - HOUR, NOW, opts).items[0]?.id;
    const idAfter = buildLane(b, NOW, NOW - HOUR, NOW, opts).items[0]?.id;
    expect(idBefore).toBeDefined();
    expect(idAfter).toBe(idBefore);
  });

  test("transient working openRun does not drop tomorrow's cron fire from collisions", () => {
    const a = structuredClone(
      fixtures.find((r) => r.name === "mail-filer") as RoutineView,
    );
    const b = structuredClone(a);
    a.name = "daily-a";
    b.name = "daily-b";
    const tomorrow = Date.UTC(2026, 11, 10, 9, 0, 0);
    for (const r of [a, b]) {
      if (r.settings) {
        r.settings.every = null;
        r.settings.cron = ["0 9 * * *"];
        r.settings.tz = "UTC";
      }
      r.schedule = { zone: "UTC", next: [tomorrow] };
      if (r.record) r.record.nextCheck = tomorrow;
    }
    // daily-a has an actively working run right now (not needs-you)
    const sampleRun = a.runs[0] as NonNullable<(typeof a.runs)[number]>;
    if (a.record) a.record.openRun = 99;
    a.runs = [
      {
        ...sampleRun,
        n: 99,
        agent: "run-99",
        startedAt: NOW - 2 * MINUTE,
        endedAt: null,
        askedAt: undefined,
        verdict: null,
        line: null,
        dollars: null,
        forgotten: null,
        events: [],
      },
    ];

    const start = NOW - HOUR;
    const end = NOW + 2 * DAY;
    const lanes = [a, b].map((v) =>
      buildLane(v, NOW, start, end, {
        showRuns: true,
        watchMode: "off",
        showFuture: true,
        clusterMs: 0,
      }),
    );
    expect(
      collidingInBucket(lanes, lanes[1]?.key ?? "", tomorrow, start, end, HOUR),
    ).toEqual(["daily-a"]);
    const strip = buildLoadStrip(lanes, start, end, HOUR);
    const hit = strip.find((bk) => tomorrow >= bk.start && tomorrow < bk.end);
    expect(hit?.collision).toBe(true);
  });

  test("unparseable Bun.cron preserves schedule.next, DST spring-forward matches Bun.cron, and 7d * * * * * stays fast and complete", () => {
    // 1. Unparseable Bun.cron still renders machine-computed schedule.next
    const custom = structuredClone(
      fixtures.find((r) => r.name === "mail-filer") as RoutineView,
    );
    const nextHit = NOW + 3 * HOUR;
    if (custom.settings) {
      custom.settings.every = null;
      custom.settings.cron = ["+1 0 * * *"];
      custom.settings.tz = "UTC";
    }
    custom.schedule = { zone: "UTC", next: [nextHit] };
    if (custom.record) custom.record.nextCheck = nextHit;
    const customLane = buildLane(custom, NOW, NOW - HOUR, NOW + 6 * HOUR, {
      showRuns: false,
      watchMode: "off",
      showFuture: true,
      clusterMs: 0,
    });
    expect(
      customLane.items.some((i) => i.kind === "future" && i.at === nextHit),
    ).toBe(true);

    // 2. DST spring-forward (2026-03-29 02:30 Europe/Berlin -> 01:30Z = 03:30 CEST)
    const dstNow = Date.UTC(2026, 2, 28, 20, 0, 0);
    const dst = structuredClone(custom);
    if (dst.settings) {
      dst.settings.cron = ["30 2 * * *"];
      dst.settings.tz = "Europe/Berlin";
    }
    const bunExpected = Date.UTC(2026, 2, 29, 1, 30, 0);
    dst.schedule = { zone: "Europe/Berlin", next: [bunExpected] };
    if (dst.record) dst.record.nextCheck = bunExpected;
    const dstLane = buildLane(dst, dstNow, dstNow, dstNow + 12 * HOUR, {
      showRuns: false,
      watchMode: "off",
      showFuture: true,
      clusterMs: 0,
    });
    const dstFutures = dstLane.items.filter((i) => i.kind === "future");
    expect(dstFutures.length).toBe(1);
    expect(dstFutures[0]?.at).toBe(bunExpected);

    // 3. Full 7-day forward-panned * * * * * spans all 7 days (10,080 occurrences)
    const dense = structuredClone(custom);
    if (dense.settings) {
      dense.settings.cron = ["* * * * *"];
      dense.settings.tz = "UTC";
    }
    dense.schedule = { zone: "UTC", next: [] };
    if (dense.record) dense.record.nextCheck = null;
    const denseLane = buildLane(dense, NOW, NOW + DAY, NOW + 8 * DAY, {
      showRuns: false,
      watchMode: "off",
      showFuture: true,
      clusterMs: 0,
    });
    // Inclusive on both [NOW + DAY, NOW + 8 * DAY] minute endpoints -> 10,081 fires
    expect(denseLane.futurePeerTimes.length).toBe(7 * 24 * 60 + 1);
    expect(denseLane.items.at(-1)?.at ?? 0).toBeGreaterThan(NOW + 7.5 * DAY);

    // 4. Broken yearly cron (>60d away) stops cleanly instead of inventing hourly retries
    const yearly = structuredClone(custom);
    if (yearly.settings) {
      yearly.settings.cron = ["0 0 1 1 *"];
      yearly.settings.tz = "UTC";
    }
    if (yearly.record) {
      yearly.record.broken = { since: NOW - HOUR, reason: "exit: 1" };
      yearly.record.nextCheck = NOW + HOUR;
    }
    const yearlyLane = buildLane(yearly, NOW, NOW - HOUR, NOW + 3 * DAY, {
      showRuns: false,
      watchMode: "off",
      showFuture: true,
      clusterMs: 0,
    });
    expect(yearlyLane.items.filter((i) => i.kind === "future").length).toBe(1);
  });

  test("layer-aware historyFloor, activeOnly with unloaded history, and hidden-run cluster interrupts", () => {
    // 1. Check cap does not produce historyFloor when watchMode === "off"
    const cappedChecks = structuredClone(
      fixtures.find((r) => r.name === "mail-filer") as RoutineView,
    );
    cappedChecks.runs = [];
    cappedChecks.checks = Array.from({ length: CHECKS_SNAPSHOT_CAP }, (_, i) =>
      check({ at: NOW - (CHECKS_SNAPSHOT_CAP - i) * MINUTE }),
    );
    const noWatch = buildLane(cappedChecks, NOW, NOW - 6 * HOUR, NOW + HOUR, {
      showRuns: true,
      watchMode: "off",
      showFuture: false,
      clusterMs: 0,
    });
    expect(noWatch.historyFloor).toBeNull();

    // 2. Inbox-only routine with 20 events gets historyFloor and stays visible under activeOnly when panned earlier
    const inbox = structuredClone(cappedChecks);
    inbox.checks = [];
    inbox.events = Array.from({ length: 20 }, (_, i) => ({
      id: `in-${i}`,
      title: `Push ${i}`,
      urgent: false,
      source: "inbox" as const,
      at: NOW - (20 - i) * MINUTE,
      fate: { kind: "dropped" as const, reason: "rule" },
    }));
    const pannedStart = NOW - 10 * HOUR;
    const pannedEnd = NOW - 4 * HOUR;
    const activeLanes = buildTimeline([inbox], NOW, pannedStart, pannedEnd, {
      showRuns: true,
      watchMode: "all",
      showFuture: false,
      clusterMs: 0,
      machine: null,
      activeOnly: true,
    });
    expect(activeLanes.length).toBe(1);
    expect(activeLanes[0]?.historyFloor).toBe(NOW - 20 * MINUTE);

    // 3. Hiding runs (showRuns: false) still splits quiet-check clusters across a real run
    const withRun = structuredClone(
      fixtures.find((r) => r.name === "mail-filer") as RoutineView,
    );
    withRun.events = [];
    const sampleRun2 = withRun.runs[0] as NonNullable<
      (typeof withRun.runs)[number]
    >;
    withRun.runs = [
      {
        ...sampleRun2,
        n: 1,
        agent: "r1",
        startedAt: NOW - 35 * MINUTE,
        endedAt: NOW - 34 * MINUTE,
        askedAt: undefined,
        verdict: "done",
        line: "ok",
        dollars: 0.05,
        forgotten: null,
        events: [],
      },
    ];
    withRun.checks = [
      check({ at: NOW - 50 * MINUTE }),
      check({ at: NOW - 45 * MINUTE }),
      check({ at: NOW - 40 * MINUTE }),
      check({ at: NOW - 30 * MINUTE }),
      check({ at: NOW - 25 * MINUTE }),
      check({ at: NOW - 20 * MINUTE }),
    ];
    const hiddenRunsLane = buildLane(withRun, NOW, NOW - 2 * HOUR, NOW, {
      showRuns: false,
      watchMode: "all",
      showFuture: false,
      clusterMs: HOUR,
    });
    const clusters = hiddenRunsLane.items.filter((i) => i.kind === "cluster");
    expect(clusters.length).toBe(2);
  });

  test("continuous zoomAround anchors timestamp under pointer, clamps bounds, and computeTicks adapts across 30m..14d", () => {
    const startSpan = ZOOM_CONFIG["24h"].spanMs;
    for (const frac of [0.2, 0.5, 0.85]) {
      const oldStart = NOW - pastMsForSpan(startSpan);
      const anchorBefore = oldStart + frac * startSpan;
      const zoomedIn = zoomAround(startSpan, 0, NOW, 0.5, frac);
      expect(zoomedIn.spanMs).toBe(12 * HOUR);
      expect(presetForSpan(zoomedIn.spanMs)).toBeNull();
      const newStart = NOW - pastMsForSpan(zoomedIn.spanMs) + zoomedIn.panMs;
      const anchorAfter = newStart + frac * zoomedIn.spanMs;
      expect(Math.abs(anchorAfter - anchorBefore)).toBeLessThanOrEqual(2);
    }

    // Clamping at MIN_SPAN_MS (30m) and MAX_SPAN_MS (14d)
    expect(clampSpan(MINUTE)).toBe(MIN_SPAN_MS);
    expect(clampSpan(30 * DAY)).toBe(MAX_SPAN_MS);
    expect(zoomAround(MIN_SPAN_MS, 1000, NOW, 0.5, 0.5)).toEqual({
      spanMs: MIN_SPAN_MS,
      panMs: 1000,
    });
    expect(zoomAround(MAX_SPAN_MS, 1000, NOW, 2, 0.5)).toEqual({
      spanMs: MAX_SPAN_MS,
      panMs: 1000,
    });

    // Preset detection
    expect(presetForSpan(6 * HOUR)).toBe("6h");
    expect(presetForSpan(24 * HOUR)).toBe("24h");
    expect(presetForSpan(7 * DAY)).toBe("7d");
    expect(presetForSpan(10 * HOUR)).toBeNull();

    // Adaptive ticks across the full continuous span range
    for (const span of [
      MIN_SPAN_MS,
      HOUR,
      3 * HOUR,
      12 * HOUR,
      48 * HOUR,
      MAX_SPAN_MS,
    ]) {
      const s = NOW - pastMsForSpan(span);
      const e = s + span;
      const ticks = computeTicks(s, e, span);
      const scale = scaleForSpan(span);
      expect(scale.bucketMs).toBeGreaterThan(0);
      expect(ticks.length).toBeGreaterThanOrEqual(4);
      expect(ticks.every((t) => t.pct >= 0 && t.pct <= 100)).toBe(true);
      for (let i = 1; i < ticks.length; i++) {
        expect(ticks[i]?.at).toBeGreaterThan(ticks[i - 1]?.at ?? 0);
      }
    }
  });
});
