// Keeps the store in sync with one machine's records, through the machine
// client's watch. It maps each record into the agent that the view knows
// (RecordView), under the record's names, with `status` the status of
// BRIEF.org's "Status and unread". The record's other fields come as
// `runner`.
//
// The store takes the whole machine as a snapshot after each change: a
// change of one agent pushes only that agent to the pages (state.ts).
//
// The closed agents go into the closed list (closed.ts) with their final
// record: from the watch's line when one closes, and at each connect from
// `ama agent closed`, which brings the closes that the dashboard missed
// while it was down or the watch was broken, also of runners that died.
// An agent whose folder went, after a forget by any dashboard, leaves the
// list: at once by the watch's line, and at the next connect by its
// absence from `ama agent closed`.
//
// The machine shows what is wrong with it while it is online: an ama too
// old for this dashboard, each record that the watch cannot read, such as
// one of a newer runner, and a live sync that failed (src/live/sync.ts),
// which runs at each connect. The overview shows it in its machine segment.

import { syncLive } from "../live/sync.ts";
import type { FeedFacts, OpenRow } from "../runner/feed.ts";
import { asksPermission } from "../runner/profiles.ts";
import {
  type AgentRecord,
  type BranchLink,
  type ConversationRef,
  isObject,
  type MergeNote,
  type RoutineLink,
  restartReason,
  type Workspace,
} from "../runner/record.ts";
import type { ClosedRecord } from "../runner/watch.ts";
import { errorMessage } from "../shared/errors.ts";
import type { McpIssue } from "../shared/mcp.ts";
import type { MachineMetricSample } from "../shared/status.ts";
import { contextWithin } from "../view/compact-window.ts";
import { type AgentMeta, isEmptyMeta } from "../view/meta.ts";
import { groupDigests, groupOf, isGroup, rowTag } from "../view/table.ts";
import type { Wait } from "../view/waits.ts";
import type { ClosedEntry, ClosedList } from "./closed.ts";
import {
  CommandFailed,
  connectMachine,
  type MachineClient,
  type MachineOptions,
  type Target,
} from "./machine.ts";
import { removeMetaWorktree } from "./meta.ts";
import { resumeAfterBoot } from "./reboot.ts";
import type { RoutineFeedEvent } from "./routines.ts";
import { removeScratchFolder } from "./scratch.ts";
import type { Store } from "./state.ts";

export type AgentStatus = "idle" | "working" | "blocked";

/** The agent that the view knows, from its record. */
export interface RecordView {
  id: string;
  workspaceId: string;
  harness?: string;
  name?: string;
  status: AgentStatus;
  /** The agent is idle, and finished a turn that nobody has read since. */
  unread: boolean;
  conversation?: ConversationRef;
  cwd?: string;
  /** When the agent was created, in ms since the epoch. Absent in closed.json entries from before 2026-11-29. */
  createdAt?: number;
  seq: number;
  /** The record's own fields. */
  runner: RunnerFields;
}

export interface SnapshotWorkspace {
  id: string;
  label: string;
  number: number;
  folder: string;
}

/** A machine's open agents and their workspaces, as the store takes them. */
export interface Snapshot {
  workspaces: SnapshotWorkspace[];
  agents: RecordView[];
}

