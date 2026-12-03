// Post-reboot inspection for `ama agent interrupted`: a read-only audit of all
// agents in a session (including subagents), recent closed/unreadable records,
// transcript tails, held queues, missing working directories, /tmp references,
// runner.log errors, and machine boot / unit health.

import { open, readdir, readFile, stat } from "node:fs/promises";
import { homedir, uptime } from "node:os";
import { basename, join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { antigravityActiveWalk } from "../conversation/antigravity.ts";
import { activeBranch } from "../conversation/pi.ts";
import { errorMessage } from "../shared/errors.ts";
import { type Env, sessionPaths } from "./paths.ts";
import {
  type AgentRecord,
  type Conversation,
  type Harness,
  RECORD,
  readRecord,
  shareable,
} from "./record.ts";
import { LOG } from "./runner.ts";
import { asDead, bootId, runnerLives } from "./units.ts";

/** How much of each transcript's tail to scan for interruption signals. */
const TAIL_BYTES = 512 * 1024;
/** Default lookback before boot time when catching shutdown closes. */
const PRE_BOOT_WINDOW_MS = 10 * 60_000;
/** Fallback lookback when machine boot time cannot be read. */
const FALLBACK_WINDOW_MS = 24 * 60 * 60_000;
/** Maximum /tmp paths reported per interrupted agent. */
const MAX_TMP_PATHS = 20;
/** Maximum runner.log error lines reported per agent. */
const MAX_LOG_ERRORS = 5;

export type SignalKind =
  | "mid-turn-cutoff"
  | "stopped-background"
  | "held-queue"
  | "missing-cwd"
  | "runner-log-error";

export interface InterruptionSignal {
  kind: SignalKind;
  detail: string;
}

export interface TmpPathCheck {
  path: string;
  exists: boolean;
}

export interface InterruptedAgent {
  id: string;
  name: string;
  harness: Harness;
  workspace: { id: string; name: string };
  parent: string | null;
  cwd: string;
  cwdExists: boolean;
  activity: AgentRecord["activity"];
  turns: number;
  background: string[];
  heldQueue: { id: string; text: string }[];
  signals: InterruptionSignal[];
  runnerErrors: string[];
  tmpPaths: TmpPathCheck[];
  transcript: string | null;
}

export interface ClosedReport {
  id: string;
  name: string;
  harness: Harness;
  workspace: { id: string; name: string };
  parent: string | null;
  cwd: string;
  closedAt: string;
  by: string;
  reason: string;
  turn: boolean;
  call: { tool: string; title: string } | null;
}

export interface UnreadableReport {
  id: string;
  reason: string;
}

export interface ResumeStep {
  tier: number;
  id: string;
  name: string;
  parent: string | null;
  children: string[];
}

export interface MachineHealth {
  bootId: string;
  bootAt: string | null;
  tmp: { fstype: string; persistent: boolean | null; note?: string };
  failedUnits: string[];
}

export interface InterruptedReport {
  session: string;
  since: string;
  machine: MachineHealth;
  scanned: number;
  unreadable: UnreadableReport[];
  closed: ClosedReport[];
  interrupted: InterruptedAgent[];
  resumeOrder: ResumeStep[];
}

export interface InspectDeps {
  machine?: () => Promise<MachineHealth>;
  runnerLives?: (session: string, id: string, env: Env) => Promise<boolean>;
  now?: () => number;
}

/** Claude transcript line types that are bookkeeping metadata, not conversation turns. */
const CLAUDE_META_TYPES = new Set([
  "cost-state",
  "tools-used",
  "mode",
  "permission-mode",
  "atis-latch",
  "ai-title",
  "last-prompt",
  "file-history-snapshot",
  "pr-link",
  "api-request-blob",
  "queue-operation",
  "progress",
  "system",
]);

const DEFAULT_CONFIG_REL: Partial<Record<Harness, string>> = {
  claude: ".claude",
  codex: ".codex",
  pi: join(".pi", "agent"),
  antigravity: ".gemini",
};

/**
 * Inspects a machine's session for agents interrupted by a reboot or crash.
 * Completely read-only: writes nothing and sends no runner requests.
 */
export async function inspectInterrupted(
  session: string,
  env: Env,
  opts: { since?: number } = {},
  deps: InspectDeps = {},
): Promise<InterruptedReport> {
  const now = deps.now ? deps.now() : Date.now();
  const machine = deps.machine
    ? await deps.machine()
    : await readMachineHealth(env, now);
  const bootMs = machine.bootAt ? Date.parse(machine.bootAt) : Number.NaN;
  const sinceMs =
    opts.since ??
    (Number.isFinite(bootMs)
      ? bootMs - PRE_BOOT_WINDOW_MS
      : now - FALLBACK_WINDOW_MS);
  const lives = deps.runnerLives ?? runnerLives;
  const paths = sessionPaths(session, env);
  const ids = (await readdir(paths.agents).catch((): string[] => [])).sort();
  const prevBootId = machine.bootId
    ? (
        await readFile(join(paths.boots, machine.bootId), "utf8").catch(
          () => "",
        )
      ).trim()
    : "";

  const unreadable: UnreadableReport[] = [];
  const closed: ClosedReport[] = [];
  const live: AgentRecord[] = [];

  for (const id of ids) {
    const dir = join(paths.agents, id);
    const info = await stat(join(dir, RECORD)).catch(() => null);
    if (!info) continue;
    let raw: AgentRecord | null;
    try {
      raw = await readRecord(dir);
    } catch (err) {
      unreadable.push({ id, reason: errorMessage(err) });
      continue;
    }
    if (!raw) continue;
    let record = raw;
    if (!record.closed && !(await lives(session, id, env))) {
      const latest = await readRecord(dir).catch(() => null);
      record =
        latest && !latest.closed
          ? asDead(latest, info.mtimeMs, env)
          : (latest ?? asDead(record, info.mtimeMs, env));
    }
    const clean = shareable(record);
    if (clean.closed) {
      const fromLastReboot =
        prevBootId !== "" &&
        clean.closed.by === "shutdown" &&
        clean.run?.bootId === prevBootId;
      if (clean.closed.at >= sinceMs || fromLastReboot) {
        closed.push({
          id: clean.id,
          name: clean.name,
          harness: clean.harness,
          workspace: { id: clean.workspace.id, name: clean.workspace.name },
          parent: clean.parent,
          cwd: clean.cwd,
          closedAt: new Date(clean.closed.at).toISOString(),
          by: clean.closed.by,
          reason: clean.closed.reason,
          turn: clean.closed.turn,
          call: clean.closed.call
            ? { tool: clean.closed.call.tool, title: clean.closed.call.title }
            : null,
        });
      }
      continue;
    }
    live.push(clean);
  }

  closed.sort((a, b) => Date.parse(b.closedAt) - Date.parse(a.closedAt));

  const interrupted: InterruptedAgent[] = [];
  for (const record of live) {
    const dir = join(paths.agents, record.id);
    const signals: InterruptionSignal[] = [];

    const cwdExists = await pathExists(record.cwd);
    if (!cwdExists) {
      signals.push({
        kind: "missing-cwd",
        detail: `working directory does not exist: ${record.cwd}`,
      });
    }

    const heldQueue = record.queue
      .filter((q) => q.held)
      .map((q) => ({ id: q.id, text: clip(q.text, 200) }));
    for (const q of heldQueue) {
      signals.push({
        kind: "held-queue",
        detail: `held queued message (${q.id}): ${clip(q.text, 120)}`,
      });
    }

    const transcriptPath = await resolveLocalTranscript(
      record.conversation,
      env,
    );
    let tailRawLines: string[] = [];
    // An agent currently working is legitimately mid-turn; only idle/starting
    // agents can have an unrecovered mid-turn cutoff or stopped background task.
    if (transcriptPath && record.activity !== "working") {
      const tail = await readTailJsonl(transcriptPath, TAIL_BYTES);
      tailRawLines = tail.rawLines;
      signals.push(
        ...analyzeTranscript(record.harness, tail.parsed, {
          truncatedTail: tail.truncatedTail,
        }),
      );
    }

    const runnerErrors = await readRunnerErrors(
      join(dir, LOG),
      sinceMs,
      record.id,
    );
    if (runnerErrors.length > 0) {
      signals.push({
        kind: "runner-log-error",
        detail: runnerErrors.at(-1) ?? runnerErrors[0] ?? "",
      });
    }

    if (signals.length > 0) {
      const tmpPaths = await checkTmpPaths(tailRawLines.slice(-60));
      interrupted.push({
        id: record.id,
        name: record.name,
        harness: record.harness,
        workspace: { id: record.workspace.id, name: record.workspace.name },
        parent: record.parent,
        cwd: record.cwd,
        cwdExists,
        activity: record.activity,
        turns: record.turns,
        background: record.background ?? [],
        heldQueue,
        signals,
        runnerErrors,
        tmpPaths,
        transcript: transcriptPath,
      });
    }
  }

  const resumeOrder = computeResumeOrder(interrupted);
  return {
    session,
    since: new Date(sinceMs).toISOString(),
    machine,
    scanned: live.length,
    unreadable,
    closed,
    interrupted,
    resumeOrder,
  };
}

/**
 * Orders interrupted agents bottom-up: standalone agents and leaf workers
 * first (tier 0), then parents/coordinators whose interrupted children sit
 * in lower tiers.
 */
export function computeResumeOrder(
  agents: readonly Pick<InterruptedAgent, "id" | "name" | "parent">[],
): ResumeStep[] {
  const byId = new Map(agents.map((a) => [a.id, a]));
  const childrenOf = new Map<string, string[]>();
  for (const a of agents) {
    if (a.parent && byId.has(a.parent)) {
      const list = childrenOf.get(a.parent) ?? [];
      list.push(a.id);
      childrenOf.set(a.parent, list);
    }
  }
  const memo = new Map<string, number>();
  const tierOf = (id: string, stack = new Set<string>()): number => {
    const cached = memo.get(id);
    if (cached !== undefined) return cached;
    if (stack.has(id)) return 0;
    stack.add(id);
    const kids = childrenOf.get(id) ?? [];
    const tier =
      kids.length === 0
        ? 0
        : 1 + Math.max(...kids.map((k) => tierOf(k, stack)));
    stack.delete(id);
    memo.set(id, tier);
    return tier;
  };
  return agents
    .map((a) => ({
      tier: tierOf(a.id),
      id: a.id,
      name: a.name,
      parent: a.parent,
      children: (childrenOf.get(a.id) ?? []).sort(),
    }))
    .sort((a, b) => a.tier - b.tier || a.id.localeCompare(b.id));
}

/**
 * Pure transcript tail analyzer covering Claude, Antigravity, Codex, and Pi.
 * Returns all interruption signals found at the end of the transcript.
 */
export function analyzeTranscript(
  harness: Harness,
  lines: readonly unknown[],
  opts: { truncatedTail?: boolean } = {},
): InterruptionSignal[] {
  const signals: InterruptionSignal[] = [];
  if (opts.truncatedTail) {
    signals.push({
      kind: "mid-turn-cutoff",
      detail: "transcript ends on a truncated JSON line",
    });
  }
  if (lines.length === 0) return signals;
  switch (harness) {
    case "claude":
      signals.push(...analyzeClaude(lines));
      break;
    case "antigravity":
      signals.push(...analyzeAntigravity(lines));
      break;
    case "codex":
      signals.push(...analyzeCodex(lines));
      break;
    case "pi":
      signals.push(...analyzePi(lines));
      break;
    default:
      break;
  }
  return signals;
}

// ---------------------------------------------------------------------------
// Per-harness transcript analyzers

interface ClaudeBlock {
  type?: string;
  text?: string;
  id?: string;
  name?: string;
  input?: Record<string, unknown>;
  tool_use_id?: string;
  content?: string | ClaudeBlock[];
  is_error?: boolean;
}

interface ClaudeLine {
  type?: string;
  isMeta?: boolean;
  isApiErrorMessage?: boolean;
  origin?: { kind?: string } | null;
  message?: {
    id?: string;
    model?: string;
    stop_reason?: string | null;
    content?: string | ClaudeBlock[];
  };
  attachment?: {
    type?: string;
    commandMode?: string;
    origin?: { kind?: string } | null;
    prompt?: string | ClaudeBlock[];
  };
}

function claudeText(content: string | ClaudeBlock[] | undefined): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((b) => (b.type === "text" && typeof b.text === "string" ? b.text : ""))
    .filter(Boolean)
    .join("\n");
}

