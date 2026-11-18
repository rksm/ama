// Resuming another conversation in a Claude Code or Codex agent, as its
// /resume does:
//
// - GET  /api/agents/<machine>/<pane>/sessions: the conversations that the
//   agent's program can resume in the agent's folder, newest first
//   (SessionsAnswer)
// - POST /api/agents/<machine>/<pane>/resume {session}: resumes one of them
//   in the idle agent. Answers {session} once Herdr reports it.
//
// Claude Code keeps a folder's sessions in <config folder>/projects/<folder name>/,
// and the server reads their titles and first prompts there. Codex's
// app-server lists a folder's threads (thread/list), as Codex's own picker
// does. Both programs take /resume <id>, so the server types that and never
// drives their pickers. Herdr's Claude hook reports the resumed session at
// once. Codex runs its SessionStart hooks only when a turn starts, so after
// a Codex resume the server reports the session to Herdr itself, as Herdr's
// hook would. See BRIEF.org, "Facts about the agents' programs".

import {
  configFolder,
  parseLines,
  runScript,
  type Ssh,
} from "../conversation/read.ts";
import { errorMessage, shellQuote, type Target } from "../herdr/client.ts";
import {
  type ActionClient,
  Changed,
  findAgent,
  sendingTo,
  waitsForPrompt,
} from "./actions.ts";
import { errorResponse } from "./checks.ts";
import {
  type Program,
  type ProgramRun,
  programRun,
  runWords,
  talk,
} from "./programs.ts";
import { readScreen } from "./screen.ts";
import type { AgentView, Store } from "./state.ts";

/** The programs whose sessions the server resumes. The fake harness of the checks keeps none. */
export type Resumer = "claude" | "codex" | "fake";

/** A conversation that the agent's program can resume. */
export interface Session {
  /** What /resume takes: Claude's session UUID, or Codex's thread ID. */
  id: string;
  /** Claude's custom or AI title, or Codex's thread name. */
  title: string | null;
  /** The first prompt. */
  prompt: string | null;
  /** When the conversation last changed, in ms since the epoch. */
  updatedAt: number;
}

/** The answer of GET sessions. */
export interface SessionsAnswer {
  program: Resumer;
  /** The sessions other than the agent's own, newest first. */
  sessions: (Session & {
    /** Whether another agent that Herdr lists runs this session now. */
    running: boolean;
  })[];
}

/** Lists a program's sessions in a folder on a machine, run as `run` says. Tests pass a fake, so no program runs. */
export type SessionLister = (
  program: Resumer,
  target: Target,
  cwd: string,
  run: ProgramRun,
) => Promise<Session[]>;

/** The waits of a resume. Tests shorten them. */
export const TIMING = {
  /** Between two reads of the screen or of Herdr's agents. */
  poll: 250,
  /**
   * How long Codex gets to say that it found no such chat. It looks the ID
   * up in about 0.1 s, and its prompt box shows before the resume too.
   */
  settle: 1_000,
  /** How long the server waits for the program to resume, and for Herdr to report the session. */
  done: 10_000,
};
export type Timing = typeof TIMING;

/** The most sessions in a list. Each program's own picker shows the newest ones first too. */
const LIMIT = 100;
/** IDs go into a typed command, so each must be one word. */
export const ID = /^[A-Za-z0-9-]{1,100}$/;
/** What Codex 0.167 shows when /resume finds no session. */
const CODEX_NOT_FOUND = "No saved chat found matching";

