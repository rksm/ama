// The fake harness: a stand-in program for the tests, so that no test starts
// a real harness. It speaks JSON lines over stdio, as Pi's RPC mode does, and
// its adapter is fake.ts. Run it with Bun:
//
//   bun fake-harness.ts [--conversation <id> | --fork <id> [--before <prompt>]]
//                       [--agent <harness> --config-dir <dir>]
//                       [--cache-life <seconds>] [--warm-cache <prompt>:<read>|null]
//
// With --agent and --config-dir, its conversation names that harness and
// config folder, so a check can give a fake agent a transcript that it wrote.
// It writes each prompt that it gets to stderr as "got: <text>", and each
// of its images as "got image: <path>", which the runner's log keeps, as a
// Herdr stand-in echoed it on its screen.
//
// A prompt's text is its script, one step per line or per ";":
//
//   work <ms>          a tool call that runs for that long
//   hold <file>        a tool call that runs until the file exists, so that
//                      a check ends the turn when it needs
//   ask <kind> [<ms>]  asks a request of the kind choice, permission, plan,
//                      form, or any other, and waits for its answer; with
//                      <ms>, takes it back when no answer came by then
//   exit <code> [<command>]
//                      ends the process with the code, or by a signal such
//                      as KILL; with a command, while a tool call of it runs
//   say <id> <ms> <text>
//                      writes a reply as the message <id>, word by word, over
//                      that long, as a real harness streams its reply
//   background <ms>    a task that runs that long in the background, as
//                      Claude's background shells do: the turn goes on, and
//                      the task's end starts a turn of its own
//   clear              goes on in a new conversation, as Claude's /clear
//   run <command>      a tool call that runs the command in sh, in the
//                      harness's folder and environment, as an agent's shell
//                      does, and writes its output to stderr
//
// Other text does nothing, so a plain prompt ends its turn at once. The
// program ends when its stdin closes.
//
// It writes no transcript: a check writes one and names it. So a rewind
// only writes "rewound to: <prompt ID>" to stderr, and a fork starts a new
// conversation, and writes "forked before: <prompt ID>" for a fork at a
// block. A rewind to the prompt "cut" goes on in a new conversation, as
// Claude's cut for a rewind behind a compaction does. Asked for "info", it answers with its models and commands,
// as the server asks the real harnesses (src/server/programs.ts). Asked for
// "state", it says whether a turn runs and which requests wait, as a new
// logic asks a real harness at an attach.

import { existsSync } from "node:fs";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  options: {
    conversation: { type: "string" },
    fork: { type: "string" },
    before: { type: "string" },
    agent: { type: "string" },
    "config-dir": { type: "string" },
    "cache-life": { type: "string" },
    "warm-cache": { type: "string" },
  },
});
const cacheLife =
  values["cache-life"] !== undefined ? Number(values["cache-life"]) : undefined;

// Typed by a cast: TypeScript narrows a plain null to it for good.
let turn = null as { steps: string[]; stop: AbortController } | null;
/** The open requests, with their kind and what ends their wait. */
const waiting = new Map<string, { kind: string; answered: () => void }>();
/** The descriptions of the tasks that run in the background. */
const background = new Set<string>();
let next = 0;
let turns = 0;

function send(line: object): void {
  process.stdout.write(`${JSON.stringify(line)}\n`);
}

/** The line that names the fake's conversation, of the type ready or conversation. */
const named = (type: string, conversation: string) => ({
  type,
  conversation,
  agent: values.agent ?? "fake",
  configDir: values["config-dir"] ?? "",
});

if (values.before) process.stderr.write(`forked before: ${values.before}\n`);
send(named("ready", values.conversation ?? crypto.randomUUID()));

async function runTurn(steps: string[]): Promise<void> {
  const current = { steps, stop: new AbortController() };
  turn = current;
  send({ type: "working" });
  for (let step = steps.shift(); step !== undefined; step = steps.shift()) {
    if (current.stop.signal.aborted) break;
    await runStep(step.trim().split(/\s+/), current.stop.signal);
  }
  turn = null;
  turns += 1;
  send({ type: "context", tokens: 1000 * turns, window: 200000 });
  // Each turn's call reads what the turn before sent, from an hour's cache.
  send({
    type: "cache",
    // Give refresh tests a prefix large enough to measure a cache miss.
    prompt: values["warm-cache"] === undefined ? 1000 * turns : 120_000,
    read: 1000 * (turns - 1),
    ...(cacheLife !== undefined && { life: cacheLife }),
  });
  send({ type: "turn-end" });
}

