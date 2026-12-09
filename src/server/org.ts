// The org notes' cache (ORG-NOTES.org, D21, and "The sync with the file
// system"): every org file of the notes folder, parsed, in memory. The one
// idea: the cache comes only from reading files (rule 1). It follows the
// folder through watchFolder, reads each file that the watch reports whole,
// and parses it whole (rule 4). No write changes it: a write of ama reaches
// it with the watch's next report, as Robert's edit in Emacs does.
//
// The cache also holds the folder's problems: Syncthing's conflict copies,
// and each file that does not read. Such a file holds no notes. Each change
// goes to the pages as the stream's event "org" (rule 6), with the tied
// notes of the files that changed only. The routes of /api/org are at the
// end: they read the cache, and change the files with src/notes/changes.ts.

import { homedir } from "node:os";
import { join } from "node:path";
import {
  acceptFile,
  addNote,
  deleteNote,
  editNote,
  eraseNote,
  type Folder,
  giveId,
  INBOX,
  markDone,
  markOpen,
  moveNote,
  type Result,
  TRASH,
  tagNote,
  textVersion,
} from "../notes/changes.ts";
import {
  type FolderChange,
  isNotesFile,
  readText,
  watchFolder,
} from "../notes/files.ts";
import { errorMessage } from "../shared/errors.ts";
import {
  DEFAULT_TODO,
  type Heading,
  type Org,
  parseOrg,
  type Tie,
  type TodoWords,
  tagOf,
} from "../shared/org.ts";
import { agentName, blockLink } from "../view/agent-links.ts";
import {
  MATCH_CAP,
  noOrgFilter,
  noteOf,
  type OrgChangeAnswer,
  type OrgChangeJson,
  type OrgFileJson,
  type OrgFileTextJson,
  type OrgHead,
  type OrgNoteJson,
  type OrgProblem,
  type OrgTreeJson,
  orgHeading,
  orgMatcher,
  readAccept,
  readNewNote,
  readNoteChange,
  readOrgFilters,
  tiedTo,
} from "../view/org.ts";
import { splitName } from "../view/view.ts";
import type { Locate } from "./actions.ts";
import { errorResponse } from "./checks.ts";
import { editorCommand } from "./edit.ts";
import { runOpener } from "./links.ts";

/** config.yaml's notes-dir as a path, with "~/" from the home folder, or the state folder's "notes" for null. */
export function notesFolder(notesDir: string | null, stateDir: string): string {
  if (notesDir === null) return join(stateDir, "notes");
  return notesDir.startsWith("~/")
    ? join(homedir(), notesDir.slice(2))
    : notesDir;
}

/** A file that reads, parsed, with its text's version and its tied notes. */
interface Parsed {
  org: Org;
  version: string;
  tied: Heading[];
}

function parse(path: string, text: string, todo: TodoWords): Parsed {
  const org = parseOrg(text, todo);
  return {
    org,
    version: textVersion(text),
    // The trash's notes show beside no conversation (D31).
    tied: path === TRASH ? [] : org.headings.filter((h) => h.tie),
  };
}

const headOf = (path: string, heading: Heading): OrgHead => ({
  ...orgHeading(heading),
  tie: heading.tie as Tie,
  file: path,
});

const CONFLICT_PROBLEM =
  "a conflict copy of Syncthing: merge it into its file by hand, and delete it";

export class OrgNotes {
  /** The files that read, by path. */
  private files = new Map<string, Parsed>();
  /** The files that do not read, with why. */
  private unread = new Map<string, string>();
  private conflicts: string[] = [];
  /** Why the folder cannot be followed, or null. */
  private folderProblem: string | null = null;
  private dir: string | null = null;
  private todo: TodoWords = DEFAULT_TODO;
  private watch = new AbortController();
  private started: Promise<void> = Promise.resolve();

  /** `emit` hears each change. */
  constructor(private emit: (change: OrgChangeJson) => void) {}

