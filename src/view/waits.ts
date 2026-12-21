// Agent waits (BRIEF.org, "Agent waits"): a wait that an agent sets on
// itself with `ama wait`. The machine's routine tick runs its check and
// watches its deadline, and when it fires, ama prompts the agent. This
// module holds what the machine (src/runner/waits.ts), the server, the
// pages, and the CLI share: a wait's shape, the reading of --by and
// --every, and the line that shows a wait. It imports nothing, so every
// side imports it.
//
// Times are ms since the epoch, and durations ms. A time that a person gives
// or reads is in the zone of the process: the machine's for `ama wait`, the
// browser's on the pages.

/** A wait as the machine keeps it and the watch shows it. */
export interface Wait {
  /** Its ID, unique in the machine's session. */
  id: string;
  /** The ID of the agent that set it, and that it prompts. */
  agent: string;
  /** When the agent set it. */
  setAt: number;
  /** The deadline: the wait fires then, however late the tick gets there. */
  by: number;
  /** The shell command that checks, or null for a reminder at `by`. */
  check: string | null;
  /** How often the check runs. */
  every: number;
  /** The agent's text, which its prompt gives back. */
  prompt: string;
  /** When and why the wait fired, until its prompt went out; else null. */
  fired: { at: number; why: string } | null;
  /** Why its last prompt or resume failed, which the next tick tries again; else null. */
  error: string | null;
}

/** How often a check runs without --every (S25). The tick's pass each second is the shortest pace. */
export const DEFAULT_EVERY = 2 * 60_000;

const UNITS: Record<string, number> = {
  s: 1000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
};

/** A duration such as 90s, 5m, 2h, 1d, or 1h30m, in ms, or null when the text is none. */
export function parseDuration(text: string): number | null {
  if (!/^(\d+[smhd])+$/.test(text)) return null;
  let ms = 0;
  for (const [, n, unit] of text.matchAll(/(\d+)([smhd])/g))
    ms += Number(n) * (UNITS[unit as string] ?? 0);
  return ms > 0 && Number.isSafeInteger(ms) ? ms : null;
}

/**
 * The deadline that --by names, in the zone of the process: a duration from
 * `now`, such as 2h, a time today, such as 18:00, or a date and time, such
 * as 2026-12-12 18:00. Throws with what to give instead, also for a time
 * that has passed (S26).
 */
export function parseBy(text: string, now: number): number {
  const given = text.trim();
  const duration = parseDuration(given);
  if (duration !== null) {
    if (Number.isNaN(new Date(now + duration).getTime()))
      throw new Error(`--by ${given} is too far off`);
    return now + duration;
  }
  const today = /^(\d{1,2}):(\d{2})$/.exec(given);
  const dated = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{1,2}):(\d{2})$/.exec(given);
  const day = new Date(now);
  const [y, mo, d, h, mi] = dated
    ? dated.slice(1).map(Number)
    : today
      ? [
          day.getFullYear(),
          day.getMonth() + 1,
          day.getDate(),
          ...today.slice(1).map(Number),
        ]
      : [];
  if (y === undefined || mo === undefined || d === undefined)
    throw new Error(
      `--by takes a time today, such as 18:00, a date and time, such as 2026-12-12 18:00, or a duration, such as 2h, not ${JSON.stringify(given)}`,
    );
  const at = new Date(y, mo - 1, d, h, mi);
  // new Date rolls 25:00 or February 30 over into the next day.
  if (
    at.getMonth() !== mo - 1 ||
    at.getDate() !== d ||
    h === undefined ||
    h > 23 ||
    mi === undefined ||
    mi > 59
  )
    throw new Error(`--by ${given} names no time`);
  if (at.getTime() <= now)
    throw new Error(
      today
        ? `${given} has passed today: give a date and time, such as ${isoDay(now + 86_400_000)} ${given}, or a duration, such as 2h`
        : `${given} has passed`,
    );
  return at.getTime();
}

/** The date of `ms` as 2026-12-12, in the zone of the process. */
function isoDay(ms: number): string {
  const d = new Date(ms);
  const two = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
}

/** The time of day of `ms`, such as "18:00". */
function clockTime(ms: number): string {
  return new Date(ms).toLocaleTimeString("en-GB", {
    hour: "2-digit",
    minute: "2-digit",
  });
}

