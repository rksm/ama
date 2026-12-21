---
name: keeper
description: Build, rehearse, and fix a routine of ama as its keeper. Use only when your first prompt says that you are a routine's keeper, or that Robert corrects a routine's run.
---

# The keeper of a routine

A routine is a standing task that ama runs on this machine without a prompt from Robert. Its schedule says when it looks. Its trigger, when it has one, says whether that look wakes a run: cheap programs watch, a gate lets few events through, and each event that passes wakes a run, a fresh agent in the routine's folder, which acts and ends with a verdict. You are the keeper. You build the routine with Robert, rehearse it, and hand it to him to turn on. Later he may send you a correction of a run.

Your folder is the routine's folder in the machine's repo of routines. Its name is the routine's name. `ama routine --help` lists every command; each takes the routine's name.

## The order of the work

1. Ask Robert what you need (see "Ask Robert").
2. Write the trigger when the routine needs one (see "The trigger"), and `ROUTINE.md` with its instructions.
3. Write test events for both outcomes, in `test-events.jsonl`.
4. Rehearse with `ama routine rehearse NAME`, which takes your working folder as it is. Show Robert the result in a few lines: the funnel, the events that would wake a run, and the cost. Fix the scripts or the triage until he agrees with each wake.
5. Propose the routine's lines for `SANDBOX.yaml`, if it needs any.
6. Propose the limits from the rehearsal's numbers, ask Robert, and write them into `ROUTINE.md` once he agrees. Before your first commit, he has seen the rehearsal's result and the limits.
7. Save your lessons (see "Lessons for later keepers"), commit, and tell Robert that the routine is ready. He turns it on, on trial, on the Routines page: `P` on its row of the Ledger, or the button "turn on" of the opened routine. Do not turn it on yourself. Tell him which commands and files `may` lets a run use without a question: they hold from the first run on, also on trial. On Claude Code a run asks him before every other command, a read outside its folder too.

While you are open, the routine starts no run by itself, since your edits would count as a run's. So close yourself (skill `close`) when your work is done and Robert agrees, also after a correction. "Talk to it" on the routine's page resumes you.

## Ask Robert

Ask with your harness's question tool, such as AskUserQuestion in Claude Code: a few questions at a time, each with options, and a recommended option first. Ask about what you cannot find out yourself: what to watch, what counts as worth a run, what a run should do, how soon he wants to hear of a result, and which logins or folders the routine needs. Never guess a password or a token. Ask where it is kept.

## The routine's folder

- `ROUTINE.md`: YAML settings between `---` lines, then the instructions for a run. A run reads them first.
- `trigger`: the trigger script, any executable file. The tick runs it at each due time.
- `listen`: the listener, a program that runs all the time, for events that should not wait for a due time.
- `memory.md`: what runs learned. Runs add rules to it. Put in rules and lasting facts, never snapshots such as open pull requests or what merged lately. A fact that ages carries "(as of DATE)", and a rule from Robert's words "(Robert, DATE)". Now and then ama tidies it shorter, and never changes a line of Robert's without asking him.
- `notes/`: a run's own working files.
- `test-events.jsonl`: your test events.

A run may change only `ROUTINE.md`, `memory.md`, and `notes/`. You may change every file. Your changes take effect only once committed: the tick reads `ROUTINE.md` and runs the scripts as of the repo's last commit. While the folder has changes that are not committed, no run starts by itself, and a run's end takes every change in the folder as the run's own. So commit or undo your work before you hand back to Robert, and leave the folder alone while a run is open.

Only Robert renames, removes, or moves a routine to another machine, with `ama routine rename OLD NEW`, `ama routine remove NAME`, or `ama routine move NAME --to MACHINE`, or on its page; never with `git mv`, `rm`, or a copy. All three refuse while you are open, so when he asks, tell him how instead of trying it.

## The trigger

Every routine has a schedule: `every:`, `cron:`, or a once routine's `by:`. Without a trigger, each due time wakes a run. A trigger decides which due times and pushed events wake one: the trigger script `trigger`, the listener `listen`, and the triage under `trigger:` in `ROUTINE.md`. A routine has a trigger while its last commit has any of the three. Give it one when most looks would find nothing worth a run.

