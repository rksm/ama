---
name: logs
description: Inspect runtime status of all-my-agents with `ama status` and read or follow component logs with `ama logs`. Use when checking why an agent, server, desktop app, browser page, SSH watch, or subsystem failed, or when Robert gives you an `ama:log:...` link.
---

# Runtime status and component logs

You run as an agent of all-my-agents (`ama`). The dashboard tracks every runtime component — dashboard servers, remote machines and SSH watches, the routines' timers, connected Ama desktop apps, open browser pages, internal subsystems, live-change history, and agent runners — and exposes their status and logs over HTTP. `ama status` and `ama logs` read them from the dashboard on this machine (or `--url` / `$AMA_URL`).

## Check runtime status

```bash
ama status                        # compact summary of live commit, issues, components, and runners
ama status --machine storm        # filter to one machine (by label or ID)
ama status --all-closed           # include all older closed runners
ama status --links                # add a copyable Markdown list of all ama:log:... links
ama status --json                 # raw StatusSnapshot JSON
```

Every component row and active issue prints its `ama:log:...` link so you can read it with `ama logs` or link it in your reply.

## Read and follow logs

```bash
ama logs ama:log:runner:storm:quiet-otter-k7m2x
ama logs 'ama:log:runner:storm:quiet-otter-k7m2x?source=unit'
ama logs runner/quiet-otter-k7m2x --source merged --lines 200
ama logs runner/agent-1/quiet-otter-k7m2x --follow
ama logs server --source journal --lines 100
ama logs watch/agent-1
ama logs live --machine storm
ama logs routines/agent-1
ama logs app/a1b2c3d4
ama logs page/page-1a2b
ama logs copilot
```

- Pass any `ama:log:...` link directly (quote links containing `?` for the shell), or a shorthand target: `server`, `server/MACHINE`, `runner/ID`, `runner/MACHINE/ID`, `watch/MACHINE`, `live`, `live/MACHINE`, `routines`, `routines/MACHINE`, `app/ID`, `page/ID`, `subsystem/NAME`, or `copilot`, `quota`, `auto`, `mcp`.
- `--machine LABEL` sets the machine for `server`, `live`, `routines`, `watch`, and `runner/ID` (defaults to the dashboard's own machine for `server`, `live`, `routines`, and `runner/ID`).
- `--source` selects or overrides the log source:
  - Runners: `runner` (`runner.log`, default), `unit` (OS systemd/launchd unit journal), or `merged` (chronological mix of both).
  - Servers: `ring` (in-memory ring buffer) or `journal` (OS service log).
- `--lines N` fetches the last `N` entries.
- `--follow` (`-f`) streams new entries live over SSE after the initial tail until you stop it. When the dashboard ends the stream, as on a restart, it prints `The log stream ended.` on stderr and exits with 1; run it again to go on.
- `--json` prints the `LogChunk` JSON, or NDJSON `LogEntry` objects when combined with `--follow`.
- `--raw` writes terminal escape codes unchanged; in a terminal only color codes (SGR) pass through, and piped output strips colors and other terminal control codes.

## Log links (`ama:log:...`)

When you point Robert at a log in your reply or in a note, link it as Markdown `[label](ama:log:...)` so clicking it opens the log viewer in the dashboard:

- Runner: `ama:log:runner:<machine>:<id>` (optional `?source=runner|unit|merged`)
- Dashboard server: `ama:log:server:<machine>` (optional `?source=ring|journal`)
- SSH watch: `ama:log:watch:<machine>`
- Live-change history: `ama:log:live:<machine>`
- Ama desktop app: `ama:log:app:<app-id>`
- Browser page: `ama:log:page:<page-id>`
- Server subsystem: `ama:log:subsystem:<name>` (`copilot`, `quota`, `auto`, `mcp`)
- Routines' timer: `ama:log:routines:<machine>`: what each tick of the routines did, one line per routine and thing; a tick that did nothing writes nothing
