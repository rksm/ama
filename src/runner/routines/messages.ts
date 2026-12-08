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
// A run's text may hold a small subset of Markdown, which goes to Telegram
// as the spans of src/view/rich-text.ts. When Telegram refuses a message
// with spans, it goes once more as plain text.
//
// Every message goes through the machine's journal, .messages/journal.jsonl
// in the session's routines folder, under its lock: first a line with where
// the message goes, and for a send a line with the result after it. A send
// without a result, which only a crash leaves, is unknown, and ama never
// sends it again (F15). The routine's log book gets the message's entry
// once its fate is known: the journal is the truth, and a crash between
// the two can lose a log-book entry. The journal is the one home of the
// limit's count, the keys, and the digests' times. A send that failed goes
// into the next digest, and is not sent again: a timeout may have reached
// Telegram.
// lessismore: reads the whole journal for each message, and at each tick
// after the digest's time. Revisit when the journal passes a few MB.
//
// The digest goes once per day and machine, at the earliest `tell: digest
// HH:MM` of the routines that are on, each in its routine's `tz:`, else at
// 18:00 on the machine's clock, when there is
// something to tell: what each routine did since the last digest, what
// still waits for Robert, the runs' cost, and the messages that waited.

import { readFile } from "node:fs/promises";
import { homedir, hostname } from "node:os";
import { dirname, join as joinPath } from "node:path";
import {
  type Config,
  DEFAULT_CONFIG,
  readConfig,
} from "../../server/config.ts";
import { errorMessage } from "../../shared/errors.ts";
import {
  cut,
  join,
  opensWithBlock,
  plain,
  type RichText,
  spelledOut,
  toldText,
} from "../../view/rich-text.ts";
import {
  type Delivery,
  dayOf,
  isPaused,
  isSilent,
  type LogEntry,
  logAddress,
  type Named,
  type RoutineRun,
  routineAddress,
  runAgentId,
  type TellReason,
  wasNamed,
} from "../../view/routines.ts";
import { conversationAddress } from "../../view/view.ts";
import { configFile, type Env } from "../paths.ts";
import { readRoutineAtHead } from "./files.ts";
import { digestAt } from "./schedule.ts";
import type { RoutineContext } from "./seams.ts";
import {
  addLines,
  addLog,
  LOG,
  listRecords,
  readLines,
  readRoutineRecord,
  readRuns,
  recordDirOf,
  routineStateDir,
  routinesStateDir,
  withLock,
} from "./store.ts";

/**
 * Sends one message to Robert's chat. Throws when it did not go out, and
 * Refused when Telegram read the message and refused it.
 */
export type Send = (message: RichText) => Promise<void>;

/** Telegram's answer 400, Bad Request, such as for spans it cannot take. */
export class Refused extends Error {}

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
const AT_ONCE: readonly TellReason[] = [
  "needs-you",
  "change",
  "urgent",
  "unknown",
];
/** The digest's time when no routine names one. */
const DEFAULT_DIGEST = "18:00";
/** Telegram takes 4,096 characters a message, which it counts in UTF-16 units. */
const MOST_CHARACTERS = 4096;
const DAY = 24 * 60 * 60_000;
/** The farthest back a digest reaches, so that one Telegram refuses for good does not block the next. */
const MOST_DAYS = 7;

/** One line of the journal: where a message goes, or the result of a send. */
export type JournalLine =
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
  joinPath(routinesStateDir(session, env), ".messages");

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
  return {
    settings,
    send: (message) => sendTelegram(tokenFile, chat, message, env),
  };
}

