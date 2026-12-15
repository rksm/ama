// The adapter of Claude Code, through the Agent SDK. It runs one query() with
// a stream of prompts that stays open for the agent's life, and turns the
// SDK's messages into the adapter's events. BRIEF.org, "The Claude
// adapter" and "Claude Code and the Agent SDK", hold the spec and facts.

import { EventEmitter } from "node:events";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import {
  cp,
  mkdir,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { Readable, Writable } from "node:stream";
import type {
  CanUseTool,
  EffortLevel,
  ElicitationResult,
  McpServerStatus,
  OnElicitation,
  Options,
  PermissionMode,
  PermissionResult,
  PermissionUpdate,
  Query,
  SDKMessage,
  SDKUserMessage,
  SpawnedProcess,
  SpawnOptions,
} from "@anthropic-ai/claude-agent-sdk";
import { claudeLife } from "../conversation/cache.ts";
import {
  type ClaudeMessage,
  claudeLines,
  claudeMessages,
  claudeProject,
} from "../conversation/claude-writer.ts";
import { readMarker } from "../conversation/marker.ts";
import { type Answer, pendingQuestion } from "../conversation/question.ts";
import { errorMessage } from "../shared/errors.ts";
import {
  extractMcpIssues,
  type LiveMcpServer,
  type McpServerScope,
} from "../shared/mcp.ts";
import type { SideExchange } from "../shared/side.ts";
import {
  type Adapter,
  type AdapterEvent,
  type AdapterOptions,
  type HarnessRequest,
  type History,
  inTime,
  MERGE_STEP_MS,
  type MergeHistory,
  type Prompt,
  type Settings,
} from "./adapter.ts";
import type { HarnessProcess } from "./held.ts";
import { formQuestions } from "./mcp-form.ts";
import { materializeWithOmni, usesOmniSession } from "./omnisession.ts";
import type { Conversation, Guard, RequestQuestion } from "./record.ts";
import { ownCommandRefusal } from "./routines/sandbox.ts";
import { INSTRUCTIONS, pluginDir } from "./skills.ts";

/** The permission modes of a Claude agent, which are the SDK's. */
export const CLAUDE_MODES = [
  "default",
  "acceptEdits",
  "plan",
  "auto",
  "dontAsk",
  "bypassPermissions",
] as const satisfies readonly PermissionMode[];

/** The mode that asks nothing, which a new agent gets by default. */
export const CLAUDE_MODE_ASKS_NOTHING =
  "bypassPermissions" satisfies PermissionMode;

/**
 * How often, and how far apart, the adapter reads the MCP servers at its
 * start while one still connects: Claude connects them in the background,
 * each within its own timeout. So for up to a minute.
 */
const MCP_PROBES = 12;
const MCP_PROBE_MS = 5000;

/**
 * Runs `start`, the SDK's query(), without the SDK's warning
 * CLAUDE_SDK_CAN_USE_TOOL_SHADOWED. The SDK emits it at each query() that
 * starts in bypassPermissions with a canUseTool, and says the callback will
 * not run. It does run: Claude asks AskUserQuestion through it in that mode,
 * and permissions and ExitPlanMode through it after a switch of mode.
 * Without it, Claude offers none of those tools (E2, again with 2.1.337).
 * query() emits the warning before it returns, so only that call loses it.
 */
function withoutShadowedWarning<T>(start: () => T): T {
  const emitWarning = process.emitWarning;
  process.emitWarning = ((...args: unknown[]) => {
    const options = args[1] as { code?: unknown } | null | undefined;
    if (options?.code === "CLAUDE_SDK_CAN_USE_TOOL_SHADOWED") return;
    Reflect.apply(emitWarning, process, args);
  }) as typeof process.emitWarning;
  try {
    return start();
  } finally {
    process.emitWarning = emitWarning;
  }
}

export async function startClaude(options: AdapterOptions): Promise<Adapter> {
  // Loaded here, since loading it takes about 40 ms, and every ama command
  // imports this module, but only a Claude agent's runner needs the SDK.
  const { query } = await import("@anthropic-ai/claude-agent-sdk");
  const { log, attach, guard } = options;
  const history =
    options.from && "history" in options.from ? options.from.history : null;
  const from =
    options.from && "conversation" in options.from ? options.from : null;
  const env: Record<string, string> = {
    // The prompt cache of the agent's own conversation lives for an hour,
    // not for 5 minutes. Claude Code asks for the hour by itself on a
    // subscription login, but it takes a login through a proxy, as
    // CLIProxyAPI's, for an API key, and then asks for 5 minutes. A pause
    // of 5 to 60 minutes, as a long tool call or a slow answer is, then
    // writes the whole conversation to the cache again (BRIEF.org, "The
    // prompt cache's lifetime"). The profile's or the unit's own value
    // wins. Claude's sub-agents keep their 5 minutes.
    CLAUDE_CODE_PROMPT_CACHE_TTL: "1h",
    ...options.env,
    // A fork's requests name its parent's session in their metadata. A
    // proxy that keeps each session on one account, as CLIProxyAPI does,
    // then keeps the fork on its parent's account, which holds the prompt
    // cache of the history that they share. At an attach, the environment
    // is the running Claude's, which holds the name already.
    ...(from?.fork && {
      CLAUDE_CODE_EXTRA_METADATA: JSON.stringify({
        parent_session_id: from.conversation.value,
      }),
    }),
  };
  const configDir = env.CLAUDE_CONFIG_DIR || join(env.HOME ?? "", ".claude");
  /** Puts the settings file back after an /autocompact (keptFile). */
  let restoreSettings: (() => void) | null = null;
  // A new conversation, a fork, and a history get their ID from here, so
  // that the record names it before the first prompt.
  let current =
    from && !from.fork ? from.conversation.value : crypto.randomUUID();
  /** The rewind that no turn followed yet, which the record keeps for a resume. */
  let rewound = (from && !from.fork && from.conversation.rewind) || null;
  const conversation = (id: string): Conversation => ({
    source: "ama:claude",
    agent: "claude",
    kind: "id",
    value: id,
    configDir,
    ...(rewound && { rewind: rewound }),
  });
  /**
   * The prompt cache's life in seconds that the newest call named by its
   * writes, or at first the one that Claude was asked for.
   */
  let cacheLife: number | null =
    { "1h": 3600, "5m": 300 }[env.CLAUDE_CODE_PROMPT_CACHE_TTL ?? ""] ?? null;
  /** The ID of the newest model call: Claude sends one message per content block, each with the call's usage. */
  let lastCall = "";
  // At an attach the harness has started, and its first events count.
  let started = attach !== null;
  const onEvent = (event: AdapterEvent) => {
    if (started) options.onEvent(event);
  };
  /** The MCP servers' states that the newest init named, as "name=status" words. */
  let mcpSeen = "";
  /** The next read of the MCP servers while one still connects, or null. */
  let mcpTimer: ReturnType<typeof setTimeout> | null = null;
  /** Set by stop(), after which no read of the MCP servers starts. */
  let stopped = false;

  /** The requests that wait on Robert, by the tool call's ID, with what answers each. */
  const waiting = new Map<string, (answers: Answer[] | "chat") => void>();
  /**
   * The asks that wait, by ID. At an attach, Claude can send a request both
   * from the holder's lines and in its answer to the SDK's initialize, and
   * the SDK may ask for each (sdk.d.ts, pending_permission_requests).
   */
  const asking = new Map<string, Promise<unknown>>();
  /**
   * The text of a deny with a reason. It goes in as the next prompt once the
   * turn that the deny stopped has ended, and the turn goes on with it, since
   * Claude ignores an instruction in a deny's message (E2).
   */
  let reason: string | null = null;
  /**
   * The user frames of merges that Claude took and has not answered yet,
   * also of a merge that gave up on one: Claude answers each with an init
   * and a result of no turn, which start and end no turn.
   */
  let owed = 0;
  /** While a merge waits for the answer to a user frame: what the answer calls. */
  let answered: (() => void) | null = null;
  /**
   * Asks Robert, and resolves with what his answer gives Claude, or with
   * `stopped` when the signal aborts first: an interrupt aborts it, and
   * Claude can take a request back too. A late answer then does nothing (E2).
   */
  const ask = <T>(
    id: string,
    signal: AbortSignal,
    kind: HarnessRequest["kind"],
    question: RequestQuestion,
    reply: (answers: Answer[] | "chat") => T,
    stopped: T,
  ): Promise<T> => {
    const known = asking.get(id);
    if (known) return known as Promise<T>;
    const answer = new Promise<T>((resolve) => {
      const gone = () => {
        if (!waiting.delete(id)) return;
        onEvent({ type: "request-gone", harnessId: id });
        resolve(stopped);
      };
      if (signal.aborted) return resolve(stopped);
      signal.addEventListener("abort", gone, { once: true });
      waiting.set(id, (answers) => resolve(reply(answers)));
      onEvent({
        type: "request",
        request: {
          kind,
          harnessId: id,
          question,
          endsAt: null,
          endsWithPrompt: false,
        },
      });
    });
    asking.set(id, answer);
    void answer.finally(() => asking.delete(id));
    return answer;
  };
  const canUseTool: CanUseTool = async (tool, input, context) => {
    // In bypassPermissions, Claude Code still calls canUseTool for built-in
    // safety checks (such as compound `cd … && rm -rf …/*`), besides
    // AskUserQuestion and ExitPlanMode. Without a sandboxed guard, auto-allow
    // those permission prompts so bypassPermissions asks nothing.
    if (
      known.permissionMode === CLAUDE_MODE_ASKS_NOTHING &&
      !guard?.sandbox &&
      tool !== "AskUserQuestion" &&
      tool !== "ExitPlanMode"
    ) {
      return { behavior: "allow", updatedInput: input };
    }
    // A guard marks a routine's run, which never waits for Robert on the
    // words of its own command.
    const refusal = guard ? ownCommandRefusal(tool, input) : null;
    if (refusal) {
      onEvent({
        type: "note",
        text: "declined Claude's question about the run's own ama routine command, whose words the shell splits or expands",
      });
      return { behavior: "deny", message: refusal };
    }
    const asked = askOf(tool, input, context);
    if (!asked) {
      onEvent({
        type: "note",
        text: `declined Claude's ${tool} call, whose input no form shows`,
      });
      return { behavior: "deny", message: "The user cannot see this." };
    }
    const id = context.toolUseID;
    return ask(
      id,
      context.signal,
      asked.kind,
      asked.question,
      (answers) => {
        const reply = asked.reply(answers);
        reason = reply.next ?? null;
        if (reply.result.behavior === "allow") {
          const switched = reply.result.updatedPermissions?.find(
            (p) => p.type === "setMode",
          );
          if (switched?.type === "setMode") {
            report({ permissionMode: switched.mode });
          }
        }
        return reply.result;
      },
      STOP,
    );
  };
  const onElicitation: OnElicitation = async (
    request,
    { signal, requestId },
  ) => {
    const asked = formQuestions(request);
    if (typeof asked === "string") {
      onEvent({
        type: "note",
        text: `declined a form of the MCP server ${request.serverName}: ${asked}`,
      });
      return { action: "decline" };
    }
    const question: RequestQuestion = {
      agent: "claude",
      tool: request.serverName,
      callId: requestId,
      questions: asked.questions,
    };
    // A form offers no "Chat about this", so the runner sends no "chat".
    return ask<ElicitationResult>(
      requestId,
      signal,
      "form",
      question,
      (answers) => asked.reply(answers === "chat" ? [] : answers),
      { action: "cancel" },
    );
  };

  /** The settings as Claude last named them, so that only a change goes to the record. */
  const known: Settings = {
    model: options.model,
    effort: options.effort,
    permissionMode: options.permissionMode,
  };
  function report(settings: Settings) {
    const changed = Object.fromEntries(
      Object.entries(settings).filter(
        ([key, value]) => value && value !== known[key as keyof Settings],
      ),
    );
    if (Object.keys(changed).length === 0) return;
    Object.assign(known, changed);
    onEvent({ type: "settings", settings: changed });
  }

  /** One query, which is one Claude process on one conversation. */
  interface Run {
    q: Query;
    send(prompt: Prompt, priority?: "next"): Promise<void>;
    /** Writes a frame of a merge to Claude's input (merge). */
    frame(frame: object): Promise<void>;
    /**
     * Takes the frames of `uuids` that Claude has not taken out of the
     * inbox, and answers how many of them are user frames.
     */
    forget(uuids: ReadonlySet<string>): number;
    /** Reads the context, the model, and the effort again. */
    readState(): Promise<void>;
    /**
     * Resolves with Claude's answer to the SDK's initialize once Claude has
     * started, or rejects with its reason after it ended.
     */
    ready: Promise<Record<string, unknown>>;
    /** Whether a turn runs. */
    working: boolean;
    /** Ends the query. Resolves when its process has ended. */
    stop(): Promise<void>;
  }
  /**
   * The query whose exit is the agent's. A rewind stops a query and starts
   * another, and the exit of the first, or of a resume that Claude refused,
   * does not close the agent.
   */
  let owner: Run | null = null;

  /** Starts a query, on the conversation that `where` names. */
  function open(where: Partial<Options>): Run {
    // Claude names its background tasks only when they change, and to a
    // query that goes on with the Claude that runs, at once. So the list
    // starts empty with each query. The runner empties it for a new harness.
    onEvent({ type: "background", tasks: [] });
    // A new Claude owes no answer to the frames of a merge.
    owed = 0;
    // The prompts, as the SDK reads them. Each one is taken once the SDK asks
    // for the next one, which it does after it wrote this one to Claude's
    // stdin. One that Claude never took fails, so that the runner keeps it in
    // the queue.
    type Item = {
      // A frame of a merge can be an assistant message too (merge).
      message: SDKUserMessage;
      taken: () => void;
      failed: (err: Error) => void;
    };
    const inbox: Item[] = [];
    let handing: Item | null = null;
    let wake = () => {};
    let ended = false;
    async function* prompts(): AsyncGenerator<SDKUserMessage> {
      for (;;) {
        const next = inbox.shift();
        if (next) {
          handing = next;
          yield next.message;
          handing = null;
          next.taken();
        } else if (ended) {
          return;
        } else {
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
        }
      }
    }
    /** Ends the prompts, and fails those that Claude has not taken. */
    function endPrompts() {
      ended = true;
      wake();
      for (const item of [handing, ...inbox.splice(0)]) {
        item?.failed(new Error("Claude has ended"));
      }
      handing = null;
    }
    async function frame(message: object) {
      if (ended) throw new Error("Claude has ended");
      await new Promise<void>((taken, failed) => {
        inbox.push({ message: message as SDKUserMessage, taken, failed });
        wake();
      });
    }
    function forget(uuids: ReadonlySet<string>): number {
      const gone = inbox.filter((item) => uuids.has(item.message.uuid ?? ""));
      inbox.splice(
        0,
        inbox.length,
        ...inbox.filter((item) => !gone.includes(item)),
      );
      for (const item of gone) item.failed(new Error("the merge gave up"));
      return gone.filter((item) => item.message.type === "user").length;
    }
    async function send(prompt: Prompt, priority?: "next") {
      if (ended) throw new Error("Claude has ended");
      const message: SDKUserMessage = {
        type: "user",
        message: { role: "user", content: await content(prompt) },
        parent_tool_use_id: null,
        // Without it, the transcript counts the prompt as no prompt of
        // Robert's, and a message during a turn shows as context (E3).
        origin: { kind: "human" },
        // The prompt line in the transcript gets this ID, and a rewind
        // names the prompt by it (E9).
        uuid: crypto.randomUUID(),
        ...(priority && { priority }),
      };
      await new Promise<void>((taken, failed) => {
        inbox.push({ message, taken, failed });
        wake();
      });
    }

    let exited: Promise<{
      code: number | null;
      signal: string | null;
    }> | null = null;
    // The adapter starts Claude in the holder, so that the profile's
    // arguments come before the SDK's, and the exit names its code or
    // signal. At an attach, the first query gets the Claude that runs.
    function spawnClaude(spawnOptions: SpawnOptions): SpawnedProcess {
      const sdkArgs = spawnOptions.args;
      const head = [spawnOptions.command, ...options.args];
      const child = options.spawn({
        argv: [...head, ...sdkArgs],
        cwd: spawnOptions.cwd ?? options.cwd,
        env: Object.fromEntries(
          Object.entries(spawnOptions.env).filter(
            (entry): entry is [string, string] => entry[1] !== undefined,
          ),
        ),
        fixed: [...head, ...sdkArgs.filter((arg) => !isOwnFlag(arg))],
      });
      exited = child.exited;
      void (async () => {
        for await (const line of child.stderr) log(`claude: ${line}`);
      })();
      // The SDK aborts it only after it closed Claude's stdin and gave it
      // time to end.
      spawnOptions.signal.addEventListener("abort", () =>
        child.kill("SIGTERM"),
      );
      return spawned(child);
    }

    /** Set when `run.stop()` begins closing `q`, so late state/MCP reads stay quiet. */
    let closingRun = false;

    /**
     * Reads the context, the model, and the effort: once Claude runs, so that
     * a new agent shows them before its first prompt (E1), and after each
     * turn. Claude names the context and the effort in no message, and a
     * prompt such as /effort changes the effort (E9).
     */
    async function readState() {
      if (closingRun || stopped) return;
      try {
        const [usage, settings] = await Promise.all([
          q.getContextUsage({ detail: "summary" }),
          // Not in the SDK's typings (E1).
          (
            q as unknown as { getSettings(): Promise<{ applied?: Settings }> }
          ).getSettings(),
        ]);
        if (closingRun || stopped) return;
        if (Number.isFinite(usage.totalTokens + usage.maxTokens)) {
          onEvent({
            type: "context",
            tokens: usage.totalTokens,
            window: usage.maxTokens,
          });
        }
        report({
          model: settings.applied?.model,
          effort: settings.applied?.effort,
        });
      } catch (err) {
        if (closingRun || stopped) return;
        log(`cannot read Claude's state: ${errorMessage(err)}`);
      }
    }

    const q = withoutShadowedWarning(() =>
      query({
        prompt: prompts(),
        options: {
          pathToClaudeCodeExecutable: options.command,
          spawnClaudeCodeProcess: spawnClaude,
          cwd: options.cwd,
          env,
          // As a terminal has them: CLAUDE.md, skills, hooks, and MCP servers
          // (E1). guardOptions takes them away from a sandboxed run.
          settingSources: ["user", "project", "local"],
          ...guardOptions(guard, env),
          // The app's own skills, as ama:spawn (skills.ts).
          plugins: [{ type: "local", path: pluginDir(options.dir) }],
          // Claude Code's own prompt, and what every agent of ama gets.
          systemPrompt: {
            type: "preset",
            preset: "claude_code",
            append: options.instructions ?? INSTRUCTIONS,
          },
          // The settings files may not hold the effort that the record names (E1).
          model: known.model ?? undefined,
          effort: (known.effort ?? undefined) as EffortLevel | undefined,
          permissionMode: (known.permissionMode ?? undefined) as
            | PermissionMode
            | undefined,
          // So that an agent can switch into the mode that asks nothing.
          allowDangerouslySkipPermissions: true,
          // For the rewind with the files (E9).
          enableFileCheckpointing: true,
          // The reply while Claude writes it, as stream_event messages. A
          // Claude that an older logic started has no such flag, and streams
          // nothing (OWN_FLAGS).
          includePartialMessages: true,
          // Without it Claude has no AskUserQuestion and no plan mode, also
          // in bypassPermissions (E2).
          canUseTool,
          onElicitation,
          ...where,
        },
      }),
    );

    /** The tool calls of the main thread that run, by their IDs. */
    const calls = new Set<string>();
    /**
     * The message that Claude writes now, whose start this query saw, so
     * that its text deltas count.
     */
    let writing: string | null = null;
    /** Claude's reason when it refuses to start, as for a rewind (E9). */
    let refusal: string | null = null;
    function onMessage(message: SDKMessage) {
      if (message.type === "result" && message.subtype !== "success") {
        refusal = message.errors.join(" ");
      }
      // A query that a rewind stopped, or whose resume Claude refused, no
      // longer speaks for the agent.
      if (owner !== run) return;
      // A sub-agent's messages name the call that runs it.
      if ("parent_tool_use_id" in message && message.parent_tool_use_id) {
        return;
      }
      // After /clear, Claude goes on under a new session ID.
      if (
        "session_id" in message &&
        message.session_id &&
        message.session_id !== current
      ) {
        current = message.session_id;
        onEvent({ type: "conversation", conversation: conversation(current) });
      }
      switch (message.type) {
        case "system":
          // Each turn starts with an init, also one that a task notification
          // starts without a prompt (E3). It names the model and the mode.
          // A frame of a merge starts no turn.
          if (message.subtype === "init" && owed > 0) return;
          if (message.subtype === "init") {
            run.working = true;
            onEvent({ type: "activity", activity: "working" });
            // The turn hangs off the rewind's point, so the transcript
            // shows the rewind from now on.
            if (rewound) {
              rewound = null;
              onEvent({
                type: "conversation",
                conversation: conversation(current),
              });
            }
            report({
              model: message.model,
              permissionMode: message.permissionMode,
            });
            // The init names how each MCP server is, without its error,
            // so a change reads them again.
            const seen = (message.mcp_servers ?? [])
              .map((server) => `${server.name}=${server.status}`)
              .join(" ");
            if (seen !== mcpSeen) {
              mcpSeen = seen;
              probeMcp();
            }
          }
          // A status names the mode after each change, also one that Claude
          // makes itself, as after a plan (E2, E9).
          if (message.subtype === "status") {
            report({ permissionMode: message.permissionMode });
          }
          // All the background tasks after each change. The end of one
          // starts a turn for its notice. An ambient one, such as a
          // watcher, is no work of the agent's.
          if (message.subtype === "background_tasks_changed") {
            onEvent({
              type: "background",
              tasks: message.tasks
                .filter((task) => !task.ambient)
                .map((task) => task.description),
            });
          }
          return;
        case "stream_event": {
          const event = message.event;
          if (event.type === "message_start") writing = event.message.id;
          if (
            event.type === "content_block_delta" &&
            event.delta.type === "text_delta" &&
            writing !== null
          ) {
            onEvent({ type: "text", id: writing, text: event.delta.text });
          }
          return;
        }
        case "assistant": {
          const usage = message.message.usage;
          // A sub-agent's calls have a cache of their own.
          if (
            message.parent_tool_use_id === null &&
            message.message.id !== lastCall &&
            usage
          ) {
            lastCall = message.message.id;
            const read = usage.cache_read_input_tokens ?? 0;
            const prompt =
              usage.input_tokens +
              read +
              (usage.cache_creation_input_tokens ?? 0);
            cacheLife = claudeLife(usage) ?? cacheLife;
            // A synthetic message, as for an API error, names no tokens.
            if (prompt > 0) {
              onEvent({
                type: "cache",
                call: { prompt, read, life: cacheLife },
              });
            }
          }
          for (const block of message.message.content) {
            if (block.type !== "tool_use") continue;
            calls.add(block.id);
            onEvent({
              type: "call-start",
              call: {
                tool: block.name,
                title: title(block.input),
                harnessId: block.id,
              },
            });
          }
          return;
        }
        case "user": {
          const blocks = message.message.content;
          if (typeof blocks === "string") return;
          for (const block of blocks) {
            if (
              block.type === "tool_result" &&
              calls.delete(block.tool_use_id)
            ) {
              onEvent({ type: "call-end", harnessId: block.tool_use_id });
            }
          }
          return;
        }
        case "result":
          // Claude takes each user frame of a merge with a result of no
          // turn, which ends no turn.
          if (owed > 0 && message.num_turns === 0) {
            owed -= 1;
            answered?.();
            answered = null;
            return;
          }
          // Claude takes its input in order, so after a real turn no frame
          // of a merge still owes an answer: one that came during the turn
          // went nowhere.
          owed = 0;
          calls.clear();
          if (restoreSettings) {
            restoreSettings();
            restoreSettings = null;
          }
          // The SDK's limits of a routine's run (F5) end a turn as any end,
          // so only this note tells why. The budget counts from Claude's
          // start, so each later turn ends at once without a model call.
          if (message.subtype === "error_max_turns") {
            onEvent({
              type: "note",
              text: "Claude stopped the turn at its limit of turns",
            });
          }
          if (message.subtype === "error_max_budget_usd") {
            onEvent({
              type: "note",
              text: "Claude stopped at its budget of dollars, and takes no more turns until it starts again",
            });
          }
          if (reason !== null) {
            // The turn goes on with the reason, so the runner sends no
            // queued prompt before it.
            const text = reason;
            reason = null;
            send({ text, images: [] }).catch((err) =>
              log(`cannot send the reason of a deny: ${errorMessage(err)}`),
            );
            return;
          }
          run.working = false;
          onEvent({ type: "turn-end" });
          void readState();
          return;
      }
    }

    const run: Run = {
      q,
      send,
      frame,
      forget,
      readState,
      ready: Promise.resolve({}),
      working: false,
      stop: async () => {
        closingRun = true;
        // close() ends Claude's stdin and kills Claude two seconds later. A
        // turn keeps Claude past that, so the turn ends first.
        if (run.working) await q.interrupt().catch(() => {});
        endPrompts();
        q.close();
        await loop;
      },
    };
    // The exit comes after the last message, so that no event follows it.
    const loop = (async () => {
      try {
        for await (const message of q) {
          // A message of another shape, as from a newer Claude, must not
          // end the agent: it takes what it knows and skips the rest.
          try {
            onMessage(message);
          } catch (err) {
            log(
              `claude: cannot read ${JSON.stringify(message).slice(0, 500)}: ${errorMessage(err)}`,
            );
          }
        }
      } catch (err) {
        log(`claude: ${errorMessage(err)}`);
      }
      q.close();
      endPrompts();
      const { code, signal } = (await exited) ?? { code: null, signal: null };
      if (owner === run) onEvent({ type: "exit", code, signal });
    })();
    run.ready = q.initializationResult().then(
      (init) => {
        void readState();
        return init as unknown as Record<string, unknown>;
      },
      async (err) => {
        q.close();
        await loop;
        throw refusal === null ? err : new Error(refusal);
      },
    );
    return run;
  }

  let live = attach ? await goOn() : await begin();
  started = true;
  if (!attach) {
    onEvent({ type: "conversation", conversation: conversation(current) });
    onEvent({ type: "activity", activity: "idle" });
  }
  // Claude starts on its own window, and a window that it got at its start
  // would block a later /autocompact (BRIEF.org, "The compact window"), so
  // the record drops one that a Codex or Pi stint set.
  if (options.compactWindow) {
    onEvent({ type: "settings", settings: { compactWindow: null } });
  }
  probeMcp();

  async function mcpStatus(): Promise<LiveMcpServer[]> {
    // An answer without the list, as from an older Claude, names none.
    const servers = (await live.q.mcpServerStatus()) ?? [];
    return servers.map(liveMcpServer);
  }

  /**
   * Reads the MCP servers and reports their issues, so that the record names
   * a server that needs a sign-in or failed before anybody asks. While a
   * server still connects, or after a failed read, as during a rewind's
   * switch to a new query, it reads again, up to `tries` times in all. It
   * never fails the start or a turn: a failed read goes to the log.
   */
  function probeMcp(tries = MCP_PROBES): void {
    if (!started || stopped) return;
    if (mcpTimer) clearTimeout(mcpTimer);
    mcpTimer = null;
    const again = () => {
      if (tries <= 1 || stopped) return;
      // An init's read can run beside this one: one timer is enough.
      if (mcpTimer) clearTimeout(mcpTimer);
      mcpTimer = setTimeout(() => probeMcp(tries - 1), MCP_PROBE_MS);
    };
    mcpStatus().then(
      (servers) => {
        onEvent({ type: "mcp-issues", issues: extractMcpIssues(servers) });
        if (servers.some((s) => s.status === "pending")) again();
      },
      (err) => {
        if (stopped) return;
        log(`cannot read Claude's MCP servers: ${errorMessage(err)}`);
        again();
      },
    );
  }

  /**
   * Starts Claude on a new conversation, or resumes one, or forks one, or
   * starts one from a history.
   */
  async function begin(): Promise<Run> {
    if (history) {
      if (history.source && usesOmniSession(history.source.harness, "claude")) {
        const { sessionId } = await materializeWithOmni({
          target: "claude",
          history,
          source: history.source,
          cwd: options.cwd,
          command: options.command,
          args: options.args,
          env: options.env,
          targetConfigDir: configDir,
          log,
        });
        current = sessionId;
        const file = await transcriptFile(configDir, current);
        const marker = file
          ? await markClaudeSwitchLine(file, history.marker.id)
          : null;
        const run = open(
          marker
            ? { resume: current, resumeSessionAt: marker }
            : { resume: current },
        );
        owner = run;
        try {
          await run.ready;
        } catch (err) {
          if (file) await rm(file, { force: true }).catch(() => {});
          throw err;
        }
        return run;
      }
      // At the marker's line, Claude adds no <synthetic> line after it
      // (E-claude.org, finding 3).
      const marker = await writeHistory(
        configDir,
        options.cwd,
        current,
        history,
      );
      const run = open({ resume: current, resumeSessionAt: marker });
      owner = run;
      await run.ready;
      return run;
    }
    const file = await transcriptFile(configDir, current);
    // A rewind holds only while the conversation did not go on elsewhere,
    // as in a terminal after a hand-off.
    if (rewound && (!file || (await wentOn(file, rewound.bytes)))) {
      log(
        "the conversation went on after the rewind, so it resumes at its end",
      );
      rewound = null;
    }
    // A fork ends before the cut's prompt, or else before the prompt that a
    // rewind went back to before, which Claude's transcript still holds.
    const before = from?.cut?.next ?? from?.conversation.rewind?.prompt;
    let run = open(
      from === null
        ? { sessionId: current }
        : from.fork && before
          ? await forkBefore(from.conversation.value, before)
          : from.fork
            ? await forkWhole(from.conversation.value)
            : rewound
              ? await rewindAt(rewound.prompt)
              : // Claude writes the transcript only with the first prompt, and
                // refuses to resume a conversation without one. So an agent
                // that closed before its first prompt starts again under its ID.
                file
                ? { resume: current }
                : { sessionId: current },
    );
    owner = run;
    await run.ready.catch(async (err) => {
      if (!rewound) throw err;
      // The agent goes on where the conversation ends, as after a refused
      // rewind.
      log(`Claude refused to resume at the rewind: ${errorMessage(err)}`);
      rewound = null;
      run = owner = open({ resume: current });
      await run.ready;
    });
    return run;
  }

  /**
   * Goes on with the Claude that runs. The SDK's initialize gets Claude's
   * pending permissions and dialogs back to canUseTool before it resolves
   * (runner F6), and its answer says whether a turn runs.
   */
  async function goOn(): Promise<Run> {
    const run = open({ resume: current });
    owner = run;
    const init = await run.ready;
    // The SDK hands the pending requests to canUseTool only after it
    // resolved the initialize, through an async handler.
    await new Promise((resolve) => setTimeout(resolve, 0));
    const state = init.session_state;
    run.working = state === "running" || state === "requires_action";
    // The SDK gives no MCP form back to onElicitation (sdk.mjs: it replays
    // the permissions and the dialogs).
    for (const r of attach?.requests ?? []) {
      if (r.kind !== "form" || waiting.has(r.harnessId)) continue;
      onEvent({
        type: "note",
        text: `a reload lost the form of the MCP server ${r.question.tool}, which Claude may still wait on: stop the turn to go on`,
      });
    }
    onEvent({
      type: "state",
      working: typeof state === "string" ? run.working : null,
      requests: [...waiting.keys()],
    });
    return run;
  }

  /**
   * Appends a merge's turns to the running Claude's conversation, as frames
   * on its input, one at a time (BRIEF.org, "Merges"). Claude takes a
   * user frame with shouldQuery false into the transcript and answers it
   * with a result of no turn. It takes an assistant frame as an assistant
   * message without an answer, and writes it with the next user frame, so
   * the adapter waits only for the user frames' results, and the end marker
   * is a user frame. A frame during a turn goes nowhere, and a user frame
   * that the adapter sent before the frame ahead of it was taken could
   * swap with it (research of 2026-12-05, and a check with Claude Code
   * 2.1.337).
   */
  async function merge(history: MergeHistory) {
    const run = live;
    if (run.working) throw new Error("Claude works on a turn");
    // A late answer to an earlier merge's frame would count as this one's.
    if (owed > 0)
      throw new Error("Claude has not answered an earlier merge's frames yet");
    const marker = (text: string): ClaudeMessage => ({
      type: "user",
      message: { role: "user", content: text },
      time: null,
    });
    const messages = [
      marker(history.marker),
      ...claudeMessages(history.items),
      marker(history.end),
    ];
    const uuids = new Set<string>();
    try {
      for (const { type, message } of messages) {
        const uuid = crypto.randomUUID();
        uuids.add(uuid);
        const fields = {
          type,
          uuid,
          session_id: current,
          parent_tool_use_id: null,
        };
        if (type === "user") {
          owed += 1;
          const answer = new Promise<void>((resolve) => {
            answered = resolve;
          });
          const sent = run.frame({
            ...fields,
            message,
            shouldQuery: false,
            // The source's prompts were Robert's, and a prompt without it
            // shows as context.
            origin: { kind: "human" },
          });
          await inTime(
            sent.then(() => answer),
            MERGE_STEP_MS,
            "Claude did not take a frame of the merge",
          );
        } else {
          const sent = run.frame({
            ...fields,
            message: {
              ...message,
              stop_sequence: null,
              usage: { input_tokens: 0, output_tokens: 0 },
            },
          });
          await inTime(
            sent,
            MERGE_STEP_MS,
            "Claude did not take a frame of the merge",
          );
        }
      }
    } catch (err) {
      // No frame of the merge goes to Claude after it gave up, and a late
      // answer to a frame that Claude took still ends no turn.
      // A real turn during the merge may have set the count to 0 already.
      owed = Math.max(0, owed - run.forget(uuids));
      throw err;
    } finally {
      answered = null;
    }
    void run.readState();
  }

  /**
   * Goes back to before a prompt: restores the files first, if asked, then
   * resumes the conversation at the prompt's parent in a new query (E9).
   * The transcript shows the rewind only once the next turn hangs off the
   * prompt's parent, so until then the record keeps it (`rewound`). A resume
   * loads only what follows the last compaction, so to go back to before a
   * compaction, the agent goes on in a copy of the conversation that ends at
   * the prompt's parent.
   */
  async function rewind(promptId: string, files: boolean) {
    const { at, cut } = await rewindPoint(configDir, current, promptId);
    if (files) {
      const result = await live.q.rewindFiles(promptId);
      if (!result.canRewind) {
        throw new Error(`Claude cannot restore the files: ${result.error}`);
      }
    }
    owner = null;
    await live.stop();
    if (at === null) {
      // The first prompt has no parent to resume at (E9), so the agent
      // starts a new conversation.
      current = crypto.randomUUID();
      rewound = null;
      live = owner = open({ sessionId: current });
      await live.ready;
      onEvent({ type: "conversation", conversation: conversation(current) });
      return;
    }
    const old = current;
    if (cut !== null) current = await writeCut(configDir, old, cut, at);
    const attempt = open(
      cut === null ? await rewindAt(promptId) : { resume: current },
    );
    try {
      await attempt.ready;
      live = owner = attempt;
      const file = await transcriptFile(configDir, current);
      rewound =
        cut === null
          ? { prompt: promptId, bytes: file ? Bun.file(file).size : 0 }
          : null;
      onEvent({ type: "conversation", conversation: conversation(current) });
    } catch (err) {
      // Claude refuses the same rewind for good, so the agent goes on
      // where it was (the SDK's typings of resumeDropsTurn).
      current = old;
      live = owner = open({ resume: current });
      await live.ready.catch(() => {});
      throw new Error(`Claude refused the rewind: ${errorMessage(err)}`);
    }
  }
  let rewinding: Promise<void> = Promise.resolve();

  // A fork goes on in a copy of its source's transcript that the adapter
  // writes under the fork's ID (BRIEF.org, "Branches"). Claude's own fork,
  // --fork-session, writes the fork's file only at its first prompt, so
  // until then the fork's page had nothing of its own to show.

  /**
   * A fork of the whole conversation `source`.
   * lessismore: Claude resumes the branch that the transcript's newest
   * last-prompt line names, and a running Claude writes that line only with
   * its next prompt or at its exit. So a fork right after a turn that
   * followed a rewind copies the branch that the rewind dropped (S6.1).
   * Revisit when that bites in use.
   */
  async function forkWhole(source: string): Promise<Partial<Options>> {
    const file = await transcriptFile(configDir, source);
    if (file === null) {
      throw new Error(
        `no transcript of the conversation ${source} in ${configDir}`,
      );
    }
    const text = await readFile(file, "utf8");
    // A working source may be writing its last line.
    const whole = { file, text: text.slice(0, text.lastIndexOf("\n") + 1) };
    await writeCut(configDir, source, whole, null, current);
    return { resume: current };
  }

  /**
   * A fork of the conversation `source` that ends before the prompt `next`:
   * at the prompt's parent, as a rewind goes back.
   */
  async function forkBefore(
    source: string,
    next: string,
  ): Promise<Partial<Options>> {
    const { at, head } = await rewindPoint(configDir, source, next);
    if (at === null) {
      if (from?.cut)
        throw new Error(`the prompt ${next} starts the conversation`);
      // A rewind to the first prompt left nothing to keep.
      return { sessionId: current };
    }
    await writeCut(configDir, source, head, at, current);
    return { resume: current };
  }

  /** Where a query resumes to go back to before the prompt. */
  async function rewindAt(promptId: string): Promise<Partial<Options>> {
    const { at, guarded } = await rewindPoint(configDir, current, promptId);
    return {
      resume: current,
      ...(at !== null && { resumeSessionAt: at }),
      // The guard takes exactly one turn, and refuses when that turn took
      // in more than its prompt, such as a task notification (E9).
      ...(guarded && { resumeDropsTurn: promptId }),
    };
  }

  return {
    prompt: (prompt) => {
      if (/^\s*\/autocompact\b/.test(prompt.text)) {
        restoreSettings ??= keptFile(join(configDir, "settings.json"), log);
      }
      return live.send(prompt);
    },
    // "next" reaches the model in the running turn, after its tool calls (E3).
    steer: (prompt) => live.send(prompt, "next"),
    interrupt: async () => {
      // A stop also ends what a deny's reason would have gone on with.
      reason = null;
      await live.q.interrupt();
    },
    answer: async (harnessId, answers) => {
      const reply = waiting.get(harnessId);
      if (!reply) throw new Error(`Claude no longer waits on ${harnessId}`);
      waiting.delete(harnessId);
      reply(answers);
    },
    // Claude runs /clear as a turn, and names the new session in it.
    clear: () => {
      rewound = null;
      return live.send({ text: "/clear", images: [] });
    },
    // Each takes effect at Claude's next model request, also in a turn (E9).
    set: async (settings) => {
      const { model, effort, permissionMode } = settings;
      if (
        permissionMode !== undefined &&
        !CLAUDE_MODES.some((mode) => mode === permissionMode)
      ) {
        throw new Error(`Claude has no permission mode ${permissionMode}`);
      }
      const { q } = live;
      if (model !== undefined) await q.setModel(model ?? undefined);
      if (effort !== undefined) {
        await q.applyFlagSettings({
          effortLevel: effort as EffortLevel | null,
        });
      }
      if (permissionMode !== undefined) {
        await q.setPermissionMode(permissionMode as PermissionMode);
      }
      Object.assign(known, settings);
    },
    merge,
    rewind: (promptId, files) => {
      rewinding = rewind(promptId, files);
      return rewinding;
    },
    // Claude's /btw: one model call on the conversation, without tools,
    // which writes nothing into the transcript (BRIEF.org, "Side question").
    side: async (question, history) => {
      const answer = await (live.q as unknown as SideQuery).askSideQuestion(
        question,
        { history },
      );
      if (!answer?.response) throw new Error("Claude gave no answer");
      // A stand-in text, as when the model tried to call a tool.
      if (answer.synthetic) throw new Error(answer.response);
      return answer.response;
    },
    mcpStatus,
    mcpReconnect: (name) => live.q.reconnectMcpServer(name),
    mcpToggle: (name, enabled) => live.q.toggleMcpServer(name, enabled),
    stop: async () => {
      stopped = true;
      if (mcpTimer) clearTimeout(mcpTimer);
      // A stop during a rewind would miss the query that the rewind starts.
      await rewinding.catch(() => {});
      await live.stop();
    },
  };
}

const MCP_STATUSES = [
  "connected",
  "failed",
  "needs-auth",
  "pending",
  "disabled",
] as const;
const MCP_SCOPES = [
  "user",
  "local",
  "project",
  "plugin",
  "managed",
  "claudeai",
  "dynamic",
] as const;

/** Claude's status of an MCP server, as the runner shares it. */
export function liveMcpServer(server: McpServerStatus): LiveMcpServer {
  const { name, status, error, serverInfo, tools, config } = server;
  // A server of a plugin names its source, and a scope of the plugin's.
  const scope =
    server.source === "plugin"
      ? "plugin"
      : server.scope === "enterprise"
        ? "managed"
        : server.scope;
  return {
    name,
    // A status of a newer Claude is none that the dashboard knows.
    status: MCP_STATUSES.find((s) => s === status) ?? "unknown",
    ...(scope && {
      scope: (MCP_SCOPES.find((s) => s === scope) ??
        "unknown") satisfies McpServerScope,
    }),
    ...(error && { error }),
    ...(serverInfo && { serverInfo }),
    ...(tools && {
      tools: tools.map(({ name, description, annotations }) => ({
        name,
        ...(description && { description }),
        ...(annotations?.readOnly !== undefined && {
          readOnly: annotations.readOnly,
        }),
        ...(annotations?.destructive !== undefined && {
          destructive: annotations.destructive,
        }),
        ...(annotations?.openWorld !== undefined && {
          openWorld: annotations.openWorld,
        }),
      })),
    }),
    ...(config && "url" in config && { url: config.url }),
  };
}

/** Claude's side question, which the SDK's typings do not name (BRIEF.org, "Side question"). */
interface SideQuery {
  askSideQuestion(
    question: string,
    options: { history: SideExchange[] },
  ): Promise<{ response: string | null; synthetic: boolean } | null>;
}

/**
 * Keeps the file as it is now, and returns what puts it back: the same
 * text, or no file. Claude's /autocompact is the one way to change a
 * running Claude's auto-compact window, and it also saves the window as the
 * model's default in the user's settings.json, which every later Claude
 * takes. The window is the agent's alone, so the adapter puts the file back
 * when the command's turn ends (BRIEF.org, "The compact window"). The
 * write goes through a symlink, as Claude's own does.
 * lessismore: an edit of the file by anyone else in that turn, which takes
 * well under a second, is lost, and a reload of the runner's logic in that
 * turn leaves the saved window. Revisit when either shows up.
 */
export function keptFile(file: string, log: (text: string) => void) {
  // The text, or null for no file. Another error throws, so that the
  // adapter never takes a file that it could not read for a missing one.
  const read = () => {
    try {
      return readFileSync(file, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw err;
    }
  };
  let before: string | null;
  try {
    before = read();
  } catch (err) {
    log(`cannot keep ${file}: ${errorMessage(err)}`);
    return () => {};
  }
  return () => {
    try {
      if (read() === before) return;
      if (before === null) rmSync(file);
      else writeFileSync(file, before);
    } catch (err) {
      log(`cannot put back ${file}: ${errorMessage(err)}`);
    }
  };
}

/**
 * The variables that a sandboxed command sees: what a shell, its locale,
 * its certificates, `ama agent get`, and a run's outbox and folder need, and the marks such as
 * __HM_SESS_VARS_SOURCED without which the shell runs Robert's profile
 * again and sets its own AMA_SESSION (step 0's Result).
 */
const SHOWN =
  /^(PATH|HOME|USER|LOGNAME|SHELL|TERM|TERMINFO_DIRS|LANG|LC_\w+|LOCALE_ARCHIVE\w*|TZ|TZDIR|TMPDIR|XDG_RUNTIME_DIR|NIX_PROFILES|NIX_SSL_CERT_FILE|SSL_CERT_FILE|AMA_AGENT|AMA_SESSION|AMA_WORKSPACE|AMA_STATE_DIR|AMA_ROUTINE_OUTBOX|AMA_ROUTINE_FOLDER|__\w+)$/;

/**
 * Claude's login, which a wrapper as Robert's `claude` sets only after ama
 * starts it, so that ama's environment does not hold it (step 0's Result).
 */
const LOGIN = [
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_API_KEY",
  "CLAUDE_CODE_OAUTH_TOKEN",
];

/**
 * The query's options for a routine's run (ROUTINES.org, "The sandbox"): the
 * sandbox, the settings in the flag layer, which no settings file can
 * loosen, and the SDK's limits (F5). A sandboxed run reads no settings file
 * and no MCP server: the profile's config folder can allow every command
 * and WebFetch, which the sandbox's domains do not cover, and a hook or an
 * MCP server of either runs outside the sandbox (step 0's Result). Its
 * commands see, of the environment that ama gives Claude, only the variables
 * of SHOWN, and never Claude's login; what a profile's wrapper adds after
 * ama, such as ANTHROPIC_BASE_URL, they see too. A profile's command and
 * args are Robert's config, and the guard trusts them.
 */
function guardOptions(
  guard: Guard | undefined,
  env: Record<string, string>,
): Partial<Options> {
  if (!guard) return {};
  const names = new Set([...LOGIN, ...Object.keys(env)]);
  const hidden = [...names]
    .filter((name) => !SHOWN.test(name))
    .map((name) => ({ name, mode: "deny" as const }));
  return {
    ...(guard.sandbox && {
      sandbox: { ...guard.sandbox, credentials: { envVars: hidden } },
      settingSources: [],
      strictMcpConfig: true,
    }),
    ...(guard.settings && { settings: guard.settings }),
    ...(guard.maxTurns !== null && { maxTurns: guard.maxTurns }),
    ...(guard.maxBudgetUsd !== null && { maxBudgetUsd: guard.maxBudgetUsd }),
  };
}

/**
 * The SDK's flags that name the conversation or a setting, which a new logic
 * leaves out when it compares how Claude would start (held.ts). So is the
 * flag of the streamed reply: a Claude that started without it works on,
 * and streams no reply until its next start.
 */
const OWN_FLAGS = [
  "--continue",
  "--effort",
  "--fork-session",
  "--include-partial-messages",
  "--model",
  "--permission-mode",
  "--resume",
  "--resume-drops-turn",
  "--resume-session-at",
  "--session-id",
];
const isOwnFlag = (arg: string) => OWN_FLAGS.includes(arg.split("=")[0] ?? "");

/** The harness's process in the holder, as the SDK takes a spawned process. */
function spawned(child: HarnessProcess): SpawnedProcess {
  const events = new EventEmitter();
  let text = "";
  const process = {
    stdin: new Writable({
      write(chunk, _encoding, callback) {
        const lines = (text + String(chunk)).split("\n");
        text = lines.pop() ?? "";
        for (const line of lines) child.write(line);
        callback();
      },
      final(callback) {
        child.end();
        callback();
      },
    }),
    stdout: Readable.from(
      (async function* () {
        for await (const { text } of child.lines) yield `${text}\n`;
      })(),
    ),
    killed: false,
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    kill(signal: NodeJS.Signals) {
      process.killed = true;
      child.kill(signal);
      return true;
    },
    on: events.on.bind(events),
    once: events.once.bind(events),
    off: events.off.bind(events),
  };
  void child.exited.then(({ code, signal }) => {
    process.exitCode = code;
    process.signalCode = signal as NodeJS.Signals | null;
    events.emit("exit", code, signal);
  });
  return process as SpawnedProcess;
}

/** The transcript of a conversation in the config folder, or null. */
async function transcriptFile(
  configDir: string,
  id: string,
): Promise<string | null> {
  const projects = join(configDir, "projects");
  for (const folder of await readdir(projects).catch(() => [])) {
    const file = join(projects, folder, `${id}.jsonl`);
    if (await Bun.file(file).exists()) return file;
  }
  return null;
}

/**
 * Whether the transcript holds a prompt or a reply after its first `bytes`.
 * Claude also writes bookkeeping lines, such as its costs when a query
 * ends, which do not count.
 */
async function wentOn(file: string, bytes: number): Promise<boolean> {
  const text = await Bun.file(file).slice(bytes).text();
  return text.split("\n").some((line) => {
    try {
      const { type } = JSON.parse(line);
      return type === "user" || type === "assistant";
    } catch {
      return false;
    }
  });
}

/**
 * Where a rewind to a prompt resumes: the prompt's parent in the transcript,
 * or null for the first prompt, or the marker of a harness switch for the
 * first prompt after it. `guarded` says whether the resume can name the
 * turn that it drops (resumeDropsTurn): the prompt's turn is the last one,
 * which no prompt of Robert's follows, and the resume drops nothing else,
 * such as a <synthetic> line after the marker. `head` holds the
 * transcript's file and its text before the prompt's line, and `cut` holds
 * the same when a compaction follows the prompt.
 */
async function rewindPoint(
  configDir: string,
  id: string,
  promptId: string,
): Promise<{
  at: string | null;
  guarded: boolean;
  head: { file: string; text: string };
  cut: { file: string; text: string } | null;
}> {
  const file = await transcriptFile(configDir, id);
  if (file === null) {
    throw new Error(`no transcript of the conversation ${id} in ${configDir}`);
  }
  const text = await readFile(file, "utf8");
  let at: string | null | undefined;
  let guarded = true;
  let compacted = false;
  let promptStart = 0;
  let start = 0;
  for (const line of text.split("\n")) {
    const lineStart = start;
    start += line.length + 1;
    if (!line.includes('"type":"user"')) continue;
    // Claude at times cuts a line short and writes the next one onto it.
    // Such a line is no prompt of the conversation, so the search skips it.
    let entry: {
      type?: unknown;
      uuid?: unknown;
      parentUuid?: string | null;
      origin?: { kind?: unknown };
      isCompactSummary?: unknown;
    };
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (entry.type !== "user") continue;
    if (at === undefined) {
      if (entry.uuid === promptId) {
        at = entry.parentUuid ?? null;
        promptStart = lineStart;
      }
    } else if (entry.isCompactSummary === true) {
      compacted = true;
    } else if (entry.origin?.kind === "human") {
      guarded = false;
    }
  }
  if (at === undefined) {
    throw new Error(`the conversation ${id} has no prompt ${promptId}`);
  }
  // A plain resume of a transcript that ends with the marker adds a
  // <synthetic> line after it, which the next prompt hangs off, and Claude
  // refuses to resume at that line. It resumes at the marker (E-claude.org,
  // finding 3). Claude writes <synthetic> lines for API errors too, so the
  // marker decides. The guard of resumeDropsTurn refuses a dropped entry
  // that is no part of the turn, and no run showed whether it takes the
  // <synthetic> line, so this rewind names no turn.
  const synthetic = at === null ? null : lineOf(text, at);
  if (synthetic?.message?.model === "<synthetic>" && synthetic.parentUuid) {
    const marker = lineOf(text, synthetic.parentUuid);
    const content = marker?.message?.content;
    if (
      marker?.isMeta === true &&
      typeof content === "string" &&
      readMarker(content)
    ) {
      at = synthetic.parentUuid;
      guarded = false;
    }
  }
  const head = { file, text: text.slice(0, promptStart) };
  return { at, guarded, head, cut: compacted ? head : null };
}

/** The transcript's line whose uuid is `uuid`, or null. */
function lineOf(
  text: string,
  uuid: string,
): {
  parentUuid?: string | null;
  isMeta?: unknown;
  message?: { model?: unknown; content?: unknown };
} | null {
  const found = text.indexOf(`"uuid":"${uuid}"`);
  if (found === -1) return null;
  const end = text.indexOf("\n", found);
  const line = text.slice(
    text.lastIndexOf("\n", found) + 1,
    end === -1 ? undefined : end,
  );
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

/**
 * Writes the copy of a conversation that ends at the entry `at`, as the
 * session `copy` next to the transcript, and returns its ID. `cut` is the
 * transcript before the prompt that the rewind goes back to, or for a fork
 * of the whole conversation, with no `at`, all of it. Claude resumes the
 * leaf that the newest last-prompt line names, and the cut's newest one
 * names an older leaf, so a last-prompt line that names `at` ends the copy
 * (checked live on 2026-11-24). The file history goes along, as for an
 * edit's copy, so a later rewind can restore files.
 */
async function writeCut(
  configDir: string,
  id: string,
  cut: { file: string; text: string },
  at: string | null,
  copy: string = crypto.randomUUID(),
): Promise<string> {
  const leaf =
    at === null
      ? ""
      : `${JSON.stringify({ type: "last-prompt", lastPrompt: "", leafUuid: at, sessionId: copy })}\n`;
  const history = join(configDir, "file-history", id);
  // A conversation in which Claude changed no file has no history.
  await cp(history, join(configDir, "file-history", copy), {
    recursive: true,
  }).catch((err) => {
    if (err?.code !== "ENOENT") throw err;
  });
  const target = join(dirname(cut.file), `${copy}.jsonl`);
  await writeFile(`${target}.part`, `${cut.text}${leaf}`, {
    mode: 0o600,
  });
  await rename(`${target}.part`, target);
  return copy;
}

/**
 * Writes the transcript of a harness switch's history as the conversation
 * `id`, in the project folder of `cwd`, where Claude looks for it, and
 * returns the uuid of the marker's line, its last. The folder's name comes
 * from the real path, which Claude's process sees as its working directory.
 */
async function writeHistory(
  configDir: string,
  cwd: string,
  id: string,
  history: History,
): Promise<string> {
  const path = await realpath(cwd);
  const project = claudeProject(path);
  if (!project) {
    throw new Error(
      `Claude Code takes no history in a folder with so long a path: ${path}`,
    );
  }
  const lines = claudeLines({
    items: history.items,
    marker: history.marker.text,
    sessionId: id,
    cwd: path,
    time: new Date().toISOString(),
  });
  const folder = join(configDir, "projects", project);
  await mkdir(folder, { recursive: true });
  const target = join(folder, `${id}.jsonl`);
  await writeFile(`${target}.part`, `${lines.join("\n")}\n`, { mode: 0o600 });
  await rename(`${target}.part`, target);
  return JSON.parse(lines.at(-1) ?? "{}").uuid;
}

/**
 * Marks the trailing harness-switch line that OmniSession wrote into `file`
 * with `isMeta: true` so `claudeItems` renders it as a switch divider (while
 * keeping non-meta user prompts unchanged), and returns its `uuid` for
 * `resumeSessionAt`.
 */
async function markClaudeSwitchLine(
  file: string,
  markerId: string,
): Promise<string | null> {
  const raw = await readFile(file, "utf8");
  const lines = raw.trimEnd().split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]?.trim();
    if (!line) continue;
    try {
      const parsed = JSON.parse(line) as {
        uuid?: unknown;
        isMeta?: unknown;
        message?: { content?: unknown };
      };
      const content = parsed.message?.content;
      if (
        typeof content === "string" &&
        readMarker(content)?.id === markerId &&
        parsed.isMeta !== true
      ) {
        parsed.isMeta = true;
        lines[i] = JSON.stringify(parsed);
        await writeFile(`${file}.part`, `${lines.join("\n")}\n`, {
          mode: 0o600,
        });
        await rename(`${file}.part`, file);
      }
      return typeof parsed.uuid === "string" && parsed.uuid
        ? parsed.uuid
        : null;
    } catch {
      return null;
    }
  }
  return null;
}

/** The prompt as content blocks: its images, then its text. */
async function content(prompt: Prompt) {
  const images = await Promise.all(
    prompt.images.map(async (file) => ({
      type: "image" as const,
      source: {
        type: "base64" as const,
        media_type: imageType(file),
        data: (await readFile(file)).toString("base64"),
      },
    })),
  );
  return [...images, { type: "text" as const, text: prompt.text }];
}

const IMAGE_TYPES = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
} as const;

