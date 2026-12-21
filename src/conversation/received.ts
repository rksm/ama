// The received conversation: what the next model gets at a harness switch
// (BRIEF.org, "The harness switch"). It turns the active entries of a chain
// (activeEntries in chain.ts) into one flat list in the conversation's
// order, which each harness's writer maps to its format, and counts it for
// the dialog. The rules that every writer shares live here.

import type { StintEntries } from "./chain.ts";
import type { Entry, Image } from "./entries.ts";
import { mergeEndText, mergeMarkerText } from "./marker.ts";

/**
 * One item of the received conversation, with the harness and the model of
 * its stint, and its entry's time.
 */
export type Received = {
  harness: string;
  model: string | null;
  time: string | null;
} & Item;

type Item =
  /** The summary of the chain's newest compaction, the first item when there is one. */
  | { kind: "summary"; text: string }
  /** A prompt, also an absorbed one. */
  | { kind: "prompt"; text: string; images: Image[] }
  /** A reply. `final` is false for a progress note. */
  | { kind: "reply"; text: string; final: boolean }
  /** A tool call with its arguments as its transcript holds them, and its result. */
  | {
      kind: "call";
      id: string;
      tool: string;
      arguments: unknown;
      output: string;
      error: boolean;
      images: Image[];
    }
  /** A note for the model: an interruption, or a command that the user ran. */
  | { kind: "note"; text: string };

/** What the dialog of a switch shows. */
export type Counts = {
  prompts: number;
  replies: number;
  calls: number;
  /** The tool results, also of the user's commands, that the received conversation shortened. */
  shortened: number;
  imagesKept: number;
  imagesLeftOut: number;
  /** The characters of all text, the calls' arguments as JSON too. */
  characters: number;
  /**
   * An estimate of the tokens of the received conversation
   * (estimateTokens). The next harness's own system prompt and tools come
   * on top (switchEstimate).
   */
  tokens: number;
};

/** The first line of the message that a writer makes of a summary. */
export const SUMMARY_LEAD = "Summary of the conversation so far:";
export const NO_RESULT = "The tool call had no result.";
export const STOPPED = "The user stopped the turn here.";
export const IMAGE_LEFT_OUT = "[image left out]";
/** A longer tool result keeps its first and its last RESULT_CHARS / 2. */
const RESULT_CHARS = 40_000;
/** The newest images that stay images. */
const IMAGES = 20;

// The estimate's rule, measured on 2026-11-25 (H1.4) on three finished
// agents on storm, one per harness, between the first and the last model
// call of each transcript: the growth of the context's tokens, from the
// transcript's own counts, against the characters of what came between.
// - Codex (gpt-6-astra): 2.95 characters per token, without images.
// - Pi (mimo-v2.6-pro): 3.33, with the thinking that Pi keeps in context.
// - Claude Code (opus-5-5): with 3 characters per token, its 14 screenshots
//   took about 2,170 tokens each. Claude's hidden thinking counts in that,
//   so it is an upper bound.
// The experiments' filler had 2.7 (Claude Code, H0.2) and 3.25 (Pi, H0.4).
// A quarter of the characters, as the harnesses count, was low for all.
const CHARACTERS_PER_TOKEN = 3;
const TOKENS_PER_IMAGE = 2_200;

/**
 * The tokens of each harness's own system prompt and tools, which come on
 * top of the received conversation: the first model call of each
 * transcript measured for the estimate's rule, which held the first prompt
 * too. The fake harness has none.
 */
export const FIXED_TOKENS: Record<string, number> = {
  claude: 30_000,
  codex: 21_000,
  pi: 33_000,
  antigravity: 20_000,
};

/** The estimate that the preview of a switch shows: the received conversation in the next harness. */
export function switchEstimate(counts: Counts, harness: string): number {
  return counts.tokens + (FIXED_TOKENS[harness] ?? 0);
}

/** The tokens that a model takes for this many characters and images. */
export function estimateTokens(characters: number, images: number): number {
  return (
    Math.ceil(characters / CHARACTERS_PER_TOKEN) + images * TOKENS_PER_IMAGE
  );
}

/**
 * The received conversation of the stints' active entries, and its counts.
 * Thinking, context, usage, large entries, and other dividers go. A call
 * that the page hides, since other items repeat it (Codex's code mode),
 * goes too. A result without its call goes.
 */