function claudeBlocks(
  content: string | ClaudeBlock[] | undefined,
): ClaudeBlock[] {
  return Array.isArray(content) ? content : [];
}

function toolTitle(
  name: string,
  input: Record<string, unknown> | undefined,
): string {
  if (!input) return name;
  for (const key of [
    "description",
    "command",
    "CommandLine",
    "file_path",
    "path",
    "Path",
    "pattern",
    "query",
  ]) {
    const val = input[key];
    if (typeof val === "string" && val.trim()) {
      return `${name}: ${clip(val.trim(), 90)}`;
    }
  }
  return name;
}

const CLAUDE_BG_SHELL = /Command running in background with ID: (\w+)/;
const CLAUDE_BG_MONITOR = /Monitor started \(task (\w+)/;

function analyzeClaude(lines: readonly unknown[]): InterruptionSignal[] {
  const signals: InterruptionSignal[] = [];
  const toolUses = new Map<string, { name: string; title: string }>();
  const toolResults = new Map<string, { interrupted: boolean; text: string }>();
  const bgTasks = new Map<string, { tool: string; title: string }>();
  const endedBgTasks = new Set<string>();

  type Substantive =
    | { kind: "assistant-final"; index: number }
    | {
        kind: "assistant-tool";
        index: number;
        stopReason: string | null;
        ids: string[];
      }
    | {
        kind: "tool-result";
        index: number;
        ids: string[];
        interrupted: string[];
      }
    | { kind: "interrupted"; index: number; text: string }
    | { kind: "prompt"; index: number; text: string };

  let lastSubstantive: Substantive | null = null;
  let lastFinalIndex = -1;
  const stoppedNotices: { index: number; text: string }[] = [];

  for (let i = 0; i < lines.length; i++) {
    const e = lines[i] as ClaudeLine | null;
    if (!e || typeof e !== "object") continue;
    const type = e.type ?? "";
    if (CLAUDE_META_TYPES.has(type)) continue;

    if (type === "attachment") {
      if (e.attachment?.type !== "queued_command") continue;
      const text = claudeText(e.attachment.prompt).trim();
      if (text.includes("<task-notification>")) {
        recordClaudeNotice(i, text, endedBgTasks, stoppedNotices);
      } else if (
        e.attachment.commandMode === "prompt" &&
        e.attachment.origin?.kind === "human" &&
        text
      ) {
        lastSubstantive = { kind: "prompt", index: i, text };
      }
      continue;
    }

    if (type === "assistant") {
      if (e.isApiErrorMessage || e.message?.model === "<synthetic>") continue;
      const blocks = claudeBlocks(e.message?.content);
      const calls: string[] = [];
      let hasText = false;
      for (const b of blocks) {
        if (b.type === "tool_use" && b.id && b.name) {
          toolUses.set(b.id, {
            name: b.name,
            title: toolTitle(b.name, b.input),
          });
          calls.push(b.id);
        } else if (b.type === "text" && b.text?.trim()) {
          hasText = true;
        }
      }
      if (calls.length > 0 || e.message?.stop_reason === "tool_use") {
        // Merge consecutive assistant tool_use lines from the same turn.
        const prev: string[] =
          lastSubstantive?.kind === "assistant-tool" ? lastSubstantive.ids : [];
        lastSubstantive = {
          kind: "assistant-tool",
          index: i,
          stopReason: e.message?.stop_reason ?? null,
          ids: [...prev, ...calls],
        };
      } else if (hasText) {
        lastSubstantive = { kind: "assistant-final", index: i };
        lastFinalIndex = i;
      }
      continue;
    }

    if (type === "user") {
      const blocks = claudeBlocks(e.message?.content);
      const resultIds: string[] = [];
      const interruptedIds: string[] = [];
      for (const b of blocks) {
        if (b.type !== "tool_result" || !b.tool_use_id) continue;
        const text = claudeText(b.content);
        const isInterrupted = text.includes("[Tool call interrupted:");
        toolResults.set(b.tool_use_id, { interrupted: isInterrupted, text });
        resultIds.push(b.tool_use_id);
        if (isInterrupted) interruptedIds.push(b.tool_use_id);

        const shellId = CLAUDE_BG_SHELL.exec(text)?.[1];
        const monitorId = CLAUDE_BG_MONITOR.exec(text)?.[1];
        const bgId = shellId ?? monitorId;
        if (bgId) {
          const call = toolUses.get(b.tool_use_id);
          bgTasks.set(bgId, {
            tool: call?.name ?? (monitorId ? "Monitor" : "Bash"),
            title: call?.title ?? bgId,
          });
        }
      }
      if (resultIds.length > 0) {
        lastSubstantive = {
          kind: "tool-result",
          index: i,
          ids: resultIds,
          interrupted: interruptedIds,
        };
        continue;
      }
      const text = claudeText(e.message?.content).trim();
      if (!text) continue;
      if (text.includes("<task-notification>")) {
        recordClaudeNotice(i, text, endedBgTasks, stoppedNotices);
        continue;
      }
      if (e.isMeta) continue;
      if (text.startsWith("[Request interrupted")) {
        lastSubstantive = { kind: "interrupted", index: i, text };
        continue;
      }
      if (
        /^<(local-command-[a-z]+|system-reminder|command-name)>/.test(text) ||
        text.startsWith("This session is being continued")
      ) {
        continue;
      }
      if (e.origin && e.origin.kind !== "human") continue;
      lastSubstantive = { kind: "prompt", index: i, text };
    }
  }

  // Signal 1: Mid-turn cutoffs.
  if (lastSubstantive) {
    if (lastSubstantive.kind === "assistant-tool") {
      const unanswered = lastSubstantive.ids.filter(
        (id) => !toolResults.has(id),
      );
      if (unanswered.length > 0) {
        const names = unanswered.map((id) => toolUses.get(id)?.title ?? id);
        signals.push({
          kind: "mid-turn-cutoff",
          detail: `unanswered tool_use: ${names.join("; ")}`,
        });
      } else {
        signals.push({
          kind: "mid-turn-cutoff",
          detail: "assistant turn stopped on tool_use without final reply",
        });
      }
    } else if (lastSubstantive.kind === "tool-result") {
      if (lastSubstantive.interrupted.length > 0) {
        const names = lastSubstantive.interrupted.map(
          (id) => toolUses.get(id)?.title ?? id,
        );
        signals.push({
          kind: "mid-turn-cutoff",
          detail: `resume-interrupted tool call: ${names.join("; ")}`,
        });
      } else {
        const names = lastSubstantive.ids.map(
          (id) => toolUses.get(id)?.title ?? id,
        );
        signals.push({
          kind: "mid-turn-cutoff",
          detail: `ended on tool_result without assistant reply: ${names.join("; ")}`,
        });
      }
    } else if (lastSubstantive.kind === "interrupted") {
      signals.push({
        kind: "mid-turn-cutoff",
        detail: clip(lastSubstantive.text, 120),
      });
    } else if (lastSubstantive.kind === "prompt") {
      signals.push({
        kind: "mid-turn-cutoff",
        detail: `ended on prompt without assistant reply: ${clip(lastSubstantive.text, 90)}`,
      });
    }
  }

  // Signal 2: Killed background watches / monitors appended after the last reply.
  for (const notice of stoppedNotices) {
    if (notice.index <= lastFinalIndex) continue;
    const taskId = /<task-id>([^<]+)<\/task-id>/.exec(notice.text)?.[1]?.trim();
    const toolUseId = /<tool-use-id>([^<]+)<\/tool-use-id>/
      .exec(notice.text)?.[1]
      ?.trim();
    const summary = /<summary>([^<]+)<\/summary>/
      .exec(notice.text)?.[1]
      ?.trim();
    const traced =
      (taskId ? bgTasks.get(taskId) : undefined) ??
      (toolUseId ? toolUses.get(toolUseId) : undefined);
    let detail: string;
    if (traced) {
      detail = `stopped background ${taskId ?? ""}: ${traced.title}`.trim();
    } else if (taskId?.startsWith("__orphan_summary__:")) {
      const orphaned = [...bgTasks.entries()]
        .filter(([id]) => !endedBgTasks.has(id))
        .map(([id, t]) => `${id} (${t.title})`);
      detail = orphaned.length
        ? `stopped orphaned background (${taskId}): ${orphaned.join("; ")}`
        : `stopped background (${taskId})${summary ? `: ${clip(summary, 100)}` : ""}`;
    } else {
      detail = `stopped background ${taskId ?? "task"}${summary ? `: ${clip(summary, 100)}` : ""}`;
    }
    signals.push({ kind: "stopped-background", detail });
  }

  return signals;
}

function recordClaudeNotice(
  index: number,
  text: string,
  endedBgTasks: Set<string>,
  stoppedNotices: { index: number; text: string }[],
): void {
  const status = /<status>([^<]+)<\/status>/.exec(text)?.[1]?.trim();
  const taskId = /<task-id>([^<]+)<\/task-id>/.exec(text)?.[1]?.trim();
  if (status === "stopped") {
    stoppedNotices.push({ index, text });
    if (taskId) endedBgTasks.add(taskId);
  } else if (taskId && status) {
    endedBgTasks.add(taskId);
  }
}

interface AgyStep {
  step_index?: number;
  source?: string;
  type?: string;
  status?: string;
  content?: string;
  error?: string;
  tool_calls?: { name?: string; args?: Record<string, unknown> }[];
}

const AGY_BG_START =
  /Tool is running as a background task with task id: (?:[^\s/]+\/)?([A-Za-z0-9][A-Za-z0-9-]{0,63})/;
const AGY_BG_DONE =
  /Task id "(?:[^"/]+\/)?([A-Za-z0-9][A-Za-z0-9-]{0,63})" (finished|was canceled)/;
