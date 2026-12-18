// Robert's settings in his config.yaml (see main.ts for where it sits). Each
// key that the file leaves out, also inside a section, keeps its default in
// DEFAULT_CONFIG, which the repo's config.yaml lists with a comment for each
// key. The server reads the file at start and again whenever it changes.
// The SSE stream takes each change to the
// overview, and each refresh reads the summaries section anew, as each
// recommended reply reads the reply section. BRIEF.org's
// "Config file" section lists the keys. The keys section rebinds the pages'
// commands, which src/page/keys.ts holds with the rules of their keys.
// edit-config opens the file in Robert's $EDITOR, and first makes it from a
// template when it is missing.

import { readFileSync, unwatchFile, watchFile } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { dirname, isAbsolute, resolve } from "node:path";
import {
  DEFAULT_REPLY,
  HARNESSES,
  type Harness,
  REPLY_EFFORTS,
  type ReplyOptions,
} from "../ai/reply.ts";
import {
  DEFAULT_CODEX,
  DEFAULT_SUMMARY_PROMPT,
  type ModelOptions,
} from "../ai/summary.ts";
import type { ModelSetting } from "../conversation/model.ts";
import { CONFIG_VARIABLES } from "../conversation/read.ts";
import { type AvySettings, DEFAULT_AVY } from "../page/avy.ts";
import {
  type CompletionSettings,
  DEFAULT_COMPLETION,
} from "../page/completion.ts";
import {
  isKeySequence,
  type KeyConfig,
  type KeySection,
  keyProblems,
  TABLES,
  type Table,
  withKeys,
} from "../page/keys.ts";
import {
  type Column,
  DEFAULT_COLUMN,
  DEFAULT_PROMPT_HEIGHT,
  type MaxWidth,
  type PromptHeight,
} from "../page/start.ts";
import { geminiDirFlag } from "../runner/antigravity.ts";
import { checkName } from "../runner/paths.ts";
import { DEFAULT_PROFILES, type ProfileConfig } from "../runner/profiles.ts";
import {
  HARNESSES as AGENT_HARNESSES,
  type Harness as AgentHarness,
} from "../runner/record.ts";
import type { AppSettings } from "../shared/app.ts";
import { DEFAULT_TODO, type TodoWords, todoWords } from "../shared/org.ts";
import {
  approverProgram,
  durationMs,
  ROUTINE_LIMITS,
  type RoutineLimit,
  VERDICTS,
  type Verdict,
} from "../view/routines.ts";
import { labelError, shortFolder } from "../view/view.ts";
import { errorResponse } from "./checks.ts";
import { openInEditor } from "./edit.ts";

/** The program that writes the AI summaries. "none" turns them off. */
export const PROVIDERS = ["codex", "claude", "none"] as const;

/**
 * Who opens a link to another site: the page's browser, or the desktop's
 * opener on the server's machine, such as xdg-open (see src/server/links.ts).
 */
export const LINK_OPENERS = ["browser", "desktop"] as const;

/**
 * A rule gives its label to each agent that it matches: by the agent's
 * working directory, by its workspace's name, or by both. See ruleLabels.
 */
export interface LabelRule {
  label: string;
  folder?: string;
  workspace?: string;
}

/**
 * The labels that the rules give an agent, in the order of their names.
 * - `folder` names the working directory or a folder above it. A pattern
 *   that starts with "~" counts from the home folder, on any machine. "*"
 *   stands for any text within one folder name.
 * - `workspace` is the workspace's whole name, without regard to case. "*"
 *   stands for any text.
 */
export function ruleLabels(
  rules: readonly LabelRule[],
  cwd: string | undefined,
  workspace: string | undefined,
): string[] {
  const pattern = (text: string, star: string) =>
    text
      .split("*")
      .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
      .join(star);
  const matches = (rule: LabelRule) => {
    if (rule.folder !== undefined) {
      const folder = rule.folder.replace(/\/+$/, "");
      const path = folder.startsWith("~") ? shortFolder(cwd ?? "") : cwd;
      const re = new RegExp(`^${pattern(folder, "[^/]*")}(/|$)`);
      if (path === undefined || !re.test(path)) return false;
    }
    if (rule.workspace !== undefined) {
      const re = new RegExp(`^${pattern(rule.workspace, ".*")}$`, "i");
      if (workspace === undefined || !re.test(workspace)) return false;
    }
    return true;
  };
  return [...new Set(rules.filter(matches).map((r) => r.label))].sort();
}

/** The harnesses whose new agents config.yaml's agent-models sets. */
const START_AGENTS = ["claude", "codex", "pi", "antigravity"] as const;
export type StartAgent = (typeof START_AGENTS)[number];

/** A machine that runs agents besides this one, and the session that the dashboard follows there. */
export interface MachineConfig {
  label: string;
  /** The SSH target, such as a host name of Robert's SSH config. */
  ssh: string;
  session: string;
  /** Whether the live sync brings the machine to this dashboard's live commit (BRIEF.org, "Live sync"). */
  live: boolean;
}

