# Codex's column of the runner's feature matrix

What the runner's Codex adapter supports, one row per feature, in the form of `HARNESS-FEATURE-MATRIX.md`. The cutover folds this file into that one. The legend is that file's: **yes**, **partial**, **no**, **n/a**, and **not checked**.

Checked against Codex 0.169.1 on 2026-11-18. The adapter is `src/runner/codex.ts`. Its tests replay protocol lines from live runs (`src/runner/fixtures/codex/`) through `src/runner/codex-replay.ts`. Each row ran once with a real `codex app-server` under the runner, as a systemd user unit through `ama agent`, in a scratch folder with a copied `CODEX_HOME`, with `gpt-6-luna` at the effort `low` (S4.5). The notes name the rows that did not.

| Feature                                   | Codex   | Where                                                                    |
|-------------------------------------------|---------|--------------------------------------------------------------------------|
| Start an agent on a new conversation      | yes     | `startCodex` in `src/runner/codex.ts`: `thread/start`                    |
| The conversation in the record            | yes     | the `conversation` event after the thread opens, with `CODEX_HOME`       |
| Activity: working and idle                | yes     | `turn/started` and `turn/completed` in `onMessage`                       |
| Resume a closed agent                     | yes     | `startCodex`: `thread/resume` with `excludeTurns`                        |
| Start on an existing conversation         | yes     | `startCodex`: `thread/resume`                                            |
| Fork into a new agent                     | yes     | `startCodex`: `thread/fork`                                              |
| Prompt with text                          | yes     | `startTurn`: `turn/start`                                                |
| Images in a prompt                        | yes     | `input`: a `localImage` item per image                                   |
| Other files in a prompt                   | yes     | the file's path in the text; the runner saves nothing for it yet         |
| Steer the running turn                    | yes     | `steerOrStart`: `turn/steer`, or a new turn when none runs               |
| Stop a turn                               | yes     | `interrupt`: `turn/interrupt`                                            |
| Close during a turn                       | yes     | `stop`: an interrupt, then a closed stdin                                |
| A skill in a prompt                       | yes     | `input`: `$name` at the start adds a `skill` item from `skills/list`     |
| A command in a prompt                     | partial | `CODEX_COMMANDS`: `/compact` alone, as `thread/compact/start`            |
| Complete commands in the prompt box       | yes     | `codexInfo` in `src/server/programs.ts`: skills and `CODEX_COMMANDS`     |
| Command approvals                         | yes     | `serverRequest`: the decisions that Codex names                          |
| File approvals                            | yes     | `serverRequest`: `accept`, `acceptForSession`, `decline`, `cancel`       |
| Deny an approval with a reason            | yes     | `approval`: a decline and a steer, or a cancel and a new turn            |
| Permissions requests                      | yes     | `serverRequest`: the permissions for the turn or the session             |
| Network approvals                         | not checked | `serverRequest`: `networkApprovalContext` and its amendments         |
| Choice questions (`request_user_input`)   | yes     | `serverRequest`: options, "Other", and a text                            |
| Secret questions                          | partial | `serverRequest`: `isSecret` as `secret`, which the form hides            |
| Async questions                           | yes     | `askAsync`: the answer as a steer, or as a prompt after the turn         |
| Choice questions with "Chat about this"   | n/a     | `answer` ignores a chat, and the runner refuses one                      |
| Plan approvals                            | yes     | `askPlan`: Yes, No, or a text                                            |
| MCP forms                                 | yes     | `serverRequest`: a question per field (`src/runner/mcp-form.ts`)         |
| Requests of a sub-agent's thread          | no      | `onMessage` declines them with a note                                    |
| A request of an unknown kind              | yes     | `decline`: an error to Codex and a note                                  |
| A failed turn                             | yes     | `onMessage`: a note with Codex's reason                                  |
| Switch the model                          | yes     | `set`; the next `turn/start` carries it                                  |
| Switch the effort                         | yes     | `set`; the next `turn/start` carries it                                  |
| Permission modes                          | yes     | `CODEX_MODES`: `full-access`, `auto`, `read-only`, `plan`                |
| How full the context is                   | partial | `thread/tokenUsage/updated`                                              |
| Rewind to a prompt                        | yes     | `rewind`: `thread/revert`                                                |
| Restore files on a rewind                 | n/a     | `rewind` refuses it                                                      |
| Resume another conversation (switch)      | yes     | the runner's `switch`, which starts Codex again with `thread/resume`     |

