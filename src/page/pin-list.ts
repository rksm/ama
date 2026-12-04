// The list of all pins (BRIEF.org, "Pins"), as the buffer menu is a list of
// all buffers: the palette lists the pins of every open and closed agent,
// the newest block first, as GET /api/pins answers them. Open, its first
// action, shows the agent's conversation at the pinned block in the active
// window, and Unpin takes the pin off. The frame opens it for C-x r L.

import { errorMessage } from "../shared/errors.ts";
import type { Pin, PinEntryJson, PinsJson } from "../view/pins.ts";
import { when } from "../view/view.ts";
import { agentAddress } from "./agent-links.ts";
import { getJson, postJson } from "./agent-panel.ts";
import { line } from "./buffer-menu.ts";
import { echo } from "./keyboard.ts";
import { openActions } from "./palette.ts";
import { notifyPins } from "./pins.ts";

/**
 * Opens the list of all pins, and calls `show` with the address of the
 * conversation at the block of the pin that Open picks. `resume` opens the
 * list again for resume-list.
 */
export async function openPinList(
  show: (address: string) => void,
  resume: () => void,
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
                const { pins } = await postJson<{ pins: Pin[] }>(
                  `/api/agents/${encodeURIComponent(pin.machine)}/${encodeURIComponent(pin.agentId)}/pins`,
                  { action: "unpin", block: pin.block },
                );
                notifyPins(`${pin.machine}/${pin.agentId}`, pins);
                echo("Unpinned");
              } catch (err) {
                echo(`Unpinning failed: ${errorMessage(err)}`);
              }
            }
          })();
        },
      },
    ],
    { resume },
  );
}
