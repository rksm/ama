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
// A harness switch sends the runner's request harness with a profile of
// config.yaml, a model, and an effort from that profile's program
// (pickedProfile). GET harness answers what its confirmation names, through
// the request's preview, which changes nothing. POST harness switches, or
// with "Compact first" has the agent's own harness compact, and harness.ts
// switches once that turn has ended (BRIEF.org, "The harness switch").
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

import { existsSync } from "node:fs";
import { newestOffset } from "../conversation/chain.ts";
import {
  EditRefused,
  tryWriteEditedCopy,
} from "../conversation/edited-copy.ts";
import { rewindRanges } from "../conversation/entries.ts";
import type { MergeSource } from "../conversation/marker.ts";
import { draftQuestion } from "../conversation/merge.ts";
import { onMachine } from "../conversation/query.ts";
import { READ_TIMEOUT_MS } from "../conversation/read.ts";
import { PERMISSION_MODES, switchedMode } from "../runner/profiles.ts";
import {
  type AgentRecord,
  type Chain,
  type Conversation,
  chainOf,
  type Harness,
  type QueuedPrompt,
  type Workspace,
} from "../runner/record.ts";
import { errorMessage } from "../shared/errors.ts";
import { agentId } from "../shared/ids.ts";
import { sideError } from "../shared/side.ts";
import { placeholder } from "../view/attachments.ts";
import {
  clampKeepWarmUntil,
  keepWarmLimitError,
  keepWarmUnsupportedReason,
} from "../view/keep-warm.ts";
import {
  type MergeAnswer,
  type MergeBody,
  type MergeDraft,
  type MergePlan,
  mergeBodyError,
} from "../view/merge.ts";
import { isTeamEdit } from "../view/team-settings.ts";
import { canMarkUnread, isUnread, splitName } from "../view/view.ts";
import {
  type AgentPath,
  type ClosePlan,
  cancelWait,
  findAgent,
  findFolder,
  isFolder,
  isLabel,
  MAX_LABEL_LENGTH,
} from "./actions.ts";
import {
  type FamilyDeps,
  type FamilyTurns,
  lineSplit,
  readFamily,
} from "./branches.ts";
import { checkAction, errorResponse } from "./checks.ts";
import type { Cleaner } from "./cleanup.ts";
import type { ClosedList } from "./closed.ts";
import type { ConversationReader } from "./conversation.ts";
import {
  COMPACTS,
  type Pending,
  type Switcher,
  type SwitchPlan,
} from "./harness.ts";
import {
  type MachineClient,
  type RunnerAnswer,
  type Target,
  Unreachable,
} from "./machine.ts";
import { metaWorktreeGoes } from "./meta.ts";
import { pickedModel, pickedProfile, switchable } from "./models.ts";
import type { ProgramAsker } from "./programs.ts";
import { promptParts, readPrompt } from "./prompt.ts";
import { codexOptions, SUMMARIES_OFF } from "./refresh.ts";
import { forkRunner, reopenRunner } from "./resume.ts";
import { inScratchFolder } from "./scratch.ts";
import { resumable, ID as SESSION_ID, type SessionLister } from "./sessions.ts";
import { runnerProfile } from "./start.ts";
import type { AgentView, Store } from "./state.ts";
import { machineWorkspaces, NAME_ERROR, nameOf } from "./workspaces.ts";

const ACTIONS = new Set([
  "prompt",
  "stop",
  "dequeue",
  "steer-queue",
  "team",
  "answer",
  "read",
  "unread",
  "close",
  "cleanup",
  "restart",
  "cd",
  "clear",
  "rename",
  "move",
  "rewind",
  "resume",
  "edit",
  "fork",
  "side",
  "keep-warm",
  "model",
  "mode",
  "harness",
  "cancel-cleanup",
  "cancel-switch",
  "cancel-wait",
  "merge",
  "merge-draft",
]);

/** How long a rewind waits for a working agent to end its turn. */
const STOP_WAIT_MS = 10_000;

/** The harnesses whose runner supports rewind. */
const REWINDS = new Set(["claude", "codex", "pi", "antigravity", "fake"]);

