// Notes (BRIEF.org, "Notes"): Markdown notes that Robert, or an agent on his
// request, takes on the agents' conversations. The server keeps each note
// as a Markdown file in config.yaml's notes-dir (src/server/notes.ts), and
// the pages show them beside the conversations and on the notes page. This
// module holds what the server, the pages, and the CLI share: a note, its
// title, its section, the filter of a list, and the checks of a request. It
// uses no Bun or DOM APIs.

import { agentName, noteOfLink } from "./agent-links.ts";
import { firstWords } from "./pins.ts";
import {
  labelError,
  matchesLabels,
  readLabelFilter,
  splitName,
} from "./view.ts";

/** Where a note comes from: an agent's conversation, or a block of it. */
export interface NoteSource {
  /** The agent link, as ama:storm:quiet-otter-k7m2x or ama:storm:quiet-otter-k7m2x#81234.0.mif3k2l9. */
  link: string;
  /** The agent's name when the note took the source, which outlives the agent. */
  agent: string | null;
  /** Its workspace's label then. */
  workspace: string | null;
  /** What the source was, such as "reply at 13:19". */
  what: string | null;
  /** The text of the block that the note marks: its start and end in the text of the block's rendered Markdown. */
  range?: TextRange;
}

/** A start and an end in a text, start before end. */
export type TextRange = [number, number];

/** Why `value` is no TextRange, or null. */
export function rangeError(value: unknown): string | null {
  return Array.isArray(value) &&
    value.length === 2 &&
    value.every(Number.isSafeInteger) &&
    0 <= value[0] &&
    value[0] < value[1]
    ? null
    : `a source's range is [start, end], two whole numbers with 0 <= start < end, not ${JSON.stringify(value)}`;
}

export interface Note {
  /** The file's name without ".md". */
  id: string;
  /** The note's Markdown. A first line "# <title>" names it. */
  body: string;
  labels: string[];
  done: boolean;
  /** ISO times. */
  created: string;
  updated: string;
  sources: NoteSource[];
  /** The section that Robert named for it on the notes page, or null: then its conversation is its section. */
  section: string | null;
  /** A hash of the file, which an edit names to tell a change in between. */
  rev: string;
}

/** A source that a request names: the server adds the agent's names. */
export interface SourceRequest {
  link: string;
  what: string | null;
  range?: TextRange;
}

/** What POST /api/notes makes. */
export interface NoteDraft {
  body: string;
  labels: string[];
  done: boolean;
  sources: SourceRequest[];
  section: string | null;
}

/**
 * What POST /api/notes/<id> changes. Only an edit names the revision that
 * it changes: the others change a part that a concurrent edit keeps.
 */
export type NoteChange =
  | { action: "edit"; rev: string; body: string }
  | { action: "append"; text: string; sources: SourceRequest[] }
  | { action: "labels"; add: string[]; remove: string[] }
  | { action: "done"; done: boolean }
  | { action: "delete" };

/** A body's longest length, in characters. */
export const NOTE_MAX = 1_000_000;
const WHAT_MAX = 200;
const SECTION_MAX = 80;

/** Why `name` names no section, or null: a section's name is one line of text. */
export function sectionError(name: unknown): string | null {
  return typeof name === "string" &&
    name.trim() === name &&
    name.length > 0 &&
    name.length <= SECTION_MAX &&
    !/[\n\r]/.test(name)
    ? null
    : `a section's name is one line of 1 to ${SECTION_MAX} characters, without spaces at its ends, not ${JSON.stringify(name)}`;
}

/**
 * The note's title: the text of its first line when that is a heading
 * "# ", or else the first words of its text.
 */
export function noteTitle(body: string): string {
  const heading = /^# +(.*\S)/.exec(body)?.[1];
  return heading ?? (firstWords(body).name || "Empty note");
}

/**
 * The notes whose text links each note, by the linked note's ID, in the
 * order of `notes` ("Linked from", BRIEF.org, "Note links"). A link counts
 * in the form that the app writes, [text](ama:note:ID), and a note's link
 * to itself does not.
 */
