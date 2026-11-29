"""Test stand-ins: sessions.cos as an in-memory store behind httpx's mock
transport, and a model that answers from a fixed script (no key, no spend)."""

import json
import re
import time
from collections.abc import AsyncGenerator
from urllib.parse import unquote

import httpx
import openai
from google.adk.models import BaseLlm, LlmRequest, LlmResponse
from google.genai import types

PATH = re.compile(r"^/apps/([^/]+)/users/([^/]+)/sessions(?:/([^/]+)(/events)?)?$")


class FakeSessionStore:
    """sessions.cos's contract (shell/src/objects/sessions.ts), kept in memory:
    the session's current state, its events in order, temp: keys dropped, and
    an append to a session that changed since it was read refused as stale."""

    def __init__(self):
        self.sessions: dict[str, dict] = {}
        self.requests: list[str] = []

    def handle(self, request: httpx.Request) -> httpx.Response:
        host, path, method = request.url.host, request.url.path, request.method
        self.requests.append(f"{method} {host}{path}")
        if path == "/v1/ping":
            return httpx.Response(200, json={"name": host})
        match = PATH.match(path)
        if host != "sessions.cos" or not match:
            return httpx.Response(404, json={"error": "no such path"})
        app, user, session_id, events = (unquote(g) if g else g for g in match.groups())
        body = json.loads(request.content) if request.content else {}
        if session_id is None and method == "POST":
            sid = body.get("sessionId")
            if sid in self.sessions:
                return httpx.Response(409, json={"error": f"session {sid} already exists"})
            now = time.time()
            s = {"appName": app, "userId": user, "id": sid, "state": body.get("state") or {}, "lastUpdateTime": now, "events": []}
            self.sessions[sid] = s
            return httpx.Response(200, json=s)
        if session_id is None and method == "GET":
            return httpx.Response(200, json={"sessions": [{**s, "events": []} for s in self.sessions.values() if s["userId"] == user]})
        s = self.sessions.get(session_id)
        if not s or s["userId"] != user or s["appName"] != app:
            return httpx.Response(404, json={"error": "not found"})
        if events and method == "POST":
            if s["lastUpdateTime"] > body["lastUpdateTime"]:
                return httpx.Response(409, json={"error": "stale session: it changed after it was read"})
            event = body["event"]
            delta = {k: v for k, v in ((event.get("actions") or {}).get("stateDelta") or {}).items() if not k.startswith("temp:")}
            s["state"].update(delta)
            s["events"].append(event)
            s["lastUpdateTime"] = event["timestamp"]
            return httpx.Response(200, json={"lastUpdateTime": s["lastUpdateTime"], "stored": True})
        if method == "GET":
            return httpx.Response(200, json=s)
        if method == "DELETE":
            del self.sessions[session_id]
            return httpx.Response(204)
        return httpx.Response(405, json={"error": "method"})

    def client(self) -> httpx.AsyncClient:
        return httpx.AsyncClient(transport=httpx.MockTransport(self.handle))


class ScriptedLlm(BaseLlm):
    """Answers each model turn with the next scripted reply: a text, a
    function call ({"call": name, "args": {...}}), or an exception to raise."""

    script: list = []
    seen: list = []
    # Whether each call asked for a stream.
    streamed: list = []

    async def generate_content_async(self, llm_request: LlmRequest, stream: bool = False) -> AsyncGenerator[LlmResponse, None]:
        self.seen.append(llm_request)
        self.streamed.append(stream)
        step = self.script.pop(0)
        if isinstance(step, Exception):
            raise step
        if isinstance(step, dict):
            part = types.Part(function_call=types.FunctionCall(name=step["call"], args=step["args"]))
        else:
            part = types.Part(text=step)
        yield LlmResponse(content=types.Content(role="model", parts=[part]))


def refused_by_models_cos(message: str) -> openai.APIStatusError:
    """What LiteLLM raises when models.cos answers a call with a refusal."""
    response = httpx.Response(402, request=httpx.Request("POST", "http://models.cos/v1/chat/completions"), json={"error": {"message": message}})
    return openai.APIStatusError(message, response=response, body={"error": {"message": message}})