/** The image's type by its file name. Claude takes these four. */
function imageType(file: string) {
  const extension = file.split(".").pop()?.toLowerCase() ?? "";
  if (!Object.hasOwn(IMAGE_TYPES, extension)) {
    throw new Error(`Claude takes no image of the type .${extension}: ${file}`);
  }
  return IMAGE_TYPES[extension as keyof typeof IMAGE_TYPES];
}

/** A short title of a tool call, such as the command that runs. */
function title(input: unknown): string {
  const fields = (input ?? {}) as Record<string, unknown>;
  const text =
    fields.description ?? fields.command ?? fields.file_path ?? fields.pattern;
  return typeof text === "string" ? text : "";
}

/**
 * A canUseTool call as a request: its kind, its question for the page's
 * form, and what an answer gives Claude. `next` is a text that goes in as
 * the next prompt.
 */
interface Asked {
  kind: HarnessRequest["kind"];
  question: RequestQuestion;
  reply: (answers: Answer[] | "chat") => {
    result: PermissionResult;
    next?: string;
  };
}

/** Ends the turn, as the terminal's "No" does (E2). */
const STOP: PermissionResult = {
  behavior: "deny",
  message: "",
  interrupt: true,
};

/** The request of a call, or null for a question that no form shows. */
function askOf(
  tool: string,
  input: Record<string, unknown>,
  context: Parameters<CanUseTool>[2],
): Asked | null {
  const id = context.toolUseID;
  type Allow = Extract<PermissionResult, { behavior: "allow" }>;
  const allow = (more: Partial<Allow> = {}): Allow => ({
    behavior: "allow",
    updatedInput: input,
    ...more,
  });
  if (tool === "AskUserQuestion") {
    // The page's form reads the question as it reads it from a transcript.
    const question = pendingQuestion("claude", [
      {
        kind: "call",
        id,
        tool,
        title: "",
        input: JSON.stringify(input),
        time: null,
      },
    ]);
    if (!question) return null;
    return {
      kind: "choice",
      question,
      reply: (answers) => {
        if (answers === "chat") {
          // Claude then asks in its reply and ends the turn (E2).
          const annotations = Object.fromEntries(
            question.questions.map((q) => [
              q.question,
              { unanswered: "replied_in_chat" },
            ]),
          );
          return {
            result: allow({
              updatedInput: { ...input, answers: {}, annotations },
            }),
          };
        }
        // Keyed by the question's text, with the picks of a multi-select
        // question joined by commas.
        const texts = Object.fromEntries(
          question.questions.map((q, i) => {
            const { picks = [], text = "" } = answers[i] ?? {};
            const labels = picks.map((p) => q.options[p]?.label);
            return [q.question, [...labels, text].filter(Boolean).join(", ")];
          }),
        );
        return {
          result: allow({ updatedInput: { ...input, answers: texts } }),
        };
      },
    };
  }
  if (tool === "ExitPlanMode") {
    // Claude fills in the plan from its file (E2). The plain "Yes" goes
    // back to the mode from before the plan.
    const plan = typeof input.plan === "string" ? input.plan : "";
    const goOn = (mode: PermissionMode) =>
      allow({
        updatedPermissions: [{ type: "setMode", mode, destination: "session" }],
      });
    return choices(id, "plan", tool, "Plan", plan, [
      {
        label: "Yes",
        description: "Go on in the mode from before the plan.",
        result: allow(),
      },
      {
        label: "Yes, and bypass permissions",
        description: "Ask nothing.",
        result: goOn("bypassPermissions"),
      },
      {
        label: "Yes, and auto-accept edits",
        description: "Ask before commands.",
        result: goOn("acceptEdits"),
      },
      {
        label: "Yes, and approve each edit",
        description: "Ask before edits and commands.",
        result: goOn("default"),
      },
      {
        label: "No, keep planning",
        description: "A text says what to change.",
        result: STOP,
      },
    ]);
  }
  // A remembered rule lasts for the process only: the other destinations
  // write into the settings of Robert's project (E2).
  const remember: PermissionUpdate[] = (context.suggestions ?? []).map((s) => ({
    ...s,
    destination: "session",
  }));
  // For a command that makes a file, such as touch, Claude suggests the
  // mode acceptEdits, which then also runs rm without asking (S7.4).
  const mode = remember.flatMap((s) => (s.type === "setMode" ? [s.mode] : []));
  const what =
    context.title ?? context.description ?? `Claude wants to use ${tool}.`;
  const detail =
    typeof input.command === "string"
      ? input.command
      : JSON.stringify(input, null, 2);
  return choices(
    id,
    "permission",
    tool,
    context.displayName ?? tool,
    `${what}\n\n${detail}`,
    [
      { label: "Allow", description: "", result: allow() },
      ...(remember.length > 0
        ? [
            {
              label: "Allow for this session",
              description: mode.length
                ? `Switch the agent to the mode ${mode[0]}.`
                : "Ask no more for such calls while the agent runs.",
              result: allow({ updatedPermissions: remember }),
            },
          ]
        : []),
      { label: "Deny", description: "A text says why.", result: STOP },
    ],
  );
}

/**
 * A request of one question whose options each give Claude a result. A
 * text answer stops the turn and goes in as the next prompt.
 */
function choices(
  id: string,
  kind: HarnessRequest["kind"],
  tool: string,
  header: string,
  text: string,
  options: { label: string; description: string; result: PermissionResult }[],
): Asked {
  return {
    kind,
    question: {
      agent: "claude",
      tool,
      callId: id,
      questions: [
        {
          id: tool,
          header,
          question: text,
          options: options.map(({ label, description }) => ({
            label,
            description,
            preview: "",
          })),
          multiSelect: false,
          other: true,
        },
      ],
    },
    reply: (answers) => {
      const answer = answers === "chat" ? undefined : answers[0];
      if (answer?.text) return { result: STOP, next: answer.text };
      return { result: options[answer?.picks[0] ?? -1]?.result ?? STOP };
    },
  };
}
