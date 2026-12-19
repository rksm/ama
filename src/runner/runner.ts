// The runner: `ama run <id> --session <session>`. It runs as a unit of its
// own (units.ts), whose main process is the holder (holder.ts), which owns
// the agent's harness process and the socket. This file is the runner's
// logic, which the holder starts as `ama run … --logic`: it speaks the
// harness's protocol through the harness's adapter, is the only writer of
// the agent's record, and answers requests about the agent on its socket,
// one at a time. A new logic attaches to the harness that runs, so that a
// change of the code reaches a running agent (BRIEF.org, "The runner: holder
// and logic"). When the agent closes, the logic and the holder exit, so that
// systemd or launchd ends what the harness left in the unit. BRIEF.org, "The runner"
// and "The runner's requests", is the spec.

import { appendFileSync } from "node:fs";
import { chmod, mkdir, readdir, readFile, rm, stat } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { hostname } from "node:os";
import { isAbsolute, join } from "node:path";
import { parseArgs } from "node:util";
import { miss } from "../conversation/cache.ts";
import {
  activeEntries,
  branchEntries,
  mergedUpto,
  readChain,
} from "../conversation/chain.ts";
import {
  branchStartText,
  harnessName,
  MERGE_WAYS,
  type MergeWay,
  markerText,
  mergeEndText,
  mergeMarkerText,
  newMarkerId,
  newMergeId,
  readMergeMarker,
} from "../conversation/marker.ts";
import {
  mergedTurns,
  quotedBlocks,
  sourceBlocks,
} from "../conversation/merge.ts";
import {
  fieldError,
  offersChat,
  type Question,
  type Answer as QuestionAnswer,
} from "../conversation/question.ts";
import {
  receivedConversation,
  switchEstimate,
} from "../conversation/received.ts";
import { liveMain, runningCode } from "../live/code.ts";
import { evaluate, importAnswer } from "../live/eval.ts";
import { type Config, DEFAULT_CONFIG, readConfig } from "../server/config.ts";
import { errorMessage } from "../shared/errors.ts";
import {
  extractMcpIssues,
  type LiveMcpServer,
  type McpIssue,
} from "../shared/mcp.ts";
import { SIDE_MS, type SideExchange, sideError } from "../shared/side.ts";
import { noticeText } from "../view/agent-messages.ts";
import {
  CODEX_KEEP_WARM_PROMPT,
  canKeepWarm,
  clampKeepWarmUntil,
  KEEP_WARM_PROMPT,
  keepWarmLimitError,
  keepWarmUnsupportedReason,
  nextKeepWarmPingAt,
} from "../view/keep-warm.ts";
import {
  type AgentPolicy,
  checkInboundPrompt,
  checkOutboundPrompt,
  mergePolicy,
  type PolicyMatchContext,
  parsePolicy,
  parsePolicyPatch,
  policyLooserErrors,
  policyUpdateTag,
} from "../view/policy.ts";
import type {
  Adapter,
  AdapterEvent,
  AdapterOptions,
  ForkCut,
  HarnessCommand,
  Settings,
  StartAdapter,
} from "./adapter.ts";
import { startAntigravity } from "./antigravity.ts";
import { startClaude } from "./claude.ts";
import { startCodex } from "./codex.ts";
import { harnessSetup } from "./environment.ts";
import { startFake } from "./fake.ts";
import {
  type HarnessProcess,
  type HolderLink,
  holderHere,
  linkToHolder,
  startsOtherwise,
} from "./held.ts";
import { type Exit, type HarnessSpec, HOLDER_PROTO, hold } from "./holder.ts";
import {
  agentDir,
  configFile,
  type Env,
  sessionPaths,
  sessionsDir,
  socketFile,
} from "./paths.ts";
import { startPi } from "./pi.ts";
import { canSwitchHarness, isMetaProfile, switchedMode } from "./profiles.ts";
import {
  batchText,
  isCommand,
  MID_TURN_MS,
  midTurnMessages,
  nextBatch,
  readSender,
  steerText,
} from "./queue.ts";
import {
  type Activity,
  type AgentRecord,
  type BranchLink,
  type Chain,
  type Closed,
  type Conversation,
  chainOf,
  type Guard,
  HARNESSES,
  type Harness,
  isConversation,
  isMergeSource,
  isObject,
  isProfile,
  isTextList,
  isWorkspaceRef,
  PROTO,
  type Profile,
  type QueuedMerge,
  type QueuedPrompt,
  type RoutineLink,
  type RunnerInfo,
  readRecord,
  type Stint,
  shareable,
  type ToolCall,
  type WorkspaceRef,
  writeRecord,
} from "./record.ts";
import { outboxDir } from "./routines/outbox.ts";
import { routineStateDir } from "./routines/store.ts";
import { instructionsOf, startInstructions, writeSkills } from "./skills.ts";
import {
  accepts,
  bootId,
  endOwnUnit,
  runnerLives,
  SELF,
  shuttingDown,
  terminatedBy,
} from "./units.ts";
import { pruneViolatingWaits } from "./waits.ts";

const ADAPTERS: { [H in Harness]?: StartAdapter } = {
  antigravity: startAntigravity,
  claude: startClaude,
  codex: startCodex,
  fake: startFake,
  pi: startPi,
};

/** How long the runner takes a request, and keeps its answer for a repeat. */
const MAX_AGE_MS = 10 * 60_000;

/** How long an evaluation may hold the agent's requests. */
const EVAL_MS = 60_000;

/** How many notes the record keeps. */
const MAX_NOTES = 50;

/** How often a stream gets the running reply's new text, at most. */
const REPLY_MS = 100;

/**
 * The most characters of a running reply that the runner keeps. A longer
 * reply grows no more on the page until its transcript line comes.
 */
const MAX_REPLY = 1_000_000;

/**
 * The most bytes that a stream's client may leave unread. A client that
 * reads slower loses its stream, so that it cannot grow the logic's memory.
 */
const MAX_UNREAD = 8_000_000;

/**
 * How long the runner waits for the harness to stop or to end a turn, so that
 * a harness that hangs cannot hold the requests behind it, a close too.
 */
const HARNESS_LIMIT_MS = 10_000;

/**
 * How long each start of a harness switch may take after direnv, the next
 * harness's and the old one's on the way back. The requests wait behind
 * the switch meanwhile.
 */
const SWITCH_START_MS = 60_000;

/** How long an MCP call may take: a reconnect waits for the server's handshake. */
const MCP_MS = 30_000;

/** How long the runner keeps the state of an MCP sign-in for `mcp-login-status`. */
const LOGIN_KEEP_MS = 15 * 60_000;

/** An MCP sign-in that the request `mcp-login` started. */
interface Login {
  state: "awaiting-auth" | "completed" | "failed";
  authUrl: string;
  error?: string;
  /** When it started. */
  at: number;
}

/** The files that `ama agent start` and `ama agent resume` write for the runner. */
export const START = "start.json";
export const RESUME = "resume.json";
/** The runner's log in the agent's folder. */
export const LOG = "runner.log";

/** What a harness switch changes of the record: the harness and how it runs. */
type Setup = Pick<
  AgentRecord,
  "harness" | "profile" | "model" | "effort" | "fast" | "permissionMode"
>;

/** The file start.json in a new agent's folder, from `ama agent start`. */
export interface StartParams {
  harness: Harness;
  profile: Profile;
  cwd: string;
  name: string;
  workspace: WorkspaceRef;
  parent: string | null;
  model: string | null;
  effort: string | null;
  permissionMode: string | null;
  /**
   * A conversation to continue or to fork, or null for a new one. A fork
   * with a cut keeps the conversation only up to it.
   */
  from: { conversation: Conversation; fork: boolean; cut?: ForkCut } | null;
  /** For a branch, where its conversation leaves its parent's. */
  branch?: BranchLink;
  /** For a routine's run on Claude Code, its walls and limits. */
  guard?: Guard;
  /** Communication and wait policy (BRIEF.org, "Communication policies"). */
  policy?: AgentPolicy;
  /** For a routine's run, its routine and its number. */
  routine?: RoutineLink;
}

/**
 * A line of the request `stream` after its answer: the reply that the harness
 * writes now, or null while it writes none. `text` goes in at `at` of the
 * reply's text, so a part with `at` 0 starts the reply, and each later part
 * of the same `id` adds to it. The first line after the answer always comes,
 * and starts the reply or says that none runs.
 */
export interface ReplyLine {
  reply: ReplyPart | null;
}
export interface ReplyPart {
  /** The harness's ID of the message, which its transcript line names too. */
  id: string;
  at: number;
  text: string;
}

/**
 * What a stream that has `had` of the reply needs, now that the reply is
 * `now`: a part, null when the reply went, or undefined when it has all.
 */
export function replyPart(
  now: { id: string; text: string } | null,
  had: { id: string; length: number } | null,
): ReplyPart | null | undefined {
  if (now === null) return had === null ? undefined : null;
  if (had?.id !== now.id) return { id: now.id, at: 0, text: now.text };
  if (had.length === now.text.length) return undefined;
  return { id: now.id, at: had.length, text: now.text.slice(had.length) };
}

export interface Runner {
  /** Resolves when the agent is closed and the socket is gone. */
  done: Promise<Closed>;
  /**
   * Resolves when the logic took a reload: it answers no more, and the
   * holder keeps the harness's lines for the next logic.
   */
  detached: Promise<void>;
  /** Closes the agent for a SIGTERM, with the reason shutdown or signal. */
  terminate(): void;
}

/**
 * Runs `ama run`: the holder, or with --logic the logic, which its holder
 * starts. Returns the exit code.
 */
export async function runCommand(args: string[], env: Env): Promise<number> {
  const { positionals, values } = parseArgs({
    args,
    allowPositionals: true,
    options: { session: { type: "string" }, logic: { type: "boolean" } },
  });
  const session = values.session ?? env.AMA_SESSION;
  const id = positionals[0];
  if (positionals.length !== 1 || id === undefined || !session) {
    console.error("usage: ama run <agent ID> --session <session>");
    return 2;
  }
  if (!values.logic) {
    let code = 1;
    try {
      // The live commit at each start, or else the holder's own code.
      code = await hold(id, session, env, () => [
        ...(liveMain(env) ?? SELF),
        "run",
        id,
        "--session",
        session,
        "--logic",
      ]);
    } catch (err) {
      console.error(`ama run: ${errorMessage(err)}`);
    }
    // After the error's line: its SIGTERM can end a holder that has no
    // handler yet.
    await endOwnUnit(session, id, env);
    return code;
  }
  let runner: Runner;
  try {
    runner = await startRunner(id, session, env, await linkToHolder());
  } catch (err) {
    console.error(`ama run: ${errorMessage(err)}`);
    return 1;
  }
  process.on("SIGTERM", () => runner.terminate());
  await Promise.race([runner.done, runner.detached]);
  return 0;
}

/**
 * Starts the runner of one agent: from the start parameters of a new agent,
 * or from its record for a resume. Throws when the agent has neither, or
 * when the socket cannot listen. Every later failure closes the agent with
 * its reason.
 */
