"""A model call that carries the agent's tools, made through LiteLLM exactly
as the image makes it (models.py), to a made-up OpenAI endpoint on this
machine: no key, no spend. LiteLLM 1.106.2 fails every such call ("No
module named 'mcp'") unless its MCP handler is skipped (models.NO_MCP); the
scripted model of the other tests never reaches LiteLLM, so this is the
test that would see it."""

import asyncio
import json
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from google.adk.models.lite_llm import LiteLlm

from cos_agent.agents.proof import make_proof_agent
from cos_agent.models import NO_KEY, NO_MCP, NO_RETRIES
from cos_agent.runs import run_step
from cos_agent.seam import Info, RunRequest

from fakes import FakeSessionStore

INFO = Info(image="agent-v0.2.0-1", prompts="prompts-v2", adk="2.15.0", chrome="159.0.8154.6")
ASKED: list[dict] = []


class MadeUpModel(BaseHTTPRequestHandler):
    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers.get("content-length") or 0)))
        ASKED.append(body)
        call = {"id": "call_made_up_1", "type": "function", "function": {"name": "ask_owner", "arguments": json.dumps({"question": "Notice period?"})}}
        reply = {
            "id": "gen-1",
            "object": "chat.completion",
            "created": 1,
            "model": "made-up/model",
            "choices": [{"index": 0, "message": {"role": "assistant", "content": None, "tool_calls": [call]}, "finish_reason": "tool_calls"}],
            "usage": {"prompt_tokens": 30, "completion_tokens": 8, "total_tokens": 38},
        }
        if body.get("stream"):
            # Every run's calls stream (runs.py RUN_CONFIG): the tool call in
            # one chunk, then the chunk with its usage, then [DONE].
            chunks = [
                {**reply, "object": "chat.completion.chunk", "choices": [{"index": 0, "delta": {"role": "assistant", "content": None, "tool_calls": [{"index": 0, **call}]}, "finish_reason": None}], "usage": None},
                {**reply, "object": "chat.completion.chunk", "choices": [{"index": 0, "delta": {}, "finish_reason": "tool_calls"}]},
            ]
            self.send_response(200)
            self.send_header("content-type", "text/event-stream")
            self.end_headers()
            for chunk in chunks:
                self.wfile.write(f"data: {json.dumps(chunk)}\n\n".encode())
            self.wfile.write(b"data: [DONE]\n\n")
            self.close_connection = True
            return
        data = json.dumps(reply).encode()
        self.send_response(200)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def log_message(self, *args):
        pass


def test_a_call_with_the_agents_tools_goes_through_litellm_and_the_run_parks_on_its_wait():
    server = ThreadingHTTPServer(("127.0.0.1", 0), MadeUpModel)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    try:
        model = LiteLlm(model="openai/match", api_base=f"http://127.0.0.1:{server.server_address[1]}/v1", api_key=NO_KEY, **NO_RETRIES, **NO_MCP)
        store = FakeSessionStore()
        start = RunRequest.model_validate({"seam": 2, "step": 1, "run": {"id": "run-1", "user": "user-1", "type": "proof"}, "start": {"text": 'A form asks: "Notice period?" Facts: "Speaks French".'}})

        async def go():
            async with store.client() as client:
                return await run_step(start, client, INFO, {"proof": lambda c, _: make_proof_agent(c, model)})

        reply = asyncio.run(go())
    finally:
        server.shutdown()
    assert reply.outcome == "waiting", reply
    assert (reply.waiting.name, reply.waiting.args) == ("ask_owner", {"question": "Notice period?"})
    assert len(ASKED) == 1
    assert ASKED[0]["model"] == "match" and ASKED[0]["stream"] is True
    assert [t["function"]["name"] for t in ASKED[0]["tools"]] == ["ask_owner"]


BLOCKED = "models_blocked: Both models for Matching questions are blocked by your OpenRouter settings. Choose another model for it on Models › Setup › Model for each task (/chief-of-staff/models/setup/tasks)."


def refusing_models_cos(status: int, error_type: str):
    """models.cos refusing every call in its own OpenAI error shape (shell/src/agent/cos.ts refuse)."""

    class Refusing(BaseHTTPRequestHandler):
        def do_POST(self):
            self.rfile.read(int(self.headers.get("content-length") or 0))
            data = json.dumps({"error": {"message": BLOCKED, "type": error_type, "code": status}}).encode()
            self.send_response(status)
            self.send_header("content-type", "application/json")
            self.send_header("content-length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def log_message(self, *args):
            pass

    return Refusing


def test_a_refusal_from_models_cos_through_litellm_ends_the_step_with_models_cos_words_alone():
    # Each status LiteLLM wraps under its own exception's name.
    for status in (400, 402, 403, 409, 429, 502):
        server = ThreadingHTTPServer(("127.0.0.1", 0), refusing_models_cos(status, "models_blocked"))
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            model = LiteLlm(model="openai/match", api_base=f"http://127.0.0.1:{server.server_address[1]}/v1", api_key=NO_KEY, **NO_RETRIES, **NO_MCP)
            start = RunRequest.model_validate({"seam": 2, "step": 1, "run": {"id": "run-1", "user": "user-1", "type": "proof"}, "start": {"text": 'A form asks: "Notice period?"'}})

            async def go():
                async with FakeSessionStore().client() as client:
                    return await run_step(start, client, INFO, {"proof": lambda c, _: make_proof_agent(c, model)})

            reply = asyncio.run(go())
        finally:
            server.shutdown()
        assert reply.outcome == "failed", reply
        assert (reply.error.kind, reply.error.message) == ("model_refused", BLOCKED), status
