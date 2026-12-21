// The machine commands: `ama agent …` and `ama workspace …`. They act on this
// machine's session folder and on the runners' sockets, and need no
// dashboard server. The dashboard runs them here, and over SSH on another
// machine, and agents and skills run them too. BRIEF.org, "The machine
// commands", is the spec. A record that they print has no values of the
// profile's environment.

import { once } from "node:events";
import {
  link,
  mkdir,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { createConnection, type Socket } from "node:net";
import { homedir, hostname } from "node:os";
import { basename, join, resolve } from "node:path";
import {
  type ParseArgsConfig,
  parseArgs,
  stripVTControlCharacters,
} from "node:util";
import {
  findAntigravitySession,
  removeAntigravityConversation,
  writeAntigravityEditedCopy,
} from "../conversation/antigravity-store.ts";
import {
  chainFollow,
  chainPage,
  FOLLOW_SILENCE_MS,
  type FollowMessage,
  parseFollowRequest,
} from "../conversation/chain.ts";
import { EditRefused } from "../conversation/edited-copy.ts";
import { MERGE_WAYS, type MergeWay } from "../conversation/marker.ts";
import { draftQuestion } from "../conversation/merge.ts";
import type { Answer } from "../conversation/question.ts";
import type { Follower } from "../conversation/read.ts";
import {
  SearchQueryError,
  type SearchRecord,
  searchSessions,
} from "../conversation/search.ts";
import {
  foldTurns,
  readWhole,
  splitRewinds,
  turnAt,
} from "../conversation/turns.ts";
import { type Config, readConfig } from "../server/config.ts";
import { sshPrefix } from "../server/machine.ts";
import { errorMessage } from "../shared/errors.ts";
import { agentId, randomId } from "../shared/ids.ts";
import {
  autocompactCommand,
  setsCompactWindow,
} from "../view/compact-window.ts";
import { parseKeepWarmUntil } from "../view/keep-warm.ts";
import {
  applyAgentLabels,
  applyWorkspaceLabels,
  isManualStatus,
  isProgressEntry,
  isSilence,
  isStoredLine,
  isStoredSummary,
} from "../view/meta.ts";
import { readPinChange } from "../view/pins.ts";
import {
  type AgentPolicy,
  checkOutboundPrompt,
  checkPolicyModifyCaller,
  formatCooldownLeft,
  mergePolicy,
  normalizePolicy,
  parseAllowSteer,
  parseMaxWaits,
  parsePolicy,
  parsePolicyDuration,
  parsePolicyList,
  policyCooldownRemaining,
  policyLooserErrors,
  policySummaryLines,
} from "../view/policy.ts";
import { type MachineSearchRequest, parseSearchQuery } from "../view/search.ts";
import {
  differingGroups,
  groupDigests,
  groupOf,
  isDigests,
  rowTag,
} from "../view/table.ts";
import { labelError } from "../view/view.ts";
import type { ForkCut } from "./adapter.ts";
import { antigravityOwnDataDirs } from "./antigravity.ts";
import { artifactFile } from "./artifacts.ts";
import { allowWorktreeEnvrc } from "./environment.ts";
import { FEED, feed, parseHave } from "./feed.ts";
import {
  formatInterruptedMarkdown,
  inspectInterrupted,
} from "./interrupted.ts";
import { lines } from "./lines.ts";
import {
  checkLogCursor,
  countUnitErrors,
  DEFAULT_LOG_LINES,
  followMergedRunnerLog,
  followRunnerLog,
  followServiceLog,
  followUnitJournal,
  formatLogEntry,
  type LogChunk,
  type LogEntry,
  type LogSource,
  MAX_LOG_LINES,
  probeMachineStatus,
  readMergedRunnerLog,
  readRunnerLog,
  readServiceLog,
  readUnitJournal,
} from "./logs.ts";
import {
  changeAgentLabels,
  changeAgentPins,
  changeWorkspaceLabels,
  claimAgentSummary,
  claimWorkspaceLine,
  mergeAgentProgress,
  readAgentMeta,
  readProgress,
  releaseSummaryLease,
  renameSessionLabel,
  setAgentManualStatus,
  setAgentSilence,
  setAgentSummary,
  setWorkspaceLine,
  unsilenceSession,
  updateAgentMeta,
  updateWorkspace,
} from "./meta.ts";
import {
  agentDir,
  agentFolder,
  checkName,
  configFile,
  type Env,
  isName,
  type SessionPaths,
  sessionName,
  sessionPaths,
  socketFile,
} from "./paths.ts";
import { withRoutineProfile } from "./profiles.ts";
import { QUERIES } from "./queries.ts";
import { readSender } from "./queue.ts";
import { modelQuotaLine } from "./quota.ts";
import {
  type AgentRecord,
  type BranchLink,
  type Conversation,
  type Guard,
  HARNESSES,
  type Harness,
  isConversation,
  isGuard,
  isObject,
  isProfile,
  type Profile,
  type QueuedMerge,
  type QueuedPrompt,
  readRecord,
  readWorkspaces,
  shareable,
  type Workspace,
  writeRecord,
  writeWhole,
  writeWorkspace,
} from "./record.ts";
import { newestReplies, requestText } from "./replies.ts";
import {
  LOG,
  RESUME,
  type ResumeParams,
  START,
  type StartParams,
} from "./runner.ts";
import {
  bootId,
  checkUnitName,
  DEFAULT_SERVICE_UNIT,
  journal,
  killUnit,
  restartService,
  restartServiceDetached,
  runnerLives,
  shownRecord,
  startUnit,
  terminateRunner,
  unitRuns,
  unitState,
} from "./units.ts";
import { cancelAgentWaits, pruneViolatingWaits } from "./waits.ts";
import { closedAgents, watch } from "./watch.ts";

export const USAGE = `Usage:
  ama agent start --profile NAME|- --folder DIR [--id ID] [--name NAME]
                  [--workspace ID] [--parent ID] [--standalone] [--model M]
                  [--effort E] [--permission-mode MODE] [--guard JSON]
                  [--policy JSON] [--allow-prompt ID,...] [--allow-from ID,...]
                  [--prompt-cooldown DUR] [--allow-steer BOOL|DUR | --no-steer]
                  [--max-waits N] [--min-wait-interval DUR]
                  [--continue CONVERSATION | --fork CONVERSATION |
                   --branch-of ID [--at OFFSET]]
      Starts an agent as the unit ama-agent-SESSION_ID: a systemd user unit,
      or on macOS a launchd job. It waits until its harness runs, and prints
      its record. Without --id, the ID is the name's words with random
      characters after them, or two random words without a name. A start with the ID of an agent that exists
      starts nothing and prints that agent. --profile
      NAME takes a profile of this machine's config.yaml, or the default
      profile of claude, codex, or pi, whose permission mode asks nothing,
      or routine, the lean profile of a routine's runs: Claude Code with a
      bare config folder in ama's state folder, in the mode that asks;
      --profile - reads the profile from stdin as JSON with harness, name,
      command, args, and env. With --json, the options come from stdin as
      one JSON object, keyed as the flags, and its profile can be such a
      profile.
      An agent that starts another can leave out --folder, which then is
      its own, and --profile: the worker then runs as the agent does, with
      its profile and permission mode. Such a worker also gets the agent's
      model and effort, unless the start names a model, which comes with its
      own effort, or a conversation.
      The workspace defaults to $AMA_WORKSPACE and the parent to $AMA_AGENT,
      which an agent's runner sets. With --machine, ama passes $AMA_AGENT as
      --parent to the other machine, unless --parent or --standalone is given.
      With --standalone, the new agent takes
      the same from the agent that starts it, and names no parent: the
      dashboard lists it as an agent of its own, not as a sub-agent.
      --guard, for a routine's run, on Claude Code only, holds its sandbox,
      Claude Code's settings, maxTurns, and maxBudgetUsd, which the agent
      gets at each start (ROUTINES.org, "The sandbox"). A branch keeps its
      parent's guard.
      CONVERSATION is the conversation's ID, or the path of a Pi session file.
      --branch-of starts a branch of the agent ID, open or closed: a fork of
      its conversation whose record names ID as its parent. It runs with
      the agent's profile, folder, model, and effort, unless the start names
      them. With --at, the byte offset of an entry of the agent's
      conversation as its page names it, the branch keeps the conversation
      up to the end of that entry's turn.

  ama agent call ID
      Sends the request on stdin to the agent's runner, and prints its answer.
  ama agent stream ID
      Prints the reply that the agent's harness writes now, as JSON lines,
      until stdin closes or the agent closes: first how the reply is, then
      what each change adds. Each line is {"reply": null} or {"reply": {"id":
      MESSAGE, "at": N, "text": TEXT}}, where TEXT goes in at character N of
      the reply's text, and N is 0 for a reply that starts. After a reload of
      the runner's logic, it starts over with how the reply is.
  ama agent prompt ID [--steer] [--image FILE]... [TEXT...]
      Sends TEXT, or stdin without TEXT. It waits in the queue until the
      agent's current turn ends. Then the prompts that wait go to the agent
      as one. Sent by an agent, the prompt comes under a line with the
      agent's ID and the time, and with --machine also this machine's host
      name: ama passes them as --from HOST:ID to the other machine. To an
      idle agent, an agent's prompt waits config.yaml's message-hold (30 s
      by default) for others to join it, unless it has --steer. About
      30 seconds after an agent's prompt came, a busy agent gets the
      prompt itself, or a notice of it (config.yaml's mid-turn), in its
      running turn. With --steer, it
      goes into the running turn at once: use --steer for an
      urgent message, such as a blocker, a changed commit, or a course
      correction, and no --steer for a routine update.
  ama agent steer-queue ID
      Steers the prompts that wait in the queue, except the held ones, into
      the agent's running turn, in order, and prints each one's ID, sender,
      and first line.
  ama agent side ID [--history FILE] [QUESTION...]
      Asks the agent a side question, QUESTION or stdin without it, and
      prints the answer. The harness answers from a copy of the
      conversation, without changing files, and drops the copy: the
      conversation does not keep the question, and a running turn goes on.
      FILE holds the earlier questions and answers of the same side chat as
      JSON: [{"question": Q, "response": A}, ...].
  ama agent keep-warm ID (DURATION|TIME | --off)
      Keeps the prompt cache warm for DURATION (such as 4h or 90m) or until
      TIME (such as 18:00). Claude Code accepts up to 24h and Codex
      (GPT-6 Astra) up to 4h. --off stops refreshes.
  ama agent policy ID [--json]
                      [--policy JSON | --clear |
                       --allow-prompt ID,... | --add-allow-prompt ID | --remove-allow-prompt ID |
                       --allow-from ID,... | --add-allow-from ID | --remove-allow-from ID |
                       --prompt-cooldown DUR|none | --allow-steer BOOL|DUR | --no-steer |
                       --max-waits N|none | --min-wait-interval DUR|none]
      Reads or updates an agent's communication and wait policy (open or closed).
      Without update flags, prints the active policy and any remaining cooldown.
      With update flags, patches only the named fields (use "any"/"none" to
      clear a field, or --clear to remove all restrictions) and cancels any
      active waits that violate the updated policy. Only a human or the target
      agent's parent may modify its policy; an agent can never modify its own.
  ama agent compact-window ID (TOKENS|auto)
      Sets the auto-compact window of a Claude Code, Codex, or Pi agent: the
      harness compacts the conversation as its context nears TOKENS (at
      least 100k, such as 300000, 300k, or 1m), or the model's window if
      that is smaller. auto takes the harness's own window. It queues
      /autocompact TOKENS, so a busy agent gets it when its turn ends. Claude
      keeps the window until it starts again, as at a resume or a restart,
      and its user's settings.json stays as it was; Codex and Pi keep it.
  ama agent stop ID
      Ends the turn, and prints the queued prompts that it took out.
  ama agent merge TARGET SOURCE --from FROM --way message|blocks|turns
      [--text TEXT] [--block AT]... [--no-calls] [--close-source]
      Brings what the agent SOURCE, open or closed, did from the byte FROM
      of its transcript on, or since the last merge from it, into TARGET's
      conversation: a message, TEXT or stdin without it; the prompts and
      replies at the byte offsets AT of SOURCE's transcript, word for word;
      or all its turns as TARGET's history, which starts no turn and waits
      for the end of a running one. FROM is where SOURCE's first turn after
      its line left TARGET's starts: the dashboard reads it from the family.
      With --close-source, SOURCE closes afterwards.
  ama agent merge-plan TARGET SOURCE --from FROM [--draft]
      Prints what a merge from SOURCE into TARGET would bring, as JSON: the
      prompts and replies with their offsets, the turns' counts, and the
      tokens. With --draft, prints a draft of the message instead: SOURCE's
      answer to a side question, or a closed SOURCE's last reply.
  ama agent harness ID --profile NAME|- [--model M] [--effort E] [--preview]
      Switches the agent to another profile, and so to another harness or
      account, with the model and the effort, or else the harness's own,
      and the profile's permission mode. The agent keeps its ID, and the
      next model gets the conversation since its newest compaction. It
      needs an idle agent with an empty queue and no request waiting, and
      after a rewind of Claude Code a prompt first. It leaves the profile
      meta alone, and plan stays plan where the next harness has it. When
      the next harness does not start, the agent goes on in the old one.
      An agent that holds nothing yet, without an earlier stint, an ended
      turn, or a transcript, starts the next harness as a new agent would.
      With --preview, it switches nothing, and prints what the next model
      would get: the counts, the estimate of its tokens, and whether the
      agent holds nothing yet (empty).
  ama agent save ID NAME
      Saves stdin as the file NAME in a new folder of the agent's folder,
      for a prompt that names it, and prints the file's path.
  ama agent answer ID [--request REQUEST] ANSWER...
      Answers the oldest request, or REQUEST, with one ANSWER per question:
      the numbers of options, counted from 1, as "2" or "1,3", or a text.
  ama agent close ID [--forget]
      Closes the agent. An agent that closes itself, by its own AMA_AGENT,
      closes at the end of its turn. With --forget, it then waits for the
      runner's end and forgets the agent, as forget does, so that it leaves
      no closed agent behind.
  ama agent reload ID
      Ends the runner's logic, and its holder starts the logic again, while
      the agent's harness runs on. What the new code cannot change in the
      running harness shows in the record's needsRestart.
  ama agent get ID
      Prints the agent's record, also of a closed agent.
  ama agent wait ID [--timeout SECONDS]
      Waits until the agent is idle with no prompt queued and no task in
      the background, for a second, waits on a request, or closes, and
      prints its record. When the time runs out first, it prints the record
      and exits with 3. An idle agent whose record lists tasks under
      background resumes by itself when they end, unless one runs for good,
      such as a server.
  ama agent read ID [--turns N]
      Prints the final replies of the newest turn, or of the newest N turns,
      from the transcript, and the requests that the agent waits on. A turn
      without a final reply, such as one that runs, shows its progress notes,
      a turn that ended in an error shows the error last, and a turn without
      any reply also the runner's notes since its prompt.
  ama agent watch [--once]
      Prints a snapshot of the open agents and the workspaces as a JSON
      line, and then a line for each change, until stdin closes. With
      --once it prints the snapshot only.
  ama agent list
      The same as ama agent watch --once.
  ama agent feed
      Reads a dashboard's digests of its copy of this session's tables from
      the first line of stdin, prints the groups of rows that differ, and
      then a line for each change, until stdin closes: the open agents, the
      workspaces, the unreadable records, and each open agent's last
      activity, model, and tasks from its transcript. src/runner/feed.ts
      has the lines.
  ama agent query KIND
      Reads a dashboard's JSON input from stdin, runs the reader KIND on
      this machine's files, and prints {"answer": …} as one line: turns and
      turns-since (family), page, line, and outline (conversation page),
      excerpt, words (batched per machine), prompt-history, quota-seed,
      subagents, model, task-output, edit-copy, and closed-transcripts
      (batched per machine).
      src/runner/queries.ts has the queries.
  ama agent follow
      Reads one JSON line from stdin with agent, from (page byte offset),
      and optional check and Codex chain, keeps stdin open until it closes,
      follows the transcript locally with chainFollow, and prints JSON lines:
      first {"type":"hello"}, then {"type":"entries","entries":…,"end":…,
      "check":…} per batch, and finally {"type":"end","reason":…,"fresh":…,
      "restart":…,"chain":…}. Ends and stops its follower when stdin closes,
      or when no line came for 2 minutes: the dashboard writes an empty line
      every 30 s.
  ama agent closed [--since TIME | --groups]
      Prints the closed agents, newest first, one JSON line each: all, or
      those that closed at TIME or later, in ms since 1970 or as a date.
      With --groups, reads {"groups": {"3f": "<digest>", ...}} from stdin,
      prints one line {"group": "3f", "rows": [...]} for each group whose
      digest differs (with empty rows for a group that this machine no longer
      has), and ends with {"end": true}.
  ama agent interrupted [--since TIME] [--format md|json]
      Read-only post-reboot audit of this machine's session (including
      subagents): boot health, /tmp persistence, failed user units, unreadable
      or recently closed records, mid-turn transcript cutoffs, killed
      background watches, held queues, missing working directories, runner.log
      errors, and bottom-up resume order. --format defaults to md.
  ama agent log ID [--lines N] [--before CURSOR] [--after CURSOR]
                   [--source runner|unit|merged] [--follow] [--json] [--ansi]
      Prints the end of the runner's log, or its OS unit journal, or both
      merged chronologically. With --json, prints a LogChunk JSON object (or
      NDJSON LogEntry lines with --follow). --ansi keeps ANSI SGR codes in
      plain output (--json keeps them by default). --follow prints the recent
      tail (unless --after is given) and streams new entries until stdin closes
      or SIGINT/SIGTERM arrives.
  ama agent machine-status [--unit UNIT]
      Prints this machine's runtime probe as JSON: platform, load averages,
      state-dir disk space, live pointers, dashboard service status, process
      metrics, and runner unit journal error counts.
  ama agent service-log [--unit UNIT] [--lines N] [--before CURSOR]
                        [--after CURSOR] [--follow] [--json] [--ansi]
      Prints or follows this machine's dashboard OS service log. --follow ends
      when stdin closes or SIGINT/SIGTERM arrives.
  ama agent service-restart [--unit UNIT] [--detach]
      Restarts this machine's dashboard OS service. With --detach, schedules
      the restart after a brief pause outside the dashboard's cgroup/process
      group and returns once scheduled.
  ama agent artifact ID ARTIFACT
      Prints the page of an artifact that the agent showed with ama show.
  ama agent resume ID [--profile NAME|-] [--folder DIR]
      Starts the runner of a closed agent, with the agent's profile or the
      one given, and in its folder or DIR, and prints the record.
  ama agent restart ID [--profile NAME|-]
      Stops the agent's runner, also one that hangs, and resumes the agent
      with the code that ama has now.
  ama agent cd ID DIR [--profile NAME|-]
      Waits until the agent's turn ends and its queue is empty, then
      restarts it in DIR, as restart does, and prints the record. The
      agent keeps its conversation and its workspace.
  ama agent resume-after-boot [--force]
      Resumes each agent that the machine's last reboot closed and that is
      still closed, as resume does, and prints its record as one JSON line.
      Only the first run after a boot resumes anything, unless --force is
      given. The first run keeps the boot that the reboot ended, so an agent
      that an earlier reboot closed stays closed.
  ama agent forget ID
      Deletes a closed agent's folder, and an Antigravity agent's own data
      folder (which holds its conversation).
  ama agent search [--query TEXT] [TEXT...] [--regex] [--word]
                   [--case ignore|smart|sensitive]
                   [--state all|open|closed|outside]
                   [--harness all|claude|codex|pi|antigravity|grok]
                   [--limit N] [--exclude-agent ID] [--timeout MS]
                   [--folder DIR]...
  ama agent search --json
      Searches the shown prompts, replies, thinking, and tool runs of the
      transcripts on this machine with ripgrep: of the session's agents,
      open and closed, and of the sessions that ama did not start, in each
      harness's config folders in the home folder, in those that the
      records name, and in each DIR. It prints one JSON object with the
      newest sessions that match, up to N (40 by default, at most 100),
      also when the search stopped early, which its "partial" says. Give
      a text that starts with "-" as --query=TEXT. --case defaults to
      ignore, and --timeout to 25000 ms. A --regex first runs on the raw
      JSON lines of the transcripts, so its ^, $, quotes, and backslashes
      match those of the JSON, not of the text.
      With --json, the options come from stdin as one JSON object, with the
      fields q, regex, word, case, state, harness, limit, excludeAgent,
      timeout, and folders, a list of DIRs, so that no text passes a shell.

  ama agent label ID [--add NAME]... [--remove NAME]... [--json]
      Reads or updates an agent's hand-set labels in its meta.json.
      With --json, reads {"add": [...], "remove": [...]} from stdin.
  ama agent meta get|progress|set|line|claim|release|rename-label|unsilence-all
      Reads or updates machine-side agent/workspace metadata and summary leases.
  ama workspace create --name NAME --folder DIR [--id ID] [--after ID] [--label NAME]...
      Creates a workspace after the workspace ID, or after the last one, and
      prints it. A create with the ID of a workspace that exists prints it.
      With --json, the options come from stdin as one JSON object, keyed as
      the flags.
  ama workspace rename ID NAME
      With --json, the name comes from stdin as {"name": NAME}.
  ama workspace move ID --after ID | --first
  ama workspace label ID [--add NAME]... [--remove NAME]... [--json]
      Updates a workspace's hand-set labels (and removes removed labels from
      its open agents). With --json, reads {"add": [...], "remove": [...]}
      from stdin.

Each command acts on the session of --session, or else of $AMA_SESSION, or
else on the session "default". With --machine LABEL, the command runs on
that machine of this machine's config.yaml, as ama of its PATH over SSH, in
the session that config.yaml names for it. Folders and files are then the
other machine's.
Exit codes: 0 done; 1 refused or failed; 2 bad arguments; 3 the wait ran
out; 255 SSH failed.`;

/** How long a search may take, in ms. */
const SEARCH_TIMEOUT_MS = 25_000;

/** How long an agent must stay done before a wait ends. AMA_SETTLE_MS takes its place, for the tests. */
const SETTLE_MS = 1000;

/** How long a start waits for the harness's first state. direnv can take half a minute (E10). */
const START_WAIT_MS = 120_000;
/** How long a restart lets the runner close the agent before it kills the unit. */
const RESTART_WAIT_MS = 5_000;
/** How often cd reads the record while it waits for the turn's end. */
const CD_POLL_MS = 500;
const LOG_LINES = 100;
/** The folder in an agent's folder for the files of its prompts, which go with the agent. */
const FILES = "files";
const FILE_NAME = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,99}$/;

