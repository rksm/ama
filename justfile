# Run the recipes in the nix dev shell (direnv loads it).

# List the recipes.
default:
    @just --list

# Install the dependencies from bun.lock. Recipes that start at the same time
# would each install into node_modules, and two installs at once fail with
# EEXIST, so each waits for its turn on a lock of bun.lock.
install:
    flock bun.lock bun install --frozen-lockfile --omit optional

# Run the server and restart it on changes.
dev *args: install
    bun --watch src/main.ts serve {{ args }}

# Run the unit tests. Each write of an agent's record syncs it to disk, which
# took 5 ms on storm's disk and half the time of src/runner/runner.test.ts. So
# the tests' temporary files go into the runtime folder, in RAM, if there is one.
test *args: install
    TMPDIR="${XDG_RUNTIME_DIR:-${TMPDIR:-/tmp}}" bun test {{ args }}

# Run the smoke test against fake agents as real units (test/fake-session.ts).
# It runs without any HERDR_* variable, so nothing in it can reach Robert's session.
smoke: install
    for v in $(env | grep -o '^HERDR_[A-Za-z0-9_]*'); do unset "$v"; done; bun test ./test/smoke.ts

# Run the machine commands with real systemd user units and the fake harness.
# Each check uses a session and folders of its own, and kills only its own units.
units: install
    bun test ./test/units.ts

# Run the smoke check of the machine layer: fake agents as real units, prompted,
# answered, killed, resumed, and watched through a stand-in for SSH. Like units,
# it uses a session and folders of its own, and kills only its own units.
smoke-machine: install
    bun test ./test/smoke-machine.ts

# Run the crash check of routines: ama routine tick with runs as fake agents in
# real units, cut at each step, with a crashed run and a reboot. Like units, it
# uses a session and folders of its own, and kills only its own units.
routines: install
    bun test ./test/routines.ts ./test/waits.ts

# Run a dashboard on a session of fake agents as real units, and read its state.
# Like units, it uses a session and folders of its own, and kills only its own units.
dashboard-units: install
    bun test ./test/dashboard-units.ts

# Run the base of the live code with real units: a test service on
# nix/launcher.sh and nix/rollback.sh (through nix/launchd-serve.sh on macOS,
# which uses gui/<uid> and needs a logged-in GUI session), fake agents, and
# applies of good and broken commits in a scratch copy of this worktree. Like
# units, it uses a session and folders of its own, and stops only its own units.
live: install
    bun test ./test/live.ts

# Run the live checks of the harnesses: each real harness at the version that
# flake.lock pins, through Robert's wrapper of it, as a real unit in folders of
# its own. Its turns go to cheap models and cost a few cents.
live-harnesses: install
    bun test ./test/live-harnesses.ts

# Run the live check of routines: real runs of a routine outside the sandbox on
# Claude Code's lean profile and Haiku, with the triage on gpt-6-luna, ticked
# by hand, as real units in folders of their own. It costs a few cents.
routines-live: install
    bun test ./test/routines-live.ts

# Press the pages' keys in headless Chrome, against fake agents as real units
# (test/fake-session.ts), each file in a session and folders of its own. It runs
# every check in test/keys*.ts, or with ARGS what bun test picks from them. Name
# the file, as in `just keys ./test/keys.ts -t "narrows"`: with only -t, bun
# test searches the unit tests instead. Like smoke, it runs without any HERDR_*
# variable.
[positional-arguments]
keys *ARGS: install
    for v in $(env | grep -o '^HERDR_[A-Za-z0-9_]*'); do unset "$v"; done; if [ $# -eq 0 ]; then set -- ./test/keys*.ts; fi; bun test "$@"

# Run the Electron desktop app checks (test/app*.ts) in a private headless display,
# against a test dashboard of fake agents. Never touches Robert's display or agents.
[positional-arguments]
app *ARGS: install
    for v in $(env | grep -o '^HERDR_[A-Za-z0-9_]*'); do unset "$v"; done; if [ $# -eq 0 ]; then set -- ./test/app*.ts; fi; bun test "$@"

# Check types, lint, and formatting.
check: install
    tsc --noEmit
    biome check --error-on-warnings .

# Each check's output goes to a log, which stays when the check fails.
# Run all the checks side by side, and print each one's result and time.
checks: install
    #!/usr/bin/env bash
    logs=$(mktemp -d "${TMPDIR:-/tmp}/ama-checks-XXXXXX")
    for check in check test keys smoke units smoke-machine dashboard-units live; do
      (
        start=$SECONDS
        if just "$check" >"$logs/$check.log" 2>&1; then
          echo "ok    $check ($((SECONDS - start)) s)"
          rm "$logs/$check.log"
        else
          echo "FAIL  $check ($((SECONDS - start)) s): $logs/$check.log"
        fi
      ) &
    done
    wait
    rmdir "$logs" 2>/dev/null || { echo "Some checks failed."; exit 1; }

# Fix formatting and the lint findings that biome can fix safely.
fmt:
    biome check --write .

# Build one executable, dist/ama, with the server and the page in it.
# A plain `--target bun` bundle finds the page's files only from inside dist/.
build: install
    bun build src/main.ts --compile --production --outfile dist/ama

# Update the harnesses (llm-agents), Claude Agent SDK, and OmniSession, check
# them, and put them live and into main (AGENTS.md, "Updating the harnesses").
update-harnesses:
    nix develop -c nix/update-harnesses.sh

# Pin nix/omnisession.nix to the latest OmniSession release.
update-omnisession:
    nix/update-omnisession.sh

# Deploy the pushed main to this machine or the named NixOS hosts, after Robert says so.
deploy *hosts: install
    nix/deploy.sh {{ hosts }}

# Measure empirical Antigravity prompt-cache ceilings from local transcripts
# and print a suggested ANTIGRAVITY_CACHE_LIFE table for src/conversation/cache.ts.
agy-cache-life *args: install
    bun scripts/agy-cache-life.ts {{ args }}

# How an agent took its messages, from its Claude Code transcript: turns per
# message, their cache reads, drains, and senders (src/runner/queue.ts).
queue-stats *args: install
    bun scripts/queue-stats.ts {{ args }}

# Compare local Codex prompt-cache hit rates with CODEX_CACHE_LIFE.
codex-cache-life *args: install
    bun scripts/codex-cache-life.ts {{ args }}

# Build, then run the executable.
serve *args: build
    dist/ama serve {{ args }}
