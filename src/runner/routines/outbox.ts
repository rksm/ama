// A run's outbox (P26): the one folder outside the routine's subfolder that
// a run may write, routines/<name>/runs/<n>/outbox/ in the session's state
// folder. A sandboxed run reaches no Unix socket and cannot take the
// routine's lock, so the commands of a run (`ama routine done`, `tell`,
// `once`, `change`) only write a request file there, and the tick reads it
// outside the sandbox and acts.
//
// A run finds its outbox in AMA_ROUTINE_OUTBOX, an absolute path that its
// runner sets from the agent's record. Every file there is untrusted text from the
// run: the tick parses it strictly, takes only the known kinds and fields,
// and takes file names only inside the routine's subfolder.

import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, rm } from "node:fs/promises";
import { isAbsolute, join, normalize } from "node:path";
import { VERDICTS, type Verdict } from "../../view/routines.ts";
import { type Env, isName } from "../paths.ts";
import { writeWhole } from "../record.ts";

/** A request of a run, as the tick takes it from the outbox. */
export type OutboxRequest =
  | {
      kind: "done";
      at: number;
      verdict: Exclude<Verdict, "unknown">;
      line: string | null;
    }
  | { kind: "tell"; at: number; key: string; text: string }
  /** `ama routine once`: the intent before the command runs, and its result after (P8). */
  | { kind: "intent"; at: number; key: string; command: string[] }
  | { kind: "result"; at: number; key: string; exit: number; output: string }
  /**
   * `ama routine change` (P21): the new version of `file`, which the
   * command read with the run's rights, so the tick opens no path that a
   * run names.
   */
  | { kind: "change"; at: number; file: string; text: string; reason: string };

/** The largest request file that the tick reads. */
const MOST_BYTES = 64_000;
const LINE = 2_000;
/**
 * The longest text of a tell. A tell is one Telegram message of at most
 * 4,096 characters, with the routine's name before it and the link after
 * it; messages.ts cuts what is longer.
 */
const TELL_TEXT = 3_500;

export function outboxDir(stateDir: string, run: number): string {
  return join(stateDir, "runs", String(run), "outbox");
}

/** The routine and the run of an agent's ID <routine>-r<n>, or null for another agent. */
export function runOfAgent(id: string): { name: string; run: number } | null {
  const m = /^(.+)-r(\d+)$/.exec(id);
  if (!m?.[1] || !m[2] || !isName(m[1])) return null;
  return { name: m[1], run: Number(m[2]) };
}

/**
 * The outbox of the run that calls, which its runner names in
 * AMA_ROUTINE_OUTBOX. Not from AMA_SESSION: a login profile, which Claude
 * Code's Bash tool runs, can set it to another session. Throws outside a run.
 */
export function ownOutbox(env: Env): string {
  const outbox = env.AMA_ROUTINE_OUTBOX;
  if (!outbox || !isAbsolute(outbox))
    throw new Error(
      "only a routine's run has an outbox: $AMA_ROUTINE_OUTBOX names none",
    );
  return outbox;
}

/** Writes a request into the outbox, whole, under a name of its own. */
export async function writeRequest(
  outbox: string,
  request: OutboxRequest,
): Promise<void> {
  if (Buffer.byteLength(JSON.stringify(request, null, 1)) > MOST_BYTES)
    throw new Error("the request is larger than the 64 kB that ama reads");
  await mkdir(outbox, { recursive: true });
  const name = `${String(request.at).padStart(15, "0")}-${crypto.randomUUID().slice(0, 8)}.json`;
  await writeWhole(join(outbox, name), request);
}

/**
 * The requests in the outbox, oldest first, each with the function that
 * removes its file once the tick acted on it. A file that does not parse
 * is removed with a problem, and so is what a run can do to its outbox or
 * a file in it: a link, a socket, a FIFO, or a folder in its place, or no
 * read right. Throws on another error of the system, such as too many open
 * files, so that the run waits for the next tick.
 */
export async function readOutbox(outbox: string): Promise<{
  requests: { request: OutboxRequest; done: () => Promise<void> }[];
  problems: string[];
}> {
  const info = await lstat(outbox).catch((err) => {
    if (err.code === "ENOENT") return null;
    throw err;
  });
  if (!info) return { requests: [], problems: [] };
  if (!info.isDirectory()) {
    // The rm removes a link, not what it points to.
    await rm(outbox, { force: true });
    return {
      requests: [],
      problems: ["a link or a file stood in the outbox's place"],
    };
  }
  let names: string[];
  try {
    names = (await readdir(outbox).catch(refuse))
      .filter((n) => /^\d{15}-[0-9a-f]{8}\.json$/.test(n))
      .sort();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code) throw err;
    return { requests: [], problems: ["ama cannot read the outbox"] };
  }
  const requests: { request: OutboxRequest; done: () => Promise<void> }[] = [];
  const problems: string[] = [];
  const refused: string[] = [];
  for (const name of names) {
    const file = join(outbox, name);
    // Also a folder that the run made in a request's place.
    const done = () => rm(file, { force: true, recursive: true });
    try {
      requests.push({ request: parseRequest(await readRequest(file)), done });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code) throw err;
      problems.push(`${name}: ${(err as Error).message}`);
      refused.push(file);
    }
  }
  // Only once all of the outbox read, so that a throw leaves the files of
  // the problems that it drops.
  for (const file of refused)
    await rm(file, { force: true, recursive: true }).catch(() => null);
  return { requests, problems };
}

