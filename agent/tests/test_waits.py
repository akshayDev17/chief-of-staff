"""The four waiting tools (cos_agent/waits.py) and the proof runs that use
them, against sessions.cos's contract (fakes.py) with a scripted model: a
wait opens its record with the shell and leaves the call pending after one
model call; the parked run resumes in a fresh container from the record;
an answer during the hold reaches the live container; a refused wait is
answered at once; and an effect is acted on once."""

import asyncio

import httpx
from google.adk.tools import LongRunningFunctionTool

from cos_agent.agents.proof import make_proof_agent, make_proof_email_agent
from cos_agent.effects import once
from cos_agent.runs import RUN_TYPES, run_step
from cos_agent.seam import Info, RunRequest
from cos_agent.waits import ask_owner_tool, await_acceptance_tool, await_email_tool, await_reply_tool

from fakes import FakeSessionStore, ScriptedLlm

INFO = Info(image="agent-v0.2.0-1", prompts="prompts-v2", adk="2.15.0", chrome="159.0.8154.6")
QUESTION = 'A form asks: "Notice period?" Facts: "Used SQL daily for 4 years"; "Speaks French".'


def request(run_type: str, body: dict, run_id: str = "run-1") -> RunRequest:
    return RunRequest.model_validate({"seam": 2, "step": 1, "run": {"id": run_id, "user": "user-1", "type": run_type}, **body})


def step(store: FakeSessionStore, req: RunRequest, run_types: dict):
    async def go():
        async with store.client() as client:
            return await run_step(req, client, INFO, run_types)

    return asyncio.run(go())


def resume_of(reply, response: dict, run_type: str = "proof") -> RunRequest:
    w = reply.waiting
    return request(run_type, {"resume": {"invocation_id": w.invocation_id, "call_id": w.call_id, "name": w.name, "response": response}})


def proof(llm, hold=False):
    return {"proof": lambda client, _:make_proof_agent(client, llm, hold=hold)}


def model_calls(llm: ScriptedLlm) -> int:
    return len(llm.seen)


def test_ask_owner_opens_its_record_and_parks_after_one_model_call():
    store = FakeSessionStore()
    llm = ScriptedLlm(model="scripted", script=[{"call": "ask_owner", "args": {"question": "Notice period?"}}], seen=[])
    reply = step(store, request("proof", {"start": {"text": QUESTION}}), proof(llm))
    assert reply.outcome == "waiting"
    assert (reply.waiting.name, reply.waiting.args) == ("ask_owner", {"question": "Notice period?"})
    # One model call, then the run stops: no second call to say it waits.
    assert model_calls(llm) == 1
    opened = store.waits[reply.waiting.call_id]
    assert opened == {"callId": reply.waiting.call_id, "invocationId": reply.waiting.invocation_id, "name": "ask_owner", "args": {"question": "Notice period?"}, "state": "open"}


def test_a_parked_proof_run_resumes_in_a_fresh_container_with_the_answer_and_finishes_with_it():
    store = FakeSessionStore()
    first = ScriptedLlm(model="scripted", script=[{"call": "ask_owner", "args": {"question": "Notice period?"}}], seen=[])
    parked = step(store, request("proof", {"start": {"text": QUESTION}}), proof(first))
    # A new container: nothing in memory, only the record in sessions.cos.
    second = ScriptedLlm(model="scripted", script=["one month"], seen=[])
    finished = step(store, resume_of(parked, {"status": "answered", "answer": "one month"}), proof(second))
    assert (finished.outcome, finished.text) == ("finished", "one month")
    # The earlier model call is replayed from the record, not made again.
    assert model_calls(second) == 1
    seen = [p.function_response for c in second.seen[0].contents for p in c.parts if p.function_response]
    assert (seen[-1].name, seen[-1].response) == ("ask_owner", {"status": "answered", "answer": "one month"})
    texts = [p.text for c in second.seen[0].contents for p in c.parts if p.text]
    assert QUESTION in texts