/** The record's own fields, which the view keeps apart from its names. */
export interface RunnerFields {
  /**
   * What the harness does. Unlike the status, it says whether a turn runs
   * also while a request waits, so the conversation page streams the reply
   * of a working agent only (BRIEF.org, "The streamed reply").
   */
  activity: AgentRecord["activity"];
  /** The pending requests, oldest first. The form shows the oldest. */
  requests: AgentRecord["requests"];
  queue: AgentRecord["queue"];
  /** The record's write, which grows with every write. */
  rev: number;
  turns: number;
  readTurns: number;
  /** The ID of the agent that started this one, or null. */
  parent: string | null;
  /** The name of the agent's profile. */
  profile: string;
  notes: AgentRecord["notes"];
  /** What closed the agent, or null while it is open. */
  closed: AgentRecord["closed"];
  /** The settings that the runner gave the harness. They win over the transcript's. */
  model: string | null;
  effort: string | null;
  fast?: boolean;
  permissionMode: string | null;
  /** Whether the permission mode may stop the agent for a permission (asksPermission). */
  asks: boolean;
  /**
   * How full the context is, from the harness's own count, with the window
   * where the harness compacts (BRIEF.org, "The compact window").
   */
  context: AgentRecord["context"];
  /** The agent's last model call, for the prompt cache's state. */
  cache?: AgentRecord["cache"];
  /** Prompt cache keep-warm schedule while active. */
  keepWarm?: AgentRecord["keepWarm"];
  /** The session's accumulated cost and tokens, when reported by the harness (Pi). */
  cost?: AgentRecord["cost"];
  /** The newest runner, which a restart replaces. */
  run: AgentRecord["run"];
  /**
   * The prompt that a Claude or Antigravity rewind went back to before, until
   * the next turn (Conversation's rewind). The conversation page folds from it
   * on, only matching prompts before `rewindBytes`.
   */
  rewind: string | null;
  /** The transcript byte size at `rewind`, or null when no rewind is pending. */
  rewindBytes?: number | null;
  /** The protocol of the runner that wrote the record last. */
  proto: number;
  /** Why a code change needs a Restart to reach the agent, or null (restartReason). */
  needsRestart: string | null;
  /**
   * What the harness runs in the background, as the record names it: Claude's
   * background shells and subagents. A harness switch ends them.
   */
  background: string[];
  /**
   * The MCP servers that need a sign-in or failed, as the harness told its
   * runner last, for the agent's badge. Absent in closed.json entries from
   * before 2026-11-30.
   */
  mcpIssues?: McpIssue[];
  /**
   * Where the agent's conversation left its parent's, for a branch (the
   * record's branch). Absent for any other agent, and in closed.json
   * entries from before 2026-12-05.
   */
  branch?: BranchLink;
  /** The newest merge from each source that went into the agent's conversation (the record's merges). */
  merges?: MergeNote[];
  /** The routine and run of an agent that a routine started (the record's routine). */
  routine?: RoutineLink;
  /** The agent's waits, oldest first, which the watch adds to the record (src/runner/waits.ts). Absent without one. */
  waits?: Wait[];
}

