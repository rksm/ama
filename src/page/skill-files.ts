// open-skill on the conversation page: the agent's skills and commands with
// their files, from GET /api/agents/<machine>/<pane>/skills (BRIEF.org,
// "Skill files"). Open runs config.yaml's file-opener on each picked file,
// as o does. A skill or a command without a file shows grayed.

import type { SkillFile } from "../server/skill-files.ts";
import { errorMessage } from "../shared/errors.ts";
import { agentUrl } from "./agent-panel.ts";
import { copyText, echo, openFileOnServer } from "./keyboard.ts";
import { openActions } from "./palette.ts";

/** Lists the agent's skills and commands, and opens the picked ones' files. */
export async function openSkillFiles(
  machine: string,
  pane: string,
  signal: AbortSignal,
): Promise<void> {
  echo("Finding the skills' files…", true);
  let skills: SkillFile[];
  try {
    const res = await fetch(agentUrl(machine, pane, "skills"), { signal });
    const reply = await res.json().catch(() => undefined);
    if (!res.ok) throw new Error(reply?.error ?? `HTTP ${res.status}`);
    skills = reply;
  } catch (err) {
    if (!signal.aborted)
      echo(`Finding the skills failed: ${errorMessage(err)}`);
    return;
  }
  if (signal.aborted) return;
  echo("");
  if (!skills.length) {
    echo("The agent's program names no skills");
    return;
  }
  // Those with a file first, then the app's own, then the rest, each in the
  // program's order.
  const section = (s: SkillFile) =>
    !s.path
      ? "Without a file"
      : s.name.startsWith("ama:")
        ? "The app's skills"
        : "Skills and commands";
  const order = ["Skills and commands", "The app's skills", "Without a file"];
  const entries = skills
    .map((s) => ({
      ...s,
      label: s.name,
      doc: s.description,
      detail: s.path ?? (s.builtin ? "built in, no file" : "no file found"),
      section: section(s),
      muted: !s.path,
    }))
    .sort((a, b) => order.indexOf(a.section) - order.indexOf(b.section));
  openActions(
    entries,
    "Open a skill's or command's file",
    [
      {
        label: "Open",
        run: (chosen) => {
          for (const e of chosen) {
            if (e.path) void openFileOnServer(e.machine, e.path);
            else echo(`${e.name} has no file: ${e.detail}`);
          }
        },
      },
      {
        label: "Copy",
        command: "copy-entry",
        run: (chosen) =>
          void copyText(chosen.map((e) => e.path ?? e.name).join("\n")),
      },
    ],
    { signal },
  );
}
