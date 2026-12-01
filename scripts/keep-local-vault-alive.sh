#!/bin/bash
# Keep MLX vault + auth proxy + Cloudflare quick tunnel running.
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
export PATH="${HOME}/Library/Python/3.9/bin:${PATH}"
TAG="${VAULT_MODEL_TAG:-v3}"
MODEL_SRC="${ROOT}/models/empathy-coach-qwen14-merged-${TAG}-mlx-4bit"
mkdir -p "${HOME}/models"
MODEL="${HOME}/models/empathy-coach-qwen14-merged-${TAG}-mlx-4bit"
ln -sfn "$MODEL_SRC" "$MODEL"
KEYFILE=/tmp/shifted-vault-api-key
CF=/tmp/cloudflared
LOG=/tmp/vault-keepalive.log

[[ -s "$KEYFILE" ]] || openssl rand -hex 24 > "$KEYFILE"
export VAULT_API_KEY="$(cat "$KEYFILE")"
export VAULT_MODEL_PATH="$MODEL"
export VAULT_UPSTREAM=http://127.0.0.1:8080
export VAULT_PROXY_PORT=8090

echo "keepalive start $(date)" >> "$LOG"

while true; do
  if ! pgrep -f "mlx_lm server" >/dev/null 2>&1; then
    echo "$(date) restart mlx" >> "$LOG"
    pkill -f "vault_auth_proxy|cloudflared tunnel --url http://127.0.0.1:8090" 2>/dev/null || true
    sleep 2
    cd "$ROOT" || exit 1
    python3 -m mlx_lm server --model "$MODEL" --host 127.0.0.1 --port 8080 --max-tokens 512 --temp 0.5 \
      >> /tmp/mlx-vault-server.log 2>&1 &
    echo $! > /tmp/mlx-vault-server.pid
    # wait up to ~2 min for listen
    for _ in $(seq 1 60); do
      curl -sf http://127.0.0.1:8080/v1/models >/dev/null 2>&1 && break
      kill -0 "$(cat /tmp/mlx-vault-server.pid)" 2>/dev/null || break
      sleep 2
    done
  fi

  if ! pgrep -f "vault_auth_proxy.py" >/dev/null 2>&1; then
    echo "$(date) restart proxy" >> "$LOG"
    python3 "$ROOT/scripts/vault_auth_proxy.py" >> /tmp/mlx-vault-proxy.log 2>&1 &
    echo $! > /tmp/mlx-vault-proxy.pid
    sleep 1
  fi

  if ! pgrep -f "cloudflared tunnel --url http://127.0.0.1:8090" >/dev/null 2>&1; then
    echo "$(date) restart tunnel" >> "$LOG"
    : > /tmp/cloudflared-vault.log
    "$CF" tunnel --url http://127.0.0.1:8090 >> /tmp/cloudflared-vault.log 2>&1 &
    echo $! > /tmp/cloudflared-vault.pid
    sleep 8
    grep -oE 'https://[-a-z0-9]+\.trycloudflare\.com' /tmp/cloudflared-vault.log | head -1 > /tmp/vault-public-url.txt || true
    echo "$(date) url=$(cat /tmp/vault-public-url.txt 2>/dev/null)" >> "$LOG"
  fi

  sleep 20
done
