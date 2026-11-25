// The chain of a conversation that moved between harnesses: its stints in
// order, each with its own part (HARNESS-SWITCH.org, "The conversation
// page"). The page reads the chain as one transcript, in which each stint's
// own part follows the one before. So the page's byte offset of an entry is
// the sum of the own parts before its stint, plus its offset in its own
// part. An earlier stint has a fixed size, so these offsets hold while its
// transcript stays.
//
// It also reads what a harness switch hands to the next model: the active
// entries of the chain (activeEntries).

import { type Entry, rewindRanges, viewPrefix } from "./entries.ts";
import {
  branchReader,
  type ConversationRef,
  runScript,
  type Ssh,
  type Stint,
  shellQuote,
  source,
  sourceScript,
} from "./read.ts";

/** A stint's own part: where it lies in its transcript and in the page's. */
export type OwnPart = {
  conversation: Stint["conversation"];
  /**
   * Its start and end in the stint's transcript, the virtual transcript of
   * the rollout chain for Codex. An earlier stint's come from the record.
   * The newest stint's own part starts at its marker's line, or at the
   * transcript's start without a marker, and ends at the transcript's end.
   */
  start: number;
  end: number;
  /** Where it starts in the page's one transcript. */
  at: number;
  /**
   * The stint's transcript is gone, as when Claude Code deleted it. An
   * earlier stint keeps its recorded range, so the offsets after it hold.
   */
  gone: boolean;
};

/**
 * The own parts of the conversation's stints, oldest first, the record's
 * conversation last. One script per stint checks its transcript, and for
 * the newest stint finds the start: the first line that names the marker's
 * ID, since a later compaction may quote it.
 */
export async function readChain(
  conversation: ConversationRef,
  ssh: Ssh,
  signal?: AbortSignal,
): Promise<OwnPart[]> {
  const { marker, earlier = [], ...newest } = conversation;
  const parts = await Promise.all([
    ...earlier.map(async ({ conversation, start, end }) => ({
      conversation,
      start,
      end,
      gone: (await measure(conversation, null, ssh, signal)) === null,
    })),
    measure(newest, marker ?? null, ssh, signal).then((found) => {
      if (!found) return { conversation: newest, start: 0, end: 0, gone: true };
      // A transcript without its marker shows whole.
      const start = Math.min(found.marker ?? 0, found.size);
      return { conversation: newest, start, end: found.size, gone: false };
    }),
  ]);
  let at = 0;
  return parts.map((part) => {
    const placed = { ...part, at };
    at += part.end - part.start;
    return placed;
  });
}

/**
 * The size of the conversation's transcript, and the offset of the first
 * line that names `marker`, or null when the transcript is gone.
 */
async function measure(
  conversation: Stint["conversation"],
  marker: string | null,
  ssh: Ssh,
  signal?: AbortSignal,
): Promise<{ size: number; marker: number | undefined } | null> {
  const file = await source({ conversation }, ssh, signal);
  if (!file) return null;
  const search = marker
    ? `bytes 0 "$size" | LC_ALL=C grep -a -b -m 1 -F -e ${shellQuote(marker)} | LC_ALL=C cut -d : -f 1`
    : "";
  const output = await runScript(
    `${sourceScript(file)}\necho "$size"\n${search}`,
    ssh,
    signal,
  );
  if (output === null) return null;
  const [size = 0, found] = output.trim().split("\n").map(Number);
  return { size, marker: found };
}

/**
 * The stint that holds byte `at` of the page's transcript, by its index,
 * with the byte in the stint's transcript. The end of the newest stint's
 * own part is its, since following starts there. Null outside the chain.
 */
export function toStint(
  parts: readonly OwnPart[],
  at: number,
): { stint: number; at: number } | null {
  for (const [stint, part] of parts.entries()) {
    const end = part.at + part.end - part.start;
    const last = stint === parts.length - 1;
    if (at >= part.at && (at < end || (last && at === end)))
      return { stint, at: part.start + at - part.at };
  }
  return null;
}

/**
 * The byte of the page's transcript for byte `at` of a stint's transcript,
 * or null when it lies outside the stint's own part.
 */
export function toPage(
  parts: readonly OwnPart[],
  stint: number,
  at: number,
): number | null {
  const part = parts[stint];
  if (!part || at < part.start || at > part.end) return null;
  return part.at + at - part.start;
}

