// The notes' files (BRIEF.org, "Notes"). Each note is a Markdown file
// <id>.md in config.yaml's notes-dir, with YAML front matter for its times,
// its labels, whether it is done, and its sources, and the note's text after
// it. Robert can edit a file by hand and sync the folder, so the store keeps
// the keys of the front matter that it does not know, loads a file without
// front matter as a note of its own, and reads the folder again every second.
// A write goes to a temporary file that then replaces the note's file, one
// write at a time. The pages hear of each change through the store's event
// stream (Store.notesChanged). The routes of /api/notes are at the end.

import {
  mkdir,
  readdir,
  readFile,
  rename,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { errorMessage } from "../shared/errors.ts";
import { agentId } from "../shared/ids.ts";
import { agentName, blockLink } from "../view/agent-links.ts";
import {
  appendText,
  filterNotes,
  NOTE_MAX,
  type Note,
  type NoteChange,
  type NoteSource,
  noteTitle,
  rangeError,
  readNoteChange,
  readNoteDraft,
  readNoteFilters,
  type SourceRequest,
  sectionError,
  sourceAgent,
  type TextRange,
} from "../view/notes.ts";
import { labelError, splitName } from "../view/view.ts";
import type { Located } from "./actions.ts";
import { errorResponse } from "./checks.ts";
import { openInEditor } from "./edit.ts";

/** What changed in the notes: the new and changed ones, the IDs of those that went, and the folder's problems. */
export interface NotesChange {
  notes: Note[];
  gone: string[];
  problems: string[];
  /** All the notes, in place of those that the page holds. */
  full?: boolean;
}

/** A note as its file says it, without its ID and revision. */
export type NoteFields = Omit<Note, "id" | "rev">;

/** The keys of the front matter that a note reads. It keeps the others as they are. */
const KNOWN = ["created", "updated", "done", "labels", "section", "sources"];
/** The keys of a source, each text or null. A source holds no others. */
const SOURCE_KEYS = ["link", "agent", "workspace", "what"];

const FRONT = /^---\r?\n(?:([\s\S]*?)\r?\n)?---[ \t]*(?:\r?\n|$)/;

/** config.yaml's notes-dir as a path, with "~/" from the home folder, or the state folder's "notes" for null. */
export function notesFolder(notesDir: string | null, stateDir: string): string {
  if (notesDir === null) return join(stateDir, "notes");
  return notesDir.startsWith("~/")
    ? join(homedir(), notesDir.slice(2))
    : notesDir;
}

/** A time of the front matter as an ISO time, which sorts as text, or `fallback`. */
const isoTime = (value: unknown, fallback: string): string =>
  typeof value === "string" && !Number.isNaN(Date.parse(value))
    ? new Date(value).toISOString()
    : fallback;

const text = (value: unknown): string | null =>
  typeof value === "string" ? value : null;

/**
 * The note that a file holds, and the keys of its front matter that the
 * note does not know, or why the file holds none. A file without front
 * matter is a note too, with `modified` as its times.
 */
export function parseNoteFile(
  file: string,
  modified: Date,
): { fields: NoteFields; extra: Record<string, unknown> } | string {
  const match = FRONT.exec(file);
  let front: Record<string, unknown> = {};
  if (match) {
    let parsed: unknown;
    try {
      parsed = Bun.YAML.parse(match[1] ?? "");
    } catch (err) {
      return `its front matter is no YAML: ${errorMessage(err)}`;
    }
    if (
      parsed !== null &&
      (typeof parsed !== "object" || Array.isArray(parsed))
    )
      return "its front matter is no YAML mapping";
    front = (parsed ?? {}) as Record<string, unknown>;
  }
  // A known key with a value that the note cannot hold makes the file no
  // note, so that no write of the dashboard drops what Robert wrote there.
  const labels = front.labels ?? [];
  if (!Array.isArray(labels)) return "its labels are no list";
  const bad = labels.map(labelError).find((e) => e !== null);
  if (bad) return `its labels: ${bad}`;
  const done = front.done ?? false;
  if (typeof done !== "boolean") return "its done is neither true nor false";
  const section = front.section ?? null;
  const badSection = section === null ? null : sectionError(section);
  if (badSection) return `its section: ${badSection}`;
  const listed = front.sources ?? [];
  if (!Array.isArray(listed)) return "its sources are no list";
  const sources: NoteSource[] = [];
  for (const s of listed) {
    const v = (s ?? {}) as Record<string, unknown>;
    if (typeof v.link !== "string" || agentName(v.link) === null)
      return `its source ${JSON.stringify(v.link)} is no agent link, as ama:storm:quiet-otter-k7m2x`;
    const { range, ...texts } = v;
    const odd = Object.entries(texts).find(
      ([key, value]) =>
        !SOURCE_KEYS.includes(key) ||
        (value !== null && typeof value !== "string"),
    );
    if (odd)
      return `its source ${v.link} holds ${odd[0]}: a source holds only ${SOURCE_KEYS.join(", ")}, each as text, and a range`;
    const badRange = range === undefined ? null : rangeError(range);
    if (badRange) return `its source ${v.link}: ${badRange}`;
    sources.push({
      link: v.link,
      agent: text(v.agent),
      workspace: text(v.workspace),
      what: text(v.what),
      ...(range === undefined ? {} : { range: range as TextRange }),
    });
  }
  const time = modified.toISOString();
  const extra = Object.fromEntries(
    Object.entries(front).filter(([key]) => !KNOWN.includes(key)),
  );
  return {
    fields: {
      body: match ? file.slice(match[0].length).replace(/^\r?\n/, "") : file,
      labels: [...new Set(labels as string[])].sort(),
      done,
      created: isoTime(front.created, time),
      updated: isoTime(front.updated, time),
      sources,
      section: section as string | null,
    },
    extra,
  };
}

/** The file of a note, with the keys of its front matter that the note does not know. */
export function noteFile(
  fields: NoteFields,
  extra: Record<string, unknown>,
): string {
  const { body, created, updated, done, labels, sources, section } = fields;
  // A note without a section has no key for it.
  const front = {
    created,
    updated,
    done,
    labels,
    ...(section === null ? {} : { section }),
    sources,
    ...extra,
  };
  // Bun writes "key: " before a nested value; the space helps nobody.
  const yaml = Bun.YAML.stringify(front, null, 2)
    .replace(/ +$/gm, "")
    .trimEnd();
  return `---\n${yaml}\n---\n\n${body}`;
}

const revOf = (file: string | Uint8Array): string =>
  Bun.hash(file).toString(36);

interface Held {
  note: Note;
  extra: Record<string, unknown>;
  /** The file's size and times when the store read or wrote it. */
  stamp: string;
}

/**
 * What a change of a note did: the note after it, the note that the edit's
 * revision no longer names, or why the note cannot take the change.
 */
export type ChangeResult =
  | { note: Note }
  | { conflict: Note }
  | { refused: string }
  | { deleted: true };

export class Notes {
  private held = new Map<string, Held>();
  /** The files that hold no note, by name, with their stamp and problem. */
  private broken = new Map<string, { stamp: string; problem: string }>();
  private problems: string[] = [];
  /** The folder that `held` holds the notes of. */
  private dir: string | undefined;
  private queue: Promise<unknown> = Promise.resolve();
  private timer: ReturnType<typeof setInterval> | undefined;

  /**
   * `folder` names the notes' folder, which can change with config.yaml.
   * `emit` hears each change.
   */
  constructor(
    private folder: () => string,
    private emit: (change: NotesChange) => void,
  ) {}

  /** Reads the folder now and then every `intervalMs`, until stop. */
  async start(intervalMs = 1000): Promise<void> {
    await this.scan();
    this.timer = setInterval(() => {
      this.scan().catch(() => {});
    }, intervalMs);
  }

  stop(): void {
    clearInterval(this.timer);
  }

  list(): Note[] {
    return [...this.held.values()].map((h) => h.note);
  }

  get(id: string): Note | undefined {
    return this.held.get(id)?.note;
  }

  /** The file of note `id`, or undefined when there is none. */
  path(id: string): string | undefined {
    return this.held.has(id)
      ? join(this.dir ?? this.folder(), `${id}.md`)
      : undefined;
  }

  /** All notes and problems, as an event stream starts with. */
  snapshot(): NotesChange {
    return {
      notes: this.list(),
      gone: [],
      problems: this.problems,
      full: true,
    };
  }

  /** Reads the files that changed since the last read. */
  scan(): Promise<void> {
    return this.queued(() => this.read());
  }

  /** Makes a note, with a new ID from its title. */
  create(fields: Omit<NoteFields, "created" | "updated">): Promise<Note> {
    return this.queued(async () => {
      await this.read();
      // A note that starts empty, as the pages make one, has no title yet.
      const name = fields.body.trim() ? noteTitle(fields.body) : "note";
      let id = agentId(name);
      while (this.held.has(id) || this.broken.has(`${id}.md`))
        id = agentId(name);
      const now = new Date().toISOString();
      return this.write(id, { ...fields, created: now, updated: now }, {});
    });
  }

  /**
   * Changes note `id`, or returns null when there is none. `sources` are
   * the append's sources with the agents' names.
   */
  change(
    id: string,
    change: NoteChange,
    sources: NoteSource[] = [],
  ): Promise<ChangeResult | null> {
    return this.queued(async () => {
      await this.read();
      const held = this.held.get(id);
      if (!held) return null;
      if (change.action === "delete") {
        await unlink(join(this.dir ?? this.folder(), `${id}.md`));
        this.held.delete(id);
        this.emit({ notes: [], gone: [id], problems: this.problems });
        return { deleted: true };
      }
      if (change.action === "edit" && change.rev !== held.note.rev)
        return { conflict: held.note };
      const { id: _, rev: __, ...old } = held.note;
      const fields = changed(old, change, sources);
      // An edit sends the whole text, which may not pass NOTE_MAX: nor may an append make it.
      if (fields.body.length > NOTE_MAX)
        return { refused: `a note holds at most ${NOTE_MAX} characters` };
      if (JSON.stringify(fields) === JSON.stringify(old))
        return { note: held.note };
      fields.updated = new Date().toISOString();
      return { note: await this.write(id, fields, held.extra) };
    });
  }

  /** Renames label `from` to `to` on every note, or removes it for null, and returns how many notes changed. */
  renameLabel(from: string, to: string | null): Promise<number> {
    return this.queued(async () => {
      await this.read();
      let count = 0;
      for (const [id, held] of this.held) {
        if (!held.note.labels.includes(from)) continue;
        const { id: _, rev: __, ...fields } = held.note;
        await this.write(
          id,
          changed(fields, {
            action: "labels",
            add: to === null ? [] : [to],
            remove: [from],
          }),
          held.extra,
        );
        count++;
      }
      return count;
    });
  }

  /** Moves every note of section `from` into section `to`, and returns how many notes moved. The notes keep their time of change. */
  renameSection(from: string, to: string): Promise<number> {
    return this.queued(async () => {
      await this.read();
      let count = 0;
      for (const [id, held] of this.held) {
        if (held.note.section !== from) continue;
        const { id: _, rev: __, ...fields } = held.note;
        await this.write(id, { ...fields, section: to }, held.extra);
        count++;
      }
      return count;
    });
  }

  private queued<T>(work: () => Promise<T>): Promise<T> {
    const run = this.queue.then(work);
    this.queue = run.catch(() => {});
    return run;
  }

  private async write(
    id: string,
    fields: NoteFields,
    extra: Record<string, unknown>,
  ): Promise<Note> {
    const dir = this.dir ?? this.folder();
    await mkdir(dir, { recursive: true });
    const file = noteFile(fields, extra);
    const path = join(dir, `${id}.md`);
    // A hidden name, which a scan skips.
    // lessismore: an edit by hand or a sync that lands between the change's
    // read of the folder and this rename is lost; plain files cannot close
    // that gap. Revisit when a note loses such an edit in use.
    const temp = join(dir, `.${id}.md.${process.pid}.tmp`);
    await writeFile(temp, file);
    // The stamp of the file before it takes its place: a stamp of the path
    // could be that of an edit elsewhere right after the rename, which the
    // scans would then skip. When the rename changes the file's times, the
    // next scan reads it once and finds nothing new.
    const stamp = stampOf(await stat(temp));
    await rename(temp, path);
    const note = { ...fields, id, rev: revOf(file) };
    this.held.set(id, { note, extra, stamp });
    this.emit({ notes: [note], gone: [], problems: this.problems });
    return note;
  }

  private async read(): Promise<void> {
    const dir = this.folder();
    const full = dir !== this.dir;
    if (full) {
      this.dir = dir;
      this.held.clear();
      this.broken.clear();
    }
    const problems: string[] = [];
    let names: string[] = [];
    // A folder that cannot be read now keeps its notes until a read works.
    let unread = false;
    try {
      names = await readdir(dir);
    } catch (err) {
      unread = (err as { code?: string }).code !== "ENOENT";
      if (unread) problems.push(`${dir}: ${errorMessage(err)}`);
    }
    const notes: Note[] = [];
    const seen = new Set<string>();
    for (const name of names.sort()) {
      // Hidden files, and those that Emacs keeps next to an edited one.
      if (/^[.#]|~$/.test(name) || !name.endsWith(".md")) continue;
      if (name.includes(".sync-conflict-")) {
        problems.push(
          `${join(dir, name)}: a conflict copy of Syncthing. Merge it into its note by hand, and delete it`,
        );
        continue;
      }
      const path = join(dir, name);
      const id = name.slice(0, -".md".length);
      const info = await stat(path).catch(() => undefined);
      // A file can go away between the two reads, as on an editor's save.
      if (!info?.isFile()) continue;
      const stamp = stampOf(info);
      const held = this.held.get(id);
      const broken = this.broken.get(name);
      if (held?.stamp === stamp) {
        seen.add(id);
        continue;
      }
      if (broken?.stamp === stamp) {
        problems.push(broken.problem);
        continue;
      }
      const bytes = await readFile(path).catch(() => undefined);
      if (!bytes) continue;
      const parsed = parseNoteFile(bytes.toString("utf8"), info.mtime);
      if (typeof parsed === "string") {
        const problem = `${path}: ${parsed}. The dashboard skips this note`;
        this.broken.set(name, { stamp, problem });
        problems.push(problem);
        continue;
      }
      this.broken.delete(name);
      seen.add(id);
      const note = { ...parsed.fields, id, rev: revOf(bytes) };
      this.held.set(id, { note, extra: parsed.extra, stamp });
      if (held?.note.rev !== note.rev) notes.push(note);
    }
    const gone = unread
      ? []
      : [...this.held.keys()].filter((id) => !seen.has(id));
    for (const id of gone) this.held.delete(id);
    for (const name of this.broken.keys())
      if (!unread && !names.includes(name)) this.broken.delete(name);
    const same = JSON.stringify(problems) === JSON.stringify(this.problems);
    this.problems = problems;
    if (full) this.emit(this.snapshot());
    else if (notes.length || gone.length || !same)
      this.emit({ notes, gone, problems });
  }
}

const stampOf = (info: { size: number; mtimeMs: number; ctimeMs: number }) =>
  `${info.size} ${info.mtimeMs} ${info.ctimeMs}`;

/** The note's fields after `change`, which is no delete. */
function changed(
  fields: NoteFields,
  change: Exclude<NoteChange, { action: "delete" }>,
  sources: NoteSource[] = [],
): NoteFields {
  switch (change.action) {
    case "edit":
      return { ...fields, body: change.body };
    case "append":
      return {
        ...fields,
        body: appendText(fields.body, change.text),
        sources: [
          ...fields.sources,
          ...sources.filter(
            (s) => !fields.sources.some((old) => old.link === s.link),
          ),
        ],
      };
    case "labels":
      return {
        ...fields,
        labels: [
          ...new Set([
            ...fields.labels.filter((l) => !change.remove.includes(l)),
            ...change.add,
          ]),
        ].sort(),
      };
    case "done":
      return { ...fields, done: change.done };
  }
}

/** Finds an agent by its ID, its machine first when given (locateAgent in actions.ts). */
export type Locate = (id: string, machine?: string) => Located | undefined;

/**
 * The sources that a request names, with the agents' names, and each link
 * with the machine's label, or why one names no agent that the dashboard
 * knows. A link as a note holds it keeps the note's names, also when its
 * agent was forgotten or its machine has not connected yet, as in the copy
 * of a note whose edit met another change. So does a link to the whole
 * conversation of a note's agent, as for a new note in its section.
 */
function noteSources(
  requests: SourceRequest[],
  locate: Locate,
  notes: Notes,
): NoteSource[] | string {
  const sources: NoteSource[] = [];
  for (const { link, what, range } of requests) {
    const [agent = "", block] = (agentName(link) ?? "").split("#");
    const [machine, id] = splitName(agent) ?? [undefined, agent];
    const found = locate(id, machine);
    const held =
      !found &&
      notes
        .snapshot()
        .notes.flatMap((note) => note.sources)
        .find(
          (source) =>
            source.link === link ||
            (block === undefined && sourceAgent(source.link) === agent),
        );
    const marks = range ? { range } : {};
    if (found)
      sources.push({
        link: blockLink(`${found.target.label}:${id}`, block),
        agent: found.name,
        workspace: found.workspace,
        what,
        ...marks,
      });
    else if (held) {
      const { range: _, ...names } = held;
      sources.push({ ...names, link, what, ...marks });
    } else return `no agent ${agent} on any machine`;
  }
  return sources;
}

/** GET /api/notes lists the notes that its query's filters pass, and POST makes one. */
export async function notesRoute(
  req: Request,
  notes: Notes,
  locate: Locate,
): Promise<Response> {
  if (req.method === "GET") {
    const { filters, errors } = readNoteFilters(new URL(req.url).searchParams);
    if (errors.length) return errorResponse(400, errors.join("; "));
    const { notes: all, problems } = notes.snapshot();
    return Response.json({ notes: filterNotes(all, filters), problems });
  }
  if (req.method !== "POST") return errorResponse(405, "use GET or POST");
  const draft = readNoteDraft(await req.json().catch(() => undefined));
  if (typeof draft === "string") return errorResponse(400, draft);
  const sources = noteSources(draft.sources, locate, notes);
  if (typeof sources === "string") return errorResponse(400, sources);
  return Response.json({ note: await notes.create({ ...draft, sources }) });
}

/** GET /api/notes/<id> answers the note, and POST changes it (NoteChange). */
export async function noteRoute(
  req: Request,
  id: string,
  notes: Notes,
  locate: Locate,
): Promise<Response> {
  if (req.method === "GET") {
    const note = notes.get(id);
    return note
      ? Response.json({ note })
      : errorResponse(404, `there is no note ${id}`);
  }
  if (req.method !== "POST") return errorResponse(405, "use GET or POST");
  const change = readNoteChange(await req.json().catch(() => undefined));
  if (typeof change === "string") return errorResponse(400, change);
  const sources =
    change.action === "append"
      ? noteSources(change.sources, locate, notes)
      : [];
  if (typeof sources === "string") return errorResponse(400, sources);
  const result = await notes.change(id, change, sources);
  if (!result) return errorResponse(404, `there is no note ${id}`);
  if ("refused" in result) return errorResponse(400, result.refused);
  if ("conflict" in result)
    return Response.json(
      {
        error: "the note changed since you read it",
        note: result.conflict,
      },
      { status: 409 },
    );
  return Response.json("deleted" in result ? { ok: true } : result);
}

/** POST /api/sections/rename, with {from, to}, moves the notes of section `from` into `to`, and answers how many moved. */
export async function renameSectionRoute(
  req: Request,
  notes: Notes,
): Promise<Response> {
  if (req.method !== "POST") return errorResponse(405, "use POST");
  const body = await req.json().catch(() => undefined);
  const { from, to } = (body ?? {}) as { from?: unknown; to?: unknown };
  const bad = sectionError(from) ?? sectionError(to);
  if (bad) return errorResponse(400, bad);
  return Response.json({
    changed: await notes.renameSection(from as string, to as string),
  });
}

/** POST /api/notes/<id>/editor opens the note's file in the server's $EDITOR. */
export async function editNoteRoute(
  req: Request,
  id: string,
  notes: Notes,
  editor: string | undefined,
): Promise<Response> {
  if (req.method !== "POST") return errorResponse(405, "use POST");
  if (!editor) return errorResponse(409, "the server has no $EDITOR");
  const path = notes.path(id);
  if (!path) return errorResponse(404, `there is no note ${id}`);
  const failed = await openInEditor(editor, [path]);
  if (failed) return errorResponse(500, failed);
  return Response.json({ path });
}
