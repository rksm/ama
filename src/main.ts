// Starts the dashboard. Each flag also reads an environment variable.

import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { DEFAULT_EFFORT, EFFORTS, type Effort } from "./ai/summary.ts";
import { errorMessage } from "./herdr/client.ts";
import { localTarget, savedMachineTargets } from "./herdr/targets.ts";
import { startDashboard } from "./server/server.ts";

const { values } = parseArgs({
  options: {
    session: { type: "string" },
    port: { type: "string" },
    effort: { type: "string" },
    concurrency: { type: "string" },
    "stale-days": { type: "string" },
    "state-dir": { type: "string" },
  },
});

const env = process.env;
// Without a session, the local herdr resolves it from HERDR_SOCKET_PATH, HERDR_SESSION, or its default.
const session = values.session ?? env.HERDR_DASHBOARD_SESSION;
const port = positiveInteger(
  "--port",
  values.port ?? env.HERDR_DASHBOARD_PORT ?? "4780",
);
const effort = (values.effort ??
  env.HERDR_DASHBOARD_EFFORT ??
  DEFAULT_EFFORT) as Effort;
if (!EFFORTS.includes(effort)) {
  throw new Error(`--effort must be one of ${EFFORTS.join(", ")}`);
}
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

// A broken machine list must not take this machine's agents down with it.
const machines = await savedMachineTargets().catch((err) => {
  console.error(`following only this machine: ${errorMessage(err)}`);
  return [];
});
const targets = [localTarget(session), ...machines];
const dashboard = await startDashboard({
  targets,
  port,
  staleDays,
  effort,
  concurrency,
  stateDir,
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
