// The conversations that a Claude or a Codex agent can resume, as its own
// /resume lists them (src/server/sessions.ts). Sending /resume alone from
// the agent panel opens them in the palette, and so does R on the overview
// and on the conversation page. A pick resumes the conversation in the
// agent. The conversation page then shows it, once the runner switched to
// it, as it shows any new conversation.

import type { SessionsAnswer } from "../server/sessions.ts";
import { age } from "../view/view.ts";
import { agentUrl, postJson } from "./agent-panel.ts";
import { echo } from "./keyboard.ts";
import { openPalette } from "./palette.ts";

type Listed = SessionsAnswer["sessions"][number];

/**
 * Opens the list of the agent's conversations, unless its program resumes
 * none. Returns whether it opened, so the agent panel sends /resume to
 * another program as typed.
 */
export function openResume(
  machine: string,
  pane: string,
  program: string | undefined,
): boolean {
  if (program !== "claude" && program !== "codex" && program !== "fake")
    return false;
  void pickSession(machine, pane);
  return true;
}

/** The pages' command: opens the list, or says why not. */
export function resumeCommand(
  machine: string,
  pane: string,
  program: string | undefined,
): void {
  if (!openResume(machine, pane, program))
    echo("Only Claude and Codex agents resume conversations");
}

async function pickSession(machine: string, pane: string): Promise<void> {
  echo("Listing the conversations to resume…");
  let answer: SessionsAnswer;
  try {
    const res = await fetch(agentUrl(machine, pane, "sessions"));
    const reply = await res.json().catch(() => undefined);
    if (!res.ok) throw new Error(reply?.error ?? `HTTP ${res.status}`);
    answer = reply;
  } catch (err) {
    echo("");
    return notice(`Listing the conversations failed: ${message(err)}`);
  }
  echo("");
  const { program, sessions } = answer;
  if (!sessions.length)
    return echo(`${program} has no other conversation in this folder`);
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
    run: () => void resume(machine, pane, s),
  }));
  openPalette(entries, `Resume a ${program} conversation`);
}

async function resume(machine: string, pane: string, session: Listed) {
  const name = firstLine(session.title ?? session.prompt ?? session.id);
  echo(`Resuming "${name}"…`);
  try {
    await postJson(agentUrl(machine, pane, "resume"), { session: session.id });
    echo(`Resumed "${name}"`);
  } catch (err) {
    echo("");
    notice(`Resuming failed: ${message(err)}`);
  }
}

const firstLine = (text: string) => text.trim().split("\n")[0] ?? "";

const message = (err: unknown) =>
  err instanceof Error ? err.message : String(err);

/** Both pages have a notice for errors. */
function notice(text: string): void {
  const node = document.getElementById("notice");
  if (node) node.textContent = text;
}