/** Starts following the target's machine, and returns its client for the actions. */
export function followMachine(
  target: Target,
  store: Store,
  closed: ClosedList,
  options: MachineOptions,
  fed: Set<string> = new Set(),
  onRoutines?: (event: RoutineFeedEvent) => void,
  onMetrics?: (sample: MachineMetricSample) => void,
  onSave?: () => void,
): MachineClient {
  const records = new Map<string, OpenRow>();
  /** Each open agent's facts from the machine's feed (src/runner/facts.ts). */
  const facts = new Map<string, FeedFacts>();
  const workspaces = new Map<string, Workspace>();
  /** Why the machine's ama is too old, or null. */
  let tooOld: string | null = null;
  /** The reason of each record that the watch cannot read, by agent ID. */
  const unreadable = new Map<string, string>();
  /** Why the last live sync failed, or null. */
  let liveFailed: string | null = null;
  /** The live syncs so far: only the newest one shows its result. */
  let syncs = 0;
  /** Whether the watch runs: the machine shows its problems only then. */
  let online = false;
  /**
   * Set by stop. A line of the watch or a listing that comes after it no
   * longer reaches the store, which may have dropped the machine meanwhile.
   */
  let stopped = false;
  const apply = () =>
    store.applySnapshot(target.id, machineSnapshot(records, workspaces));
  const showProblems = () => {
    const problems = [
      ...(tooOld ? [tooOld] : []),
      ...(liveFailed ? [liveFailed] : []),
      // `ama watch` finds an unreadable record by this text (src/group-watch.ts).
      ...[...unreadable].map(
        ([id, reason]) =>
          `cannot read the record of the agent ${id}: ${reason}`,
      ),
    ];
    store.setStatus(target.id, "online", problems.join("; ") || null);
  };
  /**
   * Gives the store the agent's facts, while they fit its conversation. The
   * store's setters change nothing for the same facts, so this runs again
   * for each change of the agent's view, as after a new conversation, or
   * a hidden agent that shows again.
   */
  const applyFacts = (id: string) => {
    const found = facts.get(id);
    const agent = store.agent(target.id, id)?.record;
    if (!found || !agent) return;
    if (found.conversation !== (agent.conversation?.value ?? null)) return;
    if (found.lastActivity) {
      store.addActivity(target.id, agent, Date.parse(found.lastActivity));
    }
    store.setModel(target.id, agent, found.model);
    store.setTasks(target.id, agent, found.tasks);
  };
  const unlisten = store.listen((change) => {
    if (change.type !== "agents" || change.target !== target.id) return;
    if (!fed.has(target.id)) return;
    for (const view of change.upsert) applyFacts(view.record.id);
  });

  // A workspace's rename writes only its own file, so the record may name
  // the workspace as it was when the agent started.
  // A meta agent's worktree is on this machine, where the repo is; a scratch
  // agent's folder lives on the agent's machine.
  const recordClosed = (
    record: OpenRow & { meta?: AgentMeta },
    explicitMeta?: AgentMeta,
  ) => {
    const meta =
      explicitMeta !== undefined
        ? explicitMeta
        : record.meta !== undefined
          ? record.meta
          : store.isMetaCapable(target.id)
            ? {}
            : undefined;
    // Match `ama agent closed --groups`'s exact row shape when computing tag.
    const taggedRow =
      meta !== undefined && !isEmptyMeta(meta)
        ? { ...record, meta }
        : record.meta !== undefined
          ? (() => {
              const { meta: _, ...rest } = record;
              return rest;
            })()
          : record;
    store.recordClosedRunner(
      target.id,
      agentOf(record),
      workspaces.get(record.workspace.id)?.name ?? record.workspace.name,
      rowTag(taggedRow),
      meta,
    );
    // A wait could not resume the agent without its folder, so its waits
    // end first (S28). The folder stays when the agent opened again, or
    // when a wait fired, which resumes it.
    const endWaits = async () => {
      if (records.has(record.id)) throw new Error("the agent opened again");
      await client.run(["wait", "cancel", "--agent", record.id, "--if-closed"]);
      if (records.has(record.id)) throw new Error("the agent opened again");
    };
    // A wait's cancel makes the watch show the agent again: one removal at a time.
    if (removing.has(record.id)) return;
    removing.add(record.id);
    const { metaRepo, scratchDir } = store.getConfig();
    void Promise.all([
      target.ssh === null && metaRepo
        ? removeMetaWorktree(metaRepo, record, process.env, endWaits)
        : null,
      removeScratchFolder(scratchDir, record, target.ssh, endWaits),
    ]).finally(() => removing.delete(record.id));
  };
  /** The agents whose folder recordClosed is removing. */
  const removing = new Set<string>();

  /** Brings the machine to this dashboard's live commit, and shows how that went. */
  async function sync(): Promise<{
    live: string | null;
    error: string | null;
  }> {
    const mine = ++syncs;
    let said: string | null;
    let failed: string | null = null;
    try {
      said = await syncLive(target, client, process.env);
    } catch (err) {
      said = failed = `live sync: ${errorMessage(err)}`;
    }
    if (stopped || mine !== syncs) return { live: said, error: failed };
    liveFailed = failed;
    if (said !== null) store.setLive(target.id, said);
    if (online) showProblems();
    // The machine's feed or watch still runs the code from before the take.
    if (said?.endsWith(" is live")) client.reconnect?.();
    return { live: said, error: failed };
  }

  /** For each listing of closed agents that runs, the agents that the watch reported gone meanwhile. */
  const listings = new Set<Set<string>>();

  /** The listings of closed agents so far: only the newest one counts. */
  let closedSyncs = 0;

  /** Whether a legacy `summaries.json` backfill is currently running for this target. */
  let backfilling = false;

  /** Pushes legacy `summaries.json` metadata to this machine once, without overwriting existing machine state. */
  async function backfillMeta(): Promise<void> {
    if (backfilling || stopped) return;
    const payload = store.pendingBackfillFor(target.id);
    if (!payload) return;
    backfilling = true;
    try {
      await client.run(["agent", "meta", "backfill"], JSON.stringify(payload));
      if (stopped) return;
      store.clearBackfill(target.id);
      onSave?.();
      // Pull any newly backfilled closed-agent metadata into ClosedList.
      void syncClosed();
    } catch (err) {
      console.error(`ama agent meta backfill on ${target.label}: ${err}`);
    } finally {
      backfilling = false;
    }
  }

  /** The machine's closed agents are its entries, until forgotten. */
  async function syncClosed(): Promise<void> {
    // A listing of an earlier connection may end after a newer one, and
    // miss a forget between the two.
    const mine = ++closedSyncs;
    const late = () => stopped || mine !== closedSyncs;
    // An entry that a close or a resume replaces or drops meanwhile is
    // newer than the listing, so only these can go.
    const known = closed.ofMachine(target.id);
    const gone = new Set<string>();
    listings.add(gone);
    try {
      const groups = groupDigests(
        known.map((e) => [e.record.id, e.tag ?? ""] as const),
      );
      let output: string;
      try {
        output = await client.run(
          ["agent", "closed", "--groups"],
          JSON.stringify({ groups }),
        );
      } catch (err) {
        if (
          err instanceof CommandFailed &&
          err.message.includes("Unknown option '--groups'")
        ) {
          if (late()) return;
          await syncClosedAll(known, gone, late);
          return;
        }
        // The next connect tries again.
        console.error(`ama agent closed on ${target.label}: ${err}`);
        return;
      }
      if (late()) return;
      const answer = parseClosedGroups(output);
      if (!answer) {
        console.error(
          `ama agent closed --groups on ${target.label}: incomplete answer`,
        );
        return;
      }
      for (const { group, rows } of answer) {
        const listed = new Set<string>();
        for (const record of rows) {
          listed.add(record.id);
          // An agent that the watch shows open by now was resumed meanwhile,
          // and one that it reported gone was forgotten.
          if (!records.has(record.id) && !gone.has(record.id)) {
            recordClosed(record);
          }
        }
        for (const entry of known) {
          if (
            groupOf(entry.record.id) === group &&
            !listed.has(entry.record.id) &&
            closed.find(target.id, entry.record.id) === entry
          ) {
            closed.forget(target.id, entry.record.id);
          }
        }
      }
    } finally {
      listings.delete(gone);
    }
  }

  /** Fallback for a machine whose ama predates `ama agent closed --groups`. */
  async function syncClosedAll(
    known: ClosedEntry[],
    gone: Set<string>,
    late: () => boolean,
  ): Promise<void> {
    let output: string;
    try {
      output = await client.run(["agent", "closed"]);
      if (late()) return;
    } catch (err) {
      // The next connect tries again.
      console.error(`ama agent closed on ${target.label}: ${err}`);
      return;
    }
    const listed = new Set<string>();
    for (const line of output.split("\n")) {
      const record: AgentRecord | null = line ? JSON.parse(line) : null;
      if (!record) continue;
      listed.add(record.id);
      // An agent that the watch shows open by now was resumed meanwhile,
      // and one that it reported gone was forgotten.
      if (!records.has(record.id) && !gone.has(record.id)) {
        recordClosed(record);
      }
    }
    for (const entry of known) {
      if (
        !listed.has(entry.record.id) &&
        closed.find(target.id, entry.record.id) === entry
      ) {
        closed.forget(target.id, entry.record.id);
      }
    }
  }

  const client = connectMachine(
    target,
    (event) => {
      if (stopped) return;
      switch (event.type) {
        case "snapshot":
          if (event.facts) fed.add(target.id);
          else {
            // The tracker reads for a machine on the watch; facts of an
            // earlier feed would win over its reads once the feed is back.
            fed.delete(target.id);
            facts.clear();
          }
          onRoutines?.({
            type: "snapshot",
            facts: Boolean(event.facts),
          });
          records.clear();
          for (const record of event.agents) records.set(record.id, record);
          workspaces.clear();
          for (const w of event.workspaces) workspaces.set(w.id, w);
          unreadable.clear();
          for (const u of event.unreadable ?? [])
            unreadable.set(u.id, u.reason);
          if (event.meta !== undefined) {
            store.applyMachineSnapshotMeta(
              target.id,
              [...records.keys()],
              event.meta,
              [...workspaces.values()],
            );
          } else {
            store.setMetaCapable(target.id, false);
          }
          tooOld = event.problem;
          online = true;
          apply();
          showProblems();
          if (event.meta !== undefined && store.hasPendingBackfill(target.id)) {
            void backfillMeta();
          }
          void syncClosed();
          void sync();
          if (store.getConfig().resumeAfterRestart) {
            // The machine's marker lets one run per boot resume anything.
            const failed = (why: unknown) =>
              console.error(`resume-after-boot on ${target.label}: ${why}`);
            resumeAfterBoot(client, false).then(
              ({ error }) => error && failed(error),
              failed,
            );
          }
          return;
        case "agent":
          if (unreadable.delete(event.agent.id)) showProblems();
          // A closed agent leaves the open agents, before the store drops its
          // view. The watch shows an agent whose runner died as closed too.
          if (event.agent.closed) {
            records.delete(event.agent.id);
            recordClosed(event.agent, event.meta);
          } else records.set(event.agent.id, event.agent);
          return apply();
        case "meta":
          store.applyAgentMeta(target.id, event.id, event.meta);
          return;
        case "unreadable":
          // Its last state that the watch could read is no longer true.
          records.delete(event.id);
          unreadable.set(event.id, event.reason);
          showProblems();
          return apply();
        case "agent-gone":
          // A forget, also by another dashboard.
          if (unreadable.delete(event.id)) showProblems();
          records.delete(event.id);
          for (const gone of listings) gone.add(event.id);
          closed.forget(target.id, event.id);
          return apply();
        case "workspace":
          workspaces.set(event.workspace.id, event.workspace);
          if (store.isMetaCapable(target.id)) {
            store.applyWorkspaceMeta(target.id, event.workspace);
          }
          return apply();
        case "workspace-gone":
          workspaces.delete(event.id);
          return apply();
        case "facts":
          if (event.facts) facts.set(event.id, event.facts);
          else facts.delete(event.id);
          return applyFacts(event.id);
        case "routines-ready":
          onRoutines?.({ type: "routines-ready", rows: event.rows });
          return;
        case "routine":
          onRoutines?.({ type: "routine", key: event.key, row: event.row });
          return;
        case "metrics":
          onMetrics?.(event.sample);
          return;
        case "offline":
          online = false;
          store.setStatus(target.id, "offline", event.reason, event.retryAt);
          onRoutines?.({ type: "offline", reason: event.reason });
      }
    },
    options,
  );
  const stop = client.stop.bind(client);
  client.stop = () => {
    stopped = true;
    unlisten();
    fed.delete(target.id);
    stop();
  };
  client.syncLive = () => sync();
  return client;
}

