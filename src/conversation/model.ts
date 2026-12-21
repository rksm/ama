// The model and the effort that an agent's program uses, as its transcript
// records them last. The conversation page's model switch shows them
// (src/server/models.ts). Each format records them in lines of their own,
// apart from the conversation:
//
// - Claude Code (2.1.316 and later): an `api-request` line for each request
//   to the model, with the model and the effort it sent. So a switch shows
//   only with the next request. A terminal's main thread marks its requests
//   `repl_main_thread`, and an Agent SDK conversation's, such as a runner's,
//   `sdk`.
// - Codex (0.166): a `thread_settings_applied` event at the start of each
//   turn and at each switch.
// - Pi: `model_change` and `thinking_level_change` entries at the session's
//   start and at each switch. Pi calls the effort its thinking level.
// - Antigravity: each `PLANNER_RESPONSE` step of `transcript_full.jsonl`
//   names its `model`, such as `gemini-3.8-flash-high`, which `splitLevel`
//   splits into the family and the effort.
//
// lessismore: the newest such lines win, also on an abandoned Pi branch.
// Revisit when Pi's /tree shows the wrong model.

import { splitLevel } from "./antigravity.ts";
import {
  type Agent,
  runScript,
  type Ssh,
  shellQuote,
  transcript,
} from "./read.ts";

/**
 * A model as the transcript names it: Claude's and Codex's model ID, or
 * Pi's `<provider>/<id>`. Each field is null when no line names it.
 */
export interface ModelSetting {
  model: string | null;
  effort: string | null;
}

type Line = Record<string, unknown>;

/** The text in each line that names the model or the effort, and what such a line names. */
const FORMATS: Record<
  string,
  { lines: string[]; read(line: Line): Partial<ModelSetting> }
> = {
  claude: {
    lines: ['"type":"api-request"'],
    read(e) {
      // Requests from elsewhere, such as a subagent's, can use other models.
      if (
        e.type !== "api-request" ||
        (e.querySource !== "repl_main_thread" && e.querySource !== "sdk")
      ) {
        return {};
      }
      const params = object(e.params);
      return {
        model: text(params.model) ?? undefined,
        effort: text(object(params.output_config).effort) ?? undefined,
      };
    },
  },
  codex: {
    lines: ['"type":"thread_settings_applied"'],
    read(e) {
      const payload = object(e.payload);
      if (payload.type !== "thread_settings_applied") return {};
      const settings = object(payload.thread_settings);
      return {
        model: text(settings.model) ?? undefined,
        effort: text(settings.reasoning_effort) ?? undefined,
      };
    },
  },
  pi: {
    lines: ['"type":"model_change"', '"type":"thinking_level_change"'],
    read(e) {
      if (e.type === "model_change") {
        const provider = text(e.provider);
        const id = text(e.modelId);
        return provider && id ? { model: `${provider}/${id}` } : {};
      }
      if (e.type === "thinking_level_change") {
        return { effort: text(e.thinkingLevel) ?? undefined };
      }
      return {};
    },
  },
  antigravity: {
    lines: ['"type":"PLANNER_RESPONSE"'],
    read(e) {
      if (e.type !== "PLANNER_RESPONSE") return {};
      const model = text(e.model);
      if (!model) return {};
      const { base, level } = splitLevel(model);
      return { model: base, effort: level };
    },
  },
};

const UNKNOWN: ModelSetting = { model: null, effort: null };
/** The newest lines that name a model or an effort. Pi writes them only at a switch. */
const LINES = 20;

/** Reads the transcript's model and effort, on this machine or over SSH. */
export async function readModel(agent: Agent, ssh: Ssh): Promise<ModelSetting> {
  const format = FORMATS[agent.conversation?.agent ?? ""];
  const file = transcript(agent);
  if (!format || !file) return UNKNOWN;
  // grep needs -a, or a file with a NUL byte counts as binary.
  const patterns = format.lines.map((l) => `-e ${shellQuote(l)}`).join(" ");
  const text = await runScript(
    `${file.find}\nLC_ALL=C grep -a -F ${patterns} "$f" | tail -n ${LINES}`,
    ssh,
    undefined,
    "reading the model",
  );
  return text === null
    ? UNKNOWN
    : modelSetting(agent.conversation?.agent ?? "", text);
}

/** The model and effort that the last of the lines in `text` name. */
export function modelSetting(format: string, text: string): ModelSetting {
  const read = FORMATS[format]?.read;
  let setting = UNKNOWN;
  for (const line of text.split("\n")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue; // such as a line the agent is still writing
    }
    const named = read?.(object(parsed)) ?? {};
    setting = {
      model: named.model !== undefined ? named.model : setting.model,
      effort: named.effort !== undefined ? named.effort : setting.effort,
    };
  }
  return setting;
}

function object(value: unknown): Line {
  return value && typeof value === "object" ? (value as Line) : {};
}

function text(value: unknown): string | null {
  return typeof value === "string" && value ? value : null;
}
