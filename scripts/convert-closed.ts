// The one-time conversion of RUNTIME.org's S9.2: each closed agent from
// before the move from Herdr, an entry of the dashboard's closed.json without
// the record's fields, becomes a closed record on its machine. S9.2 deletes
// this file after its run.
//
//   bun scripts/convert-closed.ts --dashboard DIR --out DIR --config FILE
//       --machine local=storm --machine agent-1=agent-1@agent-1 [--write]
//
// Each --machine is TARGET=SESSION, or TARGET=SESSION@SSH for another
// machine: the closed list's target, the ama session there, and its SSH
// target. The script reads each machine's records and workspaces from
// ~/.local/state/all-my-agents/sessions/SESSION and only reads them. It
// writes the new records under OUT/TARGET/agents/ID/agent.json, for the copy
// onto each machine, and a report into OUT/report.json. With --write, it
// also rewrites closed.json and summaries.json in DIR, which must not be in
// use by a running dashboard.
//
// An entry keeps its closed time, last activity, name, summary, status, and
// labels: the closed list keeps the entry, whose time is the record's. A
// name that is only Herdr's tab number gives way to the terminal title. The
// summary, the status, and the labels also go into summaries.json under the
// agent's key, as for any closed agent of a runner, so a Resume keeps them.
// A record that exists wins: an entry whose ID or conversation a record of
// its machine has is dropped. Of several entries with one conversation, the
// newest stays.

import { createHash } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { parseArgs } from "node:util";
import { type ModelSetting, readModel } from "../src/conversation/model.ts";
import {
  type AgentRecord,
  type Closed,
  PROTO,
  type Workspace,
  writeRecord,
  writeWhole,
} from "../src/runner/record.ts";
import type { ClosedEntry } from "../src/server/closed.ts";
import { readConfig } from "../src/server/config.ts";
import { sshPrefix } from "../src/server/machine.ts";
import { agentOf } from "../src/server/records.ts";
import { summaryKey } from "../src/server/state.ts";

const HARNESSES = ["claude", "codex", "pi"] as const;
type Harness = (typeof HARNESSES)[number];

const { values } = parseArgs({
  options: {
    dashboard: { type: "string" },
    out: { type: "string" },
    config: { type: "string" },
    machine: { type: "string", multiple: true },
    write: { type: "boolean" },
  },
});
if (!values.dashboard || !values.out || !values.config || !values.machine) {
  throw new Error("give --dashboard, --out, --config, and --machine");
}
const dashboard = values.dashboard;
const out = values.out;

interface Machine {
  target: string;
  session: string;
  ssh: string[] | null;
  /** The IDs and conversations of the records that exist there. */
  records: { id: string; conversation: string | null }[];
  /** Its workspaces, in their order. */
  workspaces: Workspace[];
}

const hash = (text: string) =>
  createHash("sha256").update(text).digest("hex").slice(0, 12);

/** Reads the machine's records and workspaces: each file's text, between markers. */
async function readMachine(spec: string): Promise<Machine> {
  const [target, rest] = spec.split("=") as [string, string | undefined];
  const [session, host] = (rest ?? "").split("@");
  if (!target || !session) throw new Error(`bad --machine ${spec}`);
  const ssh = host ? sshPrefix(host) : null;
  const script = `cd "$HOME/.local/state/all-my-agents/sessions/${session}" || exit 1
for f in agents/*/agent.json workspaces/*.json; do
  [ -f "$f" ] || continue
  echo "@@@ $f"
  cat "$f"
  echo
done`;
  // SSH joins the words for the remote shell, so the script goes on stdin.
  const child = Bun.spawn([...(ssh ?? []), "sh"], {
    stdin: new TextEncoder().encode(script),
    stdout: "pipe",
    stderr: "inherit",
  });
  const text = await new Response(child.stdout).text();
  if ((await child.exited) !== 0) {
    throw new Error(`reading the session ${session} of ${target} failed`);
  }
  const machine: Machine = {
    target,
    session,
    ssh,
    records: [],
    workspaces: [],
  };
  for (const part of text.split(/^@@@ /m).slice(1)) {
    const newline = part.indexOf("\n");
    const file = part.slice(0, newline);
    const data = JSON.parse(part.slice(newline + 1));
    if (file.startsWith("agents/")) {
      const record = data as AgentRecord;
      machine.records.push({
        id: record.id,
        conversation: record.conversation?.value ?? null,
      });
    } else machine.workspaces.push(data as Workspace);
  }
  machine.workspaces.sort((a, b) => a.order - b.order);
  return machine;
}

