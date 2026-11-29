// The marker of a harness switch: the last line of a transcript's imported
// part (BRIEF.org, "The harness switch"). One text form serves every harness:
//
//   <harness-switch id="hs-<UUID>" from="HARNESS MODEL" to="HARNESS MODEL">
//   the note for the model
//   </harness-switch>
//
// The ID lets a plain search find the marker's line (chain.ts). Each
// format's writer puts the text into a line of its own kind, and each parser
// turns that line into a divider with markerDivider. The page imports this
// file, so it uses no Bun or DOM APIs.

import type { Item } from "./entries.ts";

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
 * The divider of a marker's text, such as "Switched from Claude Code ·
 * claude-opus-5-5 to Codex · gpt-6.2-sol", with the note as its text. Null
 * for a text that holds no marker.
 */
export function markerDivider(text: string, time: string | null): Item | null {
  const marker = readMarker(text.trim());
  if (!marker) return null;
  return {
    kind: "divider",
    label: `Switched from ${sideName(marker.from)} to ${sideName(marker.to)}`,
    text: marker.note,
    time,
  };
}