  /**
   * Follows the folder `dir`, whose files without a #+TODO line have the
   * words `todo`, and resolves once the cache holds the folder's files. A
   * call with another folder ends the watch of the last one and starts
   * over. A call with other words parses the files again.
   */
  follow(dir: string, todo: TodoWords): Promise<void> {
    if (dir === this.dir) {
      if (JSON.stringify(todo) !== JSON.stringify(this.todo)) {
        this.todo = todo;
        for (const [path, file] of this.files)
          this.files.set(path, parse(path, file.org.text, todo));
        this.emit(this.snapshot());
      }
      return this.started;
    }
    this.stop();
    const watch = new AbortController();
    this.watch = watch;
    this.dir = dir;
    this.todo = todo;
    this.files.clear();
    this.unread.clear();
    this.conflicts = [];
    this.folderProblem = null;
    let first = true;
    this.started = watchFolder(dir, watch.signal, async (change) => {
      const read = await readFiles(dir, change);
      if (watch.signal.aborted) return;
      this.apply(change, read, first);
      first = false;
    }).catch((err) => {
      if (watch.signal.aborted) return;
      this.folderProblem = `the notes folder ${dir} cannot be followed: ${errorMessage(err)}`;
      console.error(this.folderProblem);
      this.emit(this.snapshot());
    });
    return this.started;
  }

  /** Ends the watch. */
  stop(): void {
    this.watch.abort();
  }

  /** The folder that the changes write into, or null before the first follow. */
  folder(): Folder | null {
    return this.dir === null ? null : { dir: this.dir, todo: this.todo };
  }

  /** All tied notes and the problems, as a stream starts with. */
  snapshot(): OrgChangeJson {
    return {
      heads: [...this.files].flatMap(([path, file]) =>
        file.tied.map((h) => headOf(path, h)),
      ),
      files: [],
      problems: this.problems(),
      full: true,
    };
  }

  /** Takes in a report of the watch and the files' texts that it read. */
  private apply(
    change: FolderChange,
    read: Map<string, Read>,
    first: boolean,
  ): void {
    for (const path of change.gone) {
      this.files.delete(path);
      this.unread.delete(path);
    }
    for (const [path, result] of read) {
      this.files.delete(path);
      this.unread.delete(path);
      // Null for a file that went since the walk: the next walk names it.
      if (typeof result === "string") this.unread.set(path, result);
      else if (result)
        this.files.set(path, parse(path, result.text, this.todo));
    }
    this.conflicts = change.conflicts;
    if (first) {
      this.emit(this.snapshot());
      return;
    }
    const files = [...change.gone, ...read.keys()];
    this.emit({
      heads: files.flatMap((path) =>
        (this.files.get(path)?.tied ?? []).map((h) => headOf(path, h)),
      ),
      files,
      problems: this.problems(),
    });
  }

  private problems(): OrgProblem[] {
    return [
      ...(this.folderProblem
        ? [{ path: "", problem: this.folderProblem }]
        : []),
      ...this.conflicts.map((path) => ({ path, problem: CONFLICT_PROBLEM })),
      ...[...this.unread].map(([path, problem]) => ({ path, problem })),
    ].sort((a, b) => (a.path < b.path ? -1 : 1));
  }

  /** Why the file `path` holds no notes, or undefined. */
  problemOf(path: string): string | undefined {
    return (
      this.unread.get(path) ??
      (this.conflicts.includes(path) ? CONFLICT_PROBLEM : undefined)
    );
  }

