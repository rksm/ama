// A throwaway Herdr session for the tests that run against a real Herdr:
// test/smoke.ts and the key checks, test/keys*.ts.
//
// Every command names the session with --session, which wins over the
// HERDR_* variables. As a second guard, the just recipes start these tests
// without any of them, and testSession refuses to run with one. Deleting them
// here would not help: Bun.spawn passes on the environment that the process
// started with.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { request } from "../src/herdr/client.ts";
import { localTarget } from "../src/herdr/targets.ts";

export async function waitFor(
  check: () => boolean | Promise<boolean>,
  what: string,
  ms = 15_000,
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

/** Counts the sessions of this process, so each one has its own name. */
let sessions = 0;

/**
 * The session `hd-<recipe>-<pid>-<n>` for a test that `just <recipe>` runs,
 * and a temp dir for the test's files. One run of `just keys` runs several
 * test files in one process, and n tells their sessions apart. start() starts the session's server.
 * stop() stops it, deletes the session, and removes the temp dir. It may take
 * up to 15 s, since `herdr server stop` may wait that long.
 */
export function testSession(recipe: string) {
  const inherited = Object.keys(process.env).filter((k) =>
    k.startsWith("HERDR_"),
  );
  if (inherited.length) {
    throw new Error(
      `run this test with \`just ${recipe}\`; it got ${inherited.join(", ")}`,
    );
  }
  const name = `hd-${recipe}-${process.pid}-${++sessions}`;
  const target = localTarget(name);
  const dir = mkdtempSync(join(tmpdir(), `${name}-`));
  let server: Bun.Subprocess | undefined;

  async function herdr(...args: string[]) {
    const proc = Bun.spawn(["herdr", "--session", name, ...args], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (code !== 0) throw new Error(`herdr ${args.join(" ")}: ${err.trim()}`);
    return out.trim() ? JSON.parse(out) : null;
  }

  return {
    name,
    target,
    dir,
    herdr,

    async start() {
      server = Bun.spawn(["herdr", "--session", name, "server"], {
        stdout: "ignore",
        stderr: "ignore",
      });
      await waitFor(async () => {
        await request(target, "ping");
        return true;
      }, "the test session");
    },

    /**
     * Runs a stand-in agent in a pane. Herdr prompts only agents it knows,
     * and only while it sees their process in the pane, so the stand-in runs
     * bash under the agent's name (Herdr reads argv[0]). It echoes each line
     * it gets as "got: <line>".
     */
    async runStandIn(pane: string, agent: string) {
      const script = join(dir, `${agent}.sh`);
      await Bun.write(
        script,
        `exec -a ${agent} bash -c 'while IFS= read -r line; do echo "got: $line"; done'\n`,
      );
      await herdr("pane", "run", pane, `exec bash ${script}`);
    },

    /** Sets a stand-in's status, as an agent's hook would. */
    reportAgent(
      pane: string,
      agent: string,
      state: "idle" | "working" | "blocked",
    ) {
      return herdr(
        "pane",
        "report-agent",
        pane,
        "--source",
        `custom:${recipe}`,
        "--agent",
        agent,
        "--state",
        state,
      );
    },

    async stop() {
      await herdr("server", "stop").catch(() => {});
      server?.kill();
      await server?.exited;
      const del = Bun.spawn(["herdr", "session", "delete", name], {
        stdout: "ignore",
        stderr: "ignore",
      });
      await del.exited;
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