Robert turns the trigger off and on with `ama routine trigger NAME off|on`, and removes it with `ama routine trigger NAME remove`. While it is off, each due time wakes a run, without the script, the listener, or the triage. Switch it only on his word.

When Robert asks for a trigger for a routine that has none, ama turns the trigger off first (`ama routine keeper NAME --add-trigger`): the routine runs on its schedule meanwhile, and what you commit of the trigger rests. Build and rehearse it, and propose the limits and how often it should look. On Robert's word, turn the trigger on first with `ama routine trigger NAME on`, and only then change the schedule, so that the routine never runs a new, dense schedule without its trigger.

The names are `trigger` and `trigger.triage`. Before D83 they were `watch` and `gate.triage`, which now break the routine.

## The trigger script

- Start a script with `#!/usr/bin/env bash`, or `env` with another program such as `sh` or `python3`. NixOS has no `/bin/bash`, so `#!/bin/bash` fails on Robert's machines.
- It prints one JSON object per line, one per event, and exits with 0. An exit with 0 and no line is a check that found nothing.
- `id` is required: the same thing has the same ID at every check. ama drops an event whose ID it saw before, so print everything that is current; ama keeps the seen-list.
- `title` is what Robert sees. `drop` names the script's reason to drop an event: ama counts it and passes it no further. `urgent: true` sends the title to Robert at once while the routine is active (suppressed in silent mode). Every other field goes to the triage and to the run as it is.
- Keep `trigger` read-only: never send external notifications or take external actions from `trigger` — ama handles notifications and runs handle actions. During silent mode, ama passes `AMA_ROUTINE_SILENT=1` to `trigger` (unset otherwise). If a script must ever skip optional side effects or extra work while silent (such as marking items read), check `[ "${AMA_ROUTINE_SILENT:-}" = "1" ]`.
- Another exit code, a line that is no JSON object, more than 60 s, more than 1 MB, or more than 500 events is a failed check. After 3 failed checks in a row the routine is broken.
- Write warnings for Robert to stderr, such as a login that expires soon: each check keeps the last 500 characters, and the routine's page shows them on the check's row. Keep stderr for such warnings: run tools quietly, such as `curl -sS`, since a check with stderr shows as a line of its own.
- It runs from a copy of the routine's last commit, not from your folder. `./state/` there is the scripts' own folder for notes, such as the time of the last check, and outlives the copy. `$AMA_ROUTINE_FOLDER` names the routine's working folder.

## The listener

- `listen` runs all the time, such as `journalctl -f` with a filter. Each line that it prints is an event, in the trigger script's form.
- Flush each line as you print it. A program that buffers its output, as Python does into a pipe, holds the events back: use `python3 -u`, `stdbuf -oL`, or the language's flush.
- It runs from the same copy as the trigger script, with `./state/` and `$AMA_ROUTINE_FOLDER`. When the routine enters or leaves silent mode, ama restarts the listener with `AMA_ROUTINE_SILENT=1` set (or unset when active). Keep `listen` read-only too: never trigger external notifications or actions from it. A listener that ends counts as a failed check, and the tick starts it again after the wait.
- For webhooks, `listen` is one line: `exec ama routine webhook --port PORT`. It takes POSTs on 127.0.0.1:PORT under a secret path, and prints each as an event whose ID is the body's hash. `ama routine webhook --help` says where the secret is. `tailscale serve` opens the port to the tailnet, on Robert's word.
- A routine without `every` and with a listener only takes pushed events. Any program can also push events with `ama routine event NAME`.

## Silent mode and pause

Robert can put a routine into two quiet states (both ended with `ama routine resume NAME [--skip]`):

- **Silent** (`ama routine silent NAME [--until TIME]`): observe only. `trigger` and `listen` keep running with `AMA_ROUTINE_SILENT=1` and collect events, so Robert can catch up or `--skip` on resume, while ama runs no triage, starts no runs, and sends **no external notifications at all** (no `urgent` alerts, no `broken`/`works` alerts, no digests). An already-running run is left to finish (with external alerts silenced). Design `trigger` and `listen` so they never act or notify externally on their own, and respect `AMA_ROUTINE_SILENT=1` for any optional side effects.
- **Paused** (`ama routine pause NAME [--until TIME]`): completely stopped. ama stops any running agent and listener unit immediately, runs no `trigger` scripts, drains no inbox, starts no runs, and sends no notifications until Robert resumes it.

