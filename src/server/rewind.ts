// Stopping an agent's turn and rewinding its conversation, with the
// program's own keys, as Robert would in the terminal:
//
// - POST /api/agents/<machine>/<pane>/stop {}: sends Esc to a working agent
//   and waits until it no longer works. Answers {box}: the text that the
//   program's prompt box then held, which the server emptied, or null.
// - POST /api/agents/<machine>/<pane>/rewind {at, files}: takes the agent
//   back to just before the prompt at byte offset `at`. Answers {text, box,
//   files}: the prompt's text, the text that the box held before, and
//   whether Claude restored the files. An error answer after the server
//   emptied the box holds that text as `box` too.
//
// Before each key that it cannot take back, the server reads the screen
// (screen.ts) and checks that the program shows what it expects. It never
// sends C-c to an empty prompt box, where Codex quits and Claude arms its
// quit, and never two C-c to an agent within 1 s. docs/rewind.org holds the
// plan and the results of the live tests that this follows.

import type { Entry } from "../conversation/entries.ts";
import type { Agent, Ssh } from "../conversation/read.ts";
import type { AgentStatus, HerdrAgent, Target } from "../herdr/client.ts";
import { errorMessage } from "../herdr/client.ts";
import {
  type ActionClient,
  Changed,
  callHerdr,
  findAgent,
  sendingTo,
} from "./actions.ts";
import { STEP_PAUSE_MS } from "./answer.ts";
import { errorResponse } from "./checks.ts";
import type { ConversationReader } from "./conversation.ts";
import { type Program, programOf } from "./programs.ts";
import { codexRefusal, type Row, readScreen, type Screen } from "./screen.ts";
import type { Store } from "./state.ts";

/** The waits of a stop or a rewind. Tests shorten them. */
export const TIMING = {
  /** Between two writes to the agent, as in answer.ts. */
  step: STEP_PAUSE_MS,
  /** Between two asks whether the agent still works. */
  poll: 250,
  /** How long a stop waits for the agent to end its turn. */
  stop: 10_000,
  /** How long the server waits for a menu or the prompt box to show. */
  screen: 3_000,
  /** How long the server waits for the program to finish a rewind, such as Claude's file restore. */
  done: 10_000,
  /** The least time between two C-c: Claude quits on a second C-c within about 0.8 s. */
  ctrlC: 1_000,
};
export type Timing = typeof TIMING;

/** The keys that drive each program's rewind menu: docs/rewind.org, "Routes". */
const MENUS: Record<
  Program,
  {
    /** The writes that open the menu, a slash command or keys. */
    open: ({ command: string } | { keys: string[] })[];
    /** The key that moves the selection to the next older prompt. */
    older: string;
    /** Whether the menu starts on a "(current)" row below the newest prompt. */
    current: boolean;
  }
> = {
  claude: { open: [{ command: "/rewind" }], older: "up", current: true },
  // Two writes: the first Esc arms "edit previous message", the second opens it.
  codex: {
    open: [{ keys: ["esc"] }, { keys: ["esc"] }],
    older: "left",
    current: false,
  },
  // C-u shows only the prompts. /tree then selects the newest one of the active branch.
  pi: {
    open: [{ command: "/tree" }, { keys: ["ctrl+u"] }],
    older: "up",
    current: false,
  },
};

/** When the server last sent C-c to an agent, by "<machine ID> <pane>". */
const lastCtrlC = new Map<string, number>();

/** A prompt of the conversation: its byte offset and its text. */
type Prompt = { at: number; text: string };

/** One stop or rewind of one agent. */
interface Run {
  client: ActionClient;
  target: Target;
  agent: HerdrAgent;
  pane: string;
  program: Program;
  timing: Timing;
}

/** Handles POST stop. The caller has checked the request's Host and Origin. */
export async function stopAgent(
  req: Request,
  server: { timeout(req: Request, seconds: number): void },
  path: { machine: string; pane: string },
  store: Store,
  targets: Target[],
  client: ActionClient,
  timing = TIMING,
): Promise<Response> {
  const run = startRun(path, store, targets, client, timing);
  if (run instanceof Response) return run;
  server.timeout(req, 0);
  return sendingTo(run.target, run.pane, () =>
    callHerdr(async () => {
      const status = await herdrStatus(run);
      if (status !== "working") {
        throw new Changed(`the agent is ${status ?? "gone"}, not working`);
      }
      // A program that asks for an approval right after the stop shows no
      // prompt box, and C-c would answer its dialog.
      const box = waits(await stop(run)) ? await emptyBox(run) : null;
      return { box };
    }),
  );
}

