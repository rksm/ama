import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { record } from "../server/fixtures/record.ts";
import {
  analyzeTranscript,
  checkTmpPaths,
  computeResumeOrder,
  formatInterruptedMarkdown,
  inspectInterrupted,
  readRunnerErrors,
} from "./interrupted.ts";
import { agentDir, sessionPaths } from "./paths.ts";
import { RECORD } from "./record.ts";
import { LOG } from "./runner.ts";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ama-interrupted-test-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("analyzeTranscript (claude)", () => {
  test("ignores metadata tail entries after a completed assistant reply", () => {
    const lines = [
      { type: "user", message: { content: "Fix the bug" } },
      {
        type: "assistant",
        message: {
          id: "m1",
          model: "claude-opus-5-5",
          stop_reason: "end_turn",
          content: [{ type: "text", text: "Fixed it." }],
        },
      },
      { type: "cost-state", cost: 0.1 },
      { type: "tools-used", tools: ["Edit"] },
      { type: "mode", mode: "default" },
      { type: "permission-mode", permissionMode: "bypassPermissions" },
      { type: "atis-latch", value: true },
      { type: "ai-title", title: "Fix bug" },
      { type: "last-prompt", prompt: "Fix the bug" },
      { type: "file-history-snapshot", snapshot: {} },
      { type: "pr-link", url: "https://example.com/pr/1" },
      { type: "api-request-blob", bytes: 10 },
      { type: "attachment", attachment: { type: "date" } },
      { type: "queue-operation", operation: "dequeue" },
    ];
    expect(analyzeTranscript("claude", lines)).toEqual([]);
  });

  test("detects unanswered tool_use, tool_result without reply, and resume-interrupted marker", () => {
    const unanswered = analyzeTranscript("claude", [
      { type: "user", message: { content: "Run tests" } },
      {
        type: "assistant",
        message: {
          id: "m1",
          model: "claude-opus-5-5",
          stop_reason: "tool_use",
          content: [
            {
              type: "tool_use",
              id: "tu_1",
              name: "Bash",
              input: { command: "just test" },
            },
          ],
        },
      },
      { type: "cost-state" },
    ]);
    expect(unanswered).toHaveLength(1);
    expect(unanswered[0]?.kind).toBe("mid-turn-cutoff");
    expect(unanswered[0]?.detail).toContain("Bash: just test");

    const trailingResult = analyzeTranscript("claude", [
      {
        type: "assistant",
        message: {
          id: "m1",
          model: "claude-opus-5-5",
          stop_reason: "tool_use",
          content: [
            {
              type: "tool_use",
              id: "tu_1",
              name: "Bash",
              input: { command: "cargo test" },
            },
          ],
        },
      },
      {
        type: "user",
        message: {
          content: [
            { type: "tool_result", tool_use_id: "tu_1", content: "ok" },
          ],
        },
      },
      { type: "last-prompt" },
    ]);
    expect(trailingResult).toHaveLength(1);
    expect(trailingResult[0]?.kind).toBe("mid-turn-cutoff");
    expect(trailingResult[0]?.detail).toContain("tool_result");

    const resumeInterrupted = analyzeTranscript("claude", [
      {
        type: "assistant",
        message: {
          id: "m1",
          model: "claude-opus-5-5",
          stop_reason: "tool_use",
          content: [
            {
              type: "tool_use",
              id: "tu_2",
              name: "Bash",
              input: { command: "bench --remote host-a" },
            },
          ],
        },
      },
      {
        type: "user",
        message: {
          content: [
            {
              type: "tool_result",
              tool_use_id: "tu_2",
              content: "[Tool call interrupted: process exited]",
              is_error: true,
            },
          ],
        },
      },
    ]);
    expect(resumeInterrupted).toHaveLength(1);
    expect(resumeInterrupted[0]?.kind).toBe("mid-turn-cutoff");
    expect(resumeInterrupted[0]?.detail).toContain("resume-interrupted");
    expect(resumeInterrupted[0]?.detail).toContain("bench --remote host-a");
  });

  test("detects killed background watches/monitors and traces back to the Bash/Monitor call", () => {
    const single = analyzeTranscript("claude", [
      {
        type: "assistant",
        message: {
          id: "m1",
          model: "claude-opus-5-5",
          stop_reason: "tool_use",
          content: [
            {
              type: "tool_use",
              id: "tu_mon",
              name: "Monitor",
              input: {
                description: "watch worker-a",
                command: "ama watch storm:worker-a",
              },
            },
          ],
        },
      },
      {
        type: "user",
        message: {
          content: [
            {
              type: "tool_result",
              tool_use_id: "tu_mon",
              content: "Monitor started (task mon123).",
            },
          ],
        },
      },
      {
        type: "assistant",
        message: {
          id: "m2",
          model: "claude-opus-5-5",
          stop_reason: "end_turn",
          content: [{ type: "text", text: "Watching worker-a now." }],
        },
      },
      {
        type: "user",
        message: {
          content:
            "<task-notification>\n<task-id>mon123</task-id>\n<status>stopped</status>\n<summary>stopped</summary>\n</task-notification>",
        },
      },
    ]);
    expect(single).toHaveLength(1);
    expect(single[0]?.kind).toBe("stopped-background");
    expect(single[0]?.detail).toContain("mon123");
    expect(single[0]?.detail).toContain("watch worker-a");

    const orphan = analyzeTranscript("claude", [
      {
        type: "assistant",
        message: {
          id: "m1",
          model: "claude-opus-5-5",
          stop_reason: "tool_use",
          content: [
            {
              type: "tool_use",
              id: "tu_bg",
              name: "Bash",
              input: {
                description: "tail build log",
                command: "tail -f /tmp/build.log",
                run_in_background: true,
              },
            },
          ],
        },
      },
      {
        type: "user",
        message: {
          content: [
            {
              type: "tool_result",
              tool_use_id: "tu_bg",
              content:
                "Command running in background with ID: sh999. Output is being written to: /tmp/sh999.output",
            },
          ],
        },
      },
      {
        type: "assistant",
        message: {
          id: "m2",
          model: "claude-opus-5-5",
          stop_reason: "end_turn",
          content: [{ type: "text", text: "Tailing build log." }],
        },
      },
      {
        type: "attachment",
        attachment: {
          type: "queued_command",
          prompt:
            "<task-notification>\n<task-id>__orphan_summary__:shell</task-id>\n<status>stopped</status>\n<summary>1 background shell stopped</summary>\n</task-notification>",
        },
      },
    ]);
    expect(orphan).toHaveLength(1);
    expect(orphan[0]?.kind).toBe("stopped-background");
    expect(orphan[0]?.detail).toContain("sh999");
    expect(orphan[0]?.detail).toContain("tail build log");
  });
});

