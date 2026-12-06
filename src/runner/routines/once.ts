// A run's outside actions (P8): `ama routine once KEY -- COMMAND` runs the
// command once per key and routine. It writes the intent into the run's
// outbox, runs the command, and writes the result. The tick takes both
// into actions.jsonl in the routine's state folder, and copies what it
// knows into the outbox as actions.json, which a sandboxed run can read.
//
// A key with a result runs nothing again. A key with an intent and no
// result may have run: a crash cut it. ama never runs it again, the run
// that met it ends as unknown, and Robert marks it (`ama routine mark`):
// done, or not done, which frees the key.

import { lstat, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { OutsideAction } from "../../view/routines.ts";
import type { Env } from "../paths.ts";
import { writeWhole } from "../record.ts";
import {
  type OutboxRequest,
  outboxDir,
  ownOutbox,
  parseRequest,
  runOfAgent,
  writeRequest,
} from "./outbox.ts";
import { addLines, readLines } from "./store.ts";

/** The routine's actions, one line each, in the routine's state folder. */
export const ACTIONS = "actions.jsonl";
/** What the run's `once` reads in its outbox: the routine's actions by key. */
const VIEW = "actions.json";
/** The tail of a command's output that the result keeps. */
const OUTPUT = 2_000;

type Step = Extract<OutboxRequest, { kind: "intent" | "result" }>;

/** A line of actions.jsonl: a run's intent or result, or Robert's mark. */
export type ActionLine =
  | (Step & { run: number })
  | { kind: "mark"; at: number; key: string; marked: "done" | "not-done" };

/**
 * The actions by key, from their lines in order. The first intent of a
 * key holds; Robert's "not-done" forgets the key, so it can run again.
 */
export function foldActions(
  lines: ActionLine[],
): Record<string, OutsideAction> {
  // No prototype, so a key such as "constructor" finds no action.
  const actions: Record<string, OutsideAction> = Object.create(null);
  for (const line of lines) {
    const known = actions[line.key];
    if (line.kind === "intent") {
      if (known) continue;
      actions[line.key] = {
        key: line.key,
        run: line.run,
        command: line.command,
        at: line.at,
        result: null,
        marked: null,
      };
    } else if (line.kind === "result") {
      if (known && !known.result)
        known.result = {
          endedAt: line.at,
          exit: line.exit,
          output: line.output,
        };
    } else if (line.marked === "not-done") delete actions[line.key];
    else if (known) known.marked = "done";
  }
  return actions;
}

/** Whether an action may have run, and nobody knows: no result, and no mark. */
export const isUnknown = (a: OutsideAction) => !a.result && !a.marked;

/** The seam's body: takes a run's intent or result, and tells the run's outbox. */
export async function takeAction(
  state: string,
  run: number,
  request: Step,
): Promise<void> {
  await addLines(state, ACTIONS, [{ run, ...request }]);
  await writeActionsView(state, run);
}

/**
 * Writes the routine's actions into the run's outbox, unless a run put
 * something else in the outbox's place, which the tick's read of the
 * outbox removes.
 */
export async function writeActionsView(
  state: string,
  run: number,
): Promise<void> {
  const outbox = outboxDir(state, run);
  if (!(await lstat(outbox).catch(() => null))?.isDirectory()) return;
  const lines = await readLines<ActionLine>(state, ACTIONS);
  // A rename replaces a link in the file's place, and follows none.
  await writeWhole(join(outbox, VIEW), foldActions(lines));
}

/**
 * The actions that the run met and that are unknown: those whose intent
 * it wrote, also again for a key of an earlier run.
 */
export async function unknownOfRun(
  state: string,
  run: number,
): Promise<OutsideAction[]> {
  const lines = await readLines<ActionLine>(state, ACTIONS);
  const actions = foldActions(lines);
  const keys = new Set(
    lines.flatMap((l) => (l.kind === "intent" && l.run === run ? [l.key] : [])),
  );
  return [...keys].flatMap((key) => {
    const action = actions[key];
    return action && isUnknown(action) ? [action] : [];
  });
}

/** `ama routine mark NAME KEY done|not-done`: Robert's word on an unknown action. */
export async function markAction(
  state: string,
  key: string,
  marked: "done" | "not-done",
): Promise<OutsideAction> {
  const action = foldActions(await readLines<ActionLine>(state, ACTIONS))[key];
  if (!action || !isUnknown(action))
    throw new Error(`no action ${key} waits for a mark`);
  const line: ActionLine = { kind: "mark", at: Date.now(), key, marked };
  await addLines(state, ACTIONS, [line]);
  return { ...action, marked: marked === "done" ? "done" : null };
}

/**
 * `ama routine once KEY -- COMMAND` in a run. Returns the exit code: the
 * command's, also a stored one, or 3 for an unknown action.
 */
export async function once(
  key: string,
  command: string[],
  env: Env,
): Promise<number> {
  const outbox = ownOutbox(env);
  const run = runOfAgent(env.AMA_AGENT ?? "")?.run ?? 0;
  const known = await knownInOutbox(outbox, run);
  const action = known[key];
  if (action?.result) {
    process.stdout.write(action.result.output);
    console.error(
      `ama: ${key} ran in run ${action.run}, which printed the above and exited with ${action.result.exit}. It does not run again.`,
    );
    return action.result.exit;
  }
  if (action?.marked) {
    console.error(`ama: Robert marked ${key} as done. It does not run again.`);
    return 0;
  }
  // The intent goes first also for an unknown key: it ends this run as
  // unknown, and the command does not run.
  // lessismore: two calls with the same new key at once both run the
  // command, since nothing claims the key. Revisit when a run starts
  // actions side by side.
  await writeRequest(outbox, { kind: "intent", at: Date.now(), key, command });
  if (action) {
    console.error(
      `ama: ${key} started in run ${action.run} and has no result, so it may have run. ama does not run it again, and ends this run as unknown, so that Robert checks it. Do not run it in another way. End the run with its verdict as you would.`,
    );
    return 3;
  }
  const { exit, output } = await runCommand(command, env);
  await writeRequest(outbox, {
    kind: "result",
    at: Date.now(),
    key,
    exit,
    output: output.slice(-OUTPUT),
  });
  return exit;
}

/**
 * The routine's actions as the run knows them: the tick's view in the
 * outbox, and the intents and results that wait there for the tick.
 */
async function knownInOutbox(
  outbox: string,
  run: number,
): Promise<Record<string, OutsideAction>> {
  const view = await readFile(join(outbox, VIEW), "utf8")
    .then((text) => JSON.parse(text) as Record<string, OutsideAction>)
    .catch(() => ({}));
  const names = (await readdir(outbox).catch(() => []))
    .filter((n) => /^\d{15}-[0-9a-f]{8}\.json$/.test(n))
    .sort();
  const waiting: ActionLine[] = [];
  for (const name of names) {
    try {
      const request = parseRequest(
        JSON.parse(await readFile(join(outbox, name), "utf8")),
      );
      if (request.kind === "intent" || request.kind === "result")
        waiting.push({ ...request, run });
    } catch {}
  }
  const known: Record<string, OutsideAction> = Object.assign(
    Object.create(null),
    view,
  );
  for (const [key, action] of Object.entries(foldActions(waiting))) {
    const before = known[key];
    if (!before) known[key] = action;
    else if (!before.result && action.result) before.result = action.result;
  }
  return known;
}

/** Runs the command with the run's output, and keeps what it printed. */
async function runCommand(
  command: string[],
  env: Env,
): Promise<{ exit: number; output: string }> {
  const spawn = () =>
    Bun.spawn(command, {
      env: env as Record<string, string>,
      stdin: "inherit",
      stdout: "pipe",
      stderr: "pipe",
    });
  let child: ReturnType<typeof spawn>;
  try {
    child = spawn();
  } catch (err) {
    const output = `ama: ${command[0]} did not start: ${(err as Error).message}\n`;
    process.stderr.write(output);
    return { exit: 127, output };
  }
  let output = "";
  const pass = async (
    stream: ReadableStream<Uint8Array>,
    to: NodeJS.WriteStream,
  ) => {
    const decoder = new TextDecoder();
    for await (const bytes of stream) {
      to.write(bytes);
      output = (output + decoder.decode(bytes, { stream: true })).slice(
        -OUTPUT,
      );
    }
  };
  await Promise.all([
    pass(child.stdout, process.stdout),
    pass(child.stderr, process.stderr),
  ]);
  // Bun gives 128 and the signal's number for a command that a signal ended.
  return { exit: await child.exited, output };
}
