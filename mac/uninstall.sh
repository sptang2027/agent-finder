#!/bin/zsh
if [ -z "${ZSH_VERSION:-}" ]; then exec /bin/zsh "$0" "$@"; fi
# agent-finder · macOS uninstaller
set -euo pipefail

LABEL="com.sptang.agent-finder"
DEST_PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"

launchctl bootout "gui/$(id -u)" "$DEST_PLIST" 2>/dev/null || true
rm -f "$DEST_PLIST"

echo "✅ agent-finder daemon stopped and removed from LaunchAgents."
echo "   Antigravity.app was never modified."
echo "   Note: If AGY Plus is installed, its LaunchAgent was left untouched."
