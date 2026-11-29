import httpx
from fastapi.testclient import TestClient

from cos_agent.agents.proof import make_proof_agent
from cos_agent.models import NO_KEY, task_model
from cos_agent.names import NAMES, name_url
from cos_agent.server import make_app

from fakes import FakeSessionStore, ScriptedLlm


def test_info_names_the_seam_the_image_its_prompts_and_adk(monkeypatch):
    monkeypatch.setenv("COS_IMAGE_TAG", "agent-v0.1.0-7")
    body = TestClient(make_app(FakeSessionStore().client())).get("/v1/info").json()
    assert body == {"seam": 1, "image": "agent-v0.1.0-7", "prompts": "prompts-v2", "adk": "2.15.0"}


def test_an_image_built_without_a_tag_says_unreleased(monkeypatch):
    monkeypatch.delenv("COS_IMAGE_TAG", raising=False)
    assert TestClient(make_app(FakeSessionStore().client())).get("/v1/info").json()["image"] == "unreleased"


def test_a_run_request_in_another_seam_version_or_shape_is_refused():
    client = TestClient(make_app(FakeSessionStore().client()))
    run = {"id": "r", "user": "u", "type": "proof"}
    assert client.post("/v1/run", json={"seam": 2, "run": run, "start": {"text": "x"}}).status_code == 422
    assert client.post("/v1/run", json={"seam": 1, "run": run}).status_code == 422
    assert client.post("/v1/run", json={"seam": 1, "run": run, "start": {"text": "x"}, "extra": 1}).status_code == 422


def test_a_run_step_goes_through_the_server():
    store = FakeSessionStore()
    llm = ScriptedLlm(model="scripted", script=["none"])
    client = TestClient(make_app(store.client(), {"proof": lambda client: make_proof_agent(client, llm)}))
    reply = client.post("/v1/run", json={"seam": 1, "run": {"id": "r", "user": "u", "type": "proof"}, "start": {"text": "x"}}).json()
    assert reply["outcome"] == "finished" and reply["text"] == "none"
    assert "POST sessions.cos/apps/chief_of_staff/users/u/sessions" in store.requests


def test_check_reports_each_of_the_five_names_and_that_the_outside_does_not_answer():
    def handle(request: httpx.Request) -> httpx.Response:
        if request.url.host in NAMES:
            return httpx.Response(200, json={"name": request.url.host})
        raise httpx.ConnectError("no route", request=request)

    client = TestClient(make_app(httpx.AsyncClient(transport=httpx.MockTransport(handle))))
    body = client.post("/v1/check", json={"seam": 1}).json()
    assert body["names"] == {n: {"status": 200, "error": None} for n in NAMES}
    assert body["internet"]["example.com"]["status"] is None
    assert "ConnectError" in body["internet"]["example.com"]["error"]


def test_every_model_call_goes_to_models_cos_by_task_with_no_key():
    model = task_model("match")
    assert model.model == "openai/match"
    assert model._additional_args == {"api_base": "http://models.cos/v1", "api_key": NO_KEY, "max_retries": 0, "num_retries": 0, "_skip_mcp_handler": True}
    assert name_url("models.cos", "/v1") == "http://models.cos/v1"
