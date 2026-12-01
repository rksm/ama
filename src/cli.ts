// The command-line client: `ama agents` prints the page's view,
// `ama refresh` asks for new summaries first,
// `ama closed` prints the recently closed agents,
// `ama label` changes labels, and `ama watch` watches a group of agents
// (src/group-watch.ts). They talk to
// the running dashboard over HTTP, so the server's view and its request
// checks stay the only ones. The filter flags pass on as query parameters,
// and the server checks them.

import { parseArgs } from "node:util";
import {
  fileMemory,
  nameError,
  WatchError,
  watchGroup,
} from "./group-watch.ts";
import { type Env, configFile as machineConfigFile } from "./runner/paths.ts";
import { readConfig } from "./server/config.ts";
import { errorMessage } from "./shared/errors.ts";
import { type ClosedAgentsJson, dayGroups } from "./view/closed.ts";
import type { PricesJson } from "./view/stats.ts";
import {
  type AgentJson,
  type AgentsJson,
  ALL_STATUSES,
  age,
  askText,
  contextLabel,
  PARAMS,
  STATUS,
  splitName,
  stateLabel,
  tasksLine,
  when,
} from "./view/view.ts";

export const DEFAULT_URL = "http://127.0.0.1:4781";

/** The CLI's commands. Without one, the executable runs the server. */
export const COMMANDS = [
  "agents",
  "refresh",
  "closed",
  "prices",
  "label",
  "watch",
] as const;