const AGY_RESTART_NOTICE =
  /background tasks have been stopped due to server restart/;

function analyzeAntigravity(lines: readonly unknown[]): InterruptionSignal[] {
  const signals: InterruptionSignal[] = [];
  const { active } = antigravityActiveWalk(lines as AgyStep[]);
  if (active.length === 0) return signals;

  const runningBg = new Map<string, string>();
  const plannerCalls = new Map<number, string>();
  let lastNonSystem: AgyStep | null = null;
  let lastNonSystemIndex = -1;
  let lastError: AgyStep | null = null;
  let restartNoticeAfterLast = false;

  for (let i = 0; i < active.length; i++) {
    const step = active[i] as AgyStep;
    const idx = step.step_index;
    if (step.type === "PLANNER_RESPONSE" && typeof idx === "number") {
      const calls = step.tool_calls ?? [];
      calls.forEach((c, k) => {
        if (c.name) plannerCalls.set(idx + 1 + k, toolTitle(c.name, c.args));
      });
    }
    if (typeof step.content === "string") {
      const started = AGY_BG_START.exec(step.content)?.[1];
      if (started) {
        const title =
          (typeof idx === "number" ? plannerCalls.get(idx) : undefined) ??
          started;
        runningBg.set(started, title);
      }
      const done = AGY_BG_DONE.exec(step.content);
      if (done?.[1]) {
        runningBg.delete(done[1]);
      }
    }
    if (step.source === "SYSTEM") {
      if (step.type === "ERROR_MESSAGE") lastError = step;
      if (
        typeof step.content === "string" &&
        AGY_RESTART_NOTICE.test(step.content) &&
        i > lastNonSystemIndex
      ) {
        restartNoticeAfterLast = true;
      }
      continue;
    }
    lastNonSystem = step;
    lastNonSystemIndex = i;
    lastError = null;
    restartNoticeAfterLast = false;
  }

  if (lastError) {
    signals.push({
      kind: "mid-turn-cutoff",
      detail: `ended on ERROR_MESSAGE: ${clip(lastError.error ?? "", 100)}`,
    });
  } else if (lastNonSystem) {
    const calls = lastNonSystem.tool_calls ?? [];
    const completedFinal =
      lastNonSystem.type === "PLANNER_RESPONSE" &&
      lastNonSystem.status === "DONE" &&
      calls.length === 0;
    if (!completedFinal) {
      const callNames = calls
        .map((c) => toolTitle(c.name ?? "tool", c.args))
        .join("; ");
      signals.push({
        kind: "mid-turn-cutoff",
        detail: callNames
          ? `last step is ${lastNonSystem.type} with pending tool calls: ${callNames}`
          : `last step is ${lastNonSystem.type ?? "unknown"} (status: ${lastNonSystem.status ?? "unknown"})`,
      });
    }
  }

  if (restartNoticeAfterLast && runningBg.size > 0) {
    const tasks = [...runningBg.entries()].map(
      ([id, title]) => `${id} (${title})`,
    );
    signals.push({
      kind: "stopped-background",
      detail: `server restart stopped background task(s): ${tasks.join("; ")}`,
    });
  }

  return signals;
}