const machines = new Map<string, Machine>();
for (const spec of values.machine) {
  const machine = await readMachine(spec);
  machines.set(machine.target, machine);
}
const { profiles } = readConfig(values.config);

const closedFile = join(dashboard, "closed.json");
const savedFile = join(dashboard, "summaries.json");
const entries: ClosedEntry[] = JSON.parse(await readFile(closedFile, "utf8"));
const saved: Record<string, Record<string, unknown>> = JSON.parse(
  await readFile(savedFile, "utf8"),
);

const old = entries.filter((e) => !e.record.runner);
const dropped: { entry: string; name: string; reason: string }[] = [];
const drop = (e: ClosedEntry, reason: string) =>
  dropped.push({ entry: e.id, name: e.tabLabel, reason });

// The newest entry of each conversation on each machine.
const newest = new Map<string, ClosedEntry>();
for (const e of old) {
  const session = e.record.conversation;
  const harness = session?.agent ?? "";
  if (!machines.has(e.target)) throw new Error(`no --machine ${e.target}`);
  if (!session) drop(e, "it has no conversation");
  else if (!(HARNESSES as readonly string[]).includes(harness))
    drop(e, `no runner runs ${harness}`);
  else if (!e.record.cwd) drop(e, "it has no folder");
  else {
    const key = `${e.target} ${session.value}`;
    const kept = newest.get(key);
    if (!kept || e.closedAt > kept.closedAt) {
      if (kept) drop(kept, `the newer entry ${e.id} holds its conversation`);
      newest.set(key, e);
    } else drop(e, `the newer entry ${kept.id} holds its conversation`);
  }
}

/** The workspace that the record names: the first of the old name, or a new one without a file. */
function workspaceOf(machine: Machine, e: ClosedEntry, cwd: string) {
  const name = e.workspaceLabel ?? basename(cwd);
  const found = machine.workspaces.find((w) => w.name === name);
  if (found) {
    return { id: found.id, name: found.name, folder: found.folder, new: false };
  }
  return {
    id: hash(`workspace ${machine.target} ${name}`),
    name,
    folder: cwd,
    new: true,
  };
}

/**
 * The agent's name: its tab label, or its terminal title when Herdr's tab
 * had only a number and the title names more than the program or the folder.
 */
function nameOf(e: ClosedEntry): string {
  const title = (e.record.title ?? "")
    .replace(/^[\p{So}\p{Sm}\u2800-\u28ff\s]+/u, "")
    .trim();
  const generic =
    title === "" ||
    title === "Claude Code" ||
    title.startsWith("π - ") ||
    /^[\w.-]+:[~/]/.test(title);
  return /^\d+$/.test(e.tabLabel) && !generic ? title : e.tabLabel;
}

const converted: { entry: ClosedEntry; record: AgentRecord; new: boolean }[] =
  [];
