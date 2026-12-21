// One small append per model invocation, independent of the transcript
// cache and of the agent's lifecycle. Never store prompts or model answers.
import { appendFileSync } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { ModelOptions, ModelRun } from "../ai/summary.ts";
import { errorMessage } from "../shared/errors.ts";
import {
  SUMMARY_TRIGGERS,
  SUMMARY_USES,
  type SummaryCall,
} from "../view/stats-summaries.ts";

function valid(c: SummaryCall) {
  return (
    c &&
    Number.isSafeInteger(c.at) &&
    c.at > 0 &&
    typeof c.use === "string" &&
    Object.hasOwn(SUMMARY_USES, c.use) &&
    typeof c.trigger === "string" &&
    Object.hasOwn(SUMMARY_TRIGGERS, c.trigger) &&
    typeof c.machine === "string" &&
    typeof c.model === "string" &&
    typeof c.effort === "string" &&
    typeof c.fast === "boolean" &&
    typeof c.failed === "boolean" &&
    (c.tokens === null ||
      (c.tokens &&
        [
          c.tokens.input,
          c.tokens.cacheRead,
          c.tokens.cacheWrite,
          c.tokens.output,
        ].every((n) => Number.isSafeInteger(n) && n >= 0)))
  );
}

export class SummaryUsage {
  readonly calls: SummaryCall[] = [];
  private file?: string;
  private newline = false;
  error?: string;

  async load(stateDir: string) {
    this.file = join(stateDir, "summary-usage.jsonl");
    try {
      await mkdir(stateDir, { recursive: true });
      const text = await readFile(this.file, "utf8");
      this.newline = !!text && !text.endsWith("\n");
      for (const line of text.split("\n")) {
        if (!line) continue;
        try {
          const call = JSON.parse(line);
          if (valid(call)) {
            this.calls.push(call);
            continue;
          }
        } catch {}
        this.error = "Some summary usage records could not be read.";
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT")
        this.error = errorMessage(err);
    }
  }

  track(
    options: ModelOptions,
    machine: string,
    use: SummaryCall["use"],
    trigger: SummaryCall["trigger"],
  ): ModelRun {
    const { effort, fast } = options;
    return {
      ...options,
      onUsage: (used, failed) => {
        const call = {
          at: Date.now(),
          machine,
          use,
          trigger,
          // Claude names the full model, which the prices know, also for an alias.
          model: used?.model ?? options.model,
          effort,
          fast,
          tokens: used && {
            input: used.input,
            cacheRead: used.cacheRead,
            cacheWrite: used.cacheWrite,
            output: used.output,
          },
          failed,
        };
        this.calls.push(call);
        if (!this.file) return;
        try {
          appendFileSync(
            this.file,
            `${this.newline ? "\n" : ""}${JSON.stringify(call)}\n`,
          );
          this.newline = false;
        } catch (err) {
          this.newline = true;
          this.error = `Could not save summary usage: ${errorMessage(err)}`;
          console.error(this.error);
        }
      },
    };
  }
}
