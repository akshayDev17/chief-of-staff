"""One step of a run: start it, or deliver the result it waits on, and say
what happened (design-v3 2.4, 2.6).

  run_step(request, client, info, run_types?, browser?) -> RunReply

Each run type's agent is made for the step with the client its tools reach
the five names with and the step's browser (browser.py), which starts Chrome
only if the agent asks it for a page.

The run's ADK session is its record: it is read from and written to
sessions.cos as the step goes, so a step that dies loses only itself, and a
resume in a brand-new container continues from the record (2.6). A step
ends `finished`, with the agent's last words; `waiting`, when a long-running
tool left a call pending (the call the shell must answer, with the
invocation it belongs to); or `failed`, with why. A long-running call the
step itself answered (an answer that reached a held container) is not
waiting: the agent went on with it.

Every model call streams (RUN_CONFIG): ADK's connector asks models.cos for
a stream, which the shell passes through from OpenRouter while it reads the
call's usage from the stream's last chunk (shell/src/proxy/README.md, T118).
A stream keeps a long call's connection busy, where a long unstreamed call
sends nothing until it ends. Only the finished events are stored
(sessions.py drops the partial ones) and read for the step's outcome, so a
run's record and its outcome are the same either way.
"""

import logging
import re
from collections.abc import Callable

import httpx
import openai
from google.adk.agents import BaseAgent
from google.adk.agents.run_config import RunConfig, StreamingMode
from google.adk.apps import App, ResumabilityConfig
from google.adk.events import Event
from google.adk.runners import Runner
from google.genai import types

from .agents.browser_check import make_browser_check_agent
from .agents.proof import make_proof_agent, make_proof_email_agent
from .agents.usage_check import make_usage_check_agent
from .browser import ActorBrowser
from .seam import Failure, Info, RunReply, RunRequest, Waiting
from .sessions import CosSessionService

log = logging.getLogger(__name__)

APP_NAME = "chief_of_staff"

RUN_CONFIG = RunConfig(streaming_mode=StreamingMode.SSE)

AgentFactory = Callable[[httpx.AsyncClient, ActorBrowser], BaseAgent]

# Each kind of run this image can do, and the factory of its root agent,
# given the client its tools reach the five names with and the step's browser.
RUN_TYPES: dict[str, AgentFactory] = {
    # M3's proof runs (the shell's reply control): one real model call, then
    # a question for the run's user; the same holding its container open for
    # the answer first, as a browser run will; and a wait for an email.
    "proof": lambda client, _: make_proof_agent(client),
    "proof_hot": lambda client, _: make_proof_agent(client, hold=True),
    "proof_email": lambda client, _: make_proof_email_agent(client),
    # M3 step 12: one model call of each kind, and each reply's usage.
    "usage_check": lambda client, _: make_usage_check_agent(client),
    # T27: the container's Chrome on a page the container serves, held for
    # the user in the remote view.
    "browser_check": lambda client, browser: make_browser_check_agent(client, browser),
}


def _reply(info: Info, **fields) -> RunReply:
    return RunReply(image=info.image, prompts=info.prompts, **fields)


def failed(info: Info, kind: str, message: str) -> RunReply:
    return _reply(info, outcome="failed", error=Failure(kind=kind, message=message))


# LiteLLM's openai provider raises models.cos's error message behind its own
# words, by the reply's status: "litellm.APIError: APIError: OpenAIException -
# <message>", "litellm.BadRequestError: OpenAIException - <message>" (LiteLLM
# 1.106.2); the error's body is not kept. A LiteLLM upgrade re-checks it
# (tests/test_model_tools.py makes the call through the real LiteLLM connector).
_LITELLM_WRAPPER = re.compile(r"^litellm\.\w+: (?:\w+: )?OpenAIException - ")


def models_cos_words(message: str) -> str:
    """models.cos's own error message, without LiteLLM's words around it."""
    return _LITELLM_WRAPPER.sub("", message, count=1)


def _long_running_calls(event: Event) -> list[Waiting]:
    """The long-running calls the model made in this event."""
    if not event.long_running_tool_ids:
        return []
    return [
        Waiting(invocation_id=event.invocation_id, call_id=call.id, name=call.name, args=dict(call.args or {}))
        for call in event.get_function_calls()
        if call.id in event.long_running_tool_ids
    ]


def _answered_ids(event: Event) -> set[str]:
    """The calls this event answers. A long-running tool's own
    {"status": "pending"} (ADK's convention for "not yet") answers nothing."""
    return {r.id for r in event.get_function_responses() if r.id and (r.response or {}).get("status") != "pending"}


def _pending(calls: list[Waiting], answered: set[str]) -> Waiting | None:
    """The first long-running call of the step that nothing answered."""
    return next((c for c in calls if c.call_id not in answered), None)


def _final_text(event: Event) -> str | None:
    if not event.is_final_response() or not event.content or not event.content.parts:
        return None
    texts = [p.text for p in event.content.parts if p.text and not p.thought]
    return "".join(texts) if texts else None


async def run_step(
    request: RunRequest,
    client: httpx.AsyncClient,
    info: Info,
    run_types: dict[str, AgentFactory] = RUN_TYPES,
    browser: ActorBrowser | None = None,
) -> RunReply:
    run = request.run
    make_agent = run_types.get(run.type)
    if make_agent is None:
        return failed(info, "bad_request", f"this image has no run type {run.type!r}")
    try:
        return await _step(request, client, info, make_agent(client, browser or ActorBrowser(client)))
    except openai.APIError as e:
        # models.cos's own words: why the shell refused or failed the call.
        return failed(info, "model_refused", models_cos_words(str(getattr(e, "message", e)))[:500])
    except Exception as e:
        log.exception("step %s of run %s failed", request.step, run.id)
        return failed(info, "agent_error", f"{type(e).__name__}: {e}"[:500])


async def _step(request: RunRequest, client: httpx.AsyncClient, info: Info, agent: BaseAgent) -> RunReply:
    run = request.run
    sessions = CosSessionService(client)
    app = App(name=APP_NAME, root_agent=agent, resumability_config=ResumabilityConfig(is_resumable=True))
    runner = Runner(app=app, session_service=sessions)

    session = await sessions.get_session(app_name=APP_NAME, user_id=run.user, session_id=run.id)
    if request.start:
        if session is not None:
            return failed(info, "bad_request", "this run has already started: send a resume")
        await sessions.create_session(app_name=APP_NAME, user_id=run.user, session_id=run.id, state={})
        message = types.Content(role="user", parts=[types.Part(text=request.start.text)])
        invocation_id = None
    else:
        if session is None:
            return failed(info, "bad_request", "there is no such run to resume")
        resume = request.resume
        response = types.FunctionResponse(id=resume.call_id, name=resume.name, response=resume.response)
        message = types.Content(role="user", parts=[types.Part(function_response=response)])
        invocation_id = resume.invocation_id

    calls: list[Waiting] = []
    answered: set[str] = set()
    text: str | None = None
    async for event in runner.run_async(
        user_id=run.user, session_id=run.id, invocation_id=invocation_id, new_message=message, run_config=RUN_CONFIG
    ):
        # A streamed reply's partial events come before its finished one,
        # with the call's arguments still incomplete: only the finished
        # event is read, as only it is stored.
        if event.partial:
            continue
        calls += _long_running_calls(event)
        answered |= _answered_ids(event)
        text = _final_text(event) or text
    waiting = _pending(calls, answered)
    if waiting:
        return _reply(info, outcome="waiting", waiting=waiting)
    return _reply(info, outcome="finished", text=text)
