// The prompt box's suggestions from a local model: when config.yaml's
// completion.copilot-model names a model instead of github, the server asks
// llama-server's /infill endpoint for the text at the cursor. The document is
// the one that GitHub Copilot gets (src/page/copilot.ts), and it stays on the
// machine. llama-server answers each token's probability, so a suggestion ends
// before the first token that the model is unsure of (completion.copilot-gate).
// A replay of Robert's past prompts picked the models and the defaults:
// ~/projects/ai/completion-eval/report.org.
//
// This file is the only one that calls llama-server. Tests and checks give the
// dashboard a stand-in (`askCopilot` in startDashboard's options).

import type { CompletionSettings } from "../page/completion.ts";
import { nextPart } from "../page/copilot.ts";
import { errorMessage } from "../shared/errors.ts";
import type { CopilotInput } from "./copilot.ts";

/** A token of llama-server's answer: its bytes, since a token can hold part of a character, and its log probability. */
export interface LlamaToken {
  bytes: number[];
  logprob: number;
}

/** The settings that shape a suggestion. */
type Shape = Pick<
  CompletionSettings,
  "copilotGate" | "copilotMaxWords" | "copilotStopAtNewline"
>;

const WORD = /[\p{L}\p{N}_]/u;

const decode = (tokens: LlamaToken[]) =>
  new TextDecoder()
    .decode(new Uint8Array(tokens.flatMap((t) => t.bytes)))
    .replace(/�+$/, "");

/**
 * The suggestion from the tokens of an answer: up to the first token whose
 * probability is below the gate, up to the first newline, and at most
 * copilot-max-words words. When the gate or the token cap (`capped`) cut it
 * inside a word, the part of the word goes, so only whole words show. A text
 * that starts a heading or a quote, or names the document's sections, belongs
 * to the document around the draft and shows nothing.
 */
export function suggestion(
  tokens: LlamaToken[],
  capped: boolean,
  shape: Shape,
): string {
  const gated = tokens.findIndex(
    (t) => Math.exp(t.logprob) < shape.copilotGate,
  );
  const kept = gated < 0 ? tokens : tokens.slice(0, gated);
  let text = decode(kept);
  const newline = shape.copilotStopAtNewline ? text.indexOf("\n") : -1;
  if (newline >= 0) text = text.slice(0, newline);
  else {
    // The next character, or none known after the cap: then the last word may go on.
    const next = gated < 0 ? (capped ? "x" : "") : decode(tokens.slice(gated));
    if (WORD.test(next.charAt(0))) text = text.replace(/[\p{L}\p{N}_]+$/u, "");
  }
  if (shape.copilotMaxWords > 0) {
    let words = "";
    for (
      let i = 0;
      i < shape.copilotMaxWords && words.length < text.length;
      i++
    )
      words += nextPart(text.slice(words.length), "word");
    text = words;
  }
  text = text.replace(/\s+$/, "");
  const structure =
    /^\s*(#{1,6} |>)/.test(text) ||
    /The agent's reply|My instruction/.test(text);
  return structure ? "" : text;
}

/** The request body of /infill for the text at the cursor. */
export function infillBody(input: CopilotInput, settings: CompletionSettings) {
  return {
    model: settings.copilotModel,
    input_prefix: input.before + input.draft.slice(0, input.cursor),
    input_suffix: input.draft.slice(input.cursor) + input.after,
    input_extra: [],
    n_predict: settings.copilotMaxTokens,
    temperature: settings.copilotTemperature,
    n_probs: 1,
    stop: settings.copilotStopAtNewline ? ["\n"] : [],
    // The conversation before the draft stays the same between pauses, so the
    // server reuses its cache and processes only the newly typed text.
    cache_prompt: true,
  };
}

/** Asks llama-server for the suggestion at the cursor: one text, or none when the model is unsure. */
export async function askLlama(
  input: CopilotInput,
  settings: CompletionSettings,
  signal: AbortSignal,
): Promise<string[]> {
  const url = new URL("/infill", settings.copilotLlamaServer);
  let res: Response;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(infillBody(input, settings)),
      signal,
    });
  } catch (err) {
    if (signal.aborted) throw err;
    throw new Error(
      `llama-server at ${url.origin} does not answer: ${errorMessage(err)}`,
    );
  }
  const answer = await res.json().catch(() => null);
  if (!res.ok)
    throw new Error(
      `llama-server: ${answer?.error?.message ?? `${res.status} ${res.statusText}`}`,
    );
  const text = suggestion(
    answer?.completion_probabilities ?? [],
    answer?.stop_type === "limit",
    settings,
  );
  return text ? [text] : [];
}
