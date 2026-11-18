// Herdr's socket API, reached through `herdr remote-api-bridge`.
//
// The bridge copies stdin and stdout to and from a session's socket. For this
// machine it runs as a child process. For a saved machine it runs over SSH, as
// Herdr itself does. So every target uses the same code path, and the local
// bridge resolves the session the way the herdr CLI does. Herdr answers one
// request per connection, so each request starts its own bridge.
//
// The live state only reads. The agent actions at the end of this file write
// to Herdr, and so do the calls that create workspaces and tabs and type
// the command that starts an agent; only src/server/actions.ts calls them,
// after it checked the request and its input. Their input travels as JSON on
// the bridge's stdin, never on a command line.

import type { RunnerFields } from "../server/records.ts";

export type AgentStatus = "idle" | "working" | "blocked" | "done" | "unknown";

export interface AgentSession {
  source: string;
  agent: string;
  kind: "id" | "path";
  value: string;
}

/** An entry of `agent.list` and of the snapshot's `agents`: the fields the dashboard reads. */
export interface HerdrAgent {
  pane_id: string;
  workspace_id: string;
  tab_id: string;
  agent?: string;
  name?: string;
  agent_status: AgentStatus;
  agent_session?: AgentSession;
  cwd?: string;
  terminal_title_stripped?: string;
  state_change_seq: number;
  /** An agent of a runner's record has its fields here (src/server/records.ts). */
  runner?: RunnerFields;
}

export interface HerdrWorkspace {
  workspace_id: string;
  label: string;
  number: number;
}

export interface HerdrTab {
  tab_id: string;
  label: string;
}

export interface Snapshot {
  workspaces: HerdrWorkspace[];
  tabs: HerdrTab[];
  agents: HerdrAgent[];
}

/** A snapshot with its layout: which pane sits in which tab, and which tab in which workspace. */
export interface LayoutSnapshot extends Snapshot {
  tabs: (HerdrTab & { workspace_id: string })[];
  panes: { pane_id: string; tab_id: string }[];
}

/** One Herdr session and the way to reach it. */
export interface Target {
  /** "local", or the id of a saved machine. */
  id: string;
  label: string;
  /** The session name. Undefined only for this machine: Herdr then resolves it from its environment variables. */
  session?: string;
  /** For a saved machine, the SSH command prefix that runs a command there. Null for this machine. */
  ssh: string[] | null;
}

export interface Subscription {
  /** Settles when the stream ends, with the reason. */
  ended: Promise<string>;
  close(): void;
}

export class HerdrError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(`${code}: ${message}`);
  }
}

// SSH gives up connecting after 10 s (see targets.ts); a remote snapshot takes about 1 s.
const TIMEOUT_MS = 20_000;

export function bridgeCommand(target: Target): string[] {
  if (target.ssh === null) {
    const session =
      target.session === undefined ? [] : ["--session", target.session];
    return ["herdr", ...session, "remote-api-bridge"];
  }
  if (target.session === undefined)
    throw new Error(`machine ${target.label} has no session`);
  return [
    ...target.ssh,
    `exec herdr --session ${shellQuote(target.session)} remote-api-bridge`,
  ];
}

export async function request(
  target: Target,
  method: string,
  params: object = {},
): Promise<unknown> {
  const bridge = startBridge(target, { id: method, method, params });
  bridge.proc.stdin.end();
  try {
    const first = await bridge.firstLine;
    if (first === undefined) throw await bridge.failure();
    return parseReply(first);
  } finally {
    bridge.proc.kill();
  }
}

export async function snapshot(target: Target): Promise<LayoutSnapshot> {
  const result = expectType(
    await request(target, "session.snapshot"),
    "session_snapshot",
  );
  const snap = result.snapshot as LayoutSnapshot;
  if (
    !Array.isArray(snap?.workspaces) ||
    !Array.isArray(snap.tabs) ||
    !Array.isArray(snap.panes) ||
    !Array.isArray(snap.agents)
  ) {
    throw new Error(
      "session.snapshot: workspaces, tabs, panes, or agents missing",
    );
  }
  return snap;
}

