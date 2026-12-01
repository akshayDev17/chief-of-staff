"""The usage check's run (M3 step 12) against a stand-in models.cos: every
kind of call, in order and in the connector's shape, and each reply's usage
as the run read it. The stand-in's replies are OpenRouter's documented shapes
(shell/test/fixtures/openrouter-usage-shapes.json), not live ones."""

import asyncio
import json
from collections.abc import AsyncGenerator

import httpx
from google.adk.models import BaseLlm, LlmRequest, LlmResponse
from google.genai import types

from cos_agent.agents.usage_check import CUT_MAX_TOKENS, SHORT_PROMPT, check_usage, long_prompt, make_usage_check_agent, read_stream_line
from cos_agent.runs import run_step
from cos_agent.seam import Info, RunRequest

from fakes import FakeSessionStore

INFO = Info(image="agent-v0.1.0-1", prompts="prompts-v1", adk="2.15.0", chrome="159.0.8154.6")
USAGE = {"prompt_tokens": 194, "completion_tokens": 2, "total_tokens": 196, "cost": 0.95, "prompt_tokens_details": {"cached_tokens": 0, "cache_write_tokens": 100}}


def sse(*chunks: dict, done: bool = True) -> list[bytes]:
    lines = [b": OPENROUTER PROCESSING\n\n"] + [f"data: {json.dumps(c)}\n\n".encode() for c in chunks]
    return lines + ([b"data: [DONE]\n\n"] if done else [])


class FakeModelsCos:
    """models.cos answering each call: JSON for an unstreamed one, an event
    stream ending in a usage chunk for a streamed one. It counts how many
    pieces of each stream were read, so a test sees where a stream was cut."""

    def __init__(self):
        self.bodies: list[dict] = []
        self.read: list[int] = []

    def handle(self, request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content)
        self.bodies.append(body)
        n = len(self.bodies)
        gen = f"gen-check-{n}"
        if not body.get("stream"):
            return httpx.Response(200, json={"id": gen, "object": "chat.completion", "choices": [{"index": 0, "message": {"role": "assistant", "content": "OK"}}], "usage": USAGE})
        pieces = sse(
            {"id": gen, "object": "chat.completion.chunk", "choices": [{"index": 0, "delta": {"role": "assistant", "content": "1\n2\n"}}]},
            {"id": gen, "object": "chat.completion.chunk", "choices": [{"index": 0, "delta": {"content": "3\n"}}]},
            {"id": gen, "object": "chat.completion.chunk", "choices": [{"index": 0, "delta": {"content": ""}, "finish_reason": "stop"}], "usage": USAGE},
        )
        self.read.append(0)
        index = len(self.read) - 1

        async def stream() -> AsyncGenerator[bytes, None]:
            for piece in pieces:
                self.read[index] += 1
                yield piece

        return httpx.Response(200, headers={"content-type": "text/event-stream"}, content=stream())

    def client(self) -> httpx.AsyncClient:
        return httpx.AsyncClient(transport=httpx.MockTransport(self.handle))


class StreamingConnector(BaseLlm):
    """ADK's connector, as the check sees it: a stream ending in usage."""

    asked: list = []

    async def generate_content_async(self, llm_request: LlmRequest, stream: bool = False) -> AsyncGenerator[LlmResponse, None]:
        self.asked.append((llm_request, stream))
        yield LlmResponse(content=types.Content(role="model", parts=[types.Part(text="O")]), partial=True)
        usage = types.GenerateContentResponseUsageMetadata(prompt_token_count=12, candidates_token_count=2, cached_content_token_count=0, thoughts_token_count=1)
        yield LlmResponse(content=types.Content(role="model", parts=[types.Part(text="OK")]), usage_metadata=usage)


def run_check(task="match", run_id="run-9"):
    cos = FakeModelsCos()
    connector = StreamingConnector(model="openai/match")

    async def go():
        async with cos.client() as client:
            return await check_usage(task, run_id, client, connector)

    return cos, connector, asyncio.run(go())