async function runStep(words: string[], stop: AbortSignal): Promise<void> {
  const [verb, arg, ms] = words;
  const id = `fake-${++next}`;
  if (verb === "work") {
    send({ type: "call-start", id, tool: "Bash", title: `sleep ${arg}` });
    await wait(Number(arg), stop);
    send({ type: "call-end", id });
  } else if (verb === "hold") {
    send({ type: "call-start", id, tool: "Bash", title: `hold ${arg}` });
    while (!existsSync(arg as string) && !stop.aborted) await wait(50, stop);
    send({ type: "call-end", id });
  } else if (verb === "ask") {
    send({
      type: "ask",
      id,
      kind: arg,
      ...(ms !== undefined && { ms: Number(ms) }),
    });
    const answered = new Promise<void>((resolve) =>
      waiting.set(id, { kind: arg as string, answered: resolve }),
    );
    await Promise.race([
      answered,
      wait(ms === undefined ? Number.POSITIVE_INFINITY : Number(ms), stop),
    ]);
    waiting.delete(id);
    send({ type: "gone", id });
  } else if (verb === "background") {
    const task = `sleep ${arg} (${id})`;
    background.add(task);
    send({ type: "background", tasks: [...background] });
    setTimeout(() => {
      background.delete(task);
      send({ type: "background", tasks: [...background] });
      // As Claude does, a moment after it named the task as ended: a turn
      // for the task's notice.
      setTimeout(() => void runTurn([]), 100);
    }, Number(arg));
  } else if (verb === "say") {
    const said = words.slice(3);
    send({ type: "message-start", id: arg });
    for (const [i, word] of said.entries()) {
      if (stop.aborted) break;
      send({ type: "text", id: arg, text: i === 0 ? word : ` ${word}` });
      await wait(Number(ms) / said.length, stop);
    }
  } else if (verb === "run") {
    const command = words.slice(1).join(" ");
    send({ type: "call-start", id, tool: "Bash", title: command });
    // stdout carries the harness's lines, so the command's goes to stderr.
    const child = Bun.spawn(["sh", "-c", command], {
      stdin: "ignore",
      stdout: 2,
      stderr: "inherit",
    });
    await child.exited;
    send({ type: "call-end", id });
  } else if (verb === "clear") {
    send(named("conversation", crypto.randomUUID()));
  } else if (verb === "exit") {
    const command = words.slice(2).join(" ");
    if (command) {
      send({ type: "call-start", id, tool: "Bash", title: command });
      // Out before the end, which would drop it.
      await new Promise((resolve) => process.stdout.write("", resolve));
    }
    if (/^\d+$/.test(arg ?? "")) process.exit(Number(arg));
    process.kill(process.pid, `SIG${arg}`);
  }
}

/** Waits ms, or until stop aborts. */
function wait(ms: number, stop: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = Number.isFinite(ms) ? setTimeout(resolve, ms) : undefined;
    stop.addEventListener("abort", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

/** The fake's models and commands, in the server's shapes (ProgramInfo). */
const INFO = {
  models: [
    {
      id: "quick",
      model: "fake-quick",
      efforts: ["low", "high"],
      defaultEffort: "high",
    },
    { id: "slow", model: "fake-slow", efforts: [], defaultEffort: null },
  ],
  commands: [{ name: "/compact", description: "Compact the conversation" }],
};

const stepsOf = (text: string) =>
  text.split(/[\n;]/).filter((step) => step.trim());

for await (const line of console) {
  if (!line.trim()) continue;
  const message = JSON.parse(line);
  if (message.type === "prompt" || message.type === "steer") {
    console.error(`got: ${message.text}`);
    for (const image of message.images ?? [])
      console.error(`got image: ${image}`);
  }
  if (message.type === "prompt") {
    void runTurn(stepsOf(message.text));
  } else if (message.type === "steer") {
    if (turn) turn.steps.push(...stepsOf(message.text));
    else void runTurn(stepsOf(message.text));
  } else if (message.type === "interrupt") {
    turn?.stop.abort();
  } else if (message.type === "answer" || message.type === "decline") {
    waiting.get(message.id)?.answered();
  } else if (message.type === "rewind") {
    console.error(`rewound to: ${message.prompt}`);
    if (message.prompt === "cut")
      send(named("conversation", crypto.randomUUID()));
    send({ type: "rewound" });
  } else if (message.type === "info") {
    send({ type: "info", ...INFO });
  } else if (message.type === "state") {
    const asking = [...waiting].map(([id, { kind }]) => ({ id, kind }));
    send({ type: "state", working: turn !== null, asking });
  }
}
// A closed stdin ends a running turn too, as it does for Pi.
process.exit(0);
