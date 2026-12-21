import { afterAll, expect, test } from "bun:test";
import { DEFAULT_COMPLETION } from "../page/completion.ts";
import { askLlama, type LlamaToken, suggestion } from "./llama.ts";

/** A token of an answer, with its probability. */
const token = (text: string, p: number): LlamaToken => ({
  bytes: [...new TextEncoder().encode(text)],
  logprob: Math.log(p),
});
const shape = {
  copilotGate: 0.6,
  copilotMaxWords: 0,
  copilotStopAtNewline: true,
};

test("a suggestion ends before the first unsure token, and keeps whole words", () => {
  const tokens = [token(" run", 0.9), token(" the", 0.8), token(" te", 0.7)];
  expect(suggestion(tokens, false, shape)).toBe(" run the te");
  // The unsure token goes on the word: the part of the word goes too.
  expect(
    suggestion(
      [...tokens.slice(0, 2), token(" te", 0.9), token("sts", 0.2)],
      false,
      shape,
    ),
  ).toBe(" run the");
  // An unsure token after a whole word keeps the word.
  expect(
    suggestion([...tokens.slice(0, 2), token(" and", 0.1)], false, shape),
  ).toBe(" run the");
  // The token cap may end in a word, so its last word goes.
  expect(suggestion(tokens, true, shape)).toBe(" run the");
  // Mid-word, the first token finishes the word.
  expect(
    suggestion([token("es", 0.95), token(" for", 0.3)], false, shape),
  ).toBe("es");
  expect(suggestion([token(" run", 0.5)], false, shape)).toBe("");
  expect(suggestion([], false, shape)).toBe("");
});

test("a suggestion ends at a newline, at the word limit, and never starts the document's next section", () => {
  const tokens = [token(" run it", 0.9), token("\n", 0.9), token("Then", 0.9)];
  expect(suggestion(tokens, false, shape)).toBe(" run it");
  expect(
    suggestion(tokens, false, { ...shape, copilotStopAtNewline: false }),
  ).toBe(" run it\nThen");
  expect(suggestion(tokens, false, { ...shape, copilotMaxWords: 1 })).toBe(
    " run",
  );
  expect(suggestion([token("## The agent's reply", 0.9)], false, shape)).toBe(
    "",
  );
  expect(suggestion([token("> Sure", 0.9)], false, shape)).toBe("");
  // A character split over two tokens comes out whole.
  const [a, b] = [[0xc3], [0xbc, 0x62]];
  expect(
    suggestion(
      [
        { bytes: a as number[], logprob: 0 },
        { bytes: b as number[], logprob: 0 },
      ],
      false,
      shape,
    ),
  ).toBe("üb");
});

// A stand-in llama-server: it keeps the request bodies and answers from `answers`.
const bodies: Record<string, unknown>[] = [];
let answer: { status: number; json: unknown } = { status: 200, json: {} };
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(req) {
    bodies.push({ path: new URL(req.url).pathname, ...(await req.json()) });
    return Response.json(answer.json, { status: answer.status });
  },
});
afterAll(() => server.stop(true));

const settings = {
  ...DEFAULT_COMPLETION,
  copilotLlamaServer: `http://127.0.0.1:${server.port}`,
};
const input = {
  before: "# Notes\n\n## My instruction\n\n",
  draft: "Please run just check and fix the issues",
  after: "\n\n## The agent's reply\n\n> ",
  cursor: 10,
  more: false,
};
const ask = () => askLlama(input, settings, new AbortController().signal);

test("the server asks /infill with the text around the cursor and the settings", async () => {
  answer = {
    status: 200,
    json: {
      content: " just check",
      stop_type: "eos",
      completion_probabilities: [token(" just", 0.9), token(" check", 0.7)],
    },
  };
  expect(await ask()).toEqual([" just check"]);
  expect(bodies.at(-1)).toEqual({
    path: "/infill",
    model: "qwen2.5-coder-7b",
    input_prefix: "# Notes\n\n## My instruction\n\nPlease run",
    input_suffix:
      " just check and fix the issues\n\n## The agent's reply\n\n> ",
    input_extra: [],
    n_predict: 16,
    temperature: 0,
    n_probs: 1,
    stop: ["\n"],
    cache_prompt: true,
  });
  answer = {
    status: 200,
    json: { completion_probabilities: [token(" x", 0.1)] },
  };
  expect(await ask()).toEqual([]);
});

test("a failed request names llama-server and its error", async () => {
  answer = { status: 400, json: { error: { message: "model not found" } } };
  await expect(ask()).rejects.toThrow("llama-server: model not found");
  await expect(
    askLlama(
      input,
      { ...settings, copilotLlamaServer: "http://127.0.0.1:1" },
      new AbortController().signal,
    ),
  ).rejects.toThrow("llama-server at http://127.0.0.1:1 does not answer");
});
