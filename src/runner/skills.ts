// The app's own skills. Every agent of a runner gets `spawn`, `show`, `close`,
// `quota`, `notes`, and `logs`, in any harness: `spawn` says how an agent starts
// another one, `show` how it shows a page or a picture in its conversation,
// `close` how it closes itself, `quota` how it checks model pool limits and
// paces work, `notes` how it reads and writes Robert's notes, and `logs` how
// it inspects runtime status and reads component logs. The logic writes them
// into the agent's folder at each start and attach, so that they describe the
// commands of the code that runs, and the path stays the same for the
// harness's life. Each adapter names the folder to its harness: Claude Code
// takes it as a plugin, Codex as an extra root of skills, and Pi as a skill
// on its command line. `live` says how a meta agent changes the running app.
// It stays out of the plugin, and only `ama skill live` prints it.
// `reboot-recovery` also stays out of the plugin, reached by `ama skill
// reboot-recovery` from Clippy and meta agents, and so does `keeper`, which
// the first prompt of a routine's keeper has it read with `ama skill keeper`
// (ROUTINES.org, "The keeper and the rehearsal"). `routine`, how a run of a
// routine tells Robert and ends with its verdict, stays out too: a run's
// first prompt holds its text (src/runner/routines/runs.ts), so that no
// other agent lists it. `clippy` holds Clippy's
// instructions, which the server writes into Clippy's folder
// (src/server/clippy.ts).
//
// A skill of the same name among the user's own does not go away: Claude
// Code and Codex list both, and Pi keeps the user's and drops this one. So
// `ama skill NAME` prints a skill's text, and the user's skill can pass on
// to it for an agent that runs here.