export async function startRunner(
  id: string,
  session: string,
  env: Env,
  // The tests run the logic in their own process.
  link: HolderLink = holderHere().link(),
): Promise<Runner> {
  const paths = sessionPaths(session, env);
  const dir = agentDir(paths, id);
  const socket = socketFile(paths, id);
  const old = await readRecord(dir);
  const held = link.held;
  // The logic of a closed agent died before it told its holder.
  if (held && old?.closed) {
    link.done();
    return {
      done: Promise.resolve(old.closed),
      detached: new Promise(() => {}),
      terminate() {},
    };
  }
  /**
   * The holder started this logic again, so the agent goes on: with the
   * harness that runs, once that harness has started, or else with a new
   * harness on the record's conversation. Either way the queue goes on.
   */
  const goingOn = held !== null && old !== null;
  const attaching =
    goingOn && old.activity !== "starting" && old.conversation !== null;
  const params = old ? null : await readStart(dir);
  // A branch that copied all of its parent's conversation starts on the
  // parent's prompt cache, so it shows the parent's last call until its own:
  // with the parent's model, and from the parent's conversation without a
  // rewind that no turn followed yet, which cuts the copy before that call.
  const parent =
    params?.branch && params.from?.fork && !params.from.cut
      ? await readRecord(agentDir(paths, params.branch.parent)).catch(
          () => null,
        )
      : null;
  const parentCache =
    parent?.model === params?.model &&
    parent?.conversation?.value === params?.from?.conversation.value &&
    !parent?.conversation?.rewind
      ? parent?.cache
      : undefined;
  // A resume can bring the profile as the caller's config has it now.
  const resume = old && !goingOn ? await readResume(dir) : null;
  const run: RunnerInfo = {
    pid: process.pid,
    // The commit, or the store path, of the code that this runner keeps.
    version: runningCode,
    startedAt: Date.now(),
    bootId: bootId(env),
    holder: link.holder,
  };
  const record: AgentRecord = attaching
    ? { ...old, proto: PROTO, run, needsRestart: null }
    : old
      ? {
          ...old,
          // This runner's protocol, which a reader checks for Restart.
          proto: PROTO,
          profile: resume?.profile ?? old.profile,
          cwd: resume?.cwd ?? old.cwd,
          activity: "starting",
          requests: [],
          // A resumed agent does not send its old queue: the page offers it.
          // A merge waits for a turn's end of its own harness, so it goes.
          queue: goingOn
            ? old.queue
            : old.queue
                .filter((prompt) => !prompt.merge)
                .map((prompt) => ({ ...prompt, held: true })),
          // A runner that died wrote no close, so its cut turn or dropped
          // requests count here, once (close).
          seq:
            !goingOn && (old.activity === "working" || old.requests.length > 0)
              ? old.seq + 1
              : old.seq,
          run,
          needsRestart: null,
          // A new harness runs nothing in the background yet, and reports
          // its own MCP servers.
          background: [],
          mcpIssues: undefined,
          keepWarm: undefined,
          closed: null,
        }
      : {
          ...newRecord(id, session, params as StartParams, run),
          ...(parentCache && { cache: parentCache }),
        };
  const logFile = join(dir, LOG);
  const log = (line: string) =>
    appendFileSync(logFile, `${new Date().toISOString()} ${line}\n`);

  let adapter: Adapter | null = null;
  /** A model reset can report its default before adapter.set returns. */
  let pendingSettings: Settings | null = null;
  /**
   * The MCP sign-ins that `mcp-login` started, by their ID, for
   * `mcp-login-status`. Only here: a new logic forgets them, and the harness
   * ends a sign-in by itself.
   */
  const logins = new Map<string, Login>();
  /** The process of the newest harness, which an end kills when its stop fails. */
  let harnessProcess: HarnessProcess | null = null;
  /**
   * What a conversation that the harness names now gets besides its own
   * fields (BRIEF.org, "The harness switch"). During a start on a
   * conversation, a fork, and a rewind: the chain of the conversation that
   * it goes on from, so a copy keeps the chain. During a harness switch: the
   * new chain, the next harness's setup, and the switch's request, whose
   * answer goes into the same write. Null at other times: a conversation
   * that the harness names then is the same one, which keeps its chain, or
   * another one, as after Claude's /clear, which has none.
   */
  let naming: {
    chain: Chain;
    setup?: Setup;
    request?: Record<string, unknown>;
  } | null = null;
  /**
   * Counts the harness's starts. The events of an older harness, such as the
   * exit of the one that a switch stopped, go nowhere.
   */
  let generation = 0;
  /** The tool calls that run, oldest first. */
  const calls: ToolCall[] = [];
  /**
   * The commands that the harness announced in its session (such as agy's
   * `available_commands_update`). Kept in memory only, so empty after a
   * reload of the logic until the harness sends the next update.
   */
  let commands: HarnessCommand[] = [];
  /**
   * The reply that the harness writes now, which the request stream sends
   * to the conversation pages. Only here: the transcript records the reply,
   * and a new logic starts without it. `done` once a tool call started
   * after it, which ends its message.
   */
  let reply: { id: string; text: string; done: boolean } | null = null;
  /** The connections of the request stream, each with what it has of the reply. */
  const streams = new Map<Socket, { id: string; length: number } | null>();
  /** The next send of the reply to the streams, or null. */
  let replyTimer: ReturnType<typeof setTimeout> | null = null;
  /** The timer for the next keep-warm refresh or deadline clear, or null. */
  let keepWarmTimer: ReturnType<typeof setTimeout> | null = null;
  /** True while a keep-warm refresh call is in flight. */
  let warming = false;
  /** Stopping invalidates a refresh in flight. Extending the deadline keeps it. */
  let keepWarmEpoch = 0;

  /**
   * In-flight outbound prompt/steer reservations for atomic cooldown
   * serialization across parallel `ama agent prompt` tool calls.
   */
  const RESERVATION_TTL_MS = 60_000;
  let pendingPromptRes: { token: string; at: number } | null = null;
  let pendingSteerRes: { token: string; at: number } | null = null;

  function activeReservation(
    steer: boolean,
    now: number,
  ): { token: string; at: number } | null {
    const res = steer ? pendingSteerRes : pendingPromptRes;
    if (!res) return null;
    if (now - res.at > RESERVATION_TTL_MS) {
      if (steer) pendingSteerRes = null;
      else pendingPromptRes = null;
      return null;
    }
    return res;
  }

  /** Scans local session records for agents whose parent is this agent (only called when a policy list mentions "children"). */
  async function localChildren(): Promise<Set<string>> {
    const children = new Set<string>();
    const names = await readdir(paths.agents).catch(() => []);
    for (const name of names) {
      if (name === record.id) continue;
      const other = await readRecord(join(paths.agents, name)).catch(
        () => null,
      );
      if (other?.parent === record.id) children.add(other.id);
    }
    return children;
  }

  async function policyCtx(
    list: readonly string[] | null | undefined,
  ): Promise<PolicyMatchContext> {
    const needChildren = list?.includes("children") ?? false;
    return {
      localMachine: hostname(),
      parent: record.parent,
      ...(needChildren && { children: await localChildren() }),
    };
  }

  function clearPendingPolicyNotice(): void {
    if (!record.policyState?.pendingNotice) return;
    const { pendingNotice: _, ...rest } = record.policyState;
    record.policyState = Object.keys(rest).length > 0 ? rest : undefined;
  }
  let closing: Promise<Closed> | null = null;
  let terminated = false;
  let harnessExited = false;
  /**
   * The agent asked to close itself during its turn, so the turn's end
   * closes it. lessismore: a reload of the logic during that turn forgets it,
   * and the agent stays open. Revisit when an agent's self-close goes missing.
   */
  let closeAtTurnEnd = false;
  /** A reload: the logic answers no more, and ends once its work is saved. */
  let reloading: Promise<void> | null = null;
  /** Set once the holder keeps the harness's lines for the next logic. */
  let detached = false;
  let saving: Promise<void> = Promise.resolve();
  /**
   * At an attach, no write until it succeeded: a logic that fails leaves
   * the record, and the lines that it got, to the next one, and no reader
   * takes it for the logic that answers.
   */
  let holdWrites = attaching;
  /** Writes the record, one write after the other. */
  const save = () => {
    if (holdWrites) return saving;
    saving = saving.catch(() => {}).then(() => writeRecord(dir, record));
    return saving;
  };
  const saveAndLog = () =>
    save().catch((err) => log(`cannot write the record: ${errorMessage(err)}`));

  // The holder listens on the socket. A logic in a test's process listens
  // itself, after a check that no other runner does.
  if (link.socket === null) {
    await mkdir(paths.sockets, { recursive: true, mode: 0o700 });
    await chmod(paths.sockets, 0o700);
    if (await accepts(socket)) {
      throw new Error(`another runner listens on ${socket}`);
    }
    await rm(socket, { force: true });
  }
  let order: Promise<unknown> = Promise.resolve();
  /**
   * Runs fn after all that came before: the requests, in the order they came,
   * and the sends of the queue. So a request sees the queue as it is.
   */
  function inOrder<T>(fn: () => Promise<T>): Promise<T> {
    const result = order.then(fn);
    order = result.catch(() => {});
    return result;
  }
  /** The connections that have not sent a whole request yet. */
  const idle = new Set<Socket>();
  // Half-open: a client may end its side after the request, as socat does,
  // and still waits for the answer.
  const server = createServer({ allowHalfOpen: true }, (conn) => {
    let text = "";
    idle.add(conn);
    conn.setEncoding("utf8");
    conn.on("error", () => {});
    conn.on("close", () => idle.delete(conn));
    // A client that ends its side before a whole request, such as a check
    // whether the runner lives, gets no answer. Without this end, the
    // half-open connection would stay for good.
    conn.on("end", () => {
      if (idle.has(conn)) conn.end();
    });
    conn.on("data", (chunk) => {
      text += chunk;
      const end = text.indexOf("\n");
      if (end < 0) return;
      idle.delete(conn);
      conn.removeAllListeners("data");
      answerLine(text.slice(0, end))
        .catch((err) => refuse("failed", errorMessage(err)))
        .then((a) => {
          if (a.ok && a.stream === true) follow(conn, a);
          else conn.end(`${JSON.stringify(a)}\n`);
        });
    });
  });
  let finished: (closed: Closed) => void = () => {};
  const done = new Promise<Closed>((resolve) => {
    finished = resolve;
  });
  let leave = () => {};
  const left = new Promise<void>((resolve) => {
    leave = resolve;
  });

  await save();
  // The record holds the profile now, so a later resume without one keeps it.
  if (!goingOn) await rm(join(dir, RESUME), { force: true });
  log(
    `runner ${process.pid} ${attaching ? "attaches to" : goingOn ? "restarts" : old ? "resumes" : "starts"} the agent`,
  );
  if (link.fallback) {
    note(`${link.fallback}, so the agent runs the code that ran before`);
    await saveAndLog();
  }

  /**
   * A turn's start and end raise seq, as each change of the requests does.
   * The runner's own start and a switch's restart of the harness raise
   * nothing: the agent did nothing then.
   */
  function setActivity(activity: Activity) {
    if (record.activity === activity) return;
    if (activity === "working" || record.activity === "working") {
      record.seq += 1;
    }
    record.activity = activity;
    if (activity === "idle") scheduleKeepWarm();
  }

  /** Cancels any pending keep-warm timer without changing the record. */
  function stopKeepWarmTimer(): void {
    if (keepWarmTimer) {
      clearTimeout(keepWarmTimer);
      keepWarmTimer = null;
    }
  }

  /** Clears keep-warm from the record and cancels its timer. */
  function clearKeepWarm(): void {
    stopKeepWarmTimer();
    keepWarmEpoch += 1;
    record.keepWarm = undefined;
  }

  /**
   * Arms (or disarms) the keep-warm timer from `record.keepWarm` and
   * `record.cache`. Runs on start/attach, after each turn or cache update,
   * and after each successful keep-warm refresh.
   */
  function scheduleKeepWarm(): void {
    stopKeepWarmTimer();
    if (closing || reloading || detached || warming) return;
    const kw = record.keepWarm;
    if (!kw) return;
    const now = Date.now();
    if (now >= kw.until) {
      clearKeepWarm();
      log("keep-warm ended (deadline reached)");
      void saveAndLog();
      return;
    }
    const cache = record.cache;
    if (
      !cache ||
      cache.life === null ||
      !canKeepWarm(record.harness, record.model)
    ) {
      clearKeepWarm();
      void saveAndLog();
      return;
    }
    // While a turn runs, its own calls keep the cache warm; re-arm once idle.
    if (record.activity === "working" || record.activity === "starting") return;
    const expiry = cache.at + cache.life * 1000;
    if (expiry <= now) {
      clearKeepWarm();
      note("Keep cache warm stopped: the cache expired before the refresh ran");
      log("keep-warm stopped (cache already expired)");
      void saveAndLog();
      return;
    }
    const pingAt = nextKeepWarmPingAt(cache, kw, now, record.harness);
    if (pingAt === null) {
      // Cache already covers `kw.until`; clear `keepWarm` once the deadline passes.
      const delay = Math.max(1, kw.until - now);
      keepWarmTimer = setTimeout(() => {
        keepWarmTimer = null;
        scheduleKeepWarm();
      }, delay);
      keepWarmTimer.unref?.();
      return;
    }
    const delay = Math.max(1, pingAt - now);
    keepWarmTimer = setTimeout(() => {
      keepWarmTimer = null;
      void runKeepWarmPing();
    }, delay);
    keepWarmTimer.unref?.();
  }

  /** Refreshes the cache without adding a turn to the conversation. */
  async function runKeepWarmPing(): Promise<void> {
    if (closing || reloading || detached || warming) return;
    const kw = record.keepWarm;
    const priorCache = record.cache;
    const harness = adapter;
    if (!kw || !priorCache || priorCache.life === null || !harness) {
      scheduleKeepWarm();
      return;
    }
    const now = Date.now();
    if (now >= kw.until) {
      scheduleKeepWarm();
      return;
    }
    if (record.activity === "working" || record.activity === "starting") return;
    if (priorCache.at + priorCache.life * 1000 <= now) {
      scheduleKeepWarm();
      return;
    }
    warming = true;
    const startedAt = Date.now();
    const ownGen = generation;
    const ownKeepWarmEpoch = keepWarmEpoch;
    const prevTurns = record.turns;
    // A real turn can start and even finish while the refresh is in flight.
    const stale = () =>
      closing ||
      reloading ||
      detached ||
      ownGen !== generation ||
      ownKeepWarmEpoch !== keepWarmEpoch ||
      record.activity === "working" ||
      record.turns !== prevTurns ||
      record.cache?.at !== priorCache.at;
    try {
      let usage: { prompt: number; read: number } | null | undefined;
      if (harness.warmCache) {
        const prompt =
          record.harness === "codex"
            ? CODEX_KEEP_WARM_PROMPT
            : KEEP_WARM_PROMPT;
        usage = await inTime(harness.warmCache(prompt), SIDE_MS);
      } else {
        await inTime(harness.side(KEEP_WARM_PROMPT, []), SIDE_MS);
      }
      if (stale() || !record.keepWarm) return;
      if (usage === null)
        throw new Error("the refresh returned no token usage");
      if (usage) {
        // Stats skip compacted prompts. Here a smaller prefix cannot verify a hit.
        if (usage.prompt < 0.8 * priorCache.prompt) {
          throw new Error(
            `sample prompt shrank (${Math.round(usage.prompt / 1000)}k vs ${Math.round(priorCache.prompt / 1000)}k tokens)`,
          );
        }
        const missed = miss(
          { ...priorCache, time: priorCache.at },
          { ...usage, time: startedAt, life: priorCache.life },
        );
        if (usage.read === 0 || missed !== null) {
          const pct = Math.round(
            (100 * usage.read) / Math.max(1, usage.prompt),
          );
          throw new Error(`cache missed on refresh (${pct}% cached)`);
        }
      }
      record.cache = {
        ...priorCache,
        at: startedAt,
        // A sample can also read the last reply and its own prompt.
        read: usage ? Math.min(priorCache.prompt, usage.read) : priorCache.read,
      };
      record.keepWarm = {
        ...record.keepWarm,
        pings: record.keepWarm.pings + 1,
        lastAt: Date.now(),
      };
      log(
        `keep-warm ping #${record.keepWarm.pings} succeeded (until ${new Date(record.keepWarm.until).toISOString()})`,
      );
      await saveAndLog();
    } catch (err) {
      if (stale() || !record.keepWarm) return;
      const msg = errorMessage(err);
      clearKeepWarm();
      note(`Keep cache warm stopped: ${msg}`);
      log(`keep-warm ping failed: ${msg}`);
      await saveAndLog();
    } finally {
      warming = false;
      scheduleKeepWarm();
    }
  }

  /**
   * Keeps the connection of a stream, and sends it the answer and the reply
   * as it is. A reply whose message ended goes to no new stream: the
   * transcript holds it, also where its line lies beyond the newest entries
   * that a page loads. Such a stream counts as having it. A stream ends when
   * the logic leaves, when its client ends its side, and when its client
   * reads too slowly.
   */
  function follow(conn: Socket, answer: Answer): void {
    // Its client connects again, and the next logic answers.
    if (closing || reloading) {
      conn.destroy();
      return;
    }
    conn.write(`${JSON.stringify(answer)}\n`);
    // A client that ended its side while the request waited for its turn,
    // as `ama agent call` does, gets only the answer.
    if (conn.readableEnded || conn.destroyed) {
      conn.end();
      return;
    }
    conn.on("end", () => conn.end());
    conn.on("close", () => streams.delete(conn));
    sendReply(conn, replyPart(reply?.done ? null : reply, null) ?? null);
  }

  /** Sends a stream a part of the reply, and notes that it has all of it. */
  function sendReply(conn: Socket, part: ReplyPart | null): void {
    if (conn.writableLength > MAX_UNREAD) {
      conn.destroy();
      return;
    }
    const line: ReplyLine = { reply: part };
    conn.write(`${JSON.stringify(line)}\n`);
    streams.set(conn, reply && { id: reply.id, length: reply.text.length });
  }

  /** Sends each stream what it lacks of the reply, at most every REPLY_MS. */
  function replyChanged(): void {
    if (streams.size === 0 || replyTimer !== null) return;
    replyTimer = setTimeout(() => {
      replyTimer = null;
      for (const [conn, had] of streams) {
        const part = replyPart(reply, had);
        if (part !== undefined) sendReply(conn, part);
      }
    }, REPLY_MS);
  }

  /** Ends each stream, also one whose client does not answer. */
  function endStreams(): void {
    for (const conn of streams.keys()) conn.destroy();
    streams.clear();
  }

  function onEvent(event: AdapterEvent) {
    if (detached) return;
    if (event.type === "exit") harnessExited = true;
    if (closing) return;
    switch (event.type) {
      case "text":
        if (record.activity !== "working") return;
        if (reply?.id !== event.id) {
          reply = { id: event.id, text: "", done: false };
        }
        reply.text += event.text.slice(0, MAX_REPLY - reply.text.length);
        replyChanged();
        return;
      case "activity":
        setActivity(event.activity);
        break;
      case "turn-end":
        record.turns += 1;
        record.seq += 1;
        record.activity = "idle";
        calls.length = 0;
        if (closeAtTurnEnd) {
          void close("request", "closed itself at the end of its turn");
          return;
        }
        scheduleKeepWarm();
        break;
      case "conversation": {
        const named = event.conversation;
        const chain = naming
          ? naming.chain
          : named.value === record.conversation?.value
            ? chainOf(record.conversation)
            : {};
        if (naming?.setup) {
          // The new harness runs nothing of the old one's, its model has a
          // window of its own, and it reports its own MCP servers.
          Object.assign(record, naming.setup, {
            context: null,
            cache: undefined,
            cost: undefined,
            background: [],
            mcpIssues: undefined,
          });
          clearKeepWarm();
        }
        if (naming?.request) remember(naming.request, ok());
        record.conversation = { ...named, ...chain };
        break;
      }
      case "request":
        // An attach can bring a request of the record again, which keeps
        // its ID, so that an answer to it still finds it.
        if (
          record.requests.some((r) => r.harnessId === event.request.harnessId)
        ) {
          return;
        }
        record.requests.push({ id: crypto.randomUUID(), ...event.request });
        record.seq += 1;
        break;
      case "request-gone": {
        const left = record.requests.filter(
          (r) => r.harnessId !== event.harnessId,
        );
        if (left.length === record.requests.length) return;
        record.requests = left;
        record.seq += 1;
        break;
      }
      case "call-start":
        calls.push(event.call);
        // The reply's message ended before the call (follow).
        if (reply) reply.done = true;
        return;
      case "call-end": {
        const i = calls.findIndex((c) => c.harnessId === event.harnessId);
        if (i >= 0) calls.splice(i, 1);
        return;
      }
      case "context":
        record.context = { tokens: event.tokens, window: event.window };
        break;
      case "cache":
        record.cache = { at: Date.now(), ...event.call };
        scheduleKeepWarm();
        break;
      case "cost": {
        const next = event.cost ?? undefined;
        if (JSON.stringify(record.cost) === JSON.stringify(next)) return;
        record.cost = next;
        break;
      }
      case "settings":
        if (pendingSettings?.model === null && event.settings.model) {
          // Compare the effective model with the old one before clearing the cache.
          Object.assign(pendingSettings, event.settings);
          return;
        }
        Object.assign(record, event.settings);
        break;
      case "commands":
        commands = event.commands;
        return;
      case "background":
        if (
          JSON.stringify(record.background ?? []) ===
          JSON.stringify(event.tasks)
        ) {
          return;
        }
        record.background = event.tasks;
        break;
      case "state": {
        if (event.working === true) setActivity("working");
        if (event.working === false && record.activity === "working") {
          // The turn ended while no logic was attached.
          onEvent({ type: "turn-end" });
        }
        const left = record.requests.filter((r) =>
          event.requests.includes(r.harnessId),
        );
        if (left.length === record.requests.length) break;
        record.requests = left;
        record.seq += 1;
        break;
      }
      case "mcp-issues":
        if (!setMcpIssues(event.issues)) return;
        break;
      case "note":
        note(event.text);
        break;
      case "exit": {
        const reason =
          event.code !== null
            ? `the harness exited with code ${event.code}`
            : `the harness ended by the signal ${event.signal}`;
        void closeOnExit(reason);
        return;
      }
    }
    // A reply belongs to the turn that runs, in its conversation.
    if (
      reply &&
      (record.activity !== "working" || event.type === "conversation")
    ) {
      reply = null;
      replyChanged();
    }
    void saveAndLog();
    pump();
  }

  /**
   * Keeps the MCP servers' issues in the record, none as no field. Returns
   * whether they changed.
   */
  function setMcpIssues(issues: McpIssue[]): boolean {
    if (JSON.stringify(record.mcpIssues ?? []) === JSON.stringify(issues)) {
      return false;
    }
    if (issues.length > 0) record.mcpIssues = issues;
    else delete record.mcpIssues;
    return true;
  }

  /**
   * Asks the harness for its MCP servers, and keeps their issues in the
   * record, unless another harness or logic took its place meanwhile. Once
   * it returns, the record on disk holds them. Returns null when the
   * harness cannot say.
   */
  async function mcpServers(harness: Adapter): Promise<LiveMcpServer[] | null> {
    if (!harness.mcpStatus) return null;
    const servers = await inTime(harness.mcpStatus(), MCP_MS);
    if (harness === adapter && !closing && !detached) {
      if (setMcpIssues(extractMcpIssues(servers))) void saveAndLog();
      // Also the write of a report that the harness made by itself.
      await saving.catch(() => {});
    }
    return servers;
  }

  /** Reads the MCP servers' issues again after a change, which a failed read does not fail. */
  async function mcpServersAfter(harness: Adapter): Promise<void> {
    await mcpServers(harness).catch((err) =>
      log(`cannot read the MCP servers: ${errorMessage(err)}`),
    );
  }

  /**
   * The prompts of the queue to send now as one (queue.ts), when the agent
   * is idle and nothing waits on Robert. A request that the next prompt ends
   * waits on nothing. A prompt from before this runner stays. With `hold`,
   * agents' messages wait out their hold (holdLeft); a --steer sends them
   * at once.
   */
  function nextPrompts(hold = true): QueuedPrompt[] {
    if (!adapter || closing || reloading || record.activity !== "idle") {
      return [];
    }
    if (record.requests.some((r) => !r.endsWithPrompt)) return [];
    if (hold && holdLeft() > 0) return [];
    return nextBatch(record.queue);
  }

  /**
   * How many ms the queue's agents' messages still wait before they start a
   * turn: config.yaml's message-hold after the first of them came, so that
   * a burst of messages starts one turn, not one each. A prompt of Robert's,
   * or of ama's, such as a fired wait, ends the hold, and the messages go
   * along with it.
   */
  function holdLeft(): number {
    let first = Infinity;
    for (const prompt of record.queue) {
      if (prompt.held) continue;
      if (!prompt.from) return 0;
      first = Math.min(first, prompt.from.at);
    }
    if (first === Infinity) return 0;
    return first + machineConfig().messageHold * 1000 - Date.now();
  }

  /** This machine's config.yaml, read each time, so a change counts at once. */
  function machineConfig(): Config {
    try {
      return readConfig(configFile(env));
    } catch (err) {
      log(`cannot read config.yaml: ${errorMessage(err)}`);
      return DEFAULT_CONFIG;
    }
  }

  /** The timer that pumps when the hold of agents' messages ends. */
  let holdTimer: ReturnType<typeof setTimeout> | null = null;
  function pumpAfterHold(): void {
    if (holdTimer || nextPrompts(false).length === 0) return;
    const left = holdLeft();
    if (left <= 0) return;
    holdTimer = setTimeout(() => {
      holdTimer = null;
      pump();
    }, left);
    holdTimer.unref?.();
  }

  /**
   * Sends the next prompts of the queue. Prompts that the harness does not
   * take stay in the queue as held, so that the page offers them again, and
   * the next ones go.
   */
  function pump(): void {
    void inOrder(async () => {
      for (let next = nextPrompts(); next.length; next = nextPrompts()) {
        const [first] = next;
        if (first?.merge) {
          await mergeHistory(first, first.merge).catch((err) =>
            note(`the merge ${first.merge?.id} failed: ${errorMessage(err)}`),
          );
          continue;
        }
        const failure = await send(next, "prompt");
        if (failure === null) continue;
        for (const prompt of next) prompt.held = true;
        const ids = next.map((p) => p.id).join(", ");
        note(
          next.length > 1
            ? `the prompts ${ids} were not sent: ${failure}`
            : `the prompt ${ids} was not sent: ${failure}`,
        );
        await saveAndLog();
      }
      pumpAfterHold();
    });
  }

  /**
   * Hands queued prompts to the harness as one, and then takes them out of
   * the queue. Returns why the harness did not take them, or null. A harness
   * that died closes the agent through its exit, which keeps them queued.
   */
  async function send(
    prompts: QueuedPrompt[],
    how: "prompt" | "steer",
    text = batchText(prompts, Date.now()),
  ): Promise<string | null> {
    const harness = adapter;
    if (!harness) return null;
    const ids = prompts.map((p) => p.id).join(", ");
    // Before the call, since the turn's end can come before the call returns.
    if (how === "prompt") setActivity("working");
    const start = how === "prompt" ? await branchStart(text) : null;
    const policyNotice =
      how === "prompt" && record.policyState?.pendingNotice && !isCommand(text)
        ? policyUpdateTag(record.policy)
        : null;
    const prefix = [start, policyNotice].filter(Boolean).join("\n\n");
    try {
      await harness[how]({
        text: prefix ? `${prefix}\n\n${text}` : text,
        images: prompts.flatMap((p) => p.images),
      });
    } catch (err) {
      log(`cannot send the prompt ${ids}: ${errorMessage(err)}`);
      if (closing) return null;
      // The harness lives and refused the prompt, so no turn runs for it.
      if (how === "prompt") setActivity("idle");
      return errorMessage(err);
    }
    if (prompts.length > 1) log(`sent the prompts ${ids} as one`);
    record.queue = record.queue.filter((p) => !prompts.includes(p));
    if (start && record.branch) record.branch.told = true;
    if (policyNotice) clearPendingPolicyNotice();
    // A merge as a prompt went in.
    for (const prompt of prompts) {
      const merged = readMergeMarker(prompt.text);
      if (merged) await noteMerge(merged.marker.source);
    }
    await saveAndLog();
    return null;
  }

  /** The timer of deliverSoon, and the waiting messages that a notice named. */
  let midTurnTimer: ReturnType<typeof setTimeout> | null = null;
  const noticed = new Set<string>();

  /**
   * Delivers agents' messages that wait while the turn runs, MID_TURN_MS
   * after the first of a burst came, as config.yaml's mid-turn says: into
   * the turn, or as a notice. Robert's prompts and a sender's --steer go as
   * before. An agent of Antigravity gets neither, since a steer there ends
   * its running answer.
   */
  function deliverSoon(): void {
    if (midTurnTimer || record.harness === "antigravity") return;
    midTurnTimer = setTimeout(() => {
      midTurnTimer = null;
      void inOrder(deliverMidTurn);
    }, MID_TURN_MS);
    midTurnTimer.unref?.();
  }

  async function deliverMidTurn(): Promise<void> {
    const harness = adapter;
    // A turn that ended sends them as one (pump), and one that waits on
    // Robert gets nothing in between.
    if (!harness || closing || reloading || record.activity !== "working")
      return;
    if (record.requests.length > 0) return;
    const waiting = midTurnMessages(record.queue);
    if (machineConfig().midTurn === "steer") {
      if (waiting.length > 0)
        await send(waiting, "steer", steerText(waiting, Date.now()));
      return;
    }
    for (const id of noticed) {
      if (!waiting.some((p) => p.id === id)) noticed.delete(id);
    }
    if (waiting.every((p) => noticed.has(p.id))) return;
    try {
      const senders = waiting.flatMap((p) => (p.from ? [p.from] : []));
      await harness.steer({ text: noticeText(senders, record.id), images: [] });
      for (const p of waiting) noticed.add(p.id);
      log(`noticed ${waiting.length} waiting messages`);
    } catch (err) {
      log(`cannot send a notice: ${errorMessage(err)}`);
    }
  }

  /**
   * The marker of the branch's start for its first prompt, or null for any
   * other prompt: the copy of the parent's conversation says nowhere that a
   * new agent reads it (marker.ts). It comes with a prompt and not at the
   * fork, so that a fork types nothing, and not in the system prompt, which
   * would change the start of the request and lose the provider's cache of
   * the shared history. A command for the harness, such as "/compact" or
   * Codex's "$skill", goes as it is, and the next prompt carries the marker.
   */
  async function branchStart(text: string): Promise<string | null> {
    const branch = record.branch;
    if (branch?.told !== false || isCommand(text)) return null;
    const parent = await readRecord(agentDir(paths, branch.parent)).catch(
      () => null,
    );
    return branchStartText({
      agent: record.id,
      name: record.name,
      parent: branch.parent,
      parentName: parent?.name ?? branch.parent,
      turns: branch.turns,
      folder: record.cwd,
    });
  }

  /**
   * Notes a merge that went into the conversation in the record, for the
   * overview's marks: its source, the time, and how many turns the source
   * had ended then. The record keeps the newest merge of each source. The
   * caller saves the record.
   */
  async function noteMerge({
    agent,
    name,
  }: {
    agent: string;
    name: string;
  }): Promise<void> {
    const source = await readRecord(agentDir(paths, agent)).catch(() => null);
    record.merges = [
      ...(record.merges ?? []).filter((merge) => merge.source !== agent),
      { source: agent, name, at: Date.now(), turns: source?.turns ?? null },
    ];
  }

  /**
   * Whether turns of `tokens` (received.ts's estimate) fit the context
   * window as history: up to 90 % of it, with the context now. Without a
   * known context, they count as fitting.
   */
  function fits(tokens: number): boolean {
    const context = record.context;
    return !context || context.tokens + tokens <= 0.9 * context.window;
  }

  /**
   * Runs a merge of turns as history (BRIEF.org, "Merges"): reads the
   * source's turns that the conversation does not hold yet, and has the
   * harness append them between the merge's markers. It starts no turn, so
   * it raises seq, and the pages learn of it. The merge leaves the queue
   * also when it fails, since the page cannot send it again as a prompt.
   */
  async function mergeHistory(
    queued: QueuedPrompt,
    merge: QueuedMerge,
  ): Promise<void> {
    try {
      const harness = adapter;
      const conversation = record.conversation;
      if (!harness?.merge || !conversation)
        throw new Error(`${record.harness} takes no merge of turns now`);
      const { source } = merge;
      const from = Math.max(
        merge.from,
        await mergedUpto(conversation, source.agent, null),
      );
      const read = await branchEntries(
        source.conversation,
        source.model,
        from,
        null,
      );
      const { items, counts } = mergedTurns(read.stints, merge.calls);
      if (items.length === 0) {
        note(`the merge ${merge.id} found no new turns of ${source.name}`);
        return;
      }
      // The turn that the merge waited for, or the source, may have grown.
      if (!fits(counts.tokens))
        throw new Error(
          `the turns of ${source.name} no longer fit the context window: merge them as text`,
        );
      const { conversation: _, ...named } = source;
      // The adapters bound each of their steps, and the queue must not move
      // on while one still writes the merge.
      await harness.merge({
        id: merge.id,
        items,
        marker: mergeMarkerText({
          id: merge.id,
          way: "turns",
          source: named,
          upto: read.upto,
        }),
        end: mergeEndText(merge.id, source.name),
      });
      record.seq += 1;
      await noteMerge(source);
      log(`merged ${items.length} items of ${source.agent} as ${merge.id}`);
    } finally {
      record.queue = record.queue.filter((p) => p !== queued);
      await saveAndLog();
    }
  }

  /**
   * Puts a note into the record and the log. The record keeps the newest
   * notes only, since every write and every watch line carries them all. The
   * caller saves the record.
   */
  function note(text: string): void {
    log(`note: ${text}`);
    record.notes = [...record.notes, { at: Date.now(), text }].slice(
      -MAX_NOTES,
    );
  }

  /**
   * Why the agent needs a Restart to take this code: what cannot go live
   * into the harness that runs. The record keeps it.
   */
  const holderTooOld =
    link.holder.proto < HOLDER_PROTO
      ? `its holder is older than this code (protocol ${link.holder.proto}, not ${HOLDER_PROTO}): after a NixOS switch brings the new package, Restart the agent`
      : null;
  /** How the harness would start otherwise, until a harness starts anew. */
  let startsAnew: string | null = null;
  /** The last `needsRestart` reason already logged, so repeated applies stay quiet. */
  let loggedRestart: string | null = attaching
    ? (old?.needsRestart ?? null)
    : null;
  const needsRestart = () =>
    [holderTooOld, startsAnew].filter(Boolean).join("; ") || null;

  /**
   * Starts the harness through its adapter, on a new or another
   * conversation, or attaches to the harness that the holder holds. An
   * attach takes the harness's environment as it runs: a new one would run
   * direnv, which can take longer than the holder waits. A harness switch
   * starts the next harness from a history, or new for an agent that holds
   * nothing yet, with its setup, and its conversation brings that setup
   * into the record (naming). Each start of a switch, also the one back to
   * the old harness, runs `switching`: the request waits for it, so it has a
   * time limit, and it fails when its harness ends before it is ready.
   */
  async function startHarness(
    from: AdapterOptions["from"],
    {
      attach = false,
      switching = false,
      next = null,
    }: {
      attach?: boolean;
      switching?: boolean;
      next?: NonNullable<typeof naming> | null;
    } = {},
  ): Promise<void> {
    const own = ++generation;
    if (!attach) commands = [];
    const as: Setup = next?.setup ?? record;
    const setup =
      attach && held
        ? { command: held.spec.argv[0] as string, env: held.spec.env }
        : await harnessSetup({
            cwd: record.cwd,
            unitEnv: env,
            harness: as.harness,
            profile: as.profile,
            agentEnv: {
              AMA_AGENT: record.id,
              AMA_SESSION: record.session,
              AMA_WORKSPACE: record.workspace.id,
              // A run's commands find their outbox here alone: a login
              // profile can set AMA_SESSION to another session (P26). Its
              // folder names the notes/ that `tell --file` takes from,
              // also after a cd.
              ...(record.routine && {
                AMA_ROUTINE_OUTBOX: outboxDir(
                  routineStateDir(record.session, record.routine.name, env),
                  record.routine.run,
                ),
                AMA_ROUTINE_FOLDER: record.cwd,
              }),
            },
            log,
          });
    let taken = attach ? held : null;
    /**
     * Until the attach is done, which a failure leaves to the next logic,
     * and until a switch's start is done: an exit then fails the start.
     */
    let attached = !attach && !switching;
    /** The process of this start, which a switch's limit kills. */
    let spawned: HarnessProcess | null = null;
    const spawn = (spec: HarnessSpec) => {
      // An adapter that the limit gave up on starts no process.
      if (own !== generation) throw new Error("the start was given up");
      if (!taken) {
        startsAnew = null;
        record.needsRestart = needsRestart();
        spawned = harnessProcess = link.spawn(spec);
        return spawned;
      }
      startsAnew = startsOtherwise(taken.spec, spec);
      const process = taken.process;
      taken = null;
      // An adapter's failed attach must not end the harness that the next
      // logic goes on with. Its end or kill then only tells the adapter
      // that the harness ended, so that its error path goes on.
      let gaveUp = () => {};
      const exited = new Promise<Exit>((resolve) => {
        gaveUp = () => resolve({ code: null, signal: "SIGKILL" });
      });
      harnessProcess = {
        ...process,
        exited: Promise.race([process.exited, exited]),
        end: () => (attached ? process.end() : gaveUp()),
        kill: (signal: string) => (attached ? process.kill(signal) : gaveUp()),
      };
      return harnessProcess;
    };
    // The list of the project's notes and active policy are as of a start: an
    // attach keeps the harness that started with its own.
    const run = record.routine !== undefined;
    const instructions = attach
      ? instructionsOf(run)
      : await startInstructions(record.cwd, run, env, record.policy);
    if (!attach) clearPendingPolicyNotice();
    const startAdapter = ADAPTERS[as.harness];
    if (!startAdapter) {
      throw new Error(`no adapter for the harness ${as.harness}`);
    }
    log(
      `${attach ? "attaching to" : "starting"} ${setup.command} ${as.profile.args.join(" ")}`,
    );
    // Only while the adapter starts: it names its conversation by then. At
    // an attach, it names the same one, unless the harness went on in
    // another while no logic ran, which has no chain.
    const named =
      next ??
      (!attach && from && "conversation" in from
        ? { chain: chainOf(from.conversation) }
        : null);
    naming = named;
    harnessExited = false;
    const starting = startAdapter({
      spawn,
      attach: attach
        ? {
            requests: record.requests,
            working: record.activity === "working",
          }
        : null,
      command: setup.command,
      args: as.profile.args,
      cwd: record.cwd,
      env: setup.env,
      dir,
      instructions,
      from,
      model: as.model,
      effort: as.effort,
      fast: as.fast,
      permissionMode: as.permissionMode,
      compactWindow: record.compactWindow ?? null,
      guard: record.guard,
      onEvent: (event) => {
        // The exit of a failed attach is the adapter's own, made up above.
        // A harness that ended meanwhile reaches the next logic's hello.
        if (own !== generation || (!attached && event.type === "exit")) {
          return;
        }
        onEvent(event);
      },
      log,
    });
    let started: Adapter;
    try {
      started = switching
        ? await inTime(starting, SWITCH_START_MS)
        : await starting;
    } catch (err) {
      // Nothing of a switch's failed start goes on: no event, and no
      // process. Its exit comes before the next start's spawn, since the
      // holder gives an exit to its newest process. The adapter's late
      // answer goes nowhere: a stop would reach the next process.
      if (switching && own === generation) {
        generation += 1;
        const process = spawned as HarnessProcess | null;
        process?.kill("SIGKILL");
        await process?.exited;
        starting.catch(() => {});
      }
      throw err;
    } finally {
      if (naming === named) naming = null;
    }
    attached = true;
    // A close or a switch during the start found no adapter to stop.
    if (closing || own !== generation) await started.stop();
    else adapter = started;
    record.needsRestart = needsRestart();
    if (record.needsRestart && record.needsRestart !== loggedRestart) {
      log(`needs a Restart: ${record.needsRestart}`);
    }
    loggedRestart = record.needsRestart;
    await saveAndLog();
    // An adapter names its conversation, and so goes idle, before it
    // returns, so a prompt that came meanwhile goes now.
    pump();
    scheduleKeepWarm();
  }

  /**
   * Ends a harness that the runner goes on without: its adapter's stop, or
   * else a kill of its process, so that no two harnesses run.
   */
  async function endHarness(harness: Adapter): Promise<void> {
    try {
      await inTime(harness.stop());
    } catch (err) {
      log(`cannot stop the harness, so it gets killed: ${errorMessage(err)}`);
      harnessProcess?.kill("SIGKILL");
      await harnessProcess?.exited;
    }
  }

  /** Closes the agent once: ends the harness, writes closed, and stops listening. */
  function close(by: Closed["by"], reason: string): Promise<Closed> {
    return closeResolved(() => Promise.resolve({ by, reason }), by !== "exit");
  }

  /**
   * Claims `closing` synchronously so no later exit or signal can overwrite
   * the close reason while an async check (such as `terminatedBy` or
   * `shuttingDown`) is in flight.
   */
  function closeResolved(
    resolveReason: () => Promise<{ by: Closed["by"]; reason: string }>,
    stopHarness: boolean,
  ): Promise<Closed> {
    closing ??= (async () => {
      // Before the stop, which ends the turn.
      const turn = record.activity === "working";
      const call =
        turn && record.requests.length === 0 ? (calls.at(-1) ?? null) : null;
      const { by, reason } = await resolveReason();
      // After a stop that failed, the runner's exit ends the harness with
      // the unit.
      if (adapter && stopHarness && !harnessExited) {
        await inTime(adapter.stop()).catch((err) =>
          log(`cannot stop the harness: ${errorMessage(err)}`),
        );
      }
      // A close changes the agent's work only when it cuts a turn or drops
      // requests.
      if (turn || record.requests.length > 0) record.seq += 1;
      record.activity = "closed";
      record.requests = [];
      clearKeepWarm();
      const closed = { at: Date.now(), by, reason, turn, call };
      record.closed = closed;
      await saveAndLog();
      log(`closed by ${by}: ${reason}`);
      // Done once the requests in flight, this close's too, have their
      // answers. A connection that sent no request yet gets none, and a
      // stream ends.
      endStreams();
      server.close(() => {
        link.done();
        finished(closed);
      });
      for (const conn of idle) conn.destroy();
      // A holder removes its socket's file itself, when it ends.
      if (link.socket === null) await rm(socket, { force: true });
      return closed;
    })();
    return closing;
  }

  /**
   * Closes after the harness exited on its own — unless the host is shutting
   * down (or SIGTERM arrives while checking), in which case the harness caught
   * the shutdown signal first and this is a shutdown.
   */
  function closeOnExit(reason: string): Promise<Closed> {
    harnessExited = true;
    return closeResolved(async () => {
      const shutdown = await shuttingDown(env);
      if (terminated) return terminatedBy(env);
      if (shutdown !== null) {
        return { by: "shutdown", reason: `${reason} while ${shutdown}` };
      }
      return { by: "exit", reason };
    }, false);
  }

  /**
   * Ends this logic and leaves the agent to the next one, which the holder
   * starts: no new request, the answers to the requests in flight, then the
   * holder keeps the harness's lines, and the record is saved. The socket
   * file stays, since the holder listens on it.
   */
  function reload(): void {
    reloading ??= (async () => {
      // lessismore: a reload can repeat an in-flight refresh. Waiting for the
      // sample can exceed the reload deadline. Revisit when retries affect cost.
      stopKeepWarmTimer();
      const answered = new Promise<void>((resolve) =>
        server.close(() => resolve()),
      );
      // Its client connects again, and the next logic answers.
      endStreams();
      // A connection that it took may still bring its request, which the
      // next logic would not see.
      for (let i = 0; i < 20 && idle.size > 0; i++) await Bun.sleep(50);
      for (const conn of idle) conn.destroy();
      await answered;
      await order;
      await link.detach();
      detached = true;
      await saving.catch(() => {});
      log(`runner ${process.pid} leaves the agent to the next logic`);
      leave();
    })();
  }

  type Request = Record<string, unknown>;
  type Answer = { ok: true } & Record<string, unknown>;
  type Refusal = { ok: false; error: string; message: string };
  type Handler = {
    /** The fields that the request takes besides type, id, and at. */
    fields: string[];
    run: (r: Request) => Promise<Answer | Refusal>;
  };
  const ok = (fields: Record<string, unknown> = {}): Answer => ({
    ok: true,
    ...fields,
  });
  function refuse(error: string, text: string): Refusal {
    return { ok: false, error, message: text };
  }

  /**
   * Keeps a request's answer for a repeat, with the next write of the
   * record. A later answer to the same request takes the place of the first.
   */
  function remember(r: Request, answer: Answer | Refusal): void {
    const since = Date.now() - MAX_AGE_MS;
    record.handled = record.handled.filter(
      (h) => h.at >= since && h.id !== r.id,
    );
    record.handled.push({ id: r.id as string, at: r.at as number, answer });
  }

  /**
   * Writes the request's change and its answer in one write. A runner that
   * dies before it ran nothing, and a repeat after it gets the answer.
   */
  async function accept<A extends Answer | Refusal>(
    r: Request,
    answer: A = ok() as A,
  ): Promise<A> {
    remember(r, answer);
    await save();
    return answer;
  }

  /**
   * Why a switch, a rewind, or a clear cannot run now, or null. Each needs the
   * conversation that it was made for, an idle agent, and an empty queue.
   */
  function refuseChange(r: Request): Refusal | null {
    if (typeof r.conversation !== "string") {
      return refuse("bad_request", `${r.type} needs its conversation`);
    }
    const now = record.conversation?.value;
    if (r.conversation !== now) {
      return refuse("conversation_changed", `the conversation is ${now} now`);
    }
    if (!adapter || record.activity !== "idle") {
      return refuse("busy", `the agent is ${record.activity}`);
    }
    if (record.queue.length > 0) {
      return refuse("queued", "the queue holds a prompt");
    }
    return null;
  }

  /**
   * Runs an MCP change of the harness, such as a reconnect, and then reads
   * the servers' issues again, so that the answer comes once the record
   * holds them. `change` returns nothing when the adapter
   * lacks the call, and `what` then says what the harness cannot do.
   */
  async function mcpChange(
    what: string,
    change: (harness: Adapter) => Promise<void> | undefined,
  ): Promise<Answer | Refusal> {
    const harness = adapter;
    if (!harness) return refuse("busy", "the harness is starting");
    const changing = change(harness);
    if (!changing) {
      return refuse(
        "unsupported",
        `${record.harness} cannot ${what} through its runner`,
      );
    }
    try {
      await inTime(changing, MCP_MS);
    } finally {
      // Also after a failure, which can leave the server otherwise too.
      await mcpServersAfter(harness);
    }
    return ok();
  }

  /** The server's name of an MCP request, or null when it has none. */
  const serverName = (r: Request) =>
    typeof r.name === "string" && r.name.trim() !== "" ? r.name : null;

  /** Forgets the MCP sign-ins older than LOGIN_KEEP_MS. */
  function pruneLogins(): void {
    for (const [id, login] of logins) {
      if (Date.now() - login.at > LOGIN_KEEP_MS) logins.delete(id);
    }
  }

  /**
   * Puts a prompt into the queue, and sends it at once when it is next: the
   * request prompt, and a merge as a prompt. Its answer is the harness's
   * refusal of a prompt that goes now, or says that it waits in the queue.
   */
  async function enqueue(
    r: Request,
    content: Pick<QueuedPrompt, "text" | "images" | "from">,
    mode: "queue" | "steer",
    fields: Record<string, unknown> = {},
  ): Promise<Answer | Refusal> {
    const prompt: QueuedPrompt = {
      id: r.id as string,
      ...content,
      held: false,
    };
    record.queue.push(prompt);
    const answer = await accept(r, ok(fields));
    // From this write on, the record's queue holds the prompt.
    const rev = record.rev;
    // A prompt that goes to the harness now gets the harness's refusal
    // as its answer. A later one becomes held, with a note. A steer to an
    // idle agent ends the hold of agents' messages.
    const next = nextPrompts(mode !== "steer");
    const how =
      mode === "steer" && record.activity === "working"
        ? "steer"
        : next.includes(prompt)
          ? "prompt"
          : null;
    const failure = how && (await send(how === "steer" ? [prompt] : next, how));
    if (failure) {
      record.queue = record.queue.filter((p) => p !== prompt);
      return accept(
        r,
        refuse("not_sent", `the harness did not take it: ${failure}`),
      );
    }
    pump();
    if (!how && prompt.from) deliverSoon();
    // A prompt that waits in the queue says so, so that the page shows
    // it as sent only once a newer record's queue no longer holds it.
    return how
      ? answer
      : accept(r, ok({ ...fields, queued: { id: prompt.id, rev } }));
  }

  // One handler per request. BRIEF.org, "The runner's requests".
  const REQUESTS: Record<string, Handler> = {
    get: { fields: [], run: async () => ok({ record: shareable(record) }) },
    // The commands that the harness announced in its session, kept in memory.
    commands: { fields: [], run: async () => ok({ commands }) },
    // The conversations in the harness's data folder, when its adapter lists them.
    sessions: {
      fields: [],
      run: async () => {
        if (!adapter) return refuse("busy", "the harness is starting");
        if (!adapter.sessions) {
          return refuse(
            "unsupported",
            `${record.harness} does not list sessions through its runner`,
          );
        }
        const sessions = await inTime(adapter.sessions());
        return ok({ sessions });
      },
    },
    // The connection stays, with a ReplyLine for each change (follow).
    stream: { fields: [], run: async () => ok({ stream: true }) },
    // The MCP requests (BRIEF.org, "MCP servers") change nothing of
    // the record but its MCP issues, which the harness tells anew each time.
    // So they need no ID, and run beside the other requests (answerLine).
    "mcp-status": {
      fields: [],
      run: async () => {
        if (!adapter) return refuse("busy", "the harness is starting");
        const servers = await mcpServers(adapter);
        return ok({ supported: servers !== null, servers: servers ?? [] });
      },
    },
    "mcp-reconnect": {
      fields: ["name"],
      run: async (r) => {
        const name = serverName(r);
        if (!name) return refuse("bad_request", "mcp-reconnect needs a name");
        return mcpChange("reconnect an MCP server", (harness) =>
          harness.mcpReconnect?.(name),
        );
      },
    },
    "mcp-toggle": {
      fields: ["name", "enabled"],
      run: async (r) => {
        const name = serverName(r);
        if (!name || typeof r.enabled !== "boolean") {
          return refuse(
            "bad_request",
            "mcp-toggle needs a name, and enabled as true or false",
          );
        }
        const enabled = r.enabled;
        return mcpChange("turn an MCP server on or off", (harness) =>
          harness.mcpToggle?.(name, enabled),
        );
      },
    },
    "mcp-reload": {
      fields: [],
      run: () =>
        mcpChange("reload its MCP servers", (harness) => harness.mcpReload?.()),
    },
    "mcp-login": {
      fields: ["name"],
      run: async (r) => {
        const name = serverName(r);
        if (!name) return refuse("bad_request", "mcp-login needs a name");
        const harness = adapter;
        if (!harness) return refuse("busy", "the harness is starting");
        if (!harness.mcpOAuthLogin) {
          return refuse(
            "unsupported",
            `${record.harness} cannot sign in to an MCP server through its runner`,
          );
        }
        const { authUrl, loginId, done } = await inTime(
          harness.mcpOAuthLogin(name),
          MCP_MS,
        );
        pruneLogins();
        const login: Login = {
          state: "awaiting-auth",
          authUrl,
          at: Date.now(),
        };
        logins.set(loginId, login);
        void done
          .then(
            (end) => {
              login.state = end.ok ? "completed" : "failed";
              if (!end.ok) login.error = end.error ?? "the sign-in failed";
            },
            (err) => {
              login.state = "failed";
              login.error = errorMessage(err);
            },
          )
          .then(() => mcpServersAfter(harness));
        return ok({ loginId, authUrl });
      },
    },
    "mcp-login-status": {
      fields: ["loginId"],
      run: async (r) => {
        pruneLogins();
        const login =
          typeof r.loginId === "string" ? logins.get(r.loginId) : undefined;
        if (!login) return refuse("not_found", "no such sign-in");
        const { state, authUrl, error } = login;
        return ok({ state, authUrl, ...(error && { error }) });
      },
    },
    // Changes nothing, so it runs also during a turn, and again on a repeat.
    side: {
      fields: ["question", "history"],
      run: async (r) => {
        const error = sideError(r.question, r.history);
        if (error) return refuse("bad_request", error);
        if (!adapter) return refuse("busy", "the harness is starting");
        const answer = await inTime(
          adapter.side(r.question as string, r.history as SideExchange[]),
          SIDE_MS,
        );
        return ok({ answer });
      },
    },
    "keep-warm": {
      fields: ["until"],
      run: async (r) => {
        if (r.until === null) {
          clearKeepWarm();
          log("keep-warm stopped on request");
          return accept(r);
        }
        const reason = keepWarmUnsupportedReason(record.harness, record.model);
        if (reason) return refuse("unsupported", reason);
        if (
          typeof r.until !== "number" ||
          !Number.isFinite(r.until) ||
          !Number.isInteger(r.until)
        ) {
          return refuse(
            "bad_request",
            "keep-warm needs until as epoch ms or null",
          );
        }
        const now = Date.now();
        if (r.until <= now) {
          return refuse("bad_request", "keep-warm deadline has passed");
        }
        const until = clampKeepWarmUntil(r.until, now, record.harness);
        if (until === null) {
          return refuse("bad_request", keepWarmLimitError(record.harness));
        }
        const cache = record.cache;
        if (!cache || cache.life === null) {
          return refuse("no_cache", "This agent has no warm prompt cache yet");
        }
        if (
          record.activity !== "working" &&
          cache.at + cache.life * 1000 <= now
        ) {
          return refuse("cold_cache", "The prompt cache is already cold");
        }
        record.keepWarm = {
          until,
          pings: record.keepWarm?.pings ?? 0,
          ...(record.keepWarm?.lastAt !== undefined && {
            lastAt: record.keepWarm.lastAt,
          }),
        };
        log(`keep-warm set until ${new Date(until).toISOString()}`);
        scheduleKeepWarm();
        return accept(r, ok({ keepWarm: record.keepWarm }));
      },
    },
    prompt: {
      fields: ["text", "mode", "images", "from"],
      run: async (r) => {
        const mode = r.mode ?? "queue";
        const images = r.images ?? [];
        if (
          typeof r.text !== "string" ||
          (mode !== "queue" && mode !== "steer") ||
          !isTextList(images) ||
          (r.from !== undefined &&
            (typeof r.from !== "string" || !readSender(r.from)))
        ) {
          return refuse(
            "bad_request",
            "a prompt takes a text, the mode queue or steer, image files, and the ID of the agent that sends it",
          );
        }
        const bad = await badImage(images);
        if (bad) return refuse("bad_request", bad);
        const sender = typeof r.from === "string" && readSender(r.from);
        if (sender && record.policy?.allowFrom != null) {
          const decision = checkInboundPrompt({
            receiverId: record.id,
            policy: record.policy,
            sender,
            ctx: await policyCtx(record.policy.allowFrom),
          });
          if (!decision.allowed) {
            return refuse("policy_denied", decision.reason);
          }
        }
        const from = sender ? { ...sender, at: Date.now() } : null;
        return enqueue(
          r,
          { text: r.text, images, ...(from && { from }) },
          mode,
        );
      },
    },
    "policy-reserve": {
      fields: ["target", "machine", "steer"],
      run: async (r) => {
        if (
          typeof r.target !== "string" ||
          !r.target ||
          (r.machine !== undefined && typeof r.machine !== "string") ||
          typeof r.steer !== "boolean"
        ) {
          return refuse(
            "bad_request",
            "policy-reserve needs target, optional machine, and steer",
          );
        }
        const now = Date.now();
        const steer = r.steer;
        const target =
          typeof r.machine === "string" && r.machine
            ? { agent: r.target, machine: r.machine }
            : { agent: r.target };
        const decision = checkOutboundPrompt({
          senderId: record.id,
          policy: record.policy,
          state: record.policyState,
          target,
          steer,
          now,
          ctx: await policyCtx(record.policy?.allowPrompt),
          inFlight: activeReservation(steer, now) !== null,
        });
        if (!decision.allowed) {
          return refuse("policy_denied", decision.reason);
        }
        const needsLock = steer
          ? typeof record.policy?.allowSteer === "number"
          : typeof record.policy?.promptCooldown === "number";
        if (!needsLock) return ok({ token: null });
        const token = crypto.randomUUID();
        if (steer) pendingSteerRes = { token, at: now };
        else pendingPromptRes = { token, at: now };
        return ok({ token });
      },
    },
    "policy-commit": {
      fields: ["token", "steer", "ok"],
      run: async (r) => {
        if (
          typeof r.token !== "string" ||
          typeof r.steer !== "boolean" ||
          typeof r.ok !== "boolean"
        ) {
          return refuse(
            "bad_request",
            "policy-commit needs token, steer, and ok",
          );
        }
        const steer = r.steer;
        if (steer) {
          if (pendingSteerRes?.token === r.token) pendingSteerRes = null;
        } else {
          if (pendingPromptRes?.token === r.token) pendingPromptRes = null;
        }
        if (r.ok) {
          const now = Date.now();
          record.policyState = {
            ...record.policyState,
            ...(steer ? { lastSteerAt: now } : { lastPromptAt: now }),
          };
          await saveAndLog();
        }
        return ok({});
      },
    },
    policy: {
      fields: ["policy", "patch", "clear", "caller", "callerPolicy"],
      run: async (r) => {
        if (r.caller !== undefined) {
          if (typeof r.caller !== "string" || !readSender(r.caller)) {
            return refuse("bad_request", "policy caller must be an agent ID");
          }
          const caller = readSender(r.caller);
          if (!caller) {
            return refuse("bad_request", "policy caller must be an agent ID");
          }
          if (caller.agent === record.id) {
            return refuse(
              "policy_denied",
              `refused by policy: ${record.id} cannot modify its own policy.`,
            );
          }
          if (!record.parent || caller.agent !== record.parent) {
            return refuse(
              "policy_denied",
              `refused by policy: only a human or ${record.id}'s parent may modify its policy.`,
            );
          }
        }
        let nextPolicy: AgentPolicy | null;
        if (r.clear === true) {
          nextPolicy = null;
        } else if (r.patch === true) {
          const parsed = parsePolicyPatch(r.policy);
          if ("error" in parsed) return refuse("bad_request", parsed.error);
          nextPolicy = mergePolicy(record.policy, parsed.patch);
        } else {
          const parsed = parsePolicy(r.policy);
          if ("error" in parsed) return refuse("bad_request", parsed.error);
          nextPolicy = parsed.policy;
        }
        if (
          r.caller !== undefined &&
          r.callerPolicy !== undefined &&
          r.callerPolicy !== null
        ) {
          const parentParsed = parsePolicy(r.callerPolicy);
          if ("error" in parentParsed) {
            return refuse("bad_request", parentParsed.error);
          }
          const looser = policyLooserErrors(
            parentParsed.policy,
            nextPolicy,
            hostname(),
          );
          if (looser.length > 0) {
            return refuse(
              "policy_denied",
              `refused by policy: cannot grant ${record.id} a looser policy than parent (${looser.join("; ")}).`,
            );
          }
        }
        const prev = JSON.stringify(record.policy ?? null);
        const next = JSON.stringify(nextPolicy);
        const changed = prev !== next;
        record.policy = nextPolicy ?? undefined;
        if (changed) {
          record.policyState = {
            ...record.policyState,
            pendingNotice: true,
          };
          log(
            nextPolicy
              ? `policy updated: ${JSON.stringify(nextPolicy)}`
              : "policy cleared",
          );
        }
        const cancelledWaits = await pruneViolatingWaits(
          record.session,
          record.id,
          nextPolicy,
          env,
        );
        return accept(
          r,
          ok({
            policy: nextPolicy,
            policyState: record.policyState ?? null,
            cancelledWaits,
          }),
        );
      },
    },
    dequeue: {
      fields: ["prompt"],
      run: async (r) => {
        const prompt = record.queue.find((p) => p.id === r.prompt);
        if (!prompt)
          return refuse("prompt_gone", "no such prompt in the queue");
        record.queue = record.queue.filter((p) => p !== prompt);
        return accept(r, ok({ prompt }));
      },
    },
    "steer-queue": {
      fields: [],
      run: async (r) => {
        if (!adapter) return refuse("busy", "the harness is starting");
        // A merge, also one as a prompt, goes in only between turns: the
        // family would count a steered one as a turn of its own, though the
        // harness took it into the running turn (BRIEF.org, "Branches").
        const prompts = record.queue.filter(
          (p) => !p.held && !p.merge && readMergeMarker(p.text) === null,
        );
        if (prompts.length === 0) {
          return refuse(
            "prompt_gone",
            record.queue.length > 0
              ? "only held prompts and merges are in the queue"
              : "no queued prompts",
          );
        }
        if (record.activity !== "working") {
          return refuse("busy", `the agent is ${record.activity}`);
        }
        const sent: QueuedPrompt[] = [];
        const failed: { id: string; error: string }[] = [];
        for (const prompt of prompts) {
          if (closing || detached) break;
          const how =
            record.activity === "working"
              ? "steer"
              : nextPrompts()[0] === prompt
                ? "prompt"
                : null;
          if (!how) break;
          const failure = await send([prompt], how);
          if (closing || detached) break;
          if (failure === null) {
            sent.push(prompt);
          } else {
            prompt.held = true;
            note(`the prompt ${prompt.id} was not sent: ${failure}`);
            await saveAndLog();
            failed.push({ id: prompt.id, error: failure });
          }
        }
        if (closing && sent.length === 0) {
          return refuse("closed", "the agent closed");
        }
        pump();
        if (sent.length === 0 && failed.length > 0) {
          return accept(
            r,
            refuse(
              "not_sent",
              `the harness did not take ${failed.length === 1 ? "it" : "them"}: ${failed[0]?.error}`,
            ),
          );
        }
        return accept(
          r,
          ok({ prompts: sent, ...(failed.length > 0 && { failed }) }),
        );
      },
    },
    interrupt: {
      fields: [],
      run: async (r) => {
        // The queue first, so that the turn's end sends none of its prompts.
        // A merge stays: it starts no turn.
        const prompts = record.queue.filter((p) => !p.merge);
        record.queue = record.queue.filter((p) => p.merge);
        const answer = await accept(r, ok({ prompts }));
        if (adapter && record.activity === "working") {
          await inTime(adapter.interrupt()).catch((err) =>
            log(`cannot interrupt: ${errorMessage(err)}`),
          );
        }
        return answer;
      },
    },
    answer: {
      // answers, or chat: true for "Chat about this".
      fields: ["request", "answers", "chat"],
      run: async (r) => {
        const request = record.requests.find((q) => q.id === r.request);
        if (!request) return refuse("request_gone", "the request is gone");
        const answers = r.chat === true ? "chat" : r.answers;
        const questions = request.question.questions;
        if (answers === "chat" ? "answers" in r : "chat" in r) {
          return refuse("bad_request", "answers or chat, not both");
        }
        if (answers === "chat" && !offersChat(request.question)) {
          return refuse("bad_request", "this question offers no chat");
        }
        if (
          answers !== "chat" &&
          (!isAnswers(answers) ||
            answers.length !== questions.length ||
            // The harness waits until it gets an answer that it can take.
            !answers.every((a, i) => answerFits(a, questions[i] as Question)))
        ) {
          return refuse(
            "bad_request",
            "one answer per question, with its options or a text",
          );
        }
        // Out of the record first, so that a second answer finds it gone.
        record.requests = record.requests.filter((q) => q !== request);
        record.seq += 1;
        const answer = await accept(r);
        await adapter
          ?.answer(request.harnessId, answers)
          .catch((err) => log(`cannot answer: ${errorMessage(err)}`));
        pump();
        return answer;
      },
    },
    set: {
      fields: [
        "model",
        "effort",
        "fast",
        "permissionMode",
        "name",
        "workspace",
      ],
      run: async (r) => {
        const harness: Settings = {};
        for (const key of ["model", "effort", "permissionMode"] as const) {
          if (!(key in r)) continue;
          const value = r[key];
          if (value !== null && typeof value !== "string") {
            return refuse("bad_request", `${key} is no text`);
          }
          harness[key] = value;
        }
        if ("fast" in r) {
          if (
            record.harness !== "codex" ||
            typeof r.fast !== "boolean" ||
            !harness.model
          )
            return refuse(
              "bad_request",
              "fast needs a Codex model and a boolean",
            );
          harness.fast = r.fast;
        } else if ("model" in harness && harness.model !== record.model) {
          harness.fast = undefined;
        }
        if ("name" in r && (typeof r.name !== "string" || !r.name)) {
          return refuse("bad_request", "the name is empty");
        }
        if ("workspace" in r && !isWorkspaceRef(r.workspace)) {
          return refuse(
            "bad_request",
            "the workspace needs an ID, a name, and a folder",
          );
        }
        if (Object.keys(harness).length > 0) {
          if (!adapter) return refuse("busy", "the harness is starting");
          pendingSettings = harness;
          try {
            await adapter.set(harness);
          } finally {
            pendingSettings = null;
          }
        }
        // The old model's window is not the new one's, until the next turn says.
        // Nor does the old model's prompt cache serve the new one.
        if ("model" in harness && harness.model !== record.model) {
          record.context = null;
          record.cache = undefined;
          clearKeepWarm();
        }
        Object.assign(record, harness);
        if (typeof r.name === "string") record.name = r.name;
        if (isWorkspaceRef(r.workspace)) record.workspace = r.workspace;
        return accept(r);
      },
    },
    read: {
      fields: ["turns"],
      run: async (r) => {
        if (!Number.isInteger(r.turns)) {
          return refuse("bad_request", "read needs the turn count");
        }
        // Never back: an old page must not unmark a turn that a newer one saw.
        const turns = Math.min(r.turns as number, record.turns);
        record.readTurns = Math.max(record.readTurns, turns);
        return accept(r);
      },
    },
    unread: {
      fields: [],
      run: async (r) => {
        record.readTurns = Math.min(
          record.readTurns,
          Math.max(0, record.turns - 1),
        );
        return accept(r);
      },
    },
    switch: {
      fields: ["conversation", "to"],
      run: async (r) => {
        const to = r.to;
        if (!isConversation(to)) {
          return refuse(
            "bad_request",
            "switch needs the conversation to go to",
          );
        }
        const refusal = refuseChange(r);
        if (refusal) return refusal;
        const holder = await conversationHolder(record, to, env);
        if (holder) return refuse("held", heldBy(holder));
        // The harness stops and starts again on the other conversation.
        const old = adapter as Adapter;
        adapter = null;
        generation += 1;
        record.conversation = to;
        record.cost = undefined;
        record.cache = undefined;
        clearKeepWarm();
        // The harness that asked them is gone.
        record.requests = [];
        setActivity("starting");
        const answer = await accept(r);
        void old
          .stop()
          .then(() => startHarness({ conversation: to, fork: false }))
          .catch((err) => close("error", errorMessage(err)));
        return answer;
      },
    },
    rewind: {
      fields: ["conversation", "prompt", "files"],
      run: async (r) => {
        if (typeof r.prompt !== "string" || typeof r.files !== "boolean") {
          return refuse("bad_request", "rewind needs a prompt and files");
        }
        const refusal = refuseChange(r);
        if (refusal) return refusal;
        // The harness may refuse, so the answer waits for it. A copy that
        // it goes on in, as Claude's cut behind a compaction, keeps the chain.
        naming = { chain: chainOf(record.conversation) };
        try {
          await (adapter as Adapter).rewind(r.prompt, r.files);
        } finally {
          naming = null;
        }
        return accept(r);
      },
    },
    clear: {
      fields: ["conversation"],
      run: async (r) => {
        const refusal = refuseChange(r);
        if (refusal) return refusal;
        // The new conversation starts empty, so how full the old one was no
        // longer holds. It has no chain, since naming stays null.
        record.context = null;
        record.cache = undefined;
        clearKeepWarm();
        record.cost = undefined;
        await (adapter as Adapter).clear();
        return accept(r);
      },
    },
    // BRIEF.org, "The harness switch". With preview, it changes
    // nothing, and answers what the next model would get.
    harness: {
      fields: [
        "conversation",
        "profile",
        "model",
        "effort",
        "permissionMode",
        "preview",
      ],
      run: async (r) => {
        const { profile } = r;
        if (
          !isObject(profile) ||
          !HARNESSES.includes(profile.harness as Harness) ||
          !isProfile(profile)
        ) {
          return refuse(
            "bad_request",
            "harness needs the next profile with its harness, name, command, args, and env",
          );
        }
        for (const key of ["model", "effort", "permissionMode"]) {
          if (key in r && r[key] !== null && typeof r[key] !== "string") {
            return refuse("bad_request", `${key} is no text`);
          }
        }
        if ("preview" in r && typeof r.preview !== "boolean") {
          return refuse("bad_request", "preview is true or false");
        }
        if (!canSwitchHarness(record.harness, profile.harness as Harness)) {
          return refuse(
            "bad_request",
            `no harness switch goes from ${harnessName(record.harness)} onto ${harnessName(profile.harness as string)} yet`,
          );
        }
        // Only Claude Code knows the guard: a routine's sandbox and limits (D13).
        if (record.guard && profile.harness !== "claude") {
          return refuse(
            "bad_request",
            "an agent with a routine's guard stays on Claude Code",
          );
        }
        if (profile.name === record.profile.name) {
          return refuse(
            "bad_request",
            `the agent runs the profile ${profile.name} already`,
          );
        }
        if (
          isMetaProfile(profile.name as string) !==
          isMetaProfile(record.profile.name)
        ) {
          return refuse(
            "bad_request",
            "a harness switch moves a meta agent only onto a meta profile, and any other agent onto none",
          );
        }
        // Again before the stop: a turn or a request can come while the
        // transcripts are read.
        const refusal = () =>
          refuseChange(r) ??
          (record.requests.length > 0
            ? refuse("busy", "the agent waits on a request")
            : // Claude Code writes a rewind only with the next prompt, and
              // until then the transcript holds what it dropped.
              record.conversation?.rewind
              ? refuse(
                  "rewound",
                  "the agent went back to a prompt: send a prompt before the switch",
                )
              : null);
        let refused = refusal();
        if (refused) return refused;
        // A turn or a request that came and went during the reads.
        const seq = record.seq;
        const own = record.conversation as Conversation;
        // Without its file, the newest stint's own part is empty. An agent
        // that holds nothing yet starts the next harness new (D21). One that
        // worked would lose its conversation without a word.
        const written = (await readChain(own, null)).at(-1)?.end;
        const empty = !written && !own.earlier?.length && record.turns === 0;
        if (!written && !empty) {
          return refuse(
            "no_transcript",
            `the conversation ${own.value} has no transcript`,
          );
        }
        const { name, command, args, env: variables } = profile;
        const next: Setup = {
          harness: profile.harness as Harness,
          profile: { name, command, args, env: variables },
          model: (r.model as string | undefined) ?? null,
          effort: (r.effort as string | undefined) ?? null,
          fast: undefined,
          permissionMode: switchedMode(
            profile.harness as Harness,
            record.permissionMode,
            (r.permissionMode as string | undefined) ?? null,
          ),
        };
        const { items, counts } = receivedConversation(
          await activeEntries(own, record.model, null),
        );
        if (r.preview === true) {
          return ok({
            counts,
            estimate: switchEstimate(counts, next.harness),
            empty,
          });
        }
        refused =
          refusal() ??
          (record.seq !== seq
            ? refuse("busy", "the agent worked while the switch read it")
            : null);
        if (refused) return refused;
        // The record names the old harness until the next one names its
        // conversation, so a runner that dies meanwhile starts the old one.
        const before = {
          harness: record.harness,
          profile: record.profile,
          model: record.model,
          effort: record.effort,
          fast: record.fast,
          permissionMode: record.permissionMode,
          context: record.context,
          conversation: own,
          // The stop ended what ran in the background.
          background: [],
        };
        const old = adapter as Adapter;
        adapter = null;
        generation += 1;
        setActivity("starting");
        await saveAndLog();
        await endHarness(old);
        let failure: string | null = null;
        try {
          let from: AdapterOptions["from"] = null;
          let chain: Chain = {};
          if (!empty) {
            // The old transcript's size now that its harness ended.
            const ended = (await readChain(own, null)).at(-1);
            const { source, agent, kind, value, configDir } = own;
            const stint: Stint = {
              conversation: { source, agent, kind, value, configDir },
              marker: own.marker ?? null,
              start: ended?.start ?? 0,
              end: ended?.end ?? 0,
              profile: record.profile.name,
              model: record.model,
              switchedAt: Date.now(),
            };
            const id = newMarkerId();
            const text = markerText(
              id,
              { harness: record.harness, model: record.model },
              { harness: next.harness, model: next.model },
            );
            from = {
              history: {
                items,
                marker: { id, text },
                source: { harness: record.harness, id: own.value },
              },
            };
            chain = { marker: id, earlier: [...(own.earlier ?? []), stint] };
          }
          await startHarness(from, {
            switching: true,
            next: { chain, setup: next, request: r },
          });
          if (record.conversation === own) {
            failure = `${next.profile.name} named no conversation`;
          }
        } catch (err) {
          failure = errorMessage(err);
        }
        if (failure === null) return accept(r);
        if (closing) return refuse("closed", "the agent closed");
        // Back to the old harness, on the old conversation, or new as well.
        log(`the switch to ${next.profile.name} failed: ${failure}`);
        // A harness that started without naming its conversation.
        const started = adapter as Adapter | null;
        adapter = null;
        generation += 1;
        Object.assign(record, before);
        setActivity("starting");
        if (started) await endHarness(started);
        const answer = refuse(
          "failed",
          `${next.profile.name} did not start: ${failure}`,
        );
        try {
          await startHarness(
            empty ? null : { conversation: own, fork: false },
            { switching: true },
          );
        } catch (err) {
          remember(r, answer);
          await close(
            "error",
            `${answer.message}, and ${record.profile.name} did not start again: ${errorMessage(err)}`,
          );
        }
        return accept(r, answer);
      },
    },
    // BRIEF.org, "Merges": a merge from another agent of the family on
    // this machine. A merge by message or by blocks, and one of turns as
    // text, is a prompt with the merge's marker. A merge of turns as history
    // waits for the turn's end, ahead of the prompts. With preview, it
    // changes nothing, and answers what the merge box shows.
    merge: {
      fields: ["source", "from", "way", "text", "blocks", "calls", "preview"],
      run: async (r) => {
        const { source } = r;
        if (!isMergeSource(source)) {
          return refuse(
            "bad_request",
            "merge needs its source with its agent, name, harness, model, and conversation",
          );
        }
        const way = r.way as MergeWay;
        // null: the source holds no turn after where its line left this
        // agent's, so the merge can bring nothing.
        const from =
          r.from === null ? Number.POSITIVE_INFINITY : (r.from as number);
        if (
          !MERGE_WAYS.includes(way) ||
          (r.from !== null && !(Number.isInteger(from) && from >= 0)) ||
          ("calls" in r && typeof r.calls !== "boolean") ||
          ("preview" in r && typeof r.preview !== "boolean")
        ) {
          return refuse(
            "bad_request",
            `merge takes a way (${MERGE_WAYS.join(", ")}), a byte to start from or null, and calls and preview as true or false`,
          );
        }
        const picks = r.blocks;
        if (r.preview !== true) {
          if (
            way === "message" &&
            (typeof r.text !== "string" || !r.text.trim())
          )
            return refuse("bad_request", "a merge by message needs its text");
          if (
            way === "blocks" &&
            !(
              Array.isArray(picks) &&
              picks.length > 0 &&
              picks.every(Number.isInteger)
            )
          )
            return refuse("bad_request", "a merge by blocks needs the blocks");
        }
        if (source.agent === record.id)
          return refuse("bad_request", "an agent merges nothing of its own");
        const conversation = record.conversation;
        if (!conversation)
          return refuse("busy", "the agent names no conversation yet");
        const start = Math.max(
          from,
          await mergedUpto(conversation, source.agent, null),
        );
        const read = await branchEntries(
          source.conversation,
          source.model,
          start,
          null,
        );
        const blocks = sourceBlocks(read.stints);
        const calls = r.calls !== false;
        const turns = mergedTurns(read.stints, calls);
        // Turns as history that would not fit the window go as text, which
        // leaves out the tool calls.
        const context = record.context;
        const as =
          adapter?.merge && fits(turns.counts.tokens) ? "history" : "prompt";
        if (r.preview === true) {
          const all = calls ? turns : mergedTurns(read.stints, true);
          const bare = mergedTurns(read.stints, false);
          return ok({
            from: Math.min(start, read.upto),
            upto: read.upto,
            blocks: blocks.map(({ harness: _, model: __, ...block }) => block),
            turns: {
              prompts: all.counts.prompts,
              replies: all.counts.replies,
              calls: all.counts.calls,
              tokens: all.counts.tokens,
              tokensWithoutCalls: bare.counts.tokens,
            },
            as,
            context,
          });
        }
        const id = newMergeId();
        const { conversation: _, ...named } = source;
        const prompt = (body: string) =>
          enqueue(
            r,
            {
              text: `${mergeMarkerText({ id, way, source: named, upto: read.upto })}\n\n${body}`,
              images: [],
            },
            "queue",
            { merge: id, as: "prompt" },
          );
        if (way === "message") return prompt((r.text as string).trim());
        if (way === "blocks") {
          const picked = blocks.filter((b) =>
            (picks as number[]).includes(b.at),
          );
          const gone = (picks as number[]).filter(
            (at) => !blocks.some((b) => b.at === at),
          );
          if (gone.length > 0)
            return refuse(
              "bad_request",
              `the blocks at ${gone.join(", ")} are none of ${source.name}'s that the merge can bring`,
            );
          return prompt(quotedBlocks(picked));
        }
        if (turns.items.length === 0)
          return refuse(
            "nothing_new",
            `this conversation holds all turns of ${source.name} already`,
          );
        if (as === "prompt") return prompt(quotedBlocks(blocks));
        const merge: QueuedMerge = { id, source, from: start, calls };
        const queued: QueuedPrompt = {
          id: r.id as string,
          text: `Merge of the turns of ${source.name}`,
          images: [],
          held: false,
          merge,
        };
        // Ahead of the prompts, after the merges that wait.
        const ahead = record.queue.findIndex((p) => !p.merge);
        record.queue.splice(
          ahead === -1 ? record.queue.length : ahead,
          0,
          queued,
        );
        if (nextPrompts()[0] !== queued) {
          return accept(r, ok({ merge: id, as, queued: true }));
        }
        await save();
        try {
          await mergeHistory(queued, merge);
        } catch (err) {
          return accept(r, refuse("failed", errorMessage(err)));
        } finally {
          pump();
        }
        return accept(r, ok({ merge: id, as, queued: false }));
      },
    },
    close: {
      fields: ["atTurnEnd"],
      run: async (r) => {
        // An agent that closes itself asks during its own turn. Its close
        // waits for the turn's end, so that the turn and its last reply stay
        // whole, and the harness's stop does not wait on the call that asks.
        if (r.atTurnEnd === true && record.activity === "working") {
          closeAtTurnEnd = true;
          return accept(r, ok({ atTurnEnd: true }));
        }
        // The close's write keeps it.
        remember(r, ok());
        await close("request", "closed on request");
        return ok();
      },
    },
    eval: {
      fields: ["file"],
      run: async (r) => {
        if (typeof r.file !== "string" || !isAbsolute(r.file)) {
          return refuse("bad_request", "eval needs a file's absolute path");
        }
        // The logic's live object (BRIEF.org, "Evaluation"), with the record
        // as it may leave the machine: a profile's values can hold a key,
        // and the answer lands in a transcript and in the log.
        const live = () => ({
          record: shareable(record),
          adapter,
          queue: record.queue,
          requests: record.requests,
        });
        // The agent's requests wait behind it, so it waits as long as a
        // page's evaluation, and the module may run on.
        const answer = await Promise.race([
          evaluate(`runner/${session}/${id}`, r.file, env, (real) =>
            importAnswer(real, live),
          ),
          Bun.sleep(EVAL_MS).then(() => ({
            ok: false as const,
            error: `the module did not settle within ${EVAL_MS / 1000} s`,
          })),
        ]);
        return answer.ok
          ? ok({ result: answer.result })
          : refuse("failed", answer.error);
      },
    },
    reload: {
      fields: [],
      run: async (r) => {
        const answer = await accept(r);
        // After this answer, which the reload waits for.
        reload();
        return answer;
      },
    },
  };

  async function answerLine(line: string): Promise<Answer | Refusal> {
    let request: unknown;
    try {
      request = JSON.parse(line);
    } catch {
      return refuse("bad_request", "the request is no JSON");
    }
    if (!isObject(request)) return refuse("bad_request", "no request object");
    const type = request.type;
    if (typeof type !== "string" || !Object.hasOwn(REQUESTS, type)) {
      return refuse("unknown_request", `no request ${JSON.stringify(type)}`);
    }
    const handler = REQUESTS[type] as Handler;
    const unknown = Object.keys(request).find(
      (key) => !["type", "id", "at", ...handler.fields].includes(key),
    );
    if (unknown !== undefined) {
      return refuse("unknown_request", `${type} takes no field ${unknown}`);
    }
    // An MCP request can wait on a server's handshake, so it does not hold
    // the requests and the queue behind it. A reload still waits for it,
    // since it waits for every connection.
    // A merge's preview reads whole transcripts and changes nothing, so a
    // stop does not wait behind it.
    if (type === "merge" && request.preview === true) {
      return handler
        .run(request)
        .catch((err) => refuse("failed", errorMessage(err)));
    }
    if (type.startsWith("mcp-")) {
      // Its harness stops, and its answer would hold up the close.
      if (closing) return refuse("closed", "the agent closed");
      return handler
        .run(request)
        .catch((err) => refuse("failed", errorMessage(err)));
    }
    return inOrder(() => answerRequest(type, handler, request));
  }

  /** Answers a request in the order of the requests (inOrder). */
  async function answerRequest(
    type: string,
    handler: Handler,
    request: Request,
  ): Promise<Answer | Refusal> {
    if (type === "get" || type === "stream" || type === "commands")
      return handler.run(request);
    if (
      type === "side" ||
      type === "sessions" ||
      type === "policy-reserve" ||
      type === "policy-commit" ||
      ((type === "harness" || type === "merge") && request.preview === true)
    ) {
      return handler
        .run(request)
        .catch((err) => refuse("failed", errorMessage(err)));
    }
    // Every other request changes something, so it runs once per ID. An
    // eval runs again, and keeps no answer, which could hold a key.
    const { id, at } = request;
    if (typeof id !== "string" || !id || !Number.isInteger(at)) {
      return refuse("bad_request", `${type} needs an ID and its time`);
    }
    if (Date.now() - (at as number) > MAX_AGE_MS) {
      return refuse("too_old", "the request is older than ten minutes");
    }
    const first = record.handled.find((h) => h.id === id);
    if (first) return first.answer as Answer;
    if (closing) return refuse("closed", "the agent closed");
    // A harness that fails a request, such as a rewind, fails its repeat
    // with the same answer, without a second try.
    return handler
      .run(request)
      .catch((err) => accept(request, refuse("failed", errorMessage(err))));
  }

  const own = record.conversation;
  // Once per logic, before its harness starts or it attaches, so that the
  // skills tell of this logic's commands.
  await writeSkills(dir);
  // Before the logic answers, so that a request finds the adapter. An
  // attach that fails throws, and the holder starts the logic that ran
  // before on the same harness. Meanwhile the holder's socket keeps the
  // connections waiting.
  if (attaching && !held?.exit) {
    await startHarness(own && { conversation: own, fork: false }, {
      attach: true,
    });
  }
  holdWrites = false;
  await save();
  // Only now, so that a request finds every handler (E-socket, F4).
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(link.socket === null ? socket : { fd: link.socket }, resolve);
  });
  link.ready();

  // The rest of the start runs while the socket answers.
  void (async () => {
    if (attaching && held?.exit) {
      const { code, signal } = held.exit;
      await closeOnExit(
        code !== null
          ? `the harness exited with code ${code} while no logic ran`
          : `the harness ended by the signal ${signal} while no logic ran`,
      );
      return;
    }
    if (attaching) return;
    if (held) {
      // It never got past its start, so it starts again.
      held.process.kill("SIGKILL");
      await held.process.exited;
    }
    const holder = own && (await conversationHolder(record, own, env));
    if (holder) throw new Error(heldBy(holder));
    await startHarness(
      old ? own && { conversation: own, fork: false } : (params?.from ?? null),
    );
  })().catch((err) => close("error", errorMessage(err)));

  return {
    done,
    detached: left,
    terminate() {
      // The next logic owns the harness.
      if (reloading) return;
      terminated = true;
      void closeResolved(() => terminatedBy(env), true);
    },
  };
}

