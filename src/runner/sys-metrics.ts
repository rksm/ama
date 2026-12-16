// Lightweight cross-platform OS system metrics sampler (Linux /proc and macOS
// os/vm_stat/netstat). Used by `ama agent feed` to stream periodic samples over
// the existing machine connection and by `probeMachineStatus` for point-in-time
// snapshots.

import { readFile, statfs } from "node:fs/promises";
import { freemem, loadavg, cpus as osCpus, totalmem } from "node:os";
import { dirname } from "node:path";
import type { MachineMetricSample } from "../shared/status.ts";
import type { Env } from "./paths.ts";

/** Default sampling cadence inside `ama agent feed` (10 s). */
export const DEFAULT_METRICS_INTERVAL_MS = 10_000;
/** Initial short delta delay after feed start so the first sample has real CPU/net/disk rates. */
export const INITIAL_METRICS_DELAY_MS = 1_000;

/** Whole physical block device names in Linux /proc/diskstats (excludes partitions, loop, dm, zram). */
const WHOLE_DISK_NAME =
  /^(?:nvme\d+n\d+|sd[a-z]+|vd[a-z]+|xvd[a-z]+|hd[a-z]+|mmcblk\d+)$/;

/** Virtual/tunnel/bridge/loopback network interfaces excluded to avoid double counting. */
const VIRTUAL_NET_IFACE =
  /^(?:lo\d*|docker\d*|br-|veth|virbr|tailscale|utun|tun|tap|wg|cni|flannel|podman|kube|dummy|sit|gre|ip6tnl|awdl|llw|bridge|gif|stf|anpi|ap\d|feth|vhc|XHC)/;

const SECTOR_BYTES = 512;

export interface CpuTicks {
  busy: number;
  total: number;
}

export interface ByteCounters {
  rx: number;
  tx: number;
}

export interface DiskIoCounters {
  readBytes: number;
  writeBytes: number;
}

export interface MemorySnapshot {
  memUsedBytes: number | null;
  memTotalBytes: number | null;
  swapUsedBytes: number | null;
  swapTotalBytes: number | null;
}

/** Parses aggregate CPU ticks from Linux `/proc/stat`. */
export function parseProcStat(text: string): CpuTicks | null {
  for (const line of text.split("\n")) {
    if (!line.startsWith("cpu ")) continue;
    const parts = line.trim().split(/\s+/).slice(1).map(Number);
    if (
      parts.length < 4 ||
      parts.slice(0, 4).some((n) => !Number.isFinite(n))
    ) {
      return null;
    }
    const user = parts[0] ?? 0;
    const nice = parts[1] ?? 0;
    const system = parts[2] ?? 0;
    const idle = parts[3] ?? 0;
    const iowait = Number.isFinite(parts[4]) ? (parts[4] as number) : 0;
    const irq = Number.isFinite(parts[5]) ? (parts[5] as number) : 0;
    const softirq = Number.isFinite(parts[6]) ? (parts[6] as number) : 0;
    const steal = Number.isFinite(parts[7]) ? (parts[7] as number) : 0;
    const idleAll = idle + iowait;
    const busy = user + nice + system + irq + softirq + steal;
    return { busy, total: busy + idleAll };
  }
  return null;
}

/** Computes aggregate CPU ticks from Node/Bun `os.cpus()` (works on macOS and Linux). */
export function cpuTicksFromOs(
  list: readonly {
    times: {
      user: number;
      nice: number;
      sys: number;
      idle: number;
      irq: number;
    };
  }[],
): CpuTicks | null {
  if (list.length === 0) return null;
  let busy = 0;
  let idle = 0;
  for (const cpu of list) {
    busy += cpu.times.user + cpu.times.nice + cpu.times.sys + cpu.times.irq;
    idle += cpu.times.idle;
  }
  const total = busy + idle;
  return Number.isFinite(total) && total > 0 ? { busy, total } : null;
}

/** Computes CPU utilization percentage (0..100, 0.1% precision) from two tick snapshots. */
export function cpuPercentDelta(prev: CpuTicks, next: CpuTicks): number | null {
  const dTotal = next.total - prev.total;
  const dBusy = next.busy - prev.busy;
  if (!Number.isFinite(dTotal) || dTotal <= 0 || !Number.isFinite(dBusy)) {
    return null;
  }
  const pct = (Math.max(0, dBusy) / dTotal) * 100;
  return Math.min(100, Math.max(0, Math.round(pct * 10) / 10));
}

