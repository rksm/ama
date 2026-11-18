# Harness feature matrix

The dashboard watches and drives coding agents that run in several harnesses. This file lists what the dashboard supports for each harness, and where the harness-specific code lives. `AGENTS.md`, "Harness support", says when to update it.

Herdr names an agent's harness in two fields of `agent.list`, and the code branches on both:

- `agent`, the program that Herdr detected, decides the actions: `programOf` in `src/server/programs.ts`.
- `agent_session.agent`, the harness that reported the session, decides the transcript readers: `PARSERS` in `src/conversation/read.ts`.

## Versions last checked

The screen readers, key sequences, and transcript parsers match these versions. A newer version can change a screen or a format without notice. The fixtures hold the screens and transcript lines of these versions: `src/server/fixtures/screens/`, `src/server/fixtures/programs/`, and `src/conversation/fixtures/<harness>/`.

| Harness     | Kind     | Checked against                                                     | Date       |
|-------------|----------|---------------------------------------------------------------------|------------|
| Claude Code | `claude` | 2.1.318, 2.1.321 for `/resume`, 2.1.323 for the fork, 2.1.326 for "Chat about this" and the edit, and 2.1.327 for the model at a start, a resume, and a fork, and for the model switch | 2026-11-18 |
| Codex       | `codex`  | 0.166.0, 0.167.0 for the dialogs, the async questions, and `/resume`, 0.167.2 for the fork, 0.169.0 for the edit, and 0.169.1 for the model at a start, a resume, and a fork | 2026-11-18 |
| Pi          | `pi`     | 1.5.0, and 1.5.2 for the edit, its `/import` question, and the model at a start | 2026-11-18 |
| Grok        | `grok`   | 1.0, transcripts only                                               | 2026-11-03 |

## Legend

- **yes**: the dashboard supports it. Where the row names code, that code holds a part for this harness.
- **partial**: supported with a limit that the notes under the table name.
- **no**: not supported.
- **n/a**: the harness has no such feature.
- **not checked**: the generic code runs, but nobody checked what the harness does with it.

The column "Other" stands for any other agent kind that Herdr knows. It shows the baseline that a new harness gets without code of its own.

## Agents that the dashboard watches and drives

### Transcripts and live state

| Feature                                     | Claude | Codex | Pi      | Grok | Other | Where                                                                 |
|---------------------------------------------|--------|-------|---------|------|-------|-----------------------------------------------------------------------|
| Status (working, blocked, idle, done)       | yes    | yes   | partial | yes  | yes   | Herdr; no dashboard code                                              |
| Transcript lookup from the session          | yes    | yes   | yes     | yes  | no    | `findTranscript`, `idPaths` in `src/conversation/read.ts`             |
| Session that a terminal attached to         | yes    | no    | no      | no   | no    | `CLAUDE_ATTACH` in `read.ts`                                          |
| Last activity                               | yes    | yes   | yes     | yes  | no    | `readTranscript` in `src/ai/transcript.ts`, `src/server/activity.ts`  |
| How full the context is                     | yes    | yes   | yes     | no   | no    | `usage` items of the parsers, `piContextWindow` in `read.ts`          |
| AI summary of the agent                     | yes    | yes   | yes     | yes  | yes   | `summaryItems` in `read.ts`; pane text for Other (`refresh.ts`)       |
| Task list and its progress                  | yes    | no    | no      | no   | no    | `src/conversation/tasks.ts`, `readTasks` in `read.ts`                 |
| Background tasks and their output           | yes    | no    | no      | no   | no    | `tasks.ts`, `readTaskOutput` in `read.ts`, `src/server/conversation.ts` |

