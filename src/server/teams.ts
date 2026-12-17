import type { StoredSummary } from "../view/meta.ts";
import type { TeamMember } from "../view/team.ts";
import type { TeamSettings } from "../view/team-settings.ts";
import type { ClosedEntry } from "./closed.ts";
import type { RecordView } from "./records.ts";
import type { TargetInfo } from "./state.ts";

export interface TeamActivity {
  conversation: string | null;
  at: number;
  action?: string;
  background: boolean;
}

interface Member {
  id: string;
  key: string;
  record: RecordView;
  online: boolean;
  closed?: ClosedEntry;
}

export function running({
  runner,
  status,
}: Pick<RecordView, "runner" | "status">) {
  return (
    status === "working" ||
    runner.activity === "working" ||
    runner.background.length > 0 ||
    runner.queue.some((p) => !p.held)
  );
}

/** Resolve a parent locally first. An unqualified remote parent must be unique.
 * Only runner ancestry is transitive. Linking a contributor never joins two trees. */
export function buildTeams(
  targets: Iterable<{ info: TargetInfo; polled: RecordView[] }>,
  closed: ClosedEntry[],
  settings: Map<string, TeamSettings>,
  summaries: Map<string, StoredSummary>,
  activity: Map<string, TeamActivity>,
  showWorkers: boolean,
  now = Date.now(),
) {
  const members = new Map<string, Member>();
  const byId = new Map<string, Member | null>();
  const machines = new Map<string, TargetInfo>();
  function add(info: TargetInfo, record: RecordView, entry?: ClosedEntry) {
    const id = `${info.label}:${record.id}`;
    if (members.has(id)) return;
    const member = {
      id,
      key: `${info.id} ${record.id}`,
      record,
      online: info.status !== "offline",
      closed: entry,
    };
    members.set(id, member);
    byId.set(record.id, byId.has(record.id) ? null : member);
  }
  for (const { info, polled } of targets) {
    machines.set(info.id, info);
    for (const record of polled) add(info, record);
  }
  for (const entry of closed) {
    const info = machines.get(entry.target);
    if (info && now - entry.closedAt <= 7 * 86400_000)
      add(info, entry.record, entry);
  }
  const children = new Map<Member, Member[]>();
  for (const member of members.values()) {
    const parent = member.record.runner.parent;
    if (!parent) continue;
    const local = member.id.slice(0, member.id.indexOf(":") + 1) + parent;
    const lead = members.get(local) ?? byId.get(parent);
    if (!lead) continue;
    const group = children.get(lead) ?? [];
    group.push(member);
    children.set(lead, group);
  }
  const teams = new Map<string, TeamMember[]>();
  for (const lead of members.values()) {
    if (lead.closed) continue;
    const prefs = settings.get(lead.key);
    const group = new Set(children.get(lead));
    for (const worker of group) {
      for (const child of children.get(worker) ?? []) group.add(child);
    }
    const linked = new Set(prefs?.links);
    for (const id of linked) {
      const worker = members.get(id);
      if (worker) group.add(worker);
    }
    group.delete(lead);
    if (!group.size) continue;
    const team: TeamMember[] = [];
    for (const { record, closed, online, key, id } of group) {
      const { runner, conversation } = record;
      const stored = closed?.summary ?? summaries.get(key);
      const summary =
        stored?.conversation === undefined ||
        stored.conversation === (conversation?.value ?? null)
          ? stored
          : undefined;
      const seen = activity.get(key);
      const facts =
        seen?.conversation === (conversation?.value ?? null) ? seen : undefined;
      const at = Math.max(
        closed?.closedAt ?? 0,
        facts?.at ?? 0,
        summary?.lastActivity ?? 0,
        record.createdAt ?? 0,
      );
      const active =
        !closed && online && (running(record) || !!facts?.background);
      const request = !closed && online ? runner.requests[0] : undefined;
      const wait = runner.waits?.find((w) => !w.fired);
      const state = closed
        ? "Closed"
        : !online
          ? "State unknown"
          : request
            ? "Blocked"
            : active
              ? "Working"
              : wait
                ? "Waiting"
                : summary?.stateChangeSeq === record.seq &&
                    summary.summary.status === "done"
                  ? "Done"
                  : "Idle";
      team.push({
        id,
        name: record.name || record.id,
        at,
        active,
        state,
        ...(!showWorkers && request && runner.parent && { hidden: true }),
        topic: prefs?.topics?.[id] ?? "Other",
        ...(linked.has(id) && { linked: true }),
        ...(closed && { closed: true }),
        ...(request && {
          request:
            request.question.questions[0]?.question.slice(0, 240) ||
            "Approval needed",
          requestCount: runner.requests.length,
        }),
        work: summary?.summary.work,
        next: active && facts?.action ? facts.action : summary?.summary.next,
        result: summary?.milestone,
        stamp: [
          Bun.hash(conversation?.value ?? "").toString(36),
          record.seq,
          at,
          closed?.closedAt ?? 0,
        ].join("/"),
      });
    }
    team.sort((a, b) => a.id.localeCompare(b.id));
    teams.set(lead.key, team);
  }
  return teams;
}
