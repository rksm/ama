// What the pages, the server, the runner, and `ama mcp` share about the MCP
// servers of the harnesses: the shared types, the checks of a server's name
// and spec, and the rules of scopes, apply modes, and live status. BRIEF.org,
// "MCP servers", is the spec.

export const MCP_HARNESSES = ["claude", "codex", "pi", "antigravity"] as const;
export type McpHarness = (typeof MCP_HARNESSES)[number];
export type McpScope = "user" | "local" | "project";
export type McpServerScope =
  | McpScope
  | "plugin"
  | "managed"
  | "claudeai"
  | "dynamic"
  | "unknown";
export type McpTransport = "stdio" | "http" | "sse";
export type McpConnectionStatus =
  | "connected"
  | "needs-auth"
  | "failed"
  | "pending"
  | "disabled"
  | "unknown";
export type McpAuthStatus =
  | "unknown"
  | "unsupported"
  | "not-logged-in"
  | "bearer-token"
  | "oauth";
export type McpApplyMode = "reload" | "restart";

export interface McpToolInfo {
  name: string;
  description?: string;
  readOnly?: boolean;
  destructive?: boolean;
  openWorld?: boolean;
}

export interface McpOAuthConfig {
  clientId?: string;
  clientSecret?: string;
  callbackPort?: number;
  scopes?: string[];
  clientRegistration?: "auto" | "cimd" | "dcr";
}

export interface McpServerSpec {
  transport: McpTransport;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  url?: string;
  headers?: Record<string, string>;
  bearerTokenEnvVar?: string;
  oauth?: McpOAuthConfig;
  enabled?: boolean;
  description?: string;
  exposure?: "codemode" | "deferred" | "direct" | "hidden";
}

export interface McpServerInfo {
  name: string;
  harness: McpHarness;
  scope: McpServerScope;
  sourcePath?: string;
  writable: boolean;
  readOnlyReason?: string;
  enabled: boolean;
  status: McpConnectionStatus;
  authStatus?: McpAuthStatus;
  spec?: McpServerSpec;
  error?: string;
  serverInfo?: { name: string; version?: string };
  tools?: McpToolInfo[];
  canReconnect: boolean;
  canToggle: boolean;
  canAuth: boolean;
  authNote?: string;
}

export interface McpIssue {
  name: string;
  status: "needs-auth" | "failed";
  error?: string;
}

export interface LiveMcpServer {
  name: string;
  status: McpConnectionStatus;
  authStatus?: McpAuthStatus;
  scope?: McpServerScope;
  error?: string;
  serverInfo?: { name: string; version?: string };
  tools?: McpToolInfo[];
  url?: string;
}

export interface McpAgentListResponse {
  machine: string;
  agentId: string;
  harness: McpHarness;
  profile: string;
  cwd: string;
  servers: McpServerInfo[];
  applyMode: McpApplyMode;
  supportsProjectScope: boolean;
  supportsLocalScope: boolean;
  availableSyncHarnesses: McpHarness[];
  liveAvailable: boolean;
  liveError?: string;
}

export interface McpGlobalListResponse {
  machine: string;
  machines: { id: string; label: string; online: boolean }[];
  harnesses: Record<
    McpHarness,
    {
      profile: string;
      servers: McpServerInfo[];
      error?: string;
    }
  >;
}

export interface McpAddPayload {
  name: string;
  scope: McpScope;
  spec: McpServerSpec;
  syncTo?: McpHarness[];
}

export interface McpRemovePayload {
  name: string;
  scope?: McpScope;
  syncTo?: McpHarness[];
}

export interface McpTogglePayload {
  name: string;
  enabled: boolean;
  scope?: McpScope;
}

export interface McpSyncPayload {
  name: string;
  fromHarness: McpHarness;
  scope: McpScope;
  targets: McpHarness[];
  overwrite?: boolean;
}

export interface McpSyncTargetResult {
  harness: McpHarness;
  ok: boolean;
  skipped?: string;
  error?: string;
}

export interface McpMutationResult {
  ok: boolean;
  applyMode?: McpApplyMode;
  reloaded?: boolean;
  syncResults?: McpSyncTargetResult[];
  error?: string;
}

export interface McpLoginSession {
  loginId: string;
  serverName: string;
  harness: McpHarness;
  machine: string;
  state: "starting" | "awaiting-auth" | "completed" | "failed" | "cancelled";
  authUrl?: string;
  tunneled?: boolean;
  canPasteCallback: boolean;
  error?: string;
  reloaded?: boolean;
}

export const MCP_SCOPES: readonly McpScope[] = ["user", "local", "project"];

/** The scopes of each harness, the one that wins on a name first. */
const SCOPES: Record<McpHarness, readonly McpScope[]> = {
  claude: ["local", "project", "user"],
  codex: ["project", "user"],
  pi: ["project", "user"],
  antigravity: ["user"],
};

