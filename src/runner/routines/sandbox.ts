// How a routine's run starts on Claude Code (ROUTINES.org, "The sandbox"
// and "A run"): its entry in SANDBOX.yaml and its limits become the agent's
// guard, which the Claude adapter passes to the Agent SDK at each start, and
// the permission mode that the run starts in (P19, P20). Step 0's trials
// proved each part on 2026-12-06 (ROUTINES.org, step 0's Result).

import { dirname, isAbsolute } from "node:path";
import {
  type RoutineSettings,
  RUN_WRITABLE,
  type SandboxEntry,
} from "../../view/routines.ts";
import type { Env } from "../paths.ts";
import type { Guard, Harness } from "../record.ts";

/**
 * The names that direnv or a harness loads from a folder or a subfolder. An
 * agent that Robert or the keeper starts in a routine's folder loads them
 * without the sandbox, so a run writes none of them: the sandbox closes them
 * at the folder's top level, and the run's end undoes them deeper down, as
 * in notes/ (P18).
 */
export const HARNESS_FILES = [
  ".envrc",
  ".claude",
  ".mcp.json",
  "CLAUDE.md",
  "CLAUDE.local.md",
  "AGENTS.md",
  "AGENTS.override.md",
  "GEMINI.md",
  ".codex",
  ".pi",
  ".agents",
  ".agent",
];

/**
 * The names in a routine's folder that stay closed to a run also while they
 * do not exist: the scripts that the tick runs (D14), the scripts' own
 * notes, git, and the harnesses' files.
 */
const CLOSED = ["watch", "listen", "state", ".git", ...HARNESS_FILES];

/**
 * Whether a path in a routine's folder is one that a harness loads, also
 * deep in notes/, or a .gitignore, which would hide the files of later
 * runs from the run's end. In any case, as macOS's file system ignores it.
 */
export function loadedOrHiding(own: string): boolean {
  const parts = own.toLowerCase().split("/");
  return (
    parts.some((part) =>
      HARNESS_FILES.some((name) => name.toLowerCase() === part),
    ) || parts.at(-1) === ".gitignore"
  );
}

/**
 * The routine skill's commands that a run gives without a question: each
 * only writes a request into its outbox. Not `once`, which runs the
 * command that it names: a rule for it would hold a wildcard before the
 * command, which matches any command, so it asks.
 */
const OWN_COMMANDS = ["done", "tell", "change"];

/**
 * What commands do not read outside the home folder: the machine's config,
 * whose secrets git-crypt leaves decrypted on disk.
 */
const PRIVATE = ["/etc/nixos"];

/**
 * Why a routine's run cannot start on its profile's harness, or null: a
 * sandboxed routine runs only on Claude Code (D13, P19). The tick then fails
 * the run with this reason.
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
  /** Where Robert caches secrets on this machine (secretCache), or null when it names no such folder. */
  secretCache: string | null;
}

/** Where Robert caches secrets on this machine: $XDG_RUNTIME_DIR on Linux, $TMPDIR on macOS. */
export function secretCache(env: Env): string | null {
  return (
    (process.platform === "darwin" ? env.TMPDIR : env.XDG_RUNTIME_DIR) || null
  );
}

/**
 * The guard and the permission mode of a routine's run, for its profile's
 * harness. A null mode leaves the profile's. Throws for a folder of the entry
 * that is no absolute path.
 *
 * Each run on Claude Code writes its own files and gives the routine
 * skill's commands without a question, and, off trial (P5), runs the
 * commands of `may` and writes the files of may.write. A sandboxed run
 * starts in the mode that asks, so it asks before everything else. Its commands read nothing in the home folder but its own
 * folder, its outbox, its agent's folder, and the entry's folders, nor the
 * machine's config and Robert's secret cache, and the Claude adapter hides
 * the environment's keys from them. They write those folders but the
 * agent's, and reach only the entry's domains, and so does WebFetch. Its
 * file tools stay in its folder and the folders of may.write, which must lie
 * within the entry's. In its folder, everything that exists at the start is
 * closed but ROUTINE.md, memory.md, and notes/, and so are the names that a
 * harness loads. No mode skips the questions. A run outside the sandbox on
 * Claude Code gets those rules in its profile's mode, and the limit of its
 * dollars, which only Claude Code knows (F5).
 */
