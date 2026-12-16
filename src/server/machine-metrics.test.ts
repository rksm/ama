import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MachineMetricSample } from "../shared/status.ts";
import {
  bucketSamples,
  loadMachineMetrics,
  MachineMetricsHistory,
  METRICS_FINE_MS,
  METRICS_KEEP_MS,
  METRICS_MEDIUM_MS,
  sampleToTuple,
  thinSamples,
  tupleToSample,
} from "./machine-metrics.ts";

function makeSample(
  at: number,
  overrides: Partial<MachineMetricSample> = {},
): MachineMetricSample {
  return {
    at,
    cpuPct: 40,
    cpus: 16,
    load1: 4.5,
    memUsedBytes: 16 * 1024 ** 3,
    memTotalBytes: 64 * 1024 ** 3,
    swapUsedBytes: 0,
    swapTotalBytes: 8 * 1024 ** 3,
    netRxBytesPerSec: 120_000,
    netTxBytesPerSec: 40_000,
    diskReadBytesPerSec: 500_000,
    diskWriteBytesPerSec: 250_000,
    diskFreeBytes: 200 * 1024 ** 3,
    diskTotalBytes: 500 * 1024 ** 3,
    openAgents: 10,
    workingAgents: 3,
    ...overrides,
  };
}

test("tuple serialization round-trips samples accurately", () => {
  const s = makeSample(1_700_000_000_000, { cpuPct: 37.46, load1: 2.345 });
  const back = tupleToSample(sampleToTuple(s));
  expect(back.at).toBe(1_700_000_000_000);
  expect(back.cpuPct).toBe(37.5);
  expect(back.load1).toBe(2.35);
  expect(back.cpus).toBe(16);
  expect(back.openAgents).toBe(10);
  expect(back.workingAgents).toBe(3);
});

test("thinSamples drops >7d, averages 24h-7d to 10m, 2h-24h to 1m, and keeps last 2h full-res", () => {
  const now = 2_000_000_000_000;
  const expired = makeSample(now - METRICS_KEEP_MS - 60_000, { cpuPct: 99 });
  const coarseBase =
    Math.floor((now - METRICS_MEDIUM_MS - 3_600_000) / 600_000) * 600_000;
  const c1 = makeSample(coarseBase + 10_000, { cpuPct: 20 });
  const c2 = makeSample(coarseBase + 120_000, { cpuPct: 40 });
  const medBase =
    Math.floor((now - METRICS_FINE_MS - 600_000) / 60_000) * 60_000;
  const m1 = makeSample(medBase + 10_000, { cpuPct: 50 });
  const m2 = makeSample(medBase + 30_000, { cpuPct: 70 });
  const f1 = makeSample(now - 30_000, { cpuPct: 80 });
  const f2 = makeSample(now - 20_000, { cpuPct: 90 });

  const thinned = thinSamples([expired, c1, c2, m1, m2, f1, f2], now);
  expect(thinned).toHaveLength(4);
  expect(thinned[0]?.cpuPct).toBe(30);
  expect(thinned[1]?.cpuPct).toBe(60);
  expect(thinned[2]?.cpuPct).toBe(80);
  expect(thinned[3]?.cpuPct).toBe(90);
});

test("bucketSamples aligns samples onto step boundaries and averages within buckets", () => {
  const samples = [
    makeSample(60_000, { cpuPct: 10, load1: 1 }),
    makeSample(70_000, { cpuPct: 30, load1: 3 }),
    makeSample(120_000, { cpuPct: 80, load1: 8 }),
  ];
  const out = bucketSamples(samples, 0, 180_000, 60_000);
  expect(out).toHaveLength(2);
  expect(out[0]?.at).toBe(60_000);
  expect(out[0]?.cpuPct).toBe(20);
  expect(out[0]?.load1).toBe(2);
  expect(out[1]?.at).toBe(120_000);
  expect(out[1]?.cpuPct).toBe(80);
});

test("MachineMetricsHistory persists, loads, and answers range queries", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ama-metrics-test-"));
  try {
    const file = join(dir, "machine-metrics.json");
    const now = 1_800_000_000_000;
    let saves = 0;
    const history = new MachineMetricsHistory(
      { v: 1, machines: {} },
      () => {
        saves++;
      },
      { saveIntervalMs: 60_000, now: () => now },
    );

    history.add("local", makeSample(now - 20_000, { cpuPct: 25 }));
    history.add("local", makeSample(now - 10_000, { cpuPct: 55 }));
    history.add("agent-1", makeSample(now - 10_000, { cpuPct: 85 }));
    expect(saves).toBe(0);
    history.flush();
    expect(saves).toBe(1);

    const q = history.points("local", "15m", now);
    expect(q.points).toHaveLength(2);
    expect(q.points[1]?.cpuPct).toBe(55);

    await writeFile(file, JSON.stringify(history.saved()));
    const loaded = await loadMachineMetrics(file);
    const reloaded = new MachineMetricsHistory(loaded, undefined, {
      now: () => now,
    });
    expect(reloaded.latest("agent-1")?.cpuPct).toBe(85);
    expect(reloaded.latest("local")?.cpuPct).toBe(55);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