describe("analyzeTranscript (antigravity, codex, pi)", () => {
  test("antigravity: clean final PLANNER_RESPONSE passes even with restart notice when no bg task ran", () => {
    const clean = analyzeTranscript("antigravity", [
      {
        step_index: 0,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        status: "DONE",
      },
      {
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        content: "All set.",
      },
      {
        step_index: 2,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        content:
          "[Notice] All your subagents and background tasks have been stopped due to server restart.",
      },
    ]);
    expect(clean).toEqual([]);
  });

  test("antigravity: detects unfinished step and stopped background task", () => {
    const midTurn = analyzeTranscript("antigravity", [
      {
        step_index: 0,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        status: "DONE",
      },
      {
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [
          { name: "run_command", args: { CommandLine: "just test" } },
        ],
      },
      {
        step_index: 2,
        source: "MODEL",
        type: "GENERIC",
        status: "DONE",
        content: "ok",
      },
    ]);
    expect(midTurn).toHaveLength(1);
    expect(midTurn[0]?.kind).toBe("mid-turn-cutoff");

    const bgKilled = analyzeTranscript("antigravity", [
      {
        step_index: 0,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        status: "DONE",
      },
      {
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [
          { name: "run_command", args: { CommandLine: "sleep 60" } },
        ],
      },
      {
        step_index: 2,
        source: "MODEL",
        type: "GENERIC",
        status: "RUNNING",
        content:
          "Tool is running as a background task with task id: conv/task-2\n",
      },
      {
        step_index: 3,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        content: "Waiting for background task.",
      },
      {
        step_index: 4,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        content:
          "[Notice] All your subagents and background tasks have been stopped due to server restart.",
      },
    ]);
    expect(bgKilled).toHaveLength(1);
    expect(bgKilled[0]?.kind).toBe("stopped-background");
    expect(bgKilled[0]?.detail).toContain("task-2");
    expect(bgKilled[0]?.detail).toContain("sleep 60");
  });

  test("codex: detects missing task_complete and unanswered tool call, ignores completed turn", () => {
    const clean = analyzeTranscript("codex", [
      { type: "event_msg", payload: { type: "user_message", message: "hi" } },
      {
        type: "event_msg",
        payload: { type: "agent_message", message: "done" },
      },
      { type: "event_msg", payload: { type: "task_complete" } },
    ]);
    expect(clean).toEqual([]);

    const cutoff = analyzeTranscript("codex", [
      {
        type: "event_msg",
        payload: { type: "item_completed", item: { type: "UserMessage" } },
      },
      {
        type: "response_item",
        payload: { type: "custom_tool_call", call_id: "c1", name: "exec" },
      },
    ]);
    expect(cutoff).toHaveLength(1);
    expect(cutoff[0]?.kind).toBe("mid-turn-cutoff");
    expect(cutoff[0]?.detail).toContain("exec");
  });

  test("pi: checks active branch leaf message", () => {
    const clean = analyzeTranscript("pi", [
      {
        type: "message",
        id: "1",
        parentId: null,
        message: { role: "user", content: "hi" },
      },
      {
        type: "message",
        id: "2",
        parentId: "1",
        message: { role: "assistant", stopReason: "stop", content: [] },
      },
    ]);
    expect(clean).toEqual([]);

    const aborted = analyzeTranscript("pi", [
      {
        type: "message",
        id: "1",
        parentId: null,
        message: { role: "user", content: "hi" },
      },
      {
        type: "message",
        id: "2",
        parentId: "1",
        message: {
          role: "assistant",
          stopReason: "aborted",
          errorMessage: "Request was aborted",
        },
      },
    ]);
    expect(aborted).toHaveLength(1);
    expect(aborted[0]?.kind).toBe("mid-turn-cutoff");
    expect(aborted[0]?.detail).toContain("aborted");
  });
});

