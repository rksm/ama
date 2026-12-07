// Measures empirical Antigravity prompt-cache ceilings from local
// transcript_full.jsonl files and compares them with ANTIGRAVITY_CACHE_LIFE in
// src/conversation/cache.ts. Read-only: never modifies transcripts or code.
//
// Usage:
//   just agy-cache-life [--dir ~/.gemini]

import { type Dirent, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { ANTIGRAVITY_CACHE_LIFE } from "../src/conversation/cache.ts";

const { values } = parseArgs({
  args: Bun.argv.slice(2),
  options: {
    dir: { type: "string", default: join(homedir(), ".gemini") },
  },
});

const rootDir = values.dir;

type Pause = {
  gapMin: number;
  hit: boolean;
  family: string;
};

const BUCKETS: ReadonlyArray<readonly [number, number, string]> = [
  [1, 5, "1–5m"],
  [5, 10, "5–10m"],
  [10, 15, "10–15m"],
  [15, 30, "15–30m"],
  [30, 45, "30–45m"],
  [45, 60, "45–60m"],
  [60, 90, "60–90m"],
  [90, Number.POSITIVE_INFINITY, "90m+"],
];

const CANDIDATE_MINUTES = [5, 10, 15, 30, 45, 60, 90, 120] as const;

function collectTranscripts(dir: string, out: string[], depth = 0): void {
  if (depth > 6) return;
  let entries: Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name.startsWith("side-")) {
        continue;
      }
      collectTranscripts(path, out, depth + 1);
    } else if (entry.name === "transcript_full.jsonl") {
      out.push(path);
    }
  }
}

function modelFamily(model: string): string {
  return model.replace(/-(?:low|medium|high|xhigh|max)$/, "");
}

function suggestLifeMinutes(pauses: Pause[]): number | null {
  let best: number | null = null;
  for (const limit of CANDIDATE_MINUTES) {
    const inside = pauses.filter(
      (p) => p.gapMin >= Math.max(1, limit * 0.5) && p.gapMin < limit,
    );
    const outside = pauses.filter((p) => p.gapMin >= limit);
    if (inside.length < 5 || outside.length < 3) continue;
    const insideRate = inside.filter((p) => p.hit).length / inside.length;
    const outsideRate = outside.filter((p) => p.hit).length / outside.length;
    if (insideRate >= 0.6 && outsideRate <= 0.15) {
      best = limit;
    }
  }
  return best;
}

const files: string[] = [];
collectTranscripts(rootDir, files);

const byFamily = new Map<string, Pause[]>();
for (const file of files) {
  let lines: string[];
  try {
    lines = readFileSync(file, "utf8").trim().split("\n");
  } catch {
    continue;
  }
  let prev: {
    time: number;
    prompt: number;
    model: string;
    stepIndex: number;
  } | null = null;
  for (const line of lines) {
    if (!line.includes('"PLANNER_RESPONSE"')) continue;
    let step: Record<string, unknown>;
    try {
      step = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (
      step.type !== "PLANNER_RESPONSE" ||
      typeof step.input_tokens !== "number" ||
      typeof step.created_at !== "string" ||
      typeof step.model !== "string"
    ) {
      continue;
    }
    const time = Date.parse(step.created_at);
    if (!Number.isFinite(time)) continue;
    const read =
      typeof step.cache_read_tokens === "number" ? step.cache_read_tokens : 0;
    const prompt = step.input_tokens + read;
    const stepIndex =
      typeof step.step_index === "number" ? step.step_index : -1;
    // Skip rewinds, compactions (>20% shrink), model switches, and tiny prompts.
    if (
      prev &&
      stepIndex > prev.stepIndex &&
      step.model === prev.model &&
      prompt >= 0.8 * prev.prompt &&
      prev.prompt >= 5000
    ) {
      const gapMin = (time - prev.time) / 60_000;
      if (gapMin >= 1) {
        const possible = Math.min(prev.prompt, prompt);
        const family = modelFamily(step.model);
        const list = byFamily.get(family) ?? [];
        list.push({
          gapMin,
          hit: possible > 0 && read / possible >= 0.8,
          family,
        });
        byFamily.set(family, list);
      }
    }
    prev = { time, prompt, model: step.model, stepIndex };
  }
}

console.log(
  `Scanned ${files.length} transcript_full.jsonl files under ${rootDir}\n`,
);

const suggested: Record<string, { life: number; note: string }> = {};
const today = new Date().toISOString().slice(0, 10);

for (const [family, pauses] of [...byFamily.entries()].sort(
  (a, b) => b[1].length - a[1].length,
)) {
  const current = ANTIGRAVITY_CACHE_LIFE[family] ?? null;
  const maxHit = pauses
    .filter((p) => p.hit)
    .reduce((m, p) => Math.max(m, p.gapMin), 0);
  const pickMin = suggestLifeMinutes(pauses);
  console.log(
    `=== ${family} (n=${pauses.length}, max hit=${maxHit.toFixed(1)}m, current=${current === null ? "null" : `${current}s (${current / 60}m)`}, suggested=${pickMin === null ? "null" : `${pickMin * 60}s (${pickMin}m)`}) ===`,
  );
  for (const [lo, hi, label] of BUCKETS) {
    const sub = pauses.filter((p) => p.gapMin >= lo && p.gapMin < hi);
    const hits = sub.filter((p) => p.hit).length;
    const pct = sub.length ? `${Math.round((hits / sub.length) * 100)}%` : "–";
    console.log(
      `  ${label.padEnd(7)} ${String(hits).padStart(4)}/${String(sub.length).padStart(4)} (${pct.padStart(4)})`,
    );
  }
  console.log();
  if (pickMin !== null) {
    const inside = pauses.filter(
      (p) => p.gapMin >= Math.max(1, pickMin * 0.25) && p.gapMin < pickMin,
    );
    const outside = pauses.filter((p) => p.gapMin >= pickMin);
    const inRate = Math.round(
      (inside.filter((p) => p.hit).length / Math.max(1, inside.length)) * 100,
    );
    const outHits = outside.filter((p) => p.hit).length;
    suggested[family] = {
      life: pickMin * 60,
      note: `${today} (n=${pauses.length} pauses): ${inRate}% hit in ${Math.round(pickMin * 0.25)}–${pickMin}m (up to ${maxHit.toFixed(1)}m), ${outHits}/${outside.length} past ${pickMin}m.`,
    };
  }
}

console.log(
  "Suggested ANTIGRAVITY_CACHE_LIFE for src/conversation/cache.ts:\n",
);
console.log(
  "export const ANTIGRAVITY_CACHE_LIFE: Readonly<Record<string, number>> = {",
);
for (const [family, info] of Object.entries(suggested)) {
  console.log(`  // ${info.note}`);
  console.log(`  ${JSON.stringify(family)}: ${info.life},`);
}
console.log("};");
