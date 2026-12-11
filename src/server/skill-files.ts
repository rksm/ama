// GET /api/agents/<machine>/<pane>/skills: the agent's skills and commands
// with the files that hold them, for the conversation page's open-skill
// (BRIEF.org, "Skill files"). Codex and Pi name each file. Claude Code and
// Antigravity name only the skill, so a script on the agent's machine looks
// for it where the program reads its skills and commands. Each file goes
// through realpath, so a skill that a symlink brings, as Robert's from
// ~/projects/ai/skillshare, opens at its source. The app's own skills open
// in config.yaml's meta-repo, since each start of an agent writes its copy
// anew.

import { realpath } from "node:fs/promises";
import { posix } from "node:path";
import {
  type ConversationRef,
  configFolder,
  runScript,
  shellQuote,
} from "../conversation/read.ts";
import { geminiDirFlag } from "../runner/antigravity.ts";
import { PLUGIN_SKILLS, SKILLS } from "../runner/skills.ts";
import { errorMessage } from "../shared/errors.ts";
import { findAgent } from "./actions.ts";
import { errorResponse } from "./checks.ts";
import type { MachineClient, Target } from "./machine.ts";
import {
  type AgentCommand,
  agentCommands,
  type ProgramAsker,
  type ProgramRun,
  programOf,
  programRun,
} from "./programs.ts";
import type { RecordView } from "./records.ts";
import type { Store } from "./state.ts";

/** A skill or a command of an agent, with its file. */
export interface SkillFile {
  /** As the agent's prompt or the app names it, such as "/handoff", "$handoff", or "ama:spawn". */
  name: string;
  description: string;
  /** The machine whose file it is. */
  machine: string;
  /** The file, or null when none was found. */
  path: string | null;
  /** The program's own, which has no file. */
  builtin?: true;
}

/** Handles GET skills. The caller has checked the request's Host. */
export async function answerSkills(
  req: Request,
  server: { timeout(req: Request, seconds: number): void },
  path: { machine: string; pane: string },
  store: Store,
  targets: Target[],
  ask: ProgramAsker,
  machines?: Map<string, MachineClient>,
): Promise<Response> {
  if (req.method !== "GET") return errorResponse(405, "use GET");
  if (!store.getConfig().openFiles)
    return errorResponse(409, "config.yaml turns open-files off");
  const found = findAgent(path, store, targets);
  if (!found) return errorResponse(404, "no such agent");
  const program = programOf(found.agent.record);
  // A first answer over SSH can outlast Bun's 10 s limit for a request without traffic.
  server.timeout(req, 0);
  try {
    const commands = program
      ? (await agentCommands(program, found, store, ask, machines)).filter(
          (c) => !c.terminal,
        )
      : [];
    const run = programRun(found.agent.record, store.getConfig().profiles);
    const paths = await findSkillFiles(
      commands,
      found.agent.record,
      run,
      found.target,
      req.signal,
    );
    const own = await appSkills(
      store.getConfig().metaRepo,
      targets.find((t) => t.ssh === null),
    );
    return Response.json([
      ...commands.map(
        (c, i): SkillFile => ({
          name: c.name,
          description: c.description,
          machine: found.target.id,
          path: paths[i] ?? null,
          ...(c.builtin && { builtin: true }),
        }),
      ),
      ...own,
    ]);
  } catch (err) {
    return errorResponse(502, errorMessage(err));
  }
}

/**
 * The real path of each command's file on the agent's machine, or null.
 * One script checks the places where each could be, in order.
 */
