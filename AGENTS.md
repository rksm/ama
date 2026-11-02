# herdr-dashboard

A local web dashboard of all Herdr workspaces and coding agents. The server reads live state from Herdr on this machine and on the saved remote machines. It pushes changes to a single page over Server-Sent Events. When Robert clicks Refresh, the server asks Codex for a summary of each agent. A summary says what the agent works on, whether it has finished, and what it waits for.

`BRIEF.org` is the spec. Read it before you change behavior. Its sections "Facts about Herdr" and "Facts about Codex" hold the protocol and CLI details, and "Steps" gives the build order. Treat the decisions in the brief as settled. If one cannot work, stop and report it instead of working around it.

The page replaces a one-off page at `~/Documents/workspace/reports/2026-10-31_herdr-agents.html`. Keep its look, its filters, and its status model.

## Ground rules

- Always give `herdr` a subcommand. Bare `herdr` starts the TUI.
- Treat Robert's running Herdr session (`storm`) and the machine agent-1 as read-only. Reading state is fine. Never send input to, close, or restart anything there. Tests use a throwaway named session.
- Run `herdr server stop` only for your own test session.
- Bind the server to `127.0.0.1` only.
- Deploy the NixOS change only after Robert confirms it.
- The server runs Codex only when Robert clicks Refresh.
- Commit each step to `main` and push it. This project uses no pull requests.
- Keep the design simple, the code small, and the language plain, as Robert's global `CLAUDE.md` asks.

## Commands

Run all commands in the nix dev shell. Direnv loads it, or prefix a command with `nix develop -c`. The shell provides bun, just, `tsc` (TypeScript 7), and biome. `herdr`, `codex`, and `ssh` come from the system on purpose, so that they match Robert's running Herdr, his Codex login, and his SSH config.

- Run `just check` (types, lint, formatting) and `just test` before each commit.
- Run `just fmt` to fix formatting.
- Run `just --list` for the other recipes: `dev`, `build`, `serve`.

Tools belong in `flake.nix`. `package.json` holds only libraries and type packages. Add a dependency only when it pays off. The version of `@types/bun` matches the Bun version from the flake. After `nix flake update`, run `bun add -d @types/bun@$(bun --version)`.

## Layout

Folders marked "planned" do not exist yet. Create each one in the step that needs it.

- `src/main.ts`: the entry point. It reads the flags and their environment variables and starts the server. It is a stub until step 3.
- `src/herdr/` (planned, step 2): the Herdr client. It sends one request per socket connection, loads snapshots, holds event subscriptions, and reaches remote machines through the SSH bridge.
- `src/server/` (planned, steps 3, 5, 6): the HTTP routes, the live state, the SSE stream, the refresh queue, the summary store, and the agent actions.
- `src/page/` (planned, step 3): the page. HTML, CSS, and plain TypeScript with DOM code, without a UI framework. `bun build` bundles it.
- `src/ai/` (planned, steps 4, 5): transcripts, last activity, excerpts, and Codex summaries. See [The AI module](#the-ai-module).
- `nix/` (planned, step 7): the package and the home-manager module.
- `docs/` (planned): notes in Org mode, such as `docs/effort.org` from step 8.

Tests sit next to the code they test, as `*.test.ts`. Test data sits in a `fixtures/` folder inside the module folder.

## The AI module

`src/ai/` reads transcripts and calls Codex. It takes and returns plain data, so a second worker can build it in parallel with the rest:

- Input: one agent entry as `agent.list` returns it and the way to reach the agent's machine. A summary call also takes the workspace label.
- Output: the agent's last activity, the transcript excerpt, and the summary.
- `src/ai/` imports nothing from `src/herdr/`, `src/server/`, or `src/page/`. It declares the input fields it reads under Herdr's own field names, such as `agent_session`, `pane_id`, `cwd`, and `agent_status`. The Herdr client's agent type then fits without conversion.
- The way to reach a machine is an `ssh` field. It is null for this machine. For a remote machine, it is the SSH command prefix that the Herdr client also uses, such as `["ssh", "-T", "-o", "BatchMode=yes", …, "agent-1"]`. The Herdr client builds this prefix, so the SSH options have a single home.
- The AI module checks the Codex output against the schema and drops each link whose URL is not in the input.

The server owns everything around these calls:

- when to call the AI module, with up to `--concurrency` summaries at once
- skipping agents without new activity, unless "force" is on
- storing the summaries and marking outdated ones
- all Herdr calls

When an agent has no transcript, the AI module returns no excerpt. The server then reads the pane with `agent.read` (`source: recent-unwrapped`) and passes that text to the summary call.
