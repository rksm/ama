// Messages to Robert (ROUTINES.org, "Messages", step 7). The machine that
// runs a routine sends them itself, through one Telegram bot and one chat
// (D5), so they also come while no dashboard server runs. This is the
// tick's `tell` and `digest` (seams.ts).
//
// Where a message goes:
// - a question of a run, a script change that waits for Robert, and an
//   urgent event's title go out at once, past the limit (P15, D32)
// - a run's `ama routine tell` follows its routine's `tell:`: at once, or
//   into the digest; it tells once per key and routine
// - a failed run, a broken routine, and one that works again go out at once
// - beyond the machine's messages per day, a message goes into the digest
// - without a bot, a message only goes into the log book, marked not sent
//
// Every message goes through the machine's journal, .messages/journal.jsonl
// in the session's routines folder, under its lock: first a line with where
// the message goes, and for a send a line with the result after it. A send
// without a result, which only a crash leaves, is unknown, and ama never
// sends it again (F15). The routine's log book gets the message's entry
// once its fate is known. The journal is the one home of the limit's count,
// the keys, and the digests' times.
//
// The digest goes once per day and machine, at the earliest `tell: digest
// HH:MM` of the routines that are on, else at 18:00, when there is
// something to tell: what each routine did since the last digest, what
// still waits for Robert, the runs' cost, and the messages that waited.

import { readFile } from "node:fs/promises";
import { homedir, hostname } from "node:os";
import { join } from "node:path";
import {
  type Config,
  DEFAULT_CONFIG,
  readConfig,
} from "../../server/config.ts";
import { errorMessage } from "../../shared/errors.ts";
import {
  type Delivery,
  dayOf,
  type LogEntry,
  type RoutineRun,
  runAgentId,
  type TellReason,
} from "../../view/routines.ts";
import { conversationAddress } from "../../view/view.ts";
import { configFile, type Env } from "../paths.ts";
import { listRoutines, readRoutine, routineDir } from "./files.ts";
import type { RoutineContext } from "./seams.ts";
import {
  addLines,
  addLog,
  LOG,
  readLines,
  readRoutineRecord,
  readRuns,
  routineStateDir,
  routinesStateDir,
  withLock,
} from "./store.ts";

/** Sends one text to Robert's chat. Throws when it did not go out. */
export type Send = (text: string) => Promise<void>;

/** What the messages need of the machine: its settings, and its send, or null without a bot. */
export interface Post {
  settings: Config["routines"];
  send: Send | null;
}

/** A message to Robert, as the tick hands it over. */
export interface Message {
  why: TellReason;
  text: string;
  run: number | null;
  /** A run's `ama routine tell` names a key, which tells once. */
  key?: string;
}

/** The kinds that always come through, past the limit and past `tell: digest` (P15, D32). */
const AT_ONCE: readonly TellReason[] = ["needs-you", "change", "urgent"];
/** The digest's time when no routine names one. */
const DEFAULT_DIGEST = "18:00";
/** Telegram takes 4,096 characters a message. */
const MOST_CHARACTERS = 4000;
const DAY = 24 * 60 * 60_000;

/** One line of the journal: where a message goes, or the result of a send. */
type JournalLine =
  | {
      id: string;
      at: number;
      /** Null for the digest, which is the machine's. */
      routine: string | null;
      why: TellReason | "digest";
      text: string;
      run: number | null;
      key: string | null;
      to: "chat" | "digest" | "none";
    }
  | {
      id: string;
      at: number;
      result: "sent" | "failed" | "unknown";
      error?: string;
    };
type Decision = Extract<JournalLine, { to: string }>;

const JOURNAL = "journal.jsonl";
const journalDir = (session: string, env: Env) =>
  join(routinesStateDir(session, env), ".messages");