def test_it_makes_each_kind_of_call_in_order_on_the_task_it_was_given():
    cos, connector, report = run_check(task="score")
    kinds = [c["kind"] for c in report["calls"]]
    assert kinds == ["connector_stream", "plain", "streamed", "cache_5m_write", "cache_5m_read", "cache_1h_write", "cache_1h_read", "cut"]
    assert report["task"] == "score"
    # The connector call streams; every other call names only the task, in the connector's shape.
    assert connector.asked[0][1] is True
    assert all(b["model"] == "score" for b in cos.bodies)
    assert [bool(b.get("stream")) for b in cos.bodies] == [False, True, True, True, True, True, True]
    assert all(b["stream_options"] == {"include_usage": True} for b in cos.bodies if b.get("stream"))
    assert all(set(b) <= {"model", "messages", "max_tokens", "stream", "stream_options", "cache_control"} for b in cos.bodies)


def test_each_cache_kind_writes_then_reads_one_long_prompt_of_its_own():
    cos, _, _ = run_check(run_id="run-9")
    plain, streamed, w5, r5, w1, r1, cut = cos.bodies
    assert "cache_control" not in plain and "cache_control" not in streamed and "cache_control" not in cut
    assert w5["cache_control"] == r5["cache_control"] == {"type": "ephemeral"}
    assert w1["cache_control"] == r1["cache_control"] == {"type": "ephemeral", "ttl": "1h"}
    # The read repeats its write's prompt exactly; the two kinds' prompts differ.
    assert w5["messages"] == r5["messages"] and w1["messages"] == r1["messages"]
    assert w5["messages"] != w1["messages"]
    system = w5["messages"][0]["content"]
    # Above every model's minimum for a cache entry (4,096 tokens at most) at
    # five characters a token, and naming the run so each run writes its own.
    assert len(system) > 4096 * 5
    assert "run-9" in system
    assert long_prompt("x") == long_prompt("x")
    assert w5["messages"][1] == {"role": "user", "content": SHORT_PROMPT}


def test_it_reads_each_replys_usage_verbatim_and_the_cut_call_carries_none():
    cos, _, report = run_check()
    calls = {c["kind"]: c for c in report["calls"]}
    assert calls["plain"] == {"kind": "plain", "streamed": False, "status": 200, "id": "gen-check-1", "usage": USAGE}
    assert calls["streamed"]["usage"] == USAGE and calls["streamed"]["id"] == "gen-check-2"
    # The cut call stopped reading after its first piece of text: no usage chunk was read.
    assert calls["cut"]["usage"] is None
    assert calls["cut"]["id"] == "gen-check-7"
    assert cos.bodies[-1]["max_tokens"] == CUT_MAX_TOKENS
    assert cos.read[-1] < 4 and cos.read[0] == 5
    # ADK's reading, in OpenRouter's names, with no cost (ADK passes none on).
    assert calls["connector_stream"]["usage"] == {
        "prompt_tokens": 12,
        "completion_tokens": 2,
        "prompt_tokens_details": {"cached_tokens": 0},
        "completion_tokens_details": {"reasoning_tokens": 1},
    }


def test_a_refused_call_is_reported_with_models_cos_words_and_the_rest_still_run():
    def refuse(request: httpx.Request) -> httpx.Response:
        return httpx.Response(402, json={"error": {"message": "budget_spent: model budget for OpenRouter this month reached", "type": "budget_spent", "code": 402}})

    async def go():
        async with httpx.AsyncClient(transport=httpx.MockTransport(refuse)) as client:
            return await check_usage("match", "run-1", client, StreamingConnector(model="openai/match"))

    report = asyncio.run(go())
    assert len(report["calls"]) == 8
    assert report["calls"][1]["status"] == 402 and "budget_spent" in report["calls"][1]["error"]
    assert report["calls"][2]["status"] == 402 and "budget_spent" in report["calls"][2]["error"]
    # models.cos's own refusal names its type, streamed or not.
    assert report["calls"][1]["error_type"] == "budget_spent"
    assert report["calls"][2]["error_type"] == "budget_spent"


