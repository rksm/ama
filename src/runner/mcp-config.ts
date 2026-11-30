// The MCP servers in the harnesses' own config files, which stay the one
// source of truth (BRIEF.org, "MCP servers"), and the harnesses' own login and
// logout commands. `ama mcp` runs these on an agent's machine.
//
// Where each harness keeps its servers, as its CLI writes them (claude
// 2.1.332, codex 0.172, pi 1.7, agy 1.5.20):
// - Claude Code: user servers in .claude.json under $CLAUDE_CONFIG_DIR, or
//   in ~/.claude.json without it, under mcpServers; local ones in the same
//   file under projects[<main checkout's root, or cwd>].mcpServers; project
//   ones in <cwd>/.mcp.json. It turns a server off per project folder, in
//   that project's disabledMcpServers in .claude.json.
// - Codex: [mcp_servers.<name>] in $CODEX_HOME/config.toml, or in
//   <cwd>/.codex/config.toml, with enabled = false for one that is off.
// - Pi: mcpServers in $PI_CODING_AGENT_DIR/mcp.json or <cwd>/.pi/mcp.json,
//   with "enabled": false. A bearer token is an Authorization header.
// - Antigravity: mcpServers in <gemini dir>/config/mcp_config.json, with
//   "disabled": true. It reads url, and serverUrl, which `agy mcp add`
//   writes, as a legacy key.
//
// A write goes through symlinks: Home Manager links ~/.codex/config.toml
// through the Nix store to a file in Robert's configs, so a write resolves
// the whole chain and replaces the file at its end, never the link.

import {
  accessSync,
  closeSync,
  constants,
  existsSync,
  fchmodSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { errorMessage } from "../shared/errors.ts";
import {
  applyModeForHarness,
  extractCallbackPort,
  type McpHarness,
  type McpMutationResult,
  type McpScope,
  type McpServerInfo,
  type McpServerSpec,
  type McpSyncTargetResult,
  type McpTransport,
  mapScopeForTarget,
  scopesOf,
  supportsScope,
  validateServerName,
  validateServerSpec,
} from "../shared/mcp.ts";
import { lines } from "./lines.ts";
import type { Env } from "./paths.ts";
import { isObject } from "./record.ts";

export const ANTIGRAVITY_AUTH_NOTE =
  "Antigravity OAuth sign-in is only available in interactive terminal agy (/mcp).";

/** Where a harness's config lives, for every operation here. */
export interface McpConfigOptions {
  harness: McpHarness;
  /** The agent's folder, for the project and local scopes. */
  cwd?: string;
  /**
   * The harness's config folder, which replaces its variable in `env`:
   * CLAUDE_CONFIG_DIR, CODEX_HOME, PI_CODING_AGENT_DIR, or agy's
   * --gemini-dir.
   */
  configDir?: string;
  /** The environment of the harness, as its profile has it. */
  env: Env;
}

/** The config folder of each harness that a sync writes to. */
export type McpConfigDirs = Partial<Record<McpHarness, string>>;

/** A file that holds a harness's servers, at the path of their object. */
interface Place {
  scope: McpScope;
  file: string;
  at: string[];
}

/** The place of a scope's servers, or an error for a scope that cannot be. */
function placeOf(o: McpConfigOptions, scope: McpScope): Place {
  if (!supportsScope(o.harness, scope)) {
    throw new Error(`${o.harness} has no ${scope} scope`);
  }
  const home = o.env.HOME || homedir();
  if (scope === "user") {
    switch (o.harness) {
      case "claude":
        return { scope, file: claudeFile(o), at: ["mcpServers"] };
      case "codex": {
        const dir = o.configDir || o.env.CODEX_HOME || join(home, ".codex");
        return { scope, file: join(dir, "config.toml"), at: ["mcp_servers"] };
      }
      case "pi": {
        const dir =
          o.configDir ||
          o.env.PI_CODING_AGENT_DIR ||
          join(home, ".pi", "agent");
        return { scope, file: join(dir, "mcp.json"), at: ["mcpServers"] };
      }
      case "antigravity": {
        const dir = o.configDir || join(home, ".gemini");
        const file = join(dir, "config", "mcp_config.json");
        return { scope, file, at: ["mcpServers"] };
      }
    }
  }
  if (!o.cwd) throw new Error(`the ${scope} scope needs a folder (cwd)`);
  const cwd = resolve(o.cwd);
  if (scope === "local") {
    const at = ["projects", claudeProjectKey(cwd), "mcpServers"];
    return { scope, file: claudeFile(o), at };
  }
  switch (o.harness) {
    case "claude":
      return { scope, file: join(cwd, ".mcp.json"), at: ["mcpServers"] };
    case "codex":
      return {
        scope,
        file: join(cwd, ".codex", "config.toml"),
        at: ["mcp_servers"],
      };
    default:
      return { scope, file: join(cwd, ".pi", "mcp.json"), at: ["mcpServers"] };
  }
}

/**
 * Claude Code's .claude.json: under CLAUDE_CONFIG_DIR when it is set, also
 * when it names ~/.claude, or else in the home folder.
 * lessismore: it leaves out Claude's legacy .config.json in its config
 * folder. Revisit when a machine still has one.
 */
function claudeFile(o: McpConfigOptions): string {
  const dir = o.configDir || o.env.CLAUDE_CONFIG_DIR || o.env.HOME || homedir();
  return join(dir, ".claude.json");
}

/**
 * The key of a folder's project in .claude.json: the root of the main
 * checkout of the git repo that holds the folder, also from a worktree, or
 * else the folder. Claude Code looks for a .git as a file or a folder, and
 * runs no git.
 */
export function claudeProjectKey(cwd: string): string {
  for (let dir = cwd; ; dir = dirname(dir)) {
    const git = join(dir, ".git");
    if (existsSync(git)) return mainCheckout(dir, git);
    if (dirname(dir) === dir) return cwd;
  }
}

function mainCheckout(dir: string, git: string): string {
  if (statSync(git).isDirectory()) return dir;
  // A worktree's .git names its folder in the main repo's .git, whose
  // commondir names that .git.
  const gitdir = /^gitdir: (.+)$/m.exec(readFileSync(git, "utf8"))?.[1];
  if (!gitdir) return dir;
  const own = resolve(dir, gitdir.trim());
  let common: string;
  try {
    common = resolve(own, readFileSync(join(own, "commondir"), "utf8").trim());
  } catch {
    return dir;
  }
  return basename(common) === ".git" ? dirname(common) : dir;
}

/** The variable that names each harness's config folder to its commands. */
const CONFIG_VARIABLES: Partial<Record<McpHarness, string>> = {
  claude: "CLAUDE_CONFIG_DIR",
  codex: "CODEX_HOME",
  pi: "PI_CODING_AGENT_DIR",
};

// Reading and writing the files.

/** A file's object, or an empty one for a file that is missing or empty. */
function readDoc(file: string): Record<string, unknown> {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw err;
  }
  if (!text.trim()) return {};
  let doc: unknown;
  try {
    doc = file.endsWith(".toml") ? Bun.TOML.parse(text) : JSON.parse(text);
  } catch (err) {
    throw new Error(`${file} does not parse: ${errorMessage(err)}`);
  }
  if (!isObject(doc)) throw new Error(`${file} holds no object`);
  return doc;
}

