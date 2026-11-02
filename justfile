# Run the recipes in the nix dev shell (direnv loads it).

# List the recipes.
default:
    @just --list

# Install the dependencies from bun.lock.
install:
    bun install --frozen-lockfile

# Run the server and reload it on changes.
dev *args: install
    bun --hot src/main.ts {{ args }}

# Run the unit tests.
# --pass-with-no-tests is for the empty project; drop it once tests exist.
test *args: install
    bun test --pass-with-no-tests {{ args }}

# Check types, lint, and formatting.
check: install
    tsc --noEmit
    biome check --error-on-warnings .

# Fix formatting and the lint findings that biome can fix safely.
fmt:
    biome check --write .

# Bundle the server and the page into dist/.
build: install
    bun build src/main.ts --target bun --outdir dist

# Build, then run the bundled server.
serve *args: build
    bun dist/main.js {{ args }}
