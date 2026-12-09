import { describe, expect, test } from "bun:test";
import { fixtureRoutines } from "../view/fixtures/routines.ts";
import type { CheckLine, RoutineView } from "../view/routines.ts";
import {
  buildLane,
  buildLoadStrip,
  buildTimeline,
  classifyCheck,
  collidingRoutines,
  computeTicks,
  DAY,
  formatRelative,
  HOUR,
  MINUTE,
  ZOOM_CONFIG,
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

    // bike-watch has an asking run with waitingSince tether.
    const bike = lanes.find((l) => l.view.name === "bike-watch");
    const asking = bike?.items.find((i) => i.kind === "run" && i.asks);
    expect(asking).toBeDefined();
    if (asking?.kind === "run") {
      expect(asking.waitingSince).not.toBeNull();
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
});
