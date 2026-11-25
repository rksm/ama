// The agent routes. Each sends one request to the agent's runner through
// its machine's client (machine.ts). BRIEF.org, "The dashboard server"
// and "The runner's requests", is the design.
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
// The model switch sends set with a model and effort from the program's own
// list (models.ts). GET mode lists the permission modes of the agent's
// harness, and POST mode sends set with the picked one.
//
// Rewind sends the runner's rewind with the harness's ID of the prompt at
// the page's byte offset, which the transcript's parsers give. A working
// agent stops its turn first, as the Rewind dialog says. The prompt's text
// goes back to the page's prompt box, and so do the prompts that the stop
// took out of the queue, as for a stop.
//
// The resume list's pick and the edit's copy send switch, which continues
// the other conversation in the same agent. A switch onto a conversation
// that another open agent holds fails with that agent's name. Fork starts a
// new agent on a copy of the conversation (resume.ts).
//
// Restart stops the runner, also one that hangs, and resumes the agent with
// the current code (resume.ts). The row offers it once the runner refused a
// request as unknown, since it is older than the dashboard, or did not
// answer (BRIEF.org, "Versions").
//
// A request that changes something carries an ID and the time it was made,
// and the runner runs it once per ID. The page makes them for a prompt and
// a stop and keeps them for its retry, so a retry after a broken connection
// gets the first answer. The server makes them for the rest, whose repeat
// changes nothing more.

import { EditRefused, writeEditedCopy } from "../conversation/edited-copy.ts";
import { PERMISSION_MODES } from "../runner/profiles.ts";
import type {
  Conversation,
  Harness,
  QueuedPrompt,
  Workspace,
} from "../runner/record.ts";
import { errorMessage } from "../shared/errors.ts";
import { agentId } from "../shared/ids.ts";
import { sideError } from "../shared/side.ts";
import { placeholder } from "../view/attachments.ts";
import { canMarkUnread, isUnread } from "../view/view.ts";
import {
  type AgentPath,
  type ClosePlan,
  findAgent,
  isLabel,
  MAX_LABEL_LENGTH,
} from "./actions.ts";
import { checkAction, errorResponse } from "./checks.ts";
import type { Cleaner } from "./cleanup.ts";
import type { ConversationReader } from "./conversation.ts";
import {
  type MachineClient,
  type RunnerAnswer,
  type Target,
  Unreachable,
} from "./machine.ts";
import { pickedModel, switchable } from "./models.ts";
import type { ProgramAsker } from "./programs.ts";
import { promptParts, readPrompt } from "./prompt.ts";
import { codexOptions, SUMMARIES_OFF } from "./refresh.ts";
import { forkRunner, reopenRunner } from "./resume.ts";
import { resumable, ID as SESSION_ID, type SessionLister } from "./sessions.ts";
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
  "rewind",
  "resume",
  "edit",
  "fork",
  "side",
  "model",
  "mode",
  "cancel-cleanup",
]);

/** How long a rewind waits for a working agent to end its turn. */
const STOP_WAIT_MS = 10_000;