/** The object at `at` in `doc`, made on the way when `create`. */
function objectAt(
  doc: Record<string, unknown>,
  at: string[],
  create: boolean,
): Record<string, unknown> {
  let here = doc;
  for (const key of at) {
    const next = here[key];
    if (isObject(next)) {
      here = next;
    } else if (next === undefined && create) {
      here[key] = here = {};
    } else if (next === undefined) {
      return {};
    } else {
      throw new Error(`${at.join(".")} is no object`);
    }
  }
  return here;
}

function serversIn(place: Place): Record<string, unknown> {
  return objectAt(readDoc(place.file), place.at, false);
}

/**
 * Why ama cannot write the file, or null: the file at the end of its
 * symlinks, or the folder that it would go into, is in the Nix store or
 * not writable.
 */
export function readOnlyReason(file: string): string | null {
  let target: string;
  try {
    target = realpathSync(file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      return `${file} cannot be read: ${errorMessage(err)}`;
    }
    if (isLink(file)) return `${file} links to a file that does not exist`;
    let dir = dirname(file);
    while (!existsSync(dir) && dirname(dir) !== dir) dir = dirname(dir);
    target = realpathSync(dir);
  }
  if (target.startsWith("/nix/store/")) {
    return `${file} is in the Nix store (${target}): change it where Nix builds it`;
  }
  // The write renames a new file into the folder.
  for (const path of existsSync(target) && !statSync(target).isDirectory()
    ? [target, dirname(target)]
    : [target]) {
    try {
      accessSync(path, constants.W_OK);
    } catch {
      return `${path === file ? file : `${file} (${path})`} is not writable`;
    }
  }
  return null;
}

