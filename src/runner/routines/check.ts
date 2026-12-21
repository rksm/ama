// A check: one run of a routine's trigger script (P3, ROUTINES.org, "The
// trigger script"). The script runs in the routine's folder with Robert's
// rights and prints one JSON object per line. An exit with 0 is a check
// that worked, also with no line. Another exit, a line that is no JSON
// object or has no ID, more than 60 s, more than 1 MB, or more than 500
// events is a failed check. Each check keeps the end of the script's
// stderr, also one that worked, for the check's line on the pages.

import {
  type CheckFailure,
  type EventLine,
  STDERR_KEPT,
} from "../../view/routines.ts";
import type { Env } from "../paths.ts";

export const CHECK_LIMITS = {
  ms: 60_000,
  bytes: 1_000_000,
  events: 500,
};

/** A check's result, with the end of its stderr, or "" when it wrote none. */
export type CheckResult = { ms: number; stderr: string } & (
  | { ok: true; lines: EventLine[] }
  | { ok: false; failure: { kind: CheckFailure; detail: string } }
);

/** Runs the program `file` in `cwd`, and reads its lines as events. */
export async function runCheck(
  file: string,
  cwd: string,
  env: Env,
  limits = CHECK_LIMITS,
): Promise<CheckResult> {
  const started = Date.now();
  // Only stderr's end is kept, and read for as long as the script runs: a
  // program that the script left behind may hold stderr open for good.
  let errTail = "";
  const stderr = () => errTail.trim().slice(-STDERR_KEPT);
  const fail = (kind: CheckFailure, detail: string): CheckResult => ({
    ok: false,
    failure: { kind, detail },
    ms: Date.now() - started,
    stderr: stderr(),
  });
  let child: Bun.Subprocess<"ignore", "pipe", "pipe">;
  try {
    child = Bun.spawn([file], {
      cwd,
      env: env as Record<string, string>,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
  } catch (err) {
    // A missing program of the #! line, such as /bin/bash on NixOS, fails
    // as ENOENT of the script itself, which exists.
    const first = (
      await Bun.file(file)
        .text()
        .catch(() => "")
    ).split("\n")[0];
    const missing =
      (err as { code?: string }).code === "ENOENT" && first?.startsWith("#!");
    return fail(
      "start",
      missing
        ? `the program of its first line ${first} is missing`
        : (err as Error).message,
    );
  }
  const errReader = child.stderr.getReader();
  const decoder = new TextDecoder();
  const errDone = (async () => {
    try {
      for (;;) {
        const { value, done } = await errReader.read();
        if (done) break;
        errTail = (errTail + decoder.decode(value, { stream: true })).slice(
          -4000,
        );
      }
    } catch {
      // The cancel below ends the read.
    }
  })();
  // lessismore: a timeout or an overflow kills the script, but not the
  // programs that it started. Revisit when a script leaves such programs.
  const reader = child.stdout.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  // Typed by a cast: the timer sets it, which TypeScript does not see.
  let over = null as CheckFailure | null;
  const timer = setTimeout(() => {
    over = "timeout";
    child.kill("SIGKILL");
    void reader.cancel();
  }, limits.ms);
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.length;
      if (bytes > limits.bytes) {
        over = "too-big";
        child.kill("SIGKILL");
        void reader.cancel();
        break;
      }
      chunks.push(value);
    }
  } catch {
    // The cancel of a timeout ends the read.
  }
  const code = over ? null : await child.exited;
  clearTimeout(timer);
  await Promise.race([errDone, Bun.sleep(1000)]);
  void errReader.cancel();
  if (over === "timeout")
    return fail("timeout", `it ran longer than ${limits.ms / 1000} s`);
  if (over === "too-big")
    return fail("too-big", `it printed more than ${limits.bytes} bytes`);
  if (code !== 0)
    return fail("exit", code === null ? "a signal ended it" : `exit ${code}`);
  const text = Buffer.concat(chunks).toString("utf8");
  const parsed = parseLines(text, limits.events);
  if ("kind" in parsed) return fail(parsed.kind, parsed.detail);
  return {
    ok: true,
    lines: parsed,
    ms: Date.now() - started,
    stderr: stderr(),
  };
}

/**
 * A failed check as one text, for the log book, the messages, and the
 * rehearsal: its kind, its detail, and the last 3 lines of its stderr.
 */
export function failureText(
  result: Extract<CheckResult, { ok: false }>,
): string {
  const tail = result.stderr.split("\n").slice(-3).join("\n");
  return `${result.failure.kind}: ${result.failure.detail}${tail ? `: ${tail}` : ""}`;
}

/** The events of a script's or the inbox's text, or why they break the contract. */
export function parseLines(
  text: string,
  most = CHECK_LIMITS.events,
): EventLine[] | { kind: CheckFailure; detail: string } {
  const lines: EventLine[] = [];
  for (const [i, raw] of text.split("\n").entries()) {
    if (!raw.trim()) continue;
    let value: unknown;
    try {
      value = JSON.parse(raw);
    } catch {
      return {
        kind: "not-json",
        detail: `line ${i + 1} is no JSON: ${raw.slice(0, 200)}`,
      };
    }
    if (typeof value !== "object" || value === null || Array.isArray(value))
      return { kind: "not-json", detail: `line ${i + 1} is no JSON object` };
    const id = (value as { id?: unknown }).id;
    if (typeof id !== "string" || !id || /[\n\r]/.test(id))
      return { kind: "no-id", detail: `line ${i + 1} has no text id` };
    lines.push(value as EventLine);
    if (lines.length > most)
      return { kind: "too-many", detail: `more than ${most} events` };
  }
  return lines;
}
