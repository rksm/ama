// The adapter of Codex: one `codex app-server` per agent over stdio, with one
// thread. It speaks the app-server's JSON-RPC, which has no "jsonrpc" field,
// and turns the thread's events into the adapter's events. BRIEF.org, "The
// Codex adapter" and "Codex's app-server", hold the spec and protocol facts.

import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { codexLife } from "../conversation/cache.ts";
import { codexItems } from "../conversation/codex-writer.ts";
import type { Answer, Question } from "../conversation/question.ts";
import { source } from "../conversation/read.ts";
import { errorMessage } from "../shared/errors.ts";
import {
  extractMcpIssues,
  type LiveMcpServer,
  type McpAuthStatus,
  type McpConnectionStatus,
} from "../shared/mcp.ts";
import { SIDE_BOUNDARY, sideText } from "../shared/side.ts";
import { autocompactWindow } from "../view/compact-window.ts";
import {
  type Adapter,
  type AdapterOptions,
  type Attach,
  type HarnessRequest,
  inTime,
  MERGE_STEP_MS,
  type MergeHistory,
  type Prompt,
} from "./adapter.ts";
import { formQuestions } from "./mcp-form.ts";
import { materializeWithOmni, usesOmniSession } from "./omnisession.ts";
import type { ToolCall } from "./record.ts";
import { INSTRUCTIONS, skillsDir } from "./skills.ts";

/**
 * The permission modes of a Codex agent: Codex's own three presets, and its
 * plan mode, which is a collaboration mode that reads only. Each turn carries
 * its mode's approval policy and sandbox. An agent without a mode keeps the
 * policy and the sandbox that its thread had when the adapter opened it.
 */
export const CODEX_MODES = {
  "full-access": {
    approvalPolicy: "never",
    sandboxPolicy: { type: "dangerFullAccess" },
  },
  auto: {
    approvalPolicy: "on-request",
    sandboxPolicy: { type: "workspaceWrite" },
  },
  "read-only": {
    approvalPolicy: "on-request",
    sandboxPolicy: { type: "readOnly" },
  },
  plan: { approvalPolicy: "on-request", sandboxPolicy: { type: "readOnly" } },
} as const;

/** The mode that asks nothing, which a new agent gets by default. */
export const CODEX_ASKS_NOTHING = "full-access";

/** A side question that runs: its answer so far, and its end. */
interface Side {
  answer: string | null;
  /** Ends it, with an error or with its answer. */
  end: (error: string | null) => void;
}

/** A line of the app-server: a response, a server request, or a notification. */
interface Message {
  id?: number | string;
  method?: string;
  // biome-ignore lint/suspicious/noExplicitAny: the app-server's JSON, read by the fields that the adapter needs
  params?: any;
  // biome-ignore lint/suspicious/noExplicitAny: as above
  result?: any;
  error?: { message?: string };
}

/**
 * How long the adapter waits after a change of an MCP server's startup
 * before it reads the servers, so that one read covers the servers that
 * Codex starts together.
 */
const MCP_SETTLE_MS = 500;

/**
 * Starts the adapter. `turnEndWait` is how long a stop or an interrupt waits
 * for the running turn's end, shorter only in the tests.
 */
