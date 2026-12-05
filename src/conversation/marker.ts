// The markers that ama writes into a conversation: the marker of a harness
// switch, the two markers of a merge, and the marker of a branch's start.
//
// The marker of a harness switch is the last line of a transcript's imported
// part (BRIEF.org, "The harness switch"). One text form serves every harness:
//
//   <harness-switch id="hs-<UUID>" from="HARNESS MODEL" to="HARNESS MODEL">
//   the note for the model
//   </harness-switch>
//
// The ID lets a plain search find the marker's line (chain.ts). Each
// format's writer puts the text into a line of its own kind, and each parser
// turns that line into a divider with markerDivider.
//
// A merge brings a source branch's turns into a target's conversation
// (BRIEF.org, "Merges"). Its opening marker names the merge, the way, the
// source with its harness and model, and how far the source was merged:
//
//   <branch-merge id="bm-<UUID>" way="turns" agent="<ID>" name="<name>"
//    harness="codex" model="gpt-6-luna" upto="<byte>">
//   the note for the model
//   </branch-merge>
//
// (one line up to the ">"). A merge of turns as history writes it before the
// turns, and the end marker <branch-merge-end id="bm-<UUID>"/> after them. A
// merge as a prompt (a message, picked blocks, or turns as text) is a prompt
// that starts with the opening marker, followed by a blank line and the body.
// markerDivider turns both markers into dividers that carry the merge
// (Item's divider), and promptMerge a prompt that starts with the marker.
//
// A branch is a new agent on a copy of its parent's conversation (BRIEF.org,
// "Branches"). Nothing in the copy says so: it reads as the parent's own
// conversation, with the parent's name, workers, and open tasks. So the
// first prompt that the branch gets starts with the marker of its start,
// followed by a blank line and the prompt:
//
//   <branch-start agent="<ID>" name="<name>" parent="<ID>"
//    parent-name="<name>">
//   the note for the model
//   </branch-start>
//
// (one line up to the ">"). promptBranch splits it off the prompt, so the
// pages show the prompt as it was typed, with the marker folded above it.
//
// The page imports this file, so it uses no Bun or DOM APIs.

import type { Item, Merge } from "./entries.ts";

/** A side of a switch: the harness, such as "claude", and its model. */
export type Side = { harness: string; model: string | null };

export type Marker = { id: string; from: Side; to: Side; note: string };

/** The customType of Pi's custom_message entry, with display false, that holds the marker. */
export const PI_MARKER_TYPE = "harness-switch";

const NAMES: Record<string, string> = {
  claude: "Claude Code",
  codex: "Codex",
  pi: "Pi",
  grok: "Grok",
  antigravity: "Antigravity",
  fake: "the fake harness",
};

/** A harness's name for people, such as "Claude Code" for "claude". */
export function harnessName(harness: string): string {
  return NAMES[harness] ?? harness;
}

/** A side for people, such as "Claude Code · claude-opus-5-5". */
export function sideName(side: Side): string {
  return [harnessName(side.harness), side.model].filter(Boolean).join(" · ");
}

/** A new marker ID. It holds no character that a search must escape. */
export function newMarkerId(): string {
  return `hs-${crypto.randomUUID()}`;
}

/** The marker's text for a switch from one side to the other. */
export function markerText(id: string, from: Side, to: Side): string {
  const side = (s: Side) => [s.harness, s.model].filter(Boolean).join(" ");
  const program = [harnessName(from.harness), from.model]
    .filter(Boolean)
    .join(" with the model ");
  return `<harness-switch id="${id}" from="${side(from)}" to="${side(to)}">
The conversation above ran in another program before a harness switch, last in ${program}. You go on with it now.
The tool calls above were those of the earlier programs, with their tools. They are not your tools: use only the tools that you have now.
The conversation above leaves out the earlier model's reasoning, the context that the earlier program added, such as reminders and skill text, and all before the newest compaction other than its summary and what that compaction kept. Long tool results are shortened, and older images are left out.
</harness-switch>`;
}

/** A marker's ID: "hs-" and a UUID. */
export const MARKER_ID =
  /^hs-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const MARKER =
  /^<harness-switch id="([^"]*)" from="([^"]*)" to="([^"]*)">\n([\s\S]*)\n<\/harness-switch>$/;

/** The marker in a text, or null for any other text. */
export function readMarker(text: string): Marker | null {
  // A cheap test first: the parsers call this on long texts too.
  if (!text.startsWith("<harness-switch ")) return null;
  const match = MARKER.exec(text);
  const [, id = "", from = "", to = "", note = ""] = match ?? [];
  if (!MARKER_ID.test(id)) return null;
  return { id, from: sideOf(from), to: sideOf(to), note };
}