export interface Config {
  /** The widest the overview gets, in pixels. The closed page follows it. */
  maxWidth: MaxWidth;
  /** The conversation section. */
  conversation: {
    /** The most that the conversation page's column and margins take, in pixels, or null for no limit. */
    maxWidth: number | null;
    /** The conversation page's column of text and the margin at each side of it, in pixels. */
    column: Column;
    /**
     * The height limits of the agent panel's prompt box, also the
     * overview's: the lines of an empty box, and the tallest it grows, in
     * percent of the window's height.
     */
    promptHeight: PromptHeight;
    /** What opens a conversation block's text for C-c ', as fileOpener does (see files.ts). */
    blockViewer: string;
    /** Whether the prompt box takes the focus when a conversation opens. */
    focusPrompt: boolean;
    /** Whether a sent prompt scrolls the conversation to its bottom, also when Robert scrolled up. */
    scrollToBottomOnSend: boolean;
    /** Whether a conversation opens with its tool calls shown (t t switches them). */
    showTools: boolean;
    /** Whether a conversation opens with its thinking shown (t T switches it). */
    showThinking: boolean;
  };
  /** The overview section. */
  overview: {
    /** Whether the overview starts with the prompt cache's pill on idle agents (t C switches it). */
    showCache: boolean;
  };
  /** The AI summaries: the program, its model, effort, and fast mode, and the instructions that lead an agent's summary prompt (see src/ai/summary.ts). */
  summaries: {
    provider: (typeof PROVIDERS)[number];
    prompt: string;
  } & Omit<ModelOptions, "program">;
  /** The recommended reply of the conversation page's prompt box (see src/ai/reply.ts). */
  reply: ReplyOptions;
  /**
   * Whether o offers the files that agents name: summaries name them, and
   * the conversation page finds them in its messages (see src/server/files.ts).
   */
  openFiles: boolean;
  /**
   * What opens such a file: "desktop", the desktop's opener, or a shell
   * command line that takes the file as its last word, as $EDITOR does.
   */
  fileOpener: string;
  /** Who opens a link to another site. The dashboard's own links stay in the browser. */
  openLinks: (typeof LINK_OPENERS)[number];
  /**
   * Whether "/" shows the overview's filters of its own tab, or those that
   * any tab of the browser saved last (see main.ts).
   */
  filtersPerTab: boolean;
  /** Whether the agent panel's text fields have Emacs's mark (see src/page/keyboard.ts). */
  emacsSelection: boolean;
  /** Whether the pages show the keys of their buttons and the line of keys under the prompt box (see style.css). */
  keyHints: boolean;
  /** Whether s-n and s-p step through a window's prompt box on their way between windows (see src/page/keyboard.ts). */
  windmovePrompts: boolean;
  /** Avy's label keys, its pause, and whether it dims the text (see src/page/avy-ui.ts). */
  avy: AvySettings;
  /**
   * The automatic summaries: whether their switch is on when the server
   * starts, and their times in seconds. See src/server/auto.ts.
   */
  autoSummaries: {
    onAtStart: boolean;
    delay: number;
    lineQuiet: number;
    lineMax: number;
  };
  /** The word list and Copilot's suggestions in the prompt box of the agent panel (see src/page/completion.ts and copilot.ts). */
  completion: CompletionSettings;
  /** The keys section: for each page and the palette, the commands that it rebinds, with those of keys.general that it has. The others keep their keys. */
  keys: Record<KeySection, KeyConfig>;
  /** The profile that RET starts in a text field of the Start dialog (see src/page/main.ts). */
  defaultAgent: string;
  /** The profile that Clippy starts with (see src/server/clippy.ts). */
  clippyProfile: string;
  /**
   * The model and the effort that each new agent starts with. Null leaves
   * the program's own. A resume and a fork start with those of their
   * conversation instead (see resume.ts).
   */
  agentModels: Record<StartAgent, ModelSetting>;
  /**
   * The labels section: the rules that give agents labels, whether an
   * agent's summary picks labels for it, and the labels that it never picks.
   */
  labels: { rules: LabelRule[]; ai: boolean; aiExclude: string[] };
  /** The machines besides this one. The server follows a change of the list. */
  machines: MachineConfig[];
  /** The profiles by name. */
  profiles: Record<string, ProfileConfig>;
  /** After how many days without activity an agent counts as stale, which "Hide stale" hides. */
  staleDays: number;
  /** Whether the dashboard resumes the agents that a reboot closed, once per boot. */
  resumeAfterRestart: boolean;
  /**
   * For how many seconds an idle agent's runner holds other agents'
   * messages before they start a turn, so that a burst starts one turn; 0
   * holds none (src/runner/runner.ts's holdLeft).
   */
  messageHold: number;
  /**
   * How another agent's message that waits reaches an agent whose turn
   * runs (src/runner/runner.ts's deliverMidTurn): "steer" sends the
   * messages into the turn, "notice" a line that names their senders.
   */
  midTurn: "steer" | "notice";
  /**
   * The app's own git repo, in which a meta agent gets a worktree, or null
   * for no meta agents (see src/server/meta.ts).
   */
  metaRepo: string | null;
  /**
   * The folder of the scratch agents' folders, absolute or from "~/" (see
   * src/server/scratch.ts).
   */
  scratchDir: string;
  /**
   * The folder of the org notes, absolute or from "~/", or null for the
   * folder "notes" in the state folder (see src/server/org.ts).
   */
  notesDir: string | null;
  /**
   * The org notes: the TODO words of a file without a #+TODO line
   * (ORG-NOTES.org, D47), and whether Copilot's suggestions show in the
   * notes' editors while completion.copilot is on.
   */
  notes: { todoWords: TodoWords; copilot: boolean };
  /** The stats page: Robert's own price of a model's tokens, which wins over the fetched one (see src/server/prices.ts). */
  stats: { prices: Record<string, Price> };
  /**
   * Where the server reads the model accounts' quota: CLIProxyAPI's
   * management API at url, on the machine of that label or on this one for
   * null, with the key that key-file on this machine holds. Off while
   * keyFile is null. An answer serves for refreshMinutes, and while a
   * page is open and autoRefresh holds, the server fetches anew by itself
   * once it is older (see src/server/quota.ts).
   */
  quota: {
    machine: string | null;
    url: string;
    keyFile: string | null;
    refreshMinutes: number;
    autoRefresh: boolean;
  };
  /**
   * Ama, the desktop app: the backend's address (or null for
   * http://127.0.0.1:4781) and the spellchecker's languages. `ama app
   * --settings` prints this section as JSON for the app's bootstrap (BRIEF.org,
   * "Config and ama app").
   */
  app: AppSettings;
  /**
   * Live code snapshots (BRIEF.org, "The live commit, the snapshots, and the
   * apply"): how many days to keep old snapshots under code/ before pruning
   * them along with unreferenced code/modules/<hash> folders. 0 keeps only
   * currently active or pointer-referenced snapshots.
   */
  live: {
    snapshotDays: number;
  };
  /**
   * This machine's routines (ROUTINES.org). share is the percent of each
   * quota pool's week that they may take together (D20, D35). The messages to Robert go
   * through one Telegram bot and one chat (D5, D18): the bot's token is in
   * tokenFile, which /etc/nixos places, and no bot means no send. Beyond
   * messagesPerDay a day, a message waits for the digest, but a question
   * or an urgent event does not (P15). dashboard is the dashboard's tailnet
   * address for the messages' links (P23), or null for none. approver is
   * the model and the effort that approve a run's script change (D14,
   * D37) for each routine without its own (routineApprover), or null,
   * which sends their requests to Robert (P25). keeper is
   * how a new keeper starts where its command names no flag; a null key
   * keeps the profile claude, or the profile's own model and effort. fresh
   * (routines.new) is what a routine starts with that ama makes from a
   * schedule and a task, without a keeper (`ama routine create --every`):
   * its runs' model and effort, where a null key keeps the profile's own,
   * and its four limits (D27). triage is the model and the effort of each
   * routine's triage (triage.ts), and tidy those of the tidy of a
   * routine's memory.md (D75). keep is how long, in ms, ama keeps
   * the agent of a routine's closed run by its verdict, for each verdict
   * that the routine's own keep leaves out (D81); a verdict missing in both
   * keeps its agents for good.
   */
  routines: {
    share: number;
    telegram: { tokenFile: string | null; chat: string | null };
    messagesPerDay: number;
    dashboard: string | null;
    approver: { model: string; effort: string } | null;
    keeper: {
      profile: string | null;
      model: string | null;
      effort: string | null;
    };
    fresh: {
      model: string | null;
      effort: string | null;
      runsPerDay: number;
      dollarsPerWeek: number;
      dollarsPerRun: number;
      maxMinutes: number;
    };
    triage: { model: string; effort: string };
    tidy: { model: string; effort: string };
    keep: Partial<Record<Verdict, number>>;
  };
}

/** A model's price in dollars per million tokens: read fresh, read from the cache, written to the cache, and written. */
export interface Price {
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
}

/** The defaults. The repo's config.yaml says the same, and a unit test checks that. */
export const DEFAULT_CONFIG: Config = {
  maxWidth: { overview: 1600 },
  conversation: {
    maxWidth: 1100,
    column: DEFAULT_COLUMN,
    promptHeight: DEFAULT_PROMPT_HEIGHT,
    blockViewer: "desktop",
    focusPrompt: true,
    scrollToBottomOnSend: true,
    showTools: true,
    showThinking: true,
  },
  overview: { showCache: true },
  summaries: {
    provider: "codex",
    model: DEFAULT_CODEX.model,
    effort: DEFAULT_CODEX.effort,
    fast: DEFAULT_CODEX.fast,
    prompt: DEFAULT_SUMMARY_PROMPT,
  },
  reply: DEFAULT_REPLY,
  openFiles: true,
  fileOpener: "desktop",
  openLinks: "browser",
  filtersPerTab: true,
  emacsSelection: false,
  keyHints: true,
  windmovePrompts: true,
  avy: DEFAULT_AVY,
  autoSummaries: { onAtStart: false, delay: 30, lineQuiet: 300, lineMax: 1800 },
  completion: DEFAULT_COMPLETION,
  keys: {
    overview: {},
    conversation: {},
    closed: {},
    stats: {},
    quota: {},
    routines: {},
    "routines-log": {},
    "routines-timeline": {},
    "routine-editor": {},
    search: {},
    notes: {},
    status: {},
    "status-log": {},
    log: {},
    palette: {},
    "branch-menu": {},
    "merge-menu": {},
    "side-menu": {},
  },
  defaultAgent: "claude",
  clippyProfile: "claude",
  agentModels: {
    claude: { model: null, effort: null },
    codex: { model: null, effort: null },
    pi: { model: null, effort: null },
    antigravity: { model: null, effort: null },
  },
  labels: { rules: [], ai: true, aiExclude: [] },
  machines: [],
  profiles: DEFAULT_PROFILES,
  staleDays: 7,
  resumeAfterRestart: false,
  messageHold: 30,
  midTurn: "steer",
  metaRepo: null,
  scratchDir: "~/.cache/all-my-agents/scratch",
  notesDir: null,
  notes: { todoWords: DEFAULT_TODO, copilot: true },
  stats: { prices: {} },
  quota: {
    machine: null,
    url: "http://127.0.0.1:8317",
    keyFile: null,
    refreshMinutes: 5,
    autoRefresh: true,
  },
  app: {
    url: null,
    spellcheck: ["en-US", "de-DE"],
  },
  live: {
    snapshotDays: 5,
  },
  routines: {
    share: 10,
    telegram: { tokenFile: null, chat: null },
    messagesPerDay: 10,
    dashboard: null,
    approver: null,
    keeper: { profile: null, model: null, effort: null },
    fresh: {
      model: "sonnet",
      effort: "low",
      runsPerDay: 12,
      dollarsPerWeek: 5,
      dollarsPerRun: 0.25,
      maxMinutes: 10,
    },
    triage: { model: DEFAULT_CODEX.model, effort: DEFAULT_CODEX.effort },
    tidy: { model: "sonnet", effort: "low" },
    keep: {
      quiet: 7 * 86_400_000,
      done: 30 * 86_400_000,
      failed: 30 * 86_400_000,
      unknown: 30 * 86_400_000,
    },
  },
};

/**
 * An approver's model and effort, as routines.approver and a routine's own
 * approver (`ama routine approver`) take them, or null when they do not
 * fit: each one word, and none a flag, which a command line takes as it is.
 */
export function approverChoice(
  model: unknown,
  effort: unknown,
): { model: string; effort: string } | null {
  return typeof model === "string" &&
    /^\w[\w.:/-]*$/.test(model) &&
    typeof effort === "string" &&
    /^\w+$/.test(effort)
    ? { model, effort }
    : null;
}