export async function startCodex(
  options: AdapterOptions,
  turnEndWait = 2000,
): Promise<Adapter> {
  const { onEvent, log, cwd, attach } = options;
  const history =
    options.from && "history" in options.from ? options.from.history : null;
  const from =
    options.from && "conversation" in options.from ? options.from : null;
  let { permissionMode } = options;
  checkMode(permissionMode);
  const codexHome =
    options.env.CODEX_HOME || join(options.env.HOME || homedir(), ".codex");
  const omniImport =
    history?.source && usesOmniSession(history.source.harness, "codex")
      ? await materializeWithOmni({
          target: "codex",
          history,
          source: history.source,
          cwd,
          command: options.command,
          args: options.args,
          env: options.env,
          targetConfigDir: codexHome,
          log,
        })
      : null;
  const argv = [options.command, ...options.args, "app-server"];
  const child = options.spawn({ argv, cwd, env: options.env, fixed: argv });

  // The IDs of this logic's requests. Codex answers whichever logic is
  // attached, so an answer to an earlier logic's request must find none
  // (E-codex, F8).
  const tag = crypto.randomUUID().slice(0, 8);
  let nextId = 1;
  const pending = new Map<
    string,
    // biome-ignore lint/suspicious/noExplicitAny: a result of the app-server
    { resolve: (result: any) => void; reject: (err: Error) => void }
  >();
  /** The side questions that run, by the ID of their ephemeral thread. */
  const sides = new Map<string, Side>();
  /**
   * The MCP sign-ins that wait for their end, by the server's name, with the
   * ID of their attempt once Codex named it.
   */
  const logins = new Set<{
    name: string;
    loginId?: string;
    end: (end: { ok: boolean; error?: string }) => void;
  }>();
  /** The next read of the MCP servers after a startup change, or null. */
  let mcpTimer: ReturnType<typeof setTimeout> | null = null;
  /** Set when the app-server's output ended, with the reason. */
  let ended: string | null = null;
  /** Whether the start is done, so that a failed start reports no exit. */
  let started = false;
  let threadId = from?.conversation.value ?? "";
  /** The running turn, or null. */
  let turnId: string | null = null;
  /** A model change during a turn applies only to the next turn. */
  let turnModel: string | null = null;
  /** The thread's billed input tokens at the last usage update, which grow with each model call. */
  let billed = 0;
  /**
   * A compaction runs as a turn of its own, which is no turn of the agent:
   * "asked" until it starts, then its turn's ID.
   */
  let compaction: string | null = null;
  /** The model and effort of the next turn. */
  let { model, effort, fast } = options;
  /** The agent's auto-compact window, or null for Codex's own (limit). */
  let compactWindow = options.compactWindow ?? null;
  /**
   * The config of a thread's start, resume, or fork: Codex compacts once
   * the context holds the agent's window (BRIEF.org, "The compact window").
   */
  const limit = () =>
    compactWindow === null
      ? {}
      : { config: { model_auto_compact_token_limit: compactWindow } };
  /**
   * The mode to go back to when Robert takes a plan.
   * lessismore: a reload loses it, and "Yes" then goes on with the thread's
   * own policy. Revisit when a plan waits across an apply in real use.
   */
  let beforePlan: string | null = null;
  /** Resolves the wait of nextTurnEnd(). */
  let turnEnded = () => {};
  /** The changes of the running file changes, which their approvals show. */
  // biome-ignore lint/suspicious/noExplicitAny: a FileUpdateChange of the app-server
  const fileChanges = new Map<string, any[]>();
  /** The plan of the running turn, which asks for its approval at the end. */
  let plan: { id: string; text: string } | null = null;
  /**
   * The reply item that Codex writes now, whose start this logic saw, so
   * that its deltas count. Only a paginated rollout names a reply's item,
   * and an async question shows as a question, not as a reply.
   */
  let writing: string | null = null;
  /**
   * The open requests by their harness ID, each with the way to answer it.
   * A request that came from an item, not from a server request, ends with
   * the next prompt that is no answer to it.
   */
  const requests = new Map<
    string,
    { answer: (answers: Answer[]) => Promise<void>; fromItem: boolean }
  >();

  function send(message: object): void {
    child.write(JSON.stringify(message));
  }

  // biome-ignore lint/suspicious/noExplicitAny: a result of the app-server
  function request(method: string, params: object): Promise<any> {
    if (ended) return Promise.reject(new Error(ended));
    const id = `${tag}-${nextId++}`;
    const answer = new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
    });
    send({ id, method, params });
    return answer;
  }

  /** Handles a line of the app-server, which the holder got at `at`. */
  function onMessage(m: Message, at: number): void {
    if (m.method === undefined) {
      const call = pending.get(String(m.id));
      if (!call) return;
      pending.delete(String(m.id));
      if (m.error) call.reject(new Error(`codex: ${m.error.message}`));
      else call.resolve(m.result);
      return;
    }
    const params = m.params ?? {};
    const side = sides.get(params.threadId);
    if (side) {
      onSide(side, m);
      return;
    }
    // Before the check of the thread: Codex names no thread for a sign-in
    // that no thread started, and a server can start for the whole app.
    if (m.method === "mcpServer/oauthLogin/completed") {
      loginEnded(params);
      return;
    }
    if (m.method === "mcpServer/startupStatus/updated") {
      if (params.threadId == null || params.threadId === threadId) {
        mcpTimer ??= setTimeout(() => {
          mcpTimer = null;
          probeMcp();
        }, MCP_SETTLE_MS);
      }
      return;
    }
    // A sub-agent's thread sends its own turns and requests over this
    // connection. Its requests wait for an answer that no form gives.
    // lessismore: a sub-agent's request is declined. Revisit when Codex
    // agents use sub-agents that ask.
    if (params.threadId !== undefined && params.threadId !== threadId) {
      if (m.id !== undefined) decline(m);
      return;
    }
    if (m.id !== undefined) {
      serverRequest(m.id, m.method, params, at);
      return;
    }
    switch (m.method) {
      case "thread/status/changed":
        // The idle status comes just before turn/completed, which ends the
        // turn. An idle event first would let the runner send the next
        // prompt into the turn that is still ending.
        if (params.status?.type === "active") {
          onEvent({ type: "activity", activity: "working" });
        }
        return;
      case "turn/started":
        turnId = params.turn.id;
        if (compaction === "asked") compaction = turnId;
        onEvent({ type: "activity", activity: "working" });
        return;
      case "turn/completed": {
        const turn = params.turn;
        if (turn.id === turnId) {
          turnId = null;
          turnModel = null;
        }
        turnEnded();
        // Before the turn's end, so that the runner sends no queued prompt.
        // An interrupted plan asks nothing, as in Codex's own prompt box.
        if (plan && turn.status === "completed") askPlan(plan);
        plan = null;
        if (turn.status === "failed") {
          onEvent({
            type: "note",
            text: `the turn failed: ${turn.error?.message ?? "no reason given"}`,
          });
        }
        if (turn.id === compaction) {
          compaction = null;
          onEvent({ type: "activity", activity: "idle" });
        } else {
          onEvent({ type: "turn-end" });
        }
        return;
      }
      case "item/started": {
        const item = params.item;
        if (item.type === "fileChange") fileChanges.set(item.id, item.changes);
        if (
          item.type === "agentMessage" &&
          item.delivery !== "async" &&
          paginated
        ) {
          writing = item.id;
        }
        const call = toolCall(item);
        if (call) onEvent({ type: "call-start", call });
        return;
      }
      case "item/completed": {
        const item = params.item;
        fileChanges.delete(item.id);
        if (item.type === "plan") plan = { id: item.id, text: item.text };
        // An async message without questions, such as one of Codex's
        // send_message_to_user_async, only tells: the transcript shows it.
        if (
          item.type === "agentMessage" &&
          item.delivery === "async" &&
          item.questions?.length
        ) {
          askAsync(item.id, item.questions);
        }
        if (toolCall(item)) onEvent({ type: "call-end", harnessId: item.id });
        return;
      }
      case "item/agentMessage/delta":
        if (writing !== null && params.itemId === writing) {
          onEvent({ type: "text", id: writing, text: params.delta });
        }
        return;
      case "serverRequest/resolved":
        gone(String(params.requestId));
        return;
      case "thread/tokenUsage/updated": {
        const usage = params.tokenUsage;
        if (typeof usage.modelContextWindow === "number") {
          onEvent({
            type: "context",
            tokens: usage.last.totalTokens,
            window: usage.modelContextWindow,
          });
        }
        // Only an update whose billed input grew names a new call: a resume
        // and a turn's start repeat the last call's usage, and the end of a
        // compaction updates the context without a call. Codex's input
        // tokens hold the cached ones.
        const grew = usage.total.inputTokens > billed;
        billed = usage.total.inputTokens;
        // A model change clears the cache estimate for the next prompt.
        const nextModel = model ?? (own.model || null);
        if (
          grew &&
          turnId !== null &&
          params.turnId === turnId &&
          turnModel !== null &&
          turnModel === nextModel
        ) {
          const life = codexLife(nextModel);
          onEvent({
            type: "cache",
            call: {
              prompt: usage.last.inputTokens,
              read: usage.last.cachedInputTokens,
              life,
              ...(life !== null && { estimated: true }),
            },
          });
        }
        return;
      }
      case "error":
      case "warning":
      case "configWarning":
      case "deprecationNotice":
        log(`codex ${m.method}: ${JSON.stringify(params)}`);
        return;
    }
  }

  /**
   * Ends the sign-in that Codex names by its attempt's ID, or by the
   * server's name: an older Codex names no ID, and the notification can come
   * before the answer that names it.
   */
  // biome-ignore lint/suspicious/noExplicitAny: a notification of the app-server
  function loginEnded(params: any): void {
    const login =
      [...logins].find((l) => params.loginId && l.loginId === params.loginId) ??
      [...logins].find(
        (l) =>
          l.name === params.name &&
          (!params.loginId || l.loginId === undefined),
      );
    if (!login) return;
    logins.delete(login);
    login.end(
      params.success
        ? { ok: true }
        : { ok: false, error: params.error ?? "the sign-in failed" },
    );
  }

  /** The MCP servers of the thread, over all pages of Codex's list. */
  async function mcpStatus(): Promise<LiveMcpServer[]> {
    const servers: LiveMcpServer[] = [];
    let cursor: string | null = null;
    do {
      const page = await request("mcpServerStatus/list", {
        // The runtime's status, the tools, and the sign-in, without the
        // resources.
        detail: "toolsAndAuthOnly",
        // Only with its thread does Codex name a server's runtime status.
        ...(threadId && { threadId }),
        ...(cursor && { cursor }),
      });
      servers.push(...page.data.map(codexMcpServer));
      cursor = page.nextCursor ?? null;
    } while (cursor);
    return servers;
  }

  /**
   * Reads the MCP servers and reports their issues, so that the record names
   * a server that needs a sign-in or failed before anybody asks. A failed
   * read goes to the log.
   */
  function probeMcp(): void {
    if (!started || ended) return;
    mcpStatus().then(
      (servers) =>
        onEvent({ type: "mcp-issues", issues: extractMcpIssues(servers) }),
      (err) => log(`cannot read Codex's MCP servers: ${errorMessage(err)}`),
    );
  }

  /**
   * A line of a side question's thread. Its last agent message is the
   * answer. Its turn runs read-only and asks nothing, so a request of it gets
   * an error, without a note.
   */
  function onSide(side: Side, m: Message): void {
    if (m.id !== undefined) {
      send({ id: m.id, error: { code: -32000, message: "a side question" } });
      return;
    }
    const item = m.params.item;
    if (m.method === "item/completed" && item.type === "agentMessage") {
      side.answer = item.text;
    }
    if (m.method === "turn/completed") {
      const turn = m.params.turn;
      side.end(
        turn.status === "completed"
          ? null
          : `the side question's turn ${turn.status}: ${turn.error?.message ?? "no reason given"}`,
      );
    }
  }

  /** Declines a request of the app-server with an error, and tells Robert. */
  function decline(m: Message): void {
    send({
      id: m.id,
      error: { code: -32000, message: "all-my-agents declines this request" },
    });
    onEvent({
      type: "note",
      text: `declined the Codex request ${m.method}, which the runner does not answer`,
    });
  }

  /** Puts a request into the record, with the way to answer it. */
  function ask(
    kind: HarnessRequest["kind"],
    harnessId: string,
    tool: string,
    callId: string,
    questions: Question[],
    answer: (answers: Answer[]) => Promise<void>,
    endsAt: number | null = null,
  ): void {
    const fromItem = kind === "plan" || tool === ASYNC_TOOL;
    requests.set(harnessId, { answer, fromItem });
    onEvent({
      type: "request",
      request: {
        kind,
        harnessId,
        question: { agent: "codex", tool, callId, questions },
        endsAt,
        endsWithPrompt: fromItem,
      },
    });
  }

  function gone(harnessId: string): void {
    if (requests.delete(harnessId)) {
      onEvent({ type: "request-gone", harnessId });
    }
  }

  /** Ends the requests that came from items: a prompt or a rewind passed them. */
  function dropItemRequests(): void {
    for (const [harnessId, request] of requests) {
      if (request.fromItem) gone(harnessId);
    }
  }

  /** Turns a request of the app-server into a request in the record. */
  function serverRequest(
    id: number | string,
    method: string,
    // biome-ignore lint/suspicious/noExplicitAny: the request's params
    p: any,
    at: number,
  ): void {
    const reply = (result: object) => send({ id, result });
    const harnessId = String(id);
    switch (method) {
      case "item/commandExecution/requestApproval": {
        const decisions: Decision[] = p.availableDecisions ?? DECISIONS;
        const net = p.networkApprovalContext;
        approval(
          harnessId,
          p.itemId,
          "Command",
          net
            ? `Allow network access to ${net.host}?`
            : `Run \`${p.command}\`?`,
          p.reason,
          decisions.map((d) => ({
            label: decisionLabel(d),
            result: { decision: d },
          })),
          denial(decisions),
          reply,
        );
        return;
      }
      case "item/fileChange/requestApproval": {
        const changes = fileChanges.get(p.itemId) ?? [];
        const shown = changes.map(
          (c) => `${c.path}\n\n\`\`\`diff\n${c.diff.trimEnd()}\n\`\`\``,
        );
        approval(
          harnessId,
          p.itemId,
          "Edit",
          `Make these changes?\n\n${shown.join("\n\n")}`,
          p.reason,
          DECISIONS.map((d) => ({
            label: decisionLabel(d),
            result: { decision: d },
          })),
          denial(DECISIONS),
          reply,
        );
        return;
      }
      case "item/permissions/requestApproval": {
        const permissions = JSON.stringify(p.permissions, null, 2);
        approval(
          harnessId,
          p.itemId,
          "Permissions",
          `Grant these permissions?\n\n\`\`\`json\n${permissions}\n\`\`\``,
          p.reason,
          [
            {
              label: "Allow for this turn",
              result: { permissions: p.permissions, scope: "turn" },
            },
            {
              label: "Allow for this session",
              result: { permissions: p.permissions, scope: "session" },
            },
            { label: "Deny", result: { permissions: {} } },
          ],
          { result: { permissions: {} }, endsTurn: false },
          reply,
        );
        return;
      }
      case "item/tool/requestUserInput": {
        const asked: Question[] = p.questions.map(
          // biome-ignore lint/suspicious/noExplicitAny: a ToolRequestUserInputQuestion
          (q: any): Question => {
            const options = (q.options ?? []).map(
              (o: { label: string; description: string }) => ({
                label: o.label,
                description: o.description,
                preview: "",
              }),
            );
            return {
              id: q.id,
              header: q.header,
              question: q.question,
              options,
              multiSelect: false,
              // A question without options takes only text.
              other: q.isOther === true || options.length === 0,
              secret: q.isSecret === true,
            };
          },
        );
        const ms = p.autoResolutionMs;
        ask(
          "choice",
          harnessId,
          "request_user_input",
          p.itemId,
          asked,
          async (answers) => {
            const result: Record<string, { answers: string[] }> = {};
            for (const [i, q] of asked.entries()) {
              result[q.id] = { answers: [answerText(q, answers[i])] };
            }
            reply({ answers: result });
          },
          typeof ms === "number" ? at + ms : null,
        );
        return;
      }
      case "mcpServer/elicitation/request": {
        const asked = formQuestions(p);
        if (typeof asked === "string") {
          reply({ action: "decline", content: null });
          onEvent({
            type: "note",
            text: `declined a form of the MCP server ${p.serverName}: ${asked}`,
          });
          return;
        }
        ask(
          "form",
          harnessId,
          p.serverName,
          harnessId,
          asked.questions,
          async (answers) => reply({ content: null, ...asked.reply(answers) }),
        );
        return;
      }
      default:
        decline({ id, method });
    }
  }

  /**
   * An approval: one question whose options are the decisions that Codex
   * offers. A text is a denial with a reason: Codex takes no reason, so the
   * reason follows as a prompt into the turn, or into a new one when the
   * denial ended the turn.
   */
  function approval(
    harnessId: string,
    itemId: string,
    header: string,
    text: string,
    reason: string | null,
    choices: { label: string; result: object }[],
    deny: { result: object; endsTurn: boolean } | null,
    reply: (result: object) => void,
  ): void {
    const question: Question = {
      id: itemId,
      header,
      question: reason ? `${text}\n\n${reason}` : text,
      options: choices.map((c) => ({
        label: c.label,
        description: "",
        preview: "",
      })),
      multiSelect: false,
      other: deny !== null,
    };
    ask("permission", harnessId, header, itemId, [question], async ([a]) => {
      const choice = choices[a?.picks[0] ?? -1];
      if (choice) return reply(choice.result);
      // The runner lets no other answer through.
      if (!deny || !a?.text) return;
      const end = deny.endsTurn ? nextTurnEnd() : null;
      reply(deny.result);
      await end;
      await steerOrStart({ text: a.text, images: [] });
    });
  }

  /**
   * Codex's async questions come in an item and wait for no answer: the
   * agent goes on. The answer goes in as a prompt in the form of Codex's own
   * prompt box, into the running turn or a new one.
   */
  // biome-ignore lint/suspicious/noExplicitAny: the item's questions
  function askAsync(itemId: string, questions: any[]): void {
    const asked = questions.map(
      (q: { title: string; options?: string[] | null }): Question => ({
        id: q.title,
        header: "",
        question: q.title,
        options: (q.options ?? []).map((label) => ({
          label,
          description: "",
          preview: "",
        })),
        multiSelect: false,
        other: true,
      }),
    );
    ask("choice", itemId, ASYNC_TOOL, itemId, asked, (answers) =>
      answerAsync(itemId, asked, answers),
    );
  }

  async function answerAsync(
    itemId: string,
    asked: Question[],
    answers: Answer[],
  ): Promise<void> {
    const reply = asked.map((q, i) => ({
      answer: answerText(q, answers[i]),
      question: q.question,
      questionItemId: JSON.stringify([ASYNC_TOOL, itemId, i]),
    }));
    const text = `<send_user_message_question_reply>\n${JSON.stringify(reply)}\n</send_user_message_question_reply>`;
    await steerOrStart({ text, images: [] });
  }

  /**
   * A plan at a turn's end asks whether to carry it out, as Codex's own
   * prompt box does. "Yes" goes back to the mode before the plan and sends
   * Codex's own prompt for it. A text goes in as a prompt in plan mode.
   */
  function askPlan({ id, text }: { id: string; text: string }): void {
    const question: Question = {
      id: "plan",
      header: "Plan",
      question: text,
      options: [
        { label: "Yes, implement this plan", description: "", preview: "" },
        { label: "No, stay in Plan mode", description: "", preview: "" },
      ],
      multiSelect: false,
      other: true,
    };
    ask("plan", id, "plan", id, [question], answerPlan);
  }

  async function answerPlan([a]: Answer[]): Promise<void> {
    if (a?.text) {
      await steerOrStart({ text: a.text, images: [] });
    } else if (a?.picks[0] === 0) {
      permissionMode = beforePlan;
      onEvent({ type: "settings", settings: { permissionMode } });
      await steerOrStart({ text: "Implement the plan.", images: [] });
    }
  }

  /**
   * Goes on with the thread as an earlier logic left it. Codex sends its
   * pending server requests again after the resume (E-codex, F5 to F7), but
   * not the requests that came from items, so these come from the record,
   * with their questions. Neither does it say what a request of the record
   * that it sends again asked, such as a file approval's diff, so the
   * record's question stays (the runner keeps a request that it holds).
   */
  async function goOn(
    attach: Attach,
    status: { type: string; activeFlags?: string[] } | undefined,
  ): Promise<void> {
    const active = status?.type === "active";
    if (active) {
      // A steer and an interrupt need the running turn (E-codex, F2, F4).
      const { data } = await request("thread/turns/list", {
        threadId,
        limit: 1,
      });
      if (data[0]?.status === "inProgress") {
        turnId = data[0].id;
        // The record may already name a different model for the next turn.
        turnModel = own.model || model || null;
      }
    }
    for (const r of attach.requests) {
      if (r.kind === "plan") {
        requests.set(r.harnessId, { answer: answerPlan, fromItem: true });
      } else if (
        r.question.tool === ASYNC_TOOL &&
        // An earlier logic took a message without questions for a request,
        // whose empty form blocks the prompt box. It drops out here.
        // lessismore: only records from before 4cfbff2 hold one. Revisit
        // when none is left, after 2026-12.
        r.question.questions.length
      ) {
        const asked = r.question.questions;
        requests.set(r.harnessId, {
          answer: (answers) => answerAsync(r.harnessId, asked, answers),
          fromItem: true,
        });
      }
    }
    // A thread that waits on nothing has no server request pending.
    const waits = (status?.activeFlags ?? []).length > 0;
    onEvent({
      type: "state",
      // Not the status, since the turn can end between the two answers.
      working: turnId !== null,
      requests: [
        ...new Set([
          ...requests.keys(),
          // The server requests: the item requests are in the map above.
          ...(waits
            ? attach.requests
                .filter((r) => !r.endsWithPrompt)
                .map((r) => r.harnessId)
            : []),
        ]),
      ],
    });
  }

  /**
   * Resolves at the running turn's end, at the app-server's end, which ends
   * no turn, or after turnEndWait.
   */
  function nextTurnEnd(): Promise<unknown> {
    const end = new Promise<void>((resolve) => {
      turnEnded = resolve;
    });
    return Promise.race([end, child.exited, Bun.sleep(turnEndWait)]);
  }

  // The exit comes after the last line, so that no event follows it.
  void (async () => {
    for await (const { text, at } of child.lines) {
      // A line of another shape, as from a newer Codex, must not end the
      // runner: it takes what it knows and skips the rest.
      try {
        onMessage(JSON.parse(text), at);
      } catch (err) {
        log(`codex: cannot read the line ${text.slice(0, 500)}: ${err}`);
      }
    }
    const { code, signal } = await child.exited;
    ended = signal
      ? `codex app-server ended by the signal ${signal}`
      : `codex app-server exited with code ${code}`;
    for (const call of pending.values()) call.reject(new Error(ended));
    pending.clear();
    for (const side of sides.values()) side.end(ended);
    for (const login of logins) login.end({ ok: false, error: ended });
    logins.clear();
    if (mcpTimer) clearTimeout(mcpTimer);
    if (!started) return;
    onEvent({ type: "exit", code, signal });
  })();
  void (async () => {
    for await (const line of child.stderr) log(`codex: ${line}`);
  })();

  /**
   * The thread's own settings, as Codex opened it, for an agent without a
   * model, an effort, or a permission mode.
   */
  let own: {
    model: string;
    effort: string | null;
    approvalPolicy: unknown;
    sandboxPolicy: unknown;
  } = { model: "", effort: null, approvalPolicy: null, sandboxPolicy: null };
  /** thread/revert takes only the threads that Codex writes since 0.147. */
  let paginated = false;
  const instructions = options.instructions ?? INSTRUCTIONS;
  /** Starts a new thread. An undefined model leaves the field out: Codex keeps its own. */
  const start = () =>
    request("thread/start", {
      cwd,
      model: model ?? undefined,
      developerInstructions: instructions,
      ...limit(),
    });
  /** Goes on in the thread that Codex opened. */
  // biome-ignore lint/suspicious/noExplicitAny: a result of the app-server
  function take(opened: any): void {
    // Another thread, as after /clear, bills from its own start.
    if (opened.thread.id !== threadId) billed = 0;
    threadId = opened.thread.id;
    own = {
      model: opened.model,
      effort: opened.reasoningEffort,
      approvalPolicy: opened.approvalPolicy,
      sandboxPolicy: opened.sandbox,
    };
    paginated = opened.thread.historyMode === "paginated";
  }
  try {
    // The app-server that runs already took the first logic's initialize,
    // and refuses another one (E-codex, F1).
    if (!attach) {
      await request("initialize", {
        clientInfo: { name: "all-my-agents", version: "1" },
        // requestUserInput and the plan mode are experimental.
        capabilities: { experimentalApi: true },
      });
      send({ method: "initialized" });
    }
    // The app's own skills, as ama:spawn (skills.ts). Also at an attach, for
    // an agent from before them. A Codex without the request runs on
    // without them.
    await request("skills/extraRoots/set", {
      extraRoots: [skillsDir(options.dir)],
    }).catch((err: Error) => log(`codex: no skills of ama: ${err.message}`));
    // The page reads the rollout itself, so a resume and a fork load no
    // turns. On the app-server that holds the thread, a resume changes
    // nothing and sends each pending request again (E-codex, F5).
    const opened = await (attach
      ? request("thread/resume", { threadId, excludeTurns: true })
      : omniImport
        ? request("thread/resume", {
            threadId: omniImport.sessionId,
            cwd,
            model: model ?? undefined,
            excludeTurns: true,
            developerInstructions: instructions,
            ...limit(),
          })
        : from
          ? request(from.fork ? "thread/fork" : "thread/resume", {
              threadId: from.conversation.value,
              // A fork at a block keeps the turns through the cut's last.
              ...(from.fork && from.cut && { lastTurnId: from.cut.last }),
              cwd,
              model: model ?? undefined,
              excludeTurns: true,
              developerInstructions: instructions,
              ...limit(),
            })
          : start()
    ).catch(async (err: Error) => {
      // Codex writes a thread's rollout only with its first turn, and
      // resumes or forks no thread without one, also on the app-server that
      // holds it (runner F7). Such a thread has no turn to lose, so a new
      // thread takes its place, as for a new agent.
      if (omniImport || !err.message.includes("no rollout found")) throw err;
      log(`codex: the thread ${threadId} has no rollout, so a new one starts`);
      // Codex unloads an idle thread that has no subscriber.
      if (attach) {
        await request("thread/unsubscribe", { threadId }).catch(() => {});
      }
      return start();
    });
    take(opened);
    if (history && !omniImport) {
      // A harness switch: the history goes in before anything else reaches
      // the new thread (BRIEF.org, "The harness switch").
      await request("thread/inject_items", {
        threadId,
        items: codexItems(history.items, history.marker.text),
      });
      await rolloutHolds(opened.thread.path, history.marker.id);
    }
    if (attach) await goOn(attach, opened.thread.status);
  } catch (err) {
    // At an attach, the next logic goes on with the app-server.
    if (!attach) {
      child.kill("SIGKILL");
      await child.exited;
    }
    throw err;
  }
  started = true;
  function nameThread(): void {
    onEvent({
      type: "conversation",
      conversation: {
        source: "ama:codex",
        agent: "codex",
        kind: "id",
        value: threadId,
        configDir:
          options.env.CODEX_HOME ?? join(options.env.HOME ?? "", ".codex"),
      },
    });
  }
  // The record knows these already at an attach, unless a new thread took
  // the old one's place.
  if (!attach || threadId !== from?.conversation.value) nameThread();
  if (!attach) {
    // What the turns run with, so that a new agent shows it before its
    // first prompt.
    onEvent({
      type: "settings",
      settings: { model: model ?? own.model, effort: effort ?? own.effort },
    });
    onEvent({ type: "activity", activity: "idle" });
  } else if (model === null && own.model) {
    onEvent({ type: "settings", settings: { model: own.model } });
  }
  // Codex starts the thread's MCP servers now, and tells each one's end.
  probeMcp();

  /**
   * The input items of a prompt: its text, its images, and the skill that it
   * names at its start with "$", as Codex's own prompt box takes it.
   */
  async function input(prompt: Prompt): Promise<object[]> {
    const items: object[] = [{ type: "text", text: prompt.text }];
    for (const path of prompt.images) {
      items.push({ type: "localImage", path: resolve(cwd, path) });
    }
    const name = /^\$(\S+)/.exec(prompt.text)?.[1];
    if (name) {
      const { data } = await request("skills/list", { cwds: [cwd] });
      const skill = data
        .flatMap((entry: { skills: unknown[] }) => entry.skills)
        .find(
          (s: { name: string; enabled: boolean }) =>
            s.name === name && s.enabled,
        );
      if (skill) items.push({ type: "skill", name, path: skill.path });
    }
    return items;
  }

  /**
   * Gives the thread a new auto-compact window. Codex takes a thread's
   * config only at its start or resume, and a resume of a loaded thread
   * changes nothing while it has a subscriber, so the adapter unsubscribes
   * first (checked with Codex 0.177.3). The runner sends the command only
   * between turns, as every command. No turn runs for it.
   */
  async function setCompactWindow(window: number | null): Promise<void> {
    compactWindow = window;
    await request("thread/unsubscribe", { threadId });
    const opened = await request("thread/resume", {
      threadId,
      cwd,
      model: model ?? undefined,
      excludeTurns: true,
      developerInstructions: instructions,
      ...limit(),
    }).catch((err: Error) => {
      // A thread without a turn has no rollout to resume, and nothing to
      // lose, so a new thread takes its place.
      if (!err.message.includes("no rollout found")) throw err;
      return start();
    });
    const old = threadId;
    take(opened);
    if (threadId !== old) nameThread();
    onEvent({ type: "settings", settings: { compactWindow: window } });
    onEvent({ type: "activity", activity: "idle" });
  }

  async function startTurn(prompt: Prompt): Promise<void> {
    const window = autocompactWindow(prompt.text);
    if (window !== undefined) return setCompactWindow(window);
    turnModel = (model ?? own.model) || null;
    const command = CODEX_COMMANDS.get(prompt.text.trim());
    if (command) {
      compaction = "asked";
      await request(command, { threadId });
      return;
    }
    const policy =
      permissionMode === null
        ? own
        : CODEX_MODES[permissionMode as keyof typeof CODEX_MODES];
    const settings = {
      model: model ?? own.model,
      reasoning_effort: effort ?? own.effort,
      developer_instructions: null,
    };
    const result = await request("turn/start", {
      threadId,
      input: await input(prompt),
      model: settings.model,
      effort: settings.reasoning_effort,
      // Leave the thread default intact for other clients and side questions.
      ...(fast !== undefined && {
        serviceTierForTurn: fast ? "priority" : "default",
      }),
      approvalPolicy: policy.approvalPolicy,
      sandboxPolicy: policy.sandboxPolicy,
      // Each turn names its collaboration mode, since a turn's mode stays.
      collaborationMode: {
        mode: permissionMode === "plan" ? "plan" : "default",
        settings,
      },
    });
    // Before turn/started, so that a steer right after finds the turn.
    turnId = result.turn.id;
  }

  /** Steers the running turn, or starts one when none runs. */
  async function steerOrStart(prompt: Prompt): Promise<void> {
    if (turnId) {
      try {
        await request("turn/steer", {
          threadId,
          expectedTurnId: turnId,
          input: await input(prompt),
        });
        return;
      } catch (err) {
        // The turn ended before the steer came.
        if (!String(err).includes("no active turn to steer")) throw err;
      }
    }
    // A steer that finds no turn starts one. Working before the turn's end
    // comes in, so that the runner sends no queued prompt in between.
    onEvent({ type: "activity", activity: "working" });
    await startTurn(prompt);
  }

  /**
   * Appends a merge's turns to the thread's history with
   * thread/inject_items, between the merge's markers as developer messages
   * (BRIEF.org, "Merges"). During a turn, Codex would put them into that
   * turn, so the runner calls it only between turns. It resolves once the
   * rollout holds the end marker, where the page and a resume read them.
   */
  async function merge(history: MergeHistory): Promise<void> {
    if (turnId !== null) throw new Error("Codex works on a turn");
    // lessismore: Codex can still take the items after the limit, also into
    // a turn that the queue's next prompt started. Revisit when Codex is
    // slow to answer an injection in use.
    await inTime(
      request("thread/inject_items", {
        threadId,
        items: [
          {
            type: "message",
            role: "developer",
            content: [{ type: "input_text", text: history.marker }],
          },
          ...codexItems(history.items, history.end),
        ],
      }),
      MERGE_STEP_MS,
      "Codex did not answer the merge's items",
    );
    const configDir =
      options.env.CODEX_HOME ?? join(options.env.HOME ?? "", ".codex");
    const file = await source(
      {
        conversation: {
          agent: "codex",
          kind: "id",
          value: threadId,
          configDir,
        },
      },
      null,
    );
    // The end marker as the rollout's JSON holds it.
    await rolloutHolds(
      file?.parts.at(-1)?.path ?? null,
      JSON.stringify(history.end).slice(1, -1),
    );
  }

  return {
    merge,
    async prompt(prompt) {
      dropItemRequests();
      await startTurn(prompt);
    },
    async steer(prompt) {
      dropItemRequests();
      await steerOrStart(prompt);
    },
    async interrupt() {
      if (!turnId) return;
      // An app-server that hangs answers no interrupt, but the wait for the
      // turn's end gives up.
      await Promise.race([
        request("turn/interrupt", { threadId, turnId }),
        nextTurnEnd(),
      ]);
    },
    async answer(harnessId, answers) {
      const request = requests.get(harnessId);
      // Gone: Codex ended it, and told the runner so. No Codex question
      // offers a chat, so the runner refuses one.
      if (!request || answers === "chat") return;
      requests.delete(harnessId);
      await request.answer(answers);
    },
    async set(settings) {
      // Codex takes them all with each turn.
      if (settings.permissionMode !== undefined) {
        checkMode(settings.permissionMode);
        if (settings.permissionMode === "plan" && permissionMode !== "plan") {
          beforePlan = permissionMode;
        }
        permissionMode = settings.permissionMode;
      }
      if (settings.model !== undefined) model = settings.model;
      if ("fast" in settings) fast = settings.fast;
      if (settings.effort !== undefined) effort = settings.effort;
      if (settings.model === null && own.model) {
        onEvent({ type: "settings", settings: { model: own.model } });
      }
    },
    async warmCache(prompt) {
      if (turnId !== null) throw new Error("Codex works on a turn");
      const { data } = await request("thread/turns/list", {
        threadId,
        limit: 1,
      });
      if (turnId !== null) throw new Error("Codex works on a turn");
      const latest = data?.[0];
      if (!latest?.id) throw new Error("Codex thread has no finished turn yet");
      if (latest.status === "inProgress")
        throw new Error("Codex works on a turn");
      // Inherit model and effort. Overriding effort breaks cache reuse on CLIProxyAPI.
      const res = await request("thread/sample", {
        threadId,
        expectedTurnId: latest.id,
        prompt,
      });
      const input = res?.inputTokens;
      const cached = res?.cachedInputTokens;
      return Number.isInteger(input) &&
        input >= 0 &&
        Number.isInteger(cached) &&
        cached >= 0 &&
        cached <= input
        ? { prompt: input, read: cached }
        : null;
    },
    // An ephemeral fork of the thread, as Codex's own side chats, which
    // writes no rollout. Codex unloads it once it has no subscriber
    // (BRIEF.org, "Side question").
    async side(question, history) {
      const fork = await request("thread/fork", {
        threadId,
        ephemeral: true,
        excludeTurns: true,
        developerInstructions: SIDE_BOUNDARY,
      });
      const id: string = fork.thread.id;
      const answered = new Promise<string>((resolve, reject) => {
        const side: Side = {
          answer: null,
          end: (error) => {
            sides.delete(id);
            if (error) reject(new Error(error));
            else if (side.answer) resolve(side.answer);
            else reject(new Error("Codex gave no answer"));
          },
        };
        sides.set(id, side);
      });
      try {
        await request("turn/start", {
          threadId: id,
          input: [{ type: "text", text: sideText(question, history) }],
          approvalPolicy: "never",
          sandboxPolicy: { type: "readOnly" },
        });
        return await answered;
      } finally {
        sides.delete(id);
        void request("thread/unsubscribe", { threadId: id }).catch(() => {});
      }
    },
    /**
     * Drops the prompt's turn and every later one. A prompt's ID is the ID
     * of its turn, which the rollout names in the prompt's line, so a steered
     * prompt goes back to the start of the turn that it steered.
     */
    async rewind(promptId, files) {
      if (files) throw new Error("Codex cannot put the files back");
      if (!paginated) {
        const text =
          "cannot rewind: Codex rewinds only threads that Codex 0.147 or later wrote";
        onEvent({ type: "note", text });
        throw new Error(text);
      }
      await request("thread/revert", { threadId, beforeTurnId: promptId });
      // The turns that asked them are gone.
      dropItemRequests();
    },
    mcpStatus,
    async mcpReload() {
      await request("config/mcpServer/reload", {});
    },
    async mcpOAuthLogin(name) {
      // Waits from before the request, since Codex can end the sign-in
      // before the adapter reads the answer that names it.
      let end: (end: { ok: boolean; error?: string }) => void = () => {};
      const done = new Promise<{ ok: boolean; error?: string }>((resolve) => {
        end = resolve;
      });
      const login: { name: string; loginId?: string; end: typeof end } = {
        name,
        end,
      };
      logins.add(login);
      try {
        const answer = await request("mcpServer/oauth/login", {
          name,
          ...(threadId && { threadId }),
        });
        // An older Codex names no attempt: the adapter names it for the runner.
        login.loginId = answer.loginId ?? undefined;
        return {
          authUrl: answer.authorizationUrl,
          loginId: answer.loginId ?? crypto.randomUUID(),
          done,
        };
      } catch (err) {
        logins.delete(login);
        throw err;
      }
    },
    // Codex's /new is its terminal's: the app-server starts the thread.
    async clear() {
      const old = threadId;
      take(await start());
      // The turn that asked them stays in the old thread.
      dropItemRequests();
      nameThread();
      // Codex unloads an idle thread that has no subscriber.
      void request("thread/unsubscribe", { threadId: old }).catch(() => {});
    },
    async stop() {
      if (mcpTimer) clearTimeout(mcpTimer);
      mcpTimer = null;
      // First, so that an app-server that answers nothing ends too.
      const timer = setTimeout(() => child.kill("SIGKILL"), 5000);
      // An interrupt first, so that Codex ends the turn in its rollout.
      if (turnId && !ended) {
        const end = nextTurnEnd();
        void request("turn/interrupt", { threadId, turnId }).catch(() => {});
        await end;
      }
      // The app-server ends when its input ends.
      child.end();
      await child.exited;
      clearTimeout(timer);
    },
  };
}

