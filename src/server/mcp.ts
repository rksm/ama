// The MCP servers through the dashboard (BRIEF.org, "MCP servers"): an
// agent's servers, each machine's global ones, and the OAuth sign-ins.
//
// The config files stay the one source of truth on their machine: each
// read and change runs `ama mcp … --stdin-json` there (src/runner/
// mcp-cli.ts), with the options as JSON on stdin, so that no secret passes
// through a shell's quoting. What a running agent says of its servers, and
// its reconnects, toggles, reloads, and Codex's own sign-in, go through
// its runner's MCP requests (BRIEF.org, "MCP servers").
//
// A sign-in runs `ama mcp login --bridge` on the machine, or Codex's own
// login in an open Codex agent. Its authorization link sends the browser
// back to a loopback port of the agent's machine. For another machine, the
// server forwards that port from this one through SSH while the sign-in
// runs, and a bridge also takes the address that the browser could not
// reach, pasted.

import { geminiDirFlag } from "../runner/antigravity.ts";
import { lines } from "../runner/lines.ts";
import type { McpRequest } from "../runner/mcp-cli.ts";
import { ANTIGRAVITY_AUTH_NOTE, type McpChild } from "../runner/mcp-config.ts";
import { DEFAULT_PROFILES, type ProfileConfig } from "../runner/profiles.ts";
import { isObject } from "../runner/record.ts";
import { SELF } from "../runner/units.ts";
import { errorMessage } from "../shared/errors.ts";
import {
  applyModeForHarness,
  extractCallbackPort,
  isMcpHarness,
  isMcpScope,
  type LiveMcpServer,
  MCP_HARNESSES,
  type McpAgentListResponse,
  type McpGlobalListResponse,
  type McpHarness,
  type McpLoginSession,
  type McpMutationResult,
  type McpServerInfo,
  mergeMcpServers,
  supportsScope,
  validateServerName,
  validateServerSpec,
} from "../shared/mcp.ts";
import { findMachine } from "../view/view.ts";
import { findAgent } from "./actions.ts";
import { errorResponse } from "./checks.ts";
import type { LogBuffer } from "./log-buffer.ts";
import { type MachineClient, sshTarget, type Target } from "./machine.ts";
import type { RecordView } from "./records.ts";
import { currentProfile } from "./start.ts";
import type { Store } from "./state.ts";

/** The subcommands of `ama mcp` that answer with JSON. */
export type McpSub = "list" | "add" | "remove" | "toggle" | "sync" | "logout";

/**
 * What the server runs on a machine for the MCP routes. Tests pass a
 * stand-in (src/server/fixtures/mcp.ts), so that no check reads or writes
 * Robert's config files, reaches SSH, or signs in anywhere.
 */
export interface McpBackend {
  /** Runs `ama mcp SUB --stdin-json --json` with `request`, and returns its JSON. Throws with its error. */
  run(target: Target, sub: McpSub, request: McpRequest): Promise<unknown>;
  /** Starts `ama mcp login --bridge --stdin-json` with `request`: its stdout prints the bridge's JSON lines. */
  login(target: Target, request: McpRequest): McpChild;
  /**
   * Forwards the loopback port from this machine to the target's, through
   * SSH. Resolves once the port is bound, with the call that removes the
   * forward, and rejects when it cannot bind.
   */
  tunnel(target: Target, port: number): Promise<() => void>;
}

/** A change of a config file takes a moment, but SSH may first connect. */
const RUN_MS = 60_000;
/** A sign-in that takes longer fails. */
const LOGIN_MS = 5 * 60_000;
/** How long the server keeps a sign-in that ended, for the page's last look. */
const ENDED_KEEP_MS = 10 * 60_000;

/** The command line of `ama mcp ARGS` on the target: this code here, the PATH's ama there. ama mcp takes no session. */
function mcpCommandLine(target: Target, args: string[]): string[] {
  return target.ssh === null
    ? [...SELF, "mcp", ...args]
    : [...target.ssh, "ama", "mcp", ...args];
}

/**
 * Why `ama mcp` failed on the target. An ama from before `ama mcp` takes
 * the words for the server's flags, and exits with 2 without the "ama
 * mcp:" of its own errors.
 */
function commandError(target: Target, code: number, stderr: string): string {
  const said = stderr.trim();
  if (target.ssh && code === 255) {
    return `cannot reach ${target.label}: ${said || "ssh failed"}`;
  }
  if (code === 2 && !said.includes("ama mcp:")) {
    return `the machine ${target.label} needs an ama update for MCP management`;
  }
  return said || `ama mcp ended with the code ${code} on ${target.label}`;
}

