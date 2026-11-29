import { expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { modelSetting, readModel } from "./model.ts";

// Lines as the grep in readModel keeps them, cut down to the fields it reads.
const lines = (...objects: object[]) =>
  objects.map((o) => JSON.stringify(o)).join("\n");

test("Claude's last request of the main thread names the model and effort", () => {
  const request = (querySource: string, model: string, effort?: string) => ({
    type: "api-request",
    querySource,
    params: { model, ...(effort ? { output_config: { effort } } : {}) },
  });
  const text = lines(
    request("repl_main_thread", "claude-opus-5-5", "xhigh"),
    request("repl_main_thread", "claude-sonnet-5-5", "high"),
    // A subagent's request.
    request("agent:custom", "claude-haiku-5-5"),
  );
  expect(modelSetting("claude", text)).toEqual({
    model: "claude-sonnet-5-5",
    effort: "high",
  });
});

test("An Agent SDK conversation's requests name the model and effort too", () => {
  // Matches the SDK transcript lines written on a model switch.
  const text = lines(
    {
      type: "api-request",
      querySource: "sdk",
      params: { model: "claude-haiku-5-5", output_config: { effort: "low" } },
    },
    {
      type: "api-request",
      querySource: "agent:builtin:general-purpose",
      params: { model: "claude-opus-5-5" },
    },
  );
  expect(modelSetting("claude", text)).toEqual({
    model: "claude-haiku-5-5",
    effort: "low",
  });
});

test("A Claude request without an effort keeps the one before", () => {
  const text = lines(
    {
      type: "api-request",
      querySource: "repl_main_thread",
      params: { model: "claude-opus-5-5", output_config: { effort: "max" } },
    },
    {
      type: "api-request",
      querySource: "repl_main_thread",
      params: { model: "claude-haiku-5-5" },
    },
  );
  expect(modelSetting("claude", text)).toEqual({
    model: "claude-haiku-5-5",
    effort: "max",
  });
});

test("Codex's thread settings name the model and effort", () => {
  const settings = (model: string, reasoning_effort: string) => ({
    type: "event_msg",
    payload: {
      type: "thread_settings_applied",
      thread_settings: { model, reasoning_effort },
    },
  });
  const text = lines(
    settings("gpt-6-astra", "medium"),
    settings("gpt-6-luna", "high"),
  );
  expect(modelSetting("codex", text)).toEqual({
    model: "gpt-6-luna",
    effort: "high",
  });
});

test("Pi's model and thinking level come from their own entries", () => {
  const text = lines(
    {
      type: "model_change",
      provider: "openrouter",
      modelId: "meta/muse-wonder",
    },
    { type: "thinking_level_change", thinkingLevel: "medium" },
    {
      type: "model_change",
      provider: "openrouter",
      modelId: "qwen/qwen3.8-max-0902",
    },
  );
  expect(modelSetting("pi", text)).toEqual({
    model: "openrouter/qwen/qwen3.8-max-0902",
    effort: "medium",
  });
});

test("Antigravity's newest model step names the family and the effort", () => {
  const fixture = readFileSync(
    join(import.meta.dir, "fixtures", "antigravity", "transcript_full.jsonl"),
    "utf8",
  );
  // The session starts on gemini-3.8-flash-low and resumes on gemini-4-hydrogen-high.
  expect(modelSetting("antigravity", fixture)).toEqual({
    model: "gemini-4-hydrogen",
    effort: "high",
  });
  // A later model without an effort clears the effort from before.
  const switched = lines(
    { type: "PLANNER_RESPONSE", model: "gemini-3.8-flash-high" },
    { type: "PLANNER_RESPONSE", model: "claude-opus-5-5" },
  );
  expect(modelSetting("antigravity", switched)).toEqual({
    model: "claude-opus-5-5",
    effort: null,
  });
});

test("readModel greps an Antigravity transcript in its Gemini folder", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ama-agy-model-"));
  const id = "114600cd-f536-4576-9d7e-f41f20897926";
  const logs = join(
    dir,
    "antigravity-cli",
    "brain",
    id,
    ".system_generated",
    "logs",
  );
  mkdirSync(logs, { recursive: true });
  cpSync(
    join(import.meta.dir, "fixtures", "antigravity", "transcript_full.jsonl"),
    join(logs, "transcript_full.jsonl"),
  );
  try {
    expect(
      await readModel(
        {
          conversation: {
            agent: "antigravity",
            kind: "id",
            value: id,
            configDir: dir,
          },
        },
        null,
      ),
    ).toEqual({ model: "gemini-4-hydrogen", effort: "high" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Lines that do not parse or name nothing leave the setting unknown", () => {
  // A prompt that quotes the text the grep looks for, and a cut line.
  const text = `${lines({ type: "user", text: '"type":"api-request"' })}\n{"type":"api-req`;
  expect(modelSetting("claude", text)).toEqual({ model: null, effort: null });
});