/** Parses RAM and swap usage from Linux `/proc/meminfo`. */
export function parseProcMeminfo(text: string): MemorySnapshot {
  const kb = new Map<string, number>();
  for (const line of text.split("\n")) {
    const m = /^([A-Za-z0-9_()]+):\s+(\d+)/.exec(line);
    if (!m?.[1] || !m[2]) continue;
    const val = Number(m[2]);
    if (Number.isFinite(val)) kb.set(m[1], val * 1024);
  }
  const memTotalBytes = kb.get("MemTotal") ?? null;
  const memAvail = kb.get("MemAvailable");
  const memFree = kb.get("MemFree");
  const buffers = kb.get("Buffers") ?? 0;
  const cached = kb.get("Cached") ?? 0;
  let memUsedBytes: number | null = null;
  if (memTotalBytes !== null) {
    if (memAvail !== undefined) {
      memUsedBytes = Math.max(0, memTotalBytes - memAvail);
    } else if (memFree !== undefined) {
      memUsedBytes = Math.max(0, memTotalBytes - memFree - buffers - cached);
    }
  }
  const swapTotalBytes = kb.get("SwapTotal") ?? null;
  const swapFree = kb.get("SwapFree");
  const swapUsedBytes =
    swapTotalBytes !== null && swapFree !== undefined
      ? Math.max(0, swapTotalBytes - swapFree)
      : null;
  return { memUsedBytes, memTotalBytes, swapUsedBytes, swapTotalBytes };
}

/** Parses physical non-virtual network RX/TX byte counters from Linux `/proc/net/dev`. */
export function parseProcNetDev(text: string): ByteCounters | null {
  let rx = 0;
  let tx = 0;
  let matched = 0;
  for (const line of text.split("\n")) {
    const colon = line.indexOf(":");
    if (colon < 0) continue;
    const iface = line.slice(0, colon).trim();
    if (!iface || VIRTUAL_NET_IFACE.test(iface)) continue;
    const cols = line
      .slice(colon + 1)
      .trim()
      .split(/\s+/);
    if (cols.length < 9) continue;
    const ifaceRx = Number(cols[0]);
    const ifaceTx = Number(cols[8]);
    if (!Number.isFinite(ifaceRx) || !Number.isFinite(ifaceTx)) continue;
    rx += ifaceRx;
    tx += ifaceTx;
    matched++;
  }
  return matched > 0 ? { rx, tx } : null;
}

/** Parses whole-disk read/write byte counters from Linux `/proc/diskstats`. */
export function parseProcDiskstats(text: string): DiskIoCounters | null {
  let readSectors = 0;
  let writeSectors = 0;
  let matched = 0;
  for (const line of text.split("\n")) {
    const cols = line.trim().split(/\s+/);
    if (cols.length < 10) continue;
    const name = cols[2] ?? "";
    if (!WHOLE_DISK_NAME.test(name)) continue;
    const rd = Number(cols[5]);
    const wr = Number(cols[9]);
    if (!Number.isFinite(rd) || !Number.isFinite(wr)) continue;
    readSectors += rd;
    writeSectors += wr;
    matched++;
  }
  return matched > 0
    ? {
        readBytes: readSectors * SECTOR_BYTES,
        writeBytes: writeSectors * SECTOR_BYTES,
      }
    : null;
}

/** Parses macOS `vm_stat` output into used RAM bytes (active + wired + compressed). */
export function parseMacVmStat(
  text: string,
  totalBytes: number,
): number | null {
  const pageMatch = /page size of (\d+) bytes/i.exec(text);
  const pageSize = pageMatch?.[1] ? Number(pageMatch[1]) : 4096;
  if (!Number.isFinite(pageSize) || pageSize <= 0) return null;
  const pages = (label: string): number => {
    const re = new RegExp(`^${label}:\\s+(\\d+)\\.?$`, "im");
    const m = re.exec(text);
    const n = m?.[1] ? Number(m[1]) : 0;
    return Number.isFinite(n) ? n : 0;
  };
  const active = pages("Pages active");
  const wired = pages("Pages wired down");
  const compressed = pages("Pages occupied by compressor");
  if (active === 0 && wired === 0 && compressed === 0) return null;
  return Math.min(
    totalBytes,
    Math.max(0, (active + wired + compressed) * pageSize),
  );
}