export const USAGE = `Usage:
  ama serve [--session NAME] [--port N] [--concurrency N]
            [--state-dir DIR] [--config FILE]
            [--tailnet-host HOST --tailnet-user LOGIN]
      Runs the dashboard server on 127.0.0.1, by default on port 4781, and
      fails when another process holds the port. It
      keeps its saved state in DIR, by default in the folder dashboard of
      $AMA_STATE_DIR or of ~/.local/state/all-my-agents. It reads its
      settings from FILE, by default ~/.config/all-my-agents/config.yaml, or
      that file under $XDG_CONFIG_HOME when set, and reloads them when the
      file changes. A key that the file leaves out keeps its default. The
      flags after --session, in their order, also read $AMA_PORT,
      $AMA_CONCURRENCY, $AMA_DASHBOARD_STATE_DIR,
      $AMA_CONFIG, $AMA_TAILNET_HOST, and $AMA_TAILNET_USER. It follows the agents
      of the session NAME on this machine, or of $AMA_SESSION, or of the
      session "default". With the tailnet flags, it also takes requests that
      \`tailscale serve\` forwards for HOST, but only from the Tailscale login
      LOGIN. C-g in the prompt box opens the prompt in $EDITOR on this
      machine.

  ama agents [FILTERS] [--format md|json] [--url URL]
      Prints the agents as the page shows them.

  ama refresh [--workspace MACHINE:ID | --agent MACHINE:ID]
              [--force] [--wait] [FILTERS] [--format md|json] [--url URL]
      Asks for new AI summaries of all agents, of one workspace, or of one
      agent, then prints the agents. A refresh skips agents that did nothing
      since their last summary, unless --force. With --wait, it prints once
      the summaries are done, or after 5 minutes. Without --workspace and
      --agent, it refreshes the agents that the filters show.

  ama closed [--machine NAME] [--search TEXT] [--format md|json]
             [--url URL]
      Prints the newest 100 agents that closed in the last 365 days and
      match, with a resume command for each, in a table per day.

  ama prices [--fetch] [--format md|json] [--url URL]
      Prints the price of each model that the stats page counts, in dollars
      per million tokens, and where the price is from. With --fetch, the
      dashboard first gets the public price list anew, as the page's
      "Fetch prices" does.

  ama label add|remove (--agent MACHINE:ID | --workspace MACHINE:ID)
            NAME... [--url URL]
      Adds labels to an agent or a workspace, or removes them, and prints
      the labels then stored on it. An agent also has its workspace's labels.

  ama label rename OLD NEW [--url URL]
  ama label delete NAME [--url URL]
      Renames a label, or takes it off, on every agent, workspace, and
      closed agent.

  ama watch MACHINE:ID... [--url URL]
      Watches the agents and prints one line for each event, for a
      background monitor such as Claude Code's Monitor: an agent that waits
      on an answer, ends its turn with nothing queued or in the background,
      closes, or cannot be seen. A state that stays prints no new line.
      Once every agent finished or closed, it prints one line for the group
      and exits with 0. A name that fits no agent exits with 2, once the
      agent's machine is online.
  ama mcp list|add|remove|toggle|sync|login|logout ...
      Lists and changes the MCP servers in the config files of Claude Code,
      Codex, Pi, and Antigravity on this machine, copies a server from one
      harness to others, and signs in to a server or out. It needs no
      dashboard. ama mcp --help says more.

  ama show FILE [--title TITLE]
      Shows an HTML page or a picture inside the conversation of the agent
      that runs it, below the command. The page gets each local file that
      it names, such as an image, a script, or a stylesheet, and may load
      https URLs, but no http URL. Only an agent that ama runs can show
      one: ama skill show says more.

  ama quota [--me | --agent ID] [--model MODEL] [--session NAME] [--format md|json]
      Prints the model accounts' quota and forecasts from the latest
      snapshot that the dashboard server pushed to this machine's runtime
      folder. Inside an ama agent ($AMA_AGENT), it leads with that agent's
      model and binding windows, then lists all pools. --me (or --agent ID)
      also summarizes that agent's and its local workers' turns, tokens,
      notional cost, and estimated share of the current quota windows.

  ama app [URL...]
      Starts Ama, the desktop app ($AMA_APP), with any URLs to open. Fails
      when $AMA_APP is not set (the app is not installed).
  ama app --settings [--config FILE]
      Prints config.yaml's app section as JSON, for the app's bootstrap.

  ama skill NAME
      Prints the text of one of the app's own skills, as the code that runs
      has it. spawn says how an agent starts another agent, show how it
      shows a page or a picture in its conversation, close how it closes
      itself, quota how it checks model pool limits and paces work, and
      live how a meta agent changes the running app. A skill of the same
      name in the user's own skills can pass on to it this way.

Filters, as on the page and in GET /api/agents:
  --show all|open|done|you|turn
                               the page's presets; "you" is blocked and needs_you,
                               "turn" is blocked, needs_you, and done
  --status S,S,...             blocked, working, needs_you, in_progress, done, unsummarized,
                               silenced; only this flag shows silenced agents
  --machine NAME               a machine's label or ID
  --workspace MACHINE:ID       such as storm:w1
  --search TEXT
  --label L,L,...              the agents with all these labels; "none": those
                               without a label; "!L": those without L, as in
                               'herdr,!urgent' (quote it for the shell)
  --stale show|hide
  --unread all|only            "only": the unread agents
  --sort date-desc|date-asc|age-desc|age-asc|status|workspace|workspace-order|workspace-activity
  --group workspace|status|machine|none

--url defaults to $AMA_URL, else ${DEFAULT_URL}.
--format defaults to md, a Markdown table like the page.

Exit codes: 0 done; 1 the dashboard failed or did not answer; 2 bad
arguments; 3 the wait ran out, and the output shows the summaries so far.`;

/** Usage of `ama app`. */
export const APP_USAGE = `Usage:
  ama app [URL...]
      Starts Ama, the desktop app ($AMA_APP), with any URLs or flags to pass
      along. Fails when $AMA_APP is not set.
  ama app --settings [--config FILE]
      Prints config.yaml's app section as JSON, for the app's bootstrap.
      --config defaults to $AMA_CONFIG, else ~/.config/all-my-agents/config.yaml.`;

/**
 * `ama app [URL...]` and `ama app --settings` (APP.org, "Config and `ama app`").
 * Runs `$AMA_APP` with all arguments, or prints config.yaml's `app` section as JSON.
 */
