// The agent actions behind /api/agents/<machine>/<pane>/<action>:
//
// - GET  screen: the text the pane shows now, for answering a dialog
// - POST prompt {text}: type a prompt and press Enter
// - POST keys {keys}: send keys, such as ["down", "enter"]
// - POST focus: show the pane in the Herdr client
//
// Every input is checked here, at the edge. The machine and the pane must name
// an agent the page lists: Herdr would also take an agent name as a target.

import { errorMessage, type Target } from "../herdr/client.ts";
import { checkAction, errorResponse } from "./checks.ts";
import type { Store } from "./state.ts";

/** The Herdr calls the actions make. Tests pass a fake. */
export interface ActionClient {
  readPane(
    target: Target,
    paneId: string,
    source: "visible" | "recent_unwrapped",
  ): Promise<string>;
  promptAgent(target: Target, paneId: string, text: string): Promise<void>;
  sendKeys(target: Target, paneId: string, keys: string[]): Promise<void>;
  focusAgent(target: Target, paneId: string): Promise<void>;
}

export interface AgentPath {
  machine: string;
  pane: string;
  action: string;
}

const MAX_PROMPT_LENGTH = 20_000;
const MAX_KEYS = 20;

/** Handles one request. The caller has checked its Host header. */
export async function handleAgentRequest(
  req: Request,
  path: AgentPath,
  store: Store,
  targets: Target[],
  client: ActionClient,
): Promise<Response> {
  const { action } = path;
  if (action === "screen") {
    if (req.method !== "GET") return errorResponse(405, "use GET");
  } else if (["prompt", "keys", "focus"].includes(action)) {
    const rejected = checkAction(req);
    if (rejected) return rejected;
  } else {
    return errorResponse(404, "no such action");
  }

  const target = targets.find((t) => t.id === path.machine);
  const pane = path.pane;
  if (!target || !store.agent(target.id, pane)) {
    return errorResponse(404, "no such agent");
  }

  if (action === "screen") {
    return callHerdr(async () => ({
      text: await client.readPane(target, pane, "visible"),
    }));
  }
  if (action === "focus")
    return callHerdr(() => client.focusAgent(target, pane));

  const body = await req.json().catch(() => undefined);
  if (action === "prompt") {
    const text = body?.text;
    if (!isPromptText(text)) {
      return errorResponse(
        400,
        `text must be 1 to ${MAX_PROMPT_LENGTH} characters, without control characters other than newline and tab`,
      );
    }
    return callHerdr(() => client.promptAgent(target, pane, text));
  }
  const keys = body?.keys;
  if (!isKeyList(keys)) {
    return errorResponse(
      400,
      `keys must be a list of 1 to ${MAX_KEYS} key names, such as "enter", "y", or "ctrl+c"`,
    );
  }
  return callHerdr(() => client.sendKeys(target, pane, keys));
}

async function callHerdr(call: () => Promise<unknown>) {
  try {
    return Response.json((await call()) ?? { ok: true });
  } catch (err) {
    return errorResponse(502, errorMessage(err));
  }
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

function isKeyList(keys: unknown): keys is string[] {
  return (
    Array.isArray(keys) &&
    keys.length > 0 &&
    keys.length <= MAX_KEYS &&
    keys.every((key) => typeof key === "string" && isKey(key))
  );
}

// A subset of the key names that Herdr parses (parse_key_combo in Herdr's
// src/config/keybinds.rs). Herdr also takes any single character, control
// characters included; this list allows only printable ASCII.
const MODIFIERS = new Set([
  "ctrl",
  "control",
  "alt",
  "option",
  "meta",
  "shift",
]);
const NAMED_KEYS = new Set([
  ...["enter", "return", "esc", "escape", "tab", "space", "backspace", "bs"],
  ...["up", "down", "left", "right", "pageup", "pagedown"],
  ...["minus", "plus", "comma", "period", "slash", "backslash", "quote"],
  ...["double_quote", "semicolon", "colon", "percent", "ampersand", "backtick"],
]);

/** Accepts names such as "enter", "y", "Y", "1", "f5", "ctrl+c", and "shift+tab". */
function isKey(key: string): boolean {
  const parts = key.split("+");
  const name = parts.pop() ?? "";
  return (
    parts.every((part) => MODIFIERS.has(part.toLowerCase())) &&
    (NAMED_KEYS.has(name.toLowerCase()) ||
      /^f([1-9]|1[0-2])$/i.test(name) ||
      /^[!-~]$/.test(name))
  );
}