function isLink(file: string): boolean {
  try {
    return lstatSync(file).isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * Replaces the file's text at once: through a new file next to the file at
 * the end of its symlinks, with its mode, renamed onto it. The links stay.
 */
function writeText(file: string, text: string): void {
  let target: string;
  // A new file may hold secrets, such as a server's env and headers.
  let mode = 0o600;
  try {
    target = realpathSync(file);
    mode = statSync(target).mode & 0o7777;
  } catch {
    mkdirSync(dirname(file), { recursive: true });
    target = join(realpathSync(dirname(file)), basename(file));
  }
  const temporary = join(
    dirname(target),
    `.${basename(target)}.ama-${crypto.randomUUID()}.tmp`,
  );
  try {
    const fd = openSync(temporary, "wx", mode);
    try {
      writeSync(fd, text);
      // The mode without the umask.
      fchmodSync(fd, mode);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temporary, target);
  } catch (err) {
    rmSync(temporary, { force: true });
    throw err;
  }
}

/** Sets or, with no entry, removes a server in its place's file. */
function writeServer(
  place: Place,
  name: string,
  entry: Record<string, unknown> | undefined,
): void {
  if (place.file.endsWith(".toml")) {
    editToml(place.file, name, entry, (lines) =>
      replaceTables(lines, name, entry),
    );
    return;
  }
  editJson(place.file, (doc) => {
    const servers = objectAt(doc, place.at, entry !== undefined);
    if (entry) servers[name] = entry;
    else delete servers[name];
  });
}

/** Changes a JSON file's object, and refuses a read-only file unread. */
function editJson(
  file: string,
  change: (doc: Record<string, unknown>) => void,
): void {
  locked(file, () => {
    checkWritable(file);
    const doc = readDoc(file);
    change(doc);
    writeText(file, `${JSON.stringify(doc, null, 2)}\n`);
  });
}

function checkWritable(file: string): void {
  const reason = readOnlyReason(file);
  if (reason) throw new Error(reason);
}

/**
 * Runs `change` under the file's lock: the folder <file>.lock, as
 * proper-lockfile makes it, which Claude Code 2.1.332 holds while it reads
 * and writes .claude.json. proper-lockfile renews its lock's time every 5
 * s, so a lock 10 s old is stale. Without a folder to lock in, nobody else
 * writes the file, and the change runs unlocked.
 * lessismore: two writers that find one stale lock can both take it, as
 * with proper-lockfile itself, and ama does not renew its lock. Revisit
 * when an edit can take longer than 10 s or a holder crashes often.
 */
function locked(file: string, change: () => void): void {
  const lock = `${file}.lock`;
  for (let tries = 0; ; tries++) {
    try {
      mkdirSync(lock);
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") {
        change();
        return;
      }
    }
    let age = 0;
    try {
      age = Date.now() - statSync(lock).mtimeMs;
    } catch {}
    if (age > 10_000) rmSync(lock, { recursive: true, force: true });
    else if (tries >= 100) throw new Error(`${file} stays locked (${lock})`);
    else Bun.sleepSync(50);
  }
  try {
    change();
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}

/**
 * Edits the lines of a TOML file for mcp_servers.<name>, and keeps every
 * other line, comments too. It checks that the new file parses to the old
 * one with only that server set to `entry`, so a server that the file
 * defines in another form, such as an inline table, fails instead of
 * breaking the file.
 */
function editToml(
  file: string,
  name: string,
  entry: Record<string, unknown> | undefined,
  edit: (lines: string[]) => string[],
): void {
  locked(file, () => {
    checkWritable(file);
    const before = readDoc(file);
    let text = "";
    try {
      text = readFileSync(file, "utf8");
    } catch {}
    const updated = `${edit(text ? text.split("\n") : [])
      .join("\n")
      .trimEnd()}\n`;
    const expected = structuredClone(before);
    const servers = objectAt(expected, ["mcp_servers"], true);
    if (entry) servers[name] = entry;
    else delete servers[name];
    let after: unknown;
    try {
      after = Bun.TOML.parse(updated);
    } catch {}
    if (
      !isObject(after) ||
      !Bun.deepEquals(emptyServersOut(after), emptyServersOut(expected))
    ) {
      throw new Error(
        `${file} defines mcp_servers.${name} in a form that ama does not edit: change it by hand`,
      );
    }
    writeText(file, updated);
  });
}

const BLANK_OR_COMMENT = /^\s*(#[^\n]*)?$/;

const isServerHeader = (path: string[] | null, name: string) =>
  path?.[0] === "mcp_servers" && path[1] === name;

/**
 * The lines without the server's table and subtables, with its new tables
 * in their place, or else at the end. The comments and blank lines at the
 * end of the server's lines lead the next table, and stay.
 */
function replaceTables(
  lines: string[],
  name: string,
  entry: Record<string, unknown> | undefined,
): string[] {
  const kept: string[] = [];
  let at = -1;
  let dropped: string[] | null = null;
  const keepTail = () => {
    let i = dropped?.length ?? 0;
    while (i > 0 && BLANK_OR_COMMENT.test(dropped?.[i - 1] ?? "")) i--;
    kept.push(...(dropped?.slice(i) ?? []));
  };
  for (const line of lines) {
    const path = tableHeader(line);
    if (path) {
      const ours = isServerHeader(path, name);
      if (ours && !dropped) {
        dropped = [];
        if (at < 0) at = kept.length;
      } else if (!ours && dropped) {
        keepTail();
        dropped = null;
      }
    }
    if (dropped) dropped.push(line);
    else kept.push(line);
  }
  if (dropped) keepTail();
  const blank = (i: number) => kept[i]?.trim() === "";
  if (!entry) {
    // One blank line where the tables were, not two.
    while (at >= 0 && (at === 0 || blank(at - 1)) && blank(at)) {
      kept.splice(at, 1);
    }
    return kept;
  }
  const block = tomlTable(["mcp_servers", name], entry);
  if (at >= 0) {
    kept.splice(at, 0, ...block, ...(blank(at) ? [] : [""]));
    return kept;
  }
  while (kept.length && blank(kept.length - 1)) kept.pop();
  return [...kept, ...(kept.length ? [""] : []), ...block];
}

/**
 * The lines with the server's own table turned on, without its enabled
 * line, or off, with enabled = false after its header, and every other
 * line as it was.
 */
function setEnabledLine(
  lines: string[],
  name: string,
  enabled: boolean,
): string[] {
  const start = lines.findIndex((line) => {
    const path = tableHeader(line);
    return path?.length === 2 && isServerHeader(path, name);
  });
  if (start < 0) return lines;
  let end = start + 1;
  while (end < lines.length && !tableHeader(lines[end] ?? "")) end++;
  const body = lines
    .slice(start + 1, end)
    .filter((line) => !/^\s*enabled\s*=/.test(line));
  return [
    ...lines.slice(0, start + 1),
    ...(enabled ? [] : ["enabled = false"]),
    ...body,
    ...lines.slice(end),
  ];
}

/** A parsed config without an empty mcp_servers, for a comparison. */
function emptyServersOut(doc: Record<string, unknown>) {
  const { mcp_servers, ...rest } = doc;
  return isObject(mcp_servers) && !Object.keys(mcp_servers).length ? rest : doc;
}

/**
 * The keys of a TOML table's header line, such as [a."b c"] or [[a.b]], or
 * null for any other line.
 */
export function tableHeader(line: string): string[] | null {
  const m = /^\s*\[\[?/.exec(line);
  if (!m) return null;
  const keys: string[] = [];
  let i = m[0].length;
  for (;;) {
    while (line[i] === " " || line[i] === "\t") i++;
    const rest = line.slice(i);
    const key =
      /^"((?:[^"\\]|\\.)*)"/.exec(rest) ??
      /^'([^']*)'/.exec(rest) ??
      /^([A-Za-z0-9_-]+)/.exec(rest);
    if (!key) return null;
    let value = key[1] ?? "";
    if (key[0].startsWith('"')) {
      try {
        value = JSON.parse(key[0]);
      } catch {}
    }
    keys.push(value);
    i += key[0].length;
    while (line[i] === " " || line[i] === "\t") i++;
    if (line[i] === ".") {
      i++;
      continue;
    }
    const end = /^\]\]?\s*(#[^\n]*)?$/.exec(line.slice(i));
    return end ? keys : null;
  }
}

/** A table, with its subtables after it, as TOML lines. */
function tomlTable(path: string[], table: Record<string, unknown>): string[] {
  const out = [`[${path.map(tomlKey).join(".")}]`];
  const subtables: string[] = [];
  for (const [key, value] of Object.entries(table)) {
    if (value === undefined) continue;
    if (isObject(value)) {
      subtables.push("", ...tomlTable([...path, key], value));
    } else {
      out.push(`${tomlKey(key)} = ${tomlValue(value)}`);
    }
  }
  return [...out, ...subtables];
}