/** Reads the text of config.yaml over the defaults. Throws an error that names each problem. */
export function parseConfig(text: string, host = hostname()): Config {
  const data: unknown = Bun.YAML.parse(text);
  // An empty file, or one with only comments, sets nothing.
  if (data === null) return DEFAULT_CONFIG;
  if (typeof data !== "object" || Array.isArray(data)) {
    throw new Error("the file must hold keys, such as open-files: false");
  }
  const config = { ...DEFAULT_CONFIG };
  const problems: string[] = [];
  for (const [key, value] of Object.entries(data)) {
    if (key === "max-width") {
      config.maxWidth = parseMaxWidth(value, problems);
    } else if (key === "conversation") {
      config.conversation = parseConversation(value, problems);
    } else if (key === "overview") {
      config.overview = parseOverview(value, problems);
    } else if (key === "summaries") {
      config.summaries = parseSummaries(value, problems);
    } else if (key === "reply") {
      config.reply = parseReply(value, problems);
    } else if (key === "open-files") {
      if (typeof value === "boolean") config.openFiles = value;
      else problems.push("open-files must be true or false");
    } else if (key === "file-opener") {
      if (typeof value === "string" && value.trim())
        config.fileOpener = value.trim();
      else
        problems.push(
          "file-opener must be desktop or a command line, such as emacsclient -n",
        );
    } else if (key === "open-links") {
      if (LINK_OPENERS.includes(value)) config.openLinks = value;
      else
        problems.push(
          `open-links must be ${LINK_OPENERS.join(" or ")}, not ${JSON.stringify(value)}`,
        );
    } else if (key === "filters-per-tab") {
      if (typeof value === "boolean") config.filtersPerTab = value;
      else problems.push("filters-per-tab must be true or false");
    } else if (key === "emacs-selection") {
      if (typeof value === "boolean") config.emacsSelection = value;
      else problems.push("emacs-selection must be true or false");
    } else if (key === "key-hints") {
      if (typeof value === "boolean") config.keyHints = value;
      else problems.push("key-hints must be true or false");
    } else if (key === "windmove-prompts") {
      if (typeof value === "boolean") config.windmovePrompts = value;
      else problems.push("windmove-prompts must be true or false");
    } else if (key === "avy") {
      config.avy = parseAvy(value, problems);
    } else if (key === "auto-summaries") {
      config.autoSummaries = parseAutoSummaries(value, problems);
    } else if (key === "completion") {
      config.completion = parseCompletion(value, problems);
    } else if (key === "keys") {
      config.keys = parseKeys(value, problems);
    } else if (key === "default-agent") {
      // Checked against the profiles below, which may come later in the file.
      config.defaultAgent = value;
    } else if (key === "clippy-profile") {
      // Checked against the profiles below, as default-agent is.
      config.clippyProfile = value;
    } else if (key === "agent-models") {
      config.agentModels = parseAgentModels(value, problems);
    } else if (key === "labels") {
      config.labels = parseLabels(value, problems);
    } else if (key === "machines") {
      config.machines = parseMachines(value, problems);
    } else if (key === "profiles") {
      config.profiles = parseProfiles(value, problems);
    } else if (key === "stale-days") {
      if (typeof value === "number" && value > 0) config.staleDays = value;
      else
        problems.push(
          `stale-days must be a number of days above 0, such as 7 or 0.5, not ${JSON.stringify(value)}`,
        );
    } else if (key === "message-hold") {
      if (typeof value === "number" && value >= 0) config.messageHold = value;
      else
        problems.push(
          `message-hold must be a number of seconds, 0 or more, such as 30, not ${JSON.stringify(value)}`,
        );
    } else if (key === "mid-turn") {
      if (value === "steer" || value === "notice") config.midTurn = value;
      else
        problems.push(
          `mid-turn must be steer or notice, not ${JSON.stringify(value)}`,
        );
    } else if (key === "resume-after-restart") {
      if (typeof value === "boolean") config.resumeAfterRestart = value;
      else problems.push("resume-after-restart must be true or false");
    } else if (key === "meta-repo") {
      // resolve drops a trailing slash, which would put the worktrees
      // inside the repo.
      if (value === null || (typeof value === "string" && isAbsolute(value)))
        config.metaRepo = value && resolve(value);
      else
        problems.push(
          `meta-repo must be the absolute path of the app's repo, or null, not ${JSON.stringify(value)}`,
        );
    } else if (key === "scratch-dir") {
      // A trailing slash would keep the label's folder rule from matching.
      if (typeof value === "string" && /^(\/|~\/)./.test(value))
        config.scratchDir = value.replace(/\/+$/, "");
      else
        problems.push(
          `scratch-dir must be an absolute path or one from ~/, such as ~/scratch, not ${JSON.stringify(value)}`,
        );
    } else if (key === "notes-dir") {
      if (
        value === null ||
        (typeof value === "string" && /^(\/|~\/)./.test(value))
      )
        config.notesDir = value?.replace(/(.)\/+$/, "$1") ?? null;
      else
        problems.push(
          `notes-dir must be an absolute path, one from ~/, such as ~/org/ama-notes, or null, not ${JSON.stringify(value)}`,
        );
    } else if (key === "notes") {
      config.notes = parseNotes(value, problems);
    } else if (key === "stats") {
      config.stats = parseStats(value, problems);
    } else if (key === "quota") {
      config.quota = parseQuota(value, problems);
    } else if (key === "app") {
      config.app = parseApp(value, problems);
    } else if (key === "live") {
      config.live = parseLive(value, problems);
    } else if (key === "routines") {
      config.routines = parseRoutines(value, problems);
    } else {
      problems.push(`unknown key ${JSON.stringify(key)}`);
    }
  }
  const defaultAgent: unknown = config.defaultAgent;
  if (
    typeof defaultAgent !== "string" ||
    !Object.hasOwn(config.profiles, defaultAgent)
  )
    problems.push(
      `default-agent must name a profile: ${Object.keys(config.profiles).join(", ")}, not ${JSON.stringify(config.defaultAgent)}`,
    );
  const clippyProfile: unknown = config.clippyProfile;
  if (
    typeof clippyProfile !== "string" ||
    !Object.hasOwn(config.profiles, clippyProfile)
  )
    problems.push(
      `clippy-profile must name a profile: ${Object.keys(config.profiles).join(", ")}, not ${JSON.stringify(config.clippyProfile)}`,
    );
  const keeperProfile = config.routines.keeper.profile;
  if (keeperProfile !== null && !Object.hasOwn(config.profiles, keeperProfile))
    problems.push(
      `routines.keeper.profile must name a profile: ${Object.keys(config.profiles).join(", ")}, not ${JSON.stringify(keeperProfile)}`,
    );
  if (config.metaRepo !== null && !Object.hasOwn(config.profiles, "meta"))
    problems.push(
      "meta-repo needs a profile meta, such as profiles: {meta: {harness: claude}}",
    );
  const quotaMachine = config.quota.machine;
  if (
    quotaMachine !== null &&
    !config.machines.some((m) => m.label === quotaMachine)
  )
    problems.push(
      `quota.machine must be null or the label of a machine of machines, not ${JSON.stringify(quotaMachine)}`,
    );
  if (problems.length) throw new Error(problems.join("; "));

  // Dashboards can share a machine list. Keep explicit aliases and other sessions.
  const self = config.machines.find(
    (m) => m.label === host && m.ssh === host && m.session === host,
  );
  if (self) {
    config.machines = config.machines.filter((m) => m !== self);
    if (quotaMachine === host)
      config.quota = { ...config.quota, machine: null };
  }
  return config;
}

/** The notes section. A missing key keeps its default. */
function parseNotes(value: unknown, problems: string[]): Config["notes"] {
  const notes = { ...DEFAULT_CONFIG.notes };
  if (value === null) return notes;
  if (typeof value !== "object" || Array.isArray(value)) {
    problems.push("notes must hold keys, such as todo-words: TODO | DONE");
    return notes;
  }
  for (const [key, v] of Object.entries(value)) {
    if (key === "copilot") {
      if (typeof v === "boolean") notes.copilot = v;
      else problems.push("notes.copilot must be true or false");
      continue;
    }
    // The value of an org #+TODO line: one "|" at most, and a done word.
    const words =
      typeof v === "string" && v.split("|").length <= 2 ? todoWords(v) : null;
    if (key !== "todo-words") problems.push(`unknown key notes.${key}`);
    else if (words?.done.length) notes.todoWords = words;
    else
      problems.push(
        `notes.todo-words must be the words of an org #+TODO line, such as TODO NEXT | DONE, not ${JSON.stringify(v)}`,
      );
  }
  return notes;
}