export const realMcpBackend: McpBackend = {
  async run(target, sub, request) {
    const child = Bun.spawn(
      mcpCommandLine(target, [sub, "--stdin-json", "--json"]),
      {
        stdin: new TextEncoder().encode(`${JSON.stringify(request)}\n`),
        stdout: "pipe",
        stderr: "pipe",
        timeout: RUN_MS,
      },
    );
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    // A change that failed prints its result too, and exits with 1.
    try {
      return JSON.parse(stdout);
    } catch {
      throw new Error(commandError(target, code, stderr));
    }
  },
  login(target, request) {
    const child = Bun.spawn(
      mcpCommandLine(target, ["login", "--bridge", "--stdin-json"]),
      { stdin: "pipe", stdout: "pipe", stderr: "pipe" },
    );
    // stdin stays open: its end ends the login.
    child.stdin.write(`${JSON.stringify(request)}\n`);
    child.stdin.flush();
    return child;
  },
  // The forward goes into the dashboard's own SSH master, the one of the
  // machine's watch (sshPrefix), whose answer says whether the port bound.
  // A forward in Robert's own master would outlive the sign-in.
  // lessismore: -O also sends the host's LocalForward lines of the SSH
  // config, and its cancel removes them. Revisit when a machine's host has
  // one.
  async tunnel(target, port) {
    const host = sshTarget(target);
    if (!target.ssh || !host) throw new Error("this machine needs no tunnel");
    const options = target.ssh.slice(0, -1);
    const forward = ["-L", `127.0.0.1:${port}:127.0.0.1:${port}`, host];
    const control = (op: "forward" | "cancel") =>
      Bun.spawn([...options, "-O", op, ...forward], {
        stdin: "ignore",
        stdout: "ignore",
        stderr: "pipe",
        timeout: 15_000,
      });
    const child = control("forward");
    const [code, stderr] = await Promise.all([
      child.exited,
      new Response(child.stderr).text(),
    ]);
    if (code !== 0) throw new Error(stderr.trim() || "ssh -O forward failed");
    return () => void control("cancel").exited;
  },
};

/** The profile of a harness's global servers: config.yaml's profile of the harness's name, or its default. */
function globalProfile(
  harness: McpHarness,
  profiles: Record<string, ProfileConfig>,
): ProfileConfig {
  const profile = Object.hasOwn(profiles, harness)
    ? profiles[harness]
    : undefined;
  return profile?.harness === harness
    ? profile
    : (DEFAULT_PROFILES[harness] as ProfileConfig);
}

/** The variable that names each harness's config folder. */
const CONFIG_VARIABLES: Record<McpHarness, string | null> = {
  claude: "CLAUDE_CONFIG_DIR",
  codex: "CODEX_HOME",
  pi: "PI_CODING_AGENT_DIR",
  antigravity: null,
};

/**
 * The config folder that a profile gives its harness, or undefined for
 * the harness's own. Not the conversation's folder: without
 * CLAUDE_CONFIG_DIR, Claude Code reads ~/.claude.json, not
 * ~/.claude/.claude.json.
 */
function configDirOf(
  harness: McpHarness,
  profile: ProfileConfig,
): string | undefined {
  const variable = CONFIG_VARIABLES[harness];
  const dir = variable ? profile.env[variable] : geminiDirFlag(profile.args);
  return dir || undefined;
}

/** The config folder of each harness's global profile, for a list of all and a sync. */
function globalConfigs(
  profiles: Record<string, ProfileConfig>,
): Partial<Record<McpHarness, string>> {
  const configs: Partial<Record<McpHarness, string>> = {};
  for (const h of MCP_HARNESSES) {
    const dir = configDirOf(h, globalProfile(h, profiles));
    if (dir) configs[h] = dir;
  }
  return configs;
}

/** What `ama mcp` needs of a harness's profile, in `cwd`. */
function harnessRequest(
  harness: McpHarness,
  profile: ProfileConfig,
  profiles: Record<string, ProfileConfig>,
  cwd?: string,
  configDir = configDirOf(harness, profile),
): McpRequest {
  const { [harness]: _, ...others } = globalConfigs(profiles);
  return {
    harness,
    ...(cwd && { cwd }),
    ...(configDir && { configDir }),
    command: profile.command,
    profileEnv: profile.env,
    configs: { ...others, ...(configDir && { [harness]: configDir }) },
  };
}

/** An open agent, as the MCP routes reach its servers. */
interface AgentPlace extends Runner {
  profile: string;
  cwd: string;
  configDir?: string;
  profileConfigDir?: string;
  request: McpRequest;
}

/** A sign-in, and what it runs. */
interface Login {
  session: McpLoginSession;
  /** The machine the sign-in ran on, for refreshing peer agents. */
  target: Target;
  configDir?: string;
  profileConfigDir?: string;
  /** The bridge's process, which takes a pasted address. */
  child?: McpChild;
  /** The ID of Codex's own sign-in in the agent's runner. */
  native?: string;
  /** The open agent that reconnects or reloads after the sign-in. */
  agent?: Runner;
  /** Each runs once, at the end. */
  cleanups: (() => void)[];
  endedAt?: number;
  /** Whether a status request of the native sign-in runs. */
  polling?: boolean;
}

/** How many peer agents refresh in parallel after a sign-in or sign-out. */
const PEER_CONCURRENCY = 6;

const ended = (login: Login) =>
  ["completed", "failed", "cancelled"].includes(login.session.state);

type Server = { timeout(req: Request, seconds: number): void };

/** An agent's runner, as the MCP routes reach it. */
interface Runner {
  target: Target;
  agentId: string;
  harness: McpHarness;
}

/** A runner's answer, with a refusal's message as its error and its code as `code`. */
type RunnerReply = { ok: boolean; error?: string; code?: unknown } & Record<
  string,
  unknown
>;

/** The actions of an agent's MCP route. */
const AGENT_ACTIONS = [
  "add",
  "remove",
  "toggle",
  "reconnect",
  "reload",
  "sync",
  "login",
  "logout",
];
/** The actions of the global MCP route. */
const GLOBAL_ACTIONS = ["add", "remove", "toggle", "sync", "login", "logout"];

