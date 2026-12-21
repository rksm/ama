// What the MCP dialogs (mcp-dialog.ts) compute without the DOM: the server
// form's fields and its spec, the text of a server's endpoint, its secrets,
// an agent's MCP badge, the scope that a sync gives each harness, the words
// of a sync's results, the rows of the global matrix, and the poll of a
// sign-in. BRIEF.org, "MCP servers", is the spec.

import { harnessName } from "../conversation/marker.ts";
import {
  MCP_HARNESSES,
  type McpApplyMode,
  type McpGlobalListResponse,
  type McpHarness,
  type McpIssue,
  type McpLoginSession,
  type McpMutationResult,
  type McpScope,
  type McpServerInfo,
  type McpServerSpec,
  type McpSyncTargetResult,
  type McpTransport,
  mapScopeForTarget,
  validateServerName,
  validateServerSpec,
} from "../shared/mcp.ts";

/**
 * The pairs of a text field, one per line, as "Key: Value" for headers and
 * "KEY=VALUE" for an environment, or why a line is no pair. Empty lines
 * count for nothing. An environment's value keeps its spaces; a header's
 * loses those at its start, which HTTP ignores.
 */
export function parsePairs(
  text: string,
  separator: ":" | "=",
): Record<string, string> | string {
  const pairs: [string, string][] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    const at = line.indexOf(separator);
    const key = at > 0 ? line.slice(0, at).trim() : "";
    if (!key)
      return `"${line.trim()}" is no ${separator === ":" ? "Key: Value" : "KEY=VALUE"} line`;
    const value = line.slice(at + 1);
    pairs.push([key, separator === ":" ? value.trimStart() : value]);
  }
  // fromEntries keeps a key such as __proto__ as a key of its own.
  return Object.fromEntries(pairs);
}

/** The pairs as the text field shows them, one per line. */
export function formatPairs(
  pairs: Record<string, string> | undefined,
  separator: ":" | "=",
): string {
  const glue = separator === ":" ? ": " : "=";
  return Object.entries(pairs ?? {})
    .map(([key, value]) => `${key}${glue}${value}`)
    .join("\n");
}

/** The pairs' keys with their values hidden, as "KEY=•••", for a server's details. */
export function maskedPairs(
  pairs: Record<string, string> | undefined,
  separator: ":" | "=",
): string[] {
  const glue = separator === ":" ? ": " : "=";
  return Object.keys(pairs ?? {}).map((key) => `${key}${glue}•••`);
}

/**
 * A command's arguments: one per line when the text has several lines, or
 * else split at white space, where single and double quotes keep theirs
 * and a backslash takes the next character. Returns why the text cannot
 * split, as with a quote that does not end.
 */
export function splitArgs(text: string): string[] | string {
  if (text.includes("\n"))
    return text
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line);
  const args: string[] = [];
  let arg: string | null = null;
  let quote: string | null = null;
  for (let i = 0; i < text.length; i++) {
    const c = text.charAt(i);
    if (quote) {
      if (c === quote) quote = null;
      else if (c === "\\" && quote === '"' && i + 1 < text.length)
        arg += text.charAt(++i);
      else arg += c;
    } else if (/\s/.test(c)) {
      if (arg !== null) args.push(arg);
      arg = null;
    } else if (c === '"' || c === "'") {
      quote = c;
      arg ??= "";
    } else if (c === "\\" && i + 1 < text.length) {
      arg = (arg ?? "") + text.charAt(++i);
    } else arg = (arg ?? "") + c;
  }
  if (quote) return `the quote ${quote} does not end`;
  if (arg !== null) args.push(arg);
  return args;
}

/**
 * The arguments as the text field shows them, so that splitArgs reads them
 * back: each one that needs it in single quotes, as a shell's.
 */
