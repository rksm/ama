// The command-line client: `herdr-dashboard agents` prints the page's view,
// and `herdr-dashboard refresh` asks for new summaries first. Both talk to
// the running dashboard over HTTP, so the server's view and its request
// checks stay the only ones. The filter flags pass on as query parameters,
// and the server checks them.

import { parseArgs } from "node:util";
import {
  type AgentJson,
  type AgentsJson,
  age,
  PARAMS,
  STATUS,
  splitName,
  when,
} from "./view/view.ts";

export const DEFAULT_URL = "http://127.0.0.1:4780";

export const USAGE = `Usage:
  herdr-dashboard [--session NAME] [--port N] [--effort none|low|medium|high]
                  [--concurrency N] [--stale-days N] [--state-dir DIR]
                  [--tailnet-host HOST --tailnet-user LOGIN]
      Runs the dashboard server on 127.0.0.1. With the tailnet flags, it also
      takes requests that \`tailscale serve\` forwards for HOST, but only from
      the Tailscale login LOGIN.

  herdr-dashboard agents [FILTERS] [--format md|json] [--url URL]
      Prints the agents as the page shows them.

  herdr-dashboard refresh [--workspace MACHINE:ID | --agent MACHINE:PANE]
                          [--force] [--wait] [FILTERS] [--format md|json] [--url URL]
      Asks for new AI summaries of all agents, of one workspace, or of one
      agent, then prints the agents. A refresh skips agents that did nothing
      since their last summary, unless --force. With --wait, it prints once
      the summaries are done, or after 5 minutes. Only --workspace and
      --agent narrow the refresh; the other filters narrow what it prints.

Filters, as on the page and in GET /api/agents:
  --show all|open|done|you     the page's presets; "you" is blocked and needs_you
  --status S,S,...             blocked, working, needs_you, in_progress, done, unsummarized
  --machine NAME               a machine's label or ID
  --workspace MACHINE:ID       such as storm:w1
  --search TEXT
  --stale show|hide
  --sort date-desc|date-asc|status|workspace
  --group workspace|status|machine|none

--url defaults to $HERDR_DASHBOARD_URL, else ${DEFAULT_URL}.
--format defaults to md, a Markdown table like the page.

Exit codes: 0 done; 1 the dashboard failed or did not answer; 2 bad
arguments; 3 the wait ran out, and the output shows the summaries so far.`;

/** Longer than the server's own limit on a wait, which ends a wait first. */
const WAIT_DEADLINE_MS = 10 * 60_000;
const DEADLINE_MS = 30_000;

/** A failure to report to the user, with the exit code. */
class Failure extends Error {
  constructor(
    message: string,
    readonly exitCode: number,
  ) {
    super(message);
  }
}

export interface Command {
  name: "agents" | "refresh";
  url: URL;
  format: "md" | "json";
  /** The filters, as query parameters. */
  query: URLSearchParams;
  /** The body of POST /api/refresh, for the command "refresh". */
  refresh?: {
    scope: "all" | "workspace" | "agent";
    machine?: string;
    workspace_id?: string;
    pane_id?: string;
    force: boolean;
    wait: boolean;
  };
}