interface CodexLine {
  type?: string;
  payload?: {
    type?: string;
    role?: string;
    name?: string;
    call_id?: string;
    item?: { type?: string };
  };
}

function analyzeCodex(lines: readonly unknown[]): InterruptionSignal[] {
  let inTurn = false;
  let aborted = false;
  const openCalls = new Map<string, string>();

  for (const raw of lines) {
    const line = raw as CodexLine | null;
    if (!line || typeof line !== "object" || !line.payload) continue;
    const p = line.payload;
    if (line.type === "event_msg") {
      if (p.type === "task_complete") {
        inTurn = false;
        aborted = false;
        openCalls.clear();
      } else if (p.type === "turn_aborted") {
        inTurn = false;
        aborted = true;
      } else if (
        p.type === "user_message" ||
        (p.type === "item_completed" && p.item?.type === "UserMessage")
      ) {
        inTurn = true;
        aborted = false;
      }
    } else if (line.type === "response_item") {
      if (p.type === "message" && p.role === "user") {
        inTurn = true;
        aborted = false;
      } else if (p.type === "custom_tool_call" || p.type === "function_call") {
        inTurn = true;
        aborted = false;
        if (p.call_id) openCalls.set(p.call_id, p.name ?? p.type);
      } else if (
        p.type === "custom_tool_call_output" ||
        p.type === "function_call_output"
      ) {
        if (p.call_id) openCalls.delete(p.call_id);
      }
    }
  }

  if (openCalls.size > 0) {
    return [
      {
        kind: "mid-turn-cutoff",
        detail: `unanswered Codex tool call: ${[...openCalls.values()].join(", ")}`,
      },
    ];
  }
  if (inTurn) {
    return [
      {
        kind: "mid-turn-cutoff",
        detail: "Codex turn missing event_msg/task_complete",
      },
    ];
  }
  if (aborted) {
    return [
      {
        kind: "mid-turn-cutoff",
        detail: "Codex turn ended with turn_aborted",
      },
    ];
  }
  return [];
}

