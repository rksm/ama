# herdr-dashboard

A local web dashboard of all Herdr workspaces and coding agents. The server reads live state from Herdr on this machine and on the saved remote machines. It pushes changes to a single page over Server-Sent Events. When Robert clicks Refresh, or by itself while the page's "auto" switch is on, the server asks Codex for a summary of each agent. A summary says what the agent works on, whether it has finished, and what it waits for. Agents read the same view through `GET /api/agents` and the CLI (`herdr-dashboard agents`, `herdr-dashboard refresh`). The server also keeps a list of the agents that closed in the last 365 days, with what it knew about them (`GET /api/closed`, `herdr-dashboard closed`).

`BRIEF.org` is the spec. Read it before you change behavior. Its sections "Facts about Herdr" and "Facts about Codex" hold the protocol and CLI details, and "Steps" gives the build order. Treat the decisions in the brief as settled. If one cannot work, stop and report it instead of working around it.

The page replaces a one-off page at `~/Documents/workspace/reports/2026-10-31_herdr-agents.html`. Keep its look, its filters, and its status model.

## Ground rules

- Always give `herdr` a subcommand. Bare `herdr` starts the TUI.
- The dashboard's code, its tests, and your manual test runs only read from Robert's running Herdr session (`storm`) and from agent-1. They never send input to, close, or restart existing workspaces, tabs, or agents there. Tests use a throwaway named session.
- That rule does not forbid agent workflows that Robert asks for, such as reviewers started through Herdr. Such a workflow creates its own tabs, and it prompts and closes only those.
- The Close action ends an agent's process. Tests and manual checks, browser checks too, close only stand-in agents in a throwaway session.
- The Start actions create workspaces and tabs and start agents with `config.yaml`'s `agent-commands`. Tests and manual checks start them only in a throwaway session, with stand-in commands in that section, so no real agent starts.
- An unread agent's conversation page marks it read, and that focuses the agent in Herdr: Herdr's view moves to its tab. Tests and manual checks open conversation pages only on a dashboard that runs against a throwaway session.
- To answer an agent's models and commands, the server runs the agent's program (`claude`, `codex app-server`, or `pi --mode rpc`) on its machine, without a prompt (`src/server/programs.ts`), only when Robert opens the model switch or a prompt box gets the focus. Tests and checks give the dashboard a stand-in (`askProgram` in `startDashboard`'s options), so no agent program runs. A manual check of a real model switch runs only on agents in a throwaway session, and runs Claude with `CLAUDE_CONFIG_DIR` set to a copy of its config: Claude saves a switch as its default for new sessions.
- The prompt box's `C-g` opens the prompt in the server's `$EDITOR`. Tests and manual checks give the dashboard a stand-in editor (`editor` in `startDashboard`'s options), so none opens Robert's Emacs.
- Run `herdr server stop` only for your own test session.
- Bind the server to `127.0.0.1` only. Robert's other machines reach it through `tailscale serve`, for his Tailscale login only. See the section "Tailscale" in BRIEF.org.
- Deploy the NixOS change only after Robert confirms it.
- The server runs Codex only on Robert's request: a refresh ("Refresh all" or the `r` key on the page, or `POST /api/refresh`, which the CLI's `refresh` sends), the checks of a close-and-cleanup that he confirmed, or, while the page's "auto" switch is on, the automatic summaries of `src/server/auto.ts`. In the server, `src/server/refresh.ts` and `src/server/cleanup.ts` are the only callers of the AI module's Codex functions, and `auto.ts` goes through `refresh.ts`. Keep it that way. Asking an agent's program (see above) starts `codex app-server`, which asks no model, so it does not count.
- Run test instances of the server on another port, such as 4791. The deployed service listens on 4780.
- Commit each step to `main` and push it. This project uses no pull requests.
- When Robert asks for a feature in a branch or a worktree, the work stays there. Merge it into `main` only when Robert says so.
- Keep the design simple, the code small, and the language plain, as Robert's global `CLAUDE.md` asks.

## Commands

Run all commands in the nix dev shell. Direnv loads it, or prefix a command with `nix develop -c`. The shell provides bun, just, `tsc` (TypeScript 7), and biome. `herdr`, `codex`, and `ssh` come from the system on purpose, so that they match Robert's running Herdr, his Codex login, and his SSH config. `google-chrome` for `just keys` comes from the system too, since it is large.

- Run `just check` (types, lint, formatting) and `just test` before each commit.
- Run `just smoke` after changes to the Herdr client, the live state, the HTTP API, or the CLI. It runs the dashboard and the CLI against a throwaway Herdr session.
- Run `just keys` after changes to a page's keys or to the overview. It runs the checks in `test/keys*.ts`, one per page. Each opens its page in headless Chrome against a throwaway Herdr session and presses keys.
- Run `just fmt` to fix formatting.
- Run `nix flake check` after changes to the build, the dependencies, or `nix/`. It builds the package and checks that the executable serves the page.
- Run `just --list` for the other recipes: `dev`, `build`, `serve`.

Tools belong in `flake.nix`. `package.json` holds only libraries and type packages. Add a dependency only when it pays off. The version of `@types/bun` matches the Bun version from the flake. After `nix flake update`, run `bun add -d @types/bun@$(bun --version)`. After a change to the runtime dependencies, `nix build` fails on the hash of `node_modules`. Put the hash that it reports into `nix/package.nix`.

## Layout

- `src/main.ts`: the entry point. Without a command, it reads the server flags and their environment variables and starts the server. The commands `agents`, `refresh`, and `closed` run the CLI in `src/cli.ts`.
- `src/view/view.ts`: the view. See [The view, the API, and the CLI](#the-view-the-api-and-the-cli).
- `src/view/closed.ts`: what the server, the page, and the CLI share about the closed agents: the query parameters of `GET /api/closed` and their checks, its JSON, and the day groups.
- `src/cli.ts`: the CLI. It calls the running server over HTTP and prints its view as Markdown or JSON.
- `src/herdr/`: the Herdr client. `client.ts` sends requests and holds subscriptions through `herdr remote-api-bridge`, locally or over SSH. `targets.ts` lists the targets: this machine and the enabled saved machines.
- `config.yaml`: Robert's settings. `src/server/config.ts` reads and checks it, and reloads it when it changes. BRIEF.org's "Config file" section lists the keys. A new setting goes there and into `config.ts`. The keys section lists every command of every page with its keys, and a unit test checks that it names them all, so a new command needs a line there. A changed default changes config.yaml too, unless Robert rebound that command.
- `src/server/`: `state.ts` holds the state and the change messages, `live.ts` keeps one target in sync, and `server.ts` serves the page, the state, the view as JSON, the SSE stream, and the refreshes. `actions.ts` runs the agent actions and starts new agents in a new tab or workspace, `prompt.ts` sends a prompt, `answer.ts` answers the choice question that a blocked agent waits on with the keys of its dialog, `programs.ts` asks an agent's program for its models and its commands, `edit.ts` opens a prompt in `$EDITOR` for `C-g`, `models.ts` switches an agent's model and effort, and `checks.ts` holds the request checks against other web pages and other tailnet users. `activity.ts` reads transcripts for last activity, for how full the context is, and for the question that a blocked agent waits on, `refresh.ts` runs the AI summaries, `auto.ts` starts them by itself while the "auto" switch is on, `cleanup.ts` holds the pending close-and-cleanups and closes each agent once Codex finds its cleanup done, and `saved.ts` keeps them in `summaries.json` in `--state-dir`. `saved.ts` also holds how the files in `--state-dir` load and save. `conversation.ts` serves an agent's conversation: its live stream, older pages, and single transcript lines. `closed.ts` holds the closed agents: the list that the store records them in, its file `closed.json`, the search and pages, the resume command, the transcript check, and the routes under `/api/closed`.
- `src/page/`: the pages. HTML, CSS, and plain TypeScript with DOM code, without a UI framework. Bun bundles them through the HTML imports in `server.ts`. Each page's script first calls `start.ts`, which refuses to run in a frame and shows the theme that the overview saved. `index.html` and `main.ts` are the overview. `closed.html` and `closed.ts` are the page of recently closed agents, and `html.ts` holds the HTML pieces it shares with the overview. `keys.ts` holds each page's binding table, the key names, the lookup of key sequences, the selection moves, and the checks of config.yaml's keys section, without DOM code, so the server imports it too. `keyboard.ts` runs the keys on a page: a page calls `startKeys` with its table, its commands, and the selector of its items, and gets the keydown listener, the selected item, the echo area, the help, the palette, and cancel. `bindKeys` puts config.yaml's keys on the table: the overview on each change, the other pages at load, with the keys that the overview saved (`savedKeys` in `start.ts`). `palette.ts` is the command palette. `keyboard.ts` and `palette.ts` add their markup to the page, so no page's HTML holds it. BRIEF.org's "Keyboard" section lists the keys. `agent-panel.ts` is the prompt and answer panel that the overview and the conversation page share, `question-form.ts` its form for the question that a blocked agent waits on, and `command-menu.ts` the completion of commands in its prompt box. `conversation.html` and `conversation.ts` are an agent's conversation page, and at `/closed/<id>` a closed agent's conversation, read-only. They use `blocks.ts` (how entries group into blocks) and `markdown.ts` (markdown-it and highlight.js, set up for transcript text).
- `src/conversation/`: an agent's conversation. `entries.ts` is the entry model that the page renders, with the `usage` items, which say how full the context is and which the page never gets. `claude.ts`, `codex.ts`, `pi.ts`, and `grok.ts` turn one transcript line into entries: each is the one parser of its format, for the page and the summaries alike. `read.ts` reads pages of entries, single lines, and new lines as they come, on this machine or over SSH, of an agent or of one of its subagents, and the end of a transcript for a waiting question. It also holds what every transcript read shares: the transcript lookup (`findTranscript`, the one home of the transcript paths and the session check, and `findSubagent` for a subagent's file and its check), the parser of each format (`transcript`, and `parseLines` for a part of a transcript), the script runner (`runScript`), and the window of a Pi model from Pi's catalog (`piContextWindow`). `model.ts` reads the model and effort that a transcript names last, from lines of their own that the parsers skip. `question.ts` finds the choice question that an agent waits on in the parsed items, and holds its type `PendingQuestion`, which the store, the API, and the page share. `subagents.ts` lists an agent's subagents. `src/conversation/` imports nothing from `src/ai/`.
- `src/ai/`: `transcript.ts` reads an agent's transcript through `src/conversation/` and returns its last activity, an excerpt of its prompts and replies, its first prompt, and how full the context is. `summary.ts` asks Codex for the summaries and whether a cleanup is done, and checks the answer. See [The AI module](#the-ai-module).
- `src/summarize.ts`: summarizes agents without the server, for manual runs and effort comparisons. Run it with `just summarize`.
- `nix/`: `package.nix` builds the executable, `module.nix` is the home-manager module with the systemd user service, and `check.nix` is the check that `nix flake check` runs.
- `docs/`: notes in Org mode. `effort.org` compares the reasoning efforts `low` and `none`. `keys.org` holds the keyboard decisions and which keys Firefox and Chrome pass to a page. `questions.org` is the plan for answering the agents' questions in a form. `prompt-sync.org` says why the prompt box keeps its drafts in `localStorage` and not in the agent's own input in Herdr.

Tests sit next to the code they test, as `*.test.ts`. Test data sits in a `fixtures/` folder inside the module folder. The smoke test is `test/smoke.ts`. The browser checks of the keys are `test/keys*.ts`, one file per page, and `test/browser.ts` holds what they share: Chrome, the key presses, the reads of the page, and the dashboard. Their names keep them out of `just test`. They start their throwaway Herdr session through `test/session.ts`.

## The view, the API, and the CLI

`src/view/view.ts` is the one home of the view: the merged status, the filters and their query parameters, the sort, the groups, and the JSON of `GET /api/agents`. The page and the server both import it, so it imports only types and uses no Bun or DOM APIs. A change to what the page shows goes there, and the page and the API change together.

- The page's URL, `GET /api/agents`, `POST /api/refresh`, and the CLI flags use the same filter names. BRIEF.org's "HTTP API" section lists them.
- The CLI talks to the server only over HTTP. It passes the filter flags on as query parameters, and the server checks them, so the rules live in one place.
- A machine is its ID or its label, a workspace is `<machine>:<workspace ID>`, and an agent is `<machine>:<pane ID>`. `findMachine` and `splitName` in the view module read these names.
- Every route with data calls `checkHost` first. Routes that change something also call `checkAction`.
- The closed agents follow the same rules. `src/view/closed.ts` holds what the page, the server, and the CLI share. The server owns the rest: the list, the search, the pages, the resume command, and the transcript check.

## The AI module

`src/ai/` reads transcripts and calls Codex. It takes and returns plain data:

- Input: one agent entry as `agent.list` returns it and the way to reach the agent's machine. A summary call also takes the workspace label. The server keeps the agent entry as `AgentView.herdr` (type `HerdrAgent` in `src/herdr/client.ts`).
- Output: the agent's last activity, the transcript excerpt, how full the context is, and the summary.
- `src/ai/` imports nothing from `src/herdr/`, `src/server/`, or `src/page/`. It declares the input fields it reads under Herdr's own field names, such as `agent_session`, `pane_id`, `cwd`, and `agent_status`. The Herdr client's agent type then fits without conversion.
- The excerpt parses lines with the conversation page's parsers in `src/conversation/`, so a format change goes into one parser. It keeps the prompts, queued ones too, as "User", and the replies, progress notes too, as "Agent". It leaves out context, thinking, tool calls, results, and dividers. The last activity is the latest time of those prompts and replies. Three formats need more: for Codex and Grok, the read keeps only the lines with their `MESSAGE_LINES` (`codex.ts`, `grok.ts`), and for Pi, the excerpt keeps the active branch (`activeBranch` in `pi.ts`).
- The way to reach a machine is an `ssh` field. It is null for this machine. For a remote machine, it is the SSH command prefix that the Herdr client also uses, such as `["ssh", "-T", "-o", "BatchMode=yes", …, "agent-1"]`. `sshPrefix` in `src/herdr/targets.ts` builds it, and the server passes `Target.ssh` on.
- The AI module checks the Codex output against the schema and drops each link whose URL is not in the input.
- The interface: `readTranscript(agent, ssh)` returns `{ lastActivity, excerpt, firstPrompt, context }`. `context` comes from the newest `usage` item that the parsers make. For a Pi model, only Pi's catalog knows the window: `piContextWindow` in `src/conversation/read.ts` reads it. `summarizeAgent({ agent, workspace, text, from, firstPrompt }, codex)` returns `{ work, status, next, links }`, and `summarizeWorkspace(label, summaries, codex)` returns one line, and `classifyCleanup({ agent, text, from }, codex)` returns `CLEANUP_DONE` or `CLEANUP_IN_PROGRESS`. `codex` is `{ model, effort, fast }`, from the summaries section of `config.yaml`. `DEFAULT_CODEX` uses the effort `low`, after `docs/effort.org`.

The server owns everything around these calls:

- whether to call the AI module at all: `summaries.provider` in `config.yaml` can be `none`
- when to call the AI module, with up to `--concurrency` summaries at once
- skipping agents without new activity, unless "force" is on
- leaving out hidden sub-agents: they never enter the store in `src/server/state.ts`, so refreshes and transcript reads that start from the store skip them
- storing the summaries and marking outdated ones
- all Herdr calls

When an agent has no transcript, the AI module returns no excerpt. The server then reads the pane with `agent.read` (`source: "recent_unwrapped"`, as ANSI with the colors dropped: `readRecentText` in `src/herdr/client.ts`) and passes that text to the summary call.

## Lessons

- Herdr finds a subcommand such as `remote-api-bridge` only after it strips `--session NAME`. If the session value goes missing, for example as an empty shell variable, `remote-api-bridge` becomes the session name and herdr starts its TUI. `checkSessionName` and `shellQuote` in `src/herdr/` guard against that.
- Herdr subscriptions take dot names such as `pane.created`, but the events arrive with names such as `pane_created`. The dashboard treats every event as "reload the snapshot", so it never compares names.
- To fake an agent in a test session, run a stand-in process that Herdr recognizes, then set its status with `herdr pane report-agent`. Herdr drops a reported agent when it sees an idle shell, and it prompts or sends keys only to agents it knows whose process it sees. It identifies the process by `argv[0]`, so `exec -a omp bash -c '…'` works. `test/smoke.ts` shows how. NixOS's coreutils are one binary that also reads `argv[0]`, so `exec -a omp cat` fails.
- A `bun build --target bun` bundle finds the page's files only when it runs from inside `dist/`. So `just build` compiles one executable. When Nix packages it, the build must not strip it: the bundle sits at the end of the file.
- On the wire, `agent.read` takes `source: "recent_unwrapped"`. The CLI flag `herdr agent read --source` and BRIEF.org spell it `recent-unwrapped`.
- `Bun.spawn` passes on the environment that the process started with. Deleting a key from `process.env` does not reach child processes. To run a child without some variables, such as Codex without `HERDR_*`, pass `env` explicitly.
- To stop a process you started, find it by its port (`ss -ltnp`) or keep its PID. `pkill -f PATTERN` also matches the shell that runs the command, and kills it.
- `Bun.serve` closes a request after 10 s without traffic, and Bun's `fetch` gives up after 5 minutes without traffic. A long request, such as a refresh with `wait`, calls `server.timeout(req, 0)` on the server and passes `timeout: false` to `fetch`.
- `nix build` and `nix flake check` see only the files that git tracks. Stage a new file before you run them.
- Herdr watches a Claude stand-in itself and ignores `herdr pane report-agent` for it, so its state stays `unknown`. A check that needs a state change, such as a turn that ends unread, uses an `omp` stand-in. Herdr reads a Claude stand-in's screen, though: a dialog's footer, such as "Enter to confirm · Esc to cancel", makes it `blocked`, and a later line of `─` makes it `idle`. `test/smoke.ts` shows how.
- Herdr takes a reported session (`herdr pane report-agent-session`) only for an agent it knows. A stand-in run as `exec -a claude …` and reported with `--source herdr:claude --agent claude --agent-session-id ID` gets one; an `omp` stand-in does not. The first report sticks.
- Transcripts only grow, so a byte offset names a transcript line for good. The conversation page uses it as the entry ID, the cursor for older pages, and the SSE event ID.
- The window script cuts each line at 1 MB before it leaves the machine. The largest transcripts are large because of base64 screenshots: a 546 MB Codex rollout held 545 MB in 36 lines.
- Codex 0.166 writes "paginated" rollouts: the conversation is in `item_completed` events, and every line has an `ordinal`. Older rollouts have no `ordinal`. `codex.ts` tells them apart by it.
- Claude writes its transcript in bursts: a tool call shows up together with its result. So a running tool never shows on the conversation page.
- GNU `tail -F` notices that its reader went away only when its output is a pipe. `Bun.spawn` gives a child a socket, so a follower's `tail` outlives a server that dies without calling `stop()`. `--pid=$PPID` ends it then. On agent-1, a stopped follower left no `tail` behind. `stop()` still kills the process: cancelling Bun's read of its output did not end `tail`.
- Chrome does not anchor the scroll position at 0, so the conversation page keeps the distance to the bottom itself when it adds older entries.
- Bun's dev server answers 403 "Host header does not match the dev server" for the pages when the Host is not `127.0.0.1` or `localhost`, such as the tailnet name. Test the tailnet path with a built server.
- The CSP meta tag of both pages blocks Bun's hot reload under `just dev`. Reload the page by hand. A built server has no such errors.
- An ANSI pane read sends the pane nothing, but a text read of `recent` or `recent_unwrapped` on an idle alternate-screen app sends it mouse-wheel events, and with a line count Herdr refuses it while the agent works. See BRIEF.org, "Pane reads". Keep every pane read ANSI.
- Bun's dev server can put two linked stylesheets in the wrong order, so `conversation.css` imports `style.css` instead.
- `test/browser.ts` sends keys through the DevTools protocol (`Input.dispatchKeyEvent`). These events go straight to the page and skip the browser's own shortcuts, so the check cannot show which keys a real browser keeps, such as `C-n`. `docs/keys.org` says how to test that with real key events.
- Chrome's back-forward cache keeps a page that the browser left alive, with its SSE stream open. After six page loads on one host, the next load waits for a free connection. `test/browser.ts` turns the cache off with `--disable-features=BackForwardCache`.
- Herdr's `agent.start` runs only Herdr's own program for an agent kind, so the dashboard types `agent-commands`' line into a new shell with `pane.send_input`. A shell takes input typed right after `tab.create` or `workspace.create`.
- `workspace.create` starts the shell in the home folder, without an error, for a folder that does not exist, and for `~` or a relative path. So the server resolves the folder on the target first (`findFolder` in `actions.ts`). Herdr places a new workspace by its setting `new_workspace_position`, after the focused workspace in Robert's fork, so the server moves it.
- Chrome moves the focus off a closed dialog only at its next rendering, and a key event can come before the dialog's close event. So a quick next key would still go to the dialog's text field or the panel. `keyboard.ts` takes the focus off a closed dialog at each keydown, and the palette blurs its field when it closes.
- One `bun test` run runs its files one after another in one process, and they share the modules they import. So `test/browser.ts` resets its state when a file stops Chrome, and `test/session.ts` numbers the sessions of a process.
