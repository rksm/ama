// The default profiles: one per harness, under the harness's name, with the
// mode that asks nothing. `ama agent start --profile claude` takes them on a
// machine without config.yaml, and config.yaml's profiles go over them.

import { CLAUDE_MODE_ASKS_NOTHING, CLAUDE_MODES } from "./claude.ts";
import { CODEX_ASKS_NOTHING, CODEX_MODES } from "./codex.ts";
import type { Harness } from "./record.ts";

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
};

/**
 * Each harness's permission modes, and the one that asks nothing. Pi and
 * the fake harness have none.
 */
export const PERMISSION_MODES: Record<
  Harness,
  { modes: readonly string[]; asksNothing: string } | null
> = {
  claude: { modes: CLAUDE_MODES, asksNothing: CLAUDE_MODE_ASKS_NOTHING },
  codex: { modes: Object.keys(CODEX_MODES), asksNothing: CODEX_ASKS_NOTHING },
  pi: null,
  fake: null,
};

/**
 * Whether an agent in the mode may stop to ask for a permission: every mode
 * of its harness but the one that asks nothing, also none, which leaves the
 * harness's own.
 */
export function asksPermission(harness: Harness, mode: string | null): boolean {
  const own = PERMISSION_MODES[harness];
  return own !== null && mode !== own.asksNothing;
}
