---
name: spawn
description: Start another agent with ama and give it a task. Use when the user, or the task that you got, asks to spawn, delegate to, or start another agent, a worker, a reviewer, or a sub-agent, with or without a model and an effort.
argument-hint: "[model] [effort] [task]"
---

# Spawn an agent

You run as an agent of all-my-agents (`ama`). You can start other agents, give them tasks, and read their replies. Each one runs in a runner of its own, and the dashboard shows it. The steps are the same in Claude Code, Codex, Pi, and Antigravity.

You are the **caller**, and the agent that you start is the **worker**. Run these steps yourself, with your shell tool. Do not use a built-in subagent in their place. If a step fails, report the failure. Do not do the worker's task yourself, and do not switch to another model without a word.

Spawn only when the user or your task asks for another agent. A worker starts no agents of its own unless its prompt says so.

`ama agent --help` prints every command with its options.

## 1. Pick the model and the effort

The request may name a model and an effort, as in "spawn opus high" or "spawn gpt-6-luna, low, to review the diff".

Each program has a profile of its name, and runs its own models. Your own program is the `harness` in your record, which `ama agent get "$AMA_AGENT"` prints.

| Program | `--profile` | Its models |
|---|---|---|
| Claude Code | `claude` | Claude models, such as `opus`, `sonnet`, `haiku`, `fable`, or `claude-…` |
| Codex | `codex` | OpenAI models, such as `gpt-…` |
| Pi | `pi` | Models as `provider/model` |
| Antigravity | `antigravity` | Gemini models, such as `gemini-3.8-flash` or `gemini-4-hydrogen`, with an effort that `agy models` offers for the model, such as `high` |

Pass `--profile` only for another program than your own. Without it, the worker keeps your profile, such as your account, and your permission mode.

- **The request names no model and no program:** leave `--profile`, `--model`, and `--effort` out. The worker then runs as you do, also with your model and your effort.
- **It names a model of your own program:** pass the model with `--model`, as the user named it, and no `--profile`.
- **It names a model of another program:** pass the model with `--model`, and that program's profile with `--profile`.
- **It names only another program,** such as "spawn a Codex agent": pass that program's profile, without `--model`.
- **It names an effort:** pass it with `--effort`. A named model without an effort runs with that model's own default, not with yours.
- **When quota is tight:** if the user named no model or effort, you may pick a cheaper model, lower `--effort`, or another pool with more headroom (see the `quota` skill), and report what you chose. Never override a model or effort that the user explicitly named.

The user's `config.yaml` can hold more profiles, such as a second account. Use one when the user names it.

## 2. Write the prompt

The worker knows nothing of your conversation. It has its own instructions, skills, and tools, and it reads the same files as you. So the prompt holds everything that it needs:

- the goal, the scope, and what counts as done
- the folder to work in, the files to read, and the user's decisions, each as settled or as tentative as the user made it
- what it may change, and what it must leave alone: "Do not edit files" for a task that only reads
- the checks to run, and what to report in its reply

For code, describe the behavior and its limits, not the code. Give workers that run side by side separate files to change, or a git worktree each.

## 3. Start the worker

```bash
ama agent start --id 'ID' --name 'TASK NAME' [--profile PROFILE] [--model MODEL] [--effort EFFORT] [--folder DIR]
```

- Pick the ID: up to 32 lowercase letters, digits, and hyphens, new in your session, such as `review-login-1`.
- The command waits until the worker's program runs, which can take two minutes, and prints the worker's record as JSON. Check that `model` and `effort` are what you asked for. When a quota snapshot is available, `ama agent start` also prints a one-line quota summary for the worker's model to stderr.
- If your shell tool's time limit ends the command first, run it again with the same ID. It then starts nothing new and prints the worker that exists.
- Without `--folder`, the worker starts in your folder.
- The worker joins your workspace and names you as its parent, so the dashboard lists it as your sub-agent, with the label `worker`.
- **Standalone:** when the user asks for a standalone or independent agent, which they follow themselves, add `--standalone`. Step 1 holds for it too, and it joins your workspace, but the dashboard lists it as an agent of its own. Send its task as in step 4, check with `ama agent get 'ID'` that the prompt arrived, and report its name and ID. Then you are done: skip steps 5 and 6, and leave it open, unless the user asks for a part of them, such as a report when it finishes.
- With `--machine LABEL`, the worker starts on that machine of `config.yaml`. Give it `--profile`, `--folder`, and `--workspace` there, and add `--machine LABEL` to each later command.
- Whenever you name the worker to the user, link it with its ID, as in [the reviewer](ama:review-login-1) (or [the reviewer](ama:LABEL:review-login-1) on another machine). The dashboard opens the worker's conversation from the link, both while it runs and after you close it.

