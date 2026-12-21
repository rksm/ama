import { expect, test } from "bun:test";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  readLastActivity,
  type Agent as TranscriptAgent,
} from "../ai/transcript.ts";
import { isShown } from "../conversation/entries.ts";
import type { ModelSetting } from "../conversation/model.ts";
import { parseLines, type Ssh, type TaskLines } from "../conversation/read.ts";
import { foldTasks, type Tasks } from "../conversation/tasks.ts";
import { record } from "../server/fixtures/record.ts";
import { until } from "../server/fixtures/until.ts";
import { type AgentFacts, trackFacts } from "./facts.ts";
import { observations } from "./observations.ts";
import type { AgentRecord, Conversation } from "./record.ts";

function conv(agent: string, value: string, configDir = "/cfg"): Conversation {
  return {
    source: `runner:${agent}`,
    agent,
    kind: "id",
    value,
    configDir,
  };
}

function claudeRecord(
  id: string,
  patch: Partial<AgentRecord> = {},
): AgentRecord {
  return record({
    id,
    harness: "claude",
    conversation: conv("claude", `sess-${id}`),
    ...patch,
  });
}

test("first sight reads all three, passes local ssh and agent shape, and skips readTasks for non-task harnesses", async () => {
  const seenActivity: { agent: TranscriptAgent; ssh: Ssh }[] = [];
  const seenModel: { agent: TranscriptAgent; ssh: Ssh }[] = [];
  const seenTasks: { agent: TranscriptAgent; ssh: Ssh; kept?: TaskLines }[] =
    [];
  const emitted: { id: string; facts: AgentFacts }[] = [];

  const tasksValue: Tasks = {
    list: [{ id: "1", subject: "Ship it", active: null, status: "pending" }],
    background: [],
  };

  const tracker = trackFacts((id, facts) => emitted.push({ id, facts }), {
    readLastActivity: async (agent, ssh) => {
      seenActivity.push({ agent, ssh });
      return "2026-12-16T10:00:00.000Z";
    },
    readModel: async (agent, ssh) => {
      seenModel.push({ agent, ssh });
      return { model: "claude-opus-5-5", effort: "high" };
    },
    readTasks: async (agent, ssh, kept) => {
      seenTasks.push({ agent, ssh, kept });
      return { tasks: tasksValue, kept: { file: "1 /f", end: 10, text: "" } };
    },
    transcriptStamp: () => "v1",
    pollMs: 60_000,
  });

  try {
    tracker.update(claudeRecord("a1", { activity: "working" }));
    tracker.update(
      record({
        id: "a2",
        harness: "codex",
        conversation: conv("codex", "thread-2"),
        activity: "idle",
      }),
    );

    await until(() => emitted.length === 2, "both first-sight reads");

    expect(
      seenActivity.map((s) => [s.agent.id, s.agent.status, s.ssh]),
    ).toEqual([
      ["a1", "working", null],
      ["a2", "idle", null],
    ]);
    expect(seenModel.map((s) => [s.agent.id, s.ssh])).toEqual([
      ["a1", null],
      ["a2", null],
    ]);
    // Only Claude calls readTasks; Codex does not.
    expect(seenTasks.map((s) => [s.agent.id, s.ssh, s.kept])).toEqual([
      ["a1", null, undefined],
    ]);

    expect(emitted.find((e) => e.id === "a1")?.facts).toEqual({
      lastActivity: "2026-12-16T10:00:00.000Z",
      model: { model: "claude-opus-5-5", effort: "high" },
      tasks: tasksValue,
    });
    expect(emitted.find((e) => e.id === "a2")?.facts).toEqual({
      lastActivity: "2026-12-16T10:00:00.000Z",
      model: { model: "claude-opus-5-5", effort: "high" },
      tasks: null,
    });
  } finally {
    tracker.stop();
  }
});