interface PiEntry {
  type?: string;
  message?: {
    role?: string;
    stopReason?: string;
    errorMessage?: string;
  };
}

function analyzePi(lines: readonly unknown[]): InterruptionSignal[] {
  const branch = activeBranch([...lines]) as PiEntry[];
  const seq = branch.length > 0 ? branch : (lines as PiEntry[]);
  let lastMsg: PiEntry["message"] | null = null;
  for (const entry of seq) {
    if (entry?.type === "message" && entry.message?.role !== "system") {
      lastMsg = entry.message ?? null;
    }
  }
  if (!lastMsg) return [];
  if (lastMsg.role === "assistant") {
    if (
      lastMsg.stopReason === "toolUse" ||
      lastMsg.stopReason === "aborted" ||
      lastMsg.stopReason === "error"
    ) {
      const extra = lastMsg.errorMessage
        ? `: ${clip(lastMsg.errorMessage, 90)}`
        : "";
      return [
        {
          kind: "mid-turn-cutoff",
          detail: `Pi assistant stopped with ${lastMsg.stopReason}${extra}`,
        },
      ];
    }
    return [];
  }
  return [
    {
      kind: "mid-turn-cutoff",
      detail: `Pi transcript ended on ${lastMsg.role ?? "message"} without assistant reply`,
    },
  ];
}