/** Bad arguments, which exit with 2. */
export class UsageError extends Error {}

type Command = (args: string[], env: Env) => Promise<number>;

/** Runs `ama agent …` or `ama workspace …`. Returns the exit code. */
export async function machineCommand(
  args: string[],
  env: Env,
): Promise<number> {
  const [group, name, ...rest] = args;
  const commands = group === "agent" ? AGENT_COMMANDS : WORKSPACE_COMMANDS;
  if (name === "--help" || name === "-h") {
    console.log(USAGE);
    return 0;
  }
  try {
    const { machine, args: given } = machineFlag(rest);
    if (machine !== null) {
      // Over SSH, the other machine's ama has no AMA_AGENT, so an agent's
      // message names its sender and this machine (prompt's --from), and a
      // worker it starts names it as its parent (start's --parent).
      if (group === "agent" && name === "prompt" && env.AMA_AGENT) {
        const { targetId, steer } = parsePromptTargetForPolicy(given);
        const reservation = targetId
          ? await reserveOutbound(env, targetId, machine, steer)
          : null;
        let exitCode = 1;
        try {
          const extra = remoteCallerFlags(group, name, given, env);
          exitCode = await onMachine(
            machine,
            [`${group}`, `${name}`, ...extra, ...given],
            env,
          );
          return exitCode;
        } finally {
          await commitOutbound(reservation, steer, exitCode === 0);
        }
      }
      const extra = await remoteCallerFlagsWithPolicy(group, name, given, env);
      return await onMachine(
        machine,
        [`${group}`, `${name}`, ...extra, ...given],
        env,
      );
    }
    const command =
      name !== undefined && Object.hasOwn(commands, name)
        ? commands[name]
        : undefined;
    if (!command) throw new UsageError(`no command ${group} ${name ?? ""}`);
    return await command(rest, env);
  } catch (err) {
    if (err instanceof UsageError) {
      console.error(
        `ama: ${err.message}\nRun ama ${group} --help for the usage.`,
      );
      return 2;
    }
    console.error(`ama ${group} ${name}: ${errorMessage(err)}`);
    return 1;
  }
}