/** The machine's post from its config.yaml's section routines. */
export function machinePost(session: string, env: Env): Post {
  // A test's session never reaches Telegram, whatever config it reads.
  if (session.startsWith("ama-test-"))
    return { settings: DEFAULT_CONFIG.routines, send: null };
  const file = configFile(env);
  let settings: Config["routines"];
  try {
    settings = readConfig(file).routines;
  } catch (err) {
    // A config that does not parse fails the send, and nothing else.
    const error = `${file}: ${errorMessage(err)}`;
    return {
      settings: DEFAULT_CONFIG.routines,
      send: async () => {
        throw new Error(error);
      },
    };
  }
  const { tokenFile, chat } = settings.telegram;
  if (tokenFile === null || chat === null) return { settings, send: null };
  return { settings, send: (text) => sendTelegram(tokenFile, chat, text, env) };
}

/** Tells Robert a message about a routine, as the top of this file says. */
export async function tellRobert(
  ctx: RoutineContext,
  message: Message,
  post: Post = machinePost(ctx.session, ctx.env),
  now = Date.now(),
): Promise<void> {
  const { settings } = await readRoutine(ctx.folder);
  const dir = journalDir(ctx.session, ctx.env);
  await withLock(dir, async () => {
    const lines = await readLines<JournalLine>(dir, JOURNAL);
    await settleUnknown(ctx.session, ctx.env, lines, now);
    const decisions = lines.filter(isDecision);
    if (
      message.key !== undefined &&
      decisions.some((d) => d.routine === ctx.name && d.key === message.key)
    )
      return;
    const atOnce = AT_ONCE.includes(message.why);
    const sentToday = decisions.filter(
      (d) => d.to === "chat" && countsToLimit(d) && dayOf(d.at) === dayOf(now),
    ).length;
    const to =
      (message.why === "tell" && settings?.tell.at === "digest") ||
      (!atOnce && sentToday >= post.settings.messagesPerDay)
        ? "digest"
        : post.send
          ? "chat"
          : "none";
    const decision: Decision = {
      id: crypto.randomUUID(),
      at: now,
      routine: ctx.name,
      why: message.why,
      text: message.text,
      run: message.run,
      key: message.key ?? null,
      to,
    };
    await addLines(dir, JOURNAL, [decision]);
    if (to !== "chat" || !post.send) {
      await logTold(
        ctx.state,
        decision,
        to === "digest" ? "digest" : "not-sent",
      );
      return;
    }
    const text = withLink(
      message.why === "tell" ? `${ctx.name}: ${message.text}` : message.text,
      routineLink(post.settings.dashboard, ctx.name, message),
    );
    const error = await post.send(text).then(
      () => null,
      (err) => errorMessage(err),
    );
    await addLines(dir, JOURNAL, [
      error === null
        ? { id: decision.id, at: Date.now(), result: "sent" }
        : { id: decision.id, at: Date.now(), result: "failed", error },
    ]);
    await logTold(
      ctx.state,
      decision,
      error === null ? "sent" : "failed",
      error ?? undefined,
    );
  });
}

/** The machine's place for the digest: its session, its repo, and its environment. */
export interface DigestMachine {
  session: string;
  repo: string;
  env: Env;
}

