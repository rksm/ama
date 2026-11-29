#!/usr/bin/env bash
# Pins nix/omnisession.nix to the latest OmniSession GitHub release using the
# release's published SHA256SUMS. Exits 0 without changing files when already
# current, and fails loudly without modifying nix/omnisession.nix if any
# supported platform archive is missing from the release.
set -euo pipefail

repo=$(git rev-parse --show-toplevel)
file="$repo/nix/omnisession.nix"
api_url=${OMNISESSION_API_URL:-https://api.github.com/repos/bvolpato/omnisession/releases/latest}
download_base=${OMNISESSION_DOWNLOAD_BASE:-https://github.com/bvolpato/omnisession/releases/download}
targets=(linux-x86_64 linux-aarch64 darwin-aarch64)

current=$(sed -n 's/^  version = "\([^"]*\)";/\1/p' "$file" | head -n 1)
if [ -z "$current" ]; then
  echo "Could not read current version from $file" >&2
  exit 1
fi

if [ -n "${OMNISESSION_VERSION:-}" ]; then
  version=${OMNISESSION_VERSION#v}
else
  tag=$(curl -fsSL "$api_url" | sed -n 's/.*"tag_name"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -n 1)
  version=${tag#v}
fi

if ! [[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+([-.][0-9A-Za-z.]+)?$ ]]; then
  echo "Invalid OmniSession release version: ${version:-<empty>}" >&2
  exit 1
fi

if [ "$version" = "$current" ]; then
  echo "omnisession $version (already current)"
  exit 0
fi

sums=$(curl -fsSL "$download_base/v$version/SHA256SUMS")

declare -A hashes=()
for target in "${targets[@]}"; do
  archive="omni-$target.tar.gz"
  hex=$(awk -v f="$archive" '$2 == f || $2 == "*" f { print $1; exit }' <<<"$sums")
  if ! [[ $hex =~ ^[0-9a-fA-F]{64}$ ]]; then
    echo "Release v$version is missing a valid SHA256SUMS entry for $archive" >&2
    exit 1
  fi
  hashes[$target]=$(nix hash convert --hash-algo sha256 --from base16 "$hex")
done

tmp=$(mktemp "$file.XXXXXX")
trap 'rm -f -- "$tmp"' EXIT
cp "$file" "$tmp"

sed -i "s/^  version = \"[^\"]*\";/  version = \"$version\";/" "$tmp"
for target in "${targets[@]}"; do
  sri=${hashes[$target]}
  sed -i "/target = \"$target\";/{n;s|hash = \"[^\"]*\";|hash = \"$sri\";|}" "$tmp"
done

mv "$tmp" "$file"
trap - EXIT
echo "omnisession $current -> $version"
