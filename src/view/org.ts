// The org notes (ORG-NOTES.org): what the server and the pages share about
// them. The server keeps every org file of the notes folder parsed in memory
// (src/server/org.ts) and answers under /api/org. A page gets a file's text
// and parses it itself (src/shared/org.ts). This module holds the JSON of
// the routes and of the stream's event "org", the checks of a request, the
// tree's filters, and the match of a heading against them. It uses no Bun or
// DOM APIs.

import {
  type Heading,
  type Org,
  type Tie,
  tagError,
  tagOf,
} from "../shared/org.ts";
import { noteText } from "../shared/org-edit.ts";
import { agentName } from "./agent-links.ts";
import { labelError } from "./view.ts";

/** A heading as the routes name it. `start` is where its line starts in its file's text. */
export type OrgHeading = Pick<
  Heading,
  | "start"
  | "level"
  | "todo"
  | "done"
  | "title"
  | "tags"
  | "inheritedTags"
  | "id"
  | "tie"
>;

/** A note with a tie, as the stream carries it (rule 6), with the file that holds it. */
export interface OrgHead extends OrgHeading {
  tie: Tie;
  file: string;
}

/** A file that holds no notes: a conflict copy of Syncthing, or a file that does not read. */
export interface OrgProblem {
  /** The file's path under the notes folder, or "" for the folder itself. */
  path: string;
  problem: string;
}

/** A file of the tree. */
export interface OrgFileJson {
  /** Its path under the notes folder, as "projects/tidepool.org". */
  path: string;
  /** Its #+TITLE, or null. */
  title: string | null;
  /** How many headings it has, and how many of them have a tie. */
  notes: number;
  ties: number;
  /**
   * With a filter: the headings that match, in the file's order, and the
   * version of the text that their places are in, as a change names a
   * heading without an ID.
   */
  matches?: OrgHeading[];
  version?: string;
}

/**
 * GET /api/org/tree: the notes folder's files that read, in the paths'
 * order, its problems, and the tags of its headings, own and inherited. The
 * folders are those of the paths. With a filter, only the files with a
 * heading that matches, which hold the first MATCH_CAP headings that match,
 * and `matched` counts all of them (O16).
 */
export interface OrgTreeJson {
  files: OrgFileJson[];
  problems: OrgProblem[];
  tags: string[];
  matched?: number;
}

/** The most headings that the tree's filter answers: a broad search would answer many megabytes (O16). */
export const MATCH_CAP = 500;

/**
 * A file's whole text, as GET /api/org/file and each change answer it.
 * `version` names that text: a change names a heading without an ID by its
 * place in this text and this version (Name).
 */
export interface OrgFileTextJson {
  path: string;
  text: string;
  version: string;
}

/** A note of a conversation: its head, its title and text in the form of a card's edit (noteText, D41), and its file's version. */
export interface OrgNoteJson extends OrgHead {
  text: string;
  version: string;
}

/**
 * GET /api/org/notes: each note whose tie names one agent, and the file
 * that a new note on the agent goes into by default (D7, D27).
 */
export interface OrgNotesJson {
  notes: OrgNoteJson[];
  defaultFile: string;
}

/**
 * The stream's event "org" (rule 6). `files` are the paths of the files
 * that changed, also those that went, and `heads` all notes with a tie in
 * them now: a page drops the heads of those files and takes these. With
 * `full`, `heads` holds every tied note of the folder, in place of those
 * that the page holds, and every file may have changed. `problems` are all
 * of the folder's problems.
 */
export interface OrgChangeJson {
  heads: OrgHead[];
  files: string[];
  problems: OrgProblem[];
  full?: true;
}

/**
 * A heading of a file: by its ID, or by where its line starts in the text
 * that the caller read there, and that text's version (OrgFileTextJson).
 */
export type Name = { id: string } | { at: number; version: string };

/** Where a note goes: under a heading of the file, or with null at its end, at the first level. */
export interface Place {
  file: string;
  under: Name | null;
}