## 4. Send the task

```bash
ama agent prompt 'ID' <<'PROMPT'
Goal: …
…
Reply with …
PROMPT
```

A quoted heredoc passes quotes, backticks, and `$` as they are. Send each prompt once. If the command fails, look at `ama agent get 'ID'` first: a prompt in `queue`, or the `activity` `working`, means that it arrived.

Send every task of a parallel run before you wait on one.

### Queued prompts and `--steer`

- `ama agent prompt 'ID'` puts the message into the agent's queue. A busy agent sees it only when its current turn ends, which can take a long time.
- `ama agent prompt --steer 'ID'` puts the message into the running turn at once, and starts a turn on an idle agent. Use `--steer` for an urgent message: a blocker, a changed commit or pull request that the agent needs now, or a course correction. Send routine updates without it.
- When you ask a worker to send you messages, tell it the same.
- `ama agent steer-queue 'ID'` steers all prompts that wait in a working agent's queue into its running turn, in order, except the held ones.

## 5. Wait, read, and answer

```bash
ama agent wait 'ID' --timeout 60
ama agent read 'ID'
```

- `wait` ends with code 3 when the time ran out and the worker still works. Wait again. `read` shows the running turn's progress notes meanwhile. A wait is no reason to write to the user: tell them of a worker only what your instructions on messages call for, such as a decision that they need to make, a blocker, a finding that changes the plan, or a finished milestone.
- `wait` ends with code 0 and prints the record when the turn is over (`activity` is `idle`, `queue` is empty, and `background` lists no task), when the worker waits on a request (`requests` holds one), or when it closed (`closed` says why).
- A worker can leave tasks in the background, such as a shell or an agent of its own. The end of each one starts a turn of its own, so `wait` waits for them too. When `wait` ends with code 3 while `activity` is `idle` and `background` lists tasks, read the reply: the worker may have left a task running for good, such as a server.
- `read` prints the newest turn's final reply. `--turns 3` adds the turns before it.
- A request shows after the reply in `read`, with its options numbered. Answer it with `ama agent answer 'ID' 2`, or with a text. Answer from what you know and may decide. Ask the user for the rest.
- A worker's message without `--steer` waits in your queue. About 30 seconds after it came, ama tells you in your running turn, either with a notice that starts with `ama:` and names the senders, or with the messages themselves. Finish your current step first, then decide whether to read them (`ama agent steer-queue 'YOUR-ID'`) or to go on. When your turn ends, all messages that still wait arrive as one prompt. Each message of an agent starts with a line that names its sender, with its machine when that is another, and the time it was sent. Text without such a line comes first: it is Robert's, or ama's own, such as a fired wait. So do not wait for a long time in one turn, such as in a loop of `sleep` or `ama agent wait`: the workers' messages pile up there unread. For a long wait, start a background task that ends when the workers finish, such as `ama watch MACHINE:ID…` in Claude Code's Monitor or `ama agent wait 'ID'` in a background shell, and end your turn. A message to an idle agent starts its turn about 30 seconds after it came (config.yaml's `message-hold`), together with the messages that came meanwhile; with `--steer`, or with Robert's prompt, at once. The end of a background task starts a turn at once. Between turns, `ama agent read 'ID'` shows how a worker gets on.
- `ama agent stop 'ID'` ends a worker's running turn.
- `ama agent side 'ID' QUESTION` asks a read-only side question (`/btw`) about the worker's conversation, also during a turn, without changing its transcript, files, or last activity. Add `--history FILE` (JSON `[{"question": Q, "response": A}]`) for follow-ups.

## 6. Follow up, check, and close

- Send a follow-up to the same worker, as in step 4, with only what is new.
- Check the worker's result before you pass it on: read the files that it changed, and run the checks that matter. Say what you checked and what you did not.
- After you checked its work, close it: `ama agent close 'ID'`. Its record and links to its conversation stay valid until forgotten, and `ama agent resume 'ID'` brings it back with its conversation.
- Leave it open when the user asks, or when a problem remains. Then report its ID.

Close only workers that you started. Never close, stop, or restart another agent of the user's.