/**
 * For an error that a run can cause, with no right, a link, or a file
 * gone, an Error without a code, which refuses what ama read; any other
 * error as it is.
 */
function refuse(err: NodeJS.ErrnoException): never {
  if (["ELOOP", "EACCES", "EPERM", "ENOENT"].includes(err.code ?? ""))
    throw new Error("no file that ama can open");
  throw err;
}

/**
 * The JSON of a request file. A run may put a link, a socket, or a FIFO in
 * its place: the look before the open refuses each, and the open follows
 * no link and waits for no writer, for a swap in between. The errors hold
 * none of the file's text.
 */
async function readRequest(file: string): Promise<unknown> {
  if (!(await lstat(file).catch(refuse)).isFile())
    throw new Error("no plain file");
  const handle = await open(
    file,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  ).catch(refuse);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > MOST_BYTES)
      throw new Error("no file of 64 kB or less");
    const text = await handle.readFile("utf8");
    try {
      return JSON.parse(text);
    } catch {
      throw new Error("no JSON");
    }
  } finally {
    await handle.close();
  }
}

/** A request from its JSON, or throws: only the known kinds, with exactly their fields. */
export function parseRequest(value: unknown): OutboxRequest {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Error("a request is a JSON object");
  const v = value as Record<string, unknown>;
  const fields = (...names: string[]) => {
    const extra = Object.keys(v).filter(
      (k) => !["kind", "at", ...names].includes(k),
    );
    if (extra.length > 0)
      throw new Error(`a ${v.kind} request has no field ${extra[0]}`);
    if (!Number.isSafeInteger(v.at) || (v.at as number) < 0)
      throw new Error("a request needs at, a time");
  };
  const at = v.at as number;
  switch (v.kind) {
    case "done": {
      fields("verdict", "line");
      if (!VERDICTS.includes(v.verdict as Verdict) || v.verdict === "unknown")
        throw new Error(
          "done needs the verdict quiet, done, needs-you, or failed",
        );
      const line = v.line === null ? null : text(v.line, "line");
      return {
        kind: "done",
        at,
        verdict: v.verdict as Exclude<Verdict, "unknown">,
        line,
      };
    }
    case "tell":
      fields("key", "text");
      return {
        kind: "tell",
        at,
        key: key(v.key),
        text: text(v.text, "text", TELL_TEXT),
      };
    case "intent": {
      fields("key", "command");
      const command = v.command;
      if (
        !Array.isArray(command) ||
        command.length === 0 ||
        !command.every((c) => typeof c === "string" && c.length <= LINE)
      )
        throw new Error("intent needs command, a list of words");
      return { kind: "intent", at, key: key(v.key), command };
    }
    case "result":
      fields("key", "exit", "output");
      if (!Number.isSafeInteger(v.exit))
        throw new Error("result needs exit, a number");
      if (typeof v.output !== "string")
        throw new Error("result needs output, a text");
      return {
        kind: "result",
        at,
        key: key(v.key),
        exit: v.exit as number,
        output: v.output.slice(-LINE),
      };
    case "change":
      fields("file", "text", "reason");
      if (typeof v.text !== "string")
        throw new Error("change needs text, the file's new version");
      return {
        kind: "change",
        at,
        file: ownPath(v.file, "file"),
        text: v.text,
        reason: text(v.reason, "reason"),
      };
    default:
      throw new Error(
        "a request's kind is done, tell, intent, result, or change",
      );
  }
}

function text(value: unknown, name: string, most = LINE): string {
  if (typeof value !== "string" || !value.trim() || value.length > most)
    throw new Error(`${name} must be a text of at most ${most} characters`);
  return value.trim();
}

function key(value: unknown): string {
  // A letter or digit first, so that the key reads as no flag in
  // ama routine mark, and the dashboard sends it as a word.
  if (
    typeof value !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/.test(value)
  )
    throw new Error(
      "key must be 1 to 100 letters, digits, and . _ : -, and start with a letter or digit",
    );
  return value;
}

/**
 * A path inside the routine's subfolder, relative to it, or throws. Only
 * its text: a link in the folder points anywhere, so whoever reads the
 * file resolves its real path and checks it again.
 */
export function ownPath(value: unknown, name: string): string {
  if (
    typeof value !== "string" ||
    !value ||
    value.length > 300 ||
    isAbsolute(value) ||
    value.includes("\0")
  )
    throw new Error(`${name} must be a path in the routine's folder`);
  const path = normalize(value);
  if (path === "." || path.startsWith("..") || path.split("/").includes(".."))
    throw new Error(`${name} must be a path in the routine's folder`);
  return path;
}
