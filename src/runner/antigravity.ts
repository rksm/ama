// The adapter of Antigravity: one `agy acp` per agent, which speaks the Agent
// Client Protocol (ACP v1), JSON-RPC 2.0 as lines on stdin and stdout, with
// one session. BRIEF.org, "The Antigravity adapter", is the spec, and
// docs/antigravity/E1.org holds the protocol's facts.

import { homedir } from "node:os";
import { join } from "node:path";
import { errorMessage } from "../shared/errors.ts";
import type {
  Adapter,
  AdapterOptions,
  HarnessRequest,
  Prompt,
  Settings,
} from "./adapter.ts";
import { INSTRUCTIONS, skillsDir } from "./skills.ts";

/**
 * The mode that asks nothing, which a new agent gets by default. ACP has
 * none, so in it the adapter allows each request itself.
 */
export const ANTIGRAVITY_ASKS_NOTHING = "skip-permissions";

/** The modes of an Antigravity agent: Antigravity's own, and the one that asks nothing. */
export const ANTIGRAVITY_MODES = [
  "default",
  "accept-edits",
  "auto",
  "plan",
  ANTIGRAVITY_ASKS_NOTHING,
];

// biome-ignore lint/suspicious/noExplicitAny: a JSON-RPC line, read by the fields that the adapter needs
type Line = Record<string, any>;

/** A config option of the session, as `session/new` and its updates name it. */
type ConfigOption = {
  id: string;
  currentValue: string;
  options?: { value: string }[];
};

/** The efforts that end agy's model IDs through a model gateway, as its --effort names them. */
const LEVELS = ["low", "medium", "high", "xhigh", "max"];

/** A model ID as its family and the effort that ends it, if one does. */
function splitLevel(id: string): { base: string; level: string | null } {
  const level = LEVELS.find((l) => id.endsWith(`-${l}`)) ?? null;
  return { base: level ? id.slice(0, -level.length - 1) : id, level };
}

/**
 * What to set for a model and an effort, from the session's config options:
 * the option `model`, and the option `thought_level` or null. With a Google
 * sign-in, agy offers families, such as gemini-3.8-flash, and the efforts as
 * `thought_level`. Through a model gateway (AGY_LLM_GATEWAY_URL), it offers
 * IDs that end in their effort, such as gemini-3.8-flash-high, and no
 * `thought_level` (E2). A caller may name either form. Without the options,
 * as after an attach, it sends the names as they are.
 */
export function pickModel(
  model: string,
  effort: string | null,
  configOptions: ConfigOption[],
): { model: string; level: string | null } {
  const values = (id: string) =>
    configOptions.find((o) => o.id === id)?.options?.map((o) => o.value) ?? [];
  const models = values("model");
  if (models.length === 0) return { model, level: effort };
  const { base, level: named } = splitLevel(model);
  const level = effort ?? named;
  if (values("thought_level").length > 0) {
    if (models.includes(model)) return { model, level: effort };
    if (models.includes(base)) return { model: base, level };
  } else {
    // Without an effort, the family's only ID will do.
    const family = models.filter((m) => splitLevel(m).base === base);
    const id =
      [level && `${base}-${level}`, model].find(
        (m) => m && models.includes(m),
      ) ?? (level === null && family.length === 1 ? family[0] : undefined);
    if (id) return { model: id, level: null };
  }
  throw new Error(
    `agy offers no model ${model}${effort ? ` with the effort ${effort}` : ""}: it offers ${models.join(", ")}`,
  );
}

/** The start of each prompt's ID, so that each logic knows a prompt's answer. */
const PROMPT = "prompt-";

