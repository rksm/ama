// What every component does with an evaluated module (src/live/eval.ts):
// call its default export with the live object, and answer the result as
// JSON data, or the error. The server and the pages share it, so it uses no
// Bun, Node, or DOM APIs.

/** A component's answer to an evaluation. */
export type EvalAnswer =
  | { ok: true; result: unknown }
  | { ok: false; error: string };

/**
 * Loads the module, calls its default export with the live object, and
 * answers the result, or what the load or the export threw or rejected
 * with. Never throws.
 */
export async function answerOf(
  load: () => Promise<{ default?: unknown }>,
  live: unknown,
): Promise<EvalAnswer> {
  try {
    const module = await load();
    if (typeof module.default !== "function") {
      throw new Error("the module has no default export that is a function");
    }
    const text = JSON.stringify(await module.default(live));
    return { ok: true, result: text === undefined ? null : JSON.parse(text) };
  } catch (err) {
    const error = err instanceof Error ? (err.stack ?? err.message) : err;
    return { ok: false, error: String(error) };
  }
}
