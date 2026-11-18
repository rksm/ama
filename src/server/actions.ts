// The agent actions behind /api/agents/<machine>/<pane>/<action>:
//
// - GET  screen?source=visible|recent: the text the pane shows now, or its
//   recent lines, with colors as ANSI escape sequences. For answering a
//   dialog, and for agents without a transcript
// - POST prompt {text, images}: type a prompt, with pasted images, and press
//   Enter (prompt.ts, a route of its own)
// - POST keys {keys}: send keys, such as ["down", "enter"]
// - POST answer {callId, answers}: answer the agent's choice question with
//   the keys of its dialog (answer.ts, a route of its own)
// - POST focus: show the pane in the Herdr client, then run config.yaml's
//   focus-hook, such as a script that brings the terminal with the Herdr
//   client to the front
// - POST read: mark an unread agent read, for its conversation page. Herdr
//   has no call for that but focus, so it focuses the agent without the hook:
//   Herdr's view moves to the agent, and the terminal stays where it is
// - POST unread: mark an idle agent unread
// - GET  close: who the agent is now, and what closing it takes with it
// - POST close {agent, session, tab, workspace}: close the agent's pane, if
//   closing it still takes just what the confirmation named
// - POST cleanup {agent, session, tab, workspace}: the same check, then send
//   "/cleanup" and close the agent once its cleanup is done (cleanup.ts)
// - POST cancel-cleanup: end that wait and leave the agent open
//
// Every input is checked here, at the edge. The machine and the pane must name
// an agent the page lists: Herdr would also take an agent name as a target.
//
// The routes that start an agent, in a new tab or in a new workspace, are at
// the end of this file (handleStartRequest).

import type { ModelSetting } from "../conversation/model.ts";
import { runScript } from "../conversation/read.ts";
import {
  errorMessage,
  type HerdrAgent,
  type LayoutSnapshot,
  shellQuote,
  type Target,
} from "../herdr/client.ts";
import { sshTarget } from "../herdr/targets.ts";
import {
  canMarkUnread,
  findMachine,
  isUnread,
  labelError,
} from "../view/view.ts";
import { checkAction, errorResponse } from "./checks.ts";
import type { Cleaner } from "./cleanup.ts";
import type { StartAgent } from "./config.ts";
import { codexOptions, SUMMARIES_OFF } from "./refresh.ts";
import { type AgentView, lineKey, type Store } from "./state.ts";

/** The Herdr calls the actions make. Tests pass a fake. */
export interface ActionClient {
  readPane(
    target: Target,
    paneId: string,
    source: "visible" | "recent" | "recent_unwrapped",
  ): Promise<string>;
  promptAgent(target: Target, paneId: string, text: string): Promise<void>;
  sendKeys(target: Target, paneId: string, keys: string[]): Promise<void>;
  reportSession(
    target: Target,
    paneId: string,
    agent: string,
    sessionId: string,
  ): Promise<void>;
  pasteText(target: Target, paneId: string, text: string): Promise<void>;
  focusAgent(target: Target, paneId: string): Promise<void>;
  revealAgent(target: Target, paneId: string): Promise<void>;
  markUnread(target: Target, paneId: string): Promise<void>;
  snapshot(target: Target): Promise<LayoutSnapshot>;
  closePane(target: Target, paneId: string): Promise<void>;
  createWorkspace(
    target: Target,
    cwd: string,
    label: string | null,
  ): Promise<{ workspace: string; tab: string; pane: string }>;
  createTab(
    target: Target,
    workspaceId: string,
    cwd: string,
    label: string | null,
  ): Promise<string>;
  renameTab(target: Target, tabId: string, label: string): Promise<void>;
  moveWorkspace(
    target: Target,
    workspaceId: string,
    index: number,
  ): Promise<void>;
  typeLine(target: Target, paneId: string, line: string): Promise<void>;
}

/**
 * What a close takes: the agent in the pane, by its program and session,
 * and the tab and workspace that go with the pane. The confirmation names
 * it, and the close request sends it back, so the server closes nothing
 * else. An agent without a session is known by its program alone.
 */
export interface CloseTarget {
  agent: string | null;
  session: string | null;
  /** The pane's tab, when the pane is its only pane. Herdr closes a tab with its last pane. */
  tab: string | null;
  /** The tab's workspace, when the tab is its last tab. Herdr closes a workspace with its last tab. */
  workspace: string | null;
}

