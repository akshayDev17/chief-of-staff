"""The usage check's run (M3 step 12, T118): one of each kind of model call
the app must count exactly, made from inside the run's container through
models.cos and M2's pipeline, with each reply's own usage as read here.

The run's start text names the task whose model the calls go to: the model
the run's user chose for that task, through the shell's routing (the image
names no model). In order:

  connector_stream  a streamed call through ADK's own model connector
                    (models.py, LiteLlm), the way every agent calls a model
                    (runs.py streams), its usage as ADK read it;
  plain             unstreamed, no caching;
  streamed          streamed, no caching;
  cache_5m_write    a long prompt marked for the 5-minute cache, then the
  cache_5m_read     same prompt again;
  cache_1h_write    another long prompt marked for the 1-hour cache, then
  cache_1h_read     the same again;
  cut               a streamed call this run closes after its first piece of
                    text, so its reply carries no usage.

The caching calls mark the prompt with OpenRouter's top-level
`cache_control` ("ttl": "1h" for the 1-hour cache), its automatic caching
(https://openrouter.ai/docs/features/prompt-caching, read 2026-11-29). Each
long prompt is made-up text of about 6,000 tokens, above every model's
minimum for a cache entry that page lists (4,096 at most), and names the run,
so each run writes its own cache entries. A model with no such cache answers
every call uncached; its reply says so.

Every call but the first goes over plain HTTP in the shape ADK's connector
sends (model, messages, max_tokens, and for a stream `stream` and
`stream_options`), so this run sees each reply's `usage` object verbatim,
cost included, which the connector does not pass on. Nothing is retried. The
run ends with a JSON report: per call, its kind, whether it streamed, the
HTTP status, the generation ID it saw, and the reply's usage as read here
(null when the reply carried none), or the error, with its `type` when the
reply gave one (`error_type`), by which the shell tells a refusal models.cos
made itself, which writes no ledger row, from OpenRouter's own error, passed
through with none (shell/src/agent/cos.ts refusedByModelsCos).
"""

import json
from collections.abc import AsyncGenerator
from typing import Any

import httpx
from google.adk.agents import BaseAgent
from google.adk.agents.invocation_context import InvocationContext
from google.adk.events import Event
from google.adk.models import BaseLlm, LlmRequest
from google.genai import types

from ..models import task_model
from ..names import name_url

# The task named when the start text names none.
TASK = "match"
SHORT_PROMPT = "Reply with the single word OK."
SHORT_MAX_TOKENS = 16
# The cut call asks for a long answer, so the stream is still going when it
# is closed.
CUT_PROMPT = "Count from 1 to 400, one number per line, and nothing else."
CUT_MAX_TOKENS = 1200
# About 6,000 tokens of made-up text (about 25 characters a token).
FACTS = 240

CHAT_PATH = "/v1/chat/completions"


def long_prompt(label: str) -> str:
    """Made-up facts, the same for the same label, about 6,000 tokens."""
    lines = [f"Reference text for check {label}. Read it, then answer the question after it."]
    for i in range(1, FACTS + 1):
        lines.append(f"Fact {i}: the made-up firm Northwind Ltd keeps archive box {i} on shelf {i % 37 + 1} of room {i % 11 + 1}, labelled {label[:8]}-{i:03d}.")
    return "\n".join(lines)


def _request(task: str, messages: list[dict[str, Any]], max_tokens: int, stream: bool, cache: dict[str, str] | None = None) -> dict[str, Any]:
    body: dict[str, Any] = {"model": task, "messages": messages, "max_tokens": max_tokens}
    if stream:
        body["stream"] = True
        body["stream_options"] = {"include_usage": True}
    if cache:
        body["cache_control"] = cache
    return body


def read_stream_line(seen: dict[str, Any], line: str) -> bool:
    """Reads one line of an event stream into `seen`: the generation ID, the
    last chunk's usage, a mid-stream error, and whether text has come. True
    once the stream says it is done."""
    if not line.startswith("data:"):
        return False
    data = line[5:].strip()
    if data == "[DONE]":
        return True
    try:
        chunk = json.loads(data)
    except json.JSONDecodeError:
        return False
    if not isinstance(chunk, dict):
        return False
    if isinstance(chunk.get("id"), str) and "id" not in seen:
        seen["id"] = chunk["id"]
    if isinstance(chunk.get("usage"), dict):
        seen["usage"] = chunk["usage"]
    if isinstance(chunk.get("error"), dict):
        seen["error"] = chunk["error"].get("message") or "error"
    for choice in chunk.get("choices") or []:
        if (choice.get("delta") or {}).get("content"):
            seen["text"] = True
    return False


def _error_type(reply: Any) -> str | None:
    """The `type` of an error reply's `error` object, as models.cos's own
    refusals carry it; None for any other reply."""
    error = reply.get("error") if isinstance(reply, dict) else None
    kind = error.get("type") if isinstance(error, dict) else None
    return kind if isinstance(kind, str) and kind else None