for (const e of newest.values()) {
  const machine = machines.get(e.target) as Machine;
  const session = e.record.conversation as NonNullable<
    ClosedEntry["record"]["conversation"]
  >;
  const cwd = e.record.cwd as string;
  const harness = session.agent as Harness;
  // As the import named the agents that moved from Herdr.
  const id = hash(`agent ${session.value}`);
  const holder = machine.records.find(
    (r) => r.id === id || r.conversation === session.value,
  );
  if (holder) {
    drop(e, `the record ${holder.id} of ${e.target} holds its conversation`);
    continue;
  }
  const profile = profiles[harness];
  if (!profile || profile.harness !== harness) {
    throw new Error(`config.yaml has no profile ${harness} for ${harness}`);
  }
  const { new: isNew, ...workspace } = workspaceOf(machine, e, cwd);
  // config.yaml's agent-models are for new agents only, as for Resume in Herdr.
  const model: ModelSetting = await readModel(
    { conversation: session },
    machine.ssh,
  );
  const closed: Closed = {
    at: e.closedAt,
    ...(e.closedBy === "dashboard"
      ? { by: "request", reason: "closed on request" }
      : { by: "exit", reason: "closed in Herdr" }),
    turn: false,
    call: null,
  };
  const record: AgentRecord = {
    proto: PROTO,
    rev: 0,
    id,
    session: machine.session,
    harness,
    profile: {
      name: harness,
      command: profile.command,
      args: profile.args,
      env: profile.env,
    },
    cwd,
    name: nameOf(e),
    workspace,
    parent: null,
    createdAt: e.closedAt,
    model: model.model,
    effort: model.effort,
    permissionMode: profile.permissionMode ?? null,
    // Herdr's agents ran with the harness's default config folder, which
    // the readers take for an empty one.
    conversation: {
      source: session.source,
      agent: session.agent,
      kind: session.kind,
      value: session.value,
      configDir: "",
    },
    activity: "closed",
    requests: [],
    turns: 0,
    readTurns: 0,
    seq: 0,
    queue: [],
    handled: [],
    context: null,
    notes: [],
    run: null,
    closed,
  };
  converted.push({ entry: e, record, new: isNew });
}

for (const { entry, record } of converted) {
  const dir = join(out, entry.target, "agents", record.id);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await writeRecord(dir, record);
}

// The closed list: each converted entry with its record's view, and without
// the dropped ones.
const byEntry = new Map(converted.map((c) => [c.entry.id, c]));
const gone = new Set(dropped.map((d) => d.entry));
const after = entries
  .filter((e) => !gone.has(e.id))
  .map((e) => {
    const c = byEntry.get(e.id);
    // The page shows the record's name, as the tab label too.
    return c ? { ...e, tabLabel: c.record.name, record: agentOf(c.record) } : e;
  });

// The saved state under each agent's key, unless the key has some already.
const added = { summaries: 0, labels: 0, manualStatuses: 0 };
const put = (map: keyof typeof added, key: string, value: unknown) => {
  saved[map] ??= {};
  const into = saved[map] as Record<string, unknown>;
  if (into[key] !== undefined) return;
  into[key] = value;
  added[map]++;
};
for (const { entry, record } of converted) {
  const key = summaryKey(entry.target, agentOf(record));
  if (entry.summary) {
    put("summaries", key, {
      ...entry.summary,
      conversation: record.conversation?.value ?? null,
      // The record's status count starts at 0 (isOutdated).
      stateChangeSeq: 0,
    });
  }
  if (entry.labels.length) put("labels", key, [...entry.labels].sort());
  if (entry.manualStatus) put("manualStatuses", key, entry.manualStatus);
}

const report = {
  names: {
    fromTitle: converted.filter((c) => c.record.name !== c.entry.tabLabel)
      .length,
  },
  closedBy: {
    request: converted.filter((c) => c.record.closed?.by === "request").length,
    exit: converted.filter((c) => c.record.closed?.by === "exit").length,
  },
  before: {
    entries: entries.length,
    runner: entries.length - old.length,
    old: old.length,
  },
  after: {
    entries: after.length,
    converted: converted.length,
    dropped: dropped.length,
  },
  records: Object.fromEntries(
    [...machines.keys()].map((t) => [
      t,
      converted.filter((c) => c.entry.target === t).length,
    ]),
  ),
  workspaces: {
    existing: converted.filter((c) => !c.new).length,
    new: converted.filter((c) => c.new).length,
    newNames: [
      ...new Set(
        converted
          .filter((c) => c.new)
          .map((c) => `${c.entry.target} ${c.record.workspace.name}`),
      ),
    ],
  },
  savedState: added,
  dropped,
  samples: converted.slice(0, 5).map((c) => ({
    old: c.entry,
    new: after.find((e) => e.id === c.entry.id),
    record: c.record,
  })),
};
await writeWhole(join(out, "report.json"), report);
console.log(
  JSON.stringify(
    { ...report, dropped: report.dropped.length, samples: undefined },
    null,
    1,
  ),
);

if (values.write) {
  await writeWhole(closedFile, after);
  await writeWhole(savedFile, saved);
  console.log(`wrote ${closedFile} and ${savedFile}`);
}