/** Handles GET sessions. The caller has checked the request's Host. */
export async function answerSessions(
  req: Request,
  server: { timeout(req: Request, seconds: number): void },
  path: { machine: string; pane: string },
  store: Store,
  targets: Target[],
  list: SessionLister,
): Promise<Response> {
  if (req.method !== "GET") return errorResponse(405, "use GET");
  const found = resumable(path, store, targets);
  if (found instanceof Response) return found;
  const { target, agent, program, cwd, run } = found;
  // A first list over SSH can outlast Bun's 10 s limit for a request without traffic.
  server.timeout(req, 0);
  try {
    const own = agent.herdr.agent_session?.value;
    const running = new Set(
      store
        .state()
        .targets.find((t) => t.id === target.id)
        ?.agents.flatMap((a) =>
          a.herdr.pane_id !== agent.herdr.pane_id && a.herdr.agent_session
            ? [a.herdr.agent_session.value]
            : [],
        ),
    );
    const sessions = (await list(program, target, cwd, run))
      .filter((s) => s.id !== own)
      .map((s) => ({ ...s, running: running.has(s.id) }));
    return Response.json({ program, sessions } satisfies SessionsAnswer);
  } catch (err) {
    return errorResponse(502, errorMessage(err));
  }
}

/** Handles POST resume {session}. The caller has checked the request's Host and Origin. */
export async function resumeSession(
  req: Request,
  server: { timeout(req: Request, seconds: number): void },
  path: { machine: string; pane: string },
  store: Store,
  targets: Target[],
  client: ActionClient,
  list: SessionLister,
  timing = TIMING,
): Promise<Response> {
  const found = resumable(path, store, targets);
  if (found instanceof Response) return found;
  const { target, agent, program, cwd, run } = found;
  // The fake harness runs only as a runner's agent, whose switch is the runner's.
  if (program === "fake")
    return errorResponse(409, "a fake agent has no terminal");
  const pane = agent.herdr.pane_id;
  const body = await req.json().catch(() => undefined);
  const id = body?.session;
  if (typeof id !== "string" || !ID.test(id)) {
    return errorResponse(400, "session must be the ID of a session");
  }
  if (id === agent.herdr.agent_session?.value) {
    return errorResponse(409, "the agent runs this session already");
  }
  server.timeout(req, 0);
  try {
    if (!(await list(program, target, cwd, run)).some((s) => s.id === id)) {
      return errorResponse(400, `${program} has no session ${id} in ${cwd}`);
    }
    return await sendingTo(target, pane, async () => {
      await waitsForPrompt(client, target, pane, "resume a session");
      const before = await emptyBox(client, target, pane, program);
      await client.promptAgent(target, pane, `/resume ${id}`);
      if (program === "codex") {
        await codexResumed(client, target, pane, before, id, timing);
        await client.reportSession(target, pane, program, id);
      }
      await reported(client, target, pane, program, id, timing);
      return Response.json({ session: id });
    });
  } catch (err) {
    return errorResponse(err instanceof Changed ? 409 : 502, errorMessage(err));
  }
}

/**
 * The program's screen, once it shows that its prompt box is empty. Herdr
 * pastes a prompt after the text in the program's box, which would make a
 * command such as /resume a prompt to the model.
 */
export async function emptyBox(
  client: ActionClient,
  target: Target,
  pane: string,
  program: Program,
): Promise<string> {
  const screen = await client.readPane(target, pane, "visible");
  const box = readScreen(program, screen);
  if (box.kind !== "box") throw new Changed(`${program} shows no prompt box`);
  if (box.text)
    throw new Changed(
      `the prompt box of ${program} holds text; send or clear it first`,
    );
  return screen;
}

/**
 * Waits until Codex shows its prompt box after /resume, and throws when it
 * says that it found no such chat. Codex adds that note to its history, so
 * a note from an earlier try counts only when a new one shows.
 * lessismore: a resume that takes Codex longer than `settle` to refuse
 * counts as done, and the server reports the session. The list check before
 * makes that unlikely. Revisit when Herdr shows a session that the agent
 * does not run.
 */