/** Runtime status of the MCP OAuth manager, for /status. */
export interface McpStatus {
  activeLogins: number;
  lastError: string | null;
  lastActivityAt: number | null;
}

/** The MCP HTTP routes (BRIEF.org, "MCP servers"), and the sign-ins that run. */
export class McpManager {
  private readonly logins = new Map<string, Login>();
  private stopped = false;
  private lastError: string | null = null;
  private lastActivityAt: number | null = null;

  constructor(
    private readonly store: Store,
    private readonly targets: Target[],
    private readonly machines: Map<string, MachineClient>,
    private readonly backend: McpBackend,
    /** How often the server asks a runner how Codex's own sign-in goes. */
    private readonly pollMs = 2_000,
    /** Optional log buffer for MCP OAuth sign-in lifecycle events. */
    private readonly log: LogBuffer | null = null,
  ) {}

  /** Current MCP OAuth sign-in status for /status. */
  status(): McpStatus {
    let activeLogins = 0;
    for (const login of this.logins.values()) {
      if (!ended(login)) activeLogins++;
    }
    return {
      activeLogins,
      lastError: this.lastError,
      lastActivityAt: this.lastActivityAt,
    };
  }

  /** GET and POST /api/agents/<machine>/<pane>/mcp[/<action>]. */
  async agentRoute(
    req: Request,
    server: Server,
    path: { machine: string; pane: string },
    action: string,
  ): Promise<Response> {
    if (action !== "list" && !AGENT_ACTIONS.includes(action)) {
      return errorResponse(404, "Not found");
    }
    const place = this.agentPlace(path);
    if (place instanceof Response) return place;
    // SSH and the runner's status of every server can take longer than Bun's 10 s.
    server.timeout(req, 0);
    if (action === "list") {
      if (req.method !== "GET") return errorResponse(405, "use GET");
      return this.listAgent(place);
    }
    const body = await req.json().catch(() => undefined);
    const payload = readPayload(action, body, place.harness);
    if (typeof payload === "string") return errorResponse(400, payload);
    try {
      switch (action) {
        case "reconnect":
          return result(
            liveResult(
              await this.runner(place, {
                type: "mcp-reconnect",
                name: payload.name,
              }),
            ),
          );
        case "reload":
          return result(
            liveResult(await this.runner(place, { type: "mcp-reload" })),
          );
        case "login":
          return await this.loginAgent(place, payload);
        case "toggle":
          return result(await this.toggleAgent(place, payload));
        case "add":
        case "remove":
        case "sync":
        case "logout": {
          const request =
            action === "sync"
              ? syncRequest(place.request, payload)
              : { ...place.request, ...payload };
          const done = await this.change(place.target, action, request);
          if (done.ok) {
            done.reloaded = await this.applyChange(place, payload, action);
            if (action === "logout" && typeof payload.name === "string") {
              void this.refreshPeers(
                {
                  target: place.target,
                  harness: place.harness,
                  configDir: place.configDir,
                  profileConfigDir: place.profileConfigDir,
                  excludeAgentId: place.agentId,
                },
                payload.name,
                "logout",
              );
            }
          }
          return result(done);
        }
      }
    } catch (err) {
      return errorResponse(502, errorMessage(err));
    }
    return errorResponse(404, "Not found");
  }

  /** GET and POST /api/mcp[/<action>]: the global servers of a machine. */
  async globalRoute(
    req: Request,
    server: Server,
    action: string,
  ): Promise<Response> {
    if (action !== "list" && !GLOBAL_ACTIONS.includes(action)) {
      return errorResponse(404, "Not found");
    }
    server.timeout(req, 0);
    const profiles = this.store.getConfig().profiles;
    if (action === "list") {
      if (req.method !== "GET") return errorResponse(405, "use GET");
      const machine = new URL(req.url).searchParams.get("machine");
      const target = findMachine(this.targets, machine ?? "local");
      if (!target) return errorResponse(404, "no such machine");
      return Response.json(await this.listGlobal(target, profiles));
    }
    const body = await req.json().catch(() => undefined);
    if (!isObject(body)) return errorResponse(400, "send a JSON object");
    const machine = body.machine ?? "local";
    const target =
      typeof machine === "string" ? findMachine(this.targets, machine) : null;
    if (!target) return errorResponse(404, "no such machine");
    const harness = body.harness;
    if (action !== "sync" && !isMcpHarness(harness)) {
      return errorResponse(
        400,
        `harness is one of ${MCP_HARNESSES.join(", ")}`,
      );
    }
    const payload = readPayload(action, body, harness as McpHarness);
    if (typeof payload === "string") return errorResponse(400, payload);
    if (action === "sync") {
      const configs = globalConfigs(profiles);
      return this.changeRoute(target, "sync", { ...payload, configs });
    }
    const own = harness as McpHarness;
    const profile = globalProfile(own, profiles);
    const configDir = configDirOf(own, profile);
    const request = {
      ...harnessRequest(own, profile, profiles, undefined, configDir),
      ...payload,
    };
    switch (action) {
      case "add":
      case "remove":
      case "toggle":
        return this.changeRoute(target, action, request);
      case "logout": {
        try {
          const done = await this.change(target, action, request);
          if (done.ok && typeof payload.name === "string") {
            void this.refreshPeers(
              {
                target,
                harness: own,
                configDir,
                profileConfigDir: configDir,
              },
              payload.name,
              "logout",
            );
          }
          return result(done);
        } catch (err) {
          return errorResponse(502, errorMessage(err));
        }
      }
      case "login":
        if (own === "antigravity")
          return errorResponse(400, ANTIGRAVITY_AUTH_NOTE);
        return Response.json(
          this.startBridge(
            this.newLogin(
              target,
              own,
              payload.name as string,
              undefined,
              configDir,
              configDir,
            ),
            target,
            request,
          ),
        );
    }
    return errorResponse(404, "Not found");
  }

