// How a routine's run starts on Claude Code (ROUTINES.org, "The sandbox"
// and "A run"): its entry in SANDBOX.yaml and its limits become the agent's
// guard, which the Claude adapter passes to the Agent SDK at each start, and
// the permission mode that the run starts in (P19, P20). Step 0's trials
// proved each part on 2026-12-06 (ROUTINES.org, step 0's Result).

import type { RoutineSettings, SandboxEntry } from "../../view/routines.ts";
import type { Guard, Harness } from "../record.ts";

/**
 * The parts of a routine's folder that the tick runs, or that Claude Code
 * would load, so that no run may write them (P1, D14).
 */
const CLOSED = ["watch", "listen", "state", ".claude"];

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
  /** The run's outbox in ama's state folder, the one path outside its folder that its commands write (P26). */
  outbox: string;
  /** The agent's folder in ama's state folder, which `ama agent get` reads. */
  agentDir: string;
  /** Robert's home folder, for the entry's paths that start with ~. */
  home: string;
}

/**
 * The guard and the permission mode of a routine's run, for its profile's
 * harness. A null mode leaves the profile's.
 *
 * A sandboxed run starts in acceptEdits: it writes its own files without a
 * question, and asks before each command that `may` does not allow. Its
 * commands read nothing in the home folder but its own folder, its outbox,
 * its agent's folder, and the entry's folders, write only its own folder,
 * its outbox, and the entry's folders, and reach only the entry's domains.
 * Its file tools stay in its folder and the entry's folders, and the closed
 * files stay closed in every mode, bypassPermissions too. A run outside the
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
        ? { sandbox: null, permissions: null, maxTurns: null, maxBudgetUsd }
        : null;
    return { guard, permissionMode: null };
  }
  const write = entry.write.map((path) => path.replace(/^~(?=\/|$)/, home));
  const closed = CLOSED.map((name) => `${folder}/${name}`);
  return {
    guard: {
      sandbox: {
        enabled: true,
        failIfUnavailable: true,
        // `may` decides which commands run without a question.
        autoAllowBashIfSandboxed: false,
        // So Claude Code ignores dangerouslyDisableSandbox, and the
        // sandbox, set from here, ignores the folder's settings files.
        allowUnsandboxedCommands: false,
        filesystem: {
          denyRead: ["~/"],
          allowRead: [folder, outbox, agentDir, ...write],
          allowWrite: [outbox, ...write],
          denyWrite: closed,
        },
        // Unix sockets stay closed: an open one lets a command reach its
        // runner, which runs code outside the sandbox (P26). A run talks to
        // ama through files in its outbox.
        network: { allowedDomains: entry.domains, strictAllowlist: true },
      },
      permissions: {
        // A deny rule holds in every mode, and wins over every allow rule.
        deny: [
          ...closed.map((path) => `Edit(/${path})`),
          ...closed.map((path) => `Edit(/${path}/**)`),
        ],
        additionalDirectories: write,
        blockReadsOutsideWorkingDirectories: true,
        blockWritesOutsideWorkingDirectories: true,
      },
      // ROUTINE.md names no limit of turns (P12).
      maxTurns: null,
      maxBudgetUsd,
    },
    permissionMode: "acceptEdits",
  };
}