/** Handles POST rewind {at, files}. The caller has checked the request's Host and Origin. */
export async function rewindAgent(
  req: Request,
  server: { timeout(req: Request, seconds: number): void },
  path: { machine: string; pane: string },
  store: Store,
  targets: Target[],
  client: ActionClient,
  reader: ConversationReader,
  timing = TIMING,
): Promise<Response> {
  const run = startRun(path, store, targets, client, timing);
  if (run instanceof Response) return run;
  const body = await req.json().catch(() => undefined);
  const at = body?.at;
  const files = body?.files;
  if (!Number.isSafeInteger(at) || at < 0) {
    return errorResponse(400, "at must be the byte offset of a prompt");
  }
  if (typeof files !== "boolean") {
    return errorResponse(400, "files must be true or false");
  }
  if (files && run.program !== "claude") {
    return errorResponse(400, "only Claude restores files");
  }
  const agent: Agent = run.agent;
  const ssh = run.target.ssh;
  server.timeout(req, 0);
  return sendingTo(run.target, run.pane, async () => {
    // The text that the server took out of the program's box. Every answer
    // from then on carries it, so the page can put it into its own box.
    let box: string | null = null;
    try {
      const prompt = (await reader.lineEntries(agent, ssh, at))?.find(
        (e) => e.kind === "prompt",
      );
      if (prompt?.kind !== "prompt") {
        throw new Changed(
          `the line at ${at} holds no prompt of the agent's current session`,
        );
      }
      if ((await herdrStatus(run)) === "working") await stop(run);
      const prompts = await keptPrompts(reader, agent, ssh, at);
      // A blocked agent shows a dialog, where C-c or a key would answer it.
      // And Claude starts the prompts that came during the turn right after
      // a stop: it would take the menu's command as one more.
      const status = await herdrStatus(run);
      if (!waits(status)) {
        throw new Changed(
          `the agent is ${status ?? "gone"}; rewind it while it waits for a prompt`,
        );
      }
      box = await emptyBox(run);
      const restored = await pick(run, prompt.text, at, prompts, files);
      await emptyBox(run).catch((err) => {
        throw new Changed(`the rewind happened, but ${errorMessage(err)}`);
      });
      return Response.json({ text: prompt.text.trim(), box, files: restored });
    } catch (err) {
      const status = err instanceof Changed ? 409 : 502;
      return Response.json(
        { error: errorMessage(err), ...(box === null ? {} : { box }) },
        { status },
      );
    }
  });
}

/** The run for the agent at `path`, or the error answer. */
function startRun(
  path: { machine: string; pane: string },
  store: Store,
  targets: Target[],
  client: ActionClient,
  timing: Timing,
): Run | Response {
  const found = findAgent(path, store, targets);
  if (!found) return errorResponse(404, "no such agent");
  const program = programOf(found.agent.herdr);
  if (!program) {
    return errorResponse(
      409,
      `the dashboard stops and rewinds claude, codex, and pi, not ${found.agent.herdr.agent || "this agent"}`,
    );
  }
  const { target, agent } = found;
  return {
    client,
    target,
    agent: agent.herdr,
    pane: path.pane,
    program,
    timing,
  };
}

/**
 * Sends one Esc and waits until Herdr says that the agent no longer works,
 * and returns the agent's status then. It asks Herdr, not the store: the
 * store polls a saved machine only every 10 s. On a timeout it leaves the
 * prompt box alone.
 */
async function stop(run: Run): Promise<AgentStatus | null> {
  await run.client.sendKeys(run.target, run.pane, ["esc"]);
  const end = Date.now() + run.timing.stop;
  for (;;) {
    const status = await herdrStatus(run);
    if (status !== "working") {
      // Claude puts a prompt that it had not answered yet back into its box.
      await Bun.sleep(run.timing.step);
      return status;
    }
    if (Date.now() >= end) {
      // Claude starts the prompts that came during the turn right after a
      // stop, and a poll can miss the short idle state in between.
      throw new Changed(
        run.program === "claude"
          ? "the agent still works 10 s after Esc; Claude may be running the prompts that were queued during the turn"
          : "the agent still works 10 s after Esc",
      );
    }
    await Bun.sleep(run.timing.poll);
  }
}

/** Whether the agent waits for a prompt, so that its screen shows the prompt box. */
function waits(status: AgentStatus | null): boolean {
  return status === "idle" || status === "done";
}

/**
 * Empties the program's prompt box with one C-c when the screen shows text
 * in it. Returns that text, or null when the box was empty.
 */