/** Codex's runtime status of an MCP server (McpServerConnectionStatus), as the runner shares it. */
const CODEX_MCP_STATUSES: Record<string, McpConnectionStatus> = {
  connected: "connected",
  authenticationRequired: "needs-auth",
  failed: "failed",
  notStarted: "pending",
  starting: "pending",
  disabled: "disabled",
  // A start that the thread cancelled, as at its end, is no failure of the
  // server, so "cancelled" maps to "unknown".
};

/** Codex's McpAuthStatus, as the runner shares it. */
const CODEX_MCP_AUTH: Record<string, McpAuthStatus> = {
  unknown: "unknown",
  unsupported: "unsupported",
  notLoggedIn: "not-logged-in",
  bearerToken: "bearer-token",
  oAuth: "oauth",
};

/**
 * An MCP server of Codex's `mcpServerStatus/list`, as the runner shares it.
 * A server that signs in with OAuth and has no token needs a sign-in, unless
 * it connected without one or is off. Without a runtime status, as Codex
 * answers without a thread, a failed discovery of the tools tells the
 * failure, as Codex 0.172.0 answered in a check on 2026-11-30.
 */
// biome-ignore lint/suspicious/noExplicitAny: an McpServerStatus of the app-server
export function codexMcpServer(server: any): LiveMcpServer {
  const authStatus = CODEX_MCP_AUTH[server.authStatus];
  let status = CODEX_MCP_STATUSES[server.runtimeStatus] ?? "unknown";
  if (
    authStatus === "not-logged-in" &&
    status !== "connected" &&
    status !== "disabled"
  ) {
    status = "needs-auth";
  }
  if (status === "unknown" && server.toolsError) status = "failed";
  // biome-ignore lint/suspicious/noExplicitAny: an MCP Tool
  const tools: any[] = Object.values(server.tools ?? {});
  return {
    name: server.name,
    status,
    ...(authStatus && { authStatus }),
    ...(server.pluginId && { scope: "plugin" as const }),
    ...(status !== "connected" &&
      server.toolsError && { error: server.toolsError }),
    ...(server.serverInfo && {
      serverInfo: {
        name: server.serverInfo.name,
        version: server.serverInfo.version,
      },
    }),
    ...(tools.length > 0 && {
      tools: tools.map(({ name, description, annotations: a }) => ({
        name,
        ...(description && { description }),
        ...(typeof a?.readOnlyHint === "boolean" && {
          readOnly: a.readOnlyHint,
        }),
        ...(typeof a?.destructiveHint === "boolean" && {
          destructive: a.destructiveHint,
        }),
        ...(typeof a?.openWorldHint === "boolean" && {
          openWorld: a.openWorldHint,
        }),
      })),
    }),
    ...(server.httpOrigin && { url: server.httpOrigin }),
  };
}