/** The answer of GET close: the close target, and what the confirmation shows. */
export interface ClosePlan extends CloseTarget {
  /** A runner's agent: it has no tab or workspace that could go with it. */
  runner?: true;
  pane: string;
  /** The agent's name in Herdr. */
  name: string | null;
  /** The work line of the agent's summary, as the page shows it. */
  work: string | null;
  /** The terminal title. Claude sets it to the session's topic. */
  title: string | null;
  tabLabel: string | null;
  workspaceLabel: string | null;
}

export interface AgentPath {
  machine: string;
  pane: string;
  action: string;
}

const MAX_KEYS = 20;
export const MAX_LABEL_LENGTH = 100;

/** Handles one request. The caller has checked its Host header. */
export async function handleAgentRequest(
  req: Request,
  path: AgentPath,
  store: Store,
  targets: Target[],
  client: ActionClient,
  cleaner: Cleaner,
): Promise<Response> {
  const { action } = path;
  const read =
    req.method === "GET" && (action === "screen" || action === "close");
  if (action === "screen" && !read) return errorResponse(405, "use GET");
  if (!read) {
    if (
      ![
        "keys",
        "focus",
        "read",
        "unread",
        "close",
        "cleanup",
        "cancel-cleanup",
      ].includes(action)
    )
      return errorResponse(404, "no such action");
    const rejected = checkAction(req);
    if (rejected) return rejected;
  }

  const found = findAgent(path, store, targets);
  if (!found) return errorResponse(404, "no such agent");
  const { target, agent: listed } = found;
  const pane = path.pane;

  if (action === "screen") {
    const source = new URL(req.url).searchParams.get("source") ?? "visible";
    if (source !== "visible" && source !== "recent") {
      return errorResponse(400, 'source must be "visible" or "recent"');
    }
    return callHerdr(async () => ({
      text: await client.readPane(target, pane, source),
    }));
  }
  // Only Focus switches a Herdr client that shows another machine.
  if (action === "focus")
    return callHerdr(async () => {
      await client.revealAgent(target, pane);
      await runFocusHook(store.getConfig().focusHook, target);
    });
  // A read agent stays where it is: the focus would only move Herdr's view.
  if (action === "read")
    return callHerdr(async () => {
      if (isUnread(listed)) await client.focusAgent(target, pane);
    });
  if (action === "unread") {
    if (isUnread(listed)) return Response.json({ ok: true });
    if (!canMarkUnread(listed))
      return errorResponse(
        409,
        `only an idle agent can be marked unread; this one is ${listed.herdr.agent_status}`,
      );
    return callHerdr(() => client.markUnread(target, pane));
  }
  if (action === "cancel-cleanup") {
    cleaner.cancel(target.id, pane);
    return Response.json({ ok: true });
  }
  if (action === "close" && read) {
    return callHerdr(async () => {
      const work = listed.summary?.summary.work ?? null;
      const plan = closePlan(await client.snapshot(target), pane, work);
      // The dialog must name the agent of the row that Robert clicked.
      const row = listed.herdr;
      if (
        plan?.agent !== (row.agent ?? null) ||
        plan.session !== (row.agent_session?.value ?? null)
      ) {
        throw new Changed(
          `pane ${pane} on ${target.label} holds another agent than the page shows, or none`,
        );
      }
      return plan;
    });
  }

  const body = await req.json().catch(() => undefined);
  if (action === "close" || action === "cleanup") {
    if (!isCloseTarget(body)) {
      return errorResponse(
        400,
        "send what GET close returned: {agent, session, tab, workspace}",
      );
    }
    if (action === "cleanup" && !codexOptions(store)) {
      return errorResponse(409, SUMMARIES_OFF);
    }
    const closeOrCleanUp = () =>
      callHerdr(async () => {
        // Right before the close, so an agent that took over the pane since
        // the confirmation, or a tab or workspace it did not name, stays.
        // Herdr answers one request per connection, so a change between this
        // read and the close stays possible.
        const plan = closePlan(await client.snapshot(target), pane, null);
        if (!plan || !sameTarget(plan, body)) {
          throw new Changed(
            `pane ${pane} on ${target.label} changed since the confirmation; nothing was closed`,
          );
        }
        if (action === "cleanup") {
          if (!cleaner.watch(target, listed)) {
            throw new Changed(`${pane} on ${target.label} already cleans up`);
          }
          try {
            await client.promptAgent(target, pane, "/cleanup");
          } catch (err) {
            cleaner.cancel(target.id, pane);
            throw err;
          }
          return;
        }
        // The closed list notes that the dashboard closed it.
        store.setClosing(target.id, pane, true);
        try {
          await client.closePane(target, pane);
        } catch (err) {
          store.setClosing(target.id, pane, false);
          throw err;
        }
      });
    // The cleanup types a prompt.
    return action === "cleanup"
      ? sendingTo(target, pane, closeOrCleanUp)
      : closeOrCleanUp();
  }
  const keys = body?.keys;
  if (!isKeyList(keys)) {
    return errorResponse(
      400,
      `keys must be a list of 1 to ${MAX_KEYS} key names, such as "enter", "y", or "ctrl+c"`,
    );
  }
  return sendingTo(target, pane, () =>
    callHerdr(() => client.sendKeys(target, pane, keys)),
  );
}

