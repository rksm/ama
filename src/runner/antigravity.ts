// The adapter of Antigravity: one `agy acp` per agent, which speaks the Agent
// Client Protocol (ACP v1), JSON-RPC 2.0 as lines on stdin and stdout, with
// one session. BRIEF.org, "The Antigravity adapter", is the spec, and
// docs/antigravity/E1.org holds the protocol's facts.

import { homedir } from "node:os";
import { basename, isAbsolute, join, relative } from "node:path";
import { splitLevel } from "../conversation/antigravity.ts";
import type { Answer, Question } from "../conversation/question.ts";
import { errorMessage } from "../shared/errors.ts";
import type {
  Adapter,
  AdapterOptions,
  HarnessCommand,
  HarnessRequest,
  Prompt,
  Settings,
} from "./adapter.ts";
import { isObject } from "./record.ts";
import { INSTRUCTIONS, skillsDir } from "./skills.ts";

// biome-ignore lint/suspicious/noExplicitAny: a JSON-RPC line, read by the fields that the adapter needs
type Line = Record<string, any>;

/** A config option of the session, as `session/new` and its updates name it. */
type ConfigOption = {
  id: string;
  currentValue: string;
  options?: { value: string }[];
};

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
    if (level && models.includes(`${base}-${level}`)) {
      return { model: `${base}-${level}`, level: null };
    }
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
  const geminiDir =
    geminiDirFlag(options.args) ??
    join(options.env.HOME || homedir(), ".gemini");
  // Each agent keeps its conversations in a data folder of its own, since
  // an agy that starts takes over the running conversations of its data
  // folder as ones that a server restart interrupted (E4). A conversation
  // from before stays in agy's default folder, which its record names.
  const dataDir = from
    ? ownDataDir(geminiDir, from.conversation.configDir)
    : `${AGENT_FOLDERS}/${basename(options.dir)}`;
  // The folder flags are those of `agy acp`, so the profile's arguments
  // come after the subcommand. agy asks nothing, in every mode, for the
  // process's life (E2), so an agent has no permission modes.
  const fixed = [
    options.command,
    "acp",
    "--dangerously-skip-permissions",
    ...(dataDir ? ["--app-data-dir", dataDir] : []),
    ...options.args,
  ];
  const child = options.spawn({
    argv: fixed,
    cwd: options.cwd,
    env: options.env,
    fixed,
  });
  // The record names the agent's data folder, or the Gemini folder for a
  // conversation in agy's default one (transcriptPaths in read.ts).
  const configDir = dataDir ? join(geminiDir, dataDir) : geminiDir;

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
  /** The permissions that wait for an answer, by Antigravity's ID, with the IDs of their options. */
  const permissions = new Map<string, string[]>();
  /** The structured ask_question elicitations that wait for an answer, by Antigravity's ID. */
  const elicitations = new Map<string, ElicitField[]>();
  /**
   * Choice questions that agy fell back to asking in chat (without
   * clientCapabilities.elicitation.form, as in a process started by an older
   * logic), keyed by toolCallId. Answered by the next session/prompt.
   */
  const chatQuestions = new Map<string, Question[]>();
  /** Pending ask_question call in the running turn, used only if agy falls back to chat. */
  let pendingChatAsk: { toolCallId: string; questions: Question[] } | null =
    null;
  /** The newest command list that the adapter reported, as JSON, to skip identical repeats. */
  let lastCommands = "";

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
    pendingChatAsk = null;
    for (const id of [...permissions.keys()]) dropPermission(id);
    for (const id of [...elicitations.keys()]) dropElicitation(id);
    onEvent({ type: "turn-end" });
  }

  function dropPermission(id: string) {
    if (!permissions.delete(id)) return;
    onEvent({ type: "request-gone", harnessId: id });
  }

  function dropElicitation(id: string) {
    if (!elicitations.delete(id)) return;
    onEvent({ type: "request-gone", harnessId: id });
  }

  function dropChatQuestions() {
    for (const id of [...chatQuestions.keys()]) {
      chatQuestions.delete(id);
      onEvent({ type: "request-gone", harnessId: id });
    }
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
    if (running && (id === latest || latest === null)) {
      const chat =
        !line.error && line.result?.stopReason === "end_turn"
          ? pendingChatAsk
          : null;
      pendingChatAsk = null;
      if (chat) askChat(chat.toolCallId, chat.questions);
      endTurn();
    }
  }

  /**
   * A permission becomes a request whose options are the answers that
   * Antigravity offers, should agy ask despite its flag. The question's ID
   * holds the options' IDs, which the answer names, so that an attach can
   * answer the request of the record.
   */
  function onPermission(id: string, params: Line) {
    const offered = (params.options ?? []) as Line[];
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

  /**
   * With clientCapabilities.elicitation.form advertised, agy asks
   * ask_question through an elicitation/create request (q1, q1_other, ...)
   * while keeping the turn open (docs/antigravity/E7-questions.org). Each
   * question's ID holds its field mapping so an attach can answer from the
   * record. Any unrecognized elicitation shape is declined with a note.
   */
  function onElicitation(id: string, params: Line) {
    const parsed = parseElicitationQuestions(params);
    if (!parsed) {
      reply(id, { action: "decline" });
      onEvent({
        type: "note",
        text: "declined Antigravity's elicitation request: unsupported form schema",
      });
      return;
    }
    pendingChatAsk = null;
    elicitations.set(id, parsed.fields);
    const request: HarnessRequest = {
      kind: "choice",
      harnessId: id,
      question: {
        agent: "antigravity",
        tool: "ask_question",
        callId: String(params.toolCallId ?? id),
        questions: parsed.questions,
      },
      endsAt: null,
      endsWithPrompt: false,
    };
    onEvent({ type: "request", request });
  }

  /**
   * Fallback for ask_question when agy runs without elicitation.form (e.g.
   * an agy started by an older runner logic before reload): the turn ended
   * with a pending call, and the next session/prompt answers it.
   */
  function askChat(toolCallId: string, questions: Question[]) {
    chatQuestions.set(toolCallId, questions);
    const request: HarnessRequest = {
      kind: "choice",
      harnessId: toolCallId,
      question: {
        agent: "antigravity",
        tool: "ask_question",
        callId: toolCallId,
        questions,
      },
      endsAt: null,
      endsWithPrompt: true,
    };
    onEvent({ type: "request", request });
  }

  function maybeTrackChatAsk(update: Line) {
    if (update.name !== "ask_question" || update.status !== "pending") return;
    const questions = parseChatQuestions(update.args?.questions);
    if (questions) {
      pendingChatAsk = { toolCallId: String(update.toolCallId), questions };
    }
  }

  function onUpdate(update: Line) {
    switch (update.sessionUpdate) {
      case "tool_call": {
        const callId = String(update.toolCallId);
        onEvent({
          type: "call-start",
          call: {
            tool: String(update.name ?? update.kind ?? "tool"),
            title: String(update.title ?? "").slice(0, 200),
            harnessId: callId,
          },
        });
        if (isDone(update.status)) {
          onEvent({ type: "call-end", harnessId: callId });
        }
        maybeTrackChatAsk(update);
        return;
      }
      case "tool_call_update": {
        const callId = String(update.toolCallId);
        if (isDone(update.status)) {
          if (pendingChatAsk?.toolCallId === callId) pendingChatAsk = null;
          onEvent({ type: "call-end", harnessId: callId });
        } else {
          maybeTrackChatAsk(update);
        }
        return;
      }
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
      case "available_commands_update": {
        if (!Array.isArray(update.availableCommands)) return;
        const seen = new Set<string>();
        const commands: HarnessCommand[] = [];
        for (const entry of update.availableCommands) {
          const item =
            entry && typeof entry === "object" ? (entry as Line) : null;
          if (
            typeof item?.name !== "string" ||
            !item.name ||
            seen.has(item.name)
          ) {
            continue;
          }
          seen.add(item.name);
          commands.push({
            name: item.name,
            description:
              typeof item.description === "string" ? item.description : "",
          });
        }
        const key = JSON.stringify(commands);
        if (key === lastCommands) return;
        lastCommands = key;
        onEvent({ type: "commands", commands });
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
      permissionMode: null,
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
      if (line.method === "elicitation/create") {
        return onElicitation(String(line.id), line.params ?? {});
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
  async function apply({ model, effort }: Settings) {
    if (model || effort) {
      const name = model ?? settingsOf().model;
      if (!name) throw new Error("agy takes an effort here only with a model");
      const picked = pickModel(name, effort ?? null, configOptions ?? []);
      await configure("model", picked.model);
      if (picked.level) await configure("thought_level", picked.level);
    }
  }

  if (attach) {
    // A resume would cancel the turn that runs (E1), so the requests come
    // from the record, and the answer of a prompt that runs ends the turn.
    // lessismore: a prompt's answer that the earlier logic took but never
    // handled leaves the agent working. Revisit when an agent stays working
    // after a reload.
    for (const r of attach.requests) {
      if (r.kind === "permission") {
        const ids = JSON.parse(r.question.questions[0]?.id ?? "[]");
        permissions.set(r.harnessId, Array.isArray(ids) ? ids.map(String) : []);
      } else if (r.kind === "choice" && r.endsWithPrompt) {
        chatQuestions.set(r.harnessId, r.question.questions);
      } else if (r.kind === "choice") {
        const fields = restoreElicitFields(r.question.questions);
        if (fields) elicitations.set(r.harnessId, fields);
      }
    }
    // No state event: agy cannot say how it is, and the record holds it.
  } else {
    try {
      await call("initialize", {
        protocolVersion: 1,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
          elicitation: { form: {} },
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

  async function sendPrompt({ text, images }: Prompt): Promise<void> {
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

  async function prompt(p: Prompt): Promise<void> {
    dropChatQuestions();
    await sendPrompt(p);
  }

  async function interrupt(): Promise<void> {
    write({ method: "session/cancel", params: { sessionId } });
    // ACP asks the client to answer each waiting permission and elicitation so.
    for (const id of [...permissions.keys()]) {
      reply(id, { outcome: { outcome: "cancelled" } });
      dropPermission(id);
    }
    for (const id of [...elicitations.keys()]) {
      reply(id, { action: "cancel" });
      dropElicitation(id);
    }
  }

  return {
    prompt,
    // Another prompt during a turn steers it (E1).
    steer: prompt,
    interrupt,
    answer: async (harnessId, answers) => {
      const optionIds = permissions.get(harnessId);
      if (optionIds) {
        permissions.delete(harnessId);
        const pick = answers === "chat" ? undefined : answers[0]?.picks[0];
        const optionId = pick === undefined ? undefined : optionIds[pick];
        reply(harnessId, {
          outcome: optionId
            ? { outcome: "selected", optionId }
            : { outcome: "cancelled" },
        });
        return;
      }
      const fields = elicitations.get(harnessId);
      if (fields) {
        elicitations.delete(harnessId);
        if (answers === "chat") {
          reply(harnessId, { action: "cancel" });
          return;
        }
        reply(harnessId, {
          action: "accept",
          content: elicitContent(fields, answers),
        });
        return;
      }
      const asked = chatQuestions.get(harnessId);
      if (asked) {
        chatQuestions.delete(harnessId);
        if (answers === "chat") return;
        await sendPrompt({
          text: formatChatAnswers(asked, answers),
          images: [],
        });
      }
    },
    set: async (settings) => {
      if (settings.permissionMode) {
        throw new Error(
          "Antigravity has no permission modes: agy runs with --dangerously-skip-permissions",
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

/** One ask_question field in agy's ACP elicitation/create schema. */
type ElicitField = {
  key: string;
  other: string | null;
  values: string[];
  multi: boolean;
};

/**
 * Parses agy's ask_question elicitation/create schema (q1, q1_other, ...) into
 * dashboard questions and their wire mapping, or null if the schema does not
 * match. Each Question.id holds its serialized ElicitField for logic reload.
 */
function parseElicitationQuestions(
  params: Line,
): { questions: Question[]; fields: ElicitField[] } | null {
  if ((params.mode ?? "form") !== "form") return null;
  const schema = params.requestedSchema;
  if (!isObject(schema) || !isObject(schema.properties)) return null;
  const props = schema.properties;
  const numbered: [number, string][] = [];
  for (const key of Object.keys(props)) {
    const match = /^q(\d+)$/.exec(key);
    if (match) numbered.push([Number(match[1]), key]);
  }
  if (numbered.length === 0) return null;
  numbered.sort((a, b) => a[0] - b[0]);
  const allowed = new Set(numbered.flatMap(([, key]) => [key, `${key}_other`]));
  if (!Object.keys(props).every((key) => allowed.has(key))) return null;

  const questions: Question[] = [];
  const fields: ElicitField[] = [];
  for (const [, key] of numbered) {
    const prop = props[key];
    if (!isObject(prop)) return null;
    const multi = prop.type === "array";
    if (!multi && prop.type !== "string") return null;
    const choices = schemaChoices(multi ? prop.items : prop);
    if (!choices) return null;
    const otherKey = `${key}_other`;
    const other = Object.hasOwn(props, otherKey) ? otherKey : null;
    const field: ElicitField = {
      key,
      other,
      values: choices.values,
      multi,
    };
    fields.push(field);
    questions.push({
      id: JSON.stringify(field),
      header: "",
      question: typeof prop.title === "string" && prop.title ? prop.title : key,
      options: choices.labels.map((label) => ({
        label,
        description: "",
        preview: "",
      })),
      multiSelect: multi,
      other: other !== null,
    });
  }
  return { questions, fields };
}

/** Reads {const, title} options from oneOf/anyOf or string enum values. */
function schemaChoices(
  node: unknown,
): { values: string[]; labels: string[] } | null {
  if (!isObject(node)) return null;
  if (
    Array.isArray(node.enum) &&
    node.enum.every((v) => typeof v === "string")
  ) {
    return { values: node.enum, labels: node.enum };
  }
  const list = node.oneOf ?? node.anyOf;
  if (!Array.isArray(list)) return null;
  const values: string[] = [];
  const labels: string[] = [];
  for (const entry of list) {
    if (!isObject(entry) || typeof entry.const !== "string") return null;
    values.push(entry.const);
    labels.push(typeof entry.title === "string" ? entry.title : entry.const);
  }
  return values.length > 0 ? { values, labels } : null;
}

/** Turns the question form's answers into elicitation/create accept content. */
function elicitContent(
  fields: ElicitField[],
  answers: Answer[],
): Record<string, string | string[]> {
  const content: Record<string, string | string[]> = {};
  fields.forEach((f, i) => {
    const a = answers[i];
    if (!a) return;
    if (f.multi) {
      const picked = a.picks.flatMap((p) => {
        const v = f.values[p];
        return v !== undefined ? [v] : [];
      });
      if (picked.length > 0) content[f.key] = picked;
      if (a.text && f.other) content[f.other] = a.text;
    } else if (a.text && f.other) {
      content[f.other] = a.text;
    } else {
      const v = a.picks[0] === undefined ? undefined : f.values[a.picks[0]];
      if (v !== undefined) content[f.key] = v;
    }
  });
  return content;
}

/** Rebuilds elicitation field mappings from a reloaded record's questions. */
function restoreElicitFields(questions: Question[]): ElicitField[] | null {
  const fields: ElicitField[] = [];
  for (const q of questions) {
    try {
      const parsed = JSON.parse(q.id);
      if (
        !isObject(parsed) ||
        typeof parsed.key !== "string" ||
        (parsed.other !== null && typeof parsed.other !== "string") ||
        !Array.isArray(parsed.values) ||
        !parsed.values.every((v) => typeof v === "string") ||
        typeof parsed.multi !== "boolean"
      ) {
        return null;
      }
      fields.push({
        key: parsed.key,
        other: parsed.other,
        values: parsed.values,
        multi: parsed.multi,
      });
    } catch {
      return null;
    }
  }
  return fields.length > 0 ? fields : null;
}

/** Parses ask_question tool args.questions for the chat-fallback path. */
function parseChatQuestions(raw: unknown): Question[] | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const questions: Question[] = [];
  for (const [i, entry] of raw.entries()) {
    if (
      !isObject(entry) ||
      typeof entry.question !== "string" ||
      !entry.question
    ) {
      return null;
    }
    const options = Array.isArray(entry.options)
      ? entry.options.map((o) => ({
          label: String(o),
          description: "",
          preview: "",
        }))
      : [];
    questions.push({
      id: String(i),
      header: "",
      question: entry.question,
      options,
      multiSelect: entry.is_multi_select === true,
      other: true,
    });
  }
  return questions;
}

/** Formats question-form answers as the follow-up prompt text for chat fallback. */
function formatChatAnswers(questions: Question[], answers: Answer[]): string {
  const parts = questions.map((q, i) => {
    const a = answers[i];
    if (!a) return "";
    const labels = a.picks.flatMap((p) => {
      const label = q.options[p]?.label;
      return label !== undefined ? [label] : [];
    });
    if (a.text) labels.push(a.text);
    return labels.join(", ");
  });
  return parts.length === 1
    ? (parts[0] ?? "")
    : parts.map((text, i) => `${i + 1}. ${text}`).join("\n");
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
 * The folder, inside the Gemini folder, of the agents' own data folders,
 * one per agent ID. agy takes a data folder only as a path inside the
 * Gemini folder, and only in `agy acp`, so a terminal's agy cannot open an
 * agent's conversation (E4).
 */
export const AGENT_FOLDERS = "ama";

/**
 * The data folder, inside the Gemini folder, that a record's folder names,
 * or null for a record that names the Gemini folder itself, whose
 * conversation is in agy's default data folder.
 * lessismore: a record of another Gemini folder than the profile's names no
 * folder inside it, and the conversation then cannot resume. Revisit when a
 * profile's --gemini-dir changes.
 */
function ownDataDir(geminiDir: string, recorded: string): string | null {
  const inside = relative(geminiDir, recorded);
  return inside && !inside.startsWith("..") && !isAbsolute(inside)
    ? inside
    : null;
}

/**
 * The Gemini folder that a profile's arguments name with --gemini-dir, or
 * null for agy's own, ~/.gemini. config.ts checks that it is absolute.
 * lessismore: a profile's own --app-data-dir wins over the agent's, and the
 * readers then miss its transcripts. Revisit when a profile sets one.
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