/** Sends the day's digest when it is due, as the top of this file says. */
export async function sendDigest(
  m: DigestMachine,
  post: Post = machinePost(m.session, m.env),
  now = Date.now(),
): Promise<void> {
  const routines: { name: string; state: string }[] = [];
  let time = "";
  for (const name of await listRoutines(m.repo)) {
    const state = routineStateDir(m.session, name, m.env);
    if (!(await readRoutineRecord(state))) continue;
    routines.push({ name, state });
    const { settings } = await readRoutine(routineDir(m.repo, name));
    const named = settings?.tell.at === "digest" ? settings.tell.time : "";
    if (named && (!time || named < time)) time = named;
  }
  if (routines.length === 0 || clockOf(now) < (time || DEFAULT_DIGEST)) return;

  const dir = journalDir(m.session, m.env);
  await withLock(dir, async () => {
    const lines = await readLines<JournalLine>(dir, JOURNAL);
    await settleUnknown(m.session, m.env, lines, now);
    const decisions = lines.filter(isDecision);
    const last = decisions.findLast((d) => d.why === "digest");
    if (last && dayOf(last.at) === dayOf(now)) return;
    const from = last?.at ?? now - DAY;
    const held = decisions.filter((d) => d.to === "digest" && d.at >= from);
    const text = await digestText(routines, held, from);
    const decision: Decision = {
      id: crypto.randomUUID(),
      at: now,
      routine: null,
      why: "digest",
      text: text ?? "",
      run: null,
      key: null,
      // A day with nothing to tell still counts as the day's digest, so the
      // next one starts from here.
      to: text !== null && post.send ? "chat" : "none",
    };
    await addLines(dir, JOURNAL, [decision]);
    if (decision.to !== "chat" || !post.send) return;
    const link =
      post.settings.dashboard && `${post.settings.dashboard}/routines/log`;
    const error = await post.send(withLink(decision.text, link)).then(
      () => null,
      (err) => errorMessage(err),
    );
    await addLines(dir, JOURNAL, [
      error === null
        ? { id: decision.id, at: Date.now(), result: "sent" }
        : { id: decision.id, at: Date.now(), result: "failed", error },
    ]);
    if (error !== null) console.error(`the routines' digest: ${error}`);
  });
}

/**
 * The digest's text, or null when no routine has anything to tell: no run
 * ended, no message waited, and nothing waits for Robert.
 */
async function digestText(
  routines: { name: string; state: string }[],
  held: Decision[],
  from: number,
): Promise<string | null> {
  const lines = [
    `Routines on ${hostname()}, since ${dayOf(from)} ${clockOf(from)}`,
  ];
  const waits: string[] = [];
  let dollars = 0;
  let unpriced = 0;
  let any = false;
  for (const { name, state } of routines) {
    const record = await readRoutineRecord(state);
    const recent = await readRuns(state, 200);
    const runs = recent.filter((r) => r.endedAt !== null && r.endedAt >= from);
    const open = recent.filter(
      (r) => r.n === record?.openRun && r.verdict === "needs-you",
    );
    const log = (await readLines<LogEntry>(state, LOG, 500)).filter(
      (e) => e.at >= from && (e.kind === "asks" || e.kind === "unknown"),
    );
    const told = held.filter((d) => d.routine === name);
    for (const r of open)
      waits.push(`- ${name} run ${r.n} asks: ${r.line ?? ""}`.trim());
    for (const e of log) {
      if (e.kind === "asks")
        waits.push(`- ${name} asks to change ${e.file}: ${e.reason}`);
      if (e.kind === "unknown")
        waits.push(`- ${name} run ${e.run}: check "${e.key}", a crash cut it`);
    }
    if (
      runs.length === 0 &&
      told.length === 0 &&
      open.length === 0 &&
      log.length === 0
    )
      continue;
    any = true;
    lines.push(`${name}: ${runCounts(runs)}`);
    for (const r of runs.filter((r) => r.verdict === "done").slice(-5))
      lines.push(`- done: ${r.line ?? ""}`);
    for (const d of told) lines.push(`- ${d.text}`);
    for (const r of runs) {
      if (r.dollars === null) unpriced++;
      else dollars += r.dollars;
    }
  }
  if (!any) return null;
  if (waits.length > 0) lines.push("Waits for you:", ...waits);
  lines.push(
    `Cost: $${dollars.toFixed(2)}${unpriced > 0 ? `, and ${unpriced} run${unpriced === 1 ? "" : "s"} without a cost yet` : ""}`,
  );
  return lines.join("\n");
}

/** "no run", or "3 runs (2 quiet, 1 done)". */
function runCounts(runs: RoutineRun[]): string {
  if (runs.length === 0) return "no run";
  const by = new Map<string, number>();
  for (const r of runs)
    by.set(r.verdict ?? "", (by.get(r.verdict ?? "") ?? 0) + 1);
  const parts = [...by].map(([verdict, n]) => `${n} ${verdict}`);
  return `${runs.length} run${runs.length === 1 ? "" : "s"} (${parts.join(", ")})`;
}