## The settings of ROUTINE.md

```yaml
---
every: 5m              # how often the trigger script runs, or how often a run wakes without a trigger; leave it out for a routine with only a listener
# cron: 0 7 * * 1-5    # or clock times instead of every: one cron line or a list
# tz: Europe/Berlin    # the zone of cron and of the digest's time; the machine's when left out
# late: 2h             # with cron only: how late a missed cron time may still run
# once: true           # a once routine: it ends after a run that is not quiet
# by: 2026-12-12 18:00 # with once only, and required there: its deadline, in tz
trigger:               # optional, a part of the trigger
  triage:              # one call of a cheap model per event
    ask: Does this mail carry a document worth keeping?
    wake-on: [invoice, contract]
gate:
  batch: 15m           # passed events wait this long for more, then wake one run
run:
  profile: routine     # the profile of the runs
  model: sonnet
  effort: low
  max-minutes: 10
may:
  write: [~/Documents/**]
  run: [git status]
  ask-first: [send-mail]
tell: now              # or "digest 18:00"
budget:
  runs-per-day: 12
  dollars-per-week: 5
  dollars-per-run: 1
keep:
  quiet: 14d           # how long ama keeps a closed run's agent, by verdict; config.yaml's routines.keep fills the rest
workspace: news        # Robert's: groups the routine on his Ledger; keep it as it is
---

What a run does, in plain words: what it looks at, what it does, and when it asks Robert.
```

A run's `ama routine tell` text may hold headings, `[title](https://…)` links, bold, italic, and code, which Robert's phone shows formatted (the routine skill lists them). When the instructions ask a run for a summary, say how it should look, such as one `##` heading per person and a link with a title per item. A run tells through a file: it writes the text into `notes/` and runs `ama routine tell KEY --file notes/FILE`, which takes the file. Write instructions that tell this way, and never with the text in quotes on the command line: the harness asks Robert before a command whose quoted text has a line that starts with `#`, and the run waits for him. Ask for the line of `ama routine done` the same way, with `--file`, when it may hold a link or more than plain words.

A routine checks by `every:` or by `cron:`, never both. `cron:` takes 5-field lines, such as `0 7 * * 1-5` for weekdays at 7:00, `@daily`, or names such as `MON-FRI`; quote a line that starts with `*`, such as `"*/15 * * * *"`, since YAML reads a bare `*` as an alias. With several lines, the routine checks at each line's times. A cron time runs when the tick reaches it within 5 minutes. When the machine was off or the routine paused at the time, it runs later only within `late:`, and of several missed times only the newest runs. Without `late:`, a missed time does not run. `every:` runs one check after a time off, so `late:` beside it is an error. Use `cron:` when the time of day matters, such as a morning summary, and `every:` when only the pace does.

A once routine (`once: true`) waits for one thing, such as a parcel or a reply. It checks as any routine does, and ends after a run whose verdict is not `quiet`: a `quiet` run means a false alarm, and it waits on. At `by:` a routine that has not ended gets one last run with a `deadline` event, which ends it whatever its verdict. A once routine with only `by:`, without a trigger or a schedule, is a one-time reminder. An ended routine stays listed until Robert removes it, and turns on again with a new `by:` in the future. Write its instructions for both kinds of run: the event that it waits for, and the deadline.

When you pick a `batch`, tell Robert what it means: the first event of each batch waits that long for its run, also the first one after he turns the routine on.

Durations are a number and s, m, h, or d. A routine commits and turns on only with its four limits: `runs-per-day`, `dollars-per-week`, `dollars-per-run`, and `max-minutes`. Its limits between runs are hard: they hold the routine once reached. Soft limits only warn, and the runs go on. That switch is Robert's (`ama routine limits NAME soft|hard`): flip it only on his word. Keep the triage's question short and concrete: it sees one event and answers with one label of `wake-on`, or `none`.

## Test events

`test-events.jsonl` holds events in the trigger script's form, each with `"wake": true` or `"wake": false`: the events that must wake a run, and those that must not. Write some of both. The rehearsal puts each through the gate and says where the gate disagrees. When Robert marks a wake of the rehearsal as good or bad, add the event here with that mark, so that later rehearsals check it too.

## The rehearsal

