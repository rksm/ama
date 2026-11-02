# herdr-dashboard

A local web dashboard of all Herdr workspaces and coding agents. The server reads live state from Herdr on this machine and on the saved remote machines. It pushes changes to a single page over Server-Sent Events. When Robert clicks Refresh, the server asks Codex for a summary of each agent. A summary says what the agent works on, whether it has finished, and what it waits for.

`BRIEF.org` is the spec. Read it before you change behavior. Its sections "Facts about Herdr" and "Facts about Codex" hold the protocol and CLI details, and "Steps" gives the build order. Treat the decisions in the brief as settled. If one cannot work, stop and report it instead of working around it.

The page replaces a one-off page at `~/Documents/workspace/reports/2026-10-31_herdr-agents.html`. Keep its look, its filters, and its status model.

## Ground rules

- Always give `herdr` a subcommand. Bare `herdr` starts the TUI.
- The dashboard's code, its tests, and your manual test runs only read from Robert's running Herdr session (`storm`) and from agent-1. They never send input to, close, or restart existing workspaces, tabs, or agents there. Tests use a throwaway named session.
- That rule does not forbid agent workflows that Robert asks for, such as reviewers started through Herdr. Such a workflow creates its own tabs, and it prompts and closes only those.
- Run `herdr server stop` only for your own test session.
- Bind the server to `127.0.0.1` only.
- Deploy the NixOS change only after Robert confirms it.
- The server runs Codex only when Robert clicks Refresh. In the server, `src/server/refresh.ts` is the only caller of the summary functions. Keep it that way.
- Commit each step to `main` and push it. This project uses no pull requests.
- Keep the design simple, the code small, and the language plain, as Robert's global `CLAUDE.md` asks.

## Commands

Run all commands in the nix dev shell. Direnv loads it, or prefix a command with `nix develop -c`. The shell provides bun, just, `tsc` (TypeScript 7), and biome. `herdr`, `codex`, and `ssh` come from the system on purpose, so that they match Robert's running Herdr, his Codex login, and his SSH config.

- Run `just check` (types, lint, formatting) and `just test` before each commit.
- Run `just smoke` after changes to the Herdr client or the live state. It runs the dashboard against a throwaway Herdr session.
- Run `just fmt` to fix formatting.
- Run `nix flake check` after changes to the build, the dependencies, or `nix/`. It builds the package and checks that the executable serves the page.
- Run `just --list` for the other recipes: `dev`, `build`, `serve`.

Tools belong in `flake.nix`. `package.json` holds only libraries and type packages. Add a dependency only when it pays off. The version of `@types/bun` matches the Bun version from the flake. After `nix flake update`, run `bun add -d @types/bun@$(bun --version)`. After a change to the runtime dependencies, `nix build` fails on the hash of `node_modules`. Put the hash that it reports into `nix/package.nix`.

## Layout

- `src/main.ts`: the entry point. It reads the flags and their environment variables and starts the server.
- `src/herdr/`: the Herdr client. `client.ts` sends requests and holds subscriptions through `herdr remote-api-bridge`, locally or over SSH. `targets.ts` lists the targets: this machine and the enabled saved machines.
- `src/server/`: `state.ts` holds the view and the change messages, `live.ts` keeps one target in sync, and `server.ts` serves the page, the state, and the SSE stream. `actions.ts` runs the agent actions, and `checks.ts` holds the request checks against other web pages. `activity.ts` reads transcripts for last activity, `refresh.ts` runs the AI summaries, and `saved.ts` keeps them in `summaries.json` in `--state-dir`.
- `src/page/`: the page. HTML, CSS, and plain TypeScript with DOM code, without a UI framework. Bun bundles it through the HTML import in `server.ts`.
- `src/ai/`: `transcript.ts` reads an agent's transcript and returns its last activity and an excerpt. `summary.ts` asks Codex for the summaries and checks the answer. See [The AI module](#the-ai-module).
- `src/summarize.ts`: summarizes agents without the server, for manual runs and effort comparisons. Run it with `just summarize`.
- `nix/`: `package.nix` builds the executable, `module.nix` is the home-manager module with the systemd user service, and `check.nix` is the check that `nix flake check` runs.
- `docs/`: notes in Org mode. `effort.org` compares the reasoning efforts `low` and `none`.