/**
 * The machine, by its ID or its label, and the agent in the pane, if the page
 * lists it. Every agent route looks up its agent here.
 */
export function findAgent(
  path: { machine: string; pane: string },
  store: Store,
  targets: Target[],
): { target: Target; agent: AgentView } | undefined {
  const target = findMachine(targets, path.machine);
  const agent = target && store.agent(target.id, path.pane);
  return target && agent ? { target, agent } : undefined;
}

/** The agents that a route sends keys or text to now, as "<machine ID> <pane>". */
const sending = new Set<string>();

/**
 * Runs `send` unless another route sends keys or text to the same agent,
 * and answers 409 then. An Enter from a prompt in the middle of a rewind
 * would pick a menu row, so every route that writes to an agent takes this
 * lock: prompt, keys, answer, model, stop, rewind, resume, edit, and the
 * cleanup's prompt.
 */
export async function sendingTo(
  target: Target,
  pane: string,
  send: () => Promise<Response>,
): Promise<Response> {
  const key = `${target.id} ${pane}`;
  if (sending.has(key)) {
    return errorResponse(
      409,
      "the dashboard is still sending keys to this agent; try again when it is done",
    );
  }
  sending.add(key);
  try {
    return await send();
  } finally {
    sending.delete(key);
  }
}

/**
 * The agent as Herdr lists it now, once Herdr says that it waits for a
 * prompt, idle or done. Throws Changed otherwise. A program takes a command
 * such as /resume during a turn as a prompt, or keeps it as a draft, and the
 * store's view can be a poll behind: 10 s on a saved machine. `what` says
 * what waits, such as "resume a session".
 */
export async function waitsForPrompt(
  client: ActionClient,
  target: Target,
  pane: string,
  what: string,
): Promise<HerdrAgent> {
  const { agents } = await client.snapshot(target);
  const agent = agents.find((a) => a.pane_id === pane);
  const status = agent?.agent_status;
  if (!agent || (status !== "idle" && status !== "done"))
    throw new Changed(
      `the agent is ${status ?? "gone"}: ${what} while it waits for a prompt`,
    );
  return agent;
}

/** Answers with the call's result, 409 for a Changed error, and 502 for any other. */
export async function callHerdr(call: () => Promise<unknown>) {
  try {
    return Response.json((await call()) ?? { ok: true });
  } catch (err) {
    if (err instanceof Changed) return errorResponse(409, err.message);
    return errorResponse(502, errorMessage(err));
  }
}

/**
 * Runs config.yaml's focus-hook, if it names one, with the agent's Herdr
 * session in HERDR_DASHBOARD_SESSION and a saved machine's SSH target in
 * HERDR_DASHBOARD_SSH_TARGET. The session is empty when this machine's
 * target follows Herdr's own choice, and the SSH target is empty for this
 * machine. Throws with the hook's error output when it fails.
 */