/** What one stint hands to the next model: its harness, its model, and the entries of its own part. */
export type StintEntries = {
  harness: string;
  model: string | null;
  entries: Entry[];
};

/**
 * The active entries of the conversation's chain, per stint, oldest first,
 * unclipped: what a harness switch hands to the next model. They start at
 * the chain's newest compaction (D19): its divider, which holds the summary,
 * then what its harness kept next to the summary (keptEntries), then what
 * came after. They leave out what a rewind dropped, as the page folds it.
 * The stints before that compaction hand nothing, and are not in the list.
 * `model` is the newest stint's, which the record names.
 * lessismore: it reads each stint's transcript whole, images too, into
 * memory, and each read has runScript's time limit. Revisit when a switch
 * of a transcript with hundreds of MB of images runs out of either.
 */
export async function activeEntries(
  conversation: ConversationRef,
  model: string | null,
  ssh: Ssh,
  signal?: AbortSignal,
): Promise<StintEntries[]> {
  const parts = await readChain(conversation, ssh, signal);
  const models = [...(conversation.earlier ?? []).map((s) => s.model), model];
  const stints = await Promise.all(
    parts.map(async (part, i) => ({
      harness: part.conversation.agent,
      model: models[i] ?? null,
      ...(part.gone
        ? { entries: [], compacted: null }
        : await ownEntries(part, ssh, signal)),
    })),
  );
  // From the stint of the newest compaction on, or all without one.
  const newest = stints.findLastIndex((s) => s.compacted);
  return stints
    .slice(Math.max(newest, 0))
    .map(({ compacted, ...stint }, i) =>
      i === 0 && compacted ? { ...stint, entries: compacted } : stint,
    );
}

/**
 * The active entries of an own part, from whole lines, without the rewinds,
 * and with its newest compaction, the entries from it on (D19): its
 * divider, which holds the summary, the entries before it that the harness
 * kept for the model (keptEntries), and the entries after it. A compaction
 * right after a switch keeps lines of the imported part too, so the read
 * starts at the transcript's start, and only the kept entries come from
 * before the own part.
 */
async function ownEntries(
  part: OwnPart,
  ssh: Ssh,
  signal?: AbortSignal,
): Promise<{ entries: Entry[]; compacted: Entry[] | null }> {
  const none = { entries: [], compacted: null };
  const file = await source({ conversation: part.conversation }, ssh, signal);
  if (!file) return none;
  const output = await runScript(
    `${sourceScript(file)}
bytes 0 ${part.end} | LC_ALL=C grep -a -b ''`,
    ssh,
    signal,
  );
  if (output === null) return none;
  const reader = await branchReader(file, 0, ssh, signal);
  const all: Entry[] = [];
  const lines: Lines = { ids: new Map(), compactions: [] };
  for (const row of output.split("\n")) {
    const colon = row.indexOf(":");
    if (colon === -1) continue; // the empty rest after the last newline
    const at = Number(row.slice(0, colon));
    // A size of 0: the line came whole, so it parses also above LINE_BYTES.
    const parsed = await reader(at, row.slice(colon + 1), 0);
    all.push(...parsed.entries);
    const line = parsed.line as Line | undefined;
    const id = line?.uuid ?? line?.id;
    if (typeof id === "string")
      lines.ids.set(id, { at, parent: line?.parentUuid ?? line?.parentId });
    // Claude Code's compact boundary, Pi's compaction, and Codex's compacted line.
    if (
      (line?.type === "system" && line.subtype === "compact_boundary") ||
      line?.type === "compaction" ||
      line?.type === "compacted"
    )
      lines.compactions.push({ at, line });
  }
  const ranges = rewindRanges(all);
  const active = all.filter(
    (e) =>
      e.kind !== "rewind" && !ranges.some((r) => r.after < e.at && e.at < r.at),
  );
  const entries = active.filter((e) => e.at >= part.start);
  // Each parser labels a compaction's divider "Compacted".
  const isCompaction = (e: Entry) =>
    e.kind === "divider" && e.label === "Compacted";
  const from = active.findLastIndex(
    (e) => e.at >= part.start && isCompaction(e),
  );
  const divider = active[from];
  if (!divider) return { entries, compacted: null };
  // Claude Code's boundary is the line before its summary's.
  const compaction = lines.compactions.findLast((c) => c.at <= divider.at);
  // The kept range can hold an older compaction, as Pi's can, whose
  // summary the newest one replaces.
  // lessismore: kept entries of the imported part go on under the
  // compacting stint's harness and model. Revisit when a writer needs the
  // harness that wrote each one.
  const kept = compaction
    ? keptEntries(
        part.conversation.agent,
        compaction.line,
        active.slice(0, from),
        lines,
      ).filter((e) => !isCompaction(e))
    : [];
  return {
    entries,
    compacted: [divider, ...kept, ...active.slice(from + 1)],
  };
}