export async function appCommand(
  args: string[],
  env: Env,
  say: (line: string) => void = (line) => console.log(line),
): Promise<number> {
  if (args.length === 1 && (args[0] === "--help" || args[0] === "-h")) {
    say(APP_USAGE);
    return 0;
  }
  if (args[0] === "--settings") {
    let values: { settings?: boolean; config?: string };
    let positionals: string[];
    try {
      ({ values, positionals } = parseArgs({
        args,
        options: {
          settings: { type: "boolean" },
          config: { type: "string" },
        },
        allowPositionals: true,
      }));
    } catch (err) {
      console.error(
        `ama app: ${errorMessage(err)}\nRun ama app --help for the usage.`,
      );
      return 2;
    }
    if (positionals.length > 0) {
      console.error(
        `ama app --settings takes no arguments, got ${JSON.stringify(positionals[0])}\nRun ama app --help for the usage.`,
      );
      return 2;
    }
    const file = values.config ?? machineConfigFile(env);
    try {
      say(JSON.stringify(readConfig(file).app, null, 2));
      return 0;
    } catch (err) {
      console.error(`ama app: ${file}: ${errorMessage(err)}`);
      return 1;
    }
  }
  const program = env.AMA_APP;
  if (!program) {
    console.error(
      "Ama, the desktop app, is not installed (AMA_APP is not set).",
    );
    return 1;
  }
  try {
    const child = Bun.spawn([program, ...args], {
      env: env as Record<string, string>,
      stdin: "inherit",
      stdout: "inherit",
      stderr: "inherit",
    });
    return await child.exited;
  } catch (err) {
    console.error(`ama app: cannot run ${program}: ${errorMessage(err)}`);
    return 1;
  }
}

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
  name: (typeof COMMANDS)[number];
  url: URL;
  format: "md" | "json";
  /** The filters, as query parameters. */
  query: URLSearchParams;
  /** The body of POST /api/refresh, for the command "refresh". */
  refresh?: {
    scope: "all" | "workspace" | "agent";
    machine?: string;
    workspace_id?: string;
    agent_id?: string;
    force: boolean;
    wait: boolean;
  };
  /** The route and its body, for the command "label". */
  label?: { path: string; body: Record<string, unknown> };
  /** The agents of the command "watch", as "<machine>:<agent ID>". */
  watch?: string[];
  /** For the command "prices": get the price list anew first. */
  fetch?: boolean;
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
  const [given, ...extra] = positionals;
  const name = COMMANDS.find((c) => c === given);
  if (!name) throw new Failure(`unknown command "${given}"`, 2);
  if (extra.length && name !== "label" && name !== "watch")
    throw new Failure(`unexpected "${extra[0]}"`, 2);

  const format = values.format ?? "md";
  if (format !== "md" && format !== "json")
    throw new Failure(`--format must be md or json, not "${format}"`, 2);
  const urlText = values.url ?? env.AMA_URL ?? DEFAULT_URL;
  const url = URL.parse(urlText);
  if (!url || (url.protocol !== "http:" && url.protocol !== "https:"))
    throw new Failure(`--url needs an http URL, not "${urlText}"`, 2);

  const query = new URLSearchParams();
  for (const param of PARAMS) {
    const value = values[param];
    if (value === undefined) continue;
    // A typed label is lowercase, as for `label add`.
    query.set(param, param === "label" ? value.toLowerCase() : value);
  }
  const command: Command = { name, url, format, query };
  if (name === "label") {
    const other = Object.keys(values).find(
      (key) => !["agent", "workspace", "url"].includes(key),
    );
    if (other)
      throw new Failure(
        `label takes only --agent, --workspace, and --url, not --${other}`,
        2,
      );
    command.label = labelRequest(extra, values.agent, values.workspace);
    return command;
  }
  if (name === "watch") {
    const other = Object.keys(values).find((key) => key !== "url");
    if (other) throw new Failure(`watch takes only --url, not --${other}`, 2);
    if (!extra.length) throw new Failure("watch takes one or more agents", 2);
    const bad = extra.map(nameError).find(Boolean);
    if (bad) throw new Failure(bad, 2);
    command.watch = extra;
    return command;
  }
  if (name === "prices") {
    const other = Object.keys(values).find(
      (key) => !["fetch", "format", "url"].includes(key),
    );
    if (other)
      throw new Failure(
        `prices takes only --fetch, --format, and --url, not --${other}`,
        2,
      );
    command.fetch = values.fetch ?? false;
    return command;
  }
  if (values.fetch) throw new Failure("--fetch belongs to prices", 2);
  if (name === "closed") {
    const other = Object.keys(values).find(
      (key) => !["machine", "search", "format", "url"].includes(key),
    );
    if (other)
      throw new Failure(
        `closed takes only --machine, --search, --format, and --url, not --${other}`,
        2,
      );
    return command;
  }
  if (name === "agents") {
    if (values.agent !== undefined || values.force || values.wait)
      throw new Failure("--agent, --force, and --wait belong to refresh", 2);
    return command;
  }

  const flags = { force: values.force ?? false, wait: values.wait ?? false };
  if (values.agent !== undefined && values.workspace !== undefined)
    throw new Failure("give --workspace or --agent, not both", 2);
  if (values.agent !== undefined) {
    const [machine, agent_id] = splitName(values.agent) ?? [];
    if (!machine)
      throw new Failure(
        "--agent takes MACHINE:ID, such as storm:quiet-otter-k7m2x",
        2,
      );
    command.refresh = { scope: "agent", machine, agent_id, ...flags };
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

/** The route and the body of a `label` command. The server checks the label names. */
function labelRequest(
  [action, ...typed]: string[],
  agent: string | undefined,
  workspace: string | undefined,
): NonNullable<Command["label"]> {
  const names = typed.map((name) => name.toLowerCase());
  if (action === "rename" || action === "delete") {
    if (agent !== undefined || workspace !== undefined)
      throw new Failure(
        `label ${action} changes every agent and workspace, so it takes no --agent or --workspace`,
        2,
      );
    const [from, to] = names;
    if (action === "rename") {
      if (names.length !== 2)
        throw new Failure("label rename takes OLD and NEW", 2);
      return { path: "/api/labels/rename", body: { from, to } };
    }
    if (names.length !== 1) throw new Failure("label delete takes one NAME", 2);
    return { path: "/api/labels/remove", body: { label: from } };
  }
  if (action !== "add" && action !== "remove")
    throw new Failure("label takes add, remove, rename, or delete", 2);
  if ((agent === undefined) === (workspace === undefined))
    throw new Failure(`label ${action} takes --agent or --workspace`, 2);
  if (!names.length)
    throw new Failure(`label ${action} takes one or more label names`, 2);
  const [machine, id] = splitName(agent ?? workspace ?? "") ?? [];
  if (!machine || !id)
    throw new Failure(
      agent !== undefined
        ? "--agent takes MACHINE:ID, such as storm:quiet-otter-k7m2x"
        : "--workspace takes MACHINE:ID, such as storm:w1",
      2,
    );
  const kind = agent !== undefined ? "agents" : "workspaces";
  return {
    path: `/api/${kind}/${encodeURIComponent(machine)}/${encodeURIComponent(id)}/labels`,
    body: { [action]: names },
  };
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
      label: text,
      stale: text,
      unread: text,
      sort: text,
      group: text,
      format: text,
      url: text,
      agent: text,
      force: { type: "boolean" },
      wait: { type: "boolean" },
      fetch: { type: "boolean" },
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
    if (command.label) {
      const { path, body } = command.label;
      const reply = (await call(new URL(path, url), post(url, body))) as {
        labels?: string[];
        changed?: number;
      };
      console.log(
        reply.labels
          ? `Labels now stored: ${reply.labels.join(", ") || "none"}`
          : `Changed the label in ${reply.changed} places.`,
      );
      return 0;
    }
    if (command.watch) {
      try {
        await watchGroup(command.watch, {
          view: async () =>
            (await call(
              new URL(`/api/agents?status=${ALL_STATUSES.join(",")}`, url),
            )) as AgentsJson,
          address: (machine, id) => agentAddress(url, machine, id),
          print: (line) => console.log(line),
          sleep: (ms) => Bun.sleep(ms),
          now: () => Date.now(),
          ...fileMemory(env),
        });
      } catch (err) {
        // A name that fits no agent is a bad argument.
        if (err instanceof WatchError) throw new Failure(err.message, 2);
        throw err;
      }
      return 0;
    }
    if (command.name === "prices") {
      const prices = (await call(
        new URL("/api/stats/prices", url),
        command.fetch ? post(url, {}) : {},
      )) as PricesJson;
      console.log(
        command.format === "json"
          ? JSON.stringify(prices, null, 2)
          : pricesMarkdown(prices),
      );
      return 0;
    }
    if (command.name === "closed") {
      const closed = (await call(withQuery("/api/closed"))) as ClosedAgentsJson;
      console.log(
        command.format === "json"
          ? JSON.stringify(closed, null, 2)
          : closedMarkdown(closed, withQuery("/closed"), Date.now()),
      );
      return 0;
    }
    if (!refresh) {
      print(command, (await call(withQuery("/api/agents"))) as AgentsJson);
      return 0;
    }
    const reply = (await call(withQuery("/api/refresh"), {
      ...post(url, refresh),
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
      "The refresh still runs after the wait ran out. The output shows the summaries so far; run `ama agents` later for the rest.",
    );
    return 3;
  } catch (err) {
    if (!(err instanceof Failure)) throw err;
    console.error(err.message);
    if (err.exitCode === 2) console.error("Run ama --help for the usage.");
    return err.exitCode;
  }
}

/** The prices as Markdown: the fetched list, and a table row per model that the stats count. */
export function pricesMarkdown(prices: PricesJson): string {
  const list =
    prices.fetchedAt === null
      ? "No price list fetched yet. `ama prices --fetch` gets one."
      : `Price list: ${prices.source}, ${prices.listed} models, fetched ${when(prices.fetchedAt)}.`;
  const rows = prices.models.map(({ model, price, counted }) => {
    const cells = price
      ? [price.input, price.cacheRead, price.cacheWrite, price.output]
      : ["–", "–", "–", "–"];
    // The cost that a harness counted itself wins over a price.
    const from = counted
      ? "the harness's own cost"
      : (price?.from ?? "no price");
    return `| \`${model}\` | ${cells.join(" | ")} | ${from} |`;
  });
  return [
    `The prices of the ${rows.length} models that the stats count, in dollars per million tokens.`,
    list,
    "",
    "| Model | Input | Cache read | Cache write | Output | From |",
    "|---|---|---|---|---|---|",
    ...rows,
  ].join("\n");
}

/** Where the dashboard shows the agent, or null when no machine has it. */
async function agentAddress(
  url: URL,
  machine: string,
  id: string,
): Promise<string | null> {
  const path = `/api/agents/${encodeURIComponent(machine)}/${encodeURIComponent(id)}/address`;
  try {
    return ((await call(new URL(path, url))) as { address: string }).address;
  } catch (err) {
    // The route answers 404 for an agent that no machine has.
    if (err instanceof Failure && err.exitCode === 2) return null;
    throw err;
  }
}

/** A POST of `body`. The server takes an action only as JSON with an Origin that matches its Host. */
function post(url: URL, body: unknown): RequestInit {
  return {
    method: "POST",
    headers: { Origin: url.origin, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  };
}

/** How the service of nix/module.nix starts: a systemd user unit, or a launchd agent. */
const START_SERVICE =
  process.platform === "darwin"
    ? `launchctl kickstart gui/${process.getuid?.()}/org.nix-community.home.all-my-agents`
    : "systemctl --user start all-my-agents";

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
      `The dashboard at ${url.origin} does not answer: ${(err as Error).message}\nStart it with \`${START_SERVICE}\`, or name another one with --url.`,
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
    `All My Agents: ${view.shown} of ${view.total} shown. Page: ${page}`,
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
      const unread = group.unread ? `, ${group.unread} unread` : "";
      const last = group.lastActivity
        ? `; last activity ${age(Date.parse(group.lastActivity), now)}`
        : "";
      // The page shows the workspace's labels and its AI line in its group header.
      const id = group.agents[0]?.workspace;
      const workspace =
        view.filters.group === "workspace"
          ? view.workspaces.find((w) => w.id === id)
          : undefined;
      lines.push(
        `## ${group.label}${hashtags(workspace?.labels ?? [])} (${counts}${unread}${last})`,
        "",
      );
      if (workspace?.line) lines.push(workspace.line, "");
    }
    lines.push(
      "| Status | Workspace · folder | Agent | What it works on | Last activity | State and next step |",
      "|---|---|---|---|---|---|",
    );
    for (const agent of group.agents) {
      const row = [
        statusCell(agent),
        [agent.workspaceLabel, agent.cwd && `\`${agent.cwd}\``]
          .filter(Boolean)
          .join(" · "),
        agentCell(agent),
        agent.work ?? "—",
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

/** Labels after a name, such as " #herdr #urgent", or nothing. */
const hashtags = (labels: readonly string[]) =>
  labels.map((label) => ` #${label}`).join("");

function statusCell(agent: AgentJson): string {
  const label = STATUS[agent.status].label;
  // The agent's state shows when the AI status, or one set by hand, stands
  // in for it. An unread agent is no AI Done.
  const state =
    agent.status === "blocked" || agent.status === "working"
      ? ""
      : ` (${stateLabel(agent.state, agent.unread)})`;
  const manual =
    agent.manualStatus && agent.status !== "silenced" ? ", set by hand" : "";
  const progress =
    agent.progress === "running"
      ? ", refreshing"
      : agent.progress === "queued"
        ? ", queued"
        : "";
  const cleanup = agent.cleanup ? ", cleaning up before close" : "";
  return `${label}${state}${manual}${progress}${cleanup}`;
}

function agentCell(agent: AgentJson): string {
  const extra = [
    agent.agent && agent.agent !== "claude" ? agent.agent : "",
    agent.name ?? "",
    agent.context ? contextLabel(agent.context) : "",
  ].filter(Boolean);
  return `\`${agent.id}\`${extra.length ? ` (${extra.join(", ")})` : ""}${hashtags(agent.labels)}`;
}

function activityCell(agent: AgentJson, now: number): string {
  if (!agent.lastActivity) return "—";
  const ms = Date.parse(agent.lastActivity);
  return `${when(ms)} (${age(ms, now)}${agent.stale ? ", stale" : ""})`;
}

function nextCell(agent: AgentJson): string {
  const parts = [agent.next ?? "not summarized"];
  // A blocked agent's question, each part with its options.
  if (agent.question) parts.unshift(`Asks: ${askText(agent.question)}`);
  const tasks = tasksLine(agent.tasks);
  if (tasks) parts.push(`(${tasks})`);
  for (const link of agent.links) parts.push(`[${link.label}](${link.url})`);
  for (const file of agent.files) parts.push(`\`${file}\``);
  if (agent.outdated) parts.push("(outdated)");
  if (agent.error) parts.push(`Refresh failed: ${agent.error}`);
  return parts.join(" ");
}

/** The closed agents as Markdown: a table per day, newest first, like the page. */
export function closedMarkdown(
  answer: ClosedAgentsJson,
  page: URL,
  now: number,
): string {
  const lines = [
    `Recently closed agents: the newest ${answer.entries.length} that match. Page: ${page}`,
  ];
  if (answer.before) lines.push("The page loads older ones.");
  if (!answer.entries.length) lines.push("", "No closed agents match.");
  for (const day of dayGroups(answer.entries, now)) {
    lines.push(
      "",
      `## ${day.label}`,
      "",
      "| Closed | Where | Agent | What it worked on | State and next step | Resume |",
      "|---|---|---|---|---|---|",
    );
    for (const e of day.entries) {
      const time = new Date(e.closedAt).toLocaleTimeString("en-GB", {
        hour: "2-digit",
        minute: "2-digit",
      });
      // A status set by hand shows in place of the summary's, as for agents.
      const status = e.status
        ? `${STATUS[e.status].label}${e.manualStatus ? ", set by hand" : ""}`
        : "not summarized";
      const next = [e.next ? `${status}: ${e.next}` : status];
      for (const link of e.links) next.push(`[${link.label}](${link.url})`);
      for (const file of e.files) next.push(`\`${file}\``);
      if (e.outdated) next.push("(outdated)");
      const row = [
        `${time}, ${e.reason}`,
        [e.machine, e.workspaceLabel].filter(Boolean).join(" · "),
        `${[e.agent, e.name].filter(Boolean).join(", ") || "—"}${hashtags(e.labels)}`,
        e.work ?? "—",
        next.join(" "),
        e.transcriptDeleted
          ? "transcript deleted"
          : e.resume
            ? `\`${e.resume}\``
            : "—",
      ];
      lines.push(`| ${row.map(cell).join(" | ")} |`);
    }
  }
  return lines.join("\n");
}
