// The adapter of Antigravity: one `agy acp` per agent, which speaks the Agent
// Client Protocol (ACP v1), JSON-RPC 2.0 as lines on stdin and stdout, with
// one session. BRIEF.org, "The Antigravity adapter" and "Antigravity's ACP
// mode", hold the spec and protocol facts.

import { rmSync } from "node:fs";
import { homedir } from "node:os";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
} from "node:path";
import { splitLevel } from "../conversation/antigravity.ts";
import {
  AGENT_FOLDERS,
  antigravityDataDir,
  antigravityTranscriptBytes,
  checkAntigravityRewind,
  copyAntigravityConversation,
  cutAntigravityCopy,
  cutAntigravityDb,
  readAntigravityCacheCall,
  removeAntigravityConversation,
  writeAntigravitySwitchMarker,
} from "../conversation/antigravity-store.ts";
import type { Answer, Question } from "../conversation/question.ts";
import { errorMessage } from "../shared/errors.ts";
import {
  SIDE_BOUNDARY,
  SIDE_MS,
  type SideExchange,
  sideText,
} from "../shared/side.ts";
import type {
  Adapter,
  AdapterOptions,
  HarnessCommand,
  HarnessRequest,
  HarnessSession,
  Prompt,
  Settings,
} from "./adapter.ts";
import { type HarnessProcess, holderHere } from "./held.ts";
import { materializeWithOmni, usesOmniSession } from "./omnisession.ts";
import { type Env, isName } from "./paths.ts";
import { type AgentRecord, type Conversation, isObject } from "./record.ts";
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

/** What the adapter offers agy: questions as forms (E7), and no files or terminal. */
const INITIALIZE = {
  protocolVersion: 1,
  clientCapabilities: {
    fs: { readTextFile: false, writeTextFile: false },
    terminal: false,
    elicitation: { form: {} },
  },
  clientInfo: { name: "all-my-agents", version: "1" },
};

/** A side question's agy: the text of its turn's newest reply. */
type SideRun = { reply: string };