- Status: Herdr reports Pi as `blocked` during a questionnaire only with the Pi extension `herdr-blocked.ts`, and during the trust prompt only with the detection rule of Robert's Herdr fork. See [Outside this repo](#outside-this-repo).
- Transcript lookup: Claude names a session UUID under `~/.claude/projects/`. Codex names a thread ID, whose newest rollout the lookup picks by its file name, also in `archived_sessions/` and with a rewind's `_<id>` suffix. Pi names the file's path, and the lookup takes only a path from Pi. Grok names a session folder under `~/.grok/sessions/`, and the readers read its `updates.jsonl`. For a terminal's agent, the lookup reads the default folders and ignores `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, and `GROK_HOME`. A runner's agent names the config folder of its profile with its conversation, and every reader of the harness's files takes it from there (`configFolder` in `read.ts`): the lookup, the closed list's check, the edit's copy, the resume list, the prompt search, and `ama agent read`. The asks of `programs.ts` run a runner agent's profile with its variables (`programRun`).
- Session that a terminal attached to: Claude's `/resume` can attach a terminal to a background job. The lookup follows the job's `state.json` to the session that the job writes, and the live follower checks for an attach or a return every 3 s.
- Context: Claude's window is always 1M tokens (`CONTEXT_WINDOW` in `claude.ts`). Codex records its window in each `token_count` event. Pi's window comes from Pi's model catalog, `models-store.json`.
- AI summary: the excerpt reads only the message lines of Codex and Grok (`MESSAGE_LINES` in `codex.ts` and `grok.ts`). An agent without a transcript gets a summary from its pane's text.
- Task list: Claude's `TaskCreate` and `TaskUpdate`, or `TodoWrite` in older versions. The overview's row shows how many tasks are done and the current one, and the conversation page the whole list. The server greps the whole transcript at each status change, and every 10 s while the agent works (`src/server/activity.ts`). Codex's `update_plan` would be its counterpart.
- Background tasks: Claude's `Bash` with `run_in_background` and its `Monitor` watches, until a `<task-notification>` or `TaskStop` ends them, or a monitor's timeout passes. The page shows each one's output from the file that Claude keeps under its temp folder. The transcript names a shell's file, but a running monitor's file only turns up under `/tmp/claude-<uid>` or a nix shell's temp folder.

### Conversation page

| Feature                                        | Claude | Codex   | Pi  | Grok | Other | Where                                                            |
|------------------------------------------------|--------|---------|-----|------|-------|------------------------------------------------------------------|
| Conversation from the transcript, live         | yes    | yes     | yes | yes  | no    | `PARSERS` in `read.ts`, `src/conversation/<harness>.ts`          |
| Terminal view of the pane                      | yes    | yes     | yes | yes  | yes   | `src/page/terminal.ts`, the screen route in `src/server/actions.ts` |
| Prompts, replies, thinking, tool calls         | yes    | yes     | yes | yes  | no    | parsers                                                          |
| Progress notes (replies that are not final)    | yes    | yes     | no  | no   | no    | parsers                                                          |
| Absorbed prompts                               | yes    | no      | no  | no   | no    | `claude.ts`                                                      |
| File edits as diffs                            | yes    | yes     | yes | yes  | no    | parsers                                                          |
| Images in prompts                              | yes    | yes     | yes | no   | no    | parsers; `imageLine` in `entries.ts` for Codex                   |
| Images in tool results                         | yes    | yes     | yes | no   | no    | parsers                                                          |
| Injected context (reminders, hooks, skills)    | yes    | yes     | yes | yes  | no    | parsers                                                          |
| Built-in and shell commands as "command"       | yes    | no      | no  | no   | no    | `claude.ts`                                                      |
| Compaction divider                             | yes    | yes     | yes | no   | no    | parsers                                                          |
| Interruption divider                           | yes    | yes     | yes | yes  | no    | parsers                                                          |
| Error divider                                  | yes    | no      | yes | yes  | no    | parsers                                                          |
| Rewinds made in the terminal, as folds         | yes    | yes     | yes | no   | no    | `branchReader` and the rollout chain (`source`) in `read.ts`     |
| Subagents: list and read                       | yes    | yes     | yes | yes  | no    | `findSubagent`, `subagentBase` in `read.ts`, `subagents.ts`      |
| Model and effort that the transcript names     | yes    | yes     | yes | no   | no    | `FORMATS` in `src/conversation/model.ts`, `activity.ts`          |

