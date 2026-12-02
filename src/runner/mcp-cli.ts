// `ama mcp …`: the MCP servers in the harnesses' config files on this
// machine, and their logins. The dashboard runs it here, and over SSH on
// another machine, with its options as JSON on stdin, so that no text of a
// server, such as a secret, passes through a shell's quoting. BRIEF.org,
// "MCP servers", is the spec.

import { parseArgs } from "node:util";
import { errorMessage } from "../shared/errors.ts";
import {
  isMcpHarness,
  isMcpScope,
  MCP_HARNESSES,
  type McpHarness,
  type McpMutationResult,
  type McpScope,
  type McpServerInfo,
  type McpServerSpec,
} from "../shared/mcp.ts";
import { lines } from "./lines.ts";
import {
  addConfiguredServer,
  listConfiguredServers,
  logoutMcpServer,
  type McpConfigDirs,
  type McpSpawn,
  removeConfiguredServer,
  runMcpLoginBridge,
  syncConfiguredServer,
  toggleConfiguredServer,
} from "./mcp-config.ts";
import type { Env } from "./paths.ts";
import { isObject } from "./record.ts";

export const MCP_USAGE = `Usage:
  ama mcp list [--harness H | --all-harnesses] [--cwd DIR] [--config-dir DIR]
               [--json]
      Prints the MCP servers in the config files of a harness, or of all four
      (claude, codex, pi, antigravity), the default. Without --cwd only the
      user scope's. With --json, the servers of one harness are a list, and
      those of all harnesses an object keyed by harness.

  ama mcp add NAME --harness H [--scope user|local|project] [--cwd DIR]
              [--config-dir DIR] [--sync H,H...] [--json]
              (--url URL [--header KEY:VALUE]... [--bearer-env VAR]
                [--oauth-client-id ID] [--oauth-client-secret SECRET]
                [--oauth-callback-port PORT] [--oauth-scopes S,S...]
               | [--env KEY=VALUE]... -- COMMAND [ARG...])
              [--description TEXT] [--exposure MODE] [--enabled true|false]
      Adds a server, or replaces the one of that name in the scope, by
      default the user scope. With --sync, it also copies the server into
      these harnesses, skipping any that already have one of that name, in
      the scope that maps to theirs: a local server is a project server in
      Codex and Pi, and Antigravity has only the user scope.

  ama mcp remove NAME --harness H [--scope S] [--cwd DIR] [--config-dir DIR]
                 [--sync H,H...] [--json]
  ama mcp toggle NAME --harness H --enabled true|false [--scope S] [--cwd DIR]
                 [--config-dir DIR] [--json]
      Remove a server, or turn it on or off. Without --scope, the server must
      be in one scope only. Claude Code turns a server off per project
      folder, so a toggle of its servers needs --cwd.

  ama mcp sync NAME --from H --to H,H... [--scope S] [--cwd DIR] [--overwrite]
               [--json]
      Copies a server from one harness into others. A harness that has a
      server of that name keeps it, unless --overwrite.

  ama mcp login NAME --harness H [--scope S] [--cwd DIR] [--config-dir DIR]
                [--bridge]
  ama mcp logout NAME --harness H [--scope S] [--cwd DIR] [--config-dir DIR]
                 [--json]
      Signs in to a server, or out, with the harness's own command, which
      runs in DIR. The login prints the authorization link and passes each
      line of stdin, such as a redirect URL that the browser could not
      reach, on to the harness. With --bridge it prints JSON lines instead:
      {"type":"url","url":URL,"callbackPort":PORT} and at the end
      {"type":"done","ok":BOOL,"error":TEXT}. It stops the login when stdin
      ends. Antigravity signs in only in agy's own /mcp.

With --stdin-json, the options come from the first line of stdin as one
JSON object instead of flags, and only --json and --bridge go with it. It
holds harness, cwd, configDir, command (the harness's program, for a login
or logout), profileEnv (the variables of the harness's profile), configs
(the config folder of each harness, for --sync and sync), and the payload
fields: name, scope, spec, syncTo, enabled, fromHarness, targets, and
overwrite.

--config-dir names the harness's config folder: CLAUDE_CONFIG_DIR,
CODEX_HOME, PI_CODING_AGENT_DIR, or agy's --gemini-dir.

Exit codes: 0 done; 1 the change or the login failed; 2 bad arguments.`;

