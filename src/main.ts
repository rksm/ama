// Runs a command: `ama serve` starts the dashboard server, and the others
// run the CLI (cli.ts), the machine commands, the runner, and the live
// commands. Each server flag also reads an environment variable.

import { hostname } from "node:os";
import { parseArgs } from "node:util";
import { COMMANDS, commandHelp, routineMove, runCli, USAGE } from "./cli.ts";
import { USAGE as LIVE_USAGE, liveCommand } from "./live/commands.ts";
import { serveEval, serverSocket } from "./live/eval.ts";
import { NOTES_USAGE, notesCommand } from "./notes/command.ts";
import { showCommand } from "./runner/artifacts.ts";
import { USAGE as MACHINE_USAGE, machineCommand } from "./runner/commands.ts";
import { MCP_USAGE, mcpCommand } from "./runner/mcp-cli.ts";
import {
  dashboardStateDir,
  type Env,
  configFile as machineConfigFile,
  sessionName,
} from "./runner/paths.ts";
import { QUOTA_USAGE, quotaCommand } from "./runner/quota.ts";
import {
  USAGE as ROUTINE_USAGE,
  routineCommand,
} from "./runner/routines/commands.ts";
import { runCommand } from "./runner/runner.ts";
import { SKILLS } from "./runner/skills.ts";
import { USAGE as WAIT_USAGE, waitCommand } from "./runner/waits.ts";
import { APP_USAGE, appCommand } from "./server/app.ts";
import type { Tailnet } from "./server/checks.ts";
import { readConfig } from "./server/config.ts";
import { machineTargets, type Target } from "./server/machine.ts";
import { realMcpBackend } from "./server/mcp.ts";
import { startDashboard } from "./server/server.ts";
import { realLiveUndo, realRestartDashboard } from "./server/status.ts";
import { errorMessage } from "./shared/errors.ts";

/**
 * Ends a command once stdout took all that it wrote. Bun writes
 * process.stdout.write to a pipe later, and process.exit drops what still
 * waits: `ama agent list | jq` got only the first 64 KiB. The end's
 * callback comes once all of it went out, or the reader is gone. Nothing may
 * write to process.stdout after its command returned: in Bun, a write while
 * the end waits keeps the process spinning for good.
 */
async function exit(code: number): Promise<never> {
  await new Promise<void>((resolve) => process.stdout.end(() => resolve()));
  process.exit(code);
}

const args = process.argv.slice(2);
const help = commandHelp(
  args,
  {
    agent: MACHINE_USAGE,
    workspace: MACHINE_USAGE,
    routine: ROUTINE_USAGE,
    wait: WAIT_USAGE,
    mcp: MCP_USAGE,
    live: LIVE_USAGE,
    notes: NOTES_USAGE,
    quota: QUOTA_USAGE,
    app: APP_USAGE,
  },
  USAGE,
);
if (help !== null) {
  console.log(help);
  await exit(0);
}
if (args[0] === "run") {
  await exit(await runCommand(args.slice(1), process.env));
}
if (args[0] === "agent" || args[0] === "workspace") {
  await exit(await machineCommand(args, process.env));
}
// A move asks the dashboard, which reaches both machines.
if (args[0] === "routine" && args[1] === "move") {
  await exit(await routineMove(args.slice(2), process.env));
}
if (args[0] === "routine") {
  await exit(await routineCommand(args.slice(1), process.env));
}
if (args[0] === "wait") {
  await exit(await waitCommand(args.slice(1), process.env));
}
if (args[0] === "mcp") {
  await exit(await mcpCommand(args.slice(1), process.env));
}
if (args[0] === "live") {
  await exit(await liveCommand(args.slice(1), process.env));
}
if (args[0] === "show") {
  await exit(await showCommand(args.slice(1), process.env));
}
if (args[0] === "notes") {
  await exit(await notesCommand(args.slice(1), process.env));
}
if (args[0] === "quota") {
  await exit(await quotaCommand(args.slice(1), process.env));
}
if (args[0] === "app") {
  await exit(await appCommand(args.slice(1), process.env));
}
if (args[0] === "skill") {
  const text = Object.hasOwn(SKILLS, args[1] ?? "") && SKILLS[args[1] ?? ""];
  if (!text || args.length !== 2) {
    console.error(`ama skill: give one of ${Object.keys(SKILLS).join(", ")}`);
    process.exit(2);
  }
  process.stdout.write(text);
  await exit(0);
}
if (COMMANDS.some((command) => command === args[0])) {
  await exit(await runCli(args, process.env));
}
// A bare ama starts nothing: a command that lost its words, as one that SSH
// joined for a shell, would start a second server.
if (args.length === 0) {
  console.error(
    "ama: give a command, such as ama serve or ama agents. Run ama --help for the usage.",
  );
  process.exit(2);
}
// lessismore: flags without a command start the server too, as the units
// from before ama serve do. Revisit when every machine's unit runs ama serve.
const values = serverFlags(args[0] === "serve" ? args.slice(1) : args);
if (values.help) {
  console.log(USAGE);
  process.exit(0);
}

