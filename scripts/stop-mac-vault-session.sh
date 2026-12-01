#!/usr/bin/env bash
# Stop Mac session vault (MLX + proxy + quick tunnel). Then sleep or shut down the Mac.
set -euo pipefail
PROXY_PORT="${VAULT_PROXY_PORT:-8090}"

pkill -f "cloudflared tunnel --url http://127.0.0.1:${PROXY_PORT}" 2>/dev/null || true
pkill -f "vault_auth_proxy.py" 2>/dev/null || true
pkill -f "mlx_lm server" 2>/dev/null || true
# Optional keepalive loop from older scripts
pkill -f "keep-local-vault-alive" 2>/dev/null || true

rm -f /tmp/mlx-vault-server.pid /tmp/mlx-vault-proxy.pid /tmp/cloudflared-vault.pid
rm -f /tmp/vault-public-url.txt

cat <<'EOF'
Mac vault session stopped.

Next: sleep or shut down the Mac so it is not drawing power for coaching.
Netlify will fail vault calls until you start again:

  bash scripts/start-mac-vault-session.sh

(Quick tunnels get a new hostname each start — re-set VAULT_LLM_API_URL on Netlify.)
EOF
