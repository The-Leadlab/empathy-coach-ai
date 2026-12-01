# Mac vault session (Option 5)

Serve the trained Qwen14 coach from this Mac **only while you coach**. Not 24/7. No Raspberry Pi / N100 path for this model.

## Start

```bash
cd "/Users/attia/Desktop/Paginas web/New folder/empathy-coach-ai"
bash scripts/start-mac-vault-session.sh
```

Starts MLX (`:8080`) → Bearer proxy (`:8090`) → Cloudflare quick tunnel. Prints the public URL and Netlify `env:set` commands.

## Stop

```bash
bash scripts/stop-mac-vault-session.sh
```

Then **sleep or shut down the Mac**. Electricity only matters while the vault is up.

## Netlify

Already intended setup:

| Env | Value |
|-----|--------|
| `LLM_PROVIDER` | `vault` |
| `VAULT_LLM_API_URL` | `https://<trycloudflare-host>/v1/chat/completions` |
| `VAULT_LLM_API_KEY` | same as `/tmp/shifted-vault-api-key` |
| `VAULT_BASE_MODEL` | `empathy-coach-qwen14` |
| `COACH_DISABLE_FALLBACK` | `1` (after smoke) |

Quick tunnels change hostname every start — refresh `VAULT_LLM_API_URL` when the start script prints a new URL. A named Cloudflare tunnel (stable hostname) is optional if you have a Cloudflare account.

## Weights

| What | Where |
|------|--------|
| MLX 4-bit (live serve) | `models/empathy-coach-qwen14-merged-v2-mlx-4bit` |
| Full merge (backup) | `models/empathy-coach-qwen14-merged-v2` |
| Private HF (cold storage only) | `Virtualy/empathy-coach-qwen14-merged-v2` via sequential upload script |

Do **not** reopen a public HF Space or community GPU grant for this. Space code under `spaces/vault-zerogpu` is archived / private staging only.

## Hardware notes (why not Pi)

A Raspberry Pi cannot usefully run interactive Qwen14 4-bit coaching (~1 tok/s if it even loads). If you later need coach with the Mac off, use a used GPU box (e.g. Optiplex + RTX 3060 12GB), not a Pi.
