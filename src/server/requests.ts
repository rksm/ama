// The agent routes of a runner's agent. Each sends one request to the
// agent's runner through its machine's client (machine.ts), in place of the
// Herdr calls of actions.ts, prompt.ts, answer.ts, and rewind.ts. RUNTIME.org, "The
// dashboard server" and "The runner's requests", is the design.
//
// GET close answers what the Close dialog names. A runner's agent has no
// tab or workspace that could go with it, so the close takes nothing but the
// agent, and the server checks nothing more before it sends close. The
// cleanup sends "/cleanup" as a prompt, and cleanup.ts closes the agent
// once Codex finds the cleanup done.
//
// Rename and move send the runner's set request with the agent's new name
// or its new workspace, with that workspace's name and folder. GET move
// lists the machine's workspaces for the page's pick.
//
// A runner's agent has no terminal: the screen, keys, and focus routes
// answer it with a refusal and call no Herdr.
//
// Restart stops the runner, also one that hangs, and resumes the agent with
// the current code (resume.ts). The row offers it once the runner refused a
// request as unknown, since it is older than the dashboard, or did not
// answer (RUNTIME.org, "Versions").
//
// A request that changes something carries an ID and the time it was made,
// and the runner runs it once per ID. The page makes them for a prompt and
// a stop and keeps them for its retry, so a retry after a broken connection
// gets the first answer. The server makes them for the rest, whose repeat
// changes nothing more.

import type { Target } from "../herdr/client.ts";
import type { Workspace } from "../runner/record.ts";
import { placeholder } from "../view/attachments.ts";
import { canMarkUnread, isUnread } from "../view/view.ts";
import { type AgentPath, type ClosePlan, findAgent } from "./actions.ts";
import { checkAction, errorResponse } from "./checks.ts";
import type { Cleaner } from "./cleanup.ts";
import type { MachineClient, RunnerAnswer } from "./machine.ts";
import { promptParts, readPrompt } from "./prompt.ts";
import { codexOptions, SUMMARIES_OFF } from "./refresh.ts";
import { reopenRunner } from "./resume.ts";
import type { Store } from "./state.ts";
import { machineWorkspaces, NAME_ERROR, nameOf } from "./workspaces.ts";

const ACTIONS = new Set([
  "prompt",
  "stop",
  "dequeue",
  "answer",
  "read",
  "unread",
  "close",
  "cleanup",
  "restart",
  "rename",
  "move",
]);

/** The actions of an agent in a terminal of Herdr, which a runner's agent refuses. */
const TERMINAL_ACTIONS = new Set(["screen", "keys", "focus"]);

/**
 * Answers the route for a runner's agent, or returns null for an action
 * that no runner takes and for an agent of Herdr, which the Herdr routes
 * handle. The caller has checked the request's Host.
 */