/**
 * Resolves once the rollout at `path` holds `text`, and rejects after
 * `wait` ms with the reason. No answer or notification says when Codex has
 * written the injected items: thread/inject_items answers with an empty
 * result, and nothing follows it
 * (src/conversation/fixtures/codex/inject-and-turn.jsonl). In that run, the
 * rollout's lines up to the marker carry times from during the call, but a
 * time does not prove that the bytes were on disk. The record names the
 * thread once the start is done, so a close right after it must find the
 * history in the rollout, where a resume reads it and the page finds the
 * marker.
 * lessismore: Codex 0.171.0's binary says that a thread "is not materialized
 * yet" before its first user message, but in H2.3 every start found the
 * marker at once (BRIEF.org, "A history from another harness"). Revisit when a start
 * fails here.
 */
export async function rolloutHolds(
  path: string | null,
  text: string,
  wait = 10_000,
): Promise<void> {
  if (!path) throw new Error("Codex names no rollout for the new thread");
  const end = Date.now() + wait;
  let reason = "";
  while (Date.now() < end) {
    try {
      if ((await Bun.file(path).text()).includes(text)) return;
      reason = "the rollout holds no marker";
    } catch (err) {
      reason = errorMessage(err);
    }
    await Bun.sleep(50);
  }
  throw new Error(
    `Codex did not write the history into its rollout ${path} within ${wait / 1000} s: ${reason}`,
  );
}

