// Converts active conversation history across Antigravity <-> Claude Code /
// Codex through OmniSession (`omni`).
//
// Why portable bundles instead of reading a native store by session ID:
// - `ama`'s `activeEntries` + `receivedConversation` already resolves the
//   active chain across stints, starts from the newest compaction's summary
//   and kept lines, drops rewound branches, and adds the `<harness-switch>`
//   marker — without touching source stores.
// - Feeding a clean `omnisession-bundle-v1` JSON to `omni import` +
//   `omni resume imported:<uuid> --in <target> --materialize-only` lets
//   OmniSession write 100% of structured tool calls and full outputs for
//   Claude -> Antigravity, Codex -> Antigravity, and Antigravity -> Claude,
//   while isolating all OmniSession state inside a temporary `OMNISESSION_HOME`.
// - On Antigravity -> Codex, OmniSession 0.10.7 flattens tool calls to
//   documentary assistant text notes via Codex's `externalAgentConfig/import`
//   (BRIEF.org, "The harness switch").

import {
  chmod,
  mkdir,
  mkdtemp,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import {
  IMAGE_LEFT_OUT,
  type Received,
  SUMMARY_LEAD,
} from "../conversation/received.ts";
import type { History } from "./adapter.ts";
import type { Harness } from "./record.ts";

export type OmniTarget = "antigravity" | "claude" | "codex";

/**
 * Whether a harness switch between `from` and `to` converts through
 * OmniSession: the four directions between Antigravity and Claude Code or
 * Codex. All other pairs keep ama's own writers.
 */
export function usesOmniSession(from: Harness, to: Harness): boolean {
  return (
    (to === "antigravity" && (from === "claude" || from === "codex")) ||
    (from === "antigravity" && (to === "claude" || to === "codex"))
  );
}

type OmniProvider = "antigravity" | "claude" | "codex" | "pi";

const PROVIDER_MAP: Record<string, OmniProvider> = {
  antigravity: "antigravity",
  claude: "claude",
  codex: "codex",
  pi: "pi",
};

function omniProvider(harness: string): OmniProvider {
  return PROVIDER_MAP[harness] ?? "claude";
}

function isoTime(raw: string | null, fallbackMs: number): string {
  if (raw) {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
  }
  return new Date(fallbackMs).toISOString();
}

function joined(text: string, notes: string[]): string {
  return [text, ...notes].filter(Boolean).join("\n");
}

function toolInputObject(args: unknown): Record<string, unknown> {
  if (args && typeof args === "object" && !Array.isArray(args)) {
    return args as Record<string, unknown>;
  }
  return args === undefined ? {} : { input: args };
}

export interface OmniBundle {
  manifest: {
    schema_version: "1.0";
    bundle_id: string;
    created_at: string;
    source: { provider: OmniProvider; id: string };
    event_count: number;
    redactions: string[];
  };
  snapshot: {
    schema_version: "1.0";
    session: { provider: OmniProvider; id: string };
    thread_id: string;
    branch_id: string;
    captured_at: string;
    title: string;
    workspace: {
      schema_version: "1.0";
      captured_at: string;
      root: string;
      current_dir: string;
      git: Record<string, never>;
      instruction_files: string[];
      environment_names: string[];
      available_tools: string[];
    };
    events: Array<{
      schema_version: "1.0";
      event_id: string;
      thread_id: string;
      branch_id: string;
      sequence: number;
      timestamp: string;
      source: { provider: OmniProvider; native_session_id: string };
      kind: string;
      payload: Record<string, unknown>;
      sensitivity: "normal";
      replay_policy: "contextual" | "historical_only";
    }>;
  };
}

/**
 * Builds an OmniSession portable bundle v1 JSON from `ama`'s active received
 * conversation and switch marker.
 */
export function buildOmniBundle(options: {
  items: readonly Received[];
  marker: { id: string; text: string };
  source: { harness: Harness; id: string };
  cwd: string;
  nowMs?: number;
}): OmniBundle {
  const { items, marker, source, cwd } = options;
  const baseMs = options.nowMs ?? Date.now();
  const createdAt = new Date(baseMs).toISOString();
  const bundleId = crypto.randomUUID();
  const threadId = crypto.randomUUID();
  const branchId = crypto.randomUUID();
  const sourceProvider = omniProvider(source.harness);
  const sourceId = source.id || "ama-session";

  const events: OmniBundle["snapshot"]["events"] = [];
  let seq = 0;

  const push = (
    harness: string,
    time: string | null,
    kind: string,
    payload: Record<string, unknown>,
    replay_policy: "contextual" | "historical_only" = "contextual",
  ) => {
    events.push({
      schema_version: "1.0",
      event_id: crypto.randomUUID(),
      thread_id: threadId,
      branch_id: branchId,
      sequence: seq,
      timestamp: isoTime(time, baseMs + seq),
      source: {
        provider: omniProvider(harness),
        native_session_id: sourceId,
      },
      kind,
      payload,
      sensitivity: "normal",
      replay_policy,
    });
    seq += 1;
  };

  for (const item of items) {
    switch (item.kind) {
      case "summary": {
        const text = `${SUMMARY_LEAD}\n${item.text}`.trim();
        if (text) push(item.harness, item.time, "message_user", { text });
        break;
      }
      case "prompt": {
        const imageNotes = Array(item.images.length).fill(IMAGE_LEFT_OUT);
        const text = joined(item.text, imageNotes);
        if (text.trim()) {
          push(item.harness, item.time, "message_user", { text });
        }
        break;
      }
      case "reply": {
        if (item.text.trim()) {
          push(item.harness, item.time, "message_assistant", {
            text: item.text,
          });
        }
        break;
      }
      case "call": {
        const callId = `call_${seq}_${crypto.randomUUID().slice(0, 8)}`;
        const imageNotes = Array(item.images.length).fill(IMAGE_LEFT_OUT);
        const output = joined(item.output, imageNotes);
        push(
          item.harness,
          item.time,
          "tool_called",
          {
            call_id: callId,
            name: item.tool,
            input: toolInputObject(item.arguments),
          },
          "historical_only",
        );
        push(
          item.harness,
          item.time,
          item.error ? "tool_failed" : "tool_completed",
          {
            call_id: callId,
            output,
          },
          "historical_only",
        );
        break;
      }
      case "note": {
        if (item.text.trim()) {
          push(item.harness, item.time, "message_user", { text: item.text });
        }
        break;
      }
    }
  }

  // The marker ends the imported history so `readChain` finds the new stint's
  // start and renders the switch divider on the conversation page.
  push(source.harness, createdAt, "message_user", { text: marker.text });

  const firstPrompt = items.find((i) => i.kind === "prompt");
  const title =
    firstPrompt?.kind === "prompt" && firstPrompt.text.trim()
      ? firstPrompt.text.trim().slice(0, 120)
      : "Harness switch";

  return {
    manifest: {
      schema_version: "1.0",
      bundle_id: bundleId,
      created_at: createdAt,
      source: { provider: sourceProvider, id: sourceId },
      event_count: events.length,
      redactions: [],
    },
    snapshot: {
      schema_version: "1.0",
      session: { provider: sourceProvider, id: sourceId },
      thread_id: threadId,
      branch_id: branchId,
      captured_at: createdAt,
      title,
      workspace: {
        schema_version: "1.0",
        captured_at: createdAt,
        root: cwd,
        current_dir: cwd,
        git: {},
        instruction_files: [],
        environment_names: [],
        available_tools: [],
      },
      events,
    },
  };
}

/**
 * Formats a `profiles.toml` entry for OmniSession so Codex profile arguments
 * (such as `-c model_provider=...` or `--profile ...`) apply during materialization.
 * Literal `$` is doubled so OmniSession does not expand `${...}` placeholders.
 */
export function codexProfileToml(args: readonly string[]): string {
  const escaped = args.map((arg) =>
    JSON.stringify(arg.replaceAll("$", () => "$$")),
  );
  return `[profiles.ama-target]\nagent = "codex"\nargs = [${escaped.join(", ")}]\n`;
}

const MATERIALIZED_LINE =
  /(?:^|\n)Created and verified (antigravity|claude|codex):([A-Za-z0-9_-]+)\./;

/** Extracts the materialized native session ID from `omni resume --materialize-only` output. */
export function parseMaterializedSession(
  stdout: string,
  expected: OmniTarget,
): string | null {
  const match = MATERIALIZED_LINE.exec(stdout);
  if (!match || match[1] !== expected || !match[2]) return null;
  return match[2];
}

function resolveExecutable(
  command: string,
  env: Record<string, string>,
): string | null {
  if (isAbsolute(command)) return command;
  return (
    Bun.which(command, { PATH: env.PATH ?? "" }) ??
    Bun.which(command, { PATH: process.env.PATH ?? "" })
  );
}

async function runOmni(
  omni: string,
  args: string[],
  cwd: string,
  env: Record<string, string>,
): Promise<{ stdout: string; stderr: string; code: number }> {
  const child = Bun.spawn([omni, ...args], {
    cwd,
    env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { stdout, stderr, code };
}

/**
 * Materializes `history` into the target harness's native store using `omni`
 * in an isolated temporary `OMNISESSION_HOME`, returning the created session ID.
 */
export async function materializeWithOmni(options: {
  target: OmniTarget;
  history: History;
  source: { harness: Harness; id: string };
  cwd: string;
  command: string;
  args: readonly string[];
  env: Record<string, string>;
  targetConfigDir: string;
  log: (line: string) => void;
}): Promise<{ sessionId: string }> {
  const { target, history, source, cwd, command, args, env, targetConfigDir } =
    options;
  const omni =
    env.AMA_OMNI || process.env.AMA_OMNI || resolveExecutable("omni", env);
  if (!omni) {
    throw new Error("omni (OmniSession) was not found in PATH");
  }
  const targetBin = resolveExecutable(command, env);
  if (!targetBin) {
    throw new Error(`target program ${command} was not found in PATH`);
  }

  const canonicalCwd = await realpath(cwd);
  await mkdir(targetConfigDir, { recursive: true });
  const omniHome = await mkdtemp(join(tmpdir(), "ama-omni-"));
  await chmod(omniHome, 0o700);

  try {
    const bundle = buildOmniBundle({
      items: history.items,
      marker: history.marker,
      source,
      cwd: canonicalCwd,
    });
    const bundlePath = join(omniHome, "bundle.omnisession");
    await writeFile(bundlePath, JSON.stringify(bundle), { mode: 0o600 });

    const omniEnv: Record<string, string> = {
      ...env,
      OMNISESSION_HOME: omniHome,
      OMNI_NO_UPDATE_CHECK: "1",
    };
    delete omniEnv.AMA_OMNI;

    if (target === "antigravity") {
      omniEnv.ANTIGRAVITY_CLI_HOME = targetConfigDir;
      omniEnv.OMNI_ANTIGRAVITY_BIN = targetBin;
    } else if (target === "claude") {
      omniEnv.CLAUDE_CONFIG_DIR = targetConfigDir;
      omniEnv.OMNI_CLAUDE_BIN = targetBin;
    } else {
      omniEnv.CODEX_HOME = targetConfigDir;
      omniEnv.OMNI_CODEX_BIN = targetBin;
    }

    let targetArg: string = target === "antigravity" ? "agy" : target;
    if (target === "codex" && args.length > 0) {
      await writeFile(join(omniHome, "profiles.toml"), codexProfileToml(args), {
        mode: 0o600,
      });
      targetArg = "ama-target";
    }

    const imported = await runOmni(
      omni,
      ["import", bundlePath, "--json"],
      canonicalCwd,
      omniEnv,
    );
    if (imported.code !== 0) {
      const detail = (imported.stderr || imported.stdout).trim();
      throw new Error(
        `omni import failed (exit ${imported.code}): ${detail || "no output"}`,
      );
    }

    const materialized = await runOmni(
      omni,
      [
        "resume",
        `imported:${bundle.manifest.bundle_id}`,
        "--in",
        targetArg,
        "--materialize-only",
        "--allow-workspace-mismatch",
      ],
      canonicalCwd,
      omniEnv,
    );
    if (materialized.code !== 0) {
      const detail = (materialized.stderr || materialized.stdout).trim();
      throw new Error(
        `omni materialize into ${target} failed (exit ${materialized.code}): ${detail || "no output"}`,
      );
    }

    const sessionId = parseMaterializedSession(materialized.stdout, target);
    if (!sessionId) {
      throw new Error(
        `omni materialize into ${target} reported no session ID: ${materialized.stdout.trim()}`,
      );
    }
    options.log(`omni materialized ${target}:${sessionId}`);
    return { sessionId };
  } finally {
    await rm(omniHome, { recursive: true, force: true });
  }
}
