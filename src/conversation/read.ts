// Reads an agent's conversation from its transcript, on this machine or over
// SSH: the newest page, older pages, one line in full, and new lines as the
// agent writes them. A subagent's transcript reads the same way, with
// Agent.subagent set. See BRIEF.org, "Agent conversation page". It also reads
// the question that a blocked agent waits on (question.ts), and holds what
// every transcript read shares: the file lookup, the parser of each format,
// and the script runner. The summaries' excerpt (src/ai/transcript.ts) reads
// through them too.
//
// The server calls these functions; the page never names a file.

import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { countTraffic } from "../shared/traffic.ts";
import { digest } from "../view/table.ts";
import {
  antigravityActiveWalk,
  antigravityItems,
  antigravityMedia,
  antigravityNeedsCall,
  antigravityStepIndexFromPrefix,
  coversAntigravityStep,
  isAntigravityPlanner,
  type MediaRef,
} from "./antigravity.ts";
import { claudeItems } from "./claude.ts";
import { MESSAGE_LINES as CODEX_LINES, codexItems } from "./codex.ts";
import {
  type ContextUse,
  clip,
  type Entry,
  forPage,
  IMAGE_TYPES,
  type Image,
  type Item,
  image,
  isShown,
  largeItem,
  withoutView,
} from "./entries.ts";
import { MESSAGE_LINES as GROK_LINES, grokItems } from "./grok.ts";
import { promptBranch, promptMerge } from "./marker.ts";
import { type Calls, missDividers, noCalls } from "./misses.ts";
import { piItems } from "./pi.ts";
import {
  ANTIGRAVITY_TASK_LINES,
  type BackgroundTask,
  foldTasks,
  TASK_AGENTS,
  TASK_LINES,
  type Tasks,
} from "./tasks.ts";

export interface Page {
  /**
   * Clipped for the page, oldest first. An older page ends with the entries
   * of the line at its `before` again: that line was the newer page's first,
   * which parsed without the line before it.
   */
  entries: Entry[];
  /** Where the next older page ends, or null when this page starts at the conversation's start. */
  before: number | null;
  /** The byte offset after the last complete line: where following starts. */
  end: number;
  /** Codex file identities in stream order, kept by the server when following this page. */
  chain?: string[];
  /** After a harness switch, the conversation's stints, oldest first (chain.ts). */
  stints?: StintStart[];
  /**
   * How full the context was after each model call of the page, at the
   * offset of the line that says it, for the branches' turns
   * (src/conversation/turns.ts). The conversation page does not get it.
   */
  usage?: UsageAt[];
}

/** How full the context was at a line of the transcript. */
export type UsageAt = ContextUse & { at: number };

/**
 * A stint of a conversation, for the page: where its own part starts in the
 * page's transcript, its harness, and its model. An entry belongs to the
 * last stint that starts at or before its offset.
 */
export type StintStart = { at: number; harness: string; model: string | null };

export interface Follower {
  /**
   * Settles when following ends. `fresh` is true when the cursor can never
   * work again, as when the file is gone or the offset does not start a
   * line, so the caller reads a fresh page. Otherwise, such as after stop()
   * or a dropped connection, following can resume from the same cursor.
   * `restart` asks the caller to follow a changed Codex chain immediately,
   * carrying `chain` forward to check whether the old page can stay, or to
   * read a fresh page of the session that a Claude terminal changed to.
   */
  ended: Promise<{
    reason: string;
    fresh: boolean;
    restart?: boolean;
    chain?: string[];
  }>;
  stop(): void;
}

/**
 * The field of the agent that the readers read, and the ID of one of the
 * agent's subagents to read in place of the agent.
 */
export type Agent = {
  conversation?: ConversationRef | null;
  subagent?: string;
  /**
   * Read only the bytes of the transcript from `start` to `end`, or to its
   * end without `end`: one stint's own part of a chain (chain.ts).
   */
  own?: { start: number; end?: number };
};

/**
 * The agent's conversation. A runner's agent also names the config folder of
 * its profile, in which the harness keeps its files (configFolder). After a
 * harness switch, `marker` names the marker that ends the transcript's
 * imported part, and `earlier` the stints before, oldest first
 * (BRIEF.org, "The harness switch"). A conversation without them is a chain
 * of one stint.
 */
export type ConversationRef = {
  agent: string;
  kind: string;
  value: string;
  configDir?: string;
  marker?: string;
  earlier?: readonly Stint[];
};

/** An earlier stint of a conversation: the part that ran in one harness. */
export type Stint = {
  /** Its conversation, without a chain of its own. */
  conversation: Omit<ConversationRef, "marker" | "earlier">;
  /** The ID of the marker in its transcript, or null without an imported part. */
  marker: string | null;
  /**
   * Where its own part starts in its transcript: at the marker's line, or
   * at 0 without a marker. The record keeps it, so the page's offsets hold
   * also after the transcript is gone.
   */
  start: number;
  /**
   * The size of its transcript in bytes after its harness ended: of the
   * rollout chain for Codex, as source() reads it. A resume can append to
   * a file later, so the size comes from the record, not from the file.
   */
  end: number;
  /** The name of the profile that it ran with. */
  profile: string;
  model: string | null;
  /** When the switch away from it happened, in ms. */
  switchedAt: number;
};

/** The SSH command prefix for a remote machine, or null for this machine. */
export type Ssh = readonly string[] | null;

/**
 * The items of one parsed line. `previous` is the parsed line before it, the
 * large entry of a line that the reader cut, or undefined. `at` is the line's
 * byte offset in its file, when known.
 */
type Parse = (line: unknown, previous: unknown, at?: number) => Item[];

/**
 * Each harness's parser, with the view blocks of Clippy's prompts split off
 * (entries.ts), the marker of a branch's start split off its first prompt
 * (promptBranch), and a prompt that a merge sent as its divider (promptMerge).
 */
export const PARSERS: Record<string, Parse> = Object.fromEntries(
  Object.entries({
    claude: claudeItems,
    codex: codexItems,
    pi: piItems,
    grok: grokItems,
    antigravity: antigravityItems,
  }).map(([format, parse]): [string, Parse] => [
    format,
    (line, previous, at) =>
      // The runner's marker comes first in the text, before Clippy's block.
      withoutView(parse(line, previous, at).map(promptBranch)).map(promptMerge),
  ]),
);

const MB = 1_048_576;
/** The first window of a page. Each further window is twice as large. */
const WINDOW_BYTES = MB;
/** A page stops growing once it holds this many entries or read this many bytes. */
const PAGE_ENTRIES = 100;
const PAGE_BYTES = 8 * MB;
/** How many bytes of a transcript's end a summary reads. */
const TAIL_BYTES = 8_000_000;
/** A longer line leaves the machine cut, and becomes a large item. */
export const LINE_BYTES = MB;
// lessismore: a line above 64 MB never loads in full. Revisit when
// transcripts hold such lines; the largest seen so far had 38 MB.
export const ENTRY_BYTES = 64 * MB;

export type Part = {
  path: string;
  start: number;
  size: number;
  after?: number;
};
export type Source = {
  /** Single files need no lookup round trip before the read itself. */
  find?: string;
  parts: Part[];
  base: number;
  size: number;
  parse: Parse;
  format: string;
  chain?: string[];
  /** Where reading stops, before the file's end: an earlier stint's own part ends there (Agent.own). */
  end?: number;
};

/** Resolve a Codex history chain before reading it. Old files keep all their bytes. */
export async function source(
  agent: Agent,
  ssh: Ssh,
  signal?: AbortSignal,
): Promise<Source | null> {
  const file = transcript(agent);
  const session = agent.conversation;
  if (!file || !session) return null;
  const format = session.agent;
  const end = agent.own?.end;
  if (end !== undefined && !isOffset(end)) return null;
  if (format !== "codex")
    return {
      ...file,
      format,
      parts: [],
      base: 0,
      size: 0,
      ...(end !== undefined && { end }),
    };
  const parts: Part[] = [];
  let base = 0;
  const output = await runScript(
    `${file.find}
seen=''
boundary=''
while :; do
  case "$seen" in *"|$f|"*) echo 'Cyclic Codex history base' >&2; exit 3;; esac
  seen="$seen|$f|"
  size=$(wc -c < "$f")
  if [ -n "$boundary" ] && [ "$boundary" -gt "$size" ]; then
    echo 'Codex history boundary is outside its base file' >&2; exit 3
  fi
  header=$(head -c ${LINE_BYTES} "$f" | head -n 1)
  case "$header" in *'}') ;; *) echo 'Codex rollout header is not complete' >&2; exit 3;; esac
  history=$(printf '%s' "$header" | sed -nE 's/.*"history_base"[[:space:]]*:[[:space:]]*(\\{[^}]*\\}).*/\\1/p')
  name=\${f##*/}
  if [ -n "$history" ]; then
    id=$(printf '%s' "$history" | sed -nE 's/.*"thread_id"[[:space:]]*:[[:space:]]*"([A-Za-z0-9-]+)".*/\\1/p')
    boundary=$(printf '%s' "$history" | sed -nE 's/.*"end_byte_offset"[[:space:]]*:[[:space:]]*([0-9]+)[[:space:]]*[,}].*/\\1/p')
    if [ -z "$id" ] || [ -z "$boundary" ]; then echo 'Invalid Codex history base' >&2; exit 3; fi
    # A rewind's rollout has a suffix ID, and a fork's is the new thread's own.
    case "$name" in *_*.jsonl) fork='' ;; *) fork='fork:' ;; esac
    printf '%s\\t%s\\t%s\\t%s%s\\n' "$f" "$base" "$size" "$fork" "$boundary"
    f=$(${newest(
      [
        "sessions/*/*/*/rollout-*-",
        "sessions/*/*/*/rollout-*_",
        "archived_sessions/rollout-*-",
        "archived_sessions/rollout-*_",
      ].map((glob) => `${configFolder(session)}/${glob}"$id".jsonl`),
    )}
      printf '%s' "$f") || { echo 'Codex history base is missing' >&2; exit 3; }
  else
    if printf '%s' "$header" | grep -qE '"history_base"[[:space:]]*:[[:space:]]*[^[:space:]n]'; then
      echo 'Invalid Codex history base' >&2; exit 3
    fi
    case "$name" in
      *_*.jsonl)
        printf '%s\\t%s\\t%s\\treset\\n' "$f" "$base" "$size"
        thread=$(printf '%s' "$name" | sed -nE 's/^rollout-[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}-[0-9]{2}-[0-9]{2}-([A-Za-z0-9-]+)_[A-Za-z0-9-]+\\.jsonl$/\\1/p')
        [ -n "$thread" ] || { echo 'Invalid Codex rollout name' >&2; exit 3; }
        f=$(for candidate in ${idPaths(session, '"$thread"').join(" ")}; do
          [ ! -f "$candidate" ] || [ ! "\${candidate##*/}" \\< "$name" ] || printf '%s\\t%s\\n' "\${candidate##*/}" "$candidate"
        done | sort -r | head -n 1 | cut -f 2-)
        [ -n "$f" ] && [ -r "$f" ] || { echo 'Codex history base is missing' >&2; exit 3; }
        boundary=''
        ;;
      *) printf '%s\\t%s\\t%s\\troot\\n' "$f" "$base" "$size"; break;;
    esac
  fi
  ${agent.subagent ? subagentBase(format) : "base=0"}
done`,
    ssh,
    signal,
    "reading the Codex chain",
  );
  if (output === null) return null;
  let size = 0;
  for (const row of output.trimEnd().split("\n").reverse()) {
    const [path = "", baseText = "", sizeText = "", boundary = ""] =
      row.split("\t");
    const fork = boundary.startsWith("fork:");
    const end = Number(fork ? boundary.slice("fork:".length) : boundary);
    const source = parts.at(-1);
    if (
      !isOffset(Number(sizeText)) ||
      (boundary !== "root" && boundary !== "reset" && !isOffset(end))
    )
      throw new Error("Invalid transcript chain");
    if (fork && source) {
      // A fork holds its source thread up to the fork, without the turns
      // that the source got later, and drops nothing.
      size -= source.size - Math.min(end, source.size);
      source.size = Math.min(end, source.size);
    }
    const part: Part = { path, size: Number(sizeText), start: size };
    if (parts.length === 0) base = Number(baseText);
    if (boundary === "reset") part.after = -1;
    else if (boundary !== "root" && !fork)
      part.after = (source?.start ?? 0) + end - 1;
    size += part.size;
    parts.push(part);
  }
  return {
    parts,
    base: agent.own?.start ?? base,
    size: Math.min(size, end ?? size),
    parse: file.parse,
    format,
    chain: parts.map((part) =>
      JSON.stringify([part.path, part.start, part.after]),
    ),
  };
}

