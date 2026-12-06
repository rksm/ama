import { expect, test } from "bun:test";
import { DEFAULT_SANDBOX } from "../../view/routines.ts";
import { harnessRefusal, runStart } from "./sandbox.ts";

const place = {
  folder: "/home/r/projects/ai/routines/storm/mail-filer",
  outbox: "/home/r/.local/state/ama/routines/mail-filer/runs/3/outbox",
  agentDir: "/home/r/.local/state/ama/sessions/s/agents/mail-filer-r3",
  home: "/home/r",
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
    allowUnsandboxedCommands: false,
    filesystem: {
      denyRead: ["~/"],
      allowRead: [place.folder, place.outbox, place.agentDir],
      allowWrite: [place.outbox],
    },
    network: { allowedDomains: [], strictAllowlist: true },
  });
  // No Unix socket: none is named, and not all are opened.
  expect(guard?.sandbox?.network).not.toHaveProperty("allowAllUnixSockets");
  const deny = guard?.permissions?.deny ?? [];
  expect(deny).toContain(`Edit(/${place.folder}/watch)`);
  expect(deny).toContain(`Edit(/${place.folder}/.claude/**)`);
  expect(deny.some((rule) => rule.includes("memory.md"))).toBe(false);
  expect(guard?.permissions).toMatchObject({
    blockReadsOutsideWorkingDirectories: true,
    blockWritesOutsideWorkingDirectories: true,
  });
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
  expect(guard?.permissions?.additionalDirectories).toEqual([
    "/home/r/Documents",
    "/srv/x",
  ]);
  expect(guard?.sandbox?.network?.allowedDomains).toEqual(["a.com"]);
});

test("a run outside the sandbox gets only its budget, and only on Claude Code", () => {
  const off = { ...DEFAULT_SANDBOX, sandbox: false };
  expect(runStart(place, off, { dollarsPerRun: 2 }, "claude")).toEqual({
    guard: {
      sandbox: null,
      permissions: null,
      maxTurns: null,
      maxBudgetUsd: 2,
    },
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
