import { expect, test } from "bun:test";
import type {
  MachineMetricSample,
  MachineMetricsSeries,
} from "../shared/status.ts";
import {
  appendLiveMetricPoint,
  buildMetricCharts,
  clampExpandedAspect,
  closestLineAt,
  fitAspectRect,
  formatPct,
  formatRate,
  lineValueAt,
  machineCapacity,
  nearestPoint,
  niceByteRateMax,
  niceMax,
  sortMachinesOnlineFirst,
  stepMachineFilter,
  stepMetricsRange,
} from "./status-charts.ts";

function sample(
  at: number,
  overrides: Partial<MachineMetricSample> = {},
): MachineMetricSample {
  return {
    at,
    cpuPct: 30,
    cpus: 16,
    load1: 3.2,
    memUsedBytes: 16 * 1024 ** 3,
    memTotalBytes: 64 * 1024 ** 3,
    swapUsedBytes: 0,
    swapTotalBytes: 8 * 1024 ** 3,
    netRxBytesPerSec: 100_000,
    netTxBytesPerSec: 50_000,
    diskReadBytesPerSec: 200_000,
    diskWriteBytesPerSec: 100_000,
    diskFreeBytes: 250 * 1024 ** 3,
    diskTotalBytes: 500 * 1024 ** 3,
    openAgents: 10,
    workingAgents: 2,
    ...overrides,
  };
}

function machine(
  id: string,
  overrides: Partial<MachineMetricsSeries> = {},
): MachineMetricsSeries {
  const latest = sample(100_000);
  return {
    id,
    label: id,
    local: id === "storm",
    online: true,
    platform: "linux",
    cpus: 16,
    openAgents: 10,
    workingAgents: 2,
    latest,
    points: [sample(90_000), latest],
    ...overrides,
  };
}

test("machineCapacity classifies ready, busy, low disk, high mem, heavy load, and offline", () => {
  expect(machineCapacity(machine("storm")).label).toBe("ready");
  expect(machineCapacity(machine("offline-box", { online: false })).level).toBe(
    "off",
  );
  expect(
    machineCapacity(
      machine("agent-1", {
        latest: sample(100_000, {
          diskFreeBytes: 4 * 1024 ** 3,
          diskTotalBytes: 245 * 1024 ** 3,
        }),
      }),
    ),
  ).toMatchObject({ level: "err", label: "low disk" });
  expect(
    machineCapacity(
      machine("agent-4", {
        latest: sample(100_000, { cpuPct: 76, load1: 12 }),
      }),
    ),
  ).toMatchObject({ level: "warn", label: "busy" });
  expect(
    machineCapacity(
      machine("agent-4", {
        latest: sample(100_000, { cpuPct: 95, load1: 24 }),
      }),
    ),
  ).toMatchObject({ level: "err", label: "heavy load" });
  expect(
    machineCapacity(
      machine("mem-box", {
        latest: sample(100_000, {
          memUsedBytes: 60 * 1024 ** 3,
          memTotalBytes: 64 * 1024 ** 3,
        }),
      }),
    ),
  ).toMatchObject({ level: "err", label: "high mem" });
});

test("formatRate, formatPct, niceMax, and niceByteRateMax format cleanly", () => {
  expect(formatRate(null)).toBe("—");
  expect(formatRate(512)).toBe("512 B/s");
  expect(formatRate(1536)).toBe("1.5 KB/s");
  expect(formatRate(15 * 1024 ** 2)).toBe("15 MB/s");
  expect(formatPct(0)).toBe("0%");
  expect(formatPct(4.26)).toBe("4.3%");
  expect(formatPct(42.6)).toBe("43%");
  expect(niceMax(1.3)).toBe(1.5);
  expect(niceByteRateMax(3 * 1024 ** 2)).toBe(5 * 1024 ** 2);
});

test("buildMetricCharts builds 6 charts and switches network/disk-io to split lines for single machine", () => {
  const m1 = machine("storm");
  const m2 = machine("agent-1");

  const multi = buildMetricCharts([m1, m2], () => "var(--m1)", {
    loadPerCore: true,
  });
  expect(multi.map((c) => c.id)).toEqual([
    "cpu",
    "load",
    "mem",
    "net",
    "disk-io",
    "disk",
  ]);
  expect(multi.find((c) => c.id === "net")?.lines).toHaveLength(2);
  expect(multi.find((c) => c.id === "load")?.lines[0]?.points[1]?.value).toBe(
    0.2,
  );

  const single = buildMetricCharts([m1], () => "var(--m1)", {
    loadPerCore: false,
  });
  expect(single.find((c) => c.id === "net")?.lines.map((l) => l.label)).toEqual(
    ["RX ↓", "TX ↑"],
  );
  expect(
    single.find((c) => c.id === "disk-io")?.lines.map((l) => l.label),
  ).toEqual(["Read", "Write"]);
  expect(single.find((c) => c.id === "load")?.lines[0]?.points[1]?.value).toBe(
    3.2,
  );
});

