// How the conversation page groups entries into blocks. The page keeps the
// entries it loaded and derives the blocks from all of them on each change,
// so older pages, live entries, and reloaded lines all take one path.

import {
  type Entry,
  markMerged,
  rewindRanges,
} from "../conversation/entries.ts";
import { type ArtifactRef, artifactsIn } from "../shared/artifacts.ts";
import { blockPart } from "../view/agent-links.ts";

type Of<K extends Entry["kind"]> = Extract<Entry, { kind: K }>;

/** A tool call and its result, matched by ID. Either can be missing: a result can arrive before its call when older pages load, and after it live. */
export interface CallBlock {
  kind: "call";
  key: string;
  id: string;
  call: Of<"call"> | null;
  result: Of<"result"> | null;
}

/** Any other entry. */
export interface EntryBlock {
  kind: "entry";
  key: string;
  entry: Exclude<Entry, { kind: "call" | "result" | "rewind" }>;
}

/**
 * A page that the agent showed with `ama show`, which the command's result
 * names (src/shared/artifacts.ts). It shows below the call, also while the
 * tool calls hide, so it ends a run of calls as a reply does.
 */
export interface ArtifactBlock {
  kind: "artifact";
  key: string;
  result: Of<"result">;
  artifact: ArtifactRef;
}

/** A block of its own in a run or a rewind fold. */
export type ItemBlock = CallBlock | EntryBlock | ArtifactBlock;

/** Two or more calls between two prompts, replies, dividers, or artifacts, with what sits between them. */
export interface RunBlock {
  kind: "run";
  items: (CallBlock | EntryBlock)[];
}

/**
 * Entries that fold into one line: what a rewind dropped, what a merge of
 * turns brought as history (BRIEF.org, "Merges"), or the blocks that a
 * branch shares with its parent.
 */
export interface FoldBlock {
  kind: "rewind" | "merged" | "shared";
  items: ItemBlock[];
}

export type Block = ItemBlock | RunBlock | FoldBlock;

export const keyOf = (entry: Entry) => `${entry.at} ${entry.n}`;

/**
 * Groups entries, sorted by place, into blocks. The entries before the byte
 * offset `shared` fold as the blocks that a branch shares with its parent.
 */
export function blocks(entries: Entry[], shared = 0): Block[] {
  // The page keeps its entries' objects across renders, so the marks of
  // markMerged come apart from them.
  const marks = markMerged(entries).map((e) => e.merged);
  const ranges = rewindRanges(entries);
  const out: Block[] = [];
  let group: Entry[] = [];
  /** The fold of the group: its kind, and what tells it from the next one. */
  let fold = null as { kind: FoldBlock["kind"]; of: unknown } | null;
  const flush = () => {
    const grouped = groupBlocks(group);
    if (fold && grouped.length)
      out.push({
        kind: fold.kind,
        items: grouped.flatMap((b) => (b.kind === "run" ? b.items : [b])),
      });
    else out.push(...grouped);
    group = [];
  };
  for (const [i, entry] of entries.entries()) {
    if (entry.kind === "rewind") continue;
    const range = ranges.find((r) => r.after < entry.at && entry.at < r.at);
    const merged =
      marks[i] ?? (entry.kind === "divider" ? entry.mergeEnd : undefined);
    const next =
      entry.at < shared
        ? { kind: "shared" as const, of: null }
        : range
          ? { kind: "rewind" as const, of: range }
          : merged
            ? { kind: "merged" as const, of: merged }
            : null;
    if (next?.kind !== fold?.kind || next?.of !== fold?.of) {
      flush();
      fold = next;
    }
    group.push(entry);
  }
  flush();
  return out;
}

