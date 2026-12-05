// The list of all notes (BRIEF.org, "Notes"), parallel to pin-list.ts: the
// palette lists every note from the tab's store, active first and newest
// change first. Open shows the note on /old-notes in the active window, Open in
// other window shows it beside, and Go to source opens the note's source
// conversation at its block. The frame opens it for C-c n L everywhere, and
// for C-c n l outside a conversation.

import { errorMessage } from "../shared/errors.ts";
import { noteTitle } from "../view/notes.ts";
import { age } from "../view/view.ts";
import { agentAddress, noteHref } from "./agent-links.ts";
import { echo } from "./keyboard.ts";
import { openActions } from "./palette.ts";
import { store } from "./store.ts";

/**
 * Opens the list of all notes in the palette. `show` opens a picked note or
 * source in the active window, `showOther` opens it in the other window, and
 * `resume` reopens the list for resume-list.
 */
export function openNoteList(
  show: (address: string) => void,
  showOther: (address: string) => void,
  resume: () => void,
): void {
  const notes = [...store.notes.values()].sort(
    (a, b) =>
      Number(a.done) - Number(b.done) || b.updated.localeCompare(a.updated),
  );
  if (!notes.length) {
    echo("No notes yet. C-c n s writes one");
    return;
  }
  const now = Date.now();
  const entries = notes.map((item) => ({
    item,
    label: noteTitle(item.body),
    detail: item.section ?? item.sources[0]?.agent ?? undefined,
    labels: item.labels.map((name) => ({ name, ai: false })),
    aside: age(Date.parse(item.updated), now),
    ...(item.done && { chip: { text: "Done" } }),
  }));
  openActions(
    entries,
    "All notes",
    [
      {
        label: "Open",
        run: ([entry]) => {
          if (entry) show(noteHref(entry.item.id));
        },
      },
      {
        label: "Open in other window",
        run: ([entry]) => {
          if (entry) showOther(noteHref(entry.item.id));
        },
      },
      {
        label: "Go to source",
        run: ([entry]) => {
          const source = entry?.item.sources[0];
          if (!source) {
            echo("This note has no source");
            return;
          }
          agentAddress(source.link).then(show, (err) =>
            echo(`Opening the source failed: ${errorMessage(err)}`),
          );
        },
      },
    ],
    { resume },
  );
}
