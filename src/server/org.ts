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
// notes of the files that changed only. The read routes of /api/org are at
// the end.

import { homedir } from "node:os";
import { join } from "node:path";
import { type FolderChange, readText, watchFolder } from "../notes/files.ts";
import { errorMessage } from "../shared/errors.ts";
import {
  DEFAULT_TODO,
  type Heading,
  type Org,
  parseOrg,
  type TodoWords,
} from "../shared/org.ts";
import { agentName } from "../view/agent-links.ts";
import {
  noOrgFilter,
  type OrgChangeJson,
  type OrgFileJson,
  type OrgFileTextJson,
  type OrgHead,
  type OrgNoteJson,
  type OrgProblem,
  type OrgTreeJson,
  orgHeading,
  orgMatcher,
  readOrgFilters,
  TRASH,
  tiedTo,
} from "../view/org.ts";
import { errorResponse } from "./checks.ts";

/** config.yaml's notes-dir as a path, with "~/" from the home folder, or the state folder's "notes" for null. */
export function notesFolder(notesDir: string | null, stateDir: string): string {
  if (notesDir === null) return join(stateDir, "notes");
  return notesDir.startsWith("~/")
    ? join(homedir(), notesDir.slice(2))
    : notesDir;
}

/** A file that reads, parsed, with the hash of its text and its tied notes. */
interface Parsed {
  org: Org;
  rev: string;
  heads: OrgHead[];
}

function parse(path: string, text: string, todo: TodoWords): Parsed {
  const org = parseOrg(text, todo);
  const heads: OrgHead[] = [];
  // The trash's notes show beside no conversation (D31).
  if (path !== TRASH)
    for (const heading of org.headings)
      if (heading.tie)
        heads.push({ ...orgHeading(heading), tie: heading.tie, file: path });
  return { org, rev: Bun.hash(text).toString(36), heads };
}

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

  /** All tied notes and the problems, as a stream starts with. */
  snapshot(): OrgChangeJson {
    return {
      heads: [...this.files.values()].flatMap((file) => file.heads),
      files: [],
      problems: this.problems(),
      full: true,
    };
  }

  /** Takes in a report of the watch and the files' texts that it read. */
  private apply(
    change: FolderChange,
    read: Map<string, string | { text: string } | null>,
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
      heads: files.flatMap((path) => this.files.get(path)?.heads ?? []),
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

  /** The tree: every file that reads, or with a filter those with a heading that matches, and the problems. */
  tree(params: URLSearchParams): OrgTreeJson | string {
    const { filters, errors } = readOrgFilters(params);
    if (errors.length) return errors.join("; ");
    const filtered = !noOrgFilter(filters);
    const matches = orgMatcher(filters);
    const files: OrgFileJson[] = [];
    for (const [path, { org }] of this.files) {
      const file: OrgFileJson = {
        path,
        title: org.title,
        notes: org.headings.length,
        ties: org.headings.filter((h) => h.tie).length,
      };
      if (filtered) {
        const found = org.headings
          .filter((h) => matches(h, org.text))
          .map(orgHeading);
        if (found.length) files.push({ ...file, matches: found });
      } else files.push(file);
    }
    files.sort((a, b) => (a.path < b.path ? -1 : 1));
    return { files, problems: this.problems() };
  }

  /** The text of the file `path`, or why there is none. */
  file(path: string): OrgFileTextJson | { status: number; error: string } {
    const file = this.files.get(path);
    if (file) return { path, text: file.org.text, rev: file.rev };
    const problem =
      this.unread.get(path) ??
      (this.conflicts.includes(path) ? CONFLICT_PROBLEM : undefined);
    return problem
      ? { status: 409, error: `${path}: ${problem}` }
      : { status: 404, error: `there is no notes file ${path}` };
  }

  /** The notes whose tie names `agent`, "<machine>:<agent ID>", with their text. */
  notesOf(agent: string): OrgNoteJson[] {
    const notes: OrgNoteJson[] = [];
    for (const { org, rev, heads } of this.files.values())
      for (const head of heads) {
        if (!tiedTo(head.tie, agent)) continue;
        const { textStart, end } = org.headings[head.index] as Heading;
        notes.push({ ...head, text: org.text.slice(textStart, end), rev });
      }
    return notes;
  }
}

/** Reads each new or changed file of a report: its text, or why it does not read, or null when it went. */
async function readFiles(
  dir: string,
  change: FolderChange,
): Promise<Map<string, string | { text: string } | null>> {
  const paths = [...change.changed.keys()];
  const texts = await Promise.all(
    paths.map((path) =>
      readText(dir, path).catch((err: unknown) => errorMessage(err)),
    ),
  );
  return new Map(paths.map((path, i) => [path, texts[i] ?? null]));
}

/**
 * GET /api/org/<what>: `tree` with the filters of OrgFilters as its query,
 * `file?path=<path>` one file's text, and `notes?agent=<machine>:<agent ID>`
 * the notes of one conversation.
 */
export function orgRoute(req: Request, what: string, org: OrgNotes): Response {
  if (req.method !== "GET") return errorResponse(405, "use GET");
  const params = new URL(req.url).searchParams;
  if (what === "tree") {
    const tree = org.tree(params);
    return typeof tree === "string"
      ? errorResponse(400, tree)
      : Response.json(tree);
  }
  if (what === "file") {
    const path = params.get("path");
    if (!path)
      return errorResponse(400, "path names a file of the notes folder");
    const file = org.file(path);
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
    return Response.json({ notes: org.notesOf(agent) });
  }
  return errorResponse(404, `there is no route /api/org/${what}`);
}
