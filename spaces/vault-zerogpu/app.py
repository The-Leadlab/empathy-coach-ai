"""ShiftED private coach vault — ZeroGPU Gradio Space, OpenAI /v1/chat/completions.

Loads Virtualy/empathy-coach-qwen14-merged-v2 in 4-bit NF4 (fits free ZeroGPU).
Netlify points VAULT_LLM_API_URL at this Space; Bearer must match VAULT_API_KEY.
"""

from __future__ import annotations

import os
import re
import threading
import time

import gradio as gr
import torch
from fastapi import Request
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import JSONResponse
from transformers import AutoModelForCausalLM, AutoTokenizer, BitsAndBytesConfig

MODEL_ID = os.environ.get("MODEL_ID", "Virtualy/empathy-coach-qwen14-merged-v2")
MODEL_ALIAS = os.environ.get("VAULT_BASE_MODEL", "empathy-coach-qwen14")
HF_TOKEN = os.environ.get("HF_TOKEN") or os.environ.get("HUGGING_FACE_HUB_TOKEN")
API_KEY = (os.environ.get("VAULT_API_KEY") or "").strip()
MAX_TOKENS_CAP = int(os.environ.get("MAX_TOKENS_CAP", "800"))
GPU_DURATION = int(os.environ.get("GPU_DURATION", "90"))

try:
    import spaces  # type: ignore

    _gpu = spaces.GPU(duration=GPU_DURATION)
except ImportError:  # local / non-ZeroGPU

    def _gpu(fn):
        return fn


_tokenizer = None
_model = None
_load_error = None
_load_lock = threading.Lock()


def _background_load() -> None:
    """Download + 4-bit load off the health-check path (28G cold start)."""
    global _tokenizer, _model, _load_error
    try:
        bnb = BitsAndBytesConfig(
            load_in_4bit=True,
            bnb_4bit_quant_type="nf4",
            bnb_4bit_use_double_quant=True,
            bnb_4bit_compute_dtype=torch.bfloat16,
        )
        tok = AutoTokenizer.from_pretrained(MODEL_ID, token=HF_TOKEN)
        # device_map="cuda" is ZeroGPU-safe for bitsandbytes loaders.
        model = AutoModelForCausalLM.from_pretrained(
            MODEL_ID,
            quantization_config=bnb,
            device_map="cuda",
            dtype=torch.bfloat16,
            token=HF_TOKEN,
        ).eval()
        with _load_lock:
            _tokenizer, _model = tok, model
    except Exception as exc:  # noqa: BLE001 — surfaced via /health
        _load_error = str(exc)


threading.Thread(target=_background_load, daemon=True).start()


def _model_ready() -> bool:
    return _model is not None


@_gpu
def _generate(messages: list, max_tokens: int, temperature: float) -> str:
    if _model is None or _tokenizer is None:
        raise RuntimeError(_load_error or "model still loading; retry shortly")

    try:
        prompt = _tokenizer.apply_chat_template(
            messages, tokenize=False, add_generation_prompt=True
        )
    except Exception:
        # Fallback if template rejects our shape
        parts = []
        for m in messages:
            parts.append(f"{m.get('role', 'user')}: {m.get('content', '')}")
        prompt = "\n".join(parts) + "\nassistant:"

    inputs = _tokenizer(prompt, return_tensors="pt")
    inputs = {k: v.to("cuda") for k, v in inputs.items()}
    with torch.inference_mode():
        out = _model.generate(
            **inputs,
            max_new_tokens=max_tokens,
            do_sample=temperature > 0.0,
            temperature=max(float(temperature), 1e-4),
            top_p=0.9,
            repetition_penalty=1.05,
            pad_token_id=_tokenizer.eos_token_id,
        )
    return _tokenizer.decode(
        out[0][inputs["input_ids"].shape[1] :], skip_special_tokens=True
    )


def _clean(text: str) -> str:
    # Drop accidental thinking traces if the template emits them
    text = re.sub(r"<think>.*?</think>", "", text, flags=re.S)
    return text.strip()


