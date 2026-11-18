// The default profiles: one per harness, under the harness's name, with the
// mode that asks nothing. `ama agent start --profile claude` takes them on a
// machine without config.yaml, and config.yaml's profiles go over them.

import { CLAUDE_MODE_ASKS_NOTHING } from "./claude.ts";
import { CODEX_ASKS_NOTHING } from "./codex.ts";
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
