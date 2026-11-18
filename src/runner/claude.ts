// The adapter of Claude Code, through the Agent SDK. It runs one query() with
// a stream of prompts that stays open for the agent's life, and turns the
// SDK's messages into the adapter's events. RUNTIME.org, "The harness
// adapters", part "Claude", is the spec, and docs/runtime/E1, E2, E3, and E9
// hold the facts behind it.

import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  type EffortLevel,
  type PermissionMode,
  query,
  type SDKMessage,
  type SDKUserMessage,
  type SpawnOptions,
} from "@anthropic-ai/claude-agent-sdk";
import type {
  Adapter,
  AdapterEvent,
  AdapterOptions,
  Prompt,
} from "./adapter.ts";
import type { Conversation } from "./record.ts";

export async function startClaude(options: AdapterOptions): Promise<Adapter> {
  const { from, env, log } = options;
  const configDir = env.CLAUDE_CONFIG_DIR || join(env.HOME ?? "", ".claude");
  const conversation = (id: string): Conversation => ({
    source: "ama:claude",
    agent: "claude",
    kind: "id",
    value: id,
    configDir,
  });
  // A new conversation and a fork get their ID from here, so that the record
  // names it before the first prompt.
  let current =
    from && !from.fork ? from.conversation.value : crypto.randomUUID();
  let started = false;
  const onEvent = (event: AdapterEvent) => {
    if (started) options.onEvent(event);
  };

  // The prompts, as the SDK reads them. Each one is taken once the SDK asks
  // for the next one, which it does after it wrote this one to Claude's
  // stdin. One that Claude never took fails, so that the runner keeps it in
  // the queue.
  type Item = {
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
  async function send(prompt: Prompt, priority?: "next") {
    if (ended) throw new Error("Claude has ended");
    const message: SDKUserMessage = {
      type: "user",
      message: { role: "user", content: await content(prompt) },
      parent_tool_use_id: null,
      // Without it, the transcript counts the prompt as no prompt of
      // Robert's, and a message during a turn shows as context (E3).
      origin: { kind: "human" },
      // The rewind of S2.5 names a prompt by this ID (E9).
      uuid: crypto.randomUUID(),
      ...(priority && { priority }),
    };
    await new Promise<void>((taken, failed) => {
      inbox.push({ message, taken, failed });
      wake();
    });
  }

  let exited: Promise<{ code: number | null; signal: string | null }> | null =
    null;
  // The adapter starts Claude itself, so that the profile's arguments come
  // before the SDK's, and the exit names its code or signal.
  function spawnClaude(spawnOptions: SpawnOptions) {
    const child = spawn(
      spawnOptions.command,
      [...options.args, ...spawnOptions.args],
      {
        cwd: spawnOptions.cwd,
        env: spawnOptions.env,
        // The SDK aborts it only after it closed Claude's stdin and gave it
        // time to end.
        signal: spawnOptions.signal,
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    exited = new Promise((resolve) => {
      child.once("exit", (code, signal) => resolve({ code, signal }));
    });
    child.on("error", (err) => log(`claude: ${err.message}`));
    let text = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      const lines = (text + chunk).split("\n");
      text = lines.pop() ?? "";
      for (const line of lines) log(`claude: ${line}`);
    });
    return child;
  }

  const q = query({
    prompt: prompts(),
    options: {
      pathToClaudeCodeExecutable: options.command,
      spawnClaudeCodeProcess: spawnClaude,
      cwd: options.cwd,
      env,
      // As a terminal has them: CLAUDE.md, skills, hooks, and MCP servers (E1).
      settingSources: ["user", "project", "local"],
      systemPrompt: { type: "preset", preset: "claude_code" },
      // The settings files may not hold the effort that the record names (E1).
      model: options.model ?? undefined,
      effort: (options.effort ?? undefined) as EffortLevel | undefined,
      permissionMode: (options.permissionMode ?? undefined) as
        | PermissionMode
        | undefined,
      // So that an agent can switch into the mode that asks nothing.
      allowDangerouslySkipPermissions: true,
      // For the rewind with the files (E9).
      enableFileCheckpointing: true,
      // Without it Claude has no AskUserQuestion and no plan mode (E2).
      // lessismore: allows every call that reaches it. Revisit in S2.3,
      // which turns the calls into requests.
      canUseTool: async (tool, input) => {
        log(`allowed ${tool} without asking`);
        return { behavior: "allow", updatedInput: input };
      },
      ...(from === null
        ? { sessionId: current }
        : from.fork
          ? {
              resume: from.conversation.value,
              forkSession: true,
              sessionId: current,
            }
          : { resume: current }),
    },
  });

  /** The tool calls of the main thread that run, by their IDs. */
  const calls = new Set<string>();
  let working = false;
  function onMessage(message: SDKMessage) {
    // A sub-agent's messages name the call that runs it.
    if ("parent_tool_use_id" in message && message.parent_tool_use_id) return;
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
        // starts without a prompt (E3).
        if (message.subtype === "init") {
          working = true;
          onEvent({ type: "activity", activity: "working" });
        }
        return;
      case "assistant":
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
      case "user": {
        const blocks = message.message.content;
        if (typeof blocks === "string") return;
        for (const block of blocks) {
          if (block.type === "tool_result" && calls.delete(block.tool_use_id)) {
            onEvent({ type: "call-end", harnessId: block.tool_use_id });
          }
        }
        return;
      }
      case "result":
        working = false;
        calls.clear();
        onEvent({ type: "turn-end" });
        return;
    }
  }

  // The exit comes after the last message, so that no event follows it.
  const loop = (async () => {
    try {
      for await (const message of q) onMessage(message);
    } catch (err) {
      log(`claude: ${err instanceof Error ? err.message : String(err)}`);
    }
    q.close();
    endPrompts();
    const { code, signal } = (await exited) ?? { code: null, signal: null };
    onEvent({ type: "exit", code, signal });
  })();

  try {
    await q.initializationResult();
  } catch (err) {
    q.close();
    await loop;
    throw err;
  }
  started = true;
  onEvent({ type: "conversation", conversation: conversation(current) });
  onEvent({ type: "activity", activity: "idle" });

  return {
    prompt: (prompt) => send(prompt),
    // "next" reaches the model in the running turn, after its tool calls (E3).
    steer: (prompt) => send(prompt, "next"),
    interrupt: async () => {
      await q.interrupt();
    },
    // lessismore: no request reaches the record before S2.3.
    answer: async () => {
      throw new Error("the Claude adapter answers no request yet");
    },
    // lessismore: the switches come with S2.4.
    set: async () => {
      throw new Error("the Claude adapter switches no setting yet");
    },
    // lessismore: the rewind comes with S2.5.
    rewind: async () => {
      throw new Error("the Claude adapter cannot rewind yet");
    },
    stop: async () => {
      // close() ends Claude's stdin and kills Claude two seconds later. A
      // turn keeps Claude past that, so the turn ends first.
      if (working) await q.interrupt().catch(() => {});
      endPrompts();
      q.close();
      await loop;
    },
  };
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
