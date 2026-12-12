// The adapter of the fake harness (fake-harness.ts), for the tests. It turns
// the fake's lines into the adapter's events, as the real adapters turn their
// harness's protocol, and makes a question of each kind of request. It also
// keeps fake MCP servers, which a check names in the profile's environment
// as AMA_FAKE_MCP (fakeMcpServers).

import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  claudeLines,
  claudeMessages,
  markerMessage,
  transcriptLines,
} from "../conversation/claude-writer.ts";
import type { Question } from "../conversation/question.ts";
import { errorMessage } from "../shared/errors.ts";
import { extractMcpIssues, type LiveMcpServer } from "../shared/mcp.ts";
import type {
  Adapter,
  AdapterOptions,
  HarnessRequest,
  History,
  MergeHistory,
  Prompt,
} from "./adapter.ts";
import { type FormQuestions, formQuestions, type McpForm } from "./mcp-form.ts";

/** The path of the fake harness, for a profile that runs it with Bun. */
export const FAKE_HARNESS = new URL("fake-harness.ts", import.meta.url)
  .pathname;

export async function startFake(options: AdapterOptions): Promise<Adapter> {
  const { from, onEvent, log, attach } = options;
  // A history starts a new conversation, so that the runner's tests can
  // switch a fake agent.
  const own =
    from && "conversation" in from
      ? [
          from.fork ? "--fork" : "--conversation",
          from.conversation.value,
          ...(from.fork && from.cut ? ["--before", from.cut.next] : []),
        ]
      : from
        ? await writeHistory(from.history, options)
        : [];
  const fixed = [options.command, ...options.args];
  const child = options.spawn({
    argv: [...fixed, ...own],
    cwd: options.cwd,
    env: options.env,
    fixed,
  });
  const write = async (line: object) => child.write(JSON.stringify(line));

  /** The requests that wait, as the record and the events say. */
  const open = new Set(attach?.requests.map((r) => r.harnessId));
  /** The message that the fake writes now, whose start this logic saw. */
  let writing: string | null = null;
  let stated = () => {};
  let ready = () => {};
  let rewound = () => {};

  /** The conversation that the fake named last, which a merge appends to. */
  let current: string | null = null;

  function onLine(line: Record<string, unknown>, at: number) {
    const id = String(line.id);
    switch (line.type) {
      case "conversation":
        current = String(line.conversation);
        return onEvent({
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
      case "ready":
        onLine({ ...line, type: "conversation" }, at);
        onEvent({ type: "activity", activity: "idle" });
        ready();
        return;
      case "rewound":
        return rewound();
      case "working":
        return onEvent({ type: "activity", activity: "working" });
      case "turn-end":
        return onEvent({ type: "turn-end" });
      case "background":
        return onEvent({ type: "background", tasks: line.tasks as string[] });
      case "message-start":
        writing = id;
        return;
      case "text":
        if (id !== writing) return;
        return onEvent({ type: "text", id, text: String(line.text) });
      case "context":
        return onEvent({
          type: "context",
          tokens: Number(line.tokens),
          window: Number(line.window),
        });
      case "cache":
        return onEvent({
          type: "cache",
          call: {
            prompt: Number(line.prompt),
            read: Number(line.read),
            life: typeof line.life === "number" ? line.life : 3600,
          },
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
        open.add(id);
        return onEvent({
          type: "request",
          request: {
            kind: kind as HarnessRequest["kind"],
            harnessId: id,
            question: {
              agent: "fake",
              // A permission asks about a Bash call, as Claude's does.
              tool: kind === "permission" ? "Bash" : kind,
              callId: id,
              questions: QUESTIONS[kind as HarnessRequest["kind"]],
            },
            // The fake ends a request with a time by itself, as Pi does.
            endsAt: typeof line.ms === "number" ? at + line.ms : null,
            endsWithPrompt: false,
          },
        });
      }
      case "gone":
        open.delete(id);
        return onEvent({ type: "request-gone", harnessId: id });
      case "state":
        return onState(line, at);
    }
  }

  /** At an attach, what the fake says now, with the asks of lost lines. */
  function onState(line: Record<string, unknown>, at: number) {
    const asking = line.asking as { id: string; kind: string }[];
    for (const ask of asking) {
      if (!open.has(ask.id)) onLine({ type: "ask", ...ask }, at);
    }
    onEvent({
      type: "state",
      working: line.working === true,
      requests: asking.map((a) => a.id),
    });
    stated();
  }

  // The exit comes after the last line, so that no event follows it.
  void (async () => {
    for await (const { text, at } of child.lines) onLine(JSON.parse(text), at);
    onEvent({ type: "exit", ...(await child.exited) });
  })();
  void (async () => {
    for await (const line of child.stderr) log(`fake: ${line}`);
  })();
  /** Waits for `done`, or throws when the fake ends first. */
  const until = async (done: Promise<void>, what: string) => {
    const ended = await Promise.race([done.then(() => null), child.exited]);
    if (ended) throw new Error(`the fake ended before ${what}`);
  };
  if (attach) {
    const state = new Promise<void>((resolve) => {
      stated = resolve;
    });
    await write({ type: "state" });
    // A fake that ended while no logic ran says nothing.
    await Promise.race([state, child.exited]);
  } else {
    // As the real adapters, it names its conversation before it returns.
    await until(
      new Promise<void>((resolve) => {
        ready = resolve;
      }),
      "it was ready",
    );
  }

  const mcp = fakeMcpServers(options.env.AMA_FAKE_MCP, log);
  /** The servers as the harness tells them, without the fake's own fields. */
  const mcpStatus = async (): Promise<LiveMcpServer[]> =>
    mcp.map(({ reconnectError, loginError, loginMs, ...server }) =>
      structuredClone(server),
    );
  const reportMcp = async () =>
    onEvent({
      type: "mcp-issues",
      issues: extractMcpIssues(await mcpStatus()),
    });
  const mcpServer = (name: string) => {
    const server = mcp.find((s) => s.name === name);
    if (!server) throw new Error(`the fake has no MCP server ${name}`);
    return server;
  };
  /** Connects a server, or fails it with its reconnectError. */
  const connect = (server: FakeMcpServer) => {
    server.status = server.reconnectError ? "failed" : "connected";
    if (server.reconnectError) server.error = server.reconnectError;
    else delete server.error;
  };
  /** Set by stop(), after which a sign-in changes nothing. */
  let stopped = false;
  // As a real harness tells its servers' issues once it runs.
  if (mcp.length > 0) await reportMcp();

  // Each harness takes some image types only. The fake takes PNG, so that a
  // test can make a send fail while the harness lives.
  const send = async (type: "prompt" | "steer", prompt: Prompt) => {
    const other = prompt.images.find((file) => !file.endsWith(".png"));
    if (other) throw new Error(`the fake takes no image ${other}`);
    await write({ type, text: prompt.text, images: prompt.images });
  };

  const warm = options.args.indexOf("--warm-cache");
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
      const done = new Promise<void>((resolve) => {
        rewound = resolve;
      });
      await write({ type: "rewind", prompt: promptId });
      await until(done, "the rewind");
    },
    // The fake's verb, which runs as a turn, as Claude's /clear does.
    clear: () => send("prompt", { text: "clear", images: [] }),
    merge: (merge) => appendMerge(merge, current, options),
    // The answer names the question and how many came before it.
    side: async (question, history) =>
      `Side answer ${history.length + 1}: ${question}`,
    ...(warm >= 0 && {
      async warmCache() {
        const usage = options.args[warm + 1];
        if (!usage || usage === "null") return null;
        const [prompt, read] = usage.split(":");
        return { prompt: Number(prompt), read: Number(read) };
      },
    }),
    mcpStatus,
    mcpReconnect: async (name) => {
      const server = mcpServer(name);
      if (server.status === "disabled") {
        throw new Error(`the MCP server ${name} is disabled`);
      }
      connect(server);
      await reportMcp();
      if (server.reconnectError) throw new Error(server.reconnectError);
    },
    mcpToggle: async (name, enabled) => {
      const server = mcpServer(name);
      if (enabled) connect(server);
      else {
        server.status = "disabled";
        delete server.error;
      }
      await reportMcp();
    },
    // Connects the failed servers again. One that needs a sign-in still does.
    mcpReload: async () => {
      for (const server of mcp) {
        if (server.status === "failed") connect(server);
      }
      await reportMcp();
    },
    // The sign-in ends by itself after the server's loginMs.
    mcpOAuthLogin: async (name) => {
      const server = mcpServer(name);
      const loginId = crypto.randomUUID();
      const done = Bun.sleep(server.loginMs ?? 100).then(async () => {
        if (stopped) return { ok: false, error: "the fake has stopped" };
        if (server.loginError) return { ok: false, error: server.loginError };
        server.status = "connected";
        server.authStatus = "oauth";
        delete server.error;
        await reportMcp();
        return { ok: true };
      });
      return {
        authUrl: `https://auth.example/fake-mcp/${encodeURIComponent(name)}?login=${loginId}`,
        loginId,
        done,
      };
    },
    stop: async () => {
      stopped = true;
      // A closed stdin ends the fake, as it ends Pi.
      child.end();
      const timer = setTimeout(() => child.kill("SIGKILL"), 5000);
      await child.exited;
      clearTimeout(timer);
    },
  };
}

/**
 * A fake MCP server: how the harness tells it, and how the fake's calls go
 * for it.
 */
export interface FakeMcpServer extends LiveMcpServer {
  /** A reconnect, an enable, and a reload fail the server with this. */
  reconnectError?: string;
  /** A sign-in fails with this. */
  loginError?: string;
  /** How long a sign-in takes to end, 100 ms by default. */
  loginMs?: number;
}

/**
 * The fake MCP servers of AMA_FAKE_MCP: a JSON list of FakeMcpServer, such
 * as `[{"name":"docs","status":"needs-auth"}]`. None without it, and none,
 * with a line in the log, for a value that is no such list.
 */
export function fakeMcpServers(
  text: string | undefined,
  log: (line: string) => void,
): FakeMcpServer[] {
  if (!text) return [];
  try {
    const servers = JSON.parse(text);
    if (
      Array.isArray(servers) &&
      servers.every(
        (s) => typeof s?.name === "string" && typeof s.status === "string",
      )
    ) {
      return servers;
    }
    throw new Error("it is no list of servers with a name and a status");
  } catch (err) {
    log(`fake: AMA_FAKE_MCP is no list of MCP servers: ${errorMessage(err)}`);
    return [];
  }
}

/**
 * Writes a history as a Claude Code transcript when the profile's arguments
 * name the format claude and a config folder, as a check names a transcript
 * for the fake, so that the page can read a switched fake agent. Returns
 * the fake's arguments for that conversation, or none for a new one.
 */
async function writeHistory(
  history: History,
  { args, cwd }: AdapterOptions,
): Promise<string[]> {
  const flag = (name: string) => args[args.indexOf(name) + 1];
  const configDir = args.includes("--config-dir") && flag("--config-dir");
  if (!args.includes("--agent") || flag("--agent") !== "claude" || !configDir)
    return [];
  const sessionId = crypto.randomUUID();
  // Claude Code's project folder: the folder with a dash for each other character.
  const folder = join(configDir, "projects", cwd.replace(/[^A-Za-z0-9]/g, "-"));
  await mkdir(folder, { recursive: true });
  const lines = claudeLines({
    items: history.items,
    marker: history.marker.text,
    sessionId,
    cwd,
    time: new Date().toISOString(),
  });
  await writeFile(
    join(folder, `${sessionId}.jsonl`),
    lines.map((line) => `${line}\n`).join(""),
  );
  return ["--conversation", sessionId];
}

/**
 * Appends a merge to the fake's conversation when it is a Claude Code
 * transcript that a check named, as writeHistory writes one: its opening
 * marker, the turns, and its end marker, after the transcript's last line.
 * A fake without such a transcript takes the merge without a trace.
 */
async function appendMerge(
  merge: MergeHistory,
  conversation: string | null,
  { args }: AdapterOptions,
): Promise<void> {
  const flag = (name: string) => args[args.indexOf(name) + 1];
  const configDir = args.includes("--config-dir") && flag("--config-dir");
  if (flag("--agent") !== "claude" || !configDir || !conversation) return;
  const [found] = await Array.fromAsync(
    new Bun.Glob(`**/${conversation}.jsonl`).scan(join(configDir, "projects")),
  );
  if (!found) return;
  const file = join(configDir, "projects", found);
  const last = (await readFile(file, "utf8")).trimEnd().split("\n").at(-1);
  const time = new Date().toISOString();
  const lines = transcriptLines({
    messages: [
      markerMessage(merge.marker, time),
      ...claudeMessages(merge.items),
      markerMessage(merge.end, time),
    ],
    sessionId: conversation,
    cwd: dirname(file),
    time,
    parent: last ? JSON.parse(last).uuid : null,
  });
  await appendFile(file, lines.map((line) => `${line}\n`).join(""));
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
  // The free text is the reason of a deny. As Claude's, the question is
  // the call's title and its command.
  permission: [
    question("Bash", "Run the tests\n\nmake test", [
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
