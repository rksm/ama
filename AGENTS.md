# all-my-agents

`ama` runs coding agents (Claude Code, Codex, Pi, and Antigravity) on this machine and on other machines, without Herdr. Each agent has a runner (`ama run`) as its own systemd user unit or launchd job, so it runs on without SSH, the dashboard, or a page. The dashboard server follows each machine's session through `ama agent watch` and pushes changes over Server-Sent Events. Robert runs the dashboard in Ama (`ama app`, `Ama.app`, an Electron app with live-swappable logic) or in a browser. On Refresh, or while "auto" is on, the server asks Codex for agent summaries. Agents use the HTTP API and CLI (`ama agents`, `ama refresh`, `ama label`, `ama agent`, `ama closed`, `ama search`, `ama notes`, `ama branches`, `ama status`, `ama logs`, `ama routine`). Conversations branch and merge (`ama agent start --branch-of`, `ama agent merge`).

## The spec

`BRIEF.org` is the one spec of the app: what it is, what it does, and why. Read it before changing behavior. Treat its decisions as settled; if one cannot work, stop and report it with evidence instead of working around it.

`docs/backlog.org` holds open items carried over from completed change plans. While a larger change runs, its plan is a root file (such as `CLIPPY.org`); at the end, fold its design into `BRIEF.org`, move follow-ups to `docs/backlog.org`, and remove the plan file. `ROUTINES.org` is the running plan of routines.

## This project and herdr-dashboard

This project began on 2026-11-19 from the `runtime` branch of `herdr-dashboard` (`git@github.com:rksm/herdr-dashboard.git`). The last `herdr-dashboard` `main` commit taken or skipped on purpose is `fda2d8a`; later features are ported by hand.

## Ground rules

Robert's real agents run in his `ama` sessions on storm and agent-1, served by `all-my-agents` on port 4781. Herdr remains his terminal (and still runs reviews on agent-1 and Mac agents). Everything below protects them.