Tests sit next to the code they test, as `*.test.ts`. Test data sits in a `fixtures/` folder inside the module folder. The smoke test is `test/smoke.ts`. Its name keeps it out of `just test`.

## The AI module

`src/ai/` reads transcripts and calls Codex. It takes and returns plain data, so a second worker can build it in parallel with the rest:

- Input: one agent entry as `agent.list` returns it and the way to reach the agent's machine. A summary call also takes the workspace label. The server keeps the agent entry as `AgentView.herdr` (type `HerdrAgent` in `src/herdr/client.ts`).
- Output: the agent's last activity, the transcript excerpt, and the summary.
- `src/ai/` imports nothing from `src/herdr/`, `src/server/`, or `src/page/`. It declares the input fields it reads under Herdr's own field names, such as `agent_session`, `pane_id`, `cwd`, and `agent_status`. The Herdr client's agent type then fits without conversion.
- The way to reach a machine is an `ssh` field. It is null for this machine. For a remote machine, it is the SSH command prefix that the Herdr client also uses, such as `["ssh", "-T", "-o", "BatchMode=yes", …, "agent-1"]`. `sshPrefix` in `src/herdr/targets.ts` builds it, and the server passes `Target.ssh` on.
- The AI module checks the Codex output against the schema and drops each link whose URL is not in the input.
- The interface: `readTranscript(agent, ssh)` returns `{ lastActivity, excerpt, firstPrompt }`. `summarizeAgent({ agent, workspace, text, from, firstPrompt }, effort)` returns `{ work, status, next, links }`, and `summarizeWorkspace(label, summaries, effort)` returns one line. `DEFAULT_EFFORT` is `low`, after `docs/effort.org`.

The server owns everything around these calls:

- when to call the AI module, with up to `--concurrency` summaries at once
- skipping agents without new activity, unless "force" is on
- leaving out hidden sub-agents: they never enter the store in `src/server/state.ts`, so refreshes and transcript reads that start from the store skip them
- storing the summaries and marking outdated ones
- all Herdr calls

When an agent has no transcript, the AI module returns no excerpt. The server then reads the pane with `agent.read` (`source: "recent_unwrapped"`) and passes that text to the summary call.

## Lessons

- Herdr finds a subcommand such as `remote-api-bridge` only after it strips `--session NAME`. If the session value goes missing, for example as an empty shell variable, `remote-api-bridge` becomes the session name and herdr starts its TUI. `checkSessionName` and `shellQuote` in `src/herdr/` guard against that.
- Herdr subscriptions take dot names such as `pane.created`, but the events arrive with names such as `pane_created`. The dashboard treats every event as "reload the snapshot", so it never compares names.
- To fake an agent in a test session, run a stand-in process that Herdr recognizes, then set its status with `herdr pane report-agent`. Herdr drops a reported agent when it sees an idle shell, and it prompts or sends keys only to agents it knows whose process it sees. It identifies the process by `argv[0]`, so `exec -a omp bash -c '…'` works. `test/smoke.ts` shows how. NixOS's coreutils are one binary that also reads `argv[0]`, so `exec -a omp cat` fails.
- A `bun build --target bun` bundle finds the page's files only when it runs from inside `dist/`. So `just build` compiles one executable. When Nix packages it, the build must not strip it: the bundle sits at the end of the file.
- On the wire, `agent.read` takes `source: "recent_unwrapped"`. The CLI flag `herdr agent read --source` and BRIEF.org spell it `recent-unwrapped`.
- `Bun.spawn` passes on the environment that the process started with. Deleting a key from `process.env` does not reach child processes. To run a child without some variables, such as Codex without `HERDR_*`, pass `env` explicitly.
- To stop a process you started, find it by its port (`ss -ltnp`) or keep its PID. `pkill -f PATTERN` also matches the shell that runs the command, and kills it.
