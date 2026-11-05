// Stopping an agent's turn and rewinding its conversation, with the
// program's own keys, as Robert would in the terminal:
//
// - POST /api/agents/<machine>/<pane>/stop {}: sends Esc to a working agent
//   and waits until it no longer works. Answers {box}: the text that the
//   program's prompt box then held, which the server emptied, or null.
// - POST /api/agents/<machine>/<pane>/rewind {at, files}: takes the agent
//   back to just before the prompt at byte offset `at`. Answers {text, box,
//   files}: the prompt's text, the text that the box held before, and
//   whether Claude restored the files. An error answer holds `box` once
//   the server read text in the box, and `text` once the rewind happened.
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
import { type ActionClient, Changed, findAgent, sendingTo } from "./actions.ts";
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
  return sendingTo(run.target, run.pane, async () => {
    let box: string | null = null;
    try {
      const status = await herdrStatus(run);
      if (status !== "working") {
        throw new Changed(`the agent is ${status ?? "gone"}, not working`);
      }
      // A program that asks for an approval right after the stop shows no
      // prompt box, and C-c would answer its dialog.
      if (waits(await stop(run))) {
        await emptyBox(run, (text) => {
          box = text;
        });
      }
      return Response.json({ box });
    } catch (err) {
      return failed(err, { box });
    }
  });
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
    // The text that the server took out of the program's box, and the
    // prompt's text once the rewind happened. Every answer from then on
    // carries them, so the page can put them into its own box.
    let box: string | null = null;
    let text: string | undefined;
    let stopped = false;
    try {
      const prompt = (await reader.lineEntries(agent, ssh, at))?.find(
        (e) => e.kind === "prompt",
      );
      if (prompt?.kind !== "prompt") {
        throw new Changed(
          `the line at ${at} holds no prompt of the agent's current session`,
        );
      }
      let conversation = await readConversation(reader, agent, ssh, at);
      // A count that is off, as after a rewind that the transcript does not
      // record yet, could land on another prompt of the same text, and its
      // row would pass the check. The menu rows of such twins can only be
      // told apart by their place, so the server refuses them.
      const twin = (row: Row) =>
        hasTwin(reader, agent, ssh, at, conversation.kept, row);
      if (await twin({ text: prompt.text, part: "all" })) {
        throw new Changed(
          "another prompt of the conversation reads the same as this one, so rewind it in the terminal; no rewind happened",
        );
      }
      if ((await herdrStatus(run)) === "working") {
        await stop(run);
        stopped = true;
        conversation = await readConversation(reader, agent, ssh, at);
      }
      // A blocked agent shows a dialog, where C-c or a key would answer it.
      // And Claude starts the prompts that came during the turn right after
      // a stop: it would take the menu's command as one more.
      const status = await herdrStatus(run);
      if (!waits(status)) {
        throw new Changed(
          `the agent is ${status ?? "gone"}; rewind it while it waits for a prompt`,
        );
      }
      await emptyBox(run, (shown) => {
        box = shown;
      });
      const restored = await pick(
        run,
        prompt.text,
        conversation.later,
        twin,
        files,
      );
      text = prompt.text.trim();
      await emptyBox(run).catch((err) => {
        throw new Changed(`the rewind happened, but ${errorMessage(err)}`);
      });
      return Response.json({ text, box, files: restored });
    } catch (err) {
      return failed(err, { box, text, stopped });
    }
  });
}

/**
 * The error answer: 409 for a Changed error, 502 for any other. It carries
 * the text that the server took out of the program's box, and the
 * prompt's text after a rewind, so that the page loses neither. It says
 * when the route stopped the agent's turn.
 */