describe("inspectInterrupted end-to-end", () => {
  test("scans live agents including subagents, closed/unreadable records, held queues, /tmp paths, and bottom-up order", async () => {
    const stateDir = join(dir, "state");
    const claudeDir = join(dir, "claude");
    const projectDir = join(claudeDir, "projects", "demo");
    const existingCwd = join(dir, "work");
    const missingCwd = join(dir, "gone-work");
    const existingTmp = join(
      tmpdir(),
      `ama-interrupted-present-${process.pid}`,
    );
    mkdirSync(projectDir, { recursive: true });
    mkdirSync(existingCwd, { recursive: true });
    writeFileSync(existingTmp, "ok");

    try {
      const env = {
        AMA_STATE_DIR: stateDir,
        AMA_RUNTIME_DIR: join(dir, "run"),
        HOME: dir,
      };
      const paths = sessionPaths("test", env);
      mkdirSync(paths.agents, { recursive: true });

      const writeAgent = (
        rec: ReturnType<typeof record>,
        logLines?: string[],
      ) => {
        const d = agentDir(paths, rec.id);
        mkdirSync(d, { recursive: true });
        writeFileSync(join(d, RECORD), JSON.stringify(rec));
        if (logLines) writeFileSync(join(d, LOG), `${logLines.join("\n")}\n`);
      };

      // 1. Clean idle agent: should NOT appear in interrupted.
      writeFileSync(
        join(projectDir, "s-clean.jsonl"),
        `${JSON.stringify({
          type: "assistant",
          message: {
            id: "m1",
            model: "claude-opus-5-5",
            stop_reason: "end_turn",
            content: [{ type: "text", text: "All done." }],
          },
        })}\n`,
      );
      writeAgent(
        record({
          id: "clean-1",
          session: "test",
          name: "Clean",
          cwd: existingCwd,
          harness: "claude",
          conversation: {
            source: "ama:claude",
            agent: "claude",
            kind: "id",
            value: "s-clean",
            configDir: claudeDir,
          },
        }),
      );

      // 2. Interrupted subagent (leaf worker) referencing an existing and a missing /tmp path.
      const missingTmp = "/tmp/ama-interrupted-definitely-missing-xyz";
      writeFileSync(
        join(projectDir, "s-worker.jsonl"),
        `${JSON.stringify({
          type: "assistant",
          message: {
            id: "m1",
            model: "claude-opus-5-5",
            stop_reason: "tool_use",
            content: [
              {
                type: "tool_use",
                id: "tu_w",
                name: "Bash",
                input: { command: `cat ${existingTmp} ${missingTmp}` },
              },
            ],
          },
        })}\n`,
      );
      writeAgent(
        record({
          id: "worker-1",
          session: "test",
          name: "Worker",
          parent: "coord-1",
          cwd: existingCwd,
          harness: "claude",
          conversation: {
            source: "ama:claude",
            agent: "claude",
            kind: "id",
            value: "s-worker",
            configDir: claudeDir,
          },
        }),
      );

      // 3. Interrupted parent coordinator with a held queue item and runner.log error since boot.
      writeAgent(
        record({
          id: "coord-1",
          session: "test",
          name: "Coordinator",
          cwd: missingCwd,
          harness: "claude",
          queue: [
            {
              id: "q1",
              text: "Worker finished phase 1",
              images: [],
              held: true,
            },
          ],
        }),
        [
          "2026-12-03T14:00:00.000Z harness failed to reconnect",
          "2026-12-03T12:00:00.000Z old error before boot",
        ],
      );

      // 4. Closed agent from previous boot shutdown, plus an older shutdown that should be ignored.
      mkdirSync(paths.boots, { recursive: true });
      writeFileSync(join(paths.boots, "new-boot"), "old-boot\n");
      writeAgent(
        record({
          id: "failed-resume",
          session: "test",
          name: "Failed resume",
          cwd: existingCwd,
          activity: "closed",
          run: { pid: 99, version: "1", startedAt: 1, bootId: "old-boot" },
          closed: {
            at: Date.parse("2026-12-03T13:55:00.000Z"),
            by: "shutdown",
            reason: "the machine restarted",
            turn: true,
            call: { tool: "Bash", title: "just test", harnessId: "h1" },
          },
        }),
      );
      writeAgent(
        record({
          id: "ancient-shutdown",
          session: "test",
          name: "Ancient shutdown",
          cwd: existingCwd,
          activity: "closed",
          run: {
            pid: 50,
            version: "1",
            startedAt: 1,
            bootId: "much-older-boot",
          },
          closed: {
            at: Date.parse("2026-11-19T21:52:58.000Z"),
            by: "shutdown",
            reason: "the machine restarted",
            turn: false,
            call: null,
          },
        }),
      );

      // 4b. Actively working agent with unanswered tool_use: should NOT be flagged as mid-turn-cutoff.
      writeFileSync(
        join(projectDir, "s-working.jsonl"),
        `${JSON.stringify({
          type: "assistant",
          message: {
            id: "m1",
            model: "claude-opus-5-5",
            stop_reason: "tool_use",
            content: [
              {
                type: "tool_use",
                id: "tu_live",
                name: "Bash",
                input: { command: "just test" },
              },
            ],
          },
        })}\n`,
      );
      writeAgent(
        record({
          id: "active-1",
          session: "test",
          name: "Active",
          cwd: existingCwd,
          activity: "working",
          harness: "claude",
          conversation: {
            source: "ama:claude",
            agent: "claude",
            kind: "id",
            value: "s-working",
            configDir: claudeDir,
          },
        }),
      );

      // 5. Unreadable record.
      const badDir = agentDir(paths, "broken-1");
      mkdirSync(badDir, { recursive: true });
      writeFileSync(join(badDir, RECORD), "{not valid json");

      const report = await inspectInterrupted(
        "test",
        env,
        {},
        {
          now: () => Date.parse("2026-12-03T14:10:00.000Z"),
          machine: async () => ({
            bootId: "new-boot",
            bootAt: "2026-12-03T14:00:00.000Z",
            tmp: { fstype: "ext4", persistent: true },
            failedUnits: ["ama-agent-test_broken-1.service"],
          }),
          runnerLives: async (_session, id) => id !== "failed-resume",
        },
      );

      expect(report.scanned).toBe(4); // clean-1, active-1, worker-1 (subagent!), coord-1
      expect(report.unreadable).toHaveLength(1);
      expect(report.unreadable[0]?.id).toBe("broken-1");
      expect(report.closed).toHaveLength(1);
      expect(report.closed[0]?.id).toBe("failed-resume");
      expect(report.interrupted.map((a) => a.id).sort()).toEqual([
        "coord-1",
        "worker-1",
      ]);

      // Bottom-up resume order: worker-1 (tier 0) before coord-1 (tier 1).
      expect(report.resumeOrder).toEqual([
        {
          tier: 0,
          id: "worker-1",
          name: "Worker",
          parent: "coord-1",
          children: [],
        },
        {
          tier: 1,
          id: "coord-1",
          name: "Coordinator",
          parent: null,
          children: ["worker-1"],
        },
      ]);

      const worker = report.interrupted.find((a) => a.id === "worker-1");
      expect(worker?.tmpPaths).toEqual([
        { path: existingTmp, exists: true },
        { path: missingTmp, exists: false },
      ]);

      const coord = report.interrupted.find((a) => a.id === "coord-1");
      expect(coord?.signals.map((s) => s.kind)).toEqual([
        "missing-cwd",
        "held-queue",
        "runner-log-error",
      ]);
      expect(coord?.runnerErrors).toHaveLength(1);

      const md = formatInterruptedMarkdown(report);
      expect(md).toContain("Tier 0 — standalone & leaf workers");
      expect(md).toContain("Tier 1 — parents / coordinators");
      expect(md).toContain("broken-1");
      expect(md).toContain("failed-resume");
    } finally {
      rmSync(existingTmp, { force: true });
    }
  });

  test("computeResumeOrder handles multi-level chains and cycles safely", () => {
    const order = computeResumeOrder([
      { id: "root", name: "Root", parent: null },
      { id: "mid", name: "Mid", parent: "root" },
      { id: "leaf", name: "Leaf", parent: "mid" },
      { id: "solo", name: "Solo", parent: "non-interrupted-parent" },
    ]);
    expect(order.map((s) => [s.tier, s.id])).toEqual([
      [0, "leaf"],
      [0, "solo"],
      [1, "mid"],
      [2, "root"],
    ]);
  });

  test("readRunnerErrors filters by timestamp and benign/agent-name lines, and checkTmpPaths cleans paths", async () => {
    const log = join(dir, "runner.log");
    writeFileSync(
      log,
      [
        "2026-12-03T10:00:00.000Z error too old",
        "2026-12-03T14:05:00.000Z holder: 1234 holds the agent fix-timeout",
        "2026-12-03T14:05:15.000Z codex: \u001b[2m2026-12-03T14:05:15Z\u001b[0m \u001b[32m INFO\u001b[0m app_server.request{error=none}",
        "2026-12-03T14:05:20.000Z codex: 2026-12-03T14:05:20Z ERROR codex_app_server: Codex could not find bubblewrap on PATH. Install bubblewrap.",
        "2026-12-03T14:05:30.000Z started fix-timeout ok",
        "2026-12-03T14:06:00.000Z harness killed with SIGTERM",
      ].join("\n"),
    );
    const errs = await readRunnerErrors(
      log,
      Date.parse("2026-12-03T14:00:00.000Z"),
      "fix-timeout",
    );
    expect(errs).toHaveLength(1);
    expect(errs[0]).toContain("SIGTERM");

    const checked = await checkTmpPaths([
      'see "/tmp/no-such-file-12345.log":42:err and /tmp/claude-1000/tasks/abc.output.',
    ]);
    expect(checked).toEqual([
      { path: "/tmp/no-such-file-12345.log", exists: false },
    ]);
  });
});
