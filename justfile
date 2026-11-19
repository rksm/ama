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
    bun --watch src/main.ts {{ args }}

# Run the unit tests.
test *args: install
    bun test {{ args }}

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

# Run a dashboard on a session of fake agents as real units, and read its state.
# Like units, it uses a session and folders of its own, and kills only its own units.
dashboard-units: install
    bun test ./test/dashboard-units.ts

# Run the base of the live code with real units: a test service on
# nix/launcher.sh and nix/rollback.sh, fake agents, and applies of good and
# broken commits in a scratch copy of this worktree. Like units, it uses a
# session and folders of its own, and stops only its own units.
live: install
    bun test ./test/live.ts

# Press the pages' keys in headless Chrome, against fake agents as real units
# (test/fake-session.ts), each file in a session and folders of its own. It runs
# every check in test/keys*.ts. Like smoke, it runs without any HERDR_* variable.
keys: install
    for v in $(env | grep -o '^HERDR_[A-Za-z0-9_]*'); do unset "$v"; done; bun test ./test/keys*.ts

# Check types, lint, and formatting.
check: install
    tsc --noEmit
    biome check --error-on-warnings .

# Fix formatting and the lint findings that biome can fix safely.
fmt:
    biome check --write .

# Summarize agents with Codex, without the server. See src/summarize.ts.
summarize *args: install
    bun src/summarize.ts {{ args }}

# Build one executable, dist/ama, with the server and the page in it.
# A plain `--target bun` bundle finds the page's files only from inside dist/.
build: install
    bun build src/main.ts --compile --production --outfile dist/ama

# Deploy the pushed main to this machine or the named NixOS hosts, after Robert says so.
deploy *hosts: install
    nix/deploy.sh {{ hosts }}

# Build, then run the executable.
serve *args: build
    dist/ama {{ args }}

# The commit of herdr-dashboard's main up to which this project took each commit
# or left it out on purpose. AGENTS.md, "This project and herdr-dashboard", says
# how a sync goes.
herdr_dashboard_synced := "fda2d8a335b4a59b1f590c0e244bd5aab837302f"

# List the commits that herdr-dashboard's main got since the last sync, oldest first.
herdr-dashboard-news:
    git fetch -q git@github.com:rksm/herdr-dashboard.git main
    git log --oneline --reverse {{ herdr_dashboard_synced }}..FETCH_HEAD
