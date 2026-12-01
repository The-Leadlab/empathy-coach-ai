#!/usr/bin/env bash
# Convert local merge → MLX 4-bit for Mac vault (free). ~8GB out; needs RAM headroom.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
# Default: V3. Override: MODEL_TAG=v2 bash scripts/convert-merged-to-mlx-4bit.sh
TAG="${MODEL_TAG:-v3}"
SRC="${ROOT}/models/empathy-coach-qwen14-merged-${TAG}"
DST="${ROOT}/models/empathy-coach-qwen14-merged-${TAG}-mlx-4bit"
export PATH="${HOME}/Library/Python/3.9/bin:${PATH}"

if [[ ! -d "$SRC" ]]; then
  echo "Missing $SRC" >&2
  exit 1
fi
if [[ -f "$DST/config.json" ]]; then
  echo "Already converted: $DST"
  exit 0
fi

# Two-step avoids Metal GPU timeouts on 14B direct -q convert.
TMP="${ROOT}/models/empathy-coach-qwen14-merged-${TAG}-mlx-fp16"
echo "Step 1/2: convert $SRC → $TMP (float16)…"
python3 -m mlx_lm convert --hf-path "$SRC" --mlx-path "$TMP" --dtype float16
echo "Step 2/2: quantize → $DST (4-bit)…"
export MLX_METAL_FORCE_SYNC="${MLX_METAL_FORCE_SYNC:-1}"
export MLX_MAX_OPS_PER_BUFFER="${MLX_MAX_OPS_PER_BUFFER:-5}"
python3 -m mlx_lm convert --hf-path "$TMP" --mlx-path "$DST" -q --q-bits 4 --q-group-size 64
rm -rf "$TMP"
echo "MLX_CONVERT_DONE $DST"
