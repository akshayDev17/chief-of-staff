import asyncio
import time

import httpx
import pytest
from fastapi.testclient import TestClient
from google.adk.agents import BaseAgent

from cos_agent.agents.proof import make_proof_agent
from cos_agent.browser import chrome_version
from cos_agent.models import NO_KEY, task_model
from cos_agent.names import NAMES, name_url
from cos_agent.server import make_app

from fakes import FakeSessionStore, ScriptedLlm

RUN = {"id": "r", "user": "u", "type": "proof"}


def until(done, seconds: float = 5.0):
    """Waits for a step running in the app's own loop to get somewhere."""
    deadline = time.monotonic() + seconds
    while not done():
        assert time.monotonic() < deadline, "timed out"
        time.sleep(0.01)


def test_info_names_the_seam_the_image_its_prompts_adk_and_chrome(monkeypatch):
    monkeypatch.setenv("COS_IMAGE_TAG", "agent-v0.1.0-7")
    body = TestClient(make_app(FakeSessionStore().client())).get("/v1/info").json()
    assert body == {"seam": 2, "image": "agent-v0.1.0-7", "prompts": "prompts-v2", "adk": "2.15.0", "chrome": chrome_version()}


def test_chrome_is_the_build_playwrights_pinned_release_installs():
    major = int(chrome_version().split(".")[0])
    assert major >= 100


def test_an_image_built_without_a_tag_says_unreleased(monkeypatch):
    monkeypatch.delenv("COS_IMAGE_TAG", raising=False)
    assert TestClient(make_app(FakeSessionStore().client())).get("/v1/info").json()["image"] == "unreleased"


def test_a_run_request_in_another_seam_version_or_shape_is_refused():
    client = TestClient(make_app(FakeSessionStore().client()))
    assert client.post("/v1/run", json={"seam": 1, "run": RUN, "start": {"text": "x"}}).status_code == 422
    assert client.post("/v1/run", json={"seam": 2, "run": RUN, "start": {"text": "x"}}).status_code == 422
    assert client.post("/v1/run", json={"seam": 2, "step": 0, "run": RUN, "start": {"text": "x"}}).status_code == 422
    assert client.post("/v1/run", json={"seam": 2, "step": 1, "run": RUN}).status_code == 422
    assert client.post("/v1/run", json={"seam": 2, "step": 1, "run": RUN, "start": {"text": "x"}, "extra": 1}).status_code == 422


def test_a_step_is_accepted_at_once_and_its_reply_reaches_sessions_cos():
    store = FakeSessionStore()
    llm = ScriptedLlm(model="scripted", script=["none"])
    with TestClient(make_app(store.client(), {"proof": lambda client, _: make_proof_agent(client, llm)})) as client:
        accepted = client.post("/v1/run", json={"seam": 2, "step": 3, "run": RUN, "start": {"text": "x"}}).json()
        assert accepted == {"seam": 2, "image": "unreleased", "prompts": "prompts-v2", "outcome": "accepted", "step": 3}
        until(lambda: 3 in store.replies)
    reply = store.replies[3]
    assert reply["outcome"] == "finished" and reply["text"] == "none" and reply["seam"] == 2
    assert "POST sessions.cos/apps/chief_of_staff/users/u/sessions" in store.requests
    assert "POST sessions.cos/v1/steps/3/reply" in store.requests


class Slow(BaseAgent):
    """An agent that takes its time, as a browser step does."""

    gate: asyncio.Event

    async def _run_async_impl(self, ctx):
        await self.gate.wait()
        if False:
            yield


def test_a_running_step_is_held_open_and_a_second_step_is_refused_busy():
    store = FakeSessionStore()
    gate = asyncio.Event()
    with TestClient(make_app(store.client(), {"proof": lambda client, _: Slow(name="slow", gate=gate)})) as client:
        client.post("/v1/run", json={"seam": 2, "step": 1, "run": RUN, "start": {"text": "x"}})
        until(lambda: store.holds.get(1, 0) >= 2)
        busy = client.post("/v1/run", json={"seam": 2, "step": 2, "run": RUN, "start": {"text": "y"}}).json()
        assert busy["outcome"] == "failed" and busy["error"]["kind"] == "busy"
        client.portal.call(gate.set)
        until(lambda: 1 in store.replies)
    assert store.replies[1]["outcome"] == "finished"