def test_an_openrouter_refusal_passed_through_carries_no_error_type():
    def refuse(request: httpx.Request) -> httpx.Response:
        return httpx.Response(429, json={"error": {"code": 429, "message": "Rate limited", "metadata": {}}})

    async def go():
        async with httpx.AsyncClient(transport=httpx.MockTransport(refuse)) as client:
            return await check_usage("match", "run-1", client, StreamingConnector(model="openai/match"))

    report = asyncio.run(go())
    assert report["calls"][1] == {"kind": "plain", "streamed": False, "status": 429, "id": None, "usage": None, "error": "Rate limited"}
    assert report["calls"][2]["status"] == 429 and "error_type" not in report["calls"][2]


def test_a_reply_that_is_not_a_json_object_is_that_calls_error_and_the_report_still_ends():
    def answer(request: httpx.Request) -> httpx.Response:
        if json.loads(request.content).get("stream"):
            return httpx.Response(200, headers={"content-type": "text/event-stream"}, content=b"data: [1, 2]\n\ndata: [DONE]\n\n")
        return httpx.Response(502, headers={"content-type": "text/html"}, content=b"<html>502 Bad Gateway</html>")

    async def go(handler):
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
            return await check_usage("match", "run-1", client, StreamingConnector(model="openai/match"))

    report = asyncio.run(go(answer))
    assert len(report["calls"]) == 8
    assert report["calls"][1] == {"kind": "plain", "streamed": False, "status": 502, "error": "<html>502 Bad Gateway</html>"}
    assert report["calls"][2] == {"kind": "streamed", "streamed": True, "status": 200, "id": None, "usage": None}

    report = asyncio.run(go(lambda request: httpx.Response(200, json=["not", "an", "object"])))
    assert len(report["calls"]) == 8
    assert report["calls"][1] == {"kind": "plain", "streamed": False, "status": 200, "error": "the reply was not a JSON object"}


def test_the_stream_reader_keeps_the_id_the_last_usage_and_a_mid_stream_error():
    seen: dict = {}
    assert read_stream_line(seen, ": OPENROUTER PROCESSING") is False
    read_stream_line(seen, 'data: {"id":"gen-a","choices":[{"delta":{"content":"x"}}]}')
    read_stream_line(seen, 'data: {"id":"gen-a","error":{"code":502,"message":"Provider disconnected unexpectedly"},"choices":[{"delta":{"content":""},"finish_reason":"error"}]}')
    assert seen == {"id": "gen-a", "text": True, "error": "Provider disconnected unexpectedly"}
    assert read_stream_line(seen, "data: [DONE]") is True


def test_a_usage_check_run_finishes_with_its_report_as_its_last_words():
    store, cos = FakeSessionStore(), FakeModelsCos()
    request = RunRequest.model_validate({"seam": 2, "step": 1, "run": {"id": "run-5", "user": "user-1", "type": "usage_check"}, "start": {"text": "extract"}})

    async def go():
        async with store.client() as sessions, cos.client() as models:
            agent = {"usage_check": lambda client, _: make_usage_check_agent(models, StreamingConnector(model="openai/extract"))}
            return await run_step(request, sessions, INFO, agent)

    reply = asyncio.run(go())
    assert reply.outcome == "finished"
    report = json.loads(reply.text)
    assert report["task"] == "extract" and len(report["calls"]) == 8
    assert all(b["model"] == "extract" for b in cos.bodies)
    # The run's record keeps the report as the agent's last event.
    events = store.sessions["run-5"]["events"]
    assert events[-1]["author"] == "usage_check"
    assert json.loads(events[-1]["content"]["parts"][0]["text"]) == report
