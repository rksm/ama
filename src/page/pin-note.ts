// A note from a pin (BRIEF.org, "Pins"): Robert turns a pinned block into
// an org note tied to the whole block, and the pin stays. The note's heading
// is the pin's name, and its text is the block's text as "w w" copies it, in
// an org block. It goes at once into the file of the conversation's newest
// note (D7), or with C-u into a file that Robert picks. The pin box, C-x r N,
// C-x r l, and C-x r L all write it here.

import { errorMessage } from "../shared/errors.ts";
import { blockLink, noteHref } from "../view/agent-links.ts";
import type { NewNoteRequest, OrgNotesJson } from "../view/org.ts";
import { firstWords } from "../view/pins.ts";
import { getJson } from "./agent-panel.ts";
import { blockWhat, copyText, entriesOf, type ItemBlock } from "./blocks.ts";
import { pickFile } from "./card-draft.ts";
import { echo } from "./keyboard.ts";
import { pinNoteText } from "./new-note.ts";
import { sendChange } from "./org-change.ts";

/**
 * Writes the note on the pinned `block` of `agent` ("machine:id"), whose
 * address is `address` and whose pin's name is `name` (null for the block's
 * first words, as the pin box names it). With `ask`, the picker of the file
 * comes first. The echo area says where the note went, with its link.
 */
export async function notePin(
  pin: {
    agent: string;
    address: string;
    name: string | null;
    block: ItemBlock;
  },
  ask: boolean,
  signal: AbortSignal,
): Promise<void> {
  const { agent, address, block } = pin;
  const what = blockWhat(block);
  const request: NewNoteRequest = {
    title: pin.name ?? (firstWords(copyText(entriesOf(block))).name || what),
    text: pinNoteText(block),
    todo: null,
    labels: [],
    // Without a file, the server takes the conversation's newest note's (D7).
    to: null,
    tie: { source: blockLink(agent, address), range: null, what },
  };
  if (!ask) return write(request, signal);
  let notes: OrgNotesJson;
  try {
    notes = await getJson<OrgNotesJson>(
      `/api/org/notes?agent=${encodeURIComponent(agent)}`,
      signal,
    );
  } catch (err) {
    if (!signal.aborted)
      echo(`Reading the conversation's notes failed: ${errorMessage(err)}`);
    return;
  }
  await pickFile(
    notes.defaultFile,
    (file) => void write({ ...request, to: { file, under: null } }, signal),
    echo,
    signal,
  );
}

async function write(
  request: NewNoteRequest,
  signal: AbortSignal,
): Promise<void> {
  const answer = await sendChange("notes", request, signal);
  if (answer === "") return;
  if (typeof answer === "string" || answer.kind !== "done" || !answer.id) {
    const why =
      typeof answer === "string"
        ? answer
        : "error" in answer
          ? answer.error
          : "the server named no note";
    echo(`The note failed: ${why}`);
    return;
  }
  const file = request.to?.file ?? answer.files[0]?.path ?? "the notes";
  const link = document.createElement("a");
  link.href = noteHref(answer.id);
  link.textContent = request.title;
  const said = document.createDocumentFragment();
  said.append(`Noted in ${file}: `, link);
  // The echo stays until the next one, so that there is time to follow the link.
  echo(said, true);
}