test("seq change and conversation value or configDir change read at once; unrelated record changes do not", async () => {
  const reads: string[] = [];
  const keptEnds: (number | null)[] = [];
  let n = 0;

  const tracker = trackFacts(() => {}, {
    readLastActivity: async (agent) => {
      reads.push(agent.conversation?.value ?? "");
      return null;
    },
    readModel: async () => ({ model: null, effort: null }),
    readTasks: async (_agent, _ssh, kept) => {
      keptEnds.push(kept?.end ?? null);
      n++;
      return {
        tasks: { list: [], background: [] },
        kept: { file: "f", end: n * 10, text: "" },
      };
    },
    transcriptStamp: () => "v1",
    pollMs: 60_000,
  });

  try {
    const base = claudeRecord("a1", { seq: 1 });
    tracker.update(base);
    await until(() => reads.length === 1, "first sight");

    // Unrelated field change (name, readTurns) triggers no read.
    tracker.update({ ...base, name: "renamed", readTurns: 1 });
    await Bun.sleep(15);
    expect(reads).toHaveLength(1);

    // seq change reads at once, keeping task lines across turns.
    tracker.update({ ...base, seq: 2 });
    await until(() => reads.length === 2, "seq change");
    expect(keptEnds).toEqual([null, 10]);

    // Another conversation value reads at once and drops old kept lines.
    const moved = { ...base, seq: 2, conversation: conv("claude", "sess-b") };
    tracker.update(moved);
    await until(() => reads.length === 3, "conversation value change");
    expect(keptEnds).toEqual([null, 10, null]);

    // Another configDir reads at once and drops old kept lines.
    tracker.update({
      ...moved,
      conversation: conv("claude", "sess-b", "/other-cfg"),
    });
    await until(() => reads.length === 4, "configDir change");
    expect(keptEnds).toEqual([null, 10, null, null]);
  } finally {
    tracker.stop();
  }
});

test("working agent polls only when its transcript stamp changed", async () => {
  let stamp = "v1";
  let reads = 0;
  const emitted: AgentFacts[] = [];

  const tracker = trackFacts((_id, facts) => emitted.push(facts), {
    readLastActivity: async () => {
      reads++;
      return `2026-12-16T10:00:0${reads}.000Z`;
    },
    readModel: async () => ({ model: null, effort: null }),
    readTasks: async () => null,
    transcriptStamp: () => stamp,
    pollMs: 15,
  });

  try {
    tracker.update(claudeRecord("a1", { activity: "working" }));
    await until(() => reads === 1, "first read");

    // Several poll ticks with unchanged stamp trigger no reads.
    await Bun.sleep(55);
    expect(reads).toBe(1);

    // Changing the stamp triggers exactly one poll read.
    stamp = "v2";
    await until(() => reads === 2, "poll read after stamp change");
    await Bun.sleep(55);
    expect(reads).toBe(2);
    expect(emitted.map((f) => f.lastActivity)).toEqual([
      "2026-12-16T10:00:01.000Z",
      "2026-12-16T10:00:02.000Z",
    ]);
  } finally {
    tracker.stop();
  }
});

test("settle read fires once after a turn ends, and is cancelled if work resumes", async () => {
  let reads = 0;
  const emitted: AgentFacts[] = [];

  const tracker = trackFacts((_id, facts) => emitted.push(facts), {
    readLastActivity: async () => {
      reads++;
      return `2026-12-16T10:00:0${reads}.000Z`;
    },
    readModel: async () => ({ model: null, effort: null }),
    readTasks: async () => null,
    transcriptStamp: () => "v1",
    pollMs: 60_000,
    settleMs: 35,
  });

  try {
    const working = claudeRecord("a1", { activity: "working", seq: 1 });
    tracker.update(working);
    await until(() => reads === 1, "first read");

    // Turn ends (seq rises too): immediate seq read + one settle read after settleMs.
    tracker.update({ ...working, activity: "idle", seq: 2 });
    await until(() => reads === 2, "end-of-turn seq read");
    expect(reads).toBe(2);

    await until(() => reads === 3, "settle read");
    // No further reads while idle.
    await Bun.sleep(60);
    expect(reads).toBe(3);

    // Start another turn, leave working, then resume before settleMs elapses:
    // the cancelled settle read must not run.
    tracker.update({ ...working, activity: "working", seq: 3 });
    await until(() => reads === 4, "turn 2 start read");
    tracker.update({ ...working, activity: "idle", seq: 3 }); // no seq change, only arms settle
    await Bun.sleep(10);
    tracker.update({ ...working, activity: "working", seq: 3 }); // cancels settle
    await Bun.sleep(60);
    expect(reads).toBe(4);
  } finally {
    tracker.stop();
  }
});

