// A new note's draft beside a conversation (ORG-NOTES.org, "Notes beside a
// conversation", D7, D25 to D27): a card of its own, which names the file
// that the note goes into, with a picker of the notes folder's files. Its
// text is a card's edit (card-edit.ts), whose accept sends POST
// /api/org/notes. cards.ts places the card: beside its block in a wide
// window, and in the capture box at the window's bottom in a narrow one.

import { errorMessage } from "../shared/errors.ts";
import { parseOrg, type TodoWords } from "../shared/org.ts";
import {
  type NewNoteRequest,
  noteOf,
  type OrgNoteJson,
  type OrgTreeJson,
} from "../view/org.ts";
import { getJson } from "./agent-panel.ts";
import { esc } from "./html.ts";
import { type Draft, newNoteOf } from "./new-note.ts";
import { sendChange, type Taken } from "./org-change.ts";
import { openPalette } from "./palette.ts";

/** The draft's card, whose button `.card-pick` picks the file. card-edit.ts puts the edit before its foot. */
export function draftCard(draft: Draft): HTMLElement {
  const el = document.createElement("div");
  el.className = "card draft";
  el.innerHTML = `<div class="card-head">New note in <button type="button" class="card-pick" title="Another file of the notes folder (C-c C-w)"></button></div><div class="card-foot"><span>C-c C-c writes it · ESC drops it</span></div>`;
  showFile(el, draft.file);
  return el;
}

/** Names the file in the draft's card. */
export function showFile(card: HTMLElement, file: string): void {
  const pick = card.querySelector(".card-pick");
  if (pick) pick.innerHTML = `${esc(file)} ▾`;
}

/**
 * The picker of a new note's file (D27): the palette lists `current`, then
 * the notes folder's files (GET /api/org/tree), and a pick runs `picked`.
 */
export async function pickFile(
  current: string,
  picked: (file: string) => void,
  echo: (text: string) => void,
  signal: AbortSignal,
): Promise<void> {
  let tree: OrgTreeJson;
  try {
    tree = await getJson<OrgTreeJson>("/api/org/tree", signal);
  } catch (err) {
    if (!signal.aborted)
      echo(`Reading the notes folder failed: ${errorMessage(err)}`);
    return;
  }
  const titles = new Map(tree.files.map((file) => [file.path, file.title]));
  const paths = [current, ...[...titles.keys()].filter((p) => p !== current)];
  openPalette(
    paths.map((path) => ({
      label: path,
      detail: titles.get(path) ?? (titles.has(path) ? "" : "a new file"),
      run: () => picked(path),
    })),
    "The file of the new note",
    { signal },
  );
}

/**
 * C-c C-c in the draft: writes its note into its file (D26), and answers
 * the change with the new note, which the cards show at once. A failure
 * goes to `failed`, which the page's notice shows.
 */
export async function sendDraft(
  draft: Draft,
  edited: string,
  todo: TodoWords,
  failed: (text: string) => void,
  signal: AbortSignal,
): Promise<{ answer: Taken | string; note: OrgNoteJson | null }> {
  const made = newNoteOf(edited);
  const request: NewNoteRequest = {
    title: made?.title ?? "",
    text: made?.text ?? "",
    todo: null,
    labels: [],
    to: { file: draft.file, under: null },
    tie: draft.tie,
  };
  const answer = await sendChange("notes", request, signal);
  if (typeof answer !== "string" && answer.kind === "done") {
    const file = answer.files.find((f) => f.path === draft.file);
    const org = file && parseOrg(file.text, todo);
    const heading = org?.headings.find((h) => h.id === answer.id);
    const note =
      file && org && heading
        ? noteOf(file.path, org, heading, file.version)
        : null;
    return { answer, note };
  }
  if (signal.aborted) return { answer: "", note: null };
  const error = typeof answer === "string" ? answer : answer.error;
  failed(`The new note in ${draft.file} failed: ${error}`);
  return { answer: error, note: null };
}
