# Harness feature matrix

The dashboard watches and drives coding agents that run in several harnesses. This file lists what the dashboard supports for each harness, and where the harness-specific code lives. `AGENTS.md`, "Harness support", says when to update it.

The view names an agent's harness in two fields, and the code branches on both:

- `harness` decides the actions: `programOf` in `src/server/programs.ts`.
- `conversation.agent`, the harness of the conversation, decides the transcript readers: `PARSERS` in `src/conversation/read.ts`.

## Versions last checked

The transcript parsers match these versions. A newer version can change a format without notice. The fixtures hold the transcript lines and the programs' answers of these versions: `src/server/fixtures/programs/` and `src/conversation/fixtures/<harness>/`.

| Harness     | Kind     | Checked against                                                     | Date       |
|-------------|----------|---------------------------------------------------------------------|------------|
| Claude Code | `claude` | 2.1.318, 2.1.321 for `/resume`, 2.1.323 for the fork, 2.1.326 for "Chat about this" and the edit, 2.1.327 for the model at a start, a resume, and a fork, and for the model switch, and 2.1.329 for the streamed reply on 2026-11-20 | 2026-11-18 |
| Codex       | `codex`  | 0.166.0, 0.167.0 for the dialogs, the async questions, and `/resume`, 0.167.2 for the fork, 0.169.0 for the edit, 0.169.1 for the model at a start, a resume, and a fork, and 0.170.0 for the streamed reply on 2026-11-20 | 2026-11-18 |
| Pi          | `pi`     | 1.5.0, and 1.5.2 for the edit, its `/import` question, the model at a start, and the streamed reply on 2026-11-20 | 2026-11-18 |
| Grok        | `grok`   | 1.0, transcripts only                                               | 2026-11-03 |

## Legend

- **yes**: the dashboard supports it. Where the row names code, that code holds a part for this harness.
- **partial**: supported with a limit that the notes under the table name.
- **no**: not supported.
- **n/a**: the harness has no such feature.
- **not checked**: the generic code runs, but nobody checked what the harness does with it.

The column "Other" stands for any other agent kind. It shows the baseline that a new harness gets without code of its own.

## Agents that the dashboard watches and drives

### Transcripts and live state

| Feature                                     | Claude | Codex | Pi      | Grok | Other | Where                                                                 |
|---------------------------------------------|--------|-------|---------|------|-------|-----------------------------------------------------------------------|
| Status (working, blocked, idle, done)       | yes    | yes   | yes     | no   | no    | `statusOf` in `src/server/records.ts`                                 |
| Transcript lookup from the session          | yes    | yes   | yes     | yes  | no    | `findTranscript`, `idPaths` in `src/conversation/read.ts`             |
| Last activity                               | yes    | yes   | yes     | yes  | no    | `readTranscript` in `src/ai/transcript.ts`, `src/server/activity.ts`  |
| How full the context is                     | yes    | yes   | yes     | no   | no    | `usage` items of the parsers, `piContextWindow` in `read.ts`          |
| AI summary of the agent                     | yes    | yes   | yes     | yes  | no    | `summaryItems` in `read.ts`                                           |
| Task list and its progress                  | yes    | no    | no      | no   | no    | `src/conversation/tasks.ts`, `readTasks` in `read.ts`                 |
| Background tasks and their output           | yes    | no    | no      | no   | no    | `tasks.ts`, `readTaskOutput` in `read.ts`, `src/server/conversation.ts` |
| A runner agent's background tasks in its record, which `ama agent wait` waits for | yes | not checked | n/a | no | no | `background_tasks_changed` in `src/runner/claude.ts`, `wait` in `src/runner/commands.ts` |

- Transcript lookup: Claude names a session UUID under `~/.claude/projects/`. Codex names a thread ID, whose newest rollout the lookup picks by its file name, also in `archived_sessions/` and with a rewind's `_<id>` suffix. Pi names the file's path, and the lookup takes only a path from Pi. Grok names a session folder under `~/.grok/sessions/`, and the readers read its `updates.jsonl`. For a terminal's agent, the lookup reads the default folders and ignores `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, and `GROK_HOME`. A runner's agent names the config folder of its profile with its conversation, and every reader of the harness's files takes it from there (`configFolder` in `read.ts`): the lookup, the closed list's check, the edit's copy, the resume list, the prompt search, and `ama agent read`. The asks of `programs.ts` run a runner agent's profile with its variables (`programRun`).
- Context: Claude's window is always 1M tokens (`CONTEXT_WINDOW` in `claude.ts`). Codex records its window in each `token_count` event. Pi's window comes from Pi's model catalog, `models-store.json`.
- AI summary: the excerpt reads only the message lines of Codex and Grok (`MESSAGE_LINES` in `codex.ts` and `grok.ts`).
- Task list: Claude's `TaskCreate` and `TaskUpdate`, or `TodoWrite` in older versions. The overview's row shows how many tasks are done and the current one, and the conversation page the whole list. The server greps the whole transcript at each status change, and every 10 s while the agent works (`src/server/activity.ts`). Codex's `update_plan` would be its counterpart.
- Background tasks: Claude's `Bash` with `run_in_background` and its `Monitor` watches, until a `<task-notification>` or `TaskStop` ends them, or a monitor's timeout passes. The page shows each one's output from the file that Claude keeps under its temp folder. The transcript names a shell's file, but a running monitor's file only turns up under `/tmp/claude-<uid>`.
- A runner agent's background tasks: Claude names all its live background tasks after each change, such as its background shells and subagents, and the end of each one starts a turn for its notice. The record lists them under `background`, without Claude's ambient ones, such as watchers, so an idle agent with tasks there is not done. Codex may run background terminals, but nobody checked whether their end starts a turn. Pi has no background tasks of its own.