/** The app section: the backend URL and the spellchecker's languages. A missing key keeps its default. */
function parseApp(value: unknown, problems: string[]): AppSettings {
  const app: AppSettings = {
    url: DEFAULT_CONFIG.app.url,
    spellcheck: [...DEFAULT_CONFIG.app.spellcheck],
  };
  if (value === null) return app;
  if (typeof value !== "object" || Array.isArray(value)) {
    problems.push(
      "app must hold keys, such as url: https://storm.example.ts.net",
    );
    return app;
  }
  for (const [key, v] of Object.entries(value)) {
    if (key === "url") {
      if (v === null) {
        app.url = null;
      } else {
        const parsed =
          typeof v === "string" && !/\s/.test(v) ? URL.parse(v) : null;
        if (
          typeof v === "string" &&
          parsed &&
          (parsed.protocol === "http:" || parsed.protocol === "https:") &&
          !parsed.username &&
          !parsed.password
        ) {
          app.url = v;
        } else {
          problems.push(
            `app.url must be an http or https URL without credentials, or null, not ${JSON.stringify(v)}`,
          );
        }
      }
    } else if (key === "spellcheck") {
      if (
        Array.isArray(v) &&
        v.every(
          (item): item is string =>
            typeof item === "string" &&
            /^[a-zA-Z]{2,3}(?:-[a-zA-Z0-9]{2,8})*$/.test(item),
        )
      ) {
        app.spellcheck = [...v];
      } else {
        problems.push(
          `app.spellcheck must be a list of language codes, such as [en-US, de-DE], not ${JSON.stringify(v)}`,
        );
      }
    } else {
      problems.push(`unknown key "app.${key}"`);
    }
  }
  return app;
}

/** The live section: snapshot retention in days. A missing key keeps its default. */
function parseLive(value: unknown, problems: string[]): Config["live"] {
  const live = { ...DEFAULT_CONFIG.live };
  if (value === null) return live;
  if (typeof value !== "object" || Array.isArray(value)) {
    problems.push("live must hold keys, such as snapshot-days: 5");
    return live;
  }
  for (const [key, v] of Object.entries(value)) {
    if (key === "snapshot-days") {
      if (typeof v === "number" && Number.isFinite(v) && v >= 0) {
        live.snapshotDays = v;
      } else {
        problems.push(
          `live.snapshot-days must be a number of days, 0 or more, such as 5 or 0, not ${JSON.stringify(v)}`,
        );
      }
    } else {
      problems.push(`unknown key "live.${key}"`);
    }
  }
  return live;
}

/** The quota section. A missing key keeps its default. */
function parseQuota(value: unknown, problems: string[]): Config["quota"] {
  const quota = { ...DEFAULT_CONFIG.quota };
  if (value === null) return quota;
  if (typeof value !== "object" || Array.isArray(value)) {
    problems.push("quota must hold keys, such as key-file: ~/proxy-key");
    return quota;
  }
  for (const [key, v] of Object.entries(value)) {
    if (key === "machine") {
      if (v === null || typeof v === "string") quota.machine = v;
      else problems.push("quota.machine must be a machine's label or null");
    } else if (key === "url") {
      if (typeof v === "string" && /^https?:\/\/[^/]+$/.test(v)) quota.url = v;
      else
        problems.push(
          `quota.url must be the proxy's address without a path, such as http://127.0.0.1:8317, not ${JSON.stringify(v)}`,
        );
    } else if (key === "key-file") {
      if (v === null || (typeof v === "string" && /^(\/|~\/)./.test(v)))
        quota.keyFile = v;
      else
        problems.push(
          `quota.key-file must be an absolute path or one from ~/, or null, not ${JSON.stringify(v)}`,
        );
    } else if (key === "refresh-minutes") {
      // Each fetch asks every provider once per account.
      if (typeof v === "number" && v >= 1) quota.refreshMinutes = v;
      else
        problems.push(
          `quota.refresh-minutes must be a number of minutes from 1 on, such as 5, not ${JSON.stringify(v)}`,
        );
    } else if (key === "auto-refresh") {
      if (typeof v === "boolean") quota.autoRefresh = v;
      else problems.push("quota.auto-refresh must be true or false");
    } else problems.push(`unknown key "quota.${key}"`);
  }
  return quota;
}

/** The routines section. A missing key keeps its default. */
function parseRoutines(value: unknown, problems: string[]): Config["routines"] {
  const defaults = DEFAULT_CONFIG.routines;
  const routines = {
    ...defaults,
    telegram: { ...defaults.telegram },
    keeper: { ...defaults.keeper },
    fresh: { ...defaults.fresh },
    triage: { ...defaults.triage },
    tidy: { ...defaults.tidy },
    keep: { ...defaults.keep },
  };
  if (value === null) return routines;
  if (typeof value !== "object" || Array.isArray(value)) {
    problems.push("routines must hold keys, such as messages-per-day: 10");
    return routines;
  }
  for (const [key, v] of Object.entries(value)) {
    if (key === "share") {
      if (typeof v === "number" && v >= 0 && v <= 100) routines.share = v;
      else
        problems.push(
          `routines.share must be a percent from 0 to 100, such as 10, not ${JSON.stringify(v)}`,
        );
    } else if (key === "telegram") {
      if (v === null) continue;
      if (typeof v !== "object" || Array.isArray(v)) {
        problems.push(
          "routines.telegram must hold keys, such as token-file: /run/secrets/telegram",
        );
        continue;
      }
      for (const [k, w] of Object.entries(v)) {
        if (k === "token-file") {
          if (w === null || (typeof w === "string" && /^(\/|~\/)./.test(w)))
            routines.telegram.tokenFile = w;
          else
            problems.push(
              `routines.telegram.token-file must be an absolute path or one from ~/, or null, not ${JSON.stringify(w)}`,
            );
        } else if (k === "chat") {
          // YAML reads a chat's ID as a number; Telegram takes it as text too.
          if (w === null) routines.telegram.chat = null;
          else if (Number.isSafeInteger(w)) routines.telegram.chat = String(w);
          else if (typeof w === "string" && /^(-?\d+|@\w+)$/.test(w))
            routines.telegram.chat = w;
          else
            problems.push(
              `routines.telegram.chat must be a chat's ID, such as 123456789, or null, not ${JSON.stringify(w)}`,
            );
        } else problems.push(`unknown key "routines.telegram.${k}"`);
      }
    } else if (key === "messages-per-day") {
      if (Number.isSafeInteger(v) && (v as number) >= 0)
        routines.messagesPerDay = v as number;
      else
        problems.push(
          `routines.messages-per-day must be a whole number from 0 on, such as 10, not ${JSON.stringify(v)}`,
        );
    } else if (key === "dashboard") {
      if (
        v === null ||
        (typeof v === "string" && /^https:\/\/[^/\s]+$/.test(v))
      )
        routines.dashboard = v;
      else
        problems.push(
          `routines.dashboard must be the dashboard's https address without a path, such as https://storm.example.ts.net:8443, or null, not ${JSON.stringify(v)}`,
        );
    } else if (key === "approver") {
      const a = v as Record<string, unknown> | null;
      const chosen =
        a !== null &&
        typeof a === "object" &&
        !Array.isArray(a) &&
        Object.keys(a).sort().join() === "effort,model" &&
        approverChoice(a.model, a.effort);
      if (a === null) routines.approver = null;
      else if (chosen) routines.approver = chosen;
      else
        problems.push(
          `routines.approver must hold a model and an effort, such as model: opus and effort: high, or be null, not ${JSON.stringify(v)}`,
        );
    } else if (key === "keeper") {
      if (v === null) continue;
      if (typeof v !== "object" || Array.isArray(v)) {
        problems.push(
          `routines.keeper must hold keys, such as model: opus and effort: medium, or be null, not ${JSON.stringify(v)}`,
        );
        continue;
      }
      // The profile must name one of the profiles, checked in parseConfig.
      const patterns = {
        profile: /^\S+$/,
        model: /^[\w.:/-]+$/,
        effort: /^\w+$/,
      };
      for (const [k, w] of Object.entries(v)) {
        if (k !== "profile" && k !== "model" && k !== "effort")
          problems.push(`unknown key "routines.keeper.${k}"`);
        else if (w === null || (typeof w === "string" && patterns[k].test(w)))
          routines.keeper[k] = w;
        else
          problems.push(
            `routines.keeper.${k} must be one word or null, not ${JSON.stringify(w)}`,
          );
      }
    } else if (key === "new") {
      if (v === null) continue;
      if (typeof v !== "object" || Array.isArray(v)) {
        problems.push(
          `routines.new must hold keys, such as model: sonnet and runs-per-day: 12, or be null, not ${JSON.stringify(v)}`,
        );
        continue;
      }
      const words = { model: /^[\w.:/-]+$/, effort: /^\w+$/ };
      for (const [k, w] of Object.entries(v)) {
        if (k === "model" || k === "effort") {
          if (w === null || (typeof w === "string" && words[k].test(w)))
            routines.fresh[k] = w;
          else
            problems.push(
              `routines.new.${k} must be one word or null, not ${JSON.stringify(w)}`,
            );
        } else if (Object.hasOwn(ROUTINE_LIMITS, k)) {
          if (typeof w === "number" && w > 0)
            routines.fresh[ROUTINE_LIMITS[k as RoutineLimit]] = w;
          else
            problems.push(
              `routines.new.${k} must be a number above 0, not ${JSON.stringify(w)}`,
            );
        } else problems.push(`unknown key "routines.new.${k}"`);
      }
    } else if (key === "triage" || key === "tidy") {
      if (v === null) continue;
      if (typeof v !== "object" || Array.isArray(v)) {
        problems.push(
          `routines.${key} must hold keys, such as model: sonnet and effort: low, or be null, not ${JSON.stringify(v)}`,
        );
        continue;
      }
      // As an approver's: each one word, and none a flag (approverChoice).
      const words = { model: /^\w[\w.:/-]*$/, effort: /^\w+$/ };
      for (const [k, w] of Object.entries(v)) {
        if (k !== "model" && k !== "effort")
          problems.push(`unknown key "routines.${key}.${k}"`);
        else if (typeof w === "string" && words[k].test(w))
          routines[key][k] = w;
        else
          problems.push(
            `routines.${key}.${k} must be one word, not ${JSON.stringify(w)}`,
          );
      }
    } else if (key === "keep") {
      if (v === null) continue;
      if (typeof v !== "object" || Array.isArray(v)) {
        problems.push(
          `routines.keep must hold verdicts with durations, such as quiet: 7d, not ${JSON.stringify(v)}`,
        );
        continue;
      }
      // The section replaces the defaults: a verdict left out keeps its runs.
      routines.keep = {};
      for (const [k, w] of Object.entries(v)) {
        const ms = durationMs(w);
        if (k === "needs-you")
          problems.push(
            "routines.keep.needs-you: a run that needs you is never forgotten",
          );
        else if (!VERDICTS.includes(k as Verdict))
          problems.push(`unknown key "routines.keep.${k}"`);
        else if (ms === null)
          problems.push(
            `routines.keep.${k} must be a duration such as 7d or 12h, not ${JSON.stringify(w)}`,
          );
        else routines.keep[k as Verdict] = ms;
      }
    } else problems.push(`unknown key "routines.${key}"`);
  }
  return routines;
}