/** The fields of a transcript line that keptEntries reads, of all formats. */
type Line = {
  type?: string;
  subtype?: string;
  uuid?: string;
  parentUuid?: string | null;
  id?: string;
  parentId?: string | null;
  // Claude Code's compact boundary
  compactMetadata?: {
    preservedMessages?: { uuids?: unknown };
    preservedSegment?: { headUuid?: string; tailUuid?: string };
  };
  // Pi's compaction
  firstKeptEntryId?: string;
  // Codex's compacted line
  payload?: { replacement_history?: unknown };
};

/** What ownEntries keeps of the lines it read: each line ID with its place and parent, and the compaction lines. */
type Lines = {
  ids: Map<string, { at: number; parent: unknown }>;
  compactions: { at: number; line: Line }[];
};

/**
 * The entries before a compaction that its harness kept for the model next
 * to the summary, in their order:
 * - Claude Code: the lines that the compact boundary names, as a list, or
 *   as a segment from its tail up its parents to its head.
 * - Pi: the entries from the compaction's firstKeptEntryId on.
 * - Codex: the prompts whose text a user message of the replacement
 *   history copies. Codex cuts a long one in its middle, and that one finds
 *   no prompt. Its other messages are its own context and the summary.
 *   lessismore: the prompts of an imported part are injected items, which
 *   make no prompt entries, so a Codex compaction right after a switch
 *   hands none of them on. Revisit when the parser reads injected items.
 */
function keptEntries(
  format: string,
  compaction: Line,
  before: Entry[],
  lines: Lines,
): Entry[] {
  const at = (id: unknown) =>
    typeof id === "string" ? lines.ids.get(id)?.at : undefined;
  switch (format) {
    case "claude": {
      const { preservedMessages, preservedSegment } =
        compaction.compactMetadata ?? {};
      let uuids: unknown[] = [];
      if (Array.isArray(preservedMessages?.uuids)) {
        uuids = preservedMessages.uuids;
      } else if (preservedSegment) {
        const walked: string[] = [];
        let id: unknown = preservedSegment.tailUuid;
        while (typeof id === "string" && !walked.includes(id)) {
          walked.push(id);
          if (id === preservedSegment.headUuid) {
            uuids = walked;
            break;
          }
          id = lines.ids.get(id)?.parent;
        }
      }
      const kept = new Set(uuids.map(at));
      return before.filter((e) => kept.has(e.at));
    }
    case "pi": {
      const first = at(compaction.firstKeptEntryId);
      return first === undefined ? [] : before.filter((e) => e.at >= first);
    }
    case "codex": {
      const history = compaction.payload?.replacement_history;
      const texts = (Array.isArray(history) ? history : []).flatMap(userText);
      // From the newest back, each copy names the newest prompt before the last found.
      const kept: Entry[] = [];
      let i = before.length;
      for (const text of texts.toReversed()) {
        const found = before.findLastIndex(
          (e, n) => n < i && e.kind === "prompt" && promptText(e) === text,
        );
        if (found === -1) continue;
        kept.unshift(before[found] as Entry);
        i = found;
      }
      return kept;
    }
    default:
      return [];
  }
}

/** The text of a Codex user message, without the tags around its images. */
function userText(item: unknown): string[] {
  const { type, role, content } = (item ?? {}) as {
    type?: string;
    role?: string;
    content?: { type?: string; text?: unknown }[];
  };
  if (type !== "message" || role !== "user" || !Array.isArray(content))
    return [];
  const texts = content.flatMap((b) =>
    b.type === "input_text" &&
    typeof b.text === "string" &&
    !/^(<image( name=[^>]*)?>|<\/image>)$/.test(b.text)
      ? [b.text]
      : [],
  );
  return [texts.join("\n")];
}

/** A prompt's text as its transcript holds it, with Clippy's view block. */
function promptText(e: Extract<Entry, { kind: "prompt" }>): string {
  return e.view === undefined ? e.text : viewPrefix(e.view) + e.text;
}
