import { expect, test } from "bun:test";
import { DEFAULT_SANDBOX } from "../../view/routines.ts";
import { harnessRefusal, runStart } from "./sandbox.ts";

const folder = "/home/r/projects/ai/routines/storm/mail-filer";
const place = {
  folder,
  entries: ["ROUTINE.md", "memory.md", "notes", "watch", "lib"],
  outbox: "/home/r/.local/state/ama/routines/mail-filer/runs/3/outbox",
  agentDir: "/home/r/.local/state/ama/sessions/s/agents/mail-filer-r3",
  home: "/home/r",
  secretCache: "/run/user/1000",
};
const noBudget = { dollarsPerRun: null };

test("the default sandbox opens only the run's own places, in acceptEdits", () => {
  const { guard, permissionMode } = runStart(
    place,
    DEFAULT_SANDBOX,
    { dollarsPerRun: 0.5 },
    "claude",
  );
  expect(permissionMode).toBe("acceptEdits");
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
      allow: [],
      blockReadsOutsideWorkingDirectories: true,
      blockWritesOutsideWorkingDirectories: true,
      disableBypassPermissionsMode: "disable",
    },
    disableAutoMode: "disable",
    autoMemoryEnabled: false,
  });
});

test("the folder's names at the start and the names a harness loads are closed", () => {
  const { guard } = runStart(place, DEFAULT_SANDBOX, noBudget, "claude");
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
    noBudget,
    "claude",
  );
  expect(guard?.sandbox?.filesystem?.allowWrite).toEqual([
    place.outbox,
    "/home/r/Documents",
    "/srv/x",
  ]);
  expect(guard?.settings?.permissions?.additionalDirectories).toEqual([
    "/home/r/Documents",
    "/srv/x",
  ]);
  expect(guard?.sandbox?.network?.allowedDomains).toEqual(["a.com"]);
  expect(guard?.settings?.permissions?.allow).toEqual([
    "WebFetch(domain:a.com)",
  ]);
  expect(() =>
    runStart(
      place,
      { ...DEFAULT_SANDBOX, write: ["Documents"] },
      noBudget,
      "claude",
    ),
  ).toThrow("no absolute path");
});

test("a run outside the sandbox gets only its budget, and only on Claude Code", () => {
  const off = { ...DEFAULT_SANDBOX, sandbox: false };
  expect(runStart(place, off, { dollarsPerRun: 2 }, "claude")).toEqual({
    guard: { sandbox: null, settings: null, maxTurns: null, maxBudgetUsd: 2 },
    permissionMode: null,
  });
  expect(runStart(place, off, noBudget, "claude").guard).toBeNull();
  expect(runStart(place, off, { dollarsPerRun: 2 }, "pi").guard).toBeNull();
});

test("a sandboxed routine runs only on Claude Code", () => {
  expect(harnessRefusal(DEFAULT_SANDBOX, "claude")).toBeNull();
  expect(harnessRefusal(DEFAULT_SANDBOX, "codex")).toContain("codex");
  expect(
    harnessRefusal({ ...DEFAULT_SANDBOX, sandbox: false }, "pi"),
  ).toBeNull();
});
