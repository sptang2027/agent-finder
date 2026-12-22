#!/bin/bash
set -u
cd "$(dirname "$0")" || exit 1

echo
echo "======================================"
echo "  agent-finder · Uninstall (macOS)"
echo "======================================"
echo

chmod +x mac/uninstall.sh 2>/dev/null

if ./mac/uninstall.sh; then
  :
else
  echo
  echo "❌ Uninstall failed. Please check the error output above."
fi

echo
read -r -n 1 -s -p "Press any key to close…"
echo