/** Parses macOS `sysctl -n vm.swapusage` output into total and used swap bytes. */
export function parseMacSwapUsage(text: string): {
  swapTotalBytes: number | null;
  swapUsedBytes: number | null;
} {
  const parseSize = (key: string): number | null => {
    const re = new RegExp(`${key}\\s*=\\s*([\\d.]+)([KMGTP])?`, "i");
    const m = re.exec(text);
    if (!m?.[1]) return null;
    const n = Number(m[1]);
    if (!Number.isFinite(n)) return null;
    const unit = (m[2] ?? "B").toUpperCase();
    const mult =
      unit === "K"
        ? 1024
        : unit === "M"
          ? 1024 ** 2
          : unit === "G"
            ? 1024 ** 3
            : unit === "T"
              ? 1024 ** 4
              : 1;
    return Math.round(n * mult);
  };
  return {
    swapTotalBytes: parseSize("total"),
    swapUsedBytes: parseSize("used"),
  };
}

/** Parses macOS `netstat -ibn` output into physical interface RX/TX byte counters. */
export function parseMacNetstat(text: string): ByteCounters | null {
  const lines = text.split("\n").filter((l) => l.trim().length > 0);
  if (lines.length < 2) return null;
  const header = (lines[0] as string).trim().split(/\s+/);
  const ibIdx = header.indexOf("Ibytes");
  const obIdx = header.indexOf("Obytes");
  if (ibIdx < 0 || obIdx < 0) return null;

  const seen = new Set<string>();
  let rx = 0;
  let tx = 0;
  for (let i = 1; i < lines.length; i++) {
    const cols = (lines[i] as string).trim().split(/\s+/);
    const iface = cols[0] ?? "";
    if (!iface || seen.has(iface) || VIRTUAL_NET_IFACE.test(iface)) continue;
    const network = cols[2] ?? "";
    if (!network.startsWith("<Link#")) continue;
    // When Address is absent on a Link row, columns shift left by 1 relative to header.
    const shift = cols.length === header.length - 1 ? -1 : 0;
    const ib = Number(cols[ibIdx + shift]);
    const ob = Number(cols[obIdx + shift]);
    if (!Number.isFinite(ib) || !Number.isFinite(ob)) continue;
    seen.add(iface);
    rx += ib;
    tx += ob;
  }
  return seen.size > 0 ? { rx, tx } : null;
}

/** Computes a non-negative per-second rate from two counter readings, or null on wrap/reset. */
export function ratePerSecond(
  prev: number,
  next: number,
  dtMs: number,
): number | null {
  if (!Number.isFinite(dtMs) || dtMs <= 0) return null;
  const delta = next - prev;
  if (!Number.isFinite(delta) || delta < 0) return null;
  return Math.round((delta / (dtMs / 1000)) * 10) / 10;
}

/** Reads disk free & total bytes for `dir` (walking up to an existing parent if needed). */
async function probeDisk(
  dir: string,
): Promise<{ free: number | null; total: number | null }> {
  let current = dir;
  for (let depth = 0; depth < 16; depth++) {
    try {
      const info = await statfs(current);
      const free = info.bavail * info.bsize;
      const total = info.blocks * info.bsize;
      return {
        free: Number.isFinite(free) ? free : null,
        total: Number.isFinite(total) ? total : null,
      };
    } catch (err) {
      if ((err as { code?: string }).code !== "ENOENT") {
        return { free: null, total: null };
      }
      const parent = dirname(current);
      if (parent === current) return { free: null, total: null };
      current = parent;
    }
  }
  return { free: null, total: null };
}

async function runText(cmd: string[], env?: Env): Promise<string | null> {
  const bin = Bun.which(cmd[0] as string, {
    PATH: env?.PATH ?? process.env.PATH ?? "",
  });
  if (!bin) return null;
  try {
    const child = Bun.spawn([bin, ...cmd.slice(1)], {
      env: { ...((env ?? process.env) as Record<string, string>), LC_ALL: "C" },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
      timeout: 2_000,
    });
    const [stdout, code] = await Promise.all([
      new Response(child.stdout).text(),
      child.exited,
    ]);
    return code === 0 ? stdout : null;
  } catch {
    return null;
  }
}

interface RawCounters {
  at: number;
  cpu: CpuTicks | null;
  cpus: number | null;
  load1: number | null;
  mem: MemorySnapshot;
  net: ByteCounters | null;
  diskIo: DiskIoCounters | null;
  diskFreeBytes: number | null;
  diskTotalBytes: number | null;
}