export function linksBetween(notes: Iterable<Note>): Map<string, string[]> {
  const from = new Map<string, string[]>();
  for (const note of notes)
    for (const [, link] of note.body.matchAll(/\]\((ama:note:[^\s)]+)\)/g)) {
      const to = noteOfLink(link ?? "");
      if (to === null || to === note.id) continue;
      const list = from.get(to) ?? [];
      if (!list.includes(note.id)) list.push(note.id);
      from.set(to, list);
    }
  return from;
}

/** The body with the title `title`: in place of its heading, or before its text. */
export function withTitle(body: string, title: string): string {
  const rest = /^# .*/.test(body)
    ? body.replace(/^# .*\n*/, "")
    : body.replace(/^\n+/, "");
  return rest ? `# ${title}\n\n${rest}` : `# ${title}\n`;
}

/** The body with `text` as a new paragraph at its end. */
export function appendText(body: string, text: string): string {
  const kept = body.trimEnd();
  return `${kept ? `${kept}\n\n` : ""}${text.trim()}\n`;
}

/** The agent of a source's link, as "<machine>:<agent ID>", or null without a machine. */
export function sourceAgent(link: string): string | null {
  const name = agentName(link)?.split("#")[0];
  return name && splitName(name) ? name : null;
}

export const NOTE_STATES = ["active", "done", "all"] as const;
export type NoteState = (typeof NOTE_STATES)[number];

export interface NoteFilters {
  /**
   * The notes of one agent, "<machine>:<agent ID>", or its ID alone, which
   * an agent knows of itself ($AMA_AGENT), or null for all.
   */
  agent: string | null;
  /** The label filter's terms, as the overview's (readLabelFilter). */
  labels: string[];
  state: NoteState;
  /** Text to find in the body, the labels, or a source's names. */
  search: string;
}

export const DEFAULT_NOTE_FILTERS: NoteFilters = {
  agent: null,
  labels: [],
  state: "active",
  search: "",
};

/** The filters that the query of GET /api/notes or of the notes page names. */
export function readNoteFilters(params: URLSearchParams): {
  filters: NoteFilters;
  errors: string[];
} {
  const filters = { ...DEFAULT_NOTE_FILTERS };
  const errors: string[] = [];
  const agent = params.get("agent");
  if (agent !== null) {
    if (agentName(`ama:${agent}`) === agent) filters.agent = agent;
    else errors.push(`agent names [<machine>:]<agent ID>, not "${agent}"`);
  }
  const labels = readLabelFilter(params.get("label"));
  if (typeof labels === "string") errors.push(labels);
  else filters.labels = labels;
  const state = params.get("state");
  if (state !== null) {
    if ((NOTE_STATES as readonly string[]).includes(state))
      filters.state = state as NoteState;
    else
      errors.push(`state is one of ${NOTE_STATES.join(", ")}, not "${state}"`);
  }
  filters.search = params.get("search") ?? "";
  return { filters, errors };
}

/** The query that names `filters`, without the defaults. */
export function noteQuery(filters: NoteFilters): URLSearchParams {
  const params = new URLSearchParams();
  if (filters.agent) params.set("agent", filters.agent);
  if (filters.labels.length) params.set("label", filters.labels.join(","));
  if (filters.state !== DEFAULT_NOTE_FILTERS.state)
    params.set("state", filters.state);
  if (filters.search) params.set("search", filters.search);
  return params;
}

/** Whether `note` has a source in the conversation of `agent`, as NoteFilters names it. */
export const isNoteOf = (note: Note, agent: string): boolean =>
  note.sources.some((s) => {
    const name = sourceAgent(s.link);
    return name === agent || (!splitName(agent) && name?.endsWith(`:${agent}`));
  });

/** The notes that pass `filters`, newest change first. */
export function filterNotes(
  notes: Iterable<Note>,
  filters: NoteFilters,
): Note[] {
  const search = filters.search.trim().toLowerCase();
  return [...notes]
    .filter(
      (note) =>
        (filters.state === "all" || note.done === (filters.state === "done")) &&
        (filters.agent === null || isNoteOf(note, filters.agent)) &&
        matchesLabels(note.labels, filters.labels) &&
        (!search ||
          [
            note.body,
            note.section ?? "",
            ...note.labels,
            ...note.sources.flatMap((s) => [s.agent ?? "", s.workspace ?? ""]),
          ]
            .join("\n")
            .toLowerCase()
            .includes(search)),
    )
    .sort((a, b) => b.updated.localeCompare(a.updated));
}

/** The source that a request names, or why it names none. */
function readSource(value: unknown): SourceRequest | string {
  const v = value as Partial<Record<string, unknown>> | null;
  if (typeof v?.link !== "string" || agentName(v.link) === null)
    return `a source's link is an agent link, as ama:storm:quiet-otter-k7m2x, not ${JSON.stringify(v?.link)}`;
  const what = v.what ?? null;
  if (
    what !== null &&
    (typeof what !== "string" || what.length > WHAT_MAX || /[\n\r]/.test(what))
  )
    return `a source's "what" is one line of at most ${WHAT_MAX} characters`;
  if (v.range === undefined) return { link: v.link, what };
  return (
    rangeError(v.range) ?? { link: v.link, what, range: v.range as TextRange }
  );
}

function readSources(value: unknown): SourceRequest[] | string {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return "sources is a list";
  const sources = value.map(readSource);
  return (
    sources.find((s) => typeof s === "string") ?? (sources as SourceRequest[])
  );
}

function readLabels(value: unknown, key: string): string[] | string {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return `${key} is a list of labels`;
  const error = value.map(labelError).find((e) => e !== null);
  return error ?? [...new Set(value as string[])];
}

function readBody(value: unknown, key: string): string | { error: string } {
  if (typeof value !== "string") return { error: `${key} is text` };
  if (value.length > NOTE_MAX)
    return { error: `${key} holds at most ${NOTE_MAX} characters` };
  return value;
}

/** The note that a request's body asks to make, or why it asks for none. */
export function readNoteDraft(body: unknown): NoteDraft | string {
  const b = (body ?? {}) as Partial<Record<string, unknown>>;
  const text = readBody(b.body ?? "", "body");
  if (typeof text !== "string") return text.error;
  const labels = readLabels(b.labels, "labels");
  if (typeof labels === "string") return labels;
  if (b.done !== undefined && typeof b.done !== "boolean")
    return "done is true or false";
  const sources = readSources(b.sources);
  if (typeof sources === "string") return sources;
  const section = b.section ?? null;
  const bad = section === null ? null : sectionError(section);
  if (bad) return bad;
  return {
    body: text,
    labels,
    done: b.done ?? false,
    sources,
    section: section as string | null,
  };
}

/** The change that a request's body asks for, or why it asks for none. */
export function readNoteChange(body: unknown): NoteChange | string {
  const b = (body ?? {}) as Partial<Record<string, unknown>>;
  switch (b.action) {
    case "edit": {
      if (typeof b.rev !== "string" || !b.rev)
        return "an edit names the revision that it changes (rev)";
      const text = readBody(b.body, "body");
      return typeof text === "string"
        ? { action: "edit", rev: b.rev, body: text }
        : text.error;
    }
    case "append": {
      const text = readBody(b.text, "text");
      if (typeof text !== "string") return text.error;
      if (!text.trim()) return "append some text";
      const sources = readSources(b.sources);
      return typeof sources === "string"
        ? sources
        : { action: "append", text, sources };
    }
    case "labels": {
      const add = readLabels(b.add, "add");
      if (typeof add === "string") return add;
      const remove = readLabels(b.remove, "remove");
      return typeof remove === "string"
        ? remove
        : { action: "labels", add, remove };
    }
    case "done":
      return typeof b.done === "boolean"
        ? { action: "done", done: b.done }
        : "done is true or false";
    case "delete":
      return { action: "delete" };
    default:
      return 'the action is "edit", "append", "labels", "done", or "delete"';
  }
}