test("appendLiveMetricPoint buckets onto stepMs and prunes expired points", () => {
  const m = machine("storm", {
    points: [sample(10_000, { cpuPct: 10 }), sample(60_000, { cpuPct: 20 })],
  });
  const next = appendLiveMetricPoint(
    m,
    sample(95_000, { cpuPct: 55 }),
    60_000,
    30_000,
  );
  expect(next.latest?.cpuPct).toBe(55);
  expect(next.points.map((p) => p.at)).toEqual([60_000, 90_000]);
  expect(next.points[1]?.cpuPct).toBe(55);
});

test("nearestPoint snaps within maxDistMs and skips nulls", () => {
  const pts = [
    { at: 1000, value: 10 },
    { at: 2000, value: null },
    { at: 3000, value: 30 },
  ];
  expect(nearestPoint(pts, 1200, 500)?.value).toBe(10);
  expect(nearestPoint(pts, 2000, 500)).toBeNull();
  expect(nearestPoint(pts, 2800, 500)?.value).toBe(30);
});

test("sortMachinesOnlineFirst and stepMachineFilter cycle online-first with wrap-around", () => {
  const list = [
    { id: "local", label: "storm", online: true },
    { id: "tuxedo", label: "tuxedo", online: false },
    { id: "agent-1", label: "agent-1", online: true },
  ];
  expect(sortMachinesOnlineFirst(list).map((m) => m.label)).toEqual([
    "storm",
    "agent-1",
    "tuxedo",
  ]);
  expect(stepMachineFilter("all", list, 1)).toBe("storm");
  expect(stepMachineFilter("storm", list, 1)).toBe("agent-1");
  expect(stepMachineFilter("agent-1", list, 1)).toBe("tuxedo");
  expect(stepMachineFilter("tuxedo", list, 1)).toBe("all");
  expect(stepMachineFilter("all", list, -1)).toBe("tuxedo");
  expect(stepMachineFilter("storm", list, -1)).toBe("all");
});

test("stepMetricsRange zooms in and out clamped at preset bounds", () => {
  expect(stepMetricsRange("1h", -1)).toBe("15m");
  expect(stepMetricsRange("15m", -1)).toBe("15m");
  expect(stepMetricsRange("1h", 1)).toBe("6h");
  expect(stepMetricsRange("7d", 1)).toBe("7d");
});

test("lineValueAt interpolates continuous segments and respects gaps", () => {
  const pts = [
    { at: 1000, value: 10 },
    { at: 2000, value: 30 },
    { at: 10_000, value: 80 },
  ];
  // Midpoint between 1000 and 2000 interpolates to 20.
  expect(lineValueAt(pts, 1500, 3000, 1500)).toBe(20);
  // Inside a wide gap (2000..10000 > 3000), does not interpolate across the gap;
  // snaps only if within maxSnapDist.
  expect(lineValueAt(pts, 6000, 3000, 1500)).toBeNull();
  expect(lineValueAt(pts, 2500, 3000, 1500)).toBe(30);
});

test("closestLineAt picks the polyline with smallest vertical distance to the cursor", () => {
  const yOf = (v: number) => 100 - v; // 0 -> y=100, 100 -> y=0
  const lines = [
    {
      id: "storm",
      label: "storm",
      color: "var(--m1)",
      points: [
        { at: 1000, value: 20 },
        { at: 2000, value: 20 },
      ],
    },
    {
      id: "agent-1",
      label: "agent-1",
      color: "var(--m2)",
      points: [
        { at: 1000, value: 80 },
        { at: 2000, value: 80 },
      ],
    },
    {
      id: "offline",
      label: "offline",
      color: "var(--m3)",
      points: [{ at: 1000, value: null }],
    },
  ];
  // Cursor near y=22 (value ~78) -> agent-1 (y=20) is closest.
  expect(closestLineAt(lines, 1500, 22, yOf, 5000, 2000)).toBe("agent-1");
  // Cursor near y=75 (value ~25) -> storm (y=80) is closest.
  expect(closestLineAt(lines, 1500, 75, yOf, 5000, 2000)).toBe("storm");
  // Far outside any point -> null.
  expect(closestLineAt(lines, 50_000, 50, yOf, 5000, 2000)).toBeNull();
});

test("clampExpandedAspect and fitAspectRect preserve aspect ratio inside wide and tall containers", () => {
  expect(clampExpandedAspect(null)).toBe(2.4);
  expect(clampExpandedAspect(0.8)).toBe(1.6);
  expect(clampExpandedAspect(2.2)).toBe(2.2);
  expect(clampExpandedAspect(5.5)).toBe(2.8);

  // Tall / portrait container constrains by width and preserves landscape ratio.
  const tall = fitAspectRect(700, 900, 2.5);
  expect(tall).toEqual({ width: 700, height: 280 });
  expect(tall.width / tall.height).toBeCloseTo(2.5, 2);

  // Ultrawide container constrains by height and preserves ratio without stretching flat.
  const wide = fitAspectRect(2000, 500, 2.4);
  expect(wide).toEqual({ width: 1200, height: 500 });
  expect(wide.width / wide.height).toBeCloseTo(2.4, 2);
});
