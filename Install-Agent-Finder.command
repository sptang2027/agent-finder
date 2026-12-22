#!/bin/bash
set -u
cd "$(dirname "$0")" || exit 1

echo
echo "======================================"
echo "  agent-finder · Install (macOS)"
echo "======================================"
echo

chmod +x mac/install.sh mac/update.sh mac/uninstall.sh 2>/dev/null

if ./mac/install.sh; then
  :
else
  echo
  echo "❌ Installation failed. Please check the error output above."
fi

echo
read -r -n 1 -s -p "Press any key to close…"
echo
