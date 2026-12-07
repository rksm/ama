// A session of fake agents as real units (src/runner/units.ts), for the checks that
// run a dashboard against agents: test/smoke.ts and the key checks,
// test/keys*.ts.
//
// The session is ama-test-<pid>-<n>, and its state and runtime folders sit
// in the session's temp dir, so a check never sees Robert's agents. The
// dashboard's machine client runs ama with the server's environment, so
// start() points AMA_STATE_DIR and AMA_RUNTIME_DIR of this process there,
// and sets AMA_WATCH_MS.
// stop() kills the unit of each agent in the session's folder by its name:
// the agents that the check started, and those that its dashboard started.

import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FAKE_HARNESS } from "../src/runner/fake.ts";
import { agentDir, sessionPaths } from "../src/runner/paths.ts";
import { type AgentRecord, writeRecord } from "../src/runner/record.ts";
import { LOG } from "../src/runner/runner.ts";
import { killUnit, SELF } from "../src/runner/units.ts";
import type { Target } from "../src/server/machine.ts";

/**
 * How long a browser check may take, unless it says otherwise. Checks that
 * run side by side load storm, so a check gets room, which a passing run
 * does not wait for.
 */
export const CHECK_MS = 30_000;

/** Waits until `check` holds, for less than CHECK_MS, so that a wait that runs out names what it waited for. */
export async function waitFor(
  check: () => boolean | Promise<boolean>,
  what: string,
  ms = 25_000,
) {
  for (const deadline = Date.now() + ms; Date.now() < deadline; ) {
    try {
      if (await check()) return;
    } catch {
      // Not ready yet.
    }
    await Bun.sleep(100);
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** How often the watch of a check's session looks at its folder (src/runner/watch.ts), instead of every 500 ms. */
export const WATCH_MS = "100";

/** Counts the sessions of this process, so each one has its own name. */
let sessions = 0;

/**
 * The profile of a fake agent. With `transcript`, its conversation names
 * that harness and config folder, where a check writes its transcript.
 */
export function fakeProfile(transcript?: { agent: string; configDir: string }) {
  const args = [FAKE_HARNESS];
  if (transcript) {
    args.push(
      "--agent",
      transcript.agent,
      "--config-dir",
      transcript.configDir,
    );
  }
  return {
    harness: "fake",
    name: "fake",
    command: process.execPath,
    args,
    env: {},
  };
}

/** A profile of config.yaml that runs the fake harness, in YAML's flow style. */
export function fakeConfigProfile(transcript?: {
  agent: string;
  configDir: string;
}): string {
  const { harness, command, args } = fakeProfile(transcript);
  return JSON.stringify({ harness, command, args });
}

/** A fake session, and a temp dir for the check's files. */
export function fakeSession(recipe: string) {
  const name = `ama-test-${process.pid}-${++sessions}`;
  const dir = realpathSync(mkdtempSync(join(tmpdir(), `ama-${recipe}-`)));
  const target: Target = {
    id: "local",
    label: "local",
    session: name,
    ssh: null,
  };
  const env = {
    AMA_STATE_DIR: join(dir, "ama-state"),
    AMA_RUNTIME_DIR: join(dir, "ama-run"),
    AMA_WATCH_MS: WATCH_MS,
    // A wait's settle: no check waits for a background task's turn.
    AMA_SETTLE_MS: "200",
    // A routines' tick that does not exist, so that no check reads Robert's
    // timer or its journal (tickStatus in src/runner/units.ts).
    AMA_TICK_UNIT: `${name}-tick.service`,
  };
  const paths = sessionPaths(name, env);

  /** Runs ama in the session, with stdin, and returns its output. */
  async function ama(args: string[], stdin = ""): Promise<string> {
    // The caller's own agent variables would make a parent or pick a session.
    const own = Object.entries(process.env).filter(
      ([key]) => !/^(AMA_|HERDR_)/.test(key),
    );
    const child = Bun.spawn([...SELF, ...args, "--session", name], {
      env: { ...Object.fromEntries(own), ...env },
      stdin: new TextEncoder().encode(stdin),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    if (code !== 0) throw new Error(`ama ${args.join(" ")}: ${err.trim()}`);
    return out;
  }

  return {
    name,
    target,
    dir,
    ama,

    start() {
      Object.assign(process.env, env);
    },

    /** Creates a workspace in `folder` and returns its ID. */
    async workspace(id: string, label: string, folder = dir) {
      await ama([
        "workspace",
        "create",
        "--id",
        id,
        "--name",
        label,
        "--folder",
        folder,
      ]);
      return id;
    },

    /** Starts a fake agent in a workspace, named `name`, and returns its ID. */
    async agent(
      id: string,
      workspace: string,
      options: {
        name?: string;
        folder?: string;
        continue?: string;
        transcript?: { agent: string; configDir: string };
        /** The agent that started it, which makes it a sub-agent. */
        parent?: string;
      } = {},
    ) {
      const more = [
        ...(options.continue ? ["--continue", options.continue] : []),
        ...(options.parent ? ["--parent", options.parent] : []),
      ];
      await ama(
        [
          "agent",
          "start",
          "--id",
          id,
          "--name",
          options.name ?? id,
          "--profile",
          "-",
          "--folder",
          options.folder ?? dir,
          "--workspace",
          workspace,
          ...more,
        ],
        JSON.stringify(fakeProfile(options.transcript)),
      );
      return id;
    },

    /** Writes the record of an agent that closed, as its runner leaves it. */
    async closedRecord(record: AgentRecord) {
      const folder = agentDir(paths, record.id);
      mkdirSync(folder, { recursive: true, mode: 0o700 });
      await writeRecord(folder, record);
    },

    /** Sends a fake agent a prompt, which the fake takes as its script. */
    prompt(id: string, text: string) {
      return ama(["agent", "prompt", id, text]);
    },

    /** The runner's log, which holds a "got: <text>" line for each prompt. */
    log(id: string) {
      return readFile(join(agentDir(paths, id), LOG), "utf8");
    },

    /**
     * Sets a fake agent's status, as `herdr pane report-agent` set a
     * stand-in's: working runs a long turn, blocked asks a choice, and idle
     * stops the turn and marks it read. The agent's kind is the stand-in's.
     */
    async reportAgent(
      id: string,
      _agent: string,
      state: "idle" | "working" | "blocked",
    ) {
      if (state === "working")
        return ama(["agent", "prompt", id, "work 600000"]);
      if (state === "blocked")
        return ama(["agent", "prompt", id, "ask choice"]);
      await ama(["agent", "stop", id]);
      const { turns } = JSON.parse(await ama(["agent", "wait", id]));
      const read = {
        type: "read",
        turns,
        id: crypto.randomUUID(),
        at: Date.now(),
      };
      return ama(["agent", "call", id], JSON.stringify(read));
    },

    async stop() {
      let agents: string[] = [];
      try {
        agents = readdirSync(paths.agents);
      } catch {
        // No agent started.
      }
      for (const id of agents) {
        await killUnit(name, id, process.env).catch(() => {});
      }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

export type FakeSession = ReturnType<typeof fakeSession>;
