// A session of fake agents as real systemd user units, for the checks that
// run a dashboard against agents: test/smoke.ts and the key checks,
// test/keys*.ts. It takes the place of the throwaway Herdr session of
// test/session.ts.
//
// The session is ama-test-<pid>-<n>, and its state and runtime folders sit
// in the session's temp dir, so a check never sees Robert's agents. The
// dashboard's machine client runs ama with the server's environment, so
// start() points AMA_STATE_DIR and AMA_RUNTIME_DIR of this process there.
// stop() kills the unit of each agent in the session's folder by its name:
// the agents that the check started, and those that its dashboard started.
//
// The checks of what a runner agent does not have, and of what a later step
// brings, stay in their files and skip by test/skipped.ts.

import { mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Target } from "../src/herdr/client.ts";
import { FAKE_HARNESS } from "../src/runner/fake.ts";
import { agentDir, sessionPaths } from "../src/runner/paths.ts";
import { LOG } from "../src/runner/runner.ts";
import { SELF, unitName } from "../src/runner/units.ts";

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
      } = {},
    ) {
      const more = options.continue ? ["--continue", options.continue] : [];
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

    /**
     * Herdr's CLI, for the checks that test/skipped.ts skips and that still
     * name it. A check that runs and calls it fails here.
     */
    // biome-ignore lint/suspicious/noExplicitAny: Herdr's JSON, as test/session.ts has it
    async herdr(...args: string[]): Promise<any> {
      throw new Error(`a runner agent's check called herdr ${args.join(" ")}`);
    },

    /** Herdr's stand-in, for the same checks. */
    async runStandIn(pane: string, agent: string): Promise<void> {
      throw new Error(
        `a runner agent's check ran a ${agent} stand-in in ${pane}`,
      );
    },

    async stop() {
      let agents: string[] = [];
      try {
        agents = readdirSync(paths.agents);
      } catch {
        // No agent started.
      }
      for (const id of agents) {
        // A unit that ended is gone already, since it ran with --collect.
        const kill = Bun.spawn(
          ["systemctl", "--user", "kill", "--signal=KILL", unitName(name, id)],
          { stdout: "ignore", stderr: "ignore" },
        );
        await kill.exited;
      }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

export type FakeSession = ReturnType<typeof fakeSession>;