function groupBlocks(entries: Entry[]): (ItemBlock | RunBlock)[] {
  const results = new Map<string, Of<"result">>();
  const calls = new Set<string>();
  // The calls whose result other items repeat (entries.ts), and which
  // therefore do not show.
  const repeated = new Set<string>();
  for (const entry of entries) {
    if (entry.kind === "result") results.set(entry.id, entry);
    if (entry.kind === "call") calls.add(entry.id);
    if (entry.kind === "result" && entry.repeated && !entry.images.length) {
      repeated.add(entry.id);
    }
  }
  const out: (ItemBlock | RunBlock)[] = [];
  let stretch: (CallBlock | EntryBlock)[] = [];
  const endStretch = () => {
    if (stretch.filter((b) => b.kind === "call").length >= 2) {
      out.push({ kind: "run", items: stretch });
    } else {
      out.push(...stretch);
    }
    stretch = [];
  };
  for (const entry of entries) {
    if (entry.kind === "rewind") continue;
    if (
      (entry.kind === "call" || entry.kind === "result") &&
      entry.repeated &&
      repeated.has(entry.id)
    ) {
      continue;
    }
    if (
      entry.kind === "prompt" ||
      entry.kind === "reply" ||
      entry.kind === "divider"
    ) {
      endStretch();
      out.push({ kind: "entry", key: keyOf(entry), entry });
    } else if (entry.kind === "call") {
      const result = results.get(entry.id) ?? null;
      stretch.push({
        kind: "call",
        key: keyOf(entry),
        id: entry.id,
        call: entry,
        result,
      });
    } else if (entry.kind === "result") {
      // A result whose call is loaded shows with its call.
      if (!calls.has(entry.id)) {
        stretch.push({
          kind: "call",
          key: keyOf(entry),
          id: entry.id,
          call: null,
          result: entry,
        });
      }
      const artifacts = artifactsIn(entry.output);
      if (artifacts.length) endStretch();
      artifacts.forEach((artifact, i) => {
        const key = `${keyOf(entry)} artifact ${i}`;
        out.push({ kind: "artifact", key, result: entry, artifact });
      });
    } else {
      stretch.push({ kind: "entry", key: keyOf(entry), entry });
    }
  }
  endStretch();
  return out;
}

/**
 * The rewind that the page adds itself after it rewound the agent to the
 * prompt at byte offset `at`, until the transcript records the rewind. It
 * folds the loaded entries from that prompt on, and none that come later.
 * A rewind that the transcript records later supersedes it (rewindRanges).
 */
export function localRewind(entries: Entry[], at: number): Of<"rewind"> {
  const end = Math.max(at, ...entries.map((e) => e.at));
  // A rewind recorded on the prompt's own line, such as Claude's after a
  // stop that cut the prompt before it, still drops what it dropped. The
  // local range starts where that one does, or rewindRanges would skip it.
  const own = entries.find((e) => e.kind === "rewind" && e.at === at);
  const after = own?.kind === "rewind" ? own.after : at - 1;
  return { kind: "rewind", after, at: end + 1, n: 0, time: null };
}

/** Whether a rewind dropped the entry at byte offset `at`: it folds. */
export function dropped(entries: Entry[], at: number): boolean {
  return rewindRanges(entries).some((r) => r.after < at && at < r.at);
}

/**
 * Finds the active prompt entry that a pending record rewind (`promptId`, with
 * transcript byte size `maxBytes` when known) points to, or undefined.
 * Requiring `at < maxBytes` keeps a reused step_index on the next branch
 * (Antigravity) from being folded if the transcript line arrives before the
 * record clears `rewind`.
 */
export function pendingRewindPrompt(
  entries: Entry[],
  promptId: string,
  maxBytes: number | null,
): Extract<Entry, { kind: "prompt" }> | undefined {
  let match: Extract<Entry, { kind: "prompt" }> | undefined;
  for (const e of entries) {
    if (e.kind !== "prompt" || e.id !== promptId) continue;
    if (maxBytes !== null && e.at >= maxBytes) continue;
    if (dropped(entries, e.at)) continue;
    if (!match || e.at > match.at) match = e;
  }
  return match;
}

/** A rewind fold's one line, with the counts that the Rewind dialog shows too. */
export function rewindLabel(block: FoldBlock): string {
  return `Rewound · ${countLabel(entriesOf(block))} · not in the agent's context`;
}

/** The entries a block shows. A block whose entries stay the same objects needs no new DOM. */
export function entriesOf(block: Block): Entry[] {
  if (block.kind === "entry") return [block.entry];
  if (block.kind === "artifact") return [block.result];
  if (block.kind === "call") {
    return [block.call, block.result].filter((e) => e !== null);
  }
  return block.items.flatMap(entriesOf);
}

/** A size in bytes, as the page names one: 812 B, 34 kB, 1.2 MB, 51 MB. */
export function size(bytes: number): string {
  if (bytes < 1000) return `${bytes} B`;
  if (bytes < 1e6) return `${Math.round(bytes / 1000)} kB`;
  return `${(bytes / 1e6).toFixed(bytes < 1e7 ? 1 : 0)} MB`;
}

