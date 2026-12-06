// How a routine's run starts on Claude Code (ROUTINES.org, "The sandbox"
// and "A run"): its entry in SANDBOX.yaml and its limits become the agent's
// guard, which the Claude adapter passes to the Agent SDK at each start, and
// the permission mode that the run starts in (P19, P20). Step 0's trials
// proved each part on 2026-12-06 (ROUTINES.org, step 0's Result).

import { isAbsolute } from "node:path";
import {
  type RoutineSettings,
  RUN_WRITABLE,
  type SandboxEntry,
} from "../../view/routines.ts";
import type { Guard, Harness } from "../record.ts";

/**
 * The names in a routine's folder that stay closed to a run also while they
 * do not exist: the scripts that the tick runs (D14), the scripts' own
 * notes, git, and what direnv or a harness would load from the folder, since
 * an agent that Robert starts there runs without the sandbox.
 */
const CLOSED = [
  "watch",
  "listen",
  "state",
  ".git",
  ".envrc",
  ".claude",
  ".mcp.json",
  "CLAUDE.md",
  "CLAUDE.local.md",
  "AGENTS.md",
  "AGENTS.override.md",
  ".codex",
  ".pi",
];

/**
 * What commands do not read outside the home folder: the machine's config,
 * whose secrets git-crypt leaves decrypted on disk.
 */
const PRIVATE = ["/etc/nixos"];

/** The variables of the harness's environment that its commands do not see. */
const SECRETS = [
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_API_KEY",
  "CLAUDE_CODE_OAUTH_TOKEN",
];

/**
 * Why a routine's run cannot start on its profile's harness, or null: a
 * sandboxed routine runs only on Claude Code (D13, P19). The tick then marks
 * the routine broken with this reason.
 */
export function harnessRefusal(
  entry: SandboxEntry,
  harness: Harness,
): string | null {
  return entry.sandbox && harness !== "claude"
    ? `a sandboxed routine runs on Claude Code, but its profile names ${harness}`
    : null;
}

/** What a routine's run starts with, beside its routine's files. */
export interface RunPlace {
  /** The routine's folder, an absolute path. */
  folder: string;
  /** The names in the folder at the run's start. */
  entries: string[];
  /** The run's outbox in ama's state folder, the one path outside its folder that its commands write (P26). It must exist. */
  outbox: string;
  /** The agent's folder in ama's state folder, which `ama agent get` reads. */
  agentDir: string;
  /** Robert's home folder, for the entry's paths that start with ~. */
  home: string;
  /** The machine's runtime folder of Robert's ($XDG_RUNTIME_DIR), with cached secrets and sockets, or null where there is none. */
  runtime: string | null;
}

/**
 * The guard and the permission mode of a routine's run, for its profile's
 * harness. A null mode leaves the profile's. Throws for a folder of the entry
 * that is no absolute path.
 *
 * A sandboxed run starts in acceptEdits: it writes its own files without a
 * question, and asks before each command that `may` does not allow. Its
 * commands read nothing in the home folder but its own folder, its outbox,
 * its agent's folder, and the entry's folders, nor the machine's config and
 * runtime folder. They write those folders but the agent's, and reach only
 * the entry's domains, and so does WebFetch. Its file tools stay in its
 * folder and the entry's folders. In its folder, everything that exists at
 * the start is closed but ROUTINE.md, memory.md, and notes/, and so are the
 * names that a harness loads. No mode skips the questions. A run outside the
 * sandbox gets only the limit of its dollars, which only Claude Code knows
 * (F5).
 */
export function runStart(
  place: RunPlace,
  entry: SandboxEntry,
  budget: Pick<RoutineSettings["budget"], "dollarsPerRun">,
  harness: Harness,
): { guard: Guard | null; permissionMode: string | null } {
  const { folder, outbox, agentDir, home } = place;
  const maxBudgetUsd = budget.dollarsPerRun;
  if (!entry.sandbox) {
    const guard =
      harness === "claude" && maxBudgetUsd !== null
        ? { sandbox: null, settings: null, maxTurns: null, maxBudgetUsd }
        : null;
    return { guard, permissionMode: null };
  }
  const write = entry.write.map((path) => {
    const full = path.replace(/^~(?=\/|$)/, home);
    if (!isAbsolute(full)) {
      throw new Error(`the folder ${path} of SANDBOX.yaml is no absolute path`);
    }
    return full;
  });
  // Claude Code cannot close the working folder but some of its files: a
  // sandbox that denies writes to it fails each command, and a deny rule
  // with "!" opens no subfolder again (step 0's Result). So this closes each
  // name that exists at the start, and a new file stays open to the run.
  // The tick runs the scripts from the last commit, so such a file never
  // runs, and the run's end takes it out (P27, P18).
  const writable: string[] = RUN_WRITABLE.map((name) =>
    name.replace(/\/$/, ""),
  );
  const closed = [...new Set([...place.entries, ...CLOSED])]
    .filter((name) => !writable.includes(name))
    .map((name) => `${folder}/${name}`);
  return {
    guard: {
      sandbox: {
        enabled: true,
        failIfUnavailable: true,
        // `may` decides which commands run without a question.
        autoAllowBashIfSandboxed: false,
        // So Claude Code ignores dangerouslyDisableSandbox.
        allowUnsandboxedCommands: false,
        // lessismore: a list of what to hide outside the home folder, so a
        // command still reads /tmp and the rest of the system. Revisit when
        // Robert decides whether commands read only what they need (P20).
        filesystem: {
          denyRead: [
            `${home}/`,
            ...PRIVATE,
            ...(place.runtime ? [place.runtime] : []),
          ],
          allowRead: [folder, outbox, agentDir, ...write],
          allowWrite: [outbox, ...write],
          denyWrite: closed,
        },
        // Unix sockets stay closed: an open one lets a command reach its
        // runner, which runs code outside the sandbox (P26). A run talks to
        // ama through files in its outbox.
        network: {
          allowedDomains: entry.domains,
          strictAllowlist: true,
          allowAllUnixSockets: false,
        },
        credentials: {
          envVars: SECRETS.map((name) => ({ name, mode: "deny" as const })),
        },
      },
      settings: {
        permissions: {
          // The sandbox's domains do not cover WebFetch, which runs in Claude
          // Code's own process. Another domain asks.
          allow: entry.domains.map((domain) => `WebFetch(domain:${domain})`),
          // A deny rule holds in every mode, and wins over every allow rule.
          deny: closed.flatMap((path) => [
            `Edit(/${path})`,
            `Edit(/${path}/**)`,
          ]),
          additionalDirectories: write,
          blockReadsOutsideWorkingDirectories: true,
          blockWritesOutsideWorkingDirectories: true,
          // The allow rules keep WebFetch to the entry's domains only while
          // other domains ask, so no mode may skip the questions.
          disableBypassPermissionsMode: "disable",
        },
        disableAutoMode: "disable",
        // Claude Code writes its memory outside the folder, where neither
        // git nor the walls reach.
        autoMemoryEnabled: false,
      },
      // ROUTINE.md names no limit of turns (P12).
      maxTurns: null,
      maxBudgetUsd,
    },
    permissionMode: "acceptEdits",
  };
}