async function emptyBox(run: Run): Promise<string | null> {
  const screen = await readAgent(run);
  if (screen.kind !== "box") {
    throw new Changed(`${run.program} ${shows(screen)}, not its prompt box`);
  }
  if (!screen.text) return null;
  const key = `${run.target.id} ${run.pane}`;
  const wait = (lastCtrlC.get(key) ?? 0) + run.timing.ctrlC - Date.now();
  if (wait > 0) await Bun.sleep(wait);
  await run.client.sendKeys(run.target, run.pane, ["ctrl+c"]);
  lastCtrlC.set(key, Date.now());
  await Bun.sleep(run.timing.step);
  const after = await readAgent(run);
  if (after.kind !== "box" || after.text) {
    throw new Changed(
      `the prompt box of ${run.program} did not empty after C-c`,
    );
  }
  return screen.text;
}

/**
 * Drives the program's rewind menu to the prompt at `at` and picks it.
 * `prompts` are the prompts that the conversation still holds around it and
 * after it. Returns whether Claude restored the files. Until the key that
 * picks, it leaves the menu on a screen that it does not expect, and
 * nothing changes.
 */
async function pick(
  run: Run,
  prompt: string,
  at: number,
  prompts: Prompt[],
  files: boolean,
): Promise<boolean> {
  const { client, target, pane, program, timing } = run;
  const menu = MENUS[program];
  for (const write of menu.open) {
    if ("command" in write) {
      await client.promptAgent(target, pane, write.command);
      await waitFor(run, (s) => s.kind === "menu");
    } else await client.sendKeys(target, pane, write.keys);
    await Bun.sleep(timing.step);
  }
  const opened = await waitFor(run, (s) => s.kind === "menu");
  if (opened.kind !== "menu") {
    return leave(run, `${program} ${shows(opened)}, not its rewind menu`);
  }
  const later = prompts.filter((p) => p.at > at).length;
  for (let i = 0; i < later + (menu.current ? 1 : 0); i++) {
    await client.sendKeys(target, pane, [menu.older]);
    await Bun.sleep(timing.step);
  }
  const selected = await readAgent(run);
  const row = selected.kind === "menu" ? selected.selected : null;
  if (!row || !showsPrompt(row, prompt)) {
    return leave(run, `${program} ${shows(selected)}, not this prompt`);
  }
  // A count that is off can land on another prompt with the same text.
  if (prompts.some((p) => p.at !== at && showsPrompt(row, p.text))) {
    return leave(
      run,
      "another prompt reads the same as this one in the menu, so rewind in the terminal",
    );
  }
  await client.sendKeys(target, pane, ["enter"]);
  await Bun.sleep(timing.step);

  let restored = false;
  if (program === "claude") {
    const asked = await waitFor(run, (s) => s.kind === "choices");
    if (asked.kind !== "choices") {
      return leave(run, `Claude ${shows(asked)} after the pick`);
    }
    // Claude quotes the message's first lines, about 500 characters.
    const quoted = squeeze(asked.message ?? "");
    if (!quoted || !squeeze(prompt).startsWith(quoted)) {
      return leave(run, "Claude asks about another message than this prompt");
    }
    // Without file changes, Claude offers no code options.
    const label =
      files && asked.choices.some((c) => c.label === CODE_AND_CONVERSATION)
        ? CODE_AND_CONVERSATION
        : "Restore conversation";
    const choice = asked.choices.find((c) => c.label === label);
    if (!choice?.key) return leave(run, `Claude offers no "${label}"`);
    await client.sendKeys(target, pane, [choice.key]);
    restored = label === CODE_AND_CONVERSATION;
  } else if (program === "pi") {
    // Pi asks whether to summarize the branch that it leaves.
    const asked = await waitFor(
      run,
      (s) => s.kind === "choices" || s.kind === "box",
    );
    if (asked.kind === "choices") {
      if (asked.choices.find((c) => c.selected)?.label !== "No summary") {
        return leave(run, `Pi does not select "No summary"`);
      }
      await client.sendKeys(target, pane, ["enter"]);
    }
  }

  // From here on, the rewind happened or is under way, so no more keys.
  // Each program puts the prompt back into its box. Pi does so only when
  // its box is empty, and the server emptied it.
  const done = await waitFor(
    run,
    (s) => s.kind === "box" && s.text !== "",
    timing.done,
  );
  if (done.kind !== "box" || !done.text) {
    throw new Changed(
      `${program} ${shows(done)} after the pick; the rewind may have happened, so check the terminal`,
    );
  }
  if (program === "codex") {
    const refusal = codexRefusal(
      await client.readPane(target, pane, "visible"),
    );
    if (refusal) {
      await emptyBox(run);
      throw new Changed(`Codex refused: ${refusal}; nothing changed`);
    }
  }
  return restored;
}