export async function codexResumed(
  client: ActionClient,
  target: Target,
  pane: string,
  before: string,
  id: string,
  timing: Timing,
): Promise<void> {
  const notes = (screen: string) => screen.split(CODEX_NOT_FOUND).length;
  await Bun.sleep(timing.settle);
  const deadline = Date.now() + timing.done;
  while (Date.now() < deadline) {
    const screen = await client.readPane(target, pane, "visible");
    if (notes(screen) > notes(before)) {
      throw new Changed(`Codex found no saved chat ${id}`);
    }
    if (readScreen("codex", screen).kind === "box") return;
    await Bun.sleep(timing.poll);
  }
  throw new Changed(
    `Codex did not show its prompt box within ${timing.done / 1000} s; check the terminal`,
  );
}

/** Waits until Herdr reports the session as the agent's. */
export async function reported(
  client: ActionClient,
  target: Target,
  pane: string,
  program: string,
  id: string,
  timing: Timing,
): Promise<void> {
  const deadline = Date.now() + timing.done;
  while (Date.now() < deadline) {
    const { agents } = await client.snapshot(target);
    const agent = agents.find((a) => a.pane_id === pane);
    if (agent?.agent_session?.value === id) return;
    await Bun.sleep(timing.poll);
  }
  throw new Changed(
    `${program} did not report session ${id} to Herdr within ${timing.done / 1000} s; check the terminal`,
  );
}

/** The listed agent at `path`, its program, its folder, and how to run the program, or the error answer. */
export function resumable(
  path: { machine: string; pane: string },
  store: Store,
  targets: Target[],
):
  | {
      target: Target;
      agent: AgentView;
      program: Resumer;
      cwd: string;
      run: ProgramRun;
    }
  | Response {
  const found = findAgent(path, store, targets);
  if (!found) return errorResponse(404, "no such agent");
  const program = found.agent.herdr.agent;
  if (program !== "claude" && program !== "codex" && program !== "fake") {
    return errorResponse(
      409,
      `the dashboard resumes sessions of claude and codex, not of ${program || "this agent"}`,
    );
  }
  const cwd = found.agent.herdr.cwd;
  if (!cwd) return errorResponse(409, "Herdr names no folder for the agent");
  const run = programRun(found.agent.herdr, store.getConfig().profiles);
  return { ...found, program, cwd, run };
}

/** Lists the sessions of the program in `cwd` on the target's machine. */
export function listSessions(
  program: Resumer,
  target: Target,
  cwd: string,
  run: ProgramRun,
): Promise<Session[]> {
  if (program === "fake") return Promise.resolve([]);
  return program === "claude"
    ? listClaude(target.ssh, cwd, run)
    : listCodex(target.ssh, cwd, run);
}

// ---------------------------------------------------------------------------
// Claude Code

/** The bytes at each end of a transcript that the list reads, as Claude's own list does. */
const ENDS = 256 * 1024;
/** A prompt line longer than this, such as one with an image, gives no prompt. */
const LINE_BYTES = 32 * 1024;

/**
 * Claude's name for a folder's sessions folder: each character other than a
 * letter or a digit becomes "-".
 * lessismore: Claude cuts a name longer than 200 characters and adds a hash
 * of the path, so such a folder lists no sessions. Revisit when Robert works
 * in one.
 */
export function claudeProject(cwd: string): string | null {
  const name = cwd.replace(/[^a-zA-Z0-9]/g, "-");
  return name.length <= 200 ? name : null;
}

async function listClaude(
  ssh: Ssh,
  cwd: string,
  run: ProgramRun,
): Promise<Session[]> {
  const project = claudeProject(cwd);
  if (!project) return [];
  const folder = configFolder({
    agent: "claude",
    configDir: run.env.CLAUDE_CONFIG_DIR,
  });
  // Each session prints its ID and time, the user lines at its start, and
  // the title lines at its end. Claude writes its titles again near the end.
  const text = await runScript(
    `cd ${folder}/projects/${shellQuote(project)} 2>/dev/null || exit 0
ls -t -- *.jsonl 2>/dev/null | head -n ${LIMIT} | while IFS= read -r f; do
  echo "session \${f%.jsonl} $(date -r "$f" +%s)"
  head -c ${ENDS} "$f" | LC_ALL=C grep -a -m 3 -F '"type":"user"' | LC_ALL=C awk 'length($0) <= ${LINE_BYTES} { print "head " $0 }'
  tail -c ${ENDS} "$f" | LC_ALL=C grep -a -E '^\\{"type":"(custom-title|ai-title)"' | tail -n 4 | sed 's/^/tail /'
done`,
    ssh,
    undefined,
    "listing Claude's sessions",
  );
  return claudeSessions(text ?? "");
}

