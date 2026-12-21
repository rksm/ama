// Notes from pins (BRIEF.org, "Pins"): Robert turns pinned blocks into org
// notes tied to the whole blocks. A note's heading is its pin's name, and
// its text is the block's text as "w w" copies it, in an org block. The
// notes go at once into the file of each conversation's newest note (D7),
// or with C-u into one file that Robert picks. Then a dialog asks whether
// the pins go too. The pin box, C-x r N, C-x r l, and C-x r L all write
// them here, the two lists on all marked pins.

import { errorMessage } from "../shared/errors.ts";
import { blockLink, noteHref } from "../view/agent-links.ts";
import type { NewNoteRequest, OrgNotesJson } from "../view/org.ts";
import type { Pin } from "../view/pins.ts";
import { firstWords } from "../view/pins.ts";
import { agentUrl, getJson, postJson } from "./agent-panel.ts";
import { blockWhat, copyText, entriesOf, type ItemBlock } from "./blocks.ts";
import { pickFile } from "./card-draft.ts";
import { askConfirm } from "./confirm-dialog.ts";
import { echo } from "./keyboard.ts";
import { pinNoteText } from "./new-note.ts";
import { sendChange } from "./org-change.ts";
import { notifyPins } from "./pins.ts";

/** A pin of agent `agentId` on `machine`: its block's address, and its name, or null for the block's first words. */
export interface PinOf {
  machine: string;
  agentId: string;
  block: string;
  name: string | null;
}

/** Takes the pin off. Throws why it failed. */
export async function unpin(pin: PinOf): Promise<void> {
  const { pins } = await postJson<{ pins: Pin[] }>(
    agentUrl(pin.machine, pin.agentId, "pins"),
    { action: "unpin", block: pin.block },
  );
  // A closed agent has no live stream that tells its pages.
  notifyPins(`${pin.machine}/${pin.agentId}`, pins);
}

/**
 * Writes a note on each pinned block, in order, and then asks whether the
 * pins go. With `ask`, the picker of the one file of all notes comes first,
 * starting on the first pin's conversation's file. The echo area says
 * where the notes went, with their links.
 */
export async function notePins(
  pins: (PinOf & { item: ItemBlock })[],
  ask: boolean,
  signal: AbortSignal,
): Promise<void> {
  const first = pins[0];
  if (!first) return;
  const requests = pins.map(({ machine, agentId, block, name, item }) => {
    const what = blockWhat(item);
    const request: NewNoteRequest = {
      title: name ?? (firstWords(copyText(entriesOf(item))).name || what),
      text: pinNoteText(item),
      todo: null,
      labels: [],
      // Without a file, the server takes the conversation's newest note's (D7).
      to: null,
      tie: {
        source: blockLink(`${machine}:${agentId}`, block),
        range: null,
        what,
      },
    };
    return request;
  });
  if (!ask) return write(pins, requests, signal);
  let notes: OrgNotesJson;
  try {
    notes = await getJson<OrgNotesJson>(
      `/api/org/notes?agent=${encodeURIComponent(`${first.machine}:${first.agentId}`)}`,
      signal,
    );
  } catch (err) {
    if (!signal.aborted)
      echo(`Reading the conversation's notes failed: ${errorMessage(err)}`);
    return;
  }
  await pickFile(
    notes.defaultFile,
    (file) =>
      void write(
        pins,
        requests.map((r) => ({ ...r, to: { file, under: null } })),
        signal,
      ),
    echo,
    signal,
  );
}

async function write(
  pins: PinOf[],
  requests: NewNoteRequest[],
  signal: AbortSignal,
): Promise<void> {
  const said = document.createDocumentFragment();
  const files = new Set<string>();
  const links: HTMLAnchorElement[] = [];
  const noted: PinOf[] = [];
  let failed = "";
  for (const [i, request] of requests.entries()) {
    const answer = await sendChange("notes", request, signal);
    if (answer === "") return;
    if (typeof answer === "string" || answer.kind !== "done" || !answer.id) {
      failed =
        typeof answer === "string"
          ? answer
          : "error" in answer
            ? answer.error
            : "the server named no note";
      break;
    }
    files.add(request.to?.file ?? answer.files[0]?.path ?? "the notes");
    const link = document.createElement("a");
    link.href = noteHref(answer.id);
    link.textContent = request.title;
    links.push(link);
    const pin = pins[i];
    if (pin) noted.push(pin);
  }
  if (links.length) {
    said.append(`Noted in ${[...files].join(", ")}: `);
    for (const [i, link] of links.entries()) {
      if (i) said.append(", ");
      said.append(link);
    }
  }
  if (failed) {
    said.append(`${links.length ? ". " : ""}The note failed: ${failed}`);
    return echo(said, true);
  }
  const one = noted.length === 1;
  const yes = await askConfirm(
    {
      question: one
        ? "Unpin the block too?"
        : `Unpin the ${noted.length} blocks too?`,
      title: links.map((link) => link.textContent).join(", "),
      detail: `The ${one ? "note keeps its block's" : "notes keep their blocks'"} text. Cancel keeps the ${one ? "pin" : "pins"}.`,
      yes: "Unpin",
    },
    signal,
  );
  if (yes) {
    let unpinned = 0;
    for (const pin of noted) {
      try {
        await unpin(pin);
        unpinned++;
      } catch (err) {
        said.append(`. Unpinning failed: ${errorMessage(err)}`);
        break;
      }
    }
    if (unpinned)
      said.append(
        unpinned === noted.length ? ". Unpinned" : `. Unpinned ${unpinned}`,
      );
  }
  // The echo stays until the next one, so that there is time to follow the links.
  echo(said, true);
}
