#!/bin/zsh
if [ -z "${ZSH_VERSION:-}" ]; then exec /bin/zsh "$0" "$@"; fi
# agent-finder · macOS updater
set -euo pipefail

ROOT="${0:A:h}"
REPO_ROOT="${ROOT:h}"
cd "$REPO_ROOT" || exit 1

say() { printf '%s\n' "$*"; }

say "== Updating agent-finder =="

if [[ ! -d "$REPO_ROOT/.git" ]]; then
  say "❌ Not a git repository. Please download the latest release from GitHub."
  exit 1
fi

command -v git >/dev/null 2>&1 || { say "❌ git not found."; exit 1; }

say "→ Fetching updates…"
if ! git fetch --all --tags --prune; then
  say "❌ git fetch failed. No changes were made."
  exit 1
fi

LOCAL="$(git rev-parse HEAD)"
REMOTE="$(git rev-parse '@{u}' 2>/dev/null || echo "$LOCAL")"

if [[ "$LOCAL" == "$REMOTE" ]]; then
  say "✅ Already up to date ($(cat VERSION 2>/dev/null || echo '?'))"
else
  if ! git pull --ff-only; then
    say "❌ Fast-forward pull failed. Please resolve local changes first."
    exit 1
  fi
  say "✅ Updated to $(cat VERSION 2>/dev/null || echo 'latest')"
fi

if [[ -f "$REPO_ROOT/tools/build.mjs" ]] && command -v node >/dev/null 2>&1; then
  node "$REPO_ROOT/tools/build.mjs" --check >/dev/null 2>&1 || node "$REPO_ROOT/tools/build.mjs"
fi

say "→ Refreshing LaunchAgent…"
"$ROOT/install.sh"
