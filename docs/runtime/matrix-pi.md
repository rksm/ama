# Pi's column of the runner's feature matrix

What the runner's Pi adapter supports, one row per feature, in the form of `HARNESS-FEATURE-MATRIX.md`. The cutover folds this file into that one. The legend is that file's: **yes**, **partial**, **no**, **n/a**, and **not checked**.

Checked against Pi 1.5.2 on 2026-11-18. The adapter is `src/runner/pi.ts`. Its tests replay protocol lines from live runs (`src/runner/fixtures/pi/`). Each row ran once with a real Pi under the runner, as a systemd user unit through `ama agent`, in a scratch folder (S5.4).

| Feature                                   | Pi      | Where                                                                  |
|-------------------------------------------|---------|------------------------------------------------------------------------|
| Start an agent on a new conversation      | yes     | `piArgs` in `src/runner/pi.ts`: `--session-id`                         |
| The conversation and its file in the record | yes   | `get_state` in `startPi`                                               |
| Activity: working and idle                | yes     | `agent_start` and `agent_settled` in `onLine`                          |
| Resume a closed agent                     | yes     | `piArgs`: `--session`, `--model`, `--thinking`                         |
| Resume an agent that never got a prompt   | yes     | `piArgs`: `--session-id` with the ID of the missing file's name        |
| Fork into a new agent                     | yes     | `piArgs`: `--fork`                                                     |
| Prompt with text                          | yes     | `sendPrompt`                                                           |
| Images in a prompt                        | yes     | `readImage`, `sendPrompt`                                              |
| Other files in a prompt                   | yes     | the file's path in the text; the runner saves nothing for it yet       |
| Steer the running turn                    | yes     | `sendPrompt` with `streamingBehavior: "steer"`                         |
| Stop a turn                               | yes     | `interrupt`: `clear_queue`, then `abort`                               |
| Close during a turn                       | yes     | `stop`: an interrupt, then a closed stdin                              |
| A command or a skill in a prompt          | yes     | Pi's `prompt` expands `/skill:<name>` and extension commands           |
| Complete commands in the prompt box       | yes     | `piInfo` in `src/server/programs.ts`: the `get_commands` list alone    |
| Extension dialogs as requests             | yes     | `onDialog` and `answer`: `select`, `confirm`, `input`, `editor`        |
| A dialog with a timeout                   | yes     | `onDialog`: the request's `endsAt`, and a timer that drops it          |
| The questionnaire                         | partial | Robert's extension with the change of S5.3, not deployed yet           |
| Choice questions with "Chat about this"   | n/a     |                                                                        |
| Permission prompts                        | n/a     | Pi asks none, and starts with `--approve`                              |
| Plan approvals                            | n/a     |                                                                        |
| MCP forms                                 | n/a     |                                                                        |
| Switch the model                          | yes     | `set`: `set_model`, then the thinking level again                      |
| Switch the effort (thinking level)        | yes     | `set`: `set_thinking_level`                                            |
| Permission modes                          | n/a     | `set` refuses one                                                      |
| How full the context is                   | yes     | `readContext`: `get_session_stats` after each turn                     |
| Rewind to a prompt                        | yes     | `rewind`, through the package's extension `EXTENSION` and `-e`         |
| Restore files on a rewind                 | n/a     | `rewind` refuses it                                                    |
| Resume another conversation (switch)      | yes     | the runner's `switch`, which starts Pi again with `--session`          |

- Resume an agent that never got a prompt: Pi writes a session's file only with its first prompt. Such a resume starts the session again under the same ID, and the file gets a new time in its name, so the record's conversation changes its path. Pi then logs "No project session found with id …; creating a new session with that id".
- Other files in a prompt: the dashboard saves the file on the agent's machine and names its path in the text (S3.4). The live check named a file in the agent's folder, and the model read it.
- A command or a skill: Pi sends an unknown command to the model as text. `get_commands` lists no commands of Pi's terminal.
- Dialogs: a `select` and a `confirm` become choice requests, an `input` and an `editor` form requests. Pi does not say when a dialog goes away, so the adapter drops it when its timeout passes, when the run settles, and when the command that asked ends.
- The questionnaire: Robert's installed extension, Pi's example, refuses every mode but the terminal. The change in `docs/runtime/S5.3/` asks each question with a `select` and its "Type something." row with an `input`. So the form shows one question at a time. Until Robert deploys it, the tool answers "UI not available" in an agent of the runner.
- Model: a model is `provider/ID`, as `openrouter/qwen/qwen3.8-flash`. A new model resets Pi's thinking level, so the adapter sets the level again. An unknown model fails with Pi's error, and the record keeps the old one.
- Rewind: the runner writes a small extension into the agent's folder and loads it with `-e`. Its command `/ama-rewind <entry>` moves the session's leaf to the prompt's parent with a label line, in the same file, so a restart keeps it. Pi 1.5.2 ends with code 1 when that extension fails to load, so the start fails.