export function parseCommand(
  args: string[],
  env: Record<string, string | undefined>,
): Command {
  let parsed: ReturnType<typeof parseFlags>;
  try {
    parsed = parseFlags(args);
  } catch (err) {
    throw new Failure((err as Error).message, 2);
  }
  const { values, positionals } = parsed;
  const [name, ...extra] = positionals;
  if (name !== "agents" && name !== "refresh")
    throw new Failure(`unknown command "${name}"`, 2);
  if (extra.length) throw new Failure(`unexpected "${extra[0]}"`, 2);

  const format = values.format ?? "md";
  if (format !== "md" && format !== "json")
    throw new Failure(`--format must be md or json, not "${format}"`, 2);
  const urlText = values.url ?? env.HERDR_DASHBOARD_URL ?? DEFAULT_URL;
  const url = URL.parse(urlText);
  if (!url || (url.protocol !== "http:" && url.protocol !== "https:"))
    throw new Failure(`--url needs an http URL, not "${urlText}"`, 2);

  const query = new URLSearchParams();
  for (const param of PARAMS) {
    const value = values[param];
    if (value !== undefined) query.set(param, value);
  }
  const command: Command = { name, url, format, query };
  if (name === "agents") {
    if (values.agent !== undefined || values.force || values.wait)
      throw new Failure("--agent, --force, and --wait belong to refresh", 2);
    return command;
  }

  const flags = { force: values.force ?? false, wait: values.wait ?? false };
  if (values.agent !== undefined && values.workspace !== undefined)
    throw new Failure("give --workspace or --agent, not both", 2);
  if (values.agent !== undefined) {
    const [machine, pane_id] = splitName(values.agent) ?? [];
    if (!machine)
      throw new Failure("--agent takes MACHINE:PANE, such as storm:w1:p1", 2);
    command.refresh = { scope: "agent", machine, pane_id, ...flags };
  } else if (values.workspace !== undefined) {
    const [machine, workspace_id] = splitName(values.workspace) ?? [];
    if (!machine)
      throw new Failure("--workspace takes MACHINE:ID, such as storm:w1", 2);
    command.refresh = { scope: "workspace", machine, workspace_id, ...flags };
  } else {
    command.refresh = { scope: "all", ...flags };
  }
  return command;
}

function parseFlags(args: string[]) {
  const text = { type: "string" } as const;
  return parseArgs({
    args,
    allowPositionals: true,
    options: {
      show: text,
      status: text,
      machine: text,
      workspace: text,
      search: text,
      stale: text,
      sort: text,
      group: text,
      format: text,
      url: text,
      agent: text,
      force: { type: "boolean" },
      wait: { type: "boolean" },
    },
  });
}

/** Runs a command and returns its exit code. */
export async function runCli(
  args: string[],
  env: Record<string, string | undefined>,
): Promise<number> {
  try {
    const command = parseCommand(args, env);
    const { url, query, refresh } = command;
    const withQuery = (path: string) =>
      new URL(`${path}${query.size ? `?${query}` : ""}`, url);
    if (!refresh) {
      print(command, (await call(withQuery("/api/agents"))) as AgentsJson);
      return 0;
    }
    const reply = (await call(withQuery("/api/refresh"), {
      method: "POST",
      // The server takes an action only as JSON with an Origin that matches its Host.
      headers: { Origin: url.origin, "Content-Type": "application/json" },
      body: JSON.stringify(refresh),
      // Bun's fetch gives up on 5 minutes without traffic by default.
      timeout: false,
      signal: AbortSignal.timeout(
        refresh.wait ? WAIT_DEADLINE_MS : DEADLINE_MS,
      ),
    })) as { queued: number; done?: boolean; view?: AgentsJson };
    if (!reply.view) {
      console.error(`Queued ${reply.queued} agents for a summary.`);
      print(command, (await call(withQuery("/api/agents"))) as AgentsJson);
      return 0;
    }
    print(command, reply.view);
    if (reply.done) return 0;
    console.error(
      "The refresh still runs after the wait ran out. The output shows the summaries so far; run `herdr-dashboard agents` later for the rest.",
    );
    return 3;
  } catch (err) {
    if (!(err instanceof Failure)) throw err;
    console.error(err.message);
    if (err.exitCode === 2)
      console.error("Run herdr-dashboard --help for the usage.");
    return err.exitCode;
  }
}

/** Calls the dashboard and returns its JSON. Bad arguments exit with 2, everything else with 1. */
async function call(
  url: URL,
  init: RequestInit & { timeout?: boolean } = {},
): Promise<unknown> {
  let res: Response;
  try {
    res = await fetch(url, {
      signal: AbortSignal.timeout(DEADLINE_MS),
      ...init,
    });
  } catch (err) {
    throw new Failure(
      `The dashboard at ${url.origin} does not answer: ${(err as Error).message}\nStart it with \`systemctl --user start herdr-dashboard\`, or name another one with --url.`,
      1,
    );
  }
  const body = (await res.json().catch(() => undefined)) as
    | { error?: string }
    | undefined;
  if (res.ok && body) return body;
  if (body?.error && (res.status === 400 || res.status === 404))
    throw new Failure(body.error, 2);
  if (res.status === 404)
    throw new Failure(
      `The dashboard at ${url.origin} has no ${url.pathname}. It may run an older version.`,
      1,
    );
  throw new Failure(
    `The dashboard at ${url.origin} answered ${res.status}: ${body?.error ?? res.statusText}`,
    1,
  );
}