const SUBCOMMANDS = [
  "list",
  "add",
  "remove",
  "toggle",
  "sync",
  "login",
  "logout",
] as const;
type Subcommand = (typeof SUBCOMMANDS)[number];

/** Everything that a subcommand takes, from flags or from JSON. */
export interface McpRequest {
  harness?: McpHarness;
  cwd?: string;
  configDir?: string;
  configs?: McpConfigDirs;
  command?: string;
  profileEnv?: Record<string, string>;
  name?: string;
  scope?: McpScope;
  spec?: McpServerSpec;
  syncTo?: McpHarness[];
  enabled?: boolean;
  fromHarness?: McpHarness;
  targets?: McpHarness[];
  overwrite?: boolean;
}

/** Where `ama mcp` reads and writes; tests pass their own. */
export interface McpIo {
  /** The lines of stdin. */
  input: AsyncIterable<string>;
  print: (text: string) => void;
  error: (text: string) => void;
  /**
   * Calls `stop` on a signal to the process, for a login, which kills its
   * child first. Other commands keep the signals' default exit.
   */
  onSignal?: (stop: () => void) => void;
  spawn?: McpSpawn;
}

const processIo = (): McpIo => ({
  input: lines(Bun.stdin.stream()),
  print: (text) => console.log(text),
  error: (text) => console.error(text),
  onSignal: (stop) => {
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
      process.on(signal, stop);
    }
  },
});

class Usage extends Error {}

export async function mcpCommand(
  args: string[],
  env: Env,
  io: McpIo = processIo(),
): Promise<number> {
  try {
    return await run(args, env, io);
  } catch (err) {
    io.error(`ama mcp: ${errorMessage(err)}`);
    if (err instanceof Usage) {
      io.error("Run ama mcp --help for the usage.");
      return 2;
    }
    return 1;
  }
}

async function run(args: string[], env: Env, io: McpIo): Promise<number> {
  // What follows -- is a stdio server's command, also with its own flags.
  const dash = args.indexOf("--");
  const own = dash < 0 ? args : args.slice(0, dash);
  const command = dash < 0 ? [] : args.slice(dash + 1);
  let parsed: ReturnType<typeof parseFlags>;
  try {
    parsed = parseFlags(own);
  } catch (err) {
    throw new Usage(errorMessage(err));
  }
  const { values: flags, positionals } = parsed;
  if (flags.help) {
    io.print(MCP_USAGE);
    return 0;
  }
  const [given, ...rest] = positionals;
  const sub = SUBCOMMANDS.find((s) => s === given);
  if (!sub) throw new Usage(`give one of ${SUBCOMMANDS.join(", ")}`);
  const input = io.input[Symbol.asyncIterator]();
  let request: McpRequest;
  if (flags["stdin-json"]) {
    const others = Object.keys(flags).filter(
      (k) => !["stdin-json", "json", "bridge"].includes(k),
    );
    if (others.length || rest.length || command.length) {
      throw new Usage("with --stdin-json, the options come only from stdin");
    }
    const first = await input.next();
    if (first.done) throw new Usage("--stdin-json: stdin is empty");
    let data: unknown;
    try {
      data = JSON.parse(first.value);
    } catch (err) {
      throw new Usage(`--stdin-json: ${errorMessage(err)}`);
    }
    request = checkRequest(data);
  } else {
    if (rest.length > 1) throw new Usage(`unexpected "${rest[1]}"`);
    request = flagRequest(sub, rest[0], flags, command);
  }
  // The lines after the JSON, for a login.
  const remaining = { [Symbol.asyncIterator]: () => input };
  const environment: Env = { ...env, ...request.profileEnv };
  return await runRequest(
    sub,
    request,
    environment,
    Boolean(flags.json),
    Boolean(flags.bridge),
    {
      ...io,
      input: remaining,
    },
  );
}