function newRecord(
  id: string,
  session: string,
  params: StartParams,
  run: RunnerInfo,
): AgentRecord {
  return {
    proto: PROTO,
    rev: 0,
    id,
    session,
    harness: params.harness,
    profile: params.profile,
    cwd: params.cwd,
    name: params.name,
    workspace: params.workspace,
    parent: params.parent,
    createdAt: Date.now(),
    model: params.model,
    effort: params.effort,
    permissionMode: params.permissionMode,
    ...(params.branch && { branch: { ...params.branch, told: false } }),
    ...(params.guard && { guard: params.guard }),
    ...(params.policy && { policy: params.policy }),
    ...(params.routine && { routine: params.routine }),
    conversation:
      params.from && !params.from.fork ? params.from.conversation : null,
    activity: "starting",
    requests: [],
    turns: 0,
    readTurns: 0,
    seq: 0,
    queue: [],
    handled: [],
    context: null,
    notes: [],
    run,
    needsRestart: null,
    closed: null,
  };
}

/** The file resume.json in a closed agent's folder, from `ama agent resume`. */
export interface ResumeParams {
  profile?: Profile;
  /** The agent's new folder, when its old one is gone. */
  cwd?: string;
}

async function readResume(dir: string): Promise<ResumeParams | null> {
  try {
    return JSON.parse(await readFile(join(dir, RESUME), "utf8"));
  } catch (err) {
    if ((err as { code?: string }).code === "ENOENT") return null;
    throw err;
  }
}