/**
 * The sessions in the list script's output. A session without a prompt and
 * a title holds no conversation, and Claude's own list leaves it out too.
 */
export function claudeSessions(text: string): Session[] {
  const sessions: Session[] = [];
  let current: { session: Session; head: string[]; titles: Title[] } | null =
    null;
  const finish = () => {
    if (!current) return;
    const { session, head, titles } = current;
    const prompt = parseLines(head.join("\n"), "claude").find(
      (item) => item.kind === "prompt",
    );
    const title =
      titles.findLast((t) => t.customTitle)?.customTitle ??
      titles.findLast((t) => t.aiTitle)?.aiTitle ??
      null;
    session.title = title;
    session.prompt = prompt?.kind === "prompt" ? prompt.text : null;
    if (session.title || session.prompt) sessions.push(session);
  };
  for (const line of text.split("\n")) {
    const space = line.indexOf(" ");
    const tag = line.slice(0, space);
    const rest = line.slice(space + 1);
    if (tag === "session") {
      finish();
      const [id = "", seconds] = rest.split(" ");
      current = ID.test(id)
        ? {
            session: {
              id,
              title: null,
              prompt: null,
              updatedAt: Number(seconds) * 1000 || 0,
            },
            head: [],
            titles: [],
          }
        : null;
    } else if (tag === "head") current?.head.push(rest);
    else if (tag === "tail") {
      try {
        current?.titles.push(JSON.parse(rest));
      } catch {
        // A line cut at the tail's start.
      }
    }
  }
  finish();
  return sessions;
}

type Title = { customTitle?: string; aiTitle?: string };

// ---------------------------------------------------------------------------
// Codex

async function listCodex(
  ssh: Ssh,
  cwd: string,
  run: ProgramRun,
): Promise<Session[]> {
  const threads = await talk(
    "codex",
    ssh,
    cwd,
    `${runWords(run)} app-server`,
    [
      {
        id: 1,
        method: "initialize",
        params: { clientInfo: { name: "herdr-dashboard", version: "1" } },
      },
      { method: "initialized" },
      // Without useStateDbOnly, the list scans the rollouts and repairs
      // Codex's state database. Without sourceKinds, it holds the
      // interactive threads, as Codex's own picker does.
      {
        id: 2,
        method: "thread/list",
        params: {
          cwd,
          sortKey: "updated_at",
          limit: LIMIT,
          useStateDbOnly: true,
        },
      },
    ],
    (line) => {
      if (line.id !== 2) return undefined;
      const error = line.error as { message?: string } | undefined;
      if (error) throw new Error(`codex: ${error.message}`);
      return (line.result as { data?: unknown })?.data ?? [];
    },
  );
  return codexSessions(threads);
}

/** The sessions in the answer of Codex's thread/list. A subagent's thread is no session to resume. */
export function codexSessions(threads: unknown): Session[] {
  if (!Array.isArray(threads)) return [];
  return threads.flatMap((t) =>
    typeof t?.id === "string" && ID.test(t.id) && !t.parentThreadId
      ? [
          {
            id: t.id,
            title: typeof t.name === "string" && t.name ? t.name : null,
            prompt:
              typeof t.preview === "string" && t.preview ? t.preview : null,
            updatedAt: typeof t.updatedAt === "number" ? t.updatedAt * 1000 : 0,
          },
        ]
      : [],
  );
}
