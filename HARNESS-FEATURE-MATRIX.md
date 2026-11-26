# Harness feature matrix

The dashboard runs coding agents itself: one runner per agent, `ama run`, which drives the agent's harness through its programmatic interface. This file lists what the dashboard supports for each harness, and where the harness-specific code lives. `AGENTS.md`, "Harness support", says when to update it.

An agent's record names its harness in `harness`, and the code branches on it in two places:

- The runner picks the harness's adapter: `startClaude` in `src/runner/claude.ts`, `startCodex` in `src/runner/codex.ts`, and `src/runner/pi.ts`. `src/runner/adapter.ts` is their interface, and `src/runner/fake.ts` the fake harness of the tests.
- The record's `conversation.agent` picks the transcript readers: `PARSERS` in `src/conversation/read.ts`.

## Versions last checked

The harnesses that run are those that `flake.lock` pins, through the input `llm-agents` (AGENTS.md, "Updating the harnesses"). An update moves the pin only after `just live-harnesses` passed with the new versions: a reply and its transcript, a side question, a permission request (Claude Code and Codex), a stop, a resume, and a harness switch onto the next harness and back. The adapters, their protocol fixtures, and the transcript parsers match these versions. A newer version can change a protocol or a format without notice. The fixtures hold the protocol lines of these versions, `src/runner/fixtures/<harness>/`, and the transcript lines, `src/conversation/fixtures/<harness>/`.

| Harness     | Kind     | Checked against                                       | Date       |
|-------------|----------|-------------------------------------------------------|------------|
| Claude Code | `claude` | 2.1.327, through the Agent SDK 0.3.327, 2.1.329 for the streamed reply, and 2.1.331, through the SDK 0.3.331, for the harness switch | 2026-11-25 |
| Codex       | `codex`  | 0.169.1, `codex app-server`, 0.170.0 for the streamed reply, and 0.171.0 for the harness switch | 2026-11-25 |
| Pi          | `pi`     | 1.5.2, `pi --mode rpc`, also for the streamed reply, and 1.6.0 for choice questions and the harness switch | 2026-11-25 |
| Grok        | `grok`   | 1.0, transcripts of closed agents from before the move from Herdr only | 2026-11-03 |

Each adapter ran each of its rows once with a real harness, as a systemd user unit, through `ama agent` (S2.6, S4.5, S5.4). The live pass of S7.4 then ran the features through the dashboard's pages, the HTTP API, and the CLI. `docs/runtime/live-pass.org` holds its results.

## Legend

- **yes**: the dashboard supports it. Where the row names code, that code holds a part for this harness.
- **partial**: supported with a limit that the notes under the table name.
- **no**: not supported.
- **n/a**: the harness has no such feature.
- **not checked**: the code is there, but no live run showed what the harness does with it.

## The runner and its adapters

