#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SRC_DIR="${SCRIPT_DIR}/ahub-routines"
PLUGIN_ROOT="${XDG_CONFIG_HOME:-$HOME/.config}/mynote/plugins"
DEST_DIR="${PLUGIN_ROOT}/ahub-routines"

if [[ ! -f "${SRC_DIR}/plugin.toml" || ! -f "${SRC_DIR}/main.py" ]]; then
  echo "ERROR: Missing ahub-routines plugin files in ${SRC_DIR}" >&2
  exit 1
fi

mkdir -p "${DEST_DIR}"
cp "${SRC_DIR}/plugin.toml" "${DEST_DIR}/plugin.toml"
cp "${SRC_DIR}/main.py" "${DEST_DIR}/main.py"
chmod 755 "${DEST_DIR}/main.py"

echo "Installed ahub-routines -> ${DEST_DIR}"

if command -v mynote >/dev/null 2>&1; then
  mynote ext ls --json
else
  echo "WARNING: 'mynote' CLI not found on PATH; skipping ext ls check." >&2
fi