/** A time in the gutter: the clock today, and else the day and the clock. */
export function clock(ms: number): string {
  const date = new Date(ms);
  const time = date.toLocaleTimeString("en-GB", {
    hour: "2-digit",
    minute: "2-digit",
  });
  if (date.toDateString() === new Date().toDateString()) return time;
  return `${date.toLocaleDateString("en-GB", { day: "numeric", month: "short" })} ${time}`;
}

/**
 * The block's address, which a quote's link and a pin name: its first
 * entry's, with its line's stamp. A large line's time is the reader's
 * guess (largeItem), and it holds nothing else, so it stamps nothing
 * until it loads in full.
 */
export function blockAddress(block: ItemBlock): string | undefined {
  const first =
    block.kind === "entry"
      ? block.entry.kind === "large"
        ? { ...block.entry, time: null }
        : block.entry
      : block.kind === "artifact"
        ? block.result
        : (block.call ?? block.result);
  return first ? blockPart(first) : undefined;
}

/** What a block is, for the line of a quote (quote.ts), such as "reply at 12:34". */
export function blockWhat(block: ItemBlock): string {
  const [kind, time] =
    block.kind === "call"
      ? [
          `${block.call?.tool ?? "tool"} call`,
          (block.call ?? block.result)?.time,
        ]
      : block.kind === "artifact"
        ? ["page", block.result.time]
        : [
            block.entry.kind === "context" || block.entry.kind === "divider"
              ? block.entry.label
              : block.entry.kind === "large"
                ? "transcript line"
                : block.entry.kind,
            block.entry.time,
          ];
  const ms = time ? Date.parse(time) : Number.NaN;
  return Number.isNaN(ms) ? kind : `${kind} at ${clock(ms)}`;
}

/** The block at `address` among the entries of one transcript line, as a pin names it, or null without one. */
export function blockAt(entries: Entry[], address: string): ItemBlock | null {
  return (
    blocks(entries)
      .flatMap((b) => ("items" in b ? b.items : [b]))
      .find((b) => blockAddress(b) === address) ?? null
  );
}

/** A run's one line, such as "14 tool calls (Bash ×9, Read ×4, Edit), 1 failed". */
export function runLabel(run: RunBlock): string {
  const calls = run.items.filter((b) => b.kind === "call");
  const counts = new Map<string, number>();
  for (const { call } of calls) {
    if (call) counts.set(call.tool, (counts.get(call.tool) ?? 0) + 1);
  }
  // A stable sort keeps tools with the same count in the order they first ran.
  const tools = [...counts]
    .sort((a, b) => b[1] - a[1])
    .map(([tool, n]) => (n > 1 ? `${tool} ×${n}` : tool));
  const failed = calls.filter((b) => b.result?.error).length;
  return `${calls.length} tool calls${tools.length ? ` (${tools.join(", ")})` : ""}${failed ? `, ${failed} failed` : ""}`;
}

/**
 * What a stretch of entries holds, such as "3 prompts, 4 replies, 41 tool
 * calls". Progress notes do not count as replies.
 */
export function countLabel(entries: Entry[]): string {
  const count = (kind: "prompt" | "reply" | "call") =>
    entries.filter((e) => e.kind === kind && (e.kind !== "reply" || e.final))
      .length;
  const plural = (n: number, one: string, many: string) =>
    `${n} ${n === 1 ? one : many}`;
  return [
    plural(count("prompt"), "prompt", "prompts"),
    plural(count("reply"), "reply", "replies"),
    plural(count("call"), "tool call", "tool calls"),
  ].join(", ");
}

/**
 * The text that "w w" copies and C-c ' opens from a block's entries: a prompt's
 * or a reply's markdown, the text of thinking, context, and a divider, a tool
 * call's tool and input, and a result's diff and output. Blank lines part
 * them.
 */
export function copyText(entries: Entry[]): string {
  const texts = entries.map((entry) => {
    switch (entry.kind) {
      case "prompt":
      case "reply":
      case "thinking":
      case "context":
        return entry.text;
      case "divider":
        return entry.text || entry.label;
      case "call":
        return entry.input ? `${entry.tool}: ${entry.input}` : entry.tool;
      case "result":
        return [entry.diff, entry.output].filter(Boolean).join("\n\n");
    }
    // A large line has no text yet. The copy loads it first.
    return "";
  });
  return texts.filter((text) => text.trim()).join("\n\n");
}
