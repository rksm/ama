// The notes' files (BRIEF.org, "Notes"). Each note is a Markdown file
// <id>.md in config.yaml's notes-dir, with YAML front matter for its times,
// its labels, whether it is done, and its sources, and the note's text after
// it. Robert can edit a file by hand and sync the folder, so the store keeps
// the keys of the front matter that it does not know, loads a file without
// front matter as a note of its own, and reads the folder again every second.
// A write goes to a temporary file that then replaces the note's file, one
// write at a time. The pages hear of each change through the store's event
// stream (Store.notesChanged).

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
import { agentName } from "../view/agent-links.ts";
import {
  appendText,
  type Note,
  type NoteChange,
  type NoteSource,
  noteTitle,
} from "../view/notes.ts";
import { labelError } from "../view/view.ts";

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
const KNOWN = ["created", "updated", "done", "labels", "sources"];

const FRONT = /^---\r?\n(?:([\s\S]*?)\r?\n)?---[ \t]*(?:\r?\n|$)/;

/** config.yaml's notes-dir as a path, with "~/" from the home folder, or the state folder's "notes" for null. */
export function notesFolder(notesDir: string | null, stateDir: string): string {
  if (notesDir === null) return join(stateDir, "notes");
  return notesDir.startsWith("~/")
    ? join(homedir(), notesDir.slice(2))
    : notesDir;
}

const isTime = (value: unknown): value is string =>
  typeof value === "string" && !Number.isNaN(Date.parse(value));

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
  const time = modified.toISOString();
  const labels = Array.isArray(front.labels)
    ? front.labels.filter((l): l is string => labelError(l) === null)
    : [];
  const sources = Array.isArray(front.sources)
    ? front.sources.flatMap((s): NoteSource[] => {
        const v = (s ?? {}) as Record<string, unknown>;
        return typeof v.link === "string" && agentName(v.link) !== null
          ? [
              {
                link: v.link,
                agent: text(v.agent),
                workspace: text(v.workspace),
                what: text(v.what),
              },
            ]
          : [];
      })
    : [];
  const extra = Object.fromEntries(
    Object.entries(front).filter(([key]) => !KNOWN.includes(key)),
  );
  return {
    fields: {
      body: match ? file.slice(match[0].length).replace(/^\r?\n/, "") : file,
      labels: [...new Set(labels)].sort(),
      done: front.done === true,
      created: isTime(front.created) ? front.created : time,
      updated: isTime(front.updated) ? front.updated : time,
      sources,
    },
    extra,
  };
}

/** The file of a note, with the keys of its front matter that the note does not know. */
export function noteFile(
  fields: NoteFields,
  extra: Record<string, unknown>,
): string {
  const { body, created, updated, done, labels, sources } = fields;
  const front = { created, updated, done, labels, sources, ...extra };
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

/** What a change of a note did: the note after it, or the note that the edit's revision no longer names. */
export type ChangeResult =
  | { note: Note }
  | { conflict: Note }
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
      let id = agentId(noteTitle(fields.body));
      while (this.held.has(id) || this.broken.has(`${id}.md`))
        id = agentId(noteTitle(fields.body));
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
    const temp = join(dir, `.${id}.md.${process.pid}.tmp`);
    await writeFile(temp, file);
    await rename(temp, path);
    const note = { ...fields, id, rev: revOf(file) };
    this.held.set(id, { note, extra, stamp: stampOf(await stat(path)) });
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
    try {
      names = await readdir(dir);
    } catch (err) {
      if ((err as { code?: string }).code !== "ENOENT")
        problems.push(`${dir}: ${errorMessage(err)}`);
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
    const gone = [...this.held.keys()].filter((id) => !seen.has(id));
    for (const id of gone) this.held.delete(id);
    for (const name of this.broken.keys())
      if (!names.includes(name)) this.broken.delete(name);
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