/** Shell functions for a byte range of the virtual transcript, without copying its files. */
export function sourceScript(source: Source): string {
  if (source.find)
    return `${source.find}
size=$(wc -c < "$f")${source.end === undefined ? "" : `\n[ "$size" -le ${source.end} ] || size=${source.end}`}
bytes() { tail -c +$(($1 + 1)) "$f" | head -c "$2"; }`;
  return `size=${source.size}
base=${source.base}
part() {
  lo=$((range_start > $2 ? range_start : $2))
  hi=$((range_end < $2 + $3 ? range_end : $2 + $3))
  [ "$hi" -le "$lo" ] || tail -c +$((lo - $2 + 1)) "$1" | head -c $((hi - lo))
}
bytes() {
  range_start=$1
  range_end=$(($1 + $2))
${source.parts.map((p) => `  part ${shellQuote(p.path)} ${p.start} ${p.size}`).join("\n")}
}`;
}

type BranchNode = {
  id: string;
  parent: string | null;
  candidate: boolean;
  significant: boolean;
  startsConversation?: boolean;
};

/** Claude user lines without tool results, and Pi tree lines, can start branches. */
function branchNode(
  format: string,
  line: unknown,
  items: Item[],
): BranchNode | null {
  if (!line || typeof line !== "object") return null;
  const l = line as Record<string, unknown>;
  if (
    format === "pi" &&
    typeof l.id === "string" &&
    (typeof l.parentId === "string" || l.parentId === null)
  ) {
    return { id: l.id, parent: l.parentId, candidate: true, significant: true };
  }
  if (
    format !== "claude" ||
    l.isSidechain ||
    typeof l.uuid !== "string" ||
    (typeof l.parentUuid !== "string" && l.parentUuid !== null)
  )
    return null;
  return {
    id: l.uuid,
    parent: l.parentUuid,
    startsConversation:
      (l.turnPosition as { promptIndex?: unknown } | undefined)?.promptIndex ===
        1 &&
      !l.isCompactSummary &&
      !l.logicalParentUuid &&
      items.some((i) => i.kind === "prompt" && !i.absorbed),
    candidate:
      l.type === "user" &&
      !l.isCompactSummary &&
      !l.logicalParentUuid &&
      !items.some((i) => i.kind === "result"),
    // Notifications and hook attachments may share a parent. They do not
    // advance the conversation against which a human prompt is compared.
    significant:
      items.some(
        (i) =>
          (i.kind === "prompt" && !i.absorbed) ||
          ["reply", "call", "result", "thinking"].includes(i.kind),
      ) ||
      l.subtype === "local_command" ||
      l.subtype === "compact_boundary" ||
      l.isCompactSummary === true,
  };
}

/** Find the conversation line before a read window, skipping bookkeeping. */
async function previousBranch(
  file: Source,
  before: number,
  ssh: Ssh,
  signal?: AbortSignal,
): Promise<{ node: BranchNode; at: number } | undefined> {
  let end = before;
  let length = WINDOW_BYTES;
  while (end > file.base) {
    const start = Math.max(file.base, end - length);
    const text = await runScript(
      `${sourceScript(file)}\nbytes ${start} ${end - start} | LC_ALL=C grep -a -b '' | LC_ALL=C cut -b 1-${LINE_BYTES + 32}`,
      ssh,
      signal,
      "finding the previous branch",
    );
    const rows = (text ?? "").trimEnd().split("\n");
    for (const row of rows.toReversed()) {
      const colon = row.indexOf(":");
      const at = start + Number(row.slice(0, colon));
      const parsed = parseLine(
        file.parse,
        at,
        row.slice(colon + 1),
        0,
        undefined,
      );
      const node = branchNode(file.format, parsed.line, parsed.entries);
      if (node?.significant) return { node, at };
    }
    if (start === file.base) break;
    // Include a line cut by the window in the next, larger read.
    length *= 2;
    end = before;
  }
  return undefined;
}

/**
 * Find the Antigravity PLANNER_RESPONSE before byte `before` whose tool_calls
 * cover `stepIndex`, when a read starts after the call line (mid-turn follow,
 * page boundary, or single-line reload).
 */
async function previousPlanner(
  file: Source,
  before: number,
  stepIndex: number,
  ssh: Ssh,
  signal?: AbortSignal,
): Promise<unknown> {
  let end = before;
  let length = WINDOW_BYTES;
  while (end > file.base) {
    const start = Math.max(file.base, end - length);
    const text = await runScript(
      `${sourceScript(file)}\nbytes ${start} ${end - start} | LC_ALL=C grep -a -F 'PLANNER_RESPONSE' | LC_ALL=C cut -b 1-${LINE_BYTES + 32}`,
      ssh,
      signal,
      "finding the previous Antigravity planner",
    );
    const rows = (text ?? "").trimEnd().split("\n");
    for (const row of rows.toReversed()) {
      if (!row) continue;
      try {
        const step = JSON.parse(row);
        if (coversAntigravityStep(step, stepIndex)) return step;
      } catch {
        // A cut line or non-JSON row; a wider window includes its start.
      }
    }
    if (start === file.base) break;
    length *= 2;
    end = before;
  }
  return undefined;
}

/**
 * Finds the latest Antigravity line in `[file.base, before)` — either any step
 * (`target` omitted, widening backwards from `before`) or a specific `step_index`.
 */
async function findAntigravityStep(
  file: Source,
  before: number,
  ssh: Ssh,
  signal?: AbortSignal,
  target?: number,
): Promise<{ step: number; at: number } | undefined> {
  const pattern = `^\\{"step_index"[[:space:]]*:[[:space:]]*${target ?? "[0-9]+"}[,}]`;
  let length = target === undefined ? WINDOW_BYTES : before - file.base;
  while (before > file.base) {
    const start = Math.max(file.base, before - length);
    const text = await runScript(
      `${sourceScript(file)}\nbytes ${start} ${before - start} | LC_ALL=C grep -a -b -E ${shellQuote(pattern)} | LC_ALL=C cut -b 1-128`,
      ssh,
      signal,
      "finding an Antigravity step",
    );
    for (const row of (text ?? "").trimEnd().split("\n").toReversed()) {
      const colon = row.indexOf(":");
      if (colon < 0) continue;
      const step = antigravityStepIndexFromPrefix(row.slice(colon + 1));
      if (step !== undefined && (target === undefined || step === target)) {
        return { step, at: start + Number(row.slice(0, colon)) };
      }
    }
    if (start === file.base) break;
    length *= 2;
  }
  return undefined;
}

/** Stateful only within a batch; parents outside it are looked up on the agent's machine. */
export async function branchReader(
  file: Source,
  from: number,
  ssh: Ssh,
  signal?: AbortSignal,
) {
  let previous: Awaited<ReturnType<typeof previousBranch>>;
  let checkedPrevious = false;
  let prevStep: number | undefined;
  let checkedPrevStep = false;
  const stepOffsets = new Map<number, number>();
  const nodes = new Map<string, { at: number; node: BranchNode | null }>();
  const findParent = async (id: string, before: number) => {
    const known = nodes.get(id);
    if (known) return known;
    if (!/^[A-Za-z0-9_-]+$/.test(id)) return undefined;
    const field = file.format === "claude" ? "uuid" : "id";
    const pattern = `"${field}"[[:space:]]*:[[:space:]]*"${id}"`;
    const found = await runScript(
      `${sourceScript(file)}\nbytes 0 ${before} | LC_ALL=C grep -a -b -E ${shellQuote(pattern)} | LC_ALL=C cut -b 1-${LINE_BYTES + 32}`,
      ssh,
      signal,
      "finding a branch parent",
    );
    // lessismore: a parent above 1 MB cannot be verified after the
    // line cap. Revisit when rewinds name such parents in real sessions.
    for (const row of (found ?? "").split("\n")) {
      const colon = row.indexOf(":");
      const at = Number(row.slice(0, colon));
      const parsed = parseLine(
        file.parse,
        at,
        row.slice(colon + 1),
        0,
        undefined,
      );
      // A tool's input can contain a field with the same name.
      if (
        (parsed.line as Record<string, unknown> | undefined)?.[field] === id
      ) {
        const parent = {
          at,
          node: branchNode(file.format, parsed.line, parsed.entries),
        };
        nodes.set(id, parent);
        return parent;
      }
    }
    return undefined;
  };
  let previousLine: unknown;
  let firstPrompt: number | undefined;
  let includesStart = false;
  return async (at: number, text: string, bytes: number) => {
    includesStart ||= at === file.base;
    let parsed = parseLine(file.parse, at, text, bytes, previousLine);
    if (file.format === "antigravity") {
      // A PLANNER_RESPONSE holds the arguments for all of its parallel calls'
      // results, so keep it as `previousLine` across them, and look back when
      // a read starts after the call line.
      const stepIndex = antigravityNeedsCall(parsed.line);
      if (
        stepIndex !== null &&
        at > file.base &&
        !coversAntigravityStep(previousLine, stepIndex)
      ) {
        const planner = await previousPlanner(file, at, stepIndex, ssh, signal);
        if (planner !== undefined) {
          previousLine = planner;
          parsed = parseLine(file.parse, at, text, bytes, previousLine);
        }
      }
      if (isAntigravityPlanner(parsed.line)) previousLine = parsed.line;
    } else {
      previousLine = parsed.line;
    }
    const node = branchNode(file.format, parsed.line, parsed.entries);
    let after = file.parts.find((part) => part.start === at)?.after;
    if (file.format === "antigravity") {
      // lessismore: out-of-order step_index values from a legacy shared-folder
      // takeover (E4) also fold here; per-agent data folders prevent takeovers.
      const parsedStep = (parsed.line as { step_index?: unknown } | undefined)
        ?.step_index;
      const stepIndex =
        typeof parsedStep === "number"
          ? parsedStep
          : antigravityStepIndexFromPrefix(text);
      if (stepIndex !== undefined) {
        if (!checkedPrevStep) {
          checkedPrevStep = true;
          if (from > file.base) {
            prevStep = (await findAntigravityStep(file, from, ssh, signal))
              ?.step;
          }
        }
        if (prevStep !== undefined && stepIndex <= prevStep) {
          let origin =
            stepOffsets.get(stepIndex) ??
            (from > file.base
              ? (await findAntigravityStep(file, at, ssh, signal, stepIndex))
                  ?.at
              : undefined);
          if (origin === undefined) {
            // Fall back to the earliest line in this batch at or after stepIndex.
            for (const [s, off] of stepOffsets) {
              if (s >= stepIndex && (origin === undefined || off < origin)) {
                origin = off;
              }
            }
          }
          after = origin !== undefined ? origin - 1 : file.base - 1;
        }
        stepOffsets.set(stepIndex, at);
        prevStep = stepIndex;
      }
    }
    if (node) {
      if (node.candidate && !previous && !checkedPrevious) {
        previous = await previousBranch(file, from, ssh, signal);
        checkedPrevious = true;
        if (previous) nodes.set(previous.node.id, previous);
      }
      if (node.candidate && previous && node.parent !== previous.node.id) {
        const parent =
          node.parent === null
            ? file.base - 1
            : (await findParent(node.parent, at))?.at;
        if (parent !== undefined && parent < previous.at) after = parent;
      }
      // Claude can restart at prompt 1 while keeping the old parent chain.
      // Find the original prompt even when it lies before this read window.
      if (node.startsConversation && after === undefined) {
        if (firstPrompt === undefined) {
          firstPrompt = at;
          const found = includesStart
            ? null
            : await runScript(
                `${sourceScript(file)}\nbytes "$base" ${at - file.base} | LC_ALL=C grep -a -b -E '"promptIndex"[[:space:]]*:[[:space:]]*1[[:space:]]*[,}]' | LC_ALL=C cut -b 1-${LINE_BYTES + 32}`,
                ssh,
                signal,
                "finding the first prompt",
              );
          for (const row of (found ?? "").split("\n")) {
            const colon = row.indexOf(":");
            const offset = file.base + Number(row.slice(0, colon));
            const prior = parseLine(
              file.parse,
              offset,
              row.slice(colon + 1),
              0,
              undefined,
            );
            if (
              branchNode(file.format, prior.line, prior.entries)
                ?.startsConversation
            ) {
              firstPrompt = offset;
              break;
            }
          }
        }
        if (firstPrompt < at) {
          // A local command may already have rewound the parent chain.
          let parent = node.parent;
          let before = at;
          let alreadyRewound = parent === null;
          while (parent !== null) {
            const found = await findParent(parent, before);
            if (!found || found.at >= before) break;
            if (found.at < firstPrompt) {
              alreadyRewound = true;
              break;
            }
            if (!found.node || found.node.significant) break;
            before = found.at;
            parent = found.node.parent;
            alreadyRewound = parent === null;
          }
          if (!alreadyRewound) after = firstPrompt - 1;
        }
      }
      nodes.set(node.id, { at, node });
      if (node.significant) previous = { node, at };
    }
    if (after === undefined) return parsed;
    const lineObj = parsed.line as
      | { timestamp?: string; created_at?: string }
      | undefined;
    const time = lineObj?.timestamp ?? lineObj?.created_at ?? null;
    const items: Item[] = [{ kind: "rewind", after, time }, ...parsed.items];
    return {
      line: parsed.line,
      items,
      entries: items.filter(isShown).map((item, n) => ({ ...item, at, n })),
    };
  };
}
/** The newest entries, or null when the agent has no transcript that the dashboard reads. */
export function newestPage(
  agent: Agent,
  ssh: Ssh,
  signal?: AbortSignal,
): Promise<Page | null> {
  return readPage(agent, ssh, null, signal);
}