function failed(
  err: unknown,
  keep: { box: string | null; text?: string; stopped?: boolean },
): Response {
  const stopped = keep.stopped ? "; the agent stopped its turn" : "";
  return Response.json(
    {
      error: `${errorMessage(err)}${stopped}`,
      box: keep.box ?? undefined,
      text: keep.text,
    },
    { status: err instanceof Changed ? 409 : 502 },
  );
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
 * in it. It passes that text to `keep` before the C-c, so the text outlives
 * a failed read after it.
 */
async function emptyBox(
  run: Run,
  keep: (text: string) => void = () => {},
): Promise<void> {
  const screen = await readAgent(run);
  if (screen.kind !== "box") {
    throw new Changed(`${run.program} ${shows(screen)}, not its prompt box`);
  }
  if (!screen.text) return;
  keep(screen.text);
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
}

/**
 * Drives the program's rewind menu to the prompt and picks it. `later` is
 * the number of prompts after it, and `twin` tells whether another prompt
 * could show as a row. Returns whether Claude restored the files. Until the
 * key that picks, it leaves the menu on a screen that it does not expect,
 * and no rewind happens.
 */
async function pick(
  run: Run,
  prompt: string,
  later: number,
  twin: (row: Row) => Promise<boolean>,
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
  for (let i = 0; i < later + (menu.current ? 1 : 0); i++) {
    await client.sendKeys(target, pane, [menu.older]);
    await Bun.sleep(timing.step);
  }
  const selected = await readAgent(run);
  const row = selected.kind === "menu" ? selected.selected : null;
  if (!row || !showsPrompt(row, prompt)) {
    return leave(run, `${program} ${shows(selected)}, not this prompt`);
  }
  // A cut row can also show another prompt that starts or ends the same.
  if (await twin(row)) {
    return leave(
      run,
      "another prompt reads the same as this one in the menu, so rewind it in the terminal",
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
      throw new Changed(`Codex refused: ${refusal}; no rewind happened`);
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
  throw new Changed(`${reason}; no rewind happened`);
}

/**
 * Whether a menu row shows the prompt: all of it, or for a row that the
 * program cut, its start or its end. Whitespace does not count, since rows
 * wrap the text and Pi joins its lines with spaces. A pasted prompt shows
 * its text in every menu, not a placeholder.
 */
export function showsPrompt(row: Row, prompt: string): boolean {
  const shown = squeeze(row.text);
  const whole = squeeze(prompt);
  switch (row.part) {
    case "all":
      return shown === whole;
    case "start":
      return shown !== "" && whole.startsWith(shown);
    case "end":
      return shown !== "" && whole.endsWith(shown);
  }
}

function squeeze(text: string): string {
  return text.replace(/\s+/g, "");
}

/**
 * Reads the conversation back from its end to the page with the prompt at
 * `at`. Returns the number of prompts after it that the conversation still
 * holds, the rows between it and the menu's start, and which entries no
 * rewind dropped. Throws when a rewind dropped the prompt at `at`.
 */
async function readConversation(
  reader: ConversationReader,
  agent: Agent,
  ssh: Ssh,
  at: number,
): Promise<{ later: number; kept: (offset: number) => boolean }> {
  const entries: Entry[] = [];
  let page = await reader.newestPage(agent, ssh);
  while (page) {
    entries.unshift(...page.entries);
    if (page.before === null || page.before <= at) break;
    page = await reader.olderPage(agent, ssh, page.before);
  }
  const dropped = rewinds(entries);
  const kept = (offset: number) =>
    !dropped.some((r) => r.after < offset && offset < r.at);
  if (!kept(at)) throw new Changed("a rewind dropped this prompt already");
  // lessismore: a prompt line above 1 MB, as with a large image, reads as a
  // "large" entry and does not count, so the menu's row is then not the
  // prompt and the server stops. Revisit when that happens to Robert.
  const later = entries.filter(
    (e) => e.kind === "prompt" && e.at > at && kept(e.at),
  ).length;
  return { later, kept };
}

/**
 * Whether another prompt than the one at `at`, which no rewind dropped,
 * could show as `row`. One grep on the agent's machine for the row's
 * longest word finds the candidates in the whole transcript. A rewind
 * that dropped a candidate counts only when the pages that the server read
 * hold it, so a twin that an older rewind dropped still counts.
 */
async function hasTwin(
  reader: ConversationReader,
  agent: Agent,
  ssh: Ssh,
  at: number,
  kept: (offset: number) => boolean,
  row: Row,
): Promise<boolean> {
  const word = row.text
    .split(/\s+/)
    .reduce((longest, w) => (w.length > longest.length ? w : longest), "");
  if (!word) return false;
  const found = (await reader.promptsWith(agent, ssh, word)) ?? [];
  return found.some(
    (p) => p.at !== at && kept(p.at) && showsPrompt(row, p.text),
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
