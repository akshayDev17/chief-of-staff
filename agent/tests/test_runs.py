"""One step of a run against sessions.cos's contract, with a scripted model:
start, finish, park on a long-running call, and resume in a fresh container."""

import asyncio

import httpx
from google.adk.agents import LlmAgent
from google.adk.tools import LongRunningFunctionTool

from cos_agent.agents.proof import make_proof_agent
from cos_agent.runs import run_step
from cos_agent.seam import Info, RunRequest
from cos_agent.sessions import CosSessionService

from fakes import FakeSessionStore, ScriptedLlm, refused_by_models_cos

INFO = Info(image="agent-v0.1.0-1", prompts="prompts-v1", adk="2.15.0")


def start(run_type="proof", text="Which fact answers it?", run_id="run-1"):
    return RunRequest.model_validate({"seam": 1, "run": {"id": run_id, "user": "user-1", "type": run_type}, "start": {"text": text}})


def step(store, request, run_types):
    async def go():
        async with store.client() as client:
            return await run_step(request, CosSessionService(client), INFO, run_types)

    return asyncio.run(go())


def test_a_proof_run_finishes_with_the_models_answer_and_keeps_its_record_in_sessions_cos():
    store = FakeSessionStore()
    llm = ScriptedLlm(model="scripted", script=["Used SQL daily for 4 years"])
    reply = step(store, start(), {"proof": lambda: make_proof_agent(llm)})
    assert reply.outcome == "finished"
    assert reply.text == "Used SQL daily for 4 years"
    assert (reply.image, reply.prompts) == ("agent-v0.1.0-1", "prompts-v1")
    record = store.sessions["run-1"]
    assert record["userId"] == "user-1"
    texts = [(e["author"], p.get("text")) for e in record["events"] for p in (e.get("content") or {}).get("parts", [])]
    assert texts[:2] == [("user", "Which fact answers it?"), ("proof", "Used SQL daily for 4 years")]
    # The agent's instruction is the shipped prompt.
    assert "exactly as it is written" in llm.seen[0].config.system_instruction
    # Every model call of a run streams (runs.py RUN_CONFIG).
    assert llm.streamed == [True]


def test_a_model_refusal_from_models_cos_ends_the_step_failed_with_its_words():
    store = FakeSessionStore()
    llm = ScriptedLlm(model="scripted", script=[refused_by_models_cos("budget_spent: this month's budget is spent")])
    reply = step(store, start(), {"proof": lambda: make_proof_agent(llm)})
    assert reply.outcome == "failed"
    assert reply.error.kind == "model_refused"
    assert "budget_spent" in reply.error.message


def ask_owner(question: str) -> dict:
    return {"status": "pending"}


def waiting_agent(llm):
    return lambda: LlmAgent(name="waits", model=llm, instruction="Ask, then finish.", tools=[LongRunningFunctionTool(ask_owner)])


def test_a_step_parks_on_a_long_running_call_and_a_fresh_container_resumes_it_from_the_record():
    store = FakeSessionStore()
    # ADK hands the tool's pending result back to the model, which says it
    # is waiting; the step then ends with the call still pending.
    first = ScriptedLlm(model="scripted", script=[{"call": "ask_owner", "args": {"question": "Notice period?"}}, "Waiting for the owner."])
    parked = step(store, start("waits"), {"waits": waiting_agent(first)})
    assert parked.outcome == "waiting"
    assert parked.waiting.name == "ask_owner"
    assert parked.waiting.args == {"question": "Notice period?"}

    # A new container: nothing in memory, only the record in sessions.cos.
    second = ScriptedLlm(model="scripted", script=["Done: one month."])
    resume = RunRequest.model_validate(
        {
            "seam": 1,
            "run": {"id": "run-1", "user": "user-1", "type": "waits"},
            "resume": {
                "invocation_id": parked.waiting.invocation_id,
                "call_id": parked.waiting.call_id,
                "name": "ask_owner",
                "response": {"answer": "one month"},
            },
        }
    )
    finished = step(store, resume, {"waits": waiting_agent(second)})
    assert finished.outcome == "finished"
    assert finished.text == "Done: one month."
    # The record holds the answer as the waiting call's own result, and the
    # model saw it (ADK leaves its own call ids out of what the model sees).
    stored = [p["functionResponse"] for e in store.sessions["run-1"]["events"] for p in (e.get("content") or {}).get("parts", []) if "functionResponse" in p]
    assert {"id": parked.waiting.call_id, "name": "ask_owner", "response": {"answer": "one month"}} in stored
    seen = [p.function_response for c in second.seen[0].contents for p in c.parts if p.function_response]
    assert (seen[-1].name, seen[-1].response) == ("ask_owner", {"answer": "one month"})


def test_a_request_the_image_cannot_serve_fails_as_a_bad_request():
    store = FakeSessionStore()
    assert step(store, start("no_such_type"), {}).error.kind == "bad_request"

    llm = ScriptedLlm(model="scripted", script=["first"])
    step(store, start(), {"proof": lambda: make_proof_agent(llm)})
    again = step(store, start(), {"proof": lambda: make_proof_agent(llm)})
    assert again.error.kind == "bad_request"
    assert "already started" in again.error.message

    resume = RunRequest.model_validate(
        {"seam": 1, "run": {"id": "never", "user": "user-1", "type": "proof"}, "resume": {"invocation_id": "i", "call_id": "c", "name": "ask_owner", "response": {}}}
    )
    assert step(store, resume, {"proof": lambda: make_proof_agent(llm)}).error.kind == "bad_request"


class FailingSessionStore(FakeSessionStore):
    def handle(self, request):
        return httpx.Response(503, json={"error": "sessions.cos is down"})


def test_anything_else_the_step_raises_ends_it_failed_as_an_agent_error_with_its_type_and_words():
    llm = ScriptedLlm(model="scripted", script=[ValueError("the agent tripped")])
    reply = step(FakeSessionStore(), start(), {"proof": lambda: make_proof_agent(llm)})
    assert reply.outcome == "failed"
    assert reply.error.kind == "agent_error"
    assert reply.error.message == "ValueError: the agent tripped"

    down = step(FailingSessionStore(), start(), {"proof": lambda: make_proof_agent(llm)})
    assert down.error.kind == "agent_error"
    assert down.error.message.startswith("SessionStoreError:")
