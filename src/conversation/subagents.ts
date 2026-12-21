// An agent's subagents: Claude's subagents/ files, Codex child threads, Pi
// child sessions, Grok child sessions, and Antigravity child conversations.
// Each one is one more transcript of the same agent, in the same line format. The server lists them here,
// and reads one through read.ts with the agent's `subagent` set to its ID.
// See BRIEF.org, "Agent conversation page", Subagents.
//
// One sh script per format lists them, here or over SSH, without an index.
// It finds the candidates, and runs findSubagent of read.ts on each one, so
// the list holds exactly the subagents that the reader opens. It prints
// tagged lines, which the code below turns into Subagent items:
//
//   sub <id> <bytes> <mtime>   a subagent; the lines after it are its own
//   <tag> <text>               such as "meta <JSON>" or "start <time>"
//   record <JSON>              a line of the agent's transcript about its subagents

import { splitLevel } from "./antigravity.ts";
import { CONTEXT_WINDOW as CLAUDE_CONTEXT_WINDOW } from "./claude.ts";
import type { ContextUse } from "./entries.ts";
import type { ModelSetting } from "./model.ts";
import {
  type Agent,
  type ConversationRef,
  findSubagent,
  findTranscript,
  piContextWindows,
  piSessionsRoot,
  runScript,
  type Ssh,
  SUBAGENT_ID,
  shellQuote,
  subagentBase,
} from "./read.ts";

/** One subagent, as GET /api/agents/<machine>/<pane>/subagents lists it. The page imports this type. */
export interface Subagent {
  /** Matches SUBAGENT_ID. It names the subagent in the routes. */
  id: string;
  /** Such as Claude's name or agent type, Codex's nickname, or Pi's and Grok's type. */
  label: string;
  description: string | null;
  /** When it started, in ms since the epoch. */
  startedAt: number | null;
  /** When its transcript last changed, in ms since the epoch. */
  lastWrite: number | null;
  /** The size of its transcript. */
  bytes: number;
  /** Whether it finished, or null when its records do not say. */
  done: boolean | null;
  /** 1 for a subagent of the agent, 2 for a subagent of a subagent. */
  depth: number;
  /** The ID of the subagent that started this one, or null. */
  parent: string | null;
  /** The ID of the call entry in the parent's conversation that started it, or null when unknown. */
  call: string | null;
  /** The model and reasoning effort the subagent last used, or null when unknown. */
  model: ModelSetting | null;
  /** How full the subagent's context was after its newest model call, or null when unknown. */
  context: ContextUse | null;
}

/** A subagent as the script printed it. */
interface Found {
  id: string;
  bytes: number;
  lastWrite: number | null;
  /** Its tagged lines, by tag. */
  lines: Map<string, string>;
}

type FormatFields = Omit<Subagent, "id" | "bytes" | "lastWrite">;

/** What the list knows of a format. */
interface Format {
  /**
   * The script after the agent's find lines, which set $f and $p to the
   * agent's transcript. For each candidate, it sets $id and calls `each`
   * with the lines that print the candidate's own tagged lines. It may
   * print records first.
   */
  script(session: ConversationRef, each: (lines: string) => string): string;
  /** The fields of a found subagent that only the format knows, or null to leave it out. */
  subagent(found: Found, records: unknown[]): FormatFields | null;
}

