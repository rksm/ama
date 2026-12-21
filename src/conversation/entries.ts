// The entries of an agent's conversation: one shape for every transcript
// format, so the page renders only this. A parser per format (claude.ts,
// codex.ts, pi.ts, grok.ts) turns one transcript line into items. read.ts
// places them in the file and clips them for the page.
//
// Transcripts only grow, so the byte offset of a line names its entries for
// good. It is their ID, the cursor for older pages, and the ID of each live
// event.
//
// The page imports this file, so it uses no Bun or DOM APIs.

import type { Miss } from "./cache.ts";
import type { MergeMarker } from "./marker.ts";

/**
 * Clippy's box puts a view block before each prompt: the tab's view as
 * JSON between delimiters, then a blank line (CLIPPY.org, "The view
 * block"). viewPrefix makes it, and withoutView takes it off a prompt's
 * text again, so the conversation page, the summaries, the sent marks, and
 * the prompt search see the text that Robert typed.
 */
export const viewPrefix = (view: string) =>
  `<ama-view>\n${view}\n</ama-view>\n\n`;
const VIEW_BLOCK = /^<ama-view>\n([\s\S]*?)\n<\/ama-view>\n\n/;

/** The items with each prompt's view block split off its text into `view`. */
export function withoutView(items: Item[]): Item[] {
  return items.map((item) => {
    const block = item.kind === "prompt" && VIEW_BLOCK.exec(item.text);
    if (!block || item.kind !== "prompt") return item;
    return {
      ...item,
      text: item.text.slice(block[0].length),
      view: block[1] ?? "",
    };
  });
}

/** What a parser makes of one transcript line, in the order of the line. */
export type Item = { time: string | null } & (
  | {
      kind: "prompt";
      text: string;
      /** The agent got the prompt during its turn and kept working (Claude only). */
      absorbed: boolean;
      images: Image[];
      imageLine?: ImageLine;
      /**
       * The harness's own ID of the prompt, which a runner's rewind names:
       * Claude's line uuid, Codex's turn ID, or Pi's entry ID.
       */
      id?: string;
      /** The view block that Clippy's box put before the text (withoutView). */
      view?: string;
      /**
       * The marker of a branch's start that the runner put before the text
       * of the branch's first prompt, whole (promptBranch in marker.ts).
       */
      branchStart?: string;
    }
  /** Markdown. `final` is false for a progress note, such as Codex's commentary. */
  | {
      kind: "reply";
      text: string;
      final: boolean;
      /**
       * The harness's own ID of the message, which the runner's stream of
       * the running reply names too: Claude's message ID, Codex's item ID,
       * Pi's message time, or Antigravity's transcript byte offset. So the
       * page drops the streamed text once the transcript holds the reply
       * (src/page/streamed.ts).
       */
      id?: string;
    }
  /** Only thinking with text. Signature-only or encrypted thinking makes no item. */
  | { kind: "thinking"; text: string }
  /**
   * A tool call. `title` is a short line for the collapsed call, such as the
   * command or the file path. `input` is the readable input: a command, a
   * path, or pretty JSON.
   */
  | {
      kind: "call";
      id: string;
      tool: string;
      title: string;
      input: string;
      /**
       * The tool's arguments as the transcript holds them: JSON, or text
       * such as a patch. A harness switch writes them for the next model
       * (src/conversation/received.ts). The page never gets them (clip).
       */
      arguments?: unknown;
      /**
       * The user ran the command with `!`, not the model: `seen` when the
       * model got it, and `hidden` when Pi's `!!` kept it from the model.
       * A harness switch reads it. The page never gets it (clip).
       */
      byUser?: "seen" | "hidden";
      /** See the result's `repeated`. */
      repeated?: true;
    }
  /** A tool's result, matched to its call by `id`. `diff` is a unified diff of a file edit. */
  | {
      kind: "result";
      id: string;
      output: string;
      error: boolean;
      diff: string | null;
      images: Image[];
      imageLine?: ImageLine;
      /**
       * Other items repeat what the call did, as a Codex script's commands
       * do (codex.ts). So the page shows a call that has such a result
       * only when the result holds images, which no other item has. A call
       * without a result shows: it runs, or a death cut it off.
       */
      repeated?: true;
    }
  /** Entries after this byte offset and before this item left the context. */
  | { kind: "rewind"; after: number }
  /**
   * A mark in the conversation: a compaction (`text` holds the summary), an
   * interruption, a local command's output, a new session, a harness switch,
   * or a merge's markers (marker.ts). A merge's opening divider, "Merged from <name>", carries the
   * merge, and its text is the body of a merge as a prompt. The end of a
   * merge of turns as history is a divider with `mergeEnd`, the merge's ID.
   * No parser makes a cache miss's divider: the reader does (misses.ts).
   */
  | {
      kind: "divider";
      label: string;
      text: string;
      merge?: Merge;
      mergeEnd?: string;
      /** A model call that read less from the cache than it could (misses.ts). */
      miss?: CacheMiss;
      /**
       * For a merge as a prompt, the prompt's ID and whether the agent took
       * it in during a turn, as a prompt's (a fork's cut names the ID).
       */
      id?: string;
      absorbed?: boolean;
      /** The text is Markdown, as a local command's output, such as Claude Code's /context. */
      markdown?: true;
    }
  /**
   * Context the agent's program injected: system reminders, hook output,
   * skill text. A built-in command that the program runs itself, such as
   * Claude Code's /fork, is context labeled "command", and its text is the
   * command as typed. The page hides context unless asked.
   */
  | { kind: "context"; label: string; text: string }
  /** A transcript line too large to send with its page. The entry route loads it. */
  | { kind: "large"; label: string; bytes: number }
  /**
   * How full the model's context was after a model call. `model` names the
   * model as Pi does, `<provider>/<id>`, since only Pi's catalog knows the
   * window then. `spent` says what the call used. The page shows no such
   * entry.
   */
  | ({ kind: "usage"; model: string | null; spent?: Spent } & ContextUse)
  /**
   * Non-context model spend, such as Pi's idle cache warming, compaction,
   * branch-summary, or nested tool-result usage. Stats folds it into the
   * active turn without stretching `turn.took` or touching context fullness.
   */
  | { kind: "spend"; spent: Spent }
  /**
   * The model, effort and cache lifetime of the calls that follow, as Codex
   * names them at the start of each turn. `life` works as in Spent.
   */
  | {
      kind: "model";
      model: string;
      effort: string | null;
      life?: number | null;
    }
);