def test_a_proof_run_takes_its_timeout_path_when_the_shell_delivers_the_timeout():
    store = FakeSessionStore()
    first = ScriptedLlm(model="scripted", script=[{"call": "ask_owner", "args": {"question": "Notice period?"}}], seen=[])
    parked = step(store, request("proof", {"start": {"text": QUESTION}}), proof(first))
    second = ScriptedLlm(model="scripted", script=["unanswered"], seen=[])
    finished = step(store, resume_of(parked, {"status": "timed_out", "next_step": "stop", "waited_seconds": 120}), proof(second))
    assert (finished.outcome, finished.text) == ("finished", "unanswered")
    assert "If ask_owner returns timed_out" in second.seen[0].config.system_instruction


def test_held_ask_owner_takes_an_answer_that_comes_in_the_hold_and_the_run_goes_on_in_the_same_step():
    store = FakeSessionStore()
    llm = ScriptedLlm(model="scripted", script=[{"call": "ask_owner", "args": {"question": "Notice period?"}}, "one month"], seen=[])
    real_handle = store.handle

    def answer_during_hold(req: httpx.Request) -> httpx.Response:
        # The owner answers once the tool has opened its record and polls.
        if req.method == "GET" and req.url.path.startswith("/v1/waits/"):
            store.answers[next(iter(store.waits))] = {"status": "answered", "answer": "one month"}
        return real_handle(req)

    store.handle = answer_during_hold
    reply = step(store, request("proof_hot", {"start": {"text": QUESTION}}), {"proof_hot": lambda client, _:make_proof_agent(client, llm, hold=True)})
    assert (reply.outcome, reply.text) == ("finished", "one month")
    assert next(iter(store.waits.values()))["hold"] is True
    assert any(r.startswith("GET sessions.cos/v1/waits/") for r in store.requests)
    assert model_calls(llm) == 2


def test_held_ask_owner_unanswered_in_the_hold_parks_the_run_cold():
    store = FakeSessionStore()
    llm = ScriptedLlm(model="scripted", script=[{"call": "ask_owner", "args": {"question": "Notice period?"}}], seen=[])
    reply = step(store, request("proof", {"start": {"text": QUESTION}}), proof(llm, hold=True))
    assert reply.outcome == "waiting"
    assert model_calls(llm) == 1


def test_await_email_opens_with_the_kind_and_finishes_with_the_code_the_mail_delivers():
    store = FakeSessionStore()
    first = ScriptedLlm(model="scripted", script=[{"call": "await_email", "args": {"kind": "code"}}], seen=[])
    agents = lambda llm: {"proof_email": lambda client, _:make_proof_email_agent(client, llm)}  # noqa: E731
    parked = step(store, request("proof_email", {"start": {"text": "Wait for the email."}}), agents(first))
    assert (parked.outcome, parked.waiting.name, parked.waiting.args) == ("waiting", "await_email", {"kind": "code"})
    assert store.waits[parked.waiting.call_id]["args"] == {"kind": "code"}
    second = ScriptedLlm(model="scripted", script=["4821"], seen=[])
    mail = {"status": "received", "code": "4821", "from": "owner@example.com", "received_at": "2026-11-29T10:05:00.000Z"}
    finished = step(store, resume_of(parked, mail, "proof_email"), agents(second))
    assert (finished.outcome, finished.text) == ("finished", "4821")


def test_an_email_proof_run_that_hears_nothing_takes_its_next_step_and_asks_the_user_for_the_code():
    store = FakeSessionStore()
    agents = lambda llm: {"proof_email": lambda client, _:make_proof_email_agent(client, llm)}  # noqa: E731
    first = ScriptedLlm(model="scripted", script=[{"call": "await_email", "args": {"kind": "code"}}], seen=[])
    parked = step(store, request("proof_email", {"start": {"text": "Wait for the email."}}), agents(first))
    second = ScriptedLlm(model="scripted", script=[{"call": "ask_owner", "args": {"question": "What is the verification code?"}}], seen=[])
    asked = step(store, resume_of(parked, {"status": "timed_out", "next_step": "ask_owner", "waited_seconds": 3600}, "proof_email"), agents(second))
    assert (asked.outcome, asked.waiting.name) == ("waiting", "ask_owner")
    assert "If it returns timed_out, call ask_owner" in second.seen[0].config.system_instruction
    third = ScriptedLlm(model="scripted", script=["4821"], seen=[])
    done = step(store, resume_of(asked, {"status": "answered", "answer": "4821"}, "proof_email"), agents(third))
    assert (done.outcome, done.text) == ("finished", "4821")


