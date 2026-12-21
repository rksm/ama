// The commands of a note in its card beside a conversation (ORG-NOTES.org,
// "Keys", D34): done and open again, its tags, its delete into trash.org,
// the copies of its link and of a quote of it, the quote into the prompt
// box, its file in Emacs, and the tick of a task. A card's ⋯ menu lists
// them. Each change goes through the change routes (org-change.ts), and the
// cards show it with the stream's next event "org", about 100 ms later.

import { parseOrg } from "../shared/org.ts";
import { ticked } from "../shared/org-edit.ts";
import { noteLink } from "../view/agent-links.ts";
import type { Name, OrgFileTextJson, OrgNoteJson } from "../view/org.ts";
import { getJson } from "./agent-panel.ts";
import { copyToClipboard } from "./keyboard.ts";
import { type MenuItem, showMenu } from "./menu.ts";
import { lineOf } from "./notes-places.ts";
import { type Rendered, sourceOf } from "./org.ts";
import {
  askDelete,
  copyHeadingLink,
  openInEmacs,
  pickMovePlace,
  pickTags,
  sendChange,
  type Taken,
} from "./org-change.ts";
import { quoteText } from "./quote.ts";

/** A card as the commands see it: its note, and its rendered text. */
export interface ShownNote {
  note: OrgNoteJson;
  rendered: Rendered;
}

/** The heading of the note, as a change names it: by its ID, or by its place in the text that the last read gave. */
const nameOf = (note: OrgNoteJson): Name =>
  note.id ? { id: note.id } : { at: note.start, version: note.version };