import { mkdir, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { startNotes } from "../notes/project.ts";
import { type AgentPolicy, policyPromptSection } from "../view/policy.ts";
import type { Env } from "./paths.ts";
import clippy from "./skills/clippy/SKILL.md" with { type: "text" };
import close from "./skills/close/SKILL.md" with { type: "text" };
import keeper from "./skills/keeper/SKILL.md" with { type: "text" };
import live from "./skills/live/SKILL.md" with { type: "text" };
import logs from "./skills/logs/SKILL.md" with { type: "text" };
import notes from "./skills/notes/SKILL.md" with { type: "text" };
import quota from "./skills/quota/SKILL.md" with { type: "text" };
import rebootRecovery from "./skills/reboot-recovery/SKILL.md" with {
  type: "text",
};
import routine from "./skills/routine/SKILL.md" with { type: "text" };
import show from "./skills/show/SKILL.md" with { type: "text" };
import spawn from "./skills/spawn/SKILL.md" with { type: "text" };

/** The app's skills by name, each as its SKILL.md. `ama skill NAME` prints one. */
export const SKILLS: Record<string, string> = {
  spawn,
  show,
  close,
  quota,
  notes,
  logs,
  routine,
  keeper,
  live,
  clippy,
  "reboot-recovery": rebootRecovery,
};

/**
 * What every agent's harness gets on top of its own system prompt, since an
 * agent needs it without a skill that it would have to pick: how it links
 * another agent of ama (src/page/agent-links.ts), how it checks model pool
 * quota (`ama quota`, `quota` skill), how it asks another agent a
 * read-only side question (`ama agent side`), how it reads and writes
 * Robert's notes (`ama notes`, `notes` skill), and how it reads
 * and links component logs (`ama logs`, `ama status`, `logs` skill), and when it
 * sends Robert or another agent a message. Claude Code appends it to its
 * system prompt, Codex takes it as developer instructions, Pi with
 * --append-system-prompt, and Antigravity as systemPrompt.append. A harness
 * reads it at its start, so a running agent gets a change with its next
 * Restart.
 */
const COMMON_INSTRUCTIONS = `You run as an agent of all-my-agents (ama), and Robert reads your conversation on its dashboard. When you name another agent of ama in your reply, such as a worker that you started or an agent from \`ama agents\` or \`ama closed\`, link it with its ID, as in [the reviewer](ama:quiet-otter-k7m2x). Include its machine when known or on another machine, as in [the reviewer](ama:storm:quiet-otter-k7m2x). Links are stable whether the agent is live, closed, or resumed (including closed workers), and stay valid until forgotten; a click opens its conversation. Run \`ama quota\` (see the \`quota\` skill) to check model account limits and forecasts when pacing work or before spawning multiple workers. Run \`ama agent side ID QUESTION\` (with \`--machine LABEL\` for another machine, and \`--history FILE\` for follow-ups) to ask another agent a read-only side question (\`/btw\`) about its conversation without touching its transcript, files, running turn, or last activity. Robert's notes are org headings in the org files of his notes folder: read and write them with \`ama notes\` (see the \`notes\` skill). Add headings, never files: write into your project's files by yourself, and elsewhere only when he asks. Tie each note to your conversation with \`--here\`, and prefer \`append\` to add to a note. A note link, as [Relay plan](ama:note:relay-plan-wen8j), names one of his notes: read it with \`ama notes show ama:note:relay-plan-wen8j\`. When you name one of his notes, link it the same way, with the note's ID after \`ama:note:\`. A log link, as [runner log](ama:log:runner:storm:quiet-otter-k7m2x) or with \`?source=unit\`, names a component's log on the dashboard: read any log link with \`ama logs ama:log:…\` (see the \`logs\` skill), and check runtime health with \`ama status\`. When you point Robert at a log, link it the same way with \`ama:log:…\`.

Send a message, to Robert or to another agent, when its reader gains from knowing it now: you need a decision, an answer, or Robert's hand; you found something that changes the plan or the expected result; you hit a significant risk, a regression, or a blocker; you finished a milestone or a deliverable; or the reader asked for an update. Keep routine progress out of messages. In long work, give Robert a short status after 30 minutes without a substantive update: what changed, what remains, and what he needs to decide. Each substantive update starts the 30 minutes again, and a wait for an external event needs no status. To another agent, send the results that it needs to go on, changes that affect its work, blockers, and the end of its task, and batch related findings. A worker sends no periodic status unless asked. When you coordinate workers, merge their findings into one update for Robert, without routine coordination, acknowledgements, intermediate measurements, or scheduling details. Write important findings, decisions, and open commitments into your working records, such as the task's plan file or commit messages, even when they need no message.`;

/** INSTRUCTIONS' sentences of ama wait, which a routine's run lacks: ama wait refuses a run (waits.ts). */
const WAIT_INSTRUCTION = `To wait for something, such as CI or a deploy, run \`ama wait\` instead of polling or sleeping, and end your turn: ama prompts you when its check passes or its deadline comes, also after a close. Each prompt costs you a turn, so make the check pass only when you have work to do, such as when CI failed or finished, not when it changed (see \`ama wait --help\`).`;

/** What every agent gets on top of its harness's system prompt, but a routine's run (instructionsOf). */
export const INSTRUCTIONS = `${COMMON_INSTRUCTIONS} ${WAIT_INSTRUCTION}`;

/** The instructions of an agent, or of a routine's run. */
export function instructionsOf(run: boolean): string {
  return run ? COMMON_INSTRUCTIONS : INSTRUCTIONS;
}

/** The agent's instructions with the list of the notes of the project in `cwd` as of the agent's start (D15), and its active communication policy. */
export async function startInstructions(
  cwd: string,
  run: boolean,
  env: Env,
  policy?: AgentPolicy | null,
): Promise<string> {
  const notes = await startNotes(cwd, env);
  const instructions = instructionsOf(run);
  const policyText = policyPromptSection(policy);
  return [instructions, notes, policyText].filter(Boolean).join("\n\n");
}

/** The plugin's name, which Claude Code and Codex put before a skill's: ama:spawn. */
const PLUGIN = "ama";

const FILES: Record<string, string> = {
  ".claude-plugin/plugin.json": `${JSON.stringify({
    name: PLUGIN,
    description: "The skills of all-my-agents, for the agents that it runs.",
  })}\n`,
  // Every agent gets spawn, show, close, quota, notes, and logs. Only a meta
  // agent needs live, and the repo's AGENTS.md has it read `ama skill live`.
  "skills/spawn/SKILL.md": spawn,
  "skills/show/SKILL.md": show,
  "skills/close/SKILL.md": close,
  "skills/quota/SKILL.md": quota,
  "skills/notes/SKILL.md": notes,
  "skills/logs/SKILL.md": logs,
};

/** The skills that every agent gets, by name. */
export const PLUGIN_SKILLS = Object.keys(FILES).flatMap(
  (file) => file.match(/^skills\/([^/]+)\/SKILL\.md$/)?.[1] ?? [],
);

/** The plugin with the app's skills in the agent's folder. */
export const pluginDir = (dir: string) => join(dir, "plugin");

/** The folder of the skills in it, one folder per skill. */
export const skillsDir = (dir: string) => join(pluginDir(dir), "skills");

/** Writes the plugin. A harness that runs may read a file meanwhile, so each one changes by a rename. */
export async function writeSkills(dir: string): Promise<void> {
  for (const [name, text] of Object.entries(FILES)) {
    const file = join(pluginDir(dir), name);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(`${file}.new`, text);
    await rename(`${file}.new`, file);
  }
}