/** The max-width section: for each page, a whole number of pixels or none. A missing key keeps its default. */
function parseMaxWidth(value: unknown, problems: string[]): MaxWidth {
  const maxWidth = { ...DEFAULT_CONFIG.maxWidth };
  // "max-width:" with nothing under it sets nothing.
  if (value === null) return maxWidth;
  if (typeof value !== "object" || Array.isArray(value)) {
    problems.push("max-width must hold keys, such as overview: 1600");
    return maxWidth;
  }
  for (const [key, v] of Object.entries(value)) {
    if (key !== "overview") problems.push(`unknown key "max-width.${key}"`);
    else {
      const width = parseWidth(`max-width.${key}`, v, problems);
      if (width !== undefined) maxWidth[key] = width;
    }
  }
  return maxWidth;
}

/** A max-width: a whole number of pixels, or none for null. Undefined for a bad one, which it names in problems. */
function parseWidth(
  name: string,
  value: unknown,
  problems: string[],
): number | null | undefined {
  if (value === "none") return null;
  if (typeof value === "number" && Number.isInteger(value) && value > 0)
    return value;
  problems.push(
    `${name} must be a whole number of pixels, such as 1600, or none, not ${JSON.stringify(value)}`,
  );
}

/** The avy section. A missing key keeps its default. */
function parseAvy(value: unknown, problems: string[]): AvySettings {
  const avy = { ...DEFAULT_CONFIG.avy };
  if (value === null) return avy;
  if (typeof value !== "object" || Array.isArray(value)) {
    problems.push("avy must hold keys, such as timeout: 0.4");
    return avy;
  }
  for (const [key, v] of Object.entries(value)) {
    if (key === "keys") {
      const keys = typeof v === "string" ? [...v] : [];
      // Two keys at the least make a label for every count of matches.
      if (
        keys.length >= 2 &&
        new Set(keys).size === keys.length &&
        !/\s/.test(String(v))
      )
        avy.keys = String(v);
      else
        problems.push(
          `avy.keys must be two or more different characters without spaces, such as asdfghjkl, not ${JSON.stringify(v)}`,
        );
    } else if (key === "timeout") {
      if (typeof v === "number" && v > 0 && v <= 10) avy.timeout = v;
      else
        problems.push(
          `avy.timeout must be a number of seconds up to 10, such as 0.5, not ${JSON.stringify(v)}`,
        );
    } else if (key === "background") {
      if (typeof v === "boolean") avy.background = v;
      else problems.push("avy.background must be true or false");
    } else if (key === "action-help") {
      if (typeof v === "boolean") avy.actionHelp = v;
      else problems.push("avy.action-help must be true or false");
    } else {
      problems.push(`unknown key "avy.${key}"`);
    }
  }
  return avy;
}

/** The conversation section. A missing key keeps its default. */
function parseConversation(
  value: unknown,
  problems: string[],
): Config["conversation"] {
  const conversation = { ...DEFAULT_CONFIG.conversation };
  if (value === null) return conversation;
  if (typeof value !== "object" || Array.isArray(value)) {
    problems.push("conversation must hold keys, such as focus-prompt: false");
    return conversation;
  }
  /** A whole number from 1 to 100, of lines or percent, or undefined for a bad one. */
  const height = (key: string, v: unknown, example: string) => {
    if (typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= 100)
      return v;
    problems.push(
      `conversation.${key} must be a whole number of ${example}, not ${JSON.stringify(v)}`,
    );
  };
  for (const [key, v] of Object.entries(value)) {
    if (key === "max-width") {
      const width = parseWidth(`conversation.${key}`, v, problems);
      if (width !== undefined) conversation.maxWidth = width;
    } else if (key === "column") {
      conversation.column = parseColumn(v, problems);
    } else if (key === "prompt-min-height") {
      const min = height(key, v, "lines from 1 to 100, such as 3");
      if (min !== undefined)
        conversation.promptHeight = { ...conversation.promptHeight, min };
    } else if (key === "prompt-max-height") {
      const max = height(key, v, "percent from 1 to 100, such as 50");
      if (max !== undefined)
        conversation.promptHeight = { ...conversation.promptHeight, max };
    } else if (key === "block-viewer") {
      if (typeof v === "string" && v.trim())
        conversation.blockViewer = v.trim();
      else
        problems.push(
          "conversation.block-viewer must be desktop or a command line, such as emacsclient -n",
        );
    } else if (key === "focus-prompt") {
      if (typeof v === "boolean") conversation.focusPrompt = v;
      else problems.push("conversation.focus-prompt must be true or false");
    } else if (key === "scroll-to-bottom-on-send") {
      if (typeof v === "boolean") conversation.scrollToBottomOnSend = v;
      else
        problems.push(
          "conversation.scroll-to-bottom-on-send must be true or false",
        );
    } else if (key === "show-tools") {
      if (typeof v === "boolean") conversation.showTools = v;
      else problems.push("conversation.show-tools must be true or false");
    } else if (key === "show-thinking") {
      if (typeof v === "boolean") conversation.showThinking = v;
      else problems.push("conversation.show-thinking must be true or false");
    } else {
      problems.push(`unknown key "conversation.${key}"`);
    }
  }
  return conversation;
}

/** The overview section. A missing key keeps its default. */
function parseOverview(value: unknown, problems: string[]): Config["overview"] {
  const overview = { ...DEFAULT_CONFIG.overview };
  if (value === null) return overview;
  if (typeof value !== "object" || Array.isArray(value)) {
    problems.push("overview must hold keys, such as show-cache: false");
    return overview;
  }
  for (const [key, v] of Object.entries(value)) {
    if (key === "show-cache") {
      if (typeof v === "boolean") overview.showCache = v;
      else problems.push("overview.show-cache must be true or false");
    } else {
      problems.push(`unknown key "overview.${key}"`);
    }
  }
  return overview;
}

/** The conversation section's column: whole numbers of pixels. A missing key keeps its default. */
function parseColumn(value: unknown, problems: string[]): Column {
  const column = { ...DEFAULT_COLUMN };
  if (value === null) return column;
  if (typeof value !== "object" || Array.isArray(value)) {
    problems.push("conversation.column must hold keys, such as width: 680");
    return column;
  }
  for (const [key, v] of Object.entries(value)) {
    if (key !== "width" && key !== "margin")
      problems.push(`unknown key "conversation.column.${key}"`);
    else if (typeof v === "number" && Number.isInteger(v) && v > 0)
      column[key] = v;
    else
      problems.push(
        `conversation.column.${key} must be a whole number of pixels, such as ${DEFAULT_COLUMN[key]}, not ${JSON.stringify(v)}`,
      );
  }
  return column;
}

