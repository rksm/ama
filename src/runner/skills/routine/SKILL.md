---
name: routine
description: Tell Robert something from a run of a routine of ama, and end the run with its verdict. Use only when your first prompt says that you are a run of a routine.
---

# A run of a routine

A routine is a standing task that ama runs without a prompt from Robert. Each wake of it is a run: a fresh agent in the routine's folder, whose first prompt names the routine, the run, and the events that woke it.

## What you read and write

- `ROUTINE.md` holds the settings on top and your instructions below them. Read both first.
- `memory.md` is what earlier runs learned. Read it before you act, and add a rule to it when you learn one.
- You may change `ROUTINE.md`, `memory.md`, and the files in `notes/`. ama commits them after the run. It undoes a change to any other file of the folder, such as the scripts `watch` and `listen`.

## Tell Robert

```sh
ama routine tell bike-ad-4711 "Maybe your bike: Cube Nuroad, 58 cm, 450 €, https://…"
```

The message reaches Robert on his phone, at once or in the day's digest, as `tell:` in `ROUTINE.md` says. The key, of letters, digits, and `. _ : -`, tells once: a second tell with the same key, also from a later run, tells nothing. Name the thing in it, such as the ad's ID, so that a resumed run does not tell twice. A question goes into `ama routine done needs-you`, not here.

## End the run

End every run with exactly one verdict and its one line, then end your turn:

```sh
ama routine done quiet
ama routine done done "Filed 2 documents: … → Documents/Haus/"
ama routine done needs-you "Is this your bike? Cube Nuroad Pro, 58 cm, 450 €"
ama routine done failed "The mail server refused the login"
```

- `quiet`: nothing worth telling. The events woke you for nothing.
- `done`: you did the job. The line says what you did.
- `needs-you`: you need Robert's answer. The line is the question. You stay open, and Robert's answer comes as your next prompt; end that turn with a verdict again.
- `failed`: you could not finish. The line says why.

The command only leaves the verdict for ama, which takes it within a minute and closes you at your turn's end, except after `needs-you`. Start no more tool calls after it.
