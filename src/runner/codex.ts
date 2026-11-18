// The adapter of Codex: one `codex app-server` per agent over stdio, with one
// thread. It speaks the app-server's JSON-RPC, which has no "jsonrpc" field,
// and turns the thread's events into the adapter's events. RUNTIME.org, "The
// harness adapters", part "Codex", is the spec, and docs/runtime/E6.org holds
// the protocol as Codex 0.169.1 speaks it.

import { join, resolve } from "node:path";
import type { Adapter, AdapterOptions, Prompt } from "./adapter.ts";
import { lines } from "./fake.ts";
import type { ToolCall } from "./record.ts";

/** A line of the app-server: a response, a server request, or a notification. */
interface Message {
  id?: number | string;
  method?: string;
  // biome-ignore lint/suspicious/noExplicitAny: the app-server's JSON, read by the fields that the adapter needs
  params?: any;
  // biome-ignore lint/suspicious/noExplicitAny: as above
  result?: any;
  error?: { message?: string };
}

export async function startCodex(options: AdapterOptions): Promise<Adapter> {
  const { from, onEvent, log, cwd } = options;
  const child = Bun.spawn([options.command, ...options.args, "app-server"], {
    cwd,
    env: options.env,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });

  let nextId = 1;
  const pending = new Map<
    number | string,
    // biome-ignore lint/suspicious/noExplicitAny: a result of the app-server
    { resolve: (result: any) => void; reject: (err: Error) => void }
  >();
  /** Set when the app-server's output ended, with the reason. */
  let ended: string | null = null;
  /** Whether the start is done, so that a failed start reports no exit. */
  let started = false;
  let threadId = from?.conversation.value ?? "";
  /** The running turn, or null. */
  let turnId: string | null = null;
  /**
   * A compaction runs as a turn of its own, which is no turn of the agent:
   * "asked" until it starts, then its turn's ID.
   */
  let compaction: string | null = null;
  /** The model and effort of the next turn. */
  let { model, effort } = options;
  /** Resolves the wait of stop() for the interrupted turn's end. */
  let turnEnded = () => {};

  function send(message: object): void {
    try {
      child.stdin.write(`${JSON.stringify(message)}\n`);
      void child.stdin.flush();
    } catch {
      // The app-server is gone. Its exit reports it.
    }
  }

  // biome-ignore lint/suspicious/noExplicitAny: a result of the app-server
  function request(method: string, params: object): Promise<any> {
    if (ended) return Promise.reject(new Error(ended));
    const id = nextId++;
    const answer = new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
    });
    send({ id, method, params });
    return answer;
  }

  function onMessage(m: Message): void {
    if (m.method === undefined) {
      const call = m.id === undefined ? undefined : pending.get(m.id);
      if (!call) return;
      pending.delete(m.id as number);
      if (m.error) call.reject(new Error(`codex: ${m.error.message}`));
      else call.resolve(m.result);
      return;
    }
    if (m.id !== undefined) {
      decline(m);
      return;
    }
    const params = m.params ?? {};
    // A sub-agent's thread sends its own turns over this connection.
    if (params.threadId !== undefined && params.threadId !== threadId) return;
    switch (m.method) {
      case "thread/status/changed":
        // The idle status comes just before turn/completed, which ends the
        // turn. An idle event first would let the runner send the next
        // prompt into the turn that is still ending.
        if (params.status?.type === "active") {
          onEvent({ type: "activity", activity: "working" });
        }
        return;
      case "turn/started":
        turnId = params.turn.id;
        if (compaction === "asked") compaction = turnId;
        onEvent({ type: "activity", activity: "working" });
        return;
      case "turn/completed": {
        const turn = params.turn;
        if (turn.id === turnId) turnId = null;
        turnEnded();
        if (turn.status === "failed") {
          onEvent({
            type: "note",
            text: `the turn failed: ${turn.error?.message ?? "no reason given"}`,
          });
        }
        if (turn.id === compaction) {
          compaction = null;
          onEvent({ type: "activity", activity: "idle" });
        } else {
          onEvent({ type: "turn-end" });
        }
        return;
      }
      case "item/started": {
        const call = toolCall(params.item);
        if (call) onEvent({ type: "call-start", call });
        return;
      }
      case "item/completed":
        if (toolCall(params.item)) {
          onEvent({ type: "call-end", harnessId: params.item.id });
        }
        return;
      case "thread/tokenUsage/updated": {
        const usage = params.tokenUsage;
        if (typeof usage.modelContextWindow === "number") {
          onEvent({
            type: "context",
            tokens: usage.last.totalTokens,
            window: usage.modelContextWindow,
          });
        }
        return;
      }
      case "error":
      case "warning":
      case "configWarning":
      case "deprecationNotice":
        log(`codex ${m.method}: ${JSON.stringify(params)}`);
        return;
    }
  }

  /**
   * Declines a request of the app-server with an error, and tells Robert.
   * lessismore: every request is declined. Revisit when S4.3 answers the
   * approvals, requestUserInput, and the MCP forms.
   */
  function decline(m: Message): void {
    send({
      id: m.id,
      error: { code: -32000, message: "all-my-agents declines this request" },
    });
    onEvent({
      type: "note",
      text: `declined the Codex request ${m.method}, which the runner does not answer yet`,
    });
  }

  // The exit comes after the last line, so that no event follows it.
  void (async () => {
    for await (const line of lines(child.stdout)) {
      let message: Message;
      try {
        message = JSON.parse(line);
      } catch {
        log(`codex: a line that is no JSON: ${line}`);
        continue;
      }
      onMessage(message);
    }
    await child.exited;
    ended = child.signalCode
      ? `codex app-server ended by the signal ${child.signalCode}`
      : `codex app-server exited with code ${child.exitCode}`;
    for (const call of pending.values()) call.reject(new Error(ended));
    pending.clear();
    if (!started) return;
    onEvent({
      type: "exit",
      code: child.signalCode ? null : child.exitCode,
      signal: child.signalCode,
    });
  })();
  void (async () => {
    for await (const line of lines(child.stderr)) log(`codex: ${line}`);
  })();

  try {
    await request("initialize", {
      clientInfo: { name: "all-my-agents", version: "1" },
      // requestUserInput and the plan mode are experimental.
      capabilities: { experimentalApi: true },
    });
    send({ method: "initialized" });
    // The page reads the rollout itself, so a resume and a fork load no
    // turns. An undefined model leaves the field out: Codex keeps its own.
    const opened = from
      ? await request(from.fork ? "thread/fork" : "thread/resume", {
          threadId: from.conversation.value,
          cwd,
          model: model ?? undefined,
          excludeTurns: true,
        })
      : await request("thread/start", { cwd, model: model ?? undefined });
    threadId = opened.thread.id;
  } catch (err) {
    child.kill("SIGKILL");
    await child.exited;
    throw err;
  }
  started = true;
  onEvent({
    type: "conversation",
    conversation: {
      source: "ama:codex",
      agent: "codex",
      kind: "id",
      value: threadId,
      configDir:
        options.env.CODEX_HOME ?? join(options.env.HOME ?? "", ".codex"),
    },
  });
  onEvent({ type: "activity", activity: "idle" });

  /**
   * The input items of a prompt: its text, its images, and the skill that it
   * names at its start with "$", as Codex's own prompt box takes it.
   */
  async function input(prompt: Prompt): Promise<object[]> {
    const items: object[] = [{ type: "text", text: prompt.text }];
    for (const path of prompt.images) {
      items.push({ type: "localImage", path: resolve(cwd, path) });
    }
    const name = /^\$(\S+)/.exec(prompt.text)?.[1];
    if (name) {
      const { data } = await request("skills/list", { cwds: [cwd] });
      const skill = data
        .flatMap((entry: { skills: unknown[] }) => entry.skills)
        .find(
          (s: { name: string; enabled: boolean }) =>
            s.name === name && s.enabled,
        );
      if (skill) items.push({ type: "skill", name, path: skill.path });
    }
    return items;
  }

  async function startTurn(prompt: Prompt): Promise<void> {
    const command = COMMANDS.get(prompt.text.trim());
    if (command) {
      compaction = "asked";
      await request(command, { threadId });
      return;
    }
    const result = await request("turn/start", {
      threadId,
      input: await input(prompt),
      model: model ?? undefined,
      effort: effort ?? undefined,
    });
    // Before turn/started, so that a steer right after finds the turn.
    turnId = result.turn.id;
  }

  return {
    prompt: startTurn,
    async steer(prompt) {
      if (turnId) {
        try {
          await request("turn/steer", {
            threadId,
            expectedTurnId: turnId,
            input: await input(prompt),
          });
          return;
        } catch (err) {
          // The turn ended before the steer came.
          if (!String(err).includes("no active turn to steer")) throw err;
        }
      }
      // A steer that finds no turn starts one. Working before the turn's end
      // comes in, so that the runner sends no queued prompt in between.
      onEvent({ type: "activity", activity: "working" });
      await startTurn(prompt);
    },
    async interrupt() {
      if (turnId) await request("turn/interrupt", { threadId, turnId });
    },
    answer: async () => {
      throw new Error("the Codex adapter answers no requests yet");
    },
    async set(settings) {
      // Codex takes both with each turn. The permission mode comes in S4.3.
      if (settings.model !== undefined) model = settings.model;
      if (settings.effort !== undefined) effort = settings.effort;
    },
    rewind: async () => {
      throw new Error("the Codex adapter cannot rewind yet");
    },
    async stop() {
      // An interrupt first, so that Codex ends the turn in its rollout.
      if (turnId && !ended) {
        const end = new Promise<void>((resolve) => {
          turnEnded = resolve;
        });
        await request("turn/interrupt", { threadId, turnId }).catch(() => {});
        await Promise.race([end, Bun.sleep(2000)]);
      }
      // The app-server ends when its input ends.
      try {
        child.stdin.end();
      } catch {
        // It ended already.
      }
      const timer = setTimeout(() => child.kill("SIGKILL"), 5000);
      await child.exited;
      clearTimeout(timer);
    },
  };
}

/**
 * The commands that the adapter takes at the start of a prompt, with the
 * app-server's call for each. Codex's protocol has no slash commands.
 */
const COMMANDS = new Map([["/compact", "thread/compact/start"]]);

/** The tool call that an item of the thread runs, or null for other items. */
// biome-ignore lint/suspicious/noExplicitAny: a ThreadItem of the app-server
function toolCall(item: any): ToolCall | null {
  const title = TOOL_TITLES[item?.type]?.(item);
  return title === undefined
    ? null
    : { tool: item.type, title, harnessId: item.id };
}

// biome-ignore lint/suspicious/noExplicitAny: a ThreadItem of the app-server
const TOOL_TITLES: Record<string, (item: any) => string> = {
  commandExecution: (item) => item.command,
  fileChange: (item) =>
    item.changes.map((c: { path: string }) => c.path).join(", "),
  mcpToolCall: (item) => `${item.server} ${item.tool}`,
  dynamicToolCall: (item) => item.tool,
  webSearch: (item) => item.query,
};
