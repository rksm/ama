// The commands that an agent's prompt box completes, for
// GET /api/agents/<machine>/<pane>/commands: the agent's skills and its
// program's slash commands.
//
// The program lists them itself, in the agent's folder on the agent's
// machine, as T3 Code asks: Claude Code answers the `initialize` request of
// its SDK protocol, Codex's app-server answers `skills/list`, and Pi's RPC
// mode answers `get_commands`. So the list holds what the agent has, the
// skills of its plugins and its project too. None of them gets a prompt, so
// no request reaches a model. The server keeps each list for CACHE_MS per
// machine, program, and folder.
//
// Codex and Pi leave out their built-in commands, and Claude Code the ones
// that work only in its terminal UI, so each probe's `builtIn` holds those.
// See BRIEF.org, "Agent actions".

import type { Ssh } from "../conversation/read.ts";
import { errorMessage, shellQuote, type Target } from "../herdr/client.ts";
import { findAgent } from "./actions.ts";
import { errorResponse } from "./checks.ts";
import type { Store } from "./state.ts";

/** A command that the prompt box completes. */
export interface AgentCommand {
  /** What the prompt holds for it, with its "/" or "$", such as "/compact" or "$handoff". */
  name: string;
  description: string;
}

/** Lists the commands of a program in a folder on a machine. Tests pass a fake. */
export type CommandLister = (
  program: Program,
  target: Target,
  cwd: string | undefined,
) => Promise<AgentCommand[]>;

interface Probe {
  /** The program's command line, which `talk` runs in the agent's folder. */
  command: string;
  /** The JSON lines that ask the program for its commands. */
  ask: object[];
  /** The commands in a line of the program's output, or undefined for any other line. Throws on an error. */
  answer: (line: Record<string, unknown>) => AgentCommand[] | undefined;
  /** The program's own commands that its answer leaves out. */
  builtIn: AgentCommand[];
}

/** Commands from a table of names and descriptions. */
function table(rows: [string, string][]): AgentCommand[] {
  return rows.map(([name, description]) => ({ name: `/${name}`, description }));
}

export const PROBES = {
  claude: {
    // No hooks, MCP servers, or saved session.
    command: `env ENABLE_CLAUDEAI_MCP_SERVERS=false claude -p --input-format stream-json --output-format stream-json --verbose --no-session-persistence --strict-mcp-config --settings '{"disableAllHooks":true}'`,
    ask: [
      {
        type: "control_request",
        request_id: "commands",
        request: { subtype: "initialize" },
      },
    ],
    answer: (line) => {
      if (line.type !== "control_response") return undefined;
      const response = line.response as {
        request_id?: string;
        subtype?: string;
        error?: string;
        response?: { commands?: unknown };
      };
      if (response?.request_id !== "commands") return undefined;
      if (response.subtype === "error")
        throw new Error(`claude: ${response.error}`);
      return commandsOf(response.response?.commands, "/");
    },
    // Claude Code 2.1.318's commands that work only in its terminal UI
    // (`supportsNonInteractive: false`), a choice of the useful ones.
    builtIn: table([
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
    ]),
  },
  codex: {
    command: "codex app-server",
    ask: [
      {
        id: 1,
        method: "initialize",
        params: { clientInfo: { name: "herdr-dashboard", version: "1" } },
      },
      { method: "initialized" },
      // Without `cwds`, the skills of the folder that it runs in.
      { id: 2, method: "skills/list", params: {} },
    ],
    answer: (line) => {
      if (line.id !== 1 && line.id !== 2) return undefined;
      const error = line.error as { message?: string } | undefined;
      if (error) throw new Error(`codex: ${error.message}`);
      if (line.id !== 2) return undefined;
      const data = (line.result as { data?: { skills?: unknown }[] }).data;
      const skills = data?.[0]?.skills;
      return commandsOf(
        Array.isArray(skills) ? skills.filter((s) => s?.enabled) : [],
        "$",
      );
    },
    // Codex 0.166's slash commands as its TUI lists them on Linux
    // (codex-rs/tui/src/slash_command.rs), without its debug commands.
    builtIn: table([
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
      [
        "import",
        "import setup, this project, and recent chats from Claude Code",
      ],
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
      [
        "compact",
        "summarize conversation to prevent hitting the context limit",
      ],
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
      [
        "raw",
        "toggle raw scrollback mode for copy-friendly terminal selection",
      ],
      ["tui", "choose the TUI mode for the next launch"],
      ["diff", "show git diff (including untracked files)"],
      ["mention", "mention a file"],
      ["status", "show current session configuration and token usage"],
      ["daemon", "manage the local background server"],
      ["warnings", "view retained warnings and diagnostic details"],
      ["cd", "change the current working directory"],
      ["pwd", "show the current working directory"],
      ["usage", "view account usage or use a usage limit reset"],
      [
        "debug-config",
        "show config layers and requirement sources for debugging",
      ],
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
    ]),
  },
  pi: {
    command: "pi --mode rpc --no-session",
    ask: [{ id: "commands", type: "get_commands" }],
    answer: (line) => {
      if (line.type !== "response" || line.id !== "commands") return undefined;
      if (!line.success) throw new Error(`pi: ${line.error}`);
      return commandsOf((line.data as { commands?: unknown })?.commands, "/");
    },
    // Pi 1.5.0's built-in commands (docs/slash-commands.md).
    builtIn: table([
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
    ]),
  },
} satisfies Record<string, Probe>;
export type Program = keyof typeof PROBES;