export async function listAgents(target: Target): Promise<HerdrAgent[]> {
  const result = expectType(await request(target, "agent.list"), "agent_list");
  if (!Array.isArray(result.agents))
    throw new Error("agent.list: agents missing");
  return result.agents as HerdrAgent[];
}

/**
 * The agent's pane text: what it shows now (`visible`), its recent lines
 * (`recent`), or its recent lines without soft wraps (`recent_unwrapped`),
 * with its colors as SGR escape sequences. A read is always ANSI, the read
 * that sends the pane nothing: see BRIEF.org, "Pane reads".
 */
export async function readPane(
  target: Target,
  paneId: string,
  source: "visible" | "recent" | "recent_unwrapped",
): Promise<string> {
  const lines = source === "recent" ? { lines: RECENT_LINES } : {};
  const params = { target: paneId, source, format: "ansi", ...lines };
  const result = expectType(
    await request(target, "agent.read", params),
    "pane_read",
  );
  const read = result.read as { text?: unknown } | undefined;
  if (typeof read?.text !== "string")
    throw new Error("agent.read: text missing");
  return read.text;
}

/**
 * The pane's recent lines as plain text, for a summary of an agent without a
 * transcript. A text read of recent lines makes Herdr scroll an idle app on
 * the alternate screen with mouse-wheel events, and an ANSI read sends the
 * pane nothing (BRIEF.org, "Pane reads"). So it reads ANSI and drops the
 * colors. For an app on the alternate screen, that is its visible screen.
 */