const AGENT_COMMANDS: Record<string, Command> = {
  async start(args, env) {
    const options = {
      profile: { type: "string" },
      folder: { type: "string" },
      id: { type: "string" },
      name: { type: "string" },
      workspace: { type: "string" },
      parent: { type: "string" },
      model: { type: "string" },
      effort: { type: "string" },
      "permission-mode": { type: "string" },
      continue: { type: "string" },
      fork: { type: "string" },
      "branch-of": { type: "string" },
      at: { type: "string" },
      guard: { type: "string" },
      policy: { type: "string" },
      "caller-policy": { type: "string" },
      "allow-prompt": { type: "string", multiple: true },
      "allow-from": { type: "string", multiple: true },
      "prompt-cooldown": { type: "string" },
      "allow-steer": { type: "string" },
      "no-steer": { type: "boolean" },
      "max-waits": { type: "string" },
      "min-wait-interval": { type: "string" },
      label: { type: "string", multiple: true },
      standalone: { type: "boolean" },
      json: { type: "boolean" },
    } as const;
    const flags = parse(args, options);
    noPositionals(flags.positionals);
    const { values, objects, lists } = await jsonOptions(flags.values, options);
    const labels = checkLabelList([
      ...(flags.values.label ?? []),
      ...(lists.labels ?? []),
    ]);
    const standalone = flags.values.standalone === true;
    const { session, paths } = sessionOf(values, env);
    const id = values.id ?? agentId(values.name ?? "");
    const dir = agentDir(paths, id);
    // An agent that exists, also one that is still starting, starts no
    // second time.
    if (!(await readRecord(dir))) {
      const startFile = join(dir, START);
      if (!(await exists(startFile))) {
        const params = await startParams(
          values,
          standalone,
          objects,
          {
            allowPrompt: flags.values["allow-prompt"],
            allowFrom: flags.values["allow-from"],
            noSteer: flags.values["no-steer"] === true,
          },
          paths,
          env,
        );
        await mkdir(dir, { recursive: true, mode: 0o700 });
        await writeWhole(startFile, params);
        if (labels.length > 0) {
          await updateAgentMeta(
            paths,
            id,
            (m) => applyAgentLabels(m, labels, []),
            { createDir: true },
          );
        }
      }
      const params: StartParams = JSON.parse(await readFile(startFile, "utf8"));
      await allowWorktreeEnvrc(params.cwd, env);
      await startUnit(session, id, params.cwd, env);
    }
    const record = await firstState(session, id, 0, env);
    const code = printStarted(record);
    if (code === 0 && record.model) {
      const line = await modelQuotaLine(record.model, env);
      if (line) console.error(line);
    }
    return code;
  },

  async "edit-copy"(args) {
    noPositionals(parse(args, {}).positionals);
    let data: unknown;
    try {
      data = JSON.parse(await Bun.stdin.text());
    } catch {
      throw new UsageError("edit-copy needs JSON on stdin");
    }
    if (
      isObject(data) &&
      data.drop === true &&
      typeof data.configDir === "string" &&
      typeof data.session === "string"
    ) {
      removeAntigravityConversation(data.configDir, data.session);
      return 0;
    }
    const isIndex = (v: unknown): v is number =>
      typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
    if (
      !isObject(data) ||
      typeof data.configDir !== "string" ||
      typeof data.session !== "string" ||
      !isIndex(data.at) ||
      !isIndex(data.n) ||
      typeof data.text !== "string"
    ) {
      throw new UsageError(
        "edit-copy needs configDir, session, at, n, and text",
      );
    }
    try {
      const session = writeAntigravityEditedCopy({
        configDir: data.configDir,
        sessionId: data.session,
        at: data.at,
        n: data.n,
        text: data.text,
      });
      console.log(JSON.stringify({ ok: true, session }));
    } catch (err) {
      if (!(err instanceof EditRefused)) throw err;
      console.log(
        JSON.stringify({ ok: false, refused: true, error: err.message }),
      );
    }
    return 0;
  },

  async "find-antigravity"(args, env) {
    noPositionals(parse(args, {}).positionals);
    let data: unknown;
    try {
      data = JSON.parse(await Bun.stdin.text());
    } catch {
      throw new UsageError("find-antigravity needs JSON on stdin");
    }
    if (
      !isObject(data) ||
      typeof data.session !== "string" ||
      (data.geminiDir !== undefined &&
        data.geminiDir !== null &&
        typeof data.geminiDir !== "string")
    ) {
      throw new UsageError(
        "find-antigravity needs session and optional geminiDir",
      );
    }
    const geminiDir = data.geminiDir || join(env.HOME || homedir(), ".gemini");
    const found = findAntigravitySession(geminiDir, data.session);
    console.log(JSON.stringify({ found }));
    return 0;
  },

  async call(args, env) {
    const { values, positionals } = parse(args, {});
    const { paths } = sessionOf(values, env);
    let request: unknown;
    try {
      request = JSON.parse(await Bun.stdin.text());
    } catch {
      throw new UsageError("the request on stdin is no JSON");
    }
    if (!isObject(request)) throw new UsageError("the request is no object");
    // Its answer goes on line after line.
    if (request.type === "stream") {
      throw new UsageError("ama agent stream follows the reply");
    }
    return printAnswer(await send(paths, oneId(positionals), request));
  },

  async stream(args, env) {
    const { values, positionals } = parse(args, {});
    const { paths } = sessionOf(values, env);
    const id = oneId(positionals);
    // Typed by a cast: TypeScript narrows a plain null to it for good.
    let conn = null as Socket | null;
    const stop = new AbortController();
    void (async () => {
      try {
        for await (const _ of Bun.stdin.stream());
      } catch {
        // A broken stdin ends the stream as EOF does.
      }
      stop.abort();
      conn?.on("error", () => {});
      conn?.destroy();
    })();
    // A reload of the logic ends the stream, and the next logic answers a
    // new one. A socket that refuses ends it for good: the agent closed.
    while (!stop.signal.aborted) {
      conn = createConnection(socketFile(paths, id));
      // Pass the signal so destroying `conn` before "connect" still settles
      // `once`, rather than leaving a pending top-level await that spins Bun.
      const open = await once(conn, "connect", { signal: stop.signal }).then(
        () => true,
        (err) => {
          if (stop.signal.aborted) return false;
          const code = (err as { code?: string }).code;
          if (code === "ECONNREFUSED" || code === "ENOENT") return false;
          throw err;
        },
      );
      if (!open || stop.signal.aborted) {
        conn.on("error", () => {});
        conn.destroy();
        return 0;
      }
      // The client keeps its side open: its end would end the stream.
      conn.write(`${JSON.stringify({ type: "stream" })}\n`);
      let answer: RunnerAnswer | null = null;
      try {
        for await (const line of lines(conn)) {
          if (answer) console.log(line);
          else answer = firstAnswer(line);
          if (!answer.ok) break;
        }
      } catch {
        // A broken connection, as when the holder exits: connect again.
      }
      // An older logic has no stream.
      if (answer?.ok === false) throw new Error(String(answer.message));
      if (stop.signal.aborted) return 0;
      // Without a pause, a logic that ends each stream at once would spin.
      await Bun.sleep(200);
    }
    return 0;
  },

  async prompt(args, env) {
    const { values, positionals } = parse(args, {
      steer: { type: "boolean" },
      image: { type: "string", multiple: true },
      from: { type: "string" },
    });
    const { session, paths } = sessionOf(values, env);
    const [id, ...words] = positionals;
    if (id === undefined) throw new UsageError("give the agent's ID");
    const text = words.length > 0 ? words.join(" ") : await Bun.stdin.text();
    await warnOfAnothersWorker(session, paths, id, env);
    const request = {
      type: "prompt",
      text,
      mode: values.steer ? "steer" : "queue",
      images: (values.image ?? []).map((file) => resolve(file)),
    };
    // An agent signs its message, so the receiver sees who sent it (queue.ts).
    const from = values.from ?? env.AMA_AGENT;
    if (!from) return printAnswer(await send(paths, id, request));
    // Local agent sending locally: check & reserve sender's outbound policy.
    // (Cross-machine sends already reserved on the sender's machine before SSH.)
    const steer = values.steer === true;
    const reservation =
      !values.from && env.AMA_AGENT
        ? await reserveOutbound(env, id, undefined, steer)
        : null;
    let answer: RunnerAnswer | null = null;
    try {
      answer = await send(paths, id, { ...request, from });
      // A runner's logic from before senders takes no "from".
      const older =
        !answer.ok &&
        answer.error === "unknown_request" &&
        / from$/.test(String(answer.message));
      if (older) answer = await send(paths, id, request);
      return printAnswer(answer);
    } finally {
      await commitOutbound(reservation, steer, answer?.ok === true);
    }
  },

  async side(args, env) {
    const { values, positionals } = parse(args, {
      history: { type: "string" },
    });
    const { paths } = sessionOf(values, env);
    const [id, ...words] = positionals;
    if (id === undefined) throw new UsageError("give the agent's ID");
    const question =
      words.length > 0 ? words.join(" ") : await Bun.stdin.text();
    const history = values.history
      ? JSON.parse(await Bun.file(values.history).text())
      : [];
    const answer = await send(paths, id, { type: "side", question, history });
    if (!answer.ok) return printAnswer(answer);
    console.log(answer.answer);
    return 0;
  },

  async "keep-warm"(args, env) {
    const { values, positionals } = parse(args, {
      off: { type: "boolean" },
    });
    const { paths } = sessionOf(values, env);
    const [id, ...rest] = positionals;
    if (id === undefined) throw new UsageError("give the agent's ID");
    if (values.off || rest[0] === "off") {
      return printAnswer(
        await send(paths, id, { type: "keep-warm", until: null }),
      );
    }
    const text = rest.join(" ").trim();
    const harness = (await readRecord(agentDir(paths, id)))?.harness;
    const parsed = parseKeepWarmUntil(text, Date.now(), harness);
    if ("error" in parsed) throw new UsageError(parsed.error);
    return printAnswer(
      await send(paths, id, { type: "keep-warm", until: parsed.until }),
    );
  },

  async policy(args, env) {
    const { values, positionals } = parse(args, {
      json: { type: "boolean" },
      clear: { type: "boolean" },
      policy: { type: "string" },
      "allow-prompt": { type: "string", multiple: true },
      "add-allow-prompt": { type: "string", multiple: true },
      "remove-allow-prompt": { type: "string", multiple: true },
      "allow-from": { type: "string", multiple: true },
      "add-allow-from": { type: "string", multiple: true },
      "remove-allow-from": { type: "string", multiple: true },
      "prompt-cooldown": { type: "string" },
      "allow-steer": { type: "string" },
      "no-steer": { type: "boolean" },
      "max-waits": { type: "string" },
      "min-wait-interval": { type: "string" },
      caller: { type: "string" },
      "caller-policy": { type: "string" },
    });
    const { session, paths } = sessionOf(values, env);
    const [id, ...extra] = positionals;
    if (id === undefined) throw new UsageError("give the agent's ID");
    noPositionals(extra);

    const hasMutation =
      values.clear === true ||
      values.policy !== undefined ||
      (values["allow-prompt"]?.length ?? 0) > 0 ||
      (values["add-allow-prompt"]?.length ?? 0) > 0 ||
      (values["remove-allow-prompt"]?.length ?? 0) > 0 ||
      (values["allow-from"]?.length ?? 0) > 0 ||
      (values["add-allow-from"]?.length ?? 0) > 0 ||
      (values["remove-allow-from"]?.length ?? 0) > 0 ||
      values["prompt-cooldown"] !== undefined ||
      values["allow-steer"] !== undefined ||
      values["no-steer"] === true ||
      values["max-waits"] !== undefined ||
      values["min-wait-interval"] !== undefined;

    if (!hasMutation) {
      const record = await readCurrentRecord(paths, id);
      if (!record) throw new Error(`no agent ${id} in session ${session}`);
      const policy = normalizePolicy(record.policy);
      const policyState = record.policyState ?? null;
      const now = Date.now();
      const cooldownRemaining = policyCooldownRemaining(
        policy,
        policyState,
        now,
      );
      if (values.json) {
        console.log(JSON.stringify({ policy, policyState, cooldownRemaining }));
        return 0;
      }
      printPolicySummary(id, policy, cooldownRemaining);
      return 0;
    }

    if (
      values.clear &&
      (values.policy !== undefined ||
        (values["allow-prompt"]?.length ?? 0) > 0 ||
        (values["add-allow-prompt"]?.length ?? 0) > 0 ||
        (values["remove-allow-prompt"]?.length ?? 0) > 0 ||
        (values["allow-from"]?.length ?? 0) > 0 ||
        (values["add-allow-from"]?.length ?? 0) > 0 ||
        (values["remove-allow-from"]?.length ?? 0) > 0 ||
        values["prompt-cooldown"] !== undefined ||
        values["allow-steer"] !== undefined ||
        values["no-steer"] === true ||
        values["max-waits"] !== undefined ||
        values["min-wait-interval"] !== undefined)
    ) {
      throw new UsageError(
        "--clear cannot be combined with other policy flags",
      );
    }

    const caller = values.caller ?? env.AMA_AGENT;
    const callerPolicy = await resolveCallerPolicy(
      values["caller-policy"],
      caller,
      paths,
    );

    const record = await readCurrentRecord(paths, id);
    if (!record) throw new Error(`no agent ${id} in session ${session}`);

    let requestPayload: Record<string, unknown>;
    let nextPolicy: AgentPolicy | null;
    if (values.clear) {
      nextPolicy = null;
      requestPayload = { type: "policy", clear: true };
    } else if (values.policy !== undefined) {
      let raw: unknown;
      try {
        raw = JSON.parse(values.policy);
      } catch {
        throw new UsageError("--policy is no JSON");
      }
      const parsed = parsePolicy(raw);
      if ("error" in parsed) throw new UsageError(parsed.error);
      nextPolicy = parsed.policy;
      requestPayload = { type: "policy", policy: nextPolicy };
    } else {
      const patch = buildPolicyPatchFromFlags(
        {
          allowPrompt: values["allow-prompt"],
          addAllowPrompt: values["add-allow-prompt"],
          removeAllowPrompt: values["remove-allow-prompt"],
          allowFrom: values["allow-from"],
          addAllowFrom: values["add-allow-from"],
          removeAllowFrom: values["remove-allow-from"],
          promptCooldown: values["prompt-cooldown"],
          allowSteer: values["allow-steer"],
          noSteer: values["no-steer"] === true,
          maxWaits: values["max-waits"],
          minWaitInterval: values["min-wait-interval"],
        },
        record.policy,
      );
      nextPolicy = mergePolicy(record.policy, patch);
      requestPayload = { type: "policy", patch: true, policy: patch };
    }

    if (caller !== undefined) {
      requestPayload.caller = caller;
      if (callerPolicy) requestPayload.callerPolicy = callerPolicy;
    }

    let result: {
      policy: AgentPolicy | null;
      policyState: AgentRecord["policyState"] | null;
      cancelledWaits: string[];
    };

    if (!record.closed) {
      const answer = await send(paths, id, requestPayload);
      if (!answer.ok) return printAnswer(answer);
      result = {
        policy: (answer.policy as AgentPolicy | null) ?? null,
        policyState:
          (answer.policyState as AgentRecord["policyState"] | null) ?? null,
        cancelledWaits: (answer.cancelledWaits as string[]) ?? [],
      };
    } else {
      // Closed agent: enforce the same authorization and update agent.json directly.
      if (caller !== undefined) {
        const parsedCaller = readSender(caller);
        if (!parsedCaller) throw new UsageError("bad --caller");
        const auth = checkPolicyModifyCaller({
          caller: parsedCaller,
          targetId: record.id,
          targetParent: record.parent,
          localMachine: hostname(),
        });
        if (!auth.allowed) throw new Error(auth.reason);
        if (callerPolicy) {
          const looser = policyLooserErrors(
            callerPolicy,
            nextPolicy,
            hostname(),
          );
          if (looser.length > 0) {
            throw new Error(
              `refused by policy: cannot grant ${record.id} a looser policy than parent (${looser.join("; ")}).`,
            );
          }
        }
      }
      record.policy = nextPolicy ?? undefined;
      await writeRecord(agentDir(paths, id), record);
      const cancelledWaits = await pruneViolatingWaits(
        session,
        id,
        nextPolicy,
        env,
      );
      result = {
        policy: nextPolicy,
        policyState: record.policyState ?? null,
        cancelledWaits,
      };
    }

    if (values.json) {
      console.log(JSON.stringify(result));
      return 0;
    }
    const cooldownRemaining = policyCooldownRemaining(
      result.policy,
      result.policyState,
      Date.now(),
    );
    printPolicySummary(id, result.policy, cooldownRemaining);
    if (result.cancelledWaits.length > 0) {
      console.log(
        `Cancelled violating waits: ${result.cancelledWaits.join(", ")}`,
      );
    }
    return 0;
  },

  async "compact-window"(args, env) {
    const { values, positionals } = parse(args, {});
    const { paths } = sessionOf(values, env);
    const [id, window, ...rest] = positionals;
    if (id === undefined || window === undefined || rest.length > 0) {
      throw new UsageError("give the agent's ID and the window");
    }
    const parsed = autocompactCommand(window);
    if ("error" in parsed) throw new UsageError(parsed.error);
    const harness = (await recordOf(paths, id)).harness;
    if (!setsCompactWindow(harness)) {
      throw new UsageError(`ama sets no compact window of a ${harness} agent`);
    }
    return printAnswer(
      await send(paths, id, {
        type: "prompt",
        text: parsed.command,
        mode: "queue",
        images: [],
      }),
    );
  },

  async merge(args, env) {
    const { values, positionals } = parse(args, {
      way: { type: "string" },
      text: { type: "string" },
      block: { type: "string", multiple: true },
      "no-calls": { type: "boolean" },
      from: { type: "string" },
      "close-source": { type: "boolean" },
    });
    const { paths } = sessionOf(values, env);
    const [target, sourceId] = positionals;
    if (!target || !sourceId) throw new UsageError("give TARGET and SOURCE");
    const way = values.way;
    if (!MERGE_WAYS.includes(way as MergeWay))
      throw new UsageError(`--way is one of ${MERGE_WAYS.join(", ")}`);
    const source = await recordOf(paths, sourceId);
    const answer = await send(paths, target, {
      type: "merge",
      source: mergeSourceOf(source),
      from: fromFlag(values.from),
      way,
      ...(way === "message" && {
        text: values.text ?? (await Bun.stdin.text()),
      }),
      ...(way === "blocks" && { blocks: (values.block ?? []).map(Number) }),
      calls: !values["no-calls"],
    });
    if (!answer.ok || !values["close-source"]) return printAnswer(answer);
    const closed =
      source.closed !== null ||
      (await send(paths, sourceId, { type: "close" })).ok;
    return printAnswer({ ...answer, sourceClosed: closed });
  },

  async "merge-plan"(args, env) {
    const { values, positionals } = parse(args, {
      from: { type: "string" },
      draft: { type: "boolean" },
    });
    const { paths } = sessionOf(values, env);
    const [target, sourceId] = positionals;
    if (!target || !sourceId) throw new UsageError("give TARGET and SOURCE");
    const source = await recordOf(paths, sourceId);
    if (values.draft && !source.closed) {
      const name = (await recordOf(paths, target)).name;
      const answer = await send(paths, sourceId, {
        type: "side",
        question: draftQuestion(name),
        history: [],
      });
      if (!answer.ok) return printAnswer(answer);
      console.log(answer.answer);
      return 0;
    }
    const plan = await send(paths, target, {
      type: "merge",
      source: mergeSourceOf(source),
      from: fromFlag(values.from),
      way: "turns",
      preview: true,
    });
    if (!values.draft || !plan.ok) return printAnswer(plan);
    const blocks = plan.blocks as { kind: string; text: string }[];
    const last = blocks.findLast((b) => b.kind === "reply");
    if (!last) throw new Error(`${source.name} has no reply to merge`);
    console.log(last.text);
    return 0;
  },

  async stop(args, env) {
    const { values, positionals } = parse(args, {});
    const { paths } = sessionOf(values, env);
    return printAnswer(
      await send(paths, oneId(positionals), { type: "interrupt" }),
    );
  },

  async "steer-queue"(args, env) {
    const { values, positionals } = parse(args, {});
    const { paths } = sessionOf(values, env);
    const answer = await send(paths, oneId(positionals), {
      type: "steer-queue",
    });
    // The texts went into the agent's turn, so the answer shows only each
    // one's first line: an agent that fetches its own queue after a notice
    // would get each text twice.
    if (Array.isArray(answer.prompts)) {
      answer.prompts = (answer.prompts as QueuedPrompt[]).map(
        ({ id, from, text }) => {
          const line = text.trimStart().split("\n")[0] ?? "";
          const preview = line.length > 80 ? `${line.slice(0, 79)}…` : line;
          return { id, ...(from && { from }), preview };
        },
      );
    }
    return printAnswer(answer);
  },

  async harness(args, env) {
    const { values, positionals } = parse(args, {
      profile: { type: "string" },
      model: { type: "string" },
      effort: { type: "string" },
      preview: { type: "boolean" },
    });
    const { paths } = sessionOf(values, env);
    const id = oneId(positionals);
    if (values.profile === undefined) {
      throw new UsageError("harness needs --profile");
    }
    const { harness, profile, permissionMode } = await readProfile(
      values.profile,
      env,
    );
    const record = await recordOf(paths, id);
    return printAnswer(
      await send(paths, id, {
        type: "harness",
        conversation: record.conversation?.value ?? null,
        profile: { harness, ...profile },
        model: values.model ?? null,
        effort: values.effort ?? null,
        permissionMode,
        ...(values.preview && { preview: true }),
      }),
    );
  },

  async save(args, env) {
    const { values, positionals } = parse(args, {});
    const { paths } = sessionOf(values, env);
    const [id, name, ...extra] = positionals;
    if (id === undefined || name === undefined) {
      throw new UsageError("give the agent's ID and the file's name");
    }
    noPositionals(extra);
    if (!FILE_NAME.test(name)) {
      throw new UsageError(
        "a file's name has up to 100 letters, digits, dots, dashes, and underscores, and starts with no dot or dash",
      );
    }
    const dir = agentDir(paths, id);
    if (!(await exists(dir))) throw new Error(`no agent ${id}`);
    // A folder of its own, so that files of the same name never meet.
    const folder = join(dir, FILES, crypto.randomUUID());
    await mkdir(folder, { recursive: true, mode: 0o700 });
    const file = join(folder, name);
    await Bun.write(file, await Bun.stdin.bytes());
    console.log(file);
    return 0;
  },

  async answer(args, env) {
    const { values, positionals } = parse(args, {
      request: { type: "string" },
    });
    const { session, paths } = sessionOf(values, env);
    const [id, ...given] = positionals;
    if (id === undefined) throw new UsageError("give the agent's ID");
    // The oldest, which the page's form shows too.
    const request =
      values.request ?? (await recordOf(paths, id)).requests[0]?.id;
    if (!request) throw new Error(`the agent ${id} waits on no request`);
    await warnOfAnothersWorker(session, paths, id, env);
    return printAnswer(
      await send(paths, id, {
        type: "answer",
        request,
        answers: given.map(answerOf),
      }),
    );
  },

  async close(args, env) {
    const { values, positionals } = parse(args, {
      forget: { type: "boolean" },
    });
    const { session, paths } = sessionOf(values, env);
    const id = oneId(positionals);
    // An agent asks during its own turn, so its close waits for the turn's end.
    const atTurnEnd = id === env.AMA_AGENT && session === env.AMA_SESSION;
    if (atTurnEnd && values.forget) {
      throw new UsageError("an agent cannot forget itself");
    }
    await warnOfAnothersWorker(session, paths, id, env);
    const code = printAnswer(
      await send(paths, id, {
        type: "close",
        ...(atTurnEnd ? { atTurnEnd } : {}),
      }),
    );
    if (code !== 0 || !values.forget) return code;
    // The runner answers before its holder ends the unit.
    const deadline = Date.now() + RESTART_WAIT_MS;
    while ((await runnerLives(session, id, env)) && Date.now() < deadline) {
      await Bun.sleep(50);
    }
    await forgetAgent(paths, session, id, env);
    return 0;
  },

  async reload(args, env) {
    const { values, positionals } = parse(args, {});
    const { paths } = sessionOf(values, env);
    return printAnswer(
      await send(paths, oneId(positionals), { type: "reload" }),
    );
  },

  async get(args, env) {
    const { values, positionals } = parse(args, {});
    const { session } = sessionOf(values, env);
    const id = oneId(positionals);
    const record = await shownRecord(session, id, env);
    if (!record) throw new Error(`no agent ${id}`);
    printRecord(record);
    return 0;
  },

  async label(args, env) {
    const { values, positionals } = parse(args, {
      add: { type: "string", multiple: true },
      remove: { type: "string", multiple: true },
      json: { type: "boolean" },
    });
    const { paths } = sessionOf(values, env);
    const id = oneId(positionals);
    let add: string[];
    let remove: string[];
    if (values.json) {
      const data = await readStdinJson("label --json");
      add = checkLabelList(data.add ?? []);
      remove = checkLabelList(data.remove ?? []);
    } else {
      add = checkLabelList(values.add ?? []);
      remove = checkLabelList(values.remove ?? []);
    }
    if (add.length === 0 && remove.length === 0) {
      const dir = agentDir(paths, id);
      if (!(await exists(dir))) throw new Error(`no agent ${id}`);
      const meta = await readAgentMeta(dir);
      console.log(JSON.stringify({ labels: meta.labels ?? [], meta }));
      return 0;
    }
    const meta = await changeAgentLabels(paths, id, add, remove);
    console.log(JSON.stringify({ labels: meta.labels ?? [], meta }));
    return 0;
  },

  async meta(args, env) {
    const { values, positionals } = parse(args, {});
    const { paths } = sessionOf(values, env);
    const [action, ...rest] = positionals;
    if (!action) {
      throw new UsageError(
        "give an action: get, progress, backfill, set, line, claim, release, rename-label, or unsilence-all",
      );
    }
    switch (action) {
      case "get": {
        const id = oneId(rest);
        const dir = agentDir(paths, id);
        if (!(await exists(dir))) throw new Error(`no agent ${id}`);
        console.log(JSON.stringify(await readAgentMeta(dir)));
        return 0;
      }
      case "progress": {
        const id = oneId(rest);
        const dir = agentDir(paths, id);
        if (!(await exists(dir))) throw new Error(`no agent ${id}`);
        console.log(JSON.stringify(await readProgress(dir)));
        return 0;
      }
      case "backfill": {
        const id = oneId(rest);
        const data = await readStdinJson("meta backfill");
        if (
          !Array.isArray(data.entries) ||
          !data.entries.every(isProgressEntry)
        ) {
          throw new UsageError("give an entries list of progress entries");
        }
        console.log(
          JSON.stringify(await mergeAgentProgress(paths, id, data.entries)),
        );
        return 0;
      }
      case "set": {
        const id = oneId(rest);
        const data = await readStdinJson("meta set");
        let meta: unknown;
        switch (data.action) {
          case "labels": {
            const add = checkLabelList(data.add ?? []);
            const remove = checkLabelList(data.remove ?? []);
            if (add.length + remove.length === 0) {
              throw new UsageError("give add or remove, each a list of labels");
            }
            meta = await changeAgentLabels(paths, id, add, remove);
            break;
          }
          case "pins": {
            const change = readPinChange(data.change);
            if (typeof change === "string") throw new UsageError(change);
            meta = await changeAgentPins(paths, id, change);
            break;
          }
          case "manualStatus": {
            if (!isManualStatus(data.status)) {
              throw new UsageError("bad manualStatus");
            }
            meta = await setAgentManualStatus(paths, id, data.status);
            break;
          }
          case "silence": {
            if (!isSilence(data.silence)) {
              throw new UsageError("bad silence");
            }
            meta = await setAgentSilence(paths, id, data.silence);
            break;
          }
          case "summary": {
            if (!isStoredSummary(data.summary)) {
              throw new UsageError("bad summary");
            }
            const owner =
              typeof data.owner === "string" ? data.owner : undefined;
            meta = await setAgentSummary(paths, id, data.summary, owner);
            break;
          }
          default:
            throw new UsageError(
              `unknown meta set action ${String(data.action)}`,
            );
        }
        console.log(JSON.stringify(meta));
        return 0;
      }
      case "line": {
        const id = oneId(rest);
        const data = await readStdinJson("meta line");
        if (!isStoredLine(data.line)) throw new UsageError("bad line");
        const owner = typeof data.owner === "string" ? data.owner : undefined;
        const workspace = await setWorkspaceLine(paths, id, data.line, owner);
        console.log(JSON.stringify(workspace));
        return 0;
      }
      case "claim": {
        noPositionals(rest);
        const data = await readStdinJson("meta claim");
        if (typeof data.owner !== "string" || !data.owner) {
          throw new UsageError("claim needs owner");
        }
        if (typeof data.id !== "string" || !isName(data.id)) {
          throw new UsageError("claim needs valid id");
        }
        const force = data.force === true;
        if (data.kind === "agent") {
          if (typeof data.seq !== "number" || !Number.isInteger(data.seq)) {
            throw new UsageError("agent claim needs integer seq");
          }
          const conversation =
            typeof data.conversation === "string" ? data.conversation : null;
          const lastActivity =
            typeof data.lastActivity === "number" ? data.lastActivity : null;
          const res = await claimAgentSummary(paths, data.id, {
            owner: data.owner,
            seq: data.seq,
            conversation,
            lastActivity,
            force,
          });
          console.log(JSON.stringify(res));
          return 0;
        }
        if (data.kind === "workspace") {
          if (typeof data.latestAgentRanAt !== "number") {
            throw new UsageError("workspace claim needs latestAgentRanAt");
          }
          const res = await claimWorkspaceLine(paths, data.id, {
            owner: data.owner,
            latestAgentRanAt: data.latestAgentRanAt,
            force,
          });
          console.log(JSON.stringify(res));
          return 0;
        }
        throw new UsageError('claim kind must be "agent" or "workspace"');
      }
      case "release": {
        noPositionals(rest);
        const data = await readStdinJson("meta release");
        if (
          (data.kind !== "agent" && data.kind !== "workspace") ||
          typeof data.id !== "string" ||
          typeof data.owner !== "string"
        ) {
          throw new UsageError("release needs kind, id, and owner");
        }
        await releaseSummaryLease(paths, data.kind, data.id, data.owner);
        console.log(JSON.stringify({ ok: true }));
        return 0;
      }
      case "rename-label": {
        noPositionals(rest);
        const data = await readStdinJson("meta rename-label");
        const err =
          labelError(data.from) ??
          (data.to === null ? null : labelError(data.to));
        if (err) throw new UsageError(err);
        const res = await renameSessionLabel(
          paths,
          data.from as string,
          data.to as string | null,
        );
        console.log(JSON.stringify(res));
        return 0;
      }
      case "unsilence-all": {
        noPositionals(rest);
        console.log(JSON.stringify(await unsilenceSession(paths)));
        return 0;
      }
      default:
        throw new UsageError(`unknown meta action ${action}`);
    }
  },

  async wait(args, env) {
    const { values, positionals } = parse(args, {
      timeout: { type: "string" },
    });
    const { session } = sessionOf(values, env);
    const id = oneId(positionals);
    const deadline =
      values.timeout === undefined
        ? Infinity
        : Date.now() + 1000 * positiveNumber("--timeout", values.timeout);
    const settle = Number(env.AMA_SETTLE_MS) || SETTLE_MS;
    /** Since when the agent is idle, with nothing queued or in the background. */
    let doneSince: number | null = null;
    for (;;) {
      // As all readers show it: a runner that died writes nothing, and its
      // agent shows as closed.
      const record = await shownRecord(session, id, env);
      if (!record) throw new Error(`no agent ${id}`);
      if (record.closed || record.requests.length > 0) {
        printRecord(record);
        return 0;
      }
      const queued = record.queue.some((prompt) => !prompt.held);
      const background = record.background ?? [];
      const done =
        record.activity === "idle" && !queued && background.length === 0;
      doneSince = done ? (doneSince ?? Date.now()) : null;
      // Claude can name a background task as ended a moment before the
      // turn that its notice starts, so done must hold a while.
      if (doneSince !== null && Date.now() - doneSince >= settle) {
        printRecord(record);
        return 0;
      }
      if (Date.now() > deadline) {
        printRecord(record);
        console.error(
          record.activity === "idle" && background.length > 0
            ? `the agent ${id} is idle, but its background tasks still run: ${background.join("; ")}`
            : `the agent ${id} still works`,
        );
        return 3;
      }
      await Bun.sleep(200);
    }
  },

  async read(args, env) {
    const { values, positionals } = parse(args, { turns: { type: "string" } });
    const { session } = sessionOf(values, env);
    const id = oneId(positionals);
    const turns =
      values.turns === undefined ? 1 : positiveNumber("--turns", values.turns);
    if (!Number.isInteger(turns)) throw new UsageError("--turns takes a count");
    const record = await shownRecord(session, id, env);
    if (!record) throw new Error(`no agent ${id}`);
    const replies = await newestReplies(record, turns);
    if (replies === null)
      console.error(`the agent ${id} has no transcript yet`);
    const parts = [
      ...(replies ? [replies] : []),
      ...record.requests.map((request) => requestText(id, request)),
    ];
    if (parts.length > 0) console.log(parts.join("\n\n---\n\n"));
    return 0;
  },

  async watch(args, env) {
    const { values, positionals } = parse(args, { once: { type: "boolean" } });
    noPositionals(positionals);
    const { session } = sessionOf(values, env);
    await watch(session, env, !values.once);
    return 0;
  },

  async list(args, env) {
    const { values, positionals } = parse(args, {});
    noPositionals(positionals);
    const { session } = sessionOf(values, env);
    await watch(session, env, false);
    return 0;
  },

  async feed(args, env) {
    const { values, positionals } = parse(args, {});
    noPositionals(positionals);
    const { session } = sessionOf(values, env);
    const input = lines(Bun.stdin.stream());
    const first = await input.next();
    const have = first.done ? null : parseHave(first.value);
    if (!have) {
      throw new UsageError(
        `ama agent feed reads {"feed":${FEED},"groups":{…}} from its first line of stdin`,
      );
    }
    await feed(session, env, have, input);
    return 0;
  },

  async query(args) {
    const { positionals } = parse(args, {});
    const [kind, ...more] = positionals;
    const query =
      kind !== undefined && Object.hasOwn(QUERIES, kind)
        ? QUERIES[kind]
        : undefined;
    if (!query || more.length > 0)
      throw new UsageError(`no query ${kind ?? ""}`);
    let input: unknown;
    try {
      input = JSON.parse(await Bun.stdin.text());
    } catch {
      throw new UsageError(
        "ama agent query reads its input as JSON from stdin",
      );
    }
    console.log(JSON.stringify({ answer: await query(input) }));
    return 0;
  },

  async follow(args, env) {
    const { positionals } = parse(args, {});
    noPositionals(positionals);
    const input = lines(Bun.stdin.stream());
    const first = await input.next();
    const request = first.done ? null : parseFollowRequest(first.value);
    if (!request) {
      throw new UsageError(
        'ama agent follow reads {"agent":{…},"from":N,"check":…,"chain":…} from its first line of stdin',
      );
    }
    let done = false;
    let silent = false;
    let follower: Follower | undefined;
    const write = (line: FollowMessage) => {
      if (done || process.stdout.writableEnded) return;
      try {
        process.stdout.write(`${JSON.stringify(line)}\n`);
      } catch {
        follower?.stop();
      }
    };
    const stop = () => follower?.stop();
    process.stdout.on("error", stop);
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
    try {
      write({ type: "hello" });
      follower = chainFollow(
        request.agent,
        null,
        request.from,
        (entries, end, check) => {
          write({
            type: "entries",
            entries,
            end,
            ...(check !== undefined && { check }),
          });
        },
        request.chain,
        request.lookEvery,
        request.check,
      );
      void (async () => {
        // The dashboard writes a line every FOLLOW_HEARTBEAT_MS; silence ends
        // the follow, as EOF does. AMA_FOLLOW_SILENCE_MS shortens it for a test.
        const silence = Number(env.AMA_FOLLOW_SILENCE_MS) || FOLLOW_SILENCE_MS;
        const fallSilent = () => {
          silent = true;
          stop();
        };
        let quiet = setTimeout(fallSilent, silence);
        try {
          for await (const _ of input) {
            clearTimeout(quiet);
            quiet = setTimeout(fallSilent, silence);
          }
        } catch {
          // A broken stdin ends the follow as EOF does.
        }
        clearTimeout(quiet);
        follower?.stop();
      })();
      const result = await follower.ended;
      const reason = silent ? "the dashboard's heartbeat stopped" : undefined;
      write({ type: "end", ...result, ...(reason && { reason }) });
      done = true;
      return 0;
    } finally {
      done = true;
      follower?.stop();
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
      process.stdout.off("error", stop);
    }
  },

  async closed(args, env) {
    const { values, positionals } = parse(args, {
      since: { type: "string" },
      groups: { type: "boolean" },
    });
    noPositionals(positionals);
    const { session } = sessionOf(values, env);
    if (values.groups) {
      if (values.since !== undefined) {
        throw new UsageError("--groups and --since do not go together");
      }
      const given = await readClosedGroups();
      const byGroup = new Map<string, AgentRecord[]>();
      const rows: [string, string][] = [];
      for (const record of await closedAgents(session, 0, env)) {
        const group = groupOf(record.id);
        const list = byGroup.get(group);
        if (list) list.push(record);
        else byGroup.set(group, [record]);
        rows.push([record.id, rowTag(record)]);
      }
      const mine = groupDigests(rows);
      for (const group of differingGroups(given, mine)) {
        console.log(JSON.stringify({ group, rows: byGroup.get(group) ?? [] }));
      }
      console.log(JSON.stringify({ end: true }));
      return 0;
    }
    const since = values.since === undefined ? 0 : timeOf(values.since);
    for (const record of await closedAgents(session, since, env)) {
      console.log(JSON.stringify(record));
    }
    return 0;
  },

  async interrupted(args, env) {
    const { values, positionals } = parse(args, {
      since: { type: "string" },
      format: { type: "string" },
    });
    noPositionals(positionals);
    const format = values.format ?? "md";
    if (format !== "md" && format !== "json") {
      throw new UsageError("--format takes md or json");
    }
    const { session } = sessionOf(values, env);
    const since = values.since === undefined ? undefined : timeOf(values.since);
    const report = await inspectInterrupted(session, env, {
      ...(since !== undefined ? { since } : {}),
    });
    console.log(
      format === "json"
        ? JSON.stringify(report)
        : formatInterruptedMarkdown(report),
    );
    return 0;
  },

  async artifact(args, env) {
    const { values, positionals } = parse(args, {});
    const { paths } = sessionOf(values, env);
    const [id, artifact, ...extra] = positionals;
    if (id === undefined || artifact === undefined) {
      throw new UsageError("give the agent's ID and the artifact's");
    }
    noPositionals(extra);
    const file = artifactFile(agentDir(paths, id), artifact);
    const page = await readFile(file).catch(() => {
      throw new Error(`the agent ${id} has no artifact ${artifact}`);
    });
    await Bun.write(Bun.stdout, page);
    return 0;
  },

  async log(args, env) {
    const { values, positionals } = parse(args, {
      ...LOG_FLAGS,
      source: { type: "string" },
    });
    const session = sessionName(
      typeof values.session === "string" ? values.session : "",
      env,
    );
    const id = oneId(positionals);
    checkName("agent ID", id);
    const source = parseLogSource(values.source);
    const flags = validateLogFlags(values);
    const file = join(agentFolder(session, id, env), LOG);

    // Backwards-compatible default plain runner.log tail.
    if (
      !flags.follow &&
      !flags.json &&
      source === "runner" &&
      flags.before === null
    ) {
      const text = await readFile(file, "utf8");
      const tail = tailPlainLines(text, flags.lines ?? LOG_LINES);
      await Bun.write(
        Bun.stdout,
        flags.ansi ? tail : stripVTControlCharacters(tail),
      );
      return 0;
    }

    const target: LogTarget =
      source === "runner"
        ? {
            read: (o) => readRunnerLog(file, o),
            follow: (o, onEntry, signal) =>
              followRunnerLog(file, o, onEntry, signal),
          }
        : source === "unit"
          ? {
              read: (o) => readUnitJournal(session, id, env, o),
              follow: (o, onEntry, signal) =>
                followUnitJournal(session, id, env, o, onEntry, signal),
            }
          : {
              read: (o) => readMergedRunnerLog(session, id, env, o),
              follow: (o, onEntry, signal) =>
                followMergedRunnerLog(session, id, env, o, onEntry, signal),
            };

    return await runLogCommand(flags, target, {
      includeSource: source === "merged",
      unitErrors:
        flags.json && flags.before === null
          ? () => countUnitErrors(session, id, env)
          : undefined,
    });
  },

  async "machine-status"(args, env) {
    const { values, positionals } = parse(args, {
      unit: { type: "string" },
    });
    noPositionals(positionals);
    const unit = parseUnitFlag(values.unit);
    const session = sessionName(
      typeof values.session === "string" ? values.session : "",
      env,
    );
    const probe = await probeMachineStatus(session, env, { unit });
    await Bun.write(Bun.stdout, `${JSON.stringify(probe)}\n`);
    return 0;
  },

  async "service-log"(args, env) {
    const { values, positionals } = parse(args, {
      ...LOG_FLAGS,
      unit: { type: "string" },
    });
    noPositionals(positionals);
    const unit =
      parseUnitFlag(values.unit) ?? env.AMA_UNIT ?? DEFAULT_SERVICE_UNIT;
    checkUnitName(unit);
    const flags = validateLogFlags(values);
    return await runLogCommand(
      flags,
      {
        read: (o) => readServiceLog(unit, env, o),
        follow: (o, onEntry, signal) =>
          followServiceLog(unit, env, o, onEntry, signal),
      },
      { includeSource: false },
    );
  },

  async "service-restart"(args, env) {
    const { values, positionals } = parse(args, {
      unit: { type: "string" },
      detach: { type: "boolean" },
    });
    noPositionals(positionals);
    const unit =
      parseUnitFlag(values.unit) ?? env.AMA_UNIT ?? DEFAULT_SERVICE_UNIT;
    checkUnitName(unit);
    if (values.detach) {
      const err = await restartServiceDetached(unit, env);
      if (err) throw new Error(err);
      console.log(JSON.stringify({ ok: true, unit, detached: true }));
      return 0;
    }
    const err = await restartService(unit, env);
    if (err) throw new Error(err);
    console.log(JSON.stringify({ ok: true, unit }));
    return 0;
  },

  async resume(args, env) {
    const { values, positionals } = parse(args, {
      profile: { type: "string" },
      folder: { type: "string" },
    });
    const { session, paths } = sessionOf(values, env);
    const id = oneId(positionals);
    const { profile, folder } = values;
    const given = {
      profile,
      folder: folder === undefined ? undefined : resolve(folder),
    };
    return printStarted(await resumeClosed(paths, session, id, given, env));
  },

  async restart(args, env) {
    const { values, positionals } = parse(args, {
      profile: { type: "string" },
    });
    const { session, paths } = sessionOf(values, env);
    const id = oneId(positionals);
    await recordOf(paths, id);
    const given = { profile: values.profile };
    return printStarted(await restartAgent(paths, session, id, given, env));
  },

  async cd(args, env) {
    const { values, positionals } = parse(args, {
      profile: { type: "string" },
    });
    const { session, paths } = sessionOf(values, env);
    const [id, dir, ...extra] = positionals;
    if (id === undefined || dir === undefined) {
      throw new UsageError("give the agent's ID and the folder");
    }
    noPositionals(extra);
    // Its own turn would wait for itself.
    if (id === env.AMA_AGENT && session === env.AMA_SESSION) {
      throw new UsageError("an agent cannot move itself to another folder");
    }
    const folder = resolve(dir);
    checkStays(await recordOf(paths, id), folder);
    await checkFolder(folder);
    // lessismore: a prompt that comes between this check and the stop gets
    // cut. Revisit when a move cuts a turn in real use.
    for (;;) {
      const record = await recordOf(paths, id);
      if (record.closed) throw new Error(`the agent ${id} closed`);
      if (record.activity === "idle" && record.queue.length === 0) break;
      await Bun.sleep(CD_POLL_MS);
    }
    const given = { profile: values.profile, folder };
    await allowWorktreeEnvrc(folder, env);
    return printStarted(await restartAgent(paths, session, id, given, env));
  },

  async "resume-after-boot"(args, env) {
    const { values, positionals } = parse(args, { force: { type: "boolean" } });
    noPositionals(positionals);
    const { session, paths } = sessionOf(values, env);
    const marker = await markBoot(session, paths, env);
    if (!marker.made && !values.force) {
      console.error("the resume after this boot ran already");
      return 0;
    }
    // The agents of the last reboot that are still closed. An agent that an
    // earlier reboot closed stays closed, since Robert left it so.
    const ids = (await closedByReboot(session, env))
      .filter((r) => r.run?.bootId === marker.lastBoot)
      .map((r) => r.id);
    // All at once: each waits for its harness, which can take half a minute.
    const results = await Promise.allSettled(
      ids.map((id) => resumeClosed(paths, session, id, {}, env)),
    );
    let failed = 0;
    results.forEach((result, i) => {
      const record = result.status === "fulfilled" ? result.value : null;
      if (record && !record.closed) {
        console.log(JSON.stringify(shareable(record)));
        return;
      }
      failed++;
      const why =
        result.status === "rejected"
          ? errorMessage(result.reason)
          : record?.closed?.reason;
      console.error(`the agent ${ids[i]} did not resume: ${why}`);
    });
    return failed > 0 ? 1 : 0;
  },

  async forget(args, env) {
    const { values, positionals } = parse(args, {});
    const { session, paths } = sessionOf(values, env);
    await forgetAgent(paths, session, oneId(positionals), env);
    return 0;
  },

  async search(args, env) {
    const { values, positionals } = parse(args, {
      ...SEARCH_FLAGS,
      json: { type: "boolean" },
    });
    const { session, paths } = sessionOf(values, env);
    const ask = values.json
      ? await searchFromStdin(values, positionals)
      : searchFromFlags(values, positionals);
    // The dashboard's checks of the query, in their one home.
    const parsed = parseSearchQuery(ask.params);
    if (!parsed.ok) throw new UsageError(parsed.error);
    const { query } = parsed;
    // The open and closed records alike, as all readers show them: an
    // agent whose runner died shows as closed. A record that cannot be read
    // is left out, as the watch leaves it out.
    const records: SearchRecord[] = [];
    for (const id of await readdir(paths.agents).catch((): string[] => [])) {
      const record = await shownRecord(session, id, env).catch(() => null);
      if (record) records.push(record);
    }
    try {
      const answer = await searchSessions({
        query: query.q,
        regex: query.regex,
        word: query.word,
        case: query.case,
        state: query.state,
        harness: query.harness,
        limit: query.limit,
        excludeAgent: query.excludeAgent,
        timeoutMs: ask.timeout,
        folders: ask.folders,
        home: env.HOME || homedir(),
        records,
      });
      // Bun.write returns once all of it went out, also to a pipe.
      await Bun.write(Bun.stdout, `${JSON.stringify(answer)}\n`);
      return 0;
    } catch (err) {
      if (err instanceof SearchQueryError) throw new UsageError(err.message);
      throw err;
    }
  },
};