/** Tells Robert a message about a routine, as the top of this file says. */
export async function tellRobert(
  ctx: RoutineContext,
  message: Message,
  post: Post = machinePost(ctx.session, ctx.env),
  now = Date.now(),
): Promise<void> {
  const dir = journalDir(ctx.session, ctx.env);
  await withLock(dir, async () => {
    const lines = await readLines<JournalLine>(dir, JOURNAL);
    await settleUnknown(ctx.session, ctx.env, lines, now);
    const decisions = lines.filter(isDecision);
    const failed = failedSends(lines);
    const record = await readRoutineRecord(ctx.state);
    // The routine's names over time: a key that it used under a former
    // name counts as used.
    const own: Named = {
      ...record,
      name: ctx.name,
    };
    // A run fails once, also when the tick takes it again after a crash.
    // The callers key a question and a change by what caused it.
    const key =
      message.key ??
      (message.why === "failed" && message.run !== null
        ? `failed r${message.run}`
        : null);
    if (
      key !== null &&
      decisions.some(
        (d) =>
          d.key === key && d.routine !== null && wasNamed(own, d.routine, d.at),
      )
    )
      return;
    // As the tick reads the settings: as of the repo's last commit (P27), so
    // that a run cannot move its own tells out of the digest. Only after the
    // key, since a soft routine's tick asks each minute (tick.ts).
    const { settings } = await readRoutineAtHead(
      dirname(ctx.folder),
      ctx.name,
      ctx.env,
    );
    const atOnce = AT_ONCE.includes(message.why);
    const sentToday = decisions.filter(
      (d) =>
        d.to === "chat" &&
        !failed.has(d.id) &&
        countsToLimit(d) &&
        dayOf(d.at) === dayOf(now),
    ).length;
    const silenced = isSilent(record, now) || isPaused(record, now);
    const to = silenced
      ? "none"
      : (message.why === "tell" && settings?.tell.at === "digest") ||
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
      key,
      to,
    };
    await addLines(dir, JOURNAL, [decision]);
    if (to !== "chat" || !post.send) {
      await logTold(
        ctx.state,
        decision,
        silenced ? "silenced" : to === "digest" ? "digest" : "not-sent",
      );
      return;
    }
    // A run's text may open with a heading, which keeps a line of its own.
    const body = toldText(message.why, message.text);
    const named =
      message.why === "tell"
        ? join([
            plain(`${ctx.name}:${opensWithBlock(message.text) ? "\n" : " "}`),
            body,
          ])
        : body;
    const error = await deliver(
      post.send,
      withLink(named, routineLink(post.settings.dashboard, own, message)),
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

/**
 * The routine's lines of the machine's journal, for its move to another
 * machine (machine-move.ts): its messages under each of its names, and
 * their results, so that its keys there tell nothing twice. A message that
 * this machine's digest told already, held or failed, comes as one that
 * no digest tells, without its result.
 */
export async function journalOf(
  session: string,
  env: Env,
  own: Named,
): Promise<JournalLine[]> {
  const dir = journalDir(session, env);
  return withLock(dir, async () => {
    const lines = await readLines<JournalLine>(dir, JOURNAL);
    const decisions = lines.filter(isDecision);
    const failed = failedSends(lines);
    const ids = new Set(
      decisions
        .filter((d) => d.routine !== null && wasNamed(own, d.routine, d.at))
        .map((d) => d.id),
    );
    const told = new Set(
      decisions
        .slice(0, digestedUntil(decisions, failed))
        .filter((d) => d.to === "digest" || failed.has(d.id))
        .map((d) => d.id),
    );
    return lines.flatMap((l) =>
      !ids.has(l.id)
        ? []
        : !told.has(l.id)
          ? [l]
          : isDecision(l)
            ? [{ ...l, to: "none" as const }]
            : [],
    );
  });
}

/**
 * Adds a moved routine's journal lines (journalOf) at the end of this
 * machine's journal, each once, so that this machine's next digest tells
 * those that no digest told yet. Throws for a line that is no journal
 * line, before it writes.
 */
export async function addJournal(
  session: string,
  env: Env,
  moved: unknown[],
): Promise<void> {
  for (const line of moved)
    if (!isJournalLine(line))
      throw new Error(`no line of a journal: ${JSON.stringify(line)}`);
  const dir = journalDir(session, env);
  await withLock(dir, async () => {
    const lines = await readLines<JournalLine>(dir, JOURNAL);
    const known = new Set(lines.map((l) => JSON.stringify(l)));
    const added = (moved as JournalLine[]).filter(
      (l) => !known.has(JSON.stringify(l)),
    );
    if (added.length > 0) await addLines(dir, JOURNAL, added);
  });
}

/** Whether a moved line is a journal's line, as far as the journal's readers need. */
export function isJournalLine(v: unknown): v is JournalLine {
  if (typeof v !== "object" || v === null) return false;
  const l = v as Record<string, unknown>;
  if (typeof l.id !== "string" || !Number.isFinite(l.at)) return false;
  if ("result" in l)
    return ["sent", "failed", "unknown"].includes(l.result as string);
  return (
    ["chat", "digest", "none"].includes(l.to as string) &&
    (l.routine === null || typeof l.routine === "string") &&
    typeof l.why === "string" &&
    typeof l.text === "string" &&
    (l.key === null || typeof l.key === "string") &&
    (l.run === null || Number.isSafeInteger(l.run))
  );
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
  // The earliest digest time today of the routines that name one, and
  // whether one names one: then 18:00 does not hold.
  let at: number | null = null;
  let named = false;
  for (const name of await listRecords(m.session, m.env)) {
    const state = routineStateDir(m.session, name, m.env);
    const record = await readRoutineRecord(state);
    // Silent and paused routines send no external notifications, digests too.
    if (isSilent(record, now) || isPaused(record, now)) continue;
    routines.push({ name, state });
    // An ended routine's held messages still go, at the others' time.
    if (record?.ended) continue;
    // As the tick reads the settings: as of the repo's last commit (P27).
    const { settings } = await readRoutineAtHead(m.repo, name, m.env);
    if (settings?.tell.at !== "digest") continue;
    named = true;
    // In the routine's zone (S4).
    const time = digestAt(settings.tell.time, settings.tz, now);
    if (time !== null && (at === null || time < at)) at = time;
  }
  const due = named ? at : digestAt(DEFAULT_DIGEST, null, now);
  if (routines.length === 0 || due === null || now < due) return;

  const dir = journalDir(m.session, m.env);
  await withLock(dir, async () => {
    const lines = await readLines<JournalLine>(dir, JOURNAL);
    await settleUnknown(m.session, m.env, lines, now);
    const decisions = lines.filter(isDecision);
    const failed = failedSends(lines);
    const digests = decisions.filter((d) => d.why === "digest");
    // Once a day, also after a digest that failed or that a crash cut (F15).
    const newest = digests.at(-1);
    if (newest && dayOf(newest.at) === dayOf(now)) return;
    // From the last digest that went out or had nothing to tell, but at
    // most MOST_DAYS back. The held messages go by the journal's order,
    // and the runs by their time.
    const after = digestedUntil(decisions, failed);
    const last = decisions[after - 1];
    const from = Math.max(
      last?.at ?? (digests[0]?.at ?? now) - DAY,
      now - MOST_DAYS * DAY,
    );
    const held = decisions.slice(after).flatMap((d) =>
      d.at < now - MOST_DAYS * DAY || d.why === "digest" || d.routine === null
        ? []
        : d.to === "digest"
          ? [{ routine: d.routine, at: d.at, text: toldText(d.why, d.text) }]
          : failed.has(d.id)
            ? [
                {
                  routine: d.routine,
                  at: d.at,
                  text: join([
                    toldText(d.why, d.text),
                    plain(" (could not go out then)"),
                  ]),
                },
              ]
            : [],
    );
    const text = await digestText(routines, held, from);
    const decision: Decision = {
      id: crypto.randomUUID(),
      at: now,
      routine: null,
      why: "digest",
      text: text?.text ?? "",
      run: null,
      key: null,
      // A day with nothing to tell still counts as the day's digest, so the
      // next one starts from here.
      to: text !== null && post.send ? "chat" : "none",
    };
    await addLines(dir, JOURNAL, [decision]);
    if (text === null || decision.to !== "chat" || !post.send) return;
    const link =
      post.settings.dashboard && post.settings.dashboard + logAddress(null);
    const error = await deliver(post.send, withLink(text, link));
    await addLines(dir, JOURNAL, [
      error === null
        ? { id: decision.id, at: Date.now(), result: "sent" }
        : { id: decision.id, at: Date.now(), result: "failed", error },
    ]);
    // lessismore: a failed digest shows only in the tick's log; the next
    // digest carries what it held. Revisit when the pages show the digests.
    if (error !== null) console.error(`the routines' digest: ${error}`);
  });
}

/**
 * The digest's text, or null when no routine has anything to tell: no run
 * ended, no message waited, and nothing waits for Robert.
 */
async function digestText(
  routines: { name: string; state: string }[],
  held: { routine: string; at: number; text: RichText }[],
  from: number,
): Promise<RichText | null> {
  const lines: RichText[] = [];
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
    // lessismore: a script change waits only in the digest after its
    // request, answered or not. Revisit when step 6 keeps the changes' state.
    const log = (await readLines<LogEntry>(state, LOG, 500)).filter(
      (e) => e.at >= from && (e.kind === "asks" || e.kind === "unknown"),
    );
    // A message held under a former name is the routine's too.
    const named: Named = { ...record, name };
    const told = held.filter((h) => wasNamed(named, h.routine, h.at));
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
    lines.push(plain(`${name}: ${runCounts(runs)}`));
    for (const r of runs.filter((r) => r.verdict === "done").slice(-5))
      lines.push(plain(`- done: ${short(r.line ?? "")}`));
    for (const h of told) lines.push(join([plain("- "), cut(h.text, SHORT)]));
    for (const r of runs) {
      if (r.dollars === null) unpriced++;
      else dollars += r.dollars;
    }
  }
  if (!any) return null;
  // What waits and the cost come first, so that a cut at Telegram's limit
  // takes only the routines' details.
  return join(
    [
      `Routines on ${hostname()}, since ${dayOf(from)} ${clockOf(from)}`,
      ...(waits.length > 0 ? ["Waits for you:", ...waits.map(short)] : []),
      `Cost: $${dollars.toFixed(2)}${unpriced > 0 ? `, and ${unpriced} run${unpriced === 1 ? "" : "s"} without a cost yet` : ""}`,
    ]
      .map(plain)
      .concat(lines),
    "\n",
  );
}

/** The most UTF-16 units of a digest's line. */
const SHORT = 300;
/** A digest's line, shortened to SHORT. */
const short = (text: string) => cut(plain(text), SHORT).text;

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
    // The routine may have a new name since, or be removed: then only the
    // journal keeps the send.
    const dir =
      d.routine === null
        ? null
        : await recordDirOf(session, d.routine, d.at, env);
    if (dir) await logTold(dir, d, "unknown");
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

/**
 * Where the decisions that a digest told end: after the last digest that
 * went out or had nothing to tell, so that a failed one loses nothing. The
 * journal's order, which its lock keeps, says what came before it.
 */
function digestedUntil(decisions: Decision[], failed: Set<string>): number {
  const last = decisions.findLast(
    (d) => d.why === "digest" && (d.to === "none" || !failed.has(d.id)),
  );
  return last ? decisions.indexOf(last) + 1 : 0;
}
/** The IDs of the sends that Telegram or the network failed. */
const failedSends = (lines: JournalLine[]) =>
  new Set(
    lines.flatMap((l) =>
      "result" in l && l.result === "failed" ? [l.id] : [],
    ),
  );
const countsToLimit = (d: Decision) =>
  d.why !== "digest" && !AT_ONCE.includes(d.why);

/**
 * The page that a message links to on the dashboard (P23): a run's
 * conversation for its question, which keeps it open, else the routine's
 * page, by the pages' own paths (src/view/routines.ts). The dashboard
 * names this machine by its host name, as main.ts does, and the machines of
 * its config.yaml by their labels.
 * lessismore: takes the host's name as the machine's label, as Robert's
 * config.yaml names his machines. Revisit when a label differs.
 */
export function routineLink(
  dashboard: string | null,
  routine: Named,
  message: { why: TellReason; run: number | null },
): string | null {
  if (dashboard === null) return null;
  const machine = hostname();
  if (message.why === "needs-you" && message.run !== null)
    return (
      dashboard + conversationAddress(machine, runAgentId(routine, message.run))
    );
  return dashboard + routineAddress({ machine, name: routine.name });
}

/** The message cut to Telegram's limit, with the link on a line of its own after it. */
function withLink(message: RichText, link: string | null): RichText {
  if (!link) return cut(message, MOST_CHARACTERS);
  return join(
    [cut(message, MOST_CHARACTERS - link.length - 1), plain(link)],
    "\n",
  );
}

/**
 * Sends a message, and once more as plain text, with each link's address,
 * when Telegram refused it with its spans, so that no message is lost to its
 * formatting. Another error does not send again: a timeout may have reached
 * Telegram. Returns the error of the last send, or null when the message
 * went out.
 * lessismore: the journal and the log book say "sent" also for the plain
 * resend; only the tick's log tells. Revisit when Robert misses it.
 */
async function deliver(send: Send, message: RichText): Promise<string | null> {
  try {
    await send(message);
    return null;
  } catch (err) {
    if (!(err instanceof Refused) || message.spans.length === 0)
      return errorMessage(err);
    console.error(
      `a message goes out without its formatting: ${errorMessage(err)}`,
    );
  }
  // The addresses make the text longer, and the cut may then take the
  // dashboard's link at its end.
  return send(cut(plain(spelledOut(message)), MOST_CHARACTERS)).then(
    () => null,
    (err) => errorMessage(err),
  );
}

/** The local time of day as HH:MM, which compares as text. */
function clockOf(time: number): string {
  const d = new Date(time);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

/**
 * Sends one message through the Telegram Bot API's sendMessage, its spans as
 * the entities, without a parse_mode: Telegram takes the text as it is.
 */
async function sendTelegram(
  tokenFile: string,
  chat: string,
  { text, spans }: RichText,
  env: Env,
): Promise<void> {
  const file = tokenFile.startsWith("~/")
    ? joinPath(env.HOME || homedir(), tokenFile.slice(2))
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
        ...(spans.length > 0 && { entities: spans }),
        link_preview_options: { is_disabled: true },
      }),
      signal: AbortSignal.timeout(10_000),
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
  if (!res.ok || !body?.ok) {
    const answer = `Telegram answered ${res.status}: ${body?.description ?? res.statusText}`;
    throw res.status === 400 ? new Refused(answer) : new Error(answer);
  }
}
