// The model switch of the conversation page:
//
// - GET  /api/agents/<machine>/<pane>/models: the models that the agent's
//   program offers, each with its efforts, and the model and effort that the
//   agent's transcript names last (ModelsAnswer)
// - POST /api/agents/<machine>/<pane>/model {model, effort}: switch the idle
//   agent to a model and effort from that list
//
// The program lists its own models, on the agent's machine, as an app that
// drives it would. T3 Code asks the same way. Claude Code answers the
// `initialize` request of its SDK protocol, Codex's app-server answers
// `model/list`, and Pi's RPC mode answers `get_available_models`. None of them
// gets a prompt, so no request reaches a model. The server keeps each list
// for CACHE_MS per machine and program.
//
// A switch types the program's own slash commands, as Robert would. Claude
// Code saves the model and the effort as its default for new sessions, as its
// own picker does. Codex and Pi switch the session only. See BRIEF.org,
// "Agent actions".

import { type ModelSetting, readModel } from "../conversation/model.ts";
import { runScript, type Ssh } from "../conversation/read.ts";
import { errorMessage, type Target } from "../herdr/client.ts";
import { type ActionClient, findAgent } from "./actions.ts";
import { errorResponse } from "./checks.ts";
import type { AgentView, Store } from "./state.ts";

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
}

/** The answer of GET models. */
export interface ModelsAnswer {
  program: Program;
  current: ModelSetting;
  models: ModelChoice[];
}

/** Lists a program's models on a machine. Tests pass a fake. */
export type ModelLister = (
  program: Program,
  target: Target,
) => Promise<ModelChoice[]>;

/** The programs whose model the dashboard switches, with how to ask each for its models. */
const PROBES = {
  claude: claudeModels,
  codex: codexModels,
  pi: piModels,
};
export type Program = keyof typeof PROBES;

const CACHE_MS = 10 * 60_000;
/** The longest a program may take to list its models. Claude and Pi take about a second. */
const PROBE_MS = 20_000;
/**
 * Herdr answers a prompt once it pressed Enter. The program may still be
 * busy with the command then, so the next one waits a little.
 */
const COMMAND_PAUSE_MS = 500;
/** A model or an effort goes into a command line, so it must be one word. */
const WORD = /^\S{1,200}$/;

const cache = new Map<string, { at: number; models: Promise<ModelChoice[]> }>();

