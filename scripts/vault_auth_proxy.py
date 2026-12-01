#!/usr/bin/env python3
"""Tiny Bearer gate in front of mlx_lm.server for Netlify VAULT_LLM_API_KEY.

Rewrites request `model` to the local MLX path so Netlify can keep sending
VAULT_BASE_MODEL=empathy-coach-qwen14 without mlx trying Hugging Face.
"""
from __future__ import annotations

import json
import os
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen

UPSTREAM = os.environ.get("VAULT_UPSTREAM", "http://127.0.0.1:8080").rstrip("/")
API_KEY = (os.environ.get("VAULT_API_KEY") or "").strip()
LISTEN = os.environ.get("VAULT_PROXY_HOST", "127.0.0.1")
PORT = int(os.environ.get("VAULT_PROXY_PORT", "8090"))
# Absolute path mlx_lm.server was started with
MODEL_PATH = (os.environ.get("VAULT_MODEL_PATH") or "").strip()


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt: str, *args) -> None:
        sys.stderr.write("vault-proxy: " + (fmt % args) + "\n")

    def _unauthorized(self) -> None:
        body = b'{"error":{"message":"bad or missing Bearer key","type":"auth"}}'
        self.send_response(401)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _check_auth(self) -> bool:
        if not API_KEY:
            return True
        return self.headers.get("Authorization", "") == f"Bearer {API_KEY}"

    def _rewrite_payload(self, payload: bytes | None) -> bytes | None:
        if not payload or not MODEL_PATH:
            return payload
        if "/chat/completions" not in self.path:
            return payload
        try:
            body = json.loads(payload.decode("utf-8"))
        except Exception:
            return payload
        if not isinstance(body, dict):
            return payload
        # Force local weights — never let mlx treat alias as an HF repo id
        body["model"] = MODEL_PATH
        return json.dumps(body).encode("utf-8")

    def _proxy(self) -> None:
        if not self._check_auth() and self.path.startswith("/v1/"):
            self._unauthorized()
            return
        length = int(self.headers.get("Content-Length", 0) or 0)
        payload = self.rfile.read(length) if length else None
        payload = self._rewrite_payload(payload)
        url = f"{UPSTREAM}{self.path}"
        headers = {
            "Content-Type": "application/json",
            "Accept": "application/json",
        }
        req = Request(url, data=payload, headers=headers, method=self.command)
        try:
            with urlopen(req, timeout=300) as resp:
                data = resp.read()
                self.send_response(resp.status)
                self.send_header(
                    "Content-Type", resp.headers.get("Content-Type", "application/json")
                )
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)
        except HTTPError as e:
            data = e.read()
            self.send_response(e.code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
        except URLError as e:
            body = f'{{"error":{{"message":"upstream: {e}","type":"upstream"}}}}'.encode()
            self.send_response(502)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    def do_GET(self) -> None:  # noqa: N802
        if self.path in ("/health", "/"):
            body = (
                b'{"status":"ok","upstream":"%s","model_path":"%s"}'
                % (UPSTREAM.encode(), MODEL_PATH.encode())
            )
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        self._proxy()

    def do_POST(self) -> None:  # noqa: N802
        self._proxy()


def main() -> int:
    if not API_KEY:
        print("Set VAULT_API_KEY", file=sys.stderr)
        return 1
    httpd = ThreadingHTTPServer((LISTEN, PORT), Handler)
    print(
        f"vault-proxy on http://{LISTEN}:{PORT} → {UPSTREAM} model={MODEL_PATH or '(none)'}",
        flush=True,
    )
    httpd.serve_forever()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
