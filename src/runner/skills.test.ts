import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { USAGE } from "./commands.ts";
import { pluginDir, skillsDir, writeSkills } from "./skills.ts";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ama-skills-test-"));
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

test("the agent's folder gets the plugin with the skill spawn, also a second time", async () => {
  await writeSkills(dir);
  await writeSkills(dir);
  const plugin = JSON.parse(
    readFileSync(join(pluginDir(dir), ".claude-plugin", "plugin.json"), "utf8"),
  );
  expect(plugin.name).toBe("ama");
  expect(readdirSync(skillsDir(dir))).toEqual(["spawn"]);
  expect(readdirSync(join(skillsDir(dir), "spawn"))).toEqual(["SKILL.md"]);
  const skill = readFileSync(join(skillsDir(dir), "spawn", "SKILL.md"), "utf8");
  // The frontmatter that each harness lists the skill by.
  expect(skill).toMatch(/^---\nname: spawn\ndescription: .+\n/);
});

test("the skill names only commands and options that ama has", async () => {
  await writeSkills(dir);
  const skill = readFileSync(join(skillsDir(dir), "spawn", "SKILL.md"), "utf8");
  const commands = new Set(
    [...skill.matchAll(/ama agent ([a-z]+)/g)].map((m) => m[1] as string),
  );
  expect([...commands].sort()).toEqual([
    "answer",
    "close",
    "get",
    "prompt",
    "read",
    "resume",
    "start",
    "stop",
    "wait",
  ]);
  for (const command of commands) {
    expect(USAGE).toContain(`ama agent ${command} `);
  }
  for (const [option] of skill.matchAll(/(?<![-|])--[a-z][a-z-]*/g)) {
    // --help prints the usage itself.
    if (option !== "--help") expect(USAGE).toContain(option);
  }
});