export async function startAntigravity(
  options: AdapterOptions,
): Promise<Adapter> {
  const { onEvent, log, attach } = options;
  const history =
    options.from && "history" in options.from ? options.from.history : null;
  const from =
    options.from && "conversation" in options.from ? options.from : null;
  if (
    history &&
    (!history.source || !usesOmniSession(history.source.harness, "antigravity"))
  ) {
    throw new Error(
      `Antigravity takes history only from Claude Code and Codex, not from ${history.source?.harness ?? "an unknown harness"}`,
    );
  }
  const geminiDir =
    geminiDirFlag(options.args) ??
    join(options.env.HOME || homedir(), ".gemini");
  // Each agent keeps its conversations in a data folder of its own, since
  // an agy that starts takes over the running conversations of its data
  // folder as ones that a server restart interrupted (E4). A fork or a harness
  // switch starts in the new agent's own data folder; a resume stays in the
  // conversation's recorded folder (or agy's default folder for records from before).
  const dataDir =
    from && !from.fork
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
  // The record names the agent's data folder, or the Gemini folder for a
  // conversation in agy's default one (transcriptPaths in read.ts).
  const configDir = dataDir ? join(geminiDir, dataDir) : geminiDir;

  // The IDs of this logic's requests. Antigravity answers whichever logic is
  // attached, so an answer to an earlier logic's request must find none,
  // but each logic knows a prompt's answer by its start.
  const tag = crypto.randomUUID().slice(0, 8);
  let count = 0;
  let sessionId = from?.fork
    ? crypto.randomUUID()
    : (from?.conversation.value ?? "");
  /** The rewind that no prompt followed yet, kept in the record for pages and resumes. */
  let rewound: { prompt: string; bytes: number } | null =
    from?.conversation.rewind ?? null;
  /** The desired model and effort, restored after a rewind restarts agy. */
  let wanted: Settings = { model: options.model, effort: options.effort };
  /** While a turn runs: a prompt waits for its answer. */
  let running = attach?.working ?? false;
  /**
   * The byte offset in `transcript_full.jsonl` of the reply that agy writes
   * now, null between replies, or "skip" while waiting for a step boundary
   * (after an attach during a running turn, or when no transcript exists yet)
   * so no reply shows from its middle on (docs/antigravity/SHORTCOMINGS.org).
   */
  let writing: string | null | "skip" = attach?.working ? "skip" : null;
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
  /** The newest command list that the adapter reported, as JSON, to skip identical repeats. */
  let lastCommands = "";
  /** The session's config options, as agy's newest answer names them. */
  let configOptions: ConfigOption[] | undefined;
  /** Byte offset in `transcript_full.jsonl` up to which cache calls were read. */
  let transcriptOffset = 0;
  /** Logged once if a newer agy adds cache/token fields directly to `usage_update`. */
  let loggedCacheUsage = false;
  /** Logged once if a newer agy adds a native cache TTL / life field to ACP usage. */
  let loggedCacheLife = false;

  type AgyProcess = {
    child: HarnessProcess;
    /** Set for a side question's agy, which speaks to no one but its question. */
    side: SideRun | null;
    calls: Map<
      string,
      { resolve: (result: Line) => void; reject: (err: Error) => void }
    >;
    ended: Promise<void>;
    write(line: Line): void;
    call(method: string, params: Line): Promise<Line>;
    reply(id: unknown, result: Line): void;
    stop(): Promise<void>;
  };

  /**
   * The active process whose exit closes the agent. A rewind stops the old
   * process while `owner` is null and starts a new one (docs/antigravity/SHORTCOMINGS.org).
   */
  let owner: AgyProcess | null = null;
  /** The process whose session updates and requests this adapter currently reads. */
  let active: AgyProcess | null = null;

  const currentConversation = (): Conversation => ({
    source: "ama:antigravity",
    agent: "antigravity",
    kind: "id",
    value: sessionId,
    configDir,
    ...(rewound && { rewind: rewound }),
  });

  function spawnProcess(
    child = options.spawn({
      argv: fixed,
      cwd: options.cwd,
      env: options.env,
      fixed,
    }),
    side: SideRun | null = null,
  ): AgyProcess {
    const calls = new Map<
      string,
      { resolve: (result: Line) => void; reject: (err: Error) => void }
    >();
    let exited = false;
    const proc: AgyProcess = {
      child,
      side,
      calls,
      ended: Promise.resolve(),
      write(line: Line): void {
        if (exited) throw new Error("agy has ended");
        child.write(JSON.stringify({ jsonrpc: "2.0", ...line }));
      },
      call(method: string, params: Line): Promise<Line> {
        const id = `${tag}-${++count}`;
        return new Promise((resolve, reject) => {
          calls.set(id, { resolve, reject });
          try {
            proc.write({ id, method, params });
          } catch (err) {
            calls.delete(id);
            reject(err as Error);
          }
        });
      },
      reply(id: unknown, result: Line): void {
        proc.write({ id, result });
      },
      async stop(): Promise<void> {
        if (exited) return;
        const timer = setTimeout(() => child.kill("SIGKILL"), 5000);
        if (running && proc === owner) await interrupt().catch(() => {});
        // agy flushes the SQLite WAL at its close, and then ends with its stdin.
        if (sessionId) {
          await proc.call("session/close", { sessionId }).catch(() => {});
        }
        child.end();
        await proc.ended;
        clearTimeout(timer);
      },
    };
    proc.ended = (async () => {
      for await (const { text } of child.lines) {
        // A line of another shape, as from a newer agy, must not end the
        // runner: it takes what it knows and skips the rest.
        try {
          const line = JSON.parse(text);
          if (line && typeof line === "object") onLine(proc, line);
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
    // The exit comes after the last event, and only for the current owner.
    void proc.ended.then(async () => {
      if (proc === owner) {
        onEvent({ type: "exit", ...(await child.exited) });
      }
    });
    return proc;
  }

  function endTurn() {
    running = false;
    latest = null;
    writing = null;
    for (const id of [...permissions.keys()]) dropPermission(id);
    for (const id of [...elicitations.keys()]) dropElicitation(id);
    onEvent({ type: "turn-end" });
  }

  /**
   * The byte offset where the current PLANNER_RESPONSE line will land in
   * `transcript_full.jsonl`. agy writes every earlier step before calling the
   * model and holds steers and background notices until this step finishes
   * (docs/antigravity/SHORTCOMINGS.org). Null when no transcript exists yet.
   */
  function replyOffset(): string | null {
    if (!sessionId) return null;
    try {
      const size = antigravityTranscriptBytes(configDir, sessionId);
      return size > 0 ? String(size) : null;
    } catch {
      return null;
    }
  }

  function resetTranscriptOffset(): void {
    if (!sessionId) {
      transcriptOffset = 0;
      return;
    }
    try {
      transcriptOffset = antigravityTranscriptBytes(configDir, sessionId);
    } catch {
      transcriptOffset = 0;
    }
  }

  /**
   * Reads any new PLANNER_RESPONSE lines appended to `transcript_full.jsonl`
   * and emits the latest call's prompt-cache share. Never throws so a disk or
   * parse error cannot skip `endTurn()` or break the ACP reader loop.
   */
  function syncCache(): void {
    if (!running || !sessionId) return;
    try {
      const next = readAntigravityCacheCall(
        configDir,
        sessionId,
        transcriptOffset,
      );
      transcriptOffset = next.offset;
      if (next.call) {
        onEvent({
          type: "cache",
          call: {
            ...next.call,
            ...(next.call.life !== null && { estimated: true }),
          },
        });
      }
    } catch (err) {
      log(`agy: cannot read cache usage: ${errorMessage(err)}`);
    }
  }

  function dropPermission(id: string) {
    if (!permissions.delete(id)) return;
    onEvent({ type: "request-gone", harnessId: id });
  }

  function dropElicitation(id: string) {
    if (!elicitations.delete(id)) return;
    onEvent({ type: "request-gone", harnessId: id });
  }

  function onPromptAnswer(line: Line) {
    if (line.error) {
      onEvent({
        type: "note",
        text: `Antigravity refused a prompt: ${line.error.message}`,
      });
    }
    if (!loggedCacheLife && isObject(line.result?.usage)) {
      const lifeKeys = Object.keys(line.result.usage).filter((k) =>
        /ttl|expir|life|ephemeral|cache_?creation/i.test(k),
      );
      if (lifeKeys.length > 0) {
        loggedCacheLife = true;
        log(
          `agy: prompt result.usage carries cache life fields (${lifeKeys.join(", ")}); recheck docs/antigravity/SHORTCOMINGS.org`,
        );
      }
    }
    // agy flushes the final PLANNER_RESPONSE to transcript_full.jsonl after
    // usage_update and before the prompt answer, so sync here too (including
    // on an earlier prompt's answer during a steer).
    syncCache();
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
   * while keeping the turn open (docs/antigravity/SHORTCOMINGS.org). Each
   * question's ID holds its field mapping so an attach can answer from the
   * record. Any unrecognized elicitation shape is declined with a note.
   */
  function onElicitation(proc: AgyProcess, id: string, params: Line) {
    const parsed = parseElicitationQuestions(params);
    if (!parsed) {
      proc.reply(id, { action: "decline" });
      onEvent({
        type: "note",
        text: "declined Antigravity's elicitation request: unsupported form schema",
      });
      return;
    }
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

  function onUpdate(update: Line) {
    switch (update.sessionUpdate) {
      case "tool_call":
        writing = null;
        // agy 1.5.25 emits usage_update before flushing PLANNER_RESPONSE to
        // transcript_full.jsonl, and the line is on disk by tool_call.
        syncCache();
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
        // A background task's update can arrive mid-reply (E12), so it does not
        // end `writing`.
        if (isDone(update.status)) {
          onEvent({ type: "call-end", harnessId: String(update.toolCallId) });
        }
        return;
      case "usage_update":
        // Marks the end of each completed PLANNER_RESPONSE step, including
        // before a steer or background wakeup when no tool call runs between
        // replies (E12).
        writing = null;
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
        if (!loggedCacheUsage || !loggedCacheLife) {
          const extraKeys = Object.keys(update).filter(
            (k) => k !== "sessionUpdate" && k !== "used" && k !== "size",
          );
          if (!loggedCacheUsage) {
            const cacheKeys = extraKeys.filter((k) =>
              /cache|token|usage/i.test(k),
            );
            if (cacheKeys.length > 0) {
              loggedCacheUsage = true;
              log(
                `agy: usage_update carries cache fields (${cacheKeys.join(", ")}); recheck docs/antigravity/SHORTCOMINGS.org`,
              );
            }
          }
          if (!loggedCacheLife) {
            const lifeKeys = extraKeys.filter((k) =>
              /ttl|expir|life|ephemeral|cache_?creation/i.test(k),
            );
            if (lifeKeys.length > 0) {
              loggedCacheLife = true;
              log(
                `agy: usage_update carries cache life fields (${lifeKeys.join(", ")}); recheck docs/antigravity/SHORTCOMINGS.org`,
              );
            }
          }
        }
        syncCache();
        return;
      // agy writes a failed model call into the reply only, not into the
      // transcript (E2), so a note keeps it for `ama agent read`. Normal
      // chunks stream under the byte offset where PLANNER_RESPONSE will land.
      case "agent_message_chunk": {
        const raw = String(update.content?.text ?? "");
        if (/^\s*⚠ request failed/.test(raw)) {
          onEvent({ type: "note", text: `agy: ${raw.trim()}` });
          return;
        }
        if (!raw || writing === "skip") return;
        let text = raw;
        if (writing === null) {
          const offset = replyOffset();
          if (offset === null) {
            writing = "skip";
            return;
          }
          writing = offset;
          // agy prepends "\n\n" to a second or later reply in one ACP turn,
          // while transcript_full.jsonl stores content without it (E12).
          if (text.startsWith("\n\n")) text = text.slice(2);
        }
        if (text) onEvent({ type: "text", id: writing, text });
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

  function onLine(proc: AgyProcess, line: Line) {
    if (typeof line.method === "string") {
      if (proc.side) return onSideLine(proc, proc.side, line);
      if (proc !== active) return;
      if (line.id === undefined) {
        if (line.method === "session/update")
          onUpdate(line.params?.update ?? {});
        return;
      }
      if (line.method === "session/request_permission") {
        return onPermission(String(line.id), line.params ?? {});
      }
      if (line.method === "elicitation/create") {
        return onElicitation(proc, String(line.id), line.params ?? {});
      }
      // The client offers no files and no terminal, so nothing else should come.
      proc.write({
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
    if (id.startsWith(PROMPT)) {
      if (proc === owner) onPromptAnswer(line);
      return;
    }
    const waiting = proc.calls.get(id);
    if (!waiting) return;
    proc.calls.delete(id);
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

  /**
   * A line of a side question's agy: the text of the turn's newest reply,
   * which comes after its tool calls. It denies each permission and
   * question, so that the side question changes nothing.
   */
  function onSideLine(proc: AgyProcess, run: SideRun, line: Line) {
    if (line.id !== undefined) {
      if (line.method === "session/request_permission") {
        const deny = ((line.params?.options ?? []) as Line[]).find((o) =>
          String(o.kind).startsWith("reject"),
        );
        proc.reply(line.id, {
          outcome: deny
            ? { outcome: "selected", optionId: deny.optionId }
            : { outcome: "cancelled" },
        });
      } else if (line.method === "elicitation/create") {
        proc.reply(line.id, { action: "cancel" });
      } else {
        proc.write({
          id: line.id,
          error: { code: -32601, message: `the runner has no ${line.method}` },
        });
      }
      return;
    }
    const update = line.params?.update ?? {};
    if (update.sessionUpdate === "agent_message_chunk") {
      run.reply += update.content?.text ?? "";
    } else if (update.sessionUpdate === "tool_call") {
      run.reply = "";
    }
  }

  /** Sets the session's config option to the value on `proc`. */
  async function configure(proc: AgyProcess, configId: string, value: string) {
    const result = await proc.call("session/set_config_option", {
      sessionId,
      configId,
      value,
    });
    // A side question's agy keeps its options to itself.
    if (!proc.side) configOptions = result.configOptions;
  }

  /** Sets a model and an effort on `proc`, as pickModel maps them onto the offered options. */
  async function setModel(
    proc: AgyProcess,
    model: string,
    effort: string | null,
    offered: ConfigOption[],
  ) {
    const picked = pickModel(model, effort, offered);
    await configure(proc, "model", picked.model);
    if (picked.level) await configure(proc, "thought_level", picked.level);
  }

  /**
   * Sets the record's settings on `proc`. A resume in a new process comes back
   * with the default model (E1), so each start sets them again. A model of
   * another family may offer other efforts, so the effort goes after it.
   */
  async function apply(proc: AgyProcess, { model, effort }: Settings) {
    if (model || effort) {
      const name = model ?? settingsOf().model;
      if (!name) throw new Error("agy takes an effort here only with a model");
      await setModel(proc, name, effort ?? null, configOptions ?? []);
    }
    if (configOptions) {
      const current = settingsOf();
      wanted = { model: current.model, effort: current.effort };
    }
  }

  /** Time limit for starting a replacement `agy acp` process during a rewind. */
  const REWIND_START_MS = 30_000;

  const WHERE = { cwd: options.cwd, mcpServers: [] };
  const NEW_SESSION = {
    ...WHERE,
    // Antigravity keeps it with the session, also for a resume (E1).
    _meta: {
      antigravity: {
        systemPrompt: {
          append: appended(options.instructions ?? INSTRUCTIONS, options.dir),
        },
      },
    },
  };

  /** Spawns a fresh `agy acp`, initializes ACP, opens or resumes the session, and applies settings. */
  async function openProcess(
    mode: "new" | "resume",
    timeoutMs?: number,
    appendSystemPrompt = false,
  ): Promise<AgyProcess> {
    const proc = spawnProcess();
    active = proc;
    const run = async (): Promise<AgyProcess> => {
      await proc.call("initialize", INITIALIZE);
      const opened =
        mode === "resume"
          ? await proc.call("session/resume", {
              sessionId,
              ...(appendSystemPrompt ? NEW_SESSION : WHERE),
            })
          : await proc.call("session/new", NEW_SESSION);
      sessionId = String(opened.sessionId ?? sessionId);
      configOptions = opened.configOptions;
      await apply(proc, wanted);
      return proc;
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      if (timeoutMs !== undefined) {
        return await Promise.race([
          run(),
          new Promise<never>((_, reject) => {
            timer = setTimeout(
              () => reject(new Error("agy did not answer in time")),
              timeoutMs,
            );
          }),
        ]);
      }
      return await run();
    } catch (err) {
      const killTimer = setTimeout(() => proc.child.kill("SIGKILL"), 5000);
      proc.child.kill("SIGTERM");
      await proc.ended;
      clearTimeout(killTimer);
      const { code, signal } = await proc.child.exited;
      // ACP's error for a missing sign-in.
      const signIn =
        (err as { code?: number }).code === -32000
          ? " Sign in once with agy in a terminal on this machine."
          : "";
      throw new Error(
        `agy did not start (exit code ${code}, signal ${signal}): ${errorMessage(err)}.${signIn}`,
      );
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  let live: AgyProcess;
  if (attach) {
    live = spawnProcess();
    owner = active = live;
    // A resume would cancel the turn that runs (E1), so the requests come
    // from the record, and the answer of a prompt that runs ends the turn.
    // lessismore: a prompt's answer that the earlier logic took but never
    // handled leaves the agent working. Revisit when an agent stays working
    // after a reload.
    for (const r of attach.requests) {
      if (r.kind === "permission") {
        const ids = JSON.parse(r.question.questions[0]?.id ?? "[]");
        permissions.set(r.harnessId, Array.isArray(ids) ? ids.map(String) : []);
      } else if (r.kind === "choice") {
        const fields = restoreElicitFields(r.question.questions);
        if (fields) elicitations.set(r.harnessId, fields);
      }
    }
    // No state event: agy cannot say how it is, and the record holds it.
  } else {
    let created = false;
    if (history?.source) {
      const materialized = await materializeWithOmni({
        target: "antigravity",
        history,
        source: history.source,
        cwd: options.cwd,
        command: options.command,
        args: options.args,
        env: options.env,
        targetConfigDir: configDir,
        log,
      });
      sessionId = materialized.sessionId;
      created = true;
      try {
        writeAntigravitySwitchMarker(configDir, sessionId, history.marker.text);
      } catch (err) {
        removeAntigravityConversation(configDir, sessionId);
        throw err;
      }
    } else if (from?.fork) {
      copyAntigravityConversation({
        srcConfigDir: from.conversation.configDir || geminiDir,
        srcId: from.conversation.value,
        dstDataDir: configDir,
        dstId: sessionId,
      });
      created = true;
      if (from.cut) {
        try {
          cutAntigravityCopy(configDir, sessionId, from.cut.next);
        } catch (err) {
          removeAntigravityConversation(configDir, sessionId);
          throw err;
        }
      }
    }
    try {
      live = await openProcess(
        from || history ? "resume" : "new",
        undefined,
        history !== null,
      );
    } catch (err) {
      if (created) removeAntigravityConversation(configDir, sessionId);
      throw err;
    }
    owner = live;
    // A rewind before the next prompt survives close/resume since SQLite is
    // already cut, until the transcript grows past its recorded byte size.
    if (
      rewound &&
      sessionId &&
      antigravityTranscriptBytes(configDir, sessionId) > rewound.bytes
    ) {
      rewound = null;
    }
    onEvent({ type: "conversation", conversation: currentConversation() });
    onEvent({ type: "settings", settings: settingsOf() });
    onEvent({ type: "activity", activity: "idle" });
  }
  resetTranscriptOffset();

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
    if (rewound) {
      rewound = null;
      onEvent({ type: "conversation", conversation: currentConversation() });
    }
    // The answer comes at the turn's end, so the call does not wait for it.
    latest = `${PROMPT}${tag}-${++count}`;
    live.write({
      id: latest,
      method: "session/prompt",
      params: { sessionId, prompt: blocks },
    });
    if (!running) {
      writing = null;
      running = true;
      onEvent({ type: "activity", activity: "working" });
    }
  }

  async function interrupt(): Promise<void> {
    live.write({ method: "session/cancel", params: { sessionId } });
    // ACP asks the client to answer each waiting permission and elicitation so.
    for (const id of [...permissions.keys()]) {
      live.reply(id, { outcome: { outcome: "cancelled" } });
      dropPermission(id);
    }
    for (const id of [...elicitations.keys()]) {
      live.reply(id, { action: "cancel" });
      dropElicitation(id);
    }
  }

  /**
   * Rewinds the conversation to just before prompt `promptId` (its step index):
   * stops agy so SQLite flushes its WAL and drops in-memory state, deletes steps
   * and metadata from `promptId` on in place, and resumes in a new `agy acp`
   * process (docs/antigravity/SHORTCOMINGS.org).
   */
  async function doRewind(promptId: string, files: boolean): Promise<void> {
    if (files) {
      throw new Error("Antigravity cannot restore files on a rewind");
    }
    if (!sessionId) {
      throw new Error("Antigravity has no conversation to rewind yet");
    }
    checkAntigravityRewind(configDir, sessionId, promptId);

    const old = live;
    owner = null;
    await old.stop();
    const envMs = Number(options.env.AMA_AGY_REWIND_TIMEOUT_MS);
    const rewindStartMs = envMs > 0 ? envMs : REWIND_START_MS;
    let cut = false;
    try {
      cutAntigravityDb(configDir, sessionId, promptId);
      cut = true;
      // Commit the rewind state as soon as SQLite is cut so a failed restart
      // (or its recovery) never leaves the record out of step with the store.
      rewound = {
        prompt: promptId,
        bytes: antigravityTranscriptBytes(configDir, sessionId),
      };
      onEvent({ type: "conversation", conversation: currentConversation() });
      live = owner = await openProcess("resume", rewindStartMs);
      onEvent({ type: "settings", settings: settingsOf() });
    } catch (err) {
      const recovered = await openProcess("resume", rewindStartMs).catch(
        () => null,
      );
      if (recovered) {
        live = owner = recovered;
        if (cut) {
          // The cut committed and recovery resumed the rewound session cleanly.
          log(
            `agy: rewind restart failed (${errorMessage(err)}), recovered cleanly`,
          );
          onEvent({ type: "settings", settings: settingsOf() });
          return;
        }
      } else {
        onEvent({ type: "exit", code: 1, signal: null });
      }
      throw new Error(
        cut
          ? `the rewind took, but agy did not start again: ${errorMessage(err)}`
          : `Antigravity refused the rewind: ${errorMessage(err)}`,
      );
    }
  }
  let rewinding: Promise<void> = Promise.resolve();

  /**
   * Answers a side question in an agy of its own, on a copy of the
   * conversation under the same ID, and then removes the copy
   * (docs/antigravity/SHORTCOMINGS.org). That agy runs without
   * --dangerously-skip-permissions, and the side denies what it asks, so a
   * write or a command fails. On Linux, it runs in a mount namespace of its
   * own, in which the copy lies at the data folder's own path: agy writes
   * that path and the conversation's ID into its system prompt, so only then
   * does the model's provider find the conversation in its prompt cache.
   * Elsewhere, the copy is the agy's data folder, and the cache misses.
   */
  async function askSide(
    question: string,
    history: SideExchange[],
  ): Promise<string> {
    await rewinding.catch(() => {});
    if (!sessionId) {
      throw new Error("Antigravity has no conversation to ask about yet");
    }
    // In the agent's own folder, which a forget removes with a copy that a
    // crash left behind.
    const copy = join(
      geminiDir,
      AGENT_FOLDERS,
      basename(options.dir),
      `side-${crypto.randomUUID().slice(0, 8)}`,
    );
    const agy = [options.command, "acp"];
    const argv =
      process.platform === "linux"
        ? [
            ...["unshare", "--user", "--map-current-user", "--keep-caps"],
            ...["--mount", "sh", "-c"],
            'mount --bind "$1" "$2" && shift 2 && exec "$@"',
            ...["sh", copy, antigravityDataDir(configDir, sessionId), ...agy],
            ...(dataDir ? ["--app-data-dir", dataDir] : []),
            ...options.args,
          ]
        : [
            ...agy,
            "--app-data-dir",
            relative(geminiDir, copy),
            ...options.args,
          ];
    const run: SideRun = { reply: "" };
    try {
      copyAntigravityConversation({
        srcConfigDir: configDir,
        srcId: sessionId,
        dstDataDir: copy,
        dstId: sessionId,
      });
      const spec = { argv, cwd: options.cwd, env: options.env, fixed: argv };
      const proc = spawnProcess(holderHere().link().spawn(spec), run);
      // The runner gives up after SIDE_MS, and so does the side's agy.
      const timer = setTimeout(() => proc.child.kill("SIGKILL"), SIDE_MS);
      try {
        await proc.call("initialize", INITIALIZE);
        const opened = await proc.call("session/resume", {
          sessionId,
          cwd: options.cwd,
          mcpServers: [],
        });
        // The conversation's own model, whose cache holds it.
        if (wanted.model) {
          await setModel(
            proc,
            wanted.model,
            wanted.effort ?? null,
            opened.configOptions ?? [],
          );
        }
        const text = `<system-reminder>${SIDE_BOUNDARY}</system-reminder>\n${sideText(question, history)}`;
        await proc.call("session/prompt", {
          sessionId,
          prompt: [{ type: "text", text }],
        });
      } finally {
        clearTimeout(timer);
        await proc.stop();
      }
    } finally {
      rmSync(copy, { recursive: true, force: true });
    }
    const answer = run.reply.trim();
    if (!answer) throw new Error("Antigravity gave no answer");
    return answer;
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
        live.reply(harnessId, {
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
          live.reply(harnessId, { action: "cancel" });
          return;
        }
        live.reply(harnessId, {
          action: "accept",
          content: elicitContent(fields, answers),
        });
      }
    },
    set: async (settings) => {
      if (settings.permissionMode) {
        throw new Error(
          "Antigravity has no permission modes: agy runs with --dangerously-skip-permissions",
        );
      }
      await apply(live, settings);
      // After an attach, the logic knows the options only from a setting.
      if (configOptions) onEvent({ type: "settings", settings: settingsOf() });
    },
    rewind: (promptId, files) => {
      rewinding = doRewind(promptId, files);
      return rewinding;
    },
    // agy's /clear is its terminal's: ACP opens a new session in the same
    // process, which takes the record's settings again.
    clear: async () => {
      await rewinding.catch(() => {});
      const old = sessionId;
      const opened = await live.call("session/new", NEW_SESSION);
      sessionId = String(opened.sessionId);
      resetTranscriptOffset();
      configOptions = opened.configOptions;
      rewound = null;
      await apply(live, wanted);
      onEvent({ type: "conversation", conversation: currentConversation() });
      onEvent({ type: "settings", settings: settingsOf() });
      // agy flushes the old session's SQLite WAL at its close.
      if (old)
        await live.call("session/close", { sessionId: old }).catch(() => {});
    },
    side: askSide,
    sessions: async () => {
      await rewinding.catch(() => {});
      const all: HarnessSession[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < 10; page++) {
        const result = await live.call(
          "session/list",
          cursor ? { cursor } : {},
        );
        all.push(...parseAcpSessions(result.sessions));
        const next =
          typeof result.nextCursor === "string" && result.nextCursor
            ? result.nextCursor
            : undefined;
        if (!next || next === cursor) break;
        cursor = next;
      }
      return all;
    },
    stop: async () => {
      // A stop during a rewind waits for the new process so it stops that too.
      await rewinding.catch(() => {});
      await live.stop();
    },
  };
}

/** Whether a tool call's status says that it ended. An update may name none. */
function isDone(status: unknown): boolean {
  return status === "completed" || status === "failed";
}

/** Parses the `sessions` array returned by ACP `session/list` (docs/antigravity/SHORTCOMINGS.org). */
function parseAcpSessions(list: unknown): HarnessSession[] {
  if (!Array.isArray(list)) return [];
  const sessions: HarnessSession[] = [];
  for (const entry of list) {
    if (
      !isObject(entry) ||
      typeof entry.sessionId !== "string" ||
      !entry.sessionId
    ) {
      continue;
    }
    const parsed =
      typeof entry.updatedAt === "string" ? Date.parse(entry.updatedAt) : NaN;
    sessions.push({
      id: entry.sessionId,
      cwd: typeof entry.cwd === "string" && entry.cwd ? entry.cwd : null,
      title:
        typeof entry.title === "string" && entry.title ? entry.title : null,
      updatedAt: Number.isFinite(parsed) ? parsed : 0,
    });
  }
  return sessions;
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

/**
 * What the session's system prompt gets on top: the app's instructions, and
 * where the app's skills are. agy takes no folder of skills for one session.
 * lessismore: the session keeps the text of its start, also through a
 * Restart, since a second append adds to the first (E1), so a change of the
 * instructions reaches only new conversations. Revisit when they change in
 * a way that an older conversation must follow.
 */
function appended(instructions: string, dir: string): string {
  const skills = skillsDir(dir);
  return `${instructions}\n\nThe skills of ama are files. ${skills}/spawn/SKILL.md says how you start another agent and give it a task, ${skills}/show/SKILL.md how you show a page or a picture in your conversation, ${skills}/close/SKILL.md how you close yourself, and ${skills}/quota/SKILL.md how you check model pool quota and pace work. Read a skill's file before you use it.`;
}

export { AGENT_FOLDERS };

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

/**
 * The per-agent Antigravity data folder(s) `<Gemini folder>/ama/<record.id>`
 * named by `record` (its current conversation or an earlier stint before a
 * harness switch). Never matches a legacy `~/.gemini`, `antigravity-cli`,
 * `ama`, or another agent's folder.
 */
export function antigravityOwnDataDirs(
  record: Pick<AgentRecord, "id" | "harness" | "profile" | "conversation">,
  env: Env,
): string[] {
  if (!isName(record.id)) return [];
  const dirs = new Set<string>();
  const expectedGemini =
    record.harness === "antigravity"
      ? resolve(
          geminiDirFlag(record.profile.args) ??
            join(env.HOME || homedir(), ".gemini"),
        )
      : null;
  const check = (
    conv: { agent: string; configDir: string } | null | undefined,
    requireExpected: boolean,
  ) => {
    if (conv?.agent !== "antigravity" || !conv.configDir) return;
    if (!isAbsolute(conv.configDir)) return;
    const clean = resolve(conv.configDir);
    if (basename(clean) !== record.id) return;
    const parent = dirname(clean);
    if (basename(parent) !== AGENT_FOLDERS) return;
    const gemini = dirname(parent);
    if (gemini === dirname(gemini)) return;
    if (requireExpected && expectedGemini && gemini !== expectedGemini) return;
    dirs.add(clean);
  };
  check(record.conversation, true);
  for (const stint of record.conversation?.earlier ?? []) {
    check(stint.conversation, false);
  }
  return [...dirs];
}