const SEARCH_FLAGS = {
  query: { type: "string" },
  regex: { type: "boolean" },
  word: { type: "boolean" },
  case: { type: "string" },
  state: { type: "string" },
  harness: { type: "string" },
  limit: { type: "string" },
  "exclude-agent": { type: "string" },
  timeout: { type: "string" },
  folder: { type: "string", multiple: true },
} as const;

/**
 * What a search asks: its query as the parameters of GET /api/search, which
 * parseSearchQuery checks, and what only the machine's search takes.
 */
type SearchAsk = {
  params: URLSearchParams;
  timeout: number;
  folders: string[];
};

function searchFromFlags(
  values: ReturnType<typeof parse<typeof SEARCH_FLAGS>>["values"],
  positionals: string[],
): SearchAsk {
  if (values.query !== undefined && positionals.length > 0) {
    throw new UsageError("give the text with --query or as TEXT, not both");
  }
  const params = new URLSearchParams({
    q: values.query ?? positionals.join(" "),
  });
  if (values.regex) params.set("regex", "1");
  if (values.word) params.set("word", "1");
  for (const name of ["case", "state", "harness", "limit"] as const) {
    const value = values[name];
    if (value !== undefined) params.set(name, value);
  }
  const exclude = values["exclude-agent"];
  if (exclude !== undefined) params.set("exclude_agent", exclude);
  const given = values.timeout;
  const timeout =
    given === undefined ? SEARCH_TIMEOUT_MS : /^\d+$/.test(given) ? +given : 0;
  if (!isTimeout(timeout)) {
    throw new UsageError("--timeout takes a whole number of ms above 0");
  }
  return { params, timeout, folders: values.folder ?? [] };
}