- Start on an existing conversation: Codex refuses a thread that another app-server holds, with "thread … already has an active writer". The runner's own check of who holds a conversation misses a start through `ama agent start --continue`, since the CLI leaves the conversation's config folder empty (`conversationOf` in `src/runner/commands.ts`). A `switch` that names the folder gets the runner's refusal `held`.
- Fork: the new rollout names the old thread in `forked_from_id`, and the old rollout in `history_base`, which for a rewound thread is its newest suffix rollout. The forked agent knew the old turns. The conversation page shows the turns that the old thread got after the fork too, as a rewound part, since `src/conversation/read.ts` reads the old rollout to its end.
- Other files in a prompt: the live check named a file in the agent's folder, and the model read it.
- A command in a prompt: Codex's protocol has no slash commands. A compaction runs as a turn of its own, which the runner does not count.
- Command approvals: Codex 0.169.1 named `accept`, `acceptWithExecpolicyAmendment`, and `cancel`. The amendment wrote `prefix_rule(pattern=["touch", "c2.txt"], decision="allow")` into `$CODEX_HOME/rules/default.rules`, and the same command then ran without a question. `cancel` ends the turn as interrupted. `gpt-6-luna` asked for an approval only when the prompt told it to ask for `require_escalated`. Without that, it said that the folder was read-only and ran nothing.
- File approvals: Codex names no decisions for them. `acceptForSession` covered the files of that change only: the next new file asked again.
- Deny with a reason: Codex takes no reason. After a `decline`, the text steers the turn. After a `cancel`, which ends the turn, the text starts a new one.
- Permissions requests: checked live in S4.3 with the adapter alone, not through a unit in S4.5. A denial grants no permissions.
- Network approvals: the adapter shows the host and the amendments, but no live run made Codex ask for network access.
- Secret questions: a unit test only. `gpt-6-luna` refused to ask for a passphrase, so no live run produced `isSecret: true`. The page does not show runner requests yet (phase 6).
- Async questions: the answer steered the turn that asked it, and the reply used it. A prompt that is no answer ends the question.
- Plan approvals: Codex has no request for them. The adapter asks at the end of a turn in plan mode with a `plan` item. "Yes" goes back to the mode from before and sends "Implement the plan." in the mode `default`. A text goes in as a prompt in plan mode, and "No" sends nothing.
- MCP forms: Codex sorts a form's fields by name. It asks before an MCP tool runs with a form without fields, in the mode `auto`, which the form shows as Accept or Decline. In `full-access`, Codex declines a form itself and never asks (S6.4, live).
- Sub-agents' requests: declined. A sub-agent's request waits for an answer that no form gives.
- Model: an unknown model is taken by `set`, and the next turn fails with a note, such as "the turn failed: unknown provider for model gpt-6-nonexistent". A switch to `gpt-6-astra` worked.
- Permission modes: each turn carries the mode's `approvalPolicy` and `sandboxPolicy`. In `auto`, a file in the agent's folder needed no approval, and a command outside it asked. An agent started without a mode keeps the thread's own policy from `config.toml`.
- How full the context is: from each turn's last token count. After `/compact`, the record shows the count of the compaction's own request until the next turn, since Codex sends no count after it.
- Rewind: Codex writes a new rollout `<thread>_<suffix>.jsonl`, and the model no longer knew the dropped turn. Codex rewinds only threads that Codex 0.147 or later wrote. A rewind of an older thread fails with a note.
- Switch: the runner stops the app-server and starts a new one on the other thread. The old one's exit closes nothing.