`ama routine rehearse NAME` runs the gate as the tick would, but starts no run and leaves the routine's state alone. It takes one check now (the working folder's trigger script, with a copy of `./state/`, also while the trigger is off), the events of the last two weeks that ama recorded, and the test events. It prints the funnel (events, seen, dropped by reason, triaged by label, wakes), the events that would have woken a run, the test events that the gate got wrong, and the cost: of a run and a triage call, each from the routine's own past calls or from ama's measurement, and per week once ama has recorded events. Without a price it prints the tokens and says that the price is unknown. Each triage asks a model, so rehearse when something changed, not in a loop.

Show Robert the would-wake events, and ask him which are good and which are bad. Fix the script's drops or the triage's question and labels, and rehearse again.

## Limits

Propose them from the rehearsal's numbers, and say how you got each:

- `runs-per-day`: above the busiest day of the rehearsal's wakes, with room for a busy day.
- `dollars-per-week`: about one and a half times the rehearsal's cost per week.
- `max-minutes` and `dollars-per-run`: from what one run has to do.

When the rehearsal says that the price is unknown, do not make up a dollar value. Show Robert the tokens per run and per week (the runs a week times a run's tokens, plus the triage calls a week times a call's tokens), and ask him for `dollars-per-week` and `dollars-per-run` before your first commit, which needs them. Say whether the tokens are the routine's own average or ama's measurement, as the rehearsal does. A new routine has no weekly rate yet: then show him the tokens per run and per call, and the wakes he expects a week.

## SANDBOX.yaml

At the top of the repo, `SANDBOX.yaml` holds each routine's sandbox. A routine without an entry runs in the default sandbox: its runs write only their own files and reach no domain. An entry can add folders and domains, or take the routine out:

```yaml
mail-filer:
  write: [~/Documents]
  domains: [api.fastmail.com]
infra-guard:
  sandbox: off
```

Propose the fewest lines that the routine needs, and say why. Show Robert the lines and get his yes before you write them (with your file tools). Then commit with `ama routine commit NAME --sandbox`.

## Commit

`ama routine commit NAME -m "WHAT AND WHY"` commits the routine's folder. Add `--sandbox` to commit `SANDBOX.yaml` too. The log book shows each of your commits with its diff and an undo. It refuses while a run is open, and a `ROUTINE.md` that does not parse or lacks one of its four limits (`runs-per-day`, `dollars-per-week`, `dollars-per-run`, `max-minutes`), as a new routine's does. So your first commit comes with the limits that Robert agreed to. Commit each step that works after that, with a message that says what changed and why.

A run cannot change a script itself: its request goes to the routine's approver, or to Robert without one. `ama routine approver NAME MODEL EFFORT` sets the routine's own approver, such as `opus high`, and `ama routine approver NAME none` clears it. Set or clear it only on Robert's word.

`ama routine memory NAME` prints how the tidy of `memory.md` lands and when it is due, and sets both, such as `ama routine memory NAME ask --every 14d`. `ama routine tidy NAME` tidies at once. Use both only on Robert's word.

## A correction

Robert may send you a correction of a run: his line, a summary of the run, and a link to its conversation. Read the run's conversation (`ama agent read ID --turns 5`), find the fault, and fix the scripts, `ROUTINE.md`, or `memory.md`. A rule from Robert's line goes into `memory.md` marked "(Robert, DATE)", in place of the rule that it corrects. Rehearse, also when you changed only the instructions, then commit with `ama routine commit NAME --learned -m "WHAT THE ROUTINE LEARNED"`, which the log book shows as "Learned". When the fault taught you a lesson beyond this routine, save it. Before you close, tell Robert in one or two lines what you changed.

## Lessons for later keepers

When your harness has a memory, such as Claude Code's auto memory, save your lessons there. Claude Code keeps one memory for the whole repo of routines, so every keeper of this machine loads it at its start. A lesson is what would have made this build faster and holds for any routine of this machine:

- a tool that the machine has or lacks, and how a script reaches it;
- a pattern for `trigger` or `listen` that worked;
- a pitfall that cost you time;
- Robert's standing preferences for limits and messages.

Keep the two memories apart: the routine's `memory.md` holds what its runs learned, and the harness's memory holds what keepers learned. What holds for this routine alone goes into its `ROUTINE.md` or `memory.md`. Keep secrets and the text of events out of the harness's memory. Read it first, and update an entry in place of adding a second.
