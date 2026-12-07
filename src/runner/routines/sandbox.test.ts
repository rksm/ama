import { expect, test } from "bun:test";
import { DEFAULT_SANDBOX, type RoutineSettings } from "../../view/routines.ts";
import { harnessRefusal, loadedOrHiding, runStart } from "./sandbox.ts";

const folder = "/home/r/projects/ai/routines/storm/mail-filer";
const place = {
  folder,
  entries: ["ROUTINE.md", "memory.md", "notes", "watch", "lib"],
  outbox: "/home/r/.local/state/ama/routines/mail-filer/runs/3/outbox",
  agentDir: "/home/r/.local/state/ama/sessions/s/agents/mail-filer-r3",
  home: "/home/r",
  secretCache: "/run/user/1000",
};

/** A routine's may and budget: nothing allowed, and no dollars per run. */
function routine(
  may: Partial<RoutineSettings["may"]> = {},
  dollarsPerRun: number | null = null,
): Pick<RoutineSettings, "may" | "budget"> {
  return {
    may: { write: [], run: [], askFirst: [], ...may },
    budget: { runsPerDay: null, dollarsPerWeek: null, dollarsPerRun },
  };
}

/** What each run on Claude Code does without a question, also on trial. */
const ownFiles = [
  `Edit(/${folder}/ROUTINE.md)`,
  `Edit(/${folder}/memory.md)`,
  `Edit(/${folder}/notes/**)`,
  "Bash(ama routine done *)",
  "Bash(ama routine tell *)",
  "Bash(ama routine change *)",
];

test("the default sandbox opens only the run's own places, in the mode that asks", () => {
  const { guard, permissionMode } = runStart(
    place,
    DEFAULT_SANDBOX,
    routine({}, 0.5),
    false,
    "claude",
  );
  expect(permissionMode).toBe("default");
  expect(guard?.maxBudgetUsd).toBe(0.5);
  expect(guard?.sandbox).toMatchObject({
    enabled: true,
    failIfUnavailable: true,
    autoAllowBashIfSandboxed: false,
    allowUnsandboxedCommands: false,
    filesystem: {
      denyRead: ["/home/r/", "/etc/nixos", "/run/user/1000"],
      allowRead: [folder, place.outbox, place.agentDir],
      allowWrite: [place.outbox],
    },
    network: {
      allowedDomains: [],
      strictAllowlist: true,
      allowAllUnixSockets: false,
    },
  });
  expect(guard?.settings).toMatchObject({
    permissions: {
      allow: ownFiles,
      additionalDirectories: [],
      blockReadsOutsideWorkingDirectories: true,
      blockWritesOutsideWorkingDirectories: true,
      disableBypassPermissionsMode: "disable",
    },
    disableAutoMode: "disable",
    autoMemoryEnabled: false,
    env: { GIT_CONFIG_GLOBAL: "/dev/null" },
  });
});

test("the folder's names at the start and the names a harness loads are closed", () => {
  const { guard } = runStart(
    place,
    DEFAULT_SANDBOX,
    routine(),
    false,
    "claude",
  );
  const closed = guard?.sandbox?.filesystem?.denyWrite ?? [];
  // What exists, what the tick runs, git, and what direnv and each harness
  // load; not ROUTINE.md, memory.md, and notes/.
  expect(closed.map((path) => path.slice(folder.length + 1)).sort()).toEqual(
    [
      "watch",
      "lib",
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
      "GEMINI.md",
      ".codex",
      ".pi",
      ".agents",
      ".agent",
    ].sort(),
  );
  const deny = guard?.settings?.permissions?.deny ?? [];
  expect(deny).toContain(`Edit(/${folder}/lib)`);
  expect(deny).toContain(`Edit(/${folder}/lib/**)`);
  expect(deny.some((rule) => /memory\.md|notes|ROUTINE/.test(rule))).toBe(
    false,
  );
});