def test_a_step_the_shell_no_longer_counts_as_running_is_stopped():
    store = FakeSessionStore()
    store.step_open = False
    gate = asyncio.Event()
    with TestClient(make_app(store.client(), {"proof": lambda client, _: Slow(name="slow", gate=gate)})) as client:
        client.post("/v1/run", json={"seam": 2, "step": 1, "run": RUN, "start": {"text": "x"}})
        until(lambda: 1 in store.replies)
    assert store.replies[1]["outcome"] == "failed"
    assert "no longer counts this step as running" in store.replies[1]["error"]["message"]


@pytest.mark.parametrize("transient", [503, 429])
def test_a_hold_the_shell_answers_with_a_transient_error_does_not_stop_the_step(monkeypatch, transient):
    monkeypatch.setattr("cos_agent.steps.REPLY_FIRST_PAUSE_S", 0.01)
    store = FakeSessionStore()
    store.hold_statuses = [transient]
    gate = asyncio.Event()
    with TestClient(make_app(store.client(), {"proof": lambda client, _: Slow(name="slow", gate=gate)})) as client:
        client.post("/v1/run", json={"seam": 2, "step": 1, "run": RUN, "start": {"text": "x"}})
        until(lambda: store.holds.get(1, 0) >= 3)
        assert 1 not in store.replies
        client.portal.call(gate.set)
        until(lambda: 1 in store.replies)
    assert store.replies[1]["outcome"] == "finished"


@pytest.mark.parametrize("refusal", [404, 409])
def test_a_hold_the_shell_refuses_for_good_stops_the_step(refusal):
    store = FakeSessionStore()
    store.hold_statuses = [refusal]
    gate = asyncio.Event()
    with TestClient(make_app(store.client(), {"proof": lambda client, _: Slow(name="slow", gate=gate)})) as client:
        client.post("/v1/run", json={"seam": 2, "step": 1, "run": RUN, "start": {"text": "x"}})
        until(lambda: 1 in store.replies)
    assert store.replies[1]["outcome"] == "failed"
    assert "no longer counts this step as running" in store.replies[1]["error"]["message"]


def test_check_reports_each_of_the_five_names_and_that_the_outside_does_not_answer():
    def handle(request: httpx.Request) -> httpx.Response:
        if request.url.host in NAMES:
            return httpx.Response(200, json={"name": request.url.host})
        raise httpx.ConnectError("no route", request=request)

    client = TestClient(make_app(httpx.AsyncClient(transport=httpx.MockTransport(handle))))
    body = client.post("/v1/check", json={"seam": 2}).json()
    assert body["names"] == {n: {"status": 200, "error": None} for n in NAMES}
    assert body["internet"]["example.com"]["status"] is None
    assert "ConnectError" in body["internet"]["example.com"]["error"]


def test_the_view_says_so_and_closes_when_no_step_has_a_browser():
    with TestClient(make_app(FakeSessionStore().client())) as client:
        with client.websocket_connect("/v1/view") as socket:
            assert socket.receive_json() == {"view": "ended", "why": "no step is running a browser now"}


def test_the_browser_check_page_is_served_by_the_image_itself():
    page = TestClient(make_app(FakeSessionStore().client())).get("/proof/page")
    assert page.status_code == 200 and "Browser check" in page.text
    assert "http" not in page.text.split("<script>")[1], "the page fetches nothing"


def test_every_model_call_goes_to_models_cos_by_task_with_no_key():
    model = task_model("match")
    assert model.model == "openai/match"
    assert model._additional_args == {"api_base": "http://models.cos/v1", "api_key": NO_KEY, "max_retries": 0, "num_retries": 0, "_skip_mcp_handler": True}
    assert name_url("models.cos", "/v1") == "http://models.cos/v1"