/** Lists a program's models on the target's machine, or answers the list from up to CACHE_MS ago. */
export function listModels(
  program: Program,
  target: Target,
): Promise<ModelChoice[]> {
  const key = `${target.id} ${program}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.models;
  const models = PROBES[program](target.ssh).then((all) =>
    all.filter((m) => WORD.test(m.id) && m.efforts.every((e) => WORD.test(e))),
  );
  cache.set(key, { at: Date.now(), models });
  models.catch(() => {
    if (cache.get(key)?.models === models) cache.delete(key);
  });
  return models;
}

/** The slash commands that switch a program to a model and an effort. */
export function switchCommands(
  program: Program,
  model: string,
  effort: string | null,
): string[] {
  switch (program) {
    case "claude":
      return [`/model ${model}`, ...(effort ? [`/effort ${effort}`] : [])];
    case "codex":
      return [
        effort ? `/model ${model} --reasoning=${effort}` : `/model ${model}`,
      ];
    case "pi":
      return [`/model ${model}`, ...(effort ? [`/thinking ${effort}`] : [])];
  }
}

/** Handles GET models. The caller has checked the request's Host. */
export async function answerModels(
  req: Request,
  server: { timeout(req: Request, seconds: number): void },
  path: { machine: string; pane: string },
  store: Store,
  targets: Target[],
  list: ModelLister,
): Promise<Response> {
  if (req.method !== "GET") return errorResponse(405, "use GET");
  const found = programOf(path, store, targets);
  if (found instanceof Response) return found;
  const { target, agent, program } = found;
  // A first list over SSH can outlast Bun's 10 s limit for a request without traffic.
  server.timeout(req, 0);
  try {
    const [models, current] = await Promise.all([
      list(program, target),
      readModel(agent.herdr, target.ssh),
    ]);
    return Response.json({ program, current, models } satisfies ModelsAnswer);
  } catch (err) {
    return errorResponse(502, errorMessage(err));
  }
}

/** Handles POST model {model, effort}. The caller has checked the request's Host and Origin. */
export async function switchModel(
  req: Request,
  server: { timeout(req: Request, seconds: number): void },
  path: { machine: string; pane: string },
  store: Store,
  targets: Target[],
  client: ActionClient,
  list: ModelLister,
): Promise<Response> {
  const found = programOf(path, store, targets);
  if (found instanceof Response) return found;
  const { target, agent, program } = found;
  const body = await req.json().catch(() => undefined);
  if (typeof body?.model !== "string") {
    return errorResponse(400, "model must be the ID of a model");
  }
  // Checked against the model's efforts below.
  const effort = body.effort ?? null;
  // A program may take a slash command during a turn as a prompt.
  const status = agent.herdr.agent_status;
  if (status !== "idle" && status !== "done") {
    return errorResponse(
      409,
      `the agent is ${status}: switch its model while it waits for a prompt`,
    );
  }
  server.timeout(req, 0);
  try {
    // The list holds only IDs and efforts that are one word each.
    const choice = (await list(program, target)).find(
      (m) => m.id === body.model,
    );
    if (!choice) {
      return errorResponse(400, `${program} offers no model ${body.model}`);
    }
    const fits = choice.efforts.length
      ? choice.efforts.includes(effort)
      : effort === null;
    if (!fits) {
      return errorResponse(
        400,
        choice.efforts.length === 0
          ? `${choice.id} takes no effort`
          : `the effort of ${choice.id} must be one of ${choice.efforts.join(", ")}`,
      );
    }
    const commands = switchCommands(program, choice.id, effort);
    for (const [i, command] of commands.entries()) {
      if (i > 0) await Bun.sleep(COMMAND_PAUSE_MS);
      await client.promptAgent(target, agent.herdr.pane_id, command);
    }
    return Response.json({ commands });
  } catch (err) {
    return errorResponse(502, errorMessage(err));
  }
}

/** The listed agent at `path` and its program, or the error answer. */
function programOf(
  path: { machine: string; pane: string },
  store: Store,
  targets: Target[],
): { target: Target; agent: AgentView; program: Program } | Response {
  const found = findAgent(path, store, targets);
  if (!found) return errorResponse(404, "no such agent");
  const program = found.agent.herdr.agent ?? "";
  if (!Object.hasOwn(PROBES, program)) {
    return errorResponse(
      409,
      `the dashboard switches the model of claude, codex, and pi, not of ${program || "this agent"}`,
    );
  }
  return { ...found, program: program as Program };
}

// ---------------------------------------------------------------------------
// Asking each program

/** Claude Code's flags for a run that only answers `initialize`: no hooks, MCP servers, or saved session. */
const CLAUDE_PROBE = `cd && exec env ENABLE_CLAUDEAI_MCP_SERVERS=false claude -p --input-format stream-json --output-format stream-json --verbose --no-session-persistence --strict-mcp-config --settings '{"disableAllHooks":true}'`;

async function claudeModels(ssh: Ssh): Promise<ModelChoice[]> {
  const request = {
    type: "control_request",
    request_id: "models",
    request: { subtype: "initialize" },
  };
  const reply = await talk("claude", ssh, CLAUDE_PROBE, [request], (line) =>
    line.type === "control_response" &&
    (line.response as { request_id?: string })?.request_id === "models"
      ? (line.response as {
          subtype?: string;
          error?: string;
          response?: { models?: ClaudeModel[] };
        })
      : undefined,
  );
  if (reply.subtype === "error") throw new Error(`claude: ${reply.error}`);
  return claudeChoices(reply.response?.models ?? []);
}

/** A model in Claude Code's answer to `initialize`. */
type ClaudeModel = {
  value: string;
  resolvedModel?: string;
  supportsEffort?: boolean;
  supportedEffortLevels?: string[];
};

export function claudeChoices(models: ClaudeModel[]): ModelChoice[] {
  // "default" names another model of the list.
  return models
    .filter((m) => m.value !== "default")
    .map((m) => ({
      id: m.value,
      model: m.resolvedModel ?? m.value,
      efforts: m.supportsEffort ? (m.supportedEffortLevels ?? []) : [],
      defaultEffort: null,
    }));
}

async function codexModels(ssh: Ssh): Promise<ModelChoice[]> {
  const result = await talk(
    "codex",
    ssh,
    "cd && exec codex app-server",
    [
      {
        id: 1,
        method: "initialize",
        params: { clientInfo: { name: "herdr-dashboard", version: "1" } },
      },
      { method: "initialized" },
      // One page holds them all: Codex offers about ten.
      { id: 2, method: "model/list", params: { limit: 1000 } },
    ],
    (line) => {
      if (line.id !== 1 && line.id !== 2) return undefined;
      const error = line.error as { message?: string } | undefined;
      if (error) throw new Error(`codex: ${error.message}`);
      return line.id === 2
        ? (line.result as { data: CodexModel[] })
        : undefined;
    },
  );
  return codexChoices(result.data);
}

/** A model in the answer of Codex's `model/list`. */
type CodexModel = {
  model: string;
  hidden?: boolean;
  defaultReasoningEffort?: string | null;
  supportedReasoningEfforts?: { reasoningEffort: string }[];
};

export function codexChoices(models: CodexModel[]): ModelChoice[] {
  return models
    .filter((m) => !m.hidden)
    .map((m) => ({
      id: m.model,
      model: m.model,
      efforts: (m.supportedReasoningEfforts ?? []).map(
        (e) => e.reasoningEffort,
      ),
      defaultEffort: m.defaultReasoningEffort ?? null,
    }));
}

async function piModels(ssh: Ssh): Promise<ModelChoice[]> {
  const [models, settings] = await Promise.all([
    talk(
      "pi",
      ssh,
      "cd && exec pi --mode rpc --no-session",
      [{ id: "models", type: "get_available_models" }],
      (line) => {
        if (line.type !== "response" || line.id !== "models") return undefined;
        if (!line.success) throw new Error(`pi: ${line.error}`);
        return (line.data as { models: PiModel[] }).models;
      },
    ),
    // Exits with 1 when the file is missing.
    runScript(
      `cat "\${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}/settings.json"`,
      ssh,
      undefined,
      "reading Pi's settings",
    ),
  ]);
  const enabled = settings === null ? null : JSON.parse(settings).enabledModels;
  return piChoices(models, Array.isArray(enabled) ? enabled : null);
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
 * when it names any, so the list holds only those, in that order.
 *
 * lessismore: an entry must name a model as `<provider>/<id>`, and a
 * project's own .pi/settings.json is left out. Revisit when Robert uses a
 * pattern in enabledModels.
 */
export function piChoices(
  models: PiModel[],
  enabled: string[] | null,
): ModelChoice[] {
  const byId = new Map(models.map((m) => [`${m.provider}/${m.id}`, m]));
  const ids = enabled?.length ? enabled : [...byId.keys()];
  return ids.flatMap((id) => {
    const m = byId.get(id);
    return m
      ? [{ id, model: id, efforts: piLevels(m), defaultEffort: null }]
      : [];
  });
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
 * Runs `command` with sh, here or over SSH, writes `input` to it as JSON
 * lines, and reads its output until `answer` returns a value for a line.
 * Then it stops the command. The input stays open until then, since Codex's
 * app-server ends at the end of its input before it answers.
 */
async function talk<T>(
  program: Program,
  ssh: Ssh,
  command: string,
  input: object[],
  answer: (line: Record<string, unknown>) => T | undefined,
): Promise<T> {
  // A stuck command must not hold the request for good. After a kill, the
  // shared SSH master of a remote machine can keep the pipes open, so every
  // wait races this deadline.
  const deadline = AbortSignal.timeout(PROBE_MS);
  const late = new Promise<never>((_, reject) =>
    deadline.addEventListener("abort", () =>
      reject(
        new Error(
          `${program} took more than ${PROBE_MS / 1000} s to list its models`,
        ),
      ),
    ),
  );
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
  const read = async (): Promise<T> => {
    proc.stdin.write(input.map((line) => `${JSON.stringify(line)}\n`).join(""));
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
        const value = answer(parsed as Record<string, unknown>);
        if (value !== undefined) return value;
      }
    }
    const stderr = await new Response(proc.stderr).text();
    throw new Error(
      `${program} ended without its models: ${stderr.trim().split("\n").slice(-3).join(" ")}`,
    );
  };
  try {
    return await Promise.race([read(), late]);
  } finally {
    proc.kill();
  }
}