function print(command: Command, view: AgentsJson): void {
  console.log(
    command.format === "json"
      ? JSON.stringify(view, null, 2)
      : markdown(view, command.url, Date.now()),
  );
}

// ---------------------------------------------------------------------------
// Markdown

/** The view as Markdown: a note on the machines, then a table per group, like the page. */
export function markdown(view: AgentsJson, base: URL, now: number): string {
  const page = new URL(`/?${view.query}`, base);
  const lines = [
    `Herdr agents: ${view.shown} of ${view.total} shown. Page: ${page}`,
  ];
  for (const machine of view.machines) {
    if (machine.status === "offline")
      lines.push(
        `${machine.label} is unreachable: ${machine.error ?? "unknown error"}.`,
      );
    if (machine.status === "connecting")
      lines.push(`Connecting to ${machine.label}.`);
  }
  if (view.subAgentsHidden) lines.push("Sub-agents are hidden.");
  if (!view.groups.length) lines.push("", "No agents match these filters.");
  for (const group of view.groups) {
    lines.push("");
    if (group.label !== null) {
      const counts = Object.entries(group.counts)
        .filter(([, n]) => n)
        .map(
          ([s, n]) =>
            `${n} ${STATUS[s as AgentJson["status"]].label.toLowerCase()}`,
        )
        .join(", ");
      lines.push(`## ${group.label} (${counts})`, "");
      // The page shows the workspace's AI line in its group header.
      if (view.filters.group === "workspace") {
        const id = group.agents[0]?.workspace;
        const line = view.workspaces.find((w) => w.id === id)?.line;
        if (line) lines.push(line, "");
      }
    }
    lines.push(
      "| Status | Workspace · tab | Agent | What it works on | Last activity | State and next step |",
      "|---|---|---|---|---|---|",
    );
    for (const agent of group.agents) {
      const row = [
        statusCell(agent),
        [agent.workspaceLabel, agent.tabLabel].filter(Boolean).join(" · "),
        agentCell(agent),
        agent.work ?? (agent.title ? `_${agent.title}_` : "—"),
        activityCell(agent, now),
        nextCell(agent),
      ];
      lines.push(`| ${row.map(cell).join(" | ")} |`);
    }
  }
  return lines.join("\n");
}

const cell = (text: string) =>
  text.replace(/\s+/g, " ").trim().replaceAll("|", "\\|");

function statusCell(agent: AgentJson): string {
  const label = STATUS[agent.status].label;
  // Herdr's state shows when the AI status, or one set by hand, stands in for it.
  const herdr =
    agent.status === agent.herdrStatus ? "" : ` (${agent.herdrStatus})`;
  const manual = agent.manualStatus ? ", set by hand" : "";
  const progress =
    agent.progress === "running"
      ? ", refreshing"
      : agent.progress === "queued"
        ? ", queued"
        : "";
  return `${label}${herdr}${manual}${progress}`;
}

function agentCell(agent: AgentJson): string {
  const extra = [
    agent.agent && agent.agent !== "claude" ? agent.agent : "",
    agent.name ?? "",
  ].filter(Boolean);
  return `\`${agent.id}\`${extra.length ? ` (${extra.join(", ")})` : ""}`;
}

function activityCell(agent: AgentJson, now: number): string {
  if (!agent.lastActivity) return "—";
  const ms = Date.parse(agent.lastActivity);
  return `${when(ms)} (${age(ms, now)}${agent.stale ? ", stale" : ""})`;
}

function nextCell(agent: AgentJson): string {
  const parts = [agent.next ?? "not summarized"];
  for (const link of agent.links) parts.push(`[${link.label}](${link.url})`);
  if (agent.outdated) parts.push("(outdated)");
  if (agent.error) parts.push(`Refresh failed: ${agent.error}`);
  return parts.join(" ");
}
