# Claude's column of the runner's feature matrix

What the runner's Claude adapter supports, one row per feature, in the form of `HARNESS-FEATURE-MATRIX.md`. The cutover folds this file into that one. The legend is that file's: **yes**, **partial**, **no**, **n/a**, and **not checked**.

Checked against Claude Code 2.1.327 and the Agent SDK `@anthropic-ai/claude-agent-sdk` 0.3.327 on 2026-11-18. The adapter is `src/runner/claude.ts`. Its tests replay protocol lines from live runs (`src/runner/fixtures/claude/`). Each row ran once with a real Claude (Haiku 5.5, one turn on Sonnet 5.5) under the runner, as a systemd user unit through `ama agent`, in a scratch folder (S2.6).

| Feature                                   | Claude  | Where                                                                  |
|-------------------------------------------|---------|------------------------------------------------------------------------|
| Start an agent on a new conversation      | yes     | `startClaude` in `src/runner/claude.ts`: `sessionId`                   |
| The conversation in the record            | yes     | `startClaude`, and `onMessage` for a new `session_id` after `/clear`   |
| Activity: working and idle                | yes     | `onMessage`: each `init` starts a turn, each `result` ends it          |
| A turn that a task notification starts    | yes     | `onMessage`: the `init` of a turn without a prompt                     |
| Resume a closed agent                     | yes     | `open` with `resume`                                                   |
| Fork into a new agent                     | yes     | `open` with `resume`, `forkSession`, and `sessionId`                   |
| Start an agent on a conversation          | yes     | `open` with `resume`                                                   |
| Prompt with text                          | yes     | `send`, with a human origin and an ID of the adapter's                 |
| Images in a prompt                        | yes     | `content`: base64 image blocks before the text                         |
| Other files in a prompt                   | yes     | the file's path in the text; the runner saves nothing for it yet       |
| Steer the running turn                    | yes     | `send` with the priority `next`                                        |
| Stop a turn                               | yes     | `interrupt()`                                                          |
| Close during a turn                       | yes     | `stop`: an interrupt, then `close()`                                   |
| A command or a skill in a prompt          | yes     | the prompt's text, which the SDK runs                                  |
| Complete commands in the prompt box       | yes     | `claudeInfo` in `src/server/programs.ts`: the `initialize` list alone  |
| Choice questions, with several picks      | yes     | `askOf`: `AskUserQuestion`, answers keyed by the question's text       |
| "Chat about this"                         | yes     | `askOf`: `replied_in_chat` for each question                           |
| Permission prompts: allow                 | yes     | `askOf` and `canUseTool`                                               |
| Permission prompts: allow and remember    | yes     | `askOf`: the suggestions, kept for the session only                    |
| Permission prompts: deny                  | yes     | `STOP`: a deny with `interrupt`                                        |
| Permission prompts: deny with a reason    | yes     | `STOP`, then the reason as the next prompt (`reason` in `startClaude`) |
| Plan approvals                            | yes     | `askOf`: `ExitPlanMode`, with a `setMode` for the mode to go on in     |
| MCP forms                                 | yes     | `onElicitation`: a question per field (`src/runner/mcp-form.ts`)       |
| Switch the model                          | yes     | `set`: `setModel()`                                                    |
| Switch the effort                         | yes     | `set`: `applyFlagSettings({effortLevel})`                              |
| Permission modes                          | yes     | `set`: `setPermissionMode()`; `init` and `status` report Claude's own  |
| How full the context is                   | yes     | `readState`: `getContextUsage()` after each turn                       |
| Rewind to a prompt                        | yes     | `rewind`: a new query with `resumeSessionAt` and `resumeDropsTurn`     |
| Rewind to the first prompt                | yes     | `rewind`: a new conversation                                           |
| Restore files on a rewind                 | yes     | `rewind`: `rewindFiles()` before the new query                         |
| A rewind that Claude refuses              | yes     | `rewind`: a plain resume, and a failed answer with Claude's reason     |
| Resume another conversation (switch)      | yes     | the runner's `switch`, which starts Claude again with `resume`         |
| Hand-off to a terminal and back           | yes     | `claude --resume <id>`, then `ama agent resume`                        |

- Start: an agent without a permission mode runs in Claude's own default, `default`, which asks before many calls. The dashboard sends the profile's mode, which asks nothing by default.
- Steer: the message reaches the model in the running turn, after its tool calls, and the turn ends with one `result`.
- Stop: the runner's `interrupt` empties the queue first. A request that waits goes away, since Claude takes it back.
- A command or a skill: `/compact` and a skill of the config folder ran. Claude writes a `/model` switch as the terminal's three command lines into the transcript.
- "Chat about this": Claude ends the turn without an answer. Haiku replied "The question went unanswered; you didn't pick Red or Blue." instead of asking in its reply.
- Deny: Claude ignores an instruction in a deny's message, so a reason goes in as the next prompt in the same turn.
- Model, effort, and mode: each takes effect at the next model request, also in a turn. The record names the mode of each `init` and `status` message and the effort of `getSettings()`, so a `/effort` prompt and the end of a plan reach it too.
- Rewind: the adapter finds the prompt's parent in the transcript and resumes there in a new query. The guard `resumeDropsTurn` names the prompt only when no prompt of Robert's follows it, since it takes exactly one turn. Claude refuses it when that turn took in a task notification, and the agent then goes on where it was. The page's reader shows the fold once the next prompt follows. A close or a restart before that prompt loses the rewind, since Claude then resumes at the transcript's end.
- MCP forms: Claude passes each form's fields in the server's order. A form that names a link gets Accept and Decline, and an accept carries no content. A form with a field that is no flat string, number, yes or no, or choice is declined with a note (S6.4, live).
- Restore files: Claude keeps a copy of each version in `<config folder>/file-history/<conversation>/`. The live check restored a file that the Edit tool had changed.
- Hand-off: Claude's terminal continues the conversation under the same ID and file, and its prompts carry a human origin too. The resumed agent knew the terminal's turn, and the page showed no false fold.