/** The agent's subagents, oldest first. None when the dashboard reads no transcript of the agent. */
export async function listSubagents(
  agent: Agent,
  ssh: Ssh,
  signal?: AbortSignal,
): Promise<Subagent[]> {
  const session = agent.conversation;
  const find = session && findTranscript(session);
  const findChild = session && findSubagent(session);
  const format = session && FORMATS[session.agent];
  if (!session || !find || !findChild || !format) return [];
  // A subshell per candidate: findSubagent's exit skips the candidate, and
  // $f is the agent's transcript again for the next one.
  const each = (lines: string) => `(
${findChild}
echo "sub $id $(stat -c '%s %Y' "$f")"
${lines}
)`;
  // The last candidate may not be a subagent, so the script ends with true.
  const output = await runScript(
    `${find}
p=$f
${format.script(session, each)}
true`,
    ssh,
    signal,
    "listing subagents",
  );
  if (output === null) return []; // no transcript yet

  const found: Found[] = [];
  const records: unknown[] = [];
  let current: Found | undefined;
  for (const line of output.split("\n")) {
    const space = line.indexOf(" ");
    const tag = line.slice(0, space);
    const text = line.slice(space + 1);
    if (tag === "sub") {
      const [id = "", bytes, mtime] = text.split(" ");
      current = SUBAGENT_ID.test(id)
        ? {
            id,
            bytes: Number(bytes) || 0,
            lastWrite: Number(mtime) * 1000 || null,
            lines: new Map(),
          }
        : undefined;
      if (current) found.push(current);
    } else if (tag === "record") {
      records.push(json(text));
    } else {
      current?.lines.set(tag, text);
    }
  }
  const subagents = found.flatMap((f): Subagent[] => {
    const fields = format.subagent(f, records);
    return fields
      ? [{ id: f.id, bytes: f.bytes, lastWrite: f.lastWrite, ...fields }]
      : [];
  });
  if (
    session.agent === "pi" &&
    session.kind === "path" &&
    subagents.some((s) => s.context?.window === null && s.model?.model)
  ) {
    const windows = await piContextWindows(session.value, ssh, signal);
    for (const s of subagents) {
      if (s.context && s.context.window === null && s.model?.model) {
        const win = windows.get(s.model.model);
        if (win !== undefined) s.context = { ...s.context, window: win };
      }
    }
  }
  const start = (s: Subagent) => s.startedAt ?? s.lastWrite ?? 0;
  return subagents.sort((a, b) => start(a) - start(b));
}