/** Answers the route of an agent's action. The caller has checked the request's Host. */
export async function runnerRoute(
  req: Request,
  server: { timeout(req: Request, seconds: number): void },
  path: AgentPath,
  store: Store,
  targets: Target[],
  machines: Map<string, MachineClient>,
  cleaner: Cleaner,
  save: () => void,
  reader: Pick<ConversationReader, "lineEntries">,
  list: SessionLister,
  ask: ProgramAsker,
): Promise<Response> {
  if (!ACTIONS.has(path.action)) return errorResponse(404, "no such action");
  const found = findAgent(path, store, targets);
  const runner = found?.agent.record.runner;
  if (!found || !runner) return errorResponse(404, "no such agent");
  if (path.action === "close" && req.method === "GET") {
    const { record, summary } = found.agent;
    const plan: ClosePlan = {
      agent: record.harness ?? null,
      session: record.conversation?.value ?? null,
      agentId: record.id,
      name: record.name ?? null,
      work: summary?.summary.work ?? null,
      workspaceLabel: store.labels(found.target.id, record).workspace,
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
      return errorResponse(502, errorMessage(err));
    }
  }
  const harness = found.agent.record.harness as Harness;
  const modes = PERMISSION_MODES[harness];
  if (path.action === "mode" && req.method === "GET") {
    if (!modes) {
      return errorResponse(409, `${harness} has no permission modes`);
    }
    return Response.json({ current: runner.permissionMode, ...modes });
  }
  const rejected = checkAction(req);
  if (rejected) return rejected;
  const { pane } = path;
  if (path.action === "cancel-cleanup") {
    cleaner.cancel(found.target.id, pane);
    return Response.json({ ok: true });
  }
  // Each call that the page's request makes runs once per page ID, also
  // when the page sends the request again (postJson in agent-panel.ts). Its
  // time is the call's: a rewind's `at` names a prompt.
  const call = (request: Record<string, unknown>) =>
    callRunner(
      machine,
      pane,
      made.id === undefined
        ? request
        : { id: `${made.id} ${request.type}`, ...request },
      (reason) =>
        store.offerRestart(found.target.id, found.agent.record, reason),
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
        return errorResponse(502, errorMessage(err));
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
      // The runner answers after the harness's interrupt, which can take up
      // to its 10 s limit, as long as Bun waits for a request without traffic.
      server.timeout(req, 0);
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
        return errorResponse(502, errorMessage(err));
      }
      if (!workspace) return errorResponse(404, "no such workspace");
      const { id, name, folder } = workspace;
      return call({ type: "set", workspace: { id, name, folder } });
    }
    case "model": {
      const found = switchable(path, store, targets);
      if (found instanceof Response) return found;
      const { program, target, agent } = found;
      // A first list over SSH can outlast Bun's 10 s limit for a request without traffic.
      server.timeout(req, 0);
      let picked: Awaited<ReturnType<typeof pickedModel>>;
      try {
        picked = await pickedModel(body, program, target, agent, store, ask);
      } catch (err) {
        return errorResponse(502, errorMessage(err));
      }
      if (picked instanceof Response) return picked;
      return call({ type: "set", ...picked });
    }
    case "mode": {
      const mode = body?.mode;
      if (!modes?.modes.includes(mode)) {
        return errorResponse(
          400,
          modes
            ? `mode must be one of ${modes.modes.join(", ")}`
            : `${harness} has no permission modes`,
        );
      }
      return call({ type: "set", permissionMode: mode });
    }
    case "rewind": {
      const { at, files } = body ?? {};
      if (!Number.isSafeInteger(at) || at < 0 || typeof files !== "boolean") {
        return errorResponse(
          400,
          "at must be the byte offset of a prompt, and files true or false",
        );
      }
      const { record } = found.agent;
      const conversation = record.conversation?.value;
      const prompt = conversation
        ? (await reader.lineEntries(record, found.target.ssh, at))?.find(
            (e) => e.kind === "prompt",
          )
        : undefined;
      if (prompt?.kind !== "prompt" || !prompt.id) {
        return errorResponse(
          409,
          `the line at ${at} holds no prompt of the agent's conversation that its harness can go back to`,
        );
      }
      // The stop and the harness's rewind can take seconds.
      server.timeout(req, 0);
      let prompts: QueuedPrompt[] = [];
      if (record.status === "working" || record.status === "blocked") {
        const stopped = await call({ type: "interrupt" });
        if (!stopped.ok) return stopped;
        ({ prompts } = await stopped.json());
        await turnEnded(machine, pane);
      }
      const rewound = await call({
        type: "rewind",
        conversation,
        prompt: prompt.id,
        files,
      });
      // The prompts that the stop took out of the queue go to the box also
      // when the rewind fails.
      if (!rewound.ok) {
        const { error } = await rewound.json();
        return Response.json({ error, prompts }, { status: rewound.status });
      }
      return Response.json({ text: prompt.text.trim(), prompts, files });
    }
    case "resume": {
      const id = body?.session;
      if (typeof id !== "string" || !SESSION_ID.test(id)) {
        return errorResponse(400, "session must be the ID of a session");
      }
      const own = found.agent.record.conversation as Conversation | undefined;
      if (id === own?.value) {
        return errorResponse(409, "the agent runs this session already");
      }
      const listed = resumable(path, store, targets);
      if (listed instanceof Response) return listed;
      if (!own)
        return errorResponse(409, "the agent names no conversation yet");
      // A switch onto a conversation that does not exist would close the
      // agent, since its harness cannot start on it.
      server.timeout(req, 0);
      const { program, cwd } = listed;
      try {
        const sessions = await list(program, found.target, cwd, listed.run);
        if (!sessions.some((s) => s.id === id)) {
          return errorResponse(
            400,
            `${program} has no session ${id} in ${cwd}`,
          );
        }
      } catch (err) {
        return errorResponse(502, errorMessage(err));
      }
      const switched = await call(switchTo(own, id));
      return switched.ok ? Response.json({ session: id }) : switched;
    }
    case "edit": {
      const edit = readEdit(body);
      if (typeof edit === "string") return errorResponse(400, edit);
      const { record } = found.agent;
      const own = record.conversation as Conversation | undefined;
      if (!own || edit.session !== own.value) {
        return errorResponse(
          409,
          "the agent runs another conversation now; edit it on its fresh page",
        );
      }
      // A long transcript takes a while to copy, over SSH too.
      server.timeout(req, 0);
      let copy: string;
      try {
        copy = await writeEditedCopy(record, found.target.ssh, edit);
      } catch (err) {
        return errorResponse(
          err instanceof EditRefused ? 409 : 502,
          errorMessage(err),
        );
      }
      const switched = await call(switchTo(own, copy));
      return switched.ok ? Response.json({ session: copy }) : switched;
    }
    case "fork": {
      const name = body?.name;
      if (!isLabel(name)) {
        return errorResponse(
          400,
          `name must be at most ${MAX_LABEL_LENGTH} characters, without control characters`,
        );
      }
      // The answer waits for the new agent's first state.
      server.timeout(req, 0);
      // The first prompt of a fork that keeps a side chat (side.ts).
      const prompt = body?.prompt;
      if (
        prompt !== undefined &&
        (typeof prompt !== "string" ||
          !prompt.trim() ||
          prompt.length > MAX_TEXT)
      ) {
        return errorResponse(
          400,
          `prompt must hold up to ${MAX_TEXT} characters`,
        );
      }
      // The request's ID seeds the new agent's ID, so a fork that is sent
      // twice starts one agent.
      const id = agentId(name ?? "", { seed: String(made.id ?? "") });
      const forked = await forkRunner(
        found.agent.record,
        name?.trim() || null,
        found.target,
        machine,
        store,
        id,
      );
      if (!forked.ok || prompt === undefined) return forked;
      // Under an ID of the request, so that a fork sent twice sends it once.
      const sent = await callRunner(
        machine,
        id,
        {
          id: `${made.id ?? id} fork prompt`,
          type: "prompt",
          text: prompt,
          images: [],
          mode: "queue",
        },
        () => {},
      );
      if (sent.ok) return forked;
      const { error } = await sent.json();
      return errorResponse(
        sent.status,
        `The fork ${id} started, but its first prompt failed: ${error}`,
      );
    }
    case "restart":
      // The stop waits up to 5 s, and the harness's start longer.
      server.timeout(req, 0);
      return reopenRunner(
        "restart",
        found.agent.record,
        found.agent.summary !== null && !found.agent.outdated,
        found.target,
        machine,
        store,
        save,
      );
    case "side": {
      const { question, history } = body ?? {};
      const error = sideError(question, history);
      if (error) return errorResponse(400, error);
      // The harness's answer can take minutes.
      server.timeout(req, 0);
      return call({ type: "side", question, history });
    }
    case "cleanup": {
      if (!codexOptions(store)) return errorResponse(409, SUMMARIES_OFF);
      const request = typeof made.id === "string" ? made.id : null;
      if (!cleaner.watch(found.target, found.agent, request)) {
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
      `only an idle agent can be marked unread; this one is ${found.agent.record.status}`,
    );
  }
  return call({ type: "unread" });
}