test("at most one read per agent at a time; multiple changes during a read cause exactly one more look", async () => {
  let active = 0;
  let maxActive = 0;
  const started: number[] = [];
  const gates: (() => void)[] = [];

  const tracker = trackFacts(() => {}, {
    readLastActivity: async (agent) => {
      active++;
      maxActive = Math.max(maxActive, active);
      started.push(Number(agent.conversation?.value.split("-")[1] ?? 0));
      const gate = Promise.withResolvers<void>();
      gates.push(gate.resolve);
      await gate.promise;
      active--;
      return null;
    },
    readModel: async () => ({ model: null, effort: null }),
    readTasks: async () => null,
    transcriptStamp: () => "v1",
    pollMs: 60_000,
  });

  try {
    const base = claudeRecord("a1", {
      seq: 1,
      conversation: conv("claude", "s-1"),
    });
    tracker.update(base);
    await until(() => gates.length === 1, "first read in flight");

    // Three seq changes arrive while the first read is still running.
    tracker.update({ ...base, seq: 2 });
    tracker.update({ ...base, seq: 3 });
    tracker.update({ ...base, seq: 4 });
    await Bun.sleep(15);
    expect(gates).toHaveLength(1);
    expect(maxActive).toBe(1);

    // Finishing the first read triggers exactly one follow-up read.
    gates[0]?.();
    await until(() => gates.length === 2, "follow-up read started");
    expect(maxActive).toBe(1);

    gates[1]?.();
    await Bun.sleep(20);
    expect(gates).toHaveLength(2);
    expect(started).toEqual([1, 1]);
  } finally {
    tracker.stop();
  }
});

test("readsAtOnce bounds concurrent reads across agents", async () => {
  let active = 0;
  let maxActive = 0;
  const gates: (() => void)[] = [];
  const finished: string[] = [];

  const tracker = trackFacts((id) => finished.push(id), {
    readLastActivity: async () => {
      active++;
      maxActive = Math.max(maxActive, active);
      const gate = Promise.withResolvers<void>();
      gates.push(gate.resolve);
      await gate.promise;
      active--;
      return "2026-12-16T10:00:00.000Z";
    },
    readModel: async () => ({ model: null, effort: null }),
    readTasks: async () => null,
    transcriptStamp: () => "v1",
    readsAtOnce: 3,
    pollMs: 60_000,
  });

  try {
    for (let i = 0; i < 10; i++) {
      tracker.update(claudeRecord(`a${i}`));
    }
    await until(() => gates.length === 3, "first 3 reads started");
    await Bun.sleep(15);
    expect(gates).toHaveLength(3);
    expect(maxActive).toBe(3);

    // Drain the queue in waves.
    while (finished.length < 10) {
      const next = gates.shift();
      if (next) next();
      else await Bun.sleep(5);
    }
    expect(maxActive).toBe(3);
    expect(finished).toHaveLength(10);
  } finally {
    tracker.stop();
  }
});

test("idle agent with a running monitor re-folds kept lines by the clock without a file read", async () => {
  const startMs = Date.parse("2026-12-16T10:00:00.000Z");
  let clock = startMs;
  let taskReads = 0;
  const emitted: AgentFacts[] = [];

  // Real Claude Monitor call + result (expires in 5m = 300_000 ms).
  const monitorLines = [
    JSON.stringify({
      type: "assistant",
      timestamp: "2026-12-16T10:00:00.000Z",
      message: {
        role: "assistant",
        content: [
          {
            type: "tool_use",
            id: "toolu_m1",
            name: "Monitor",
            input: {
              command: "tail -F build.log",
              description: "watch build.log",
              timeout_ms: 300_000,
            },
          },
        ],
      },
    }),
    JSON.stringify({
      type: "user",
      timestamp: "2026-12-16T10:00:00.000Z",
      message: {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "toolu_m1",
            content: "Monitor started (task bx5rh3rd2, expires in 5m).",
            is_error: false,
          },
        ],
      },
    }),
  ].join("\n");

  const tracker = trackFacts((_id, facts) => emitted.push(facts), {
    readLastActivity: async () => "2026-12-16T10:00:00.000Z",
    readModel: async () => ({ model: null, effort: null }),
    readTasks: async () => {
      taskReads++;
      return {
        tasks: foldTasks(parseLines(monitorLines, "claude"), clock),
        kept: {
          file: "1 /t.jsonl",
          end: monitorLines.length,
          text: monitorLines,
        },
      };
    },
    transcriptStamp: () => "v1",
    now: () => clock,
    pollMs: 15,
  });

  try {
    tracker.update(claudeRecord("a1", { activity: "idle" }));
    await until(() => emitted.length === 1, "initial read");
    expect(emitted[0]?.tasks?.background[0]?.status).toBe("running");
    expect(taskReads).toBe(1);

    // Before timeout: poll ticks refold to the same state -> no emit, no file read.
    clock = startMs + 299_000;
    await Bun.sleep(45);
    expect(emitted).toHaveLength(1);
    expect(taskReads).toBe(1);

    // Past timeout: poll tick re-folds kept lines and emits expired, with no file read.
    clock = startMs + 301_000;
    await until(() => emitted.length === 2, "monitor expiry emission");
    expect(emitted[1]?.tasks?.background[0]?.status).toBe("expired");
    expect(emitted[1]?.tasks?.background[0]?.outcome).toBe("expired");
    expect(taskReads).toBe(1);
  } finally {
    tracker.stop();
  }
});