// ---------------------------------------------------------------------------
// Local transcript, runner.log, /tmp, and machine health helpers

/** Resolves a conversation's transcript file on this machine without spawning shells. */
export async function resolveLocalTranscript(
  conversation: Conversation | null,
  env: Env,
): Promise<string | null> {
  if (!conversation) return null;
  if (conversation.kind === "path") {
    return (await pathExists(conversation.value)) ? conversation.value : null;
  }
  const id = conversation.value;
  if (!id || id.includes("/") || id.includes("..")) return null;
  const home = env.HOME || homedir();
  const rel = DEFAULT_CONFIG_REL[conversation.agent as Harness];
  const folder = conversation.configDir?.startsWith("/")
    ? conversation.configDir
    : rel
      ? join(home, rel)
      : null;
  if (!folder) return null;

  switch (conversation.agent) {
    case "claude":
      return newestByMtime(await globFiles(folder, [`projects/*/${id}.jsonl`]));
    case "codex": {
      const files = await globFiles(folder, [
        `sessions/*/*/*/rollout-*-${id}.jsonl`,
        `sessions/*/*/*/rollout-*-${id}_*.jsonl`,
        `archived_sessions/rollout-*-${id}.jsonl`,
        `archived_sessions/rollout-*-${id}_*.jsonl`,
      ]);
      files.sort((a, b) => basename(b).localeCompare(basename(a)));
      return files[0] ?? null;
    }
    case "antigravity": {
      const candidates = [
        join(
          folder,
          "brain",
          id,
          ".system_generated",
          "logs",
          "transcript_full.jsonl",
        ),
        join(
          folder,
          "brain",
          id,
          ".system_generated",
          "logs",
          "transcript.jsonl",
        ),
        join(
          folder,
          "antigravity-cli",
          "brain",
          id,
          ".system_generated",
          "logs",
          "transcript_full.jsonl",
        ),
        join(
          folder,
          "antigravity-cli",
          "brain",
          id,
          ".system_generated",
          "logs",
          "transcript.jsonl",
        ),
      ];
      const existing: string[] = [];
      for (const p of candidates) {
        if (await pathExists(p)) existing.push(p);
      }
      return newestByMtime(existing);
    }
    case "pi":
      return newestByMtime(
        await globFiles(folder, [`sessions/*/*_${id}.jsonl`]),
      );
    default:
      return null;
  }
}

async function globFiles(cwd: string, patterns: string[]): Promise<string[]> {
  if (!(await pathExists(cwd))) return [];
  const out: string[] = [];
  for (const pattern of patterns) {
    const glob = new Bun.Glob(pattern);
    try {
      for await (const match of glob.scan({ cwd, absolute: true })) {
        out.push(match);
      }
    } catch {
      // Missing subdir or unreadable folder.
    }
  }
  return out;
}

async function newestByMtime(files: string[]): Promise<string | null> {
  if (files.length === 0) return null;
  if (files.length === 1) return files[0] ?? null;
  const withTime = await Promise.all(
    files.map(async (file) => ({
      file,
      mtime: (await stat(file).catch(() => null))?.mtimeMs ?? 0,
    })),
  );
  withTime.sort((a, b) => b.mtime - a.mtime);
  return withTime[0]?.file ?? null;
}

