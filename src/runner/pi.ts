// The adapter of Pi: one `pi --mode rpc` per agent, which takes commands as
// JSON lines on stdin and writes responses and events on stdout. RUNTIME.org,
// "The harness adapters", part "Pi", is the spec, and docs/runtime/E7.org
// holds the protocol's facts.

import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import type { Adapter, AdapterOptions, Prompt } from "./adapter.ts";

type Line = Record<string, unknown>;

export async function startPi(options: AdapterOptions): Promise<Adapter> {
  const { onEvent, log } = options;
  const child = Bun.spawn(
    [options.command, ...options.args, ...piArgs(options)],
    {
      cwd: options.cwd,
      env: options.env,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const configDir =
    options.env.PI_CODING_AGENT_DIR ||
    join(options.env.HOME || homedir(), ".pi", "agent");

  let count = 0;
  /** The commands that wait for their response, by ID. */
  const calls = new Map<
    string,
    { resolve: (data: Line) => void; reject: (err: Error) => void }
  >();
  let exited = false;
  /** Between agent_start and agent_settled. */
  let running = false;

  async function write(line: Line): Promise<void> {
    if (exited) throw new Error("pi has ended");
    child.stdin.write(`${JSON.stringify(line)}\n`);
    await child.stdin.flush();
  }

  /** Sends a command and waits for its response's data. */
  function call(type: string, fields: Line = {}): Promise<Line> {
    const id = String(++count);
    return new Promise((resolve, reject) => {
      calls.set(id, { resolve, reject });
      write({ id, type, ...fields }).catch((err) => {
        calls.delete(id);
        reject(err);
      });
    });
  }

  /**
   * Sends a prompt without waiting for its response: the prompt that runs an
   * extension command answers only when the command ends, also after its
   * dialogs, and the runner answers a dialog only after this call returns.
   * The response comes to onPromptResponse.
   */
  async function sendPrompt(prompt: Prompt, behavior: "followUp" | "steer") {
    const images = await Promise.all(prompt.images.map(readImage));
    const id = `prompt-${++count}`;
    await write({
      id,
      type: "prompt",
      message: prompt.text,
      images,
      // During a run Pi refuses a prompt without it. On an idle Pi either
      // one starts a run.
      streamingBehavior: behavior,
    });
  }

  function onPromptResponse(line: Line) {
    const data = (line.data ?? {}) as Line;
    if (line.success && data.disposition !== "handled") return;
    if (!line.success) {
      onEvent({ type: "note", text: `Pi refused a prompt: ${line.error}` });
    }
    // No run started, so the runner must not wait for its end.
    if (!running) onEvent({ type: "activity", activity: "idle" });
  }

  function onLine(line: Line) {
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
      // agent_end can be followed by retries, steers, and follow-ups.
      case "agent_settled":
        running = false;
        return onEvent({ type: "turn-end" });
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
        return log(`pi: ${line.extensionPath}: ${line.error}`);
    }
  }

  const ended = (async () => {
    for await (const text of lines(child.stdout)) {
      let line: unknown;
      try {
        line = JSON.parse(text);
      } catch {
        log(`pi wrote no JSON: ${text.slice(0, 200)}`);
        continue;
      }
      if (line && typeof line === "object") onLine(line as Line);
    }
    await child.exited;
    exited = true;
    for (const waiting of calls.values()) {
      waiting.reject(new Error("pi has ended"));
    }
    calls.clear();
  })();
  void (async () => {
    for await (const line of lines(child.stderr)) log(`pi: ${line}`);
  })();

  // Pi answers its first command when it is ready, and names the session
  // file, which a new session writes only with its first prompt (E7).
  let state: Line;
  try {
    state = await call("get_state");
  } catch (err) {
    child.kill();
    await ended;
    throw new Error(
      `pi did not start (exit code ${child.exitCode}, signal ${child.signalCode}): ${message(err)}`,
    );
  }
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
  onEvent({ type: "activity", activity: "idle" });
  // The exit comes after the last event.
  void ended.then(() =>
    onEvent({
      type: "exit",
      code: child.signalCode ? null : child.exitCode,
      signal: child.signalCode,
    }),
  );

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

  return {
    prompt: (prompt) => sendPrompt(prompt, "followUp"),
    steer: (prompt) => sendPrompt(prompt, "steer"),
    interrupt,
    answer: async () => {},
    set: async () => {},
    rewind: async () => {
      throw new Error("Pi cannot rewind yet");
    },
    stop: async () => {
      const timer = setTimeout(() => child.kill("SIGKILL"), 5000);
      // A closed stdin also aborts a turn (E7), but a later Pi may wait for
      // it, so a close during a turn interrupts first.
      if (running) await interrupt().catch(() => {});
      child.stdin.end();
      await ended;
      clearTimeout(timer);
    },
  };
}

/** The arguments of the conversation, the model, and the thinking level. */
function piArgs({ from, model, effort }: AdapterOptions): string[] {
  const args = ["--mode", "rpc", "--approve"];
  // Without the flags, a resumed session gets the settings' default (E7).
  if (model) args.push("--model", model);
  if (effort) args.push("--thinking", effort);
  if (!from) return [...args, "--session-id", crypto.randomUUID()];
  const { kind, value } = from.conversation;
  // Pi starts a new, empty session at a path that does not exist (E4).
  if (kind !== "path" || !isAbsolute(value) || !existsSync(value)) {
    throw new Error(`the Pi session file ${value} is not there`);
  }
  // --fork copies the whole session into a new file at once.
  return [...args, from.fork ? "--fork" : "--session", value];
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

/** Splits on LF only, as Pi's framing asks: JSON strings may hold U+2028. */
async function* lines(stream: ReadableStream<Uint8Array>) {
  const decoder = new TextDecoder();
  let text = "";
  for await (const chunk of stream) {
    text += decoder.decode(chunk, { stream: true });
    let end = text.indexOf("\n");
    while (end >= 0) {
      yield text.slice(0, end).replace(/\r$/, "");
      text = text.slice(end + 1);
      end = text.indexOf("\n");
    }
  }
  if (text) yield text;
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