/**
 * Marks each send of the journal without a result as unknown, in the
 * journal and in its routine's log book. The caller holds the journal's
 * lock, so no send runs meanwhile: such a line is a crash's.
 */
async function settleUnknown(
  session: string,
  env: Env,
  lines: JournalLine[],
  now: number,
): Promise<void> {
  const settled = new Set(lines.filter((l) => !isDecision(l)).map((l) => l.id));
  const cut = lines.filter(
    (l): l is Decision =>
      isDecision(l) && l.to === "chat" && !settled.has(l.id),
  );
  if (cut.length === 0) return;
  await addLines(
    journalDir(session, env),
    JOURNAL,
    cut.map((d) => ({ id: d.id, at: now, result: "unknown" })),
  );
  for (const d of cut) {
    if (d.routine !== null)
      await logTold(routineStateDir(session, d.routine, env), d, "unknown");
  }
}

function logTold(
  state: string,
  d: Decision,
  delivery: Delivery,
  error?: string,
): Promise<void> {
  if (d.routine === null || d.why === "digest") return Promise.resolve();
  return addLog(state, [
    {
      at: d.at,
      routine: d.routine,
      kind: "told",
      why: d.why,
      text: d.text,
      run: d.run,
      delivery,
      ...(error !== undefined && { error }),
    },
  ]);
}

const isDecision = (l: JournalLine): l is Decision => "to" in l;
const countsToLimit = (d: Decision) =>
  d.why !== "digest" && !AT_ONCE.includes(d.why);

/**
 * The page that a message links to on the dashboard (P23): a run's
 * conversation for its question, which keeps it open, else the routine's
 * page. The paths are the pages' (routineAddress in
 * src/page/routines-text.ts on the branch routines-pages). The dashboard
 * names this machine by its host name, as main.ts does, and the machines of
 * its config.yaml by their labels.
 * lessismore: takes the host's name as the machine's label, as Robert's
 * config.yaml names his machines. Revisit when a label differs.
 */
export function routineLink(
  dashboard: string | null,
  routine: string,
  message: { why: TellReason; run: number | null },
): string | null {
  if (dashboard === null) return null;
  const machine = hostname();
  if (message.why === "needs-you" && message.run !== null)
    return (
      dashboard + conversationAddress(machine, runAgentId(routine, message.run))
    );
  return `${dashboard}/routines/${encodeURIComponent(machine)}/${encodeURIComponent(routine)}`;
}

function withLink(text: string, link: string | null): string {
  const body =
    text.length > MOST_CHARACTERS ? `${text.slice(0, MOST_CHARACTERS)}…` : text;
  return link ? `${body}\n${link}` : body;
}

/** The local time of day as HH:MM, which compares as text. */
function clockOf(time: number): string {
  const d = new Date(time);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

/** Sends one text through the Telegram Bot API's sendMessage. */
async function sendTelegram(
  tokenFile: string,
  chat: string,
  text: string,
  env: Env,
): Promise<void> {
  const file = tokenFile.startsWith("~/")
    ? join(env.HOME || homedir(), tokenFile.slice(2))
    : tokenFile;
  const token = (await readFile(file, "utf8")).trim();
  if (!/^\d+:[\w-]+$/.test(token))
    throw new Error(`${tokenFile} holds no bot token`);
  let res: Response;
  try {
    res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        chat_id: chat,
        text,
        link_preview_options: { is_disabled: true },
      }),
      signal: AbortSignal.timeout(20_000),
    });
  } catch (err) {
    // The address holds the token, which no error may carry into a log.
    throw new Error(
      `no answer from Telegram: ${errorMessage(err).replaceAll(token, "…")}`,
    );
  }
  const body = (await res.json().catch(() => null)) as {
    ok?: boolean;
    description?: string;
  } | null;
  if (!res.ok || !body?.ok)
    throw new Error(
      `Telegram answered ${res.status}: ${body?.description ?? res.statusText}`,
    );
}
