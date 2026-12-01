#!/usr/bin/env bash
set -euo pipefail
ROOT="$(dirname "$(realpath "$0")")"
source "$ROOT/tool-paths.sh"
PYTHON="${VERA_LIVE_PYTHON:-python3}"
if [ -z "${VERA_LIVE_PYTHON:-}" ] && [ -x "$ROOT/.local-live-venv/bin/python" ]; then
  PYTHON="$ROOT/.local-live-venv/bin/python"
fi
needs_phone=1
for arg in "$@"; do
  case "$arg" in
    --help|-h|--replay|--replay=*) needs_phone=0 ;;
  esac
done
if [ "$needs_phone" = 1 ]; then
  HDC="$(vera_hdc_dir)/hdc"
  exec "$PYTHON" -u "$ROOT/tools/local-live-render.py" --hdc "$HDC" "$@"
else
  exec "$PYTHON" -u "$ROOT/tools/local-live-render.py" "$@"
fi