  /** GET /api/mcp/logins/<id> and POST its callback and cancel. */
  async loginRoute(
    req: Request,
    id: string,
    action: "get" | "callback" | "cancel",
  ): Promise<Response> {
    const login = this.logins.get(id);
    if (!login) return errorResponse(404, "no such sign-in");
    if (action === "get") {
      if (req.method !== "GET") return errorResponse(405, "use GET");
      return Response.json(login.session);
    }
    if (action === "cancel") {
      this.finish(login, "cancelled");
      return Response.json({ ok: true });
    }
    const url = (await req.json().catch(() => undefined))?.url;
    if (
      typeof url !== "string" ||
      !/^https?:\/\/\S+$/.test(url) ||
      url.length > 8192
    ) {
      return errorResponse(
        400,
        "url is the http or https address that the browser shows",
      );
    }
    if (ended(login)) return errorResponse(409, "the sign-in has ended");
    if (!login.child) {
      return errorResponse(400, "this sign-in takes no pasted address");
    }
    try {
      login.child.stdin.write(`${url}\n`);
      // Bun holds what a pipe gets until a flush.
      login.child.stdin.flush();
    } catch (err) {
      return errorResponse(409, `the sign-in has ended: ${errorMessage(err)}`);
    }
    return Response.json({ ok: true });
  }

  /** Ends every sign-in. */
  stop(): void {
    this.stopped = true;
    for (const login of this.logins.values()) this.finish(login, "cancelled");
  }

  /** Resolves an open agent's MCP harness, profile, and config folder. */
  private agentInfo(
    record: RecordView,
    profiles: Record<string, ProfileConfig>,
  ): {
    harness: McpHarness;
    profile: ProfileConfig;
    configDir: string | undefined;
    profileConfigDir: string | undefined;
  } | null {
    // A fake agent stands in for Codex, whose runner calls the fake has all of.
    const fake = record.harness === "fake";
    const harness = fake ? "codex" : record.harness;
    if (!isMcpHarness(harness)) return null;
    // lessismore: config.yaml's profile of the agent now, as programRun
    // takes it, not the record's, whose variables stay off the pages; for
    // Claude Code and Antigravity, a folder's .envrc may also set the
    // config folder. Revisit when the runner reports its harness's config
    // folder.
    const own = fake ? undefined : currentProfile(record, profiles);
    const profile = own ?? globalProfile(harness, profiles);
    const profileConfigDir = configDirOf(harness, profile);
    // Codex's and Pi's conversation names the folder that the harness runs
    // with. Claude's names ~/.claude also without CLAUDE_CONFIG_DIR, and
    // Claude Code then reads ~/.claude.json, not ~/.claude/.claude.json.
    const recorded = (record.conversation as { configDir?: string } | undefined)
      ?.configDir;
    const configDir =
      !fake &&
      (harness === "codex" || harness === "pi") &&
      recorded?.startsWith("/")
        ? recorded
        : profileConfigDir;
    return { harness, profile, configDir, profileConfigDir };
  }

  /** The open agent of the route, or its error. */
  private agentPlace(path: {
    machine: string;
    pane: string;
  }): AgentPlace | Response {
    const found = findAgent(path, this.store, this.targets);
    if (!found) return errorResponse(404, "no such agent");
    const { target, agent } = found;
    const record = agent.record;
    const profiles = this.store.getConfig().profiles;
    const info = this.agentInfo(record, profiles);
    if (!info) {
      return errorResponse(
        400,
        `ama manages no MCP servers of ${record.harness ?? "this agent"}`,
      );
    }
    const { harness, profile, configDir, profileConfigDir } = info;
    const cwd = record.cwd ?? "";
    return {
      target,
      agentId: record.id,
      harness,
      profile: record.runner.profile,
      cwd,
      configDir,
      profileConfigDir,
      request: harnessRequest(
        harness,
        profile,
        profiles,
        cwd || undefined,
        configDir,
      ),
    };
  }

  private async listAgent(place: AgentPlace): Promise<Response> {
    const { target, harness } = place;
    const configured: Promise<McpServerInfo[] | Error> = this.backend
      .run(target, "list", place.request)
      .then(serverList)
      .catch((err: unknown) => new Error(errorMessage(err)));
    const [live, listed] = await Promise.all([
      this.liveServers(place),
      configured,
    ]);
    if (listed instanceof Error) return errorResponse(502, listed.message);
    const servers = mergeMcpServers(listed, live.servers, harness);
    const response: McpAgentListResponse = {
      machine: target.id,
      agentId: place.agentId,
      harness,
      profile: place.profile,
      cwd: place.cwd,
      servers,
      applyMode: applyModeForHarness(harness),
      supportsProjectScope: supportsScope(harness, "project"),
      supportsLocalScope: supportsScope(harness, "local"),
      availableSyncHarnesses: MCP_HARNESSES.filter((h) => h !== harness),
      liveAvailable: live.error === undefined,
      ...(live.error !== undefined && { liveError: live.error }),
    };
    return Response.json(response);
  }

