// The list of all pins (BRIEF.org, "Pins"), as the buffer menu is a list of
// all buffers: the palette lists the pins of every open and closed agent,
// the newest block first, as GET /api/pins answers them. Open, its first
// action, shows the agent's conversation at the pinned block in the active
// window, Unpin takes the pins off, and Write a note writes a note from
// each pinned block (pin-note.ts). Both run on all marked pins. The frame
// opens it for C-x r L.

import type { LineEntries } from "../server/conversation.ts";
import { errorMessage } from "../shared/errors.ts";
import { closedApiPath } from "../view/closed.ts";
import type { PinEntryJson, PinsJson } from "../view/pins.ts";
import { when } from "../view/view.ts";
import { agentAddress } from "./agent-links.ts";
import { agentUrl, getJson } from "./agent-panel.ts";
import { blockAt, type ItemBlock } from "./blocks.ts";
import { line } from "./buffer-menu.ts";
import { echo } from "./keyboard.ts";
import { openActions } from "./palette.ts";
import { notePins, unpin } from "./pin-note.ts";

/**
 * Opens the list of all pins, and calls `show` with the address of the
 * conversation at the block of the pin that Open picks. `resume` opens the
 * list again for resume-list. With `ask`, a note from a pin asks for its
 * file first.
 */
export async function openPinList(
  show: (address: string) => void,
  resume: () => void,
  ask = false,
): Promise<void> {
  let pins: PinEntryJson[];
  try {
    ({ pins } = await getJson<PinsJson>("/api/pins"));
  } catch (err) {
    echo(`Listing the pins failed: ${errorMessage(err)}`);
    return;
  }
  if (!pins.length) {
    echo("No pins. C-x r m pins a conversation's selected block");
    return;
  }
  const entries = pins.map((pin) => ({
    pin,
    label: pin.name ?? pin.title ?? "A pinned block",
    detail: line(pin.workspace, pin.agent ?? pin.agentId),
    aside: pin.time === null ? undefined : when(pin.time),
    ...(pin.closed && { chip: { text: "Closed" } }),
  }));
  openActions(
    entries,
    "Pins of all agents",
    [
      {
        label: "Open",
        run: ([entry]) => {
          if (!entry) return;
          const { machine, agentId, block } = entry.pin;
          agentAddress(`${machine}:${agentId}#${block}`).then(show, (err) =>
            echo(`Opening the pin failed: ${errorMessage(err)}`),
          );
        },
      },
      {
        label: "Unpin",
        run: (chosen) => {
          void (async () => {
            for (const { pin } of chosen) {
              try {
                await unpin(pin);
                echo("Unpinned");
              } catch (err) {
                echo(`Unpinning failed: ${errorMessage(err)}`);
              }
            }
          })();
        },
      },
      {
        label: "Write a note",
        run: (chosen) =>
          void notePinsOf(
            chosen.map((e) => e.pin),
            ask,
          ),
      },
    ],
    { resume },
  );
}

/**
 * Notes from pins of the list: each block comes from its line, also a
 * closed agent's. When one block went, no note is written, and the echo
 * area says which.
 */
async function notePinsOf(pins: PinEntryJson[], ask: boolean): Promise<void> {
  const found: (PinEntryJson & { item: ItemBlock })[] = [];
  for (const pin of pins) {
    const { machine, agentId, block: address } = pin;
    const action = `entry?at=${Number(address.split(".")[0])}`;
    let entries: LineEntries["entries"];
    try {
      ({ entries } = await getJson<LineEntries>(
        pin.closed
          ? closedApiPath(machine, agentId, action)
          : agentUrl(machine, agentId, action),
      ));
    } catch (err) {
      return echo(`Reading the pinned block failed: ${errorMessage(err)}`);
    }
    const item = blockAt(entries, address);
    if (!item)
      return echo(
        `The pinned block of ${pin.name ?? pin.title ?? "a pin"} is no longer there`,
      );
    found.push({ ...pin, item });
  }
  await notePins(found, ask, new AbortController().signal);
}