- **Robert's agents and sessions are read-only:** never prompt, answer, stop, rewind, close, restart, or resume one, and never mark one read. This holds for Herdr workspaces/tabs/panes, his `ama` sessions, and his transcripts. `ama agent side ID [--machine LABEL] QUESTION` is read-only (`/btw` on an ephemeral copy). A workflow Robert asks for (such as a spawned reviewer) prompts and closes only the agents it started.
- Always give `herdr` a subcommand; bare `herdr` starts the TUI.
- Leave this project's service and Robert's `~/.config/all-my-agents` and `~/.local/state/all-my-agents` untouched.
- **Isolate every test and check:** run on the fake harness with a session `ama-test-<pid>-<n>` (`test/fake-session.ts`), its own `AMA_STATE_DIR`, `AMA_RUNTIME_DIR`, `--config`, `--state-dir`, and `--port` (e.g. 4791). Without these flags, a server reads Robert's config (enabling "auto" and snippets) and overwrites his state. Open conversation pages only against a test dashboard, because opening a page marks the agent read on its machine for every dashboard. A routines test also sets `AMA_ROUTINES_DIR`. A test session's tick starts a real harness only with `AMA_TEST_REAL_HARNESS=1`.
- **Isolate Ama / Electron:** run desktop app checks (`just app`) only inside a private headless session (`test/gnome-session.ts` or private Xvfb), never on Robert's display: unset `DISPLAY` and `WAYLAND_DISPLAY` for child processes, and pass a temporary `HOME` and `--user-data-dir`.
- **Isolate live harness checks:** run with a real harness only when your task asks for one, in a scratch folder with `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, and `PI_CODING_AGENT_DIR` set to config copies (Claude saves model switches as default; fork/resume/edit/rewind write into the config folder).
- **A branch is a new agent:** a fork of a conversation (`F`) starts a second agent on a copy, in its parent's folder, and its first prompt starts with a `<branch-start>` note that names it. As a branch, leave the parent's workers, background tasks, open tasks, and checkout alone. Before you edit, commit, or run a git command that moves `HEAD`, make a worktree and branch of your own (`git worktree add ../<repo>.<name> -b <name> live`, then `direnv allow`); a branch that only reads needs none. A meta agent's branch is a meta agent, and applies only from its own worktree.
- Stop only what you started by PID or unit name; never use `pkill -f` or a name pattern.
- Use absolute paths in every `rm`, and remove scratch folders you created.
- Run each check once, not in a loop (repeated browser checks filled storm's disk on 2026-11-18). Checks may run side by side; each uses its own session, folders, ports, units, and Chrome profile, and `just install` locks.
- Use `agent-1` or another remote machine only when Robert asks.
- **Pass stand-ins in `startDashboard` options** so tests and checks never touch Robert's desktop, models, proxy, or real transcripts: `askProgram` / `listSessions`, `writeReply`, `askCopilot`, `editor`, `fetchPrices`, `askQuota` (`cannedProxy` in `src/server/fixtures/quota.ts`, leave `quota` out of test configs), `watchUsage` (`cannedUsage`), `searchSessions` (or isolated `HOME`), `readCalls` (`cannedCalls`), `mcp` (`testMcpBackend` in `src/server/fixtures/mcp.ts`), and `opener`. See `docs/layout.md#test-stand-ins` before wiring or adding server dependencies.
- **Codex on the server runs only on Robert's request:** Refresh, closed-agent refresh, confirmed close-and-cleanup checks, automatic summaries while "auto" is on (`src/server/auto.ts` via `refresh.ts`), or a Codex recommended reply (`src/server/reply.ts`). Keep `src/server/refresh.ts` and `src/server/cleanup.ts` as the only callers of the AI module's summary and cleanup functions.
- Bind the server to `127.0.0.1` only (`tailscale serve` handles tailnet access; see `BRIEF.org`, "Tailscale").
- Deploy, run `nixos-rebuild` / home-manager switch, or write into `/etc/nixos`, `~/configs`, `~/.config`, `~/.claude`, `~/.codex`, or Pi's folders only after Robert confirms. `nix build` and `nix flake check` in this repo are fine.
- **Live workflow (non-meta agents):** every change (docs included) goes live through an apply from your own worktree and branch (or detached HEAD), in small commits passing `just check` and `just test`, via `nix develop -c ama live apply`. Stage files by name. Never commit to `main` or `live` directly (`main` changes only via `ama live merge`; no PRs). Keep requested branch/worktree work there without applying until Robert says so, and run `ama live merge` only when Robert says so.
- Keep the design simple, the code small, and the language plain.

## Changing the running app

This section applies to a **meta agent** started via "Start meta agent" in `<repo>.meta-<id>` on branch `meta-<id>`. An agent spawned via `spawn` is not a meta agent, even in this worktree: it runs no `ama live` command that changes the app.

- Before your first apply, run `ama skill live` and read all of it (what apply touches, live commands, the gate, testing, and what needs a deploy/Restart).
- After a machine reboot, read `ama skill reboot-recovery` before auditing or resuming interrupted agents.
- At your start, run `ama agents --show all --label ama` to see other meta agents and `ama`-labeled agents; tell Robert when your task touches theirs.
- Use `ama agent side ID [--machine LABEL] QUESTION` (with `--history FILE` for follow-ups) to ask another agent about its context without disturbing it.