export function runStart(
  place: RunPlace,
  entry: SandboxEntry,
  routine: Pick<RoutineSettings, "may" | "budget">,
  trial: boolean,
  harness: Harness,
): { guard: Guard | null; permissionMode: string | null } {
  const { folder, outbox, agentDir, home } = place;
  const maxBudgetUsd = routine.budget.dollarsPerRun;
  const absolute = (path: string, file: string) => {
    const full = path.replace(/^~(?=\/|$)/, home);
    if (!isAbsolute(full))
      throw new Error(`the path ${path} of ${file} is no absolute path`);
    return full;
  };
  const write = entry.write.map((path) => absolute(path, "SANDBOX.yaml"));
  // What the run does without a question (P10): the commands of may, and
  // the files of may.write, whose folders become working folders, since no
  // allow rule lifts the block of writes outside them (step 0's Result). On
  // trial every such action asks (P5).
  const may = routine.may.write.map((glob) => {
    const full = absolute(glob, "may.write");
    const wild = full.search(/[*?[{]/);
    const dir =
      wild < 0 ? dirname(full) : full.slice(0, full.lastIndexOf("/", wild));
    return { full, dir: dir || "/" };
  });
  const allowed = [
    // A run's own files and the routine skill's commands, also on trial.
    ...RUN_WRITABLE.map((name) =>
      name.endsWith("/")
        ? `Edit(/${folder}/${name}**)`
        : `Edit(/${folder}/${name})`,
    ),
    ...OWN_COMMANDS.map((command) => `Bash(ama routine ${command} *)`),
    ...(trial
      ? []
      : [
          ...routine.may.run.map((command) => `Bash(${command})`),
          ...may.map(({ full }) => `Edit(/${full})`),
        ]),
  ];
  const folders = [...new Set(may.map(({ dir }) => dir))];
  // On trial no folder of may opens: in acceptEdits each edit there would go without a question.
  const working = trial ? [] : folders;
  // Claude Code keeps its memory outside the folder, beyond git, the walls,
  // and the trial, and the machine's keepers share it (the keeper skill's
  // lessons). A run reads events from outside, so, sandboxed or not, it
  // neither loads that memory nor writes it.
  const memory = { autoMemoryEnabled: false };
  if (!entry.sandbox) {
    // Only Claude Code takes the rules and the dollars (F5).
    const guard =
      harness === "claude"
        ? {
            sandbox: null,
            settings: {
              permissions: { allow: allowed, additionalDirectories: working },
              ...memory,
            },
            maxTurns: null,
            maxBudgetUsd,
          }
        : null;
    return { guard, permissionMode: null };
  }
  if (!place.secretCache)
    throw new Error("the machine names no folder for its secrets");
  // The file tools run outside the sandbox: a folder of may beyond its
  // walls would open it to them.
  const outside = folders.find(
    (dir) => !write.some((w) => dir === w || dir.startsWith(`${w}/`)),
  );
  if (outside)
    throw new Error(
      `may.write names ${outside}, which SANDBOX.yaml does not let the routine write`,
    );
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
          denyRead: [`${home}/`, ...PRIVATE, place.secretCache],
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
      },
      settings: {
        permissions: {
          allow: [
            ...allowed,
            // The sandbox's domains do not cover WebFetch, which runs in
            // Claude Code's own process. Another domain asks.
            ...entry.domains.map((domain) => `WebFetch(domain:${domain})`),
          ],
          // A deny rule holds in every mode, and wins over every allow rule.
          deny: closed.flatMap((path) => [
            `Edit(/${path})`,
            `Edit(/${path}/**)`,
          ]),
          additionalDirectories: working,
          blockReadsOutsideWorkingDirectories: true,
          blockWritesOutsideWorkingDirectories: true,
          // The allow rules keep WebFetch to the entry's domains only while
          // other domains ask, so no mode may skip the questions.
          disableBypassPermissionsMode: "disable",
        },
        disableAutoMode: "disable",
        ...memory,
        // On macOS git stops at the global config that the walls hide; on
        // Linux it finds none there either (step 0's Result).
        env: { GIT_CONFIG_GLOBAL: "/dev/null" },
      },
      // ROUTINE.md names no limit of turns (P12).
      maxTurns: null,
      maxBudgetUsd,
    },
    // Each action asks that no allow rule names.
    permissionMode: "default",
  };
}
