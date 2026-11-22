// What the import reads of Herdr: a session's snapshot, through
// `herdr remote-api-bridge`, here or over SSH, and Herdr's list of saved
// machines. It only reads, and sends Herdr nothing that changes a session.
// Herdr answers one request per connection, so each request starts its own
// bridge.

import { hostname } from "node:os";
import { sshPrefix, type Target } from "../server/machine.ts";
import { errorMessage } from "../shared/errors.ts";

/**
 * A sub-agent runs in a tab whose label starts with a tag in brackets whose
 * first word is "sub", such as "[sub cl] review" or "[sub]". Delegation
 * workers use these labels. "[subway]" and "[sub-cl]" are not such tags.
 */
export function isSubAgentTab(label: string): boolean {
  return /^\[sub(\s[^\]]*)?\]/.test(label);
}

/** An entry of the snapshot's `agents`: the fields that the import reads, under Herdr's names. */
export interface HerdrAgent {
  pane_id: string;
  workspace_id: string;
  tab_id: string;
  agent?: string;
  name?: string;
  agent_status: "idle" | "working" | "blocked" | "done" | "unknown";
  agent_session?: {
    source: string;
    agent: string;
    kind: "id" | "path";
    value: string;
  };
  cwd?: string;
  terminal_title_stripped?: string;
  state_change_seq: number;
}

export interface HerdrWorkspace {
  workspace_id: string;
  label: string;
  number: number;
}

/** A session's snapshot, with which pane sits in which tab, and which tab in which workspace. */
export interface LayoutSnapshot {
  workspaces: HerdrWorkspace[];
  tabs: { tab_id: string; label: string; workspace_id: string }[];
  panes: { pane_id: string; tab_id: string }[];
  agents: HerdrAgent[];
}

/** Session names go into a command line, so allow only plain names. */
function checkSessionName(name: string): string {
  if (!/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(name))
    throw new Error(`invalid Herdr session name: ${JSON.stringify(name)}`);
  return name;
}

/** This machine's Herdr session. */
export function localTarget(session: string): Target {
  return {
    id: "local",
    label: hostname(),
    session: checkSessionName(session),
    ssh: null,
  };
}

/** The enabled machines of `herdr machine list`. */
export async function savedMachineTargets(): Promise<Target[]> {
  const proc = Bun.spawn(["herdr", "machine", "list", "--json"], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0) throw new Error(`herdr machine list failed: ${err.trim()}`);
  const machines = JSON.parse(out) as {
    id: string;
    label: string;
    target: string;
    session: string;
    enabled: boolean;
  }[];
  return machines
    .filter((m) => m.enabled)
    .flatMap((m) => {
      try {
        const session = checkSessionName(m.session);
        return [
          { id: m.id, label: m.label, session, ssh: sshPrefix(m.target) },
        ];
      } catch (err) {
        console.error(
          `skipping saved machine ${m.label}: ${errorMessage(err)}`,
        );
        return [];
      }
    });
}

// SSH gives up connecting after 10 s (sshPrefix); a remote snapshot takes about 1 s.
const TIMEOUT_MS = 20_000;

export async function snapshot(target: Target): Promise<LayoutSnapshot> {
  const result = await request(target, "session.snapshot");
  if (result?.type !== "session_snapshot")
    throw new Error(
      `expected a session_snapshot reply, got ${JSON.stringify(result?.type)}`,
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

function bridgeCommand(target: Target): string[] {
  const session = checkSessionName(target.session ?? "");
  return target.ssh === null
    ? ["herdr", "--session", session, "remote-api-bridge"]
    : [...target.ssh, `exec herdr --session '${session}' remote-api-bridge`];
}

/**
 * Sends one request and returns the result of the first reply line. Kills
 * the bridge then, or when the reply takes longer than TIMEOUT_MS.
 */
async function request(
  target: Target,
  method: string,
): Promise<Record<string, unknown> | null> {
  const proc = Bun.spawn(bridgeCommand(target), {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  proc.stdin.write(`${JSON.stringify({ id: method, method, params: {} })}\n`);
  proc.stdin.end();
  let timedOut = false;
  // The timeout ends the wait itself: after the kill, a process that still
  // holds stdout, such as a shared SSH master, could keep it open.
  const timer = setTimeout(() => {
    timedOut = true;
    proc.kill();
  }, TIMEOUT_MS);
  try {
    const first = await Promise.race([
      firstLine(proc.stdout),
      proc.exited.then(() => Bun.sleep(1_000)).then(() => undefined),
    ]);
    if (first === undefined) {
      if (timedOut)
        throw new Error(
          `no reply from ${target.label} within ${TIMEOUT_MS / 1000} s`,
        );
      const stderr = (
        await Promise.race([
          new Response(proc.stderr).text(),
          Bun.sleep(1_000).then(() => ""),
        ])
      ).trim();
      throw new Error(
        stderr.split("\n").at(-1) ||
          `the bridge to ${target.label} exited with code ${proc.exitCode}`,
      );
    }
    const reply = JSON.parse(first);
    if (reply.error)
      throw new Error(`${reply.error.code}: ${reply.error.message}`);
    return reply.result;
  } finally {
    clearTimeout(timer);
    proc.kill();
  }
}

/** The first line that is not empty, or undefined when the stream ends without one. */
async function firstLine(
  stream: ReadableStream<Uint8Array>,
): Promise<string | undefined> {
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of stream) {
    buffer += decoder.decode(chunk, { stream: true });
    for (let end = buffer.indexOf("\n"); end >= 0; end = buffer.indexOf("\n")) {
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + 1);
      if (line.trim()) return line;
    }
  }
  return buffer.trim() ? buffer : undefined;
}
