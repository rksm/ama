import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { USAGE as CLI_USAGE } from "../cli.ts";
import { USAGE as LIVE_USAGE } from "../live/commands.ts";
import { NOTES_USAGE } from "../notes/command.ts";
import { USAGE } from "./commands.ts";
import { QUOTA_USAGE } from "./quota.ts";
import { USAGE as ROUTINE_USAGE } from "./routines/commands.ts";
import {
  INSTRUCTIONS,
  instructionsOf,
  pluginDir,
  SKILLS,
  skillsDir,
  writeSkills,
} from "./skills.ts";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ama-skills-test-"));
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

test("the agent's folder gets the plugin with the skills spawn, show, close, quota, notes, and logs, also a second time", async () => {
  await writeSkills(dir);
  await writeSkills(dir);
  const plugin = JSON.parse(
    readFileSync(join(pluginDir(dir), ".claude-plugin", "plugin.json"), "utf8"),
  );
  expect(plugin.name).toBe("ama");
  const names = ["close", "logs", "notes", "quota", "show", "spawn"];
  expect(readdirSync(skillsDir(dir)).sort()).toEqual(names);
  for (const name of names) {
    expect(readdirSync(join(skillsDir(dir), name))).toEqual(["SKILL.md"]);
    const skill = readFileSync(join(skillsDir(dir), name, "SKILL.md"), "utf8");
    // The frontmatter that each harness lists the skill by.
    expect(skill).toMatch(new RegExp(`^---\nname: ${name}\ndescription: .+\n`));
  }
});

test("the skill names only commands and options that ama has", async () => {
  await writeSkills(dir);
  const skill = readFileSync(join(skillsDir(dir), "spawn", "SKILL.md"), "utf8");
  const commands = new Set(
    [...skill.matchAll(/ama agent ([a-z][a-z-]*)/g)].map((m) => m[1] as string),
  );
  expect([...commands].sort()).toEqual([
    "answer",
    "close",
    "get",
    "prompt",
    "read",
    "resume",
    "side",
    "start",
    "steer-queue",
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

test("the skill live names only commands that ama live has", () => {
  const commands = new Set(
    [...(SKILLS.live ?? "").matchAll(/ama live ([a-z]+)/g)].map((m) => m[1]),
  );
  expect([...commands].sort()).toEqual([
    "apply",
    "eval",
    "log",
    "merge",
    "status",
    "take",
    "undo",
  ]);
  for (const command of commands) {
    expect(LIVE_USAGE).toMatch(new RegExp(`^  ama live ${command}\\b`, "m"));
  }
});

test("the skill quota names only options that ama quota has", () => {
  const skill = SKILLS.quota ?? "";
  expect(skill).toContain("ama quota");
  for (const [option] of skill.matchAll(/(?<![-|])--[a-z][a-z-]*/g)) {
    if (option === "--effort") continue; // refers to ama agent start --effort
    expect(QUOTA_USAGE).toContain(option);
  }
});

test("the skill notes names only commands and options that ama notes has", () => {
  const skill = SKILLS.notes ?? "";
  const commands = new Set(
    [...skill.matchAll(/ama notes ([a-z]+)/g)].map((m) => m[1] as string),
  );
  expect([...commands].sort()).toEqual([
    "add",
    "append",
    "delete",
    "done",
    "list",
    "reopen",
    "show",
    "tag",
  ]);
  for (const command of commands)
    expect(NOTES_USAGE).toMatch(
      new RegExp(`ama notes ([a-z]+\\|)*${command}\\b`),
    );
  for (const [option] of skill.matchAll(/(?<![-|])--[a-z][a-z-]*/g))
    expect(NOTES_USAGE).toContain(option);
  expect(INSTRUCTIONS).toContain("ama notes");
});

test("the skill logs names only options that ama status and ama logs have, and INSTRUCTIONS documents ama:log:", () => {
  const skill = SKILLS.logs ?? "";
  expect(skill).toMatch(/^---\nname: logs\ndescription: .+\n/);
  expect(skill).toContain("ama status");
  expect(skill).toContain("ama logs");
  expect(skill).toContain("ama:log:");
  for (const [option] of skill.matchAll(/(?<![-|])--[a-z][a-z-]*/g)) {
    expect(CLI_USAGE).toContain(option);
  }
  expect(INSTRUCTIONS).toContain("ama:log:");
  expect(INSTRUCTIONS).toContain("ama logs");
  expect(INSTRUCTIONS).toContain("ama status");
});

test("the skill reboot-recovery is served by ama skill, stays out of the plugin, and names only real ama agent commands", async () => {
  const skill = SKILLS["reboot-recovery"] ?? "";
  expect(skill).toMatch(/^---\nname: reboot-recovery\ndescription: .+\n/);
  const commands = new Set(
    [...skill.matchAll(/ama agent ([a-z][a-z-]*)/g)].map((m) => m[1] as string),
  );
  expect([...commands].sort()).toEqual([
    "closed",
    "get",
    "interrupted",
    "list",
    "log",
    "prompt",
    "read",
  ]);
  for (const command of commands) {
    expect(USAGE).toMatch(new RegExp(`^  ama agent ${command}\\b`, "m"));
  }
  await writeSkills(dir);
  expect(readdirSync(skillsDir(dir))).not.toContain("reboot-recovery");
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
  const writtenLogs = readFileSync(
    join(skillsDir(dir), "logs", "SKILL.md"),
    "utf8",
  );
  expect(await run("logs")).toEqual({ out: writtenLogs, err: "", code: 0 });
  // Only ama skill prints live: the plugin holds the agent skills alone.
  expect(await run("live")).toEqual({
    out: SKILLS.live ?? "",
    err: "",
    code: 0,
  });
  const other = await run("no-such-skill");
  expect(other.code).toBe(2);
  expect(other.out).toBe("");
  expect(other.err).toContain("spawn");
});

test("the skill routine names only verdicts and commands that ama routine has", () => {
  const skill = SKILLS.routine ?? "";
  const commands = new Set(
    [...skill.matchAll(/ama routine ([a-z]+)/g)].map((m) => m[1] as string),
  );
  expect([...commands].sort()).toEqual(["change", "done", "once", "tell"]);
  for (const command of commands)
    expect(ROUTINE_USAGE).toContain(`ama routine ${command} `);
  for (const [, verdict] of skill.matchAll(/ama routine done ([a-z-]+)/g)) {
    expect(ROUTINE_USAGE).toContain(verdict as string);
  }
});

test("the skill keeper names only commands and options that ama routine has", () => {
  const skill = SKILLS.keeper ?? "";
  const uses = [...skill.matchAll(/ama routine ([a-z]+)([^`\n]*)/g)];
  expect(uses.length).toBeGreaterThan(0);
  for (const [, command, rest] of uses) {
    expect(ROUTINE_USAGE).toMatch(
      new RegExp(`^  ama routine ${command}\\b`, "m"),
    );
    for (const [option] of (rest ?? "").matchAll(/--[a-z][a-z-]*/g)) {
      if (option !== "--help") expect(ROUTINE_USAGE).toContain(option);
    }
  }
});

test("a routine's run gets the instructions without ama wait, which refuses a run", () => {
  expect(instructionsOf(false)).toBe(INSTRUCTIONS);
  expect(INSTRUCTIONS).toContain("ama wait");
  expect(instructionsOf(true)).not.toContain("ama wait");
  expect(instructionsOf(true)).toContain("ama notes");
});
