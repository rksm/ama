// The command-line client: `ama agents` prints the page's view,
// `ama refresh` asks for new summaries first,
// `ama closed` prints the recently closed agents,
// `ama label` changes labels, `ama search` searches the full text of the
// sessions on every machine,
// `ama status` prints runtime status, `ama logs` reads or follows component
// logs, `ama watch` watches a group of agents (src/group-watch.ts), and
// `ama open` shows what an ama link names in the desktop app. They
// talk to the running dashboard over HTTP, so the server's view and its request
// checks stay the only ones. The filter flags pass on as query parameters,
// and the server checks them.

import { spawn } from "node:child_process";
import { parseArgs } from "node:util";
import {
  fileMemory,
  nameError,
  WatchError,
  watchGroup,
} from "./group-watch.ts";
import { VISIT_PARAM } from "./shared/app.ts";
import {
  type HealthIssue,
  type LogChunk,
  type LogEntry,
  type ProcessMetrics,
  type RunnerLogSource,
  type ServerLogSource,
  type StatusClientInfo,
  type StatusMachineInfo,
  type StatusRoutinesInfo,
  type StatusRunnerInfo,
  type StatusRunnersPage,
  type StatusServerInfo,
  type StatusSnapshot,
  type StatusSubsystemInfo,
  type StatusSubsystemName,
  SUBSYSTEM_NAMES,
} from "./shared/status.ts";
import type { TrafficCount } from "./shared/traffic.ts";
import {
  agentName,
  agentParts,
  type LogLinkSpec,
  logApiPath,
  logBufferPath,
  logLink,
  logOfLink,
  markdownLink,
  noteHref,
  noteOfLink,
} from "./view/agent-links.ts";
import type { BranchJson, FamilyJson } from "./view/branches.ts";
import { type ClosedAgentsJson, dayGroups } from "./view/closed.ts";
import {
  PREVIEW_SNIPPETS,
  previewSnippetIndices,
  type SearchAnswerJson,
  type SearchMachineStatus,
  type SearchResultJson,
} from "./view/search.ts";
import type { PricesJson } from "./view/stats.ts";
import {
  type AgentJson,
  type AgentsJson,
  ALL_STATUSES,
  age,
  askText,
  attentionLabel,
  contextLabel,
  PARAMS,
  STATUS,
  shortFolder,
  splitName,
  stateLabel,
  tasksLine,
  when,
} from "./view/view.ts";
import { waitLine } from "./view/waits.ts";

export const DEFAULT_URL = "http://127.0.0.1:4781";

