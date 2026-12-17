// On-demand progress timeline backfill: scans an agent's transcript history
// and asks the summary model for high-signal historical milestones with block
// citations. Imports nothing from src/server/ or src/page/.

import {
  PROGRESS_KINDS,
  type ProgressEntry,
  type ProgressKind,
} from "../view/meta.ts";
import { askModel, type ModelRun } from "./summary.ts";

export interface BackfillMessage {
  block: string;
  at: number;
  role: "user" | "assistant";
  text: string;
}

const MAX_EXCERPT_CHARS = 36_000;
const MAX_MESSAGE_CHARS = 420;
const MAX_MILESTONES = 15;

const BACKFILL_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["milestones"],
  properties: {
    milestones: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["text", "kind", "source"],
        properties: {
          text: { type: "string" },
          kind: { type: "string", enum: PROGRESS_KINDS },
          source: { type: "integer" },
        },
      },
    },
  },
};

function clip(text: string, limit: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  if (flat.length <= limit) return flat;
  return `${flat.slice(0, limit - 1)}…`;
}

function stamp(ms: number): string {
  return new Date(ms).toISOString().slice(0, 16).replace("T", " ");
}

/**
 * Samples messages evenly across the conversation span if the transcript is
 * very long, keeping both the opening and the latest turns within budget.
 */
export function selectBackfillMessages(
  messages: readonly BackfillMessage[],
  budget = MAX_EXCERPT_CHARS,
): BackfillMessage[] {
  const nonEmpty = messages.filter((m) => m.text.trim().length > 0);
  if (nonEmpty.length === 0) return [];
  const formatted = nonEmpty.map((m) => ({
    msg: m,
    line: `[000] ${stamp(m.at)} ${m.role}: ${clip(m.text, MAX_MESSAGE_CHARS)}`,
  }));
  const total = formatted.reduce((sum, f) => sum + f.line.length + 1, 0);
  if (total <= budget) return nonEmpty;

  // Keep as many evenly spaced messages as fit, always retaining the first and last.
  const avg = Math.max(80, Math.ceil(total / formatted.length));
  const keep = Math.max(2, Math.floor(budget / avg));
  const picked: BackfillMessage[] = [];
  let used = 0;
  for (let i = 0; i < keep; i++) {
    const idx = Math.round((i * (formatted.length - 1)) / (keep - 1));
    const item = formatted[idx];
    if (!item || picked.includes(item.msg)) continue;
    if (used + item.line.length + 1 > budget && picked.length >= 2) break;
    picked.push(item.msg);
    used += item.line.length + 1;
  }
  return picked;
}

export function backfillPrompt(
  messages: readonly BackfillMessage[],
  existingHeadlines: readonly string[] = [],
): string {
  const lines = messages.map(
    (m, i) =>
      `[${i + 1}] ${stamp(m.at)} ${m.role}: ${clip(m.text, MAX_MESSAGE_CHARS)}`,
  );
  const existing = existingHeadlines.length
    ? `\nAlready recorded milestones (do not repeat these):\n${existingHeadlines.map((h) => `- ${h}`).join("\n")}\n`
    : "";
  return `You extract a chronological progress timeline from one coding agent's transcript for Robert's dashboard. Answer from the numbered transcript turns below only. Do not run commands.

Return up to ${MAX_MILESTONES} high-signal milestones across the full span of the conversation, ordered chronologically (oldest first).

High bar — include ONLY genuinely important turning points:
- shipped: code merged, PR opened/merged, feature/fix deployed, check passed after a fix.
- finding: root cause identified, benchmark/experiment result, key audit discovery.
- decision: design, scope, or architecture decision settled with Robert or adopted.
- setback: regression discovered, test/deploy failure, blocker, or rollback.

Skip routine progress updates, intermediate tool runs, "investigating…", and minor edits.

Rules for each milestone:
- text: 5 to 10 words, at most 72 characters. Plain language stating what happened in past or present tense. No raw commit hashes, no unexplained internal code names or ticket numbers.
- kind: one of shipped, finding, decision, setback.
- source: the integer [N] of the turn below where that milestone occurred (prefer the assistant turn that reported it, or the user turn for a settled decision).
${existing}
Transcript turns:
${lines.join("\n")}`;
}

export function checkBackfillMilestones(
  output: unknown,
  messages: readonly BackfillMessage[],
): ProgressEntry[] {
  const raw = (output as { milestones?: unknown } | null)?.milestones;
  if (!Array.isArray(raw)) {
    throw new Error(
      `The model's answer does not match the schema: ${JSON.stringify(output)}`,
    );
  }
  const seenBlocks = new Set<string>();
  const entries: ProgressEntry[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const { text, kind, source } = item as {
      text?: unknown;
      kind?: unknown;
      source?: unknown;
    };
    if (typeof text !== "string" || !text.trim()) continue;
    if (
      typeof kind !== "string" ||
      !(PROGRESS_KINDS as readonly string[]).includes(kind)
    )
      continue;
    if (
      typeof source !== "number" ||
      !Number.isInteger(source) ||
      source < 1 ||
      source > messages.length
    )
      continue;
    const msg = messages[source - 1];
    if (!msg || seenBlocks.has(msg.block)) continue;
    seenBlocks.add(msg.block);
    entries.push({
      at: msg.at,
      text: text.trim().slice(0, 120),
      block: msg.block,
      kind: kind as ProgressKind,
    });
    if (entries.length >= MAX_MILESTONES) break;
  }
  return entries.sort((a, b) => b.at - a.at || b.block.localeCompare(a.block));
}

export async function extractProgressMilestones(
  messages: readonly BackfillMessage[],
  existingHeadlines: readonly string[],
  run: ModelRun,
  signal?: AbortSignal,
): Promise<ProgressEntry[]> {
  const sampled = selectBackfillMessages(messages);
  if (sampled.length === 0) return [];
  const { answer } = await askModel(
    backfillPrompt(sampled, existingHeadlines),
    BACKFILL_SCHEMA,
    run,
    signal,
  );
  return checkBackfillMilestones(answer, sampled);
}