function sideOf(text: string): Side {
  const space = text.indexOf(" ");
  return space === -1
    ? { harness: text, model: null }
    : { harness: text.slice(0, space), model: text.slice(space + 1) };
}

/**
 * The divider of a marker's text: for a harness switch "Switched from Claude
 * Code · claude-opus-5-5 to Codex · gpt-6.2-sol", with the note as its text;
 * for a merge's opening marker "Merged from <name>", with the merge; for its
 * end marker "End of the merge from <name>", with the merge's ID. Null for a
 * text that holds no marker.
 */
export function markerDivider(text: string, time: string | null): Item | null {
  const trimmed = text.trim();
  const end = readMergeEnd(trimmed);
  if (end)
    return {
      kind: "divider",
      label: `End of the merge from ${end.name}`,
      text: "",
      time,
      mergeEnd: end.id,
    };
  // Only a merge of turns as history is a marker alone. A prompt of
  // another way always holds its body (promptMerge).
  const merge = readMergeMarker(trimmed);
  if (merge && merge.body === "" && merge.marker.way === "turns")
    return mergeDivider({ ...merge.marker, as: "history" }, "", time);
  const marker = readMarker(trimmed);
  if (!marker) return null;
  return {
    kind: "divider",
    label: `Switched from ${sideName(marker.from)} to ${sideName(marker.to)}`,
    text: marker.note,
    time,
  };
}

/** How a merge came over: its way, such as "turns". */
export const MERGE_WAYS = ["message", "blocks", "turns"] as const;
export type MergeWay = (typeof MERGE_WAYS)[number];

/** The branch whose turns a merge brought over: its agent's ID and name, its harness, and its model. */
export type MergeSource = {
  agent: string;
  name: string;
  harness: string;
  model: string | null;
};

/**
 * What a merge's opening marker names: the merge's ID, its way, its source,
 * and how far the source was merged: the byte of the source's page
 * transcript (chain.ts) after which the next merge from it starts.
 */
export type MergeMarker = {
  id: string;
  way: MergeWay;
  source: MergeSource;
  upto: number;
};

/** The customType of Pi's custom_message entries, with display false, that hold a merge's markers. */
export const PI_MERGE_TYPE = "branch-merge";

/** A merge's ID: "bm-" and a UUID. */
export const MERGE_ID =
  /^bm-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** A new merge ID. It holds no character that a search must escape. */
export function newMergeId(): string {
  return `bm-${crypto.randomUUID()}`;
}

