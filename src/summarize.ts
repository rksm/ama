// Summarizes agents with Codex, without the server, for manual runs and for
// comparing reasoning efforts. It only reads from Herdr. It runs Codex's
// default model without fast mode, whatever config.yaml says.

import { parseArgs } from "node:util";
import {
  type AgentSummary,
  DEFAULT_CODEX,
  EFFORTS,
  type Effort,
  summarizeAgent,
  summarizeWorkspace,
} from "./ai/summary.ts";
import { readTranscript, type Transcript } from "./ai/transcript.ts";
import {
  type HerdrAgent,
  request,
  snapshot,
  type Target,
} from "./herdr/client.ts";
import { localTarget, savedMachineTargets } from "./herdr/targets.ts";

const USAGE = `Usage: bun src/summarize.ts [options] [PANE_ID…]

Summarizes the given agents, or every agent and then each workspace.

Options:
  --session NAME        the local Herdr session (default: Herdr's own choice)
  --machine ID          a saved remote machine, by ID or label
  --effort E1[,E2…]     reasoning efforts: ${EFFORTS.join(", ")} (default: ${DEFAULT_CODEX.effort})
  --json                print one JSON object per line`;

// Summaries that run at once, like the server's default --concurrency.
const CONCURRENCY = 6;

const { values: flags, positionals: panes } = parseArgs({
  options: {
    session: { type: "string" },
    machine: { type: "string" },
    effort: { type: "string", default: DEFAULT_CODEX.effort },
    json: { type: "boolean", default: false },
    help: { type: "boolean", short: "h", default: false },
  },
  allowPositionals: true,
});
const efforts = flags.effort.split(",") as Effort[];
if (flags.help || !efforts.every((e) => EFFORTS.includes(e))) {
  console.error(USAGE);
  process.exit(flags.help ? 0 : 2);
}

const target = flags.machine
  ? await machineTarget(flags.machine)
  : localTarget(flags.session);
const snap = await snapshot(target);
const labels = new Map(snap.workspaces.map((w) => [w.workspace_id, w.label]));
const agents = snap.agents.filter(
  (a) => panes.length === 0 || panes.includes(a.pane_id),
);

const summaries: {
  agent: HerdrAgent;
  effort: Effort;
  summary: AgentSummary;
}[] = [];
await eachLimit(agents, CONCURRENCY, async (agent) => {
  const workspace = labels.get(agent.workspace_id) ?? agent.workspace_id;
  let transcript: Transcript;
  let text: string;
  try {
    transcript = await readTranscript(agent, target.ssh);
    // Without a transcript, the pane's recent text stands in, as in the server.
    text = transcript.excerpt ?? (await paneText(agent.pane_id));
  } catch (error) {
    return print({ pane_id: agent.pane_id, workspace, error: String(error) });
  }
  const from = transcript.excerpt ? "transcript" : "pane";
  for (const effort of efforts) {
    const start = performance.now();
    const base = {
      pane_id: agent.pane_id,
      workspace,
      agent: agent.agent,
      agent_status: agent.agent_status,
      last_activity: transcript.lastActivity,
      from,
      effort,
    };
    try {
      const { firstPrompt } = transcript;
      const summary = await summarizeAgent(
        { agent, workspace, text, from, firstPrompt },
        { ...DEFAULT_CODEX, effort },
      );
      summaries.push({ agent, effort, summary });
      print({ ...base, seconds: seconds(start), summary });
    } catch (error) {
      print({ ...base, seconds: seconds(start), error: String(error) });
    }
  }
});

if (panes.length === 0) {
  for (const [id, label] of labels) {
    for (const effort of efforts) {
      const ofWorkspace = summaries
        .filter((s) => s.agent.workspace_id === id && s.effort === effort)
        .map((s) => s.summary);
      if (ofWorkspace.length === 0) continue;
      const start = performance.now();
      try {
        const line = await summarizeWorkspace(label, ofWorkspace, {
          ...DEFAULT_CODEX,
          effort,
        });
        print({ workspace: label, effort, seconds: seconds(start), line });
      } catch (error) {
        print({
          workspace: label,
          effort,
          seconds: seconds(start),
          error: String(error),
        });
      }
    }
  }
}

function print(result: Record<string, unknown>) {
  if (flags.json) return console.log(JSON.stringify(result));
  const { pane_id, workspace, effort, seconds, summary, line, error } = result;
  const time = seconds === undefined ? "" : `${seconds}s`;
  const head = [pane_id, workspace, effort, time].filter(Boolean).join("  ");
  if (error) return console.log(`${head}  ERROR ${error}\n`);
  if (line) return console.log(`${head}  workspace: ${line}\n`);
  const s = summary as AgentSummary;
  const links = s.links.map((l) => `\n  ${l.label}: ${l.url}`).join("");
  console.log(`${head}  ${s.status}\n  ${s.work}\n  Next: ${s.next}${links}\n`);
}

function seconds(start: number) {
  return Math.round((performance.now() - start) / 100) / 10;
}

async function machineTarget(machine: string): Promise<Target> {
  const targets = await savedMachineTargets();
  const found = targets.find((t) => t.id === machine || t.label === machine);
  if (!found) throw new Error(`no enabled saved machine ${machine}`);
  return found;
}

async function paneText(pane: string): Promise<string> {
  const reply = (await request(target, "agent.read", {
    target: pane,
    source: "recent_unwrapped",
  })) as { read?: { text?: string } };
  return reply.read?.text ?? "";
}

async function eachLimit<T>(
  items: T[],
  limit: number,
  run: (item: T) => Promise<void>,
) {
  let next = 0;
  const worker = async () => {
    while (next < items.length) await run(items[next++] as T);
  };
  await Promise.all(Array.from({ length: limit }, worker));
}
