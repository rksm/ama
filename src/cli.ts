// The command-line client: `ama agents` prints the page's view,
// `ama refresh` asks for new summaries first,
// `ama closed` prints the recently closed agents,
// `ama label` changes labels, `ama search` searches the full text of the
// sessions on every machine, `ama notes` reads and writes the notes, and
// `ama watch` watches a group of agents (src/group-watch.ts). They talk to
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
import { markdownLink, noteLink, noteOfLink } from "./view/agent-links.ts";
import type { BranchJson, FamilyJson } from "./view/branches.ts";
import { type ClosedAgentsJson, dayGroups } from "./view/closed.ts";
import { type Note, noteTitle, withTitle } from "./view/notes.ts";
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
  contextLabel,
  PARAMS,
  STATUS,
  shortFolder,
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
  "branches",
  "prices",
  "label",
  "search",
  "notes",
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
      Prints the newest 100 closed agents that match, with a resume
      command for each, in a table per day.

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
      Renames a label, or takes it off, on every agent, workspace, closed
      agent, and note.

  ama notes list [--agent MACHINE:ID | --here] [--label L,L,...]
                 [--state active|done|all] [--search TEXT]
  ama notes show ID|LINK
  ama notes add [--title TITLE] [--section NAME] [--label L,L,...]
                [--source LINK]... [--here] [--body TEXT | --body-file FILE|-]
  ama notes append ID (--text TEXT | --file FILE|-) [--here] [--source LINK]...
  ama notes edit ID [--title TITLE] [--body TEXT | --body-file FILE|-]
  ama notes label ID add|remove NAME...
  ama notes done|reopen|delete ID...
      Reads and writes Robert's notes: Markdown, whose first line "# TITLE"
      names the note. list, also a bare ama notes, prints the active notes
      by default, newest change first, with each note's ID. A note link,
      as ama:note:relay-plan-wen8j, names a note wherever an ID does, and
      show prints the note's link. A source is an
      agent link, as ama:storm:quiet-otter-k7m2x or one to a block of its
      conversation; --here names the agent that runs the command
      ($AMA_AGENT), and on list shows its notes. A note shows on the notes
      page in its section: the one that --section names, else its first
      source's conversation. --title puts a heading first, or replaces the
      note's own on edit. append adds a paragraph,
      and edit replaces the text, but fails when the note changed while it
      ran. Every command takes --format md|json and --url URL, and asks
      the dashboard of this machine unless --url or $AMA_URL names another.
      ama skill notes says more.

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
      Starts Ama, the desktop app ($AMA_APP), with any URLs or flags to pass
      along. Fails when $AMA_APP is not set.
  ama app --settings [--config FILE]
      Prints config.yaml's app section as JSON, for the app's bootstrap.

  ama skill NAME
      Prints the text of one of the app's own skills, as the code that runs
      has it. spawn says how an agent starts another agent, show how it
      shows a page or a picture in its conversation, close how it closes
      itself, quota how it checks model pool limits and paces work, notes
      how it reads and writes Robert's notes, and live how a meta agent
      changes the running app. A skill of the same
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
  /** For the command "prices": get the price list anew first. */
  fetch?: boolean;
  /** What the command "notes" asks. */
  notes?: NotesRequest;
}

/** Text from a flag, or from a file, or from stdin for "-". */
type Text = { text: string } | { file: string };

/** What `ama notes` asks the dashboard. */
export type NotesRequest =
  | { action: "list"; query: URLSearchParams }
  | { action: "show"; id: string }
  | {
      action: "add";
      title?: string;
      section?: string;
      body?: Text;
      labels: string[];
      sources: string[];
    }
  | { action: "append"; id: string; text: Text; sources: string[] }
  | { action: "edit"; id: string; title?: string; body?: Text }
  | {
      action: "label" | "done" | "reopen" | "delete";
      ids: string[];
      change: Record<string, unknown>;
    };