export function receivedConversation(stints: readonly StintEntries[]): {
  items: Received[];
  counts: Counts;
} {
  let shortened = 0;
  /** A tool's output, cut to RESULT_CHARS. */
  const cut = (output: string) => {
    if (output.length <= RESULT_CHARS) return output;
    shortened++;
    const half = RESULT_CHARS / 2;
    const left = (output.length - RESULT_CHARS).toLocaleString("en");
    return `${output.slice(0, half)}\n[${left} characters left out]\n${output.slice(-half)}`;
  };
  const items = stints.flatMap(({ harness, model, entries }) =>
    stintItems(entries, cut).map((item) => ({ harness, model, ...item })),
  );
  // The newest images stay, from the end back, also inside an item.
  let imagesKept = 0;
  let imagesLeftOut = 0;
  for (const item of items.toReversed()) {
    if (item.kind !== "prompt" && item.kind !== "call") continue;
    const kept = item.images
      .toReversed()
      .filter((image) => {
        const keep = image.data !== null && imagesKept < IMAGES;
        if (keep) imagesKept++;
        else imagesLeftOut++;
        return keep;
      })
      .reverse();
    const notes = Array(item.images.length - kept.length).fill(IMAGE_LEFT_OUT);
    item.images = kept;
    if (item.kind === "prompt") item.text = joined(item.text, notes);
    else item.output = joined(item.output, notes);
  }
  const count = (kind: Received["kind"]) =>
    items.filter((i) => i.kind === kind).length;
  const characters = items.reduce((sum, i) => sum + textOf(i).length, 0);
  return {
    items,
    counts: {
      prompts: count("prompt"),
      replies: count("reply"),
      calls: count("call"),
      shortened,
      imagesKept,
      imagesLeftOut,
      characters,
      tokens: estimateTokens(characters, imagesKept),
    },
  };
}

/** One stint's entries as received items, each call with its result. */
function stintItems(
  entries: readonly Entry[],
  cut: (output: string) => string,
): (Item & { time: string | null })[] {
  const results = new Map<string, Extract<Entry, { kind: "result" }>>();
  for (const e of entries) {
    // As the page: a call's last result counts.
    if (e.kind === "result") results.set(e.id, e);
  }
  /** The source's name of each merge of turns, for the note at its end. */
  const sources = new Map<string, string>();
  return entries.flatMap((e) =>
    itemsOf(e).map((item) => ({ ...item, time: e.time })),
  );

  function itemsOf(e: Entry): Item[] {
    switch (e.kind) {
      case "prompt":
        return [{ kind: "prompt", text: e.text, images: e.images }];
      case "reply":
        return [{ kind: "reply", text: e.text, final: e.final }];
      case "divider":
        // A merge goes on as the next model's prompt, or as a note before
        // the turns that it brought, with its marker's words (marker.ts).
        if (e.merge) {
          const marker = mergeMarkerText(e.merge);
          if (e.merge.as === "prompt")
            return [
              { kind: "prompt", text: `${marker}\n\n${e.text}`, images: [] },
            ];
          sources.set(e.merge.id, e.merge.source.name);
          return [{ kind: "note", text: marker }];
        }
        if (e.mergeEnd !== undefined) {
          const name = sources.get(e.mergeEnd);
          return name === undefined
            ? []
            : [{ kind: "note", text: mergeEndText(e.mergeEnd, name) }];
        }
        if (e.label === "Compacted") return [{ kind: "summary", text: e.text }];
        if (e.label === "Interrupted") return [{ kind: "note", text: STOPPED }];
        return [];
      case "call": {
        const result = results.get(e.id);
        // No API takes Claude's tool name "!", and the model did not run it.
        if (e.byUser === "hidden") return [];
        if (e.byUser) {
          const output = cut(result?.output ?? "");
          return [{ kind: "note", text: ranByUser(e.input, output) }];
        }
        // As the page: other items repeat what such a call did.
        if (e.repeated && result?.repeated && result.images.length === 0)
          return [];
        return [
          {
            kind: "call",
            id: e.id,
            tool: e.tool,
            arguments: e.arguments ?? {},
            // lessismore: a Codex call whose rollout holds its result only
            // in a function_call_output line, such as sleep, view_image in
            // a script, and spawn_agent, has no result entry, so the next
            // model reads it as failed, and its arguments are those of its
            // item. Revisit when the page pairs those lines by call ID.
            output: cut(result?.output ?? NO_RESULT),
            error: result ? result.error : true,
            images: result?.images ?? [],
          },
        ];
      }
      default:
        return [];
    }
  }
}

/** The note for a command that the user ran in the agent's shell. */
export function ranByUser(command: string, output: string): string {
  return `The user ran this command in the shell:\n${command}\nIts output:\n${output}`;
}

function joined(text: string, notes: string[]): string {
  return [text, ...notes].filter(Boolean).join("\n");
}

/** The text that an item sends to the model. */
function textOf(item: Received): string {
  switch (item.kind) {
    case "call":
      return item.tool + JSON.stringify(item.arguments) + item.output;
    default:
      return item.text;
  }
}