### Conversation page

| Feature                                        | Claude | Codex   | Pi  | Grok | Other | Where                                                            |
|------------------------------------------------|--------|---------|-----|------|-------|------------------------------------------------------------------|
| Conversation from the transcript, live         | yes    | yes     | yes | yes  | no    | `PARSERS` in `read.ts`, `src/conversation/<harness>.ts`          |
| The reply while the harness writes it          | partial | partial | yes | no  | no    | the adapters in `src/runner/`, reply `id` of the parsers, `src/page/streamed.ts` |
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

- The reply while the harness writes it: the runner streams the text of the running message, and the page shows it until a reply entry of the same message arrives (`RUNTIME.org`, "The streamed reply"). The ID is Claude's message ID, the item ID of a paginated Codex rollout, and Pi's message time. A Claude agent streams only once it started with `--include-partial-messages`, which a start, a resume, a Restart, a rewind, and a switch with this code give it. A Codex thread from before 0.147 names no item, so it streams nothing, and neither does an async question. Checked live with Claude Code 2.1.329 and Codex 0.170.0, and with Pi 1.5.2's recorded RPC lines.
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
| Send a prompt                                  | yes    | yes     | yes         | no          | no          | `src/server/prompt.ts`, `src/server/requests.ts`              |
| Images in a prompt                             | yes    | yes     | partial     | no          | no          | `prompt.ts`                                                   |
| Other files in a prompt                        | yes    | yes     | yes         | no          | no          | `prompt.ts`                                                   |
| Complete commands in the prompt box            | yes    | yes     | yes         | no          | no          | `src/server/programs.ts`, `src/page/completion.ts`            |
| Complete files after `@` in the prompt box     | yes    | yes     | yes         | no          | no          | `listFiles` in `src/server/files.ts`, `completion.ts`         |
| Switch the model and effort                    | yes    | yes     | yes         | no          | no          | `programs.ts`, `src/server/models.ts`                         |
| Resume another conversation                    | yes    | yes     | no          | no          | no          | `src/server/sessions.ts`, `src/page/resume.ts`                |
| Fork (`F`)                                     | yes    | yes     | not checked | no          | no          | `forkRunner` in `src/server/resume.ts`, `src/page/fork-dialog.ts` |
| Stop a turn                                    | yes    | yes     | yes         | no          | no          | `src/server/requests.ts`                                      |
| Rewind to a prompt                             | yes    | yes     | yes         | no          | no          | `requests.ts`                                                 |
| Restore files on a rewind                      | yes    | n/a     | n/a         | no          | no          | `requests.ts`                                                 |
| Edit a prompt or a reply (`e`)                 | yes    | yes     | yes         | no          | no          | `src/conversation/edited-copy.ts`, `src/server/requests.ts`, `EDITS` in `edited-copy.ts` and in `src/page/conversation.ts` |
| Answer a choice question in the form           | yes    | yes     | yes         | no          | no          | `TOOLS` in `src/conversation/question.ts` |
| "Chat about this" in the question form         | yes    | n/a     | n/a         | n/a         | n/a         | `offersChat` in `src/conversation/question.ts` |
| Plan approval as a card of its own             | no     | no      | n/a         | no          | no          | planned in `docs/questions.org`                               |
| Recommended reply (`C-c C-r`)                  | yes    | yes     | yes         | no          | no          | `src/server/reply.ts`                                         |
| Prompt search (`M-r`) finds its prompts        | yes    | yes     | yes         | yes         | no          | `src/conversation/history.ts`                                 |
| Start a new agent                              | yes    | yes     | yes         | no          | no          | `profiles` in `src/server/config.ts`, `src/server/start.ts`, the Start dialog in `src/page/index.html` |
| Model and effort of a new agent                | yes    | yes     | yes         | no          | no          | `agent-models` in `config.ts`, `src/server/start.ts`          |
| A fork or a resumed closed agent keeps its model and effort | yes | yes | not checked | no     | no          | `src/server/resume.ts` |
| Close                                          | yes    | yes     | yes         | no          | no          | `src/server/requests.ts`                                      |
| Close and clean up                             | yes    | not checked | not checked | no          | no          | `src/server/requests.ts`, `src/server/cleanup.ts` |
| Resume command of a closed agent               | yes    | yes     | yes         | yes         | no          | `RESUME_ARGS` in `src/server/closed.ts`                       |
| Read a closed agent's conversation             | yes    | yes     | yes         | yes         | no          | `closed.ts`, `deletedTranscripts`                             |