  /**
   * The tree: every file that reads, or with a filter those with a heading
   * that matches, up to MATCH_CAP headings in the paths' order (O16), and
   * the problems. With `headings`, every file with all its headings, for
   * the palette of a move (D30).
   */
  tree(params: URLSearchParams): OrgTreeJson | string {
    const { filters, errors } = readOrgFilters(params);
    if (errors.length) return errors.join("; ");
    const every = params.has("headings");
    const filtered = every || !noOrgFilter(filters);
    const matches = every ? () => true : orgMatcher(filters);
    const files: OrgFileJson[] = [];
    const tags = new Set<string>();
    let matched = 0;
    const paths = [...this.files.keys()].sort();
    for (const path of paths) {
      const { org, version } = this.files.get(path) as Parsed;
      for (const h of org.headings)
        for (const tag of [...h.tags, ...h.inheritedTags]) tags.add(tag);
      const file: OrgFileJson = {
        path,
        title: org.title,
        notes: org.headings.length,
        ties: org.headings.filter((h) => h.tie).length,
      };
      if (!filtered) {
        files.push(file);
        continue;
      }
      const found = org.headings.filter((h) => matches(h, org.text));
      const room = every ? found.length : MATCH_CAP - matched;
      matched += found.length;
      if (every || (found.length && room > 0))
        files.push({
          ...file,
          version,
          matches: found.slice(0, room).map(orgHeading),
        });
    }
    return {
      files,
      problems: this.problems(),
      tags: [...tags].sort(),
      ...(filtered && !every && { matched }),
    };
  }

  /** The text of the file `path`, or why there is none. */
  file(path: string): OrgFileTextJson | { status: number; error: string } {
    const file = this.files.get(path);
    if (file) return { path, text: file.org.text, version: file.version };
    const problem = this.problemOf(path);
    if (problem) return { status: 409, error: problem };
    // ama makes inbox.org at its first note, so until then it reads empty,
    // and a capture can go there (ORG-NOTES.org, D30).
    if (path === INBOX) return { path, text: "", version: textVersion("") };
    return { status: 404, error: `there is no notes file ${path}` };
  }

  /**
   * The text of the file that holds the note with the ID `id` (D20), or why
   * there is none. An ID in two files (O18) names both, and opens neither.
   */
  fileOfId(id: string): OrgFileTextJson | { status: number; error: string } {
    const paths = [...this.files]
      .filter(([, { org }]) => org.headings.some((h) => h.id === id))
      .map(([path]) => path)
      .sort();
    const [path] = paths;
    if (path === undefined)
      return { status: 404, error: `no note has the ID ${id}` };
    if (paths.length > 1)
      return {
        status: 409,
        error: `the ID ${id} is in ${paths.join(" and ")}: delete one of the notes, or give it another ID`,
      };
    return this.file(path);
  }

  /** The notes whose tie names `agent`, "<machine>:<agent ID>", in the form of a card's edit. */
  notesOf(agent: string): OrgNoteJson[] {
    const notes: OrgNoteJson[] = [];
    for (const [path, { org, version, tied }] of this.files)
      for (const heading of tied)
        if (tiedTo(heading.tie as Tie, agent))
          notes.push(noteOf(path, org, heading, version));
    return notes;
  }

  /**
   * The file that a new note on `agent` goes into without one (D7): the file
   * of the agent's note with the newest CREATED (D51), where a note without
   * one is older than each note with one, or else inbox.org.
   */
  defaultFile(agent: string): string {
    let newest: { path: string; at: number } | null = null;
    for (const [path, { tied }] of this.files)
      for (const heading of tied) {
        const at = createdAt(heading);
        if (tiedTo(heading.tie as Tie, agent) && (!newest || at > newest.at))
          newest = { path, at };
      }
    return newest?.path ?? INBOX;
  }
}

/**
 * The time of a note's CREATED date (D51), or -Infinity without one. By the
 * date and the clock alone: Emacs can write another day's name, such as Sa.
 */
function createdAt(heading: Heading): number {
  const m = /^\[(\d{4})-(\d\d)-(\d\d)[^\]\d]*(?:(\d\d?):(\d\d))?/.exec(
    heading.properties.CREATED ?? "",
  );
  if (!m) return Number.NEGATIVE_INFINITY;
  const [, year, month, day, hour = "0", minute = "0"] = m;
  return new Date(
    Number(year),
    Number(month) - 1,
    Number(day),
    Number(hour),
    Number(minute),
  ).getTime();
}

