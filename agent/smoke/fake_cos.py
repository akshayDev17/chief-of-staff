"""A stand-in for the shell's five names, for the image's smoke test.

Runs in a plain Python container (standard library only) on port 80, with a
network alias for each of the five names, so the image under test reaches
it at http://sessions.cos/ and so on exactly as it reaches the shell on
Cloudflare. It keeps the sessions.cos contract in memory, answers a
models.cos call with a made-up reply (an event stream when the call asks for
one), and records every request it got at GET /recorded (on any alias) for
the driver to read.
"""

import json
import re
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

NAMES = ("sessions.cos", "hub.cos", "vault.cos", "models.cos", "files.cos")
SESSION_PATH = re.compile(r"^/apps/([^/]+)/users/([^/]+)/sessions(?:/([^/]+)(/events)?)?$")
SESSIONS: dict[str, dict] = {}
RECORDED: list[dict] = []

# A run whose first message holds these words gets this answer from models.cos.
REFUSALS = (
    ("budget is spent", 402, "budget_spent"),
    ("no model for this task", 409, "no_model"),
    ("provider failed", 503, "provider_error"),
)

REPLY = {
    "id": "gen-smoke-1",
    "object": "chat.completion",
    "created": 1,
    "model": "made-up/model",
    "choices": [{"index": 0, "message": {"role": "assistant", "content": "Used SQL daily for 4 years"}, "finish_reason": "stop"}],
    "usage": {"prompt_tokens": 20, "completion_tokens": 6, "total_tokens": 26},
}


class Handler(BaseHTTPRequestHandler):
    def _send(self, status: int, body) -> None:
        data = json.dumps(body).encode()
        self.send_response(status)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def _handle(self) -> None:
        host = (self.headers.get("host") or "").split(":")[0]
        url = urlparse(self.path)
        q = {k: v[0] for k, v in parse_qs(url.query).items()}
        length = int(self.headers.get("content-length") or 0)
        body = json.loads(self.rfile.read(length)) if length else {}
        if url.path == "/recorded":
            return self._send(200, RECORDED)
        RECORDED.append({"host": host, "method": self.command, "path": url.path, "authorization": self.headers.get("authorization"), "body": body})
        if host not in NAMES:
            return self._send(404, {"error": f"not one of the five names: {host}"})
        if url.path == "/v1/ping":
            return self._send(200, {"name": host})
        if host == "models.cos" and url.path == "/v1/chat/completions":
            # Refusals and failures, with the statuses the shell's model proxy
            # answers them with (src/agent/cos.ts modelsReply).
            said = json.dumps(body)
            for words, status, kind in REFUSALS:
                if words in said:
                    return self._send(status, {"error": {"message": f"{kind}: {words}", "type": kind, "code": status}})
            if body.get("stream"):
                return self._stream(len(RECORDED))
            return self._send(200, REPLY)
        if host == "sessions.cos":
            return self._sessions(url.path, q, body)
        return self._send(404, {"error": "no such route"})

    # A streamed call, as the shell passes OpenRouter's stream on: the reply's
    # text in two chunks, then the chunk with its usage, then [DONE]; the
    # connection's close ends it.
    def _stream(self, n: int) -> None:
        gen = f"gen-smoke-stream-{n}"
        text = REPLY["choices"][0]["message"]["content"]
        half = len(text) // 2
        chunks = [
            {"id": gen, "object": "chat.completion.chunk", "created": 1, "model": "made-up/model", "choices": [{"index": 0, "delta": {"role": "assistant", "content": text[:half]}, "finish_reason": None}]},
            {"id": gen, "object": "chat.completion.chunk", "created": 1, "model": "made-up/model", "choices": [{"index": 0, "delta": {"content": text[half:]}, "finish_reason": None}]},
            {"id": gen, "object": "chat.completion.chunk", "created": 1, "model": "made-up/model", "choices": [{"index": 0, "delta": {"content": ""}, "finish_reason": "stop"}], "usage": REPLY["usage"]},
        ]
        self.send_response(200)
        self.send_header("content-type", "text/event-stream")
        self.end_headers()
        self.wfile.write(b": OPENROUTER PROCESSING\n\n")
        for chunk in chunks:
            self.wfile.write(f"data: {json.dumps(chunk)}\n\n".encode())
        self.wfile.write(b"data: [DONE]\n\n")
        self.close_connection = True

    # sessions.cos's routes (shell/src/objects/sessions.ts), kept in memory.
    def _sessions(self, path: str, q: dict, body: dict) -> None:
        match = SESSION_PATH.match(path)
        if not match:
            return self._send(404, {"error": "no such session path"})
        app, user, session_id, events = match.groups()
        if session_id is None and self.command == "POST":
            sid = body.get("sessionId")
            if sid in SESSIONS:
                return self._send(409, {"error": "exists"})
            SESSIONS[sid] = {"appName": app, "userId": user, "id": sid, "state": body.get("state") or {}, "lastUpdateTime": time.time(), "events": []}
            return self._send(200, SESSIONS[sid])
        s = SESSIONS.get(session_id or "")
        if not s or s["userId"] != user:
            return self._send(404, {"error": "not found"})
        if events and self.command == "POST":
            s["events"].append(body["event"])
            s["lastUpdateTime"] = body["event"]["timestamp"]
            return self._send(200, {"lastUpdateTime": s["lastUpdateTime"], "stored": True})
        if self.command == "GET":
            return self._send(200, s)
        return self._send(404, {"error": "no such route"})

    do_GET = do_POST = do_DELETE = _handle

    def log_message(self, *args) -> None:
        pass


if __name__ == "__main__":
    ThreadingHTTPServer(("0.0.0.0", 80), Handler).serve_forever()