async function readRawCounters(
  diskDir: string,
  env?: Env,
): Promise<RawCounters> {
  const at = Date.now();
  const cpuList = osCpus();
  const cpus = cpuList.length > 0 ? cpuList.length : null;
  const rawLoad = loadavg();
  const load1 =
    rawLoad.length >= 1 && Number.isFinite(rawLoad[0])
      ? Math.round((rawLoad[0] as number) * 100) / 100
      : null;

  if (process.platform === "linux") {
    const [statText, memText, netText, diskText, disk] = await Promise.all([
      readFile("/proc/stat", "utf8").catch(() => null),
      readFile("/proc/meminfo", "utf8").catch(() => null),
      readFile("/proc/net/dev", "utf8").catch(() => null),
      readFile("/proc/diskstats", "utf8").catch(() => null),
      probeDisk(diskDir),
    ]);
    return {
      at,
      cpu: statText ? parseProcStat(statText) : cpuTicksFromOs(cpuList),
      cpus,
      load1,
      mem: memText
        ? parseProcMeminfo(memText)
        : {
            memTotalBytes: totalmem(),
            memUsedBytes: Math.max(0, totalmem() - freemem()),
            swapUsedBytes: null,
            swapTotalBytes: null,
          },
      net: netText ? parseProcNetDev(netText) : null,
      diskIo: diskText ? parseProcDiskstats(diskText) : null,
      diskFreeBytes: disk.free,
      diskTotalBytes: disk.total,
    };
  }

  if (process.platform === "darwin") {
    const totalBytes = totalmem();
    const [vmText, swapText, netText, disk] = await Promise.all([
      runText(["vm_stat"], env),
      runText(["sysctl", "-n", "vm.swapusage"], env),
      runText(["netstat", "-ibn"], env),
      probeDisk(diskDir),
    ]);
    const memUsed =
      (vmText ? parseMacVmStat(vmText, totalBytes) : null) ??
      Math.max(0, totalBytes - freemem());
    const swap = swapText
      ? parseMacSwapUsage(swapText)
      : { swapTotalBytes: null, swapUsedBytes: null };
    return {
      at,
      cpu: cpuTicksFromOs(cpuList),
      cpus,
      load1,
      mem: {
        memUsedBytes: memUsed,
        memTotalBytes: totalBytes,
        swapUsedBytes: swap.swapUsedBytes,
        swapTotalBytes: swap.swapTotalBytes,
      },
      net: netText ? parseMacNetstat(netText) : null,
      diskIo: null,
      diskFreeBytes: disk.free,
      diskTotalBytes: disk.total,
    };
  }

  const totalBytes = totalmem();
  const disk = await probeDisk(diskDir);
  return {
    at,
    cpu: cpuTicksFromOs(cpuList),
    cpus,
    load1,
    mem: {
      memUsedBytes: Math.max(0, totalBytes - freemem()),
      memTotalBytes: totalBytes,
      swapUsedBytes: null,
      swapTotalBytes: null,
    },
    net: null,
    diskIo: null,
    diskFreeBytes: disk.free,
    diskTotalBytes: disk.total,
  };
}

export interface SystemMetricsSampler {
  /** Seeds baseline counters without emitting a rate sample. */
  prime(): Promise<void>;
  /** Takes a sample, computing CPU/network/disk rates against the previous reading. */
  sample(): Promise<MachineMetricSample>;
}