- Terminal view: an agent without a transcript that the dashboard reads shows the pane's recent lines in place of the conversation. A Claude agent before its first prompt shows an empty conversation. The others show the pane's visible text behind the "Show terminal" switch.
- Progress notes: Claude's text before a tool call, and Codex's commentary.
- Absorbed prompts: Claude records a prompt that it got during its turn with a tool result, and kept working.
- Images in prompts: Codex keeps a prompt's images in the line before the prompt, and that line often passes the 1 MB cut. The page then loads it on a click.
- Built-in commands: Claude records the commands it runs itself, such as `/fork`, and the shell commands typed after `!`. The page's "sent" marks match them (`src/page/sent.ts`).
- Dividers: Codex's legacy `thread_rolled_back` shows as "Rolled back", and Pi's `branch_summary` as "Branch summary".
- Rewinds: Claude by a `parentUuid` that jumps back, or a new prompt 1 on the old chain. Codex by the rollout chain of `history_base`. Pi by its tree of `id` and `parentId`, and the summaries follow its active branch (`activeBranch` in `pi.ts`).
- Subagents: Claude's `subagents/` files, two levels deep, with forks. Codex's child threads, Pi's child sessions of the `pi-subagents` extension, and Grok's child sessions. The page links a subagent to the call that started it by tool name (`src/page/conversation.ts`): `Agent` and `Task`, `spawn_agent`, and `spawn_subagent`.

### Actions

| Feature                                        | Claude | Codex   | Pi          | Grok        | Other       | Where                                                         |
|------------------------------------------------|--------|---------|-------------|-------------|-------------|---------------------------------------------------------------|
| Send a prompt                                  | yes    | yes     | yes         | yes         | yes         | `src/server/prompt.ts`, through Herdr                         |
| Images in a prompt                             | yes    | yes     | partial     | not checked | not checked | `prompt.ts`                                                   |
| Other files in a prompt                        | yes    | yes     | yes         | not checked | not checked | `prompt.ts`                                                   |
| Complete commands in the prompt box            | yes    | yes     | yes         | no          | no          | `src/server/programs.ts`, `src/page/completion.ts`            |
| Complete files after `@` in the prompt box     | yes    | yes     | yes         | yes         | yes         | `listFiles` in `src/server/files.ts`, `completion.ts`         |
| Switch the model and effort                    | yes    | yes     | yes         | no          | no          | `programs.ts`, `switchCommands` in `src/server/models.ts`     |
| Resume another conversation                    | yes    | yes     | no          | no          | no          | `src/server/sessions.ts`, `src/page/resume.ts`                |
| Fork into a new tab (`F`)                      | yes    | yes     | not checked | no          | no          | `SESSION_ARGS` in `src/server/closed.ts`, `src/server/fork.ts`, `src/page/fork-dialog.ts`, `agent-commands` |
| Stop a turn                                    | yes    | yes     | yes         | no          | no          | `stopAgent` in `src/server/rewind.ts`, `src/server/screen.ts` |
| Rewind to a prompt                             | yes    | yes     | yes         | no          | no          | `MENUS` in `rewind.ts`, `screen.ts`                           |
| Restore files on a rewind                      | yes    | n/a     | n/a         | no          | no          | `pick` in `rewind.ts`                                         |
| Edit a prompt or a reply (`e`)                 | yes    | yes     | yes         | no          | no          | `src/conversation/edited-copy.ts`, `src/server/edit-block.ts`, `EDITS` in `edited-copy.ts` and in `src/page/conversation.ts` |
| Answer a choice question in the form           | yes    | yes     | yes         | no          | no          | `TOOLS` in `src/conversation/question.ts`, `answerSteps` in `src/server/answer.ts` |
| "Chat about this" in the question form         | yes    | n/a     | n/a         | n/a         | n/a         | `offersChat` in `src/conversation/question.ts`, `chatSteps` in `src/server/answer.ts` |
| Answer a dialog on the screen                  | yes    | yes     | yes         | no          | no          | `DIALOGS` in `screen.ts`, `answerDialog` in `answer.ts`       |
| Plan approval as a card of its own             | no     | no      | n/a         | no          | no          | planned in `docs/questions.org`                               |
| Keys field                                     | yes    | yes     | yes         | yes         | yes         | `src/page/agent-panel.ts`                                     |
| Recommended reply (`C-c C-r`)                  | yes    | yes     | yes         | yes         | yes         | `src/server/reply.ts`; pane text for Other                    |
| Prompt search (`M-r`) finds its prompts        | yes    | yes     | yes         | yes         | no          | `src/conversation/history.ts`                                 |
| Start a new agent                              | yes    | yes     | yes         | no          | no          | `agent-commands` in `src/server/config.ts`, `actions.ts`, the Start dialog in `src/page/index.html` |
| Model and effort of a new agent                | yes    | yes     | yes         | no          | no          | `agent-models` in `config.ts`, `MODEL_FLAGS` in `actions.ts`  |
| A fork or a resumed closed agent keeps its model and effort | yes | yes | not checked | no     | no          | `sessionModelArgs` in `closed.ts`, `MODEL_FLAGS` in `actions.ts` |
| Focus and close                                | yes    | yes     | yes         | yes         | yes         | `actions.ts`                                                  |
| Close and clean up                             | yes    | not checked | not checked | not checked | not checked | `handleAgentRequest` in `actions.ts`, `src/server/cleanup.ts` |
| Resume command of a closed agent               | yes    | yes     | yes         | yes         | no          | `SESSION_ARGS` in `src/server/closed.ts`                      |
| Resume a closed agent in Herdr                 | yes    | yes     | not checked | no          | no          | `sessionLine` and `resumeClosed` in `closed.ts`, `agent-commands` |
| Read a closed agent's conversation             | yes    | yes     | yes         | yes         | no          | `closed.ts`, `deletedTranscripts`                             |

