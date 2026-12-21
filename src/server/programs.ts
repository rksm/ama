// What an agent's program says about itself: the models that its /model
// takes, for the model switch (models.ts), and its skills and commands, which
// the prompt box completes (GET /api/agents/<machine>/<pane>/commands).
//
// The server asks the program itself, in the agent's folder on the agent's
// machine, as an app that drives it would. T3 Code asks the same way. Claude
// Code answers the `initialize` request of its SDK protocol with both lists.
// Codex's app-server answers `model/list` and `skills/list`, Pi's RPC mode
// answers `get_available_models` and `get_commands`, and Antigravity's
// `agy models` lists its models without opening a session. None of them gets a
// prompt, so no request reaches a model. One run of the program answers
// both lists, and the server keeps them for CACHE_MS per machine, program,
// and folder.
//
// The programs leave out some of their own commands: Codex and Pi all their
// built-in ones, and Claude Code those that work only in its terminal UI. So
// a table per program adds them. See BRIEF.org, "Agent actions". The tables
// mark what needs the program's terminal UI, which a runner's agent does not
// have, so its prompt box leaves those out (BRIEF.org, "The harness
// adapters").

import { LEVELS, splitLevel } from "../conversation/antigravity.ts";
import {
  CONFIG_VARIABLES,
  type ConversationRef,
  configFolder,
  runScript,
  type Ssh,
  shellQuote,
} from "../conversation/read.ts";
import { CODEX_COMMANDS } from "../runner/codex.ts";
import { DEFAULT_PROFILES, type ProfileConfig } from "../runner/profiles.ts";
import type { Harness } from "../runner/record.ts";
import { errorMessage } from "../shared/errors.ts";
import { findAgent } from "./actions.ts";
import { errorResponse } from "./checks.ts";
import type { MachineClient, Target } from "./machine.ts";
import type { RecordView } from "./records.ts";
import { currentProfile } from "./start.ts";
import type { Store } from "./state.ts";

/** A model that an agent's program offers. */
export interface ModelChoice {
  /** What the program's /model takes, such as "opus", "gpt-6-luna", or "openrouter/meta/muse-wonder". */
  id: string;
  /** The model as the transcript names it (ModelSetting), such as "claude-opus-5-5" for "opus". */
  model: string;
  /** The efforts that the model takes, weakest first. Empty when it takes none. */
  efforts: string[];
  /** The effort that the program gives the model, or null when it does not say. */
  defaultEffort: string | null;
  fast?: true;
}

/** A command that the prompt box completes. */
export interface AgentCommand {
  /** What the prompt holds for it, with its "/" or "$", such as "/compact" or "$handoff". */
  name: string;
  description: string;
  /** Only the program's terminal UI takes it, so a runner's agent cannot. */
  terminal?: true;
  /** The file that holds it, when the program names one: Codex names a skill's, and Pi a skill's, a prompt template's, or an extension's. */
  path?: string;
  /** The program's own, without a file (Claude Code marks them). */
  builtin?: true;
  /** Its other names, among them the folder of a Claude Code skill whose SKILL.md names it otherwise. */
  aliases?: string[];
}

/** What a program says about itself. */
export interface ProgramInfo {
  models: ModelChoice[];
  commands: AgentCommand[];
}

/** Asks a program in a folder on a machine, run as `run` says. Tests pass a fake. */
export type ProgramAsker = (
  program: Harness,
  target: Target,
  cwd: string | undefined,
  run: ProgramRun,
) => Promise<ProgramInfo>;

/** How the server runs an agent's program: the command, its arguments, and its variables. */
export type ProgramRun = Pick<ProfileConfig, "command" | "args" | "env">;

/** The programs that the server asks, with how to ask each: every harness, also the fake of the checks. */
const PROBES: Record<Harness, Probe> = {
  claude: askClaude,
  codex: askCodex,
  pi: askPi,
  antigravity: askAntigravity,
  fake: askFake,
};
type Probe = (
  ssh: Ssh,
  cwd: string | undefined,
  run: ProgramRun,
) => Promise<ProgramInfo>;
/** A program that the server asks for its models and commands: every harness but the fake. */
export type Program = Exclude<Harness, "fake">;

/** The agent's program, if the server knows how to ask it. */
export function programOf(agent: RecordView): Harness | null {
  const program = agent.harness ?? "";
  return Object.hasOwn(PROBES, program) ? (program as Harness) : null;
}

