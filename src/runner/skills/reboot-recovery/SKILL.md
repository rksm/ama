---
name: reboot-recovery
description: Audit and safely resume ama agents after a machine reboot: mid-turn cutoffs, killed background monitors, held queues, failed restores, /tmp persistence, remote side effects, and bottom-up wake-up.
---

# Post-reboot recovery

After a machine reboots, `ama` restores open agents as `activity: "idle"`. Dashboard status alone hides mid-turn cutoffs, killed background watches, and held queued prompts, and `ama agents` hides subagents. Follow this workflow in order until every agent is accounted for.

## 1. Scan the full session (including subagents)

Run the read-only audit command on the rebooted machine (`--machine LABEL` for a remote machine):

```sh
ama agent interrupted [--machine LABEL]
# Structured output for scripting / parent-child inspection:
ama agent interrupted [--machine LABEL] --format json
```

It checks boot time, `/tmp` persistence, failed user units, unreadable `agent.json` records, agents closed since just before boot (including any that failed to resume), all live agents **including subagents**, transcript tails across harnesses, held queues, missing `cwd`s, `/tmp/*` working paths, and `runner.log` errors, and outputs a bottom-up `resumeOrder`.

If a machine runs an older `ama` without `ama agent interrupted`, run the manual equivalents:
- Boot time and failed units: `who -b` / `uptime`, `systemctl --user --failed --no-legend` (Linux) or `launchctl list` (macOS).
- Full agent list including subagents: `ama agent list` (use this instead of `ama agents`, which hides subagents).
- Recent closes / failed restores: `ama agent closed --since <10min-before-boot>` plus checking `unreadable` in `ama agent list`.
- `/tmp` persistence: `findmnt -n -o FSTYPE /tmp` or `df -hT /tmp` (`tmpfs`/`ramfs` or macOS `/private/tmp` clears on reboot).

Completion check: you know the total live count (with subagents), unreadable/failed-to-resume count, and every candidate interrupted agent.

## 2. Verify all four interruption signals

Inspect borderline candidates with `ama agent get ID`, `ama agent read ID`, and `ama agent log ID` (add `--machine LABEL` for another machine). Account for every one of these signals:

1. **Mid-turn cutoffs** (idle agent whose last turn never finished):
   - **Claude**: transcript ends on `tool_use` without a `tool_result`, on `tool_result` without a following assistant reply, or on Claude's resume-injected `[Tool call interrupted: ...]` marker. Ignore trailing bookkeeping lines (`cost-state`, `tools-used`, `mode`, `permission-mode`, `atis-latch`, `ai-title`, `last-prompt`, `file-history-snapshot`, `pr-link`, `api-request-blob`, non-queued `attachment`, `queue-operation`).
   - **Antigravity**: last non-system step on the active branch of `transcript_full.jsonl` (or `transcript.jsonl`) is not a completed final `PLANNER_RESPONSE` without pending `tool_calls`, or ended on `ERROR_MESSAGE`.
   - **Codex**: rollout turn missing `event_msg` `task_complete`, unanswered `custom_tool_call`/`function_call`, or `turn_aborted`.
   - **Pi**: active branch leaf is not an assistant message with `stopReason: "stop"`.
2. **Killed background watches / monitors**:
   - **Claude**: `<task-notification>` with `<status>stopped</status>` appended at restore time — either a single `<task-id>` or `__orphan_summary__:shell`. Trace the task ID or `tool_use_id` back to the `Bash` (`run_in_background`) or `Monitor` call to name the exact watch that died.
   - **Antigravity**: `[Notice] All your subagents and background tasks have been stopped due to server restart` paired with an earlier background `run_command` / subagent that never finished. (Ignore the notice when no background task was running.)
3. **Held queued messages**:
   - `queue[].held == true` in `agent.json` (e.g., a worker progress update queued while a coordinator was cut off). Runners never auto-send `held` items; the prompt stays queued in the dashboard UI until cleared or taken out.
4. **Failed restores & runner errors**:
   - Agents still closed with `by: "shutdown"` from the previous boot, unreadable `agent.json`, failed user units, or post-boot errors in `runner.log`.

## 3. Check data loss and remote side effects

Before prompting any agent:
- Confirm whether `/tmp` survived reboot (`persistent` vs `tmpfs`/ephemeral) and check every missing `cwd` or missing `/tmp/*` working file from interrupted turns.
- Check interrupted tool calls for scripts targeting other hosts (e.g., `--remote`, `--pause-services`, remote benchmarks, SSH tunnels/daemons). A killed local runner can leave remote processes running or remote services paused; check and note them for the agent (or Robert) before restarting work.

## 4. Confirm, then resume bottom-up

- **Confirmation gate**: Clippy must ask Robert (with options) before prompting, resuming, or restarting any agent unless Robert already asked to resume them. Meta agents also follow their ground rules and only prompt agents Robert asked to recover.
- **Order**: prompt **bottom-up** — Tier 0 (standalone agents and leaf workers) first, then Tier 1+ (parents/coordinators) after their interrupted children have been prompted, so coordinators see woken children instead of stale idle state.
- **Prompt content**: send each agent one concise `ama agent prompt ID ...` (with `--machine LABEL` if remote) stating:
  1. That `<machine>` rebooted at `<time>`.
  2. Exactly what was interrupted (the tool call, background `Bash`/`Monitor` watch, or subagent).
  3. Whether its `/tmp` working files (and `cwd`) survived, plus any remote side-effect check needed.
  4. For parents/coordinators: which child workers were already prompted, and a summary of any `held` queued message (noting it still sits held in the UI).

## 5. Verify and report

Wait a few seconds, then check each prompted agent with `ama agent get ID` (or `ama agent list`) to verify it transitioned to `activity: "working"` or active `background` tasks (or answered cleanly).

Report to Robert with all five items:
1. **Totals**: agents scanned (including subagents), failed/unresumable/unreadable count, failed units.
2. **Data loss & side effects**: `/tmp` status, any missing `cwd` or irrevocable data loss, any remote side effects checked.
3. **Resumed agents**: grouped list (by tier or workspace) with clickable links `[name](ama:<machine>:<id>)`, what was interrupted, and verified post-prompt state (`working` / `background` / `idle`).
4. **Held queue items**: every agent that still has `held` prompts sitting in the UI.
5. **Skipped / needs input**: any agent left unprompted (e.g., missing `cwd`, unresumable, or waiting for Robert's decision).
