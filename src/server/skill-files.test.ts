import { afterEach, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DEFAULT_CONFIG } from "./config.ts";
import { record } from "./fixtures/record.ts";
import type { Target } from "./machine.ts";
import type { AgentCommand, ProgramAsker } from "./programs.ts";
import { agentOf, type RecordView } from "./records.ts";
import {
  answerSkills,
  antigravityPlaces,
  pluginFolders,
  type SkillFile,
} from "./skill-files.ts";
import { Store } from "./state.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true });
});

function file(path: string): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "---\nname: x\n---\n");
  return path;
}

const local: Target = { id: "local", label: "storm", ssh: null };

/** Asks the skills route of a `harness` agent in `cwd`, whose program lists `commands`. */
async function skillsOf(
  harness: string,
  commands: AgentCommand[],
  {
    cwd,
    configDir,
    metaRepo,
    openFiles = true,
  }: {
    cwd: string;
    configDir?: string;
    metaRepo?: string;
    openFiles?: boolean;
  },
): Promise<SkillFile[]> {
  const store = new Store([local]);
  store.setConfig(
    { ...DEFAULT_CONFIG, metaRepo: metaRepo ?? null, openFiles },
    null,
  );
  store.applySnapshot("local", {
    workspaces: [{ id: "w1", label: "alpha", number: 1, folder: cwd }],
    agents: [
      {
        id: "w1:p1",
        workspaceId: "w1",
        harness,
        status: "idle",
        seq: 1,
        cwd,
        unread: false,
        runner: agentOf(record({})).runner,
        ...(configDir && {
          // The record's conversation names the harness's config folder too.
          conversation: {
            source: "runner",
            agent: harness,
            kind: "id",
            value: "s1",
            configDir,
          } as RecordView["conversation"],
        }),
      },
    ],
  });
  const ask: ProgramAsker = async () => ({ models: [], commands });
  const res = await answerSkills(
    new Request("http://127.0.0.1/"),
    { timeout() {} },
    { machine: "storm", pane: "w1:p1" },
    store,
    [local],
    ask,
  );
  if (!res.ok) throw new Error(`${res.status} ${(await res.json()).error}`);
  return res.json();
}

test("GET skills finds each Claude Code skill's and command's real file, and the app's own in its repo", async () => {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), "ama-skills-")));
  dirs.push(tmp);
  const config = join(tmp, "claude");
  // A user skill that a symlink brings from elsewhere, in a folder that its SKILL.md names otherwise.
  const source = file(join(tmp, "skillshare/outline/SKILL.md"));
  mkdirSync(join(config, "skills"), { recursive: true });
  symlinkSync(dirname(source), join(config, "skills/code__outline"));
  // A project's command in a subfolder, above the working directory.
  const project = join(tmp, "project");
  const command = file(join(project, ".claude/commands/hyper/fix.md"));
  // A plugin's skill, whose short name a user skill has too, and its
  // command in a subfolder.
  const plugin = join(tmp, "cache/plug/1.0");
  const pluginSkill = file(join(plugin, "skills/design/SKILL.md"));
  file(join(config, "skills/design/SKILL.md"));
  const pluginCommand = file(join(plugin, "commands/sub/run.md"));
  const pluginDeep = file(join(plugin, "skills/deep/SKILL.md"));
  writeFileSync(
    file(join(config, "plugins/installed_plugins.json")),
    JSON.stringify({ plugins: { "plug@market": [{ installPath: plugin }] } }),
  );
  // The app's repo has only spawn.
  const repo = join(tmp, "repo");
  const spawn = file(join(repo, "src/runner/skills/spawn/SKILL.md"));

  const skills = await skillsOf(
    "claude",
    [
      { name: "/outline", description: "Outline", aliases: ["code__outline"] },
      { name: "/hyper:fix", description: "Fix" },
      { name: "/plug:design", description: "Design", aliases: ["design"] },
      { name: "/plug:sub:run", description: "Run" },
      { name: "/plug:outline", description: "Outline", aliases: ["deep"] },
      { name: "/other:design", description: "No plugin", aliases: ["design"] },
      { name: "/compact", description: "Compact", builtin: true },
      { name: "/gone", description: "Gone" },
      { name: "/rewind", description: "Rewind", terminal: true },
    ],
    { cwd: join(project, "sub"), configDir: config, metaRepo: repo },
  );
  const byName = new Map(skills.map((s) => [s.name, s]));
  expect(byName.get("/outline")?.path).toBe(source);
  expect(byName.get("/hyper:fix")?.path).toBe(command);
  expect(byName.get("/plug:design")?.path).toBe(pluginSkill);
  expect(byName.get("/plug:sub:run")?.path).toBe(pluginCommand);
  expect(byName.get("/plug:outline")?.path).toBe(pluginDeep);
  // An unknown plugin's skill is no user skill of the same short name.
  expect(byName.get("/other:design")?.path).toBeNull();
  expect(byName.get("/compact")).toEqual({
    name: "/compact",
    description: "Compact",
    machine: "local",
    path: null,
    builtin: true,
  });
  expect(byName.get("/gone")?.path).toBeNull();
  // The terminal UI's commands are no skills of a runner's agent.
  expect(byName.has("/rewind")).toBe(false);
  expect(byName.get("ama:spawn")?.path).toBe(spawn);
  expect(byName.get("ama:spawn")?.description).toStartWith("Start another");
  expect(byName.get("ama:show")?.path).toBeNull();
});

