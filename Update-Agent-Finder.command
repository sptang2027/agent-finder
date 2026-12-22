#!/bin/bash
set -u
cd "$(dirname "$0")" || exit 1

echo
echo "======================================"
echo "  agent-finder · Update (macOS)"
echo "======================================"
echo

chmod +x mac/update.sh mac/install.sh 2>/dev/null

if ./mac/update.sh; then
  :
else
  echo
  echo "❌ Update failed. Please check the error output above."
fi

echo
read -r -n 1 -s -p "Press any key to close…"
echo