async function readTailJsonl(
  file: string,
  maxBytes: number,
): Promise<{ parsed: unknown[]; rawLines: string[]; truncatedTail: boolean }> {
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    handle = await open(file, "r");
    const info = await handle.stat();
    const start = Math.max(0, info.size - maxBytes);
    const length = info.size - start;
    if (length <= 0) return { parsed: [], rawLines: [], truncatedTail: false };
    const buf = Buffer.allocUnsafe(length);
    const { bytesRead } = await handle.read(buf, 0, length, start);
    let text = buf.subarray(0, bytesRead).toString("utf8");
    if (start > 0) {
      const nl = text.indexOf("\n");
      text = nl >= 0 ? text.slice(nl + 1) : "";
    }
    const rawLines = text
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
    const parsed: unknown[] = [];
    let truncatedTail = false;
    rawLines.forEach((line, idx) => {
      try {
        parsed.push(JSON.parse(line));
      } catch {
        if (idx === rawLines.length - 1) truncatedTail = true;
      }
    });
    return { parsed, rawLines, truncatedTail };
  } catch {
    return { parsed: [], rawLines: [], truncatedTail: false };
  } finally {
    await handle?.close().catch(() => {});
  }
}

const LOG_TS = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)\s+(.*)$/;
const LOG_BENIGN =
  /^(?:holder:\s+\d+\s+holds the agent\b|(?:runner|logic):\s+(?:started|attached|reloaded)\b|codex:\s+\S+\s+INFO\s|codex:\s+\S+\s+ERROR\s+codex_app_server:\s+Codex could not find bubblewrap on PATH\b)/;
const LOG_ERROR =
  /\b(error|failed|fail|crash|killed|terminated|timeout|enoent|eacces|sigkill|sigterm|panic|exception)\b/i;

/** Reads runner.log lines since `sinceMs` that indicate errors or unexpected exits. */
export async function readRunnerErrors(
  logFile: string,
  sinceMs: number,
  agentId?: string,
): Promise<string[]> {
  const text = await readFile(logFile, "utf8").catch(() => null);
  if (!text) return [];
  const matches: string[] = [];
  for (const line of text.split("\n")) {
    const raw = stripVTControlCharacters(line);
    const m = LOG_TS.exec(raw);
    if (!m?.[1] || !m[2]) continue;
    const at = Date.parse(m[1]);
    if (!Number.isFinite(at) || at < sinceMs) continue;
    if (LOG_BENIGN.test(m[2])) continue;
    const body = agentId ? m[2].replaceAll(agentId, "<agent>") : m[2];
    if (LOG_ERROR.test(body)) matches.push(clip(raw.trim(), 160));
  }
  return matches.slice(-MAX_LOG_ERRORS);
}

const TMP_PATH = /\/tmp\/[A-Za-z0-9._/@+-]+/g;
const CLAUDE_INTERNAL_TMP = /^\/tmp\/claude-\d+\//;

