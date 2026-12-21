// Measures how an agent took its messages, from its Claude Code transcript:
// how many turns took a message, how many of them did nearly nothing else,
// what those turns read from the prompt cache, how long the queue drained one
// turn after another, how many messages named their sender, and how many
// came while a turn ran (queue.ts's MID_TURN): as notices that the agent
// answered with steer-queue, or as steers. Compare a time span before a
// change of the queue (src/runner/queue.ts) with one after. Read-only.
//
// Usage:
//   just queue-stats TRANSCRIPT.jsonl [--since ISO-TIME] [--until ISO-TIME]
//
// lessismore: reads Claude Code transcripts only, which the leads of the
// swarms that showed the problem ran. Revisit when a Codex lead needs it.

import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";

const { values, positionals } = parseArgs({
  args: Bun.argv.slice(2),
  options: { since: { type: "string" }, until: { type: "string" } },
  allowPositionals: true,
});
const [path] = positionals;
if (!path) throw new Error("give the transcript's path");
const since = values.since ? Date.parse(values.since) : 0;
const until = values.until ? Date.parse(values.until) : Infinity;

/** A turn: from a prompt to the next one. */
type Turn = {
  start: number;
  end: number;
  prompt: string;
  steered: string[];
  tools: number;
  cacheRead: number;
  /** The agent's calls of steer-queue. */
  fetches: number;
};

const SENDER = /^From \[[a-z0-9:.-]+\]\(ama:[a-z0-9:.-]+\), sent \d\d:\d\d/gm;
const NOTICE = /^ama: (a message waits|\d+ messages wait) in your queue/;
const AGE = /^From \[[^\]]+\]\([^)]+\), sent \d\d:\d\d \((\d+) min ago\):/gm;

const turns: Turn[] = [];
let compactions = 0;
const calls = new Set<string>();
for (const line of readFileSync(path, "utf8").split("\n")) {
  if (!line.startsWith("{")) continue;
  const entry = JSON.parse(line);
  const at = Date.parse(entry.timestamp ?? "");
  if (!(at >= since && at < until)) continue;
  const content = entry.message?.content;
  const prompt =
    entry.type === "user" && !entry.isMeta
      ? typeof content === "string"
        ? content
        : content?.[0]?.type === "text"
          ? content.map((block: { text?: string }) => block.text ?? "").join("")
          : null
      : null;
  if (prompt !== null) {
    if (prompt.startsWith("This session is being continued")) compactions++;
    turns.push({
      start: at,
      end: at,
      prompt,
      steered: [],
      tools: 0,
      cacheRead: 0,
      fetches: 0,
    });
    continue;
  }
  // A turn that runs at --since counts from there, with an empty prompt.
  if (turns.length === 0) {
    turns.push({
      start: at,
      end: at,
      prompt: "",
      steered: [],
      tools: 0,
      cacheRead: 0,
      fetches: 0,
    });
  }
  const turn = turns.at(-1) as Turn;
  if (entry.attachment?.type === "queued_command") {
    const steered = entry.attachment.prompt;
    turn.steered.push(
      typeof steered === "string"
        ? steered
        : (steered ?? []).map((b: { text?: string }) => b.text ?? "").join(""),
    );
  }
  if (entry.type !== "assistant") continue;
  turn.end = at;
  const tools = (content ?? []).filter(
    (block: { type: string }) => block.type === "tool_use",
  );
  turn.tools += tools.length;
  turn.fetches += tools.filter((block: { input?: { command?: unknown } }) =>
    String(block.input?.command ?? "").includes("steer-queue"),
  ).length;
  // A model call writes one line per block, each with the call's usage.
  const id = entry.message?.id;
  if (id && !calls.has(id)) {
    calls.add(id);
    turn.cacheRead += entry.message.usage?.cache_read_input_tokens ?? 0;
  }
}

const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
const share = (part: number, all: number) =>
  all ? `${Math.round((100 * part) / all)} %` : "-";
// A compaction's summary and a background task's end start turns too, but
// bring no message.
const prompts = turns.filter(
  (t) =>
    t.prompt !== "" &&
    !t.prompt.startsWith("This session is being continued") &&
    !t.prompt.startsWith("<task-notification>"),
);
const light = prompts.filter((t) => t.tools <= 1);
const steered = turns.flatMap((t) => t.steered);
const notices = steered.filter((m) => NOTICE.test(m));
const messages = [
  ...prompts.map((t) => t.prompt),
  ...steered.filter((m) => !NOTICE.test(m)),
];
const senders = messages.map((m) => m.match(SENDER)?.length ?? 0);
const ages = messages.flatMap((m) =>
  [...m.matchAll(AGE)].map((match) => Number(match[1])),
);
// Turns that start within 2 s of the previous turn's end came from the queue.
let drain = 1;
let longest = { turns: 1, minutes: 0 };
for (let i = 1, from = 0; i < turns.length; i++) {
  const prev = turns[i - 1] as Turn;
  const turn = turns[i] as Turn;
  if (turn.start - prev.end < 2_000) drain++;
  else [drain, from] = [1, i];
  if (drain > longest.turns) {
    const first = turns[from] as Turn;
    longest = { turns: drain, minutes: (turn.end - first.start) / 60_000 };
  }
}
const first = turns[0];
const last = turns.at(-1);
const hours = first && last ? (last.end - first.start) / 3_600_000 : 0;
const read = sum(turns.map((t) => t.cacheRead));

console.log(`hours                        ${hours.toFixed(1)}`);
console.log(
  `turns that a message started ${prompts.length} of ${turns.length}`,
);
console.log(`steered messages             ${messages.length - prompts.length}`);
console.log(
  `notices, steer-queue calls   ${notices.length}, ${sum(turns.map((t) => t.fetches))}`,
);
console.log(
  `turns with at most one tool  ${light.length} (${share(light.length, prompts.length)})`,
);
console.log(
  `their cache reads            ${(sum(light.map((t) => t.cacheRead)) / 1e6).toFixed(1)}M of ${(read / 1e6).toFixed(1)}M (${share(sum(light.map((t) => t.cacheRead)), read)})`,
);
console.log(
  `cache reads per hour         ${hours ? `${(read / 1e6 / hours).toFixed(1)}M` : "-"}`,
);
console.log(
  `longest drain                ${longest.turns} turns in ${longest.minutes.toFixed(0)} min`,
);
console.log(
  `signed messages              ${sum(senders)} in ${senders.filter(Boolean).length} prompts, at most ${Math.max(0, ...senders)} in one`,
);
console.log(
  `message ages (min)           ${ages.length ? `median ${ages.toSorted((a, b) => a - b)[ages.length >> 1]}, max ${Math.max(...ages)}` : "-"}`,
);
console.log(
  `compactions                  ${compactions}${hours ? ` (${(compactions / hours).toFixed(2)} per hour)` : ""}`,
);