/** The CLI's commands. Without one, the executable runs the server. */
export const COMMANDS = [
  "agents",
  "refresh",
  "closed",
  "branches",
  "prices",
  "label",
  "search",
  "watch",
  "open",
  "status",
  "logs",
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

  ama closed [--machine NAME] [--search TEXT] [--runs] [--format md|json]
             [--url URL]
      Prints the newest 100 closed agents that match, with a resume
      command for each, in a table per day. The agents of routines' runs
      count only with --runs.

  ama branches MACHINE:ID [--format md|json] [--url URL]
      Prints the family of the agent, open or closed: the agent that is no
      branch, and every branch below it, each after its parent, with its
      own turns, the merges that it holds, and the parts that a rewind
      dropped. A branch is an agent that a fork started.

  ama prices [--fetch] [--format md|json] [--url URL]
      Prints the price of each model that the stats page counts, in dollars
      per million tokens, and where the price is from. With --fetch, the
      dashboard first gets the public price list anew, as the page's
      "Fetch prices" does.

  ama label add|remove (--agent MACHINE:ID | --workspace MACHINE:ID)
            NAME... [--url URL]
      Adds labels to an agent or a workspace, or removes them, and prints
      the labels then stored on it. An agent also has its workspace's labels.

  ama search QUERY [--regex | -F] [-w] [-i | -s | -S] [--machine NAME]
             [--state all|open|closed|outside]
             [--harness all|claude|codex|pi|antigravity|grok] [--limit N]
             [--include-self] [--format md|json] [--url URL]
      Searches the full text of every session on every machine: the open
      and closed agents of ama, and the sessions that ama did not start.
      Prints the newest matching sessions, each with its matches, an ama:
      link to each matching block, and a command that resumes the session
      in a terminal. QUERY is plain text, or a regex with --regex (-F
      keeps it plain); -w matches whole words. The case is ignored by
      default, or with -i; -s matches it, and -S (smart case) matches it
      only when QUERY holds a capital letter. --limit gives the most
      sessions, 40 by default, at most 100. Inside an ama agent
      ($AMA_AGENT), the agent leaves itself out, unless --include-self.

  ama label rename OLD NEW [--url URL]
  ama label delete NAME [--url URL]
      Renames a label, or takes it off, on every agent, workspace, and
      closed agent.

  ama notes list|show|add|append|tag|done|reopen|delete ...
      Reads and writes Robert's notes: the headings of the org files in the
      notes folder of this machine, whose path a dashboard writes into the
      runtime folder when it connects. It needs no dashboard. ama notes
      --help and ama skill notes say more.

  ama watch MACHINE:ID... [--url URL]
      Watches the agents and prints one line for each event, for a
      background monitor such as Claude Code's Monitor: an agent that waits
      on an answer, ends its turn with nothing queued or in the background,
      closes, or cannot be seen. A state that stays prints no new line.
      Once every agent finished or closed, it prints one line for the group
      and exits with 0. A name that fits no agent exits with 2, once the
      agent's machine is online.

  ama open LINK [--url URL]
      Shows what an ama link names in Ama, the desktop app ($AMA_APP), in
      the active window of its selected tab, as a click on the link does on
      a page: the conversation of an agent (ama:storm:quiet-otter-k7m2x),
      at the block that the link names after a "#", or the agent's closed
      page, a note (ama:note:ID) on the notes page, or a log (ama:log:...).
      It starts Ama when none runs, where the page gets a tab, and does not
      wait for it. Another program follows an ama link with it, as Emacs
      does from an org file. A link whose agent no machine has exits with 1.

  ama status [--machine LABEL] [--json] [--links] [--all-closed] [--url URL]
      Prints a summary of runtime status: live and last-good commits, active
      issues, dashboard servers, remote machines, the routines' timers,
      connected Ama desktop apps and browser pages, internal subsystems, and
      agent runners, with each
      component's ama:log:... link. --machine filters to one machine (by
      label or ID), --all-closed also loads older closed runners, --links
      adds a copyable Markdown link list (including journal and unit
      sources), and --json prints the raw StatusSnapshot JSON.

  ama logs TARGET|LINK [--machine LABEL]
           [--source runner|unit|merged|ring|journal]
           [--lines N] [--follow | -f] [--json] [--raw] [--url URL]
      Reads a component's log from the dashboard. Pass any ama:log:... link
      directly (such as 'ama:log:runner:storm:quiet-otter-k7m2x?source=unit'),
      or a shorthand: server, server/MACHINE, runner/ID, runner/MACHINE/ID,
      routines, routines/MACHINE (the routines' tick), watch/MACHINE, live,
      live/MACHINE, app/ID, page/ID, subsystem/NAME, or copilot|quota|auto|mcp. --source selects runner, unit, or merged for
      runners, or ring or journal for servers. --lines asks for N recent
      lines, --follow (-f) streams new entries over SSE, --json prints JSON
      (or NDJSON with --follow), and --raw keeps raw terminal escape codes
      unchanged. ama skill logs says more.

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

  ama wait --by TIME|DURATION [--check CMD] [--every DURATION] PROMPT...
  ama wait list|cancel ...
      Sets a wait on the agent that runs it: this machine's routine tick
      prompts the agent with PROMPT when CMD exits with 0, or at the
      deadline, also after a resume of a closed agent. It needs no
      dashboard. ama wait --help says more.

  ama quota [--me | --agent ID] [--model MODEL] [--session NAME] [--format md|json]
      Prints the model accounts' quota and forecasts from the latest
      snapshot that the dashboard server pushed to this machine's runtime
      folder. Inside an ama agent ($AMA_AGENT), it leads with that agent's
      model and binding windows, then lists all pools. --me (or --agent ID)
      also summarizes that agent's and its local workers' turns, tokens,
      notional cost, and estimated share of the current quota windows.

  ama app [URL...]
      Starts Ama, the desktop app ($AMA_APP), with any URLs or flags to pass
      along. Fails when $AMA_APP is not set.
  ama app --settings [--config FILE]
      Prints config.yaml's app section as JSON, for the app's bootstrap.

  ama skill NAME
      Prints the text of one of the app's own skills, as the code that runs
      has it. spawn says how an agent starts another agent, show how it
      shows a page or a picture in its conversation, close how it closes
      itself, quota how it checks model pool limits and paces work, notes
      how it reads and writes Robert's notes, logs how it inspects runtime
      status and reads component logs, and live how a meta agent changes the
      running app. A skill of the same name in the user's own skills can
      pass on to it this way.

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
  --cache all|warm             "warm": the idle agents whose prompt cache holds
  --waits all|only             "only": the agents with a wait (ama wait)
  --check all|only             "only": quiet turns and unfinished idle work
  --sort date-desc|date-asc|age-desc|age-asc|status|workspace|workspace-order|workspace-activity|cache
  --group workspace|status|machine|none

--url defaults to $AMA_URL, else ${DEFAULT_URL}.
--format defaults to md, a Markdown table like the page.

Exit codes: 0 done; 1 the dashboard failed or did not answer; 2 bad
arguments; 3 the wait ran out, and the output shows the summaries so far.`;

/**
 * The help of a command, for `--help` or `-h` after its words, such as
 * `ama agent read ID --help`: the entries of its usage text that the
 * longest run of its leading words names, and the notes after the entries,
 * such as the filters. `usages` holds the usage text of each command group
 * that has one, and `fallback` the text of the others. Returns null without
 * a help flag, or for words that name no entry. Agents ask for a command's
 * help this way more than for its group's.
 */
export function commandHelp(
  args: string[],
  usages: Record<string, string>,
  fallback: string,
): string | null {
  const end = args.includes("--") ? args.indexOf("--") : args.length;
  const flags = args.slice(0, end);
  if (!flags.includes("--help") && !flags.includes("-h")) return null;
  const words = flags.slice(
    0,
    flags.findIndex((a) => a.startsWith("-")),
  );
  const [group] = words;
  if (group === undefined) return null;
  const own = Object.hasOwn(usages, group) ? usages[group] : undefined;
  const usage = own ?? fallback;

  // An entry is an "  ama …" line with the indented lines under it; the
  // notes are the unindented lines after the entries.
  const lines = usage.split("\n").slice(1);
  const notesAt = lines.findIndex((l) => /^\S/.test(l));
  const notes = notesAt === -1 ? "" : lines.slice(notesAt).join("\n");
  const entries: string[][] = [];
  for (const line of notesAt === -1 ? lines : lines.slice(0, notesAt)) {
    if (line.startsWith("  ama ")) entries.push([line]);
    else if (line.trim()) entries.at(-1)?.push(line);
  }
  // A word fits a head's word as it is, or as one of "add|remove".
  const fits = (entry: string[], n: number) => {
    const head = (entry[0] ?? "").trim().split(/\s+/).slice(1);
    return words
      .slice(0, n)
      .every((w, i) => head[i] === w || head[i]?.split("|").includes(w));
  };
  for (let n = words.length; n >= 1; n--) {
    // A group's word alone asks for the group's whole usage.
    if (n === 1 && own !== undefined) return usage;
    const found = entries.filter((e) => fits(e, n));
    if (found.length > 0)
      return `Usage:\n${found.map((e) => e.join("\n")).join("\n")}${notes ? `\n\n${notes}` : ""}`;
  }
  return null;
}

/** Longer than the server's own limit on a wait, which ends a wait first. */
const WAIT_DEADLINE_MS = 10 * 60_000;
const DEADLINE_MS = 30_000;
/** A search waits for each machine's scan, one at a time per machine. */
const SEARCH_DEADLINE_MS = 2 * 60_000;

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
  /** The filters, or for the command "search" its query, as query parameters. */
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
  /** The ama link of the command "open". */
  open?: string;
  /** For the command "prices": get the price list anew first. */
  fetch?: boolean;
  /** What the command "status" asks. */
  status?: StatusRequest;
  /** What the command "logs" asks. */
  logs?: LogsRequest;
}

/** What `ama status` asks the dashboard. */
export interface StatusRequest {
  machine?: string;
  links: boolean;
  allClosed: boolean;
}

/** What `ama logs` asks the dashboard. */
export interface LogsRequest {
  spec: LogLinkSpec;
  lines?: number;
  follow: boolean;
  json: boolean;
  raw: boolean;
}

export function parseCommand(
  args: string[],
  env: Record<string, string | undefined>,
): Command {
  // search, status, and logs have flags of their own.
  if (args[0] === "search") return parseSearch(args.slice(1), env);
  if (args[0] === "status") return parseStatus(args.slice(1), env);
  if (args[0] === "logs") return parseLogs(args.slice(1), env);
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
  if (extra.length && !["label", "watch", "branches", "open"].includes(name))
    throw new Failure(`unexpected "${extra[0]}"`, 2);
  const { url, format } = connection(values, env);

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
  if (name === "open") {
    const other = Object.keys(values).find((key) => key !== "url");
    if (other) throw new Failure(`open takes only --url, not --${other}`, 2);
    if (extra.length !== 1)
      throw new Failure(
        "open takes one ama link, such as ama:storm:quiet-otter-k7m2x",
        2,
      );
    command.open = extra[0];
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
  if (name === "branches") {
    const other = Object.keys(values).find(
      (key) => !["format", "url"].includes(key),
    );
    if (other)
      throw new Failure(
        `branches takes only --format and --url, not --${other}`,
        2,
      );
    if (extra.length !== 1 || !splitName(extra[0] as string))
      throw new Failure(
        "branches takes one agent, as MACHINE:ID, such as storm:quiet-otter-k7m2x",
        2,
      );
    command.query.set("agent", extra[0] as string);
    return command;
  }
  if (name === "closed") {
    const other = Object.keys(values).find(
      (key) => !["machine", "search", "runs", "format", "url"].includes(key),
    );
    if (other)
      throw new Failure(
        `closed takes only --machine, --search, --runs, --format, and --url, not --${other}`,
        2,
      );
    if (values.runs) command.query.set("runs", "1");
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

/** The dashboard to call and the output's format, from --url, $AMA_URL, and --format. */
function connection(
  values: { url?: string; format?: string },
  env: Record<string, string | undefined>,
): Pick<Command, "url" | "format"> {
  const format = values.format ?? "md";
  if (format !== "md" && format !== "json")
    throw new Failure(`--format must be md or json, not "${format}"`, 2);
  const urlText = values.url ?? env.AMA_URL ?? DEFAULT_URL;
  const url = URL.parse(urlText);
  if (!url || (url.protocol !== "http:" && url.protocol !== "https:"))
    throw new Failure(`--url needs an http URL, not "${urlText}"`, 2);
  return { url, format };
}

/**
 * The arguments of `ama search` as the query of GET /api/search. The server
 * checks the values, such as the state and the limit.
 */
function parseSearch(
  args: string[],
  env: Record<string, string | undefined>,
): Command {
  const text = { type: "string" } as const;
  const flag = (short?: string) =>
    ({ type: "boolean", ...(short && { short }) }) as const;
  const options = {
    regex: flag(),
    "fixed-strings": flag("F"),
    word: flag("w"),
    "ignore-case": flag("i"),
    "case-sensitive": flag("s"),
    "smart-case": flag("S"),
    machine: text,
    state: text,
    harness: text,
    limit: text,
    "include-self": flag(),
    format: text,
    url: text,
  };
  let parsed: ReturnType<
    typeof parseArgs<{ options: typeof options; allowPositionals: true }>
  >;
  try {
    parsed = parseArgs({ args, allowPositionals: true, options });
  } catch (err) {
    throw new Failure((err as Error).message, 2);
  }
  const { values, positionals } = parsed;
  if (positionals.length !== 1)
    throw new Failure(
      "search takes one QUERY; quote a QUERY with spaces for the shell",
      2,
    );
  const cases = (
    [
      ["ignore-case", "ignore"],
      ["case-sensitive", "sensitive"],
      ["smart-case", "smart"],
    ] as const
  ).filter(([name]) => values[name]);
  if (cases.length > 1)
    throw new Failure("give one of -i, -s, and -S, not several", 2);
  if (values.regex && values["fixed-strings"])
    throw new Failure("give --regex or -F, not both", 2);

  const query = new URLSearchParams({ q: positionals[0] ?? "" });
  if (values.regex) query.set("regex", "1");
  if (values.word) query.set("word", "1");
  if (cases[0]) query.set("case", cases[0][1]);
  for (const name of ["machine", "state", "harness", "limit"] as const) {
    const value = values[name];
    if (value !== undefined) query.set(name, value);
  }
  // An agent that searches would find its own prompt first.
  if (env.AMA_AGENT && !values["include-self"])
    query.set("exclude_agent", env.AMA_AGENT);
  return { name: "search", ...connection(values, env), query };
}

/** Parses `ama status` flags. */
function parseStatus(
  args: string[],
  env: Record<string, string | undefined>,
): Command {
  const options = {
    url: { type: "string" },
    machine: { type: "string" },
    json: { type: "boolean" },
    format: { type: "string" },
    links: { type: "boolean" },
    "all-closed": { type: "boolean" },
  } as const;
  let parsed: ReturnType<
    typeof parseArgs<{ options: typeof options; allowPositionals: true }>
  >;
  try {
    parsed = parseArgs({ args, allowPositionals: true, options });
  } catch (err) {
    throw new Failure((err as Error).message, 2);
  }
  const { values, positionals } = parsed;
  if (positionals.length)
    throw new Failure(`unexpected "${positionals[0]}"`, 2);
  if (values.json && values.format !== undefined)
    throw new Failure("give --json or --format, not both", 2);
  if (values.machine !== undefined && !values.machine.trim())
    throw new Failure("--machine needs a machine label or ID", 2);
  const { url, format } = connection(
    { url: values.url, format: values.json ? "json" : values.format },
    env,
  );
  return {
    name: "status",
    url,
    format,
    query: new URLSearchParams(),
    status: {
      machine: values.machine,
      links: values.links ?? false,
      allClosed: values["all-closed"] ?? false,
    },
  };
}

/** Parses `ama logs` arguments into a validated `LogLinkSpec` and options. */
function parseLogs(
  args: string[],
  env: Record<string, string | undefined>,
): Command {
  const options = {
    url: { type: "string" },
    machine: { type: "string" },
    source: { type: "string" },
    lines: { type: "string" },
    follow: { type: "boolean", short: "f" },
    json: { type: "boolean" },
    raw: { type: "boolean" },
  } as const;
  let parsed: ReturnType<
    typeof parseArgs<{ options: typeof options; allowPositionals: true }>
  >;
  try {
    parsed = parseArgs({ args, allowPositionals: true, options });
  } catch (err) {
    throw new Failure((err as Error).message, 2);
  }
  const { values, positionals } = parsed;
  if (positionals.length === 0)
    throw new Failure("logs takes a TARGET or ama:log:... link", 2);
  if (positionals.length > 1)
    throw new Failure(`unexpected "${positionals[1]}"`, 2);
  if (values.machine !== undefined && !values.machine.trim())
    throw new Failure("--machine needs a machine label or ID", 2);
  let lines: number | undefined;
  if (values.lines !== undefined) {
    const n = Number(values.lines);
    if (!/^[1-9]\d*$/.test(values.lines) || !Number.isSafeInteger(n)) {
      throw new Failure(
        `--lines needs a positive whole number, got ${JSON.stringify(values.lines)}`,
        2,
      );
    }
    lines = n;
  }
  const spec = parseLogTarget(
    positionals[0] as string,
    values.machine,
    values.source,
  );
  const { url } = connection({ url: values.url }, env);
  return {
    name: "logs",
    url,
    format: values.json ? "json" : "md",
    query: new URLSearchParams(),
    logs: {
      spec,
      lines,
      follow: values.follow ?? false,
      json: values.json ?? false,
      raw: values.raw ?? false,
    },
  };
}

/** Validates and applies an optional `--source` override to a `LogLinkSpec`. */
function applyLogSource(
  spec: LogLinkSpec,
  source: string | undefined,
): LogLinkSpec {
  if (source === undefined) return spec;
  if (spec.kind === "runner") {
    if (source !== "runner" && source !== "unit" && source !== "merged") {
      throw new Failure(
        `--source for a runner must be runner, unit, or merged, not "${source}"`,
        2,
      );
    }
    return { ...spec, source: source as RunnerLogSource };
  }
  if (spec.kind === "server") {
    if (source !== "ring" && source !== "journal") {
      throw new Failure(
        `--source for a server must be ring or journal, not "${source}"`,
        2,
      );
    }
    return { ...spec, source: source as ServerLogSource };
  }
  throw new Failure(`--source is not supported for ${spec.kind} logs`, 2);
}

/**
 * Resolves either an `ama:log:...` link or a shorthand target (such as
 * `server`, `runner/foo`, `runner/storm/foo`, `watch/agent-1`, `live`,
 * `app/<id>`, `page/<id>`, `copilot`, or `subsystem/quota`) into a validated
 * `LogLinkSpec`.
 */
export function parseLogTarget(
  target: string,
  machine?: string,
  source?: string,
): LogLinkSpec {
  if (target.startsWith("ama:log:")) {
    if (machine !== undefined)
      throw new Failure("--machine cannot be used with an ama:log: link", 2);
    const parsed = logOfLink(target);
    if (!parsed) throw new Failure(`invalid log link "${target}"`, 2);
    return applyLogSource(parsed, source);
  }

  let spec: LogLinkSpec;
  const checkMachineConflict = (explicit: string, kind: string) => {
    if (machine !== undefined && machine !== explicit) {
      throw new Failure(
        `${kind} target already names machine "${explicit}", conflicting with --machine "${machine}"`,
        2,
      );
    }
  };

  if ((SUBSYSTEM_NAMES as readonly string[]).includes(target)) {
    if (machine !== undefined)
      throw new Failure(`--machine is not used for subsystem "${target}"`, 2);
    spec = { kind: "subsystem", name: target as StatusSubsystemName };
  } else if (target === "server") {
    spec = { kind: "server", machine: machine ?? "local" };
  } else if (target === "live") {
    spec = { kind: "live", machine: machine ?? "local" };
  } else if (target === "routines") {
    spec = { kind: "routines", machine: machine ?? "local" };
  } else if (target === "watch") {
    if (!machine) {
      throw new Failure(
        "watch needs a machine: pass watch/<machine> or --machine LABEL",
        2,
      );
    }
    spec = { kind: "watch", machine };
  } else {
    const parts = target.split("/");
    const head = parts[0];
    if (head === "runner") {
      if (parts.length === 2 && parts[1]) {
        spec = { kind: "runner", machine: machine ?? "local", id: parts[1] };
      } else if (parts.length === 3 && parts[1] && parts[2]) {
        checkMachineConflict(parts[1], "runner");
        spec = { kind: "runner", machine: parts[1], id: parts[2] };
      } else {
        throw new Failure(
          `invalid runner target "${target}": use runner/<id> or runner/<machine>/<id>`,
          2,
        );
      }
    } else if (head === "server" && parts.length === 2 && parts[1]) {
      checkMachineConflict(parts[1], "server");
      spec = { kind: "server", machine: parts[1] };
    } else if (head === "watch" && parts.length === 2 && parts[1]) {
      checkMachineConflict(parts[1], "watch");
      spec = { kind: "watch", machine: parts[1] };
    } else if (head === "live" && parts.length === 2 && parts[1]) {
      checkMachineConflict(parts[1], "live");
      spec = { kind: "live", machine: parts[1] };
    } else if (head === "routines" && parts.length === 2 && parts[1]) {
      checkMachineConflict(parts[1], "routines");
      spec = { kind: "routines", machine: parts[1] };
    } else if (head === "app" && parts.length === 2 && parts[1]) {
      if (machine !== undefined)
        throw new Failure("--machine is not used for app logs", 2);
      spec = { kind: "app", id: parts[1] };
    } else if (head === "page" && parts.length === 2 && parts[1]) {
      if (machine !== undefined)
        throw new Failure("--machine is not used for page logs", 2);
      spec = { kind: "page", id: parts[1] };
    } else if (head === "subsystem" && parts.length === 2 && parts[1]) {
      if (machine !== undefined)
        throw new Failure("--machine is not used for subsystem logs", 2);
      if (!(SUBSYSTEM_NAMES as readonly string[]).includes(parts[1])) {
        throw new Failure(
          `unknown subsystem "${parts[1]}": give one of ${SUBSYSTEM_NAMES.join(", ")}`,
          2,
        );
      }
      spec = { kind: "subsystem", name: parts[1] as StatusSubsystemName };
    } else {
      throw new Failure(
        `unknown log target "${target}": pass an ama:log:... link or one of server, server/<machine>, runner/<id>, runner/<machine>/<id>, routines, routines/<machine>, watch/<machine>, live, live/<machine>, app/<id>, page/<id>, subsystem/<name>, copilot, quota, auto, mcp`,
        2,
      );
    }
  }

  const resolved = applyLogSource(spec, source);
  // Reuse logOfLink's strict segment/ID/path-traversal validation.
  if (logOfLink(logLink(resolved)) === null) {
    throw new Failure(
      `invalid log target "${target}"${machine ? ` for machine "${machine}"` : ""}`,
      2,
    );
  }
  return resolved;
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
      cache: text,
      waits: text,
      check: text,
      sort: text,
      group: text,
      format: text,
      url: text,
      agent: text,
      force: { type: "boolean" },
      wait: { type: "boolean" },
      fetch: { type: "boolean" },
      runs: { type: "boolean" },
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
        skipped?: string[];
      };
      const skipped = reply.skipped?.length
        ? ` (skipped offline: ${reply.skipped.join(", ")})`
        : "";
      console.log(
        reply.labels
          ? `Labels now stored: ${reply.labels.join(", ") || "none"}`
          : `Changed the label in ${reply.changed} places.${skipped}`,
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
    if (command.open !== undefined) {
      await openInApp(new URL(await linkAddress(url, command.open), url), env);
      return 0;
    }
    if (command.status) {
      await runStatus(command, command.status);
      return 0;
    }
    if (command.logs) {
      await runLogs(command, command.logs);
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
    if (command.name === "search") {
      const deadline = AbortSignal.timeout(SEARCH_DEADLINE_MS);
      let answer: SearchAnswerJson;
      try {
        answer = (await call(withQuery("/api/search"), {
          timeout: false,
          signal: deadline,
        })) as SearchAnswerJson;
      } catch (err) {
        if (!deadline.aborted) throw err;
        throw new Failure(
          `The session search found no answer within ${SEARCH_DEADLINE_MS / 60_000} minutes: a machine may be slow, or other searches ran first. Try again, or narrow it with --machine.`,
          1,
        );
      }
      console.log(
        command.format === "json"
          ? JSON.stringify(answer, null, 2)
          : searchMarkdown(answer, Date.now()),
      );
      return 0;
    }
    if (command.name === "branches") {
      const family = (await call(withQuery("/api/branches"), {
        timeout: false,
      })) as FamilyJson;
      console.log(
        command.format === "json"
          ? JSON.stringify(family, null, 2)
          : branchesMarkdown(family, url),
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

/**
 * The page that shows what an ama link names, as a click on the link finds
 * it (followLink in src/page/frame.ts): a log's buffer, the note on the
 * notes page, or the page where the server finds the agent now, at the
 * block that the link names.
 */
async function linkAddress(url: URL, link: string): Promise<string> {
  const log = logOfLink(link);
  if (log) return logBufferPath(log);
  const note = noteOfLink(link);
  if (note !== null) return noteHref(note);
  const name = agentName(link);
  if (name === null)
    throw new Failure(
      `"${link}" is no ama link, such as ama:storm:quiet-otter-k7m2x`,
      2,
    );
  const { machine, id, hash } = agentParts(name);
  const address = await agentAddress(url, machine, id);
  if (address === null) throw new Failure(`No machine has an agent ${id}.`, 1);
  return address + hash;
}

/**
 * Hands the page to Ama, the desktop app, with the mark that asks for the
 * active window of its selected tab (VISIT_PARAM, BRIEF.org, A8). The app
 * runs in a session of its own and nobody waits for it: when it is the
 * first Ama, it runs on after this command and after the program that ran
 * the command, such as Emacs.
 */
async function openInApp(
  page: URL,
  env: Record<string, string | undefined>,
): Promise<void> {
  const program = env.AMA_APP;
  if (!program)
    throw new Failure(
      `Ama, the desktop app, is not installed (AMA_APP is not set). The page is ${page}`,
      1,
    );
  const marked = new URL(page);
  marked.searchParams.set(VISIT_PARAM, "1");
  const child = spawn(program, [marked.href], {
    env: env as Record<string, string>,
    stdio: "ignore",
    detached: true,
  });
  const failed = await new Promise<Error | null>((resolve) => {
    child.once("spawn", () => resolve(null));
    child.once("error", resolve);
  });
  if (failed) throw new Failure(`Cannot run ${program}: ${failed.message}`, 1);
  child.unref();
}

/**
 * How long `ama routine move` waits for the dashboard: longer than the
 * server's own limits of its steps over SSH (moveRoutine), of which
 * move-in takes up to 5 minutes, as it runs the routine's trigger script.
 */
const MOVE_DEADLINE_MS = 15 * 60_000;

/**
 * `ama routine move NAME --to MACHINE [--from MACHINE] [--url URL]`: asks
 * the dashboard, which reaches both machines, to move the routine
 * (src/server/routines.ts, moveRoutine). Without --from, the routine's
 * machine is the one machine whose routines have NAME. Returns the exit
 * code.
 */
export async function routineMove(
  args: string[],
  env: Record<string, string | undefined>,
): Promise<number> {
  try {
    if (env.AMA_ROUTINE_OUTBOX)
      throw new Failure("a run cannot move its routine", 1);
    const options = {
      to: { type: "string" },
      from: { type: "string" },
      url: { type: "string" },
    } as const;
    let parsed: ReturnType<
      typeof parseArgs<{ options: typeof options; allowPositionals: true }>
    >;
    try {
      parsed = parseArgs({ args, options, allowPositionals: true });
    } catch (err) {
      throw new Failure((err as Error).message, 2);
    }
    const [name, ...extra] = parsed.positionals;
    const { to } = parsed.values;
    if (!name || extra.length > 0 || !to)
      throw new Failure("give the routine's name and --to MACHINE", 2);
    const { url } = connection(parsed.values, env);
    let from = parsed.values.from;
    if (from === undefined) {
      const json = (await call(new URL("/api/routines", url))) as {
        routines: { name: string; machine: string }[];
      };
      const machines = json.routines
        .filter((r) => r.name === name)
        .map((r) => r.machine);
      if (machines.length !== 1)
        throw new Failure(
          machines.length > 0
            ? `${name} is on ${machines.join(" and ")}: give --from MACHINE`
            : `no machine of the dashboard at ${url.origin} has a routine ${name}`,
          1,
        );
      from = machines[0] as string;
    }
    const path = `/api/routines/${encodeURIComponent(from)}/${encodeURIComponent(name)}/move`;
    const deadline = AbortSignal.timeout(MOVE_DEADLINE_MS);
    try {
      await call(new URL(path, url), {
        ...post(url, { to }),
        timeout: false,
        signal: deadline,
      });
    } catch (err) {
      if (!deadline.aborted) throw err;
      throw new Failure(
        `the dashboard did not end the move within ${MOVE_DEADLINE_MS / 60_000} minutes, and it may still run: the same command finishes it`,
        1,
      );
    }
    console.log(`${name}: moved from ${from} to ${to}, which runs it now.`);
    return 0;
  } catch (err) {
    if (!(err instanceof Failure)) throw err;
    console.error(`ama routine move: ${err.message}`);
    return err.exitCode;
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
  throw httpFailure(res, url, body);
}

/** Maps a non-OK (or invalid) HTTP response from the dashboard to a `Failure`. */
function httpFailure(
  res: Response,
  url: URL,
  body?: { error?: string },
): Failure {
  if (body?.error && (res.status === 400 || res.status === 404))
    return new Failure(body.error, 2);
  if (res.status === 404)
    return new Failure(
      `The dashboard at ${url.origin} has no ${url.pathname}. It may run an older version.`,
      1,
    );
  return new Failure(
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
        nextCell(agent, now),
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
  if (agent.stateUnknown) return "State unknown";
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
  const source = agent.attention;
  const attention =
    source === "inferred" && agent.status === "needs_you"
      ? ", inferred"
      : source === "inferred" || source === "request" || source === "worker"
        ? `, ${attentionLabel(source, agent.requestCount ?? 1)}`
        : "";
  const working = agent.working && agent.state === "blocked" ? ", working" : "";
  return `${label}${state}${working}${manual}${attention}${progress}${cleanup}`;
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
  return `${agent.lastAction ? `${agent.lastAction} · ` : ""}${when(ms)} (${age(ms, now)}${agent.stale ? ", stale" : ""})`;
}

function nextCell(agent: AgentJson, now: number): string {
  const parts = [agent.next ?? "not summarized"];
  if (agent.waitingOn) {
    const { text, at, block } = agent.waitingOn;
    parts.unshift(
      markdownLink(
        `Waiting on ${text} (${age(Date.parse(at), now)})`,
        `ama:${agent.id}#${block}`,
      ),
    );
  }
  if (agent.team) {
    const { open, active, requests } = agent.team;
    parts.unshift(
      `Workers · ${active} active · ${open - active} idle`,
      ...requests.map((id) => markdownLink(`Request · ${id}`, `ama:${id}`)),
    );
  }
  if (agent.advisory) parts.unshift(`Check on · ${agent.advisory}`);
  if (agent.questionBlock)
    parts.push(`[Question](ama:${agent.id}#${agent.questionBlock})`);
  if (agent.milestone && agent.lastProgress)
    parts.unshift(
      `${agent.milestone} (${age(Date.parse(agent.lastProgress), now)})`,
    );
  // A blocked agent's question, each part with its options.
  if (agent.question) parts.unshift(`Asks: ${askText(agent.question)}`);
  const tasks = tasksLine(agent.tasks);
  if (tasks) parts.push(`(${tasks})`);
  for (const link of agent.links) parts.push(`[${link.label}](${link.url})`);
  for (const file of agent.files) parts.push(`\`${file}\``);
  if (agent.outdated) parts.push("(outdated)");
  if (agent.error) parts.push(`Refresh failed: ${agent.error}`);
  for (const wait of agent.waits ?? []) parts.push(`(${waitLine(wait, now)})`);
  return parts.join(" ");
}