- Images: the server pastes each image's path alone, for every harness. Claude and Codex turn such a paste into an attached image. Codex does so only when the paste holds nothing else. Claude drops an Enter while it reads the image, so the server waits 1 s after each path (`IMAGE_PAUSE_MS`). Pi keeps the path as text, and its model reads the file if it chooses to. Text next to a path gets a space, for Pi. Files other than images go into the text as paths for every agent. See `docs/images.org`.
- File completion: the server lists the files of the agent's working directory, or of the absolute folder that an `@/…` word names, the same way for every harness. Claude reads an `@path` or `@"path"` mention in a prompt as the file (`G3r` in Claude Code 2.1.322's bundle). Codex and Pi get the mention as text, and their models read the file with their tools. Pi's own `@` puts in the same text.
- Completion: the server asks the agent's program for its commands. Claude answers its SDK `initialize`, Codex's `app-server` its `skills/list`, which the prompt takes after `$`, and Pi's RPC mode its `get_commands`. A table per program in `programs.ts` adds the built-in commands that the answers leave out.
- Model switch: Claude saves the switch as its default for new sessions. After a turn on the current model, Claude asks "Switch model?", and the server confirms it (`confirmSwitch` in `models.ts`). Codex lists only the models that are not hidden. Pi takes only the models of `enabledModels` in its `settings.json`, when that names any.
- Resume: sending `/resume` alone, or `R`, lists the conversations of the agent's folder in the palette, and a pick types `/resume <id>`. The server reads Claude's list from `~/.claude/projects/<folder name>/`, and asks Codex's `app-server` for `thread/list`. Herdr's Claude hook reports the resumed session at once. Codex runs its hooks only when a turn starts, so the server reports a resumed Codex session to Herdr itself (`reportSession` in `src/herdr/client.ts`). Pi has a `/resume` too, which the panel sends to Pi as typed.
- Fork: the server starts the program's own fork from the command line in a new tab: `claude --resume <id> --fork-session`, `codex fork <id>`, or `pi --fork <path>`, after the `agent-commands` line. Grok has `--resume <id> --fork-session` too, but `agent-commands` has no grok line. Herdr learns a forked Codex agent's session only with its first prompt. Claude writes a fork's transcript only at its first prompt, so until then the dashboard reads the forked session's (`claudeFork` in `src/conversation/read.ts`).
- Stop: one `Esc`. When the program's prompt box then shows text, a `C-c` empties it, and the text moves into the dashboard's box. Claude sends the prompts that came during the turn after a stop. Codex and Pi put them back into their box. For Grok and Other the page shows the Stop button, and the server answers 409.
- Rewind: Claude's `/rewind`, Codex's `Esc Esc`, and Pi's `/tree` with `C-u`. Codex refuses a steer (`codexRefusal` in `screen.ts`), and Pi asks whether to summarize the branch. `docs/rewind.org` holds the details. The page's own list of harnesses with Rewind is `REWINDS` in `src/page/conversation.ts`.
- Edit: the server writes a copy of the transcript under a new session ID with the changed text, and the agent resumes it in its own tab: Claude and Codex with `/resume <id>`, Pi with `/import <path>` and its question. Claude's copy sits next to the file, with the file history of its session. Codex's is one flat rollout of the whole chain under today's folder, with the chain's thread IDs replaced, and both lines of the message change: the `item_completed` line that the screen shows and the `response_item` line of the model's context. Pi's sits next to the file, with a new header, and loses the changed text block's signature. A text changes only where the line holds it as the page shows it. See `docs/edit-block.org`.
- Choice questions: Claude's `AskUserQuestion`, with multi-select and previews. Codex's `request_user_input`, and its `request_user_input_async`, which does not wait and often has no options: the form then shows a text field alone. Pi's `questionnaire` extension. The overview's row shows the question too. See `docs/questions.org`.
- Dialogs on the screen: Claude's folder trust check, its permission prompts, and the "Switch model?" of its `/model`, Codex's folder access screen and approvals, and Pi's project trust prompt.
- Plan approval: Claude's `ExitPlanMode` and Codex's "Implement this plan?" fall back to the keys field, unless the screen reader takes them for a dialog. Nobody checked that. Pi's plan mode extension is not installed. MCP forms (elicitation) also stay with the keys field, for all harnesses.
- Close and clean up: the server types `/cleanup` for every harness, which runs Claude's skill. Codex takes a skill after `$`, and Pi as `/skill:<name>`, so the cleanup may not run there.
- Prompt search: the search lists the prompts of every harness for any agent, from the records on the agent's machine. Claude and Codex write each prompt to their `history.jsonl`. Claude names the folder there, and keeps a long paste's text in the line or in `paste-cache/`, which it empties of old pastes. Codex names the thread, whose rollout names the folder. Pi and Grok keep no such file, so the search greps the user messages out of their session files and reads them with their parsers. Pi names the folder in a session file's first line, and Grok in its session folder's name. The search reads the default folders, as the transcript lookup does. A runner's agent writes no history file, so the search greps the prompt lines out of the transcripts of the machine's runner agents, open and closed, in their config folders.
- Start: `config.yaml`'s `agent-commands` names one command line for each of `claude`, `codex`, and `pi`. The Start dialog has a button for each, with the keys `c`, `x`, and `p`. The button of `default-agent` comes first, and `RET` starts it.
- Model of a new agent: `config.yaml`'s `agent-models` names a model and an effort for each of `claude`, `codex`, and `pi`. The start line ends with the program's arguments for them: `--model` and `--effort` for Claude, `-m` and `-c model_reasoning_effort=` for Codex, and `--model` and `--thinking` for Pi.
- Model of a fork or a resumed closed agent: the line of Claude and Codex ends with the same arguments, for the model and effort that the transcript names last. Without them, Claude takes its default effort and not always the session's last model, and Codex takes the model and effort of its `config.toml`. Pi restores both by itself, so its line gets none. Nobody ran a Pi fork or resume to see it. The resume command that `w r` copies has no such arguments.

