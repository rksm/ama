// Measure prompt-cache hits in local Codex rollouts. Read-only.
// Usage: just codex-cache-life [--dir ~/.codex/sessions]

import { createReadStream } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import { type Call, codexLife, miss } from "../src/conversation/cache.ts";
import { parseLines } from "../src/conversation/read.ts";

const { values } = parseArgs({
  args: Bun.argv.slice(2),
  options: {
    dir: { type: "string", default: join(homedir(), ".codex", "sessions") },
  },
});

const buckets = [
  [5, "1–5m"],
  [15, "5–15m"],
  [30, "15–30m"],
  [60, "30–60m"],
  [90, "60–90m"],
  [120, "90–120m"],
  [180, "2–3h"],
  [240, "3–4h"],
  [Infinity, "4h+"],
] as const;

type Pause = { minutes: number; hit: boolean };
const byModel = new Map<string, Pause[]>();

async function scan(file: string): Promise<void> {
  const seen = new Set<string>();
  let turnModel = "";
  let prev: (Call & { model: string }) | undefined;
  // A rollout with screenshots can be too large for a single string.
  const lines = createInterface({
    input: createReadStream(file),
    crlfDelay: Infinity,
  });
  for await (const line of lines) {
    if (
      !/"type"\s*:\s*"(turn_context|token_usage_record|token_count)"/.test(line)
    )
      continue;
    for (const item of parseLines(line, "codex")) {
      if (item.kind === "model") turnModel = item.model;
      if (item.kind !== "usage" || !item.spent) continue;
      const model = item.model ?? turnModel;
      const time = Date.parse(item.time ?? "");
      if (!model || !Number.isFinite(time)) continue;
      // A token_usage_record and repeated token_counts share the thread total.
      const { id, input, cacheRead, cacheWrite } = item.spent;
      if (id) {
        if (seen.has(id)) continue;
        seen.add(id);
      }
      const prompt = input + cacheRead + cacheWrite;
      const call = { model, time, prompt, read: cacheRead, life: null };
      // A compaction is neither a hit nor a miss.
      if (
        prev &&
        prev.model === model &&
        prev.prompt >= 4000 &&
        prompt >= 0.8 * prev.prompt
      ) {
        const minutes = (time - prev.time) / 60_000;
        if (minutes >= 1) {
          const pauses = byModel.get(model) ?? [];
          pauses.push({ minutes, hit: miss(prev, call) === null });
          byModel.set(model, pauses);
        }
      }
      prev = call;
    }
  }
}

let files = 0;
const rollouts = new Bun.Glob("**/rollout-*.jsonl");
for (const file of rollouts.scanSync({ cwd: values.dir, absolute: true })) {
  await scan(file);
  files++;
}

console.log(`Scanned ${files} rollouts under ${values.dir}\n`);
for (const [model, pauses] of [...byModel].sort(
  (a, b) => b[1].length - a[1].length,
)) {
  const life = codexLife(model);
  const current = life === null ? "unknown" : `${life}s (${life / 60}m)`;
  console.log(
    `=== ${model} (n=${pauses.length}, CODEX_CACHE_LIFE=${current}) ===`,
  );
  let lo = 1;
  for (const [hi, label] of buckets) {
    const group = pauses.filter((p) => p.minutes >= lo && p.minutes < hi);
    const hits = group.filter((p) => p.hit).length;
    const rate = group.length
      ? `${Math.round((100 * hits) / group.length)}%`
      : "–";
    console.log(
      `  ${label.padEnd(8)} ${String(hits).padStart(4)}/${String(group.length).padStart(4)} (${rate.padStart(4)})`,
    );
    lo = hi;
  }
  console.log();
}
