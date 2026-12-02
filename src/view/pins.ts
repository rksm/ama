// Pins (BRIEF.org, "Pins"): the blocks of an agent's conversation that
// Robert keeps at hand in the pin box above the prompt box. The server keeps
// each agent's pins with its saved state (state.ts), and the conversation
// page shows them (src/page/pins.ts). This module holds what both share: a
// pin, the checks of a change, and the change itself. It imports nothing,
// so the page and the server both import it.

/** A pinned block of the agent's conversation. */
export interface Pin {
  /**
   * The block's address, as an agent link names a block: its line's byte
   * offset, its place in the line, and its line's stamp, such as
   * "81234.0.mif3k2l9" (blockPart in src/page/agent-links.ts). The stamp
   * tells the line from another one at the same offset, so a pin shows only
   * in the conversation that holds its block: not after /clear, and again
   * after a resume of that conversation.
   */
  block: string;
  /** The name that Robert gave the pin, or null for its block's first words. */
  name: string | null;
}

/** What POST /api/agents/<machine>/<agent>/pins changes. */
export type PinChange =
  | { action: "pin"; block: string }
  | { action: "unpin"; block: string }
  | { action: "rename"; block: string; name: string | null };

const BLOCK = /^\d+\.\d+\.[0-9a-z]{1,9}$/;
/** A name's longest length, in characters. */
export const PIN_NAME_MAX = 120;

/** Why `block` is no block address, or null when it is one. */
export function pinBlockError(block: unknown): string | null {
  return typeof block === "string" && BLOCK.test(block)
    ? null
    : "a pin names its block as <offset>.<place>.<stamp>";
}

/** Why `name` is no pin name, or null when it is one or null. */
export function pinNameError(name: unknown): string | null {
  if (name === null) return null;
  if (typeof name !== "string") return "a pin's name is text or null";
  if (name.length > PIN_NAME_MAX)
    return `a pin's name holds at most ${PIN_NAME_MAX} characters`;
  if (/[\n\r]/.test(name)) return "a pin's name is one line";
  return null;
}

/** The change that a request's body asks for, or why it asks for none. */
export function readPinChange(body: unknown): PinChange | string {
  const b = body as Partial<Record<string, unknown>> | null;
  const blockError = pinBlockError(b?.block);
  if (blockError) return blockError;
  const block = b?.block as string;
  if (b?.action === "pin") return { action: "pin", block };
  if (b?.action === "unpin") return { action: "unpin", block };
  if (b?.action === "rename") {
    const name = typeof b.name === "string" ? b.name.trim() || null : b.name;
    const error = pinNameError(name);
    return error ?? { action: "rename", block, name: name as string | null };
  }
  return 'the action is "pin", "unpin", or "rename"';
}

/**
 * The pins after `change`. A new pin goes last, a pin twice stays one, and
 * a rename of a block without a pin changes nothing.
 */
export function changePins(pins: readonly Pin[], change: PinChange): Pin[] {
  const others = pins.filter((p) => p.block !== change.block);
  if (change.action === "unpin") return others;
  if (change.action === "pin")
    return others.length === pins.length
      ? [...pins, { block: change.block, name: null }]
      : [...pins];
  const { name } = change;
  return pins.map((p) => (p.block === change.block ? { ...p, name } : p));
}

/** Whether `value` is a list of pins, as summaries.json keeps it. */
export function isPins(value: unknown): value is Pin[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every(
      (p) =>
        pinBlockError((p as Pin | null)?.block) === null &&
        pinNameError((p as Pin).name) === null,
    )
  );
}