/**
 * The machine's open agents and workspaces as a snapshot. Agents come
 * in the order of their workspaces, and in a workspace by their start. A
 * workspace shows while it has an open agent.
 */
export function machineSnapshot(
  records: Map<string, OpenRow>,
  workspaces: Map<string, Workspace>,
): Snapshot {
  const open = [...records.values()].filter((r) => !r.closed);
  const order = (id: string) => workspaces.get(id)?.order ?? Infinity;
  const agents = open
    .sort(
      (a, b) =>
        order(a.workspace.id) - order(b.workspace.id) ||
        a.createdAt - b.createdAt ||
        a.id.localeCompare(b.id),
    )
    .map(agentOf);
  const used = new Set(open.map((r) => r.workspace.id));
  const shown: SnapshotWorkspace[] = [...workspaces.values()]
    .filter((w) => used.has(w.id))
    .sort((a, b) => a.order - b.order)
    .map((w, i) => ({
      id: w.id,
      label: w.name,
      number: i + 1,
      folder: w.folder,
    }));
  return { workspaces: shown, agents };
}

/** The record as the agent that the view knows. */
export function agentOf(record: OpenRow): RecordView {
  const status = statusOf(record);
  return {
    id: record.id,
    workspaceId: record.workspace.id,
    harness: record.harness,
    name: record.name,
    status,
    unread: status === "idle" && record.turns > record.readTurns,
    ...(record.conversation && { conversation: record.conversation }),
    cwd: record.cwd,
    createdAt: record.createdAt,
    seq: record.seq,
    runner: {
      activity: record.activity,
      requests: record.requests,
      queue: record.queue,
      rev: record.rev,
      turns: record.turns,
      readTurns: record.readTurns,
      parent: record.parent,
      profile: record.profile.name,
      notes: record.notes,
      closed: record.closed,
      model: record.model,
      effort: record.effort,
      ...(record.fast && { fast: true }),
      permissionMode: record.permissionMode,
      asks: asksPermission(record.harness, record.permissionMode),
      // Where the harness compacts, also for an agent with a compact window.
      context: contextWithin(record.context, record.compactWindow),
      ...(record.cache && { cache: record.cache }),
      ...(record.keepWarm && { keepWarm: record.keepWarm }),
      ...(record.cost && { cost: record.cost }),
      run: record.run,
      rewind: record.conversation?.rewind?.prompt ?? null,
      rewindBytes: record.conversation?.rewind?.bytes ?? null,
      proto: record.proto,
      needsRestart: restartReason(record),
      background: record.background ?? [],
      ...(record.mcpIssues?.length && { mcpIssues: record.mcpIssues }),
      ...(record.branch && { branch: record.branch }),
      ...(record.merges?.length && { merges: record.merges }),
      ...(record.routine && { routine: record.routine }),
      ...(record.waits?.length && { waits: record.waits }),
    },
  };
}