/**
 * The fields of `ama agent search --json`, with the parameter of GET
 * /api/search that each one becomes, and the type of its value.
 */
const SEARCH_FIELDS: Record<
  keyof MachineSearchRequest,
  { param?: string; type: "string" | "boolean" | "number" | "strings" }
> = {
  q: { param: "q", type: "string" },
  regex: { param: "regex", type: "boolean" },
  word: { param: "word", type: "boolean" },
  case: { param: "case", type: "string" },
  state: { param: "state", type: "string" },
  harness: { param: "harness", type: "string" },
  limit: { param: "limit", type: "number" },
  excludeAgent: { param: "exclude_agent", type: "string" },
  timeout: { type: "number" },
  folders: { type: "strings" },
};

/**
 * The search that stdin asks as one JSON object of SEARCH_FIELDS, so that
 * no text of it passes a shell, as over SSH.
 */
async function searchFromStdin(
  values: Record<string, unknown>,
  positionals: string[],
): Promise<SearchAsk> {
  const flags = Object.keys(values).filter(
    (key) => key !== "json" && key !== "session",
  );
  if (flags.length > 0 || positionals.length > 0) {
    throw new UsageError("with --json, the search's options come from stdin");
  }
  let data: unknown;
  try {
    data = JSON.parse(await Bun.stdin.text());
  } catch {
    throw new UsageError("search --json needs a JSON object on stdin");
  }
  if (!isObject(data)) {
    throw new UsageError("search --json needs a JSON object on stdin");
  }
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(data)) {
    const field = Object.hasOwn(SEARCH_FIELDS, key)
      ? SEARCH_FIELDS[key as keyof MachineSearchRequest]
      : undefined;
    if (!field) throw new UsageError(`search --json has no field ${key}`);
    const valid =
      field.type === "strings"
        ? Array.isArray(value) && value.every((v) => typeof v === "string")
        : typeof value === field.type;
    if (!valid) {
      const what =
        field.type === "strings" ? "a list of strings" : `a ${field.type}`;
      throw new UsageError(`${key} must be ${what}`);
    }
    if (field.param) params.set(field.param, String(value));
  }
  // Each field has its type now; parseSearchQuery checks the values.
  const request = data as Partial<MachineSearchRequest>;
  const timeout = request.timeout ?? SEARCH_TIMEOUT_MS;
  if (!isTimeout(timeout)) {
    throw new UsageError("timeout must be a whole number of ms above 0");
  }
  return { params, timeout, folders: request.folders ?? [] };
}

function isTimeout(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) > 0;
}

/** Reads the dashboard's closed-agent group digests from stdin for `ama agent closed --groups`. */
async function readClosedGroups(): Promise<Record<string, string>> {
  let data: unknown;
  try {
    data = JSON.parse(await Bun.stdin.text());
  } catch {
    throw new UsageError("closed --groups needs a JSON object on stdin");
  }
  if (
    !isObject(data) ||
    !isDigests(data.groups) ||
    Object.keys(data).some((key) => key !== "groups")
  ) {
    throw new UsageError(
      'closed --groups needs {"groups": {...}} on stdin, which maps two-digit hex groups to digests',
    );
  }
  return data.groups;
}

/** Deletes a closed agent's folder, and an Antigravity agent's own data folders. */
async function forgetAgent(
  paths: SessionPaths,
  session: string,
  id: string,
  env: Env,
): Promise<void> {
  const dir = agentDir(paths, id);
  if (!(await exists(dir))) throw new Error(`no agent ${id}`);
  if (await runnerLives(session, id, env)) {
    throw new Error(`the agent ${id} is open: close it first`);
  }
  const record = await readRecord(dir).catch(() => null);
  for (const dataDir of record ? antigravityOwnDataDirs(record, env) : []) {
    await rm(dataDir, { recursive: true, force: true });
  }
  await rm(dir, { recursive: true, force: true });
  // A runner that died leaves its socket file.
  await rm(socketFile(paths, id), { force: true });
  // Its waits go with it, before a new agent of the same ID could get them.
  await cancelAgentWaits(session, env, id);
}

const WORKSPACE_COMMANDS: Record<string, Command> = {
  async create(args, env) {
    const options = {
      name: { type: "string" },
      folder: { type: "string" },
      id: { type: "string" },
      after: { type: "string" },
      label: { type: "string", multiple: true },
      json: { type: "boolean" },
    } as const;
    const flags = parse(args, options);
    noPositionals(flags.positionals);
    const { values, lists } = await jsonOptions(flags.values, options);
    const labels = checkLabelList([
      ...(flags.values.label ?? []),
      ...(lists.labels ?? []),
    ]);
    const { paths } = sessionOf(values, env);
    if (!values.name) throw new UsageError("create needs --name");
    if (!values.folder) throw new UsageError("create needs --folder");
    const id = values.id ?? randomId();
    checkName("workspace ID", id);
    const all = await readWorkspaces(paths.workspaces);
    const existing = all.find((w) => w.id === id);
    if (existing) return printWorkspace(existing);
    const folder = resolve(values.folder);
    await checkFolder(folder);
    const after =
      values.after === undefined
        ? all.toSorted((a, b) => b.order - a.order)[0]
        : findWorkspace(all, values.after);
    const clean = applyWorkspaceLabels(undefined, labels, []);
    const workspace: Workspace = {
      id,
      name: values.name,
      folder,
      order: orderAfter(all, after ?? null),
      ...(clean ? { labels: clean } : {}),
    };
    await mkdir(paths.workspaces, { recursive: true, mode: 0o700 });
    await writeWorkspace(paths.workspaces, workspace);
    return printWorkspace(workspace);
  },

  async rename(args, env) {
    const options = {
      name: { type: "string" },
      json: { type: "boolean" },
    } as const;
    const flags = parse(args, options);
    const { values } = await jsonOptions(flags.values, options);
    const { paths } = sessionOf(values, env);
    const [id, ...rest] = flags.positionals;
    const name = flags.values.json ? values.name : rest.shift();
    if (id === undefined || !name) {
      throw new UsageError("give the workspace's ID and its new name");
    }
    noPositionals(rest);
    const found = findWorkspace(await readWorkspaces(paths.workspaces), id);
    const workspace = await updateWorkspace(paths, found.id, (w) => ({
      ...w,
      name,
    }));
    return printWorkspace(workspace);
  },

  async move(args, env) {
    const { values, positionals } = parse(args, {
      after: { type: "string" },
      first: { type: "boolean" },
    });
    const { paths } = sessionOf(values, env);
    const id = oneId(positionals);
    if ((values.after === undefined) === !values.first) {
      throw new UsageError("move needs either --after ID or --first");
    }
    const all = await readWorkspaces(paths.workspaces);
    const found = findWorkspace(all, id);
    const others = all.filter((w) => w.id !== found.id);
    const after =
      values.after === undefined ? null : findWorkspace(others, values.after);
    const order = orderAfter(others, after);
    const workspace = await updateWorkspace(paths, found.id, (w) => ({
      ...w,
      order,
    }));
    return printWorkspace(workspace);
  },

  async label(args, env) {
    const { values, positionals } = parse(args, {
      add: { type: "string", multiple: true },
      remove: { type: "string", multiple: true },
      json: { type: "boolean" },
    });
    const { paths } = sessionOf(values, env);
    const id = oneId(positionals);
    let add: string[];
    let remove: string[];
    if (values.json) {
      const data = await readStdinJson("workspace label --json");
      add = checkLabelList(data.add ?? []);
      remove = checkLabelList(data.remove ?? []);
    } else {
      add = checkLabelList(values.add ?? []);
      remove = checkLabelList(values.remove ?? []);
    }
    const found = findWorkspace(await readWorkspaces(paths.workspaces), id);
    if (add.length === 0 && remove.length === 0) {
      console.log(
        JSON.stringify({ labels: found.labels ?? [], workspace: found }),
      );
      return 0;
    }
    const res = await changeWorkspaceLabels(paths, found.id, add, remove);
    console.log(
      JSON.stringify({
        labels: res.workspace.labels ?? [],
        workspace: res.workspace,
        updatedAgents: res.updatedAgents,
      }),
    );
    return 0;
  },
};

const LISTS = ["labels"];

