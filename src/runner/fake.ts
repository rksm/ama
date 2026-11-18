// The adapter of the fake harness (fake-harness.ts), for the tests. It turns
// the fake's lines into the adapter's events, as the real adapters turn their
// harness's protocol, and makes a question of each kind of request.

import type { Question } from "../conversation/question.ts";
import type {
  Adapter,
  AdapterOptions,
  HarnessRequest,
  Prompt,
} from "./adapter.ts";
import { lines } from "./lines.ts";
import { type FormQuestions, formQuestions, type McpForm } from "./mcp-form.ts";

/** The path of the fake harness, for a profile that runs it with Bun. */
export const FAKE_HARNESS = new URL("fake-harness.ts", import.meta.url)
  .pathname;

export async function startFake(options: AdapterOptions): Promise<Adapter> {
  const { from, onEvent, log } = options;
  const own = from
    ? [from.fork ? "--fork" : "--conversation", from.conversation.value]
    : [];
  const child = Bun.spawn([options.command, ...options.args, ...own], {
    cwd: options.cwd,
    env: options.env,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  const write = async (line: object) => {
    child.stdin.write(`${JSON.stringify(line)}\n`);
    await child.stdin.flush();
  };

  function onLine(line: Record<string, string | number>) {
    const id = String(line.id);
    switch (line.type) {
      case "ready":
        onEvent({
          type: "conversation",
          // The fake writes no transcript, but a check can name one.
          conversation: {
            source: "ama:fake",
            agent: String(line.agent),
            // A Pi conversation is its session file, as pi.ts reports it.
            kind: String(line.conversation).startsWith("/") ? "path" : "id",
            value: String(line.conversation),
            configDir: String(line.configDir),
          },
        });
        onEvent({ type: "activity", activity: "idle" });
        return;
      case "working":
        return onEvent({ type: "activity", activity: "working" });
      case "turn-end":
        return onEvent({ type: "turn-end" });
      case "context":
        return onEvent({
          type: "context",
          tokens: Number(line.tokens),
          window: Number(line.window),
        });
      case "call-start":
        // So that a test can wait until the runner knows the call.
        log(`fake: call ${id} starts`);
        return onEvent({
          type: "call-start",
          call: {
            tool: String(line.tool),
            title: String(line.title),
            harnessId: id,
          },
        });
      case "call-end":
        return onEvent({ type: "call-end", harnessId: id });
      case "ask": {
        const kind = String(line.kind);
        if (!Object.hasOwn(QUESTIONS, kind)) {
          void write({ type: "decline", id });
          return onEvent({
            type: "note",
            text: `declined a request of the kind ${kind}, which no form shows`,
          });
        }
        return onEvent({
          type: "request",
          request: {
            kind: kind as HarnessRequest["kind"],
            harnessId: id,
            question: {
              agent: "fake",
              tool: kind,
              callId: id,
              questions: QUESTIONS[kind as HarnessRequest["kind"]],
            },
            // The fake ends a request with a time by itself, as Pi does.
            endsAt: typeof line.ms === "number" ? Date.now() + line.ms : null,
            endsWithPrompt: false,
          },
        });
      }
      case "gone":
        return onEvent({ type: "request-gone", harnessId: id });
    }
  }

  // The exit comes after the last line, so that no event follows it.
  void (async () => {
    for await (const line of lines(child.stdout)) {
      onLine(JSON.parse(line));
    }
    await child.exited;
    onEvent({
      type: "exit",
      code: child.signalCode ? null : child.exitCode,
      signal: child.signalCode,
    });
  })();
  void (async () => {
    for await (const line of lines(child.stderr)) log(`fake: ${line}`);
  })();

  // Each harness takes some image types only. The fake takes PNG, so that a
  // test can make a send fail while the harness lives.
  const send = async (type: "prompt" | "steer", prompt: Prompt) => {
    const other = prompt.images.find((file) => !file.endsWith(".png"));
    if (other) throw new Error(`the fake takes no image ${other}`);
    await write({ type, text: prompt.text, images: prompt.images });
  };

  return {
    prompt: (prompt) => send("prompt", prompt),
    steer: (prompt) => send("steer", prompt),
    interrupt: () => write({ type: "interrupt" }),
    answer: (harnessId, answers) =>
      write({ type: "answer", id: harnessId, answers }),
    // The fake has no settings: the record keeps them.
    set: async () => {},
    rewind: async (promptId, files) => {
      // As Codex and Pi, the fake keeps no files to restore.
      if (files) throw new Error("the fake harness restores no files");
      await write({ type: "rewind", prompt: promptId });
    },
    stop: async () => {
      // A closed stdin ends the fake, as it ends Pi.
      child.stdin.end();
      const timer = setTimeout(() => child.kill("SIGKILL"), 5000);
      await child.exited;
      clearTimeout(timer);
    },
  };
}

const option = (label: string) => ({ label, description: "", preview: "" });
const question = (id: string, text: string, options: string[]): Question => ({
  id,
  header: id,
  question: text,
  options: options.map(option),
  multiSelect: false,
  other: true,
});

/** An MCP form with a field of each type. */
const CAKE: McpForm = {
  message: "Order a cake.",
  requestedSchema: {
    type: "object",
    properties: {
      name: { type: "string", title: "Name", description: "Your name" },
      count: { type: "integer", title: "Count", description: "How many?" },
      candles: { type: "boolean", title: "Candles" },
      flavor: {
        type: "string",
        title: "Flavor",
        oneOf: [
          { const: "choc", title: "Chocolate" },
          { const: "lemon", title: "Lemon" },
        ],
      },
      toppings: {
        type: "array",
        title: "Toppings",
        items: { type: "string", enum: ["nuts", "cream"] },
      },
    },
    required: ["name", "count"],
  },
};

/** The questions of each kind of request, in the shapes that the real adapters make. */
const QUESTIONS: Record<HarnessRequest["kind"], Question[]> = {
  choice: [question("Color", "Which color?", ["Red", "Blue"])],
  // The free text is the reason of a deny.
  permission: [
    question("Bash", "Run `make test`?", [
      "Allow",
      "Allow and remember",
      "Deny",
    ]),
  ],
  // A plan is Markdown, as Claude's is.
  plan: [
    question(
      "Plan",
      "## Fix the bug\n\n1. Read the code.\n2. Fix the bug.\n3. Run `make test`.",
      ["Yes", "No"],
    ),
  ],
  form: (formQuestions(CAKE) as FormQuestions).questions,
};