/**
 * A family as Markdown: a list item per branch, nested under its parent,
 * with its own turns and merges under it, oldest first.
 */
export function branchesMarkdown(family: FamilyJson, base: URL): string {
  const byId = new Map(family.branches.map((b) => [b.id, b]));
  const depth = (b: BranchJson): number => {
    const parent = b.parent ? byId.get(b.parent) : undefined;
    return parent ? depth(parent) + 1 : 0;
  };
  const name = (b: BranchJson) =>
    b.agent ? b.agent.name : `dropped by a rewind of ${b.conversation}`;
  const lines = [`Branches on ${family.machine}:`, ""];
  for (const b of family.branches) {
    const pad = "  ".repeat(depth(b));
    const parent = b.parent ? byId.get(b.parent) : undefined;
    const about = b.agent
      ? [b.agent.harness, b.agent.model, b.agent.status].filter(Boolean)
      : [];
    const where = parent ? ` after turn ${b.shared} of ${name(parent)}` : "";
    const page = b.agent ? ` ${new URL(b.agent.address, base)}` : "";
    const asked = b.id === family.asked ? " (asked)" : "";
    lines.push(
      `${pad}- **${name(b)}**${asked}${about.length ? ` [${about.join(", ")}]` : ""}${where}${page}`,
    );
    const rows = [
      ...b.turns.map((t) => ({
        after: t.number - 0.5,
        text: `${t.number}. ${t.time ? when(t.time) : "—"} ${t.text || "(no text)"}${t.context === null ? "" : ` · ${Math.round(t.context * 100)}%`}`,
      })),
      ...b.merges.map((m) => ({
        after: m.after,
        // A source that the family no longer holds, as after a Forget, has no turn to name.
        text: m.source
          ? `merged from ${name(byId.get(m.source) as BranchJson)} (${m.way}, through its turn ${m.through})`
          : `merged from ${m.sourceName}, which is no branch of this family (${m.way})`,
      })),
    ].sort((x, y) => x.after - y.after);
    for (const row of rows) lines.push(`${pad}  - ${row.text}`);
  }
  return lines.join("\n");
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
      for (const wait of e.waits ?? []) next.push(`(${waitLine(wait, now)})`);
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

/**
 * The search's answer as Markdown: a line with the counts and each
 * machine's answer, then a bullet per session, newest first, with its
 * summary, its resume command, and a bullet per match. An ama session links
 * its first matching block, and each match its own.
 */
export function searchMarkdown(answer: SearchAnswerJson, now: number): string {
  const { results } = answer;
  const matches = results.reduce((sum, r) => sum + r.matches, 0);
  const more = results.some((r) => r.matchesMore) ? "+" : "";
  const lines = [
    `Session search: "${answer.query.q}" — ${matches}${more} matches in ${results.length} sessions`,
    `Machines: ${answer.machines.map(machineNote).join("; ")}`,
  ];
  if (!results.length) lines.push("", "No sessions match.");
  else lines.push("");
  for (const r of results) lines.push(...resultLines(r, now));
  return lines.join("\n");
}

function machineNote(m: SearchMachineStatus): string {
  if (m.status === "offline")
    return `${m.label} offline${m.error ? ` (${m.error})` : ""}`;
  if (m.status === "timeout") return `${m.label} timed out`;
  if (m.status === "error")
    return `${m.label} failed: ${m.error ?? "unknown error"}`;
  const notes = [
    `${m.count} sessions`,
    m.partial ? "partial" : "",
    m.unchecked ? `${m.unchecked} files unchecked` : "",
    m.error ?? "",
  ].filter(Boolean);
  return `${m.label} ${notes.join(", ")}`;
}

/** A session's lines: its heading, and the matches that /search shows before Robert asks for all, with a count of the others. */
function resultLines(r: SearchResultJson, now: number): string[] {
  const shown = previewSnippetIndices(r.snippets, PREVIEW_SNIPPETS).flatMap(
    (i) => r.snippets[i] ?? [],
  );
  const link =
    (shown.find((sn) => sn.block) ?? r.snippets.find((sn) => sn.block))
      ?.amaLink ?? r.amaLink;
  const title = link ? markdownLink(r.name, link) : r.name;
  const facts = [
    r.state === "open" && r.status ? `open, ${r.status}` : r.state,
    r.harness,
    r.machine,
    r.cwd && shortFolder(r.cwd),
    age(Date.parse(r.modifiedAt), now),
    `${r.matches}${r.matchesMore ? "+" : ""} matches`,
  ].filter(Boolean);
  const lines = [
    `- **${title}**${hashtags(r.labels ?? [])} (${facts.join(" · ")})`,
  ];
  if (r.work) lines.push(`  ${oneLine(r.work)}`);
  if (r.resumeCommand)
    lines.push(`  Resume on ${r.machine}: ${codeSpan(r.resumeCommand)}`);
  for (const sn of shown) {
    const what = [
      sn.kind,
      sn.tool,
      sn.stint && `in the ${sn.stint} stint`,
      sn.subagent && `in subagent ${sn.subagent}`,
    ]
      .filter(Boolean)
      .join(" ");
    const time = sn.time ? ` (${when(Date.parse(sn.time))})` : "";
    const jump =
      sn.block && sn.amaLink ? ` ${markdownLink("jump", sn.amaLink)}` : "";
    lines.push(`  - ${what}${time}: ${oneLine(sn.text)}${jump}`);
  }
  const hidden = Math.max(0, r.matches - shown.length);
  if (hidden > 0 || r.matchesMore) {
    const more = r.matchesMore ? "+" : "";
    lines.push(
      `  - … ${hidden}${more} more ${hidden === 1 && !more ? "match" : "matches"}`,
    );
  }
  return lines;
}

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();
const truncate = (text: string, max: number) =>
  text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`;

/**
 * `text` as a Markdown code span: its fence is longer than any run of
 * backticks in it, and a backtick at either end gets a space between it and
 * the fence, which CommonMark strips.
 */
export function codeSpan(text: string): string {
  const runs = text.match(/`+/g) ?? [];
  const fence = "`".repeat(Math.max(0, ...runs.map((r) => r.length)) + 1);
  const pad = text.startsWith("`") || text.endsWith("`") ? " " : "";
  return `${fence}${pad}${text}${pad}${fence}`;
}