async function runFocusHook(hook: string[], target: Target): Promise<void> {
  if (!hook.length) return;
  try {
    const proc = Bun.spawn(hook, {
      env: {
        ...process.env,
        HERDR_DASHBOARD_SESSION: target.session ?? "",
        HERDR_DASHBOARD_SSH_TARGET: sshTarget(target) ?? "",
      },
      stdout: "ignore",
      stderr: "pipe",
      timeout: 10_000,
    });
    const [error, code] = await Promise.all([
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (proc.signalCode) throw new Error(`stopped by ${proc.signalCode}`);
    if (code !== 0) throw new Error(error.trim() || `exit ${code}`);
  } catch (err) {
    throw new Error(`the focus hook failed: ${errorMessage(err)}`);
  }
}

/** The pane changed since the page asked: it gets a 409. */
export class Changed extends Error {}

const CLOSE_TARGET = ["agent", "session", "tab", "workspace"] as const;

function sameTarget(a: CloseTarget, b: CloseTarget): boolean {
  return CLOSE_TARGET.every((key) => a[key] === b[key]);
}

function isCloseTarget(body: unknown): body is CloseTarget {
  const fields = (body ?? {}) as Record<string, unknown>;
  return CLOSE_TARGET.every(
    (key) => fields[key] === null || typeof fields[key] === "string",
  );
}

/**
 * What closing the pane's agent takes with it, or undefined when the pane
 * holds no agent. `work` comes from the store, which keeps the summaries.
 */
export function closePlan(
  snap: LayoutSnapshot,
  paneId: string,
  work: string | null,
): ClosePlan | undefined {
  const agent = snap.agents.find((a) => a.pane_id === paneId);
  const pane = snap.panes.find((p) => p.pane_id === paneId);
  if (!agent || !pane) return undefined;
  const tab = snap.tabs.find((t) => t.tab_id === pane.tab_id);
  const workspace = snap.workspaces.find(
    (w) => w.workspace_id === tab?.workspace_id,
  );
  const tabCloses =
    snap.panes.filter((p) => p.tab_id === pane.tab_id).length === 1;
  const workspaceCloses =
    tabCloses &&
    snap.tabs.filter((t) => t.workspace_id === tab?.workspace_id).length === 1;
  return {
    agent: agent.agent ?? null,
    session: agent.agent_session?.value ?? null,
    tab: tabCloses ? pane.tab_id : null,
    workspace: workspaceCloses ? (tab?.workspace_id ?? null) : null,
    pane: paneId,
    name: agent.name ?? null,
    work,
    title: agent.terminal_title_stripped || null,
    tabLabel: tab?.label ?? null,
    workspaceLabel: workspace?.label ?? null,
  };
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

/**
 * Starts an agent of config.yaml's agent-commands, without focusing it in
 * Herdr: the server makes a fresh shell and types the agent's command line
 * into it, as Robert would. So the line may be an alias of his shell. The
 * line ends with the arguments for the agent's model and effort in
 * config.yaml's agent-models. Herdr recognizes the agent once its process
 * runs.
 *
 * - POST /api/workspaces/<machine>/<workspace>/agents {agent, folder,
 *   tabLabel, labels}: in a new tab of the workspace
 * - POST /api/workspaces/<machine> {agent, folder, after, workspaceLabel,
 *   tabLabel, labels}: in a new workspace. Herdr's sidebar shows it right
 *   after workspace `after`, or at the end when `after` is null or gone.
 *
 * The new shell starts in `folder`. `tabLabel` and `workspaceLabel` name the
 * new tab and workspace. An empty or missing one leaves Herdr's own name.
 * `labels` are the labels of BRIEF.org's "Labels": a new workspace gets
 * them, and in a new tab the agent, once Herdr lists it. Both answer
 * {workspace, pane}. The caller has checked the request.
 */
export async function handleStartRequest(
  req: Request,
  path: { machine: string; workspace?: string },
  store: Store,
  targets: Target[],
  client: ActionClient,
  save: () => void,
): Promise<Response> {
  const target = findMachine(targets, path.machine);
  if (!target) return errorResponse(404, "no such machine");
  const body = await req.json().catch(() => undefined);
  const { agentCommands, agentModels } = store.getConfig();
  const agent = body?.agent;
  if (typeof agent !== "string" || !Object.hasOwn(agentCommands, agent)) {
    return errorResponse(
      400,
      `agent must be ${Object.keys(agentCommands).join(", ")}`,
    );
  }
  const program = agent as StartAgent;
  const line =
    agentCommands[program] + modelArgs(program, agentModels[program]);
  const { tabLabel, workspaceLabel } = body;
  if (!isLabel(tabLabel) || !isLabel(workspaceLabel)) {
    return errorResponse(
      400,
      `tabLabel and workspaceLabel must be at most ${MAX_LABEL_LENGTH} characters, without control characters`,
    );
  }
  const tab = tabLabel?.trim() || null;
  const labels: unknown = body.labels ?? [];
  if (!Array.isArray(labels)) {
    return errorResponse(400, "labels must be a list of labels");
  }
  const labelProblem = labels.map(labelError).find((e) => e !== null);
  if (labelProblem) return errorResponse(400, labelProblem);

  const { folder, after } = body;
  if (!isFolder(folder)) {
    return errorResponse(
      400,
      "folder must be an absolute path, or ~ or a path that starts with ~/",
    );
  }
  const workspace = path.workspace;
  if (workspace !== undefined) {
    const listed = store
      .state()
      .targets.find((t) => t.id === target.id)
      ?.workspaces.some((w) => w.id === workspace);
    if (!listed) return errorResponse(404, "no such workspace");
  } else if (after !== null && typeof after !== "string") {
    return errorResponse(400, "after must be a workspace ID or null");
  }
  let cwd: string | null;
  try {
    cwd = await findFolder(target, folder);
  } catch (err) {
    return errorResponse(502, errorMessage(err));
  }
  if (cwd === null) {
    return errorResponse(400, `${target.label} has no folder ${folder}`);
  }

  return callHerdr(async () => {
    const started = await startAgent(
      client,
      target,
      workspace !== undefined
        ? { workspace }
        : { after, label: workspaceLabel?.trim() || null },
      cwd,
      tab,
      line,
    );
    if (labels.length === 0) return started;
    if (workspace !== undefined) {
      store.labelStarted(target.id, started.pane, labels);
    } else {
      store.changeLabels(lineKey(target.id, started.workspace), labels, []);
      save();
    }
    return started;
  });
}

/**
 * Starts a fresh shell in `cwd`, in a new tab of a workspace or in a new
 * workspace, and types `line` into it. Herdr's sidebar shows a new
 * workspace right after workspace `after`, or at the end when `after` is
 * null or gone. A null label leaves Herdr's own name. Answers where the
 * shell runs.
 */
export async function startAgent(
  client: ActionClient,
  target: Target,
  where: { workspace: string } | { after: string | null; label: string | null },
  cwd: string,
  tabLabel: string | null,
  line: string,
): Promise<{ workspace: string; pane: string }> {
  if ("workspace" in where) {
    const pane = await client.createTab(target, where.workspace, cwd, tabLabel);
    await client.typeLine(target, pane, line);
    return { workspace: where.workspace, pane };
  }
  const created = await client.createWorkspace(target, cwd, where.label);
  // Herdr puts a new workspace where its own setting says, so the server
  // moves it. A workspace's number is its place in the sidebar, from 1.
  const { workspaces } = await client.snapshot(target);
  const previous = workspaces.find((w) => w.workspace_id === where.after);
  await client.moveWorkspace(
    target,
    created.workspace,
    previous ? previous.number : workspaces.length,
  );
  // Herdr's workspace.create names only the workspace.
  if (tabLabel) await client.renameTab(target, created.tab, tabLabel);
  await client.typeLine(target, created.pane, line);
  return { workspace: created.workspace, pane: created.pane };
}

/** What each program takes on its command line before a model, and before an effort. */
const MODEL_FLAGS: Record<StartAgent, { model: string; effort: string }> = {
  claude: { model: "--model ", effort: "--effort " },
  codex: { model: "-m ", effort: "-c model_reasoning_effort=" },
  pi: { model: "--model ", effort: "--thinking " },
};

/**
 * The arguments that start an agent's program with a model and an effort,
 * each after a space, to go at the end of the program's command line. A
 * null one gets no argument, so the program picks its own.
 */
export function modelArgs(agent: StartAgent, setting: ModelSetting): string {
  const flags = MODEL_FLAGS[agent];
  const model = setting.model
    ? ` ${flags.model}${shellQuote(setting.model)}`
    : "";
  const effort = setting.effort
    ? ` ${flags.effort}${shellQuote(setting.effort)}`
    : "";
  return model + effort;
}

/** A name from a dialog's field, such as a new tab's, or none. */
export function isLabel(label: unknown): label is string | undefined {
  return (
    label === undefined ||
    (typeof label === "string" &&
      label.length <= MAX_LABEL_LENGTH &&
      // biome-ignore lint/suspicious/noControlCharactersInRegex: this regex finds control characters
      !/[\x00-\x1f\x7f]/.test(label))
  );
}

/** An absolute path, or one in the home folder: ~ or ~/<path>. */
export function isFolder(folder: unknown): folder is string {
  return (
    typeof folder === "string" &&
    folder.length <= 4096 &&
    /^(\/|~$|~\/)/.test(folder) &&
    // biome-ignore lint/suspicious/noControlCharactersInRegex: this regex finds control characters
    !/[\x00-\x1f\x7f]/.test(folder)
  );
}

/**
 * The folder as an absolute path on the target's machine, or null when the
 * machine has no such folder. Herdr would start a shell in the home folder
 * instead, and it does not know ~.
 */
export async function findFolder(
  target: Target,
  folder: string,
): Promise<string | null> {
  // The first cd goes home, where ./<path> stands for ~/<path>.
  const path = folder.replace(/^~/, ".");
  const script = `cd && cd -- ${shellQuote(path)} 2>/dev/null || exit 1\npwd\n`;
  const output = await runScript(
    script,
    target.ssh,
    undefined,
    `checking the folder on ${target.label}`,
  );
  return output === null ? null : output.replace(/\n$/, "");
}
