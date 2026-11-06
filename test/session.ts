// A throwaway Herdr session for the tests that run against a real Herdr:
// test/smoke.ts and the key checks, test/keys*.ts.
//
// Every command names the session with --session, which wins over the
// HERDR_* variables. As a second guard, the just recipes start these tests
// without any of them, and testSession refuses to run with one. Deleting them
// here would not help: Bun.spawn passes on the environment that the process
// started with.

import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type HerdrAgent, request, type Target } from "../src/herdr/client.ts";
import { localTarget } from "../src/herdr/targets.ts";

/**
 * Waits until `check` holds. A timeout's message says, for each test
 * session that runs, whether its Herdr server still answers, and shows the
 * screen of each stand-in that Herdr does not list (see explain).
 */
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
  throw new Error(`timed out waiting for ${what}${await explain()}`);
}

/**
 * The script of a stand-in agent: bash under the agent's name, since Herdr
 * reads argv[0], which echoes each line it gets as "got: <line>".
 *
 * It prints a line first. Herdr looks for a pane's agent only for 8 s after
 * the pane's screen last changed, or when its foreground process group
 * changes, and `exec` keeps the shell's group. So a silent stand-in that
 * started late, as after a slow shell start, stayed unlisted for good.
 */
export function standInScript(agent: string): string {
  return `exec -a ${agent} bash -c 'echo "${agent} stand-in"; while IFS= read -r line; do echo "got: $line"; done'\n`;
}

/** Counts the sessions of this process, so each one has its own name. */
let sessions = 0;

/**
 * The test sessions of this process that run, by name, with their
 * stand-ins: the agent of each pane that runStandIn started.
 */
const running = new Map<
  string,
  { target: Target; standIns: Map<string, string> }
>();

/**
 * What a timeout's message adds. Another process can stop a test session's
 * server in the middle of a run, such as an agent that takes the session for
 * its own. And a stand-in that never started leaves its pane at the shell.
 * Both showed only as timeouts before.
 */
async function explain(): Promise<string> {
  const notes: string[] = [];
  for (const [name, { target, standIns }] of running) {
    const listed = await request(target, "agent.list").catch(() => null);
    const agents = (listed as { agents?: HerdrAgent[] } | null)?.agents;
    if (!agents) {
      notes.push(
        `The Herdr server of test session ${name} does not answer. Another process may have stopped it.`,
      );
      continue;
    }
    notes.push(`The Herdr server of test session ${name} answers.`);
    for (const [pane, agent] of standIns) {
      if (agents.some((a) => a.pane_id === pane && a.agent === agent)) continue;
      // A read that sends the pane nothing (BRIEF.org, "Pane reads"). A
      // pane that a check closed fails it, and is no stand-in to explain.
      const read = await request(target, "pane.read", {
        pane_id: pane,
        source: "visible",
        format: "ansi",
      }).catch(() => null);
      const text = (read as { read?: { text?: string } } | null)?.read?.text;
      if (text === undefined) continue;
      // biome-ignore lint/suspicious/noControlCharactersInRegex: this regex finds escape sequences
      const screen = text.replace(/\x1b\[[0-9;:]*m/g, "").trimEnd();
      // The shell, when it never ran the stand-in, or the stand-in, when
      // Herdr did not take it for the agent.
      const info = await request(target, "pane.process_info", {
        pane_id: pane,
      }).catch(() => null);
      const foreground = (
        info as {
          process_info?: { foreground_processes?: { argv?: string[] }[] };
        } | null
      )?.process_info?.foreground_processes?.[0]?.argv?.[0];
      notes.push(
        `Herdr does not list the ${agent} stand-in in pane ${pane}. Its foreground process is ${foreground ?? "unknown"}. The pane shows:\n${screen}`,
      );
    }
  }
  return notes.length ? `\n${notes.join("\n")}` : "";
}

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
  const dir = realpathSync(mkdtempSync(join(tmpdir(), `${name}-`)));
  let server: Bun.Subprocess | undefined;
  const standIns = new Map<string, string>();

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
      running.set(name, { target, standIns });
    },

    /**
     * Runs a stand-in agent in a pane (standInScript). Herdr prompts only
     * agents it knows, and only while it sees their process in the pane.
     */
    async runStandIn(pane: string, agent: string) {
      const script = join(dir, `${agent}.sh`);
      await Bun.write(script, standInScript(agent));
      await herdr("pane", "run", pane, `exec bash ${script}`);
      standIns.set(pane, agent);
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
      running.delete(name);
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
