import { expect, test } from "bun:test";
import {
  cpuPercentDelta,
  cpuTicksFromOs,
  createSystemMetricsSampler,
  parseMacNetstat,
  parseMacSwapUsage,
  parseMacVmStat,
  parseMetricSample,
  parseProcDiskstats,
  parseProcMeminfo,
  parseProcNetDev,
  parseProcStat,
  ratePerSecond,
} from "./sys-metrics.ts";

test("parseProcStat and cpuPercentDelta compute accurate busy CPU percentage", () => {
  const t1 = parseProcStat(
    "cpu  1000 100 200 8500 200 0 0 0 0 0\ncpu0 500 50 100 4250 100 0 0 0 0 0\n",
  );
  const t2 = parseProcStat(
    "cpu  1350 100 350 8900 300 0 0 0 0 0\ncpu0 675 50 175 4450 150 0 0 0 0 0\n",
  );
  expect(t1).toEqual({ busy: 1300, total: 10000 });
  expect(t2).toEqual({ busy: 1800, total: 11000 });
  if (!t1 || !t2) throw new Error("expected ticks");
  // +500 busy out of +1000 total = 50%
  expect(cpuPercentDelta(t1, t2)).toBe(50);
  expect(cpuPercentDelta(t2, t2)).toBeNull();
});

test("cpuTicksFromOs aggregates across cores", () => {
  const a = cpuTicksFromOs([
    { times: { user: 100, nice: 0, sys: 50, idle: 850, irq: 0 } },
    { times: { user: 200, nice: 0, sys: 50, idle: 750, irq: 0 } },
  ]);
  const b = cpuTicksFromOs([
    { times: { user: 200, nice: 0, sys: 100, idle: 1000, irq: 0 } },
    { times: { user: 300, nice: 0, sys: 100, idle: 900, irq: 0 } },
  ]);
  expect(a).toEqual({ busy: 400, total: 2000 });
  expect(b).toEqual({ busy: 700, total: 2600 });
  if (!a || !b) throw new Error("expected ticks");
  // +300 busy / +600 total = 50%
  expect(cpuPercentDelta(a, b)).toBe(50);
});

test("parseProcMeminfo uses MemAvailable and SwapFree accurately", () => {
  const mem = parseProcMeminfo(`
MemTotal:       98695592 kB
MemFree:         2295728 kB
MemAvailable:   69095080 kB
Buffers:         7752876 kB
Cached:         37980980 kB
SwapTotal:      108580024 kB
SwapFree:       86820840 kB
`);
  expect(mem.memTotalBytes).toBe(98695592 * 1024);
  expect(mem.memUsedBytes).toBe((98695592 - 69095080) * 1024);
  expect(mem.swapTotalBytes).toBe(108580024 * 1024);
  expect(mem.swapUsedBytes).toBe((108580024 - 86820840) * 1024);
});

test("parseProcNetDev excludes loopback, docker, bridge, veth, and tailscale", () => {
  const counters =
    parseProcNetDev(`Inter-|   Receive                                                |  Transmit
 face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed
    lo: 81771545985 4597300 0 0 0 0 0 0 81771545985 4597300 0 0 0 0 0 0
enp5s0: 42000 100 0 0 0 0 0 0 16000 50 0 0 0 0 0 0
  eth0: 8000 10 0 0 0 0 0 0 4000 5 0 0 0 0 0 0
tailscale0: 999999 10 0 0 0 0 0 0 999999 10 0 0 0 0 0 0
docker0: 84 3 0 0 0 0 0 0 1654285 7452 0 4 0 0 0 0
br-78babb8b712d: 100 1 0 0 0 0 0 0 100 1 0 0 0 0 0 0
vethd7534c3: 126 3 0 0 0 0 0 0 2523422 11241 0 0 0 0 0 0
`);
  expect(counters).toEqual({ rx: 50000, tx: 20000 });
});

