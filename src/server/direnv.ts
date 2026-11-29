// Detects a folder whose direnv .envrc is not allowed yet and lets the user
// allow it before a runner starts there (BRIEF.org, "direnv").
//
// `direnv status --json` reports `.state.foundRC.allowed`: 0 allowed, 1 not
// allowed, 2 denied. When a start, resume, restart, fork, or cd finds 1 and
// the request did not ask to allow it, the route answers 409 with the .envrc
// path and the start of its contents so the page can prompt Robert before
// retrying with `allowEnvrc: true`.

import { runScript, shellQuote } from "../conversation/read.ts";
import { errorMessage } from "../shared/errors.ts";
import { errorResponse } from "./checks.ts";
import type { Target } from "./machine.ts";

/** Maximum bytes of the .envrc file sent to the page for inspection. */
const PREVIEW_BYTES = 4096;

/** Details of an unallowed .envrc, returned in a 409 response for the page's prompt. */
export interface UnallowedEnvrc {
  /** The folder where the agent is starting. */
  cwd: string;
  /** The unallowed .envrc path (which may live in a parent folder). */
  path: string;
  /** The machine's label, for the confirmation dialog. */
  machine: string;
  /** The start of the .envrc file, up to 4 kB, when readable. */
  content?: string;
  /** True when the file was longer than 4 kB. */
  clipped?: boolean;
}

/**
 * Finds `direnv` in PATH or the standard Nix/Homebrew profile locations, since
 * a non-login SSH shell (`sh -s`) can miss per-user profile paths.
 */
const FIND_DIRENV = [
  "DIRENV=$(command -v direnv 2>/dev/null || true)",
  'if [ -z "$DIRENV" ]; then',
  '  for p in "/etc/profiles/per-user/$(id -un)/bin/direnv" /run/current-system/sw/bin/direnv "$HOME/.nix-profile/bin/direnv" /opt/homebrew/bin/direnv /usr/local/bin/direnv; do',
  '    [ -x "$p" ] && DIRENV="$p" && break',
  "  done",
  "fi",
].join("\n");

/**
 * Checks whether `cwd` on `target` has an unallowed .envrc. Returns its path
 * and preview when `foundRC.allowed === 1`, or null when allowed, denied,
 * absent, or direnv is not installed on the machine.
 */
export async function unallowedEnvrc(
  target: Target,
  cwd: string,
): Promise<UnallowedEnvrc | null> {
  const script = [
    `cd -- ${shellQuote(cwd)} 2>/dev/null || exit 0`,
    FIND_DIRENV,
    '[ -n "$DIRENV" ] || exit 0',
    '"$DIRENV" status --json 2>/dev/null || exit 0',
    "",
  ].join("\n");
  const raw = await runScript(
    script,
    target.ssh,
    undefined,
    `checking direnv on ${target.label}`,
  );
  if (!raw?.trim()) return null;
  let status: {
    state?: { foundRC?: { allowed?: number; path?: string } | null };
  };
  try {
    status = JSON.parse(raw);
  } catch {
    return null;
  }
  const found = status?.state?.foundRC;
  if (found?.allowed !== 1 || typeof found.path !== "string") return null;
  const preview = await runScript(
    `head -c ${PREVIEW_BYTES + 1} ${shellQuote(found.path)} 2>/dev/null || exit 1\n`,
    target.ssh,
    undefined,
    `reading .envrc on ${target.label}`,
  ).catch(() => null);
  const clipped = preview !== null && preview.length > PREVIEW_BYTES;
  return {
    cwd,
    path: found.path,
    machine: target.label,
    ...(preview !== null
      ? { content: clipped ? preview.slice(0, PREVIEW_BYTES) : preview }
      : {}),
    ...(clipped ? { clipped: true } : {}),
  };
}

/** Runs `direnv allow <path>` on `target` for a path reported by `direnv status --json`. */
export async function allowEnvrc(target: Target, path: string): Promise<void> {
  const script = [
    FIND_DIRENV,
    '[ -n "$DIRENV" ] || { echo "direnv is not installed" >&2; exit 2; }',
    `"$DIRENV" allow ${shellQuote(path)} || exit 2`,
    "",
  ].join("\n");
  await runScript(
    script,
    target.ssh,
    undefined,
    `allowing .envrc on ${target.label}`,
  );
}

/**
 * Checks `cwd` for an unallowed .envrc before starting or reopening an agent.
 * When `allow` is false, answers 409 with `{ error, envrc }` so the page can
 * prompt the user. When `allow` is true, allows the file reported by direnv
 * and returns null so the caller proceeds.
 */
export async function checkEnvrc(
  target: Target,
  cwd: string,
  allow: boolean,
): Promise<Response | null> {
  let unallowed: UnallowedEnvrc | null;
  try {
    unallowed = await unallowedEnvrc(target, cwd);
  } catch (err) {
    return errorResponse(502, errorMessage(err));
  }
  if (!unallowed) return null;
  if (allow) {
    try {
      await allowEnvrc(target, unallowed.path);
    } catch (err) {
      return errorResponse(502, errorMessage(err));
    }
    return null;
  }
  return Response.json(
    {
      error: `the folder's .envrc is not allowed: run direnv allow in ${cwd} (${unallowed.path})`,
      envrc: unallowed,
    },
    { status: 409 },
  );
}