/**
 * Sends the request, with an ID and its time unless it has them, and
 * answers with the runner's answer: 400 for a bad request, 409 for another
 * refusal, and 502 when the machine did not answer. A runner that is too
 * old for the request, or that did not answer, gets `offerRestart`'s offer,
 * and a good answer takes it back with null. A machine that SSH cannot
 * reach shows as offline, and a restart would not help.
 */
async function callRunner(
  machine: MachineClient,
  id: string,
  request: Record<string, unknown>,
  offerRestart: (reason: string | null) => void,
): Promise<Response> {
  let answer: RunnerAnswer;
  try {
    answer = await machine.call(id, {
      id: crypto.randomUUID(),
      at: Date.now(),
      ...request,
    });
  } catch (err) {
    if (err instanceof Unreachable)
      return errorResponse(502, errorMessage(err));
    offerRestart("Its runner did not answer.");
    return errorResponse(502, `${errorMessage(err)}\n\n${RESTART_HINT}`);
  }
  if (answer.ok) {
    offerRestart(null);
    return Response.json(answer);
  }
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

/** The longest text that an edit takes. */
const MAX_TEXT = 1024 * 1024;

/** The body of POST edit, or why it is no edit. */
function readEdit(
  body: unknown,
): { session: string; at: number; n: number; text: string } | string {
  const { session, at, n, text } = (body ?? {}) as Record<string, unknown>;
  if (
    typeof session !== "string" ||
    !Number.isSafeInteger(at) ||
    (at as number) < 0 ||
    !Number.isSafeInteger(n) ||
    (n as number) < 0 ||
    typeof text !== "string" ||
    !text.trim() ||
    text.length > MAX_TEXT
  ) {
    return `session, at, and n must name an entry, and text must hold up to ${MAX_TEXT} characters`;
  }
  return { session, at: at as number, n: n as number, text };
}

/**
 * The switch onto another conversation of the agent's harness, in the same
 * config folder. A rewind that the old conversation kept does not go with it.
 */
function switchTo(own: Conversation, value: string): Record<string, unknown> {
  const { source, agent, kind, configDir } = own;
  return {
    type: "switch",
    conversation: own.value,
    to: { source, agent, kind, value, configDir },
  };
}

/** Waits until the runner says that the agent's turn ended, for up to STOP_WAIT_MS. */
async function turnEnded(machine: MachineClient, id: string): Promise<void> {
  for (const end = Date.now() + STOP_WAIT_MS; Date.now() < end; ) {
    const answer = await machine.call(id, { type: "get" }).catch(() => null);
    const record = answer?.ok ? (answer.record as { activity?: string }) : null;
    if (record?.activity !== "working") return;
    await Bun.sleep(100);
  }
}

const RESTART_HINT =
  "Restart the agent, with restart in the palette, to run it with the current code.";