const tomlKey = (key: string): string =>
  /^[A-Za-z0-9_-]+$/.test(key) ? key : tomlString(key);

// JSON's escapes are TOML's, but TOML also escapes DEL.
const tomlString = (text: string): string =>
  JSON.stringify(text).replaceAll("\x7f", "\\u007f");

function tomlValue(value: unknown): string {
  if (typeof value === "string") return tomlString(value);
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return `[${value.map(tomlValue).join(", ")}]`;
  if (isObject(value)) {
    const pairs = Object.entries(value)
      .filter(([, v]) => v !== undefined)
      .map(([k, v]) => `${tomlKey(k)} = ${tomlValue(v)}`);
    return `{ ${pairs.join(", ")} }`;
  }
  throw new Error(`TOML has no value for ${String(value)}`);
}

// A server's entry in each harness's format, and back.

const BEARER = /^Bearer \$\{([A-Za-z_][A-Za-z0-9_]*)\}$/;

/** The entry without its undefined, empty-object, and empty-list values. */
function compact(entry: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(entry).filter(
      ([, v]) =>
        v !== undefined &&
        !(isObject(v) && !Object.keys(v).length) &&
        !(Array.isArray(v) && !v.length),
    ),
  );
}

/** A spec in the harness's format; validateServerSpec passed it. */
export function toNative(
  harness: McpHarness,
  spec: McpServerSpec,
): Record<string, unknown> {
  const { command, args, env, cwd, url, oauth, description, exposure } = spec;
  const off = spec.enabled === false ? false : undefined;
  const stdio = spec.transport === "stdio";
  // Claude Code and Pi read ${NAME} in a header from the environment.
  const headers = { ...spec.headers };
  if (spec.bearerTokenEnvVar && harness !== "codex") {
    headers.Authorization = `Bearer \${${spec.bearerTokenEnvVar}}`;
  }
  const scopes = oauth?.scopes?.length ? oauth.scopes : undefined;
  switch (harness) {
    case "claude":
      // As `claude mcp add` writes it. It keeps a disabled server in
      // .claude.json's projects, so `enabled` has no place here.
      return stdio
        ? { type: "stdio", command, args: args ?? [], env: env ?? {} }
        : compact({
            type: spec.transport,
            url,
            headers,
            oauth: compact({
              clientId: oauth?.clientId,
              callbackPort: oauth?.callbackPort,
              scopes: scopes?.join(" "),
            }),
          });
    case "codex":
      return stdio
        ? compact({ command, args, env, cwd, enabled: off })
        : compact({
            url,
            bearer_token_env_var: spec.bearerTokenEnvVar,
            http_headers: headers,
            scopes,
            oauth: compact({
              client_id: oauth?.clientId,
              client_secret: oauth?.clientSecret,
              callback_port: oauth?.callbackPort,
            }),
            enabled: off,
          });
    case "pi":
      return compact({
        ...(stdio ? { command, args, env, cwd } : { url, headers }),
        oauth: compact({
          clientId: oauth?.clientId,
          clientSecret: oauth?.clientSecret,
          callbackPort: oauth?.callbackPort,
          scope: scopes?.join(" "),
          clientRegistration: oauth?.clientRegistration,
        }),
        enabled: off,
        exposure,
        description,
      });
    case "antigravity":
      return compact({
        ...(stdio ? { command, args, env } : { url, headers }),
        disabled: off === false ? true : undefined,
      });
  }
}

/** Whether the entry is on, by its own keys; Claude's live elsewhere. */
function entryEnabled(harness: McpHarness, entry: Record<string, unknown>) {
  return harness === "antigravity"
    ? entry.disabled !== true
    : entry.enabled !== false;
}

/**
 * The spec of an entry in the harness's format, or undefined for one that
 * names no server of a known transport, such as Pi's project entry that
 * only turns a user server off.
 */
export function fromNative(
  harness: McpHarness,
  entry: Record<string, unknown>,
): McpServerSpec | undefined {
  const url =
    text(entry.url) ??
    (harness === "antigravity" ? text(entry.serverUrl) : undefined);
  const command = text(entry.command);
  let transport: McpTransport;
  if (harness === "claude" && entry.type !== undefined) {
    if (
      entry.type !== "stdio" &&
      entry.type !== "http" &&
      entry.type !== "sse"
    ) {
      return undefined;
    }
    transport = entry.type;
  } else if (url !== undefined) {
    transport = "http";
  } else if (command !== undefined) {
    transport = "stdio";
  } else {
    return undefined;
  }
  const headers = textMap(
    harness === "codex" ? entry.http_headers : entry.headers,
  );
  let bearer =
    harness === "codex" ? text(entry.bearer_token_env_var) : undefined;
  const authorization = headers?.Authorization;
  const match =
    harness !== "codex" && authorization ? BEARER.exec(authorization) : null;
  if (headers && match) {
    bearer = match[1];
    delete headers.Authorization;
  }
  const o = isObject(entry.oauth) ? entry.oauth : {};
  const spaced = (v: unknown) => text(v)?.split(/\s+/).filter(Boolean);
  const oauth =
    harness === "codex"
      ? {
          clientId: text(o.client_id),
          clientSecret: text(o.client_secret),
          callbackPort: port(o.callback_port),
          scopes: texts(entry.scopes),
        }
      : {
          clientId: text(o.clientId),
          clientSecret: text(o.clientSecret),
          callbackPort: port(o.callbackPort),
          scopes: spaced(harness === "pi" ? o.scope : o.scopes),
          clientRegistration:
            harness === "pi" &&
            (o.clientRegistration === "auto" ||
              o.clientRegistration === "cimd" ||
              o.clientRegistration === "dcr")
              ? o.clientRegistration
              : undefined,
        };
  const exposure = harness === "pi" ? text(entry.exposure) : undefined;
  return compact({
    transport,
    ...(transport === "stdio"
      ? {
          command,
          args: texts(entry.args),
          env: textMap(entry.env),
          cwd: text(entry.cwd),
        }
      : { url, headers, bearerTokenEnvVar: bearer, oauth: compact(oauth) }),
    enabled: entryEnabled(harness, entry),
    description: harness === "pi" ? text(entry.description) : undefined,
    exposure:
      exposure &&
      ["codemode", "deferred", "direct", "hidden"].includes(exposure)
        ? exposure
        : undefined,
  }) as unknown as McpServerSpec;
}