/** Answers the route of an agent's action. The caller has checked the request's Host. */
export async function runnerRoute(
  req: Request,
  server: { timeout(req: Request, seconds: number): void },
  path: AgentPath,
  store: Store,
  targets: Target[],
  machines: Map<string, MachineClient>,
  cleaner: Cleaner,
  switcher: Switcher,
  reader: Pick<ConversationReader, "lineEntries" | "newestPage" | "olderPage">,
  closed: ClosedList,
  list: SessionLister,
  ask: ProgramAsker,
  familyTurns: FamilyTurns = new Map(),
): Promise<Response> {
  if (!ACTIONS.has(path.action)) return errorResponse(404, "no such action");
  const found = findAgent(path, store, targets);
  const runner = found?.agent.record.runner;
  if (!found || !runner) return errorResponse(404, "no such agent");
  if (path.action === "close" && req.method === "GET") {
    const { record, summary } = found.agent;
    const waits = runner.waits?.length ?? 0;
    const { metaRepo, scratchDir } = store.getConfig();
    const { ssh } = found.target;
    const folder = { id: record.id, cwd: record.cwd ?? "" };
    const plan: ClosePlan = {
      agent: record.harness ?? null,
      session: record.conversation?.value ?? null,
      agentId: record.id,
      name: record.name ?? null,
      work: summary?.summary.work ?? null,
      workspaceLabel: store.labels(found.target.id, record).workspace,
      waits,
      // As removeScratchFolder and removeMetaWorktree decide at the close.
      waitsEnd:
        waits > 0 &&
        ((inScratchFolder(scratchDir, folder, ssh) &&
          (ssh !== null || existsSync(folder.cwd))) ||
          (ssh === null &&
            !!metaRepo &&
            (await metaWorktreeGoes(metaRepo, folder, process.env).catch(
              () => false,
            )))),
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
  const offerRestart = (reason: string | null) =>
    store.offerRestart(found.target.id, found.agent.record, reason);
  /** The harness request's preview, which needs no ID and changes nothing. */
  const preview = (request: Record<string, unknown>) =>
    callRunner(machine, path.pane, { ...request, preview: true }, offerRestart);
  if (path.action === "harness" && req.method === "GET") {
    // The program's list and the runner's read of the transcripts can
    // outlast Bun's 10 s limit for a request without traffic.
    server.timeout(req, 0);
    const query = Object.fromEntries(new URL(req.url).searchParams);
    const { record } = found.agent;
    const built = await harnessRequest(
      query,
      record.conversation?.value,
      found.target,
      found.agent,
      store,
      ask,
    );
    if (built instanceof Response) return built;
    const { window } = built;
    const previewed = await preview(built.request);
    const answer = await previewed.json();
    const estimate: number | null = previewed.ok ? answer.estimate : null;
    const plan: SwitchPlan = {
      counts: previewed.ok ? answer.counts : null,
      estimate,
      window,
      tooLarge: estimate !== null && window !== null && estimate > 0.9 * window,
      canCompact: COMPACTS.has(harness),
      background: runner.background,
      permissionMode: switchedMode(
        built.request.profile.harness,
        runner.permissionMode,
        built.request.permissionMode,
      ),
      empty: previewed.ok && answer.empty === true,
      refused: previewed.ok ? null : answer.error,
    };
    return Response.json(plan);
  }
  if (
    (path.action === "merge" || path.action === "merge-draft") &&
    req.method === "GET"
  ) {
    // The runner reads the source's transcripts, and a draft asks the
    // source a side question, which can take minutes.
    server.timeout(req, 0);
    const source = await mergeSource(
      { store, closed, reader, turns: familyTurns },
      found.target,
      path.pane,
      new URL(req.url).searchParams.get("source"),
      req.signal,
    );
    if (source instanceof Response) return source;
    const planned = () =>
      preview({
        type: "merge",
        source: source.request,
        from: source.from,
        way: "turns",
      });
    if (path.action === "merge") {
      const previewed = await planned();
      if (!previewed.ok) return previewed;
      const { ok: _, ...plan } = await previewed.json();
      const { conversation: __, ...named } = source.request;
      return Response.json({
        source: { ...named, closed: source.closed },
        ...plan,
      } satisfies MergePlan);
    }
    if (!source.closed) {
      // The side question is a model call, and a GET from another site's
      // page, which checkAction keeps from the POST routes, reaches it too.
      const site = req.headers.get("sec-fetch-site");
      if (site !== null && site !== "same-origin")
        return errorResponse(403, "forbidden origin");
      const asked = await callRunner(
        machine,
        source.request.agent,
        {
          type: "side",
          question: draftQuestion(found.agent.record.name ?? path.pane),
          history: [],
        },
        () => {},
      );
      if (!asked.ok) return asked;
      const { answer } = await asked.json();
      return Response.json({ draft: answer, by: "side" } satisfies MergeDraft);
    }
    const previewed = await planned();
    if (!previewed.ok) return previewed;
    const { blocks } = (await previewed.json()) as MergePlan;
    const last = blocks.findLast((b) => b.kind === "reply");
    if (!last)
      return errorResponse(409, `${source.request.name} has no reply to merge`);
    return Response.json({
      draft: last.text,
      by: "last-reply",
    } satisfies MergeDraft);
  }
  const rejected = checkAction(req);
  if (rejected) return rejected;
  const { pane } = path;
  if (path.action === "cancel-cleanup") {
    cleaner.cancel(found.target.id, pane);
    return Response.json({ ok: true });
  }
  if (path.action === "cancel-switch") {
    switcher.cancel(found.target, found.agent);
    return Response.json({ ok: true });
  }
  if (path.action === "cancel-wait")
    return cancelWait(
      found.agent.record,
      machine,
      await req.json().catch(() => null),
    );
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
      offerRestart,
    );
  const body = await req.json().catch(() => ({}));
  if (path.action === "team") {
    if (!isTeamEdit(body))
      return errorResponse(400, "Invalid worker, topic or evidence link");
    const team = found.agent.team ?? [];
    const members =
      body.action === "rename"
        ? team.filter((m) => m.topic === body.from).map((m) => m.id)
        : [];
    if (body.action === "rename") {
      if (!members.length)
        return errorResponse(409, "This topic no longer exists");
    } else {
      const current = team.find((m) => m.id === body.id);
      if (body.action === "add") {
        const [label, id] = splitName(body.id) ?? [];
        const target = targets.find((t) => t.label === label);
        const worker = target && id && store.record(target.id, id);
        if (
          !worker ||
          worker.runner.parent ||
          worker.runner.branch ||
          worker === found.agent.record
        )
          return errorResponse(
            400,
            "Choose another open independent agent by machine:ID",
          );
        if (current) return errorResponse(409, "Already a member");
      } else if (
        !current ||
        (body.action === "remove" && !current.linked) ||
        (body.action === "dismiss" && current.followUp?.block !== body.block)
      )
        return errorResponse(409, "The worker or report has changed");
    }
    try {
      const meta = JSON.parse(
        await machine.run(
          ["agent", "meta", "set", pane],
          JSON.stringify({ action: "team", change: body, members }),
        ),
      );
      store.applyAgentMeta(found.target.id, pane, meta);
      return Response.json({});
    } catch (err) {
      return errorResponse(502, errorMessage(err));
    }
  }
  // The page's ID and time of a prompt or a stop, unless it sent none.
  const made = {
    ...(body?.id !== undefined && { id: body.id }),
    ...(body?.at !== undefined && { at: body.at }),
  };

  /**
   * "Compact first": the runner's checks of the switch, the seq before the
   * prompt "/compact", the prompt, and then the Switcher's wait.
   */
  const compactFirst = async (slot: Pending): Promise<Response> => {
    const built = await harnessRequest(
      body,
      body?.conversation,
      found.target,
      found.agent,
      store,
      ask,
    );
    if (built instanceof Response) return built;
    if (!COMPACTS.has(harness)) {
      return errorResponse(
        409,
        `${harness} does not compact through its runner: switch without compacting`,
      );
    }
    // The runner's refusals, such as a turn that runs, before the compaction.
    const checked = await preview(built.request);
    if (!checked.ok) return checked;
    // The seq right before the prompt, so that only the end of a later
    // turn starts the switch.
    let seq: number;
    try {
      const got = await machine.call(pane, { type: "get" });
      seq = (got.record as { seq: number }).seq;
    } catch (err) {
      return errorResponse(502, errorMessage(err));
    }
    if (!switcher.holds(slot)) return errorResponse(409, CANCELLED);
    const id = (type: string) =>
      made.id === undefined ? crypto.randomUUID() : `${made.id} ${type}`;
    const prompt = id("prompt");
    const sent = await call({
      id: prompt,
      type: "prompt",
      text: "/compact",
      images: [],
      mode: "queue",
    });
    if (!sent.ok) return sent;
    const next = { ...built.request, id: id("harness") };
    if (!switcher.wait(slot, { prompt, seq, harness: next })) {
      return errorResponse(409, CANCELLED);
    }
    return Response.json({ ok: true, compacting: true });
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
    case "stop": {
      // A stop ends the compaction that a harness switch waits for, and the
      // switch. One that runs already keeps its result.
      const phase = switcher.of(found.target, found.agent)?.phase;
      if (phase === "starting" || phase === "compacting") {
        switcher.cancel(found.target, found.agent);
      }
      // The runner answers after the harness's interrupt, which can take up
      // to its 10 s limit, as long as Bun waits for a request without traffic.
      server.timeout(req, 0);
      const wasWorking = found.agent.record.status === "working";
      const hasConversation = Boolean(found.agent.record.conversation);
      const stopped = await call({ type: "interrupt", ...made });
      if (!stopped.ok) return stopped;
      const { prompts } = (await stopped.json()) as { prompts: QueuedPrompt[] };
      if (!wasWorking || !hasConversation || !REWINDS.has(harness)) {
        return Response.json({ ok: true, prompts });
      }
      // Wait for the turn to settle so the transcript and record reflect the
      // interrupted turn before checking whether the agent replied.
      const fresh = await turnEnded(machine, pane);
      if (
        !fresh?.conversation ||
        fresh.conversation.rewind ||
        fresh.requests.length > 0 ||
        fresh.queue.length > 0
      ) {
        return Response.json({ ok: true, prompts });
      }
      const rewound = await rewindIfUnreplied(
        fresh,
        found.target.ssh,
        reader,
        call,
      );
      return Response.json({ ok: true, prompts, ...rewound });
    }
    case "dequeue": {
      const dequeued = await call({ type: "dequeue", prompt: body?.prompt });
      // Without its compaction, no harness switch.
      const pending = switcher.of(found.target, found.agent);
      if (
        dequeued.ok &&
        pending?.phase === "compacting" &&
        pending.prompt === body?.prompt
      ) {
        switcher.cancel(found.target, found.agent);
      }
      return dequeued;
    }
    case "steer-queue":
      // Steering several queued prompts can run several adapter calls.
      server.timeout(req, 0);
      return call({ type: "steer-queue", ...made });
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
      if (body?.forget !== true) return call({ type: "close" });
      // Forgotten, the agent leaves no entry in the closed list, on any
      // dashboard (the watch's agent-gone). The close and the wait for the
      // runner's end can outlast Bun's 10 s limit.
      server.timeout(req, 0);
      try {
        await machine.run(["agent", "close", "--forget", pane]);
      } catch (err) {
        return errorResponse(502, errorMessage(err));
      }
      return Response.json({ ok: true });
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
    case "harness": {
      const pending = switcher.of(found.target, found.agent);
      if (pending?.phase === "failed") {
        // A new switch drops the reason of one that failed.
        switcher.cancel(found.target, found.agent);
      } else if (pending) {
        // The page's resend of Compact first answers as the first time.
        return body?.compact === true &&
          pending.request !== null &&
          pending.request === made.id
          ? Response.json({ ok: true, compacting: true })
          : errorResponse(
              409,
              "another harness switch of the agent runs, or waits for the agent's compaction",
            );
      }
      // The program's list, the runner's read of the transcripts, and the
      // start of the next harness can take as long as a start.
      server.timeout(req, 0);
      if (body?.compact !== true) {
        const built = await harnessRequest(
          body,
          body?.conversation,
          found.target,
          found.agent,
          store,
          ask,
        );
        return built instanceof Response ? built : call(built.request);
      }
      // Holds the agent from here on, so that no second switch starts.
      const slot = switcher.start(
        found.target,
        found.agent,
        typeof made.id === "string" ? made.id : null,
      );
      try {
        return await compactFirst(slot);
      } finally {
        switcher.release(slot);
      }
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
      const place = await newestOffset(record, found.target.ssh, at);
      if (place && "ranIn" in place)
        return errorResponse(
          409,
          `that prompt ran in ${place.ranIn}, before a harness switch: a rewind goes back only to a prompt since the newest switch`,
        );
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
        const sessions = await list(program, found.target, cwd, listed.run, {
          machine,
          agentId: pane,
        });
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
        // The copy is of the newest stint's transcript, at its own offset.
        const place = await newestOffset(record, found.target.ssh, edit.at);
        if (place && "ranIn" in place)
          throw new EditRefused(
            `that entry ran in ${place.ranIn}, before a harness switch: an edit changes only an entry since the newest switch`,
          );
        if (!place)
          throw new EditRefused("the conversation holds no entry there");
        if (own.agent === "antigravity") {
          if (own.rewind) {
            throw new EditRefused(
              "the agent went back to a prompt: send a prompt before editing",
            );
          }
          const result = JSON.parse(
            await machine.run(
              ["agent", "edit-copy"],
              JSON.stringify({
                configDir: own.configDir,
                session: own.value,
                at: place.at,
                n: edit.n,
                text: edit.text,
              }),
            ),
          ) as {
            ok: boolean;
            session?: string;
            refused?: boolean;
            error?: string;
          };
          if (!result.ok || !result.session) {
            const msg =
              result.error ??
              (result.refused ? "edit refused" : "edit copy failed");
            throw result.refused ? new EditRefused(msg) : new Error(msg);
          }
          copy = result.session;
        } else {
          const edited = await onMachine(
            found.target.ssh,
            "edit-copy",
            {
              conversation: own,
              edit: { at: place.at, n: edit.n, text: edit.text },
            },
            () =>
              tryWriteEditedCopy(record, null, {
                ...edit,
                at: place.at,
              }),
            undefined,
            4 * READ_TIMEOUT_MS,
          );
          if (!edited.ok) throw new EditRefused(edited.error);
          copy = edited.session;
        }
      } catch (err) {
        return errorResponse(
          err instanceof EditRefused ? 409 : 502,
          errorMessage(err),
        );
      }
      // The copy holds the imported part and its marker too.
      const switched = await call(switchTo(own, copy, chainOf(own)));
      if (
        own.agent === "antigravity" &&
        (switched.status === 400 || switched.status === 409)
      ) {
        await machine
          .run(
            ["agent", "edit-copy"],
            JSON.stringify({
              drop: true,
              configDir: own.configDir,
              session: copy,
            }),
          )
          .catch(() => {});
      }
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
      // A block of the source, which the branch keeps up to its turn's end.
      const at = body?.at ?? null;
      if (at !== null && !(Number.isSafeInteger(at) && at >= 0)) {
        return errorResponse(400, "at must be the byte offset of an entry");
      }
      // The request's ID seeds the new agent's ID, so a fork that is sent
      // twice starts one agent.
      const id = agentId(name ?? "", { seed: String(made.id ?? "") });
      const forked = await forkRunner(
        found.agent.record,
        name?.trim() || null,
        at,
        found.target,
        machine,
        store,
        id,
        body?.allowEnvrc === true,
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
        found.target,
        machine,
        store,
        undefined,
        body?.allowEnvrc === true,
      );
    case "clear": {
      const conversation = found.agent.record.conversation?.value;
      if (!conversation) {
        return errorResponse(409, "the agent names no conversation yet");
      }
      // A start of a new conversation can take a few seconds.
      server.timeout(req, 0);
      return call({ type: "clear", conversation });
    }
    case "cd": {
      const asked: unknown = body?.folder;
      if (!isFolder(asked)) {
        return errorResponse(
          400,
          "folder must be an absolute path, or ~ or a path that starts with ~/",
        );
      }
      // The move waits for the agent's turn to end.
      server.timeout(req, 0);
      let folder: string | null;
      try {
        folder = await findFolder(found.target, asked);
      } catch (err) {
        return errorResponse(502, errorMessage(err));
      }
      if (folder === null) {
        return errorResponse(
          409,
          `${found.target.label} has no folder ${asked}`,
        );
      }
      return reopenRunner(
        "cd",
        found.agent.record,
        found.target,
        machine,
        store,
        folder,
        body?.allowEnvrc === true,
      );
    }
    case "merge": {
      const error = mergeBodyError(body);
      if (error) return errorResponse(400, error);
      const merge = body as MergeBody;
      // The family's read and the runner's read of the source take a while.
      server.timeout(req, 0);
      const source = await mergeSource(
        { store, closed, reader, turns: familyTurns },
        found.target,
        pane,
        merge.source,
        req.signal,
      );
      if (source instanceof Response) return source;
      const sent = await call({
        type: "merge",
        source: source.request,
        from: source.from,
        way: merge.way,
        ...(merge.way === "message" && { text: merge.text }),
        ...(merge.way === "blocks" && { blocks: merge.blocks }),
        calls: merge.calls ?? true,
      });
      if (!sent.ok) return sent;
      const merged = await sent.json();
      let sourceClosed: boolean | undefined;
      if (merge.closeSource) {
        sourceClosed =
          source.closed ||
          (await callRunner(machine, merge.source, { type: "close" }, () => {}))
            .ok;
      }
      return Response.json({
        ok: true,
        merge: merged.merge,
        as: merged.as,
        // A prompt that waits names its place in the queue.
        queued: merged.queued !== undefined && merged.queued !== false,
        ...(sourceClosed !== undefined && { sourceClosed }),
      } satisfies MergeAnswer);
    }
    case "side": {
      const { question, history } = body ?? {};
      const error = sideError(question, history);
      if (error) return errorResponse(400, error);
      // The harness's answer can take minutes.
      server.timeout(req, 0);
      return call({ type: "side", question, history });
    }
    case "keep-warm": {
      const until = body?.until;
      if (until === null) return call({ type: "keep-warm", until: null });
      const { harness, runner } = found.agent.record;
      const reason = keepWarmUnsupportedReason(
        harness,
        found.agent.model?.model ?? runner.model,
      );
      if (reason) return errorResponse(400, reason);
      if (
        typeof until !== "number" ||
        !Number.isFinite(until) ||
        !Number.isInteger(until)
      ) {
        return errorResponse(400, "keep-warm needs until as epoch ms or null");
      }
      const now = Date.now();
      if (until <= now) {
        return errorResponse(400, "keep-warm deadline has passed");
      }
      const clamped = clampKeepWarmUntil(until, now, harness);
      if (clamped === null) {
        return errorResponse(400, keepWarmLimitError(harness));
      }
      return call({ type: "keep-warm", until: clamped });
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
 * The source of a merge into the agent `targetId`, an agent of its family,
 * open or closed, and `from`, where the source's next turn starts in its
 * page transcript, after where its line left the target's (lineSplit), or
 * null when it has no further turn. The runner starts after the last merge
 * from the source, when that ended later. Answers the refusal otherwise.
 */
async function mergeSource(
  deps: FamilyDeps,
  target: Target,
  targetId: string,
  id: string | null,
  signal: AbortSignal,
): Promise<
  | {
      request: MergeSource & { conversation: Conversation };
      closed: boolean;
      from: number | null;
    }
  | Response
> {
  if (!id) return errorResponse(400, "source names no agent");
  if (id === targetId)
    return errorResponse(400, "an agent merges nothing of its own");
  // A merge splits the lines as the transcripts hold them now.
  const family = await readFamily(deps, target, targetId, signal, true);
  const split = family && lineSplit(family, id, targetId);
  const record = family?.lines.get(id)?.member?.record;
  if (!split || !record)
    return errorResponse(404, `no agent ${id} in ${targetId}'s family`);
  // The record's whole conversation, as forkRunner reads it.
  const conversation = record.conversation as Conversation | undefined;
  if (!conversation) return errorResponse(409, `${id} names no conversation`);
  return {
    request: {
      agent: record.id,
      name: record.name ?? record.id,
      harness: record.harness ?? conversation.agent,
      model: record.runner.model,
      conversation,
    },
    closed: record.runner.closed !== null,
    from: split.from,
  };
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
 * config folder, with the chain of a copy of the agent's conversation, or
 * none for another conversation. A rewind that the old conversation kept
 * does not go with it.
 */
function switchTo(
  own: Conversation,
  value: string,
  chain: Chain = {},
): Record<string, unknown> {
  const { source, agent, kind, configDir } = own;
  return {
    type: "switch",
    conversation: own.value,
    to: { source, agent, kind, value, configDir, ...chain },
  };
}

/**
 * The runner's request harness for the profile, the model, and the effort
 * that `body` names (pickedProfile), with the profile as config.yaml has it
 * now and its permission mode, and the next model's window; or the error
 * answer.
 */
async function harnessRequest(
  body: Record<string, unknown> | undefined,
  conversation: unknown,
  target: Target,
  agent: AgentView,
  store: Store,
  ask: ProgramAsker,
): Promise<
  | {
      request: Record<string, unknown> & {
        type: "harness";
        profile: ReturnType<typeof runnerProfile>;
        permissionMode: string | null;
      };
      window: number | null;
    }
  | Response
> {
  let picked: Awaited<ReturnType<typeof pickedProfile>>;
  try {
    picked = await pickedProfile(body, target, agent, store, ask);
  } catch (err) {
    return errorResponse(502, errorMessage(err));
  }
  if (picked instanceof Response) return picked;
  const { name, profile, model, effort, window } = picked;
  const request = {
    type: "harness" as const,
    conversation,
    profile: runnerProfile(name, profile),
    model,
    effort,
    permissionMode: profile.permissionMode,
  };
  return { request, window };
}

/** Waits until the runner says that the agent's turn ended, for up to STOP_WAIT_MS. */
async function turnEnded(
  machine: MachineClient,
  id: string,
): Promise<AgentRecord | null> {
  for (const end = Date.now() + STOP_WAIT_MS; Date.now() < end; ) {
    const answer = await machine.call(id, { type: "get" }).catch(() => null);
    const record = answer?.ok
      ? (answer.record as AgentRecord | undefined)
      : undefined;
    if (record?.activity !== "working") return record ?? null;
    await Bun.sleep(100);
  }
  return null;
}

/**
 * Rewinds the last active prompt without restoring files if the agent has not
 * produced a reply, tool call, result, large entry, or non-interrupt divider
 * since that prompt.
 */
async function rewindIfUnreplied(
  record: AgentRecord,
  ssh: Target["ssh"],
  reader: Pick<ConversationReader, "lineEntries" | "newestPage">,
  call: (request: Record<string, unknown>) => Promise<Response>,
): Promise<{
  rewound?: {
    at: number;
    text: string;
    images: string[];
    missingImages: number;
  };
  rewindError?: string;
}> {
  const conversation = record.conversation;
  if (!conversation) return {};
  const page = await reader.newestPage({ conversation }, ssh).catch(() => null);
  if (!page) return {};
  const ranges = rewindRanges(page.entries);
  const active = page.entries.filter(
    (e) =>
      e.kind !== "rewind" && !ranges.some((r) => r.after < e.at && e.at < r.at),
  );
  const promptAt = active.findLastIndex(
    (e) =>
      e.kind === "prompt" || (e.kind === "divider" && e.merge?.as === "prompt"),
  );
  if (promptAt === -1) return {};
  const prompt = active[promptAt];
  // A merge as a prompt stays: its text without its marker would go back
  // into the prompt box as a plain prompt.
  if (prompt?.kind !== "prompt" || !prompt.id || prompt.absorbed) return {};
  // A steered Codex prompt shares its turn ID with the prompt that started
  // the turn, also a merge as a prompt; rewinding to that ID would also drop
  // the earlier prompt.
  if (
    active
      .slice(0, promptAt)
      .some(
        (e) =>
          (e.kind === "prompt" ||
            (e.kind === "divider" && e.merge?.as === "prompt")) &&
          e.id === prompt.id,
      )
  ) {
    return {};
  }
  const replied = active
    .slice(promptAt + 1)
    .some(
      (e) =>
        e.kind === "reply" ||
        e.kind === "call" ||
        e.kind === "result" ||
        e.kind === "large" ||
        (e.kind === "divider" && e.label !== "Interrupted"),
    );
  if (replied) return {};
  let full = prompt;
  if (prompt.imageLine) {
    const loaded = await reader
      .lineEntries(
        { conversation },
        ssh,
        prompt.at,
        undefined,
        prompt.imageLine.at,
      )
      .catch(() => null);
    const foundPrompt = loaded?.find((e) => e.kind === "prompt");
    if (foundPrompt?.kind === "prompt") full = foundPrompt;
  }
  const images = full.images.flatMap((image) => image.data ?? []);
  const expected = prompt.imageLine?.count ?? full.images.length;
  const missingImages = Math.max(0, expected - images.length);
  const rewound = await call({
    type: "rewind",
    conversation: conversation.value,
    prompt: prompt.id,
    files: false,
  });
  if (!rewound.ok) {
    const { error } = (await rewound.json().catch(() => ({}))) as {
      error?: string;
    };
    return { rewindError: error ?? "rewind failed" };
  }
  return {
    rewound: {
      at: prompt.at,
      text: full.text.trim(),
      images,
      missingImages,
    },
  };
}

const CANCELLED = "a stop or a cancel ended the harness switch";

const RESTART_HINT =
  "Restart the agent, with restart in the palette, to run it with the current code.";
