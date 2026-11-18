// The model switch of the conversation page:
//
// - GET  /api/agents/<machine>/<pane>/models: the models that the agent's
//   program offers, each with its efforts, and the model and effort that the
//   agent's transcript names last (ModelsAnswer)
// - POST /api/agents/<machine>/<pane>/model {model, effort}: switch the idle
//   agent to a model and effort from that list
//
// The program lists its own models (programs.ts). A switch types the
// program's own slash commands, as Robert would. Claude Code saves the model
// and the effort as its default for new sessions, as its own picker does.
// Codex and Pi switch the session only. Claude Code asks "Switch model?"
// after /model in a conversation that it has cached for the current model,
// and the server confirms (confirmSwitch). See BRIEF.org, "Agent actions".
//
// A runner's agent takes the same list, and its switch sends the runner's
// set request (requests.ts). Its record's model and effort are current.

import { type ModelSetting, readModel } from "../conversation/model.ts";
import { errorMessage, type Target } from "../herdr/client.ts";
import type { Harness } from "../runner/record.ts";
import {
  type ActionClient,
  Changed,
  findAgent,
  sendingTo,
  waitsForPrompt,
} from "./actions.ts";
import { errorResponse } from "./checks.ts";
import {
  type ModelChoice,
  type Program,
  type ProgramAsker,
  programOf,
  programRun,
} from "./programs.ts";
import { readDialog } from "./screen.ts";
import type { AgentView, Store } from "./state.ts";

/** The answer of GET models. */
export interface ModelsAnswer {
  program: Harness;
  current: ModelSetting;
  models: ModelChoice[];
}

/** The waits of a switch. Tests shorten them. */
export const TIMING = {
  /**
   * Herdr answers a prompt once it pressed Enter. The program may still be
   * busy with the command then, so the next one waits a little.
   */
  command: 500,
  /** How long the server looks for Claude Code's "Switch model?" after /model. It showed after about 150 ms. */
  dialog: 1_000,
  /** Between two reads of the screen. */
  poll: 100,
};

/** The slash commands that switch a program to a model and an effort. */
export function switchCommands(
  program: Program,
  model: string,
  effort: string | null,
): string[] {
  switch (program) {
    case "claude":
      return [`/model ${model}`, ...(effort ? [`/effort ${effort}`] : [])];
    case "codex":
      return [
        effort ? `/model ${model} --reasoning=${effort}` : `/model ${model}`,
      ];
    case "pi":
      return [`/model ${model}`, ...(effort ? [`/thinking ${effort}`] : [])];
  }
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
    const [{ models }, current] = await Promise.all([
      ask(
        program,
        target,
        agent.herdr.cwd,
        programRun(agent.herdr, store.getConfig().profiles),
      ),
      // A runner's record names what its harness runs, which wins.
      agent.herdr.runner
        ? (agent.model ?? { model: null, effort: null })
        : readModel(agent.herdr, target.ssh),
    ]);
    return Response.json({ program, current, models } satisfies ModelsAnswer);
  } catch (err) {
    return errorResponse(502, errorMessage(err));
  }
}

/** Handles POST model {model, effort}. The caller has checked the request's Host and Origin. */
export async function switchModel(
  req: Request,
  server: { timeout(req: Request, seconds: number): void },
  path: { machine: string; pane: string },
  store: Store,
  targets: Target[],
  client: ActionClient,
  ask: ProgramAsker,
  timing = TIMING,
): Promise<Response> {
  const found = switchable(path, store, targets);
  if (found instanceof Response) return found;
  const { target, agent, program } = found;
  // The fake harness runs only as a runner's agent, whose switch is the runner's.
  if (program === "fake")
    return errorResponse(409, "a fake agent has no terminal");
  const body = await req.json().catch(() => undefined);
  server.timeout(req, 0);
  try {
    const picked = await pickedModel(body, program, target, agent, store, ask);
    if (picked instanceof Response) return picked;
    const commands = switchCommands(program, picked.model, picked.effort);
    // Only the typing takes the lock: a first ask can take 20 s.
    return await sendingTo(target, agent.herdr.pane_id, async () => {
      await waitsForPrompt(
        client,
        target,
        agent.herdr.pane_id,
        "switch its model",
      );
      for (const [i, command] of commands.entries()) {
        if (i > 0) await Bun.sleep(timing.command);
        await client.promptAgent(target, agent.herdr.pane_id, command);
        // Claude Code's first command is /model.
        if (program === "claude" && i === 0)
          await confirmSwitch(client, target, agent.herdr.pane_id, timing);
      }
      return Response.json({ commands });
    });
  } catch (err) {
    return errorResponse(err instanceof Changed ? 409 : 502, errorMessage(err));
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
    agent.herdr.cwd,
    programRun(agent.herdr, store.getConfig().profiles),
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

/**
 * Confirms Claude Code's "Switch model?". It asks so after /model when it
 * has cached the conversation for the current model, since the next request
 * then reads the whole history again. Robert picked the model already. The
 * dialog marks "Yes, switch to …", and Enter picks that. It shows a moment
 * after the command, and only for such a conversation, so the server looks
 * for it for `timing.dialog` and then goes on. With another dialog, or
 * another marked row, it sends nothing more.
 */
async function confirmSwitch(
  client: Pick<ActionClient, "readPane" | "sendKeys">,
  target: Target,
  pane: string,
  timing: typeof TIMING,
): Promise<void> {
  const end = Date.now() + timing.dialog;
  for (;;) {
    const ansi = await client.readPane(target, pane, "visible");
    const dialog = readDialog("claude", ansi);
    if (dialog) {
      const asks = dialog.text.startsWith("Switch model?");
      if (!asks || !dialog.rows[dialog.selected]?.startsWith("Yes")) {
        throw new Changed(
          "after /model, the agent shows a dialog that the dashboard does not answer; answer it in the terminal",
        );
      }
      await client.sendKeys(target, pane, ["enter"]);
      return;
    }
    if (Date.now() >= end) return;
    await Bun.sleep(timing.poll);
  }
}

/** The listed agent at `path` and its program, or the error answer. */
export function switchable(
  path: { machine: string; pane: string },
  store: Store,
  targets: Target[],
): { target: Target; agent: AgentView; program: Harness } | Response {
  const found = findAgent(path, store, targets);
  if (!found) return errorResponse(404, "no such agent");
  const program = programOf(found.agent.herdr);
  if (!program) {
    return errorResponse(
      409,
      `the dashboard switches the model of claude, codex, and pi, not of ${found.agent.herdr.agent || "this agent"}`,
    );
  }
  return { ...found, program };
}
