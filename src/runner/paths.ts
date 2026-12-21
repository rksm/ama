// Where a session's agents live on this machine: the session folder under the
// state folder, which holds the records, and the socket folder under the
// runtime folder, which holds the runners' sockets. AMA_STATE_DIR and
// AMA_RUNTIME_DIR move both, so a test never reads or writes Robert's.

import { lstatSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export type Env = Record<string, string | undefined>;

/** The folders of one session. */
export interface SessionPaths {
  /** One folder per agent, named by its ID. */
  agents: string;
  /** One file per workspace, named by its ID. */
  workspaces: string;
  /** One socket per running agent. */
  sockets: string;
  /** The marker of the boot whose resume-after-boot ran (commands.ts). */
  boots: string;
}

/** A machine's session: the one given, or $AMA_SESSION, or else "default". */
export function sessionName(given: string | undefined, env: Env): string {
  const session = given || env.AMA_SESSION || "default";
  checkName("session name", session);
  return session;
}

export function sessionPaths(session: string, env: Env): SessionPaths {
  checkName("session name", session);
  const dir = join(sessionsDir(env), session);
  return {
    agents: join(dir, "agents"),
    workspaces: join(dir, "workspaces"),
    sockets: join(runtimeDir(env), session),
    boots: join(dir, "boots"),
  };
}

export function agentDir(paths: SessionPaths, id: string): string {
  checkName("agent ID", id);
  return join(paths.agents, id);
}

/** An agent's folder under the state directory; needs no runtime folder. */
export function agentFolder(session: string, id: string, env: Env): string {
  checkName("session name", session);
  checkName("agent ID", id);
  return join(sessionsDir(env), session, "agents", id);
}

export function socketFile(paths: SessionPaths, id: string): string {
  checkName("agent ID", id);
  return join(paths.sockets, `${id}.sock`);
}

/** The latest quota snapshot that the dashboard server pushed to this machine. */
export function quotaFile(env: Env): string {
  return join(runtimeDir(env), "quota.json");
}

/** This machine's state folder: the sessions and the dashboard's saved state. */
export function stateDir(env: Env): string {
  return (
    env.AMA_STATE_DIR || join(homedir(), ".local", "state", "all-my-agents")
  );
}

/** The dashboard's saved state: --state-dir's default. */
export function dashboardStateDir(env: Env): string {
  return env.AMA_DASHBOARD_STATE_DIR ?? join(stateDir(env), "dashboard");
}

/** The folder of all sessions on this machine, one folder per session. */
export function sessionsDir(env: Env): string {
  return join(stateDir(env), "sessions");
}

/**
 * This machine's config.yaml: the dashboard's settings, which also name the
 * other machines and the profiles that the machine commands know.
 */
export function configFile(env: Env): string {
  return (
    env.AMA_CONFIG ??
    join(
      env.XDG_CONFIG_HOME || join(homedir(), ".config"),
      "all-my-agents",
      "config.yaml",
    )
  );
}

/**
 * This machine's runtime folder: the runners' sockets, and the server's eval
 * socket. On Linux it is in $XDG_RUNTIME_DIR. macOS has no such folder, and
 * a socket's path there must fit into 104 bytes, which $TMPDIR leaves too
 * little room for. So it is /tmp/ama-<uid> there, which it makes for Robert
 * only, and refuses when another user made it first. launchd gives a job no
 * XDG_RUNTIME_DIR, so macOS ignores that variable.
 */
export function runtimeDir(env: Env): string {
  if (env.AMA_RUNTIME_DIR) return env.AMA_RUNTIME_DIR;
  if (process.platform !== "darwin") {
    if (!env.XDG_RUNTIME_DIR) throw new Error("XDG_RUNTIME_DIR is not set");
    return join(env.XDG_RUNTIME_DIR, "ama");
  }
  const dir = `/tmp/ama-${process.getuid?.()}`;
  try {
    mkdirSync(dir, { mode: 0o700 });
  } catch (err) {
    if ((err as { code?: string }).code !== "EEXIST") throw err;
  }
  const folder = lstatSync(dir);
  if (
    !folder.isDirectory() ||
    folder.uid !== process.getuid?.() ||
    (folder.mode & 0o077) !== 0
  ) {
    throw new Error(`${dir} is not a folder for this user only`);
  }
  return dir;
}

// A session name and an agent ID become file names, a socket's name, and a
// systemd unit's or launchd job's name, so they keep to characters that all of these take.
// Lowercase only, since macOS's file system ignores case. The length keeps a
// socket's path below the 104 bytes that macOS allows, with the default
// runtime folder there (runtimeDir).
const NAME = /^[a-z0-9][a-z0-9-]{0,31}$/;

/** Whether the name works as a session's name or an agent's ID. */
export const isName = (name: string): boolean => NAME.test(name);

export function checkName(what: string, name: string): void {
  if (!isName(name)) {
    throw new Error(
      `bad ${what} ${JSON.stringify(name)}: use 1 to 32 lowercase letters, digits, and "-", not "-" first`,
    );
  }
}
