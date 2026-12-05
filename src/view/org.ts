// The org notes (ORG-NOTES.org): what the server and the pages share about
// them. The server keeps every org file of the notes folder parsed in memory
// (src/server/org.ts) and answers under /api/org. A page gets a file's text
// and parses it itself (src/shared/org.ts). This module holds the JSON of
// the routes and of the stream's event "org", the tree's filters with their
// checks, and the match of a heading against them. It uses no Bun or DOM
// APIs.

import type { Heading, Tie } from "../shared/org.ts";
import { agentName } from "./agent-links.ts";

/**
 * The file that a delete moves a note into (D31). Its notes show beside no
 * conversation, so the stream and the notes of a conversation leave it out.
 */
export const TRASH = "trash.org";

/** A heading as the routes and the stream name it. */
export type OrgHeading = Pick<
  Heading,
  | "index"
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
  /** With a filter: the headings that match, in the file's order. */
  matches?: OrgHeading[];
}

/**
 * GET /api/org/tree: the notes folder's files that read, in the paths'
 * order, and its problems. The folders are those of the paths. With a
 * filter, only the files with a heading that matches.
 */
export interface OrgTreeJson {
  files: OrgFileJson[];
  problems: OrgProblem[];
}

/**
 * GET /api/org/file: one file's whole text. `rev` names that text: a hash of
 * it, which a later change can send in place of the text it read.
 */
export interface OrgFileTextJson {
  path: string;
  text: string;
  rev: string;
}

/** A note of a conversation: its head, the text of its subtree under its heading's drawer, and its file's `rev`. */
export interface OrgNoteJson extends OrgHead {
  text: string;
  rev: string;
}

/** GET /api/org/notes: each note whose tie names one agent. */
export interface OrgNotesJson {
  notes: OrgNoteJson[];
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
  const { index, level, todo, done, title, tags, inheritedTags, id, tie } =
    heading;
  return { index, level, todo, done, title, tags, inheritedTags, id, tie };
}

/** Whether the tie names the conversation of `agent`, "<machine>:<agent ID>", or a block of it. */
export const tiedTo = (tie: Tie, agent: string): boolean =>
  agentName(tie.source)?.split("#")[0] === agent;