/** Creates a stateful sampler that tracks previous OS counters for rate deltas. */
export function createSystemMetricsSampler(
  diskDir: string,
  env?: Env,
  readCounters: (
    dir: string,
    env?: Env,
  ) => Promise<RawCounters> = readRawCounters,
): SystemMetricsSampler {
  let prev: RawCounters | null = null;
  return {
    async prime(): Promise<void> {
      prev = await readCounters(diskDir, env);
    },
    async sample(): Promise<MachineMetricSample> {
      const next = await readCounters(diskDir, env);
      const dtMs = prev ? next.at - prev.at : 0;
      const cpuPct =
        prev?.cpu && next.cpu ? cpuPercentDelta(prev.cpu, next.cpu) : null;
      const netRxBytesPerSec =
        prev?.net && next.net
          ? ratePerSecond(prev.net.rx, next.net.rx, dtMs)
          : null;
      const netTxBytesPerSec =
        prev?.net && next.net
          ? ratePerSecond(prev.net.tx, next.net.tx, dtMs)
          : null;
      const diskReadBytesPerSec =
        prev?.diskIo && next.diskIo
          ? ratePerSecond(prev.diskIo.readBytes, next.diskIo.readBytes, dtMs)
          : null;
      const diskWriteBytesPerSec =
        prev?.diskIo && next.diskIo
          ? ratePerSecond(prev.diskIo.writeBytes, next.diskIo.writeBytes, dtMs)
          : null;
      prev = next;
      return {
        at: next.at,
        cpuPct,
        cpus: next.cpus,
        load1: next.load1,
        memUsedBytes: next.mem.memUsedBytes,
        memTotalBytes: next.mem.memTotalBytes,
        swapUsedBytes: next.mem.swapUsedBytes,
        swapTotalBytes: next.mem.swapTotalBytes,
        netRxBytesPerSec,
        netTxBytesPerSec,
        diskReadBytesPerSec,
        diskWriteBytesPerSec,
        diskFreeBytes: next.diskFreeBytes,
        diskTotalBytes: next.diskTotalBytes,
      };
    },
  };
}

/** Sampling cadence from `AMA_METRICS_MS`, or `DEFAULT_METRICS_INTERVAL_MS`. 0 disables. */
export function metricsIntervalMs(env: Env): number {
  const raw = env.AMA_METRICS_MS;
  if (raw === undefined || raw === "") return DEFAULT_METRICS_INTERVAL_MS;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return DEFAULT_METRICS_INTERVAL_MS;
  return Math.floor(n);
}

/** Validates an untrusted JSON object as a `MachineMetricSample`. */
export function parseMetricSample(value: unknown): MachineMetricSample | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  const obj = value as Record<string, unknown>;
  if (typeof obj.at !== "number" || !Number.isFinite(obj.at) || obj.at <= 0) {
    return null;
  }
  const num = (v: unknown): number | null | undefined => {
    if (v === undefined || v === null) return null;
    if (typeof v === "number" && Number.isFinite(v)) return v;
    return undefined;
  };
  const cpuPct = num(obj.cpuPct);
  const cpus = num(obj.cpus);
  const load1 = num(obj.load1);
  const memUsedBytes = num(obj.memUsedBytes);
  const memTotalBytes = num(obj.memTotalBytes);
  const swapUsedBytes = num(obj.swapUsedBytes);
  const swapTotalBytes = num(obj.swapTotalBytes);
  const netRxBytesPerSec = num(obj.netRxBytesPerSec);
  const netTxBytesPerSec = num(obj.netTxBytesPerSec);
  const diskReadBytesPerSec = num(obj.diskReadBytesPerSec);
  const diskWriteBytesPerSec = num(obj.diskWriteBytesPerSec);
  const diskFreeBytes = num(obj.diskFreeBytes);
  const diskTotalBytes = num(obj.diskTotalBytes);
  if (
    cpuPct === undefined ||
    cpus === undefined ||
    load1 === undefined ||
    memUsedBytes === undefined ||
    memTotalBytes === undefined ||
    swapUsedBytes === undefined ||
    swapTotalBytes === undefined ||
    netRxBytesPerSec === undefined ||
    netTxBytesPerSec === undefined ||
    diskReadBytesPerSec === undefined ||
    diskWriteBytesPerSec === undefined ||
    diskFreeBytes === undefined ||
    diskTotalBytes === undefined
  ) {
    return null;
  }
  const sample: MachineMetricSample = {
    at: Math.floor(obj.at),
    cpuPct,
    cpus,
    load1,
    memUsedBytes,
    memTotalBytes,
    swapUsedBytes,
    swapTotalBytes,
    netRxBytesPerSec,
    netTxBytesPerSec,
    diskReadBytesPerSec,
    diskWriteBytesPerSec,
    diskFreeBytes,
    diskTotalBytes,
  };
  if (
    typeof obj.openAgents === "number" &&
    Number.isFinite(obj.openAgents) &&
    obj.openAgents >= 0
  ) {
    sample.openAgents = Math.floor(obj.openAgents);
  }
  if (
    typeof obj.workingAgents === "number" &&
    Number.isFinite(obj.workingAgents) &&
    obj.workingAgents >= 0
  ) {
    sample.workingAgents = Math.floor(obj.workingAgents);
  }
  return sample;
}