// ---------------------------------------------------------------------------
// ama status and ama logs

/** Safety limit on paginated `/api/status/runners` requests for `--all-closed`. */
const MAX_RUNNER_PAGES = 200;
const RUNNERS_PAGE_LIMIT = 50;
/** How many rows `ama status` prints in its Traffic table (largest by received bytes). */
const TRAFFIC_LIMIT = 15;

/** Runs `ama status` against GET /api/status (and optionally GET /api/status/runners). */
async function runStatus(command: Command, req: StatusRequest): Promise<void> {
  let snapshot = (await call(
    new URL("/api/status", command.url),
  )) as StatusSnapshot;
  // Validate and filter --machine before paging --all-closed so typos fail fast.
  if (req.machine) {
    snapshot = filterStatusByMachine(snapshot, req.machine);
  }
  if (req.allClosed) {
    const extra: StatusRunnerInfo[] = [];
    let offset = 0;
    let totalClosed = snapshot.totalClosedRunners;
    let truncated = false;
    for (let pageIndex = 0; pageIndex < MAX_RUNNER_PAGES; pageIndex++) {
      const q = new URLSearchParams({
        closed: "all",
        limit: String(RUNNERS_PAGE_LIMIT),
        offset: String(offset),
      });
      if (req.machine) q.set("machine", req.machine);
      const page = (await call(
        new URL(`/api/status/runners?${q}`, command.url),
      )) as StatusRunnersPage;
      totalClosed = page.total;
      if (page.runners.length === 0) {
        if (page.hasMore) truncated = true;
        break;
      }
      extra.push(...page.runners);
      const nextOffset = page.offset + page.runners.length;
      if (!page.hasMore) break;
      if (nextOffset <= offset || pageIndex === MAX_RUNNER_PAGES - 1) {
        truncated = true;
        break;
      }
      offset = nextOffset;
    }
    const seen = new Set(snapshot.runners.map((r) => `${r.machine}\0${r.id}`));
    const merged = [...snapshot.runners];
    for (const runner of extra) {
      const key = `${runner.machine}\0${runner.id}`;
      if (!seen.has(key)) {
        seen.add(key);
        merged.push(runner);
      }
    }
    snapshot = {
      ...snapshot,
      runners: merged,
      totalClosedRunners: totalClosed,
    };
    if (req.machine) {
      snapshot = filterStatusByMachine(snapshot, req.machine);
    }
    if (truncated) {
      const shownClosed = snapshot.runners.filter((r) => !r.open).length;
      console.error(
        `Showing ${shownClosed} of ${totalClosed} closed runners; the list stops here.`,
      );
    }
  }
  if (command.format === "json") {
    console.log(JSON.stringify(snapshot, null, 2));
  } else {
    console.log(
      statusMarkdown(snapshot, command.url, Date.now(), {
        links: req.links,
        allClosed: req.allClosed,
        machine: req.machine,
      }),
    );
  }
}