export async function startAntigravity(
  options: AdapterOptions,
): Promise<Adapter> {
  const { onEvent, log, attach, from } = options;
  if (from && "history" in from) {
    throw new Error("Antigravity takes no history from another harness yet");
  }
  if (from?.fork) throw new Error("Antigravity cannot fork a conversation");
  // The folder flags are those of `agy acp`, so the profile's arguments
  // come after the subcommand.
  const fixed = [options.command, "acp", ...options.args];
  const child = options.spawn({
    argv: fixed,
    cwd: options.cwd,
    env: options.env,
    fixed,
  });
  const configDir =
    geminiDirFlag(options.args) ??
    join(options.env.HOME || homedir(), ".gemini");

  // The IDs of this logic's requests. Antigravity answers whichever logic is
  // attached, so an answer to an earlier logic's request must find none,
  // but each logic knows a prompt's answer by its start.
  const tag = crypto.randomUUID().slice(0, 8);
  let count = 0;
  const calls = new Map<
    string,
    { resolve: (result: Line) => void; reject: (err: Error) => void }
  >();
  let exited = false;
  let sessionId = from?.conversation.value ?? "";
  /** While a turn runs: a prompt waits for its answer. */
  let running = attach?.working ?? false;
  /**
   * The newest prompt of this logic. A steer is another prompt, which makes
   * Antigravity answer the earlier one at once, so only the newest one's
   * answer ends the turn. Null at an attach, when the earlier logic's
   * prompt may still run.
   */
  let latest: string | null = null;
  /** The permission mode as the record names it. */
  let mode = options.permissionMode;
  /** The permissions that wait for an answer, by Antigravity's ID, with the IDs of their options. */
  const permissions = new Map<string, string[]>();

  function write(line: Line): void {
    if (exited) throw new Error("agy has ended");
    child.write(JSON.stringify({ jsonrpc: "2.0", ...line }));
  }

  /** Sends a request and waits for its result. */
  function call(method: string, params: Line): Promise<Line> {
    const id = `${tag}-${++count}`;
    return new Promise((resolve, reject) => {
      calls.set(id, { resolve, reject });
      try {
        write({ id, method, params });
      } catch (err) {
        calls.delete(id);
        reject(err as Error);
      }
    });
  }

  const reply = (id: unknown, result: Line) => write({ id, result });

  function endTurn() {
    running = false;
    latest = null;
    for (const id of [...permissions.keys()]) dropPermission(id);
    onEvent({ type: "turn-end" });
  }

  function dropPermission(id: string) {
    if (!permissions.delete(id)) return;
    onEvent({ type: "request-gone", harnessId: id });
  }

  function onPromptAnswer(line: Line) {
    if (line.error) {
      onEvent({
        type: "note",
        text: `Antigravity refused a prompt: ${line.error.message}`,
      });
    }
    // Only the newest prompt's answer ends the turn. After an attach, until
    // this logic sends a prompt, the earlier logic's prompt does.
    // lessismore: a reload between a steer and agy's answer to the earlier
    // prompt ends the turn early, and so does an error answer to a steer
    // while the first prompt runs on. Revisit when an agent shows idle
    // while agy works.
    const id = String(line.id);
    if (running && (id === latest || latest === null)) endTurn();
  }

  /**
   * A permission becomes a request whose options are the answers that
   * Antigravity offers. The question's ID holds the options' IDs, which the
   * answer names, so that an attach can answer the request of the record.
   */
  function onPermission(id: string, params: Line) {
    const offered = (params.options ?? []) as Line[];
    if (mode === ANTIGRAVITY_ASKS_NOTHING) {
      const allow =
        offered.find((o) => o.kind === "allow_once") ??
        offered.find((o) => String(o.kind).startsWith("allow"));
      if (allow) {
        return reply(id, {
          outcome: { outcome: "selected", optionId: allow.optionId },
        });
      }
    }
    const tool = (params.toolCall ?? {}) as Line;
    const optionIds = offered.map((o) => String(o.optionId));
    permissions.set(id, optionIds);
    const request: HarnessRequest = {
      kind: "permission",
      harnessId: id,
      question: {
        agent: "antigravity",
        tool: "dialog",
        callId: String(tool.toolCallId ?? id),
        questions: [
          {
            id: JSON.stringify(optionIds),
            header: String(tool.name ?? tool.kind ?? ""),
            question: String(tool.title ?? tool.name ?? "A tool call"),
            options: offered.map((o) => ({
              label: String(o.name ?? o.optionId),
              description: "",
              preview: "",
            })),
            multiSelect: false,
            other: false,
          },
        ],
      },
      endsAt: null,
      endsWithPrompt: false,
    };
    onEvent({ type: "request", request });
  }

  function onUpdate(update: Line) {
    switch (update.sessionUpdate) {
      case "tool_call":
        onEvent({
          type: "call-start",
          call: {
            tool: String(update.name ?? update.kind ?? "tool"),
            title: String(update.title ?? "").slice(0, 200),
            harnessId: String(update.toolCallId),
          },
        });
        if (isDone(update.status)) {
          onEvent({ type: "call-end", harnessId: String(update.toolCallId) });
        }
        return;
      case "tool_call_update":
        if (isDone(update.status)) {
          onEvent({ type: "call-end", harnessId: String(update.toolCallId) });
        }
        return;
      case "usage_update":
        if (
          typeof update.used === "number" &&
          typeof update.size === "number"
        ) {
          onEvent({
            type: "context",
            tokens: update.used,
            window: update.size,
          });
        }
        return;
      // agy writes a failed model call into the reply only, not into the
      // transcript (E2), so a note keeps it for `ama agent read`.
      case "agent_message_chunk": {
        const text = String(update.content?.text ?? "");
        if (/^\s*⚠ request failed/.test(text)) {
          onEvent({ type: "note", text: `agy: ${text.trim()}` });
        }
        return;
      }
      // A config_option_update follows each setting of the adapter's, whose
      // answer names all of them already.
    }
  }

  /**
   * The record's settings from the session's config options: the model as
   * a family and the effort apart, also for a gateway's ID.
   */
  function settingsOf(): Settings {
    const value = (id: string) =>
      configOptions?.find((o) => o.id === id)?.currentValue ?? null;
    const model = value("model");
    const split =
      value("thought_level") === null && model ? splitLevel(model) : null;
    return {
      model: split ? split.base : model,
      effort: split ? split.level : value("thought_level"),
      // Antigravity's mode is "default" while the adapter asks nothing.
      permissionMode: mode === ANTIGRAVITY_ASKS_NOTHING ? mode : value("mode"),
    };
  }

  function onLine(line: Line) {
    if (typeof line.method === "string") {
      if (line.id === undefined) {
        if (line.method === "session/update")
          onUpdate(line.params?.update ?? {});
        return;
      }
      if (line.method === "session/request_permission") {
        return onPermission(String(line.id), line.params ?? {});
      }
      // The client offers no files and no terminal, so nothing else should come.
      write({
        id: line.id,
        error: { code: -32601, message: `the runner has no ${line.method}` },
      });
      onEvent({
        type: "note",
        text: `declined Antigravity's request ${line.method}`,
      });
      return;
    }
    const id = String(line.id ?? "");
    if (id.startsWith(PROMPT)) return onPromptAnswer(line);
    const waiting = calls.get(id);
    if (!waiting) return;
    calls.delete(id);
    if (line.error) {
      const err = new Error(`agy: ${line.error.message}`) as Error & {
        code?: number;
      };
      err.code = line.error.code;
      waiting.reject(err);
    } else {
      waiting.resolve(line.result ?? {});
    }
  }

  const ended = (async () => {
    for await (const { text } of child.lines) {
      // A line of another shape, as from a newer agy, must not end the
      // runner: it takes what it knows and skips the rest.
      try {
        const line = JSON.parse(text);
        if (line && typeof line === "object") onLine(line);
      } catch (err) {
        log(
          `agy: cannot read the line ${text.slice(0, 200)}: ${errorMessage(err)}`,
        );
      }
    }
    exited = true;
    for (const waiting of calls.values()) {
      waiting.reject(new Error("agy has ended"));
    }
    calls.clear();
  })();
  void (async () => {
    for await (const line of child.stderr) log(`agy: ${line}`);
  })();

  /** The session's config options, as agy's newest answer names them. */
  let configOptions: ConfigOption[] | undefined;

  /** Sets the session's config option to the value. */
  async function configure(configId: string, value: string) {
    const result = await call("session/set_config_option", {
      sessionId,
      configId,
      value,
    });
    configOptions = result.configOptions;
  }

  /**
   * Sets the record's settings. A resume in a new process comes back with
   * the default model (E1), so each start sets them again. A model of
   * another family may offer other efforts, so the effort goes after it.
   */
  async function apply({ model, effort, permissionMode }: Settings) {
    if (permissionMode && !ANTIGRAVITY_MODES.includes(permissionMode)) {
      throw new Error(
        `Antigravity has no permission mode ${permissionMode}: its modes are ${ANTIGRAVITY_MODES.join(", ")}`,
      );
    }
    if (model || effort) {
      const name = model ?? settingsOf().model;
      if (!name) throw new Error("agy takes an effort here only with a model");
      const picked = pickModel(name, effort ?? null, configOptions ?? []);
      await configure("model", picked.model);
      if (picked.level) await configure("thought_level", picked.level);
    }
    if (permissionMode) {
      await configure(
        "mode",
        permissionMode === ANTIGRAVITY_ASKS_NOTHING
          ? "default"
          : permissionMode,
      );
      // Only once agy took it, so that a failed switch allows nothing.
      mode = permissionMode;
    }
  }

  if (attach) {
    // A resume would cancel the turn that runs (E1), so the requests come
    // from the record, and the answer of a prompt that runs ends the turn.
    // lessismore: a prompt's answer that the earlier logic took but never
    // handled leaves the agent working. Revisit when an agent stays working
    // after a reload.
    for (const r of attach.requests) {
      const ids = JSON.parse(r.question.questions[0]?.id ?? "[]");
      permissions.set(r.harnessId, Array.isArray(ids) ? ids.map(String) : []);
    }
    // No state event: agy cannot say how it is, and the record holds it.
  } else {
    try {
      await call("initialize", {
        protocolVersion: 1,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
        },
        clientInfo: { name: "all-my-agents", version: "1" },
      });
      const where = { cwd: options.cwd, mcpServers: [] };
      const opened = from
        ? await call("session/resume", { sessionId, ...where })
        : await call("session/new", {
            ...where,
            // Antigravity keeps it with the session, also for a resume (E1).
            _meta: {
              antigravity: { systemPrompt: { append: appended(options.dir) } },
            },
          });
      sessionId = String(opened.sessionId ?? sessionId);
      configOptions = opened.configOptions;
      onEvent({
        type: "conversation",
        conversation: {
          source: "ama:antigravity",
          agent: "antigravity",
          kind: "id",
          value: sessionId,
          configDir,
        },
      });
      await apply(options);
      onEvent({ type: "settings", settings: settingsOf() });
      onEvent({ type: "activity", activity: "idle" });
    } catch (err) {
      child.kill("SIGTERM");
      await ended;
      const { code, signal } = await child.exited;
      // ACP's error for a missing sign-in.
      const signIn =
        (err as { code?: number }).code === -32000
          ? " Sign in once with agy in a terminal on this machine."
          : "";
      throw new Error(
        `agy did not start (exit code ${code}, signal ${signal}): ${errorMessage(err)}.${signIn}`,
      );
    }
  }
  // The exit comes after the last event.
  void ended.then(async () =>
    onEvent({ type: "exit", ...(await child.exited) }),
  );

  async function prompt({ text, images }: Prompt): Promise<void> {
    const blocks: Line[] = [{ type: "text", text }];
    for (const path of images) {
      const file = Bun.file(path);
      blocks.push({
        type: "image",
        mimeType: file.type.split(";")[0],
        data: Buffer.from(await file.arrayBuffer()).toString("base64"),
      });
    }
    // The answer comes at the turn's end, so the call does not wait for it.
    latest = `${PROMPT}${tag}-${++count}`;
    write({
      id: latest,
      method: "session/prompt",
      params: { sessionId, prompt: blocks },
    });
    if (!running) {
      running = true;
      onEvent({ type: "activity", activity: "working" });
    }
  }

  async function interrupt(): Promise<void> {
    write({ method: "session/cancel", params: { sessionId } });
    // ACP asks the client to answer each waiting permission so.
    for (const id of [...permissions.keys()]) {
      reply(id, { outcome: { outcome: "cancelled" } });
      dropPermission(id);
    }
  }

  return {
    prompt,
    // Another prompt during a turn steers it (E1).
    steer: prompt,
    interrupt,
    answer: async (harnessId, answers) => {
      const optionIds = permissions.get(harnessId);
      if (!optionIds) return;
      permissions.delete(harnessId);
      const pick = answers === "chat" ? undefined : answers[0]?.picks[0];
      const optionId = pick === undefined ? undefined : optionIds[pick];
      reply(harnessId, {
        outcome: optionId
          ? { outcome: "selected", optionId }
          : { outcome: "cancelled" },
      });
    },
    set: async (settings) => {
      // A profile's null leaves agy its own mode at a start, but agy has no
      // way back to it.
      if (settings.permissionMode === null) {
        throw new Error(
          `Antigravity has no mode null: its modes are ${ANTIGRAVITY_MODES.join(", ")}`,
        );
      }
      await apply(settings);
      // After an attach, the logic knows the options only from a setting.
      if (configOptions) onEvent({ type: "settings", settings: settingsOf() });
    },
    rewind: async () => {
      throw new Error("Antigravity cannot rewind yet");
    },
    side: async () => {
      throw new Error("Antigravity has no side questions yet");
    },
    stop: async () => {
      const timer = setTimeout(() => child.kill("SIGKILL"), 5000);
      if (running) await interrupt().catch(() => {});
      // agy saves the session at its close, and then ends with its stdin.
      await call("session/close", { sessionId }).catch(() => {});
      child.end();
      await ended;
      clearTimeout(timer);
    },
  };
}