export function formatArgs(args: readonly string[] | undefined): string {
  return (args ?? [])
    .map((arg) =>
      /^[\w@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", `'\\''`)}'`,
    )
    .join(" ");
}

/** A server's transport and where it runs, as "http · https://…" or "stdio · npx -y pkg". */
export function endpointOf(spec: McpServerSpec | undefined): string {
  if (!spec) return "";
  const where =
    spec.transport === "stdio"
      ? [spec.command, ...(spec.args ?? [])].join(" ")
      : (spec.url ?? "");
  return `${spec.transport} · ${where}`;
}

/** The badge of an agent's MCP issues, as "MCP: 1 needs auth", or null without one. A failure wins the color. */
export function issueBadge(
  issues: readonly McpIssue[],
): { text: string; kind: McpIssue["status"] } | null {
  if (!issues.length) return null;
  const failed = issues.filter((i) => i.status === "failed").length;
  const auth = issues.length - failed;
  const text =
    failed && auth
      ? `MCP: ${issues.length} issues`
      : failed
        ? `MCP: ${failed} failed`
        : `MCP: ${auth} needs auth`;
  return { text, kind: failed ? "failed" : "needs-auth" };
}

/** Whether a value is an MCP issue. */
const isIssue = (value: unknown): value is McpIssue => {
  const v = value as Partial<McpIssue> | null;
  return (
    typeof v?.name === "string" &&
    (v.status === "needs-auth" || v.status === "failed")
  );
};

/**
 * An agent's MCP issues, which its runner's record names: on the agent of
 * the API's JSON (`mcpIssues`), or under the record's own fields
 * (`record.runner.mcpIssues`), where the page's store keeps them.
 */
export function issuesOf(agent: unknown): McpIssue[] {
  const a = agent as {
    mcpIssues?: unknown;
    record?: { runner?: { mcpIssues?: unknown } };
  } | null;
  const list = a?.mcpIssues ?? a?.record?.runner?.mcpIssues;
  return Array.isArray(list) ? list.filter(isIssue) : [];
}

/**
 * What a copy of a server of `scope` from `from` gets in `target`: its
 * scope there, or null where it cannot go, a note for the check box, and a
 * warning where a private Claude server lands in the working tree.
 */
export function syncNote(
  from: McpHarness,
  scope: McpScope,
  target: McpHarness,
): { scope: McpScope | null; note: string; warning?: string } {
  const mapped = mapScopeForTarget(scope, target);
  if (!mapped)
    return {
      scope: null,
      note: `no ${scope === "user" ? "global" : "project"} scope`,
    };
  if (mapped === scope) return { scope: mapped, note: scopeName(mapped) };
  const file = target === "codex" ? ".codex/config.toml" : ".pi/mcp.json";
  return {
    scope: mapped,
    note: scopeName(mapped),
    warning: `${harnessName(from)} keeps a local server private, but ${harnessName(target)} keeps a project server in ${file} inside the working tree, where git sees it.`,
  };
}

/** A scope for people. */
export function scopeName(scope: McpScope): string {
  return scope === "user"
    ? "global"
    : scope === "local"
      ? "local, private"
      : "project";
}

/**
 * The words of a change and its copies, as "Added to Claude Code; synced
 * to Codex, Pi; skipped Antigravity (no project scope)".
 */
export function syncSummary(
  verb: string,
  primary: McpHarness | null,
  results: readonly McpSyncTargetResult[] = [],
  copied = "synced to",
): string {
  const names = (list: McpSyncTargetResult[]) =>
    list.map((r) => harnessName(r.harness)).join(", ");
  const synced = results.filter((r) => r.ok && !r.skipped);
  const skipped = results.filter((r) => r.skipped);
  const failed = results.filter((r) => !r.ok && !r.skipped);
  return [
    primary ? `${verb} ${harnessName(primary)}` : "",
    synced.length ? `${copied} ${names(synced)}` : "",
    ...skipped.map((r) => `skipped ${harnessName(r.harness)} (${r.skipped})`),
    ...failed.map(
      (r) => `failed ${harnessName(r.harness)} (${r.error ?? "unknown error"})`,
    ),
  ]
    .filter((part) => part)
    .join("; ");
}

/**
 * The banner after a change of the agent's config, from the one that shows
 * now (`current`): a restart while one is due or the change needs one,
 * unless the agent took it live, as Claude Code's toggle does; a reload
 * when the agent's own reload failed, and none once one worked.
 */
export function bannerFor(
  result: McpMutationResult,
  applyMode: McpApplyMode,
  current: McpApplyMode | null,
): McpApplyMode | null {
  if (!result.ok) return current;
  if (result.reloaded === true) return current === "restart" ? current : null;
  if ((result.applyMode ?? applyMode) === "restart") return "restart";
  return result.reloaded === false ? "reload" : current;
}

/** The fields of the server form, as its inputs hold them. */
export interface ServerForm {
  name: string;
  scope: McpScope;
  transport: McpTransport;
  url: string;
  headers: string;
  bearerTokenEnvVar: string;
  clientId: string;
  clientSecret: string;
  callbackPort: string;
  scopes: string;
  registration: string;
  command: string;
  args: string;
  env: string;
  cwd: string;
  exposure: string;
  description: string;
}

/** Which of the form's fields a harness's config can hold. validateServerSpec holds the rules. */
export function fieldsFor(harness: McpHarness) {
  return {
    sse: harness === "claude",
    bearer: harness !== "antigravity",
    oauth: harness !== "antigravity",
    clientSecret: harness !== "claude" && harness !== "antigravity",
    registration: harness === "pi",
    cwd: harness === "codex" || harness === "pi",
    pi: harness === "pi",
  };
}

/** The form for a new server, or for `spec`, the server's own, to edit it. */
export function formFromSpec(
  name = "",
  scope: McpScope = "user",
  spec?: McpServerSpec,
): ServerForm {
  return {
    name,
    scope,
    transport: spec?.transport ?? "http",
    url: spec?.url ?? "",
    headers: formatPairs(spec?.headers, ":"),
    bearerTokenEnvVar: spec?.bearerTokenEnvVar ?? "",
    clientId: spec?.oauth?.clientId ?? "",
    clientSecret: spec?.oauth?.clientSecret ?? "",
    callbackPort: spec?.oauth?.callbackPort?.toString() ?? "",
    scopes: spec?.oauth?.scopes?.join(" ") ?? "",
    registration: spec?.oauth?.clientRegistration ?? "",
    command: spec?.command ?? "",
    args: formatArgs(spec?.args),
    env: formatPairs(spec?.env, "="),
    cwd: spec?.cwd ?? "",
    exposure: spec?.exposure ?? "",
    description: spec?.description ?? "",
  };
}

/**
 * The spec of the form's server for `harness`, with only the fields that
 * its transport and the harness use, or why the form is no good. `enabled`
 * keeps an edited server's switch.
 */
export function specFromForm(
  form: ServerForm,
  harness: McpHarness,
  enabled?: boolean,
): { spec: McpServerSpec } | { error: string } {
  const nameError = validateServerName(form.name.trim());
  if (nameError) return { error: nameError };
  const fields = fieldsFor(harness);
  const text = (value: string) => value.trim() || undefined;
  const spec: McpServerSpec = { transport: form.transport };
  if (form.transport === "stdio") {
    spec.command = form.command.trim();
    const args = splitArgs(form.args);
    if (typeof args === "string") return { error: `Args: ${args}` };
    if (args.length) spec.args = args;
    const env = parsePairs(form.env, "=");
    if (typeof env === "string") return { error: `Env: ${env}` };
    if (Object.keys(env).length) spec.env = env;
    if (fields.cwd) spec.cwd = text(form.cwd);
  } else {
    spec.url = form.url.trim();
    const headers = parsePairs(form.headers, ":");
    if (typeof headers === "string") return { error: `Headers: ${headers}` };
    if (Object.keys(headers).length) spec.headers = headers;
    if (fields.bearer) spec.bearerTokenEnvVar = text(form.bearerTokenEnvVar);
    if (fields.oauth) {
      const port = form.callbackPort.trim();
      const scopes = form.scopes.split(/\s+/).filter((s) => s);
      const oauth = {
        clientId: text(form.clientId),
        clientSecret: fields.clientSecret ? text(form.clientSecret) : undefined,
        callbackPort: port ? Number(port) : undefined,
        scopes: scopes.length ? scopes : undefined,
        clientRegistration: fields.registration
          ? (text(form.registration) as "auto" | "cimd" | "dcr" | undefined)
          : undefined,
      };
      if (Object.values(oauth).some((v) => v !== undefined))
        spec.oauth = withoutUndefined(oauth);
    }
  }
  if (fields.pi) {
    spec.exposure = text(form.exposure) as McpServerSpec["exposure"];
    spec.description = text(form.description);
  }
  if (enabled !== undefined) spec.enabled = enabled;
  const clean = withoutUndefined(spec);
  const error = validateServerSpec(clean, harness);
  return error ? { error } : { spec: clean };
}

/** The object without its undefined fields, which a harness's config would hold as keys. */
function withoutUndefined<T extends object>(value: T): T {
  return Object.fromEntries(
    Object.entries(value).filter(([, v]) => v !== undefined),
  ) as T;
}

/** A row of the global matrix: a server's name, and each harness's server of that name. */
export interface MatrixRow {
  name: string;
  cells: Partial<Record<McpHarness, McpServerInfo>>;
}

/**
 * The global servers by name across the harnesses, in the order of their
 * names. A harness with several servers of one name shows its global one.
 */
export function matrixRows(list: McpGlobalListResponse): MatrixRow[] {
  const rows = new Map<string, MatrixRow>();
  for (const harness of MCP_HARNESSES)
    for (const server of list.harnesses[harness]?.servers ?? []) {
      const row = rows.get(server.name) ?? { name: server.name, cells: {} };
      rows.set(server.name, row);
      const held = row.cells[harness];
      if (!held || (held.scope !== "user" && server.scope === "user"))
        row.cells[harness] = server;
    }
  return [...rows.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Where a row's server can be copied from, as a global server with a spec,
 * and the harnesses that lack it and can read their config.
 */
export function missingHarnesses(
  row: MatrixRow,
  list: McpGlobalListResponse,
): { from: McpHarness; targets: McpHarness[] } | null {
  const from = MCP_HARNESSES.find(
    (h) => row.cells[h]?.scope === "user" && row.cells[h]?.spec,
  );
  if (!from) return null;
  const targets = MCP_HARNESSES.filter(
    (h) => !row.cells[h] && !list.harnesses[h]?.error,
  );
  return targets.length ? { from, targets } : null;
}

const LOGIN_ENDS = new Set<McpLoginSession["state"]>([
  "completed",
  "failed",
  "cancelled",
]);

/**
 * Asks the server (`get`) for a sign-in's state every `intervalMs` until it ends,
 * and hands each state to `onUpdate`. Returns the last state. Throws an
 * abort error once `signal` aborts, and the server's error.
 */
export async function pollLogin(
  loginId: string,
  onUpdate: (session: McpLoginSession) => void,
  signal: AbortSignal,
  get: <T>(url: string, signal: AbortSignal) => Promise<T>,
  intervalMs = 1_000,
): Promise<McpLoginSession> {
  const url = `/api/mcp/logins/${encodeURIComponent(loginId)}`;
  for (;;) {
    const session = await get<McpLoginSession>(url, signal);
    signal.throwIfAborted();
    onUpdate(session);
    if (LOGIN_ENDS.has(session.state)) return session;
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, intervalMs);
      signal.addEventListener("abort", done);
    });
    signal.throwIfAborted();
  }
}
