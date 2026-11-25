// GET /api/artifacts/<machine>/<agent>/<id>: the page of an artifact that an
// agent showed with `ama show` (src/shared/artifacts.ts, BRIEF.org,
// "Artifacts"). The server reads it on the agent's machine and serves it
// under a policy that keeps its scripts away from the dashboard:
//
// - The CSP's sandbox gives the page an origin of its own, also when it opens
//   in a tab of its own. So it cannot read the dashboard's pages, storage, or
//   API answers: the server sends no CORS headers. Its requests carry the
//   Origin "null", which checkAction refuses, so it changes nothing.
// - The rest of the CSP lets it load nothing from the network, but its own
//   data: and blob: URLs. So it reaches neither the internet nor a service on
//   this machine or the tailnet, and a transcript cannot make the page load
//   a remote URL (BRIEF.org, "Agent conversation page").
// - Its scripts run, and so do its forms, which send nowhere.

import { isName } from "../runner/paths.ts";
import { ARTIFACT_ID, FRAME_SCRIPT } from "../shared/artifacts.ts";
import { errorMessage } from "../shared/errors.ts";
import { findMachine } from "../view/view.ts";
import type { MachineClient, Target } from "./machine.ts";

const POLICY = [
  "sandbox allow-scripts allow-forms allow-modals allow-popups allow-popups-to-escape-sandbox allow-downloads",
  "default-src 'none'",
  "script-src 'unsafe-inline' 'unsafe-eval' data: blob:",
  "style-src 'unsafe-inline' data: blob:",
  "img-src data: blob:",
  "font-src data:",
  "media-src data: blob:",
  "connect-src data: blob:",
  "worker-src data: blob:",
  "frame-src data: blob:",
  "form-action 'none'",
  "base-uri 'none'",
  "frame-ancestors 'self'",
].join("; ");

/** Text, so that a frame shows why its page is missing. */
const failure = (status: number, text: string) =>
  new Response(text, {
    status,
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "no-store",
    },
  });

export async function serveArtifact(
  req: Request,
  params: { machine: string; agent: string; id: string },
  targets: readonly Target[],
  machines: Map<string, MachineClient>,
): Promise<Response> {
  if (req.method !== "GET") return failure(405, "use GET");
  // Both IDs go to the machine as words of a command, which SSH joins for
  // the remote shell (amaCommand).
  if (!isName(params.agent) || !ARTIFACT_ID.test(params.id)) {
    return failure(400, "bad agent or artifact ID");
  }
  const target = findMachine(targets, params.machine);
  const machine = target && machines.get(target.id);
  if (!machine) return failure(404, `no machine ${params.machine}`);
  let page: string;
  try {
    page = await machine.run(["agent", "artifact", params.agent, params.id]);
  } catch (err) {
    return failure(502, errorMessage(err));
  }
  return new Response(page + FRAME_SCRIPT, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": POLICY,
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
      // The ID names the page's bytes.
      "cache-control": "private, max-age=31536000, immutable",
    },
  });
}