/** Whether a tool call's status says that it ended. An update may name none. */
function isDone(status: unknown): boolean {
  return status === "completed" || status === "failed";
}

/**
 * What the session's system prompt gets on top: the app's instructions, and
 * where the app's skills are. agy takes no folder of skills for one session.
 * lessismore: the session keeps the text of its start, also through a
 * Restart, since a second append adds to the first (E1), so a change of the
 * instructions reaches only new conversations. Revisit when they change in
 * a way that an older conversation must follow.
 */
function appended(dir: string): string {
  const skills = skillsDir(dir);
  return `${INSTRUCTIONS}\n\nThe skills of ama are files. ${skills}/spawn/SKILL.md says how you start another agent and give it a task, and ${skills}/show/SKILL.md how you show a page or a picture in your conversation. Read a skill's file before you use it.`;
}

/**
 * The Gemini folder that a profile's arguments name with --gemini-dir, or
 * null for agy's own, ~/.gemini. The transcripts are in its antigravity-cli
 * folder. config.ts checks that it is absolute.
 * lessismore: a profile's --app-data-dir moves them, and the readers then
 * miss them. Revisit when a profile sets it.
 */
export function geminiDirFlag(args: string[]): string | null {
  for (const [i, arg] of args.entries()) {
    const at = arg.indexOf("=");
    const flag = at < 0 ? arg : arg.slice(0, at);
    if (flag !== "--gemini-dir" && flag !== "--gemini_dir") continue;
    const dir = at < 0 ? args[i + 1] : arg.slice(at + 1);
    if (dir) return dir;
  }
  return null;
}