function checkLabelList(value: unknown): string[] {
  if (!Array.isArray(value)) {
    throw new UsageError("labels must be a list of label names");
  }
  const out: string[] = [];
  for (const item of value) {
    const normalized = typeof item === "string" ? item.toLowerCase() : item;
    const err = labelError(normalized);
    if (err) throw new UsageError(err);
    out.push(normalized as string);
  }
  return out;
}

async function readStdinJson(what: string): Promise<Record<string, unknown>> {
  let data: unknown;
  try {
    data = JSON.parse(await Bun.stdin.text());
  } catch {
    throw new UsageError(`${what} needs JSON on stdin`);
  }
  if (!isObject(data)) throw new UsageError(`${what} needs a JSON object`);
  return data;
}

/**
 * The options of a start that the JSON can give as objects: the whole
 * profile, as --profile - takes it, and the whole conversation to continue
 * or to fork, as a record names it, so that its chain goes with it.
 */
const OBJECTS = [
  "profile",
  "continue",
  "fork",
  "guard",
  "policy",
  "caller-policy",
  "routine",
];

/**
 * The command's options: its flags, or with --json the object on stdin,
 * keyed as the flags, over them, with the options of OBJECTS that it gives
 * as objects under `objects`. The dashboard's machine client takes this
 * form, since it passes only plain words through SSH, and a name or a
 * folder can hold any text.
 */
async function jsonOptions(
  flags: Record<string, string | boolean | string[] | undefined>,
  options: Record<string, { type: "string" | "boolean"; multiple?: boolean }>,
): Promise<{
  values: Record<string, string | undefined>;
  objects: Record<string, Record<string, unknown>>;
  lists: Record<string, string[]>;
}> {
  const { json, ...given } = flags;
  const values: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(given)) {
    if (typeof v === "string") values[k] = v;
  }
  const objects: Record<string, Record<string, unknown>> = {};
  const lists: Record<string, string[]> = {};
  if (!json) return { values, objects, lists };
  let data: unknown;
  try {
    data = JSON.parse(await Bun.stdin.text());
  } catch {
    throw new UsageError("the options on stdin are no JSON");
  }
  if (!isObject(data)) throw new UsageError("the options are no object");
  for (const [key, value] of Object.entries(data)) {
    // routine is an option of the JSON only, which the tick of a routine
    // gives (src/runner/routines/runs.ts).
    if (
      options[key]?.type !== "string" &&
      !OBJECTS.includes(key) &&
      !LISTS.includes(key)
    ) {
      throw new UsageError(`no option ${key}`);
    }
    if (typeof value === "string") values[key] = value;
    else if (OBJECTS.includes(key) && isObject(value)) objects[key] = value;
    else if (
      LISTS.includes(key) &&
      Array.isArray(value) &&
      value.every((v) => typeof v === "string")
    ) {
      lists[key] = value;
    } else throw new UsageError(`the option ${key} is no text`);
  }
  return { values, objects, lists };
}

/** The start parameters of a new agent, from the flags. */
async function startParams(
  values: Record<string, string | undefined>,
  standalone: boolean,
  objects: Record<string, unknown>,
  policyFlags: {
    allowPrompt?: string[];
    allowFrom?: string[];
    noSteer?: boolean;
  },
  paths: SessionPaths,
  env: Env,
): Promise<StartParams> {
  const profileValue = objects.profile ?? values.profile;
  const continued = objects.continue ?? values.continue;
  const branchOf = values["branch-of"];
  if (
    [continued, objects.fork ?? values.fork, branchOf].filter(
      (v) => v !== undefined,
    ).length > 1
  ) {
    throw new UsageError("give one of --continue, --fork, and --branch-of");
  }
  if (values.at !== undefined && !branchOf) {
    throw new UsageError("--at needs --branch-of");
  }
  const branched = branchOf
    ? await branchFrom(paths, branchOf, values.at)
    : null;
  const fork = branched?.record.conversation ?? objects.fork ?? values.fork;
  const from = continued ?? fork;
  // An agent that starts another passes itself on, without an argument: as
  // the parent, and for what the start leaves out. Without a profile, the
  // worker runs as the caller does: with the profile and the permission mode
  // of the caller's record, and with its model. A named model comes without
  // the caller's effort, which that model may not know, and a conversation
  // keeps the model that it has. A standalone agent takes the same from its
  // caller, and names no parent.
  const callerId = values.parent || env.AMA_AGENT || null;
  const caller = callerId ? await readRecord(agentDir(paths, callerId)) : null;
  // A branch runs as its parent does, unless the start names a profile.
  const twin = profileValue ? null : (branched?.record ?? caller);
  if (!profileValue && !twin) throw new UsageError("start needs --profile");
  const folderOf = values.folder ?? branched?.record.cwd ?? caller?.cwd;
  if (!folderOf) throw new UsageError("start needs --folder");
  const { harness, profile, permissionMode } = twin
    ? twin
    : await readProfile(profileValue, env);
  if (branched && harness !== branched.record.harness) {
    throw new UsageError(
      `the branch needs the harness ${branched.record.harness} of its parent`,
    );
  }
  // A branch keeps its parent's model and effort, as the start of a worker
  // without a conversation keeps its caller's.
  const own =
    twin && values.model === undefined && (from === undefined || branched);
  // A branch of a routine's run keeps its walls, and so its folder.
  const given = guardOf(objects.guard ?? values.guard, harness);
  if (given && branched?.record.guard) {
    throw new UsageError("a branch keeps its parent's guard");
  }
  const guard = given ?? branched?.record.guard ?? null;
  // Only enforce caller-policy inheritance / no-loosening when an agent
  // initiated the start ($AMA_AGENT locally or --caller-policy over SSH).
  // Humans passing --parent explicitly may freely choose a looser policy.
  const initiator =
    env.AMA_AGENT && isName(env.AMA_AGENT)
      ? await readRecord(agentDir(paths, env.AMA_AGENT)).catch(() => null)
      : null;
  const callerPolicy =
    parsePolicyValue(objects["caller-policy"] ?? values["caller-policy"]) ??
    normalizePolicy(initiator?.policy);
  const inheritedPolicy =
    normalizePolicy(branched?.record.policy) ?? callerPolicy;
  const explicitPolicyObj =
    objects.policy !== undefined
      ? parsePolicyValue(objects.policy)
      : values.policy !== undefined
        ? parsePolicyValue(values.policy)
        : undefined;
  const hasIndividualFlags =
    (policyFlags.allowPrompt?.length ?? 0) > 0 ||
    (policyFlags.allowFrom?.length ?? 0) > 0 ||
    values["prompt-cooldown"] !== undefined ||
    values["allow-steer"] !== undefined ||
    policyFlags.noSteer === true ||
    values["max-waits"] !== undefined ||
    values["min-wait-interval"] !== undefined;
  let policy: AgentPolicy | null = inheritedPolicy;
  if (explicitPolicyObj !== undefined) {
    policy = explicitPolicyObj;
  }
  if (hasIndividualFlags) {
    const patch = buildPolicyPatchFromFlags(
      {
        allowPrompt: policyFlags.allowPrompt,
        allowFrom: policyFlags.allowFrom,
        promptCooldown: values["prompt-cooldown"],
        allowSteer: values["allow-steer"],
        noSteer: policyFlags.noSteer === true,
        maxWaits: values["max-waits"],
        minWaitInterval: values["min-wait-interval"],
      },
      policy,
    );
    policy = mergePolicy(policy, patch);
  }
  if (callerPolicy) {
    const looser = policyLooserErrors(callerPolicy, policy, hostname());
    if (looser.length > 0) {
      throw new Error(
        `refused by policy: cannot start an agent with a looser policy than parent (${looser.join("; ")}).`,
      );
    }
  }
  const cwd = resolve(folderOf);
  if (branched) checkStays(branched.record, cwd);
  await checkFolder(cwd);
  const workspaceId = values.workspace || env.AMA_WORKSPACE;
  if (!workspaceId) {
    throw new UsageError("start needs --workspace, or $AMA_WORKSPACE");
  }
  const { id, name, folder } = findWorkspace(
    await readWorkspaces(paths.workspaces),
    workspaceId,
  );
  return {
    harness,
    profile,
    cwd,
    name: values.name || basename(cwd),
    workspace: { id, name, folder },
    parent: standalone ? null : callerId,
    model: values.model ?? (own ? twin.model : null),
    effort: values.effort ?? (own ? twin.effort : null),
    permissionMode: values["permission-mode"] ?? permissionMode,
    from:
      from === undefined
        ? null
        : {
            conversation: conversationOf(harness, from),
            fork: fork !== undefined,
            ...(branched?.cut && { cut: branched.cut }),
          },
    ...(branched && { branch: branched.branch }),
    ...(guard && { guard }),
    ...(policy && { policy }),
    ...routineOf(objects),
  };
}

/** A routine's run, as the start's JSON gives it; its walls come as the guard. */
function routineOf(
  objects: Record<string, unknown>,
): Pick<StartParams, "routine"> {
  const { routine } = objects;
  if (routine === undefined) return {};
  if (
    !isObject(routine) ||
    typeof routine.name !== "string" ||
    !isName(routine.name) ||
    !Number.isSafeInteger(routine.run) ||
    (routine.run as number) < 1
  ) {
    throw new UsageError("routine needs a name and a run number");
  }
  return { routine: { name: routine.name, run: routine.run as number } };
}

/**
 * A routine's walls and limits, as JSON text or as the object of --json. Only
 * Claude Code knows them (ROUTINES.org, D13).
 */
function guardOf(given: unknown, harness: Harness): Guard | null {
  if (given === undefined) return null;
  let data = given;
  if (typeof given === "string") {
    try {
      data = JSON.parse(given);
    } catch {
      throw new UsageError("--guard is no JSON");
    }
  }
  if (!isGuard(data)) {
    throw new UsageError(
      "--guard needs sandbox, settings, maxTurns, and maxBudgetUsd",
    );
  }
  if (harness !== "claude") {
    throw new UsageError(`a guard needs Claude Code, not ${harness}`);
  }
  return data;
}

/**
 * The parent's record, the branch's link, and the fork's cut, for a branch
 * of the agent `parent` (BRIEF.org, "Branches"). With `at`, the byte offset
 * of an entry of the parent's conversation as its page names it, the branch
 * keeps the parent's turns up to and with the one that holds the entry; else
 * all of them.
 */
async function branchFrom(
  paths: SessionPaths,
  parent: string,
  at: string | undefined,
): Promise<{ record: AgentRecord; branch: BranchLink; cut: ForkCut | null }> {
  const record = await readRecord(agentDir(paths, parent));
  if (!record) throw new UsageError(`no agent ${parent}`);
  const { conversation } = record;
  if (!conversation) {
    throw new UsageError(`the agent ${parent} names no conversation yet`);
  }
  const offset = at === undefined ? null : Number(at);
  if (at !== undefined && !(/^\d+$/.test(at) && Number.isSafeInteger(offset))) {
    throw new UsageError("--at must be a byte offset");
  }
  // lessismore: a fork reads the parent's whole conversation, also without
  // --at, to count the turns of its link. Revisit when a fork of a long
  // conversation runs into the start's time limit.
  const agent = { conversation, runner: { model: record.model } };
  let newestStint = 0;
  const whole = await readWhole(async (before) => {
    const page = await chainPage(agent, null, before);
    if (before === null) newestStint = page?.stints?.at(-1)?.at ?? 0;
    return page;
  });
  const { active } = splitRewinds(
    whole ?? { entries: [], usage: [] },
    conversation.rewind?.prompt,
  );
  const { turns } = foldTurns(active.entries);
  const kept =
    offset === null ? turns.length : turnAt(active.entries, turns, offset);
  if (kept === null) {
    throw new UsageError(
      `no turn of the agent ${parent}'s conversation holds an entry at ${offset}`,
    );
  }
  const branch = { parent, turns: kept };
  if (kept === turns.length) return { record, branch, cut: null };
  const last = turns[kept - 1]?.prompt;
  const next = turns[kept]?.prompt;
  if (!last?.id || !next?.id) {
    throw new UsageError(
      `${record.harness} names no prompt to fork at, so the branch can only keep the whole conversation`,
    );
  }
  // The harness knows only the prompts of its own stint: the earlier ones
  // keep the IDs of the harness that wrote them.
  if (last.at < newestStint) {
    throw new UsageError(
      "a branch can start at a block only after the agent's last harness switch",
    );
  }
  return { record, branch, cut: { last: last.id, next: next.id } };
}

/**
 * A profile of this machine's config.yaml by its name, with its permission
 * mode, or the whole profile, as JSON on stdin for "-" or as the object of
 * --json, which leaves the mode to the harness. config.yaml's profiles go over the default ones,
 * and over the routine runs' lean profile, which needs no line there.
 */
export async function readProfile(
  value: unknown,
  environment: Env,
): Promise<{
  harness: Harness;
  profile: Profile;
  permissionMode: string | null;
}> {
  if (typeof value === "string" && value !== "-") {
    const profiles = withRoutineProfile(machineConfig(environment).profiles);
    const given = Object.hasOwn(profiles, value) ? profiles[value] : undefined;
    if (!given) {
      throw new UsageError(
        `no profile ${value}: use ${Object.keys(profiles).join(", ")}, or give the profile on stdin with --profile -`,
      );
    }
    const { harness, command, args, env, permissionMode } = given;
    const profile = { name: value, command, args, env };
    return { harness, profile, permissionMode };
  }
  let data: unknown = value;
  if (value === "-") {
    try {
      data = JSON.parse(await Bun.stdin.text());
    } catch {
      throw new UsageError("the profile on stdin is no JSON");
    }
  }
  if (
    !isObject(data) ||
    !HARNESSES.includes(data.harness as Harness) ||
    !isProfile(data)
  ) {
    throw new UsageError(
      "the profile on stdin needs harness, name, command, args, and env",
    );
  }
  const { name, command, args, env } = data;
  return {
    harness: data.harness as Harness,
    profile: { name, command, args, env },
    permissionMode: null,
  };
}

/**
 * The conversation to continue or to fork, as the CLI knows it: its ID, or a
 * Pi session file's path, or the whole conversation as a record names it,
 * of which it takes the value, the chain, any pending rewind, and for
 * Antigravity the source agent's per-agent data folder (`configDir`). For
 * other harnesses `configDir` stays empty until the adapter names the
 * conversation, and the runner's check of who holds a conversation compares
 * the IDs alone then.
 */
function conversationOf(harness: Harness, given: unknown): Conversation {
  const value = isObject(given) ? given.value : given;
  if (typeof value !== "string") {
    throw new UsageError("the conversation to continue or fork needs a value");
  }
  const conversation = {
    source: `ama:${harness}`,
    agent: harness,
    kind: value.startsWith("/") ? ("path" as const) : ("id" as const),
    value,
    configDir:
      harness === "antigravity" &&
      isObject(given) &&
      typeof given.configDir === "string"
        ? given.configDir
        : "",
    ...(isObject(given) && {
      marker: given.marker,
      earlier: given.earlier,
      rewind: given.rewind,
    }),
  };
  if (!isConversation(conversation)) {
    throw new UsageError("the conversation's marker or earlier stints are bad");
  }
  return conversation;
}

/** Resumes a closed agent, whose runner is gone, and returns its first state. */
async function resumeClosed(
  paths: SessionPaths,
  session: string,
  id: string,
  given: ResumeGiven,
  env: Env,
): Promise<AgentRecord> {
  if (await runnerLives(session, id, env)) {
    throw new Error(`the agent ${id} runs: ama agent restart starts it again`);
  }
  // Kill an old unit that still stops the processes its harness left (E5),
  // or one that failed while a process in its cgroup is still dying. Leave
  // a unit that runs or is gone: either can be the runner of another
  // resume.
  const state = await unitState(session, id, env);
  if (state === "deactivating" || state === "failed") {
    await killUnit(session, id, env);
  }
  return resumeAgent(paths, session, id, given, env);
}

/**
 * The closed agents that a reboot closed: their runner wrote shutdown, or
 * died in an older boot (asDead in units.ts). Newest first.
 */
async function closedByReboot(
  session: string,
  env: Env,
): Promise<AgentRecord[]> {
  const now = bootId(env);
  return (await closedAgents(session, 0, env)).filter(
    (r) => r.closed?.by === "shutdown" && r.run && r.run.bootId !== now,
  );
}

