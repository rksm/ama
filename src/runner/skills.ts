// The app's own skills. Every agent of a runner gets `spawn` and `show`, in
// any harness: `spawn` says how an agent starts another one, and `show` how
// it shows a page or a picture in its conversation. The logic writes them
// into the agent's folder at each start and attach, so that they describe the
// commands of the code that runs, and the path stays the same for the
// harness's life. Each adapter names the folder to its harness: Claude Code
// takes it as a plugin, Codex as an extra root of skills, and Pi as a skill
// on its command line. `live` says how a meta agent changes the running app.
// It stays out of the plugin, and only `ama skill live` prints it. `clippy`
// holds Clippy's instructions, which the server writes into Clippy's folder
// (src/server/clippy.ts).
//
// A skill of the same name among the user's own does not go away: Claude
// Code and Codex list both, and Pi keeps the user's and drops this one. So
// `ama skill NAME` prints a skill's text, and the user's skill can pass on
// to it for an agent that runs here.

import { mkdir, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import clippy from "./skills/clippy/SKILL.md" with { type: "text" };
import live from "./skills/live/SKILL.md" with { type: "text" };
import show from "./skills/show/SKILL.md" with { type: "text" };
import spawn from "./skills/spawn/SKILL.md" with { type: "text" };

/** The app's skills by name, each as its SKILL.md. `ama skill NAME` prints one. */
export const SKILLS: Record<string, string> = { spawn, show, live, clippy };

/** The plugin's name, which Claude Code and Codex put before a skill's: ama:spawn. */
const PLUGIN = "ama";

const FILES: Record<string, string> = {
  ".claude-plugin/plugin.json": `${JSON.stringify({
    name: PLUGIN,
    description: "The skills of all-my-agents, for the agents that it runs.",
  })}\n`,
  // Every agent gets spawn and show. Only a meta agent needs live, and the
  // repo's AGENTS.md has it read `ama skill live`.
  "skills/spawn/SKILL.md": spawn,
  "skills/show/SKILL.md": show,
};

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