const text = (v: unknown) => (typeof v === "string" ? v : undefined);
const port = (v: unknown) => (Number.isInteger(v) ? (v as number) : undefined);
const texts = (v: unknown) =>
  Array.isArray(v) ? v.filter((s) => typeof s === "string") : undefined;
function textMap(v: unknown): Record<string, string> | undefined {
  if (!isObject(v)) return undefined;
  return Object.fromEntries(
    Object.entries(v).filter(([, s]) => typeof s === "string"),
  ) as Record<string, string>;
}

// Claude Code's servers that are off, per project.

function claudeDisabledAt(cwd: string): string[] {
  return ["projects", claudeProjectKey(resolve(cwd))];
}

const CLAUDE_PER_PROJECT =
  "Claude Code turns a server off per project folder: give its cwd";

function claudeDisabled(o: McpConfigOptions): Set<string> {
  if (!o.cwd) return new Set();
  const project = objectAt(
    readDoc(claudeFile(o)),
    claudeDisabledAt(o.cwd),
    false,
  );
  return new Set(texts(project.disabledMcpServers));
}

/** Turns a Claude Code server off or on in the folder's project. */
function setClaudeOff(o: McpConfigOptions, name: string, off: boolean): void {
  if (!o.cwd) throw new Error(CLAUDE_PER_PROJECT);
  if (claudeDisabled(o).has(name) === off) return;
  const at = claudeDisabledAt(o.cwd);
  editJson(claudeFile(o), (doc) => {
    const project = objectAt(doc, at, true);
    const names = new Set(texts(project.disabledMcpServers));
    if (off) names.add(name);
    else names.delete(name);
    project.disabledMcpServers = [...names];
  });
}

/**
 * Writes a server's spec into its place, and for Claude Code its off state
 * into the folder's project, where it keeps it.
 */
function writeSpec(
  o: McpConfigOptions,
  place: Place,
  name: string,
  spec: McpServerSpec,
): void {
  const off = spec.enabled === false;
  if (o.harness !== "claude" || (!o.cwd && !off)) {
    writeServer(place, name, toNative(o.harness, spec));
    return;
  }
  // Turned off before it is written, and on after it, so that a failed
  // second write never leaves a server on that was to be off.
  if (off) setClaudeOff(o, name, true);
  writeServer(place, name, toNative(o.harness, spec));
  if (!off) setClaudeOff(o, name, false);
}

// The operations.

/**
 * The servers in the harness's config files, from the scope that wins on a
 * name to the last; without a cwd only the user scope's.
 */
export function listConfiguredServers(o: McpConfigOptions): McpServerInfo[] {
  const servers: McpServerInfo[] = [];
  const claude = o.harness === "claude";
  const off = claude ? claudeDisabled(o) : new Set<string>();
  // Claude Code's switch is in .claude.json, and only for a project.
  const toggleReason = claude
    ? o.cwd
      ? readOnlyReason(claudeFile(o))
      : CLAUDE_PER_PROJECT
    : null;
  for (const scope of scopesOf(o.harness)) {
    if (scope !== "user" && !o.cwd) continue;
    const place = placeOf(o, scope);
    const reason = readOnlyReason(place.file);
    for (const [name, entry] of Object.entries(serversIn(place))) {
      if (!isObject(entry)) continue;
      const spec = fromNative(o.harness, entry);
      const enabled = claude ? !off.has(name) : entryEnabled(o.harness, entry);
      if (spec) spec.enabled = enabled;
      const remote = spec !== undefined && spec.transport !== "stdio";
      servers.push({
        name,
        harness: o.harness,
        scope,
        sourcePath: place.file,
        writable: !reason,
        ...(reason ? { readOnlyReason: reason } : {}),
        enabled,
        status: enabled ? "unknown" : "disabled",
        ...(spec?.transport === "stdio"
          ? { authStatus: "unsupported" as const }
          : spec?.bearerTokenEnvVar
            ? { authStatus: "bearer-token" as const }
            : {}),
        ...(spec ? { spec } : {}),
        canReconnect: false,
        canToggle: claude ? !toggleReason : !reason,
        canAuth: remote && o.harness !== "antigravity",
        ...(o.harness === "antigravity" && remote
          ? { authNote: ANTIGRAVITY_AUTH_NOTE }
          : {}),
      });
    }
  }
  return servers;
}

/** Whether the place's file holds the server. */
const holds = (place: Place, name: string) =>
  Object.hasOwn(serversIn(place), name);

/** The scopes whose files hold the server; without a cwd, only the user's. */
function scopesHolding(o: McpConfigOptions, name: string): McpScope[] {
  return scopesOf(o.harness).filter(
    (s) => (s === "user" || o.cwd) && holds(placeOf(o, s), name),
  );
}

/** The scope that holds the server: the one named, or its only one. */
function scopeOf(
  o: McpConfigOptions,
  name: string,
  scope?: McpScope,
): McpScope {
  if (scope) {
    if (!holds(placeOf(o, scope), name)) {
      throw new Error(`${o.harness} has no ${scope} server ${name}`);
    }
    return scope;
  }
  const found = scopesHolding(o, name);
  if (found.length > 1) {
    throw new Error(
      `${o.harness} has ${name} in the scopes ${found.join(" and ")}: name one`,
    );
  }
  const [only] = found;
  if (!only) throw new Error(`${o.harness} has no server ${name}`);
  return only;
}

