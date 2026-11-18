// Resumes the agents that a machine's reboot closed, through
// `ama agent resume-after-boot` (RUNTIME.org, "Closed agents, Resume,
// Restart, and a reboot"). With config.yaml's resume-after-restart on, the
// dashboard runs it at each connect to a machine, and the machine's marker
// lets only the first run of a boot resume anything, also of two
// dashboards. The palette's "Resume all that the restart closed" runs it on
// every machine whatever the marker says, for the agents still closed.
//
// - POST /api/resume-after-restart answers {machines: [{label, resumed, error}]}:
//   the IDs of the agents that each machine resumed, and why some did not.

import type { Target } from "../herdr/client.ts";
import type { AgentRecord } from "../runner/record.ts";
import { CommandFailed, type MachineClient } from "./machine.ts";

/**
 * Runs the resume on the machine, and returns the IDs of the agents that it
 * resumed, and why some did not. The command fails when any agent did not
 * resume, and still prints the others.
 */
export async function resumeAfterBoot(
  machine: MachineClient,
  force: boolean,
): Promise<{ resumed: string[]; error: string | null }> {
  let output: string;
  let error: string | null = null;
  try {
    output = await machine.run([
      "agent",
      "resume-after-boot",
      ...(force ? ["--force"] : []),
    ]);
  } catch (err) {
    if (!(err instanceof CommandFailed)) throw err;
    ({ output, message: error } = err);
  }
  const resumed = output
    .split("\n")
    .filter(Boolean)
    .map((line) => (JSON.parse(line) as AgentRecord).id);
  return { resumed, error };
}

/** The palette's resume on every machine of runners at once. The caller has checked the request. */
export async function resumeAllRoute(
  targets: Target[],
  machines: Map<string, MachineClient>,
): Promise<Response> {
  const runs = targets.flatMap((target) => {
    const machine = machines.get(target.id);
    return machine ? [{ target, run: resumeAfterBoot(machine, true) }] : [];
  });
  const results = [];
  for (const { target, run } of runs) {
    try {
      results.push({ label: target.label, ...(await run) });
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      results.push({ label: target.label, resumed: [], error });
    }
  }
  return Response.json({ machines: results });
}
