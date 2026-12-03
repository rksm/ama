// The conversations that a Claude, Codex, or Antigravity agent can resume,
// as its own /resume lists them (src/server/sessions.ts). Sending /resume
// alone from the agent panel opens them in the palette, and so does R on
// the overview and on the conversation page. A pick resumes the
// conversation in the agent. The conversation page then shows it, once the
// runner switched to it, as it shows any new conversation.
//
// It also resumes a closed agent, as R on the Recently closed page and on
// the closed agent's conversation page do: in its own folder, or in another
// one that the palette asks for when its own is gone.

import type { SessionsAnswer } from "../server/sessions.ts";
import { errorMessage } from "../shared/errors.ts";
import { type ClosedAgentJson, closedApiPath } from "../view/closed.ts";
import { age } from "../view/view.ts";
import { agentUrl, postJson } from "./agent-panel.ts";
import { askAllowEnvrc, envrcOf } from "./envrc-dialog.ts";
import { echo } from "./keyboard.ts";
import { openPalette } from "./palette.ts";

type Listed = SessionsAnswer["sessions"][number];

/**
 * Opens the list of the agent's conversations, unless its program resumes
 * none. Returns whether it opened, so the agent panel sends /resume to
 * another program as typed. A failure shows in `notice`, the calling
 * buffer's. After the buffer's `signal` aborted, the list does not open.
 */
export function openResume(
  notice: (text: string) => void,
  signal: AbortSignal,
  machine: string,
  pane: string,
  program: string | undefined,
): boolean {
  if (
    program !== "claude" &&
    program !== "codex" &&
    program !== "antigravity" &&
    program !== "fake"
  )
    return false;
  void pickSession(notice, signal, machine, pane);
  return true;
}

/** The pages' command: opens the list, or says why not. */
export function resumeCommand(
  notice: (text: string) => void,
  signal: AbortSignal,
  machine: string,
  pane: string,
  program: string | undefined,
): void {
  if (!openResume(notice, signal, machine, pane, program))
    echo("Only Claude, Codex, and Antigravity agents resume conversations");
}

async function pickSession(
  notice: (text: string) => void,
  signal: AbortSignal,
  machine: string,
  pane: string,
): Promise<void> {
  echo("Listing the conversations to resume…", false, signal);
  let answer: SessionsAnswer;
  try {
    const res = await fetch(agentUrl(machine, pane, "sessions"));
    const reply = await res.json().catch(() => undefined);
    if (!res.ok) throw new Error(reply?.error ?? `HTTP ${res.status}`);
    answer = reply;
  } catch (err) {
    echo("", false, signal);
    return notice(`Listing the conversations failed: ${errorMessage(err)}`);
  }
  echo("", false, signal);
  const { program, sessions } = answer;
  if (!sessions.length)
    return echo(
      `${program} has no other conversation in this folder`,
      false,
      signal,
    );
  const now = Date.now();
  // A title names the conversation, and its first prompt goes below it.
  // The ID's start goes below too, so typed words find it.
  const entries = sessions.map((s) => ({
    label: [
      firstLine(s.title ?? s.prompt ?? s.id),
      age(s.updatedAt, now),
      ...(s.running ? ["another agent runs it"] : []),
    ].join(" · "),
    detail: [s.title && s.prompt ? firstLine(s.prompt) : "", s.id.slice(0, 8)]
      .filter(Boolean)
      .join(" · "),
    run: () => void resume(notice, signal, machine, pane, s),
  }));
  const article = program === "antigravity" ? "an" : "a";
  openPalette(entries, `Resume ${article} ${program} conversation`, { signal });
}

async function resume(
  notice: (text: string) => void,
  signal: AbortSignal,
  machine: string,
  pane: string,
  session: Listed,
) {
  const name = firstLine(session.title ?? session.prompt ?? session.id);
  echo(`Resuming "${name}"…`, false, signal);
  try {
    await postJson(agentUrl(machine, pane, "resume"), { session: session.id });
    echo(`Resumed "${name}"`, false, signal);
  } catch (err) {
    echo("", false, signal);
    notice(`Resuming failed: ${errorMessage(err)}`);
  }
}

const firstLine = (text: string) => text.trim().split("\n")[0] ?? "";

/**
 * Starts the closed agent again under its ID, in `folder` or else in its
 * own. The server answers once the agent runs, with the address of its
 * conversation, or null when the agent closed again at once, or says that
 * the folder is gone. Other failures throw.
 */
export async function resumeClosed(
  entry: ClosedAgentJson,
  folder: string | undefined,
  signal: AbortSignal,
  allowEnvrc = false,
): Promise<{
  conversation: string | null;
  folderGone?: true;
  canceled?: true;
}> {
  // A plain fetch, not postJson: a resend would resume the agent twice.
  const body = {
    ...(folder !== undefined ? { folder } : {}),
    ...(allowEnvrc ? { allowEnvrc: true } : {}),
  };
  const res = await fetch(
    closedApiPath(entry.machine, entry.agentId, "resume"),
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal,
    },
  );
  const reply = await res.json().catch(() => undefined);
  if (reply?.folderGone) return { conversation: null, folderGone: true };
  const envrc = !allowEnvrc && !signal.aborted ? envrcOf(reply) : null;
  if (envrc) {
    echo("", false, signal);
    if (await askAllowEnvrc(envrc, "resume", signal))
      return resumeClosed(entry, folder, signal, true);
    return { conversation: null, canceled: true };
  }
  if (!res.ok) throw new Error(reply?.error ?? `HTTP ${res.status}`);
  return { conversation: reply.conversation ?? null };
}

/**
 * Asks in the palette for the folder to resume the closed agent in, since
 * its own is gone. The pick goes to `resume`.
 */
export function askResumeFolder(
  entry: ClosedAgentJson,
  signal: AbortSignal,
  resume: (folder: string) => void,
): Promise<void> {
  const title = `${entry.cwd ?? "The folder"} is gone. Resume ${entry.name ?? entry.agent ?? "the agent"} in`;
  return askFolder(entry.machine, title, "Resume in", signal, resume);
}

/**
 * Asks in the palette for a folder on the machine: one of the folders
 * under its home folder, as the Start dialog lists them, or a typed path,
 * which the palette offers as `verb` and the path. The pick goes to `pick`.
 * After the buffer's `signal` aborted, the list does not open.
 */
export async function askFolder(
  machine: string,
  title: string,
  verb: string,
  signal: AbortSignal,
  pick: (folder: string) => void,
): Promise<void> {
  echo(`Loading the folders of ${machine}…`, true, signal);
  let folders: string[] = [];
  try {
    const res = await fetch(`/api/folders/${encodeURIComponent(machine)}`, {
      signal,
    });
    if (res.ok) folders = (await res.json()).folders;
  } catch {
    // A typed folder still works.
  }
  echo("", false, signal);
  openPalette(
    folders.map((folder) => ({ label: folder, run: () => pick(folder) })),
    title,
    {
      forTyped: (typed) => {
        const folder = typed.trim();
        return folder
          ? { label: `${verb} ${folder}`, run: () => pick(folder) }
          : undefined;
      },
      signal,
    },
  );
}
