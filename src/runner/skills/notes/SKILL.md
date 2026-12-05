---
name: notes
description: Read and write Robert's notes on the all-my-agents dashboard with `ama notes`. Use when Robert asks you to take a note, to note something down, or to read, update, label, or finish a note, and when he gives you a note link (ama:note:ID).
---

# Robert's notes

You run as an agent of all-my-agents (`ama`). Robert keeps notes on the dashboard: Markdown notes beside the conversations and on its notes page. Each note can name its sources, the conversations or blocks of conversations that it comes from. `ama notes` reads and writes them over the HTTP API of the dashboard on your machine. Where no dashboard runs, it cannot connect: then tell Robert that you cannot reach his notes from this machine.

Write a note only when Robert asks for one. Never take notes on your own.

## Read notes

```bash
ama notes list                  # the active notes, newest change first, with IDs
ama notes list --here           # the notes on your own conversation
ama notes list --label relay --state all --search "token"
ama notes show ID               # one note with its link, sources, and text
ama notes show ama:note:ID      # the same, by its note link
```

A note link, as `[Relay plan](ama:note:relay-plan-wen8j)`, names one of Robert's notes. Every command takes a note link where it takes an ID. When Robert gives you a note link, read the note with `ama notes show`.

`--state` takes `active` (the default), `done`, or `all`. `--label` takes labels as the overview does: `a,b` needs both, `!a` lacks `a`, and `none` has no label.

## Write notes

```bash
ama notes add --title "Relay plan" --here --body "The relay waits for the token."
ama notes add --title "Findings" --here --body-file findings.md
ama notes add --title "Next week" --section "Ideas" --body "- [ ] try the relay"
ama notes append ID --here --text "One more point."
ama notes edit ID --title "Better title"
ama notes edit ID --body-file new.md
ama notes label ID add relay
ama notes done ID
ama notes reopen ID
ama notes delete ID
```

- A note is Markdown. Its first line `# Title` names it; `--title` writes that line for you. Use task lines (`- [ ] step`) for steps that Robert can tick off.
- Link a note that you name, in a reply or in another note, as `[its title](ama:note:ID)`: the dashboard opens the note on a click. `ama notes show` prints the link.
- `--here` names your own conversation as the note's source, so the dashboard lists the note with your conversation: in its list of notes (`C-c n l`) and on the notes page. `--source LINK` names another one, as an agent link: `ama:storm:quiet-otter-k7m2x`, or a block of its conversation.
- The notes page groups the notes in sections. A note's section is the one that `--section NAME` names, a section that Robert named on the page, or else its first source's conversation. Name a section only when Robert asks for it or names it.
- Prefer `append` to add to a note: it keeps what Robert wrote. `edit` replaces the whole text, and it fails with exit code 1 when the note changed while it ran. Then show the note again and redo the edit.
- `--body-file -` and `--file -` read the text from stdin.
- Use labels as Robert does: only the labels that he named, or those that his other notes and agents use for the same topic. A label holds 1 to 30 lowercase letters, digits, `-`, or `_`.
- Delete a note only when Robert asks you to.
- `--format json` prints the server's answer as JSON, also with each note's `id`, `rev`, `labels`, `done`, `section`, and `sources`.