async def _post(client: httpx.AsyncClient, kind: str, body: dict[str, Any]) -> dict[str, Any]:
    url = name_url("models.cos", CHAT_PATH)
    result: dict[str, Any] = {"kind": kind, "streamed": bool(body.get("stream"))}
    try:
        if not body.get("stream"):
            response = await client.post(url, json=body)
            result["status"] = response.status_code
            try:
                reply = response.json()
            except ValueError:
                reply = None
            if not isinstance(reply, dict):
                result["error"] = (response.text if response.is_error and response.text else "the reply was not a JSON object")[:300]
                return result
            result.update(id=reply.get("id"), usage=reply.get("usage"))
            if response.is_error:
                error = reply.get("error")
                result["error"] = ((error.get("message") if isinstance(error, dict) else None) or response.text)[:300]
                if error_type := _error_type(reply):
                    result["error_type"] = error_type
            return result
        cut = kind == "cut"
        seen: dict[str, Any] = {}
        async with client.stream("POST", url, json=body) as response:
            result["status"] = response.status_code
            if response.is_error:
                text = (await response.aread()).decode(errors="replace")
                result["error"] = text[:300]
                try:
                    error_type = _error_type(json.loads(text))
                except json.JSONDecodeError:
                    error_type = None
                if error_type:
                    result["error_type"] = error_type
                return result
            async for line in response.aiter_lines():
                if read_stream_line(seen, line) or (cut and seen.get("text")):
                    break
        # Leaving the block closed the connection: for `cut`, before the
        # stream's last chunk.
        result.update(id=seen.get("id"), usage=seen.get("usage"))
        if seen.get("error"):
            result["error"] = str(seen["error"])[:300]
        return result
    except httpx.HTTPError as e:
        result["error"] = f"{type(e).__name__}: {e}"[:300]
        return result


async def _connector_stream(model: BaseLlm) -> dict[str, Any]:
    """A streamed call through ADK's connector, its usage as ADK read it, in
    OpenRouter's names (ADK passes on no cost)."""
    result: dict[str, Any] = {"kind": "connector_stream", "streamed": True, "read_by": "adk"}
    request = LlmRequest(
        model=model.model,
        contents=[types.Content(role="user", parts=[types.Part(text=SHORT_PROMPT)])],
        config=types.GenerateContentConfig(max_output_tokens=SHORT_MAX_TOKENS),
    )
    usage = None
    try:
        async for response in model.generate_content_async(request, stream=True):
            if response.usage_metadata:
                usage = response.usage_metadata
    except Exception as e:  # the connector's own error: what models.cos answered
        result["error"] = f"{type(e).__name__}: {getattr(e, 'message', e)}"[:300]
        return result
    result["status"] = 200
    result["usage"] = (
        {
            "prompt_tokens": usage.prompt_token_count or 0,
            "completion_tokens": usage.candidates_token_count or 0,
            "prompt_tokens_details": {"cached_tokens": usage.cached_content_token_count or 0},
            "completion_tokens_details": {"reasoning_tokens": usage.thoughts_token_count or 0},
        }
        if usage
        else None
    )
    return result


async def check_usage(task: str, run_id: str, client: httpx.AsyncClient, connector: BaseLlm) -> dict[str, Any]:
    """Every call of the check, in order, and what each reply said."""
    short = [{"role": "user", "content": SHORT_PROMPT}]

    def cached(label: str) -> list[dict[str, Any]]:
        return [{"role": "system", "content": long_prompt(f"{label}-{run_id}")}, {"role": "user", "content": SHORT_PROMPT}]

    five, hour = {"type": "ephemeral"}, {"type": "ephemeral", "ttl": "1h"}
    calls = [await _connector_stream(connector)]
    for kind, body in (
        ("plain", _request(task, short, SHORT_MAX_TOKENS, stream=False)),
        ("streamed", _request(task, short, SHORT_MAX_TOKENS, stream=True)),
        ("cache_5m_write", _request(task, cached("5m"), SHORT_MAX_TOKENS, stream=True, cache=five)),
        ("cache_5m_read", _request(task, cached("5m"), SHORT_MAX_TOKENS, stream=True, cache=five)),
        ("cache_1h_write", _request(task, cached("1h"), SHORT_MAX_TOKENS, stream=True, cache=hour)),
        ("cache_1h_read", _request(task, cached("1h"), SHORT_MAX_TOKENS, stream=True, cache=hour)),
        ("cut", _request(task, [{"role": "user", "content": CUT_PROMPT}], CUT_MAX_TOKENS, stream=True)),
    ):
        calls.append(await _post(client, kind, body))
    return {"task": task, "calls": calls}


class UsageCheckAgent(BaseAgent):
    """Makes the check's calls and ends with their report as its last words."""

    client: httpx.AsyncClient
    connector: BaseLlm | None = None

    async def _run_async_impl(self, ctx: InvocationContext) -> AsyncGenerator[Event, None]:
        said = "".join(p.text or "" for p in (ctx.user_content.parts if ctx.user_content and ctx.user_content.parts else []))
        task = said.strip() or TASK
        report = await check_usage(task, ctx.session.id, self.client, self.connector or task_model(task))
        yield Event(
            invocation_id=ctx.invocation_id,
            author=self.name,
            branch=ctx.branch,
            content=types.Content(role="model", parts=[types.Part(text=json.dumps(report))]),
        )


def make_usage_check_agent(client: httpx.AsyncClient, connector: BaseLlm | None = None) -> UsageCheckAgent:
    return UsageCheckAgent(name="usage_check", description="M3 step 12: one model call of each kind, and each reply's usage as read in the container.", client=client, connector=connector)