/** The status of BRIEF.org's "Status and unread". */
function statusOf(record: OpenRow): AgentStatus {
  if (record.requests.length > 0) return "blocked";
  if (record.activity === "starting" || record.activity === "working") {
    return "working";
  }
  return "idle";
}

interface ClosedGroup {
  group: string;
  rows: ClosedRecord[];
}

/**
 * Parses the JSON lines of `ama agent closed --groups`, or returns null when
 * the answer did not reach its `{"end": true}` line or had a bad line.
 */
function parseClosedGroups(output: string): ClosedGroup[] | null {
  const lines = output.split("\n").filter((line) => line.length > 0);
  if (lines.length === 0) return null;
  const parsed: unknown[] = [];
  for (const line of lines) {
    try {
      parsed.push(JSON.parse(line));
    } catch {
      return null;
    }
  }
  const last = parsed.pop();
  if (!isObject(last) || last.end !== true) return null;
  const groups: ClosedGroup[] = [];
  for (const item of parsed) {
    if (
      !isObject(item) ||
      typeof item.group !== "string" ||
      !isGroup(item.group) ||
      !Array.isArray(item.rows) ||
      !item.rows.every((r) => isObject(r) && typeof r.id === "string")
    ) {
      return null;
    }
    groups.push({ group: item.group, rows: item.rows as ClosedRecord[] });
  }
  return groups;
}