/**
 * What one model call spent, for the stats (stats.ts): the tokens that the
 * model read fresh, read from the cache, and wrote to the cache, and the
 * tokens that it wrote. `id` names the call where several lines repeat its
 * counts, as Claude's lines of one message do: the last one counts. `cost`
 * is the harness's own price of the call in dollars, which only Pi records.
 */
export type Spent = {
  id?: string;
  model?: string;
  effort?: string;
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  cost?: number;
  /**
   * Cache lifetime in seconds, reported by Claude (`claudeLife`) or estimated
   * for the model (`antigravityLife`, `codexLife`). An omitted value inherits
   * the last lifetime. An explicit null resets it to unknown.
   */
  life?: number | null;
};

/**
 * A cache miss as its divider carries it: the core rule's miss (cache.ts),
 * the call's model when known, and whether the call wrote to the cache, so
 * the page can price the lost tokens (lostCost).
 */
export type CacheMiss = Miss & { model: string | null; wrote: boolean };

/**
 * A merge as its opening divider carries it (marker.ts). `as` says how the
 * source's turns came: as "history", the entries between this divider and
 * the one with its `mergeEnd`, which markMerged marks; or as a "prompt",
 * whose body is the divider's text: a message, picked blocks, or the turns
 * as text.
 */
export type Merge = MergeMarker & { as: "history" | "prompt" };

/** Whether the page shows the item: all but those that only the server reads. */
export function isShown(item: Item): item is Shown {
  return (
    item.kind !== "usage" && item.kind !== "model" && item.kind !== "spend"
  );
}
type Shown = Exclude<Item, { kind: "usage" | "model" | "spend" }>;

/**
 * The images of a prompt or tool result that were too large to come with
 * the page: their size and count, and for Codex the byte offset `at` of the
 * line before the prompt that holds them. The page loads the line (with
 * `at` as `previous` when set) on a click.
 */
export type ImageLine = { at?: number; bytes: number; count: number };

/** The tokens in a model's context, and the size of its context window when known. */
export type ContextUse = { tokens: number; window: number | null };

/** An item that the page shows. */
export type Entry = Shown & {
  /** The byte offset of the entry's transcript line. */
  at: number;
  /** The entry's place in its line: a Claude line can hold several blocks. */
  n: number;
  /** The length of the longest text before clip() cut it, when it did. */
  clipped?: number;
  /** The ID of the merge of turns as history that brought the entry (markMerged). */
  merged?: string;
};

/**
 * The entries with each one between a merge's opening divider and its end
 * marked with the merge's ID. The entries run in their order, without a
 * gap, up to the newest, as a whole read or a page's loaded entries do. So
 * the entries before an end whose opening lies before the first entry came
 * with that merge too. Spans do not nest: a merge waits for the end of a
 * turn, and nothing else writes during it.
 */