test("model read is skipped only when the record names both model and effort", async () => {
  const modelCalls: string[] = [];
  const emitted = new Map<string, AgentFacts>();

  const tracker = trackFacts((id, facts) => emitted.set(id, facts), {
    readLastActivity: async () => null,
    readModel: async (agent): Promise<ModelSetting> => {
      modelCalls.push(agent.id);
      return { model: "claude-opus-5-5", effort: "high" };
    },
    readTasks: async () => null,
    transcriptStamp: () => "v1",
    pollMs: 60_000,
  });

  try {
    tracker.update(
      claudeRecord("both", { model: "claude-sonnet-5-5", effort: "medium" }),
    );
    tracker.update(
      claudeRecord("model-only", { model: "claude-sonnet-5-5", effort: null }),
    );
    tracker.update(
      claudeRecord("effort-only", { model: null, effort: "medium" }),
    );
    tracker.update(claudeRecord("neither", { model: null, effort: null }));

    await until(() => emitted.size === 4, "all four agents read");
    expect(modelCalls.sort()).toEqual(["effort-only", "model-only", "neither"]);
    expect(emitted.get("both")?.model).toEqual({ model: null, effort: null });
    expect(emitted.get("model-only")?.model).toEqual({
      model: "claude-opus-5-5",
      effort: "high",
    });
  } finally {
    tracker.stop();
  }
});

test("remove stops further reads and drops a read in flight; conversation switch drops stale read", async () => {
  const emitted: { id: string; facts: AgentFacts }[] = [];
  const gates = new Map<string, () => void>();
  let stamp = "v1";

  const tracker = trackFacts((id, facts) => emitted.push({ id, facts }), {
    readLastActivity: async (agent) => {
      const key = `${agent.id}:${agent.conversation?.value}`;
      const gate = Promise.withResolvers<void>();
      gates.set(key, gate.resolve);
      await gate.promise;
      return `time-${key}`;
    },
    readModel: async () => ({ model: null, effort: null }),
    readTasks: async () => null,
    transcriptStamp: () => stamp,
    pollMs: 15,
    settleMs: 25,
  });

  try {
    // 1. Removed while read is in flight: result is dropped and polls/settles never run.
    tracker.update(
      claudeRecord("removed", {
        activity: "working",
        conversation: conv("claude", "c1"),
      }),
    );
    await until(() => gates.has("removed:c1"), "removed read in flight");
    tracker.remove("removed");
    gates.get("removed:c1")?.();
    stamp = "v2";
    await Bun.sleep(50);
    expect(emitted.filter((e) => e.id === "removed")).toEqual([]);

    // 2. Moved to another conversation while read is in flight: old read is dropped,
    //    and one follow-up read runs for the new conversation.
    const moving = claudeRecord("moving", {
      activity: "idle",
      conversation: conv("claude", "old"),
    });
    tracker.update(moving);
    await until(() => gates.has("moving:old"), "moving old read in flight");
    tracker.update({ ...moving, conversation: conv("claude", "new") });
    gates.get("moving:old")?.();
    await until(() => gates.has("moving:new"), "moving new read started");
    gates.get("moving:new")?.();
    await until(
      () => emitted.some((e) => e.id === "moving"),
      "moving new read emitted",
    );
    expect(emitted.filter((e) => e.id === "moving")).toEqual([
      {
        id: "moving",
        facts: {
          lastActivity: "time-moving:new",
          model: { model: null, effort: null },
          tasks: null,
        },
      },
    ]);
  } finally {
    tracker.stop();
  }
});

test("onFacts fires after the first read (even when empty) and only when facts change", async () => {
  const emitted: AgentFacts[] = [];
  let time: string | null = null;
  let reads = 0;

  const tracker = trackFacts((_id, facts) => emitted.push(facts), {
    readLastActivity: async () => {
      reads++;
      return time;
    },
    readModel: async () => ({ model: null, effort: null }),
    readTasks: async () => null,
    transcriptStamp: () => "v1",
    pollMs: 60_000,
  });

  try {
    const base = claudeRecord("a1", { seq: 1 });
    tracker.update(base);
    await until(() => emitted.length === 1, "first read emits empty facts");
    expect(emitted[0]).toEqual({
      lastActivity: null,
      model: { model: null, effort: null },
      tasks: null,
    });

    // seq change with a new timestamp emits once.
    time = "2026-12-16T10:05:00.000Z";
    tracker.update({ ...base, seq: 2 });
    await until(() => emitted.length === 2, "second read emits change");
    expect(emitted[1]?.lastActivity).toBe("2026-12-16T10:05:00.000Z");

    // seq change with identical facts does not re-emit.
    tracker.update({ ...base, seq: 3 });
    await until(() => reads === 3, "third read");
    await Bun.sleep(15);
    expect(emitted).toHaveLength(2);
  } finally {
    tracker.stop();
  }
});

