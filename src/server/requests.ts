// The agent routes of a runner's agent. Each sends one request to the
// agent's runner through its machine's client (machine.ts), in place of the
// Herdr calls of actions.ts. RUNTIME.org, "The dashboard server" and "The
// runner's requests", is the design.
//
// A request that changes something carries an ID and the time it was made,
// and the runner runs it once per ID. The server makes them for read and
// unread, whose repeat changes nothing more.

import type { Target } from "../herdr/client.ts";
import { canMarkUnread, isUnread } from "../view/view.ts";
import { type AgentPath, findAgent } from "./actions.ts";
import { checkAction, errorResponse } from "./checks.ts";
import type { MachineClient, RunnerAnswer } from "./machine.ts";
import type { Store } from "./state.ts";

const ACTIONS = new Set(["read", "unread"]);

/**
 * Answers the route for a runner's agent, or returns null for an action
 * that no runner takes and for an agent of Herdr, which the Herdr routes
 * handle. The caller has checked the request's Host and Origin.
 */
export async function runnerRoute(
  req: Request,
  path: AgentPath,
  store: Store,
  targets: Target[],
  machines: Map<string, MachineClient>,
): Promise<Response | null> {
  const found = findAgent(path, store, targets);
  const runner = found?.agent.herdr.runner;
  if (!found || !runner || !ACTIONS.has(path.action)) return null;
  const rejected = checkAction(req);
  if (rejected) return rejected;
  const machine = machines.get(found.target.id);
  if (!machine) return errorResponse(502, "the machine has no client");
  const call = (request: Record<string, unknown>) =>
    callRunner(machine, path.pane, request);
  const body = await req.json().catch(() => ({}));

  if (path.action === "read") {
    // The page names the turns that it showed, so it never marks a newer one.
    if (!Number.isInteger(body?.turns)) {
      return errorResponse(
        400,
        "read needs the turn count that the page shows",
      );
    }
    return call({ type: "read", turns: body.turns });
  }
  // unread
  if (isUnread(found.agent)) return Response.json({ ok: true });
  if (!canMarkUnread(found.agent)) {
    return errorResponse(
      409,
      `only an idle agent can be marked unread; this one is ${found.agent.herdr.agent_status}`,
    );
  }
  return call({ type: "unread" });
}

/**
 * Sends the request with an ID and its time, unless it has them, and
 * answers with the runner's answer: 400 for a bad request, 409 for another
 * refusal, and 502 when the machine did not answer.
 */
async function callRunner(
  machine: MachineClient,
  id: string,
  request: Record<string, unknown>,
): Promise<Response> {
  let answer: RunnerAnswer;
  try {
    answer = await machine.call(id, {
      id: crypto.randomUUID(),
      at: Date.now(),
      ...request,
    });
  } catch (err) {
    return errorResponse(502, err instanceof Error ? err.message : String(err));
  }
  if (answer.ok) return Response.json(answer);
  const text = `${answer.message ?? answer.error}`;
  return errorResponse(answer.error === "bad_request" ? 400 : 409, text);
}
