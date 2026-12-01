#!/usr/bin/env bash
# Option 5: start MLX vault + auth proxy + Cloudflare quick tunnel for one coaching session.
# Not 24/7 — run stop-mac-vault-session.sh (or sleep the Mac) when done.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
# Default vault = V3 MLX. Rollback: VAULT_MODEL_TAG=v2 bash scripts/start-mac-vault-session.sh
TAG="${VAULT_MODEL_TAG:-v3}"
MODEL_SRC="${ROOT}/models/empathy-coach-qwen14-merged-${TAG}-mlx-4bit"
# Symlink without spaces — mlx_lm.server is fragile with spaced paths
mkdir -p "${HOME}/models"
MODEL="${HOME}/models/empathy-coach-qwen14-merged-${TAG}-mlx-4bit"
ln -sfn "$MODEL_SRC" "$MODEL"
KEYFILE="${VAULT_KEY_FILE:-/tmp/shifted-vault-api-key}"
PROXY_PORT="${VAULT_PROXY_PORT:-8090}"
CF_BIN="${CLOUDFLARED_BIN:-/tmp/cloudflared}"
export PATH="${HOME}/Library/Python/3.9/bin:${PATH}"

if [[ ! -f "$MODEL_SRC/config.json" || ! -f "$MODEL_SRC/tokenizer.json" ]]; then
  echo "MLX model missing. Run: bash scripts/convert-merged-to-mlx-4bit.sh" >&2
  exit 1
fi

if [[ ! -x "$CF_BIN" ]]; then
  if command -v cloudflared >/dev/null 2>&1; then
    CF_BIN="$(command -v cloudflared)"
  else
    echo "cloudflared not found at $CF_BIN (and not on PATH)." >&2
    echo "Install: https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/" >&2
    exit 1
  fi
fi

[[ -s "$KEYFILE" ]] || openssl rand -hex 24 > "$KEYFILE"
export VAULT_API_KEY="$(cat "$KEYFILE")"
export VAULT_UPSTREAM="http://127.0.0.1:8080"
export VAULT_PROXY_PORT="$PROXY_PORT"
export VAULT_MODEL_PATH="$MODEL"

# Clean previous session processes (not keepalive loops)
pkill -f "mlx_lm server" 2>/dev/null || true
pkill -f "vault_auth_proxy.py" 2>/dev/null || true
pkill -f "cloudflared tunnel --url http://127.0.0.1:${PROXY_PORT}" 2>/dev/null || true
sleep 1

echo "Starting mlx_lm.server on :8080…"
cd "$ROOT"
# nohup + disown so the vault survives the starter shell exiting
nohup python3 -m mlx_lm server \
  --model "$MODEL" \
  --host 127.0.0.1 \
  --port 8080 \
  --max-tokens 800 \
  --temp 0.5 \
  > /tmp/mlx-vault-server.log 2>&1 &
echo $! > /tmp/mlx-vault-server.pid
disown || true

echo "Waiting for MLX /v1/models…"
ready=0
for _ in $(seq 1 90); do
  if curl -sf "http://127.0.0.1:8080/v1/models" >/dev/null 2>&1; then
    ready=1
    break
  fi
  if ! kill -0 "$(cat /tmp/mlx-vault-server.pid)" 2>/dev/null; then
    echo "mlx_lm.server died — see /tmp/mlx-vault-server.log" >&2
    exit 1
  fi
  sleep 2
done
if [[ "$ready" -ne 1 ]]; then
  echo "MLX did not become ready in time — see /tmp/mlx-vault-server.log" >&2
  exit 1
fi

echo "Starting auth proxy on :${PROXY_PORT}…"
nohup python3 "${ROOT}/scripts/vault_auth_proxy.py" > /tmp/mlx-vault-proxy.log 2>&1 &
echo $! > /tmp/mlx-vault-proxy.pid
disown || true
sleep 1

echo "Starting Cloudflare quick tunnel…"
: > /tmp/cloudflared-vault.log
nohup "$CF_BIN" tunnel --url "http://127.0.0.1:${PROXY_PORT}" >> /tmp/cloudflared-vault.log 2>&1 &
echo $! > /tmp/cloudflared-vault.pid
disown || true

PUBLIC_URL=""
for _ in $(seq 1 30); do
  PUBLIC_URL="$(grep -oE 'https://[-a-z0-9]+\.trycloudflare\.com' /tmp/cloudflared-vault.log | head -1 || true)"
  [[ -n "$PUBLIC_URL" ]] && break
  sleep 1
done
if [[ -z "$PUBLIC_URL" ]]; then
  echo "Tunnel URL not found yet — check /tmp/cloudflared-vault.log" >&2
  exit 1
fi
echo "${PUBLIC_URL}" > /tmp/vault-public-url.txt

KEY="$(cat "$KEYFILE")"
API_URL="${PUBLIC_URL}/v1/chat/completions"

cat <<EOF

Mac vault session is UP (stop when done — do not leave 24/7).

  Public URL:  ${PUBLIC_URL}
  API URL:     ${API_URL}
  API key:     ${KEY}
  Base model:  empathy-coach-qwen14

Netlify (refresh if trycloudflare host changed):

  npx netlify env:set VAULT_LLM_API_URL "${API_URL}" --force --context production --context deploy-preview --context branch-deploy
  npx netlify env:set VAULT_LLM_API_KEY "${KEY}" --force --context production --context deploy-preview --context branch-deploy
  npx netlify env:set LLM_PROVIDER vault --force --context production --context deploy-preview --context branch-deploy
  npx netlify env:set VAULT_BASE_MODEL empathy-coach-qwen14 --force --context production --context deploy-preview --context branch-deploy

Smoke:

  curl -sS -H "Authorization: Bearer ${KEY}" -H "Content-Type: application/json" \\
    -d '{"model":"empathy-coach-qwen14","messages":[{"role":"user","content":"hi"}],"max_tokens":32}' \\
    "${API_URL}"

When finished:

  bash scripts/stop-mac-vault-session.sh
  # then sleep or shut down the Mac

Logs: /tmp/mlx-vault-server.log /tmp/mlx-vault-proxy.log /tmp/cloudflared-vault.log
Doc:  docs/MAC-VAULT-SESSION.md
EOF