/** Extracts `/tmp/*` paths referenced in recent transcript lines and checks whether they exist. */
export async function checkTmpPaths(
  rawLines: readonly string[],
): Promise<TmpPathCheck[]> {
  const seen = new Set<string>();
  for (const line of rawLines) {
    for (const m of line.matchAll(TMP_PATH)) {
      const cleaned = m[0].replace(/[.,;:'")\]}>\\]+$/, "");
      if (
        cleaned.length > "/tmp/".length &&
        !CLAUDE_INTERNAL_TMP.test(cleaned)
      ) {
        seen.add(cleaned);
      }
      if (seen.size >= MAX_TMP_PATHS) break;
    }
    if (seen.size >= MAX_TMP_PATHS) break;
  }
  const paths = [...seen];
  return Promise.all(
    paths.map(async (path) => ({ path, exists: await pathExists(path) })),
  );
}

async function readMachineHealth(
  env: Env,
  now: number,
): Promise<MachineHealth> {
  const id = bootId(env);
  const bootAt = await readBootTime(now);
  const tmp = readTmpPersistence();
  const failedUnits = readFailedUnits(env);
  return { bootId: id, bootAt, tmp, failedUnits };
}

async function readBootTime(now: number): Promise<string | null> {
  if (process.platform === "linux") {
    const statText = await readFile("/proc/stat", "utf8").catch(() => "");
    const btime = /^btime\s+(\d+)/m.exec(statText)?.[1];
    if (btime) return new Date(Number(btime) * 1000).toISOString();
  }
  if (process.platform === "darwin") {
    const out = Bun.spawnSync([
      "/usr/sbin/sysctl",
      "-n",
      "kern.boottime",
    ]).stdout.toString();
    const sec = /sec\s*=\s*(\d+)/.exec(out)?.[1];
    if (sec) return new Date(Number(sec) * 1000).toISOString();
  }
  const up = uptime();
  return Number.isFinite(up) ? new Date(now - up * 1000).toISOString() : null;
}

function readTmpPersistence(): MachineHealth["tmp"] {
  if (process.platform === "linux") {
    const proc = Bun.spawnSync(["findmnt", "-n", "-o", "FSTYPE", "/tmp"]);
    const fstype = proc.stdout.toString().trim();
    if (proc.exitCode === 0 && fstype) {
      const persistent = fstype !== "tmpfs" && fstype !== "ramfs";
      return { fstype, persistent };
    }
    const df = Bun.spawnSync(["df", "-T", "/tmp"]).stdout.toString().trim();
    const line = df.split("\n")[1];
    const col = line?.trim().split(/\s+/)[1];
    if (col) {
      return {
        fstype: col,
        persistent: col !== "tmpfs" && col !== "ramfs",
      };
    }
    return { fstype: "unknown", persistent: null };
  }
  if (process.platform === "darwin") {
    return {
      fstype: "apfs",
      persistent: false,
      note: "macOS clears /private/tmp on reboot",
    };
  }
  return { fstype: "unknown", persistent: null };
}

function readFailedUnits(env: Env): string[] {
  if (process.platform === "linux") {
    const bin = Bun.which("systemctl", { PATH: env.PATH ?? "" });
    if (!bin) return [];
    const proc = Bun.spawnSync(
      [bin, "--user", "--failed", "--no-legend", "--plain"],
      { env },
    );
    if (proc.exitCode !== 0) return [];
    return proc.stdout
      .toString()
      .split("\n")
      .map((l) => l.trim().split(/\s+/)[0] ?? "")
      .filter(Boolean);
  }
  return [];
}

async function pathExists(path: string): Promise<boolean> {
  return (await stat(path).catch(() => null)) !== null;
}

function clip(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
}

// ---------------------------------------------------------------------------
// Markdown formatter

export function formatInterruptedMarkdown(report: InterruptedReport): string {
  const lines: string[] = [];
  const tmpDesc =
    report.machine.tmp.persistent === true
      ? `${report.machine.tmp.fstype} (persistent)`
      : report.machine.tmp.persistent === false
        ? `${report.machine.tmp.fstype} (ephemeral — cleared on reboot)`
        : report.machine.tmp.fstype;

  lines.push(`# Post-reboot scan: session \`${report.session}\``);
  lines.push("");
  lines.push(
    `- **Boot:** ${report.machine.bootAt ?? "unknown"} (\`${report.machine.bootId || "unknown"}\`)`,
  );
  lines.push(`- **Scan window since:** ${report.since}`);
  lines.push(
    `- **/tmp:** ${tmpDesc}${report.machine.tmp.note ? ` — ${report.machine.tmp.note}` : ""}`,
  );
  lines.push(
    `- **Failed user units:** ${report.machine.failedUnits.length ? report.machine.failedUnits.join(", ") : "none"}`,
  );
  lines.push(
    `- **Agents:** ${report.scanned} live scanned (including subagents), ${report.interrupted.length} interrupted, ${report.closed.length} closed since window, ${report.unreadable.length} unreadable`,
  );

  if (report.unreadable.length > 0) {
    lines.push("", "## Unreadable records");
    for (const u of report.unreadable) {
      lines.push(`- \`${u.id}\`: ${u.reason}`);
    }
  }

  if (report.closed.length > 0) {
    lines.push("", "## Closed / failed-to-resume since window");
    for (const c of report.closed) {
      const parent = c.parent ? ` (child of \`${c.parent}\`)` : "";
      const cut = c.turn
        ? ` [cut mid-turn${c.call ? `: ${c.call.tool} ${c.call.title}` : ""}]`
        : "";
      lines.push(
        `- \`${c.id}\` (${c.name}, ${c.harness}, workspace ${c.workspace.name})${parent} — ${c.by}: ${c.reason} at ${c.closedAt}${cut}`,
      );
    }
  }

  if (report.interrupted.length === 0) {
    lines.push("", "No interrupted live agents found.");
    return lines.join("\n");
  }

  const byId = new Map(report.interrupted.map((a) => [a.id, a]));
  lines.push("", "## Interrupted live agents (bottom-up resume order)");
  let currentTier = -1;
  for (const step of report.resumeOrder) {
    if (step.tier !== currentTier) {
      currentTier = step.tier;
      lines.push(
        "",
        currentTier === 0
          ? "### Tier 0 — standalone & leaf workers (prompt first)"
          : `### Tier ${currentTier} — parents / coordinators (prompt after tier ${currentTier - 1})`,
      );
    }
    const a = byId.get(step.id);
    if (!a) continue;
    const parent = a.parent ? `, parent \`${a.parent}\`` : "";
    const kids = step.children.length
      ? `, interrupted children: ${step.children.map((c) => `\`${c}\``).join(", ")}`
      : "";
    lines.push(
      `- **\`${a.id}\`** (${a.name}, ${a.harness}, workspace ${a.workspace.name}${parent}${kids})`,
    );
    lines.push(
      `  - cwd: \`${a.cwd}\`${a.cwdExists ? "" : " **(MISSING)**"} · activity: ${a.activity} · turns: ${a.turns}`,
    );
    for (const s of a.signals) {
      lines.push(`  - [${s.kind}] ${s.detail}`);
    }
    if (a.tmpPaths.length > 0) {
      const missing = a.tmpPaths.filter((p) => !p.exists).map((p) => p.path);
      const present = a.tmpPaths.filter((p) => p.exists).map((p) => p.path);
      if (missing.length > 0) {
        lines.push(
          `  - /tmp missing: ${missing.map((p) => `\`${p}\``).join(", ")}`,
        );
      }
      if (present.length > 0) {
        lines.push(
          `  - /tmp present: ${present.map((p) => `\`${p}\``).join(", ")}`,
        );
      }
    }
  }

  return lines.join("\n");
}
