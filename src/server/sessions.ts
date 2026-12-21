// Resuming another conversation in a Claude Code, Codex, or Antigravity
// agent, as its /resume does:
//
// - GET  /api/agents/<machine>/<pane>/sessions: the conversations that the
//   agent's program can resume in the agent's folder, newest first
//   (SessionsAnswer)
// - POST /api/agents/<machine>/<pane>/resume {session}: switches the agent
//   to one of them, through the runner's switch request (requests.ts)
//
// Claude Code keeps a folder's sessions in <config folder>/projects/<folder name>/,
// and the server reads their titles and first prompts there. Codex's
// app-server lists a folder's threads (thread/list), as Codex's own picker
// does. Antigravity's running `agy acp` answers `session/list` through the
// agent's runner, and the server filters to the agent's folder. See BRIEF.org,
// "Conversations to resume".

import { claudeProject } from "../conversation/claude-writer.ts";
import {
  configFolder,
  parseLines,
  runScript,
  type Ssh,
  shellQuote,
} from "../conversation/read.ts";
import { errorMessage } from "../shared/errors.ts";
import { findAgent } from "./actions.ts";
import { errorResponse } from "./checks.ts";
import type { MachineClient, Target } from "./machine.ts";
import { type ProgramRun, programRun, talk } from "./programs.ts";
import type { AgentView, Store } from "./state.ts";

/** The programs whose sessions the server resumes. The fake harness of the checks keeps none. */
export type Resumer = "claude" | "codex" | "antigravity" | "fake";

/** A conversation that the agent's program can resume. */
export interface Session {
  /** What /resume takes: Claude's session UUID, Codex's thread ID, or Antigravity's session ID. */
  id: string;
  /** Claude's custom or AI title, Codex's thread name, or Antigravity's session title. */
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
    /** Whether another open agent runs this session now. */
    running: boolean;
  })[];
}

/** Lists a program's sessions in a folder on a machine, run as `run` says. Tests pass a fake, so no program runs. */
export type SessionLister = (
  program: Resumer,
  target: Target,
  cwd: string,
  run: ProgramRun,
  runner?: { machine: MachineClient; agentId: string },
) => Promise<Session[]>;

/** The most sessions in a list. Each program's own picker shows the newest ones first too. */
const LIMIT = 100;
/** A session's ID is one word. */
export const ID = /^[A-Za-z0-9-]{1,100}$/;

/** Handles GET sessions. The caller has checked the request's Host. */
export async function answerSessions(
  req: Request,
  server: { timeout(req: Request, seconds: number): void },
  path: { machine: string; pane: string },
  store: Store,
  targets: Target[],
  list: SessionLister,
  machines?: Map<string, MachineClient>,
): Promise<Response> {
  if (req.method !== "GET") return errorResponse(405, "use GET");
  const found = resumable(path, store, targets);
  if (found instanceof Response) return found;
  const { target, agent, program, cwd, run } = found;
  // A first list over SSH can outlast Bun's 10 s limit for a request without traffic.
  server.timeout(req, 0);
  try {
    const own = agent.record.conversation?.value;
    const running = new Set(
      store
        .state()
        .targets.find((t) => t.id === target.id)
        ?.agents.flatMap((a) =>
          a.record.id !== agent.record.id && a.record.conversation
            ? [a.record.conversation.value]
            : [],
        ),
    );
    const machine = machines?.get(target.id);
    const runner = machine ? { machine, agentId: agent.record.id } : undefined;
    const sessions = (await list(program, target, cwd, run, runner))
      .filter((s) => s.id !== own)
      .map((s) => ({ ...s, running: running.has(s.id) }));
    return Response.json({ program, sessions } satisfies SessionsAnswer);
  } catch (err) {
    return errorResponse(502, errorMessage(err));
  }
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
  const program = found.agent.record.harness;
  if (
    program !== "claude" &&
    program !== "codex" &&
    program !== "antigravity" &&
    program !== "fake"
  ) {
    return errorResponse(
      409,
      `the dashboard resumes sessions of claude, codex, and antigravity, not of ${program || "this agent"}`,
    );
  }
  const cwd = found.agent.record.cwd;
  if (!cwd) return errorResponse(409, "the agent names no folder");
  const run = programRun(found.agent.record, store.getConfig().profiles);
  return { ...found, program, cwd, run };
}

/** Lists the sessions of the program in `cwd` on the target's machine. */
export function listSessions(
  program: Resumer,
  target: Target,
  cwd: string,
  run: ProgramRun,
  runner?: { machine: MachineClient; agentId: string },
): Promise<Session[]> {
  if (program === "fake") return Promise.resolve([]);
  if (program === "antigravity") return listAntigravity(runner, cwd);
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
    { ...run, args: [...run.args, "app-server"] },
    [
      {
        id: 1,
        method: "initialize",
        params: { clientInfo: { name: "all-my-agents", version: "1" } },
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

// ---------------------------------------------------------------------------
// Antigravity

async function listAntigravity(
  runner: { machine: MachineClient; agentId: string } | undefined,
  cwd: string,
): Promise<Session[]> {
  if (!runner) throw new Error("the machine has no client");
  const answer = await runner.machine.call(runner.agentId, {
    type: "sessions",
  });
  if (!answer.ok) {
    if (answer.error === "unknown_request") {
      throw new Error(
        "The agent's runner is older than this action. Restart the agent, with restart in the palette, to run it with the current code.",
      );
    }
    throw new Error(String(answer.message ?? answer.error));
  }
  return antigravitySessions(answer.sessions, cwd);
}

/**
 * The sessions in the runner's answer from Antigravity's `session/list`.
 * agy 1.5.17 ignores the `cwd` parameter on `session/list` (docs/antigravity/SHORTCOMINGS.org),
 * so the server filters to the agent's folder here and caps at LIMIT, newest first.
 */
export function antigravitySessions(sessions: unknown, cwd: string): Session[] {
  if (!Array.isArray(sessions)) return [];
  const want = normalizeFolder(cwd);
  return sessions
    .flatMap((s) => {
      if (typeof s?.id !== "string" || !ID.test(s.id)) return [];
      if (
        typeof s.cwd === "string" &&
        s.cwd &&
        normalizeFolder(s.cwd) !== want
      ) {
        return [];
      }
      return [
        {
          id: s.id,
          title: typeof s.title === "string" && s.title ? s.title : null,
          prompt: null,
          updatedAt:
            typeof s.updatedAt === "number" && Number.isFinite(s.updatedAt)
              ? s.updatedAt
              : 0,
        },
      ];
    })
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, LIMIT);
}

const normalizeFolder = (path: string) =>
  path.length > 1 ? path.replace(/\/+$/, "") : path;
