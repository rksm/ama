// The default profiles: one per harness, under the harness's name, with the
// mode that asks nothing. `ama agent start --profile claude` takes them on a
// machine without config.yaml, and config.yaml's profiles go over them.

import { join } from "node:path";
import { isMetaProfile, META_PROFILE } from "../shared/meta.ts";
import { CLAUDE_MODE_ASKS_NOTHING, CLAUDE_MODES } from "./claude.ts";
import { CODEX_ASKS_NOTHING, CODEX_MODES } from "./codex.ts";
import { usesOmniSession } from "./omnisession.ts";
import { type Env, stateDir } from "./paths.ts";
import type { Harness } from "./record.ts";

export { isMetaProfile, META_PROFILE, usesOmniSession };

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
 * The lean profile of a routine's runs (ROUTINES.org, D21). Every machine
 * has it without a line in config.yaml, and a profile of its name there goes
 * over it. It stays out of DEFAULT_PROFILES, so that the pages do not offer
 * it among the profiles. Its mode asks, since a run does without a question
 * only what its routine allows.
 */
export const ROUTINE_PROFILE = "routine";

/** The profiles with the lean one under them, which config.yaml's go over. */
export function withRoutineProfile(
  profiles: Record<string, ProfileConfig>,
): Record<string, ProfileConfig> {
  return { [ROUTINE_PROFILE]: harness("claude", "default"), ...profiles };
}

/**
 * The lean profile's own config folder on this machine, in ama's state
 * folder, unless the profile names one. Its Claude Code then reads none of
 * Robert's settings, CLAUDE.md, skills, plugins, hooks, or MCP servers, but
 * still gets ama's skills, which the adapter passes as a plugin, and the
 * proxy's login, which the `claude` wrapper sets. Step 0's trial: 19,352
 * input tokens for a wake against 24,861 with his whole setup.
 */
export function routineConfigDir(
  harness: Harness,
  profile: { name: string; env: Record<string, string> },
  environment: Env,
): string | null {
  const lean = profile.name === ROUTINE_PROFILE && harness === "claude";
  if (!lean || profile.env.CLAUDE_CONFIG_DIR) return null;
  return join(stateDir(environment), ROUTINE_CLAUDE_DIR);
}

/** The lean profile's config folder's name in ama's state folder. */
export const ROUTINE_CLAUDE_DIR = "routine-claude";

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