function parseFlags(args: string[]) {
  return parseArgs({
    args,
    allowPositionals: true,
    options: {
      harness: { type: "string" },
      "all-harnesses": { type: "boolean" },
      scope: { type: "string" },
      cwd: { type: "string" },
      "config-dir": { type: "string" },
      sync: { type: "string" },
      json: { type: "boolean" },
      "stdin-json": { type: "boolean" },
      bridge: { type: "boolean" },
      overwrite: { type: "boolean" },
      enabled: { type: "string" },
      url: { type: "string" },
      header: { type: "string", multiple: true },
      env: { type: "string", multiple: true },
      "bearer-env": { type: "string" },
      "oauth-client-id": { type: "string" },
      "oauth-client-secret": { type: "string" },
      "oauth-callback-port": { type: "string" },
      "oauth-scopes": { type: "string" },
      description: { type: "string" },
      exposure: { type: "string" },
      from: { type: "string" },
      to: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
}

type Flags = ReturnType<typeof parseFlags>["values"];

function harnessFlag(flag: string, value: string | undefined) {
  if (value === undefined || isMcpHarness(value)) return value;
  throw new Usage(
    `${flag} is one of ${MCP_HARNESSES.join(", ")}, not "${value}"`,
  );
}

function harnessList(flag: string, value: string | undefined) {
  if (value === undefined) return undefined;
  return value
    .split(",")
    .filter(Boolean)
    .map((h) => harnessFlag(flag, h) as McpHarness);
}

/** KEY<sep>VALUE pairs, split at the first separator. */
function pairs(flag: string, values: string[] | undefined, sep: string) {
  if (!values) return undefined;
  const map: Record<string, string> = {};
  for (const value of values) {
    const at = value.indexOf(sep);
    if (at <= 0)
      throw new Usage(`${flag} takes KEY${sep}VALUE, not "${value}"`);
    // An env value keeps its spaces; a header's go, as after "Key: ".
    const rest = value.slice(at + 1);
    map[value.slice(0, at).trim()] = sep === ":" ? rest.trim() : rest;
  }
  return map;
}

function flagRequest(
  sub: Subcommand,
  name: string | undefined,
  flags: Flags,
  command: string[],
): McpRequest {
  const scope = flags.scope;
  if (scope !== undefined && !isMcpScope(scope)) {
    throw new Usage(`--scope is user, local, or project, not "${scope}"`);
  }
  let enabled: boolean | undefined;
  if (flags.enabled !== undefined) {
    if (flags.enabled !== "true" && flags.enabled !== "false") {
      throw new Usage(`--enabled is true or false, not "${flags.enabled}"`);
    }
    enabled = flags.enabled === "true";
  }
  if (flags["all-harnesses"] && flags.harness) {
    throw new Usage("give --harness or --all-harnesses");
  }
  const request: McpRequest = {
    harness: harnessFlag("--harness", flags.harness),
    cwd: flags.cwd,
    configDir: flags["config-dir"],
    name,
    scope,
    syncTo: harnessList("--sync", flags.sync),
    enabled,
    fromHarness: harnessFlag("--from", flags.from),
    targets: harnessList("--to", flags.to),
    overwrite: flags.overwrite,
  };
  if (sub !== "add") return request;
  let callbackPort: number | undefined;
  if (flags["oauth-callback-port"] !== undefined) {
    callbackPort = Number(flags["oauth-callback-port"]);
  }
  const oauth = {
    clientId: flags["oauth-client-id"],
    clientSecret: flags["oauth-client-secret"],
    callbackPort,
    scopes: flags["oauth-scopes"]?.split(/[,\s]+/).filter(Boolean),
  };
  const remote = flags.url !== undefined;
  if (remote && command.length)
    throw new Usage("give --url or a command, not both");
  if (!remote && !command.length)
    throw new Usage("give --url URL or -- COMMAND");
  const spec: McpServerSpec = remote
    ? {
        transport: "http",
        url: flags.url,
        headers: pairs("--header", flags.header, ":"),
        bearerTokenEnvVar: flags["bearer-env"],
        oauth: Object.values(oauth).some((v) => v !== undefined)
          ? oauth
          : undefined,
      }
    : {
        transport: "stdio",
        command: command[0],
        args: command.slice(1),
        env: pairs("--env", flags.env, "="),
      };
  spec.enabled = enabled;
  spec.description = flags.description;
  spec.exposure = flags.exposure as McpServerSpec["exposure"];
  // JSON leaves the undefined ones out, as a spec from stdin would.
  return {
    ...request,
    scope: scope ?? "user",
    spec: JSON.parse(JSON.stringify(spec)),
  };
}

/** The request of --stdin-json, with the types of its fields checked. */
function checkRequest(data: unknown): McpRequest {
  if (!isObject(data)) throw new Usage("--stdin-json: stdin holds no object");
  const fail = (key: string, what: string) => {
    throw new Usage(`--stdin-json: ${key} is ${what}`);
  };
  const harnesses = (key: string) => {
    const v = data[key];
    if (v !== undefined && (!Array.isArray(v) || !v.every(isMcpHarness))) {
      fail(key, `a list of ${MCP_HARNESSES.join(", ")}`);
    }
  };
  for (const key of ["harness", "fromHarness"]) {
    if (data[key] !== undefined && !isMcpHarness(data[key])) {
      fail(key, `one of ${MCP_HARNESSES.join(", ")}`);
    }
  }
  for (const key of ["cwd", "configDir", "command", "name"]) {
    if (data[key] !== undefined && typeof data[key] !== "string")
      fail(key, "text");
  }
  if (data.scope !== undefined && !isMcpScope(data.scope)) {
    fail("scope", "user, local, or project");
  }
  for (const key of ["enabled", "overwrite"]) {
    if (data[key] !== undefined && typeof data[key] !== "boolean") {
      fail(key, "true or false");
    }
  }
  harnesses("syncTo");
  harnesses("targets");
  for (const key of ["configs", "profileEnv"]) {
    const v = data[key];
    if (
      v !== undefined &&
      (!isObject(v) || !Object.values(v).every((s) => typeof s === "string"))
    ) {
      fail(key, "an object of text");
    }
  }
  if (
    isObject(data.configs) &&
    !Object.keys(data.configs).every(isMcpHarness)
  ) {
    fail("configs", "keyed by harness");
  }
  // validateServerSpec checks the spec's fields.
  if (data.spec !== undefined && !isObject(data.spec))
    fail("spec", "an object");
  return data as McpRequest;
}

async function runRequest(
  sub: Subcommand,
  request: McpRequest,
  env: Env,
  json: boolean,
  bridge: boolean,
  io: McpIo,
): Promise<number> {
  const { cwd, configDir } = request;
  if (sub === "list") {
    if (configDir && !request.harness) {
      throw new Usage(
        "--config-dir names one harness's folder: give --harness",
      );
    }
    if (request.harness) {
      const servers = listConfiguredServers({
        harness: request.harness,
        cwd,
        configDir,
        env,
      });
      io.print(json ? JSON.stringify(servers) : serverTable(servers));
      return 0;
    }
    const all: Partial<
      Record<McpHarness, { servers: McpServerInfo[]; error?: string }>
    > = {};
    for (const harness of MCP_HARNESSES) {
      try {
        all[harness] = {
          servers: listConfiguredServers({
            harness,
            cwd,
            configDir: request.configs?.[harness],
            env,
          }),
        };
      } catch (err) {
        all[harness] = { servers: [], error: errorMessage(err) };
      }
    }
    if (json) {
      io.print(JSON.stringify(all));
    } else {
      const servers = Object.values(all).flatMap((h) => h?.servers ?? []);
      io.print(serverTable(servers));
      for (const [harness, h] of Object.entries(all)) {
        if (h?.error) io.error(`${harness}: ${h.error}`);
      }
    }
    return 0;
  }
  const name = request.name;
  if (!name) throw new Usage(`${sub} needs the server's name`);
  if (sub === "sync") {
    const { fromHarness, targets } = request;
    if (!fromHarness || !targets?.length) {
      throw new Usage("sync needs --from and --to (fromHarness and targets)");
    }
    if (configDir) {
      throw new Usage(
        "sync takes the harnesses' config folders only as configs in --stdin-json",
      );
    }
    return report(
      syncConfiguredServer({
        name,
        fromHarness,
        scope: request.scope ?? "user",
        targets,
        cwd,
        env,
        configs: request.configs,
        overwrite: request.overwrite,
      }),
      json,
      io,
    );
  }
  const harness = request.harness;
  if (!harness) throw new Usage(`${sub} needs --harness`);
  const o = { harness, cwd, configDir, env, name };
  const sync = { syncTo: request.syncTo, syncConfigs: request.configs };
  switch (sub) {
    case "add": {
      if (!request.spec) throw new Usage("add needs a spec");
      const scope = request.scope ?? "user";
      return report(
        addConfiguredServer({ ...o, ...sync, scope, spec: request.spec }),
        json,
        io,
      );
    }
    case "remove":
      return report(
        removeConfiguredServer({ ...o, ...sync, scope: request.scope }),
        json,
        io,
      );
    case "toggle": {
      if (request.enabled === undefined)
        throw new Usage("toggle needs --enabled");
      const enabled = request.enabled;
      return report(
        toggleConfiguredServer({ ...o, enabled, scope: request.scope }),
        json,
        io,
      );
    }
    case "logout": {
      const result = await logoutMcpServer({
        ...o,
        scope: request.scope,
        command: request.command,
        spawn: io.spawn,
      });
      return report(result, json, io);
    }
    case "login": {
      // The login ends when stdin does, as when the dashboard drops it.
      const controller = new AbortController();
      io.onSignal?.(() => controller.abort());
      const pasted = io.input;
      const input = (async function* () {
        yield* pasted;
        controller.abort();
      })();
      const done = await runMcpLoginBridge({
        ...o,
        scope: request.scope,
        command: request.command,
        spawn: io.spawn,
        input,
        signal: controller.signal,
        onEvent: (event) => {
          if (bridge) io.print(JSON.stringify(event));
          else if (event.type === "url") {
            io.print(
              `Open this link to sign in to ${name}:\n${event.url}\nIf the browser cannot reach this machine after the sign-in, paste the address that it shows here.`,
            );
          } else if (event.ok) io.print(`Signed in to ${name}.`);
          else io.error(`The sign-in failed: ${event.error}`);
        },
      });
      return done.ok ? 0 : 1;
    }
  }
}

function report(result: McpMutationResult, json: boolean, io: McpIo): number {
  // The add or remove may have worked where a sync target failed.
  const code = result.ok && !result.syncResults?.some((r) => r.error) ? 0 : 1;
  if (json) {
    io.print(JSON.stringify(result));
    return code;
  }
  if (result.error) io.error(result.error);
  else if (result.ok) {
    io.print(
      result.applyMode === "reload"
        ? "Done. A running agent reloads its servers."
        : result.applyMode === "restart"
          ? "Done. A running agent takes the change at its next start."
          : "Done.",
    );
  }
  for (const r of result.syncResults ?? []) {
    if (r.error) io.error(`${r.harness}: ${r.error}`);
    else
      io.print(`${r.harness}: ${r.skipped ? `skipped, ${r.skipped}` : "done"}`);
  }
  return code;
}

/** The servers as lines of harness, scope, name, state, and what it runs. */
function serverTable(servers: McpServerInfo[]): string {
  if (!servers.length) return "No MCP servers.";
  return servers
    .map((s) => {
      const spec = s.spec;
      const what = !spec
        ? "(only settings)"
        : spec.transport === "stdio"
          ? [spec.command, ...(spec.args ?? [])].join(" ")
          : `${spec.transport} ${spec.url}`;
      const state = s.enabled ? "on" : "off";
      const lock = s.writable ? "" : `  (read-only: ${s.readOnlyReason})`;
      return `${s.harness}\t${s.scope}\t${s.name}\t${state}\t${what}${lock}`;
    })
    .join("\n");
}