/**
 * The marker of this boot, boots/<boot ID>, which holds the ID of the boot
 * that the last reboot ended, or nothing when no agent's record names one.
 * The first run of a boot makes it, while that boot's agents are all still
 * closed, so a later run cannot take an even older boot for it. The kernel
 * lets one maker win, so of two automatic runs at once, one resumes. Drops
 * the markers of older boots.
 */
async function markBoot(
  session: string,
  paths: SessionPaths,
  env: Env,
): Promise<{ made: boolean; lastBoot: string | null }> {
  const boot = bootId(env);
  if (!boot) throw new Error("this machine names no boot ID");
  const file = join(paths.boots, boot);
  await mkdir(paths.boots, { recursive: true, mode: 0o700 });
  for (const name of await readdir(paths.boots)) {
    if (name !== boot && !name.startsWith(`${boot}.`)) {
      await rm(join(paths.boots, name), { force: true });
    }
  }
  const read = async () => (await readFile(file, "utf8")) || null;
  if (await exists(file)) return { made: false, lastBoot: await read() };
  const lastBoot = (await closedByReboot(session, env))[0]?.run?.bootId ?? "";
  // Written whole first and then linked, so no run reads half a marker.
  const temporary = `${file}.${crypto.randomUUID()}`;
  await writeFile(temporary, lastBoot);
  try {
    await link(temporary, file);
    return { made: true, lastBoot: lastBoot || null };
  } catch (err) {
    if ((err as { code?: string }).code !== "EEXIST") throw err;
    return { made: false, lastBoot: await read() };
  } finally {
    await rm(temporary, { force: true });
  }
}

/**
 * Refuses another folder for a sandboxed routine's run: its guard's walls
 * name the folder that it started in (ROUTINES.org, "The sandbox").
 */
function checkStays(record: AgentRecord, folder: string) {
  if (record.guard?.sandbox && folder !== record.cwd) {
    throw new UsageError(
      `the agent ${record.id} is a sandboxed routine's run, whose walls name its folder`,
    );
  }
}

/** What a resume can change: the profile, as --profile takes it, and the folder, as an absolute path. */
interface ResumeGiven {
  profile?: string;
  folder?: string;
}

/**
 * Starts the runner of an agent whose unit is gone: hands the runner the
 * profile and the folder, when given, and waits for the first state.
 */
/**
 * Stops the agent's runner, also one that hangs, and resumes the agent as
 * `given` says.
 */
async function restartAgent(
  paths: SessionPaths,
  session: string,
  id: string,
  given: ResumeGiven,
  env: Env,
): Promise<AgentRecord> {
  // A signal, not a request, so that a runner that hangs cannot stop the
  // restart. One that closes the agent in time writes why.
  await terminateRunner(session, id, env);
  const deadline = Date.now() + RESTART_WAIT_MS;
  while ((await unitRuns(session, id, env)) && Date.now() < deadline) {
    await Bun.sleep(50);
  }
  await killUnit(session, id, env);
  return resumeAgent(paths, session, id, given, env);
}

async function resumeAgent(
  paths: SessionPaths,
  session: string,
  id: string,
  given: ResumeGiven,
  env: Env,
): Promise<AgentRecord> {
  const record = await recordOf(paths, id);
  const params: ResumeParams = {};
  if (given.profile !== undefined) {
    const { harness, profile } = await readProfile(given.profile, env);
    if (harness !== record.harness) {
      throw new UsageError(
        `the agent runs ${record.harness}, so a profile of ${harness} cannot resume it`,
      );
    }
    params.profile = profile;
  }
  const folder = given.folder ?? record.cwd;
  checkStays(record, folder);
  await checkFolder(folder);
  if (folder !== record.cwd) params.cwd = folder;
  if (params.profile || params.cwd) {
    await writeWhole(join(agentDir(paths, id), RESUME), params);
  }
  await startUnit(session, id, folder, env);
  return firstState(session, id, record.rev, env);
}

/**
 * Waits until the runner wrote a record after the rev `after`, and its
 * harness left "starting". Returns the record then, or the last one when the
 * runner ended or the wait ran out.
 */
async function firstState(
  session: string,
  id: string,
  after: number,
  env: Env,
): Promise<AgentRecord> {
  const dir = agentDir(sessionPaths(session, env), id);
  const deadline = Date.now() + START_WAIT_MS;
  for (let i = 1; ; i++) {
    const record = await readRecord(dir);
    const fresh = record && record.rev > after ? record : null;
    if (fresh && fresh.activity !== "starting") return fresh;
    // Each second: a runner that ended before its first record says why in
    // the journal.
    if (
      (i % 10 === 0 && !(await unitRuns(session, id, env))) ||
      Date.now() > deadline
    ) {
      const last = await shownRecord(session, id, env);
      if (last && last.rev > after) return last;
      throw new Error(
        `the runner wrote no record. The end of its journal:\n${await journal(session, id, env)}`,
      );
    }
    await Bun.sleep(100);
  }
}

/** Prints the record of a start or a resume. An agent that closed already failed. */
function printStarted(record: AgentRecord): number {
  printRecord(record);
  if (!record.closed) return 0;
  console.error(`the agent ${record.id} closed: ${record.closed.reason}`);
  return 1;
}

function printRecord(record: AgentRecord): void {
  console.log(JSON.stringify(shareable(record), null, 1));
}

function printWorkspace(workspace: Workspace): number {
  console.log(JSON.stringify(workspace, null, 1));
  return 0;
}

type RunnerAnswer = { ok: boolean } & Record<string, unknown>;

/** A merge's --from: a byte offset, which only the dashboard's family knows. */
function fromFlag(value: string | undefined): number {
  const from = Number(value);
  if (value === undefined || !Number.isInteger(from) || from < 0)
    throw new UsageError("a merge needs --from FROM, a byte offset");
  return from;
}

function printAnswer(answer: RunnerAnswer): number {
  console.log(JSON.stringify(answer, null, 1));
  return answer.ok ? 0 : 1;
}

/**
 * Caller flags to prepend when forwarding an `agent` command to another
 * machine over SSH, where the remote `ama` has no `AMA_AGENT`.
 */
export function remoteCallerFlags(
  group: string | undefined,
  name: string | undefined,
  given: readonly string[],
  env: Env,
): string[] {
  if (group !== "agent" || !env.AMA_AGENT) return [];
  if (name === "prompt") {
    return ["--from", `${hostname()}:${env.AMA_AGENT}`];
  }
  if (
    name === "start" &&
    !hasFlag(given, "--standalone") &&
    !hasFlag(given, "--parent")
  ) {
    return ["--parent", env.AMA_AGENT];
  }
  return [];
}

function hasFlag(args: readonly string[], flag: string): boolean {
  const end = args.includes("--") ? args.indexOf("--") : args.length;
  for (let i = 0; i < end; i++) {
    const arg = args[i];
    if (arg === flag || arg?.startsWith(`${flag}=`)) return true;
  }
  return false;
}

/**
 * `--machine LABEL` among a command's arguments, before a "--", and the
 * arguments without it. The label is null without the flag.
 */
export function machineFlag(args: string[]): {
  machine: string | null;
  args: string[];
} {
  const end = args.includes("--") ? args.indexOf("--") : args.length;
  const at = args.findIndex(
    (arg, i) =>
      i < end && (arg === "--machine" || arg.startsWith("--machine=")),
  );
  if (at < 0) return { machine: null, args };
  const inline = args[at]?.startsWith("--machine=");
  const machine = inline ? args[at]?.slice("--machine=".length) : args[at + 1];
  if (!machine) throw new UsageError("--machine needs a label");
  const rest = args.toSpliced(at, inline ? 1 : 2);
  return { machine, args: rest };
}

/**
 * Runs `ama <args>` on the machine of config.yaml with the label, through
 * the SSH prefix of the dashboard, with this process's input and output.
 * The machine's session comes first, so a --session in `args` wins.
 */
export async function onMachine(
  label: string,
  args: string[],
  env: Env,
): Promise<number> {
  const machine = machineConfig(env).machines.find((m) => m.label === label);
  if (!machine) {
    throw new UsageError(`no machine ${label} in ${configFile(env)}`);
  }
  const [group = "", name = "", ...rest] = args;
  const words = [group, name, "--session", machine.session, ...rest];
  const child = Bun.spawn(
    [...sshPrefix(machine.ssh), "ama", ...words.map(remoteWord)],
    {
      env: env as Record<string, string>,
      stdio: ["inherit", "inherit", "inherit"],
    },
  );
  return await child.exited;
}

/**
 * A word for the other machine's login shell, which gets the command from
 * SSH as one line. Single quotes, with each quote and backslash outside
 * them, read the same in sh and in fish, Robert's login shell.
 */
function remoteWord(word: string): string {
  return `'${word.replace(/['\\]/g, (c) => `'\\${c}'`)}'`;
}

/** This machine's config.yaml, or the defaults without one. */
function machineConfig(env: Env): Config {
  const file = configFile(env);
  try {
    return readConfig(file);
  } catch (err) {
    throw new Error(`${file}: ${errorMessage(err)}`);
  }
}

/**
 * Sends one request to the agent's runner and returns its answer. A request
 * without an ID or a time gets new ones, so it runs once. A socket that
 * refuses, or that is gone, answers not_open: the runner ended, or a busy
 * one has too many connections waiting.
 */
export async function send(
  paths: SessionPaths,
  id: string,
  request: Record<string, unknown>,
): Promise<RunnerAnswer> {
  const line = JSON.stringify({
    id: crypto.randomUUID(),
    at: Date.now(),
    ...request,
  });
  const text = await new Promise<string>((resolve, reject) => {
    const conn = createConnection(socketFile(paths, id));
    let text = "";
    conn.setEncoding("utf8");
    conn.on("connect", () => conn.end(`${line}\n`));
    conn.on("data", (chunk) => {
      text += chunk;
    });
    conn.on("end", () => resolve(text));
    conn.on("error", reject);
  }).catch((err) => {
    const code = (err as { code?: string }).code;
    if (code !== "ECONNREFUSED" && code !== "ENOENT") throw err;
    return JSON.stringify({
      ok: false,
      error: "not_open",
      message: `the agent ${id} is not open: ${err.message}`,
    });
  });
  if (!text) throw new Error(`the agent ${id} closed without an answer`);
  return JSON.parse(text);
}

/** The runner's answer on its first line, or a refusal when it is no JSON. */
function firstAnswer(line: string): RunnerAnswer {
  try {
    return JSON.parse(line);
  } catch {
    return { ok: false, message: `the runner's answer is no JSON: ${line}` };
  }
}

/** An agent's record as the source of the runner's request merge. */
function mergeSourceOf(record: AgentRecord): QueuedMerge["source"] {
  if (!record.conversation)
    throw new Error(`${record.id} names no conversation`);
  return {
    agent: record.id,
    name: record.name,
    harness: record.harness,
    model: record.model,
    conversation: record.conversation,
  };
}

/**
 * Warns an agent that prompts, answers, or closes a worker that another
 * agent started. A branch reads its parent's conversation as its own, so
 * it takes the parent's workers for its own (BRIEF.org, "A branch's
 * start"). The command still runs: the agent's prompt may ask for it. A
 * worker that reports to the agent that started it gets no warning.
 */
async function warnOfAnothersWorker(
  session: string,
  paths: SessionPaths,
  id: string,
  env: Env,
): Promise<void> {
  const caller = env.AMA_AGENT;
  if (!caller || caller === id || env.AMA_SESSION !== session) return;
  const read = (agent: string) =>
    readRecord(agentDir(paths, agent)).catch(() => null);
  const [worker, own] = await Promise.all([read(id), read(caller)]);
  if (!worker?.parent || worker.parent === caller || own?.parent === id) return;
  console.error(
    `warning: ${id} is a worker of ${worker.parent}, not of you (${caller}). A branch does not own its parent's workers: act on one only when your prompt asks for it.`,
  );
}

async function recordOf(paths: SessionPaths, id: string): Promise<AgentRecord> {
  const record = await readRecord(agentDir(paths, id));
  if (!record) throw new Error(`no agent ${id}`);
  return record;
}

/** A time in ms since 1970, or a date that Date.parse reads. */
function timeOf(value: string): number {
  const time = /^\d+$/.test(value) ? Number(value) : Date.parse(value);
  if (Number.isNaN(time)) throw new UsageError(`no time ${value}`);
  return time;
}

function positiveNumber(flag: string, value: string): number {
  const n = Number(value);
  if (!(n > 0)) throw new UsageError(`${flag} takes a number above 0`);
  return n;
}

const LOG_FLAGS = {
  lines: { type: "string" },
  before: { type: "string" },
  after: { type: "string" },
  follow: { type: "boolean" },
  json: { type: "boolean" },
  ansi: { type: "boolean" },
} as const;

interface ParsedLogFlags {
  lines: number | undefined;
  before: string | null;
  after: string | null;
  follow: boolean;
  json: boolean;
  ansi: boolean;
}

interface LogTarget {
  read(o: {
    lines: number;
    before: string | null;
    ansi: boolean;
  }): Promise<LogChunk>;
  follow(
    o: { after: string | null; ansi: boolean },
    onEntry: (entry: LogEntry) => void,
    signal: AbortSignal,
  ): Promise<void>;
}

function parseLineCount(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const n = positiveNumber("--lines", value);
  if (!Number.isInteger(n) || n > MAX_LOG_LINES) {
    throw new UsageError(
      `--lines takes a whole number between 1 and ${MAX_LOG_LINES}`,
    );
  }
  return n;
}

function parseUnitFlag(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  try {
    return checkUnitName(value);
  } catch (err) {
    throw new UsageError(errorMessage(err));
  }
}

function parseCursorFlag(
  flag: string,
  value: string | undefined,
): string | null {
  if (value === undefined) return null;
  try {
    return checkLogCursor(value);
  } catch (err) {
    throw new UsageError(`${flag}: ${errorMessage(err)}`);
  }
}

function validateLogFlags(values: {
  lines?: string;
  before?: string;
  after?: string;
  follow?: boolean;
  json?: boolean;
  ansi?: boolean;
}): ParsedLogFlags {
  const lines = parseLineCount(values.lines);
  const before = parseCursorFlag("--before", values.before);
  const after = parseCursorFlag("--after", values.after);
  const follow = values.follow === true;
  if (follow && before !== null) {
    throw new UsageError("--before and --follow do not go together");
  }
  if (!follow && after !== null) {
    throw new UsageError("--after goes with --follow");
  }
  return {
    lines,
    before,
    after,
    follow,
    json: values.json === true,
    ansi: values.ansi === true,
  };
}

function parseLogSource(value: string | undefined): LogSource {
  const source = value ?? "runner";
  if (source !== "runner" && source !== "unit" && source !== "merged") {
    throw new UsageError("--source takes runner, unit, or merged");
  }
  return source;
}

function tailPlainLines(text: string, count: number): string {
  if (!text) return "";
  const trailing = text.endsWith("\n");
  const all = (trailing ? text.slice(0, -1) : text).split("\n");
  const tail = all.slice(-count).join("\n");
  return trailing ? `${tail}\n` : tail;
}

/** Shared execution path for `ama agent log` and `ama agent service-log`. */
async function runLogCommand(
  flags: ParsedLogFlags,
  target: LogTarget,
  opts: {
    includeSource: boolean;
    unitErrors?: () => Promise<number>;
  },
): Promise<number> {
  const ansi = flags.json ? true : flags.ansi;

  if (flags.follow) {
    return await streamLogCommand(
      {
        json: flags.json,
        includeSource: opts.includeSource,
        ansi,
        after: flags.after,
        initialLines:
          flags.after === null ? (flags.lines ?? LOG_LINES) : undefined,
      },
      target,
    );
  }

  const chunk = await target.read({
    lines: flags.lines ?? (flags.json ? DEFAULT_LOG_LINES : LOG_LINES),
    before: flags.before,
    ansi,
  });
  if (flags.json) {
    if (opts.unitErrors) {
      chunk.unitErrors = await opts.unitErrors();
    }
    await Bun.write(Bun.stdout, `${JSON.stringify(chunk)}\n`);
    return 0;
  }
  const output = chunk.entries
    .map((entry) =>
      formatLogEntry(entry, { includeSource: opts.includeSource }),
    )
    .join("\n");
  if (output) await Bun.write(Bun.stdout, `${output}\n`);
  if (chunk.note) console.error(chunk.note);
  return 0;
}