/**
 * The page of entries that ends before byte `before`, or null without a
 * transcript. `before` must be a line start, as an earlier page gave out;
 * any other offset gets null too.
 */
export async function olderPage(
  agent: Agent,
  ssh: Ssh,
  before: number,
  signal?: AbortSignal,
): Promise<Page | null> {
  if (!isOffset(before)) return null;
  return readPage(agent, ssh, before, signal);
}

/**
 * The part of the transcript that a page reads into a gap of the loaded
 * entries (the conversation page's Gap): back from `before` and not past
 * `from`, or on from `after` and not past `until`. Each offset is a line
 * start that an earlier page gave out, `after` 0 is the conversation's
 * start, and null is no limit.
 */
export type Span =
  | { before: number; from: number | null }
  | { after: number; until: number | null };

/** The page of `span`, or null without a transcript or for an offset that starts no line (olderPage). */
export async function spanPage(
  agent: Agent,
  ssh: Ssh,
  span: Span,
  signal?: AbortSignal,
): Promise<Page | null> {
  if ("before" in span) {
    if (!isOffset(span.before)) return null;
    if (span.from !== null && !isOffset(span.from)) return null;
    return readPage(agent, ssh, span.before, signal, span.from ?? undefined);
  }
  if (!isOffset(span.after)) return null;
  if (span.until !== null && !isOffset(span.until)) return null;
  return readPageAfter(agent, ssh, span.after, span.until, signal);
}

/** How far back seedCalls reads at most. */
const SEED_BYTES = PAGE_BYTES;

/**
 * The fold of cache misses (misses.ts) as it stands at byte `before`, a line
 * start: the last call before it, or none after a rewind, the cache's life
 * that the conversation last named, and the model that a line of its own
 * last named (Codex). It folds the complete lines before `before` through
 * the branch reader, which finds the rewinds, in windows that grow back
 * until those are known: Claude names a life only when a call writes, and
 * Codex names its model at each turn's start.
 */
// lessismore: the seed reads back at most SEED_BYTES. Past them, the first
// call after `before` has no call to compare with, or lacks the life or the
// model. Revisit when such a gap hides a miss in use.
async function seedCalls(
  file: Source,
  before: number,
  ssh: Ssh,
  signal?: AbortSignal,
): Promise<Calls> {
  let lines: { at: number; text: string; bytes: number }[] = [];
  let calls = noCalls();
  let end = before;
  let length = WINDOW_BYTES;
  for (;;) {
    // The script knows where the agent's own part starts ($base), which a
    // follower learns only from its stream, after the seed.
    const output = await runScript(
      `${sourceScript(file)}
floor=$((${before - SEED_BYTES} > base ? ${before - SEED_BYTES} : base))
start=$((${end - length} > floor ? ${end - length} : floor))
echo "$base $floor $start"
[ "$start" -ge ${end} ] || bytes "$start" "$((${end} - start))" | LC_ALL=C grep -a -b '' | LC_ALL=C cut -b 1-${LINE_BYTES + 32}`,
      ssh,
      signal,
      "seeding cache misses",
    );
    if (output === null) return calls;
    const [head = "", ...rows] = output.split("\n");
    const [base = 0, floor = 0, start = 0] = head.split(" ").map(Number);
    file.base = base;
    if (start >= end) return calls;
    const window = rows.slice(0, -1).map((row) => {
      const colon = row.indexOf(":");
      return {
        at: start + Number(row.slice(0, colon)),
        text: row.slice(colon + 1),
      };
    });
    // The window cuts its first line, unless it starts at the conversation's start.
    if (start > file.base) window.shift();
    lines = [
      ...window.map((line, i) => ({
        ...line,
        bytes: (window[i + 1]?.at ?? end) - line.at - 1,
      })),
      ...lines,
    ];
    // Through the branch reader, which finds the rewinds.
    calls = noCalls();
    /** The window's calls, and whether a rewind came after its last. */
    let count = 0;
    let rewound = false;
    let lastNeedsContext = false;
    const reader = await branchReader(file, lines[0]?.at ?? end, ssh, signal);
    for (const line of lines) {
      const { items } = await reader(line.at, line.text, line.bytes);
      const previous = calls.last;
      missDividers(calls, line.at, items);
      if (calls.last !== null && calls.last !== previous) {
        count++;
        rewound = false;
        lastNeedsContext = calls.model === null && calls.last.life === null;
      } else if (items.some((item) => item.kind === "rewind")) rewound = true;
    }
    // After a rewind, the next call has nothing to compare with. Else it
    // compares with the last call, which a call before it in the window
    // shows to be no repeat of a call before the window.
    const known =
      (rewound || count >= 2) &&
      (file.format !== "claude" || calls.life !== null) &&
      (file.format !== "codex" ||
        (calls.model !== null && (rewound || !lastNeedsContext)));
    if (known || start === floor) return calls;
    end = lines[0]?.at ?? end;
    length *= 2;
  }
}

/** A transcript line that a page read, with its byte offset and its length without the newline. */
type PageLine = { at: number; text: string; bytes: number };

/**
 * The page of `lines`, oldest first: their clipped entries, with the
 * dividers of cache misses, whose fold starts from the calls before the
 * first line, or from none at the conversation's start (`before` null).
 * The line at `newer` was the newer page's first, which shows its dividers.
 */
async function pageOf(
  file: Source,
  lines: PageLine[],
  before: number | null,
  end: number,
  newer: number | null,
  ssh: Ssh,
  signal?: AbortSignal,
): Promise<Page> {
  // The fold of cache misses starts from the calls before the page. Each
  // divider belongs to the page that holds its call's line, so it shows
  // once, even where its call's output starts on the older page.
  const calls =
    before === null
      ? noCalls()
      : await seedCalls(file, lines[0]?.at ?? end, ssh, signal);
  const reader = await branchReader(file, lines[0]?.at ?? end, ssh, signal);
  const entries: Entry[] = [];
  const usage: UsageAt[] = [];
  const parsed: { line: unknown; entries: Entry[] }[] = [];
  for (const line of lines) {
    const one = await reader(line.at, line.text, line.bytes);
    const clipped = one.entries.map(clip);
    entries.push(...clipped);
    parsed.push({ line: one.line, entries: clipped });
    // A divider goes before the blocks of the line where its call's output
    // starts, which may be an earlier line (missDividers).
    const dividers = missDividers(calls, line.at, one.items);
    for (const divider of line.at === newer ? [] : dividers) {
      const i = entries.findIndex((e) => e.at >= divider.at);
      entries.splice(i === -1 ? entries.length : i, 0, divider);
    }
    for (const item of one.items)
      if (item.kind === "usage")
        usage.push({ at: line.at, tokens: item.tokens, window: item.window });
  }
  await loadAntigravityImages(file, parsed, ssh, signal, {
    maxBytes: LINE_BYTES,
    pageBytes: PAGE_BYTES,
    defer: true,
  });
  return {
    entries,
    usage,
    before,
    end,
    ...(file.chain && { chain: file.chain }),
  };
}

/**
 * The line that starts at `at`, the first of the newer page, which an older
 * page parses again with the line before it, or null for a line above
 * LINE_BYTES, which parses the same either way, or for no line there.
 */
async function newerLine(
  file: Source,
  at: number,
  ssh: Ssh,
  signal?: AbortSignal,
): Promise<PageLine | null> {
  const line = await runScript(
    `${sourceScript(file)}
${startsLine(at)} || exit 1
bytes ${at} ${LINE_BYTES + 1} | head -n 1`,
    ssh,
    signal,
    "reading an older page",
  );
  if (!line?.endsWith("\n")) return null;
  const text = line.slice(0, -1);
  return { at, text, bytes: Buffer.byteLength(text) };
}

/**
 * Reads windows of the transcript back from `before`, or from the file's
 * end, until the page is full. One script per window prints
 * its size, the window's start, whether the window ends at a line start,
 * $base, and where reading stops, then prints each line of the window with
 * its byte offset in the window. `cut` keeps a line of an image from
 * crossing the network in full. With `from`, a line start, reading stops
 * there, as at the conversation's start, and the page's `before` is `from`.
 */
