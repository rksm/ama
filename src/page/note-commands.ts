// The note commands that work from any page (ORG-NOTES.org, step 6, D30,
// D40, D10): the capture of a new note (C-c n s), the list of all notes
// (C-c n L), and the insert of a note's link (C-c n i) in every text
// editor. The list and the insert share one palette, which narrows through
// the server's search of the headings' titles and texts (GET /api/org/tree
// with search) as Robert types. A capture is an edit of the notes page
// (notes-edit.ts) that starts with a new top heading at the file's end.

import { errorMessage } from "../shared/errors.ts";
import { DEFAULT_TODO, parseOrg } from "../shared/org.ts";
import { noteLinkText } from "../view/agent-links.ts";
import type { OrgFileTextJson, OrgHeading, OrgTreeJson } from "../view/org.ts";
import { getJson } from "./agent-panel.ts";
import { pickFile } from "./card-draft.ts";
import { echo, markInsertion } from "./keyboard.ts";
import type { SavedEdit } from "./notes-edit.ts";
import { addressOf } from "./notes-places.ts";
import { sendChange } from "./org-change.ts";
import { openPalette, updatePalette } from "./palette.ts";
import { store } from "./store.ts";

/** A note that the search found: its heading, in its file. */
export type FoundNote = OrgHeading & { file: string };

/** The least length of a search. A shorter one matches most notes, and its answer grows to megabytes (O16). */
const LEAST_SEARCH = 3;
/** The pause in the typing before the search asks the server, in ms. */
const SEARCH_WAIT_MS = 150;
/** The file of a capture outside a conversation (D7). */
const INBOX = "inbox.org";

/**
 * The palette of all notes: typed text of LEAST_SEARCH letters or more
 * finds the headings whose title or text holds it, in all files, and a
 * pick runs `picked`.
 */
export function findNote(
  placeholder: string,
  picked: (note: FoundNote) => void,
  options: { resume?: () => void; signal?: AbortSignal } = {},
): void {
  /** The search of the last request, and the answer to it. */
  let asked = "";
  let found: { search: string; notes: FoundNote[] } | null = null;
  let wait: ReturnType<typeof setTimeout> | undefined;
  const hint = (label: string) => ({ label, run: () => {} });
  const list = openPalette([], placeholder, {
    ...options,
    forTyped: (typed) => {
      const search = typed.trim();
      if (search.length < LEAST_SEARCH)
        return hint(
          `Type ${LEAST_SEARCH} letters or more of a note's title or text`,
        );
      if (search !== asked) {
        asked = search;
        clearTimeout(wait);
        wait = setTimeout(() => void ask(search), SEARCH_WAIT_MS);
      }
      return found?.search === search && !found.notes.length
        ? hint(`No note holds "${search}"`)
        : undefined;
    },
  });

  async function ask(search: string): Promise<void> {
    let tree: OrgTreeJson;
    try {
      tree = await getJson<OrgTreeJson>(
        `/api/org/tree?${new URLSearchParams({ search })}`,
        options.signal,
      );
    } catch (err) {
      if (asked === search && !options.signal?.aborted)
        echo(`Finding notes failed: ${errorMessage(err)}`);
      return;
    }
    if (asked !== search) return;
    const notes = tree.files.flatMap((file) =>
      (file.matches ?? []).map((heading) => ({ ...heading, file: file.path })),
    );
    found = { search, notes };
    updatePalette(
      list,
      notes.map((note) => ({
        label: note.title,
        ...(note.todo && { chip: { text: note.todo } }),
        labels: note.tags.map((name) => ({ name, ai: false })),
        aside: note.file,
        // The text that the server matched does not show, so the search
        // matches each entry until Robert types more.
        match: [note.title, note.todo, ...note.tags, note.file, search].join(
          " ",
        ),
        run: () => picked(note),
      })),
    );
  }
}

/**
 * The notes page's address of a found note.
 * lessismore: a note without an ID whose title repeats in its file opens at
 * the first heading of that title. Revisit when that bites.
 */
export const noteAddress = (note: FoundNote): string =>
  addressOf({
    file: note.file,
    heading: note.id ? `id:${note.id}` : `*${note.title}`,
  });

/**
 * C-c n s: asks for the file in the palette, `current` first, or else
 * inbox.org, and opens the notes page's edit at it, with a new top heading
 * at its end (D30). `open` shows the page's address.
 */
export function captureNote(
  current: string | null,
  open: (address: string) => void,
): void {
  void pickFile(
    current ?? INBOX,
    (file) => open(`${addressOf({ file, heading: null })}&capture=1`),
    echo,
    new AbortController().signal,
  );
}

/** The edit that a capture's address starts on the file at `path`, whose text is `text`: the line of a new top heading at its end, with the cursor on it. */
export function captureEdit(path: string, text: string): SavedEdit {
  const head = text === "" || text.endsWith("\n") ? text : `${text}\n`;
  const edited = `${head}* `;
  return {
    path,
    start: text,
    text: edited,
    selection: [edited.length, edited.length],
    // The box takes its largest scroll, which shows the end.
    scroll: Number.MAX_SAFE_INTEGER,
    before: { cursor: null, anchor: null },
  };
}

/**
 * C-c n i: the palette of all notes, and the link of the picked one goes
 * in at the cursor of `box`, as an id: link in org source and as a note
 * link in Markdown (D10). A note without an ID gets one first (D6). The
 * link goes in only while `stillThere` holds.
 */
export function insertNoteLink(
  box: HTMLTextAreaElement,
  org: boolean,
  stillThere: () => boolean,
  signal: AbortSignal,
): void {
  findNote(
    "Insert the link of a note",
    async (note) => {
      let id: string;
      try {
        id = await idOf(note, signal);
      } catch (err) {
        if (!signal.aborted)
          echo(`Linking the note failed: ${errorMessage(err)}`);
        return;
      }
      if (!stillThere()) return;
      // insertText keeps the undo history and sends the input event that
      // OverType redraws on.
      box.focus();
      markInsertion(box);
      document.execCommand(
        "insertText",
        false,
        noteLinkText(id, note.title, org),
      );
    },
    { signal },
  );
}

/** The ID of a found note: the one it has, or else one that the server gives it, by its place in the file as it is now. */
async function idOf(note: FoundNote, signal: AbortSignal): Promise<string> {
  if (note.id) return note.id;
  const file = await getJson<OrgFileTextJson>(
    `/api/org/file?${new URLSearchParams({ path: note.file })}`,
    signal,
  );
  const todo = store.config?.notes.todoWords ?? DEFAULT_TODO;
  const heading = parseOrg(file.text, todo).headings.find(
    (h) => h.start === note.start && h.title === note.title,
  );
  if (!heading)
    throw new Error(`${note.file} changed since the search: pick it again`);
  if (heading.id) return heading.id;
  const answer = await sendChange(
    "note",
    {
      file: note.file,
      heading: { at: heading.start, version: file.version },
      action: "id",
    },
    signal,
  );
  if (typeof answer === "string") throw new Error(answer);
  if (answer.kind !== "done" || !answer.id)
    throw new Error("error" in answer ? answer.error : "no ID came back");
  return answer.id;
}