### Small differences

- The overview and the CLI show the agent kind next to the pane ID only when it is not `claude`, since nearly every agent on storm is Claude (`src/page/main.ts`, `src/cli.ts`). The Close dialog names the agent for the same reason (`src/page/close-dialog.ts`).
- The question form names each harness by its display name (`AGENT_NAMES` in `src/page/question-form.ts`).
- The session line shows a Pi session by the ID at the end of its file name (`shortSession` in `src/view/view.ts`), and its copy button says "Copy session file".
- Codex writes links to local files. The page shows a link that is not a web link as text and offers it to `o` (`src/page/markdown.ts`), and `src/conversation/files.ts` strips its `file://`.

## Harnesses that the dashboard runs itself

These calls use a harness as a tool on the dashboard's machine. They are not support for an agent's harness.

| Use                                        | Claude | Codex | Pi  | Grok | Where                                                                |
|--------------------------------------------|--------|-------|-----|------|----------------------------------------------------------------------|
| Summaries of agents and workspaces         | no     | yes   | no  | no   | `summarizeAgent`, `summarizeWorkspace` in `src/ai/summary.ts`        |
| Check whether a cleanup is done            | no     | yes   | no  | no   | `classifyCleanup` in `summary.ts`, `src/server/cleanup.ts`           |
| Recommended reply                          | yes    | yes   | yes | no   | `writeReply` in `src/ai/reply.ts`                                    |
| Ask an agent's program for its models and commands | yes | yes | yes | no | `PROBES` in `src/server/programs.ts`                                 |
| List the conversations to resume           | no     | yes   | no  | no   | `listCodex` in `src/server/sessions.ts`                              |