/** What the caller started an edit with, and the text as edited. */
export interface Edit {
  start: string;
  edited: string;
}

/**
 * A new note's tie as a request names it: an agent link, to a block or to
 * a conversation, the range of the marked text, and what the block is, such
 * as "reply at 14:12". The server adds the agent's name (AMA_FROM).
 */
export type TieRequest = Pick<Tie, "source" | "range"> & {
  what: string | null;
};

/** POST /api/org/notes: a new note (D7, D25, D26). */
export interface NewNoteRequest {
  title: string;
  text: string;
  todo: string | null;
  /** ama's labels, which become the heading's tags. */
  labels: string[];
  /** Where it goes, or null for the default file of its tie's conversation, at its end (D7). */
  to: Place | null;
  tie: TieRequest | null;
}

/**
 * POST /api/org/note: a change of one note, which `heading` names in `file`.
 * Tags change by org tags as written, in either case. A label's hyphen
 * becomes "_" (tagOf), as in a new note's labels. "id" gives the note an
 * ID when it has none (D6), and the answer names it. "delete" moves the
 * note into trash.org, and "erase" removes it for good.
 */
export type NoteChangeRequest = { file: string; heading: Name } & (
  | ({ action: "edit" } & Edit)
  | { action: "done" | "open" | "delete" | "erase" | "id" }
  | { action: "tags"; add: string[]; remove: string[] }
  | { action: "move"; to: Place }
);

/** POST /api/org/file: the accept of an edit of a whole file (D33). */
export interface AcceptRequest extends Edit {
  path: string;
}

/**
 * What the conflict marks of an overlap name the two versions (D33): the
 * edit, and the file as it is now. git merge-file names a version after its
 * file, so the merge names its files so (src/notes/merge.ts).
 */
export const MARK_NAMES = { yours: "yours", file: "the file" } as const;
const OPENS = `<<<<<<< ${MARK_NAMES.yours}`;
const CLOSES = `>>>>>>> ${MARK_NAMES.file}`;
/**
 * A line that opens the edit's version or closes the file's: the accept
 * refuses while one is left. A line of equal signs alone is none, since a
 * note can hold one.
 */
export const NAMED_MARK = new RegExp(`^(?:${OPENS}|${CLOSES})$`, "m");
/** A line of the marks, also the equal signs between the versions: the editor colors it. */
export const MARK_LINE = new RegExp(`^(?:${OPENS}|=======|${CLOSES})$`);

/**
 * The answer of each change route. `files` holds the text of each file
 * that the change wrote. The cache and the stream get it only with the
 * watch's next report, so a page goes on with these texts.
 *
 * - done (200): the change is made. A new note has its `id`, and so has
 *   the answer of the action "id".
 * - overlap (409): the edit and the file changed the same lines. Nothing
 *   is written. `text` is the merge with its marks, and `base` the text
 *   that the next accept starts from.
 * - changed (409): the file changed in every try, or the heading is no
 *   longer there for sure. The page reads the file again.
 * - refused (400): org or the folder does not take the change, for the
 *   reason of `error`.
 */
export type OrgChangeAnswer = { files: OrgFileTextJson[] } & (
  | { kind: "done"; id?: string }
  | { kind: "overlap"; error: string; text: string; base: string }
  | { kind: "changed" | "refused"; error: string }
);

export const ORG_STATES = ["open", "done"] as const;
export type OrgState = (typeof ORG_STATES)[number];

/** The tree's filters (D40). A heading passes each one that is set. */
export interface OrgFilters {
  /** Text that the heading's title or own text holds, in any case. */
  search: string;
  /** A heading with an open TODO word, or with a done one. */
  state: OrgState | null;
  /** Tags that the heading has, as its own or inherited. */
  tags: string[];
}

/** The filters that a query names: search, state, and tag, which may repeat. */
export function readOrgFilters(params: URLSearchParams): {
  filters: OrgFilters;
  errors: string[];
} {
  const errors: string[] = [];
  const state = params.get("state");
  if (state !== null && !(ORG_STATES as readonly string[]).includes(state))
    errors.push(`state is one of ${ORG_STATES.join(", ")}, not "${state}"`);
  return {
    filters: {
      search: params.get("search") ?? "",
      state: state as OrgState | null,
      tags: params.getAll("tag"),
    },
    errors,
  };
}