async function readPage(
  agent: Agent,
  ssh: Ssh,
  before: number | null,
  signal?: AbortSignal,
  from?: number,
): Promise<Page | null> {
  const file = await source(agent, ssh, signal);
  if (!file) return null;
  let collected: PageLine[] = [];
  let count = 0;
  /** The newer page's first line, with which an older page ends. */
  const newer = before;
  const finish = (before: number | null, end: number) =>
    pageOf(file, collected, before, end, newer, ssh, signal);
  let end = before; // where the next window ends; null for the file's end
  let pageEnd: number | null = null;
  let length = WINDOW_BYTES;
  let read = 0;
  // An older page starts the window before the newer page's first line. A
  // line above LINE_BYTES parses the same either way, so it stays out.
  if (before !== null && isOffset(before)) {
    const line = await newerLine(file, before, ssh, signal);
    if (line) collected.push(line);
  }
  const pageWhat =
    before === null ? "reading the newest page" : "reading an older page";
  for (;;) {
    // grep needs -a, or a file with a NUL byte, as a crash can leave, counts
    // as binary. The cut leaves room for grep's offset in front of the line.
    // An offset below $base gives no lines: such a `before` is not complete.
    const output = await runScript(
      `${sourceScript(file)}
end=${end ?? "$size"}
floor=$((${from ?? 0} > base ? ${from ?? 0} : base))
${from === undefined ? "" : `${startsLine("$floor")} || exit 1`}
start=$((end - ${length} > floor ? end - ${length} : floor))
${startsLine("$end")} && complete=1 || complete=0
echo "$size $start $complete $base $floor"
[ $start -gt $end ] || bytes "$start" "$((end - start))" | LC_ALL=C grep -a -b '' | LC_ALL=C cut -b 1-${LINE_BYTES + 32}`,
      ssh,
      signal,
      pageWhat,
    );
    if (output === null) return null;
    const [head = "", ...rows] = output.split("\n");
    rows.pop(); // the empty rest after the last newline
    const [size = 0, start = 0, complete = 0, base = 0, floor = 0] = head
      .trim()
      .split(/\s+/)
      .map(Number);
    file.base = base;
    file.size = size;
    // An older page ends at a line start.
    if (before !== null && !complete) return null;
    end ??= size;
    read += end - start;
    const lines = rows.map((row) => {
      const colon = row.indexOf(":");
      const at = start + Number(row.slice(0, colon));
      return { at, text: row.slice(colon + 1) };
    });
    // The window cuts its first line, unless it starts where reading stops.
    if (start > floor) lines.shift();
    // The window lies inside one long line. A larger one finds its start.
    if (start > floor && lines.length === 0) {
      length *= 2;
      continue;
    }
    // A last line without its newline is still being written. The page ends
    // before it, so following starts with it.
    const linesEnd = complete ? end : (lines.pop()?.at ?? end);
    pageEnd ??= linesEnd;

    const windowLines = lines.map((line, i) => {
      const bytes = (lines[i + 1]?.at ?? linesEnd) - line.at - 1;
      count += parseLine(file.parse, line.at, line.text, bytes, undefined)
        .entries.length;
      return { ...line, bytes };
    });
    collected = [...windowLines, ...collected];

    if (start === floor) return finish(floor > base ? floor : null, pageEnd);
    end = lines[0]?.at ?? linesEnd;
    if (count >= PAGE_ENTRIES || read >= PAGE_BYTES) {
      return finish(end, pageEnd);
    }
    length = Math.min(length * 2, PAGE_BYTES - read);
  }
}

/**
 * The page of entries that starts at byte `after`, a line start, or at the
 * conversation's start when `after` lies before it, and ends at `until`, a
 * line start, or at the file's end, unless it is full before: windows of the
 * transcript forward, as readPage reads them back. Like an older page, a
 * page that reaches `until` ends with the entries of the line there again.
 * Its `before` is where it starts, or null at the conversation's start, and
 * its `end` where it ends. Null without a transcript, or when `after` or
 * `until` starts no line.
 */
async function readPageAfter(
  agent: Agent,
  ssh: Ssh,
  after: number,
  until: number | null,
  signal?: AbortSignal,
): Promise<Page | null> {
  const file = await source(agent, ssh, signal);
  if (!file) return null;
  const collected: PageLine[] = [];
  let count = 0;
  let read = 0;
  let length = WINDOW_BYTES;
  let next = after; // where the next window starts
  let first: number | null = null; // where the page starts
  let base = 0;
  const finish = async (end: number, reached: boolean) => {
    const line =
      reached && until !== null
        ? await newerLine(file, until, ssh, signal)
        : null;
    if (line) collected.push(line);
    const start = first ?? end;
    return pageOf(
      file,
      collected,
      start > base ? start : null,
      end,
      line ? until : null,
      ssh,
      signal,
    );
  };
  for (;;) {
    const output = await runScript(
      `${sourceScript(file)}
start=$((${next} > base ? ${next} : base))
stop=${until ?? "$size"}
[ "$stop" -le "$size" ] || stop=$size
${startsLine("$start")} || exit 1
${until === null ? "" : `${startsLine("$stop")} || exit 1`}
end=$((start + ${length} < stop ? start + ${length} : stop))
${startsLine("$end")} && complete=1 || complete=0
echo "$size $start $end $complete $base $stop"
[ $end -le $start ] || bytes "$start" "$((end - start))" | LC_ALL=C grep -a -b '' | LC_ALL=C cut -b 1-${LINE_BYTES + 32}`,
      ssh,
      signal,
      "reading a newer page",
    );
    if (output === null) return null;
    const [head = "", ...rows] = output.split("\n");
    rows.pop(); // the empty rest after the last newline
    const [size = 0, start = 0, end = 0, complete = 0, fileBase = 0, stop = 0] =
      head.trim().split(/\s+/).map(Number);
    file.base = base = fileBase;
    file.size = size;
    first ??= start;
    const lines = rows.map((row) => {
      const colon = row.indexOf(":");
      return {
        at: start + Number(row.slice(0, colon)),
        text: row.slice(colon + 1),
      };
    });
    // A window that ends inside a line holds only its start, and the next
    // window starts with it. At the file's end, that is a line that is still
    // being written, and the page ends before it.
    const cut = complete ? undefined : lines.pop();
    const linesEnd = cut?.at ?? end;
    if (!lines.length) {
      if (end >= stop) return finish(linesEnd, linesEnd >= stop);
      length *= 2;
      continue;
    }
    const windowLines = lines.map((line, i) => {
      const bytes = (lines[i + 1]?.at ?? linesEnd) - line.at - 1;
      count += parseLine(file.parse, line.at, line.text, bytes, undefined)
        .entries.length;
      return { ...line, bytes };
    });
    collected.push(...windowLines);
    read += linesEnd - start;
    if (linesEnd >= stop || count >= PAGE_ENTRIES || read >= PAGE_BYTES)
      return finish(linesEnd, linesEnd >= stop);
    next = linesEnd;
    length = Math.min(length * 2, PAGE_BYTES - read);
  }
}

/**
 * The entries of the line at byte `at`, unclipped. With `previous`, the
 * offset of the line right before it, the line parses with that one, as in
 * a page: a Codex prompt takes its images from it (see ImageLine). Empty
 * for a line that holds no conversation, or that does not parse. Null
 * without a transcript, when an offset does not start a line, when
 * `previous` is not the line right before, or when a line is not complete
 * or above ENTRY_BYTES.
 */
export async function lineEntries(
  agent: Agent,
  ssh: Ssh,
  at: number,
  signal?: AbortSignal,
  previous?: number,
): Promise<Entry[] | null> {
  const file = await source(agent, ssh, signal);
  const offsets = previous === undefined ? [at] : [previous, at];
  if (!file || !offsets.every(isOffset)) return null;
  const output = await runScript(
    `${sourceScript(file)}
echo "$size $base"
${offsets
  .map(
    (offset) => `${startsLine(offset)} || exit 1
bytes ${offset} ${ENTRY_BYTES} | head -n 1`,
  )
  .join("\n")}`,
    ssh,
    signal,
    "reading a transcript line",
  );
  if (output === null) return null;
  const header = output.indexOf("\n");
  [file.size, file.base] = output.slice(0, header).split(" ").map(Number) as [
    number,
    number,
  ];
  const text = output.slice(header + 1);
  // Without its newline, a line is still being written, or it is larger
  // than ENTRY_BYTES. Then it runs into the next one, and the count is off.
  if (!text.endsWith("\n")) return null;
  const lines = text.slice(0, -1).split("\n");
  if (lines.length !== offsets.length) return null;
  const reader = await branchReader(file, previous ?? at, ssh, signal);
  if (previous !== undefined) {
    const before = lines[0] ?? "";
    if (previous + Buffer.byteLength(before) + 1 !== at) return null;
    await reader(previous, before, 0);
  }
  const parsed = await reader(at, lines.at(-1) ?? "", 0);
  const entries = parsed.entries.map(forPage);
  await loadAntigravityImages(
    file,
    [{ line: parsed.line, entries }],
    ssh,
    signal,
    { maxBytes: ENTRY_BYTES, defer: false },
  );
  return entries;
}

/**
 * The prompts of the lines that hold `word`, as the transcript stores it,
 * with their byte offsets and texts. One grep per file on the agent's
 * machine finds the lines, so a check for prompts of the same text reads no
 * pages. A Codex thread's files read as one stream, as in a page. A line
 * that holds the word but does not parse, such as one above LINE_BYTES that
 * the grep cuts, comes with the text null: its prompt is unknown. `word`
 * must hold no whitespace, since the transcript escapes line breaks and
 * tabs. Null without a transcript.
 */
export async function promptsWith(
  agent: Agent,
  ssh: Ssh,
  word: string,
  signal?: AbortSignal,
): Promise<{ at: number; text: string | null }[] | null> {
  const file = await source(agent, ssh, signal);
  if (!file) return null;
  // As JSON stores it: with a backslash before a quote or a backslash.
  const stored = shellQuote(JSON.stringify(word).slice(1, -1));
  // Each found line comes as "<the file's start in the stream> <its line
  // number in the file>:<its offset in the file>:<line>".
  const grep = (path: string, start: number) =>
    `LC_ALL=C grep -a -n -b -F -e ${stored} -- ${path} | LC_ALL=C cut -b 1-${LINE_BYTES + 48} | sed 's/^/${start} /'`;
  const output = await runScript(
    file.find
      ? `${file.find}\n${grep('"$f"', 0)}`
      : file.parts.map((p) => grep(shellQuote(p.path), p.start)).join("\n"),
    ssh,
    signal,
    "searching prompts",
  );
  if (output === null) return null;
  // The prompts of each found line, or null for a line that does not parse.
  const hits = output.split("\n").flatMap((row) => {
    const match = /^(\d+) (\d+):(\d+):/.exec(row);
    if (!match) return [];
    const [, part, number, offset] = match.map(Number) as number[];
    const at = (part ?? 0) + (offset ?? 0);
    const text = row.slice(match[0].length);
    const { entries, line } = parseLine(file.parse, at, text, 0, undefined);
    const prompts =
      line === undefined
        ? null
        : entries.flatMap((e) => (e.kind === "prompt" ? [e.text] : []));
    return [{ at, part, number: number ?? 0, prompts }];
  });
  return hits.flatMap((hit): { at: number; text: string | null }[] => {
    if (hit.prompts) return hit.prompts.map((text) => ({ at: hit.at, text }));
    // Codex keeps a prompt's images in the line right before the prompt's
    // own line (see ImageLine), and that line is often above LINE_BYTES.
    // When the grep found the prompt's line, the cut line is part of it.
    const imageLine =
      file.format === "codex" &&
      hits.some(
        (next) =>
          next.part === hit.part &&
          next.number === hit.number + 1 &&
          !!next.prompts?.length,
      );
    return imageLine ? [] : [{ at: hit.at, text: null }];
  });
}