  /** What the agent's runner says of its servers, or why it says nothing. */
  private async liveServers(
    place: AgentPlace,
  ): Promise<{ servers: LiveMcpServer[]; error?: string }> {
    try {
      const answer = await this.runner(place, { type: "mcp-status" });
      if (!answer.ok) return { servers: [], error: answer.error };
      if (answer.supported === false) {
        return {
          servers: [],
          error: `${place.harness} tells no MCP status through its runner`,
        };
      }
      const servers = Array.isArray(answer.servers) ? answer.servers : [];
      return {
        servers: servers.filter(isObject) as unknown as LiveMcpServer[],
      };
    } catch (err) {
      return { servers: [], error: errorMessage(err) };
    }
  }

  /** Sends the agent's runner a request, with a refusal's message as the error. */
  private async runner(
    runner: Pick<Runner, "target" | "agentId">,
    request: Record<string, unknown>,
  ): Promise<RunnerReply> {
    const machine = this.machines.get(runner.target.id);
    if (!machine) return { ok: false, error: "the machine has no client" };
    let answer: RunnerReply;
    try {
      answer = await machine.call(runner.agentId, request);
    } catch (err) {
      return { ok: false, error: errorMessage(err) };
    }
    if (answer.ok) return answer;
    const code = answer.error;
    const why =
      code === "unknown_request"
        ? "the agent's runner is too old for MCP: restart the agent"
        : code === "not_open"
          ? "the agent is not running"
          : String(answer.message ?? code ?? "the runner refused");
    return { ...answer, ok: false, error: why, code };
  }

  /** Runs a change of the config files, as its result. */
  private async change(
    target: Target,
    sub: McpSub,
    request: McpRequest,
  ): Promise<McpMutationResult> {
    const answer = await this.backend.run(target, sub, request);
    if (!isObject(answer) || typeof answer.ok !== "boolean") {
      throw new Error(`ama mcp ${sub} on ${target.label} answered no result`);
    }
    return answer as unknown as McpMutationResult;
  }

  private async changeRoute(
    target: Target,
    sub: McpSub,
    request: McpRequest,
  ): Promise<Response> {
    try {
      return result(await this.change(target, sub, request));
    } catch (err) {
      return errorResponse(502, errorMessage(err));
    }
  }

  /**
   * Has the running agent take a change of its config: Codex and Pi reload
   * their servers, and Claude Code reconnects a server that it signed out
   * of. Answers whether it did, or undefined where the agent takes the
   * change only at its next start.
   */
  private async applyChange(
    place: AgentPlace,
    payload: McpRequest,
    action: McpSub,
  ): Promise<boolean | undefined> {
    if (applyModeForHarness(place.harness) === "reload") {
      return (await this.runner(place, { type: "mcp-reload" })).ok;
    }
    if (action === "logout" && place.harness === "claude") {
      const type = "mcp-reconnect";
      return (await this.runner(place, { type, name: payload.name })).ok;
    }
    return undefined;
  }

  /**
   * Turns a server on or off in its config, and in the running agent:
   * Claude Code's SDK turns it at once, also a server that no config file
   * of ama's holds, such as a plugin's, and Codex and Pi reload.
   */
  private async toggleAgent(
    place: AgentPlace,
    payload: McpRequest,
  ): Promise<McpMutationResult> {
    const request = { ...place.request, ...payload };
    if (place.harness !== "claude") {
      const done = await this.change(place.target, "toggle", request);
      if (done.ok)
        done.reloaded = await this.applyChange(place, payload, "toggle");
      return done;
    }
    const name = payload.name as string;
    // A name that no config file can hold, such as a plugin's, turns only in the agent.
    const config: Promise<McpMutationResult> | null = validateServerName(name)
      ? null
      : this.change(place.target, "toggle", request).catch((err) => ({
          ok: false,
          error: errorMessage(err),
        }));
    const live = await this.runner(place, {
      type: "mcp-toggle",
      name,
      enabled: payload.enabled,
    });
    const saved = (await config) ?? { ok: false, error: undefined };
    return {
      ok: saved.ok || live.ok,
      applyMode: "restart",
      reloaded: live.ok,
      ...(!saved.ok && {
        error: live.ok
          ? `${saved.error ?? "no config file holds it"}, so the change holds until the agent restarts`
          : (saved.error ?? live.error),
      }),
    };
  }

  private async listGlobal(
    target: Target,
    profiles: Record<string, ProfileConfig>,
  ): Promise<McpGlobalListResponse> {
    const harnesses = {} as McpGlobalListResponse["harnesses"];
    let answer: unknown;
    let failed: string | undefined;
    try {
      const configs = globalConfigs(profiles);
      answer = await this.backend.run(target, "list", { configs });
    } catch (err) {
      failed = errorMessage(err);
    }
    for (const harness of MCP_HARNESSES) {
      const listed = isObject(answer) ? answer[harness] : undefined;
      const servers = isObject(listed) ? serverList(listed.servers) : [];
      const error =
        failed ??
        (isObject(listed) && typeof listed.error === "string"
          ? listed.error
          : undefined);
      harnesses[harness] = {
        profile: harness,
        servers,
        ...(error !== undefined && { error }),
      };
    }
    const states = this.store.state().targets;
    return {
      machine: target.id,
      machines: this.targets.map((t) => ({
        id: t.id,
        label: t.label,
        online: states.find((s) => s.id === t.id)?.status === "online",
      })),
      harnesses,
    };
  }