async function findSkillFiles(
  commands: AgentCommand[],
  record: RecordView,
  run: ProgramRun,
  target: Target,
  signal: AbortSignal,
): Promise<(string | null)[]> {
  const harness = record.harness;
  const { configDir } = (record.conversation ?? {}) as Partial<ConversationRef>;
  const plugins =
    harness === "claude" &&
    commands.some((c) => !c.path && !c.builtin && c.name.includes(":"))
      ? await claudePlugins(
          run.env.CLAUDE_CONFIG_DIR,
          record.cwd,
          target,
          signal,
        )
      : new Map<string, string[]>();
  const places = commands.map((c): string[] => {
    if (c.path) return [shellQuote(c.path)];
    if (c.builtin) return [];
    const name = c.name.slice(1);
    if (harness === "claude")
      return claudePlaces(
        name,
        c.aliases ?? [],
        record.cwd,
        configFolder({ agent: "claude", configDir: run.env.CLAUDE_CONFIG_DIR }),
        plugins,
      );
    if (harness === "antigravity")
      return antigravityPlaces(
        name,
        // As the adapter finds it: the profile's flag, else its HOME's.
        geminiDirFlag(run.args) ??
          (run.env.HOME?.startsWith("/")
            ? posix.join(run.env.HOME, ".gemini")
            : null),
        configDir,
      );
    return [];
  });
  if (!places.some((p) => p.length)) return places.map(() => null);
  // Each found file comes as "<index>\t<path>", so a line that a login
  // shell prints shifts nothing.
  const script = [
    `first() { i=$1; shift; for f in "$@"; do if [ -f "$f" ]; then printf '%s\\t' "$i"; realpath -- "$f" 2>/dev/null || printf '%s\\n' "$f"; return; fi; done; }`,
    ...places.flatMap((words, i) =>
      words.length ? [["first", i, ...words].join(" ")] : [],
    ),
  ].join("\n");
  const out = await runScript(
    script,
    target.ssh,
    signal,
    "finding skill files",
  );
  const found = new Map(
    (out ?? "").split("\n").flatMap((line) => {
      const match = line.match(/^(\d+)\t(\/.*)$/);
      return match ? [[Number(match[1]), match[2] as string] as const] : [];
    }),
  );
  return places.map((_, i) => found.get(i) ?? null);
}

/**
 * Where Claude Code reads a skill or a command `name`, as shell words. A
 * skill is `skills/<folder>/SKILL.md`, whose folder is the name or one of
 * its aliases, and a command `commands/<name>.md`, whose subfolders the name
 * joins with ":". A plugin's skill or command is `<plugin>:<name>`, in the
 * folders that installed the plugin, which come first. Then the `.claude`
 * folders of the working directory and the folders above it, then the
 * config folder. There a name with ":" is only a command: a skill of the
 * user's of the same short name must not stand in for a plugin's.
 */
function claudePlaces(
  name: string,
  aliases: string[],
  cwd: string | null | undefined,
  configFolder: string,
  plugins: Map<string, string[]>,
): string[] {
  const short = aliases.filter((a) => !a.includes(":"));
  const places: string[] = [];
  const at = name.indexOf(":");
  if (at > 0) {
    const rest = name.slice(at + 1).replaceAll(":", "/");
    for (const dir of plugins.get(name.slice(0, at)) ?? [])
      places.push(
        ...[rest, ...short].map((f) =>
          shellQuote(`${dir}/skills/${f}/SKILL.md`),
        ),
        shellQuote(`${dir}/commands/${rest}.md`),
      );
  }
  const roots: string[] = [];
  for (
    let dir = cwd?.startsWith("/") ? cwd : null;
    dir && dir !== "/";
    dir = posix.dirname(dir)
  )
    roots.push(`${shellQuote(dir)}/.claude`);
  roots.push(configFolder);
  const folders = at > 0 ? [] : [name, ...short];
  const command = `${name.replaceAll(":", "/")}.md`;
  for (const root of roots)
    places.push(
      ...folders.map((f) => `${root}/${shellQuote(`skills/${f}/SKILL.md`)}`),
      `${root}/${shellQuote(`commands/${command}`)}`,
    );
  return places;
}