/** Throws for a name that is no permission mode of Codex. */
function checkMode(mode: string | null): void {
  if (mode !== null && !Object.hasOwn(CODEX_MODES, mode)) {
    throw new Error(`Codex has no permission mode ${mode}`);
  }
}

const ASYNC_TOOL = "request_user_input_async";

/** A decision of an approval: a name, or an object with one key. */
type Decision = string | Record<string, unknown>;

/** The decisions of an approval that names none, such as a file approval. */
const DECISIONS: Decision[] = [
  "accept",
  "acceptForSession",
  "decline",
  "cancel",
];

/**
 * The denial that lets a reason follow: "decline" goes on with the turn,
 * and "cancel" ends it. Null when the approval offers neither.
 */
function denial(decisions: Decision[]) {
  for (const name of ["decline", "cancel"]) {
    if (decisions.includes(name)) {
      return { result: { decision: name }, endsTurn: name === "cancel" };
    }
  }
  return null;
}

function decisionLabel(decision: Decision): string {
  if (typeof decision === "string") {
    return DECISION_LABELS[decision] ?? decision;
  }
  // biome-ignore lint/suspicious/noExplicitAny: the decision's one value
  const [name, value] = Object.entries(decision)[0] as [string, any];
  if (name === "acceptWithExecpolicyAmendment") {
    const prefix = value.execpolicy_amendment.join(" ");
    return `Allow, and always allow commands that start with \`${prefix}\``;
  }
  if (name === "applyNetworkPolicyAmendment") {
    const { action, host } = value.network_policy_amendment;
    return `${action === "allow" ? "Allow" : "Deny"} ${host} from now on`;
  }
  return name;
}