/** Filters a `StatusSnapshot` down to one machine (by label or ID), failing with exit 2 if unknown. */
export function filterStatusByMachine(
  snapshot: StatusSnapshot,
  machine: string,
): StatusSnapshot {
  const matchedMachines = snapshot.machines.filter(
    (m) => m.id === machine || m.label === machine,
  );
  const ids = new Set<string>([machine]);
  for (const m of matchedMachines) {
    ids.add(m.id);
    ids.add(m.label);
  }
  const matchedServers = snapshot.servers.filter((s) => ids.has(s.machine));
  if (matchedMachines.length === 0 && matchedServers.length === 0) {
    const known = [
      ...new Set([
        ...snapshot.machines.map((m) => m.label),
        ...snapshot.servers.map((s) => s.machine),
      ]),
    ];
    throw new Failure(
      known.length
        ? `no machine "${machine}": give one of ${known.join(", ")}`
        : `no machine "${machine}"`,
      2,
    );
  }
  const isLocal =
    matchedMachines.some((m) => m.local) || matchedServers.some((s) => s.local);
  const runners = snapshot.runners.filter(
    (r) => ids.has(r.machine) || ids.has(r.machineLabel),
  );
  const issues = snapshot.issues.filter((i) =>
    i.machine === null ? isLocal : ids.has(i.machine),
  );
  const trafficMachines = new Set<string>(ids);
  if (isLocal) trafficMachines.add("local");
  for (const m of matchedMachines) {
    if (m.ssh) trafficMachines.add(m.ssh);
  }
  return {
    ...snapshot,
    issues,
    servers: matchedServers,
    machines: matchedMachines,
    // A newer ama than the dashboard finds no routines in its snapshot.
    routines: (snapshot.routines ?? []).filter((r) => ids.has(r.machine)),
    clients: isLocal ? snapshot.clients : [],
    subsystems: isLocal ? snapshot.subsystems : [],
    runners,
    traffic: (snapshot.traffic ?? []).filter((t) =>
      trafficMachines.has(t.machine),
    ),
  };
}

