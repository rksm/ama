# Run the recipes in the nix dev shell (direnv loads it).

# List the recipes.
default:
    @just --list

# Install the dependencies from bun.lock.
install:
    bun install --frozen-lockfile

# Run the server and restart it on changes.
dev *args: install
    bun --watch src/main.ts {{ args }}

# Run the unit tests.
test *args: install
    bun test {{ args }}

# Run the smoke test against a throwaway Herdr session.
smoke: install
    bun test ./test/smoke.ts

# Check types, lint, and formatting.
check: install
    tsc --noEmit
    biome check --error-on-warnings .

# Fix formatting and the lint findings that biome can fix safely.
fmt:
    biome check --write .

# Build one executable with the server and the page in it.
# A plain `--target bun` bundle finds the page's files only from inside dist/.
build: install
    bun build src/main.ts --compile --production --outfile dist/herdr-dashboard

# Build, then run the executable.
serve *args: build
    dist/herdr-dashboard {{ args }}
