// POST /api/agents/<machine>/<pane>/prompt {text}: types a prompt into the
// agent and presses Enter.

import { errorMessage, type Target } from "../herdr/client.ts";
import { type ActionClient, findAgent } from "./actions.ts";
import { errorResponse } from "./checks.ts";
import type { Store } from "./state.ts";

const MAX_PROMPT_LENGTH = 20_000;

/** Handles the route. The caller has checked the request's Host and Origin. */
export async function sendPrompt(
  req: Request,
  path: { machine: string; pane: string },
  store: Store,
  targets: Target[],
  client: ActionClient,
): Promise<Response> {
  const found = findAgent(path, store, targets);
  if (!found) return errorResponse(404, "no such agent");
  const text = (await req.json().catch(() => undefined))?.text;
  if (!isPromptText(text)) {
    return errorResponse(
      400,
      `text must be 1 to ${MAX_PROMPT_LENGTH} characters, without control characters other than newline and tab`,
    );
  }
  try {
    await client.promptAgent(found.target, path.pane, text);
  } catch (err) {
    return errorResponse(502, errorMessage(err));
  }
  return Response.json({ ok: true });
}

/**
 * Herdr pastes the text into the agent. An escape character in it could end
 * the paste and send keys, so only newline and tab may appear as controls.
 */
function isPromptText(text: unknown): text is string {
  return (
    typeof text === "string" &&
    text.trim().length > 0 &&
    text.length <= MAX_PROMPT_LENGTH &&
    // biome-ignore lint/suspicious/noControlCharactersInRegex: this regex finds control characters
    !/[\x00-\x08\x0b-\x1f\x7f-\x9f]/.test(text)
  );
}