  /**
   * Starts a sign-in for the agent: Codex's own in an open Codex agent,
   * or else the harness's login command through the bridge.
   * lessismore: Codex's own sign-in takes no pasted address, so a browser
   * on another machine than the agent's, with no tunnel to it, cannot end
   * it; a cancel also leaves it waiting in the runner. Revisit when the
   * runner can cancel it or take the redirect.
   */
  private async loginAgent(
    place: AgentPlace,
    payload: McpRequest,
  ): Promise<Response> {
    const { target, harness } = place;
    const name = payload.name as string;
    if (harness === "antigravity") {
      return errorResponse(400, ANTIGRAVITY_AUTH_NOTE);
    }
    const agent = { target, agentId: place.agentId, harness };
    if (harness === "codex") {
      const login = this.newLogin(
        target,
        harness,
        name,
        agent,
        place.configDir,
        place.profileConfigDir,
      );
      const answer = await this.runner(place, { type: "mcp-login", name });
      const { authUrl, loginId } = answer;
      // A stop of the server meanwhile ended the sign-in.
      if (ended(login)) return Response.json(login.session);
      if (
        answer.ok &&
        typeof authUrl === "string" &&
        typeof loginId === "string"
      ) {
        login.native = loginId;
        login.session.state = "awaiting-auth";
        login.session.authUrl = authUrl;
        await this.openTunnel(login, target, authUrl);
        if (ended(login)) return Response.json(login.session);
        // Without the tunnel, the browser cannot reach Codex's port on
        // another machine, and only the bridge takes a pasted address.
        if (target.ssh === null || login.session.tunneled !== false) {
          const poll = setInterval(() => void this.poll(login), this.pollMs);
          poll.unref();
          login.cleanups.push(() => clearInterval(poll));
          return Response.json(login.session);
        }
      }
      this.finish(login, "cancelled");
      this.logins.delete(login.session.loginId);
    }
    const login = this.newLogin(
      target,
      harness,
      name,
      agent,
      place.configDir,
      place.profileConfigDir,
    );
    const request = { ...place.request, ...payload };
    return Response.json(this.startBridge(login, target, request));
  }

  /** A new sign-in, which fails after LOGIN_MS. */
  private newLogin(
    target: Target,
    harness: McpHarness,
    name: string,
    agent?: Runner,
    configDir?: string,
    profileConfigDir?: string,
  ): Login {
    const now = Date.now();
    for (const [id, old] of this.logins) {
      if (old.endedAt !== undefined && now - old.endedAt > ENDED_KEEP_MS) {
        this.logins.delete(id);
      }
    }
    const login: Login = {
      session: {
        loginId: crypto.randomUUID(),
        serverName: name,
        harness,
        machine: target.id,
        state: "starting",
        canPasteCallback: false,
      },
      target,
      ...(configDir !== undefined && { configDir }),
      ...(profileConfigDir !== undefined && { profileConfigDir }),
      cleanups: [],
      ...(agent && { agent }),
    };
    const timer = setTimeout(
      () =>
        this.finish(login, "failed", "the sign-in took longer than 5 minutes"),
      LOGIN_MS,
    );
    timer.unref();
    login.cleanups.push(() => clearTimeout(timer));
    this.logins.set(login.session.loginId, login);
    this.lastActivityAt = now;
    this.log?.info(
      "mcp",
      `Started MCP login for ${name} (${harness}) on ${target.label}`,
    );
    return login;
  }

  /** Runs the harness's login through `ama mcp login --bridge`, and answers its session at once. */
  private startBridge(
    login: Login,
    target: Target,
    request: McpRequest,
  ): McpLoginSession {
    let child: McpChild;
    try {
      child = this.backend.login(target, request);
    } catch (err) {
      this.finish(login, "failed", errorMessage(err));
      return login.session;
    }
    login.child = child;
    login.session.canPasteCallback = true;
    login.cleanups.push(() => {
      // The end of stdin ends the login; a kill ends a bridge that hangs.
      try {
        child.stdin.end();
      } catch {}
      child.kill();
    });
    const stderr = new Response(child.stderr).text();
    void (async () => {
      let done: { ok: boolean; error?: string } | null = null;
      try {
        for await (const line of lines(child.stdout)) {
          const event = parseJson(line);
          if (!isObject(event)) continue;
          if (event.type === "url" && typeof event.url === "string") {
            login.session.authUrl = event.url;
            if (login.session.state === "starting") {
              login.session.state = "awaiting-auth";
            }
            const port =
              typeof event.callbackPort === "number"
                ? event.callbackPort
                : undefined;
            void this.openTunnel(login, target, event.url, port);
          } else if (event.type === "done") {
            // The bridge ends: a later paste goes nowhere.
            login.child = undefined;
            done = {
              ok: event.ok === true,
              ...(typeof event.error === "string" && { error: event.error }),
            };
            break;
          }
        }
      } catch {}
      if (!done) {
        const code = await child.exited;
        done = { ok: false, error: commandError(target, code, await stderr) };
      }
      await this.complete(login, done.ok, done.error);
    })();
    return login.session;
  }

