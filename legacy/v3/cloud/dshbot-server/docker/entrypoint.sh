#!/bin/sh
set -eu

if [ -z "${DSHBOT_CHROMIUM:-}" ]; then
  found="$(find "${PLAYWRIGHT_BROWSERS_PATH:-/opt/ms-playwright}" -name chrome -type f 2>/dev/null | head -n 1 || true)"
  if [ -n "$found" ]; then
    export DSHBOT_CHROMIUM="$found"
  fi
fi

exec node src/main.js