For a meta agent, these rules replace four ground rules ("leave this project's service as it is", "NixOS only after Robert confirms", "merge into `main` only when Robert says so", and per-commit `just test`, replaced by the `live` skill's testing rules). Robert's agents, config folder, and the rest of his state folder remain read-only.

Meta-agent rules:

- Commit before each apply (an apply refuses a dirty worktree), on your own branch only.
- Merge `live` into `main` when ready without asking first (before a NixOS switch, or once work is done and has held in use), only when `just test` and every check required for `git log main..live` pass. On airy, `ama live merge` stops cleanly if the GitHub key is locked.
- When a change needs a NixOS switch on storm (see `ama skill live`), run `ama live merge` and then `just deploy` on storm without asking. macOS deploys on airy run by hand from `/etc/nixos/macos` only after Robert confirms.
- Ask Robert before a Restart of an agent (a Restart loses background tasks and MCP connections).
- Evaluate (`ama live eval`) to inspect; mutate state via eval only when your task asks for it.

## Commands

Run all commands in the nix dev shell (direnv loads it, or prefix with `nix develop -c`). The shell provides `bun`, `just`, `tsc` (TypeScript 7), and `biome`; `claude`, `codex`, `pi`, `ssh`, and `google-chrome` come from the system.

- `just check` (types, lint, formatting) and `just test` before each commit (meta agents: run `just check` + adjacent unit tests before apply, full suite after; see `ama skill live`).
- `just fmt` to fix formatting.
- `just checks` to run all integration checks side by side with `just check` and `just test`. On intermittent failures, rerun alone and check `uptime` before suspecting a change; record unfixed flakes in `docs/flaky-tests.org` with date, conditions, and symptom.
- `just units` after changes to machine commands or runner units (`src/runner/`).
- `just smoke-machine` after changes to the machine layer (runner, record, watch, machine client).
- `just routines` after changes to `src/runner/routines/`.
- `just routines-live` after changes to a run's start, the guard, `may`, or the triage's call (runs real Haiku and GPT-6 Luna, costs a few cents).
- `just dashboard-units` after changes to server machine driving (`src/server/machine.ts`, `records.ts`, `requests.ts`, `resume.ts`, `workspaces.ts`, `reboot.ts`).
- `just smoke` after changes to state, HTTP API, or CLI.
- `just keys` after changes to page keys, overview, or UI (`test/keys*.ts` in headless Chrome; filter with `just keys ./test/keys.ts -t NAME`).
- `just app` after changes to `src/app/`, `src/server/app*.ts`, `src/server/page-streams.ts`, or `nix/app.nix` (runs `test/app*.ts` in private headless GNOME Wayland or Xvfb; single file: `just app ./test/app.ts`).
- `just live-harnesses` after changes to a harness adapter or parser (runs real pinned Claude Code, Codex, Pi, and Antigravity flows in isolated config copies; costs a few cents).
- `just live` after changes to `src/live/`, `nix/launcher.sh`, `nix/rollback.sh`, or `nix/launchd-serve.sh` (Linux systemd and macOS launchd).
- **macOS checks:** run changes to `src/runner/units.ts`, `src/runner/holder.ts`, or `src/live/` on a Mac in a scratch copy (strip `.git`, run `git init && git add -A`, then `nix develop -c just …`; `nix build .#packages.aarch64-darwin.default` builds the package).
- `nix flake check` after changes to build, dependencies, or `nix/`.
- `just deploy [HOST...]` deploys pushed `main` via `/etc/nixos` (only after Robert confirms, or per meta-agent rules on storm).
- `just --list` for `dev`, `build` (`dist/ama`), `serve`, and other recipes.

Tools belong in `flake.nix`; `package.json` holds only libraries and type packages. Keep `@types/bun` matched to `bun --version` and `electron` (types only, `ELECTRON_SKIP_BINARY_DOWNLOAD=1`) matched to `electron_45` in `flake.nix`. After runtime dependency changes, update the `node_modules` hash in `nix/package.nix` from `nix build`'s output.

## Harness support

`HARNESS-FEATURE-MATRIX.md` tracks dashboard support and code locations for every harness, plus "Add a harness".

- Update `HARNESS-FEATURE-MATRIX.md` in any commit that adds, changes, or removes harness-specific code (including partial features with `no`/`n/a` for other harnesses).
- Update "Versions last checked" after verifying features against a newer harness version.
- Before working on a harness's features, compare the installed version (`claude`, `codex`, `pi`, `agy`, `grok --version`) with the table; if newer or older than a month, tell Robert and offer to recheck.

### Updating the harnesses

`flake.nix`'s `llm-agents` input pins Claude Code, Codex, Pi, and Antigravity; `/etc/nixos` and `/etc/nixos/macos` follow it. The Claude Agent SDK in `package.json` matches that Claude Code's `claudeCodeVersion`.

- `just update-harnesses` (`nix/update-harnesses.sh`) bumps `llm-agents` and the SDK in `<repo>.update-harnesses`, runs the gate (`just check`, `just test`, `nix build`, `just live-harnesses`, plus `just checks` if `live` is ahead of `main`), then applies and merges `live` into `main`. If the gate fails, fix and commit in that worktree and rerun `just update-harnesses` (applies and merges without asking).
- Keep `llm-agents` free of a `nixpkgs` `follows` so numtide's binary cache hits on all machines.

## Layout

Read [`docs/layout.md`](docs/layout.md) before modifying unfamiliar modules, adding routes/settings/view fields, touching `src/ai/` or `src/page/` buffers, or writing dashboard tests with stand-ins.

Quick directory map and hard module boundaries:

- `src/main.ts`, `src/cli.ts`, `src/group-watch.ts`: entry point and HTTP-only CLI.
- `src/view/`: view, filters, labels, closed, stats, quota/policy, search, notes, pins, branches, merge, snippets, attachments. **No Bun or DOM APIs** (shared by server, page, and CLI).
- `src/shared/`: cross-cutting contracts (`app`, `artifacts`, `ids`, `errors`, `side`, `mcp`). **No Bun, Node, DOM, or Electron APIs.**
- `src/runner/`: per-machine runner holder (`holder.ts`), logic (`runner.ts`), harness adapters, units (`units.ts` — the only file knowing systemd/launchd), logs (`logs.ts`), `ama agent`/`ama workspace`/`ama mcp`/`ama quota`/`ama show`, and embedded skills (`skills/`).
- `src/runner/routines/`: `ama routine`, the tick, a routine's runs, and their sandbox, with the shapes in `src/view/routines.ts` (see `docs/layout.md#routines`).
- `src/live/`: `ama live` snapshots, gate, apply/undo/take, sync, runner reloads, merge, eval.
- `src/server/`: HTTP/SSE server, state store, status/logs (`status.ts`), machine client (`machine.ts`), config (`config.ts` + `config.yaml` defaults — unit-tested to match code), quota, search, notes, branches, and desktop app routes. **Every route with data calls `checkHost` first; mutating routes also call `checkAction`.**
- `src/page/`: plain TypeScript/DOM SPA frame (`frame.ts` + window/buffer model, no framework). See `frame.ts` header comment and `docs/layout.md` before editing buffers.
- `src/app/`: Electron desktop app (`bootstrap.ts` fixed in package; `logic.ts` live-swappable; pure rules in `tabs.ts`/`session.ts`/`rules.ts`).
- `src/conversation/`: transcript parsers, readers, chains, harness-switch writers, rewinds, merges, search, stats, usage. **Imports nothing from `src/ai/`.**
- `src/ai/`: transcript excerpts, Codex summaries/cleanup, recommended replies. **Imports nothing from `src/server/` or `src/page/`.**
- `nix/`: package, Electron app, home-manager module, flake check, `deploy.sh`, launcher/rollback scripts.
- `test/`: integration/smoke/browser (`keys*.ts`)/Electron (`app*.ts`)/live-harness suites; unit tests live next to source as `*.test.ts`.
- `docs/`: `backlog.org`, `deploying.md`, `flaky-tests.org`, `keys.org`, `snippets.org`, `layout.md`, `lessons.md`, `antigravity/SHORTCOMINGS.org`, `clippy/`, `pi-questionnaire/`.

## Deploying

Read [`docs/deploying.md`](docs/deploying.md) before adding a new machine, changing `nix/module.nix` or `nix/deploy.sh`, or configuring `services.all-my-agents` in `/etc/nixos`. Every machine running agents needs `agents.enable`, `routines.enable`, or `enable` in home-manager (so `ama-routine-tick.timer` runs `ama wait` and `linger` is checked), plus `linger = true` and `MaxSessions = 64`.

## Lessons

Read [`docs/lessons.md`](docs/lessons.md) before changing:
- Bun bundling, `Bun.spawn` env, `Bun.serve` timeouts, `git` in tests, or `nix build`
- Transcript readers/followers, Codex rollouts/rewinds, Claude rewinds, or SGR parsing
- Chrome/Firefox key handling, OverType, modal `<dialog>` focus/close, Copilot inline completion, or PWA/browser tests
- Frame/buffer mount order, `localStorage` settings, `history.state`, or abort cleanup
- macOS socket lengths, `launchd` jobs, fish/zsh shells, or `/etc/nixos` git-crypt
- Electron startup, Chromium switches, permissions, macOS signing, or `WebContentsView` background
- Routines: files that a run wrote, Claude Code's sandbox and rules, the Agent SDK's limits, or the tick's and listener's units