export function parseCommand(
  args: string[],
  env: Record<string, string | undefined>,
): Command {
  // search has flags of its own, short ones as ripgrep's, and notes too.
  if (args[0] === "search") return parseSearch(args.slice(1), env);
  if (args[0] === "notes") return parseNotes(args.slice(1), env);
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
  if (extra.length && !["label", "watch", "branches"].includes(name))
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

/** The flags of each `ama notes` command, besides --format and --url. */
const NOTES_FLAGS: Record<NotesRequest["action"], string[]> = {
  list: ["agent", "here", "label", "state", "search"],
  show: [],
  add: ["title", "section", "label", "source", "here", "body", "body-file"],
  append: ["text", "file", "here", "source"],
  edit: ["title", "body", "body-file"],
  label: [],
  done: [],
  reopen: [],
  delete: [],
};

/** The flags of `ama notes` whose value is text that may start with "-". */
const TEXT_FLAGS = ["--body", "--text", "--title", "--search"];

/** The arguments of `ama notes`. The server checks the names, the links, and the filters. */
function parseNotes(
  args: string[],
  env: Record<string, string | undefined>,
): Command {
  const text = { type: "string" } as const;
  const options = {
    agent: text,
    here: { type: "boolean" },
    label: text,
    state: text,
    search: text,
    title: text,
    section: text,
    body: text,
    "body-file": text,
    text: text,
    file: text,
    source: { type: "string", multiple: true },
    format: text,
    url: text,
  } as const;
  // A note's text often starts with "-", as a list does, and parseArgs
  // takes such a value for a flag unless it comes as --body=VALUE.
  const joined: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] as string;
    const next = args[i + 1];
    if (TEXT_FLAGS.includes(arg) && next !== undefined) {
      joined.push(`${arg}=${next}`);
      i++;
    } else joined.push(arg);
  }
  let parsed: ReturnType<
    typeof parseArgs<{ options: typeof options; allowPositionals: true }>
  >;
  try {
    parsed = parseArgs({ args: joined, allowPositionals: true, options });
  } catch (err) {
    throw new Failure((err as Error).message, 2);
  }
  const { values } = parsed;
  const [action = "list", ...given] = parsed.positionals;
  // A note link, as ama:note:relay-plan-wen8j, names its note as its ID does.
  const ids = given.map((id) => noteOfLink(id) ?? id);
  if (!Object.hasOwn(NOTES_FLAGS, action))
    throw new Failure(
      `notes takes ${Object.keys(NOTES_FLAGS).join(", ")}, not "${action}"`,
      2,
    );
  const flags = NOTES_FLAGS[action as NotesRequest["action"]];
  const other = Object.keys(values).find(
    (key) => !["format", "url", ...flags].includes(key),
  );
  if (other) throw new Failure(`notes ${action} takes no --${other}`, 2);
  const here = () => {
    if (!env.AMA_AGENT)
      throw new Failure(
        "--here needs $AMA_AGENT, which only an agent that ama runs has",
        2,
      );
    return env.AMA_AGENT;
  };
  const textOf = (flag: "body" | "text", file: "body-file" | "file") => {
    if (values[flag] !== undefined && values[file] !== undefined)
      throw new Failure(`give --${flag} or --${file}, not both`, 2);
    const path = values[file];
    if (path !== undefined) return { file: path };
    const given = values[flag];
    return given === undefined ? undefined : { text: given };
  };
  const one = () => {
    if (ids.length !== 1) throw new Failure(`notes ${action} takes one ID`, 2);
    return ids[0] as string;
  };
  const sources = () => [
    ...(values.source ?? []),
    ...(values.here ? [`ama:${here()}`] : []),
  ];
  const labels = (values.label ?? "").toLowerCase().split(",").filter(Boolean);
  const command = { name: "notes", ...connection(values, env) } as const;
  const query = new URLSearchParams();
  let notes: NotesRequest;
  if (action === "list") {
    if (ids.length) throw new Failure(`unexpected "${ids[0]}"`, 2);
    if (values.agent !== undefined && values.here)
      throw new Failure("give --agent or --here, not both", 2);
    const agent = values.here ? here() : values.agent;
    if (agent !== undefined) query.set("agent", agent);
    if (labels.length) query.set("label", labels.join(","));
    if (values.state !== undefined) query.set("state", values.state);
    if (values.search !== undefined) query.set("search", values.search);
    notes = { action, query };
  } else if (action === "show") {
    notes = { action, id: one() };
  } else if (action === "add") {
    if (ids.length) throw new Failure(`unexpected "${ids[0]}"`, 2);
    const body = textOf("body", "body-file");
    notes = {
      action,
      title: values.title,
      section: values.section,
      body,
      labels,
      sources: sources(),
    };
  } else if (action === "append") {
    const id = one();
    const appended = textOf("text", "file");
    if (!appended) throw new Failure("notes append takes --text or --file", 2);
    notes = { action, id, text: appended, sources: sources() };
  } else if (action === "edit") {
    const id = one();
    const body = textOf("body", "body-file");
    if (body === undefined && values.title === undefined)
      throw new Failure("notes edit takes --title, --body, or --body-file", 2);
    notes = { action, id, title: values.title, body };
  } else if (action === "label") {
    const [id, verb, ...names] = ids;
    if (!id || (verb !== "add" && verb !== "remove") || !names.length)
      throw new Failure("notes label takes ID, add or remove, and NAME...", 2);
    notes = {
      action,
      ids: [id],
      change: {
        action: "labels",
        [verb]: names.map((name) => name.toLowerCase()),
      },
    };
  } else {
    if (!ids.length) throw new Failure(`notes ${action} takes an ID`, 2);
    notes = {
      action: action as "done" | "reopen" | "delete",
      ids,
      change:
        action === "delete"
          ? { action: "delete" }
          : { action: "done", done: action === "done" },
    };
  }
  return { ...command, query, notes };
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
    if (command.notes) {
      await runNotes(command, command.notes);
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

/** Runs a command of `ama notes`, and prints the server's answer. */
async function runNotes(
  command: Command,
  request: NotesRequest,
): Promise<void> {
  const { url, format } = command;
  const route = (id?: string) =>
    new URL(
      id === undefined ? "/api/notes" : `/api/notes/${encodeURIComponent(id)}`,
      url,
    );
  const print = (answer: unknown, line: string) =>
    console.log(format === "json" ? JSON.stringify(answer, null, 2) : line);
  const asLinks = (sources: string[]) => sources.map((link) => ({ link }));
  if (request.action === "list") {
    const answer = (await call(
      new URL(`/api/notes?${request.query}`, url),
    )) as { notes: Note[]; problems: string[] };
    print(answer, notesMarkdown(answer.notes, answer.problems, Date.now()));
  } else if (request.action === "show") {
    const answer = (await call(route(request.id))) as { note: Note };
    print(answer, noteMarkdown(answer.note));
  } else if (request.action === "add") {
    const text = request.body ? await readText(request.body) : "";
    const body =
      request.title === undefined || text.startsWith("# ")
        ? text
        : withTitle(text, request.title);
    const { labels, sources, section = null } = request;
    const answer = (await call(
      route(),
      post(url, { body, labels, section, sources: asLinks(sources) }),
    )) as { note: Note };
    print(
      answer,
      `Made note ${answer.note.id}: ${noteTitle(answer.note.body)}`,
    );
  } else if (request.action === "append") {
    const text = await readText(request.text);
    const answer = await call(
      route(request.id),
      post(url, { action: "append", text, sources: asLinks(request.sources) }),
    );
    print(answer, `Appended to note ${request.id}.`);
  } else if (request.action === "edit") {
    const { note } = (await call(route(request.id))) as { note: Note };
    const text = request.body ? await readText(request.body) : note.body;
    const body =
      request.title === undefined ? text : withTitle(text, request.title);
    const answer = await call(
      route(request.id),
      post(url, { action: "edit", rev: note.rev, body }),
    );
    print(answer, `Edited note ${request.id}.`);
  } else {
    for (const id of request.ids) {
      const answer = (await call(route(id), post(url, request.change))) as {
        note?: Note;
      };
      const line = {
        label: `Labels of note ${id}: ${answer.note?.labels.join(", ") || "none"}`,
        done: `Note ${id} is done.`,
        reopen: `Note ${id} is active again.`,
        delete: `Deleted note ${id}.`,
      }[request.action];
      print(answer, line);
    }
  }
}

/** The text of a flag, or of a file, or stdin for "-". */
async function readText(text: Text): Promise<string> {
  if ("text" in text) return text.text;
  try {
    return text.file === "-"
      ? await Bun.stdin.text()
      : await Bun.file(text.file).text();
  } catch (err) {
    throw new Failure(`cannot read ${text.file}: ${(err as Error).message}`, 2);
  }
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

/** The notes as a Markdown list, with each note's ID, and the folder's problems. */
export function notesMarkdown(
  notes: Note[],
  problems: string[],
  now: number,
): string {
  const lines = notes.length
    ? [`${notes.length} note${notes.length === 1 ? "" : "s"}.`, ""]
    : ["No notes."];
  for (const note of notes) {
    const agents = [
      ...new Set(note.sources.flatMap((s) => (s.agent ? [s.agent] : []))),
    ];
    lines.push(
      `- ${codeSpan(note.id)} ${noteTitle(note.body)}${hashtags(note.labels)}${note.done ? " (done)" : ""} · changed ${age(Date.parse(note.updated), now)}${note.section === null ? "" : ` · in ${note.section}`}${agents.length ? ` · from ${agents.join(", ")}` : ""}`,
    );
  }
  if (problems.length)
    lines.push(
      "",
      "Problems of the notes' folder:",
      ...problems.map((p) => `- ${p}`),
    );
  return lines.join("\n");
}

/** A note as Markdown: a line with its ID, labels, state, and time, its sources, and its text. */
export function noteMarkdown(note: Note): string {
  const head = [
    `Note ${codeSpan(note.id)}${hashtags(note.labels)}`,
    note.done ? "done" : "active",
    ...(note.section === null ? [] : [`section ${note.section}`]),
    `changed ${when(Date.parse(note.updated))}`,
  ].join(" · ");
  const sources = note.sources.map((s) => {
    const label = [s.agent ?? s.link, s.what].filter(Boolean).join(", ");
    return `- ${markdownLink(label, s.link)}`;
  });
  return [
    head,
    `Link: ${markdownLink(noteTitle(note.body), noteLink(note.id))}`,
    ...(sources.length ? ["Sources:", ...sources] : []),
    "",
    note.body.trimEnd(),
  ].join("\n");
}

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
        text: `merged from ${m.source ? name(byId.get(m.source) as BranchJson) : m.sourceName} (${m.way}, through its turn ${m.through})`,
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