/** A name as an attribute's value: no quote and no line break. */
function attribute(text: string): string {
  return text.replace(/["\n\r]/g, "'");
}

/**
 * The opening marker's text, with the note that tells the model where what
 * follows comes from. Without it, a model takes merged replies for its own,
 * and then calls them made up (research of 2026-12-05, Claude Code).
 */
export function mergeMarkerText(marker: MergeMarker): string {
  const { id, way, source, upto } = marker;
  const program = [harnessName(source.harness), source.model]
    .filter(Boolean)
    .join(" with the model ");
  const name = attribute(source.name);
  const head = `<branch-merge id="${id}" way="${way}" agent="${attribute(source.agent)}" name="${name}" harness="${attribute(source.harness)}" model="${attribute(source.model ?? "")}" upto="${upto}">`;
  const note =
    way === "turns"
      ? `The turns that follow come from the branch "${name}" of this conversation, which ran in ${program}. They are part of this conversation's history now. You did not write the assistant turns among them: another model did, with its own tools. Its tool calls are not your tools: use only the tools that you have.`
      : way === "blocks"
        ? `The text after this marker quotes prompts and replies of the branch "${name}" of this conversation, which ran in ${program}, word for word.`
        : `The text after this marker is a message from the branch "${name}" of this conversation, which ran in ${program}: what it found.`;
  return `${head}\n${note}\n</branch-merge>`;
}

/** The end marker of a merge of turns as history. */
export function mergeEndText(id: string, name: string): string {
  return `<branch-merge-end id="${id}" name="${attribute(name)}"/>`;
}

const MERGE =
  /^<branch-merge id="([^"]*)" way="([^"]*)" agent="([^"]*)" name="([^"]*)" harness="([^"]*)" model="([^"]*)" upto="(\d+)">\n[\s\S]*?\n<\/branch-merge>/;

/**
 * The merge marker at the start of a text, with the text after it: empty
 * for an opening marker alone, the body for a merge as a prompt. Null for
 * any other text.
 */
export function readMergeMarker(
  text: string,
): { marker: MergeMarker; body: string } | null {
  if (!text.startsWith("<branch-merge ")) return null;
  const match = MERGE.exec(text);
  if (!match) return null;
  const [all, id = "", way, agent = "", name = "", harness = "", model = ""] =
    match;
  if (!MERGE_ID.test(id) || !MERGE_WAYS.includes(way as MergeWay)) return null;
  return {
    marker: {
      id,
      way: way as MergeWay,
      source: { agent, name, harness, model: model || null },
      upto: Number(match[7]),
    },
    body: text.slice(all.length).replace(/^\n\n/, ""),
  };
}

const MERGE_END = /^<branch-merge-end id="([^"]*)" name="([^"]*)"\/>$/;

/** The merge's ID and its source's name in an end marker, or null for any other text. */
export function readMergeEnd(
  text: string,
): { id: string; name: string } | null {
  if (!text.startsWith("<branch-merge-end ")) return null;
  const [, id = "", name = ""] = MERGE_END.exec(text) ?? [];
  return MERGE_ID.test(id) ? { id, name } : null;
}

/** A merge's divider, "Merged from <name>", with `text` as its text. */
function mergeDivider(merge: Merge, text: string, time: string | null): Item {
  return {
    kind: "divider",
    label: `Merged from ${merge.source.name}`,
    text,
    time,
    merge,
  };
}

/**
 * A prompt whose text starts with a merge's opening marker, as the merge's
 * divider with the body as its text: a merge by message, by blocks, or of
 * turns as text. Any other item as it is.
 */
export function promptMerge(item: Item): Item {
  if (item.kind !== "prompt") return item;
  const merge = readMergeMarker(item.text);
  if (!merge || merge.body === "") return item;
  return {
    ...mergeDivider({ ...merge.marker, as: "prompt" }, merge.body, item.time),
    ...(item.id !== undefined && { id: item.id }),
    ...(item.absorbed && { absorbed: true }),
  };
}

/** What a branch's start marker names: the branch and the agent that it left. */
export type BranchStart = {
  agent: string;
  name: string;
  parent: string;
  /** The parent's name, or its ID when its record is gone. */
  parentName: string;
  /** How many of the parent's turns the branch kept. */
  turns: number;
  /** The folder that the branch runs in, which is its parent's. */
  folder: string;
};

/**
 * The marker of a branch's start, with the note that tells the model which
 * agent it is now. Without it, a branch takes itself for its parent: it
 * waits on the parent's workers, goes on with the parent's open tasks, and
 * changes the checkout under the parent (2026-12-05, three branches of one
 * conversation).
 */
export function branchStartText(start: BranchStart): string {
  const name = attribute(start.name);
  const parent = attribute(start.parentName);
  const kept =
    start.turns > 0 ? `, up to the end of its turn ${start.turns}` : "";
  const head = `<branch-start agent="${attribute(start.agent)}" name="${name}" parent="${attribute(start.parent)}" parent-name="${parent}">`;
  const note = `You are a new agent from here on: "${name}", with the ID ${start.agent}. This conversation is a branch: a copy of the conversation of the agent "${parent}" (${start.parent})${kept}. Everything above this prompt was said and done by "${parent}", not by you, also where it says "I". "${parent}" goes on from the same point by itself.
What "${parent}" started stays its own: its workers and sub-agents, its background tasks, and its open tasks and promises. Its background tasks did not come along. Do not wait on, prompt, answer, stop, close, or clean up after its workers, and do not go on with its open tasks, unless the prompt below asks for it.
You run in the folder of "${parent}", which it and its other branches use too: ${start.folder}. Reading there is fine. Before you change files or the checkout there, such as with a commit, a rebase, or a checkout, decide whether you need a folder of your own, such as a git worktree, and say which one you use.
\`echo $AMA_AGENT\` prints your ID. The prompt below is the first one to you.`;
  return `${head}\n${note}\n</branch-start>`;
}

const BRANCH_START =
  /^(<branch-start [^\n]* parent-name="([^"\n]*)">\n([\s\S]*?)\n<\/branch-start>)\n\n/;

/**
 * A branch's first prompt as it was typed, with the marker of its start
 * split off its text into `branchStart`. Any other item as it is.
 */
export function promptBranch(item: Item): Item {
  if (item.kind !== "prompt" || !item.text.startsWith("<branch-start "))
    return item;
  const [all, marker] = BRANCH_START.exec(item.text) ?? [];
  if (all === undefined || marker === undefined) return item;
  return { ...item, text: item.text.slice(all.length), branchStart: marker };
}

/** A prompt's text with the marker of a branch's start before it, as the transcript holds it. */
export const branchStartPrefix = (marker: string) => `${marker}\n\n`;

/** The parent's name and the note of a branch's start marker, for the page's fold. */
export function readBranchStart(
  marker: string,
): { parentName: string; note: string } | null {
  const [, , parentName, note] =
    BRANCH_START.exec(branchStartPrefix(marker)) ?? [];
  return parentName === undefined || note === undefined
    ? null
    : { parentName, note };
}
