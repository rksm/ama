// Starts the dashboard server, or runs a CLI command against a running one
// (see cli.ts). Each server flag also reads an environment variable.

import { hostname } from "node:os";
import { parseArgs } from "node:util";
import { COMMANDS, runCli, USAGE } from "./cli.ts";
import { liveCommand } from "./live/commands.ts";
import { serveEval, serverSocket } from "./live/eval.ts";
import { machineCommand } from "./runner/commands.ts";
import {
  dashboardStateDir,
  configFile as machineConfigFile,
  sessionName,
} from "./runner/paths.ts";
import { runCommand } from "./runner/runner.ts";
import type { Tailnet } from "./server/checks.ts";
import { readConfig } from "./server/config.ts";
import { errorMessage, sshPrefix, type Target } from "./server/machine.ts";
import { startDashboard } from "./server/server.ts";

const args = process.argv.slice(2);
if (args[0] === "run") {
  process.exit(await runCommand(args.slice(1), process.env));
}
if (args[0] === "agent" || args[0] === "workspace") {
  process.exit(await machineCommand(args, process.env));
}
if (args[0] === "live") {
  process.exit(await liveCommand(args.slice(1), process.env));
}
if (args[0] === "import-herdr") {
  // The cutover's one-time import, loaded only here.
  const { importHerdr } = await import("./import-herdr/import.ts");
  process.exit(await importHerdr(args.slice(1), process.env));
}
if (COMMANDS.some((command) => command === args[0])) {
  process.exit(await runCli(args, process.env));
}
const values = serverFlags(args);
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
const staleDays = positiveInteger(
  "--stale-days",
  values["stale-days"] ?? env.AMA_STALE_DAYS ?? "7",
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

// The machines of config.yaml, read once: a change needs a restart. A broken
// config must not take this machine's agents down with it.
let machines: Target[] = [];
try {
  machines = readConfig(configFile).machines.map((m) => ({
    id: m.label,
    label: m.label,
    session: m.session,
    ssh: sshPrefix(m.ssh),
  }));
} catch (err) {
  console.error(
    `${configFile}: ${errorMessage(err)}; following only this machine`,
  );
}
const here: Target = { id: "local", label: hostname(), session, ssh: null };
const targets = [here, ...machines];
const dashboard = await startDashboard({
  targets,
  port,
  staleDays,
  concurrency,
  stateDir,
  configFile,
  tailnet,
  editor: env.EDITOR,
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
// An evaluated module can leave a throw in a timer, which would end Bun
// once the main module ran, or a promise that rejects with nobody to take
// it. Such an error goes to the journal, and the server runs on.
for (const event of ["uncaughtException", "unhandledRejection"] as const) {
  process.on(event, (err) =>
    console.error(`ama: ${event}: ${err instanceof Error ? err.stack : err}`),
  );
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

/** The server's flags. Without a command, the binary runs the server, as the systemd unit expects. */
function serverFlags(args: string[]) {
  try {
    return parseArgs({
      args,
      options: {
        session: { type: "string" },
        port: { type: "string" },
        concurrency: { type: "string" },
        "stale-days": { type: "string" },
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