/** The stats section: a price for each model that the file names. */
function parseStats(value: unknown, problems: string[]): Config["stats"] {
  const prices = { ...DEFAULT_CONFIG.stats.prices };
  const given: unknown =
    typeof value === "object" && value !== null
      ? (value as { prices?: unknown }).prices
      : undefined;
  if (value === null || given === null) return { prices };
  if (
    typeof given !== "object" ||
    Array.isArray(given) ||
    Object.keys(value as object).some((key) => key !== "prices")
  ) {
    problems.push("stats must hold prices, a price per model name");
    return { prices };
  }
  const fields = ["input", "cache-read", "cache-write", "output"];
  for (const [model, price] of Object.entries(given as object)) {
    const p = (price ?? {}) as Record<string, unknown>;
    const ok =
      typeof price === "object" &&
      Object.keys(p).every((key) => fields.includes(key)) &&
      fields.every((key) => typeof p[key] === "number" && p[key] >= 0);
    if (!ok) {
      problems.push(
        `stats.prices.${model} must hold input, cache-read, cache-write, and output in dollars per million tokens`,
      );
      continue;
    }
    prices[model] = {
      input: p.input as number,
      cacheRead: p["cache-read"] as number,
      cacheWrite: p["cache-write"] as number,
      output: p.output as number,
    };
  }
  return { prices };
}

/**
 * The summaries section. A missing key keeps its default. As in the reply
 * section, the effort must be one that the program takes, and fast mode
 * only codex takes; a model that names the other program is refused too.
 */
function parseSummaries(
  value: unknown,
  problems: string[],
): Config["summaries"] {
  const summaries = { ...DEFAULT_CONFIG.summaries };
  // "summaries:" with nothing under it sets nothing.
  if (value === null) return summaries;
  if (typeof value !== "object" || Array.isArray(value)) {
    problems.push("summaries must hold keys, such as effort: low");
    return summaries;
  }
  for (const [key, v] of Object.entries(value)) {
    if (key === "provider") {
      if (PROVIDERS.includes(v)) summaries.provider = v;
      else
        problems.push(
          `summaries.provider must be ${PROVIDERS.join(" or ")}, not ${JSON.stringify(v)}`,
        );
    } else if (key === "model") {
      if (typeof v === "string" && v.trim()) summaries.model = v.trim();
      else
        problems.push(
          `summaries.model must be a model name, such as ${DEFAULT_CODEX.model}`,
        );
    } else if (key === "effort") {
      if (typeof v === "string" && v.trim()) summaries.effort = v.trim();
      else problems.push("summaries.effort must be text");
    } else if (key === "fast") {
      if (typeof v === "boolean") summaries.fast = v;
      else problems.push("summaries.fast must be true or false");
    } else if (key === "prompt") {
      if (typeof v === "string" && v.trim()) summaries.prompt = v.trim();
      else problems.push("summaries.prompt must be text");
    } else {
      problems.push(`unknown key "summaries.${key}"`);
    }
  }
  const { provider, model, effort, fast } = summaries;
  if (provider === "none") return summaries;
  const named = approverProgram(model);
  if (named && named !== provider)
    problems.push(
      `summaries.model ${model} runs on ${named}, not on the provider ${provider}`,
    );
  const efforts = REPLY_EFFORTS[provider];
  if (!efforts.includes(effort))
    problems.push(
      `summaries.effort must be ${efforts.join(", ")} for ${provider}, not ${JSON.stringify(effort)}`,
    );
  if (fast && provider !== "codex")
    problems.push(`summaries.fast works only for codex, not ${provider}`);
  return summaries;
}

/**
 * The reply section. A missing key keeps its default. The effort must be
 * one that the harness takes, so a new harness needs a fitting effort too,
 * and fast mode only codex takes.
 */
function parseReply(value: unknown, problems: string[]): ReplyOptions {
  const reply = { ...DEFAULT_REPLY };
  if (value === null) return reply;
  if (typeof value !== "object" || Array.isArray(value)) {
    problems.push("reply must hold keys, such as harness: claude");
    return reply;
  }
  for (const [key, v] of Object.entries(value)) {
    if (key === "harness") {
      if (HARNESSES.includes(v)) reply.harness = v as Harness;
      else
        problems.push(
          `reply.harness must be ${HARNESSES.join(", ")}, not ${JSON.stringify(v)}`,
        );
    } else if (key === "model" || key === "effort" || key === "prompt") {
      if (typeof v === "string" && v.trim()) reply[key] = v.trim();
      else problems.push(`reply.${key} must be text`);
    } else if (key === "fast") {
      if (typeof v === "boolean") reply.fast = v;
      else problems.push("reply.fast must be true or false");
    } else {
      problems.push(`unknown key "reply.${key}"`);
    }
  }
  const efforts = REPLY_EFFORTS[reply.harness];
  if (!efforts.includes(reply.effort))
    problems.push(
      `reply.effort must be ${efforts.join(", ")} for ${reply.harness}, not ${JSON.stringify(reply.effort)}`,
    );
  if (reply.fast && reply.harness !== "codex")
    problems.push(`reply.fast works only for codex, not ${reply.harness}`);
  return reply;
}

/** The keys of the auto-summaries section's times, and their fields in Config. */
const AUTO_TIMES = {
  delay: "delay",
  "line-quiet": "lineQuiet",
  "line-max": "lineMax",
} as const;

/** The auto-summaries section: on-at-start, and the times in whole seconds. A missing key keeps its default. */
function parseAutoSummaries(
  value: unknown,
  problems: string[],
): Config["autoSummaries"] {
  const auto = { ...DEFAULT_CONFIG.autoSummaries };
  if (value === null) return auto;
  if (typeof value !== "object" || Array.isArray(value)) {
    problems.push("auto-summaries must hold keys, such as delay: 30");
    return auto;
  }
  for (const [key, v] of Object.entries(value)) {
    if (key === "on-at-start") {
      if (typeof v === "boolean") auto.onAtStart = v;
      else problems.push("auto-summaries.on-at-start must be true or false");
    } else if (!Object.hasOwn(AUTO_TIMES, key)) {
      problems.push(`unknown key "auto-summaries.${key}"`);
    } else if (typeof v === "number" && Number.isInteger(v) && v >= 0) {
      auto[AUTO_TIMES[key as keyof typeof AUTO_TIMES]] = v;
    } else {
      problems.push(
        `auto-summaries.${key} must be a whole number of seconds, not ${JSON.stringify(v)}`,
      );
    }
  }
  return auto;
}

/**
 * The keys of the completion section's numbers, their fields in
 * CompletionSettings, and the least that each takes.
 */
const COMPLETION_NUMBERS = {
  messages: ["messages", 0],
  "closed-days": ["closedDays", 0],
  "copilot-idle-delay": ["copilotIdleDelay", 0],
  "copilot-max-tokens": ["copilotMaxTokens", 1],
  "copilot-max-words": ["copilotMaxWords", 0],
} as const;

/** The keys of the completion section's fractions, their fields, and the least and the most that each takes. */
const COMPLETION_FRACTIONS = {
  "copilot-gate": ["copilotGate", 0, 1],
  "copilot-temperature": ["copilotTemperature", 0, 2],
} as const;

/** The keys of the completion section's switches, and their fields in CompletionSettings. */
const COMPLETION_SWITCHES = {
  copilot: "copilot",
  list: "list",
  "other-conversations": "otherConversations",
  "copilot-stop-at-newline": "copilotStopAtNewline",
  "copilot-inside-text": "copilotInsideText",
} as const;

/** The completion section: the switches, the numbers, Copilot's command and model, and llama-server's address. A missing key keeps its default. */
function parseCompletion(
  value: unknown,
  problems: string[],
): CompletionSettings {
  const completion = { ...DEFAULT_CONFIG.completion };
  if (value === null) return completion;
  if (typeof value !== "object" || Array.isArray(value)) {
    problems.push("completion must hold keys, such as list: true");
    return completion;
  }
  for (const [key, v] of Object.entries(value)) {
    if (key === "copilot-prompt") {
      if (typeof v === "string" && v.trim())
        completion.copilotPrompt = v.trim();
      else problems.push("completion.copilot-prompt must be text");
    } else if (key === "copilot-command") {
      const words =
        Array.isArray(v) && v.every((word) => typeof word === "string" && word);
      if (words && v.length) completion.copilotCommand = v;
      else
        problems.push(
          "completion.copilot-command must be a command as a list of words, such as [copilot-language-server, --stdio]",
        );
    } else if (key === "copilot-model") {
      if (typeof v === "string" && /^\S+$/.test(v)) completion.copilotModel = v;
      else
        problems.push(
          "completion.copilot-model must be github or the name of a model that llama-server serves, such as qwen2.5-coder-7b",
        );
    } else if (key === "copilot-llama-server") {
      if (
        typeof v === "string" &&
        /^https?:\/\/\S+$/.test(v) &&
        URL.canParse(v)
      )
        completion.copilotLlamaServer = v;
      else
        problems.push(
          "completion.copilot-llama-server must be an http address, such as http://127.0.0.1:8012",
        );
    } else if (Object.hasOwn(COMPLETION_FRACTIONS, key)) {
      const [field, least, most] =
        COMPLETION_FRACTIONS[key as keyof typeof COMPLETION_FRACTIONS];
      if (typeof v === "number" && v >= least && v <= most)
        completion[field] = v;
      else
        problems.push(
          `completion.${key} must be a number from ${least} to ${most}, not ${JSON.stringify(v)}`,
        );
    } else if (Object.hasOwn(COMPLETION_SWITCHES, key)) {
      const field =
        COMPLETION_SWITCHES[key as keyof typeof COMPLETION_SWITCHES];
      if (typeof v === "boolean") completion[field] = v;
      else problems.push(`completion.${key} must be true or false`);
    } else if (!Object.hasOwn(COMPLETION_NUMBERS, key)) {
      problems.push(`unknown key "completion.${key}"`);
    } else {
      const [field, least] =
        COMPLETION_NUMBERS[key as keyof typeof COMPLETION_NUMBERS];
      if (typeof v === "number" && Number.isInteger(v) && v >= least)
        completion[field] = v;
      else
        problems.push(
          `completion.${key} must be a whole number from ${least}, not ${JSON.stringify(v)}`,
        );
    }
  }
  return completion;
}