/** A file's text, or why it does not read, or null when it went. */
type Read = { text: string } | string | null;

/** Reads each new or changed file of a report. */
async function readFiles(
  dir: string,
  change: FolderChange,
): Promise<Map<string, Read>> {
  const paths = [...change.changed.keys()];
  const texts = await Promise.all(
    paths.map((path) =>
      readText(dir, path).catch((err: unknown) => errorMessage(err)),
    ),
  );
  return new Map(paths.map((path, i) => [path, texts[i] ?? null]));
}

/**
 * The routes of /api/org (OrgChangeAnswer and the requests in
 * src/view/org.ts). GET reads the cache: `tree` with the filters of
 * OrgFilters as its query, `file?path=<path>` one file's text, or
 * `file?id=<ID>` the text of the file that holds that note, and
 * `notes?agent=<machine>:<agent ID>` the notes of one conversation. POST
 * changes the files: `notes` makes a note, `note` changes one, and `file`
 * accepts the edit of a whole file.
 */
export async function orgRoute(
  req: Request,
  what: string,
  org: OrgNotes,
  locate: Locate,
): Promise<Response> {
  if (req.method === "POST") {
    if (!["notes", "note", "file"].includes(what))
      return errorResponse(405, "use GET");
    const folder = org.folder();
    if (!folder) return errorResponse(409, "the notes folder is not read yet");
    return changeRoute(req, what, org, folder, locate);
  }
  if (req.method !== "GET") return errorResponse(405, "use GET or POST");
  const params = new URL(req.url).searchParams;
  if (what === "tree") {
    const tree = org.tree(params);
    return typeof tree === "string"
      ? errorResponse(400, tree)
      : Response.json(tree);
  }
  if (what === "file") {
    const path = params.get("path");
    const id = params.get("id");
    if (!path && !id)
      return errorResponse(
        400,
        "path names a file of the notes folder, or id a note in one",
      );
    const file = path ? org.file(path) : org.fileOfId(id ?? "");
    return "error" in file
      ? errorResponse(file.status, file.error)
      : Response.json(file);
  }
  if (what === "notes") {
    const agent = params.get("agent") ?? "";
    // A conversation, with its machine, and no block of it.
    if (!/^[^:#]+:[^#]+$/.test(agent) || agentName(`ama:${agent}`) !== agent)
      return errorResponse(
        400,
        `agent names <machine>:<agent ID>, not ${JSON.stringify(agent)}`,
      );
    return Response.json({
      notes: org.notesOf(agent),
      defaultFile: org.defaultFile(agent),
    });
  }
  return errorResponse(404, `there is no route /api/org/${what}`);
}

/** POST /api/org/notes, /api/org/note, and /api/org/file: a change of the files. */
async function changeRoute(
  req: Request,
  what: string,
  org: OrgNotes,
  folder: Folder,
  locate: Locate,
): Promise<Response> {
  const body = await req.json().catch(() => undefined);
  /** Why the change cannot go to the file `path`, as an answer, or undefined. */
  const badFile = (path: string): Response | undefined => {
    if (!isNotesFile(path))
      return errorResponse(
        400,
        `${path} is no notes file: a path under the notes folder that ends in .org, outside the folders that start with a dot`,
      );
    const problem = org.problemOf(path);
    return problem ? errorResponse(409, problem) : undefined;
  };

  if (what === "file") {
    const accept = readAccept(body);
    if (typeof accept === "string") return errorResponse(400, accept);
    return (
      badFile(accept.path) ??
      answer(await acceptFile(folder, accept.path, accept))
    );
  }

  if (what === "notes") {
    const draft = readNewNote(body);
    if (typeof draft === "string") return errorResponse(400, draft);
    let tie: Tie | null = null;
    let to = draft.to;
    if (draft.tie) {
      // The link with the machine's label, and the names as they are now.
      const [agent = "", block] = (agentName(draft.tie.source) ?? "").split(
        "#",
      );
      const [machine, id] = splitName(agent) ?? [undefined, agent];
      const found = locate(id, machine);
      if (!found) return errorResponse(400, `no agent ${agent} on any machine`);
      const conversation = `${found.target.label}:${id}`;
      tie = {
        source: blockLink(conversation, block),
        range: draft.tie.range,
        from: [draft.tie.what, found.name ?? id].filter(Boolean).join(" · "),
      };
      to ??= { file: org.defaultFile(conversation), under: null };
    }
    to ??= { file: INBOX, under: null };
    return (
      badFile(to.file) ??
      answer(
        await addNote(
          folder,
          to,
          {
            title: draft.title,
            text: draft.text,
            todo: draft.todo,
            tags: draft.labels.map(tagOf),
            tie,
          },
          new Date(),
        ),
      )
    );
  }

  const change = readNoteChange(body);
  if (typeof change === "string") return errorResponse(400, change);
  const { file, heading } = change;
  const bad =
    badFile(file) ??
    (change.action === "move" ? badFile(change.to.file) : undefined);
  if (bad) return bad;
  switch (change.action) {
    case "edit":
      return answer(await editNote(folder, file, heading, change));
    case "done":
      return answer(await markDone(folder, file, heading, new Date()));
    case "open":
      return answer(await markOpen(folder, file, heading));
    case "tags":
      return answer(await tagNote(folder, file, heading, change));
    case "move":
      return answer(await moveNote(folder, file, heading, change.to));
    case "delete":
      return answer(await deleteNote(folder, file, heading, new Date()));
    case "erase":
      return answer(await eraseNote(folder, file, heading));
    case "id":
      return answer(await giveId(folder, file, heading));
  }
}

/**
 * POST /api/org/open `{path, line?}`: opens a file of the notes folder with
 * config.yaml's file-opener (D34). A command gets `+<line>` before the
 * file, as `emacsclient -n +12 FILE` takes it. The value "desktop" opens
 * the file with `opener`, the desktop's opener, which knows no line.
 */
export async function openNotesFile(
  req: Request,
  org: OrgNotes,
  fileOpener: string,
  opener: string[] | undefined,
): Promise<Response> {
  if (req.method !== "POST") return errorResponse(405, "use POST");
  const body = (await req.json().catch(() => ({}))) as {
    path?: unknown;
    line?: unknown;
  };
  const { path, line } = body;
  if (typeof path !== "string" || !isNotesFile(path))
    return errorResponse(400, "path names a file of the notes folder");
  if (line !== undefined && !(Number.isSafeInteger(line) && Number(line) >= 1))
    return errorResponse(400, "line is a whole number from 1 on");
  const dir = org.folder()?.dir;
  const file = org.file(path);
  if (!dir) return errorResponse(409, "the notes folder is not read yet");
  if ("error" in file) return errorResponse(file.status, file.error);
  const command =
    fileOpener === "desktop"
      ? opener
      : [...editorCommand(fileOpener), ...(line ? [`+${line}`] : [])];
  if (!command) return errorResponse(409, "the server has no opener for files");
  const full = join(dir, path);
  const error = await runOpener([...command, full]);
  if (error) return errorResponse(502, `the opener failed: ${error}`);
  return Response.json({ file: full });
}

/** The answer of a change (OrgChangeAnswer), with its status. */
function answer(result: Result): Response {
  const files = Object.entries(result.texts).map(([path, text]) => ({
    path,
    text,
    version: textVersion(text),
  }));
  let json: OrgChangeAnswer;
  let status: number;
  if (result.kind === "done") {
    json = { kind: "done", files, ...(result.id && { id: result.id }) };
    status = 200;
  } else if (result.kind === "overlap") {
    json = {
      kind: "overlap",
      error:
        "the file changed the same lines as the edit: the edit holds both versions, marked",
      text: result.text,
      base: result.base,
      files,
    };
    status = 409;
  } else {
    json = { kind: result.kind, error: result.message, files };
    status = result.kind === "changed" ? 409 : 400;
  }
  return Response.json(json, { status });
}