/** The harness's scopes, from the one that wins on a name to the last. */
export const scopesOf = (harness: McpHarness): readonly McpScope[] =>
  SCOPES[harness];

export const isMcpHarness = (value: unknown): value is McpHarness =>
  MCP_HARNESSES.some((h) => h === value);

export const isMcpScope = (value: unknown): value is McpScope =>
  MCP_SCOPES.some((s) => s === value);

export const supportsScope = (harness: McpHarness, scope: McpScope): boolean =>
  SCOPES[harness].includes(scope);

/**
 * The scope that a server of `scope` takes in `target`: the same, or a
 * project's for a local server where the target has no local scope, or null
 * where the target has neither.
 */
export function mapScopeForTarget(
  scope: McpScope,
  target: McpHarness,
): McpScope | null {
  if (supportsScope(target, scope)) return scope;
  if (scope === "local" && supportsScope(target, "project")) return "project";
  return null;
}

/**
 * How a running agent takes a change of its config: Codex and Pi reload
 * their servers, Claude Code and Antigravity read them only at a start.
 */
export const applyModeForHarness = (harness: McpHarness): McpApplyMode =>
  harness === "codex" || harness === "pi" ? "reload" : "restart";

/** Why a server's name is no good, or null. Pi's rule holds for all four. */
export function validateServerName(name: string): string | null {
  if (typeof name !== "string" || !name) return "the server needs a name";
  if (name.length > 64) return "a server's name has at most 64 characters";
  if (!/^[A-Za-z0-9_-]+$/.test(name)) {
    return `the server name ${JSON.stringify(name)} may hold only letters, digits, _, and -`;
  }
  // A harness's CLI would read it as a flag.
  if (name.startsWith("-")) return "a server's name cannot start with -";
  // JavaScript reads it as an object's prototype, not as a key.
  if (name === "__proto__") return "__proto__ is no server's name";
  return null;
}

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const EXPOSURES = ["codemode", "deferred", "direct", "hidden"];
const REGISTRATIONS = ["auto", "cimd", "dcr"];

/**
 * Why a server's spec is no good, for any harness or for `harness`, or
 * null. It checks the types too, since a spec can come from a request's
 * JSON. Pi's description and exposure and Pi's client registration only
 * matter to Pi, and the other harnesses leave them out.
 */
export function validateServerSpec(
  spec: McpServerSpec,
  harness?: McpHarness,
): string | null {
  if (!isRecord(spec)) return "the server needs a spec";
  const { transport } = spec;
  if (transport !== "stdio" && transport !== "http" && transport !== "sse") {
    return "the transport is stdio, http, or sse";
  }
  if (transport === "stdio") {
    if (typeof spec.command !== "string" || !spec.command.trim()) {
      return "a stdio server needs a command";
    }
    if (spec.url !== undefined) return "a stdio server has no URL";
    if (spec.headers !== undefined || spec.bearerTokenEnvVar !== undefined) {
      return "a stdio server sends no HTTP headers";
    }
    if (spec.oauth !== undefined) return "a stdio server has no OAuth";
  } else {
    if (typeof spec.url !== "string")
      return `an ${transport} server needs a URL`;
    const url = URL.parse(spec.url);
    if (url?.protocol !== "https:" && url?.protocol !== "http:") {
      return `the URL ${JSON.stringify(spec.url)} is no http or https URL`;
    }
    if (spec.command !== undefined || spec.args !== undefined) {
      return `an ${transport} server has no command`;
    }
    if (spec.env !== undefined || spec.cwd !== undefined) {
      return `an ${transport} server has no environment or working folder`;
    }
  }
  if (!isStrings(spec.args)) return "args is a list of strings";
  if (!isStringMap(spec.env)) return "env maps names to strings";
  if (spec.env && Object.keys(spec.env).some((k) => !ENV_NAME.test(k))) {
    return "each name in env is a variable's name";
  }
  if (!isStringMap(spec.headers)) return "headers maps names to strings";
  if (spec.headers && Object.keys(spec.headers).some((k) => !k.trim())) {
    return "each header has a name";
  }
  if (spec.cwd !== undefined && (typeof spec.cwd !== "string" || !spec.cwd)) {
    return "cwd is a folder";
  }
  if (
    spec.bearerTokenEnvVar !== undefined &&
    (typeof spec.bearerTokenEnvVar !== "string" ||
      !ENV_NAME.test(spec.bearerTokenEnvVar))
  ) {
    return "the bearer token's variable needs a variable's name";
  }
  if (spec.enabled !== undefined && typeof spec.enabled !== "boolean") {
    return "enabled is true or false";
  }
  if (spec.description !== undefined && typeof spec.description !== "string") {
    return "the description is text";
  }
  if (spec.exposure !== undefined && !EXPOSURES.includes(spec.exposure)) {
    return `the exposure is one of ${EXPOSURES.join(", ")}`;
  }
  const { oauth } = spec;
  if (oauth !== undefined) {
    if (!isRecord(oauth)) return "oauth is an object";
    for (const key of ["clientId", "clientSecret"] as const) {
      if (oauth[key] !== undefined && typeof oauth[key] !== "string") {
        return `oauth.${key} is text`;
      }
    }
    const port: unknown = oauth.callbackPort;
    if (
      port !== undefined &&
      (typeof port !== "number" ||
        !Number.isInteger(port) ||
        port < 1 ||
        port > 65535)
    ) {
      return "the OAuth callback port is a port number";
    }
    if (!isStrings(oauth.scopes)) return "the OAuth scopes are a list of text";
    const registration: unknown = oauth.clientRegistration;
    if (
      registration !== undefined &&
      (typeof registration !== "string" ||
        !REGISTRATIONS.includes(registration))
    ) {
      return `the client registration is one of ${REGISTRATIONS.join(", ")}`;
    }
  }
  if (!harness) return null;
  // What each harness's config cannot hold, as its CLI and docs show them
  // (claude 2.1.332, codex 0.172, pi 1.7, agy 1.5.20).
  if (transport === "sse" && harness !== "claude") {
    return `${harness} has no SSE transport: give the server's streamable HTTP URL, often /mcp instead of /sse`;
  }
  if (
    spec.cwd !== undefined &&
    (harness === "claude" || harness === "antigravity")
  ) {
    return `${harness} gives a stdio server no working folder`;
  }
  if (harness === "claude" && oauth?.clientSecret !== undefined) {
    return "Claude Code keeps an OAuth client secret in its credentials, not in its config: run claude mcp add --client-secret";
  }
  if (
    harness === "antigravity" &&
    (spec.bearerTokenEnvVar !== undefined || oauth !== undefined)
  ) {
    return "Antigravity's config has no bearer token variable and no OAuth settings";
  }
  return null;
}