/** Formats a `StatusSnapshot` as compact, scannable Markdown with `ama:log:...` links. */
export function statusMarkdown(
  snapshot: StatusSnapshot,
  base: URL,
  now: number,
  options: { links?: boolean; allClosed?: boolean; machine?: string } = {},
): string {
  const page = new URL("/status", base);
  const persistent = snapshot.issues.filter((i) => i.persistent).length;
  const transient = snapshot.issues.length - persistent;
  const health =
    snapshot.issues.length === 0
      ? "ok"
      : `${snapshot.issues.length} issue${snapshot.issues.length === 1 ? "" : "s"} (${[
          persistent ? `${persistent} persistent` : "",
          transient ? `${transient} transient` : "",
        ]
          .filter(Boolean)
          .join(", ")})`;
  const liveParts = [
    snapshot.liveCurrent ? `\`${snapshot.liveCurrent}\`` : "none",
    snapshot.liveLastGood ? `last-good \`${snapshot.liveLastGood}\`` : "",
    snapshot.canUndo ? "undo available" : "",
  ].filter(Boolean);
  const scopeNote = options.machine ? ` (machine: ${options.machine})` : "";
  const lines = [
    `All My Agents status${scopeNote}. Page: ${page}`,
    `Live: ${liveParts.join(" · ")} | Health: ${health}`,
  ];

  if (snapshot.issues.length > 0) {
    lines.push("", `## Issues (${snapshot.issues.length})`, "");
    for (const issue of snapshot.issues) {
      lines.push(formatIssueLine(issue, now));
    }
  }

  if (snapshot.servers.length > 0) {
    lines.push(
      "",
      "## Servers",
      "",
      "| Machine | Status | PID | Commit | CPU / RSS | Errors | Log |",
      "|---|---|---|---|---|---|---|",
    );
    for (const s of snapshot.servers) {
      lines.push(formatServerRow(s));
    }
  }

  if (snapshot.machines.length > 0) {
    lines.push(
      "",
      "## Machines",
      "",
      "| Machine | Status | Load | Disk free | Live sync | Logs |",
      "|---|---|---|---|---|---|",
    );
    for (const m of snapshot.machines) {
      lines.push(formatMachineRow(m));
    }
  }

  const routines = snapshot.routines ?? [];
  if (routines.length > 0) {
    lines.push(
      "",
      "## Routines' timers",
      "",
      "| Machine | Timer | Last tick | Errors (24 h) | Log |",
      "|---|---|---|---|---|",
    );
    for (const r of routines) {
      lines.push(formatRoutinesRow(r, now));
    }
  }

  if (snapshot.clients.length > 0) {
    lines.push(
      "",
      "## Clients",
      "",
      "| Kind | ID | Status | Path / Version | Errors | Log |",
      "|---|---|---|---|---|---|",
    );
    for (const c of snapshot.clients) {
      lines.push(formatClientRow(c, now));
    }
  }

  if (snapshot.subsystems.length > 0) {
    lines.push(
      "",
      "## Subsystems",
      "",
      "| Subsystem | State | Detail | PID | Errors | Log |",
      "|---|---|---|---|---|---|",
    );
    for (const sub of snapshot.subsystems) {
      lines.push(formatSubsystemRow(sub));
    }
  }

  const openRunners = snapshot.runners.filter((r) => r.open);
  const closedRunners = snapshot.runners.filter((r) => !r.open);
  const closedSummary = options.allClosed
    ? `${closedRunners.length} closed`
    : options.machine
      ? `${closedRunners.length} recent closed (use --all-closed for all)`
      : snapshot.totalClosedRunners > closedRunners.length
        ? `${closedRunners.length} recent closed of ${snapshot.totalClosedRunners} total (use --all-closed for all)`
        : `${closedRunners.length} closed`;
  lines.push("", `## Runners (${openRunners.length} open, ${closedSummary})`);
  if (snapshot.runners.length === 0) {
    lines.push("", "No runners.");
  } else {
    lines.push(
      "",
      "| Runner | Machine | State | Harness | Commits | Notes | Log |",
      "|---|---|---|---|---|---|---|",
    );
    for (const r of snapshot.runners) {
      lines.push(formatRunnerRow(r, now));
    }
  }

  const traffic = snapshot.traffic ?? [];
  if (traffic.length > 0) {
    const shown = traffic.slice(0, TRAFFIC_LIMIT);
    const heading =
      traffic.length > TRAFFIC_LIMIT
        ? `## Traffic (top ${TRAFFIC_LIMIT} of ${traffic.length})`
        : "## Traffic";
    lines.push(
      "",
      heading,
      "",
      "| Machine | Operation | Calls | Sent | Received | Time |",
      "|---|---|---|---|---|---|",
    );
    for (const t of shown) {
      lines.push(formatTrafficRow(t));
    }
  }

  if (options.links) {
    lines.push("", "## Log links", "");
    for (const s of snapshot.servers) {
      lines.push(`- ${markdownLink(`server ${s.machine}`, s.logLink)}`);
      lines.push(
        `- ${markdownLink(`server ${s.machine} · journal`, logLink({ kind: "server", machine: s.machine, source: "journal" }))}`,
      );
    }
    for (const m of snapshot.machines) {
      lines.push(`- ${markdownLink(`watch ${m.label}`, m.watchLogLink)}`);
      lines.push(`- ${markdownLink(`live ${m.label}`, m.liveLogLink)}`);
    }
    for (const r of routines.filter((r) => r.unit !== null)) {
      lines.push(
        `- ${markdownLink(`routines' timer ${r.machine}`, r.logLink)}`,
      );
    }
    for (const c of snapshot.clients) {
      lines.push(`- ${markdownLink(`${c.kind} ${c.id}`, c.logLink)}`);
    }
    for (const sub of snapshot.subsystems) {
      lines.push(`- ${markdownLink(`subsystem ${sub.label}`, sub.logLink)}`);
    }
    for (const r of snapshot.runners) {
      const label = r.name ? `${r.id} (${r.name})` : r.id;
      const machine = r.machineLabel || r.machine;
      lines.push(`- ${markdownLink(`runner ${label}`, r.logLink)}`);
      lines.push(
        `- ${markdownLink(`runner ${label} · unit`, logLink({ kind: "runner", machine, id: r.id, source: "unit" }))}`,
      );
    }
  }

  return lines.join("\n");
}

