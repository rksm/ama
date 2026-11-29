// The default profiles: one per harness, under the harness's name, with the
// mode that asks nothing. `ama agent start --profile claude` takes them on a
// machine without config.yaml, and config.yaml's profiles go over them.

import { CLAUDE_MODE_ASKS_NOTHING, CLAUDE_MODES } from "./claude.ts";
import { CODEX_ASKS_NOTHING, CODEX_MODES } from "./codex.ts";
import type { Harness } from "./record.ts";

/** The profile that "Start meta agent" starts a meta agent with. */
export const META_PROFILE = "meta";

/**
 * Whether a profile makes its agent a meta agent: `meta`, or `meta-<x>`,
 * such as `meta-codex`. A harness switch stays on its side (D18): a meta
 * agent moves only onto another meta profile, and any other agent onto
 * none.
 */
export function isMetaProfile(name: string): boolean {
  return name === META_PROFILE || name.startsWith(`${META_PROFILE}-`);
}

/** A setup of a harness, which a new agent starts with. Its name is its key. */
export interface ProfileConfig {
  harness: Harness;
  /** The program, which the runner finds in its unit's PATH. */
  command: string;
  args: string[];
  env: Record<string, string>;
  /** The permission mode of a new agent, or null for the harness's own. */
  permissionMode: string | null;
}

const harness = (name: Harness, permissionMode: string | null) => ({
  harness: name,
  command: name,
  args: [],
  env: {},
  permissionMode,
});

export const DEFAULT_PROFILES: Record<string, ProfileConfig> = {
  claude: harness("claude", CLAUDE_MODE_ASKS_NOTHING),
  codex: harness("codex", CODEX_ASKS_NOTHING),
  // Pi has no permission modes.
  pi: harness("pi", null),
  // agy runs with --dangerously-skip-permissions, so it has no permission
  // modes (src/runner/antigravity.ts).
  antigravity: { ...harness("antigravity", null), command: "agy" },
};

/**
 * Each harness's permission modes, and the one that asks nothing. Pi,
 * Antigravity, which always asks nothing, and the fake harness have none.
 */
export const PERMISSION_MODES: Record<
  Harness,
  { modes: readonly string[]; asksNothing: string } | null
> = {
  claude: { modes: CLAUDE_MODES, asksNothing: CLAUDE_MODE_ASKS_NOTHING },
  codex: { modes: Object.keys(CODEX_MODES), asksNothing: CODEX_ASKS_NOTHING },
  pi: null,
  antigravity: null,
  fake: null,
};

/**
 * Whether a harness switch can move an agent from `from` onto `to`.
 * Antigravity accepts history from Claude Code and Codex through OmniSession;
 * other sources onto Antigravity stay refused.
 */
export function canSwitchHarness(from: Harness, to: Harness): boolean {
  if (to === "antigravity") return from === "claude" || from === "codex";
  return true;
}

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

/**
 * The permission mode after a harness switch (D7): the next profile's, but
 * plan stays plan where the next harness has it.
 */
export function switchedMode(
  harness: Harness,
  now: string | null,
  next: string | null,
): string | null {
  const plan = now === "plan" && PERMISSION_MODES[harness]?.modes.includes(now);
  return plan ? now : next;
}

/**
 * Whether an agent in the mode may stop to ask for a permission: every mode
 * of its harness but the one that asks nothing, also none, which leaves the
 * harness's own.
 */
export function asksPermission(harness: Harness, mode: string | null): boolean {
  const own = PERMISSION_MODES[harness];
  return own !== null && mode !== own.asksNothing;
}
