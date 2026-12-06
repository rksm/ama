// The org notes tied to one conversation (ORG-NOTES.org, "Notes beside a
// conversation"), as the conversation's buffer holds them for all of its
// views. It reads them from GET /api/org/notes at the start, and again after
// each event "org" of the frame's stream that can touch them, and after the
// stream came back. One read runs at a time: the changes during a read make
// one more read after it, so a burst of changes costs two reads, and a view
// costs none.

import type { Change } from "../server/state.ts";
import { errorMessage } from "../shared/errors.ts";
import {
  type OrgChangeJson,
  type OrgNoteJson,
  type OrgNotesJson,
  tiedTo,
} from "../view/org.ts";

/**
 * Whether the stream's event `change` can touch the notes `held` of
 * `agent`: it names every file, or a file that holds one of them, or a file
 * that now holds a note tied to the agent.
 */
export function touches(
  change: OrgChangeJson,
  held: readonly OrgNoteJson[],
  agent: string,
): boolean {
  if (change.full) return true;
  const files = new Set(change.files);
  return (
    held.some((note) => files.has(note.file)) ||
    change.heads.some((head) => tiedTo(head.tie, agent))
  );
}

export interface TiedNotes {
  /** The notes as the last read answered them, and the default file of a new note (D7). Null before the first answer. */
  current(): OrgNotesJson | null;
  /** Why the last read failed, or null. */
  error(): string | null;
  /** A change of the frame's stream, or undefined when the stream came back: reads again when it can touch the notes. */
  heard(change: Change | undefined): void;
  /**
   * An accept wrote `text` as the title and the text of the note in `file`
   * at `start`: the notes hold it until the next read, which the stream's
   * event about the write starts about 100 ms later.
   */
  wrote(file: string, start: number, text: string): void;
  /** A new note that a change wrote: the notes hold it until the next read, as for `wrote`. */
  added(note: OrgNoteJson): void;
}

/**
 * Follows the notes tied to `agent`, "<machine>:<agent ID>", until `signal`
 * aborts. `changed` runs after each read that answered or failed.
 */
export function followTiedNotes(
  agent: string,
  signal: AbortSignal,
  changed: () => void,
): TiedNotes {
  let current: OrgNotesJson | null = null;
  let error: string | null = null;
  let reading = false;
  let again = false;

  async function read(): Promise<void> {
    if (reading) {
      again = true;
      return;
    }
    reading = true;
    try {
      // agent-panel.ts's getJson, which this module does not import, so
      // that its test runs without the editor's packages.
      const res = await fetch(
        `/api/org/notes?agent=${encodeURIComponent(agent)}`,
        { signal },
      );
      const reply = await res.json().catch(() => undefined);
      if (!res.ok) throw new Error(reply?.error ?? `HTTP ${res.status}`);
      current = reply as OrgNotesJson;
      error = null;
    } catch (err) {
      if (signal.aborted) return;
      error = `Reading the conversation's notes failed: ${errorMessage(err)}`;
    } finally {
      reading = false;
    }
    if (signal.aborted) return;
    changed();
    if (again) {
      again = false;
      void read();
    }
  }
  void read();

  return {
    current: () => current,
    error: () => error,
    wrote(file, start, text) {
      if (!current) return;
      const notes = current.notes.map((note) =>
        note.file === file && note.start === start
          ? { ...note, text, title: text.split("\n")[0] ?? "" }
          : note,
      );
      current = { ...current, notes };
      changed();
    },
    added(note) {
      if (!current) return;
      current = { ...current, notes: [...current.notes, note] };
      changed();
    },
    heard(change) {
      if (
        !change ||
        (change.type === "org" && touches(change, current?.notes ?? [], agent))
      )
        void read();
    },
  };
}