const CODE_AND_CONVERSATION = "Restore code and conversation";

/**
 * Leaves the menu with Esc, one at a time until the prompt box shows, since
 * Claude and Pi step back from their question to their list first. Then
 * answers 409. Only for the screens before the key that picks.
 */
async function leave(run: Run, reason: string): Promise<never> {
  // An Esc too many would open Claude's menu again, or Pi's /tree.
  for (let i = 0; i < 3 && (await readAgent(run)).kind !== "box"; i++) {
    await run.client.sendKeys(run.target, run.pane, ["esc"]);
    await Bun.sleep(run.timing.step);
  }
  throw new Changed(`${reason}; nothing changed`);
}

/**
 * Whether a menu row shows the prompt: all of it, or for a row that the
 * program cut, a part of it. Whitespace does not count, since rows wrap the
 * text and Pi joins its lines with spaces. A pasted prompt shows its text
 * in every menu, not a placeholder.
 */
export function showsPrompt(row: Row, prompt: string): boolean {
  const shown = squeeze(row.text);
  return row.cut
    ? shown !== "" && squeeze(prompt).includes(shown)
    : shown === squeeze(prompt);
}

function squeeze(text: string): string {
  return text.replace(/\s+/g, "");
}

/**
 * The prompts that the conversation still holds from one page before the
 * prompt at `at` to its end, oldest first. Throws when a rewind dropped the
 * prompt at `at`. The prompts after it are the rows between it and the
 * menu's start. The prompts before it let the server tell a row of the same
 * text apart.
 */
async function keptPrompts(
  reader: ConversationReader,
  agent: Agent,
  ssh: Ssh,
  at: number,
): Promise<Prompt[]> {
  const entries: Entry[] = [];
  let page = await reader.newestPage(agent, ssh);
  let reachedAt = false;
  while (page) {
    entries.unshift(...page.entries);
    if (page.before === null || reachedAt) break;
    reachedAt = page.before <= at;
    page = await reader.olderPage(agent, ssh, page.before);
  }
  const dropped = rewinds(entries);
  const kept = (offset: number) =>
    !dropped.some((r) => r.after < offset && offset < r.at);
  if (!kept(at)) throw new Changed("a rewind dropped this prompt already");
  // lessismore: a prompt line above 1 MB, as with a large image, reads as a
  // "large" entry and does not count, so the menu's row is then not the
  // prompt and the server stops. Revisit when that happens to Robert.
  return entries.flatMap((e) =>
    e.kind === "prompt" && kept(e.at) ? [{ at: e.at, text: e.text }] : [],
  );
}

/**
 * The ranges that rewinds dropped: an entry `{ kind: "rewind", after }` at
 * `at` drops every entry between `after` and `at` (docs/rewind.org,
 * "Reading rewinds").
 */
function rewinds(entries: Entry[]): { after: number; at: number }[] {
  // lessismore: the reading of rewinds comes on another branch, so this
  // reads the entry kind by its shape. Revisit when Entry has it.
  return entries.flatMap((e) => {
    const { kind, after } = e as { kind: string; after?: unknown };
    return kind === "rewind" && typeof after === "number"
      ? [{ after, at: e.at }]
      : [];
  });
}

async function herdrStatus(run: Run): Promise<AgentStatus | null> {
  const { agents } = await run.client.snapshot(run.target);
  return agents.find((a) => a.pane_id === run.pane)?.agent_status ?? null;
}

async function readAgent(run: Run): Promise<Screen> {
  const text = await run.client.readPane(run.target, run.pane, "visible");
  return readScreen(run.program, text);
}

/** Reads the screen until `done` holds, for `ms` at most, and returns the last screen. */
async function waitFor(
  run: Run,
  done: (screen: Screen) => boolean,
  ms = run.timing.screen,
): Promise<Screen> {
  const end = Date.now() + ms;
  for (;;) {
    const screen = await readAgent(run);
    if (done(screen) || Date.now() >= end) return screen;
    await Bun.sleep(run.timing.step);
  }
}

/** What the screen shows, for an error message, such as "shows its prompt box". */
function shows(screen: Screen): string {
  switch (screen.kind) {
    case "box":
      return "shows its prompt box";
    case "menu":
      return screen.selected
        ? `selects "${screen.selected.text.slice(0, 80)}"`
        : "selects no row";
    case "choices":
      return "asks what to restore";
    case "unknown":
      return "shows a screen that the server does not know";
  }
}