async function readStart(dir: string): Promise<StartParams> {
  const file = join(dir, START);
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch (err) {
    throw new Error(`no record and no start parameters: ${errorMessage(err)}`);
  }
}

/**
 * The other open agent of this machine, in any session, whose runner lives
 * and holds the conversation, or null. A conversation that a start names by
 * its ID alone has no config folder yet, so then the IDs alone count.
 */
async function conversationHolder(
  record: AgentRecord,
  own: Conversation,
  env: Env,
): Promise<AgentRecord | null> {
  const root = sessionsDir(env);
  for (const session of await readdir(root).catch(() => [])) {
    const paths = sessionPaths(session, env);
    for (const id of await readdir(paths.agents).catch(() => [])) {
      if (session === record.session && id === record.id) continue;
      const other = await readRecord(join(paths.agents, id)).catch(() => null);
      const theirs = other?.conversation;
      if (!other || other.closed || other.harness !== record.harness) continue;
      if (theirs?.value !== own.value) continue;
      if (
        theirs.configDir &&
        own.configDir &&
        theirs.configDir !== own.configDir
      ) {
        continue;
      }
      if (await runnerLives(session, id, env)) return other;
    }
  }
  return null;
}

const heldBy = (holder: AgentRecord) =>
  `the agent "${holder.name}" (${holder.session}:${holder.id}) holds the conversation ${holder.conversation?.value}`;