- File completion: the server lists the files of the agent's working directory, or of the absolute folder that an `@/…` word names, the same way for every harness. Claude reads an `@path` or `@"path"` mention in a prompt as the file (`G3r` in Claude Code 2.1.322's bundle). Codex and Pi get the mention as text, and their models read the file with their tools. Pi's own `@` puts in the same text.
- Completion: the server asks the agent's program for its commands. Claude answers its SDK `initialize`, Codex's `app-server` its `skills/list`, which the prompt takes after `$`, and Pi's RPC mode its `get_commands`. A table per program in `programs.ts` adds the built-in commands that the answers leave out.
- Model switch: Claude saves the switch as its default for new sessions. Codex lists only the models that are not hidden. Pi takes only the models of `enabledModels` in its `settings.json`, when that names any.
- Resume: sending `/resume` alone, or `R`, lists the conversations of the agent's folder in the palette, and a pick switches the agent to it. The server reads Claude's list from `~/.claude/projects/<folder name>/`, and asks Codex's `app-server` for `thread/list`. Pi has a `/resume` too, which the panel sends to Pi as typed.
- Edit: the server writes a copy of the transcript under a new session ID with the changed text, and the agent switches to it. Claude's copy sits next to the file, with the file history of its session. Codex's is one flat rollout of the whole chain under today's folder, with the chain's thread IDs replaced, and both lines of the message change: the `item_completed` line that the screen shows and the `response_item` line of the model's context. Pi's sits next to the file, with a new header, and loses the changed text block's signature. A text changes only where the line holds it as the page shows it. See `docs/edit-block.org`.
- Choice questions: Claude's `AskUserQuestion`, with multi-select and previews. Codex's `request_user_input`, and its `request_user_input_async`, which does not wait and often has no options: the form then shows a text field alone. Pi's `questionnaire` extension. The overview's row shows the question too. See `docs/questions.org`.
- Close and clean up: the server queues `/cleanup` as a prompt for every harness, which runs Claude's skill. Codex takes a skill after `$`, and Pi as `/skill:<name>`, so the cleanup may not run there.
- Prompt search: the search lists the prompts of every harness for any agent, from the records on the agent's machine. Claude and Codex write each prompt to their `history.jsonl`. Claude names the folder there, and keeps a long paste's text in the line or in `paste-cache/`, which it empties of old pastes. Codex names the thread, whose rollout names the folder. Pi and Grok keep no such file, so the search greps the user messages out of their session files and reads them with their parsers. Pi names the folder in a session file's first line, and Grok in its session folder's name. The search reads the default folders, as the transcript lookup does. A runner's agent writes no history file, so the search greps the prompt lines out of the transcripts of the machine's runner agents, open and closed, in their config folders.
- Model of a new agent: `config.yaml`'s `agent-models` names a model and an effort for each of `claude`, `codex`, and `pi`.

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

## Add a harness

The rows above are the features that a new harness can get. Add them in this order, since the later ones build on the earlier ones:

1. Add the transcript lookup to `idPaths` and `findTranscript` in `src/conversation/read.ts`. Write a parser `src/conversation/<harness>.ts` with fixtures, and add it to `PARSERS`. Give it `usage` items for the context. This brings the conversation page, last activity, the summaries' excerpt, and the closed agent's page.
2. Add the resume arguments to `RESUME_ARGS` in `src/server/closed.ts`.
3. Add the subagents: `findSubagent` and `subagentBase` in `read.ts`, and a format in `src/conversation/subagents.ts`.
4. Add the model and effort lines to `FORMATS` in `src/conversation/model.ts`.
5. Add an ask to `PROBES` in `src/server/programs.ts`. That adds the harness to the `Program` type. Add the harness to `REWINDS` in `src/page/conversation.ts` by hand.
6. Add the question tool to `TOOLS` in `src/conversation/question.ts`, and its name to `AGENT_NAMES` in `src/page/question-form.ts`.
7. Check each feature live, in a scratch folder, as `AGENTS.md` describes. Then add the harness's column to this file and its row to "Versions last checked".