function formatIssueLine(issue: HealthIssue, now: number): string {
  const kind = issue.persistent ? "persistent" : "transient";
  const where = issue.machine ? ` \`${issue.machine}\`` : "";
  const count = issue.count && issue.count > 1 ? ` (${issue.count}x)` : "";
  const detail = issue.detail ? `: ${oneLine(issue.detail)}` : "";
  return `- **[${issue.severity}, ${kind}]**${where} ${issue.title}${count}${detail} — ${codeSpan(issue.logLink)} · ${age(issue.at, now)}`;
}

function formatServerRow(s: StatusServerInfo): string {
  const name = s.local ? `${s.machine} (local)` : s.machine;
  const status = [s.running ? "running" : "stopped", s.note]
    .filter(Boolean)
    .join(" · ");
  const row = [
    name,
    status,
    s.pid !== null ? String(s.pid) : "—",
    s.commit ? `\`${s.commit}\`` : "—",
    formatMetrics(s.metrics),
    String(s.errorCount),
    codeSpan(s.logLink),
  ];
  return `| ${row.map(cell).join(" | ")} |`;
}

function formatRoutinesRow(r: StatusRoutinesInfo, now: number): string {
  const name = r.local ? `${r.machine} (local)` : r.machine;
  if (r.unit === null) {
    return `| ${[name, "not set up", "—", "—", "—"].map(cell).join(" | ")} |`;
  }
  const last = [r.lastAt !== null ? age(r.lastAt, now) : null, r.lastResult]
    .filter(Boolean)
    .join(" · ");
  const row = [
    name,
    r.active ? "active" : "inactive",
    last || "—",
    String(r.errorCount),
    codeSpan(r.logLink),
  ];
  return `| ${row.map(cell).join(" | ")} |`;
}

function formatMachineRow(m: StatusMachineInfo): string {
  const name = m.local ? `${m.label} (local)` : m.label;
  const statusParts = [
    m.online ? "online" : "offline",
    m.reason,
    m.problem,
    m.probeNote,
  ].filter(Boolean);
  const load = m.load ? m.load.map((n) => n.toFixed(2)).join(", ") : "—";
  const disk =
    m.diskFreeBytes !== null
      ? m.diskTotalBytes !== null
        ? `${formatBytes(m.diskFreeBytes)} / ${formatBytes(m.diskTotalBytes)}`
        : formatBytes(m.diskFreeBytes)
      : "—";
  let live = "off";
  if (m.liveEnabled) {
    const parts = [
      m.liveCurrent ? `\`${m.liveCurrent}\`` : "unset",
      m.liveDiverged ? "diverged" : "",
      m.liveSyncError ? `error: ${m.liveSyncError}` : "",
    ].filter(Boolean);
    live = parts.join(" · ");
  }
  const logs = `${codeSpan(m.watchLogLink)} ${codeSpan(m.liveLogLink)}`;
  const row = [name, statusParts.join(" · "), load, disk, live, logs];
  return `| ${row.map(cell).join(" | ")} |`;
}

function formatClientRow(c: StatusClientInfo, now: number): string {
  const status = c.connected
    ? `connected (${age(c.since, now)})`
    : `disconnected (${c.disconnectedAt ? age(c.disconnectedAt, now) : age(c.since, now)})`;
  const detailParts = [
    c.path,
    c.commit ? `\`${c.commit}\`` : null,
    c.bootstrap !== null ? `bootstrap ${c.bootstrap}` : null,
    c.outdatedBootstrap
      ? c.needsBootstrap !== null
        ? `outdated bootstrap (needs ${c.needsBootstrap})`
        : "outdated bootstrap"
      : null,
  ].filter(Boolean);
  const errors =
    c.errorCount || c.warnCount
      ? [
          c.errorCount ? `${c.errorCount} err` : "",
          c.warnCount ? `${c.warnCount} warn` : "",
        ]
          .filter(Boolean)
          .join(", ")
      : "0";
  const row = [
    c.kind,
    `\`${c.id}\``,
    status,
    detailParts.join(" · ") || "—",
    errors,
    codeSpan(c.logLink),
  ];
  return `| ${row.map(cell).join(" | ")} |`;
}

function formatSubsystemRow(sub: StatusSubsystemInfo): string {
  const detail = [sub.detail, sub.lastError ? `error: ${sub.lastError}` : ""]
    .filter(Boolean)
    .join(" · ");
  const pid = [
    sub.pid !== null ? String(sub.pid) : "",
    sub.metrics ? formatMetrics(sub.metrics) : "",
  ]
    .filter((p) => p && p !== "—")
    .join(" · ");
  const row = [
    `${sub.label} (\`${sub.name}\`)`,
    sub.state,
    detail || "—",
    pid || "—",
    String(sub.errorCount),
    codeSpan(sub.logLink),
  ];
  return `| ${row.map(cell).join(" | ")} |`;
}

function formatRunnerRow(r: StatusRunnerInfo, now: number): string {
  const nameParts = [r.name, r.workspace].filter(Boolean);
  const runner = nameParts.length
    ? `\`${r.id}\` (${nameParts.join(" · ")})`
    : `\`${r.id}\``;
  const state = r.open
    ? r.status
    : `closed${r.closedAt ? ` (${age(r.closedAt, now)})` : ""}`;
  let commits = "—";
  if (r.holderCommit && r.logicCommit) {
    commits =
      r.holderCommit === r.logicCommit
        ? `\`${r.holderCommit}\``
        : `holder \`${r.holderCommit}\` / logic \`${r.logicCommit}\``;
  } else if (r.holderCommit || r.logicCommit) {
    commits = `\`${r.holderCommit ?? r.logicCommit}\``;
  }
  const restartNote = r.needsRestart
    ? `restart: ${truncate(oneLine(r.needsRestart), 120)}`
    : "";
  const notes = [
    r.unitErrors > 0 ? `${r.unitErrors} unit err` : "",
    restartNote,
    r.closeReason ? `reason: ${r.closeReason}` : "",
    r.metrics ? formatMetrics(r.metrics) : "",
  ].filter((n) => n && n !== "—");
  const machine = r.machineLabel || r.machine;
  const logCell =
    r.unitErrors > 0
      ? `${codeSpan(r.logLink)} ${codeSpan(logLink({ kind: "runner", machine, id: r.id, source: "unit" }))}`
      : codeSpan(r.logLink);
  const row = [
    runner,
    machine,
    state,
    r.harness ?? "—",
    commits,
    notes.join(" · ") || "—",
    logCell,
  ];
  return `| ${row.map(cell).join(" | ")} |`;
}

