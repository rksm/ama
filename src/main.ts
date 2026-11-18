// Starts the dashboard server, or runs a CLI command against a running one
// (see cli.ts). Each server flag also reads an environment variable.

import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { COMMANDS, runCli, USAGE } from "./cli.ts";
import { errorMessage, type Target } from "./herdr/client.ts";
import { localTarget, sshPrefix } from "./herdr/targets.ts";
import { machineCommand } from "./runner/commands.ts";
import {
  configFile as machineConfigFile,
  sessionName,
} from "./runner/paths.ts";
import { runCommand } from "./runner/runner.ts";
import type { Tailnet } from "./server/checks.ts";
import { readConfig } from "./server/config.ts";
import { startDashboard } from "./server/server.ts";

const args = process.argv.slice(2);
if (args[0] === "run") {
  process.exit(await runCommand(args.slice(1), process.env));
}
if (args[0] === "agent" || args[0] === "workspace") {
  process.exit(await machineCommand(args, process.env));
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
const session = sessionName(values.session ?? env.HERDR_DASHBOARD_SESSION, env);
const port = positiveInteger(
  "--port",
  values.port ?? env.HERDR_DASHBOARD_PORT ?? "4780",
);
const concurrency = positiveInteger(
  "--concurrency",
  values.concurrency ?? env.HERDR_DASHBOARD_CONCURRENCY ?? "6",
);
const staleDays = positiveInteger(
  "--stale-days",
  values["stale-days"] ?? env.HERDR_DASHBOARD_STALE_DAYS ?? "7",
);
const stateDir =
  values["state-dir"] ??
  env.HERDR_DASHBOARD_STATE_DIR ??
  join(homedir(), ".local", "state", "herdr-dashboard");
// Robert's settings. Each key that the file leaves out keeps its default, which the repo's config.yaml lists.
const configFile = values.config ?? machineConfigFile(env);
const tailnetHost = values["tailnet-host"] ?? env.HERDR_DASHBOARD_TAILNET_HOST;
const tailnetUser = values["tailnet-user"] ?? env.HERDR_DASHBOARD_TAILNET_USER;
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
const targets = [localTarget(session), ...machines];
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
  `herdr-dashboard: ${dashboard.url} (${targets.map((t) => t.label).join(", ")})`,
);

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
    console.error(
      `${errorMessage(err)}\nRun herdr-dashboard --help for the usage.`,
    );
    process.exit(2);
  }
}
