#!/usr/bin/env bash
# One-command self-hosted setup for DshbOT (Docker Compose).
#
# Usage:
#   ./scripts/setup-cloud.sh
#   ./scripts/setup-cloud.sh --with-browser --port 13080 --model deepseek-chat
#
# Creates .env (chmod 600) with a generated DSHBOT_API_TOKEN if missing,
# builds & starts the container(s), and waits for /dshbot-health to report ready.
# Secrets are never printed to stdout.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

WITH_BROWSER=false
PORT=""
BASE_URL=""
MODEL=""
NON_INTERACTIVE=false

while [[ $# -gt 0 ]]; do
  case "$1" in
    --with-browser) WITH_BROWSER=true; shift ;;
    --port) PORT="${2:-}"; shift 2 ;;
    --base-url) BASE_URL="${2:-}"; shift 2 ;;
    --model) MODEL="${2:-}"; shift 2 ;;
    --non-interactive) NON_INTERACTIVE=true; shift ;;
    -h|--help)
      sed -n '2,9p' "$0" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *) echo "Unknown argument: $1" >&2; exit 2 ;;
  esac
done

if ! command -v docker >/dev/null 2>&1; then
  echo "[dshbot] Error: docker is not installed. Install Docker Engine first." >&2
  exit 1
fi
if ! docker compose version >/dev/null 2>&1; then
  echo "[dshbot] Error: 'docker compose' plugin is not available." >&2
  exit 1
fi

gen_token() {
  if command -v openssl >/dev/null 2>&1; then
    openssl rand -hex 32
  else
    head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n'
  fi
}

get_env() {
  local key="$1"
  [[ -f .env ]] || return 1
  grep -E "^${key}=" .env | tail -n1 | cut -d= -f2-
}

set_env() {
  local key="$1" val="$2"
  local tmp
  tmp="$(mktemp)"
  if [[ -f .env ]]; then
    grep -v -E "^${key}=" .env > "$tmp" || true
  fi
  printf '%s=%s\n' "$key" "$val" >> "$tmp"
  mv "$tmp" .env
  chmod 600 .env
}

if [[ ! -f .env ]]; then
  cp .env.example .env
  chmod 600 .env
  echo "[dshbot] Created .env from .env.example (mode 0600)."
fi

API_TOKEN="$(get_env DSHBOT_API_TOKEN || true)"
if [[ -z "$API_TOKEN" || "$API_TOKEN" == replace-with-* ]]; then
  set_env DSHBOT_API_TOKEN "$(gen_token)"
  echo "[dshbot] Generated a fixed DSHBOT_API_TOKEN in .env."
fi

LLM_KEY="$(get_env DSHBOT_LLM_API_KEY || true)"
if [[ -z "$LLM_KEY" || "$LLM_KEY" == replace-with-* ]]; then
  if [[ -n "${DSHBOT_LLM_API_KEY:-}" ]]; then
    set_env DSHBOT_LLM_API_KEY "$DSHBOT_LLM_API_KEY"
  elif [[ "$NON_INTERACTIVE" == true ]]; then
    echo "[dshbot] Error: DSHBOT_LLM_API_KEY is not set in .env or environment." >&2
    exit 2
  else
    read -r -s -p "[dshbot] Enter DSHBOT_LLM_API_KEY (input hidden): " INPUT_KEY
    echo
    if [[ -z "$INPUT_KEY" ]]; then
      echo "[dshbot] Error: DSHBOT_LLM_API_KEY cannot be empty." >&2
      exit 2
    fi
    set_env DSHBOT_LLM_API_KEY "$INPUT_KEY"
    unset INPUT_KEY
  fi
fi

if [[ -n "$PORT" ]]; then set_env DSHBOT_PORT "$PORT"; fi
if [[ -n "$BASE_URL" ]]; then set_env DSHBOT_LLM_BASE_URL "$BASE_URL"; fi
if [[ -n "$MODEL" ]]; then set_env DSHBOT_LLM_MODEL "$MODEL"; fi

ACTIVE_PORT="$(get_env DSHBOT_PORT || echo 13080)"
ACTIVE_PORT="${ACTIVE_PORT:-13080}"

COMPOSE_ARGS=()
if [[ "$WITH_BROWSER" == true ]]; then
  COMPOSE_ARGS+=(--profile browser)
  if [[ -z "$(get_env DSHBOT_BROWSER_URL || true)" ]]; then
    set_env DSHBOT_BROWSER_URL "http://browser:8787"
  fi
fi

echo "[dshbot] Building and starting services..."
docker compose "${COMPOSE_ARGS[@]}" up -d --build

HEALTH_URL="http://127.0.0.1:${ACTIVE_PORT}/dshbot-health"
echo "[dshbot] Waiting for ${HEALTH_URL} ..."
for i in $(seq 1 30); do
  if curl -fsS --max-time 3 "$HEALTH_URL" >/dev/null 2>&1; then
    echo "[dshbot] Service is healthy!"
    echo "[dshbot] Next step (local DSH machine):"
    echo "  1. Forward port ${ACTIVE_PORT} (if remote) via SSH tunnel or Connect-DshbOT.ps1."
    echo "  2. Run scripts/access/Setup-Bridge.ps1 (Windows) or scripts/access/setup-bridge.sh (macOS/Linux)"
    echo "     using the DSHBOT_API_TOKEN stored in $ROOT_DIR/.env."
    echo "  (Token is stored securely in .env and was not printed.)"
    exit 0
  fi
  sleep 2
done

echo "[dshbot] Warning: service did not report healthy within 60s. Check logs with:" >&2
echo "  docker compose logs --tail=50 dshbot" >&2
exit 1
