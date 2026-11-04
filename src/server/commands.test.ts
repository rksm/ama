import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HerdrAgent, Target } from "../herdr/client.ts";
import {
  type AgentCommand,
  answerCommands,
  type CommandLister,
  PROBES,
  talk,
  withBuiltIn,
} from "./commands.ts";
import { Store } from "./state.ts";

// The fixtures are the programs' real answers, cut down to a few commands
// and the fields the probes read, plus a few entries that are no commands.
const fixture = (name: string) =>
  JSON.parse(
    readFileSync(join(import.meta.dir, "fixtures", "commands", name), "utf8"),
  );
const names = (commands: AgentCommand[] | undefined) =>
  commands?.map((c) => c.name);

test("Claude's answer to initialize holds its commands and skills, after a slash", () => {
  const commands = PROBES.claude.answer(fixture("claude.jsonl"));
  expect(names(commands)).toEqual([
    "/handoff",
    "/hyper:pr-fix-yolo",
    "/lessismore:lessismore",
    "/compact",
  ]);
  expect(commands?.[0]?.description).toStartWith("Compact the current");
  // Other lines are no answer.
  expect(PROBES.claude.answer({ type: "system" })).toBeUndefined();
});

test("Codex's skills are its enabled ones, after a dollar sign", () => {
  expect(names(PROBES.codex.answer(fixture("codex.jsonl")))).toEqual([
    "$handoff",
  ]);
  // The answer to initialize is none.
  expect(PROBES.codex.answer({ id: 1, result: {} })).toBeUndefined();
  expect(() =>
    PROBES.codex.answer({ id: 2, error: { message: "no such method" } }),
  ).toThrow("codex: no such method");
});

test("Pi's commands are its extension commands, prompt templates, and skills", () => {
  expect(names(PROBES.pi.answer(fixture("pi.jsonl")))).toEqual([
    "/ponytail",
    "/mcp",
    "/skill:handoff",
  ]);
  expect(() =>
    PROBES.pi.answer({ type: "response", id: "commands", error: "busy" }),
  ).toThrow("pi: busy");
});

test("The built-in commands follow the program's list, without the ones it names", () => {
  const listed = [{ name: "/mcp", description: "from an extension" }];
  const builtIn = [
    { name: "/model", description: "Select a model" },
    { name: "/mcp", description: "Manage MCP servers" },
  ];
  expect(withBuiltIn(listed, builtIn)).toEqual([
    { name: "/mcp", description: "from an extension" },
    { name: "/model", description: "Select a model" },
  ]);
});

test("talk runs the program in the folder, keeps its input open, and stops it after the answer", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "commands-")));
  const started = Date.now();
  // Answers only after it read the request, then would wait 30 s.
  const commands = await talk("stand-in", null, dir, {
    command: `sh -c 'read -r line; printf "{\\"name\\":\\"%s\\"}\\n" "$PWD"; sleep 30'`,
    ask: [{ type: "list" }],
    answer: (line) =>
      typeof line.name === "string"
        ? [{ name: line.name, description: "" }]
        : undefined,
  });
  expect(names(commands)).toEqual([dir]);
  expect(Date.now() - started).toBeLessThan(10_000);
});

// The route

const local: Target = { id: "local", label: "storm", ssh: null };

function setup(agents: Partial<HerdrAgent>[]) {
  const store = new Store(7, [local]);
  store.applySnapshot("local", {
    workspaces: [{ workspace_id: "w1", label: "alpha", number: 1 }],
    tabs: [{ tab_id: "w1:t1", label: "1" }],
    agents: agents.map((patch, i) => ({
      pane_id: `w1:p${i + 1}`,
      workspace_id: "w1",
      tab_id: "w1:t1",
      agent: "claude",
      agent_status: "idle",
      state_change_seq: 1,
      cwd: "/home/sample/project",
      ...patch,
    })),
  });
  const listed: string[] = [];
  const list: CommandLister = async (program, target, cwd) => {
    listed.push(`${target.id} ${program} ${cwd}`);
    return [{ name: "/compact", description: "Compact" }];
  };
  const get = (pane: string) =>
    answerCommands(
      new Request("http://127.0.0.1/"),
      { timeout() {} },
      { machine: "storm", pane },
      store,
      [local],
      list,
    );
  return { get, listed };
}

test("GET commands lists the commands of the agent's program in its folder", async () => {
  const { get, listed } = setup([{}]);
  const res = await get("w1:p1");
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual([
    { name: "/compact", description: "Compact" },
  ]);
  expect(listed).toEqual(["local claude /home/sample/project"]);
});

test("An agent of another program has no commands", async () => {
  const { get, listed } = setup([{ agent: "omp" }]);
  expect(await (await get("w1:p1")).json()).toEqual([]);
  expect((await get("w1:p9")).status).toBe(404);
  expect(listed).toEqual([]);
});