export async function readRecentText(
  target: Target,
  paneId: string,
): Promise<string> {
  const text = await readPane(target, paneId, "recent_unwrapped");
  // Herdr's ANSI text holds SGR sequences only.
  // biome-ignore lint/suspicious/noControlCharactersInRegex: this regex finds escape sequences
  return text.replace(/\x1b\[[0-9;:]*m/g, "");
}

/** How many lines a read of `recent` returns. */
const RECENT_LINES = 300;

// The agent actions. They write to Herdr.

/** Types `text` into the agent and presses Enter. Herdr refuses while the agent is blocked. */
export async function promptAgent(
  target: Target,
  paneId: string,
  text: string,
): Promise<void> {
  const result = await request(target, "agent.prompt", {
    target: paneId,
    text,
  });
  expectType(result, "agent_prompted");
}

export async function sendKeys(
  target: Target,
  paneId: string,
  keys: string[],
): Promise<void> {
  expectType(
    await request(target, "agent.send_keys", { target: paneId, keys }),
    "ok",
  );
}

/**
 * Reports the agent's session to Herdr, as Herdr's hook of the agent's
 * program does when a session starts. `seq` orders the reports, so this one
 * wins over the hook's earlier ones. Herdr's Codex hook runs only when a
 * turn starts, so the server reports a session that /resume opened
 * (src/server/sessions.ts).
 */
export async function reportSession(
  target: Target,
  paneId: string,
  agent: string,
  sessionId: string,
): Promise<void> {
  expectType(
    await request(target, "pane.report_agent_session", {
      pane_id: paneId,
      source: `herdr:${agent}`,
      agent,
      seq: Date.now() * 1_000_000,
      agent_session_id: sessionId,
      session_start_source: "resume",
    }),
    "ok",
  );
}

/**
 * Shows the agent's pane in the Herdr client. Herdr marks every agent of the
 * pane's tab read, also while no terminal with a Herdr client has the focus.
 */
export async function focusAgent(
  target: Target,
  paneId: string,
): Promise<void> {
  expectType(
    await request(target, "agent.focus", { target: paneId }),
    "agent_info",
  );
}

/**
 * Focuses the agent as focusAgent does, and asks every Herdr client of the
 * agent's server to show it: a client that shows another machine switches
 * to this one. An older Herdr rejects the unknown `agent.reveal` as an
 * invalid request; it then gets `agent.focus`.
 */
export async function revealAgent(
  target: Target,
  paneId: string,
): Promise<void> {
  try {
    expectType(
      await request(target, "agent.reveal", { target: paneId }),
      "agent_info",
    );
  } catch (error) {
    if (!(error instanceof HerdrError && error.code === "invalid_request"))
      throw error;
    await focusAgent(target, paneId);
  }
}

/**
 * Marks an idle agent unread: Herdr's state turns "done", as after a turn
 * that nobody has read. Herdr refuses an agent that is not idle.
 */
export async function markUnread(
  target: Target,
  paneId: string,
): Promise<void> {
  expectType(
    await request(target, "agent.mark_unread", { target: paneId }),
    "agent_info",
  );
}

/**
 * Closes a pane and ends its process. Herdr closes the pane's tab with its
 * last pane, and the tab's workspace with its last tab.
 */
export async function closePane(target: Target, paneId: string): Promise<void> {
  expectType(await request(target, "pane.close", { pane_id: paneId }), "ok");
}

/**
 * Creates a workspace whose first tab's shell starts in `cwd`, without
 * focusing it. Herdr falls back to the home folder for a folder that does
 * not exist, so the caller checks it first. Without a label, Herdr names the
 * workspace after its folder.
 */
export async function createWorkspace(
  target: Target,
  cwd: string,
  label: string | null,
): Promise<{ workspace: string; tab: string; pane: string }> {
  const result = expectType(
    await request(target, "workspace.create", { cwd, label, focus: false }),
    "workspace_created",
  );
  const workspace = result.workspace as { workspace_id?: unknown };
  const tab = result.tab as { tab_id?: unknown };
  const pane = result.root_pane as { pane_id?: unknown };
  if (
    typeof workspace?.workspace_id !== "string" ||
    typeof tab?.tab_id !== "string" ||
    typeof pane?.pane_id !== "string"
  )
    throw new Error("workspace.create: workspace, tab, or root_pane missing");
  return {
    workspace: workspace.workspace_id,
    tab: tab.tab_id,
    pane: pane.pane_id,
  };
}

/**
 * Creates a tab at the end of the workspace's tab bar, whose shell starts in
 * `cwd`, without focusing it, and returns its pane. As for createWorkspace,
 * the caller checks the folder. Without a label, Herdr picks the tab's name.
 */
export async function createTab(
  target: Target,
  workspaceId: string,
  cwd: string,
  label: string | null,
): Promise<string> {
  const result = expectType(
    await request(target, "tab.create", {
      workspace_id: workspaceId,
      cwd,
      label,
      focus: false,
    }),
    "tab_created",
  );
  const pane = result.root_pane as { pane_id?: unknown };
  if (typeof pane?.pane_id !== "string")
    throw new Error("tab.create: root_pane missing");
  return pane.pane_id;
}

/** Names a tab, such as the first tab of a new workspace. */
export async function renameTab(
  target: Target,
  tabId: string,
  label: string,
): Promise<void> {
  expectType(
    await request(target, "tab.rename", { tab_id: tabId, label }),
    "tab_info",
  );
}

/**
 * Moves a workspace in Herdr's sidebar. `index` counts the places before the
 * move, so it puts the workspace in front of the one at that place now.
 */
export async function moveWorkspace(
  target: Target,
  workspaceId: string,
  index: number,
): Promise<void> {
  expectType(
    await request(target, "workspace.move", {
      workspace_id: workspaceId,
      insert_index: index,
    }),
    "workspace_list",
  );
}

/**
 * Types text into a pane, without Enter. Herdr sends it as a bracketed paste
 * when the app turned that on, as the agents' dialogs do, so the app takes it
 * as text and not as keys.
 */
export async function pasteText(
  target: Target,
  paneId: string,
  text: string,
): Promise<void> {
  expectType(
    await request(target, "pane.send_input", { pane_id: paneId, text }),
    "ok",
  );
}

/** Types a line into a pane, such as a command into its shell, and presses Enter. */
export async function typeLine(
  target: Target,
  paneId: string,
  line: string,
): Promise<void> {
  expectType(
    await request(target, "pane.send_input", {
      pane_id: paneId,
      text: line,
      keys: ["enter"],
    }),
    "ok",
  );
}

/**
 * Subscribes to event types such as "pane.created". Resolves once Herdr has
 * started the subscription, then calls `onEvent` for each event.
 */
export async function subscribe(
  target: Target,
  types: string[],
  onEvent: () => void,
): Promise<Subscription> {
  const subscriptions = types.map((type) => ({ type }));
  // stdin stays open: closing it would end the subscription.
  const bridge = startBridge(target, {
    id: "subscribe",
    method: "events.subscribe",
    params: { subscriptions },
  });
  try {
    const first = await bridge.firstLine;
    if (first === undefined) throw await bridge.failure();
    expectType(parseReply(first), "subscription_started");
  } catch (err) {
    bridge.proc.kill();
    throw err;
  }

  const ended = (async () => {
    try {
      for await (const line of bridge.lines) {
        // An error reply ends the stream, for example `events_lost` when this reader fell behind.
        parseReply(line);
        onEvent();
      }
      return (await bridge.failure()).message;
    } catch (err) {
      return errorMessage(err);
    } finally {
      bridge.proc.kill();
    }
  })();
  return { ended, close: () => bridge.proc.kill() };
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Starts a bridge and sends one request line. Kills the bridge if the first reply takes too long. */
function startBridge(target: Target, message: object) {
  const proc = Bun.spawn(bridgeCommand(target), {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  let timedOut = false;
  let giveUp = () => {};
  const timer = setTimeout(() => {
    timedOut = true;
    proc.kill();
    giveUp();
  }, TIMEOUT_MS);
  proc.stdin.write(`${JSON.stringify(message)}\n`);
  proc.stdin.flush();

  const lines = readLines(proc.stdout);
  // The timeout ends the wait itself: after the kill, a process that still
  // holds stdout, such as a shared SSH master, could keep it open.
  const firstLine = Promise.race([
    lines.next().then((first) => (first.done ? undefined : first.value)),
    new Promise<undefined>((resolve) => {
      giveUp = () => resolve(undefined);
    }),
  ]).finally(() => clearTimeout(timer));

  /** The error for a bridge that ended without a reply. */
  async function failure(): Promise<Error> {
    // stdout has ended without a reply. A bridge that still runs a second later is stuck.
    await Promise.race([proc.exited, Bun.sleep(1_000)]);
    proc.kill();
    const code = await proc.exited;
    if (timedOut)
      return new Error(
        `no reply from ${target.label} within ${TIMEOUT_MS / 1000} s`,
      );
    // For the same reason, stderr gets a second, not more.
    const stderr = (
      await Promise.race([
        new Response(proc.stderr).text(),
        Bun.sleep(1_000).then(() => ""),
      ])
    ).trim();
    return new Error(
      stderr.split("\n").at(-1) ||
        `the bridge to ${target.label} exited with code ${code}`,
    );
  }

  return { proc, lines, firstLine, failure };
}

function parseReply(line: string): unknown {
  const reply = JSON.parse(line);
  if (reply.error) throw new HerdrError(reply.error.code, reply.error.message);
  return reply.result;
}

function expectType(result: unknown, type: string): Record<string, unknown> {
  const record = result as Record<string, unknown> | null;
  if (record?.type !== type)
    throw new Error(
      `expected a ${type} reply, got ${JSON.stringify(record?.type)}`,
    );
  return record;
}

async function* readLines(
  stream: ReadableStream<Uint8Array>,
): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of stream) {
    buffer += decoder.decode(chunk, { stream: true });
    for (let end = buffer.indexOf("\n"); end >= 0; end = buffer.indexOf("\n")) {
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + 1);
      if (line.trim()) yield line;
    }
  }
  if (buffer.trim()) yield buffer;
}

export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}