  /** Asks the runner how Codex's own sign-in goes, unless an ask runs. */
  private async poll(login: Login): Promise<void> {
    if (login.polling || ended(login)) return;
    login.polling = true;
    try {
      await this.askNative(login);
    } finally {
      login.polling = false;
    }
  }

  private async askNative(login: Login): Promise<void> {
    const { native: loginId, agent } = login;
    if (loginId === undefined || !agent) return;
    const type = "mcp-login-status";
    const answer = await this.runner(agent, { type, loginId });
    if (answer.ok) {
      if (answer.state === "completed") await this.complete(login, true);
      else if (answer.state === "failed") {
        const error =
          typeof answer.error === "string" ? answer.error : undefined;
        await this.complete(login, false, error);
      }
      return;
    }
    if (answer.code === "not_open") {
      return this.finish(login, "failed", answer.error);
    }
    // Any other trouble asks again at the next look.
    if (answer.code !== "not_found") return;
    // A reload of the runner's logic forgets its sign-ins; the server's
    // status then says whether this one got through.
    const status = await this.runner(agent, { type: "mcp-status" });
    const servers = Array.isArray(status.servers) ? status.servers : [];
    const server = servers.find(
      (s) => isObject(s) && s.name === login.session.serverName,
    );
    if (isObject(server) && server.status === "connected") {
      return this.complete(login, true);
    }
    this.finish(
      login,
      "failed",
      "the agent's runner restarted during the sign-in, so its end is unknown: sign in again if the server still needs it",
    );
  }

  /**
   * Forwards the sign-in's loopback port from this machine to another
   * one's, while the sign-in runs. A port that does not bind leaves the
   * pasted address as the way back, and fails nothing.
   * lessismore: it forwards 127.0.0.1, also for a redirect to [::1].
   * Revisit when a harness listens on ::1 only.
   */
  private async openTunnel(
    login: Login,
    target: Target,
    authUrl: string,
    callbackPort?: number,
  ): Promise<void> {
    const port = callbackPort ?? extractCallbackPort(authUrl);
    if (target.ssh === null || !port || port < 1 || port > 65535) return;
    if (ended(login)) return;
    try {
      const close = await this.backend.tunnel(target, port);
      if (ended(login)) return close();
      login.cleanups.push(close);
      login.session.tunneled = true;
    } catch {
      if (!ended(login)) login.session.tunneled = false;
    }
  }

  /**
   * Ends a sign-in; one that got through first reconnects or reloads the
   * agent's servers, then refreshes peer agents of the same harness and
   * config folder in the background so their badges clear without Refresh.
   */
  private async complete(
    login: Login,
    ok: boolean,
    error?: string,
  ): Promise<void> {
    if (ended(login)) return;
    const agent = login.agent;
    if (ok && agent) {
      // Codex reloads all its servers; the runner takes no name for it.
      const request =
        agent.harness === "codex"
          ? { type: "mcp-reload" }
          : { type: "mcp-reconnect", name: login.session.serverName };
      login.session.reloaded = (await this.runner(agent, request)).ok;
    }
    this.finish(
      login,
      ok ? "completed" : "failed",
      ok ? undefined : (error ?? "the sign-in failed"),
    );
    if (ok) {
      void this.refreshPeers(
        {
          target: login.target,
          harness: login.session.harness,
          configDir: login.configDir,
          profileConfigDir: login.profileConfigDir,
          excludeAgentId: agent?.agentId,
        },
        login.session.serverName,
        "login",
      );
    }
  }

  /**
   * Reconnects or reloads other open agents on the same machine, harness,
   * and config folder after OAuth credentials change, with bounded
   * concurrency so large sessions do not stampede their runners.
   */
  private async refreshPeers(
    source: {
      target: Target;
      harness: McpHarness;
      configDir?: string;
      profileConfigDir?: string;
      excludeAgentId?: string;
    },
    serverName: string,
    kind: "login" | "logout",
  ): Promise<void> {
    if (this.stopped || source.harness === "antigravity") return;
    const targetView = this.store
      .state()
      .targets.find((t) => t.id === source.target.id);
    if (!targetView) return;
    const profiles = this.store.getConfig().profiles;
    const peers: Runner[] = [];
    for (const open of targetView.agents) {
      if (open.record.id === source.excludeAgentId) continue;
      const info = this.agentInfo(open.record, profiles);
      if (!info || info.harness !== source.harness) continue;
      if (!sameConfigDir(source, info)) continue;
      const issues = open.record.runner.mcpIssues ?? [];
      if (kind === "login") {
        // Claude and Codex populate mcpIssues proactively; skip peers that do
        // not report an issue for this server. Pi only probes on demand.
        if (
          source.harness !== "pi" &&
          !issues.some((i) => i.name === serverName)
        ) {
          continue;
        }
      } else if (
        issues.some((i) => i.name === serverName && i.status === "needs-auth")
      ) {
        continue;
      }
      peers.push({
        target: source.target,
        agentId: open.record.id,
        harness: source.harness,
      });
    }
    if (peers.length === 0) return;
    const request =
      source.harness === "codex"
        ? { type: "mcp-reload" }
        : { type: "mcp-reconnect", name: serverName };
    let next = 0;
    const worker = async () => {
      while (!this.stopped && next < peers.length) {
        const peer = peers[next++];
        if (!peer) return;
        try {
          await this.runner(peer, request);
        } catch {}
      }
    };
    const count = Math.min(PEER_CONCURRENCY, peers.length);
    await Promise.all(Array.from({ length: count }, () => worker()));
  }

