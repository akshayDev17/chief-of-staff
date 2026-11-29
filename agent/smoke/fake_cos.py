"""A stand-in for the shell's five names, for the image's smoke test.

Runs in a plain Python container (standard library only) on port 80, with a
network alias for each of the five names, so the image under test reaches
it at http://sessions.cos/ and so on exactly as it reaches the shell on
Cloudflare. It keeps the sessions.cos contract in memory, waiting records
included (shell/src/objects/waits.ts), answers a models.cos call with a
made-up reply (or, when the run's question is one no fact answers, a call
to the run's waiting tool), as an event stream when the call asks for one,
and records every request it got at GET /recorded (on any alias) for the
driver to read. The driver answers a held wait with POST /answer
{callId, result}, as the owner would.
"""

import json
import re
import threading
import time
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

NAMES = ("sessions.cos", "hub.cos", "vault.cos", "models.cos", "files.cos")
SESSION_PATH = re.compile(r"^/apps/([^/]+)/users/([^/]+)/sessions(?:/([^/]+)(/events)?)?$")
WAIT_PATH = re.compile(r"^/v1/waits(?:/([^/]+))?$")
SESSIONS: dict[str, dict] = {}
RECORDED: list[dict] = []
WAITS: dict[str, dict] = {}
ANSWERED = threading.Condition()
# A held wait's hold: short, so a smoke run that is not answered goes cold soon.
HOLD_S = 6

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


def _reply_with(message: dict, finish: str) -> dict:
    return {**REPLY, "choices": [{"index": 0, "message": {"role": "assistant", **message}, "finish_reason": finish}]}


def model_reply(body: dict) -> dict:
    """The made-up model: with a tool result in hand, the answer it carries;
    asked a question no fact answers, or to wait for mail, a call to the
    run's waiting tool; otherwise the fact."""
    messages = body.get("messages") or []
    tools = {t["function"]["name"] for t in body.get("tools") or []}
    last = messages[-1] if messages else {}
    if last.get("role") == "tool":
        result = json.loads(last.get("content") or "{}")
        return _reply_with({"content": str(result.get("answer") or result.get("code") or result.get("status"))}, "stop")
    said = json.dumps(messages)
    for tool, words, args in (("ask_owner", "Notice period?", {"question": "Notice period?"}), ("await_email", "verification code", {"kind": "code"})):
        if tool in tools and words in said:
            call = {"id": f"call_{uuid.uuid4().hex}", "type": "function", "function": {"name": tool, "arguments": json.dumps(args)}}
            return _reply_with({"content": None, "tool_calls": [call]}, "tool_calls")
    return REPLY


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
        if url.path == "/waits":
            return self._send(200, WAITS)
        if url.path == "/answer":
            with ANSWERED:
                WAITS[body["callId"]]["result"] = body["result"]
                ANSWERED.notify_all()
            return self._send(200, {"answered": body["callId"]})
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
                return self._stream(len(RECORDED), model_reply(body))
            return self._send(200, model_reply(body))
        if host == "sessions.cos" and (wait := WAIT_PATH.match(url.path)):
            return self._waits(wait.group(1), q, body)
        if host == "sessions.cos":
            return self._sessions(url.path, q, body)
        return self._send(404, {"error": "no such route"})

    # The waiting records (shell/src/objects/waits.ts), kept in memory: a
    # held poll waits for the driver's answer, at most its waitSeconds and
    # the hold.
    def _waits(self, call_id: str | None, q: dict, body: dict) -> None:
        if call_id is None and self.command == "POST":
            wait = WAITS.setdefault(body["callId"], {**body, "opened": time.time(), "result": None})
            hold_until = wait["opened"] + HOLD_S if wait.get("hold") else None
            return self._send(200, {"wait": {"callId": wait["callId"], "name": wait["name"], "state": "open" if wait["result"] is None else "answered", "holdUntil": hold_until, "timeoutAt": "2026-12-06T10:00:00.000Z", "nextStep": "stop"}})
        wait = WAITS.get(call_id or "")
        if not wait or self.command != "GET":
            return self._send(404, {"error": "no such wait"})
        hold_until = wait["opened"] + HOLD_S if wait.get("hold") else 0
        deadline = min(time.time() + float(q.get("waitSeconds", 0)), hold_until)
        with ANSWERED:
            while wait["result"] is None and time.time() < deadline:
                ANSWERED.wait(timeout=deadline - time.time())
        if wait["result"] is not None:
            return self._send(200, {"closed": True, "result": wait["result"]})
        return self._send(200, {"closed": False, "holding": time.time() < hold_until})

    # A streamed call, as the shell passes OpenRouter's stream on: the reply's
    # text in two chunks (or its tool call in one), then the chunk with its
    # usage, then [DONE]; the connection's close ends it.
    def _stream(self, n: int, reply: dict) -> None:
        gen = f"gen-smoke-stream-{n}"
        choice = reply["choices"][0]
        message, finish = choice["message"], choice["finish_reason"]

        def chunk(delta: dict, finish_reason: str | None = None, **extra) -> dict:
            return {"id": gen, "object": "chat.completion.chunk", "created": 1, "model": "made-up/model", "choices": [{"index": 0, "delta": delta, "finish_reason": finish_reason}], **extra}

        if message.get("tool_calls"):
            calls = [{"index": j, **c} for j, c in enumerate(message["tool_calls"])]
            pieces = [chunk({"role": "assistant", "content": None, "tool_calls": calls})]
        else:
            text = message["content"]
            half = len(text) // 2
            pieces = [chunk({"role": "assistant", "content": text[:half]}), chunk({"content": text[half:]})]
        chunks = [*pieces, chunk({"content": ""}, finish, usage=reply["usage"])]
        self.send_response(200)
        self.send_header("content-type", "text/event-stream")
        self.end_headers()
        self.wfile.write(b": OPENROUTER PROCESSING\n\n")
        for piece in chunks:
            self.wfile.write(f"data: {json.dumps(piece)}\n\n".encode())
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