const FORMATS: Record<string, Format> = {
  claude: {
    // A meta file sits next to each subagent's transcript. Nested subagents
    // sit in the same folder. The start is the first time in the subagent's
    // own part: a fork can start with a copy of another subagent's history.
    script(_, each) {
      return `for m in "\${p%.jsonl}"/subagents/agent-*.meta.json; do
id=\${m##*/agent-}
id=\${id%.meta.json}
${each(`echo "meta $(tr -d '\\n' < "$m")"
${subagentBase("claude")}
echo "start $(tail -c +$((base + 1)) "$f" | LC_ALL=C grep -a -m 1 -o '"timestamp":"[^"]*"' | head -n 1 | cut -d '"' -f 4)"
tail -c +$((base + 1)) "$f" | LC_ALL=C grep -a -F '"type":"assistant"' | LC_ALL=C grep -a -v -F '"model":"<synthetic>"' | tail -n 1 | LC_ALL=C sed 's/^/usage /'
tail -c +$((base + 1)) "$f" | LC_ALL=C grep -a -F '"type":"api-request"' | tail -n 1 | LC_ALL=C sed 's/^/req /'`)}
done`;
    },
    subagent(f) {
      const meta = json(f.lines.get("meta")) as {
        name?: unknown;
        agentType?: unknown;
        description?: unknown;
        finished?: unknown;
        parentAgentId?: unknown;
        toolUseId?: unknown;
        model?: unknown;
      };
      const usageLine = json(f.lines.get("usage")) as {
        effort?: unknown;
        isApiErrorMessage?: unknown;
        message?: {
          model?: unknown;
          usage?: {
            input_tokens?: unknown;
            cache_creation_input_tokens?: unknown;
            cache_read_input_tokens?: unknown;
            output_tokens?: unknown;
          };
        };
      };
      const reqLine = json(f.lines.get("req")) as {
        params?: {
          model?: unknown;
          output_config?: { effort?: unknown };
        };
      };
      const realModel = (v: unknown) => {
        const s = nonEmpty(v);
        return s && s !== "<synthetic>" ? s : null;
      };
      const metaModel = nonEmpty(meta.model);
      const modelId =
        realModel(usageLine.message?.model) ??
        realModel(reqLine.params?.model) ??
        (metaModel && metaModel !== "inherit" ? metaModel : null);
      const effort =
        nonEmpty(usageLine.effort) ??
        nonEmpty(reqLine.params?.output_config?.effort);
      const u = usageLine.message?.usage;
      const tokens =
        num(u?.input_tokens) +
        num(u?.cache_creation_input_tokens) +
        num(u?.cache_read_input_tokens) +
        num(u?.output_tokens);
      const parent = text(meta.parentAgentId);
      return {
        label: text(meta.name) ?? text(meta.agentType) ?? "subagent",
        description: text(meta.description),
        startedAt: time(f.lines.get("start")),
        // Older versions and teammates never write `finished`.
        done: meta.finished === true ? true : null,
        // spawnDepth counts from 0 for teammates, so a teammate's subagent
        // has 1. Only parentAgentId tells a nested subagent.
        depth: parent ? 2 : 1,
        parent,
        call: text(meta.toolUseId),
        model: setting(modelId, effort),
        context:
          !usageLine.isApiErrorMessage && tokens > 0
            ? { tokens, window: CLAUDE_CONTEXT_WINDOW }
            : null,
      };
    },
  },

  codex: {
    // The agent's transcript records each child it started, with its thread
    // ID. Newer rollouts also record each task a child completed and each
    // message it got. Older ones repeat their parent's records, so of them
    // the list keeps only the starts. The IDs pass the grep only with hex
    // digits and hyphens. A child's first line has its start time and
    // nickname.
    script(_, each) {
      return `records=$(LC_ALL=C grep -a -F -e '"type":"SubAgentActivity"' -e '"type":"sub_agent_activity"' "$p" | grep -a -F -e '"type":"SubAgentActivity"' -e '"kind":"started"')
printf '%s\\n' "$records" | sed 's/^/record /'
for id in $(printf '%s\\n' "$records" | grep -F '"kind":"started"' | grep -o '"agent_thread_id":"[0-9a-f-]*"' | cut -d '"' -f 4 | sort -u); do
${each(`head -c 2048 "$f" | head -n 1 | grep -a -o -E '"(timestamp|agent_nickname)":"[^"]*"' | sed -n 's/^"timestamp":"\\(.*\\)"$/start \\1/p; s/^"agent_nickname":"\\(.*\\)"$/label \\1/p'
LC_ALL=C grep -a -F '"type":"thread_settings_applied"' "$f" | tail -n 1 | LC_ALL=C sed 's/^/settings /'
LC_ALL=C grep -a -F '"type":"turn_context"' "$f" | tail -n 1 | LC_ALL=C sed 's/^/turn /'
LC_ALL=C grep -a -F '"type":"token_count"' "$f" | LC_ALL=C grep -a -F '"last_token_usage":{' | tail -n 1 | LC_ALL=C sed 's/^/usage /'`)}
done`;
    },
    subagent(f, records) {
      type Activity = {
        type?: unknown;
        kind?: unknown;
        agent_thread_id?: unknown;
        agent_path?: unknown;
        id?: unknown;
        event_id?: unknown;
      };
      // Newer rollouts hold the record in `payload.item`, older ones in `payload`.
      const own = (records as { payload?: Activity & { item?: Activity } }[])
        .map((r) => r.payload?.item ?? r.payload)
        .filter((r) => r?.agent_thread_id === f.id);
      const started = own.find((r) => r?.kind === "started");
      const path = text(started?.agent_path);
      // Only newer rollouts record that a child completed a task. Before
      // its first task completed, it works on that task. After, a message
      // may give it another one, so only a completion as its last record
      // says that it is done.
      let done: boolean | null = null;
      if (started?.type === "SubAgentActivity") {
        if (!own.some((r) => r?.kind === "completed")) done = false;
        else if (own.at(-1)?.kind === "completed") done = true;
      }
      const settingsLine = json(f.lines.get("settings")) as {
        timestamp?: unknown;
        payload?: {
          thread_settings?: { model?: unknown; reasoning_effort?: unknown };
        };
      };
      const turnLine = json(f.lines.get("turn")) as {
        timestamp?: unknown;
        payload?: { model?: unknown; effort?: unknown };
      };
      const tsSettings = time(settingsLine.timestamp) ?? -Infinity;
      const tsTurn = time(turnLine.timestamp) ?? -Infinity;
      const settingsModel = nonEmpty(
        settingsLine.payload?.thread_settings?.model,
      );
      const settingsEffort = nonEmpty(
        settingsLine.payload?.thread_settings?.reasoning_effort,
      );
      const turnModel = nonEmpty(turnLine.payload?.model);
      const turnEffort = nonEmpty(turnLine.payload?.effort);
      const [modelId, effort] =
        tsSettings > tsTurn
          ? [settingsModel ?? turnModel, settingsEffort ?? turnEffort]
          : [turnModel ?? settingsModel, turnEffort ?? settingsEffort];
      const usageLine = json(f.lines.get("usage")) as {
        payload?: {
          info?: {
            last_token_usage?: { total_tokens?: unknown };
            model_context_window?: unknown;
          };
        };
      };
      const info = usageLine.payload?.info;
      const tokens = num(info?.last_token_usage?.total_tokens);
      const win = posNum(info?.model_context_window);
      return {
        label: f.lines.get("label") || path || "subagent",
        description: path,
        startedAt: time(f.lines.get("start")),
        done,
        depth: 1,
        parent: null,
        // The ID of the spawn_agent call.
        call: text(started?.id) ?? text(started?.event_id),
        model: setting(modelId, effort),
        context: tokens > 0 ? { tokens, window: win } : null,
      };
    },
  },

  pi: {
    // A child's first line names the agent's transcript as parentSession.
    // The agent's transcript holds the result of each Agent call and, once
    // a child ended, its record.
    script(session, each) {
      return `LC_ALL=C grep -a -F -e '"toolName":"Agent"' -e '"customType":"subagents:record"' "$p" | sed 's/^/record /'
head -v -n 1 -- ${shellQuote(piSessionsRoot(session.value))}/*/*.jsonl 2>/dev/null | grep -a -B 1 -F ${shellQuote(JSON.stringify(session.value))} | sed -n 's/^==> \\(.*\\) <==$/\\1/p' | while IFS= read -r c; do
id=\${c##*_}
id=\${id%.jsonl}
${each(`echo "header $(head -n 1 "$f")"
echo "info $(head -n 8 "$f" | grep -a -m 1 -F '"type":"session_info"')"
LC_ALL=C grep -a -F '"type":"model_change"' "$f" | tail -n 1 | LC_ALL=C sed 's/^/model /'
LC_ALL=C grep -a -F '"type":"thinking_level_change"' "$f" | tail -n 1 | LC_ALL=C sed 's/^/effort /'
LC_ALL=C grep -a -F '"message":{"role":"assistant"' "$f" | LC_ALL=C grep -a -v -F -e '"stopReason":"aborted"' -e '"stopReason":"error"' | tail -n 1 | LC_ALL=C sed 's/^/usage /'`)}
done`;
    },
    subagent(f, records) {
      type Line = {
        timestamp?: unknown;
        name?: unknown;
        customType?: unknown;
        provider?: unknown;
        modelId?: unknown;
        thinkingLevel?: unknown;
        data?: { id?: unknown; description?: unknown };
        message?: {
          role?: unknown;
          toolCallId?: unknown;
          provider?: unknown;
          model?: unknown;
          thinkingLevel?: unknown;
          usage?: { totalTokens?: unknown };
          details?: {
            agentId?: unknown;
            description?: unknown;
            subagentType?: unknown;
          };
        };
      };
      // The pi-subagents extension names a child "<type>#<the start of its
      // agent ID>", and the agent's records name the whole agent ID. Pi's
      // /fork and /clone also write parentSession, but such a session has
      // no such records, so it stays out.
      // lessismore: a child of an Agent call that waits for it has neither
      // record before it ends, so it shows only then. Revisit when the
      // list should show running children of such calls.
      const header = json(f.lines.get("header")) as Line;
      const info = json(f.lines.get("info")) as Line;
      const [type, prefix] = (text(info.name) ?? "").split("#");
      const names = (id: unknown) => !!prefix && !!text(id)?.startsWith(prefix);
      const lines = records as Line[];
      const result = lines.find(
        (r) =>
          r.message?.role === "toolResult" && names(r.message.details?.agentId),
      )?.message;
      const record = lines.find(
        (r) => r.customType === "subagents:record" && names(r.data?.id),
      );
      if (!type || (!result && !record)) return null;
      const modelLine = json(f.lines.get("model")) as Line;
      const effortLine = json(f.lines.get("effort")) as Line;
      const usageLine = json(f.lines.get("usage")) as Line;
      const changeProvider = nonEmpty(modelLine.provider);
      const changeId = nonEmpty(modelLine.modelId);
      const changeModel =
        changeProvider && changeId ? `${changeProvider}/${changeId}` : null;
      const msg = usageLine.message;
      const msgProvider = nonEmpty(msg?.provider);
      const msgModelId = nonEmpty(msg?.model);
      const usageModel =
        msgProvider && msgModelId ? `${msgProvider}/${msgModelId}` : null;
      const modelId = changeModel ?? usageModel;
      const effort =
        nonEmpty(effortLine.thinkingLevel) ?? nonEmpty(msg?.thinkingLevel);
      const tokens = num(msg?.usage?.totalTokens);
      return {
        label: type,
        description:
          text(result?.details?.description) ?? text(record?.data?.description),
        startedAt: time(header.timestamp),
        done: record !== undefined,
        depth: 1,
        parent: null,
        call: text(result?.toolCallId),
        model: setting(modelId, effort),
        context: tokens > 0 ? { tokens, window: null } : null,
      };
    },
  },

  grok: {
    // The agent keeps a meta file for each child it started. The first line
    // of the agent's transcript that names the child's ID and a tool call
    // is the result of the spawn_subagent call.
    script(_, each) {
      return `for m in "\${p%/*}"/subagents/*/meta.json; do
id=\${m%/meta.json}
id=\${id##*/}
${each(`echo "meta $(tr -d '\\n' < "$m")"
echo "call $(LC_ALL=C grep -a -F -e "$id" "$p" | grep -a -m 1 -o '"toolCallId":"[^"]*"' | head -n 1 | cut -d '"' -f 4)"`)}
done`;
    },
    subagent(f) {
      const meta = json(f.lines.get("meta")) as {
        subagent_type?: unknown;
        description?: unknown;
        started_at?: unknown;
        completed_at?: unknown;
      };
      return {
        label: text(meta.subagent_type) ?? "subagent",
        description: text(meta.description),
        startedAt: time(meta.started_at),
        done: text(meta.completed_at) !== null,
        depth: 1,
        parent: null,
        call: f.lines.get("call") || null,
        model: null,
        context: null,
      };
    },
  },

  antigravity: {
    // Each invoke_subagent result names the child's conversationId, whose
    // transcript sits in the same brain/ folder with sender=<parent> on line 1
    // (BRIEF.org, "Antigravity's ACP mode"). The parent's transcript holds the call's Role,
    // TypeName, and Prompt, and records child messages, errors, follow-ups,
    // manage_subagents kills, and server restarts.
    script(_, each) {
      return `LC_ALL=C grep -a -F -e '"name":"invoke_subagent"' -e '"name":"send_message"' -e '"name":"manage_subagents"' -e 'Created the following subagent:' -e '[Message] timestamp=' "$p" | sed 's/^/record /'
for id in $(LC_ALL=C grep -a -F 'Created the following subagent:' "$p" | grep -a -o -E 'conversationId\\\\": *\\\\"[A-Za-z0-9_-]+\\\\"' | sed 's/.*\\\\"\\([A-Za-z0-9_-]*\\)\\\\"/\\1/' | sort -u); do
${each(`echo "start $(head -n 1 "$f" | head -c 512 | grep -a -m 1 -o '"created_at":"[^"]*"' | cut -d '"' -f 4)"
LC_ALL=C grep -a -F '"type":"PLANNER_RESPONSE"' "$f" | tail -n 1 | LC_ALL=C sed 's/^/usage /'`)}
done`;
    },
    subagent(f, records) {
      type Step = {
        step_index?: unknown;
        source?: unknown;
        type?: unknown;
        status?: unknown;
        content?: unknown;
        tool_calls?: { name?: unknown; args?: Record<string, unknown> }[];
      };
      const steps = records as Step[];
      const marker = "Created the following subagent:\n";
      const created = steps.find((s) => {
        if (s.type !== "GENERIC" || s.status === "ERROR") return false;
        const body = text(s.content);
        if (!body) return false;
        const trimmed = body.replace(/^((Created|Completed) At: .*\n)+/, "");
        if (!trimmed.startsWith(marker)) return false;
        const obj = json(
          trimmed.slice(marker.length).match(/^\{[^}]*\}/)?.[0],
        ) as { conversationId?: unknown };
        return obj.conversationId === f.id;
      });
      const callIndex =
        typeof created?.step_index === "number" ? created.step_index : null;
      let invokeArgs: Record<string, unknown> | undefined;
      if (callIndex !== null) {
        for (const s of steps) {
          if (s.type !== "PLANNER_RESPONSE" || typeof s.step_index !== "number")
            continue;
          const c = s.tool_calls?.[callIndex - s.step_index - 1];
          if (c?.name === "invoke_subagent") {
            invokeArgs = c.args;
            break;
          }
        }
      }
      const role = text(invokeArgs?.Role);
      const typeName = text(invokeArgs?.TypeName);
      const prompt = text(invokeArgs?.Prompt);
      const description =
        prompt
          ?.split("\n")
          .map((line) => line.trim())
          .find(Boolean)
          ?.slice(0, 200) ?? (role ? typeName : null);
      let done: boolean | null = created ? false : null;
      const after = callIndex ?? -1;
      for (const s of steps) {
        if (typeof s.step_index === "number" && s.step_index <= after) continue;
        if (s.source === "SYSTEM" && s.type === "SYSTEM_MESSAGE") {
          const body = text(s.content) ?? "";
          if (
            body.includes(`sender=${f.id} `) ||
            body.includes(`with id "${f.id}" encountered an error`) ||
            body.includes(
              "All your subagents and background tasks have been stopped due to server restart",
            )
          ) {
            done = true;
          }
        } else if (
          s.type === "PLANNER_RESPONSE" &&
          Array.isArray(s.tool_calls)
        ) {
          for (const c of s.tool_calls) {
            if (c.name === "send_message" && c.args?.Recipient === f.id) {
              // A follow-up message may start another turn, as Codex's does.
              if (done === true) done = null;
            } else if (c.name === "manage_subagents") {
              const ids = c.args?.ConversationIds;
              if (
                c.args?.Action === "kill_all" ||
                (c.args?.Action === "kill" &&
                  Array.isArray(ids) &&
                  ids.includes(f.id))
              ) {
                done = true;
              }
            }
          }
        }
      }
      const usageLine = json(f.lines.get("usage")) as {
        model?: unknown;
        input_tokens?: unknown;
        cache_read_tokens?: unknown;
        output_tokens?: unknown;
      };
      const rawModel = nonEmpty(usageLine.model);
      const split = rawModel ? splitLevel(rawModel) : null;
      const tokens =
        typeof usageLine.input_tokens === "number"
          ? usageLine.input_tokens +
            num(usageLine.cache_read_tokens) +
            num(usageLine.output_tokens)
          : 0;
      return {
        label: role || typeName || "subagent",
        description,
        startedAt: time(f.lines.get("start")),
        done,
        depth: 1,
        parent: null,
        call: callIndex === null ? null : String(callIndex),
        model: split ? setting(split.base, split.level) : null,
        context: tokens > 0 ? { tokens, window: null } : null,
      };
    },
  },
};

/** The parsed JSON object, or an empty one. The agents write the records, so each field is checked before use. */
function json(text: string | undefined): object {
  try {
    const value = JSON.parse(text ?? "");
    return typeof value === "object" && value !== null ? value : {};
  } catch {
    return {};
  }
}

function text(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function nonEmpty(value: unknown): string | null {
  return typeof value === "string" && value ? value : null;
}

function num(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : 0;
}

function posNum(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : null;
}

function setting(
  model: string | null,
  effort: string | null,
): ModelSetting | null {
  return model || effort ? { model, effort } : null;
}

/** An ISO time in ms since the epoch, or null. */
function time(value: unknown): number | null {
  const ms = typeof value === "string" ? Date.parse(value) : Number.NaN;
  return Number.isNaN(ms) ? null : ms;
}