- Summaries and cleanup checks: `summaries.provider` in `config.yaml` is `codex` or `none`.
- Recommended reply: `config.yaml`'s reply section picks the harness. Claude with Haiku is the default. Only Codex takes the fast mode.
- Program asks: they run on the agent's machine, here or over SSH, and send no prompt, so no request reaches a model. So does `codex app-server` for the resume list. Claude's list needs no program: the server reads its files.
- Each run leaves out the user's hooks, MCP servers, and `HERDR_*` variables, with each harness's own flags: Claude's `--strict-mcp-config` and more, Codex's `--ignore-user-config` and its features turned off, and Pi's `--no-extensions` and more.

## Outside this repo

Some support needs code outside this repo:

- Herdr decides which agents exist and their status. The dashboard sees only the agent kinds that Herdr detects.
- Robert's Herdr fork detects Pi's trust prompt as `blocked`, with a rule in `src/detect/manifests/pi.toml` (commit `9dac718f`). See `docs/questions.org`, "Pi's trust prompt and Herdr".
- Robert's Herdr fork keeps Herdr's Claude hook from reporting a background Claude session as the pane's agent (commit `75d3ba10`). See `BRIEF.org`, "Agent sessions and transcripts".
- Robert's NixOS config installs the Pi extension `shared/home/pi-extensions/herdr-blocked.ts`. It reports Pi as `blocked` while an extension dialog shows, such as the questionnaire.

## Add a harness

The rows above are the features that a new harness can get. Add them in this order, since the later ones build on the earlier ones:

1. Add the transcript lookup to `idPaths` and `findTranscript` in `src/conversation/read.ts`. Write a parser `src/conversation/<harness>.ts` with fixtures, and add it to `PARSERS`. Give it `usage` items for the context. This brings the conversation page, last activity, the summaries' excerpt, and the closed agent's page.
2. Add the resume and fork arguments to `SESSION_ARGS` in `src/server/closed.ts`.
3. Add the subagents: `findSubagent` and `subagentBase` in `read.ts`, and a format in `src/conversation/subagents.ts`.
4. Add the model and effort lines to `FORMATS` in `src/conversation/model.ts`.
5. Add an ask to `PROBES` in `src/server/programs.ts`. That adds the harness to the `Program` type, and `just check` then names the tables that need an entry: the screen readers and `DIALOGS` in `src/server/screen.ts`, `MENUS` in `src/server/rewind.ts`, and `switchCommands` in `src/server/models.ts`. Record the screens as fixtures in `src/server/fixtures/screens/`. Add the harness to `REWINDS` in `src/page/conversation.ts` by hand.
6. Add the question tool to `TOOLS` in `src/conversation/question.ts`, its keys to `answerSteps` in `src/server/answer.ts`, and its name to `AGENT_NAMES` in `src/page/question-form.ts`. `answerSteps` gives any harness that it does not name Pi's keys.
7. Add the start command to `agent-commands` in `src/server/config.ts`, `config.yaml`, and BRIEF.org's "Config file", and a button to the Start dialog in `src/page/index.html`. Add its arguments for a model and an effort to `MODEL_FLAGS` in `src/server/actions.ts`, and to `sessionModelArgs` in `src/server/closed.ts` unless it restores them on a resume and a fork by itself.
8. Check each feature live, in a throwaway Herdr session, as `AGENTS.md` describes. Then add the harness's column to this file and its row to "Versions last checked".