/** Streams log entries until stdin closes or a termination signal arrives. */
async function streamLogCommand(
  opts: {
    json: boolean;
    includeSource: boolean;
    ansi: boolean;
    after: string | null;
    initialLines: number | undefined;
  },
  target: LogTarget,
): Promise<number> {
  const stop = new AbortController();
  const abort = () => stop.abort();
  process.on("SIGINT", abort);
  process.on("SIGTERM", abort);

  // One write at a time, so the lines keep their order, and the stream stops
  // at the first failed write.
  let writeQueue = Promise.resolve();
  let writeErr: unknown = null;
  const writeEntry = (entry: LogEntry) => {
    if (writeErr) return;
    const line = opts.json
      ? JSON.stringify(entry)
      : formatLogEntry(entry, { includeSource: opts.includeSource });
    writeQueue = writeQueue
      .then(() =>
        writeErr
          ? undefined
          : Bun.write(Bun.stdout, `${line}\n`).then(() => {}),
      )
      .catch((err) => {
        writeErr = err;
        stop.abort();
      });
  };

  try {
    let after = opts.after;
    // Emit the requested initial tail BEFORE watching stdin EOF so a closed
    // stdin (e.g. `</dev/null`) still outputs the tail before exiting.
    if (after === null && opts.initialLines !== undefined) {
      const initial = await target.read({
        lines: opts.initialLines,
        before: null,
        ansi: opts.ansi,
      });
      if (initial.entries.length > 0 && !stop.signal.aborted) {
        const payload = `${initial.entries
          .map((entry) =>
            opts.json
              ? JSON.stringify(entry)
              : formatLogEntry(entry, { includeSource: opts.includeSource }),
          )
          .join("\n")}\n`;
        await Bun.write(Bun.stdout, payload);
      }
      if (!opts.json && initial.note) console.error(initial.note);
      after = initial.tailCursor;
    }
    if (stop.signal.aborted) return 0;

    void (async () => {
      try {
        for await (const _ of Bun.stdin.stream());
      } catch {
        // A broken stdin ends the follow as EOF does.
      }
      stop.abort();
    })();

    await target.follow({ after, ansi: opts.ansi }, writeEntry, stop.signal);
    await writeQueue;
    if (writeErr) throw writeErr;
    return 0;
  } finally {
    await writeQueue.catch(() => {});
    process.off("SIGINT", abort);
    process.off("SIGTERM", abort);
  }
}

/** "2" or "1,3" picks options, counted from 1. Anything else is a text. */
function answerOf(word: string): Answer {
  return /^[1-9]\d*(,[1-9]\d*)*$/.test(word)
    ? { picks: word.split(",").map((n) => Number(n) - 1), text: "" }
    : { picks: [], text: word };
}

/**
 * The place in the order right after the workspace `after`, or before all
 * for null: halfway to the next one, so that a move writes one file.
 */
function orderAfter(workspaces: Workspace[], after: Workspace | null): number {
  const orders = workspaces.map((w) => w.order);
  if (!after) return orders.length > 0 ? Math.min(...orders) - 1 : 0;
  const later = orders.filter((order) => order > after.order);
  return later.length > 0
    ? (after.order + Math.min(...later)) / 2
    : after.order + 1;
}

function findWorkspace(workspaces: Workspace[], id: string): Workspace {
  const workspace = workspaces.find((w) => w.id === id);
  if (!workspace) throw new Error(`no workspace ${id}`);
  return workspace;
}

function parse<T extends NonNullable<ParseArgsConfig["options"]>>(
  args: string[],
  options: T,
) {
  try {
    return parseArgs({
      args,
      options: { session: { type: "string" }, ...options },
      allowPositionals: true,
    });
  } catch (err) {
    throw new UsageError(errorMessage(err));
  }
}

function sessionOf(
  values: { session?: string | boolean | (string | boolean)[] },
  env: Env,
): { session: string; paths: SessionPaths } {
  const given = typeof values.session === "string" ? values.session : "";
  const session = sessionName(given, env);
  return { session, paths: sessionPaths(session, env) };
}

function oneId(positionals: string[]): string {
  const [id, ...extra] = positionals;
  if (id === undefined) throw new UsageError("give the ID");
  noPositionals(extra);
  return id;
}

function noPositionals(positionals: string[]): void {
  if (positionals.length > 0) {
    throw new UsageError(`unexpected "${positionals[0]}"`);
  }
}

const exists = (path: string) =>
  stat(path).then(
    () => true,
    () => false,
  );

async function checkFolder(folder: string): Promise<void> {
  const found = await stat(folder).catch(() => null);
  if (!found?.isDirectory()) throw new Error(`no folder ${folder}`);
}

// ---------------------------------------------------------------------------
// Communication policy CLI helpers

interface OutboundReservation {
  paths: SessionPaths;
  senderId: string;
  token: string | null;
}

/** Extracts target agent ID and --steer from raw `ama agent prompt` args for remote pre-check. */
export function parsePromptTargetForPolicy(given: readonly string[]): {
  targetId: string | null;
  steer: boolean;
} {
  let steer = false;
  let targetId: string | null = null;
  for (let i = 0; i < given.length; i++) {
    const arg = given[i];
    if (arg === "--") {
      if (targetId === null) targetId = given[i + 1] ?? null;
      break;
    }
    if (arg === "--steer") {
      steer = true;
      continue;
    }
    if (
      arg === "--image" ||
      arg === "--from" ||
      arg === "--session" ||
      arg === "--machine"
    ) {
      i++;
      continue;
    }
    if (arg?.startsWith("-")) continue;
    if (targetId === null) targetId = arg ?? null;
  }
  return { targetId, steer };
}

/**
 * Checks and atomically reserves an outbound prompt slot on the local sender's
 * runner before sending `ama agent prompt` (locally or over SSH).
 */
async function reserveOutbound(
  env: Env,
  targetId: string,
  machine: string | undefined,
  steer: boolean,
): Promise<OutboundReservation | null> {
  const senderId = env.AMA_AGENT;
  if (!senderId || !isName(senderId)) return null;
  const { paths } = sessionOf({}, env);
  try {
    const answer = await send(paths, senderId, {
      type: "policy-reserve",
      target: targetId,
      ...(machine && { machine }),
      steer,
    });
    if (answer.ok) {
      return {
        paths,
        senderId,
        token: typeof answer.token === "string" ? answer.token : null,
      };
    }
    if (answer.error === "policy_denied") {
      throw new Error(String(answer.message));
    }
    // Older runner logic without policy-reserve: fall through to disk check.
    if (answer.error !== "unknown_request") {
      return null;
    }
  } catch (err) {
    if (err instanceof Error && err.message.startsWith("refused by policy:")) {
      throw err;
    }
    // Runner socket unreachable (e.g. closed sender in tests): check disk record.
  }
  const record = await readRecord(agentDir(paths, senderId)).catch(() => null);
  if (!record?.policy) return null;
  const needChildren = record.policy.allowPrompt?.includes("children") ?? false;
  const children = needChildren
    ? await scanChildren(paths, senderId)
    : undefined;
  const decision = checkOutboundPrompt({
    senderId,
    policy: record.policy,
    state: record.policyState,
    target: machine ? { agent: targetId, machine } : { agent: targetId },
    steer,
    now: Date.now(),
    ctx: {
      localMachine: hostname(),
      parent: record.parent,
      children,
    },
  });
  if (!decision.allowed) throw new Error(decision.reason);
  return null;
}

async function commitOutbound(
  reservation: OutboundReservation | null,
  steer: boolean,
  ok: boolean,
): Promise<void> {
  if (!reservation?.token) return;
  await send(reservation.paths, reservation.senderId, {
    type: "policy-commit",
    token: reservation.token,
    steer,
    ok,
  }).catch(() => {});
}

async function scanChildren(
  paths: SessionPaths,
  ownerId: string,
): Promise<Set<string>> {
  const children = new Set<string>();
  const names = await readdir(paths.agents).catch(() => []);
  for (const name of names) {
    if (name === ownerId) continue;
    const other = await readRecord(join(paths.agents, name)).catch(() => null);
    if (other?.parent === ownerId) children.add(other.id);
  }
  return children;
}

/**
 * Extends `remoteCallerFlags` with caller policy forwarding when an agent runs
 * `ama agent start --machine …` or `ama agent policy --machine …`.
 */
async function remoteCallerFlagsWithPolicy(
  group: string | undefined,
  name: string | undefined,
  given: readonly string[],
  env: Env,
): Promise<string[]> {
  const base = remoteCallerFlags(group, name, given, env);
  if (group !== "agent" || !env.AMA_AGENT || !isName(env.AMA_AGENT)) {
    return base;
  }
  const { paths } = sessionOf({}, env);
  const caller = await readRecord(agentDir(paths, env.AMA_AGENT)).catch(
    () => null,
  );
  const callerPolicy = normalizePolicy(caller?.policy);
  if (name === "start") {
    if (callerPolicy && !hasFlag(given, "--caller-policy")) {
      return [...base, "--caller-policy", JSON.stringify(callerPolicy)];
    }
    return base;
  }
  if (name === "policy") {
    const out = [...base];
    if (!hasFlag(given, "--caller")) {
      out.push("--caller", `${hostname()}:${env.AMA_AGENT}`);
    }
    if (callerPolicy && !hasFlag(given, "--caller-policy")) {
      out.push("--caller-policy", JSON.stringify(callerPolicy));
    }
    return out;
  }
  return base;
}

async function readCurrentRecord(
  paths: SessionPaths,
  id: string,
): Promise<AgentRecord | null> {
  const live = await send(paths, id, { type: "get" }).catch(() => null);
  if (live?.ok && isObject(live.record)) {
    return live.record as unknown as AgentRecord;
  }
  return await readRecord(agentDir(paths, id));
}

function parsePolicyValue(given: unknown): AgentPolicy | null {
  if (given === undefined || given === null) return null;
  let raw: unknown = given;
  if (typeof given === "string") {
    try {
      raw = JSON.parse(given);
    } catch {
      throw new UsageError("--policy is no JSON");
    }
  }
  const parsed = parsePolicy(raw);
  if ("error" in parsed) throw new UsageError(parsed.error);
  return parsed.policy;
}

async function resolveCallerPolicy(
  flagValue: string | undefined,
  caller: string | undefined,
  paths: SessionPaths,
): Promise<AgentPolicy | null> {
  if (flagValue !== undefined) return parsePolicyValue(flagValue);
  if (!caller) return null;
  const sender = readSender(caller);
  if (!sender || sender.machine) return null;
  const rec = await readRecord(agentDir(paths, sender.agent)).catch(() => null);
  return normalizePolicy(rec?.policy);
}

function buildPolicyPatchFromFlags(
  flags: {
    allowPrompt?: string[];
    addAllowPrompt?: string[];
    removeAllowPrompt?: string[];
    allowFrom?: string[];
    addAllowFrom?: string[];
    removeAllowFrom?: string[];
    promptCooldown?: string;
    allowSteer?: string;
    noSteer?: boolean;
    maxWaits?: string;
    minWaitInterval?: string;
  },
  current: AgentPolicy | null | undefined,
): AgentPolicy {
  const patch: AgentPolicy = {};

  if (flags.allowPrompt && flags.allowPrompt.length > 0) {
    if (
      (flags.addAllowPrompt?.length ?? 0) > 0 ||
      (flags.removeAllowPrompt?.length ?? 0) > 0
    ) {
      throw new UsageError(
        "do not mix --allow-prompt with --add-allow-prompt / --remove-allow-prompt",
      );
    }
    const r = parsePolicyList(flags.allowPrompt.join(","), "allowPrompt");
    if ("error" in r) throw new UsageError(r.error);
    patch.allowPrompt = r.list;
  } else if (
    (flags.addAllowPrompt?.length ?? 0) > 0 ||
    (flags.removeAllowPrompt?.length ?? 0) > 0
  ) {
    if (
      (flags.removeAllowPrompt?.length ?? 0) > 0 &&
      current?.allowPrompt == null
    ) {
      throw new UsageError(
        "cannot use --remove-allow-prompt when allowPrompt is unrestricted (set --allow-prompt first)",
      );
    }
    const add = parsePolicyList(
      (flags.addAllowPrompt ?? []).join(","),
      "allowPrompt",
    );
    if ("error" in add) throw new UsageError(add.error);
    const rem = parsePolicyList(
      (flags.removeAllowPrompt ?? []).join(","),
      "allowPrompt",
    );
    if ("error" in rem) throw new UsageError(rem.error);
    if (
      (flags.addAllowPrompt?.length ?? 0) > 0 &&
      (!add.list || add.list.length === 0)
    ) {
      throw new UsageError("--add-allow-prompt needs an agent ID");
    }
    if (
      (flags.removeAllowPrompt?.length ?? 0) > 0 &&
      (!rem.list || rem.list.length === 0)
    ) {
      throw new UsageError("--remove-allow-prompt needs an agent ID");
    }
    const base = new Set(current?.allowPrompt ?? []);
    for (const id of add.list ?? []) base.add(id);
    for (const id of rem.list ?? []) base.delete(id);
    patch.allowPrompt = [...base];
  }

  if (flags.allowFrom && flags.allowFrom.length > 0) {
    if (
      (flags.addAllowFrom?.length ?? 0) > 0 ||
      (flags.removeAllowFrom?.length ?? 0) > 0
    ) {
      throw new UsageError(
        "do not mix --allow-from with --add-allow-from / --remove-allow-from",
      );
    }
    const r = parsePolicyList(flags.allowFrom.join(","), "allowFrom");
    if ("error" in r) throw new UsageError(r.error);
    patch.allowFrom = r.list;
  } else if (
    (flags.addAllowFrom?.length ?? 0) > 0 ||
    (flags.removeAllowFrom?.length ?? 0) > 0
  ) {
    if (
      (flags.removeAllowFrom?.length ?? 0) > 0 &&
      current?.allowFrom == null
    ) {
      throw new UsageError(
        "cannot use --remove-allow-from when allowFrom is unrestricted (set --allow-from first)",
      );
    }
    const add = parsePolicyList(
      (flags.addAllowFrom ?? []).join(","),
      "allowFrom",
    );
    if ("error" in add) throw new UsageError(add.error);
    const rem = parsePolicyList(
      (flags.removeAllowFrom ?? []).join(","),
      "allowFrom",
    );
    if ("error" in rem) throw new UsageError(rem.error);
    if (
      (flags.addAllowFrom?.length ?? 0) > 0 &&
      (!add.list || add.list.length === 0)
    ) {
      throw new UsageError("--add-allow-from needs an agent ID");
    }
    if (
      (flags.removeAllowFrom?.length ?? 0) > 0 &&
      (!rem.list || rem.list.length === 0)
    ) {
      throw new UsageError("--remove-allow-from needs an agent ID");
    }
    const base = new Set(current?.allowFrom ?? []);
    for (const id of add.list ?? []) base.add(id);
    for (const id of rem.list ?? []) base.delete(id);
    patch.allowFrom = [...base];
  }

  if (flags.promptCooldown !== undefined) {
    const r = parsePolicyDuration(flags.promptCooldown, "promptCooldown");
    if ("error" in r) throw new UsageError(r.error);
    patch.promptCooldown = r.ms;
  }

  if (flags.noSteer && flags.allowSteer !== undefined) {
    throw new UsageError("give either --no-steer or --allow-steer, not both");
  }
  if (flags.noSteer) {
    patch.allowSteer = false;
  } else if (flags.allowSteer !== undefined) {
    const r = parseAllowSteer(flags.allowSteer);
    if ("error" in r) throw new UsageError(r.error);
    patch.allowSteer = r.value;
  }

  if (flags.maxWaits !== undefined) {
    const r = parseMaxWaits(flags.maxWaits);
    if ("error" in r) throw new UsageError(r.error);
    patch.maxWaits = r.max;
  }

  if (flags.minWaitInterval !== undefined) {
    const r = parsePolicyDuration(flags.minWaitInterval, "minWaitInterval");
    if ("error" in r) throw new UsageError(r.error);
    patch.minWaitInterval = r.ms;
  }

  return patch;
}

function printPolicySummary(
  id: string,
  policy: AgentPolicy | null,
  cooldown: { promptMs: number; steerMs: number },
): void {
  const lines = policySummaryLines(policy);
  if (lines.length === 0) {
    console.log(`${id}: unrestricted (no policy set).`);
    return;
  }
  console.log(`${id} policy:`);
  for (const line of lines) console.log(`  - ${line}`);
  if (cooldown.promptMs > 0) {
    console.log(
      `  - Prompt cooldown remaining: ${formatCooldownLeft(cooldown.promptMs)}`,
    );
  }
  if (cooldown.steerMs > 0) {
    console.log(
      `  - Steer cooldown remaining: ${formatCooldownLeft(cooldown.steerMs)}`,
    );
  }
}
