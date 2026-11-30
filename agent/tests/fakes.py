"""Test stand-ins: sessions.cos as an in-memory store behind httpx's mock
transport, and a model that answers from a fixed script (no key, no spend)."""

import asyncio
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
WAIT = re.compile(r"^/v1/waits(?:/([^/]+))?$")
EFFECT = re.compile(r"^/v1/effects/([^/]+)$")
STEP = re.compile(r"^/v1/steps/(\d+)/(hold|reply)$")


class FakeSessionStore:
    """sessions.cos's contract (shell/src/objects/sessions.ts and waits.ts),
    kept in memory: the session's current state, its events in order, temp:
    keys dropped, an append to a session that changed since it was read
    refused as stale; the run's waiting records, opened once per call; and
    its effect keys, claimed once.

    `answers` holds a result a held poll gets for a call (an answer during
    the hold); `refuse_waits` refuses every wait with that reason.

    Seam 2's steps (shell/src/objects/steps.ts): each step's held requests
    (`holds`) answer `{"open": step_open}`, and its reply is kept in
    `replies`. `settings` is the user's locale and time zone, or None while
    the shell would still hold for the first remote view (`settings_holding`).
    files.cos keeps one browser state (`browser_state`)."""

    def __init__(self):
        self.sessions: dict[str, dict] = {}
        self.requests: list[str] = []
        self.waits: dict[str, dict] = {}
        self.effects: dict[str, dict] = {}
        self.answers: dict[str, dict] = {}
        # A result every held poll gets, whatever its call (a call id the
        # test cannot know in advance).
        self.answer_any: dict | None = None
        self.refuse_waits: str | None = None
        self.holds: dict[int, int] = {}
        self.replies: dict[int, dict] = {}
        self.step_open = True
        # Statuses the next holds answer with, one each, before they answer as usual.
        self.hold_statuses: list[int] = []
        self.settings: dict | None = {"locale": "en-IN", "timeZone": "Asia/Kolkata"}
        self.settings_holding = False
        self.browser_state: bytes | None = None

    def _steps(self, request: httpx.Request, step: int, what: str) -> httpx.Response:
        if what == "hold":
            self.holds[step] = self.holds.get(step, 0) + 1
            if self.hold_statuses:
                return httpx.Response(self.hold_statuses.pop(0), json={"error": "scripted"})
            return httpx.Response(200, json={"open": self.step_open})
        self.replies[step] = json.loads(request.content)
        return httpx.Response(200, json={"recorded": True})

    def _files(self, request: httpx.Request) -> httpx.Response:
        if request.url.path != "/v1/browser-state":
            return httpx.Response(404, json={"error": "no such path"})
        if request.method == "PUT":
            self.browser_state = request.content
            return httpx.Response(200, json={"saved": len(request.content)})
        if self.browser_state is None:
            return httpx.Response(404, json={"error": "no browser state"})
        return httpx.Response(200, content=self.browser_state)

    def _waits(self, request: httpx.Request, call_id: str | None) -> httpx.Response:
        if call_id is None:
            body = json.loads(request.content)
            if self.refuse_waits:
                return httpx.Response(409, json={"error": self.refuse_waits})
            wait = self.waits.setdefault(body["callId"], {**body, "state": "open"})
            hold = "2026-11-29T10:10:00.000Z" if body.get("hold") else None
            return httpx.Response(200, json={"wait": {"callId": wait["callId"], "name": wait["name"], "state": wait["state"], "holdUntil": hold, "timeoutAt": "2026-12-06T10:00:00.000Z", "nextStep": "stop"}})
        call_id = unquote(call_id)
        if call_id not in self.waits:
            return httpx.Response(404, json={"error": f"no wait {call_id}"})
        answer = self.answers.get(call_id, self.answer_any)
        if answer is not None:
            self.waits[call_id]["state"] = "answered"
            return httpx.Response(200, json={"closed": True, "result": answer})
        return httpx.Response(200, json={"closed": False, "holding": False})

    def _effects(self, request: httpx.Request, key: str) -> httpx.Response:
        key = unquote(key)
        if request.method == "POST":
            if key not in self.effects:
                self.effects[key] = {"startedAt": "2026-11-29T10:00:00.000Z", "outcome": None}
                return httpx.Response(200, json={"state": "new"})
            effect = self.effects[key]
            if effect["outcome"] is None:
                return httpx.Response(200, json={"state": "unconfirmed", "startedAt": effect["startedAt"]})
            return httpx.Response(200, json={"state": "done", "outcome": effect["outcome"]})
        if key not in self.effects:
            return httpx.Response(404, json={"error": "never claimed"})
        self.effects[key]["outcome"] = json.loads(request.content)["outcome"]
        return httpx.Response(200, json={"state": "done", "outcome": self.effects[key]["outcome"]})

    def handle(self, request: httpx.Request) -> httpx.Response:
        host, path, method = request.url.host, request.url.path, request.method
        self.requests.append(f"{method} {host}{path}")
        if path == "/v1/ping":
            return httpx.Response(200, json={"name": host})
        if host == "sessions.cos" and (wait := WAIT.match(path)):
            return self._waits(request, wait.group(1))
        if host == "sessions.cos" and (effect := EFFECT.match(path)):
            return self._effects(request, effect.group(1))
        if host == "sessions.cos" and (steps := STEP.match(path)):
            return self._steps(request, int(steps.group(1)), steps.group(2))
        if host == "sessions.cos" and path == "/v1/browser/settings":
            return httpx.Response(200, json={"settings": self.settings, "holding": self.settings_holding})
        if host == "files.cos":
            return self._files(request)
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

    async def _handle_async(self, request: httpx.Request) -> httpx.Response:
        # The shell holds a step's hold, and a poll for the settings, for a
        # while; a short pause here keeps the image's loops from spinning.
        path = request.url.path
        if (STEP.match(path) and path.endswith("/hold")) or path == "/v1/browser/settings":
            await asyncio.sleep(0.01)
        return self.handle(request)

    def client(self) -> httpx.AsyncClient:
        return httpx.AsyncClient(transport=httpx.MockTransport(self._handle_async))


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
