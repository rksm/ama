// The model switch of the conversation page:
//
// - GET  /api/agents/<machine>/<pane>/models: the models that the agent's
//   program offers, each with its efforts and its window, the model and
//   effort that the agent's record names, and the other profiles of
//   config.yaml, which a harness switch can move the agent to (ModelsAnswer)
// - GET  /api/agents/<machine>/<pane>/models?profile=NAME: the models of
//   another profile's program, asked with that profile (ProfileModels)
// - POST /api/agents/<machine>/<pane>/model {model, effort}: switch the
//   agent to a model and effort from that list, through the runner's set
//   request (requests.ts)
//
// and the routine page's pick of an approver:
//
// - GET  /api/routines/<machine>/models: the models of claude and codex on
//   the machine that can approve a routine's script changes (ApproverModels)
//
// The program lists its own models (programs.ts). No list names a model's
// window: the store remembers it from the records (Store.modelWindow).

import type { ModelSetting } from "../conversation/model.ts";
import {
  canSwitchHarness,
  isMetaProfile,
  type ProfileConfig,
} from "../runner/profiles.ts";
import type { Harness } from "../runner/record.ts";
import { errorMessage } from "../shared/errors.ts";
import { approverProgram } from "../view/routines.ts";
import { findMachine } from "../view/view.ts";
import { findAgent } from "./actions.ts";
import { errorResponse } from "./checks.ts";
import { approverChoice } from "./config.ts";
import type { Target } from "./machine.ts";
import {
  type ModelChoice,
  type ProgramAsker,
  programOf,
  programRun,
} from "./programs.ts";
import type { AgentView, Store } from "./state.ts";

/** A model of a program's list, with its context window, or null when no record named it yet. */
export type ListedModel = ModelChoice & { window: number | null };

/** The answer of GET models?profile=NAME: that profile's program and its models. */
export interface ProfileModels {
  program: Harness;
  models: ListedModel[];
}

/** The answer of GET models. */
export interface ModelsAnswer extends ProfileModels {
  current: ModelSetting & { fast?: boolean };
  /**
   * Each profile of config.yaml but the agent's own on its side of D18:
   * the meta profiles for a meta agent, the others for any other agent
   * (isMetaProfile). In the order of the config's profiles: the default
   * ones first, also those that config.yaml replaces, then config.yaml's
   * others in its order (parseProfiles in config.ts).
   */
  profiles: { name: string; harness: Harness }[];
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
  const own = agent.record.runner.profile;
  const name = new URL(req.url).searchParams.get("profile") ?? own;
  const other = name === own ? null : profileNamed(name, own, store);
  if (other instanceof Response) return other;
  const windows = (harness: Harness, models: ModelChoice[]): ListedModel[] =>
    models.map((m) => ({ ...m, window: store.modelWindow(harness, m) }));
  // A first list over SSH can outlast Bun's 10 s limit for a request without traffic.
  server.timeout(req, 0);
  try {
    if (other) {
      const { harness } = other.profile;
      const models = await profileModels(other.profile, target, agent, ask);
      return Response.json({
        program: harness,
        models: windows(harness, models),
      } satisfies ProfileModels);
    }
    const { models } = await ask(
      program,
      target,
      agent.record.cwd,
      programRun(agent.record, store.getConfig().profiles),
    );
    const current = agent.model ?? { model: null, effort: null };
    const profiles = Object.entries(store.getConfig().profiles)
      .filter(
        ([name, { harness }]) =>
          name !== own &&
          isMetaProfile(name) === isMetaProfile(own) &&
          canSwitchHarness(program, harness),
      )
      .map(([name, { harness }]) => ({ name, harness }));
    return Response.json({
      program,
      current: { ...current, ...(agent.record.runner.fast && { fast: true }) },
      models: windows(program, models),
      profiles,
    } satisfies ModelsAnswer);
  } catch (err) {
    return errorResponse(502, errorMessage(err));
  }
}

/** The answer of GET /api/routines/<machine>/models: the models of each program that answered. */
export type ApproverModels = {
  program: "claude" | "codex";
  models: ModelChoice[];
}[];

/**
 * Handles GET /api/routines/<machine>/models: the models that can approve
 * a routine's script changes, for the routine page's pick. They are those
 * that claude and codex list on the machine, run as the approver's call
 * runs them (src/runner/routines/change.ts), with a name that
 * approverProgram gives to that program and the efforts that config.yaml's
 * rule takes. A program that fails leaves its models out. The caller has
 * checked the request's Host.
 */