test("a seq change counts as activity at its time only when the transcript gives none", async () => {
  const emitted: AgentFacts[] = [];
  let clock = Date.parse("2026-12-16T10:00:00.000Z");
  const tracker = trackFacts((_id, facts) => emitted.push(facts), {
    readLastActivity: async () => null,
    readModel: async () => ({ model: null, effort: null }),
    readTasks: async () => null,
    transcriptStamp: () => "v1",
    now: () => clock,
    pollMs: 60_000,
  });
  try {
    const base = claudeRecord("a1", { seq: 1 });
    tracker.update(base);
    await until(() => emitted.length === 1, "first read");
    // A first sight counts nothing.
    expect(emitted[0]?.lastActivity).toBeNull();
    clock += 5_000;
    tracker.update({ ...base, seq: 2 });
    await until(() => emitted.length === 2, "the seq change's read");
    expect(emitted[1]?.lastActivity).toBe("2026-12-16T10:00:05.000Z");
  } finally {
    tracker.stop();
  }
});

test("kept task lines drop once they grow past 1 MB so the next read starts over", async () => {
  const keptGiven: (TaskLines | undefined)[] = [];
  let nextText = "small";

  const tracker = trackFacts(() => {}, {
    readLastActivity: async () => null,
    readModel: async () => ({ model: null, effort: null }),
    readTasks: async (_agent, _ssh, kept) => {
      keptGiven.push(kept);
      return {
        tasks: { list: [], background: [] },
        kept: { file: "1 /f", end: nextText.length, text: nextText },
      };
    },
    transcriptStamp: () => "v1",
    pollMs: 60_000,
  });

  try {
    const base = claudeRecord("a1", { seq: 1 });
    tracker.update(base);
    await until(() => keptGiven.length === 1, "read 1");

    // Under 1 MB: kept is passed to the next read.
    nextText = "x".repeat(1_048_577);
    tracker.update({ ...base, seq: 2 });
    await until(() => keptGiven.length === 2, "read 2");
    expect(keptGiven[1]?.text).toBe("small");

    // Over 1 MB: kept was dropped, so the next read starts over with undefined.
    nextText = "fresh";
    tracker.update({ ...base, seq: 3 });
    await until(() => keptGiven.length === 3, "read 3");
    expect(keptGiven[2]).toBeUndefined();
  } finally {
    tracker.stop();
  }
});

test("failed read logs one line to stderr, keeps the last facts, and never throws", async () => {
  const emitted: AgentFacts[] = [];
  const errors: string[] = [];
  const origError = console.error;
  console.error = (...args: unknown[]) =>
    errors.push(args.map(String).join(" "));

  let fail = false;
  let reads = 0;
  const tracker = trackFacts((_id, facts) => emitted.push(facts), {
    readLastActivity: async () => {
      reads++;
      if (fail) throw new Error("disk error\nline two");
      return "2026-12-16T10:00:00.000Z";
    },
    readModel: async () => ({ model: "claude-opus-5-5", effort: "high" }),
    readTasks: async () => null,
    transcriptStamp: () => "v1",
    pollMs: 60_000,
  });

  try {
    const base = claudeRecord("a1", { seq: 1 });
    tracker.update(base);
    await until(() => emitted.length === 1, "initial good read");

    fail = true;
    tracker.update({ ...base, seq: 2 });
    await until(() => reads === 2 && errors.length === 1, "failed read logged");
    expect(errors[0]).toContain("a1");
    expect(errors[0]).not.toContain("\n");
    expect(emitted).toHaveLength(1);
  } finally {
    console.error = origError;
    tracker.stop();
  }
});