const env = process.env;
// This machine's session, by the rule of the machine commands.
const session = sessionName(values.session, env);
const port = positiveInteger("--port", values.port ?? env.AMA_PORT ?? "4781");
const concurrency = positiveInteger(
  "--concurrency",
  values.concurrency ?? env.AMA_CONCURRENCY ?? "6",
);
// The dashboard's saved state, next to the machine's sessions.
const stateDir = values["state-dir"] ?? dashboardStateDir(env);
// Robert's settings. Each key that the file leaves out keeps its default, which the repo's config.yaml lists.
const configFile = values.config ?? machineConfigFile(env);
const tailnetHost = values["tailnet-host"] ?? env.AMA_TAILNET_HOST;
const tailnetUser = values["tailnet-user"] ?? env.AMA_TAILNET_USER;
let tailnet: Tailnet | undefined;
if (tailnetHost || tailnetUser) {
  if (!tailnetHost || !tailnetUser) {
    throw new Error("--tailnet-host and --tailnet-user go together");
  }
  tailnet = { host: tailnetHost, user: tailnetUser };
}

// The machines of config.yaml at the start. The server follows a change of
// the list (startDashboard). A broken config must not take this machine's
// agents down with it.
let machines: Target[] = [];
try {
  machines = machineTargets(readConfig(configFile).machines);
} catch (err) {
  console.error(
    `${configFile}: ${errorMessage(err)}; following only this machine`,
  );
}
const here: Target = { id: "local", label: hostname(), session, ssh: null };
const targets = [here, ...machines];
// When --state-dir is overridden without AMA_STATE_DIR, isolate the status
// service's code/ pointers and live log from Robert's default state dir.
const statusEnv: Env =
  values["state-dir"] && !env.AMA_STATE_DIR
    ? { ...env, AMA_STATE_DIR: stateDir }
    : env;
const dashboard = await startDashboard({
  targets,
  port,
  concurrency,
  stateDir,
  configFile,
  tailnet,
  editor: env.EDITOR,
  mcp: realMcpBackend,
  captureConsole: true,
  restartDashboard: realRestartDashboard(statusEnv),
  liveUndo: realLiveUndo(statusEnv),
  env: statusEnv,
  // The desktop's default for a URL or a file, for config.yaml's open-links
  // and file-opener.
  opener: process.platform === "darwin" ? ["open"] : ["xdg-open"],
  // The desktop's default browser, for o's "Open in the browser". xdg-open
  // would open a file with its type's default, such as an editor.
  // lessismore: on macOS, open opens a file with its type's default too.
  // Revisit when Robert opens files in the browser on a Mac.
  browser:
    process.platform === "darwin"
      ? ["open"]
      : [
          "sh",
          "-c",
          'exec gtk-launch "$(xdg-settings get default-web-browser)" "$1"',
          "browser",
        ],
});
console.log(
  `ama: ${dashboard.url} (${targets.map((t) => t.label).join(", ")})`,
);
// ama live eval's channel. The server runs on without it, such as without
// a runtime folder.
try {
  await serveEval(serverSocket(env, String(port)), dashboard, env);
} catch (err) {
  console.error(`ama: no live eval: ${errorMessage(err)}`);
}

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, async () => {
    await dashboard.stop();
    process.exit(0);
  });
}

function positiveInteger(flag: string, value: string): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0)
    throw new Error(
      `${flag} needs a positive whole number, got ${JSON.stringify(value)}`,
    );
  return n;
}

/** The server's flags, after `ama serve`. */
function serverFlags(args: string[]) {
  try {
    return parseArgs({
      args,
      options: {
        session: { type: "string" },
        port: { type: "string" },
        concurrency: { type: "string" },
        "state-dir": { type: "string" },
        config: { type: "string" },
        "tailnet-host": { type: "string" },
        "tailnet-user": { type: "string" },
        help: { type: "boolean", short: "h" },
      },
    }).values;
  } catch (err) {
    console.error(`${errorMessage(err)}\nRun ama --help for the usage.`);
    process.exit(2);
  }
}
