"""One step of a run: start it, or deliver the result it waits on, and say
what happened (design-v3 2.4, 2.6).

  run_step(request, sessions, info, run_types?) -> RunReply

The run's ADK session is its record: it is read from and written to
sessions.cos as the step goes, so a step that dies loses only itself, and a
resume in a brand-new container continues from the record (2.6). A step
ends `finished`, with the agent's last words; `waiting`, when a long-running
tool left a call pending (the call the shell must answer, with the
invocation it belongs to); or `failed`, with why.

Every model call streams (RUN_CONFIG): ADK's connector asks models.cos for
a stream, which the shell passes through from OpenRouter while it reads the
call's usage from the stream's last chunk (shell/src/proxy/README.md, T118).
A stream keeps a long call's connection busy, where a long unstreamed call
sends nothing until it ends. Only the finished events are stored
(sessions.py drops the partial ones), so a run's record is the same either
way.
"""

from collections.abc import Callable

import openai
from google.adk.agents import BaseAgent
from google.adk.agents.run_config import RunConfig, StreamingMode
from google.adk.apps import App, ResumabilityConfig
from google.adk.events import Event
from google.adk.runners import Runner
from google.adk.sessions import BaseSessionService
from google.genai import types

from .agents.proof import make_proof_agent
from .agents.usage_check import make_usage_check_agent
from .seam import Failure, Info, RunReply, RunRequest, Waiting

APP_NAME = "chief_of_staff"

RUN_CONFIG = RunConfig(streaming_mode=StreamingMode.SSE)

# Each kind of run this image can do, and the factory of its root agent.
RUN_TYPES: dict[str, Callable[[], BaseAgent]] = {
    "proof": make_proof_agent,
    # M3 step 12: one model call of each kind, and each reply's usage.
    "usage_check": make_usage_check_agent,
}


def _reply(info: Info, **fields) -> RunReply:
    return RunReply(image=info.image, prompts=info.prompts, **fields)


def failed(info: Info, kind: str, message: str) -> RunReply:
    return _reply(info, outcome="failed", error=Failure(kind=kind, message=message))


def _waiting_call(event: Event) -> Waiting | None:
    """The call a long-running tool left pending in this event, if any."""
    if not event.long_running_tool_ids:
        return None
    for call in event.get_function_calls():
        if call.id in event.long_running_tool_ids:
            return Waiting(invocation_id=event.invocation_id, call_id=call.id, name=call.name, args=dict(call.args or {}))
    return None


def _final_text(event: Event) -> str | None:
    if not event.is_final_response() or not event.content or not event.content.parts:
        return None
    texts = [p.text for p in event.content.parts if p.text and not p.thought]
    return "".join(texts) if texts else None


async def run_step(
    request: RunRequest,
    sessions: BaseSessionService,
    info: Info,
    run_types: dict[str, Callable[[], BaseAgent]] = RUN_TYPES,
) -> RunReply:
    run = request.run
    make_agent = run_types.get(run.type)
    if make_agent is None:
        return failed(info, "bad_request", f"this image has no run type {run.type!r}")
    try:
        return await _step(request, sessions, info, make_agent)
    except openai.APIError as e:
        # models.cos's own words: why the shell refused or failed the call.
        return failed(info, "model_refused", str(getattr(e, "message", e))[:500])
    except Exception as e:
        return failed(info, "agent_error", f"{type(e).__name__}: {e}"[:500])


async def _step(request: RunRequest, sessions: BaseSessionService, info: Info, make_agent: Callable[[], BaseAgent]) -> RunReply:
    run = request.run
    app = App(name=APP_NAME, root_agent=make_agent(), resumability_config=ResumabilityConfig(is_resumable=True))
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

    waiting: Waiting | None = None
    text: str | None = None
    async for event in runner.run_async(
        user_id=run.user, session_id=run.id, invocation_id=invocation_id, new_message=message, run_config=RUN_CONFIG
    ):
        waiting = _waiting_call(event) or waiting
        text = _final_text(event) or text
    if waiting:
        return _reply(info, outcome="waiting", waiting=waiting)
    return _reply(info, outcome="finished", text=text)
