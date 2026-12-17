import type { WorkerInput } from "../ai/summary.ts";
import type { Transcript } from "../ai/transcript.ts";
import type { TeamDigest } from "../view/team-digest.ts";
import type { Target } from "./machine.ts";
import type { RefreshClient } from "./refresh.ts";
import type { AgentView, Store } from "./state.ts";

function messages({
  excerpt,
  sources = [],
}: Transcript): WorkerInput["messages"] {
  if (!excerpt) return [];
  return sources.slice(-6).map(({ at, block, role, offset }, i, recent) => ({
    at,
    block,
    role,
    text:
      excerpt
        .slice(offset, recent[i + 1]?.offset)
        .split(/\n\n(?:User|Agent):\n/, 1)[0]
        ?.replace(/^(User|Agent):\n/, "")
        .trim() ?? "",
  }));
}

/** Keep earlier evidence on a failed read, but never across a change of conversation. */
export async function readTeam(
  view: AgentView,
  lead: Transcript,
  store: Store,
  targets: Target[],
  client: RefreshClient,
  signal: AbortSignal,
) {
  const members = view.team ?? [];
  const previous = new Map(view.summary?.team?.map((d) => [d.id, d]));
  const digests = new Map<string, TeamDigest>();
  // Group by name across the roster, independently of the excerpt budget.
  const assigned: Record<string, string> = {};
  const roster: { id: string; name: string }[] = [];
  const recheck =
    lead.lastActivity &&
    Date.parse(lead.lastActivity) > (view.summary?.lastActivity ?? 0);
  const candidates = [];
  for (const member of members) {
    const { id, stamp, topic } = member;
    if (topic !== "Other") assigned[id] = topic;
    else if (roster.length < 100) roster.push({ id, name: member.name });
    let prior = previous.get(id);
    if (stamp && prior?.stamp.split("/")[0] !== stamp.split("/")[0])
      prior = undefined;
    if (prior) digests.set(id, prior);
    if (!stamp || member.state === "State unknown") continue;
    const pending = !!(recheck && member.followUp);
    if (prior?.stamp === stamp && !pending) continue;
    candidates.push({ member, stamp, prior, pending });
  }

  // Reserve two places for workers still missing a digest on busy teams.
  candidates.sort(
    (a, b) =>
      Number(b.pending) - Number(a.pending) || b.member.at - a.member.at,
  );
  const batch = candidates.slice(0, 10);
  const rest = candidates
    .slice(10)
    .sort((a, b) => Number(!!a.prior) - Number(!!b.prior));
  batch.push(...rest.slice(0, 2));
  async function read({
    member,
    stamp,
    prior,
    pending,
  }: (typeof batch)[number]): Promise<WorkerInput | undefined> {
    const { id, name, state } = member;
    const worker = { id, name, state, stamp, previous: prior };
    if (prior?.stamp === stamp) return { ...worker, messages: [] };
    const colon = id.indexOf(":");
    const target = targets.find((t) => t.label === id.slice(0, colon));
    if (!target) return;
    const record = store.findRecord(target.id, id.slice(colon + 1));
    if (!record) return;
    try {
      const excerpt = await client.readTranscript(record, target.ssh, signal);
      const recent = messages(excerpt);
      if (recent.length) return { ...worker, messages: recent };
    } catch {
      signal.throwIfAborted();
    }
    // A lead message can resolve an earlier step even when this read failed.
    // Keep the old stamp so the next refresh still tries the new report.
    if (pending && prior)
      return { ...worker, stamp: prior.stamp, messages: [] };
  }

  const workers: WorkerInput[] = [];
  for (let i = 0; i < batch.length; i += 3) {
    signal.throwIfAborted();
    const group = await Promise.all(batch.slice(i, i + 3).map(read));
    for (const worker of group) if (worker) workers.push(worker);
  }
  return {
    digests,
    assigned,
    input:
      workers.length || roster.length
        ? { workers, roster, topics: [...new Set(Object.values(assigned))] }
        : undefined,
  };
}