/** The labels section. A missing key keeps its default. */
function parseLabels(value: unknown, problems: string[]): Config["labels"] {
  const labels = { ...DEFAULT_CONFIG.labels };
  if (value === null) return labels;
  if (typeof value !== "object" || Array.isArray(value)) {
    problems.push("labels must hold keys, such as rules: []");
    return labels;
  }
  for (const [key, v] of Object.entries(value)) {
    if (key === "ai") {
      if (typeof v === "boolean") labels.ai = v;
      else problems.push("labels.ai must be true or false");
    } else if (key === "ai-exclude") {
      const bad = Array.isArray(v)
        ? v.map(labelError).find((problem) => problem !== null)
        : "labels.ai-exclude must be a list of labels, such as [urgent, today], or []";
      if (bad) problems.push(`labels.ai-exclude: ${bad}`);
      else labels.aiExclude = v;
    } else if (key !== "rules") problems.push(`unknown key "labels.${key}"`);
    else if (!Array.isArray(v)) {
      problems.push(
        "labels.rules must be a list of rules, such as [{label: herdr, folder: ~/projects/herdr}], or []",
      );
    } else {
      const rules = v.flatMap((rule, i) => {
        const problem = ruleProblem(rule);
        if (problem) problems.push(`labels.rules[${i}]: ${problem}`);
        return problem ? [] : [rule as LabelRule];
      });
      labels.rules = rules;
    }
  }
  return labels;
}

/** Why `rule` is no label rule, or null when it is one. */
function ruleProblem(rule: unknown): string | null {
  if (typeof rule !== "object" || rule === null || Array.isArray(rule)) {
    return "a rule holds label and folder or workspace, such as {label: herdr, folder: ~/projects/herdr}";
  }
  const { label, folder, workspace, ...rest } = rule as Record<string, unknown>;
  const unknown = Object.keys(rest);
  if (unknown.length) return `unknown key ${JSON.stringify(unknown[0])}`;
  const bad = labelError(label);
  if (bad) return bad;
  if (folder === undefined && workspace === undefined) {
    return "give folder, workspace, or both";
  }
  for (const [name, text] of [
    ["folder", folder],
    ["workspace", workspace],
  ] as const) {
    if (text !== undefined && (typeof text !== "string" || !text.trim())) {
      return `${name} must be text, such as ${name === "folder" ? "~/projects/herdr" : '"infra*"'}`;
    }
  }
  if (typeof folder === "string" && !/^[~/]/.test(folder)) {
    return `folder must start with / or ~, not ${JSON.stringify(folder)}`;
  }
  return null;
}

/**
 * The machines section: a list that replaces the default's. Each machine has
 * a label, an SSH target, a session, and optionally `live: false`. The label
 * names the machine in the pages and the API, as `<label>:<agent ID>`, so it
 * is one plain word.
 */
function parseMachines(value: unknown, problems: string[]): MachineConfig[] {
  if (value === null) return [];
  if (!Array.isArray(value)) {
    problems.push(
      "machines must be a list, such as [{label: agent-1, ssh: agent-1, session: main}], or []",
    );
    return [];
  }
  const machines: MachineConfig[] = [];
  value.forEach((machine, i) => {
    const where = `machines[${i}]`;
    if (
      machine === null ||
      typeof machine !== "object" ||
      Array.isArray(machine)
    ) {
      problems.push(`${where} must hold label, ssh, and session`);
      return;
    }
    const {
      label,
      ssh,
      session,
      live = true,
      ...rest
    } = machine as Record<string, unknown>;
    const unknown = Object.keys(rest)[0];
    if (unknown !== undefined) {
      problems.push(`unknown key "${where}.${unknown}"`);
    } else if (
      typeof label !== "string" ||
      !/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(label) ||
      label === "local"
    ) {
      problems.push(
        `${where}.label must be one word of letters, digits, ".", "_", and "-", but not local, such as agent-1`,
      );
    } else if (machines.some((m) => m.label === label)) {
      problems.push(`${where}.label ${label} names two machines`);
    } else if (typeof ssh !== "string" || !/^[^-\s]\S*$/.test(ssh)) {
      // A target that starts with "-" would be an option of ssh.
      problems.push(`${where}.ssh must be an SSH target, such as agent-1`);
    } else if (typeof session !== "string") {
      problems.push(`${where}.session must be a session name, such as main`);
    } else if (typeof live !== "boolean") {
      problems.push(`${where}.live must be true or false`);
    } else {
      try {
        checkName("session name", session);
        machines.push({ label, ssh, session, live });
      } catch (err) {
        problems.push(`${where}.session: ${(err as Error).message}`);
      }
    }
  });
  return machines;
}

/**
 * The profiles section. A profile replaces the default of its name, and the
 * others stay. A key that a profile leaves out takes the value of the
 * default profile of its harness, which a new profile must name.
 */
function parseProfiles(value: unknown, problems: string[]): Config["profiles"] {
  const profiles = { ...DEFAULT_CONFIG.profiles };
  if (value === null) return profiles;
  if (typeof value !== "object" || Array.isArray(value)) {
    problems.push(
      "profiles must map names to profiles, such as claude-work: {harness: claude}",
    );
    return profiles;
  }
  for (const [name, fields] of Object.entries(value)) {
    const where = `profiles.${name}`;
    if (!/^\S+$/.test(name)) {
      problems.push(
        `the profile name ${JSON.stringify(name)} must be one word`,
      );
      continue;
    }
    if (
      fields === null ||
      typeof fields !== "object" ||
      Array.isArray(fields)
    ) {
      problems.push(`${where} must hold keys, such as harness: claude`);
      continue;
    }
    const given = fields as Record<string, unknown>;
    const harness = given.harness ?? profiles[name]?.harness;
    if (!AGENT_HARNESSES.includes(harness as AgentHarness)) {
      problems.push(
        `${where}.harness must be ${AGENT_HARNESSES.join(", ")}, not ${JSON.stringify(harness)}`,
      );
      continue;
    }
    // The fake harness of the tests has no default profile.
    const profile: ProfileConfig = {
      command: "",
      args: [],
      env: {},
      permissionMode: null,
      ...DEFAULT_CONFIG.profiles[harness as string],
      harness: harness as AgentHarness,
    };
    for (const [key, v] of Object.entries(given)) {
      if (key === "harness") continue;
      if (key === "command") {
        if (typeof v === "string" && /^\S+$/.test(v)) profile.command = v;
        else problems.push(`${where}.command must be one word, such as claude`);
      } else if (key === "args") {
        // Antigravity's config folder is an argument, as absolute as the
        // variables of the others below.
        const folder =
          Array.isArray(v) && harness === "antigravity"
            ? geminiDirFlag(v.map(String))
            : null;
        if (folder !== null && !folder.startsWith("/"))
          problems.push(
            `${where}.args: --gemini-dir must be an absolute path, such as /home/me/.gemini-work`,
          );
        else if (
          Array.isArray(v) &&
          v.every((word) => typeof word === "string")
        )
          profile.args = v;
        else
          problems.push(
            `${where}.args must be a list of words, such as [--verbose], or []`,
          );
      } else if (key === "env") {
        const env =
          v !== null &&
          typeof v === "object" &&
          !Array.isArray(v) &&
          Object.values(v).every((text) => typeof text === "string")
            ? (v as Record<string, string>)
            : null;
        // Every reader takes the config folder as it is, and no shell
        // expands a "~" in it.
        const variable = CONFIG_VARIABLES[profile.harness] ?? "";
        const folder = env?.[variable];
        if (!env)
          problems.push(
            `${where}.env must map variables to text, such as {CLAUDE_CONFIG_DIR: /home/me/.claude-work}, or {}`,
          );
        else if (folder !== undefined && !folder.startsWith("/"))
          problems.push(
            `${where}.env.${variable} must be an absolute path, such as /home/me/.claude-work`,
          );
        else profile.env = env;
      } else if (key === "permission-mode") {
        if (v === null || (typeof v === "string" && /^\S+$/.test(v)))
          profile.permissionMode = v;
        else
          problems.push(
            `${where}.permission-mode must be one word, such as bypassPermissions, or null`,
          );
      } else {
        problems.push(`unknown key "${where}.${key}"`);
      }
    }
    if (!profile.command) problems.push(`${where} needs a command`);
    profiles[name] = profile;
  }
  return profiles;
}

