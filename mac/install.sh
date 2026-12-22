#!/bin/zsh
if [ -z "${ZSH_VERSION:-}" ]; then exec /bin/zsh "$0" "$@"; fi
# agent-finder · macOS installer (zero-dependency, zero-patch)
set -euo pipefail

ROOT="${0:A:h}"            # .../mac
REPO_ROOT="${ROOT:h}"      # repository root
LABEL="com.sptang.agent-finder"
PLIST_NAME="$LABEL.plist"
SRC_PLIST="$ROOT/launchagents/$PLIST_NAME"
DEST_PLIST="$HOME/Library/LaunchAgents/$PLIST_NAME"
BIN_SCRIPT="$ROOT/bin/agent-finder.js"
GENERATED_OVERLAY="$ROOT/bin/overlay.generated.mjs"
LOG_DIR="$ROOT/logs"

say() { printf '%s\n' "$*"; }
die() { printf '\n❌ Error: %s\n' "$*" >&2; exit 1; }

say "== agent-finder Installer (macOS · Antigravity Desktop) =="

# 1) Platform check
if [[ "$(uname -s)" != "Darwin" ]]; then
  die "agent-finder currently supports macOS only (detected: $(uname -s))."
fi

# 2) Locate Antigravity.app
APP_DIR=""
for _d in "/Applications/Antigravity.app" "$HOME/Applications/Antigravity.app"; do
  if [[ -d "$_d" ]]; then APP_DIR="$_d"; break; fi
done
if [[ -z "$APP_DIR" ]]; then
  die "Could not find Antigravity.app in /Applications or ~/Applications."
fi
say "✅ Found Antigravity Desktop: $APP_DIR"

# 3) Node.js 22+
NODE_BIN="$(command -v node || true)"
if [[ -z "$NODE_BIN" ]]; then
  for _c in /opt/homebrew/bin/node /usr/local/bin/node "$HOME/.volta/bin/node" "$HOME/.local/bin/node"; do
    if [[ -x "$_c" ]]; then NODE_BIN="$_c"; break; fi
  done
fi
if [[ -z "$NODE_BIN" ]]; then
  _nvm_bin=$(ls -d "$HOME"/.nvm/versions/node/*/bin/node 2>/dev/null | sort -V | tail -1 || true)
  [[ -n "$_nvm_bin" ]] && NODE_BIN="$_nvm_bin"
fi
[[ -n "$NODE_BIN" ]] || die "Node.js 22+ is required. Install from https://nodejs.org"
NODE_MAJOR="$("$NODE_BIN" -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
if (( ${NODE_MAJOR:-0} < 22 )); then
  die "Node.js 22+ is required (found $("$NODE_BIN" -v))."
fi
say "✅ Node.js $("$NODE_BIN" -v)"
if ! "$NODE_BIN" -e 'require("node:sqlite")' >/dev/null 2>&1; then
  say "⚠️  node:sqlite is unavailable (Node.js 22.13+ recommended). In-page timeline & DOM search will still work; pre-compact & cross-conversation project history will be skipped."
fi

# 4) Build overlay bundle if missing
if [[ ! -f "$GENERATED_OVERLAY" && -f "$REPO_ROOT/tools/build.mjs" ]]; then
  say "→ Building overlay bundle…"
  "$NODE_BIN" "$REPO_ROOT/tools/build.mjs"
fi
[[ -f "$GENERATED_OVERLAY" ]] || die "Missing $GENERATED_OVERLAY. Run: node tools/build.mjs"

# 5) Permissions & LaunchAgent registration
mkdir -p "$HOME/Library/LaunchAgents" "$LOG_DIR"
chmod +x "$BIN_SCRIPT" "$REPO_ROOT/tools/build.mjs" \
  "$REPO_ROOT/Install-Agent-Finder.command" \
  "$REPO_ROOT/Update-Agent-Finder.command" \
  "$REPO_ROOT/Uninstall-Agent-Finder.command" 2>/dev/null || true

sed -e "s#__NODE_BIN__#$NODE_BIN#g" \
    -e "s#__AGENT_FINDER_SCRIPT__#$BIN_SCRIPT#g" \
    -e "s#__LOG_DIR__#$LOG_DIR#g" \
    "$SRC_PLIST" > "$DEST_PLIST"
plutil -lint "$DEST_PLIST" >/dev/null || die "Generated LaunchAgent plist is invalid."

launchctl bootout "gui/$(id -u)" "$DEST_PLIST" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$DEST_PLIST"
launchctl kickstart -k "gui/$(id -u)/$LABEL"

STARTED=0
for _i in {1..12}; do
  if launchctl print "gui/$(id -u)/$LABEL" >/dev/null 2>&1; then
    JOBS_SNAPSHOT="$(launchctl list 2>/dev/null || true)"
    if printf '%s\n' "$JOBS_SNAPSHOT" | awk -v lbl="$LABEL" '$3 == lbl && $1 != "-" { found=1 } END { exit(found ? 0 : 1) }'; then
      STARTED=1
      break
    fi
  fi
  if (( _i < 12 )); then
    sleep 0.5
  fi
done
if (( STARTED == 1 )); then
  say "✅ agent-finder daemon started (LaunchAgent · event-driven CDP)"
else
  die "Daemon failed to start. Check logs: $LOG_DIR/agent-finder.err.log"
fi

say ""
say "🎉 Installation complete!"
say ""
say "Good to know:"
say "  · Antigravity.app was NOT modified (original Google code signature intact)."
say "  · On cold launch via the original icon, Antigravity automatically restarts once within 3–10 seconds so the daemon can attach over local loopback CDP."
say "  · Coexists seamlessly with AGY Plus (shared relaunch lock + optional annotation bridge)."
say "  · Right-click the Find button (or open search with Cmd+Shift+K) to switch Theme, Language (Auto/中文/EN), Side Timeline, and Shortcut."
say ""
say "Useful commands:"
say "  Status:    node mac/bin/agent-finder.js --status"
say "  Update:    ./mac/update.sh"
say "  Uninstall: ./mac/uninstall.sh"
say "  Service:   launchctl list | grep agent-finder"
