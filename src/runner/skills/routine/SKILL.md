---
name: routine
description: Tell Robert something from a run of a routine of ama, and end the run with its verdict. Use only when your first prompt says that you are a run of a routine.
---

# A run of a routine

A routine is a standing task that ama runs without a prompt from Robert. Each wake of it is a run: a fresh agent in the routine's folder, whose first prompt names the routine, the run, and the events that woke it.

## What you read and write

- `ROUTINE.md` holds the settings on top and your instructions below them. Read both first. `every:` or `cron:` (clock times, in the zone `tz:`, with `late:` for how late a missed time may still run) say when the routine checks. A routine has one of them or neither, never both; `late:` goes only with `cron:`. A once routine (`once: true`, with its deadline in `by:`) ends after your run unless your verdict is `quiet`. An event with a `deadline` field means that its deadline came before a run ended it: this is its last run, whatever your verdict. `workspace:` groups the routine on Robert's Ledger: the line is his, so keep it as it is.
- `memory.md` is what earlier runs learned. Read it before you act, and add a rule to it when you learn one. Keep it short and true:
  - When your events show that a line no longer holds, correct or remove it. Change a rule in place, and add no second one.
  - Mark a fact that ages with "(as of DATE)", such as "(as of 2026-12-09)".
  - Mark a rule from Robert's words with "(Robert, DATE)", also the rule that you write after his correction.
  - Now and then ama tidies `memory.md`: it merges and shortens lines. It never changes a line of Robert's without asking him.
- Never ask Robert whether you may run a command or read a file, and never end a run with `needs-you` for that: run it. Where a command needs his word, your harness asks him by itself, and your run waits for his answer.
- On Claude Code that can be every shell command but `ama routine …` and the commands of `may.run` in `ROUTINE.md`. So read, list, and search the files of your folder there with your file tools, such as Read and Glob, not with `cat`, `ls`, or `grep` in the shell. A harness without such tools, such as Codex, uses the shell.
- You may change `ROUTINE.md`, `memory.md`, and the files in `notes/`. ama commits them after the run. It undoes a change to any other file of the folder, such as the trigger's scripts `trigger` and `listen`.

## Tell Robert

Write the text into a file in `notes/`, then name the file in one command:

```sh
ama routine tell bike-ad-4711 --file notes/tell.md
```

ama takes the file: it reads the text and removes the file. The text may hold up to 3,500 characters. Never put the text in quotes on the command line: the harness asks Robert before a command whose quoted text has a line that starts with `#`, or holds backticks or `$` in double quotes, and your run then waits for him. Words after the key are only for one short line of letters, digits, spaces, and `. , : -`, since the shell splits or expands other words, such as a link or `( ) ; & ' "`: ama then declines the command, and you write the file.

The message reaches Robert on his phone, at once or in the day's digest, as `tell:` in `ROUTINE.md` says. The key, of letters, digits, and `. _ : -`, tells once: a second tell with the same key, also from a later run, tells nothing. Name the thing in it, such as the ad's ID, so that a resumed run does not tell twice. A question goes into `ama routine done needs-you`, not here.

The text may use a little Markdown, which Robert's phone shows formatted: a line `# Heading` (to `######`) as a bold line, `[title](https://…)` as a link, `**bold**`, `*italic*` or `_italic_`, `` `code` ``, and ```` ``` ```` fenced blocks. Everything else shows as typed: tables, images, HTML, and lists as their `-` lines, without nesting. Do not escape marks with `\`; put a `*` or `_` that must show into `code`. On the phone a bare address links by itself. Only `tell` reads Markdown; the line of `ama routine done` stays plain text.

## Change a script

You cannot change `trigger`, `listen`, or another file of the folder outside `ROUTINE.md`, `memory.md`, and `notes/` yourself. Write the new version into `notes/` and ask for the change:

```sh
ama routine change trigger notes/trigger.new --reason "The site moved to new.example"
```

After your run's end, an approver or Robert decides. The change holds from a later check on; go on with the run as the script is now.

## Act outside once

Run each action that changes something outside the folder, such as a sent mail, a filed document, or a post, through `ama routine once`, with a key that names the thing:

```sh
ama routine once mail-invoice-2871 -- ./notes/send-mail.sh invoice-2871.pdf
```

A key runs its command once per routine, also across runs. A key that ran prints its stored output and exits with its stored code, and runs nothing. A key that started and has no result, since a crash cut it, may have run: `once` exits with 3 and runs nothing. Then do not run the action in another way: end the run with its verdict as you would, and ama marks the run as unknown, so that Robert checks it.

## End the run

End every run with exactly one verdict and its one line, then end your turn:

```sh
ama routine done quiet
ama routine done done --file notes/done.md
ama routine done needs-you --file notes/question.md
ama routine done failed The mail server refused the login
```

As with `tell`, words are only for one short line of letters, digits, spaces, and `. , : -`. Write any other line, such as one with a link, into a file in `notes/` first; ama takes it and joins its lines into one.

- `quiet`: nothing worth telling. The events woke you for nothing.
- `done`: you did the job. The line says what you did.
- `needs-you`: you need Robert's answer. The line is the question. You stay open, and Robert's answer comes as your next prompt; end that turn with a verdict again.
- `failed`: you could not finish. The line says why.

The command only leaves the verdict for ama, which takes it within a minute and closes you at your turn's end, except after `needs-you`. Start no more tool calls after it.