const DECISION_LABELS: Record<string, string> = {
  accept: "Allow",
  acceptForSession: "Allow for this session",
  decline: "Deny",
  cancel: "Deny and stop the turn",
};

/** The text of one answer: the picked option's label, or the free text. */
function answerText(question: Question, answer: Answer | undefined): string {
  if (!answer) return "";
  return answer.text || (question.options[answer.picks[0] ?? -1]?.label ?? "");
}

/**
 * The commands that the adapter takes as a prompt, with the app-server's
 * call for each. Codex's protocol has no slash commands. The prompt box
 * completes these alone of Codex's commands (programs.ts).
 */
export const CODEX_COMMANDS = new Map([["/compact", "thread/compact/start"]]);

/** The tool call that an item of the thread runs, or null for other items. */
// biome-ignore lint/suspicious/noExplicitAny: a ThreadItem of the app-server
function toolCall(item: any): ToolCall | null {
  const title = TOOL_TITLES[item?.type]?.(item);
  return title === undefined
    ? null
    : { tool: item.type, title, harnessId: item.id };
}

// biome-ignore lint/suspicious/noExplicitAny: a ThreadItem of the app-server
const TOOL_TITLES: Record<string, (item: any) => string> = {
  commandExecution: (item) => item.command,
  fileChange: (item) =>
    item.changes.map((c: { path: string }) => c.path).join(", "),
  mcpToolCall: (item) => `${item.server} ${item.tool}`,
  dynamicToolCall: (item) => item.tool,
  webSearch: (item) => item.query,
};