/** The query of `filters`, which readOrgFilters reads back: the notes page's address and the tree's route take it. */
export function orgFilterQuery(filters: OrgFilters): URLSearchParams {
  const query = new URLSearchParams();
  if (filters.search) query.set("search", filters.search);
  if (filters.state) query.set("state", filters.state);
  for (const tag of filters.tags) query.append("tag", tag);
  return query;
}

/** Whether `filters` set nothing, so that every heading passes. */
export const noOrgFilter = (filters: OrgFilters): boolean =>
  !filters.search && !filters.state && !filters.tags.length;

/** The test of a heading against `filters`, for the headings of one parsed file with its text. */
export function orgMatcher(
  filters: OrgFilters,
): (heading: Heading, text: string) => boolean {
  const search = filters.search
    ? new RegExp(RegExp.escape(filters.search), "iu")
    : null;
  return (heading, text) =>
    (filters.state === null ||
      (heading.todo !== null && heading.done === (filters.state === "done"))) &&
    filters.tags.every(
      (tag) =>
        heading.tags.includes(tag) || heading.inheritedTags.includes(tag),
    ) &&
    (search === null ||
      search.test(heading.title) ||
      search.test(text.slice(heading.textStart, heading.textEnd)));
}

/** The heading as the routes name it. */
export function orgHeading(heading: Heading): OrgHeading {
  const { start, level, todo, done, title, tags, inheritedTags, id, tie } =
    heading;
  return { start, level, todo, done, title, tags, inheritedTags, id, tie };
}

/**
 * The note of a file in the form of GET /api/org/notes: the server's cache
 * builds it so, and a page from the text that a change answered.
 */
export function noteOf(
  path: string,
  org: Org,
  heading: Heading,
  version: string,
): OrgNoteJson {
  return {
    ...orgHeading(heading),
    tie: heading.tie as Tie,
    file: path,
    text: noteText(org, heading),
    version,
  };
}

/** Whether the tie names the conversation of `agent`, "<machine>:<agent ID>", or a block of it. */
export const tiedTo = (tie: Tie, agent: string): boolean =>
  agentName(tie.source)?.split("#")[0] === agent;

/** Why `value` is no text, or null. */
const textError = (value: unknown, key: string): string | null =>
  typeof value === "string" ? null : `${key} is text`;

/** The heading that `value` names, or why it names none. */
function readName(value: unknown, key: string): Name | string {
  const v = (value ?? {}) as Partial<Record<string, unknown>>;
  if (typeof v.id === "string" && v.id) return { id: v.id };
  if (
    Number.isSafeInteger(v.at) &&
    (v.at as number) >= 0 &&
    typeof v.version === "string" &&
    v.version
  )
    return { at: v.at as number, version: v.version };
  return `${key} names a heading by {id}, or by {at, version}: its place in the text that you read, and that text's version`;
}

/** The place that `value` names, or why it names none. */
function readPlace(value: unknown, key: string): Place | string {
  const v = (value ?? {}) as Partial<Record<string, unknown>>;
  if (typeof v.file !== "string" || !v.file)
    return `${key}.file is the path of a notes file`;
  if (v.under === undefined || v.under === null)
    return { file: v.file, under: null };
  const under = readName(v.under, `${key}.under`);
  return typeof under === "string" ? under : { file: v.file, under };
}

/** The org tags of `value`, which may be missing, each label's hyphen as "_", or why it holds none. */
function readTags(value: unknown, key: string): string[] | string {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((v) => typeof v !== "string"))
    return `${key} is a list of tags`;
  const tags = value.map(tagOf);
  return tags.map(tagError).find((e) => e !== null) ?? [...new Set(tags)];
}