function isStartAgent(value: unknown): value is StartAgent {
  return (
    typeof value === "string" &&
    (START_AGENTS as readonly string[]).includes(value)
  );
}

/**
 * The agent-models section: per agent, a model and an effort. The server
 * types each into a command line, so each is one word. A missing agent or
 * key keeps the program's own.
 */
function parseAgentModels(
  value: unknown,
  problems: string[],
): Config["agentModels"] {
  const models = { ...DEFAULT_CONFIG.agentModels };
  if (value === null) return models;
  if (typeof value !== "object" || Array.isArray(value)) {
    problems.push(
      "agent-models must map agents to a model and an effort, such as claude: {model: opus, effort: high}",
    );
    return models;
  }
  for (const [agent, setting] of Object.entries(value)) {
    if (!isStartAgent(agent)) {
      problems.push(
        `unknown agent "agent-models.${agent}": the agents are ${START_AGENTS.join(", ")}`,
      );
    } else if (
      setting === null ||
      typeof setting !== "object" ||
      Array.isArray(setting)
    ) {
      problems.push(
        `agent-models.${agent} must hold keys, such as model: opus`,
      );
    } else {
      const own = { ...models[agent] };
      for (const [key, word] of Object.entries(setting)) {
        if (key !== "model" && key !== "effort")
          problems.push(`unknown key "agent-models.${agent}.${key}"`);
        else if (typeof word === "string" && /^\S+$/.test(word))
          own[key] = word;
        else
          problems.push(
            `agent-models.${agent}.${key} must be one word, such as ${key === "model" ? "opus" : "high"}, not ${JSON.stringify(word)}`,
          );
      }
      models[agent] = own;
    }
  }
  return models;
}

/**
 * The keys section: per page and for the palette, each command's list of
 * key sequences. The general section binds a command on each page that has
 * it, and the palette, and a page's own section overrides it there. A
 * command that neither names keeps its keys, and [] unbinds it. Each page's
 * table with its keys must pass keyProblems.
 */
function parseKeys(value: unknown, problems: string[]): Config["keys"] {
  const keys = { ...DEFAULT_CONFIG.keys };
  if (value === null) return keys;
  if (typeof value !== "object" || Array.isArray(value)) {
    problems.push(
      `keys must hold a section for all pages, one per page, and one for the palette: general, ${Object.keys(TABLES).join(", ")}`,
    );
    return keys;
  }
  const sections = value as Record<string, unknown>;
  for (const section of Object.keys(sections)) {
    if (section !== "general" && !Object.hasOwn(TABLES, section))
      problems.push(`unknown section "keys.${section}"`);
  }
  const namesOf = (table: Table) =>
    table.flatMap((s) => s.commands.map((c) => c.name));
  const general = parseCommands(
    "general",
    sections.general,
    Object.values(TABLES).flatMap(namesOf),
    problems,
  );
  for (const [section, table] of Object.entries(TABLES) as [
    KeySection,
    Table,
  ][]) {
    const names = namesOf(table);
    const bound: KeyConfig = {
      // A general command that the page lacks has no keys there.
      ...Object.fromEntries(
        Object.entries(general).filter(([command]) => names.includes(command)),
      ),
      ...parseCommands(section, sections[section], names, problems),
    };
    // Older configs gave Silence an extra h. Let that shortcut follow
    // timed hiding unless the user explicitly configured the new command.
    const silence = bound["status-silenced"];
    if (
      section === "overview" &&
      !bound["hide-agent"] &&
      silence?.includes("h")
    ) {
      bound["status-silenced"] = silence.filter((key) => key !== "h");
    }
    for (const problem of keyProblems(withKeys(table, bound)))
      problems.push(`keys.${section}: ${problem}`);
    keys[section] = bound;
  }
  return keys;
}

/** The key sequences of the commands that one section of keys names. It may name only `names`. */
function parseCommands(
  section: string,
  commands: unknown,
  names: readonly string[],
  problems: string[],
): KeyConfig {
  const bound: KeyConfig = {};
  if (commands === null || commands === undefined) return bound;
  if (typeof commands !== "object" || Array.isArray(commands)) {
    problems.push(
      `keys.${section} must map commands to keys, such as next-row: [n, C-n]`,
    );
    return bound;
  }
  for (const [command, sequences] of Object.entries(commands)) {
    const where = `keys.${section}.${command}`;
    if (!names.includes(command)) {
      problems.push(`unknown command "${where}"`);
    } else if (
      !Array.isArray(sequences) ||
      !sequences.every((s) => typeof s === "string")
    ) {
      problems.push(
        `${where} must be a list of keys, such as [n, C-n], or [] for none. Quote a key that YAML reads otherwise, such as "?" or "1"`,
      );
    } else {
      const unknown = sequences.filter((s) => !isKeySequence(s));
      if (unknown.length)
        problems.push(
          `${where}: no keydown is named ${unknown.map((s) => JSON.stringify(s)).join(", ")}`,
        );
      else bound[command] = sequences;
    }
  }
  return bound;
}

/**
 * Reads only the `app` section of `file`, ignoring other sections so keys
 * added by newer live code on another machine do not block `ama app --settings`.
 * A missing or empty file returns the defaults. Throws on invalid YAML or an
 * invalid `app` section.
 */
export function readAppSettings(file: string): AppSettings {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (err) {
    if ((err as { code?: string }).code === "ENOENT") return parseApp(null, []);
    throw err;
  }
  const data: unknown = Bun.YAML.parse(text);
  if (data === null) return parseApp(null, []);
  if (typeof data !== "object" || Array.isArray(data)) {
    throw new Error("the file must hold keys, such as app: {url: ...}");
  }
  const problems: string[] = [];
  const app = parseApp(
    Object.hasOwn(data, "app") ? (data as { app?: unknown }).app : null,
    problems,
  );
  if (problems.length) throw new Error(problems.join("; "));
  return app;
}

/**
 * The file's config. A missing file means the defaults. Throws for a file
 * that cannot be read or fails the checks.
 */
export function readConfig(file: string): Config {
  try {
    return parseConfig(readFileSync(file, "utf8"));
  } catch (err) {
    if ((err as { code?: string }).code === "ENOENT") return DEFAULT_CONFIG;
    throw err;
  }
}

/**
 * Calls `apply` with the file's config now and after each change. A missing
 * file means the defaults. A file that cannot be read or fails the checks
 * keeps the last good config, and `apply` gets the error too. Returns a
 * function that stops the watch.
 *
 * It polls the file's stat. Editors save by replacing the file, which a
 * watch on the file itself stops seeing.
 */
export function watchConfig(
  file: string,
  apply: (config: Config, error: string | null) => void,
  intervalMs = 1000,
): () => void {
  let last = DEFAULT_CONFIG;
  const load = () => {
    try {
      last = readConfig(file);
      apply(last, null);
    } catch (err) {
      const error = `${file}: ${err instanceof Error ? err.message : err}`;
      console.error(error);
      apply(last, error);
    }
  };
  load();
  watchFile(file, { interval: intervalMs }, load);
  return () => unwatchFile(file, load);
}

/** What edit-config writes into a missing config file: comments alone, so it keeps the defaults. */
export const CONFIG_TEMPLATE = `# Your settings of All My Agents, in YAML. Each key here replaces its
# default, also inside a section such as summaries or keys.overview, and a
# key left out keeps it. A list, such as a command's keys, replaces the
# whole list. The server reloads this file within a second of a change.
#
# The defaults, with a comment for each key, are in the file config.yaml
# at the root of the all-my-agents repo.
#
# For example:
#
# max-width:
#   overview: none
# summaries:
#   effort: medium
# keys:
#   general:
#     edit-config: [C-c e]
`;

/**
 * POST /api/config/edit: opens the config file in the editor, as a new
 * snippet opens (snippets.ts). A missing file is first made, with its
 * folders, from CONFIG_TEMPLATE. Answers `{file, created}`.
 */
export async function handleEditConfig(
  file: string | undefined,
  editor: string | undefined,
): Promise<Response> {
  if (!file) return errorResponse(409, "the server has no config file");
  if (!editor) return errorResponse(409, "the server has no $EDITOR");
  let created = true;
  try {
    await mkdir(dirname(file), { recursive: true });
    // "wx" fails for a file that exists, so its text stays.
    await writeFile(file, CONFIG_TEMPLATE, { flag: "wx" });
  } catch (err) {
    if ((err as { code?: string }).code !== "EEXIST")
      return errorResponse(
        500,
        `${file}: ${err instanceof Error ? err.message : err}`,
      );
    created = false;
  }
  const failed = await openInEditor(editor, [file]);
  if (failed) return errorResponse(500, failed);
  return Response.json({ file, created });
}