/** The result of a change of the harness's config, or its error. */
function mutation(
  harness: McpHarness,
  change: () => Pick<McpMutationResult, "syncResults"> | undefined,
): McpMutationResult {
  try {
    return { ok: true, applyMode: applyModeForHarness(harness), ...change() };
  } catch (err) {
    return { ok: false, error: errorMessage(err) };
  }
}

/**
 * Applies `change` to each target harness, in the scope that maps to
 * `scope` there.
 */
function eachTarget(
  from: McpHarness,
  targets: readonly McpHarness[],
  scope: McpScope,
  o: Omit<McpConfigOptions, "harness" | "configDir">,
  configs: McpConfigDirs | undefined,
  change: (place: Place, target: McpConfigOptions) => string | undefined,
): McpSyncTargetResult[] {
  return [...new Set(targets)].map((harness) => {
    if (harness === from)
      return { harness, ok: true, skipped: "it is the source" };
    const mapped = mapScopeForTarget(scope, harness);
    if (!mapped) {
      return { harness, ok: true, skipped: `${harness} has no ${scope} scope` };
    }
    try {
      const options = { ...o, harness, configDir: configs?.[harness] };
      const skipped = change(placeOf(options, mapped), options);
      return skipped ? { harness, ok: true, skipped } : { harness, ok: true };
    } catch (err) {
      return { harness, ok: false, error: errorMessage(err) };
    }
  });
}

/** Writes a server's spec into each target harness's config. */
function copyServer(
  from: McpHarness,
  name: string,
  scope: McpScope,
  spec: McpServerSpec,
  targets: readonly McpHarness[],
  o: Omit<McpConfigOptions, "harness" | "configDir">,
  configs: McpConfigDirs | undefined,
  overwrite: boolean,
): McpSyncTargetResult[] {
  return eachTarget(from, targets, scope, o, configs, (place, target) => {
    const problem = validateServerSpec(spec, target.harness);
    if (problem) throw new Error(problem);
    if (!overwrite && holds(place, name)) {
      return `${target.harness} has a ${place.scope} server ${name} already`;
    }
    // A limit of Claude's, as a missing scope is, and no failure.
    if (target.harness === "claude" && spec.enabled === false && !target.cwd) {
      return CLAUDE_PER_PROJECT;
    }
    writeSpec(target, place, name, spec);
  });
}

/**
 * Adds a server, or replaces the one of that name in that scope, and with
 * `syncTo` writes it into these harnesses too, where they have no server
 * of that name.
 */
export function addConfiguredServer(
  o: McpConfigOptions & {
    name: string;
    scope: McpScope;
    spec: McpServerSpec;
    syncTo?: McpHarness[];
    syncConfigs?: McpConfigDirs;
  },
): McpMutationResult {
  return mutation(o.harness, () => {
    const problem =
      validateServerName(o.name) ?? validateServerSpec(o.spec, o.harness);
    if (problem) throw new Error(problem);
    writeSpec(o, placeOf(o, o.scope), o.name, o.spec);
    if (!o.syncTo?.length) return undefined;
    const syncResults = copyServer(
      o.harness,
      o.name,
      o.scope,
      o.spec,
      o.syncTo,
      o,
      o.syncConfigs,
      false,
    );
    return { syncResults };
  });
}

/** Removes a server, and with `syncTo` the one of its name there too. */
export function removeConfiguredServer(
  o: McpConfigOptions & {
    name: string;
    scope?: McpScope;
    syncTo?: McpHarness[];
    syncConfigs?: McpConfigDirs;
  },
): McpMutationResult {
  return mutation(o.harness, () => {
    const scope = scopeOf(o, o.name, o.scope);
    writeServer(placeOf(o, scope), o.name, undefined);
    // A later server of the name starts on. A file that does not parse
    // may still hold the name, and keeps it off.
    const claude = (target: McpConfigOptions) => {
      if (target.harness !== "claude" || !target.cwd) return false;
      try {
        return !scopesHolding(target, o.name).length;
      } catch {
        return false;
      }
    };
    if (claude(o)) setClaudeOff(o, o.name, false);
    if (!o.syncTo?.length) return undefined;
    const syncResults = eachTarget(
      o.harness,
      o.syncTo,
      scope,
      o,
      o.syncConfigs,
      (place, target) => {
        if (!holds(place, o.name)) {
          return `${target.harness} has no ${place.scope} server ${o.name}`;
        }
        writeServer(place, o.name, undefined);
        if (claude(target)) setClaudeOff(target, o.name, false);
      },
    );
    return { syncResults };
  });
}

/** Turns a server on or off in its config. */
export function toggleConfiguredServer(
  o: McpConfigOptions & { name: string; enabled: boolean; scope?: McpScope },
): McpMutationResult {
  return mutation(o.harness, () => {
    if (o.harness === "claude") {
      // Claude Code's switch goes by the name alone, in any scope.
      if (!o.cwd) throw new Error(CLAUDE_PER_PROJECT);
      if (o.scope) scopeOf(o, o.name, o.scope);
      else if (!scopesHolding(o, o.name).length) {
        throw new Error(`claude has no server ${o.name}`);
      }
      setClaudeOff(o, o.name, !o.enabled);
      return undefined;
    }
    const place = placeOf(o, scopeOf(o, o.name, o.scope));
    const entry = serversIn(place)[o.name];
    if (!isObject(entry)) {
      throw new Error(`${place.file}: ${o.name} is no object`);
    }
    const key = o.harness === "antigravity" ? "disabled" : "enabled";
    const { [key]: _, ...rest } = entry;
    // As the harnesses write it: the key only for a server that is off.
    const updated = o.enabled ? rest : { ...rest, [key]: key === "disabled" };
    if (place.file.endsWith(".toml")) {
      editToml(place.file, o.name, updated, (lines) =>
        setEnabledLine(lines, o.name, o.enabled),
      );
    } else {
      writeServer(place, o.name, updated);
    }
    return undefined;
  });
}