const CACHE_MS = 5 * 60_000;
/** The longest a program may take to list its commands. Pi takes about a second. */
const PROBE_MS = 20_000;
/** A command's name goes into the prompt, so it must be one word. */
const NAME = /^\S{1,200}$/;

const cache = new Map<
  string,
  { at: number; commands: Promise<AgentCommand[]> }
>();

/**
 * Lists a program's commands in a folder on the target's machine, or
 * answers the list from up to CACHE_MS ago. The program's own list comes
 * first, then the built-in commands it leaves out.
 */
export function listCommands(
  program: Program,
  target: Target,
  cwd: string | undefined,
): Promise<AgentCommand[]> {
  const key = `${target.id} ${program} ${cwd ?? ""}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.commands;
  const probe: Probe = PROBES[program];
  const commands = talk(program, target.ssh, cwd, probe).then((listed) =>
    withBuiltIn(listed, probe.builtIn),
  );
  cache.set(key, { at: Date.now(), commands });
  commands.catch(() => {
    if (cache.get(key)?.commands === commands) cache.delete(key);
  });
  return commands;
}

/** The listed commands, then the built-in ones that the list does not name. */
export function withBuiltIn(
  listed: AgentCommand[],
  builtIn: AgentCommand[],
): AgentCommand[] {
  const names = new Set(listed.map((c) => c.name));
  return [...listed, ...builtIn.filter((c) => !names.has(c.name))];
}

/** The commands in a program's answer, with `sigil` before each name. Drops what is not a command. */
export function commandsOf(list: unknown, sigil: "/" | "$"): AgentCommand[] {
  if (!Array.isArray(list)) return [];
  return list.flatMap((c) =>
    typeof c?.name === "string" && NAME.test(c.name)
      ? [
          {
            name: `${sigil}${c.name}`,
            description: typeof c.description === "string" ? c.description : "",
          },
        ]
      : [],
  );
}

/**
 * Handles GET commands. The caller has checked the request's Host. An agent
 * of another program has none.
 */
export async function answerCommands(
  req: Request,
  server: { timeout(req: Request, seconds: number): void },
  path: { machine: string; pane: string },
  store: Store,
  targets: Target[],
  list: CommandLister,
): Promise<Response> {
  if (req.method !== "GET") return errorResponse(405, "use GET");
  const found = findAgent(path, store, targets);
  if (!found) return errorResponse(404, "no such agent");
  const { target, agent } = found;
  const program = agent.herdr.agent ?? "";
  if (!Object.hasOwn(PROBES, program)) return Response.json([]);
  // A first list over SSH can outlast Bun's 10 s limit for a request without traffic.
  server.timeout(req, 0);
  try {
    return Response.json(
      await list(program as Program, target, agent.herdr.cwd),
    );
  } catch (err) {
    return errorResponse(502, errorMessage(err));
  }
}

/**
 * Runs the probe's program with sh in `cwd`, here or over SSH, writes its
 * `ask` lines to it, and reads its output until a line holds its answer.
 * Then it stops the program. The input stays open until then, since Codex's
 * app-server ends at the end of its input before it answers.
 */
export async function talk(
  program: string,
  ssh: Ssh,
  cwd: string | undefined,
  probe: Pick<Probe, "command" | "ask" | "answer">,
): Promise<AgentCommand[]> {
  // A stuck program must not hold the request for good. After a kill, the
  // shared SSH master of a remote machine can keep the pipes open, so every
  // wait races this deadline.
  const deadline = AbortSignal.timeout(PROBE_MS);
  const late = new Promise<never>((_, reject) =>
    deadline.addEventListener("abort", () =>
      reject(
        new Error(
          `${program} took more than ${PROBE_MS / 1000} s to list its commands`,
        ),
      ),
    ),
  );
  // A folder that is gone leaves the program in the home folder.
  const into = cwd ? `cd -- ${shellQuote(cwd)} 2>/dev/null || cd` : "cd";
  const command = `${into}; exec ${probe.command}`;
  // Without HERDR_* variables, Herdr's hooks and extensions cannot report
  // this run as an agent of the pane the server runs in.
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !name.startsWith("HERDR_")),
  );
  const proc = Bun.spawn(ssh ? [...ssh, command] : ["sh", "-c", command], {
    env,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    signal: deadline,
  });
  const read = async (): Promise<AgentCommand[]> => {
    proc.stdin.write(probe.ask.map((l) => `${JSON.stringify(l)}\n`).join(""));
    proc.stdin.flush();
    const decoder = new TextDecoder();
    let rest = "";
    for await (const chunk of proc.stdout) {
      const lines = (rest + decoder.decode(chunk, { stream: true })).split(
        "\n",
      );
      rest = lines.pop() ?? "";
      for (const line of lines) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(line);
        } catch {
          continue; // such as a warning
        }
        if (!parsed || typeof parsed !== "object") continue;
        const commands = probe.answer(parsed as Record<string, unknown>);
        if (commands) return commands;
      }
    }
    const stderr = await new Response(proc.stderr).text();
    throw new Error(
      `${program} ended without its commands: ${stderr.trim().split("\n").slice(-3).join(" ")}`,
    );
  };
  try {
    return await Promise.race([read(), late]);
  } finally {
    proc.kill();
  }
}
