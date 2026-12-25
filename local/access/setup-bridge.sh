#!/usr/bin/env bash
# Configure the local DSH plugin bridge (~/.dsh/dshbot/bridge.json) safely.
#
# Usage:
#   ./local/access/setup-bridge.sh [--url http://127.0.0.1:13080] [--skip-check]
set -euo pipefail

URL="http://127.0.0.1:13080"
TOKEN="${DSHBOT_CLOUD_TOKEN:-}"
CONFIG_PATH="${DSHBOT_CLOUD_CONFIG:-}"
SKIP_CHECK=false

while [[ $# -gt 0 ]]; do
  case "$1" in
    --url) URL="${2:-}"; shift 2 ;;
    --config) CONFIG_PATH="${2:-}"; shift 2 ;;
    --skip-check) SKIP_CHECK=true; shift ;;
    -h|--help)
      sed -n '2,5p' "$0" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *) echo "Unknown argument: $1" >&2; exit 2 ;;
  esac
done

URL="${URL%/}"
if [[ ! "$URL" =~ ^https?:// ]]; then
  echo "[dshbot] Error: --url must start with http:// or https://" >&2
  exit 2
fi

if [[ -z "$TOKEN" ]]; then
  read -r -s -p "[dshbot] Enter DSHBOT_API_TOKEN (input hidden): " TOKEN
  echo
fi
if [[ -z "$TOKEN" ]]; then
  echo "[dshbot] Error: token cannot be empty." >&2
  exit 2
fi

if [[ "$SKIP_CHECK" == false ]]; then
  echo "[dshbot] Checking ${URL}/dshbot-health ..."
  curl -fsS --max-time 10 "${URL}/dshbot-health" >/dev/null
  echo "[dshbot] Verifying Bearer token against ${URL}/dshbot-api/state ..."
  curl -fsS --max-time 10 -H "Authorization: Bearer ${TOKEN}" "${URL}/dshbot-api/state" >/dev/null
  echo "[dshbot] Token accepted!"
fi

if [[ -z "$CONFIG_PATH" ]]; then
  DSH_HOME_DIR="${DSH_HOME:-$HOME/.dsh}"
  CONFIG_PATH="${DSH_HOME_DIR}/dshbot/bridge.json"
fi

mkdir -p "$(dirname "$CONFIG_PATH")"
umask 077
DSHBOT_CFG_URL="$URL" DSHBOT_CFG_TOKEN="$TOKEN" DSHBOT_CFG_PATH="$CONFIG_PATH" node -e '
const fs = require("node:fs");
const data = JSON.stringify({ url: process.env.DSHBOT_CFG_URL, token: process.env.DSHBOT_CFG_TOKEN }, null, 2) + "\n";
fs.writeFileSync(process.env.DSHBOT_CFG_PATH, data, { mode: 0o600 });
'
chmod 600 "$CONFIG_PATH"

echo "[dshbot] Saved bridge config to: $CONFIG_PATH (mode 0600)"
echo "[dshbot] Done! Open DSH and click Retry on the DshbOT panel (no restart required)."
