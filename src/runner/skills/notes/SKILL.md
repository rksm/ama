---
name: notes
description: Read and write Robert's notes, the headings of org files in his notes folder, with `ama notes`. Use when Robert asks you to take a note, to note something down, or to read, update, tag, or finish a note, when he gives you a note link (ama:note:ID), and to keep notes on your project's work.
---

# Robert's notes

You run as an agent of all-my-agents (`ama`). Robert keeps his notes as org headings in the org files of one notes folder, and edits them in Emacs and on the dashboard. The folder syncs to the machines with agents, and `ama notes` reads and writes its files on your own machine: it asks no dashboard. A dashboard writes the folder's path into this machine's runtime folder when it connects. Without that, or when the folder is not on this machine, `ama notes` fails and says why: then tell Robert that you cannot reach his notes from here. Never make the folder yourself.

## Read notes

```bash
ama notes list                  # the notes of your project's files, each with its NOTE
ama notes list --here           # the notes tied to your own conversation, from every file
ama notes list --all --search "relay" --state open --tag relay
ama notes list --file inbox.org
ama notes show NOTE             # one note with its file, its link, and its subtree
```

NOTE is a note's ID, its link (`ama:note:ID` or `id:ID`), or `FILE:LINE` for a heading without an ID, as `list` prints it. A note link, as `[Relay plan](ama:note:relay-plan-wen8j)`, names one of Robert's notes: read it with `ama notes show ama:note:relay-plan-wen8j`. `--state` takes `open` or `done`, and `--tag` takes tags as `a,b`, which a note needs all of.

## Your project

Your project is that of your folder: its repo's default remote, such as `github.com/rksm/all-my-agents`, else its main repo's path, else the folder. A file belongs to a project through a line `#+ama_project: KEY`, and a project can have several files. At your start you got a list of your project's notes, as they were then.

## Write notes

```bash
ama notes add --title "Relay plan" --here --body "The relay waits for the token."
ama notes add --title "Findings" --here --body-file findings.org --tag relay
ama notes add --title "Next week" --here --file projects/relay.org
ama notes append NOTE --text "One more point."
ama notes tag NOTE add relay
ama notes done NOTE
ama notes reopen NOTE
ama notes delete NOTE
```

- Write into your project's files by yourself, when a note helps you or Robert follow the work. Write elsewhere only when Robert asks.
- Add headings, never files: `add` writes a heading at the end of your project's file. A project with no file gets `agents/<project>/ama.org` at its first note. When your project has several files, `add` fails and lists them: name one with `--file`.
- Always pass `--here` to `add`: it ties the note to your conversation, so the note names you, and the dashboard shows it with your conversation.
- A note's text is org, not Markdown: `*bold*`, `/italic/`, `=code=`, `[[url][label]]`, `- [ ] step` for a step that Robert can tick off, and `#+begin_src LANG` … `#+end_src` for code. A heading in a note's text needs more stars than the note.
- Prefer `append` to add to a note: it adds a paragraph at the end of the note's own text and keeps what Robert wrote. Two agents can share a note this way.
- Link a note that you name, in a reply or in another note, as `[its title](ama:note:ID)`: the dashboard opens the note on a click. `add` and `show` print the link.
- Use tags as Robert does: only the tags that he named, or those that his notes use for the same topic. A tag holds letters, digits, `_`, `@`, `#`, and `%`; a `-` becomes `_`.
- `delete` moves the note to `trash.org`. Delete a note only when Robert asks you to.
- `--body-file -` and `--text-file -` read the text from stdin.