export async function runnerRoute(
  req: Request,
  server: { timeout(req: Request, seconds: number): void },
  path: AgentPath,
  store: Store,
  targets: Target[],
  machines: Map<string, MachineClient>,
  cleaner: Cleaner,
  save: () => void,
): Promise<Response | null> {
  const found = findAgent(path, store, targets);
  const runner = found?.agent.herdr.runner;
  if (found && runner && TERMINAL_ACTIONS.has(path.action)) {
    return errorResponse(
      409,
      `a runner's agent has no terminal, so it has no ${path.action === "keys" ? "keys to send" : path.action === "focus" ? "tab to focus" : "screen to read"}`,
    );
  }
  if (!found || !runner || !ACTIONS.has(path.action)) return null;
  if (path.action === "close" && req.method === "GET") {
    const { herdr, summary } = found.agent;
    const plan: ClosePlan = {
      runner: true,
      agent: herdr.agent ?? null,
      session: herdr.agent_session?.value ?? null,
      tab: null,
      workspace: null,
      pane: herdr.pane_id,
      name: herdr.name ?? null,
      work: summary?.summary.work ?? null,
      title: null,
      tabLabel: herdr.name ?? null,
      workspaceLabel: store.labels(found.target.id, herdr).workspace,
    };
    return Response.json(plan);
  }
  const machine = machines.get(found.target.id);
  if (!machine) return errorResponse(502, "the machine has no client");
  if (path.action === "move" && req.method === "GET") {
    try {
      const workspaces = await machineWorkspaces(machine);
      return Response.json({
        workspaces: workspaces.map(({ id, name }) => ({ id, name })),
      });
    } catch (err) {
      return errorResponse(502, message(err));
    }
  }
  const rejected = checkAction(req);
  if (rejected) return rejected;
  const { pane } = path;
  const call = (request: Record<string, unknown>) =>
    callRunner(machine, pane, request, (reason) =>
      store.offerRestart(found.target.id, found.agent.herdr, reason),
    );
  const body = await req.json().catch(() => ({}));
  // The page's ID and time of a prompt or a stop, unless it sent none.
  const made = {
    ...(body?.id !== undefined && { id: body.id }),
    ...(body?.at !== undefined && { at: body.at }),
  };

  switch (path.action) {
    case "prompt": {
      const prompt = readPrompt(body);
      if (typeof prompt === "string") return errorResponse(400, prompt);
      const attachments = [...prompt.images, ...prompt.files];
      // Each file goes to the machine before the prompt, also over SSH,
      // which can outlast Bun's 10 s limit for a request without traffic.
      if (attachments.length) server.timeout(req, 0);
      let saved: string[];
      try {
        saved = await Promise.all(
          attachments.map(async ({ name, bytes }) =>
            (await machine.run(["agent", "save", pane, name], bytes)).trim(),
          ),
        );
      } catch (err) {
        return errorResponse(502, message(err));
      }
      // The harness takes the images apart from the text, which keeps
      // their placeholders. A file's path takes its placeholder's place.
      const images = saved.slice(0, prompt.images.length);
      const text = promptParts(
        prompt.text,
        images.length,
        saved.slice(images.length),
      )
        .map((part) =>
          "text" in part
            ? part.text
            : placeholder({ kind: "Image", n: part.image + 1 }),
        )
        .join("");
      return call({
        type: "prompt",
        ...made,
        text,
        images,
        mode: body.mode ?? "queue",
      });
    }
    case "stop":
      // The answer holds the prompts that the queue held, for the box.
      return call({ type: "interrupt", ...made });
    case "dequeue":
      return call({ type: "dequeue", prompt: body?.prompt });
    case "answer":
      // The form names the request by its ID, as the view's call ID. The
      // runner checks the answers against the request's questions.
      return call({
        type: "answer",
        request: body?.callId,
        ...(body?.chat === true ? { chat: true } : { answers: body?.answers }),
      });
    case "read":
      // The page names the turns that it showed, so it never marks a newer one.
      if (!Number.isInteger(body?.turns)) {
        return errorResponse(
          400,
          "read needs the turn count that the page shows",
        );
      }
      return call({ type: "read", turns: body.turns });
    case "close":
      return call({ type: "close" });
    case "rename": {
      const name = nameOf(body?.name);
      if (!name) return errorResponse(400, NAME_ERROR);
      return call({ type: "set", name });
    }
    case "move": {
      let workspace: Workspace | undefined;
      try {
        workspace = (await machineWorkspaces(machine)).find(
          (w) => w.id === body?.workspace,
        );
      } catch (err) {
        return errorResponse(502, message(err));
      }
      if (!workspace) return errorResponse(404, "no such workspace");
      const { id, name, folder } = workspace;
      return call({ type: "set", workspace: { id, name, folder } });
    }
    case "restart":
      // The stop waits up to 5 s, and the harness's start longer.
      server.timeout(req, 0);
      return reopenRunner(
        "restart",
        found.agent.herdr,
        found.target,
        machine,
        store,
        save,
      );
    case "cleanup": {
      if (!codexOptions(store)) return errorResponse(409, SUMMARIES_OFF);
      if (!cleaner.watch(found.target, found.agent)) {
        return errorResponse(409, `${pane} already cleans up`);
      }
      // Into the queue, so a running turn ends first.
      const sent = await call({
        type: "prompt",
        text: "/cleanup",
        images: [],
        mode: "queue",
      });
      if (!sent.ok) cleaner.cancel(found.target.id, pane);
      return sent;
    }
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
 * Sends the request, with an ID and its time unless it has them, and
 * answers with the runner's answer: 400 for a bad request, 409 for another
 * refusal, and 502 when the machine did not answer. A runner that is too
 * old for the request, or that did not answer, gets `offerRestart`'s offer.
 */
async function callRunner(
  machine: MachineClient,
  id: string,
  request: Record<string, unknown>,
  offerRestart: (reason: string) => void,
): Promise<Response> {
  let answer: RunnerAnswer;
  try {
    answer = await machine.call(id, {
      id: crypto.randomUUID(),
      at: Date.now(),
      ...request,
    });
  } catch (err) {
    offerRestart("Its runner did not answer.");
    return errorResponse(502, `${message(err)}\n\n${RESTART_HINT}`);
  }
  if (answer.ok) return Response.json(answer);
  if (answer.error === "unknown_request") {
    offerRestart("Its runner is too old for an action.");
    return errorResponse(
      409,
      `The agent's runner is older than this action. ${RESTART_HINT}`,
    );
  }
  // The first answer of any dashboard wins, and the harness can take a
  // request back.
  const text =
    answer.error === "request_gone"
      ? "The request is gone: another dashboard answered it, or the agent took it back."
      : `${answer.message ?? answer.error}`;
  return errorResponse(answer.error === "bad_request" ? 400 : 409, text);
}

const RESTART_HINT =
  "Restart the agent, with restart in the palette, to run it with the current code.";

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
