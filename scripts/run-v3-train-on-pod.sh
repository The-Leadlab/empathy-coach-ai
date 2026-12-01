#!/usr/bin/env bash
# Upload V3 corpus + continue script, train merged-v2 → merged-v3, then STOP the pod.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
POD_ID="${POD_ID:-eggvtsnqcyatet}"
SSH_KEY="${SSH_KEY:-$HOME/.ssh/id_ed25519_runpod}"
SSH_PROXY_USER="${SSH_PROXY_USER:-}"
TRAIN_LOCAL="$ROOT/data/sft/exports/train_v3.jsonl"
SCRIPT_LOCAL="$ROOT/scripts/runpod-continue-qwen14b-v3.py"

if [[ -z "$SSH_PROXY_USER" ]]; then
  echo "Set SSH_PROXY_USER (e.g. eggvtsnqcyatet-64412686)" >&2
  exit 1
fi

SSH=(ssh -i "$SSH_KEY" -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null
  -o IdentitiesOnly=yes -o ConnectTimeout=30
  "${SSH_PROXY_USER}@ssh.runpod.io")
SCP=(scp -i "$SSH_KEY" -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null
  -o IdentitiesOnly=yes)

echo "==> Waiting for SSH…"
for i in $(seq 1 40); do
  if "${SSH[@]}" 'echo ok' 2>/dev/null; then break; fi
  sleep 5
  if [[ $i -eq 40 ]]; then echo "SSH never came up" >&2; exit 1; fi
done

echo "==> Uploading train_v3 + continue script…"
"${SCP[@]}" "$TRAIN_LOCAL" "${SSH_PROXY_USER}@ssh.runpod.io:/workspace/train_v3.jsonl"
"${SCP[@]}" "$SCRIPT_LOCAL" "${SSH_PROXY_USER}@ssh.runpod.io:/workspace/runpod-continue-qwen14b-v3.py"

echo "==> Verify base v2 exists (must not overwrite)…"
"${SSH[@]}" 'test -d /workspace/models/empathy-coach-qwen14-merged-v2 && ls /workspace/models/empathy-coach-qwen14-merged-v2 | head'
"${SSH[@]}" 'test ! -d /workspace/models/empathy-coach-qwen14-merged-v3 || echo "NOTE: v3 dir already exists — will overwrite v3 only"'

echo "==> Ensure unsloth stack present…"
"${SSH[@]}" 'pip install -q "unsloth" "trl" "datasets" "accelerate" "peft" "bitsandbytes" 2>/dev/null || true'

echo "==> Launch training (logs → /workspace/train_v3.log)…"
"${SSH[@]}" 'bash -lc "
set -e
cd /workspace
nohup python -u runpod-continue-qwen14b-v3.py \
  --train /workspace/train_v3.jsonl \
  --base /workspace/models/empathy-coach-qwen14-merged-v2 \
  --output /workspace/models/empathy-coach-qwen14-merged-v3 \
  --epochs 1 --max-seq-length 2048 --batch-size 1 --grad-accum 8 --lr 5e-5 \
  > /workspace/train_v3.log 2>&1 &
echo \$! > /workspace/train_v3.pid
echo started_pid=\$(cat /workspace/train_v3.pid)
"'

echo "Training started on pod $POD_ID. Monitor: ssh … 'tail -f /workspace/train_v3.log'"
echo "After DONE, stop pod to kill GPU billing."