test("parseProcDiskstats counts whole physical disks without double-counting partitions or loops", () => {
  const io = parseProcDiskstats(`
 259       0 nvme1n1 10 0 100 0 20 0 200 0 0 0 0 0 0 0 0 0 0
 259       1 nvme1n1p1 5 0 50 0 10 0 100 0 0 0 0 0 0 0 0 0 0
 259       2 nvme1n1p2 5 0 50 0 10 0 100 0 0 0 0 0 0 0 0 0 0
   8       0 sda 2 0 40 0 4 0 60 0 0 0 0 0 0 0 0 0 0
   8       1 sda1 2 0 40 0 4 0 60 0 0 0 0 0 0 0 0 0 0
   7       0 loop0 99 0 9999 0 99 0 9999 0 0 0 0 0 0 0 0 0 0
`);
  expect(io).toEqual({
    readBytes: 140 * 512,
    writeBytes: 260 * 512,
  });
});

test("macOS vm_stat, swapusage, and netstat parsers work on real Darwin formats", () => {
  const total = 32 * 1024 ** 3;
  const used = parseMacVmStat(
    `Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                               10000.
Pages active:                             400000.
Pages inactive:                           200000.
Pages wired down:                         150000.
Pages occupied by compressor:              50000.
`,
    total,
  );
  expect(used).toBe((400000 + 150000 + 50000) * 16384);

  expect(
    parseMacSwapUsage("total = 2048.00M  used = 512.00M  free = 1536.00M"),
  ).toEqual({
    swapTotalBytes: 2048 * 1024 ** 2,
    swapUsedBytes: 512 * 1024 ** 2,
  });

  const net =
    parseMacNetstat(`Name       Mtu   Network       Address            Ipkts Ierrs     Ibytes    Opkts Oerrs     Obytes  Coll
lo0        16384 <Link#1>                        100000     0 999999999 100000     0 999999999     0
en0        1500  <Link#14>     aa:bb:cc:dd:ee:ff  50000     0   12000000  30000     0    4000000     0
en0        1500  192.168.1     192.168.1.20       50000     0   12000000  30000     0    4000000     0
utun4      1280  <Link#20>                         1000     0    5000000   1000     0    5000000     0
`);
  expect(net).toEqual({ rx: 12000000, tx: 4000000 });
});

test("createSystemMetricsSampler computes deltas cleanly across readings", async () => {
  const readings = [
    {
      at: 10_000,
      cpu: { busy: 1000, total: 10_000 },
      cpus: 16,
      load1: 2.5,
      mem: {
        memUsedBytes: 8 * 1024 ** 3,
        memTotalBytes: 32 * 1024 ** 3,
        swapUsedBytes: 0,
        swapTotalBytes: 4 * 1024 ** 3,
      },
      net: { rx: 1000, tx: 500 },
      diskIo: { readBytes: 4096, writeBytes: 8192 },
      diskFreeBytes: 100 * 1024 ** 3,
      diskTotalBytes: 500 * 1024 ** 3,
    },
    {
      at: 20_000,
      cpu: { busy: 1500, total: 12_000 },
      cpus: 16,
      load1: 3.25,
      mem: {
        memUsedBytes: 12 * 1024 ** 3,
        memTotalBytes: 32 * 1024 ** 3,
        swapUsedBytes: 512 * 1024 ** 2,
        swapTotalBytes: 4 * 1024 ** 3,
      },
      net: { rx: 11_000, tx: 5_500 },
      diskIo: { readBytes: 24_096, writeBytes: 48_192 },
      diskFreeBytes: 99 * 1024 ** 3,
      diskTotalBytes: 500 * 1024 ** 3,
    },
  ];
  let idx = 0;
  const sampler = createSystemMetricsSampler("/tmp", undefined, async () => {
    const r = readings[idx++];
    if (!r) throw new Error("unexpected read");
    return r;
  });
  await sampler.prime();
  const sample = await sampler.sample();
  expect(sample.at).toBe(20_000);
  expect(sample.cpuPct).toBe(25);
  expect(sample.cpus).toBe(16);
  expect(sample.load1).toBe(3.25);
  expect(sample.netRxBytesPerSec).toBe(1000);
  expect(sample.netTxBytesPerSec).toBe(500);
  expect(sample.diskReadBytesPerSec).toBe(2000);
  expect(sample.diskWriteBytesPerSec).toBe(4000);
  expect(parseMetricSample(sample)).toEqual(sample);
  expect(ratePerSecond(500, 100, 1000)).toBeNull();
});
