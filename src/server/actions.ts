// The agent actions behind /api/agents/<machine>/<pane>/<action>:
//
// - GET  screen: the text the pane shows now, for answering a dialog
// - POST prompt {text}: type a prompt and press Enter
// - POST keys {keys}: send keys, such as ["down", "enter"]
// - POST focus: show the pane in the Herdr client
// - GET  close: who the agent is now, and what closing it takes with it
// - POST close {agent, session}: close the agent's pane, if it still holds
//   that agent
//
// Every input is checked here, at the edge. The machine and the pane must name
// an agent the page lists: Herdr would also take an agent name as a target.

import {
  errorMessage,
  type HerdrAgent,
  type LayoutSnapshot,
  type Target,
} from "../herdr/client.ts";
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
  snapshot(target: Target): Promise<LayoutSnapshot>;
  listAgents(target: Target): Promise<HerdrAgent[]>;
  closePane(target: Target, paneId: string): Promise<void>;
}

/** The agent in a pane: its program and its session. A close names it, so it never closes an agent that took over the pane since. */
export interface AgentIdentity {
  agent: string | null;
  session: string | null;
}

/** What closing an agent takes with it. Herdr closes a tab with its last pane, and a workspace with its last tab. */
export interface ClosePlan extends AgentIdentity {
  /** The agent's name in Herdr. */
  name: string | null;
  pane: string;
  /** The pane's tab, when the pane is its only pane. */
  tab: { id: string; label: string } | null;
  /** The tab's workspace, when the tab is its last tab. */
  workspace: { id: string; label: string } | null;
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
  const read =
    req.method === "GET" && (action === "screen" || action === "close");
  if (action === "screen" && !read) return errorResponse(405, "use GET");
  if (!read) {
    if (!["prompt", "keys", "focus", "close"].includes(action))
      return errorResponse(404, "no such action");
    const rejected = checkAction(req);
    if (rejected) return rejected;
  }

  const target = targets.find((t) => t.id === path.machine);
  const pane = path.pane;
  const listed = target && store.agent(target.id, pane);
  if (!target || !listed) {
    return errorResponse(404, "no such agent");
  }

  if (action === "screen") {
    return callHerdr(async () => ({
      text: await client.readPane(target, pane, "visible"),
    }));
  }
  if (action === "focus")
    return callHerdr(() => client.focusAgent(target, pane));
  if (action === "close" && read) {
    return callHerdr(async () => {
      const plan = closePlan(await client.snapshot(target), pane);
      // The dialog must name the agent of the row that Robert clicked.
      if (!plan || !sameAgent(listed.herdr, plan)) throw changed(target, pane);
      return plan;
    });
  }

  const body = await req.json().catch(() => undefined);
  if (action === "close") {
    if (!isIdentity(body)) {
      return errorResponse(
        400,
        "send the agent and session that GET close returned: {agent, session}",
      );
    }
    return callHerdr(async () => {
      // Right before the close, so an agent that took over the pane since
      // the dialog stays. Herdr answers one request per connection, so a
      // takeover between this read and the close stays possible.
      const now = (await client.listAgents(target)).find(
        (a) => a.pane_id === pane,
      );
      if (!now || !sameAgent(now, body)) throw changed(target, pane);
      await client.closePane(target, pane);
    });
  }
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
    if (err instanceof Changed) return errorResponse(409, err.message);
    return errorResponse(502, errorMessage(err));
  }
}

/** The pane holds another agent, or none, than the one asked about. */
class Changed extends Error {}

const changed = (target: Target, pane: string) =>
  new Changed(
    `pane ${pane} on ${target.label} holds another agent now, or none; nothing was closed`,
  );

export function sameAgent(agent: HerdrAgent, identity: AgentIdentity): boolean {
  return (
    (agent.agent ?? null) === identity.agent &&
    (agent.agent_session?.value ?? null) === identity.session
  );
}

function isIdentity(body: unknown): body is AgentIdentity {
  const { agent, session } = (body ?? {}) as Record<string, unknown>;
  return [agent, session].every((v) => v === null || typeof v === "string");
}

/** What closing the pane's agent takes with it, or undefined when the pane holds no agent. */
export function closePlan(
  snap: LayoutSnapshot,
  paneId: string,
): ClosePlan | undefined {
  const agent = snap.agents.find((a) => a.pane_id === paneId);
  const pane = snap.panes.find((p) => p.pane_id === paneId);
  if (!agent || !pane) return undefined;
  const tab = snap.tabs.find((t) => t.tab_id === pane.tab_id);
  const tabCloses =
    snap.panes.filter((p) => p.tab_id === pane.tab_id).length === 1;
  const workspace = snap.workspaces.find(
    (w) => w.workspace_id === tab?.workspace_id,
  );
  const workspaceCloses =
    tabCloses &&
    snap.tabs.filter((t) => t.workspace_id === tab?.workspace_id).length === 1;
  return {
    agent: agent.agent ?? null,
    session: agent.agent_session?.value ?? null,
    name: agent.name ?? null,
    pane: paneId,
    tab: tabCloses && tab ? { id: tab.tab_id, label: tab.label } : null,
    workspace:
      workspaceCloses && workspace
        ? { id: workspace.workspace_id, label: workspace.label }
        : null,
  };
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