def test_a_wait_the_shell_refuses_is_answered_at_once_and_the_model_hears_why():
    store = FakeSessionStore()
    store.refuse_waits = "this run expects no mail: the senders a run may hear from are set when it starts"
    llm = ScriptedLlm(model="scripted", script=[{"call": "await_email", "args": {"kind": "code"}}, "none"], seen=[])
    reply = step(store, request("proof_email", {"start": {"text": "Wait."}}), {"proof_email": lambda client, _:make_proof_email_agent(client, llm)})
    assert (reply.outcome, reply.text) == ("finished", "none")
    seen = [p.function_response for c in llm.seen[1].contents for p in c.parts if p.function_response]
    assert seen[-1].response["status"] == "refused"
    assert "expects no mail" in seen[-1].response["reason"]


class DownSessionStore(FakeSessionStore):
    """sessions.cos failing its wait routes, as a 503."""

    def handle(self, request):
        self.requests.append(f"{request.method} {request.url.host}{request.url.path}")
        if request.url.path.startswith("/v1/"):
            return httpx.Response(503, json={"error": "down"})
        return super().handle(request)


def test_a_wait_that_cannot_be_opened_is_sent_again_then_fails_the_step(monkeypatch):
    monkeypatch.setattr("cos_agent.idempotent.FIRST_PAUSE_S", 0)
    store = DownSessionStore()
    llm = ScriptedLlm(model="scripted", script=[{"call": "ask_owner", "args": {"question": "Notice period?"}}], seen=[])
    reply = step(store, request("proof", {"start": {"text": QUESTION}}), proof(llm))
    assert reply.outcome == "failed"
    assert reply.error.kind == "agent_error"
    assert [r for r in store.requests if r == "POST sessions.cos/v1/waits"] == ["POST sessions.cos/v1/waits"] * 3


def test_the_four_tools_are_long_running_with_flat_arguments_the_model_fills():
    client = httpx.AsyncClient()
    tools = [ask_owner_tool(client), await_email_tool(client), await_acceptance_tool(client), await_reply_tool(client)]
    assert all(isinstance(t, LongRunningFunctionTool) for t in tools)
    declared = {t.name: t._get_declaration() for t in tools}
    # The tool context is ADK's, never one of the model's arguments.
    params = {name: sorted(d.parameters_json_schema["properties"]) for name, d in declared.items()}
    assert params == {"ask_owner": ["question"], "await_email": ["kind"], "await_acceptance": ["person"], "await_reply": ["followed_up", "thread"]}
    assert all("Do not call this tool again" in d.description for d in declared.values())


def test_the_image_serves_the_three_proof_runs_the_usage_check_and_the_browser_check():
    assert set(RUN_TYPES) == {"proof", "proof_hot", "proof_email", "usage_check", "browser_check"}


def test_an_effect_is_acted_on_once_and_a_claim_with_no_outcome_reads_unconfirmed():
    store = FakeSessionStore()
    acted: list[str] = []

    async def act():
        acted.append("sent")
        return {"status": "sent", "id": "m-1"}

    async def fails():
        raise RuntimeError("the container died between sending and sent")

    async def go():
        async with store.client() as client:
            first = await once(client, "send:test-mail", act)
            again = await once(client, "send:test-mail", act)
            try:
                await once(client, "send:lost-mail", fails)
            except RuntimeError:
                pass
            lost = await once(client, "send:lost-mail", act)
            return first, again, lost

    first, again, lost = asyncio.run(go())
    assert first == again == {"status": "sent", "id": "m-1"}
    assert acted == ["sent"]
    assert lost == {"status": "unconfirmed", "effect": "send:lost-mail", "since": "2026-11-29T10:00:00.000Z"}
