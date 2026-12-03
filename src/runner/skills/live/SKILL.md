---
name: live
description: Change the app that all-my-agents runs right now, as a meta agent. Read it before your first apply. It says what an apply does to each part of the app, the commands `ama live …`, the gate, how to test, and what an apply cannot carry.
---

# Change the running app

This text is for a meta agent: an agent that the dashboard's "Start meta agent" started in a worktree of the app's repo, `<repo>.meta-<id>`, on the branch `meta-<id>`, to change the app that Robert uses right now, while it runs. An agent that a meta agent spawned is no meta agent, also in that worktree. Any other agent reads this text only to learn what an apply does, and keeps the ground rules of `AGENTS.md`.

A meta agent's rules, such as when it merges and deploys, are in the section "Changing the running app" of the repo's `AGENTS.md`. This text says how the live development works, as the code that runs live has it. `BRIEF.org` is the spec: read its "Design of the live changes" before your first apply.

## What an apply does

- The server restarts on the new commit in about 0.2 s, and the pages reconnect.
- A page reloads at a pause and restores its state. A change to CSS alone applies without a reload.
- Ama, the desktop app, reconnects its stream after the server restarts, fetches the new logic bundle, and swaps it in place without restarting Electron or closing tabs. When the new logic needs a newer bootstrap, or throws in `attach`, the app keeps its old logic and shows a notice in the strip.
- A runner's logic restarts on the new commit and attaches to its holder, which keeps the agent's harness process. The holder never changes during an apply.

## The live commands

Run them in your worktree. `ama live --help` prints them with their options.