/**
 * What a task read keeps for the next read of the same agent: its transcript
 * file as `ls -i` names it (inode and path), the byte after the last complete
 * line that it read, and the task lines up to that byte.
 */
export type TaskLines = { file: string; end: number; text: string };

/**
 * Claude Code's or Antigravity's task list and background tasks (tasks.ts).
 * A grep on the agent's machine finds the lines of the transcript that name
 * them, and the fold reads all such lines since the transcript's start, since
 * a task can start long before its last update. For Claude it leaves out
 * records of API requests and of its queue, which repeat the conversation.
 * Null for other agents and without a transcript.
 *
 * With the lines `kept` from the last read of the same agent, the grep reads
 * only the bytes after them, unless the transcript is another file now, or
 * no longer has a line start there, as after a shrink: then it reads the
 * whole file again. Each read stops after the last complete line, so that
 * the next one starts at a line.
 */
export async function readTasks(
  agent: Agent,
  ssh: Ssh,
  kept?: TaskLines,
): Promise<{ tasks: Tasks; kept: TaskLines } | null> {
  const file = transcript(agent);
  const format = agent.conversation?.agent;
  if (!file || !format || !TASK_AGENTS.includes(format)) return null;
  const lines = format === "claude" ? TASK_LINES : ANTIGRAVITY_TASK_LINES;
  const patterns = lines.map((p) => `-e ${shellQuote(p)}`).join(" ");
  const skip =
    format === "claude"
      ? ` | LC_ALL=C grep -a -v -e '^{"type":"api-request-' -e '^{"type":"queue-operation"'`
      : "";
  const last =
    kept && isOffset(kept.end)
      ? `[ "$id" = ${shellQuote(kept.file)} ] && ${startsLine(kept.end)} && from=${kept.end}`
      : "";
  // The inode tells a replaced file from a grown one.
  const output = await runScript(
    `${file.find}
id=$(ls -i "$f")
size=$(wc -c < "$f")
bytes() { tail -c +$(($1 + 1)) "$f" | head -c "$2"; }
from=0
${last}
end=$size
# Stop before a line that the agent still writes.
[ "$end" -eq "$from" ] || [ -z "$(bytes $((end - 1)) 1)" ] ||
  end=$((end - $(bytes "$from" $((end - from)) | tail -n 1 | wc -c)))
printf '%s\\n%s %s\\n' "$id" "$from" "$end"
bytes "$from" $((end - from)) | LC_ALL=C grep -a -F ${patterns}${skip} | LC_ALL=C cut -b 1-${LINE_BYTES}`,
    ssh,
    undefined,
    "reading the tasks",
  );
  if (output === null) return null;
  const idEnd = output.indexOf("\n");
  const rangeEnd = output.indexOf("\n", idEnd + 1);
  const [from = -1, end = -1] = output
    .slice(idEnd + 1, rangeEnd)
    .split(" ")
    .map(Number);
  if (rangeEnd === -1 || !isOffset(from) || !isOffset(end))
    throw new Error("reading the tasks gave no byte range");
  const text =
    (from > 0 ? (kept?.text ?? "") : "") + output.slice(rangeEnd + 1);
  return {
    tasks: foldTasks(parseLines(text, format)),
    kept: { file: output.slice(0, idEnd), end, text },
  };
}

/** How much of a background task's output the page gets: its end. */
const OUTPUT_BYTES = 64 * 1024;

/**
 * The end of a background task's output, or null when its file is gone.
 * Claude names the file in the transcript (BackgroundTask.output), except for
 * a running monitor, where the read looks under Claude's temp folders: the
 * reading shell's and `/tmp`, which a runner's agent has since its unit sets
 * no TMPDIR. It looks in no nix shell's TMPDIR: a glob over /tmp/nix-shell.*
 * reads every such folder, which nix leaves behind by the ten thousand, and
 * took 7 s. Antigravity names `<data folder>/brain/<session>/.system_generated/tasks/<id>.log`
 * in the transcript, and with `session` the read also looks in both agy data
 * folders (`antigravityRoots`).
 */
// lessismore: a running monitor's output shows only from these temp folders.
// Revisit when an agent runs Claude with another TMPDIR.
export async function readTaskOutput(
  task: Pick<BackgroundTask, "id" | "output">,
  ssh: Ssh,
  signal?: AbortSignal,
  session?: ConversationRef,
): Promise<string | null> {
  const { id, output } = task;
  if (!TASK_ID.test(id)) return null;
  const named =
    output?.startsWith("/") &&
    !output.includes("/../") &&
    (output.endsWith(`/tasks/${id}.output`) ||
      output.endsWith(`/.system_generated/tasks/${id}.log`))
      ? shellQuote(output)
      : "";
  const agy =
    session?.agent === "antigravity" && !session.value.includes("/")
      ? antigravityRoots(session).map(
          (root) =>
            `${root}/brain/${shellQuote(session.value)}/.system_generated/tasks/${id}.log`,
        )
      : [];
  const found = `claude-$(id -u)/*/*/tasks/${id}.output`;
  const candidates = [
    named,
    ...agy,
    `"\${CLAUDE_CODE_TMPDIR:-\${TMPDIR:-/tmp}}"/${found}`,
    `/tmp/${found}`,
  ].filter(Boolean);
  const text = await runScript(
    `for f in ${candidates.join(" ")}; do
  [ -f "$f" ] && exec tail -c ${OUTPUT_BYTES} "$f"
done
exit 1`,
    ssh,
    signal,
    "reading the task's output",
  );
  // The cut can split a UTF-8 character; the decoder then shows one mark.
  return text;
}

/** Background task IDs, such as Claude's "bx5rh3rd2" or Antigravity's "task-11". They go into a shell script. */
export const TASK_ID = /^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/;

/**
 * Keys of the conversations whose transcript is gone on the machine, checked
 * in one batch script. Entries whose conversation has no transcript finder are
 * skipped.
 */
export async function missingTranscripts(
  checks: readonly { key: string; conversation: ConversationRef }[],
  ssh: Ssh,
  signal?: AbortSignal,
): Promise<string[]> {
  const found = checks.flatMap((c) => {
    const find = findTranscript(c.conversation);
    return find ? [{ key: c.key, find }] : [];
  });
  if (!found.length) return [];
  // Each lookup runs in a subshell, which exits with 1 when it finds no
  // file, and the script prints that exit code.
  const script = found.map((c) => `(\n${c.find}\n)\necho $?`).join("\n");
  const output = await runScript(
    script,
    ssh,
    signal,
    "checking closed transcripts",
  );
  const codes = output?.split("\n") ?? [];
  return found.flatMap((c, i) => (codes[i] === "1" ? [c.key] : []));
}

/**
 * The items of the lines in `text`, a part of a transcript in `format`, each
 * parsed without the line before it. A line that does not parse, such as a
 * cut one, gives none. Pi lines stay in file order so stats count every
 * billed branch, matching Claude Code and Pi's own session totals.
 */
export function parseLines(text: string, format: string): Item[] {
  const parse = PARSERS[format];
  if (!parse) return [];
  let lines: unknown[] = text.split("\n").flatMap((line) => {
    try {
      return [JSON.parse(line)];
    } catch {
      return []; // such as a cut line, or one the agent is still writing
    }
  });
  if (format === "antigravity") {
    lines = antigravityActiveWalk(lines as { step_index?: unknown }[]).active;
  }
  let previous: unknown;
  return lines.flatMap((line) => {
    try {
      const items = parse(line, previous);
      if (format === "antigravity" && isAntigravityPlanner(line)) {
        previous = line;
      }
      return items;
    } catch {
      return []; // the parsers trust the field types, and this one was wrong
    }
  });
}

/**
 * The head's first prompt and a bounded tail, with offsets for the shared
 * history walk. `tail` bounds the tail's bytes, and `head: false` skips the
 * head, for a read that needs only the newest items.
 */
export async function summaryItems(
  agent: Agent,
  ssh: Ssh,
  signal?: AbortSignal,
  {
    tail: tailBytes = TAIL_BYTES,
    head: withHead = true,
    what = "reading the summary tail",
  } = {},
): Promise<{
  first: Item | undefined;
  recent: (Item & { at: number; n: number })[];
} | null> {
  const file = await source(agent, ssh, signal);
  if (!file) return null;
  const patterns =
    file.format === "codex"
      ? [...CODEX_LINES, '"type":"session_meta"']
      : file.format === "grok"
        ? GROK_LINES
        : null;
  const filter = patterns
    ? ` | LC_ALL=C grep -a -F ${patterns.map((p) => `-e ${shellQuote(p)}`).join(" ")}`
    : "";
  const numbered = "LC_ALL=C grep -a -b ''";
  const head = withHead
    ? `bytes 0 "$size" | ${numbered}${filter} | head -c 256000`
    : "";
  // Claude's records of API requests fill a fifth of a tail and make no
  // items. They have no uuid, so the history walk needs none of them.
  const skip =
    file.format === "claude"
      ? ` | LC_ALL=C grep -a -v '^[0-9]*:{"type":"api-request'`
      : "";
  // A leading blank row survives an uncut tail. Otherwise, discard the cut
  // first row, whose offset may be incomplete even when its JSON is whole.
  const tail = patterns
    ? `{ echo; bytes 0 "$size" | ${numbered}${filter}; } | tail -c ${tailBytes + 1} | sed '1d'`
    : `bytes "$start" "$((size - start))" | ${numbered}${skip}`;
  const text = await runScript(
    `${sourceScript(file)}
start=$((size > ${tailBytes} ? size - ${tailBytes} : 0))
echo "$size $base $start"
${head}
echo
echo '--- tail ---'
${tail} | LC_ALL=C cut -b 1-${LINE_BYTES + 32}`,
    ssh,
    signal,
    what,
  );
  if (text === null) return null;
  const header = text.indexOf("\n");
  const [size = 0, base = 0, start = 0] = text
    .slice(0, header)
    .split(" ")
    .map(Number);
  file.size = size;
  file.base = base;
  const split = text.indexOf("\n--- tail ---\n");
  // lessismore: the head's first prompt may have been dropped by a rewind.
  // Revisit when summaries need the active first prompt as well as the active tail.
  const first = text
    .slice(header + 1, split)
    .split("\n")
    .flatMap(
      (row) =>
        parseLine(file.parse, 0, row.slice(row.indexOf(":") + 1), 0, undefined)
          .items,
    )
    .find((item) => item.kind === "prompt");
  // No entry before the tail participates in its excerpt. The first line
  // therefore needs no predecessor read; later lines share the page's reader.
  const reader = await branchReader(file, base, ssh, signal);
  const items: (Item & { at: number; n: number })[] = [];
  const rows = text.slice(split + "\n--- tail ---\n".length).split("\n");
  for (const row of rows) {
    const colon = row.indexOf(":");
    if (colon < 0 || !/^\d+$/.test(row.slice(0, colon))) continue;
    const offset = Number(row.slice(0, colon));
    // The line that the tail cut starts at its offset 0.
    if (!patterns && start > 0 && offset === 0) continue;
    const at = offset + (patterns ? 0 : start);
    const parsed = await reader(at, row.slice(colon + 1), 0);
    // Number before filtering so links agree with the conversation page.
    let n = 0;
    for (const item of parsed.items) {
      const index = isShown(item) ? n++ : -1;
      if (["prompt", "reply", "usage", "rewind", "divider"].includes(item.kind))
        items.push({ ...item, at, n: index });
    }
  }
  return {
    first,
    recent: items,
  };
}