/**
 * Copies a server from one harness into the others, each in the scope that
 * maps to its own. A target that has the server already keeps it unless
 * `overwrite`.
 */
export function syncConfiguredServer(o: {
  name: string;
  fromHarness: McpHarness;
  scope: McpScope;
  targets: McpHarness[];
  cwd?: string;
  env: Env;
  configs?: McpConfigDirs;
  overwrite?: boolean;
}): McpMutationResult {
  try {
    const source: McpConfigOptions = {
      harness: o.fromHarness,
      cwd: o.cwd,
      configDir: o.configs?.[o.fromHarness],
      env: o.env,
    };
    const servers = serversIn(placeOf(source, o.scope));
    const entry = Object.hasOwn(servers, o.name) ? servers[o.name] : undefined;
    const spec = isObject(entry) ? fromNative(o.fromHarness, entry) : undefined;
    if (spec && o.fromHarness === "claude") {
      spec.enabled = !claudeDisabled(source).has(o.name);
    }
    if (!spec) {
      throw new Error(
        `${o.fromHarness} has no ${o.scope} server ${o.name} to copy`,
      );
    }
    const syncResults = copyServer(
      o.fromHarness,
      o.name,
      o.scope,
      spec,
      o.targets,
      source,
      o.configs,
      o.overwrite ?? false,
    );
    return { ok: syncResults.every((r) => r.ok), syncResults };
  } catch (err) {
    return { ok: false, error: errorMessage(err) };
  }
}

// The harnesses' login and logout commands.

/** A child process, as Bun.spawn makes it with pipes; tests pass their own. */
export interface McpChild {
  stdin: { write(text: string): unknown; flush(): unknown; end(): unknown };
  stdout: ReadableStream<Uint8Array>;
  stderr: ReadableStream<Uint8Array>;
  exited: Promise<number>;
  kill(signal?: "SIGTERM" | "SIGKILL"): void;
}

export type McpSpawn = (
  argv: string[],
  options: { cwd?: string; env: Record<string, string> },
) => McpChild;

const spawnChild: McpSpawn = (argv, { cwd, env }) =>
  Bun.spawn(argv, { cwd, env, stdin: "pipe", stdout: "pipe", stderr: "pipe" });

/**
 * Spawns a login command in a wide PTY. `claude mcp login --no-browser`
 * refuses to run without an interactive terminal, and 4096 columns keeps
 * long OAuth URLs on one line without soft-wrapping.
 */
const spawnLoginChild: McpSpawn = (argv, { cwd, env }) => {
  let outCtrl: ReadableStreamDefaultController<Uint8Array> | null = null;
  let closed = false;
  const closeOut = () => {
    if (closed) return;
    closed = true;
    try {
      outCtrl?.close();
    } catch {}
  };
  const stdout = new ReadableStream<Uint8Array>({
    start(controller) {
      outCtrl = controller;
    },
  });
  const proc = Bun.spawn(argv, {
    cwd,
    env,
    terminal: {
      cols: 4096,
      rows: 24,
      data(_term, chunk) {
        if (closed) return;
        try {
          outCtrl?.enqueue(new Uint8Array(chunk));
        } catch {}
      },
      exit() {
        closeOut();
      },
    },
  });
  const term = proc.terminal;
  let safetyTimer: Timer | null = null;
  const closeTerm = () => {
    if (safetyTimer) {
      clearTimeout(safetyTimer);
      safetyTimer = null;
    }
    closeOut();
    try {
      term?.close();
    } catch {}
  };
  const exited = proc.exited.then((code) => {
    // Safety net if a grandchild holds the PTY slave open past exit.
    if (!closed) {
      safetyTimer = setTimeout(closeTerm, 2500);
      safetyTimer.unref();
    }
    return code;
  });
  return {
    stdin: {
      // In a PTY, Enter is CR (\r) in both raw and canonical modes.
      write(text: string) {
        try {
          term?.write(text.replace(/\n/g, "\r"));
        } catch {}
      },
      flush() {},
      end() {
        closeTerm();
      },
    },
    stdout,
    stderr: new ReadableStream<Uint8Array>({
      start(controller) {
        controller.close();
      },
    }),
    exited,
    kill(signal?: "SIGTERM" | "SIGKILL") {
      try {
        proc.kill(signal);
      } catch {}
      if (signal === "SIGKILL") closeTerm();
    },
  };
};

export interface McpAuthOptions extends McpConfigOptions {
  name: string;
  scope?: McpScope;
  /** The harness's program, as its profile names it. */
  command?: string;
  spawn?: McpSpawn;
}

/** The command line of the harness's login or logout. */
function authArgv(o: McpAuthOptions, action: "login" | "logout"): string[] {
  // A name in the harness's argv must not read as a flag.
  if (!o.name || o.name.startsWith("-")) {
    throw new Error(
      `no server's name starts with -: ${JSON.stringify(o.name)}`,
    );
  }
  const command = o.command || o.harness;
  if (o.harness === "pi") {
    // -l: the server of the project's .pi/mcp.json.
    let scope = o.scope;
    if (!scope && o.cwd && holds(placeOf(o, "project"), o.name)) {
      scope = "project";
    }
    return [
      command,
      "mcp",
      action,
      o.name,
      ...(scope === "project" ? ["-l"] : []),
    ];
  }
  const claudeSettings =
    o.harness === "claude" &&
    (o.scope === "project" ||
      (!o.scope && Boolean(o.cwd) && holds(placeOf(o, "project"), o.name)))
      ? // Project .mcp.json servers otherwise fail CLI login/logout as
        // "awaiting approval" when the folder was never opened in terminal claude.
        ["--settings", JSON.stringify({ enabledMcpjsonServers: [o.name] })]
      : [];
  const noBrowser = action === "login" ? ["--no-browser"] : [];
  return [command, ...claudeSettings, "mcp", action, ...noBrowser, o.name];
}