| Feature                                    | Claude  | Codex       | Pi      | Where                                                                    |
|--------------------------------------------|---------|-------------|---------|--------------------------------------------------------------------------|
| Start an agent on a new conversation       | yes     | yes         | yes     | `startClaude`: `sessionId`; `startCodex`: `thread/start`; `piArgs`: `--session-id` |
| The conversation in the record             | yes     | yes         | yes     | the adapter's `conversation` event, with the profile's config folder     |
| Activity: working and idle                 | yes     | yes         | yes     | Claude's `init` and `result`, Codex's `turn/started` and `turn/completed`, Pi's `agent_start` and `agent_settled` |
| A turn that a task notification starts     | yes     | n/a         | n/a     | `onMessage` in `claude.ts`                                               |
| Resume a closed agent                      | yes     | yes         | yes     | Claude's `resume`, Codex's `thread/resume`, Pi's `--session`             |
| Resume an agent that never got a prompt    | not checked | not checked | yes | Pi: `piArgs` with `--session-id`                                         |
| Start on an existing conversation          | yes     | yes         | not checked | `ama agent start --continue`                                             |
| The folder's direnv environment            | yes     | not checked | not checked | `harnessSetup` in `src/runner/environment.ts`                            |
| A sub-agent names its parent               | yes     | not checked | not checked | `AMA_AGENT` in the harness's environment, `--parent` of `ama agent start` |
| The app's skill `spawn`                    | yes     | yes         | yes     | `src/runner/skills.ts`; Claude: a plugin, `ama:spawn`; Codex: `skills/extraRoots/set`, `ama:spawn`; Pi: `--skill`, `skill:spawn` |
| The app's skill `show`                     | yes     | yes         | yes     | as `spawn`: `ama:show`, `ama:show`, `skill:show`                         |
| The app's instructions on top of the system prompt | yes | yes     | yes     | `INSTRUCTIONS` in `src/runner/skills.ts`; Claude: the preset's `append`; Codex: `developerInstructions` of `thread/start`, `thread/resume`, and `thread/fork`; Pi: `--append-system-prompt` |
| Fork into a new agent                      | yes     | yes         | yes     | Claude's `forkSession`, Codex's `thread/fork`, Pi's `--fork`             |
| Prompt with text                           | yes     | yes         | yes     | Claude's `send`, Codex's `turn/start`, `sendPrompt` in `pi.ts`           |
| Images in a prompt                         | yes     | yes         | yes     | image blocks; a `localImage` item per image; `readImage` in `pi.ts`      |
| Other files in a prompt                    | yes     | yes         | yes     | `ama agent save`; the file's path in the text                            |
| Queue a prompt during a turn               | yes     | yes         | yes     | the runner's queue (`src/runner/runner.ts`)                              |
| Steer the running turn                     | yes     | yes         | yes     | Claude's priority `next`, `steerOrStart` in `codex.ts`, Pi's `streamingBehavior: "steer"` |
| Stop a turn                                | yes     | yes         | yes     | Claude's `interrupt()`, Codex's `turn/interrupt`, Pi's `clear_queue` and `abort` |
| Close during a turn                        | yes     | yes         | yes     | each adapter's `stop`                                                    |
| A harness that dies in a turn              | yes     | yes         | yes     | the record's `closed.turn` and `closed.call`, the divider of S6.7        |
| A command or a skill in a prompt           | yes     | partial     | yes     | the prompt's text; Codex: `$name` and `CODEX_COMMANDS`                   |
| Switch the model                           | yes     | yes         | yes     | `set`: `setModel()`; the next `turn/start`; `set_model`                  |
| Switch the effort                          | yes     | yes         | yes     | `set`: `applyFlagSettings`; the next `turn/start`; `set_thinking_level`  |
| Permission modes                           | yes     | yes         | n/a     | `setPermissionMode()`; `CODEX_MODES`; Pi refuses one                     |
| How full the context is                    | yes     | partial     | yes     | `getContextUsage()`; `thread/tokenUsage/updated`; `readContext` in `pi.ts` |
| Rewind to a prompt                         | yes     | yes         | yes     | `resumeSessionAt`; `thread/revert`; the extension `EXTENSION` in `pi.ts` |
| Restore files on a rewind                  | yes     | n/a         | n/a     | `rewindFiles()` in `claude.ts`; the others refuse it                     |
| Side question                              | yes     | yes         | yes     | `side` of each adapter: Claude's `askSideQuestion` (`/btw`); an ephemeral, read-only `thread/fork`; the extension's `/ama-side` in `pi.ts`, which a Pi from before it lacks (docs/side-questions) |
| Resume another conversation (switch)       | yes     | yes         | yes     | the runner's `switch`, which starts the harness again on it              |
| Harness switch (the runner's `harness`)    | yes     | yes         | yes     | `harness` in `runner.ts`: the old harness stops, and the next adapter starts from a history, or new for an agent that holds nothing yet (D21); a failed start goes back to the old harness, which starts new as well for such an agent, since Codex cannot resume a thread without a rollout. `just live-harnesses` switches each harness onto each other once |
| Switch away from it: the source of a harness switch | yes | partial | yes | `activeEntries` in `src/conversation/chain.ts` with the parsers, then `receivedConversation` in `src/conversation/received.ts` |
| Switch onto it: the adapter's start from a history | yes | yes | yes | `writeHistory` in `claude.ts`, then `resumeSessionAt` at the marker; `thread/start`, `thread/inject_items`, and `rolloutHolds` in `codex.ts`; `writeHistory` in `pi.ts` with `piSessionLines`, with a `model_change` of the target before the marker when the switch names a model, then `--session` |
| Hand-off to a terminal and back            | yes     | not checked | not checked | the resume command of the closed agent, then `ama agent resume`          |

- Activity: a Claude agent that waits on a request stays `working` in the record, and the view shows it as blocked.
- Other files: the dashboard saves the file on the agent's machine with `ama agent save`, in the agent's folder under `files/<UUID>/`, and names its path in the text. Each model read the file with its tools.
- A command or a skill: Codex's protocol has no slash commands. `/compact` runs as `thread/compact/start`, and a skill after `$` as a `skill` item from `skills/list`. Pi sends an unknown command to the model as text. Claude writes a `/model` switch as the terminal's three command lines into the transcript.
- Steer: Claude takes the message in the running turn after its tool calls, as an absorbed prompt. Codex's `turn/steer` and Pi's steer show as a prompt of their own.
- Stop: the runner empties the queue first and answers with the prompts that it held, which the page puts back into the prompt box. A Claude request that waits goes away, since Claude takes it back.
- A harness that dies in a turn: the agent closes with the reason, such as "the harness ended by the signal SIGKILL", and the tool call that ran then. The closed agent's conversation page ends with a divider that names the call. At a resume, Claude tells its model that the outcome is unknown, and Codex and Pi only that the call had no result.
- Model: Pi takes `provider/ID`, as `openrouter/qwen/qwen3.8-flash`, and only the models of `enabledModels`. A new Pi model resets the thinking level, so the adapter sets it again. Codex takes an unknown model, and the next turn fails with a note.
- Permission modes: Claude's `default`, `acceptEdits`, `plan`, `auto`, `dontAsk`, and `bypassPermissions`. Codex's `full-access`, `auto`, `read-only`, and `plan`, each as the turn's `approvalPolicy` and `sandboxPolicy`. A new agent takes its profile's mode, which asks nothing by default.
- Context: Codex's count comes from each turn's last token count. After `/compact`, the record shows the count of the compaction's own request until the next turn.
- Rewind: Claude resumes at the prompt's parent in a new query, with `resumeDropsTurn` when no prompt of Robert's follows it. A close or a restart before the next prompt loses the rewind. Claude resumes only after the last compaction, so a rewind to a prompt before one goes on in a copy of the transcript that ends at the prompt's parent (`writeCut` in `claude.ts`). Codex writes a new rollout `<thread>_<suffix>.jsonl`, and rewinds only threads that Codex 0.147 or later wrote. Pi's rewind moves the session's leaf with a label line, through a small extension that the runner writes into the agent's folder and loads with `-e`.
- Switch: a conversation that another open agent holds is refused with that agent's name (F27). Codex refuses a thread that another app-server holds by itself too. A start with `--continue` and a resume of a closed agent are refused the same way: through `ama agent start`, `ama agent resume`, and the Recently closed page's Resume, which ran live for Claude in the second pass (`docs/runtime/live-pass.org`).
- Switch away from it: the runner reads the active entries of the conversation's chain with the parsers of its stints, from the newest compaction on, and turns them into the received conversation (D19). In the chains of H2.3, Claude Code, Codex, and Pi each were the source of two switches, and the next model knew the prompts, the replies, and the tool results. Codex hands on less: its `sleep`, `view_image`, and `spawn_agent` calls have no result entry, so the next model reads them as calls without a result, and a script whose command made no item, such as one that the read-only sandbox stopped, does not cross, since the page hides it too. A Grok conversation's parser reads it, but no runner runs Grok, so no open agent switches away from it.
- Switch onto it, the adapter's start from a history: Claude's adapter writes the history with `claudeLines` into the project folder of the agent's folder, under a new session ID, and resumes it at the marker's line, so that Claude adds no `<synthetic>` line after the marker. A plain resume before the first prompt, as at a Restart, adds one, and Claude refuses to resume at that line (`docs/harness-switch/E-claude.org`, finding 3). So a rewind to that prompt resumes at the marker (`rewindPoint`), without `resumeDropsTurn`, since no run showed whether its guard takes the `<synthetic>` line. In H2.3, such a rewind after a Restart resumed at the marker, kept the imported part, and dropped the turn. Pi's adapter writes the session file with `piSessionLines` into Pi's sessions folder for the agent's folder, under a new session ID and a name in Pi's own form, with a `model_change` of the target before the marker when the switch names a model, and opens it with `--session`. Without a model, Pi warns that it cannot restore the earlier stint's model, and takes its default (H2.3). It does not follow Pi's settings for another sessions folder. Codex's adapter starts a thread with `thread/start` and sends the items of `codexItems` with `thread/inject_items` before anything else. No answer or notification says when Codex has written the items, so the start waits until the rollout that `thread/start` names holds the marker's ID, for up to 10 s, and then fails with the reason: no rollout, or no marker in it. A refusal of the items fails the start with Codex's reason. A resume, a fork, and a rewind to the first own prompt keep the items (`docs/harness-switch/E-codex.org`, points 2 and 4), so their code is as before. Codex 0.171.0 says in its binary that a thread "is not materialized yet" before its first user message, but each switch onto it found the marker in the rollout at once: the seven whose time the runs logged took 0.14 to 0.38 s, the stop of the old harness included.
- Harness switch, live (H2.3, `docs/harness-switch/E-live.org`): Claude Code 2.1.331, Codex 0.171.0, and Pi 1.6.0, with Haiku, `gpt-6-luna`, and Pi's GLM 5.3 Flash or Haiku through OpenRouter, ran each of the six pairs once, in three chains of two switches. After each switch, the next model named a made-up word of each earlier stint, ran a shell command with its own tool, and named the words again after a close and a resume, but after the last switch of one chain, which ran a Restart and a rewind instead. After that rewind, and after the resume in `just live-harnesses`, the model named what only the imported part held. Each harness took an image in a tool result, onto Codex inside a `function_call_output`, and each next model named a color and a number that only tool results held, if it ran no tool as asked. A Restart before the first prompt after a switch onto Claude Code added the `<synthetic>` line, and the rewind to the next prompt resumed at the marker, with the imported part kept and the turn dropped. A switch onto a command that is not there, or that exits at once, answered `failed`, and the old harness answered after it. A switch adds about the received conversation to the next harness's first request, which still reads a cached part, 12,907 tokens for Claude Code and 8,448 for Codex: 20,113 to 20,863 input tokens for Claude Code against 19,600 for a first prompt of a new agent, 14,937 to 16,537 for Codex against 14,723, and 6,294 to 6,826 for Pi with GLM against 5,965, for histories of 350 to 2,849 characters.
- direnv: an allowed `.envrc` gives the harness its dev shell's variables and `PATH`, one that is not allowed fails the start with the reason, and a denied one starts without it (E10). A Claude agent ran a tool of the dev shell live.
- Sub-agent: an `ama agent start` in the agent's shell names the agent as its parent without an argument, and the start goes into the agent's workspace. Closing the parent leaves the sub-agent open.
- Hand-off: only Claude's ran in a terminal and back (S2.6). The closed agent's resume command names the profile's config folder through the harness's variable: `CLAUDE_CONFIG_DIR=… claude --resume <id>`, `CODEX_HOME=… codex resume <id>`, and `PI_CODING_AGENT_DIR=… pi --session <path>`. Claude's own `/resume` list does not show a runner's conversation.

## Requests

| Feature                                    | Claude  | Codex       | Pi      | Where                                                                    |
|--------------------------------------------|---------|-------------|---------|--------------------------------------------------------------------------|
| Choice questions                           | yes     | yes         | partial | `askOf` in `claude.ts`; `serverRequest` in `codex.ts`; `onDialog` in `pi.ts` |
| Choice questions with several picks        | yes     | n/a         | n/a     | `askOf`: `multiSelect`                                                   |
| "Chat about this"                          | yes     | n/a         | n/a     | `askOf`: `replied_in_chat`                                               |
| Async questions                            | n/a     | yes         | n/a     | `askAsync` in `codex.ts`                                                 |
| Secret questions                           | n/a     | partial     | n/a     | `serverRequest`: `isSecret`                                              |
| Permission prompts: allow                  | yes     | yes         | n/a     | `askOf` and `canUseTool`; `serverRequest`                                |
| Permission prompts: allow and remember     | yes     | yes         | n/a     | Claude's suggestions, for the session only; Codex's decisions            |
| Permission prompts: deny                   | yes     | yes         | n/a     | a deny with `interrupt`; `decline` or `cancel`                           |
| Permission prompts: deny with a reason     | yes     | yes         | n/a     | the reason as the next prompt; a steer or a new turn                     |
| Permissions requests                       | n/a     | yes         | n/a     | `serverRequest`: the permissions for the turn or the session             |
| Network approvals                          | n/a     | not checked | n/a     | `serverRequest`: `networkApprovalContext`                                |
| Plan approvals                             | yes     | yes         | n/a     | `askOf`: `ExitPlanMode`; `askPlan` in `codex.ts`                         |
| MCP forms                                  | yes     | yes         | n/a     | `onElicitation`; the elicitation request; `src/runner/mcp-form.ts`       |
| Extension dialogs                          | n/a     | n/a         | yes     | `onDialog`: `select`, `confirm`, `input`, `editor`                       |
| A dialog with a timeout                    | n/a     | n/a         | yes     | `onDialog`: the request's `endsAt`                                       |
| Requests of a sub-agent's thread           | n/a     | no          | n/a     | `onMessage` in `codex.ts` declines them with a note                      |
| A request of an unknown kind               | n/a     | yes         | n/a     | `decline` in `codex.ts`: an error to Codex and a note                    |
| A request survives a dashboard restart     | yes     | yes         | yes     | the record's `requests`                                                  |

- Every request shows in the agent panel's question form (`src/page/question-form.ts`), on the overview and on the conversation page. A request that comes while Robert types in the prompt box takes the focus, so the form's keys apply at once. Elsewhere the focus stays where it is.
- Choice questions: Claude's `AskUserQuestion`, with several picks and previews. Codex's `request_user_input`, with options, "Other", and a text. Pi's questionnaire extension asks one `select` per question, and its "Type something." row with an `input`, only with the change in `docs/runtime/S5.3/`. Until Robert deploys that change, the tool answers "UI not available" in a runner's agent.
- "Chat about this": Claude ends the turn without an answer. Its reply says that the question went unanswered.
- Allow and remember: Claude's suggestions, with the destination `session`, since the others write into Robert's settings. For a command that makes a file, such as `touch`, Claude suggests the mode `acceptEdits`, and the option then names that mode. Codex names its decisions, such as `acceptWithExecpolicyAmendment`, which writes a `prefix_rule` into `$CODEX_HOME/rules/default.rules`. A file approval of Codex covers only the files of that change.
- Deny with a reason: Claude ignores an instruction in a deny's message, so the reason goes in as the next prompt in the same turn. Codex takes no reason: after a `decline` the text steers the turn, and after a `cancel`, which ends the turn, the text starts a new one.
- Codex asks for approvals only in a mode that asks, such as `auto`, and `gpt-6-luna` asks only when the prompt tells it to ask for `require_escalated`.
- Plan approvals: Claude's plan comes with "Yes" and the modes to go on in. Codex has no request for it: the adapter asks at the end of a turn in plan mode with a `plan` item. "Yes" goes back to the mode from before and sends "Implement the plan."
- MCP forms: one question per field, text, number, yes or no, or choice, each required or not. A field starts without a pick, so an optional one can stay empty. A form that only names a link becomes Accept or Decline. Claude passes the fields in the server's order, and Codex sorts them by name. In `auto`, Codex first asks whether the MCP tool may run. In `full-access`, Codex declines a form itself.
- Dialogs of Pi's extensions: Pi does not say when a dialog goes away, so the adapter drops it when its timeout passes, when the run settles, and when the command that asked ends.

## Transcripts and live state

| Feature                                     | Claude | Codex | Pi      | Where                                                                 |
|---------------------------------------------|--------|-------|---------|-----------------------------------------------------------------------|
| Status from the record                      | yes    | yes   | yes     | `src/server/records.ts`                                               |
| Transcript lookup from the conversation     | yes    | yes   | yes     | `configFolder`, `findTranscript` in `src/conversation/read.ts`        |
| Last activity                               | yes    | yes   | yes     | `readTranscript` in `src/ai/transcript.ts`, `src/server/activity.ts`  |
| How full the context is                     | yes    | yes   | yes     | the record's `context`                                                |
| AI summary of the agent                     | yes    | yes   | yes     | `summaryItems` in `read.ts`                                           |
| Clippy's group watch: `ama watch` in a background monitor, whose lines wake the idle agent | yes | not checked | not checked | `src/group-watch.ts`, the skill `clippy`, `docs/clippy/monitor-check.org` |
| Task list and its progress                  | partial | no   | no      | `src/conversation/tasks.ts`, `readTasks` in `read.ts`                 |
| Background tasks and their output           | yes    | no    | no      | `tasks.ts`, `readTaskOutput` in `read.ts`, `src/server/conversation.ts` |
| Background tasks in the record, which `ama agent wait` waits for and the summary hears of | yes | not checked | n/a | `background_tasks_changed` in `src/runner/claude.ts`, `wait` in `src/runner/commands.ts`, `runAgent` in `src/server/refresh.ts` |

- Transcript lookup: the record's conversation names the profile's config folder, and every reader of the harness's files takes it from there: the lookup, the closed list's check, the edit's copy, the resume list, the prompt search, and `ama agent read`. Claude names a session UUID, Codex a thread ID, and Pi the file's path. The palette's "Resume a session by its ID" also finds a Pi file by the ID at the end of its name.
- Task list: Claude 2.1.327 offers its task tools to a Claude 5 model only with `CLAUDE_CODE_ENABLE_TODO_TOOLS=1` in the profile's environment, in the SDK as in the terminal. Without it, no task list comes up (E3, S7.4).
- Background tasks: Claude's `Bash` with `run_in_background` and its `Monitor` watches, until a `<task-notification>` or `TaskStop` ends them, or a monitor's timeout passes. The page shows each one's output from the file that Claude keeps under its temp folder, `/tmp/claude-<uid>`. Claude also names its live background tasks to the runner after each change, and the record lists them under `background`, so an idle agent with tasks there is not done. Codex may run background terminals, but nobody checked whether their end starts a turn.
- Group watch: in Claude Code 2.1.331, each line of a `Monitor` command starts a turn of the idle agent, and a monitor runs 30 minutes at most, so Clippy starts it again (`docs/clippy/monitor-check.org`). Whether Codex or Pi can watch in the background at all is not checked.
- AI summary: the excerpt reads only the message lines of Codex and Grok (`MESSAGE_LINES` in `codex.ts` and `grok.ts`). An agent without a transcript gets no summary.
- Grok: the readers read a closed Grok agent's `updates.jsonl` in its session folder under `~/.grok/sessions/`, for its conversation page and its summary. No runner runs Grok.

## Conversation page

| Feature                                        | Claude | Codex | Pi  | Where                                                            |
|------------------------------------------------|--------|-------|-----|------------------------------------------------------------------|
| Conversation from the transcript, live         | yes    | yes   | yes | `PARSERS` in `read.ts`, `src/conversation/<harness>.ts`          |
| The reply while the harness writes it          | partial | partial | yes | the adapters in `src/runner/`, the reply `id` of the parsers, `src/page/streamed.ts` |
| Prompts, replies, thinking, tool calls         | yes    | yes   | yes | parsers                                                          |
| Progress notes (replies that are not final)    | yes    | yes   | no  | parsers                                                          |
| Absorbed prompts                               | yes    | no    | no  | `claude.ts`                                                      |
| File edits as diffs                            | yes    | yes   | yes | parsers                                                          |
| Images in prompts and tool results             | yes    | yes   | yes | parsers; `imageLine` in `entries.ts` for Codex                   |
| Injected context (reminders, hooks, skills)    | yes    | yes   | yes | parsers                                                          |
| Compaction divider                             | yes    | yes   | yes | parsers                                                          |
| Interruption divider                           | yes    | yes   | yes | parsers                                                          |
| Harness switch divider, from the marker line   | yes    | yes   | yes | `markerDivider` in `src/conversation/marker.ts`, parsers         |
| A call's raw arguments, for a harness switch   | yes    | partial | yes | the call item's `arguments`, parsers; `clip` drops them        |
| Switch onto it: the writer                     | yes    | yes   | yes | `claudeLines` in `src/conversation/claude-writer.ts`; `codexItems` in `src/conversation/codex-writer.ts`; `piSessionLines` in `src/conversation/pi-writer.ts` |
| What a compaction kept, for a harness switch   | yes    | not checked | not checked | `keptEntries` in `src/conversation/chain.ts`               |
| "Compact first" before a harness switch        | yes    | not checked | no  | `COMPACTS` in `src/server/harness.ts`                      |
| Divider of a harness that died in a turn       | yes    | yes   | yes | the closed record's `turn` and `call`                            |
| Rewinds as folds                               | yes    | yes   | yes | `branchReader` and the rollout chain in `read.ts`                |
| Subagents: list and read                       | yes    | yes   | yes | `findSubagent`, `subagentBase` in `read.ts`, `subagents.ts`      |
| Model and effort                               | yes    | yes   | yes | `FORMATS` in `src/conversation/model.ts`, the record             |
| A closed agent's conversation, read-only       | yes    | yes   | yes | `/closed/<id>`, `src/server/closed.ts`                           |
| Artifacts: pages and pictures of `ama show`    | yes    | yes   | yes | the marker in a shell result: `artifactsIn` in `src/shared/artifacts.ts`, `blocks.ts` |
| Agent links in replies                         | yes    | yes   | yes | the app's instructions; `src/page/agent-links.ts`, `markdown.ts` |

- The reply while the harness writes it: the runner streams the text of the running message, and the page shows it until a reply entry of the same message arrives (`BRIEF.org`, "The streamed reply"). A Claude agent streams only once it started with `--include-partial-messages`, which a start, a resume, a Restart, a rewind, and a switch with this code give it. A Codex thread from before 0.147 names no item, so it streams nothing, and neither does an async question.
- Artifacts: each harness found the skill `show` and ran `ama show` in a live run on 2026-11-25, with Claude Code 2.1.331, Codex 0.171.0, and Pi 1.6.0. Claude Code ran the skill through its Skill tool, and Codex and Pi read its file. The marker comes back in Claude's Bash result, Codex's `CommandExecution`, and Pi's bash result, which the parsers already read, so no parser changed (`BRIEF.org`, "Artifacts").
- Agent links: with the app's instructions, Claude Code 2.1.331, Codex 0.171.0, and Pi 1.6.0 each linked an agent that their prompt named as `[name](ama:ID)`, unasked, in a live run on 2026-11-25, and `just live-harnesses` passed with the instructions in place (`BRIEF.org`, "Agent links").
- Harness switch divider: the marker that ends a transcript's imported part (HARNESS-SWITCH.org) shows as a divider such as "Switched from Claude Code · claude-opus-5-5 to Codex · gpt-6.2-sol", with the note for the model as its text. Claude Code's marker is a `user` line with `isMeta`, Codex's a `response_item` message of the role `developer`, and Pi's a `custom_message` of the type `harness-switch` with `display: false`, which the Pi experiment (H0.4, `docs/harness-switch/E-pi.org`) found to reach the model. No parser makes a prompt or a reply of it.
- A call's raw arguments: the tool's input as the transcript holds it, which a harness switch hands to the next model (`src/conversation/received.ts`). A paginated Codex rollout's call items name no arguments, so the parser builds them from the item, such as `{command, cwd}`, and `sleep` and `spawn_agent` lose those of their `function_call` line. Grok's calls keep their `rawInput`. A command that Robert ran with `!`, Claude Code's `!` and Pi's `bashExecution`, is marked `byUser`, and a switch hands it on as a note, not as a call. Pi's `!!`, which Pi keeps from its model, stays out.
- "Compact first" before a harness switch: the server sends the prompt `/compact` and switches once the agent is idle again (D4). Claude Code and Codex compact on it through the runner. Pi's RPC mode sends a built-in command such as `/compact` to the model as text (its `docs/rpc-commands.md` of 1.6.0), and only its RPC command `compact` compacts, which the runner's Pi adapter does not send. So a Pi agent switches without the choice. The route itself ran live for no harness. In H2.3, a Claude Code agent got `/compact` as a prompt and then switched onto Pi, by hand, and the next model knew the conversation. E6 showed Codex compact on `/compact` through the runner (`docs/runtime/E6.org`), but Codex ends a compaction without the end of a turn, and the route's wait for it through the record's `seq` never ran with a real Codex.
- What a compaction kept: a switch hands the next model the summary, then what the old harness kept next to it, then what came after (D19). Claude Code's compact boundary names the kept lines as a list or a segment, and Pi's compaction names its first kept entry. Codex's replacement history copies the kept user messages, which match the prompts by their text. Codex cuts a long one in its middle, and that one is not handed on, nor are the prompts of an imported part, which make no prompt entries. A compaction right after a switch keeps lines of the imported part too, which Claude Code and Pi hand on. In H2.3, Claude Code's boundary after a manual `/compact` kept one reply, Claude hung the next prompt under the summary's chain, so the reader saw no rewind, and Pi got the summary, the kept reply, the prompt, and its reply. No switch after a Codex or Pi compaction ran live, so `keptEntries` on their kept entries is not checked with a real harness, though H0.3 and H0.4 showed what each of them keeps.
- Switch onto it, the writer: it writes the received conversation of a harness switch (`src/conversation/received.ts`) in the harness's own form, with the marker at its end. Each harness's adapter calls its writer at a start from a history.
  - Claude Code's writer writes the lines of a transcript in the form that Claude Code 2.1.331 resumed in H0.2 (`docs/harness-switch/E-claude.org`): each call as a `tool_use` and its result as a `tool_result` (D17), with each call ID and tool name fitted to `^[a-zA-Z0-9_-]+$`, each call ID once, and a text argument as `{"input": …}`. It writes no line for a prompt or a reply without content, which the API refuses, and an empty result as Claude Code does, "(<tool> completed with no output)". A result of images alone holds only its images. The parser reads back what went in, but a summary and a note come back as prompts, and a prompt that starts like Claude Code's own text, such as `<system-reminder>`, as context. In H2.3, Claude Code 2.1.331 resumed two user lines in a row, a summary and a prompt, and three assistant lines in a row, two replies and a call, and its model knew them.
  - Codex's writer gives the items of `thread/inject_items`, in the shapes that Codex 0.171.0 took in H0.3, with the marker as a `developer` message last. A call is a `function_call` with the other harness's tool name and call ID. A name keeps only letters, digits, `_`, and `-`, up to 64 characters. A call ID outside 1 to 64 characters becomes `call_` and a hash. Arguments that are not a JSON object go as an object with the field `input`, such as `{"input":"ls -la"}`. A failed call's output starts with "Error: ", since an output has no field for it. A result's images go into its output as `input_image` items after the text, and in H2.3 Codex took such an output, and its model named the image's color, if it ran no tool as asked.
  - Pi's writer gives the lines of a session file of version 3, in the form that Pi 1.6.0 loaded in H0.4: the header, one `message` entry per message, chained by `id` and `parentId`, and the marker last, as a `custom_message` of the type `harness-switch` with `display: false`. An assistant message holds one reply, one call as a `toolCall` block, or a reply and the call after it, the form that Pi loaded in H0.4, and the call's `toolResult` follows it, with its images and `isError`. So calls that ran one after another stay apart, and two replies in a row are two messages, since Pi joins the texts of one message without a space for the Chat Completions format. Pi loaded two user messages in a row, a summary and a prompt, two assistant messages in a row, and a call ID in Codex's form in H2.3. An assistant message names the stint's harness and model as its `provider` and `model`, with the API `harness-switch`, so Pi treats it as another model's and fits the call IDs itself. Each one has a `usage` of zeros, without which Pi's first request fails. A message takes the time of its first item, at least 1 ms before the entry after it, since a reply's ID is its time, and the marker takes the switch's time. So an item out of order, such as a compaction's summary before the entries that the compaction kept, moves back. A result of an image alone holds no empty text block, which the Anthropic API refuses. A summary and a note become user messages. Tool names and arguments follow the Codex writer's rules.
- Rewinds: the page folds what a rewind dropped, "Rewound · 1 prompt, 1 reply". For Claude, the transcript records a rewind only with the next prompt, so until then the page keeps its own fold.
- The "sent" marks: a prompt that the page sent shows below the entries until the transcript records it. The comparison leaves out the attachments' paths, also those in a runner agent's `files/` folder, and a prompt that leaves the queue for the box loses its mark (`src/page/sent.ts`).

## Actions

| Feature                                        | Claude | Codex | Pi  | Where                                                         |
|------------------------------------------------|--------|-------|-----|---------------------------------------------------------------|
| Start a new agent with a profile               | yes    | yes   | yes | `src/server/start.ts`, the Start dialog, `profiles` in `config.yaml` |
| Model and effort of a new agent                | yes    | yes   | yes | `agent-models` in `config.yaml`                               |
| Resume a session by its ID in a new agent      | yes    | yes   | not checked | `findSession` in `src/server/start.ts`, `idPaths` in `src/conversation/read.ts`, then `ama agent start --continue` |
| Send a prompt, queue it, take it out           | yes    | yes   | yes | `src/server/requests.ts`, `src/page/agent-panel.ts`           |
| Steer with `M-RET`                             | yes    | yes   | yes | `STEER` in `src/page/keys.ts`                                 |
| Images and other files in a prompt             | yes    | yes   | yes | `requests.ts`, `src/view/attachments.ts`                      |
| Complete commands in the prompt box            | yes    | yes   | yes | `claudeInfo`, `codexInfo`, `piInfo` in `src/server/programs.ts` |
| Complete files with `C-x C-f`                  | yes    | yes   | yes | `listFiles` in `src/server/files.ts`                          |
| Switch the model and effort (`m`)              | yes    | yes   | yes | `src/server/models.ts`, the runner's `set`                    |
| Switch to another profile (`m`, then confirm)  | yes    | yes   | yes | `profileChoices` in `src/page/conversation.ts`, `src/page/switch-dialog.ts`, `GET`/`POST harness` in `src/server/requests.ts`, the runner's `harness` |
| Switch the permission mode                     | yes    | yes   | n/a | `PERMISSION_MODE` in `keys.ts`, the runner's `set`            |
| Resume another conversation (`R`)              | yes    | yes   | no  | `src/server/sessions.ts`, `src/page/resume.ts`                |
| Fork (`F`)                                     | yes    | yes   | yes | `forkRunner` in `src/server/resume.ts`, `src/page/fork-dialog.ts` |
| Stop a turn                                    | yes    | yes   | yes | the runner's `interrupt`                                      |
| Rewind to a prompt (`r`)                       | yes    | yes   | yes | the runner's `rewind`, `REWINDS` in `src/page/conversation.ts` |
| Restore files on a rewind                      | yes    | n/a   | n/a | the Rewind dialog's "Files" choice                            |
| Edit a prompt or a reply (`e`)                 | yes    | yes   | yes | `src/conversation/edited-copy.ts`, `src/server/requests.ts`, then `switch` |
| Answer a request in the question form          | yes    | yes   | yes | `src/page/question-form.ts`, the runner's `answer`            |
| Recommended reply (`C-c C-r`)                  | yes    | yes   | yes | `src/server/reply.ts`                                         |
| Prompt search (`M-r`) finds its prompts        | yes    | yes   | yes | `src/conversation/history.ts`                                 |
| Rename and move an agent                       | yes    | yes   | yes | `src/page/runner-actions.ts`, the runner's `set`              |
| Mark read and unread                           | yes    | yes   | yes | the record's `readTurns`                                      |
| Close                                          | yes    | yes   | yes | the runner's `close`                                          |
| Close and clean up                             | yes    | not checked | not checked | `src/server/cleanup.ts`                             |
| Restart an open agent                          | yes    | yes   | yes | `src/server/resume.ts`, `ama agent restart`                   |
| Resume a closed agent                          | yes    | yes   | yes | `src/server/resume.ts`, `ama agent resume`                    |
| Resume command of a closed agent               | yes    | yes   | yes | `RESUME_ARGS` in `src/server/closed.ts`                       |
| The runner's log                               | yes    | yes   | yes | `show-log` on the Recently closed page, `ama agent log`       |
| Forget a closed agent                          | yes    | yes   | yes | `src/server/closed.ts`, the agent's folder                    |

- Complete commands: the server asks the agent's program, run with the profile's variables (`programRun`). Claude answers its SDK `initialize`, which names `/config` and `/context` too. Codex's `app-server` answers its `skills/list`, which the prompt takes after `$`, and `CODEX_COMMANDS` adds `/compact`. Pi's RPC mode answers its `get_commands`. No list holds the commands that only a terminal has.
- Switch to another profile: the model switch lists the other profiles after the program's models, and the confirmation names what the next model gets and the permission mode after the switch. It is the same for every harness, but over 90% of the next model's window the page offers "Compact first" for Claude Code and Codex only, and a Pi agent switches without the choice. An agent that holds nothing yet switches without the confirmation. The row on "Compact first" under "Conversation page" says how far each ran live. The page and the routes ran on the fake harness only (`test/keys-switch.ts`, `test/dashboard-units.ts`), and the runner's request ran live (`just live-harnesses`).
- Model switch: Codex lists only the models that are not hidden. Pi takes only the models of `enabledModels` in its `settings.json`. A fork and a resume go on with the model and effort of the conversation.
- Resume another conversation: Claude's list comes from its files in the profile's config folder, and Codex's from `codex app-server`'s `thread/list`. The list marks a conversation that another open agent holds, and a pick of it fails with that agent's name. Pi has no list: the runner's switch works for Pi, and the edit uses it.
- Edit: the server writes a copy of the transcript under a new conversation, and the runner's `switch` moves the agent onto it. `src/conversation/edited-copy.ts` holds the details of each format.
- Close and clean up: the server queues `/cleanup` as a prompt, which runs Claude's skill. Codex takes a skill after `$`, and Pi as `/skill:<name>`, so the cleanup may not run there.
- Rename and move: only an open agent. A workspace's rename writes only its own file, so the closed list takes the workspace's name from the workspace that the machine has, and the record's name only for a workspace that is gone.

### Small differences

- The CLI shows the agent kind next to the agent's ID only when it is not `claude`, since nearly every agent on storm is Claude (`src/cli.ts`). The Close dialog names the agent by its work line for the same reason (`src/page/close-dialog.ts`).
- The question form names each harness by its display name (`AGENT_NAMES` in `src/page/question-form.ts`).
- The session line shows a Pi session by the ID at the end of its file name (`shortSession` in `src/view/view.ts`).
- The runner's log keeps Codex's colored stderr with its ANSI escape codes. `ama agent log` prints it without them, so the pages show plain text.

## Harnesses that the dashboard runs itself

These calls use a harness as a tool on the dashboard's machine. They are not support for an agent's harness.

| Use                                                | Claude | Codex | Pi  | Where                                                         |
|----------------------------------------------------|--------|-------|-----|---------------------------------------------------------------|
| Summaries of agents and workspaces                 | no     | yes   | no  | `summarizeAgent`, `summarizeWorkspace` in `src/ai/summary.ts` |
| Check whether a cleanup is done                    | no     | yes   | no  | `classifyCleanup` in `summary.ts`, `src/server/cleanup.ts`    |
| Recommended reply                                  | yes    | yes   | yes | `writeReply` in `src/ai/reply.ts`                             |
| Ask an agent's program for its models and commands | yes    | yes   | yes | `src/server/programs.ts`                                      |
| List the conversations to resume                   | no     | yes   | no  | `listCodex` in `src/server/sessions.ts`                       |

- Summaries and cleanup checks: `summaries.provider` in `config.yaml` is `codex` or `none`.
- Program asks run on the agent's machine, here or over SSH, with the agent's profile, and send no prompt.

## Outside this repo

- Pi's questionnaire: Robert's installed extension refuses every mode but the terminal. The change in `docs/runtime/S5.3/` makes it ask through Pi's dialogs, which the runner turns into requests. It is not deployed yet.
- The `claude` and `codex` on storm's PATH are wrappers that log in through a proxy. A profile's config folder needs no credentials there.

## Add a harness

The rows above are the features that a new harness can get. Add them in this order, since the later ones build on the earlier ones:

1. An adapter in `src/runner/<harness>.ts` behind `src/runner/adapter.ts`: start, the conversation in the record, activity, prompt, stop, and close. Record its protocol lines in `src/runner/fixtures/<harness>/`, and replay them in its tests.
2. A transcript parser in `src/conversation/<harness>.ts`, and its place in `PARSERS` in `read.ts`. Then the conversation page, the summaries, and the prompt search work.
3. A default profile in `src/runner/profiles.ts`, and its button in the Start dialog.
4. Requests, model and effort, permission modes, rewind, fork, and switch, each in the adapter, each with a fixture.
5. The resume command in `RESUME_ARGS` in `src/server/closed.ts`, and the program's ask in `src/server/programs.ts`.
6. A live pass of each row, as in `docs/runtime/live-pass.org`, and a column in this file.
