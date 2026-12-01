#!/usr/bin/env bash
# Free local vault: MLX 4-bit OpenAI server + Bearer proxy (+ optional Cloudflare tunnel).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
TAG="${VAULT_MODEL_TAG:-v3}"
MODEL_SRC="${ROOT}/models/empathy-coach-qwen14-merged-${TAG}-mlx-4bit"
mkdir -p "${HOME}/models"
MODEL="${HOME}/models/empathy-coach-qwen14-merged-${TAG}-mlx-4bit"
ln -sfn "$MODEL_SRC" "$MODEL"
KEYFILE="${VAULT_KEY_FILE:-/tmp/shifted-vault-api-key}"
export PATH="${HOME}/Library/Python/3.9/bin:${PATH}"

if [[ ! -f "$MODEL/config.json" || ! -f "$MODEL/tokenizer.json" ]]; then
  echo "MLX model missing/incomplete. Run: bash scripts/convert-merged-to-mlx-4bit.sh" >&2
  exit 1
fi
if [[ ! -s "$KEYFILE" ]]; then
  openssl rand -hex 24 > "$KEYFILE"
fi
export VAULT_API_KEY="$(cat "$KEYFILE")"
export VAULT_UPSTREAM="http://127.0.0.1:8080"
export VAULT_PROXY_PORT="${VAULT_PROXY_PORT:-8090}"
export VAULT_MODEL_PATH="$MODEL"

pkill -f "mlx_lm server|vault_auth_proxy" 2>/dev/null || true
sleep 1

echo "Starting mlx_lm.server on :8080…"
# cd into ROOT so relative model paths in requests also resolve if needed
cd "$ROOT"
python3 -m mlx_lm server \
  --model "$MODEL" \
  --host 127.0.0.1 \
  --port 8080 \
  --max-tokens 800 \
  --temp 0.5 \
  > /tmp/mlx-vault-server.log 2>&1 &
echo $! > /tmp/mlx-vault-server.pid

sleep 3
echo "Starting auth proxy on :${VAULT_PROXY_PORT}…"
python3 "${ROOT}/scripts/vault_auth_proxy.py" > /tmp/mlx-vault-proxy.log 2>&1 &
echo $! > /tmp/mlx-vault-proxy.pid

echo ""
echo "Local vault ready:"
echo "  VAULT_LLM_API_URL=http://127.0.0.1:${VAULT_PROXY_PORT}/v1/chat/completions"
echo "  VAULT_LLM_API_KEY=$(cat "$KEYFILE")"
echo "  VAULT_BASE_MODEL=empathy-coach-qwen14"
echo ""
echo "For Netlify (public): install cloudflared, then:"
echo "  cloudflared tunnel --url http://127.0.0.1:${VAULT_PROXY_PORT}"
echo "  → set VAULT_LLM_API_URL=https://<trycloudflare-host>/v1/chat/completions"
echo ""
echo "Logs: /tmp/mlx-vault-server.log /tmp/mlx-vault-proxy.log"
echo "Stop: kill \$(cat /tmp/mlx-vault-server.pid /tmp/mlx-vault-proxy.pid)"
