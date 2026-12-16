// The adapter of Pi: one `pi --mode rpc` per agent, which takes commands as
// JSON lines on stdin and writes responses and events on stdout. BRIEF.org,
// "The Pi adapter" and "Pi's RPC mode", hold the spec and protocol facts.

import { existsSync } from "node:fs";
import {
  appendFile,
  mkdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  truncate,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { piMessageId } from "../conversation/pi.ts";
import { piMergeLines, piSessionLines } from "../conversation/pi-writer.ts";
import type { Answer } from "../conversation/question.ts";
import { errorMessage } from "../shared/errors.ts";
import {
  extractMcpIssues,
  type LiveMcpServer,
  type McpConnectionStatus,
} from "../shared/mcp.ts";
import { autocompactWindow } from "../view/compact-window.ts";
import {
  type Adapter,
  type AdapterOptions,
  type HarnessRequest,
  type History,
  inTime,
  MERGE_STEP_MS,
  type MergeHistory,
  type Prompt,
  type Settings,
} from "./adapter.ts";
import { INSTRUCTIONS, skillsDir } from "./skills.ts";

type Line = Record<string, unknown>;

/** The start of the notification that carries a side question's answer. */
const SIDE_MARK = "ama-side:";

/** What a side question tells the model first, after Claude's /btw. */
const SIDE_REMINDER =
  "This is a side question from the user. Answer it directly in a single response, from what the conversation so far holds. You have no tools here: if the answer needs reading files or running commands, say that the side question cannot check it.";

/**
 * The package's own Pi extension. The runner writes it into the agent's
 * folder at each start and loads it with -e, which works also with
 * --no-extensions (E7), from a compiled executable as from `bun run`. Its
 * command goes back to before a prompt in the same session file: Pi moves
 * the session's leaf to the prompt's parent, and the label line keeps that
 * across a restart (E7). Its /ama-reload is Pi's /reload, which RPC mode
 * lacks: Pi would send "/reload" to the model as a prompt. Its
 * /ama-autocompact sets the agent's auto-compact window (BRIEF.org, "The
 * compact window"): Pi compacts after a turn once the context holds the
 * window, as Pi's example trigger-compact.ts does, besides at its own
 * threshold near the model's window. The window lives in the process's
 * environment, where the runner puts it at a start, so that a reload, which
 * runs this module again, keeps it.
 */
const EXTENSION = `import { convertToLlm } from "@earendil-works/pi-coding-agent";

export default function (pi) {
  const compactWindow = () => Number(process.env.AMA_COMPACT_WINDOW) || null;
  let compacting = false;
  pi.registerCommand("ama-autocompact", {
    description: "Compact once the context holds TOKENS, or at Pi's own threshold with auto (all-my-agents)",
    handler: async (args) => {
      const arg = args.trim();
      const tokens = Number(arg);
      if (arg === "auto") delete process.env.AMA_COMPACT_WINDOW;
      else if (Number.isSafeInteger(tokens) && tokens > 0) process.env.AMA_COMPACT_WINDOW = String(tokens);
      else throw new Error("give the window in tokens, or auto");
    },
  });
  pi.on("turn_end", (_event, ctx) => {
    const window = compactWindow();
    const tokens = ctx.getContextUsage()?.tokens;
    // The tokens are null from a compaction until the next answer.
    if (!window || compacting || tokens == null || tokens < window) return;
    compacting = true;
    const done = () => {
      compacting = false;
    };
    ctx.compact({ onComplete: done, onError: done });
  });
  pi.registerCommand("ama-reload", {
    description: "Reload extensions, skills, prompts, context files, and MCP servers (all-my-agents)",
    handler: async (_args, ctx) => {
      await ctx.reload();
    },
  });
  pi.registerCommand("ama-rewind", {
    description: "Go back to before a prompt, given by its entry ID (all-my-agents)",
    handler: async (args, ctx) => {
      const result = await ctx.navigateTree(args.trim(), { summarize: false, label: "ama-rewind" });
      if (result.cancelled) throw new Error("an extension cancelled the rewind");
    },
  });
  // A side question: the active branch's messages, the side chat so far,
  // and the question go to the model without tools, and the session gets
  // no entry. The answer goes back as a notification.
  pi.registerCommand("ama-side", {
    description: "Answer a side question without keeping it (all-my-agents)",
    handler: async (args, ctx) => {
      const { id, question, history } = JSON.parse(args);
      const reply = (body) => ctx.ui.notify("${SIDE_MARK}" + JSON.stringify({ id, ...body }), "info");
      try {
        const model = ctx.model;
        const text = (t) => [{ type: "text", text: t }];
        const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
        const earlier = history.flatMap((h) => [
          { role: "user", content: text(h.question), timestamp: Date.now() },
          { role: "assistant", content: text(h.response), timestamp: Date.now(), api: model.api, provider: model.provider, model: model.id, usage, stopReason: "stop" },
        ]);
        const ask = { role: "user", content: text("<system-reminder>${SIDE_REMINDER}</system-reminder>\\n" + question), timestamp: Date.now() };
        const messages = [...convertToLlm(ctx.sessionManager.buildSessionContext().messages), ...earlier, ask];
        const response = await ctx.modelRegistry.complete(model, { systemPrompt: ctx.getSystemPrompt(), messages });
        const answer = response.content.filter((c) => c.type === "text").map((c) => c.text).join("\\n").trim();
        reply(answer ? { answer } : { error: response.errorMessage || "Pi's model gave no answer (" + response.stopReason + ")" });
      } catch (err) {
        reply({ error: String(err?.message ?? err) });
      }
    },
  });
}
`;

/**
 * How Pi's MCP extension starts the notification of the servers that need
 * Robert, which it sends after its start and after a reload. The adapter
 * reads the servers then, and at each MCP request.
 * lessismore: Pi tells no server that recovers by itself, so its issue stays
 * in the record until the next MCP request. Revisit when Pi's RPC tells each
 * server's change.
 */
const MCP_ATTENTION = "MCP servers need attention:";

/** The dialogs of an extension that wait for an answer (rpc-extension-ui.md). */
const DIALOGS = ["select", "confirm", "input", "editor"];

/** A token count that Pi reports, or 0 when it names none. */
const tokenCount = (v: unknown) =>
  typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.round(v) : 0;

export async function startPi(options: AdapterOptions): Promise<Adapter> {
  const { onEvent, log, attach } = options;
  const extension = join(options.dir, "pi-extension.ts");
  // The Pi that runs loaded the extension at its start.
  if (!attach) await writeFile(extension, EXTENSION);
  // The app's own skills, as skill:spawn (skills.ts).
  const skills = ["--skill", skillsDir(options.dir)];
  const own = [
    "--mode",
    "rpc",
    "--approve",
    "-e",
    extension,
    ...skills,
    "--append-system-prompt",
    options.instructions ?? INSTRUCTIONS,
  ];
  const fixed = [options.command, ...options.args, ...own];
  const configDir =
    options.env.PI_CODING_AGENT_DIR ||
    join(options.env.HOME || homedir(), ".pi", "agent");
  const from = options.from;
  const written =
    from && "history" in from
      ? await writeHistory(from.history, options, configDir)
      : from?.fork && from.cut && !options.attach
        ? await writeCut(from.conversation.value, from.cut.next)
        : null;
  const child = options.spawn({
    argv: [...fixed, ...piArgs(options, written)],
    cwd: options.cwd,
    env: {
      ...options.env,
      ...(options.compactWindow && {
        AMA_COMPACT_WINDOW: String(options.compactWindow),
      }),
    },
    fixed,
  });

  // The IDs of this logic's commands. Pi answers whichever logic is
  // attached, so an answer to an earlier logic's command must find none
  // (E-pi, F8).
  const tag = crypto.randomUUID().slice(0, 8);
  let count = 0;
  /** The commands that wait for their response, by ID. */
  const calls = new Map<
    string,
    { resolve: (data: Line) => void; reject: (err: Error) => void }
  >();
  let exited = false;
  /** Between agent_start and agent_settled. */
  let running = false;
  /** The assistant message that Pi writes now, whose start this logic saw. */
  let writing: string | null = null;
  let thinking = options.effort;
  /** The dialogs that wait for an answer, by Pi's ID. */
  const dialogs = new Map<
    string,
    { method: string; options: string[]; timer?: Timer }
  >();
  /**
   * The error of the newest run of each of ama's own commands, such as
   * /ama-rewind, by its name: Pi answers a command that failed as handled,
   * and tells the error as an extension_error.
   */
  const commandErrors = new Map<string, string>();
  /** The answers of side questions, by their IDs, until their prompt's response. */
  const sideAnswers = new Map<string, { answer?: string; error?: string }>();
  /** The commands that Pi offers, once asked, with the path of each one's source. */
  let commands: Map<string, string> | null = null;
  /** The notifications that come while an /mcp command runs, or null. */
  let mcpNotes: { text: string; type: string }[] | null = null;
  /** The MCP commands, one after the other (inMcpOrder). */
  let mcpOrder: Promise<unknown> = Promise.resolve();

  async function write(line: Line): Promise<void> {
    if (exited) throw new Error("pi has ended");
    child.write(JSON.stringify(line));
  }

  /** Sends a command and waits for its response's data. */
  function call(type: string, fields: Line = {}): Promise<Line> {
    const id = `${tag}-${++count}`;
    return new Promise((resolve, reject) => {
      calls.set(id, { resolve, reject });
      write({ id, type, ...fields }).catch((err) => {
        calls.delete(id);
        reject(err);
      });
    });
  }

  /**
   * Sends a prompt. Pi answers a plain prompt at once, so its refusal fails
   * the call, and the runner keeps the prompt. The prompt that runs an
   * extension command answers only when the command ends, also after its
   * dialogs, and the runner answers a dialog only after this call returns.
   * So the call does not wait for that response, which comes to
   * onPromptResponse.
   */
  async function sendPrompt(prompt: Prompt, behavior: "followUp" | "steer") {
    const fields = {
      message: prompt.text,
      images: await Promise.all(prompt.images.map(readImage)),
      // During a run Pi refuses a prompt without it. On an idle Pi either
      // one starts a run.
      streamingBehavior: behavior,
    };
    if (prompt.text.startsWith("/")) {
      await write({
        id: `prompt-${tag}-${++count}`,
        type: "prompt",
        ...fields,
      });
    } else {
      await call("prompt", fields);
    }
  }

  function onPromptResponse(line: Line) {
    const data = (line.data ?? {}) as Line;
    if (line.success && data.disposition !== "handled") return;
    if (!line.success) {
      onEvent({ type: "note", text: `Pi refused a prompt: ${line.error}` });
    }
    // No run started, so the runner must not wait for its end. Pi does not
    // say when a dialog goes away, but the command that asked has ended.
    if (!running) {
      dropDialogs();
      onEvent({ type: "activity", activity: "idle" });
    }
  }

  /**
   * A dialog of an extension becomes a request, with the time it ends,
   * which counts from when the holder got the line (E-pi, F5).
   */
  function onDialog(line: Line, at: number) {
    const id = String(line.id);
    const method = String(line.method);
    if (method === "notify") {
      const message = String(line.message);
      if (!message.startsWith(SIDE_MARK)) {
        mcpNotes?.push({ text: message, type: String(line.notifyType) });
        // Pi tells it after its start and after a reload, once the servers
        // connected or failed.
        if (message.startsWith(MCP_ATTENTION)) probeMcp();
        return log(`pi notes: ${message}`);
      }
      const { id: sideId, ...body } = JSON.parse(
        message.slice(SIDE_MARK.length),
      );
      sideAnswers.set(String(sideId), body);
      return;
    }
    // setStatus, setWidget, setTitle, and set_editor_text have no place here.
    if (!DIALOGS.includes(method)) return;
    const choices =
      method === "select"
        ? (line.options as string[])
        : method === "confirm"
          ? ["Yes", "No"]
          : [];
    const timeout = typeof line.timeout === "number" ? line.timeout : null;
    const endsAt = timeout === null ? null : at + timeout;
    addDialog(id, method, choices, endsAt);
    const text = [line.title, line.message, line.prefill]
      .filter((part) => typeof part === "string" && part)
      .join("\n\n");
    const request: HarnessRequest = {
      kind: choices.length > 0 ? "choice" : "form",
      harnessId: id,
      question: {
        agent: "pi",
        tool: method,
        callId: id,
        questions: [
          {
            id,
            header: "",
            question: text,
            options: choices.map((label) => ({
              label,
              description: "",
              preview: "",
            })),
            multiSelect: false,
            other: choices.length === 0,
          },
        ],
      },
      endsAt,
      endsWithPrompt: false,
    };
    onEvent({ type: "request", request });
  }

  function addDialog(
    id: string,
    method: string,
    choices: string[],
    endsAt: number | null,
  ) {
    dialogs.set(id, {
      method,
      options: choices,
      // Pi answers by itself then, and says nothing (E7).
      timer:
        endsAt === null
          ? undefined
          : setTimeout(dropDialog, Math.max(0, endsAt - Date.now()), id),
    });
  }

  function dropDialog(id: string) {
    const dialog = dialogs.get(id);
    if (!dialog) return;
    clearTimeout(dialog.timer);
    dialogs.delete(id);
    onEvent({ type: "request-gone", harnessId: id });
  }

  function dropDialogs() {
    for (const id of [...dialogs.keys()]) dropDialog(id);
  }

  async function answer(id: string, answers: Answer[]) {
    const dialog = dialogs.get(id);
    if (!dialog) return;
    clearTimeout(dialog.timer);
    dialogs.delete(id);
    const pick = answers[0]?.picks[0];
    let response: Line;
    if (dialog.method === "confirm") {
      response =
        pick === undefined ? { cancelled: true } : { confirmed: pick === 0 };
    } else if (dialog.options.length === 0) {
      response = { value: answers[0]?.text ?? "" };
    } else {
      const option = pick === undefined ? undefined : dialog.options[pick];
      response = option === undefined ? { cancelled: true } : { value: option };
    }
    await write({ type: "extension_ui_response", id, ...response });
  }

  /** Asks Pi how full the context is and what the session has cost so far. */
  async function readStats() {
    try {
      const stats = await call("get_session_stats");
      const usage = stats.contextUsage as Line | undefined;
      // The tokens are null right after a compaction.
      if (
        typeof usage?.tokens === "number" &&
        typeof usage.contextWindow === "number"
      ) {
        onEvent({
          type: "context",
          tokens: usage.tokens,
          window: usage.contextWindow,
        });
      }
      if (typeof stats.cost === "number" && Number.isFinite(stats.cost)) {
        const tokens = stats.tokens as Line | undefined;
        onEvent({
          type: "cost",
          cost:
            stats.cost > 0
              ? {
                  usd: stats.cost,
                  input: tokenCount(tokens?.input),
                  cacheRead: tokenCount(tokens?.cacheRead),
                  cacheWrite: tokenCount(tokens?.cacheWrite),
                  output: tokenCount(tokens?.output),
                }
              : null,
        });
      }
    } catch (err) {
      log(`cannot read Pi's stats: ${errorMessage(err)}`);
    }
  }

  function onLine(line: Line, at: number) {
    switch (line.type) {
      case "response": {
        const id = String(line.id ?? "");
        if (id.startsWith("prompt-")) return onPromptResponse(line);
        const waiting = calls.get(id);
        if (!waiting) return;
        calls.delete(id);
        if (line.success) waiting.resolve((line.data ?? {}) as Line);
        else waiting.reject(new Error(`pi: ${line.error}`));
        return;
      }
      case "agent_start":
        running = true;
        return onEvent({ type: "activity", activity: "working" });
      // The reply while Pi writes it. A text delta counts only in a message
      // whose start this logic saw.
      case "message_start": {
        const m = line.message as Line | undefined;
        writing = m?.role === "assistant" ? piMessageId(m) : null;
        return;
      }
      // Each model call ends in an assistant message with its usage. Pi's
      // input tokens leave out the cached ones.
      case "message_end": {
        const m = line.message as Line | undefined;
        const usage = m?.role === "assistant" ? (m.usage as Line) : undefined;
        const read = tokenCount(usage?.cacheRead);
        const prompt =
          tokenCount(usage?.input) + read + tokenCount(usage?.cacheWrite);
        if (prompt > 0) {
          onEvent({ type: "cache", call: { prompt, read, life: null } });
        }
        return;
      }
      case "message_update": {
        const delta = line.assistantMessageEvent as Line | undefined;
        if (delta?.type === "text_delta" && writing !== null) {
          onEvent({ type: "text", id: writing, text: String(delta.delta) });
        }
        return;
      }
      // agent_end can be followed by retries, steers, and follow-ups.
      case "agent_settled":
        running = false;
        dropDialogs();
        onEvent({ type: "turn-end" });
        return void readStats();
      // Idle cache warming and extension pi.appendUsage() bill between turns.
      case "entry_appended": {
        const entry = line.entry as Line | undefined;
        if (entry?.type === "usage") return void readStats();
        return;
      }
      case "extension_ui_request":
        return onDialog(line, at);
      case "thinking_level_changed":
        thinking = String(line.level);
        return onEvent({ type: "settings", settings: { effort: thinking } });
      case "tool_execution_start":
        return onEvent({
          type: "call-start",
          call: {
            tool: String(line.toolName),
            title: callTitle(line),
            harnessId: String(line.toolCallId),
          },
        });
      case "tool_execution_end":
        return onEvent({
          type: "call-end",
          harnessId: String(line.toolCallId),
        });
      case "extension_error":
        if (String(line.extensionPath).startsWith("command:ama-")) {
          commandErrors.set(
            String(line.extensionPath).slice("command:".length),
            String(line.error),
          );
        }
        return log(`pi: ${line.extensionPath}: ${line.error}`);
    }
  }

  const ended = (async () => {
    for await (const { text, at } of child.lines) {
      // A line of another shape, as from a newer Pi, must not end the
      // runner: it takes what it knows and skips the rest.
      try {
        const line = JSON.parse(text);
        if (line && typeof line === "object") onLine(line, at);
      } catch (err) {
        log(
          `pi: cannot read the line ${text.slice(0, 200)}: ${errorMessage(err)}`,
        );
      }
    }
    exited = true;
    for (const waiting of calls.values()) {
      waiting.reject(new Error("pi has ended"));
    }
    calls.clear();
  })();
  void (async () => {
    for await (const line of child.stderr) log(`pi: ${line}`);
  })();
  // An attach takes the dialogs that wait from the record: Pi cannot list
  // them (E-pi, F4). A dialog of the record that has ended by now goes.
  for (const r of attach?.requests ?? []) {
    const { tool, questions } = r.question;
    if (r.endsAt !== null && r.endsAt <= Date.now()) continue;
    const labels = questions[0]?.options.map((o) => o.label) ?? [];
    addDialog(
      r.harnessId,
      tool,
      tool === "select" ? labels : tool === "confirm" ? ["Yes", "No"] : [],
      r.endsAt,
    );
  }

  // Pi answers its first command when it is ready, and names the session
  // file, which a new session writes only with its first prompt (E7).
  let state: Line;
  try {
    state = await call("get_state");
  } catch (err) {
    // At an attach, the next logic goes on with Pi.
    if (attach) throw err;
    child.kill("SIGTERM");
    await ended;
    if (written) await rm(written, { force: true });
    const { code, signal } = await child.exited;
    throw new Error(
      `pi did not start (exit code ${code}, signal ${signal}): ${errorMessage(err)}`,
    );
  }
  /** Names the session of get_state's answer, unless `named`, and what Pi runs with. */
  function report(state: Line, named = false): void {
    if (!named) {
      onEvent({
        type: "conversation",
        conversation: {
          source: "ama:pi",
          agent: "pi",
          kind: "path",
          value: String(state.sessionFile),
          configDir,
        },
      });
    }
    // Such as "low" for "off" on a model without "off".
    const model = state.model as Line | undefined;
    thinking = String(state.thinkingLevel);
    onEvent({
      type: "settings",
      settings: {
        ...(model && { model: `${model.provider}/${model.id}` }),
        effort: thinking,
      },
    });
  }
  // The record knows the session already at an attach.
  report(state, attach !== null);
  if (attach) {
    // A command's dialog waits without a run (E-pi, F4).
    // Not streaming, it may still wait in a command's dialog, which no run
    // shows (E-pi, F4).
    running = state.isStreaming === true;
    onEvent({
      type: "state",
      working: running ? true : dialogs.size > 0 ? null : false,
      requests: [...dialogs.keys()],
    });
  } else {
    onEvent({ type: "activity", activity: "idle" });
  }
  void readStats();
  // The exit comes after the last event.
  void ended.then(async () =>
    onEvent({ type: "exit", ...(await child.exited) }),
  );

  /**
   * Whether the Pi that runs offers the command. A Pi without it would send
   * the command's text to the model as a prompt.
   */
  async function has(name: string): Promise<boolean> {
    return (await commandSource(name)) !== undefined;
  }

  /** The path of the command's source, such as "builtin:mcp", or undefined without the command. */
  async function commandSource(name: string): Promise<string | undefined> {
    if (!commands) {
      const { commands: list } = await call("get_commands");
      commands = new Map();
      // Pi lists the extension commands first, then the prompt templates and
      // the skills, and runs the first one of a name.
      for (const c of list as {
        name: string;
        sourceInfo?: { path?: string };
      }[]) {
        if (!commands.has(c.name))
          commands.set(c.name, c.sourceInfo?.path ?? "");
      }
    }
    return commands.get(name);
  }

  /**
   * Whether Pi runs its built-in MCP, whose /mcp text the adapter reads:
   * false when Pi runs without MCP. Throws for a /mcp of another extension,
   * such as pi-mcp-adapter, which replaces the built-in one and prints
   * another text.
   */
  async function builtinMcp(): Promise<boolean> {
    const source = await commandSource("mcp");
    if (source === undefined) return false;
    if (source !== "builtin:mcp") {
      throw new Error(
        `this agent's Pi takes /mcp from ${source || "an extension"}, not from Pi's built-in MCP, and ama reads only the built-in one`,
      );
    }
    return true;
  }

  /**
   * Runs Pi's MCP commands one after the other, each once Pi answered the
   * one before, so that each gets its own notifications. Pi's /mcp waits for
   * the servers' start anyway. The runner's time limit ends a caller's wait.
   */
  function inMcpOrder<T>(fn: () => Promise<T>): Promise<T> {
    const run = mcpOrder.then(fn);
    mcpOrder = run.catch(() => {});
    return run;
  }

  /**
   * Runs Pi's /mcp with its arguments, and returns the notifications that
   * came meanwhile: Pi's MCP extension tells its results only that way,
   * before the prompt's response, and runs without a turn (rpc-commands.md).
   * Another extension's notification can come too.
   */
  async function mcpCommand(
    args: string,
  ): Promise<{ text: string; type: string }[]> {
    const notes: { text: string; type: string }[] = [];
    mcpNotes = notes;
    try {
      await call("prompt", { message: `/mcp ${args}`.trim() });
    } finally {
      mcpNotes = null;
    }
    return notes;
  }

  const noMcp = () =>
    new Error("this agent's Pi has no /mcp: its MCP support is off");

  /**
   * The MCP servers, as Pi's /mcp prints them, and none when Pi runs without
   * MCP. A read whose notifications name no status fails, so that it clears
   * no issue.
   */
  // A declaration, since a notice during the start can call it (probeMcp).
  function mcpStatus(): Promise<LiveMcpServer[]> {
    return inMcpOrder(async () => {
      if (!(await builtinMcp())) return [];
      const notes = await mcpCommand("");
      // Without a valid server, Pi prints only the config's errors and
      // overrides, or that it has none.
      const status = notes.findLast(
        (n) =>
          n.type === "info" &&
          (n.text.startsWith("No MCP servers") ||
            /^(config error|overridden): /m.test(n.text) ||
            parseMcpStatus(n.text).length > 0),
      );
      if (!status) throw new Error("Pi's /mcp told no status");
      return parseMcpStatus(status.text);
    });
  }

  /** Reads the MCP servers and reports their issues. A failed read goes to the log. */
  function probeMcp(): void {
    mcpStatus().then(
      (servers) =>
        onEvent({ type: "mcp-issues", issues: extractMcpIssues(servers) }),
      (err) => log(`cannot read Pi's MCP servers: ${errorMessage(err)}`),
    );
  }

  /**
   * Pi takes an /mcp command also during a turn, but a reconnect or a reload
   * then pulls the servers away from the turn's tool calls, and Pi cannot
   * reload while it runs (extensions.md, "ctx.reload()"). So the check comes
   * right before the command goes out.
   */
  function refuseInTurn(what: string): void {
    if (running) throw new Error(`Pi cannot ${what} during a turn`);
  }

  async function interrupt(): Promise<void> {
    // abort goes on with Pi's own queue, so it is emptied first.
    const queue = await call("clear_queue");
    const dropped = [
      ...((queue.steering as string[]) ?? []),
      ...((queue.followUp as string[]) ?? []),
    ];
    if (dropped.length > 0) {
      onEvent({
        type: "note",
        text: `the interrupt dropped what Pi held for the turn: ${dropped.join(" | ")}`,
      });
    }
    await call("abort");
  }

  /**
   * Appends a merge's turns to the live session file, and has Pi load the
   * same file again with switch_session (BRIEF.org, "Merges"). The file
   * only grows and keeps its ID, and the process stays, but the session's
   * extensions start again. During a turn, the switch would end it, so the
   * runner calls it only between turns.
   * lessismore: the entries hang off the file's last line, which is Pi's
   * leaf, or the label line of an ama rewind that no turn followed yet,
   * which hangs off it. Revisit when a merge lands on a dropped branch.
   */
  async function merge(history: MergeHistory): Promise<void> {
    if (running) throw new Error("Pi works on a turn");
    const state = await inTime(
      call("get_state"),
      MERGE_STEP_MS,
      "Pi did not answer get_state",
    );
    const file = String(state.sessionFile);
    const model = state.model as Line | undefined;
    const text = existsSync(file) ? await Bun.file(file).text() : "";
    const last = text.trimEnd().split("\n").at(-1);
    const lines = piMergeLines(history, {
      parent: last ? (JSON.parse(last).id ?? null) : null,
      time: Date.now(),
      model: model ? `${model.provider}/${model.id}` : null,
    });
    const gap = text === "" || text.endsWith("\n") ? "" : "\n";
    const appended = `${gap}${lines.join("\n")}\n`;
    await appendFile(file, appended);
    // Pi did not load a merge whose switch failed or was cancelled, so the
    // file must not hold it either, also when Pi answers after the limit,
    // but only while the merge's lines still end the file: after the limit,
    // the next prompt may have run, and its entries stay.
    // lessismore: after the limit without an answer, or after entries that
    // followed the merge, the file keeps the merge. Revisit when a switch
    // hangs in use.
    const before = Buffer.byteLength(text);
    const undo = async () => {
      if ((await stat(file)).size === before + Buffer.byteLength(appended))
        await truncate(file, before);
    };
    const switching = call("switch_session", { sessionPath: file }).then(
      async (switched) => {
        if (switched.cancelled !== true) return;
        await undo();
        throw new Error("an extension of Pi cancelled the merge's reload");
      },
      async (err) => {
        await undo();
        throw err;
      },
    );
    await inTime(switching, MERGE_STEP_MS, "Pi did not load the merge");
    void readStats();
  }

  /**
   * Runs an /autocompact through the extension's /ama-autocompact, which
   * runs no turn. The runner sends a command only between turns.
   */
  async function setCompactWindow(window: number | null): Promise<void> {
    if (!(await has("ama-autocompact"))) {
      throw new Error(
        "this agent's Pi started before /autocompact: restart the agent",
      );
    }
    commandErrors.delete("ama-autocompact");
    await call("prompt", { message: `/ama-autocompact ${window ?? "auto"}` });
    const error = commandErrors.get("ama-autocompact");
    if (error) throw new Error(`Pi refused /autocompact: ${error}`);
    onEvent({ type: "settings", settings: { compactWindow: window } });
    onEvent({ type: "activity", activity: "idle" });
  }

  return {
    merge,
    prompt: async (prompt) => {
      const window = autocompactWindow(prompt.text);
      if (window === undefined) await sendPrompt(prompt, "followUp");
      else await setCompactWindow(window);
    },
    steer: (prompt) => sendPrompt(prompt, "steer"),
    interrupt,
    answer,
    set: async ({ model, effort, permissionMode }: Settings) => {
      if (permissionMode) throw new Error("Pi has no permission modes");
      // A new model resets the thinking level, so it goes in again.
      const level = effort ?? (model ? thinking : null);
      if (model) {
        const slash = model.indexOf("/");
        if (slash < 1) throw new Error(`a Pi model is provider/ID: ${model}`);
        await call("set_model", {
          provider: model.slice(0, slash),
          modelId: model.slice(slash + 1),
        });
      }
      if (level) await call("set_thinking_level", { level });
    },
    rewind: async (promptId, files) => {
      if (files) throw new Error("Pi cannot restore files");
      commandErrors.delete("ama-rewind");
      const result = await call("prompt", {
        message: `/ama-rewind ${promptId}`,
      });
      const rewindError = commandErrors.get("ama-rewind");
      if (rewindError) throw new Error(`Pi refused the rewind: ${rewindError}`);
      // Pi 1.5.2 ends with code 1 when an extension of -e fails to load, so
      // the start fails, and an agent always has the command (S5.4).
      // lessismore: a Pi that started without the command has sent its text to the model as a prompt by now. Revisit when Pi starts on after a failed load.
      if (result.disposition !== "handled") {
        throw new Error("Pi has no /ama-rewind: its extension did not load");
      }
      await readStats();
    },
    // Pi's /new is its terminal's: RPC has new_session.
    clear: async () => {
      const { cancelled } = await call("new_session");
      if (cancelled) throw new Error("an extension of Pi kept the session");
      report(await call("get_state"));
      await readStats();
    },
    // The extension's /ama-side, which runs at once, also during a turn,
    // and notifies its answer before the prompt's response (BRIEF.org, "Side question").
    side: async (question, history) => {
      if (!(await has("ama-side"))) {
        throw new Error(
          "this agent's Pi started before side questions: restart the agent",
        );
      }
      const id = `${tag}-side-${++count}`;
      try {
        await call("prompt", {
          message: `/ama-side ${JSON.stringify({ id, question, history })}`,
        });
        const body = sideAnswers.get(id);
        if (body?.answer) return body.answer;
        throw new Error(body?.error ?? "Pi gave no answer");
      } finally {
        sideAnswers.delete(id);
      }
    },
    mcpStatus,
    mcpReconnect: (name) =>
      inMcpOrder(async () => {
        if (!(await builtinMcp())) throw noMcp();
        refuseInTurn("reconnect an MCP server");
        const notes = await mcpCommand(`reconnect ${name}`);
        // Pi confirms a reconnect, and refuses one in an error or a warning,
        // such as for a disabled server.
        if (
          notes.some((n) =>
            n.text.startsWith(`Reconnected to MCP server "${name}"`),
          )
        ) {
          return;
        }
        const refusal = notes.filter(
          (n) => n.type === "error" || n.type === "warning",
        );
        throw new Error(
          refusal.map((n) => n.text).join("\n") ||
            "Pi did not confirm the reconnect",
        );
      }),
    mcpReload: () =>
      inMcpOrder(async () => {
        if (!(await has("ama-reload"))) {
          throw new Error(
            "this agent's Pi started before the reload: restart the agent",
          );
        }
        // lessismore: Pi checks for a run only at the start of a reload, so a
        // prompt that the runner sends meanwhile runs while Pi loads its
        // extensions again. Revisit when a reload ever breaks such a run.
        refuseInTurn("reload");
        commandErrors.delete("ama-reload");
        await call("prompt", { message: "/ama-reload" });
        const error = commandErrors.get("ama-reload");
        if (error) throw new Error(`Pi refused the reload: ${error}`);
        // A reload loads the extensions and their commands again.
        commands = null;
      }),
    stop: async () => {
      const timer = setTimeout(() => child.kill("SIGKILL"), 5000);
      // A closed stdin also aborts a turn (E7), but a later Pi may wait for
      // it, so a close during a turn interrupts first.
      if (running) await interrupt().catch(() => {});
      child.end();
      await ended;
      clearTimeout(timer);
    },
  };
}

/**
 * The MCP servers in the text of Pi's /mcp outside the terminal's UI: a line
 * "<name>: <state>[, <n> tools] (<exposure>)" per server, with the error of
 * one that is not connected on the indented lines below it, and lines of the config's errors and
 * overrides. A text of another shape names no server.
 * lessismore: the text of Pi 1.7.0, which says no more than this. Revisit
 * when Pi's RPC lists the MCP servers as data.
 */
export function parseMcpStatus(text: string): LiveMcpServer[] {
  const servers: LiveMcpServer[] = [];
  /** The server whose error the indented lines continue, or null. */
  let current: LiveMcpServer | null = null;
  for (const line of text.split("\n")) {
    if (line.startsWith("    ") && current) {
      const error = line.trim();
      current.error = current.error ? `${current.error}\n${error}` : error;
      continue;
    }
    current = null;
    if (/^(config error|overridden): /.test(line)) continue;
    const server = /^([A-Za-z0-9_-]+): (.+) \([^()]*\)$/.exec(line);
    if (!server) continue;
    const [, name, state] = server as unknown as [string, string, string];
    current = { name, status: piMcpStatus(state) };
    servers.push(current);
  }
  return servers;
}

/** The status of a server's state in Pi's /mcp. */
function piMcpStatus(state: string): McpConnectionStatus {
  if (state.startsWith("needs sign-in")) return "needs-auth";
  if (state.startsWith("connected")) return "connected";
  if (state.startsWith("failed")) return "failed";
  if (state === "disabled") return "disabled";
  if (state.startsWith("connecting") || state === "starting") return "pending";
  // Such as "disconnected, reconnects on next call".
  return "unknown";
}

/**
 * The arguments of the conversation, the model, and the thinking level.
 * `written` is the session file that writeHistory wrote for a start from a
 * history, which Pi opens as any other.
 */
function piArgs(
  { model, effort, from }: AdapterOptions,
  written: string | null,
): string[] {
  const args: string[] = [];
  // Without the flags, a resumed session gets the settings' default (E7).
  if (model) args.push("--model", model);
  if (effort) args.push("--thinking", effort);
  if (written) return [...args, "--session", written];
  if (!from || !("conversation" in from)) {
    return [...args, "--session-id", crypto.randomUUID()];
  }
  const { kind, value } = from.conversation;
  if (kind === "path" && isAbsolute(value) && existsSync(value)) {
    // --fork copies the whole session into a new file at once.
    return [...args, from.fork ? "--fork" : "--session", value];
  }
  // Pi writes a session's file only with its first prompt (E7), so an agent
  // that got none has no file. Its resume starts the session again under the
  // file name's ID, in a file with a new time. --session with the missing
  // path would start a session under another ID (S5.4).
  const id = from.fork
    ? undefined
    : /_([0-9a-f-]{36})\.jsonl$/.exec(value)?.[1];
  if (kind !== "path" || !id) {
    throw new Error(`the Pi session file ${value} is not there`);
  }
  return [...args, "--session-id", id];
}

/**
 * Writes a harness switch's history as a new session file (pi-writer.ts),
 * where Pi puts a session of the agent's folder by default, and gives its
 * path. A start that fails removes it, since Pi lists it otherwise.
 * lessismore: Pi's own folder can also come from --session-dir,
 * PI_CODING_AGENT_SESSION_DIR, or sessionDir in its settings, and then Pi's
 * list of the folder's sessions misses this file, which --session opens
 * all the same. Revisit when a profile sets one.
 */
async function writeHistory(
  history: History,
  options: AdapterOptions,
  configDir: string,
): Promise<string> {
  // Pi's session IDs are UUIDv7, and its file names start with the time.
  // Pi names the folder after its working folder's real path (getcwd).
  const cwd = await realpath(options.cwd);
  const id = Bun.randomUUIDv7();
  const time = Date.now();
  const folder = join(
    configDir,
    "sessions",
    `--${cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`,
  );
  const file = join(
    folder,
    `${new Date(time).toISOString().replace(/[:.]/g, "-")}_${id}.jsonl`,
  );
  const lines = piSessionLines(history.items, history.marker.text, {
    id,
    cwd,
    time,
    model: options.model,
  });
  await mkdir(folder, { recursive: true, mode: 0o700 });
  // Pi lists the folder's .jsonl files, so a half-written file must not end
  // in .jsonl.
  const temporary = `${file}.tmp`;
  try {
    await writeFile(temporary, `${lines.join("\n")}\n`, { mode: 0o600 });
    await rename(temporary, file);
  } catch (err) {
    await rm(temporary, { force: true });
    throw err;
  }
  return file;
}

/**
 * Writes the fork of the session file `source` that ends before the prompt
 * entry `next`, as Pi's own /fork does: a new file next to it, with a new
 * header that names it as the parent, and the entries of the path from the
 * session's start to the prompt's parent. Returns its path.
 */
async function writeCut(source: string, next: string): Promise<string> {
  const lines = (await readFile(source, "utf8"))
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  const byId = new Map(
    lines.flatMap((l) => (typeof l.id === "string" ? [[l.id, l]] : [])),
  );
  const prompt = byId.get(next);
  if (!prompt) throw new Error(`the Pi session ${source} has no entry ${next}`);
  const path: Record<string, unknown>[] = [];
  for (
    let line = byId.get(prompt.parentId as string);
    line && !path.includes(line);
    line = byId.get(line.parentId as string)
  )
    path.unshift(line);
  const header = lines.find((l) => l.type === "session") ?? {};
  const id = Bun.randomUUIDv7();
  const time = new Date().toISOString();
  const file = join(
    dirname(source),
    `${time.replace(/[:.]/g, "-")}_${id}.jsonl`,
  );
  const text = [
    { ...header, id, timestamp: time, parentSession: source },
    ...path,
  ]
    .map((line) => JSON.stringify(line))
    .join("\n");
  // Pi lists the folder's .jsonl files, so a half-written file must not end
  // in .jsonl.
  await writeFile(`${file}.tmp`, `${text}\n`, { mode: 0o600 });
  await rename(`${file}.tmp`, file);
  return file;
}

/** An image file as Pi's image content. */
async function readImage(path: string) {
  const file = Bun.file(path);
  const data = Buffer.from(await file.arrayBuffer()).toString("base64");
  return { type: "image", data, mimeType: file.type.split(";")[0] };
}

/** The command of a shell call, the path of a file tool, or the tool's name. */
function callTitle(line: Line): string {
  const args = (line.args ?? {}) as Line;
  const title =
    typeof args.command === "string"
      ? args.command
      : typeof args.path === "string"
        ? args.path
        : String(line.toolName);
  return title.slice(0, 200);
}