/**
 * How to run the agent's program: its profile as config.yaml has it, or
 * else the program by its name, as in a terminal, and with the config folder
 * that its conversation names, so the program reads the agent's own files.
 */
export function programRun(
  agent: RecordView,
  profiles: Record<string, ProfileConfig>,
): ProgramRun {
  const program = agent.harness ?? "";
  const profile = currentProfile(agent, profiles);
  const { configDir } = (agent.conversation ?? {}) as Partial<ConversationRef>;
  const variable = CONFIG_VARIABLES[program];
  return {
    command: profile?.command ?? DEFAULT_PROFILES[program]?.command ?? program,
    args: profile?.args ?? [],
    env: {
      ...(configDir && variable && { [variable]: configDir }),
      ...profile?.env,
    },
  };
}

const CACHE_MS = 5 * 60_000;
/** The longest a program may take to answer. Pi takes about 3 s here, and 10 s on agent-1 the first time. */
const PROBE_MS = 20_000;
/** Model IDs, efforts, and command names go into typed commands, so each must be one word. */
const WORD = /^\S{1,200}$/;

const cache = new Map<string, { at: number; info: Promise<ProgramInfo> }>();

/** Asks a program in a folder on the target's machine, or answers from up to CACHE_MS ago. */
export function askProgram(
  program: Harness,
  target: Target,
  cwd: string | undefined,
  run: ProgramRun,
): Promise<ProgramInfo> {
  const key = `${target.id} ${program} ${cwd ?? ""} ${JSON.stringify(run)}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.info;
  const info = PROBES[program](target.ssh, cwd, run).then(
    ({ models, commands }) => ({
      models: models.filter(
        (m) => WORD.test(m.id) && m.efforts.every((e) => WORD.test(e)),
      ),
      commands,
    }),
  );
  cache.set(key, { at: Date.now(), info });
  info.catch(() => {
    if (cache.get(key)?.info === info) cache.delete(key);
  });
  return info;
}

/** Handles GET commands. The caller has checked the request's Host. An agent of another program has none. */
export async function answerCommands(
  req: Request,
  server: { timeout(req: Request, seconds: number): void },
  path: { machine: string; pane: string },
  store: Store,
  targets: Target[],
  ask: ProgramAsker,
  machines?: Map<string, MachineClient>,
): Promise<Response> {
  if (req.method !== "GET") return errorResponse(405, "use GET");
  const found = findAgent(path, store, targets);
  if (!found) return errorResponse(404, "no such agent");
  const program = programOf(found.agent.record);
  if (!program) return Response.json([]);
  // A first answer over SSH can outlast Bun's 10 s limit for a request without traffic.
  server.timeout(req, 0);
  try {
    const commands = await agentCommands(program, found, store, ask, machines);
    return Response.json(commands.filter((c) => !c.terminal));
  } catch (err) {
    return errorResponse(502, errorMessage(err));
  }
}

/**
 * The commands of the agent's program, also those of its terminal UI. For
 * Antigravity, whose `agy acp` announces its commands only inside a
 * session, the agent's runner answers instead of the probe.
 */
export async function agentCommands(
  program: Harness,
  { target, agent }: NonNullable<ReturnType<typeof findAgent>>,
  store: Store,
  ask: ProgramAsker,
  machines?: Map<string, MachineClient>,
): Promise<AgentCommand[]> {
  if (program === "antigravity") {
    const machine = machines?.get(target.id);
    if (!machine) throw new Error("the machine has no client");
    const answer = await machine.call(agent.record.id, { type: "commands" });
    if (!answer.ok) {
      if (answer.error === "unknown_request") return [];
      throw new Error(`${answer.message ?? answer.error}`);
    }
    return commandsOf(answer.commands, "/");
  }
  const info = await ask(
    program,
    target,
    agent.record.cwd,
    programRun(agent.record, store.getConfig().profiles),
  );
  return info.commands;
}

// ---------------------------------------------------------------------------
// Claude Code

/** Claude Code's flags for a run that only answers `initialize`: no hooks, MCP servers, or saved session. */
const CLAUDE = [
  "-p",
  "--input-format",
  "stream-json",
  "--output-format",
  "stream-json",
  "--verbose",
  "--no-session-persistence",
  "--strict-mcp-config",
  "--settings",
  '{"disableAllHooks":true}',
];

async function askClaude(
  ssh: Ssh,
  cwd: string | undefined,
  run: ProgramRun,
): Promise<ProgramInfo> {
  const env = { ENABLE_CLAUDEAI_MCP_SERVERS: "false", ...run.env };
  const request = {
    type: "control_request",
    request_id: "info",
    request: { subtype: "initialize" },
  };
  const command = { ...run, env, args: [...run.args, ...CLAUDE] };
  const reply = await talk("claude", ssh, cwd, command, [request], (line) =>
    line.type === "control_response" &&
    (line.response as { request_id?: string })?.request_id === "info"
      ? (line.response as {
          subtype?: string;
          error?: string;
          response?: ClaudeInitialized;
        })
      : undefined,
  );
  if (reply.subtype === "error") throw new Error(`claude: ${reply.error}`);
  return claudeInfo(reply.response ?? {});
}

/** The parts of Claude Code's answer to `initialize` that the server reads. */
type ClaudeInitialized = { models?: ClaudeModel[]; commands?: unknown };

/** A model in Claude Code's answer to `initialize`. */
type ClaudeModel = {
  value: string;
  resolvedModel?: string;
  supportsEffort?: boolean;
  supportedEffortLevels?: string[];
};

export function claudeInfo(answer: ClaudeInitialized): ProgramInfo {
  return {
    // "default" names another model of the list.
    models: (answer.models ?? [])
      .filter((m) => m.value !== "default")
      .map((m) => ({
        id: m.value,
        model: m.resolvedModel ?? m.value,
        efforts: m.supportsEffort ? (m.supportedEffortLevels ?? []) : [],
        defaultEffort: null,
      })),
    commands: withBuiltIn(commandsOf(answer.commands, "/"), CLAUDE_BUILT_IN),
  };
}

/**
 * Claude Code 2.1.318's commands that work only in its terminal UI
 * (`supportsNonInteractive: false`), a choice of the useful ones. Its
 * answer to `initialize` lists the others, which the SDK takes.
 */
const CLAUDE_BUILT_IN = table([
  ["add-dir", "Add a new working directory"],
  [
    "btw",
    "Ask a quick side question without interrupting the main conversation",
  ],
  ["copy", "Copy Claude's last response to the clipboard"],
  ["diff", "View uncommitted changes and per-turn diffs"],
  ["exit", "Exit Claude Code"],
  ["export", "Export the current conversation to a file or clipboard"],
  ["help", "Show help and available commands"],
  ["hooks", "View hook configurations for tool events"],
  ["memory", "Edit CLAUDE.md files and memory settings"],
  ["permissions", "Manage allow and deny tool permission rules"],
  ["plan", "Enable plan mode or view the current session plan"],
  ["plugin", "Manage Claude Code plugins"],
  ["resume", "Resume a previous conversation"],
  ["rewind", "Restore the code or the conversation to an earlier point"],
  ["skills", "List available skills"],
  ["status", "Show the version, model, account, and connectivity"],
  ["tasks", "View and manage everything running in the background"],
]);

// ---------------------------------------------------------------------------
// Codex

async function askCodex(
  ssh: Ssh,
  cwd: string | undefined,
  run: ProgramRun,
): Promise<ProgramInfo> {
  let models: CodexModel[] | undefined;
  let skills: unknown;
  await talk(
    "codex",
    ssh,
    cwd,
    { ...run, args: [...run.args, "app-server"] },
    [
      {
        id: 1,
        method: "initialize",
        params: { clientInfo: { name: "all-my-agents", version: "1" } },
      },
      { method: "initialized" },
      // One page holds them all: Codex offers about ten.
      { id: 2, method: "model/list", params: { limit: 1000 } },
      // Without `cwds`, the skills of the folder that it runs in.
      { id: 3, method: "skills/list", params: {} },
    ],
    (line) => {
      if (line.id !== 1 && line.id !== 2 && line.id !== 3) return undefined;
      const error = line.error as { message?: string } | undefined;
      if (error) throw new Error(`codex: ${error.message}`);
      const result = line.result as { data?: unknown[] };
      if (line.id === 2) models = result.data as CodexModel[];
      if (line.id === 3)
        skills = (result.data?.[0] as { skills?: unknown })?.skills;
      return models && skills !== undefined ? true : undefined;
    },
  );
  return codexInfo(models ?? [], skills);
}

/** A model in the answer of Codex's `model/list`. */
type CodexModel = {
  model: string;
  hidden?: boolean;
  serviceTiers?: { id: string }[];
  defaultReasoningEffort?: string | null;
  supportedReasoningEfforts?: { reasoningEffort: string }[];
};

/** Codex's models, and its enabled skills, which its prompt takes after "$". */
export function codexInfo(models: CodexModel[], skills: unknown): ProgramInfo {
  const enabled = Array.isArray(skills) ? skills.filter((s) => s?.enabled) : [];
  return {
    models: models
      .filter((m) => !m.hidden)
      .map((m) => ({
        id: m.model,
        model: m.model,
        efforts: (m.supportedReasoningEfforts ?? []).map(
          (e) => e.reasoningEffort,
        ),
        defaultEffort: m.defaultReasoningEffort ?? null,
        ...(m.serviceTiers?.some((t) => t.id === "priority") && {
          fast: true as const,
        }),
      })),
    commands: withBuiltIn(commandsOf(enabled, "$"), CODEX_BUILT_IN),
  };
}

/**
 * Codex 0.166's slash commands as its TUI lists them on Linux
 * (codex-rs/tui/src/slash_command.rs), without its debug commands. The
 * app-server has no slash commands: a runner's adapter takes only those of
 * its own table.
 */
const CODEX_BUILT_IN = table([
  ["model", "choose what model and reasoning effort to use"],
  ["presets", "run or save reusable prompts and slash commands"],
  ["daybreak", "turn Daybreak on or off"],
  [
    "ide",
    "include current selection, open files, and other context from your IDE",
  ],
  ["permissions", "choose what Codex is allowed to do"],
  ["keymap", "remap TUI shortcuts"],
  ["vim", "toggle Vim mode for the composer"],
  ["setup-default-sandbox", "set up elevated agent sandbox"],
  ["experimental", "toggle experimental features"],
  ["approve", "approve one retry of a recent auto-review denial"],
  ["memories", "configure memory use and generation"],
  ["skills", "use skills to improve how Codex performs specific tasks"],
  ["import", "import setup, this project, and recent chats from Claude Code"],
  ["hooks", "view and manage lifecycle hooks"],
  ["review", "review my current changes and find issues"],
  ["rename", "rename the current thread"],
  ["new", "start a new chat during a conversation"],
  ["archive", "archive this session"],
  ["delete", "permanently delete this session"],
  ["resume", "resume a saved chat"],
  ["fork", "fork the current chat"],
  ["worktree", "start or continue a conversation in a new worktree"],
  ["init", "create an AGENTS.md file with instructions for Codex"],
  ["compact", "summarize conversation to prevent hitting the context limit"],
  ["config", "configure Codex preferences"],
  ["recap", "summarize the current conversation now"],
  ["plan", "switch to Plan mode"],
  ["voice", "start or stop voice; use /voice settings to choose a voice"],
  ["goal", "set or view the goal for a long-running task"],
  ["agents", "open the agent command center"],
  ["side", "start a side conversation in an ephemeral fork"],
  ["btw", "start a side conversation in an ephemeral fork"],
  ["copy", "copy the last response or part of it"],
  ["export", "export the conversation as markdown"],
  ["raw", "toggle raw scrollback mode for copy-friendly terminal selection"],
  ["tui", "choose the TUI mode for the next launch"],
  ["diff", "show git diff (including untracked files)"],
  ["mention", "mention a file"],
  ["status", "show current session configuration and token usage"],
  ["daemon", "manage the local background server"],
  ["warnings", "view retained warnings and diagnostic details"],
  ["cd", "change the current working directory"],
  ["pwd", "show the current working directory"],
  ["usage", "view account usage or use a usage limit reset"],
  ["debug-config", "show config layers and requirement sources for debugging"],
  ["title", "configure which items appear in the terminal title"],
  ["statusline", "configure which items appear in the status line"],
  ["theme", "choose a syntax highlighting theme"],
  ["pets", "choose or hide the terminal pet"],
  ["mcp", "list MCP tools; use /mcp verbose or /mcp login <name>"],
  ["apps", "manage apps"],
  ["plugins", "browse plugins"],
  ["logout", "log out of Codex"],
  ["quit", "exit Codex"],
  ["exit", "exit Codex"],
  ["feedback", "send logs to maintainers"],
  ["ps", "list background terminals"],
  ["stop", "stop all background terminals"],
  ["clear", "clear the terminal and start a new chat"],
  ["subagents", "switch between this session's subagents"],
]).map(({ name, description, terminal }) =>
  // The adapter's own commands work without the terminal UI.
  CODEX_COMMANDS.has(name)
    ? { name, description, builtin: true as const }
    : { name, description, terminal },
);

// ---------------------------------------------------------------------------
// Pi

async function askPi(
  ssh: Ssh,
  cwd: string | undefined,
  run: ProgramRun,
): Promise<ProgramInfo> {
  let models: PiModel[] | undefined;
  let commands: unknown;
  const [, settings] = await Promise.all([
    talk(
      "pi",
      ssh,
      cwd,
      { ...run, args: [...run.args, "--mode", "rpc", "--no-session"] },
      [
        { id: "models", type: "get_available_models" },
        { id: "commands", type: "get_commands" },
      ],
      (line) => {
        if (line.type !== "response") return undefined;
        if (line.id !== "models" && line.id !== "commands") return undefined;
        if (!line.success) throw new Error(`pi: ${line.error}`);
        const data = line.data as { models?: PiModel[]; commands?: unknown };
        if (line.id === "models") models = data.models ?? [];
        else commands = data.commands ?? [];
        return models && commands !== undefined ? true : undefined;
      },
    ),
    // Exits with 1 when the file is missing.
    runScript(
      `cat ${configFolder({ agent: "pi", configDir: run.env.PI_CODING_AGENT_DIR })}/settings.json`,
      ssh,
      undefined,
      "reading Pi's settings",
    ),
  ]);
  const enabled = settings === null ? null : JSON.parse(settings).enabledModels;
  return piInfo(
    models ?? [],
    Array.isArray(enabled) ? enabled : null,
    commands,
  );
}

/** A model in the answer of Pi's `get_available_models`. */
type PiModel = {
  provider: string;
  id: string;
  reasoning?: boolean;
  thinkingLevelMap?: Record<string, string | null> | null;
};

/** Pi's thinking levels, weakest first. */
const PI_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

/**
 * Pi's /model takes only the models of `enabledModels` in Pi's settings,
 * when it names any, so the list holds only those, in that order. Pi's
 * commands are its extension commands, prompt templates, and skills, as
 * `/skill:<name>`.
 *
 * lessismore: an entry must name a model as `<provider>/<id>`, and a
 * project's own .pi/settings.json is left out. Revisit when Robert uses a
 * pattern in enabledModels.
 */
export function piInfo(
  models: PiModel[],
  enabled: string[] | null,
  commands: unknown,
): ProgramInfo {
  const byId = new Map(models.map((m) => [`${m.provider}/${m.id}`, m]));
  const ids = enabled?.length ? enabled : [...byId.keys()];
  return {
    models: ids.flatMap((id) => {
      const m = byId.get(id);
      return m
        ? [{ id, model: id, efforts: piLevels(m), defaultEffort: null }]
        : [];
    }),
    commands: withBuiltIn(commandsOf(commands, "/"), PI_BUILT_IN),
  };
}

/**
 * The thinking levels that Pi offers for a model, as its
 * getSupportedThinkingLevels decides: none without reasoning, and xhigh and
 * max only when the model maps them. A model with only "off" takes none.
 */
function piLevels(m: PiModel): string[] {
  if (!m.reasoning) return [];
  return PI_LEVELS.filter((level) => {
    const mapped = m.thinkingLevelMap?.[level];
    if (mapped === null) return false;
    return level === "xhigh" || level === "max" ? mapped !== undefined : true;
  });
}

/**
 * Pi 1.5.0's built-in commands (docs/slash-commands.md). Its RPC mode takes
 * none of them: it sends an unknown slash command to the model as text.
 */
const PI_BUILT_IN = table([
  ["settings", "Open settings"],
  ["model", "Select a model"],
  ["thinking", "Set the thinking level"],
  ["scoped-models", "Configure the models used by interactive cycling"],
  ["login", "Add provider authentication"],
  ["logout", "Remove provider authentication"],
  ["llama", "Manage models on the configured llama.cpp router"],
  ["new", "Start a new session"],
  ["resume", "Resume another session"],
  ["name", "Set the session display name, or show the current name"],
  ["session", "Show current session information and statistics"],
  ["tree", "Navigate the session tree"],
  ["fork", "Create a new session from an earlier user message"],
  ["clone", "Duplicate the current session at its current position"],
  ["compact", "Compact the current context, optionally with instructions"],
  ["import", "Import a JSONL session"],
  ["copy", "Copy the last assistant message"],
  ["export", "Export the session as HTML or JSONL"],
  ["share", "Upload the session and return a viewer link"],
  ["bug", "Prepare a private bug report for the Pi developers"],
  ["trust", "Save a project trust decision for future Pi processes"],
  ["mcp", "Manage MCP servers"],
  [
    "reload",
    "Reload keybindings, extensions, skills, templates, themes, and context files",
  ],
  ["hotkeys", "Show active keyboard shortcuts"],
  ["changelog", "Show changelog entries"],
  ["quit", "Quit Pi"],
]);

// ---------------------------------------------------------------------------
// Antigravity

/**
 * Runs `<command> models` without the profile's `args`: those belong to
 * `agy acp` (such as `--gemini-dir`), and the top-level `agy` refuses them.
 * Commands stay empty here because `agy acp` lists them only inside a
 * session; `answerCommands` asks the running agent's runner for them instead.
 */
async function askAntigravity(
  ssh: Ssh,
  cwd: string | undefined,
  run: ProgramRun,
): Promise<ProgramInfo> {
  const { proc, script, late, end } = spawnProgram("antigravity", ssh, cwd, {
    ...run,
    args: ["models"],
  });
  const read = async (): Promise<string> => {
    proc.stdin.write(script);
    proc.stdin.end();
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (code !== 0) {
      throw new Error(
        `antigravity exited with ${code}: ${stderr.trim().split("\n").slice(-3).join(" ")}`,
      );
    }
    return stdout;
  };
  try {
    return antigravityInfo(await Promise.race([read(), late]));
  } finally {
    end();
  }
}

/**
 * Antigravity's models from `agy models`: each model line is `<ID>\t<name>`,
 * after a status line "Fetching available models..." (which has no tab). IDs
 * that end in an effort group under their family with their efforts weakest
 * first; IDs without one become models without efforts.
 */
export function antigravityInfo(text: string): ProgramInfo {
  const groups = new Map<string, Set<string>>();
  for (const raw of text.split(/\r?\n/)) {
    const tab = raw.indexOf("\t");
    if (tab <= 0) continue;
    const id = raw.slice(0, tab).trim();
    if (!id) continue;
    const { base, level } = splitLevel(id);
    let efforts = groups.get(base);
    if (!efforts) {
      efforts = new Set();
      groups.set(base, efforts);
    }
    if (level) efforts.add(level);
  }
  const models: ModelChoice[] = [...groups.entries()].map(([id, levels]) => ({
    id,
    model: id,
    efforts: LEVELS.filter((l) => levels.has(l)),
    defaultEffort: null,
  }));
  return { models, commands: [] };
}

// ---------------------------------------------------------------------------
// The fake harness (src/runner/fake-harness.ts)

/** The fake answers "info" with both lists, in the server's shapes. */
function askFake(
  ssh: Ssh,
  cwd: string | undefined,
  run: ProgramRun,
): Promise<ProgramInfo> {
  return talk("fake", ssh, cwd, run, [{ type: "info" }], (line) =>
    line.type === "info" ? (line as unknown as ProgramInfo) : undefined,
  );
}

// ---------------------------------------------------------------------------
// Commands

/** Commands of the terminal UI, from a table of names and descriptions. */
function table(rows: [string, string][]): AgentCommand[] {
  return rows.map(([name, description]) => ({
    name: `/${name}`,
    description,
    terminal: true,
  }));
}

/** The listed commands, then the built-in ones that the list does not name. */
export function withBuiltIn(
  listed: AgentCommand[],
  builtIn: AgentCommand[],
): AgentCommand[] {
  const names = new Set(listed.map((c) => c.name));
  return [...listed, ...builtIn.filter((c) => !names.has(c.name))];
}

/**
 * The commands in a program's answer, with `sigil` before each name. Drops
 * what is not a command. Keeps the file that the program names: Codex's
 * `path`, Pi's `sourceInfo.path`.
 */
export function commandsOf(list: unknown, sigil: "/" | "$"): AgentCommand[] {
  if (!Array.isArray(list)) return [];
  return list.flatMap((c) => {
    if (typeof c?.name !== "string" || !WORD.test(c.name)) return [];
    const path = c.path ?? c.sourceInfo?.path;
    const aliases = Array.isArray(c.aliases)
      ? c.aliases.filter((a: unknown) => typeof a === "string" && WORD.test(a))
      : [];
    return [
      {
        name: `${sigil}${c.name}`,
        description: typeof c.description === "string" ? c.description : "",
        ...(typeof path === "string" && path.startsWith("/") && { path }),
        // Claude marks its own; Pi names its built-in extensions' source.
        ...((c.builtin === true || c.sourceInfo?.source === "builtin") && {
          builtin: true as const,
        }),
        ...(aliases.length > 0 && { aliases }),
      },
    ];
  });
}

// ---------------------------------------------------------------------------
// Running a program

/**
 * Spawns `run` with sh in `cwd`, here or over SSH, with a PROBE_MS deadline.
 * A profile's variables can hold a key, which must never stand in a process's
 * arguments, where ps shows it. So sh reads its script from stdin, and the
 * program takes the rest of it: sh reads no further than the line it runs.
 * Here the variables go into the environment, and to another machine as lines
 * of the script. Without HERDR_* variables, Herdr's hooks and extensions
 * cannot report this run as an agent of the pane the server runs in.
 */
function spawnProgram(
  program: string,
  ssh: Ssh,
  cwd: string | undefined,
  run: ProgramRun,
) {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !name.startsWith("HERDR_")),
  );
  if (!ssh) Object.assign(env, run.env);
  const exports = ssh
    ? Object.entries(run.env).map(
        ([name, value]) => `export ${shellQuote(`${name}=${value}`)}\n`,
      )
    : [];
  // A folder that is gone leaves the program in the home folder.
  const into = cwd ? `cd -- ${shellQuote(cwd)} 2>/dev/null || cd` : "cd";
  const words = [run.command, ...run.args].map(shellQuote).join(" ");
  const script = `${exports.join("")}${into}\nexec ${words}\n`;
  const proc = Bun.spawn([...(ssh ?? []), "sh", "-s"], {
    env,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  // A stuck command must not hold the request for good. After a kill, the
  // shared SSH master of a remote machine can keep the pipes open, so every
  // wait races `late`. Callers call `end` when done: until then, the timer
  // holds `late`, whose races hold the answer.
  const { promise: late, reject } = Promise.withResolvers<never>();
  const timer = setTimeout(() => {
    proc.kill();
    reject(
      new Error(`${program} took more than ${PROBE_MS / 1000} s to answer`),
    );
  }, PROBE_MS);
  const end = () => {
    clearTimeout(timer);
    proc.kill();
  };
  return { proc, script, late, end };
}

/**
 * Runs `run` with sh in `cwd`, here or over SSH, writes `input` to it as
 * JSON lines, and reads its output until `answer` returns a value for a
 * line. Then it stops the program. The input stays open until then, since
 * Codex's app-server ends at the end of its input before it answers.
 */
export async function talk<T>(
  program: string,
  ssh: Ssh,
  cwd: string | undefined,
  run: ProgramRun,
  input: object[],
  answer: (line: Record<string, unknown>) => T | undefined,
): Promise<T> {
  const { proc, script, late, end } = spawnProgram(program, ssh, cwd, run);
  // The write sits in read(): a write that fails before the race starts
  // would leave the deadline's rejection unhandled.
  const read = async (): Promise<T> => {
    proc.stdin.write(
      script + input.map((l) => `${JSON.stringify(l)}\n`).join(""),
    );
    proc.stdin.flush();
    const decoder = new TextDecoder();
    let rest = "";
    for await (const chunk of proc.stdout) {
      const lines = (rest + decoder.decode(chunk, { stream: true })).split(
        "\n",
      );
      rest = lines.pop() ?? "";
      for (const text of lines) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(text);
        } catch {
          continue; // such as a warning
        }
        if (!parsed || typeof parsed !== "object") continue;
        const value = answer(parsed as Record<string, unknown>);
        if (value !== undefined) return value;
      }
    }
    const stderr = await new Response(proc.stderr).text();
    throw new Error(
      `${program} ended without its answer: ${stderr.trim().split("\n").slice(-3).join(" ")}`,
    );
  };
  try {
    return await Promise.race([read(), late]);
  } finally {
    end();
  }
}