/**
 * The port of an authorization URL's loopback redirect, which an SSH
 * tunnel forwards for a login on another machine, or null.
 */
export function extractCallbackPort(authUrl: string): number | null {
  const redirect = URL.parse(authUrl)?.searchParams.get("redirect_uri");
  const url = redirect ? URL.parse(redirect) : null;
  if (!url || !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) {
    return null;
  }
  return url.port ? Number(url.port) : null;
}

/** The servers that need a sign-in or failed, for an agent's badge. */
export function extractMcpIssues(
  servers: readonly {
    name: string;
    status: McpConnectionStatus;
    error?: string;
  }[],
): McpIssue[] {
  const issues: McpIssue[] = [];
  for (const { name, status, error } of servers) {
    if (status !== "needs-auth" && status !== "failed") continue;
    issues.push(
      error === undefined ? { name, status } : { name, status, error },
    );
  }
  return issues;
}

/**
 * The configured servers with what the running agent says of them, and the
 * servers that only the agent knows, such as a plugin's, claude.ai's, or a
 * managed one, which no config file of ama's holds. A name in several
 * scopes takes the live state on the scope that the agent names, or else
 * on the first one, which wins on the name (listConfiguredServers' order).
 */
export function mergeMcpServers(
  configured: McpServerInfo[],
  live: LiveMcpServer[],
  harness: McpHarness,
): McpServerInfo[] {
  // Only Claude Code and Pi reconnect a single server; Codex reloads all.
  const canReconnect = harness === "claude" || harness === "pi";
  const merged = [...configured];
  for (const state of live) {
    const { status, authStatus, error, serverInfo, tools } = state;
    const fields = { status, authStatus, error, serverInfo, tools };
    const same = (s: McpServerInfo) => s.name === state.name;
    const i = merged.findIndex((s) => same(s) && s.scope === state.scope);
    const at = i >= 0 ? i : merged.findIndex(same);
    const server = merged[at];
    if (server) {
      merged[at] = { ...server, ...fields, canReconnect };
      continue;
    }
    merged.push({
      name: state.name,
      harness,
      scope: state.scope ?? "unknown",
      writable: false,
      readOnlyReason: "no config file that ama edits holds this server",
      enabled: status !== "disabled",
      ...fields,
      canReconnect,
      // Claude Code's SDK turns any server on or off; the others only
      // through their config files.
      canToggle: harness === "claude",
      canAuth:
        harness !== "antigravity" &&
        (status === "needs-auth" ||
          authStatus === "oauth" ||
          authStatus === "not-logged-in"),
    });
  }
  return merged;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const isStrings = (v: unknown): boolean =>
  v === undefined ||
  (Array.isArray(v) && v.every((s) => typeof s === "string"));

const isStringMap = (v: unknown): boolean =>
  v === undefined ||
  (isRecord(v) && Object.values(v).every((s) => typeof s === "string"));