/** The harness's environment, with its config folder, for its commands. */
function authEnv(o: McpAuthOptions): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(o.env)) {
    if (value !== undefined) env[key] = value;
  }
  const variable = CONFIG_VARIABLES[o.harness];
  if (variable && o.configDir) env[variable] = o.configDir;
  // A login prints its link instead of opening a browser here.
  env.BROWSER = "true";
  return env;
}

/** Signs the harness out of a server, with its own logout command. */
export async function logoutMcpServer(
  o: McpAuthOptions,
): Promise<McpMutationResult> {
  if (o.harness === "antigravity")
    return { ok: false, error: ANTIGRAVITY_AUTH_NOTE };
  try {
    const child = (o.spawn ?? spawnChild)(authArgv(o, "logout"), {
      cwd: o.cwd,
      env: authEnv(o),
    });
    child.stdin.end();
    const [code, out, err] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    if (code === 0)
      return { ok: true, applyMode: applyModeForHarness(o.harness) };
    const said = stripVTControlCharacters(`${err}\n${out}`).trim();
    return { ok: false, error: said || `the logout exited with ${code}` };
  } catch (err) {
    return { ok: false, error: errorMessage(err) };
  }
}

export type McpLoginEvent =
  | { type: "url"; url: string; callbackPort?: number }
  | { type: "done"; ok: boolean; error?: string };

/** Strips OSC-8 hyperlinks and VT escape codes from one line of PTY output. */
function cleanTerminalLine(raw: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: OSC-8 hyperlink escape sequence
  const noOsc8 = raw.replace(/\x1b\]8;;[^\x07\x1b]*(?:\x07|\x1b\\)/g, "");
  return stripVTControlCharacters(noOsc8).trim();
}

/** Strips interactive paste prompts that sit on the same line as an error. */
function cleanPostUrlLine(line: string): string {
  return line
    .replace(
      /^(?:Or paste the redirect URL here:|Callback URL(?: \([^)]*\))?:)\s*/i,
      "",
    )
    .trim();
}

/** The first authorization link in a line of a login's output. */
export function authUrlIn(line: string): string | null {
  for (const [found] of line.matchAll(
    /https:\/\/[A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=%]+/g,
  )) {
    const url = found.replace(/[.,;:)\]']+$/, "");
    // An OAuth authorization request always names its redirect.
    if (URL.parse(url)?.searchParams.has("redirect_uri")) return url;
  }
  return null;
}

/**
 * Runs the harness's login without a browser: reports its authorization
 * link as soon as the harness prints it, with the port of its loopback
 * redirect, passes each line of `input`, a pasted redirect URL, on to the
 * harness, and reports the end. An abort of `signal` kills the login.
 */
export async function runMcpLoginBridge(
  o: McpAuthOptions & {
    onEvent: (event: McpLoginEvent) => void;
    input: AsyncIterable<string>;
    signal?: AbortSignal;
  },
): Promise<McpLoginEvent & { type: "done" }> {
  const finish = (ok: boolean, error?: string) => {
    const done = { type: "done" as const, ok, ...(error ? { error } : {}) };
    o.onEvent(done);
    return done;
  };
  if (o.harness === "antigravity") return finish(false, ANTIGRAVITY_AUTH_NOTE);
  let child: McpChild;
  try {
    child = (o.spawn ?? spawnLoginChild)(authArgv(o, "login"), {
      cwd: o.cwd,
      env: authEnv(o),
    });
  } catch (err) {
    return finish(false, errorMessage(err));
  }
  // A kill before the exit cancels, also when the child then exits 0.
  let exited = false;
  let cancelled = false;
  void child.exited.then(() => {
    exited = true;
  });
  const kill = () => {
    if (!exited) cancelled = true;
    child.kill();
    // A child that ignores SIGTERM gets SIGKILL.
    setTimeout(() => child.kill("SIGKILL"), 3000).unref();
  };
  if (o.signal?.aborted) kill();
  else o.signal?.addEventListener("abort", kill, { once: true });
  // After the end, a late line of a grandchild reports nothing.
  let ended = false;
  let sent = false;
  const said: string[] = [];
  const afterUrl: string[] = [];
  const read = async (stream: ReadableStream<Uint8Array>) => {
    for await (const raw of lines(stream)) {
      if (ended) return;
      const line = cleanTerminalLine(raw);
      if (!line) continue;
      said.push(line);
      if (said.length > 20) said.shift();
      if (sent) {
        const cleaned = cleanPostUrlLine(line);
        if (cleaned && !/^Waiting for authorization/i.test(cleaned)) {
          afterUrl.push(cleaned);
          if (afterUrl.length > 10) afterUrl.shift();
        }
        continue;
      }
      const url = authUrlIn(line);
      if (!url) continue;
      sent = true;
      const port = extractCallbackPort(url);
      o.onEvent({ type: "url", url, ...(port ? { callbackPort: port } : {}) });
    }
  };
  // Not awaited: the input may outlast the login.
  void (async () => {
    try {
      for await (const line of o.input) {
        if (ended) return;
        child.stdin.write(`${line.trim()}\n`);
        // Bun holds what a pipe gets until a flush.
        child.stdin.flush();
      }
    } catch {}
  })();
  let code: number;
  try {
    const readers = Promise.all([read(child.stdout), read(child.stderr)]);
    // A failed reader, such as a throw of onEvent, ends the login too.
    code = await Promise.race([child.exited, readers.then(() => child.exited)]);
    // A grandchild may hold the output open after the login ended.
    await Promise.race([readers, Bun.sleep(2000)]);
  } catch (err) {
    kill();
    await child.exited;
    return finish(false, errorMessage(err));
  } finally {
    ended = true;
    o.signal?.removeEventListener("abort", kill);
    try {
      child.stdin.end();
    } catch {}
  }
  if (cancelled) return finish(false, "the login was cancelled");
  if (code === 0) return finish(true);
  const errorLines = afterUrl.length > 0 ? afterUrl : said;
  return finish(
    false,
    errorLines.slice(-5).join("\n") || `the login exited with ${code}`,
  );
}