test("GET skills takes the file that Codex or Pi names, through realpath", async () => {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), "ama-skills-")));
  dirs.push(tmp);
  const source = file(join(tmp, "skillshare/handoff/SKILL.md"));
  mkdirSync(join(tmp, "agents/skills"), { recursive: true });
  symlinkSync(dirname(source), join(tmp, "agents/skills/handoff"));
  const skills = await skillsOf(
    "pi",
    [
      {
        name: "/skill:handoff",
        description: "Hand off",
        path: join(tmp, "agents/skills/handoff/SKILL.md"),
      },
    ],
    { cwd: tmp },
  );
  // Without a meta-repo, the app's own skills stay out.
  expect(skills).toEqual([
    {
      name: "/skill:handoff",
      description: "Hand off",
      machine: "local",
      path: source,
    },
  ]);
});

test("GET skills checks no file while config.yaml turns open-files off", async () => {
  await expect(
    skillsOf("pi", [], { cwd: tmpdir(), openFiles: false }),
  ).rejects.toThrow("409 config.yaml turns open-files off");
});

test("A plugin that a project installed counts only in that project, before the user's", () => {
  const text = JSON.stringify({
    plugins: {
      "plug@a": [
        { installPath: "/cache/other", projectPath: "/work/other" },
        { installPath: "/cache/user", projectPath: null },
        { installPath: "/cache/mine", projectPath: "/work/mine" },
      ],
    },
  });
  expect(pluginFolders(text, "/work/mine/sub").get("plug")).toEqual([
    "/cache/mine",
    "/cache/user",
  ]);
  expect(pluginFolders(text, "/work/minefield").get("plug")).toEqual([
    "/cache/user",
  ]);
  // A deeper project's install comes before its parent's, also when the file lists the parent last.
  const nested = JSON.stringify({
    plugins: {
      "plug@a": [
        { installPath: "/cache/sub", projectPath: "/work/repo/sub" },
        { installPath: "/cache/repo", projectPath: "/work/repo/" },
      ],
    },
  });
  expect(pluginFolders(nested, "/work/repo/sub/x").get("plug")).toEqual([
    "/cache/sub",
    "/cache/repo",
  ]);
  expect(pluginFolders("not json", "/work").size).toBe(0);
});

test("Antigravity's built-in skills come from the agent's data folder, else agy's default one", () => {
  expect(antigravityPlaces("guide", "/g", "/g/ama/a1")).toEqual([
    "'/g'/'skills/guide/SKILL.md'",
    "'/g/ama/a1'/'builtin/skills/guide/SKILL.md'",
    "'/g'/antigravity-cli/'builtin/skills/guide/SKILL.md'",
  ]);
  expect(antigravityPlaces("guide", null, undefined)).toEqual([
    "~/.gemini/'skills/guide/SKILL.md'",
    "~/.gemini/antigravity-cli/'builtin/skills/guide/SKILL.md'",
  ]);
});