export function createNoteCommands(options: {
  /** The conversation's notes, whose tags the tag picker offers. */
  notes: () => OrgNoteJson[];
  /** w >: puts a quote into the prompt box. */
  quote: (text: string) => void;
  /** A change failed: the page's notice says why, and the notes read again. */
  failed: (text: string) => void;
  /** A move took the note into the file `file`. */
  moved: (note: OrgNoteJson, file: string) => void;
  echo: (text: string) => void;
  signal: AbortSignal;
}) {
  const { echo, signal } = options;

  /** Sends a change of the note. Returns a done change, and an overlap, or else the error, which the notice shows. */
  async function send(
    note: OrgNoteJson,
    body: object,
  ): Promise<Taken | string> {
    const answer = await sendChange(
      "note",
      { file: note.file, heading: nameOf(note), ...body },
      signal,
    );
    if (
      typeof answer !== "string" &&
      (answer.kind === "done" || answer.kind === "overlap")
    )
      return answer;
    if (signal.aborted) return "";
    const error = typeof answer === "string" ? answer : answer.error;
    options.failed(`The change of ${note.file} failed: ${error}`);
    return error;
  }

  /** The note's ID, which a note without one gets first (D6), or null after the notice said why not. */
  async function idOf(note: OrgNoteJson): Promise<string | null> {
    if (note.id) return note.id;
    const answer = await send(note, { action: "id" });
    return typeof answer !== "string" && answer.kind === "done"
      ? (answer.id ?? null)
      : null;
  }

  /**
   * w < and w >: the org source of the text selected in the card, or else
   * of the whole note, as a quote with the note's link (D8). Null once the
   * echo area or the notice said why there is none.
   */
  async function quoteOf({
    note,
    rendered,
  }: ShownNote): Promise<string | null> {
    const selection = document.getSelection();
    let text = note.text;
    if (selection && !selection.isCollapsed) {
      const { anchorNode, anchorOffset, focusNode, focusOffset } = selection;
      if (
        !anchorNode ||
        !focusNode ||
        !rendered.root.contains(anchorNode) ||
        !rendered.root.contains(focusNode)
      ) {
        echo("Select text inside the note to quote it");
        return null;
      }
      const ends = [
        sourceOf(rendered, anchorNode, anchorOffset),
        sourceOf(rendered, focusNode, focusOffset),
      ].sort((a, b) => a - b);
      text = note.text.slice(ends[0], ends[1]);
    }
    const id = await idOf(note);
    return id && quoteText({ source: note.title, link: noteLink(id), text });
  }

  async function copied(text: string, done: string): Promise<void> {
    try {
      await copyToClipboard(text);
      echo(done);
    } catch (err) {
      echo(`Copying failed: ${err instanceof Error ? err.message : err}`);
    }
  }

  /** C-u C-c ': the note's file in Emacs, at the note's line (D34). */
  async function toEmacs(note: OrgNoteJson): Promise<void> {
    let line = 1;
    try {
      const file = await getJson<OrgFileTextJson>(
        `/api/org/file?path=${encodeURIComponent(note.file)}`,
        signal,
      );
      // The heading as the file holds it now: by its ID, or else at its place.
      const now = note.id
        ? parseOrg(file.text).headings.find((h) => h.id === note.id)?.start
        : undefined;
      line = lineOf(file.text, now ?? note.start);
    } catch {
      // The file's first line, which openInEmacs still opens.
    }
    await openInEmacs(note.file, line, echo, signal);
  }

  const run = {
    "toggle-note-done": ({ note }: ShownNote) =>
      void send(note, { action: note.done ? "open" : "done" }),
    "note-labels": ({ note }: ShownNote) =>
      pickTags({
        title: note.title,
        has: note.tags,
        inUse: [...new Set(options.notes().flatMap((n) => n.tags))],
        change: async (tag, add) => {
          const answer = await send(note, {
            action: "tags",
            add: add ? [tag] : [],
            remove: add ? [] : [tag],
          });
          return typeof answer === "string" ? answer : undefined;
        },
        notice: options.failed,
        signal,
      }),
    "delete-note": async ({ note }: ShownNote) => {
      // Each heading of the card's text is one under the note.
      const below = parseOrg(note.text).headings.length;
      if (
        await askDelete({ title: note.title, file: note.file, below }, signal)
      )
        void send(note, { action: "delete" });
    },
    "copy-note-link": ({ note }: ShownNote) =>
      void copyHeadingLink(note, () => idOf(note), echo),
    "copy-note-quote": async (card: ShownNote) => {
      const quote = await quoteOf(card);
      if (quote !== null) await copied(quote, "Copied the quote");
    },
    "note-quote-into-prompt": async (card: ShownNote) => {
      const quote = await quoteOf(card);
      if (quote !== null) options.quote(quote);
    },
    "open-in-emacs": ({ note }: ShownNote) => void toEmacs(note),
    // C-c C-w: the tie moves with the note, so its card stays beside its block.
    "move-note": ({ note }: ShownNote) =>
      void pickMovePlace(
        note,
        async (to, where) => {
          const answer = await send(note, { action: "move", to });
          if (typeof answer === "string") return;
          options.moved(note, to.file);
          echo(`Moved ${note.title} to ${where}`);
        },
        echo,
        signal,
      ),
  };

  /**
   * C-c C-c on a task, or a click on its box: ticks it, or clears it, by the
   * place of its "[" in the card's text. It is a card's edit of that one
   * character, so the server merges it with the file's changes since the
   * last read, and only a change of the task's own line stops it.
   */
  async function tick(note: OrgNoteJson, at: number): Promise<void> {
    const answer = await send(note, {
      action: "edit",
      start: note.text,
      edited: ticked(note.text, at),
    });
    if (typeof answer !== "string" && answer.kind === "overlap")
      echo("The task's line changed in the file: tick it again");
  }

  /** The card's ⋯: the note's commands as a menu, each with its key, and `edit` first. */
  function menu(
    at: HTMLElement,
    card: ShownNote,
    keyOf: (command: string) => string | undefined,
    edit: () => void,
  ): void {
    const item = (
      label: string,
      command: string,
      act: () => unknown,
    ): MenuItem => ({ label, key: keyOf(command), run: () => void act() });
    const emacs = keyOf("open-in-emacs");
    showMenu(at, [
      item("Edit", "edit-note", edit),
      item(card.note.done ? "Open again" : "Done", "toggle-note-done", () =>
        run["toggle-note-done"](card),
      ),
      item("Tags…", "note-labels", () => run["note-labels"](card)),
      item("Move…", "move-note", () => run["move-note"](card)),
      item("Copy its link", "copy-note-link", () =>
        run["copy-note-link"](card),
      ),
      item("Copy a quote", "copy-note-quote", () =>
        run["copy-note-quote"](card),
      ),
      item("Quote into the prompt", "note-quote-into-prompt", () =>
        run["note-quote-into-prompt"](card),
      ),
      {
        label: "Open in Emacs",
        key: emacs && `C-u ${emacs}`,
        run: () => run["open-in-emacs"](card),
      },
      {
        ...item("Delete…", "delete-note", () => run["delete-note"](card)),
        className: "s-blocked",
      },
    ]);
  }

  return { run, send, tick, menu };
}