export function markMerged<E extends Entry>(entries: readonly E[]): E[] {
  const ends = new Set(
    entries.flatMap((e) =>
      e.kind === "divider" && e.mergeEnd ? [e.mergeEnd] : [],
    ),
  );
  const opened = entries.find(
    (e) => e.kind === "divider" && (e.merge || e.mergeEnd),
  );
  // The first marker is an end: the entries before it are its merge's.
  let open: string | null =
    opened?.kind === "divider" && opened.mergeEnd ? opened.mergeEnd : null;
  return entries.map((e) => {
    if (e.kind === "divider" && e.mergeEnd) {
      open = null;
      return e;
    }
    if (e.kind === "divider" && e.merge?.as === "history") {
      // A merge that never ended, as when its runner died, marks nothing.
      open = ends.has(e.merge.id) ? e.merge.id : null;
      return e;
    }
    return open ? { ...e, merged: open } : e;
  });
}

export interface Image {
  mime: string;
  /** The decoded size. */
  bytes: number;
  /** A data URL, or null for a type the page does not show. */
  data: string | null;
}

/** Walk backward through the active history. A rewind skipped by a later jump has no effect. */
export function rewindRanges(
  entries: readonly { kind: string; at: number; after?: number }[],
): { after: number; at: number }[] {
  const ranges = entries
    .flatMap((e) =>
      e.kind === "rewind" && e.after !== undefined
        ? [{ after: e.after, at: e.at }]
        : [],
    )
    .sort((a, b) => b.at - a.at);
  const out: { after: number; at: number }[] = [];
  let through = Infinity;
  for (const range of ranges) {
    if (range.at > through) continue;
    out.push(range);
    through = range.after;
  }
  return out.reverse();
}

/** Image types the page shows. SVG can carry script, so it is not one of them. */
export const IMAGE_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
]);

/** An image from base64 data, as the transcripts store it. */
export function image(mime: string, base64: string): Image {
  const bytes = Math.floor((base64.length * 3) / 4);
  const shown = IMAGE_TYPES.has(mime) && /^[A-Za-z0-9+/]*={0,2}$/.test(base64);
  return { mime, bytes, data: shown ? `data:${mime};base64,${base64}` : null };
}

/** An image from a data URL, as Codex stores it. */
export function imageFromUrl(url: string): Image | null {
  const match = url.match(/^data:([^;,]+);base64,(.*)$/s);
  return match ? image(match[1] ?? "", match[2] ?? "") : null;
}

/**
 * The entry for a line that the reader cut, so it does not parse. Its label
 * names the `type` fields at the start of the line, such as "response_item
 * custom_tool_call_output", and its time comes from there too.
 */
export function largeItem(
  start: string,
  bytes: number,
): Extract<Item, { kind: "large" }> {
  const types = [...start.slice(0, 600).matchAll(/"type":"([^"]{1,60})"/g)]
    .map((m) => m[1])
    .slice(0, 3);
  const time = start.slice(0, 600).match(/"timestamp":"([^"]{1,40})"/)?.[1];
  return {
    kind: "large",
    label: types.join(" ") || "transcript line",
    bytes,
    time: time ?? null,
  };
}

/** The item without what only a harness switch reads: a call's arguments and byUser. */
export function forPage<T extends Item>(entry: T): T {
  if (entry.kind !== "call") return entry;
  const { arguments: _, byUser: __, ...call } = entry;
  return call as T;
}

const CLIP_CHARS = 4_000;
const HALF = CLIP_CHARS / 2;
const TITLE_CHARS = 200;

/**
 * Cuts each text longer than CLIP_CHARS to its first and last 2,000
 * characters, for the page. Prompts and replies stay whole: Robert reads
 * them in full. Image data stays: the reader already cut lines above 1 MB.
 */
export function clip(entry: Entry): Entry {
  let clipped: number | undefined;
  const cut = (text: string) => {
    if (text.length <= CLIP_CHARS) return text;
    clipped = Math.max(clipped ?? 0, text.length);
    return `${text.slice(0, HALF)}\n[…]\n${text.slice(-HALF)}`;
  };
  let out: Entry;
  switch (entry.kind) {
    case "prompt":
      // Trimmed, as the page trims the prompts it sends, so that a prompt
      // matches its "sent" mark (src/page/sent.ts). Only the Claude parser
      // trims prompts itself.
      out = { ...entry, text: entry.text.trim() };
      break;
    case "reply":
    case "large":
    case "rewind":
      out = entry;
      break;
    case "thinking":
    case "divider":
    case "context":
      out = { ...entry, text: cut(entry.text) };
      break;
    case "call":
      // A title is one line. Some one-line commands run to many kB.
      out = {
        ...forPage(entry),
        title: entry.title.slice(0, TITLE_CHARS),
        input: cut(entry.input),
      };
      break;
    case "result":
      out = {
        ...entry,
        output: cut(entry.output),
        diff: entry.diff === null ? null : cut(entry.diff),
      };
      break;
  }
  return clipped === undefined ? out : { ...out, clipped };
}