test("real Claude transcript fixture: derives lastActivity, model, tasks, and detects appended lines via local stat", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ama-facts-claude-"));
  const project = join(dir, "projects", "-tmp-demo");
  mkdirSync(project, { recursive: true });
  const sessionId = "demo-session";
  const file = join(project, `${sessionId}.jsonl`);

  const fixtureLines = readFileSync(
    join(
      import.meta.dir,
      "..",
      "conversation",
      "fixtures",
      "claude",
      "tasks.jsonl",
    ),
    "utf8",
  )
    .trimEnd()
    .split("\n");

  const initialLines = [
    JSON.stringify({
      type: "user",
      uuid: "p1",
      parentUuid: null,
      timestamp: "2026-11-10T13:00:00.000Z",
      message: { role: "user", content: "Build the relay" },
    }),
    JSON.stringify({
      type: "api-request",
      querySource: "sdk",
      params: {
        model: "claude-opus-5-5",
        output_config: { effort: "high" },
      },
    }),
    ...fixtureLines.slice(0, 2), // TaskCreate #1 + its result
  ];
  writeFileSync(file, `${initialLines.join("\n")}\n`);

  const emitted: AgentFacts[] = [];
  let reads = 0;
  const tracker = trackFacts((_id, facts) => emitted.push(facts), {
    readLastActivity: (agent, ssh) => {
      reads++;
      return readLastActivity(agent, ssh);
    },
    pollMs: 25,
    settleMs: 50,
  });

  try {
    tracker.update(
      claudeRecord("real-1", {
        activity: "working",
        requests: [
          {
            id: "waiting",
            harnessId: "waiting",
            kind: "choice",
            endsAt: null,
            endsWithPrompt: true,
            question: {
              agent: "claude",
              tool: "AskUserQuestion",
              callId: "waiting",
              questions: [],
            },
          },
        ],
        conversation: conv("claude", sessionId, dir),
      }),
    );

    await until(() => emitted.length === 1, "initial fixture read");
    expect(reads).toBe(1);
    expect(emitted[0]).toEqual({
      lastActivity: "2026-11-10T13:00:00.000Z",
      actions: [
        {
          at: Date.parse("2026-11-10T13:02:00.000Z"),
          text: "Task update returned",
          block: expect.any(String),
        },
      ],
      lastPrompt: {
        at: Date.parse("2026-11-10T13:00:00.000Z"),
        origin: "user",
      },
      model: { model: "claude-opus-5-5", effort: "high" },
      tasks: {
        list: [
          {
            id: "1",
            subject: "Build the relay",
            active: "Building the relay",
            status: "pending",
          },
        ],
        background: [],
      },
    });

    // Unchanged file on disk triggers no poll reads.
    await Bun.sleep(70);
    expect(reads).toBe(1);

    // Append a reply and a TaskUpdate (lines 4-5 of fixture) while working:
    // local stat detects the file growth and updates both lastActivity and tasks.
    const appended = [
      ...fixtureLines.slice(4, 6), // TaskUpdate #1 -> in_progress + result
      JSON.stringify({
        type: "assistant",
        uuid: "r1",
        parentUuid: "u6",
        timestamp: "2026-11-10T13:06:30.000Z",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Started building the relay." }],
        },
      }),
    ];
    const offset =
      Buffer.byteLength([...initialLines, ...appended].join("\n")) + 1;
    const time = "2026-11-10T13:07:00.000Z";
    appended.push(
      JSON.stringify({
        type: "assistant",
        uuid: "r2",
        parentUuid: "r1",
        timestamp: time,
        message: {
          role: "assistant",
          content: [
            {
              type: "tool_use",
              id: "call",
              name: "Bash",
              input: { command: "just test --token private" },
            },
          ],
        },
      }),
    );
    appendFileSync(file, `${appended.join("\n")}\n`);

    await until(() => emitted.length === 2, "poll read after append");
    expect(reads).toBe(2);
    expect(emitted[1]?.lastActivity).toBe("2026-11-10T13:06:30.000Z");
    expect(emitted[1]?.lastMessage).toBe(
      Date.parse("2026-11-10T13:06:30.000Z"),
    );
    expect(emitted[1]?.actions?.slice(-1)).toEqual([
      {
        at: Date.parse(time),
        text: "Test command requested",
        block: `${offset}.0.${Date.parse(time).toString(36)}`,
      },
    ]);
    expect(emitted[1]?.tasks?.list[0]?.status).toBe("in_progress");

    // A request waits throughout. A large line pushes every prior event
    // out of the window, then another tool appears without a seq change.
    const tool = JSON.stringify({
      type: "assistant",
      uuid: "r3",
      parentUuid: "r2",
      timestamp: "2026-11-10T13:08:00.000Z",
      message: {
        role: "assistant",
        content: [
          {
            type: "tool_use",
            id: "js",
            name: "exec",
            input: { code: "private" },
          },
        ],
      },
    });
    appendFileSync(
      file,
      `${JSON.stringify({ padding: "x".repeat(130_000) })}\n${tool}\n`,
    );
    await until(() => emitted.length === 3, "poll after a long line");
    expect(emitted[2]?.lastPrompt).toEqual(emitted[1]?.lastPrompt);
    expect(emitted[2]?.lastMessage).toEqual(emitted[1]?.lastMessage);
    expect(emitted[2]?.actions?.slice(0, -1)).toEqual(emitted[1]?.actions);
    expect(emitted[2]?.actions?.at(-1)?.text).toBe("Script requested");
  } finally {
    tracker.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("firstReads resolves once every agent named so far read, failed, or was removed", async () => {
  const emitted = new Map<string, AgentFacts>();
  const gates = new Map<string, PromiseWithResolvers<string | null>>();
  const errors: string[] = [];
  const origError = console.error;
  console.error = (...args: unknown[]) =>
    errors.push(args.map(String).join(" "));

  const tracker = trackFacts((id, facts) => emitted.set(id, facts), {
    readLastActivity: async (agent) => {
      const key = `${agent.id}:${agent.conversation?.value}`;
      const gate = Promise.withResolvers<string | null>();
      gates.set(key, gate);
      return await gate.promise;
    },
    readModel: async () => ({ model: null, effort: null }),
    readTasks: async () => null,
    transcriptStamp: () => "v1",
    readsAtOnce: 2,
    pollMs: 60_000,
  });

  try {
    // Empty tracker resolves immediately.
    await tracker.firstReads();

    // Queue 4 agents with readsAtOnce: 2 so two start and two wait in the queue:
    // - ok: succeeds
    // - fail: first read rejects
    // - gone: removed while still queued
    // - moved: switches conversation mid-read, then succeeds on its new conversation
    tracker.update(
      claudeRecord("ok", { conversation: conv("claude", "c-ok") }),
    );
    tracker.update(
      claudeRecord("moved", { conversation: conv("claude", "c-old") }),
    );
    tracker.update(
      claudeRecord("fail", { conversation: conv("claude", "c-fail") }),
    );
    tracker.update(
      claudeRecord("gone", { conversation: conv("claude", "c-gone") }),
    );

    let done = false;
    const waiting = tracker.firstReads().then(() => {
      done = true;
    });

    await until(
      () => gates.has("ok:c-ok") && gates.has("moved:c-old"),
      "first two reads started",
    );

    // A late agent added after firstReads() does not block the earlier promise.
    tracker.update(
      claudeRecord("late", { conversation: conv("claude", "c-late") }),
    );

    // Remove queued agent and switch conversation of in-flight agent.
    tracker.remove("gone");
    tracker.update(
      claudeRecord("moved", { conversation: conv("claude", "c-new") }),
    );

    // Finish ok and the stale read of moved.
    gates.get("ok:c-ok")?.resolve("2026-12-16T10:00:00.000Z");
    gates.get("moved:c-old")?.resolve("2026-12-16T09:00:00.000Z");

    // fail and moved's new read still need to finish.
    await until(() => gates.has("fail:c-fail"), "fail read started");
    await Bun.sleep(10);
    expect(done).toBe(false);

    // Fail the failing agent.
    gates.get("fail:c-fail")?.reject(new Error("boom"));
    await until(() => gates.has("moved:c-new"), "moved new read started");
    await Bun.sleep(10);
    expect(done).toBe(false);

    // Finish moved's new read: now all four original agents have settled, even
    // though `late` is still in flight.
    gates.get("moved:c-new")?.resolve("2026-12-16T10:05:00.000Z");
    await waiting;
    expect(done).toBe(true);
    // onFacts has already fired for both succeeded agents before firstReads resolved.
    expect(emitted.get("ok")?.lastActivity).toBe("2026-12-16T10:00:00.000Z");
    expect(emitted.get("moved")?.lastActivity).toBe("2026-12-16T10:05:00.000Z");
    expect(emitted.has("fail")).toBe(false);
    expect(emitted.has("gone")).toBe(false);
    expect(errors).toHaveLength(1);

    // A new firstReads() waits for `late`, and unblocks cleanly on stop().
    let lateDone = false;
    const waitingLate = tracker.firstReads().then(() => {
      lateDone = true;
    });
    await Bun.sleep(10);
    expect(lateDone).toBe(false);
    tracker.stop();
    await waitingLate;
    expect(lateDone).toBe(true);
  } finally {
    console.error = origError;
    tracker.stop();
  }
});

test("a new conversation's first facts go out even when they equal the last ones", async () => {
  const emitted: AgentFacts[] = [];
  const tracker = trackFacts((_id, facts) => emitted.push(facts), {
    readLastActivity: async () => "2026-12-16T10:00:00.000Z",
    readModel: async () => ({ model: null, effort: null }),
    readTasks: async () => null,
    transcriptStamp: () => "v1",
    pollMs: 60_000,
  });
  try {
    const base = claudeRecord("a1");
    tracker.update(base);
    await until(() => emitted.length === 1, "first read");
    tracker.update({ ...base, conversation: conv("claude", "sess-other") });
    await until(() => emitted.length === 2, "the new conversation's read");
    expect(emitted[1]).toEqual(emitted[0] as AgentFacts);
  } finally {
    tracker.stop();
  }
});

test("observations distinguish waits, workers and mixed prompts and ignore queue notices", () => {
  const wait =
    "Your wait ab1, which you set at 10:00 with ama wait, fired: done";
  const worker = "From [helper](ama:helper), sent 10:12:\nDone";
  const prompt = (text: string, at = 1) => ({
    kind: "prompt" as const,
    text,
    at,
    n: 0,
    time: new Date(at).toISOString(),
    images: [],
    absorbed: false,
  });
  const notice = prompt("ama: a message waits in your queue, from helper.", 2);
  expect(observations([prompt(wait), notice]).lastPrompt).toEqual({
    at: 1,
    origin: "wait",
  });
  expect(
    observations([prompt(`${worker}\n\n${wait}`)]).lastPrompt?.origin,
  ).toBe("worker");
  expect(
    observations([prompt(`Continue\n\n${worker}\n\n${wait}`)]).lastPrompt
      ?.origin,
  ).toBe("user");
});

test("actions link results to calls, omit private data and dropped history, and keep the latest eight by time", () => {
  const call = (at: number) => ({
    kind: "call" as const,
    tool: "shell",
    input: "just build secret",
    title: "secret",
    id: String(at),
    at,
    n: 0,
    time: new Date(at).toISOString(),
  });
  const facts = observations([
    ...Array.from({ length: 10 }, (_, i) => call(10 - i)),
    {
      kind: "result",
      id: "1",
      at: 11,
      n: 0,
      time: new Date(11).toISOString(),
      error: true,
      output: "private",
      images: [],
      diff: null,
    },
    call(12),
    { kind: "rewind", after: 11, at: 13, n: 0, time: null },
    { ...call(14), byUser: "seen" },
  ]);
  expect(facts.actions?.map((a) => a.at)).toEqual([4, 5, 6, 7, 8, 9, 10, 11]);
  expect(facts.actions?.at(-1)).toEqual({
    at: 11,
    text: "Build command failed",
    block: "1.0.1",
  });
  expect(JSON.stringify(facts)).not.toMatch(/secret|private/);
  const script = (input: string) =>
    observations([{ ...call(14), tool: "exec", input }]).actions?.[0]?.text;
  expect(
    script(
      'const r = await tools.exec_command({cmd: "just test --token private"});',
    ),
  ).toBe("Test command requested");
  expect(script("await tools.exec_command({cmd: secret})")).toBe(
    "Script requested",
  );
  expect(script('text("secret")')).toBe("Script requested");
  const edit = {
    ...call(15),
    tool: "Edit",
    arguments: { file_path: "/private/src/app.ts" },
  };
  expect(observations([edit]).actions?.[0]?.text).toBe(
    "Edit of app.ts requested",
  );
  expect(
    observations([{ ...edit, arguments: { path: "/private/.env" } }])
      .actions?.[0]?.text,
  ).toBe("File edit requested");
});

test("Antigravity observations label file, plan, shell and background events without copying arguments", () => {
  const labels = (fixture: string) => {
    const file = join(
      import.meta.dir,
      "../conversation/fixtures/antigravity",
      fixture,
    );
    const entries = parseLines(readFileSync(file, "utf8"), "antigravity")
      .filter(isShown)
      .map((item, at) => ({ ...item, at, n: 0 }));
    return observations(entries).actions?.map((a) => a.text);
  };
  expect(labels("edits.jsonl")).toEqual(
    expect.arrayContaining(["File edit returned", "File read returned"]),
  );
  expect(labels("background.jsonl")).toEqual(
    expect.arrayContaining([
      "Task update returned",
      "Task status check returned",
      "Task stop returned",
      "Command sequence returned",
    ]),
  );
  const call = {
    kind: "call" as const,
    id: "1",
    title: "private",
    time: new Date(500).toISOString(),
    at: 1,
    n: 0,
  };
  const action = (tool: string, input: string) =>
    observations([
      { ...call, tool, input, arguments: { Path: "/private/src/flow.rs" } },
    ]).actions?.[0]?.text;
  expect(
    action(
      "run_command",
      "cd /private && nix develop -c just test --token private",
    ),
  ).toBe("Test command requested");
  expect(action("edit_file", "private")).toBe("Edit of flow.rs requested");
  expect(action("run_command", "git status --short")).toBe(
    "Git inspection requested",
  );
  expect(action("run_command", "private --token private")).toBe(
    "Command requested",
  );
});