/** How many raw bytes before a cursor its check digests. */
export const CURSOR_CHECK_BYTES = 64;
const EMPTY_BYTES = new Uint8Array(0);
const LF = new Uint8Array([10]);

/** Digest of the up-to-64 raw bytes before a cursor, as 16 lowercase hex digits. */
export function cursorCheck(bytes: Uint8Array): string {
  return digest(Buffer.from(bytes).toString("hex"));
}

/** Appends `added` to `prev`, keeping at most the last CURSOR_CHECK_BYTES bytes. */
function appendTail(prev: Uint8Array, added: Uint8Array): Uint8Array {
  if (added.length === 0) return prev;
  if (added.length >= CURSOR_CHECK_BYTES) {
    // Copy so the rolling buffer does not retain a larger stream chunk.
    return Uint8Array.from(added.subarray(added.length - CURSOR_CHECK_BYTES));
  }
  const keep = Math.min(prev.length, CURSOR_CHECK_BYTES - added.length);
  const out = new Uint8Array(keep + added.length);
  out.set(prev.subarray(prev.length - keep), 0);
  out.set(added, keep);
  return out;
}

/**
 * Verifies on the file's own machine that `path` still has `initialIno`, is at
 * least `endOffset` bytes long, and matches the rolling up-to-64 byte tails at
 * both `startOffset` and `endOffset` (in the file's own byte coordinates).
 * Catches tail's byte-0 replay on truncation, in-place rewrites, and
 * truncate-and-regrow past the old end even when O_TRUNC and write coalesce.
 */
function verifyLocalFile(
  path: string,
  initialIno: number | undefined,
  startOffset: number,
  startTail: Uint8Array,
  endOffset: number,
  endTail: Uint8Array,
): string | null {
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch {
    return "no transcript";
  }
  const matchesAt = (fileEnd: number, expected: Uint8Array) => {
    const len = Math.min(fileEnd, expected.length);
    if (len <= 0) return true;
    const buf = Buffer.allocUnsafe(len);
    return (
      readSync(fd, buf, 0, len, fileEnd - len) === len &&
      buf.equals(expected.subarray(expected.length - len))
    );
  };
  try {
    const st = fstatSync(fd);
    if (initialIno !== undefined && st.ino !== initialIno)
      return "transcript file was replaced";
    if (st.size < endOffset) return "transcript file was truncated";
    if (!matchesAt(startOffset, startTail) || !matchesAt(endOffset, endTail))
      return "transcript file was truncated";
    return null;
  } finally {
    closeSync(fd);
  }
}

/**
 * Follows the transcript from byte `from`, a line start. Calls `onEntries`
 * with the clipped entries of each batch of new complete lines, the byte
 * offset after them, and a short digest of the up-to-64 raw bytes before that
 * offset. Calls `onEntries([], from, check)` once at the start so even a
 * cursor right after a page carries a check. When `expectedCheck` is given and
 * disagrees with the bytes before `from`, ends `fresh` without emitting
 * entries. A newer, replaced, or truncated transcript file ends the follower,
 * which checks every `lookEvery` seconds (shorter only in tests).
 */
export function follow(
  agent: Agent,
  ssh: Ssh,
  from: number,
  onEntries: (entries: Entry[], end: number, check?: string) => void,
  chain?: readonly string[],
  lookEvery = 3,
  expectedCheck?: string,
): Follower {
  if (!isOffset(from)) throw new Error(`not a byte offset: ${from}`);
  const controller = new AbortController();
  let proc: Bun.Subprocess<Blob, "pipe", "pipe"> | undefined;
  const ended = (async () => {
    try {
      const file = await source(agent, ssh, controller.signal);
      if (!file) return { reason: "no transcript", fresh: true };
      if (controller.signal.aborted) return { reason: "stopped", fresh: false };
      if (chain && !chain.every((part, i) => file.chain?.[i] === part)) {
        return {
          reason: "Codex history was replaced",
          fresh: true,
          restart: true,
        };
      }
      const find = findFile(agent);
      if (!find) return { reason: "no transcript", fresh: true };
      const last = file.parts.at(-1);
      // Base files no longer grow. Send their remaining bytes, then let
      // `tail -f` follow the newest file descriptor (not `-F`, which would
      // reopen a replaced file by name and stream from byte 0). The watch loop
      // checks for a newer file, a replaced inode, or a shrunk file.
      const liveFile = last ? shellQuote(last.path) : '"$f"';
      const liveFrom = last ? String(last.size + 1) : "$((size + 1))";
      const liveSize = last ? String(last.size) : "$((size + 0))";
      const checkStart = Math.max(0, from - CURSOR_CHECK_BYTES);
      const checkLen = from - checkStart;
      const readCheck =
        checkLen > 0
          ? `check_hex=$(bytes ${checkStart} ${checkLen} | od -An -tx1 -v | tr -d ' \\n\\t')`
          : "check_hex=''";
      const watch = `tail_pid=''
sleep_pid=''
trap 'kill \${tail_pid:+"$tail_pid"} \${sleep_pid:+"$sleep_pid"} 2>/dev/null; [ -n "$tail_pid" ] && wait "$tail_pid" 2>/dev/null' EXIT
trap 'exit 0' HUP INT TERM
LC_ALL=C tail -c +${liveFrom} -f --pid=$$ "$followed" &
tail_pid=$!
while kill -0 "$tail_pid" 2>/dev/null; do
  kill -0 "$PPID" 2>/dev/null || exit 0
  ${find}
  [ "$f" = "$followed" ] || exit 4
  [ "$(ls -i "$followed" 2>/dev/null)" = "$followed_id" ] || exit 5
  cur_size=$(wc -c < "$followed" 2>/dev/null) || exit 5
  cur_size=$((cur_size + 0))
  [ "$cur_size" -ge "$max_size" ] || exit 6
  max_size=$cur_size
  sleep ${lookEvery} >/dev/null 2>&1 & sleep_pid=$!
  wait "$sleep_pid"
  sleep_pid=''
done
wait "$tail_pid"`;
      // The first new call compares with the active call before `from`.
      const misses = await seedCalls(file, from, ssh, controller.signal);
      if (controller.signal.aborted) return { reason: "stopped", fresh: false };
      const script = `${sourceScript(file)}
${startsLine(from)} || exit 2
followed=${liveFile}
followed_id=$(ls -i "$followed" 2>/dev/null) || exit 1
max_size=${liveSize}
cur_size=$(wc -c < "$followed" 2>/dev/null) || exit 1
[ "$((cur_size + 0))" -ge "$max_size" ] || exit 6
${readCheck}
printf '%s\\t%s\\t%s\\t%s\\n' "$size" "$base" "$check_hex" "$followed"
bytes ${from} "$((size - ${from}))"
${watch}`;
      const machine = ssh?.at(-1) ?? "local";
      const started = performance.now();
      proc = Bun.spawn([...(ssh ?? []), "sh", "-s"], {
        stdin: new Blob([script]),
        stdout: "pipe",
        stderr: "pipe",
      });
      countTraffic(
        machine,
        "following the transcript",
        Buffer.byteLength(script),
        0,
        0,
        1,
      );
      const running = proc;
      const stderr = new Response(running.stderr).text().then((text) => {
        const len = Buffer.byteLength(text);
        if (len > 0)
          countTraffic(machine, "following the transcript", 0, len, 0, 0);
        return text;
      });
      let offset = from;
      let reader: Awaited<ReturnType<typeof branchReader>> | undefined;
      let tail: Uint8Array = EMPTY_BYTES;
      let lineTail: Uint8Array = EMPTY_BYTES;
      let followedPath = "";
      let initialIno: number | undefined;
      let invalidated: string | null = null;
      let kept: Uint8Array[] = [];
      let bytes = 0;
      try {
        for await (const chunk of running.stdout) {
          countTraffic(
            machine,
            "following the transcript",
            0,
            chunk.byteLength,
            0,
            0,
          );
          const entries: Entry[] = [];
          const batch: { line: unknown; entries: Entry[] }[] = [];
          const batchStart = offset;
          let startTail = tail;
          let start = 0;
          for (;;) {
            const newline = chunk.indexOf(10, start);
            const part = chunk.subarray(
              start,
              newline === -1 ? undefined : newline,
            );
            if (bytes < LINE_BYTES)
              kept.push(part.subarray(0, LINE_BYTES - bytes));
            lineTail = appendTail(lineTail, part);
            bytes += part.length;
            if (newline === -1) break;
            const text = Buffer.concat(kept).toString();
            if (!reader) {
              const [sizeText = "0", baseText = "0", checkHex = "", path = ""] =
                text.split("\t");
              file.size = Number(sizeText);
              file.base = Number(baseText);
              followedPath = path;
              const initialTail = checkHex
                ? Uint8Array.from(Buffer.from(checkHex, "hex"))
                : EMPTY_BYTES;
              if (initialTail.length !== checkLen) {
                invalidated = "transcript file was truncated";
                running.kill();
                break;
              }
              const initialCheck = cursorCheck(initialTail);
              if (
                expectedCheck !== undefined &&
                initialCheck !== expectedCheck
              ) {
                invalidated = "cursor check failed";
                running.kill();
                break;
              }
              if (ssh === null && followedPath) {
                let fd: number;
                try {
                  fd = openSync(followedPath, "r");
                } catch {
                  invalidated = "no transcript";
                  running.kill();
                  break;
                }
                try {
                  initialIno = fstatSync(fd).ino;
                } finally {
                  closeSync(fd);
                }
              }
              tail = initialTail;
              startTail = initialTail;
              reader = await branchReader(file, from, ssh, controller.signal);
              if (controller.signal.aborted) break;
              onEntries([], from, initialCheck);
            } else {
              const parsed = await reader(offset, text, bytes);
              const clipped = parsed.entries.map(clip);
              // A divider can name an earlier line, which the page sorts it before.
              entries.push(
                ...missDividers(misses, offset, parsed.items),
                ...clipped,
              );
              batch.push({ line: parsed.line, entries: clipped });
              offset += bytes + 1;
              tail = appendTail(appendTail(tail, lineTail), LF);
            }
            kept = [];
            lineTail = EMPTY_BYTES;
            bytes = 0;
            start = newline + 1;
          }
          if (invalidated || controller.signal.aborted) break;
          if (offset > batchStart && ssh === null && followedPath) {
            const baseStart = last ? last.start : 0;
            const localProblem = verifyLocalFile(
              followedPath,
              initialIno,
              batchStart - baseStart,
              startTail,
              offset - baseStart,
              tail,
            );
            if (localProblem) {
              invalidated = localProblem;
              running.kill();
              break;
            }
          }
          if (entries.length) {
            await loadAntigravityImages(file, batch, ssh, controller.signal, {
              maxBytes: LINE_BYTES,
              defer: true,
            });
            if (controller.signal.aborted) break;
            onEntries(entries, offset, cursorCheck(tail));
          }
        }
        const code = await running.exited;
        if (controller.signal.aborted)
          return { reason: "stopped", fresh: false };
        if (invalidated) return { reason: invalidated, fresh: true };
        if (code === 4)
          return last
            ? {
                reason: "Codex rollout changed",
                fresh: false,
                restart: true,
                chain: file.chain,
              }
            : // The other session's file has offsets of its own.
              {
                reason: "Claude changed sessions",
                fresh: true,
                restart: true,
              };
        if (code === 5)
          return { reason: "transcript file was replaced", fresh: true };
        if (code === 6)
          return { reason: "transcript file was truncated", fresh: true };
        if (code === 1) return { reason: "no transcript", fresh: true };
        if (code === 2)
          return { reason: `byte ${from} does not start a line`, fresh: true };
        return {
          reason: `following the transcript ended (${code}): ${(await stderr).trim()}`,
          fresh: false,
        };
      } finally {
        countTraffic(
          machine,
          "following the transcript",
          0,
          0,
          Math.round(performance.now() - started),
          0,
        );
      }
    } catch (error) {
      proc?.kill();
      return {
        reason: controller.signal.aborted ? "stopped" : String(error),
        fresh: false,
      };
    }
  })();
  return {
    ended,
    stop() {
      controller.abort();
      proc?.kill();
    },
  };
}