  private finish(
    login: Login,
    state: "completed" | "failed" | "cancelled",
    error?: string,
  ): void {
    if (ended(login)) return;
    login.session.state = state;
    if (error) login.session.error = error;
    login.endedAt = Date.now();
    this.lastActivityAt = login.endedAt;
    if (state === "failed") {
      this.lastError = error ?? "MCP login failed";
      this.log?.error(
        "mcp",
        `MCP login failed for ${login.session.serverName} (${login.session.harness}): ${this.lastError}`,
      );
    } else if (state === "completed") {
      this.lastError = null;
      this.log?.info(
        "mcp",
        `MCP login completed for ${login.session.serverName} (${login.session.harness})`,
      );
    } else {
      this.log?.info(
        "mcp",
        `MCP login cancelled for ${login.session.serverName} (${login.session.harness})`,
      );
    }
    for (const cleanup of login.cleanups.splice(0)) cleanup();
  }
}

/** Whether two agents (or a global login and an agent) share one harness config folder. */
function sameConfigDir(
  a: { configDir?: string; profileConfigDir?: string },
  b: { configDir?: string; profileConfigDir?: string },
): boolean {
  if (a.configDir !== undefined && b.configDir !== undefined) {
    return a.configDir === b.configDir;
  }
  return a.profileConfigDir === b.profileConfigDir;
}

/** A change's result: 200 when it went through, else 400 with its error. */
const result = (done: McpMutationResult) =>
  Response.json(done, { status: done.ok ? 200 : 400 });

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** A runner's answer to a reconnect or reload, as a change's result. */
const liveResult = ({ ok, error }: RunnerReply): McpMutationResult =>
  ok ? { ok, reloaded: true } : { ok, error: error ?? "the runner refused" };

/** The servers of `ama mcp list --json`, the objects among them. */
function serverList(value: unknown): McpServerInfo[] {
  if (!Array.isArray(value)) throw new Error("ama mcp list answered no list");
  return value.filter(isObject) as unknown as McpServerInfo[];
}

/** A sync takes its harnesses' folders only as `configs`. */
function syncRequest(base: McpRequest, payload: McpRequest): McpRequest {
  const { harness: _, configDir: __, ...rest } = base;
  return { ...rest, ...payload };
}

/**
 * The fields of an action's JSON body that `ama mcp` takes, checked, or
 * what is wrong with them. Only these go on: a page names no command and
 * no variables of the harness.
 */
function readPayload(
  action: string,
  body: unknown,
  harness: McpHarness,
): McpRequest | string {
  if (action === "reload") return {};
  if (!isObject(body)) return "send a JSON object";
  const payload: McpRequest = {};
  // A live server's name in Claude Code, such as a plugin's, may hold more
  // than a config file's or a command line's may. Pi types its reconnect
  // as a command, so its names keep the strict check.
  const live =
    harness === "claude" && (action === "reconnect" || action === "toggle");
  const name = body.name;
  if (live) {
    if (typeof name !== "string" || !name.trim() || name.length > 256) {
      return "the server needs a name";
    }
  } else {
    const nameProblem = validateServerName(name as string);
    if (nameProblem) return nameProblem;
  }
  payload.name = name as string;
  const scopeNeeded = action === "add" || action === "sync";
  if (body.scope !== undefined || scopeNeeded) {
    if (!isMcpScope(body.scope)) return "scope is user, local, or project";
    payload.scope = body.scope;
  }
  const harnesses = (key: "syncTo" | "targets", needed: boolean) => {
    const value = body[key];
    if (value === undefined && !needed) return null;
    if (
      !Array.isArray(value) ||
      !value.every(isMcpHarness) ||
      (needed && !value.length)
    ) {
      return `${key} is a list of ${MCP_HARNESSES.join(", ")}`;
    }
    payload[key] = value;
    return null;
  };
  switch (action) {
    case "add": {
      const problem = validateServerSpec(body.spec as never, harness);
      if (problem) return problem;
      payload.spec = body.spec as McpRequest["spec"];
      return harnesses("syncTo", false) ?? payload;
    }
    case "remove":
      return harnesses("syncTo", false) ?? payload;
    case "toggle":
      if (typeof body.enabled !== "boolean") return "enabled is true or false";
      payload.enabled = body.enabled;
      return payload;
    case "sync":
      if (!isMcpHarness(body.fromHarness)) {
        return `fromHarness is one of ${MCP_HARNESSES.join(", ")}`;
      }
      payload.fromHarness = body.fromHarness;
      if (body.overwrite !== undefined) {
        if (typeof body.overwrite !== "boolean")
          return "overwrite is true or false";
        payload.overwrite = body.overwrite;
      }
      return harnesses("targets", true) ?? payload;
    case "login":
    case "logout":
    case "reconnect":
      return payload;
  }
  return `no MCP action ${JSON.stringify(action)}`;
}
