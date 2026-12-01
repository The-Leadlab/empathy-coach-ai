#!/usr/bin/env bash
# Pull merged-v3 from the train pod to local models/ (keeps v2 folders untouched).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SSH_KEY="${SSH_KEY:-$HOME/.ssh/id_ed25519_runpod}"
HOST="${POD_HOST:?Set POD_HOST}"
PORT="${POD_PORT:?Set POD_PORT}"
REMOTE="/workspace/models/empathy-coach-qwen14-merged-v3"
LOCAL="${ROOT}/models/empathy-coach-qwen14-merged-v3"

SHARDS=0
if [[ -d "$LOCAL" ]]; then
  SHARDS=$(find "$LOCAL" -maxdepth 1 -name 'model-*.safetensors' | wc -l | tr -d ' ')
fi
if [[ -f "$LOCAL/config.json" && "$SHARDS" -ge 6 ]]; then
  echo "Local v3 already present ($SHARDS shards): $LOCAL"
  ls -lh "$LOCAL" | head -20
  exit 0
fi
if [[ -d "$LOCAL" ]]; then
  echo "Incomplete local v3 ($SHARDS shards) — resuming download into $LOCAL"
fi

mkdir -p "$LOCAL"
echo "Downloading $REMOTE → $LOCAL …"
rsync -avP -e "ssh -i $SSH_KEY -p $PORT -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o IdentitiesOnly=yes" \
  "root@${HOST}:${REMOTE}/" "$LOCAL/"

echo "DOWNLOAD_DONE $LOCAL"
du -sh "$LOCAL"
ls -lh "$LOCAL" | head -20