/**
 * Fills the external image files that Antigravity transcript lines name in
 * `media` (and offloaded MCP step resources), in one script on the agent's
 * machine. Only validated files inside the conversation's brain folder are
 * read, and symlinks are skipped. On pages and live updates (`defer: true`),
 * an entry whose shown images exceed `maxBytes` or the page's remaining
 * `pageBytes` budget keeps its size and count in `imageLine`, to load on a
 * click via lineEntries (`maxBytes: ENTRY_BYTES`). Unsupported image types
 * and images above ENTRY_BYTES carry `data: null`.
 */
export async function loadAntigravityImages(
  file: Source,
  lines: { line: unknown; entries: Entry[] }[],
  ssh: Ssh,
  signal: AbortSignal | undefined,
  options: { maxBytes: number; pageBytes?: number; defer: boolean },
): Promise<void> {
  if (file.format !== "antigravity" || !file.find) return;
  const targets: {
    entry: Extract<Entry, { kind: "prompt" | "result" }>;
    refs: MediaRef[];
  }[] = [];
  for (const { line, entries } of lines) {
    const refs = antigravityMedia(line);
    if (!refs.length) continue;
    const entry = entries.find(
      (e): e is Extract<Entry, { kind: "prompt" | "result" }> =>
        e.kind === "prompt" || e.kind === "result",
    );
    if (entry) targets.push({ entry, refs });
  }
  if (!targets.length) return;

  // Walk newest first so the newest entries on a page win the page budget.
  const blocks: string[] = [];
  for (let i = targets.length - 1; i >= 0; i--) {
    const { refs } = targets[i] as {
      entry: Extract<Entry, { kind: "prompt" | "result" }>;
      refs: MediaRef[];
    };
    const checks: string[] = [];
    const emits: string[] = [];
    for (const [k, ref] of refs.entries()) {
      const p = `"$brain"/${shellQuote(ref.path)}`;
      const shown = IMAGE_TYPES.has(ref.mime);
      checks.push(
        `s_${k}=-1\nif [ -f ${p} ] && [ ! -L ${p} ] && [ -r ${p} ]; then\n  s_${k}=$(($(wc -c < ${p}) + 0))${shown ? `\n  [ "$s_${k}" -gt 0 ] && total=$((total + s_${k}))` : ""}\nfi`,
      );
      if (shown) {
        emits.push(
          `if [ "$s_${k}" -gt 0 ]; then\n  if [ "$load" -eq 1 ]; then\n    printf '%s\\t%s\\t%s\\t' ${i} ${k} "$s_${k}"\n    base64 < ${p} | tr -d '\\n\\r'\n    printf '\\n'\n  else\n    printf '%s\\t%s\\t%s\\t\\n' ${i} ${k} "$s_${k}"\n  fi\nfi`,
        );
      } else {
        emits.push(
          `if [ "$s_${k}" -gt 0 ]; then\n  printf '%s\\t%s\\t%s\\t\\n' ${i} ${k} "$s_${k}"\nfi`,
        );
      }
    }
    const budgetCheck =
      options.pageBytes === undefined ? "" : ' && [ "$total" -le "$budget" ]';
    const budgetSub =
      options.pageBytes === undefined ? "" : "\n  budget=$((budget - total))";
    blocks.push(
      `total=0\n${checks.join("\n")}\nload=0\nif [ "$total" -gt 0 ] && [ "$total" -le ${options.maxBytes} ]${budgetCheck}; then\n  load=1${budgetSub}\nfi\n${emits.join("\n")}`,
    );
  }

  const script = `${file.find}
brain=\${f%/.system_generated/logs/transcript_full.jsonl}
${options.pageBytes === undefined ? "" : `budget=${options.pageBytes}`}
${blocks.join("\n")}
:`;

  const output = await runScript(script, ssh, signal, "reading images");
  if (!output) return;

  const loaded = new Map<string, { bytes: number; data: string }>();
  for (const row of output.split("\n")) {
    if (!row) continue;
    const t1 = row.indexOf("\t");
    const t2 = row.indexOf("\t", t1 + 1);
    const t3 = row.indexOf("\t", t2 + 1);
    if (t1 < 0 || t2 < 0 || t3 < 0) continue;
    const key = `${row.slice(0, t1)}:${row.slice(t1 + 1, t2)}`;
    const bytes = Number(row.slice(t2 + 1, t3));
    if (!Number.isFinite(bytes) || bytes <= 0) continue;
    loaded.set(key, { bytes, data: row.slice(t3 + 1) });
  }

  for (const [i, { entry, refs }] of targets.entries()) {
    const images: Image[] = [];
    let deferredBytes = 0;
    let deferredCount = 0;
    for (const [k, ref] of refs.entries()) {
      const got = loaded.get(`${i}:${k}`);
      if (!got) continue;
      if (got.data) {
        images.push(image(ref.mime, got.data));
      } else if (options.defer && IMAGE_TYPES.has(ref.mime)) {
        deferredBytes += got.bytes;
        deferredCount += 1;
      } else {
        images.push({ mime: ref.mime, bytes: got.bytes, data: null });
      }
    }
    entry.images = images;
    if (deferredCount > 0) {
      entry.imageLine = { bytes: deferredBytes, count: deferredCount };
    }
  }
}

/**
 * The entries of the line at byte `at` of `bytes` bytes, and the parsed line,
 * which the next line's parse gets as `previous`. A line above LINE_BYTES
 * arrives cut, so it becomes a large item, and the next line gets that.
 */
export function parseLine(
  parse: Parse,
  at: number,
  text: string,
  bytes: number,
  previous: unknown,
): { entries: Entry[]; items: Item[]; line: unknown } {
  // lessismore: a cut line is no tool result to the branch reader, so a
  // Claude rewind to the call of a result above 1 MB shows on the page and
  // in a follower as a cache miss, where the stats' read sees the rewind.
  // Revisit when such a rewind shows up in a real session.
  if (bytes > LINE_BYTES) {
    const large = { ...largeItem(text, bytes), at, n: 0 };
    return { entries: [large], items: [], line: large };
  }
  let line: unknown;
  let items: Item[];
  try {
    line = JSON.parse(text);
    // The parsers trust the field types that the agents write. A line with
    // a wrong type counts as a line that does not parse.
    items = parse(line, previous, at);
  } catch {
    return { entries: [], items: [], line: undefined }; // such as a line a crash left
  }
  const shown = items.filter(isShown);
  return { entries: shown.map((item, n) => ({ ...item, at, n })), items, line };
}

/**
 * Whether the dashboard reads the agent's transcript: it knows the format,
 * and the session reference passes the check. The file may not exist yet,
 * as Claude writes it only at the first prompt.
 */
export function readsTranscript(agent: Agent): boolean {
  return transcript(agent) !== null;
}

/**
 * Script lines that set `$f` to the agent's (or subagent's) newest transcript
 * file without computing `$base`, for the follower's watch loop.
 */
function findFile(agent: Agent): string | null {
  const session = agent.conversation;
  const find = session && findTranscript(session);
  if (!session || !find) return null;
  if (agent.subagent === undefined) return find;
  const findChild = findSubagent(session);
  if (!SUBAGENT_ID.test(agent.subagent) || !findChild) return null;
  return `${find}\nid=${shellQuote(agent.subagent)}\n${findChild}`;
}

/**
 * The agent's transcript, or with `subagent` set, that subagent's: the
 * script lines that set $f to its newest file and $base to the byte offset
 * where its conversation starts, or exit with 1 without one and 3 when it
 * cannot be read, and the parser of its lines. Null for an agent whose
 * transcript the dashboard does not read, and for a subagent ID that fails
 * SUBAGENT_ID.
 */
export function transcript(
  agent: Agent,
): { find: string; parse: Parse } | null {
  const session = agent.conversation;
  const parse = session && PARSERS[session.agent];
  const find = session && findTranscript(session);
  if (!session || !parse || !find) return null;
  const { subagent, own } = agent;
  if (own && !isOffset(own.start)) return null;
  if (subagent === undefined)
    return { find: `${find}\nbase=${own?.start ?? 0}`, parse };
  const findChild = findSubagent(session);
  if (!SUBAGENT_ID.test(subagent) || !findChild) return null;
  return {
    find: `${find}\nid=${shellQuote(subagent)}\n${findChild}\n${subagentBase(session.agent)}`,
    parse,
  };
}

/** A subagent ID: no "/" and no ".", so it cannot leave the folder a script puts it in. */
export const SUBAGENT_ID = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * The script lines that set $f to the newest transcript file of `session`,
 * or exit with 1, or with 3 when the user cannot read it. Null when the
 * session reference fails the check, or when an ID names no place the
 * dashboard knows. A Grok session is a folder of files: the readers read
 * its updates.jsonl.
 */
export function findTranscript(session: ConversationRef): string | null {
  const paths = transcriptPaths(session);
  if (!paths.length) return null;
  return newest(paths, session.agent === "codex");
}

/**
 * The paths or globs of the session's transcript files, as shell words.
 * None when the session reference fails the check, or when an ID names no
 * place the dashboard knows.
 */
export function transcriptPaths(session: ConversationRef): string[] {
  // A harness reports its own session reference, so check it: a path must be
  // an absolute transcript path, and an ID must not leave its folder.
  const { kind, value } = session;
  if (kind === "path") {
    return value.startsWith("/") && value.endsWith(".jsonl")
      ? [shellQuote(value)]
      : [];
  }
  // Pi reports a path instead of an ID.
  return value.includes("/") ? [] : idPaths(session, shellQuote(value));
}

/**
 * The script lines that set $f to the transcript of the agent's subagent
 * whose ID is in $id, or exit with 1 when the agent has no such subagent,
 * and with 3 when the user cannot read it. They run after the agent's own
 * find lines, which set $f to the agent's transcript. Each format checks
 * that the file belongs to the agent: Claude and Grok by its place, Codex,
 * Pi, and Antigravity by the parent that the file's first line names. Null
 * for a format without subagents. See BRIEF.org, "Agent conversation page",
 * Subagents.
 */
