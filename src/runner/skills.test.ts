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

test("ama skill prints a skill's text, and names the skills for another name", async () => {
  const main = new URL("../main.ts", import.meta.url).pathname;
  const run = async (...args: string[]) => {
    const child = Bun.spawn([process.execPath, main, "skill", ...args], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    return { out, err, code };
  };
  await writeSkills(dir);
  const written = readFileSync(
    join(skillsDir(dir), "spawn", "SKILL.md"),
    "utf8",
  );
  expect(await run("spawn")).toEqual({ out: written, err: "", code: 0 });
  const other = await run("no-such-skill");
  expect(other.code).toBe(2);
  expect(other.out).toBe("");
  expect(other.err).toContain("spawn");
});