/** The harness's call, or a failure after HARNESS_LIMIT_MS. */
function inTime<T>(call: Promise<T>, ms = HARNESS_LIMIT_MS): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`the harness gave no answer in ${ms / 1000} s`)),
      ms,
    );
    call.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

/**
 * Why the runner cannot hand these images to a harness, or null. Each must
 * be the absolute path of an image file on this machine, since the harness
 * runs in another folder than the caller. The harness may still refuse its
 * type or its content.
 */
async function badImage(images: string[]): Promise<string | null> {
  for (const image of images) {
    if (!isAbsolute(image)) return `the image ${image} is no absolute path`;
    const file = await stat(image).catch(() => null);
    if (!file?.isFile()) return `the image ${image} is no file`;
    if (!Bun.file(image).type.startsWith("image/")) {
      return `the file ${image} is no image`;
    }
  }
  return null;
}

function isAnswers(v: unknown): v is QuestionAnswer[] {
  return (
    Array.isArray(v) &&
    v.every(
      (a) =>
        isObject(a) &&
        typeof a.text === "string" &&
        Array.isArray(a.picks) &&
        a.picks.every(Number.isInteger),
    )
  );
}

/**
 * Whether the answer picks only the question's options, and gives one, or
 * fits the question's field.
 */
function answerFits(answer: QuestionAnswer, question: Question): boolean {
  return (
    answer.picks.every((p) => p >= 0 && p < question.options.length) &&
    (answer.text === "" || question.other) &&
    (question.field
      ? fieldError(question.field, answer) === null
      : answer.picks.length + (answer.text ? 1 : 0) > 0)
  );
}