export function findSubagent(session: ConversationRef): string | null {
  // The JSON of a field in the child's first line that names the parent.
  const names = (key: string) =>
    shellQuote(`"${key}":${JSON.stringify(session.value)}`);
  switch (session.agent) {
    case "claude":
      return newest([`"\${f%.jsonl}/subagents/agent-$id.jsonl"`]);
    case "codex":
      // lessismore: Codex reports a thread ID. With a path, no child passes
      // the check. Revisit when Codex reports a path.
      return `${newest(idPaths(session, '"$id"'), true)}
head -c 2048 "$f" | grep -q -F ${names("parent_thread_id")} || exit 1`;
    case "pi":
      // A child's file name ends in its ID.
      return `${newest([`${shellQuote(piSessionsRoot(session.value))}/*/*_"$id".jsonl`])}
head -n 1 "$f" | grep -q -F ${names("parentSession")} || exit 1`;
    case "grok":
      return `[ -f "\${f%/*}/subagents/$id/meta.json" ] || exit 1
${newest(idPaths(session, '"$id"'))}`;
    case "antigravity":
      return `${newest(idPaths(session, '"$id"'))}
head -n 1 "$f" | head -c 2048 | grep -q -F ${shellQuote(`sender=${session.value} priority=`)} || exit 1`;
    default:
      return null;
  }
}

/**
 * The folder of all Pi session folders, from the path of one session. Pi
 * keeps each session in the folder of its cwd, one level below this one,
 * so a child sits under the same root as its parent, though maybe in
 * another cwd's folder.
 */
export function piSessionsRoot(path: string): string {
  return path.split("/").slice(0, -2).join("/");
}

/**
 * The context windows of all Pi models (`<provider>/<id>`) from Pi's model
 * catalog on the agent's machine. The catalog sits in Pi's agent folder,
 * above its sessions folder.
 */
export async function piContextWindows(
  sessionPath: string,
  ssh: Ssh,
  signal?: AbortSignal,
): Promise<Map<string, number>> {
  const folder = piSessionsRoot(sessionPath).split("/").slice(0, -1).join("/");
  const file = shellQuote(`${folder}/models-store.json`);
  // lessismore: reads the whole catalog, 600 kB, at each read. Revisit when
  // reads of Pi agents on remote machines get slow.
  const text = await runScript(
    `cat ${file} 2>/dev/null || exit 1`,
    ssh,
    signal,
    "reading Pi's model catalog",
  );
  const windows = new Map<string, number>();
  if (text === null) return windows;
  type Catalog = Record<
    string,
    { models?: { id?: unknown; contextWindow?: unknown }[] }
  >;
  try {
    for (const [provider, { models }] of Object.entries(
      JSON.parse(text) as Catalog,
    )) {
      for (const m of models ?? []) {
        if (
          typeof m.id === "string" &&
          typeof m.contextWindow === "number" &&
          m.contextWindow > 0
        ) {
          windows.set(`${provider}/${m.id}`, m.contextWindow);
        }
      }
    }
  } catch {
    // A catalog that does not fit this shape gives no windows.
  }
  return windows;
}

/**
 * The context window of a Pi model, `<provider>/<id>`, from Pi's model
 * catalog on the agent's machine, or null when the catalog does not list
 * it.
 */
export async function piContextWindow(
  sessionPath: string,
  model: string,
  ssh: Ssh,
  signal?: AbortSignal,
): Promise<number | null> {
  return (await piContextWindows(sessionPath, ssh, signal)).get(model) ?? null;
}

/** The text of the line where a Codex child's own conversation starts (subagentBase). */
export const CODEX_CHILD_START = '"type":"inter_agent_communication_metadata"';
/** The text of the line where a Claude fork's own conversation starts, and what its meta file says of a fork (subagentBase). */
export const CLAUDE_FORK_START = '"text":"<fork-boilerplate>';
export const CLAUDE_FORK = '"isFork": *true';

/**
 * The script lines that set $base to the byte offset where the subagent's
 * own conversation starts in $f. Some subagents start with a copy of
 * another agent's history:
 *
 * - A Codex child, with its parent's. Its own part starts at its first
 *   inter_agent_communication_metadata line.
 * - A Claude fork of a subagent, with that subagent's history. Every fork
 *   starts with its parent's Agent call. A fork's own part starts at its
 *   first prompt, which opens with the fork boilerplate. Its meta file
 *   marks it as a fork, so other subagents' files are not searched.
 *
 * The lines sat at most 3.9 MB in, so each search stops at 16 MB.
 */
export function subagentBase(agent: string): string {
  const firstLine = (text: string) =>
    `base=$(head -c ${16 * MB} "$f" | LC_ALL=C grep -a -b -m 1 -F ${shellQuote(text)} | cut -d : -f 1)`;
  switch (agent) {
    case "codex":
      return `${firstLine(CODEX_CHILD_START)}
base=\${base:-0}`;
    case "claude":
      return `if grep -q -E ${shellQuote(CLAUDE_FORK)} "\${f%.jsonl}.meta.json" 2>/dev/null; then
${firstLine(CLAUDE_FORK_START)}
fi
base=\${base:-0}`;
    default:
      return "base=0";
  }
}

/**
 * The globs of the transcript of a session of the harness `session.agent`
 * whose ID is the shell word `id`, in its config folder. None for a format
 * without IDs.
 */
function idPaths(session: ConversationRef, id: string): string[] {
  const folder = configFolder(session);
  switch (session.agent) {
    case "claude":
      return [`${folder}/projects/*/${id}.jsonl`];
    case "codex":
      return [
        `${folder}/sessions/*/*/*/rollout-*-${id}.jsonl`,
        `${folder}/sessions/*/*/*/rollout-*-${id}_*.jsonl`,
        `${folder}/archived_sessions/rollout-*-${id}.jsonl`,
        `${folder}/archived_sessions/rollout-*-${id}_*.jsonl`,
      ];
    case "grok":
      return [`${folder}/sessions/*/${id}/updates.jsonl`];
    case "antigravity":
      return antigravityRoots(session).map(
        (root) =>
          `${root}/brain/${id}/.system_generated/logs/transcript_full.jsonl`,
      );
    case "pi":
      // A Pi agent names its session by the file, but a resume by ID finds
      // the file by the ID at the end of its name (src/server/start.ts).
      return [`${folder}/sessions/*/*_${id}.jsonl`];
    default:
      return [];
  }
}

/**
 * The agy data folders for an Antigravity session, as shell words: the
 * record's own data folder, and agy's default `antigravity-cli` folder under
 * a Gemini folder from before per-agent folders (src/runner/antigravity.ts).
 */
function antigravityRoots(session: ConversationRef): string[] {
  const folder = configFolder(session);
  return [folder, `${folder}/antigravity-cli`];
}

/** The variable that moves each harness's config folder, which a profile can set. */
export const CONFIG_VARIABLES: Record<string, string> = {
  claude: "CLAUDE_CONFIG_DIR",
  codex: "CODEX_HOME",
  pi: "PI_CODING_AGENT_DIR",
};

/** Each harness's config folder in the home folder, where a terminal's agent keeps its files. */
const DEFAULT_FOLDERS: Record<string, string> = {
  claude: "~/.claude",
  codex: "~/.codex",
  pi: "~/.pi/agent",
  grok: "~/.grok",
  antigravity: "~/.gemini",
};

/**
 * The folder in which the session's harness keeps its files on the agent's
 * machine, as a shell word for a script there: the config folder that a
 * runner's agent names with its conversation, or else the harness's default.
 * Every reader of a harness's files starts from here.
 * lessismore: an agent whose conversation names no config folder, as those
 * that moved from Herdr, gets the default, also when its program ran with
 * CLAUDE_CONFIG_DIR, CODEX_HOME, or GROK_HOME. Revisit when such an agent's
 * transcript goes missing.
 */
export function configFolder(session: {
  agent: string;
  configDir?: string;
}): string {
  const { agent, configDir } = session;
  if (configDir?.startsWith("/")) return shellQuote(configDir);
  return DEFAULT_FOLDERS[agent] ?? "~";
}

/**
 * The script lines that set $f to the newest file of `paths`, or to what the
 * script lines `fallback` set without one, or exit with 1 without either and
 * 3 when it cannot be read.
 */
function newest(paths: string[], rollout = false): string {
  // Rollout names carry their creation time. A copy or equal mtimes must
  // not make the reader switch back to an older file of the thread.
  const list = rollout
    ? `for candidate in ${paths.join(" ")}; do [ ! -f "$candidate" ] || printf '%s\\t%s\\n' "\${candidate##*/}" "$candidate"; done | sort -r | cut -f 2-`
    : `ls -t ${paths.join(" ")} 2>/dev/null`;
  return `f=$(${list} | head -n 1)
[ -n "$f" ] || exit 1
[ -r "$f" ] || { echo "cannot read $f" >&2; exit 3; }`;
}

/**
 * A script that got no answer: SSH could not reach the machine, or the
 * script ran past its deadline, as on a machine that sleeps or went away.
 */
export class NoAnswer extends Error {}

/**
 * Runs a transcript script here, or on a remote machine through `ssh`, and
 * returns its output. The script exits with 1 when it finds no transcript:
 * then the answer is null. The server's check of a new workspace's folder,
 * and its save of a prompt's images, run their scripts here too, and name
 * them in `what` for the errors. It throws NoAnswer when the machine gave
 * none.
 */
export async function runScript(
  script: string,
  ssh: Ssh,
  signal?: AbortSignal,
  what = "reading the transcript",
  timeout = READ_TIMEOUT_MS,
): Promise<string | null> {
  signal?.throwIfAborted();
  const machine = ssh?.at(-1) ?? "local";
  const sent = Buffer.byteLength(script);
  const started = performance.now();
  const proc = Bun.spawn([...(ssh ?? []), "sh", "-s"], {
    stdin: new Blob([script]),
    stdout: "pipe",
    stderr: "pipe",
  });
  // A stuck command would otherwise hold a refresh slot or a request for
  // good. Every wait races `late`: after a kill, a child of `sh`, or the
  // shared SSH master of a remote machine, can keep the pipes open. The
  // finally drops the timer and the listener: while either lives, it holds
  // `late`, whose races hold the output.
  const { promise: late, reject } = Promise.withResolvers<never>();
  const stop = () => {
    proc.kill();
    reject(
      new NoAnswer(
        `${what} took more than ${timeout / 1000} s, or the server stopped`,
      ),
    );
  };
  // Bun's timers run on CLOCK_MONOTONIC, which on macOS counts time asleep:
  // a Mac that slept past the deadline fires it as it wakes, while the
  // command had no time to answer. A deadline that fires that late gives
  // the command a new one instead.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const arm = () => {
    const due = Date.now() + timeout;
    timer = setTimeout(
      () => (Date.now() - due > ASLEEP_MS ? arm() : stop()),
      timeout,
    );
  };
  arm();
  signal?.addEventListener("abort", stop);
  let received = 0;
  try {
    const output = Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    const [text, stderr] = await Promise.race([output, late]);
    received = Buffer.byteLength(text) + Buffer.byteLength(stderr);
    const code = await Promise.race([proc.exited, late]);
    if (code === 1) return null;
    if (code !== 0) {
      const message = `${what} failed (${code}): ${stderr.trim()}`;
      // ssh ends with 255 when it cannot reach the machine.
      throw ssh && code === 255 ? new NoAnswer(message) : new Error(message);
    }
    return text;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", stop);
    countTraffic(
      machine,
      what,
      sent,
      received,
      Math.round(performance.now() - started),
    );
  }
}

export const READ_TIMEOUT_MS = 30_000;
/** How late a deadline fires when the machine slept through it. A busy event loop runs timers well within this. */
const ASLEEP_MS = 5_000;

export function shellQuote(s: string): string {
  return `'${s.replaceAll("'", `'\\''`)}'`;
}

/**
 * A shell test that byte `offset` starts a line of the virtual transcript:
 * it lies between $base and $size, and it is $base or follows a
 * newline. `$(…)` drops a trailing newline, so it is empty when the byte
 * before is one.
 */
export function startsLine(offset: number | string): string {
  return `{ [ ${offset} -ge "$base" ] && [ ${offset} -le "$size" ] && { [ ${offset} -eq "$base" ] || [ -z "$(bytes $((${offset} - 1)) 1)" ]; }; }`;
}

/** Offsets go into shell scripts, so they must be whole numbers. */
function isOffset(n: number): boolean {
  return Number.isSafeInteger(n) && n >= 0;
}