- `ama live apply`: makes your worktree's HEAD live on this machine (Linux via systemd, or macOS via launchd). When this machine has no `live` branch yet, the first apply starts `live` from `main` once the gate and health check pass. When `live` is already an ancestor of HEAD, it skips `git rebase` so merge commits stay intact; otherwise it rebases onto `live`. It runs the gate, makes a snapshot under `~/.local/state/all-my-agents/code/`, restarts the server on it, and runs the health check. Run it inside `nix develop`, since the gate needs the dev shell's tools. Once it passed, the restarted dashboard brings the commit to every other machine of its `config.yaml` that is online, over SSH (the live sync, BRIEF.org's "Live sync"): each runs `ama live take`, which restarts its dashboard and reloads its runners. `ama live apply --here` keeps the commit on this machine, until the next apply without it. An apply refuses a commit that lacks the commit that this machine runs, which a take may have brought: merge that first.
- `ama live status`: the live commit, and the commit that the server, each open page, each connected Ama app (`app/ID`), and each runner run, and each other machine's last live sync (`machine LABEL  …`). A page shows its path, such as `/agents/storm/abc` for an agent's conversation page. `ama live log`: each apply, undo, take, and evaluation.
- `ama live undo`: reverts the last apply with a new commit, and applies that. Run it in a worktree at `live`'s head.
- `ama live eval server FILE`: imports FILE in the running server and prints what its default export returns, as JSON. The export gets the value that `startDashboard` returns (type `Dashboard` in `src/server/server.ts`): the store, the machine clients, the refresher, the cleaner, the config, and the stop. Each evaluation runs again from the file as it is now, and goes into the log with its text. What the default export throws or rejects with comes back as the answer. Await every promise that the module starts, and leave no timer behind: a stray throw or rejection ends the server, as a bug of its own does, so that systemd or launchd starts it again and a broken commit goes back to the last good one. That costs Robert about 5 s of a dead dashboard, and during another agent's apply it undoes that apply. The file's own imports load once per server run. `import type` from your worktree is free. To get the running modules themselves, import them by the snapshot's path, `code/<commit>/src/...`, with the commit from `ama live status`: an import from your worktree loads a second copy with its own state. When no snapshot runs, the package's build runs, and a module reaches its state only through the value it gets.
- `ama live eval page/ID FILE`: runs FILE in an open page, with an ID from `ama live status`, which lasts until the page loads again, and goes into the log too. The page imports the module from the server, so the module imports only types. A page is a browser tab's frame, and its default export gets the live object of the buffer that the frame shows: the overview's view in the window that takes the keys, its settings, and its agents, the conversation page's agent, its names, and its loaded entries, or the closed page's entries. The command waits until the page answers, for 60 s at most.
- `ama live eval app/ID FILE`: runs FILE in a connected Ama desktop app's main process, with an ID from `ama live status`, and goes into the log too. Unlike a page's module, it may import `electron` and Node's built-in modules (`node:*`), besides types. Its default export gets the bootstrap's host object (the window, the strip and tab views, the tabs' state, the settings, and the backend). The command waits until the app answers, for 60 s at most.
- `ama live eval runner/SESSION/ID FILE`, or `runner/ID` in this machine's session: imports FILE in the agent's runner logic, as the server does, and goes into the log too. Its default export gets the logic's live object: the record without the profile's values, the adapter, the queue, and the requests. The agent's requests wait while it runs, for 60 s at most. A stray throw or rejection ends the logic, and its holder starts it again after a pause, while the harness runs on.
- `ama live merge`: fetches `origin/main`, merges `live` into `main` with a merge commit, and pushes `main`. It runs in the repo's worktree of `main`, from any of its worktrees. If the fetch fails, if `origin/main` has commits that `live` lacks, or if the push fails (such as while airy's GitHub key is locked), it stops with a clear message and leaves `main` unchanged. To take another machine's merged commits from `origin/main` into this machine's `live` first (keeping the rule that `live` moves only by an apply): in a clean worktree, run `git fetch origin main && git switch --detach origin/main && nix develop -c ama live apply` when `live` has no unmerged commits of its own, or `git fetch origin main && git switch --detach live && git merge origin/main` (resolve conflicts and commit) followed by `nix develop -c ama live apply` when `live` and `origin/main` both moved. Your work stays on `live` by default. `AGENTS.md` says when to merge.

## The gate and the tests

The gate is `just check`, the build of each page, the build of the app's logic, the load check `bun src/main.ts --help`, and the unit tests next to the changed files. Run `just check` and those tests yourself before an apply. When the gate fails, nothing changed: fix, commit, and apply again. When the health check fails, the app goes back to the last good commit by itself, and your commit stays in your worktree.

Speed matters in live development. Robert changes the app while he uses it, and wants to see a change soon after he asks for it. So test this way:

- Before an apply, run `just check` and the unit tests next to the files you changed, as the gate does. Not more.
- Run the whole test suite, `just test`, and the checks that the section "Commands" of `AGENTS.md` asks for after your change, such as `just keys` or `just smoke`, after the apply: in the background while you go on, or, for small and simple changes such as UI tweaks, once after several changes. When one fails, fix it with the next apply, or run `ama live undo`.
- Before `ama live merge`, make sure that everything works: run `just test` and every check that the changes since the last merge ask for, and merge only when all pass. `git log main..live` shows what the merge carries, other meta agents' commits too. Other machines and a NixOS switch build from `main`.
- Work in few, large steps: read the code that a change touches before you edit it, run the edit's check and tests in one command, and keep your report to Robert short.

## What an apply cannot carry

`BRIEF.org`, "What needs more than an apply", is the spec.

- A new Bun, the launcher (`nix/launcher.sh`), the launchd wrapper (`nix/launchd-serve.sh`), the service's unit or plist (`nix/module.nix`), or the holder needs a deploy, which restarts the server: on storm, `ama live merge` and then `just deploy` (which commits `flake.lock` in `/etc/nixos` without pushing, as Robert wants it); on airy, a macOS deploy by hand from `/etc/nixos/macos` after Robert confirms. The holder also needs each agent's Restart.
- A change to Ama's bootstrap, preload, or Electron version needs a deploy and a restart of the desktop app. When a new logic raises `NEEDS` past the running app's `BOOTSTRAP`, the app keeps its old logic until it restarts on the new package.
- A new version of `claude`, `codex`, `pi`, or an SDK that the running harness cannot take, and a change to a harness's command line, need each agent's Restart. Tell Robert which agents and why.
- A record field only gets added. A renamed or removed field needs a new `proto`, as `BRIEF.org`'s "The record" says.
