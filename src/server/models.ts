// The model switch of the conversation page:
//
// - GET  /api/agents/<machine>/<pane>/models: the models that the agent's
//   program offers, each with its efforts, and the model and effort that the
//   agent's record names (ModelsAnswer)
// - POST /api/agents/<machine>/<pane>/model {model, effort}: switch the
//   agent to a model and effort from that list, through the runner's set
//   request (requests.ts)
//
// The program lists its own models (programs.ts).

import type { ModelSetting } from "../conversation/model.ts";
import type { Harness } from "../runner/record.ts";
import { errorMessage } from "../shared/errors.ts";
import { findAgent } from "./actions.ts";
import { errorResponse } from "./checks.ts";
import type { Target } from "./machine.ts";
import {
  type ModelChoice,
  type ProgramAsker,
  programOf,
  programRun,
} from "./programs.ts";
import type { AgentView, Store } from "./state.ts";

/** The answer of GET models. */
export interface ModelsAnswer {
  program: Harness;
  current: ModelSetting;
  models: ModelChoice[];
}

/** Handles GET models. The caller has checked the request's Host. */
export async function answerModels(
  req: Request,
  server: { timeout(req: Request, seconds: number): void },
  path: { machine: string; pane: string },
  store: Store,
  targets: Target[],
  ask: ProgramAsker,
): Promise<Response> {
  if (req.method !== "GET") return errorResponse(405, "use GET");
  const found = switchable(path, store, targets);
  if (found instanceof Response) return found;
  const { target, agent, program } = found;
  // A first list over SSH can outlast Bun's 10 s limit for a request without traffic.
  server.timeout(req, 0);
  try {
    const { models } = await ask(
      program,
      target,
      agent.record.cwd,
      programRun(agent.record, store.getConfig().profiles),
    );
    const current = agent.model ?? { model: null, effort: null };
    return Response.json({ program, current, models } satisfies ModelsAnswer);
  } catch (err) {
    return errorResponse(502, errorMessage(err));
  }
}

/**
 * The model and effort that a switch's body names, when the program's list
 * offers them, or the error answer. The list holds only IDs and efforts that
 * are one word each.
 */
export async function pickedModel(
  body: { model?: unknown; effort?: unknown } | undefined,
  program: Harness,
  target: Target,
  agent: AgentView,
  store: Store,
  ask: ProgramAsker,
): Promise<{ model: string; effort: string | null } | Response> {
  if (typeof body?.model !== "string") {
    return errorResponse(400, "model must be the ID of a model");
  }
  const effort = body.effort ?? null;
  const { models } = await ask(
    program,
    target,
    agent.record.cwd,
    programRun(agent.record, store.getConfig().profiles),
  );
  const choice = models.find((m) => m.id === body.model);
  if (!choice) {
    return errorResponse(400, `${program} offers no model ${body.model}`);
  }
  const fits = choice.efforts.length
    ? choice.efforts.includes(effort as string)
    : effort === null;
  if (!fits) {
    return errorResponse(
      400,
      choice.efforts.length === 0
        ? `${choice.id} takes no effort`
        : `the effort of ${choice.id} must be one of ${choice.efforts.join(", ")}`,
    );
  }
  return { model: choice.id, effort: effort as string | null };
}

/** The listed agent at `path` and its program, or the error answer. */
export function switchable(
  path: { machine: string; pane: string },
  store: Store,
  targets: Target[],
): { target: Target; agent: AgentView; program: Harness } | Response {
  const found = findAgent(path, store, targets);
  if (!found) return errorResponse(404, "no such agent");
  const program = programOf(found.agent.record);
  if (!program) {
    return errorResponse(
      409,
      `the dashboard switches the model of claude, codex, and pi, not of ${found.agent.record.harness || "this agent"}`,
    );
  }
  return { ...found, program };
}
