---
title: ShiftED Coach Vault
emoji: 🗝️
colorFrom: green
colorTo: gray
sdk: static
pinned: false
license: other
short_description: Empathy-coach vault (staged for ZeroGPU grant)
---

# ShiftED Coach Vault (ZeroGPU)

**Status:** Archived / private staging only. Community GPU grant withdrawn.
Live coach path is Mac session vault — see `docs/MAC-VAULT-SESSION.md`.
Do not reopen a public Space or grant for this project.

Code remains a Gradio OpenAI vault for `Virtualy/empathy-coach-qwen14-merged-v2`
if a future private ZeroGPU path becomes available.

## Endpoints

- `POST /v1/chat/completions` — Bearer `VAULT_API_KEY`
- `GET /health`
- `GET /v1/models`

## Netlify

```
LLM_PROVIDER=vault
VAULT_LLM_API_URL=https://Virtualy-shifted-coach-vault.hf.space/v1/chat/completions
VAULT_LLM_API_KEY=<same as Space secret VAULT_API_KEY>
VAULT_BASE_MODEL=empathy-coach-qwen14
COACH_DISABLE_FALLBACK=1
```

## Secrets (Space settings)

| Secret | Purpose |
|--------|---------|
| `HF_TOKEN` | Read private model weights |
| `VAULT_API_KEY` | Bearer auth for Netlify |

## Hardware

ZeroGPU (free, up to 2 Spaces on a personal account). Weights load in **4-bit NF4**.
GPU attaches only while generating. Daily GPU-seconds quota applies.