test("the entry's folders and domains open, with ~ as the home folder", () => {
  const { guard } = runStart(
    place,
    { sandbox: true, write: ["~/Documents", "/srv/x"], domains: ["a.com"] },
    routine(),
    false,
    "claude",
  );
  expect(guard?.sandbox?.filesystem?.allowWrite).toEqual([
    place.outbox,
    "/home/r/Documents",
    "/srv/x",
  ]);
  expect(guard?.sandbox?.network?.allowedDomains).toEqual(["a.com"]);
  expect(guard?.settings?.permissions?.allow).toEqual([
    ...ownFiles,
    "WebFetch(domain:a.com)",
  ]);
  expect(() =>
    runStart(
      place,
      { ...DEFAULT_SANDBOX, write: ["Documents"] },
      routine(),
      false,
      "claude",
    ),
  ).toThrow("no absolute path");
});

test("may's commands and files go without a question, but not on trial (P10, P5)", () => {
  const entry = {
    sandbox: true,
    write: ["~/Documents"],
    domains: [],
  };
  const may = routine({
    write: ["~/Documents/bills/**", "~/Documents/todo.md"],
    run: ["date", "git log *"],
  });
  const { guard } = runStart(place, entry, may, false, "claude");
  expect(guard?.settings?.permissions?.allow).toEqual([
    ...ownFiles,
    "Bash(date)",
    "Bash(git log *)",
    "Edit(//home/r/Documents/bills/**)",
    "Edit(//home/r/Documents/todo.md)",
  ]);
  // The file tools write only in working folders.
  expect(guard?.settings?.permissions?.additionalDirectories).toEqual([
    "/home/r/Documents/bills",
    "/home/r/Documents",
  ]);
  const onTrial = runStart(place, entry, may, true, "claude").guard;
  expect(onTrial?.settings?.permissions?.allow).toEqual(ownFiles);
  expect(onTrial?.settings?.permissions?.additionalDirectories).toEqual([]);
  // Without the folder of Robert's secrets, only a sandboxed run cannot start.
  const noCache = { ...place, secretCache: null };
  expect(() => runStart(noCache, entry, may, false, "claude")).toThrow(
    "no folder for its secrets",
  );
  expect(
    runStart(noCache, { ...entry, sandbox: false }, may, false, "claude").guard,
  ).not.toBeNull();
  // A folder of may outside the entry's walls would open it to the file tools.
  expect(() =>
    runStart(place, entry, routine({ write: ["/srv/x/*"] }), false, "claude"),
  ).toThrow("may.write names /srv/x");
});

test("a run outside the sandbox gets the same rules, no memory, and its budget in its profile's mode, and only on Claude Code", () => {
  const off = { ...DEFAULT_SANDBOX, sandbox: false };
  const may = routine({ run: ["date"] }, 2);
  expect(runStart(place, off, may, false, "claude")).toEqual({
    guard: {
      sandbox: null,
      settings: {
        permissions: {
          allow: [...ownFiles, "Bash(date)"],
          additionalDirectories: [],
        },
        // The keepers' memory, outside git and the trial.
        autoMemoryEnabled: false,
      },
      maxTurns: null,
      maxBudgetUsd: 2,
    },
    permissionMode: null,
  });
  expect(
    runStart(place, off, may, true, "claude").guard?.settings?.permissions
      ?.allow,
  ).toEqual(ownFiles);
  expect(runStart(place, off, may, false, "pi").guard).toBeNull();
});

test("a harness's file or a .gitignore counts also deep in notes/ and in any case", () => {
  expect(loadedOrHiding("notes/a/claude.md")).toBe(true);
  expect(loadedOrHiding("notes/.Claude/settings.json")).toBe(true);
  expect(loadedOrHiding("notes/.GITIGNORE")).toBe(true);
  expect(loadedOrHiding("notes/claude.md.txt")).toBe(false);
  expect(loadedOrHiding("watch")).toBe(false);
});

test("a sandboxed routine runs only on Claude Code", () => {
  expect(harnessRefusal(DEFAULT_SANDBOX, "claude")).toBeNull();
  expect(harnessRefusal(DEFAULT_SANDBOX, "codex")).toContain("codex");
  expect(
    harnessRefusal({ ...DEFAULT_SANDBOX, sandbox: false }, "pi"),
  ).toBeNull();
});