function formatMetrics(m: ProcessMetrics | null): string {
  if (!m) return "—";
  const parts = [
    m.cpuPct !== null ? `${m.cpuPct.toFixed(1)}%` : "",
    m.rssBytes !== null ? formatBytes(m.rssBytes) : "",
  ].filter(Boolean);
  return parts.join(" · ") || "—";
}

function formatTrafficRow(t: TrafficCount): string {
  const row = [
    t.machine,
    t.operation,
    String(t.calls),
    formatTrafficBytes(t.sent),
    formatTrafficBytes(t.received),
    formatTrafficMs(t.ms),
  ];
  return `| ${row.map(cell).join(" | ")} |`;
}

function formatTrafficBytes(bytes: number): string {
  if (bytes < 1_000) return `${bytes} B`;
  if (bytes < 1_000_000) return `${(bytes / 1_000).toFixed(1)} kB`;
  if (bytes < 1_000_000_000) return `${(bytes / 1_000_000).toFixed(1)} MB`;
  return `${(bytes / 1_000_000_000).toFixed(2)} GB`;
}

function formatTrafficMs(ms: number): string {
  if (ms < 1_000) return `${Math.round(ms)} ms`;
  if (ms < 60_000) return `${(ms / 1_000).toFixed(1)} s`;
  const totalSec = Math.round(ms / 1_000);
  if (totalSec < 3_600) {
    const m = Math.floor(totalSec / 60);
    const s = totalSec % 60;
    return s ? `${m}m ${s}s` : `${m}m`;
  }
  const h = Math.floor(totalSec / 3_600);
  const m = Math.floor((totalSec % 3_600) / 60);
  return m ? `${h}h ${m}m` : `${h}h`;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(0)} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(0)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
}

const ANSI_ESCAPE =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: strips VT escape sequences for CLI output
  /\x1b(?:\[([0-9;]*)m|\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)?|.?)/g;
// Control characters other than tab, newline, and ESC (ESC is handled by ANSI_ESCAPE).
// biome-ignore lint/suspicious/noControlCharactersInRegex: strips C0/DEL control characters except tab and newline
const CONTROL_CHARS = /[\x00-\x08\x0b-\x1a\x1c-\x1f\x7f]/g;

/** Removes terminal escape sequences and control codes, optionally keeping SGR color codes. */
export function stripAnsi(
  text: string,
  options: { keepSgr?: boolean } = {},
): string {
  const withoutEsc = options.keepSgr
    ? text.replace(ANSI_ESCAPE, (match, sgr) =>
        sgr !== undefined ? match : "",
      )
    : text.replace(ANSI_ESCAPE, "");
  return withoutEsc.replace(CONTROL_CHARS, "");
}

/** Formats an epoch timestamp in milliseconds as local `YYYY-MM-DD HH:MM:SS`. */
function formatLocalTimestamp(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/** Output escaping mode for `formatLogEntry`: plain text, SGR colors only, or raw. */
export type LogTextMode = "plain" | "sgr" | "raw";

/** Formats one `LogEntry` line for CLI output. */
export function formatLogEntry(
  entry: LogEntry,
  mode: LogTextMode = "plain",
): string {
  const parts: string[] = [];
  if (entry.ts !== null && Number.isFinite(entry.ts)) {
    parts.push(formatLocalTimestamp(entry.ts));
  }
  if (entry.source) parts.push(`[${entry.source}]`);
  if (entry.level === "warn") parts.push("WARN");
  else if (entry.level === "error") parts.push("ERROR");
  const cleaned = entry.text.replace(/\r?\n$/, "");
  const line = !parts.length
    ? cleaned
    : cleaned
      ? `${parts.join(" ")} ${cleaned}`
      : parts.join(" ");
  return mode === "raw" ? line : stripAnsi(line, { keepSgr: mode === "sgr" });
}

/** Runs `ama logs`, fetching the initial tail and optionally following over SSE. */
async function runLogs(command: Command, req: LogsRequest): Promise<void> {
  const fetchUrl = new URL(logApiPath(req.spec), command.url);
  if (req.lines !== undefined) {
    fetchUrl.searchParams.set("lines", String(req.lines));
  }

  const chunk = (await call(fetchUrl)) as LogChunk;
  const textMode: LogTextMode = req.raw
    ? "raw"
    : process.stdout.isTTY
      ? "sgr"
      : "plain";

  if (req.json && !req.follow) {
    console.log(JSON.stringify(chunk, null, 2));
    return;
  }

  const emitEntry = (entry: LogEntry) => {
    console.log(
      req.json ? JSON.stringify(entry) : formatLogEntry(entry, textMode),
    );
  };

  for (const entry of chunk.entries) {
    emitEntry(entry);
  }
  if (chunk.note) {
    console.error(chunk.note);
  }
  if (!req.follow) return;

  const streamUrl = new URL(`${fetchUrl.pathname}/stream`, command.url);
  const sourceParam = fetchUrl.searchParams.get("source");
  if (sourceParam) streamUrl.searchParams.set("source", sourceParam);
  if (chunk.tailCursor !== null) {
    streamUrl.searchParams.set("after", chunk.tailCursor);
  }

  const controller = new AbortController();
  const onSignal = () => controller.abort();
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  try {
    let res: Response;
    try {
      res = await fetch(streamUrl, {
        headers: { Accept: "text/event-stream" },
        // Bun's fetch times out idle connections unless disabled.
        timeout: false,
        signal: controller.signal,
      } as RequestInit & { timeout?: boolean });
    } catch (err) {
      if (controller.signal.aborted) return;
      throw new Failure(
        `The dashboard at ${streamUrl.origin} does not answer: ${(err as Error).message}\nStart it with \`${START_SERVICE}\`, or name another one with --url.`,
        1,
      );
    }

    if (!res.ok) {
      const body = (await res.json().catch(() => undefined)) as
        | { error?: string }
        | undefined;
      throw httpFailure(res, streamUrl, body);
    }
    if (!res.body) {
      if (controller.signal.aborted) return;
      throw new Failure("The log stream ended.", 1);
    }

    try {
      await readSse(res.body, (event, data) => {
        if (event === "entry") {
          try {
            emitEntry(JSON.parse(data) as LogEntry);
          } catch {
            // Ignore malformed SSE payload.
          }
        } else if (event === "note") {
          try {
            const payload = JSON.parse(data) as { note?: string };
            if (payload.note) console.error(payload.note);
          } catch {
            // Ignore malformed SSE payload.
          }
        }
      });
    } catch (err) {
      if (controller.signal.aborted) return;
      throw new Failure(`Log stream interrupted: ${(err as Error).message}`, 1);
    }
    if (!controller.signal.aborted) {
      throw new Failure("The log stream ended.", 1);
    }
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  }
}

/** Parses a Server-Sent Events stream and invokes `onEvent` for each dispatched event. */
async function readSse(
  body: ReadableStream<Uint8Array>,
  onEvent: (event: string, data: string) => void,
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let eventName = "message";
  let dataLines: string[] = [];

  const dispatch = () => {
    if (dataLines.length > 0) {
      onEvent(eventName, dataLines.join("\n"));
    }
    eventName = "message";
    dataLines = [];
  };

  const processLine = (rawLine: string) => {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (line === "") {
      dispatch();
      return;
    }
    if (line.startsWith(":")) return;
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "event") eventName = value || "message";
    else if (field === "data") dataLines.push(value);
  };

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let newline = buffer.indexOf("\n");
      while (newline !== -1) {
        processLine(buffer.slice(0, newline));
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf("\n");
      }
    }
  } finally {
    reader.releaseLock();
  }
}