/** A deadline as a person reads it: "18:00" today, else "Wed 9 Dec, 18:00". */
export function byText(by: number, now: number): string {
  if (isoDay(by) === isoDay(now)) return clockTime(by);
  return new Date(by).toLocaleString("en-GB", {
    weekday: "short",
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
}

/** A duration as "5 s", "2 min", or "1 h". */
export function everyText(ms: number): string {
  if (ms % 3_600_000 === 0) return `${ms / 3_600_000} h`;
  return ms % 60_000 === 0 ? `${ms / 60_000} min` : `${ms / 1000} s`;
}

/** The longest text of a wait that its line shows. */
const SHOWN = 80;

/**
 * A deadline in few characters, for a line with little room: "18:00"
 * today, "Mon 08:00" in the next six days, else "21 Dec".
 */
export function shortByText(by: number, now: number): string {
  if (isoDay(by) === isoDay(now)) return clockTime(by);
  if (by - now < 6 * 86_400_000) {
    const day = new Date(by).toLocaleDateString("en-GB", { weekday: "short" });
    return `${day} ${clockTime(by)}`;
  }
  return new Date(by).toLocaleDateString("en-GB", {
    day: "numeric",
    month: "short",
  });
}

/** The first line of a wait's text, cut at a word. */
export function waitText(wait: Pick<Wait, "prompt">): string {
  const first = wait.prompt.trim().split("\n")[0] ?? "";
  return first.length <= SHOWN
    ? first
    : `${first.slice(0, SHOWN).replace(/\s+\S*$/, "")}…`;
}

/** A wait as one line, such as "waits until 18:00: CI of PR 12 has a result". */
export function waitLine(wait: Wait, now: number): string {
  const head = wait.fired
    ? "wait fired"
    : `waits until ${byText(wait.by, now)}`;
  return `${head}: ${waitText(wait)}`;
}

/** A wait's details, for a title: its line, its check, and when it was set. */
export function waitTitle(wait: Wait, now: number): string {
  return [
    `${waitLine(wait, now)}`,
    wait.check
      ? `Checks every ${everyText(wait.every)}: ${wait.check}`
      : "A reminder: it fires at its time.",
    `Set ${byText(wait.setAt, now)}. Its ID: ${wait.id}.`,
    ...(wait.error ? [`Its last prompt failed: ${wait.error}`] : []),
  ].join("\n");
}

const TEXT_THEN = "\n\nYour text then:\n\n";

/** The prompt of a wait that fired, which the tick sends: why, when the agent set it, and its text. */
export function firedPrompt(wait: Wait, why: string): string {
  return `Your wait ${wait.id}, which you set at ${byText(wait.setAt, wait.fired?.at ?? Date.now())} with ama wait, fired: ${why}${TEXT_THEN}${wait.prompt}`;
}

const FIRED =
  /^Your wait ([a-z0-9]+), which you set at [^\n]+? with ama wait, fired: ([^\n]*)/;
/** FIRED at the start of a paragraph. */
const FIRED_PARAGRAPH = new RegExp(`(?:^|\n\n)${FIRED.source.slice(1)}`);

/**
 * A prompt's text before the prompts of its fired waits, and those prompts,
 * or "" when it has none. In a batch, the waits' prompts come last
 * (src/runner/queue.ts's nextBatch). The first fired wait marks the split:
 * a later one may be a quote in its check's output.
 * lessismore: an agent's message that quotes a fired wait's first line
 * splits there. Revisit when agents forward waits' prompts.
 */
export function splitFiredPrompts(text: string): {
  mine: string;
  fired: string;
} {
  const at = text.search(FIRED_PARAGRAPH);
  if (at === -1) return { mine: text, fired: "" };
  return { mine: text.slice(0, at).trimEnd(), fired: text.slice(at).trim() };
}

/**
 * A fired wait's prompt (firedPrompt) as the wait's ID, the first line of
 * why it fired, and the agent's text, for the conversation page's fold.
 * Null for any other prompt.
 */
export function readFiredPrompt(
  text: string,
): { id: string; why: string; text: string } | null {
  const [, id, why] = FIRED.exec(text) ?? [];
  if (id === undefined || why === undefined) return null;
  // The check's output comes first and may quote another such prompt, as
  // a check that reads a worker's turns does, so the last one holds the text.
  const at = text.lastIndexOf(TEXT_THEN);
  return { id, why, text: at === -1 ? "" : text.slice(at + TEXT_THEN.length) };
}