export async function answerApproverModels(
  req: Request,
  server: { timeout(req: Request, seconds: number): void },
  machine: string,
  targets: Target[],
  ask: ProgramAsker,
): Promise<Response> {
  if (req.method !== "GET") return errorResponse(405, "use GET");
  const target = findMachine(targets, machine);
  if (!target) return errorResponse(404, `No machine ${machine}`);
  // A first list over SSH can outlast Bun's 10 s limit for a request without traffic.
  server.timeout(req, 0);
  const lists = await Promise.allSettled(
    (["claude", "codex"] as const).map(async (program) => {
      const run = { command: program, args: [], env: {} };
      const { models } = await ask(program, target, undefined, run);
      return {
        program,
        models: models
          .filter((m) => approverProgram(m.id) === program)
          .map((m) => ({
            ...m,
            efforts: m.efforts.filter((e) => approverChoice(m.id, e)),
          }))
          .filter((m) => m.efforts.length > 0),
      };
    }),
  );
  const answer: ApproverModels = lists.flatMap((l) =>
    l.status === "fulfilled" ? [l.value] : [],
  );
  if (!answer.length)
    return errorResponse(
      502,
      lists
        .map((l) => (l.status === "rejected" ? errorMessage(l.reason) : ""))
        .join("; "),
    );
  return Response.json(answer);
}

/**
 * The model and effort that a switch's body names, when the program's list
 * offers them, or the error answer. The list holds only IDs and efforts that
 * are one word each.
 */
export async function pickedModel(
  body: { model?: unknown; effort?: unknown; fast?: unknown } | undefined,
  program: Harness,
  target: Target,
  agent: AgentView,
  store: Store,
  ask: ProgramAsker,
): Promise<
  { model: string; effort: string | null; fast?: boolean } | Response
> {
  if (typeof body?.model !== "string") {
    return errorResponse(400, "model must be the ID of a model");
  }
  const { models } = await ask(
    program,
    target,
    agent.record.cwd,
    programRun(agent.record, store.getConfig().profiles),
  );
  const picked = listed(body.model, body.effort ?? null, program, models);
  if (picked instanceof Response || body.fast === undefined) return picked;
  if (
    typeof body.fast !== "boolean" ||
    program !== "codex" ||
    !models.some((m) => m.id === picked.model && m.fast)
  ) {
    return errorResponse(
      400,
      "fast requires a boolean and a Codex model that offers Fast mode",
    );
  }
  return { ...picked, fast: body.fast };
}

/**
 * The profile of config.yaml, the model, and the effort that a harness
 * switch's body names, when its program offers the model with the effort,
 * or the error answer. A meta agent moves only onto a meta profile, and
 * any other agent onto none (profileNamed). The runner refuses
 * the agent's own profile, after it answered a resend of a switch to it as
 * the first time. The model's window is the store's, or null.
 */
export async function pickedProfile(
  body: { profile?: unknown; model?: unknown; effort?: unknown } | undefined,
  target: Target,
  agent: AgentView,
  store: Store,
  ask: ProgramAsker,
): Promise<
  | {
      name: string;
      profile: ProfileConfig;
      model: string;
      effort: string | null;
      window: number | null;
    }
  | Response
> {
  const other = profileNamed(body?.profile, agent.record.runner.profile, store);
  if (other instanceof Response) return other;
  if (typeof body?.model !== "string") {
    return errorResponse(400, "model must be the ID of a model");
  }
  const models = await profileModels(other.profile, target, agent, ask);
  const picked = listed(
    body.model,
    body.effort ?? null,
    other.profile.harness,
    models,
  );
  if (picked instanceof Response) return picked;
  const choice = models.find((m) => m.id === picked.model) as ModelChoice;
  const window = store.modelWindow(other.profile.harness, choice);
  return { ...other, ...picked, window };
}

/**
 * The profile of config.yaml that `name` names, on the side of D18 of the
 * agent's own profile `own`, or the error answer.
 */
function profileNamed(
  name: unknown,
  own: string,
  store: Store,
): { name: string; profile: ProfileConfig } | Response {
  const { profiles } = store.getConfig();
  if (typeof name !== "string" || !Object.hasOwn(profiles, name)) {
    return errorResponse(
      400,
      `profile must be one of ${Object.keys(profiles).join(", ")}`,
    );
  }
  if (isMetaProfile(name) !== isMetaProfile(own)) {
    return errorResponse(
      400,
      isMetaProfile(own)
        ? `a meta agent switches only onto a meta profile, such as meta-codex, not ${name}`
        : `a harness switch moves no agent onto the meta profile ${name}`,
    );
  }
  return { name, profile: profiles[name] as ProfileConfig };
}

/**
 * The models of another profile's program, asked in the agent's folder on
 * its machine with that profile's command, arguments, and variables, so it
 * reads the profile's own config folder, not the agent's.
 */
async function profileModels(
  profile: ProfileConfig,
  target: Target,
  agent: AgentView,
  ask: ProgramAsker,
): Promise<ModelChoice[]> {
  const { harness, command, args, env } = profile;
  const info = await ask(harness, target, agent.record.cwd, {
    command,
    args,
    env,
  });
  return info.models;
}

/** The model and effort when `models` offers them, or the error answer. */
function listed(
  model: string,
  effort: unknown,
  program: Harness,
  models: ModelChoice[],
): { model: string; effort: string | null } | Response {
  const choice = models.find((m) => m.id === model);
  if (!choice) {
    return errorResponse(400, `${program} offers no model ${model}`);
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
      `the dashboard switches the model of claude, codex, pi, and antigravity, not of ${found.agent.record.harness || "this agent"}`,
    );
  }
  return { ...found, program };
}