/** The folders of Claude Code's plugins for an agent in `cwd` by plugin name, from installed_plugins.json. */
async function claudePlugins(
  configDir: string | undefined,
  cwd: string | null | undefined,
  target: Target,
  signal: AbortSignal,
): Promise<Map<string, string[]>> {
  const folder = configFolder({ agent: "claude", configDir });
  // The file starts after the marker, after what a login shell may print.
  const marker = "installed_plugins.json\n";
  const text = await runScript(
    `printf '%s' ${shellQuote(marker)}; cat ${folder}/plugins/installed_plugins.json 2>/dev/null || exit 1`,
    target.ssh,
    signal,
    "reading Claude Code's plugins",
  );
  const at = text?.indexOf(marker) ?? -1;
  return pluginFolders(
    at < 0 ? null : (text?.slice(at + marker.length) ?? null),
    cwd,
  );
}

/**
 * The plugin folders of installed_plugins.json's text for an agent in
 * `cwd`, by plugin name ("name@marketplace" names one): first those that a
 * project installed for `cwd` or a folder above it, the deepest first, then
 * the user's. An install for another project is left out.
 */
export function pluginFolders(
  text: string | null,
  cwd: string | null | undefined,
): Map<string, string[]> {
  // Each folder with the length of its project's path, -1 for the user's.
  const found = new Map<string, { dir: string; depth: number }[]>();
  let plugins: unknown;
  try {
    plugins = text && JSON.parse(text).plugins;
  } catch {
    return new Map();
  }
  if (!plugins || typeof plugins !== "object") return new Map();
  for (const [key, installs] of Object.entries(plugins)) {
    const name = key.split("@")[0] ?? key;
    if (!Array.isArray(installs)) continue;
    for (const install of installs) {
      const dir = install?.installPath;
      if (typeof dir !== "string" || !dir.startsWith("/")) continue;
      const project =
        typeof install.projectPath === "string"
          ? install.projectPath.replace(/\/+$/, "")
          : null;
      if (
        project !== null &&
        cwd !== project &&
        !cwd?.startsWith(`${project}/`)
      )
        continue;
      const depth = project?.length ?? -1;
      found.set(name, [...(found.get(name) ?? []), { dir, depth }]);
    }
  }
  // The sort keeps the file's order among installs of one depth.
  return new Map(
    [...found].map(([name, list]) => [
      name,
      list.sort((a, b) => b.depth - a.depth).map((e) => e.dir),
    ]),
  );
}

/**
 * Where Antigravity reads a skill, as shell words: the Gemini folder's
 * `skills/`, then the built-in skills that agy writes into the agent's data
 * folder, or into its default one, which a conversation from before the
 * agent's own data folder names as the Gemini folder itself.
 *
 * lessismore: a project's own skills are left out, and so is a skill whose
 * folder agy names otherwise, such as its antigravity-guide in
 * antigravity_guide/. Revisit when Robert keeps skills in a project for
 * agy, or after a check against a live run.
 */
export function antigravityPlaces(
  name: string,
  geminiDir: string | null,
  dataDir: string | undefined,
): string[] {
  const gemini = geminiDir?.startsWith("/")
    ? shellQuote(geminiDir)
    : "~/.gemini";
  const builtIn = shellQuote(`builtin/skills/${name}/SKILL.md`);
  return [
    `${gemini}/${shellQuote(`skills/${name}/SKILL.md`)}`,
    ...(dataDir?.startsWith("/") ? [`${shellQuote(dataDir)}/${builtIn}`] : []),
    `${gemini}/antigravity-cli/${builtIn}`,
  ];
}

/**
 * The app's own skills, which every agent gets, in the app's repo on the
 * server's machine. None without a meta-repo.
 */
async function appSkills(
  repo: string | null,
  here: Target | undefined,
): Promise<SkillFile[]> {
  if (!repo || !here) return [];
  return Promise.all(
    PLUGIN_SKILLS.map(async (name) => {
      const path = posix.join(repo, "src/runner/skills", name, "SKILL.md");
      const description =
        SKILLS[name]?.match(/^description:\s*(.*)$/m)?.[1]?.trim() ?? "";
      return {
        name: `ama:${name}`,
        description,
        machine: here.id,
        path: await realpath(path).catch(() => null),
      };
    }),
  );
}
