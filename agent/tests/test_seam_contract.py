"""The image against the seam's contract examples (testdata/seam/): it accepts
each request, and what it sends has each reply's exact shape."""

import json
import time
from pathlib import Path

from fastapi.testclient import TestClient

from cos_agent.agents.proof import make_proof_agent
from cos_agent.seam import SEAM, CheckReply, CheckRequest, Info, RunAccepted, RunReply, RunRequest
from cos_agent.server import make_app

from fakes import FakeSessionStore, ScriptedLlm, refused_by_models_cos

CONTRACT = Path(__file__).parents[2] / "testdata" / "seam" / f"v{SEAM}"


def example(name: str) -> dict:
    return json.loads((CONTRACT / f"{name}.json").read_text())


def test_the_image_accepts_every_request_in_its_seam_version():
    for name in ("run-start.request", "run-resume.request"):
        assert RunRequest.model_validate(example(name)).seam == SEAM
    CheckRequest.model_validate(example("check.request"))


def test_every_reply_example_is_one_the_image_can_send():
    Info.model_validate(example("info"))
    CheckReply.model_validate(example("check.reply"))
    RunAccepted.model_validate(example("run-accepted.reply"))
    for name in ("run-finished.reply", "run-waiting.reply", "run-failed.reply", "run-busy.reply"):
        RunReply.model_validate(example(name))


def keys(value):
    """The shape of a JSON value: its keys all the way down, without the values."""
    if isinstance(value, dict):
        return {k: keys(v) for k, v in value.items()}
    return type(value).__name__ if value is not None else None


def test_what_the_server_sends_has_the_examples_shape(monkeypatch):
    monkeypatch.setenv("COS_IMAGE_TAG", "agent-v0.1.0-1")
    store = FakeSessionStore()
    llm = ScriptedLlm(model="scripted", script=["Used SQL daily for 4 years", refused_by_models_cos("budget_spent")])
    with TestClient(make_app(store.client(), {"proof": lambda client, _: make_proof_agent(client, llm)})) as client:
        assert keys(client.get("/v1/info").json()) == keys(example("info"))
        start = example("run-start.request")
        assert keys(client.post("/v1/run", json=start).json()) == keys(example("run-accepted.reply"))
        until(lambda: start["step"] in store.replies)
        assert keys(store.replies[start["step"]]) == keys(example("run-finished.reply"))
        second = {**start, "step": 7, "run": {**start["run"], "id": "run-0002"}}
        client.post("/v1/run", json=second)
        until(lambda: 7 in store.replies)
        assert keys(store.replies[7]) == keys(example("run-failed.reply"))


def until(done, seconds: float = 5.0):
    deadline = time.monotonic() + seconds
    while not done():
        assert time.monotonic() < deadline, "timed out"
        time.sleep(0.01)