/** The labels of `value`, which may be missing, or why it holds none. */
function readLabels(value: unknown, key: string): string[] | string {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return `${key} is a list of labels`;
  return value.map(labelError).find((e) => e !== null) ?? [...new Set(value)];
}

const WHAT_MAX = 200;

function readTie(value: unknown): TieRequest | null | string {
  if (value === undefined || value === null) return null;
  const v = value as Partial<Record<string, unknown>>;
  if (typeof v.source !== "string" || agentName(v.source) === null)
    return `tie.source is an agent link, as ama:storm:quiet-otter-k7m2x#52040.0.mx7l3b2c, not ${JSON.stringify(v.source)}`;
  const range = v.range ?? null;
  if (
    range !== null &&
    !(
      Array.isArray(range) &&
      range.length === 2 &&
      range.every(Number.isSafeInteger) &&
      0 <= range[0] &&
      range[0] < range[1]
    )
  )
    return `tie.range is [start, end], two whole numbers with 0 <= start < end, or null, not ${JSON.stringify(range)}`;
  const what = v.what ?? null;
  if (
    what !== null &&
    (typeof what !== "string" || what.length > WHAT_MAX || /[\n\r]/.test(what))
  )
    return `tie.what is one line of at most ${WHAT_MAX} characters, or null`;
  return {
    source: v.source,
    range: range as [number, number] | null,
    what: what as string | null,
  };
}

/** The new note that a request's body asks for, or why it asks for none. */
export function readNewNote(body: unknown): NewNoteRequest | string {
  const b = (body ?? {}) as Partial<Record<string, unknown>>;
  const bad = textError(b.title, "title") ?? textError(b.text ?? "", "text");
  if (bad) return bad;
  const todo = b.todo ?? null;
  if (todo !== null && (typeof todo !== "string" || !todo))
    return "todo is a TODO word of the file, or null";
  const labels = readLabels(b.labels, "labels");
  if (typeof labels === "string") return labels;
  const to = b.to === undefined || b.to === null ? null : readPlace(b.to, "to");
  if (typeof to === "string") return to;
  const tie = readTie(b.tie);
  if (typeof tie === "string") return tie;
  return {
    title: b.title as string,
    text: (b.text ?? "") as string,
    todo: todo as string | null,
    labels,
    to,
    tie,
  };
}

/** The change of a note that a request's body asks for, or why it asks for none. */
export function readNoteChange(body: unknown): NoteChangeRequest | string {
  const b = (body ?? {}) as Partial<Record<string, unknown>>;
  if (typeof b.file !== "string" || !b.file)
    return "file is the path of a notes file";
  const heading = readName(b.heading, "heading");
  if (typeof heading === "string") return heading;
  const named = { file: b.file, heading };
  switch (b.action) {
    case "edit":
      return (
        textError(b.start, "start") ??
        textError(b.edited, "edited") ?? {
          ...named,
          action: "edit",
          start: b.start as string,
          edited: b.edited as string,
        }
      );
    case "done":
    case "open":
    case "delete":
    case "erase":
    case "id":
      return { ...named, action: b.action };
    case "tags": {
      const add = readTags(b.add, "add");
      if (typeof add === "string") return add;
      const remove = readTags(b.remove, "remove");
      if (typeof remove === "string") return remove;
      return { ...named, action: "tags", add, remove };
    }
    case "move": {
      const to = readPlace(b.to, "to");
      return typeof to === "string" ? to : { ...named, action: "move", to };
    }
    default:
      return 'the action is "edit", "done", "open", "tags", "move", "delete", "erase", or "id"';
  }
}

/** The accept of a whole file that a request's body asks for, or why it asks for none. */
export function readAccept(body: unknown): AcceptRequest | string {
  const b = (body ?? {}) as Partial<Record<string, unknown>>;
  if (typeof b.path !== "string" || !b.path)
    return "path is the path of a notes file";
  return (
    textError(b.start, "start") ??
    textError(b.edited, "edited") ?? {
      path: b.path,
      start: b.start as string,
      edited: b.edited as string,
    }
  );
}