def _ui_generate(prompt: str) -> str:
    if not prompt.strip():
        return "Type something first."
    try:
        raw = _generate([{"role": "user", "content": prompt}], 256, 0.5)
    except Exception as exc:  # noqa: BLE001
        return f"error: {exc}"
    return _clean(raw)[:4000]


with gr.Blocks(title="ShiftED Coach Vault") as demo:
    gr.Markdown(
        f"## ShiftED Coach Vault\n\n"
        f"- model: `{MODEL_ID}` (4-bit)\n"
        f"- served name: `{MODEL_ALIAS}`\n"
        f"- `POST /v1/chat/completions`\n"
        f"- auth: **{'Bearer VAULT_API_KEY' if API_KEY else 'open (set VAULT_API_KEY)'}**\n"
        f"- loaded: `{'yes' if _model_ready() else 'loading…'}`"
    )
    with gr.Row():
        prompt = gr.Textbox(label="Test", placeholder="I feel stuck at work", scale=3)
        button = gr.Button("Generate", variant="primary")
    out = gr.Textbox(label="Reply", lines=10)
    button.click(_ui_generate, inputs=prompt, outputs=out)

APP, _, _ = demo.launch(
    server_name="0.0.0.0",
    server_port=7860,
    prevent_thread_lock=True,
    show_error=True,
)


def _authorized(request: Request) -> bool:
    if not API_KEY:
        return True
    return request.headers.get("authorization", "") == f"Bearer {API_KEY}"


async def health(_request: Request):
    return JSONResponse(
        {
            "status": "ok",
            "model": MODEL_ALIAS,
            "model_id": MODEL_ID,
            "loaded": _model_ready(),
            "load_error": _load_error,
            "auth": "required" if API_KEY else "open",
            "quant": "nf4-4bit",
        }
    )


async def v1_models(_request: Request):
    return JSONResponse(
        {
            "object": "list",
            "data": [{"id": MODEL_ALIAS, "object": "model", "owned_by": "shifted"}],
        }
    )


async def v1_chat_completions(request: Request):
    if not _authorized(request):
        return JSONResponse(
            status_code=401,
            content={"error": {"message": "bad or missing Bearer key", "type": "auth"}},
        )
    try:
        body = await request.json()
    except Exception:
        return JSONResponse(
            status_code=400,
            content={"error": {"message": "body must be JSON", "type": "invalid_request"}},
        )
    messages = body.get("messages")
    if not isinstance(messages, list) or not messages:
        return JSONResponse(
            status_code=400,
            content={"error": {"message": "messages[] required", "type": "invalid_request"}},
        )
    try:
        max_tokens = min(int(body.get("max_tokens") or 512), MAX_TOKENS_CAP)
    except (TypeError, ValueError):
        max_tokens = 512
    try:
        temperature = float(body.get("temperature", 0.5))
    except (TypeError, ValueError):
        temperature = 0.5

    started = time.time()
    try:
        text = await run_in_threadpool(_generate, messages, max_tokens, temperature)
    except RuntimeError as exc:
        return JSONResponse(
            status_code=503,
            content={"error": {"message": str(exc), "type": "model_loading"}},
        )
    except Exception as exc:  # noqa: BLE001
        return JSONResponse(
            status_code=500,
            content={"error": {"message": str(exc), "type": "generation_error"}},
        )

    return JSONResponse(
        {
            "id": f"vault-{int(time.time())}",
            "object": "chat.completion",
            "created": int(time.time()),
            "model": body.get("model") or MODEL_ALIAS,
            "choices": [
                {
                    "index": 0,
                    "message": {"role": "assistant", "content": _clean(text)},
                    "finish_reason": "stop",
                }
            ],
            "usage": {"prompt_tokens": 0, "completion_tokens": 0, "total_tokens": 0},
            "vault": {"elapsed_sec": round(time.time() - started, 2), "zero_gpu": True},
        }
    )


def _front_route(method: str, path: str, fn) -> None:
    from starlette.routing import Route

    APP.router.routes.insert(0, Route(path, fn, methods=[method]))


_front_route("GET", "/health", health)
_front_route("POST", "/health", health)
_front_route("GET", "/v1/models", v1_models)
_front_route("POST", "/v1/chat/completions", v1_chat_completions)

demo.block_thread()
