"""The seam between the shell's `Run` object and this image, version 2
(design-v3 2.4: "small and fixed").

The shell sends "start this run" or "here is the result of the call you were
waiting on"; the image answers with what it did and, if it stopped to wait,
the call it is waiting on. Every request and reply names its seam version.
A shell Worker release keeps answering every seam version an image it may
still start speaks, so a new version only ever ships beside the old one, and
the Worker that reads it deploys before the image that sends it (ADR-017).
The contract's examples are `testdata/seam/v2/`, read by both sides' tests.

Version 2 adds two things to version 1 (T27):

- `/v1/info` names the Chrome version the image carries, so every step
  records the seam, ADK and Chrome versions it met.
- A step is no longer bound to the request that sends it. `/v1/run` answers
  `accepted` at once and the step runs on in the container. While it runs,
  the image holds the step open on sessions.cos (`GET /v1/steps/<step>/hold`),
  and when it ends it sends its reply there (`POST /v1/steps/<step>/reply`).
  How long a step takes, a browser step's sign-in included, is then not bound
  to the shell's alarm call (15 minutes of wall time) that sent it.
  `shell/src/objects/steps.ts` is the shell's side and states the contract.

Routes, on port 8080:

  GET  /v1/info   -> Info        what this image is; also the readiness probe
  POST /v1/run    RunRequest   -> RunAccepted, or a RunReply that failed at once
                                  (busy: a step is already running)
  POST /v1/check  CheckRequest -> CheckReply   which of the five names answer,
                                               and that nothing else does
  GET  /v1/view   WebSocket     the remote view of the step's Chrome (view.py)
  POST /v1/browser-state/save, /restore   a browser run's state (browser.py)
"""

from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator

SEAM = 2


class Strict(BaseModel):
    model_config = ConfigDict(extra="forbid")


class Info(Strict):
    seam: Literal[2] = SEAM
    # The image's own tag, baked in when the image was built.
    image: str
    # The prompt set's label (prompts.py).
    prompts: str
    adk: str
    # The Chrome version Playwright's pinned release installed (browser.py).
    chrome: str


class RunIdentity(Strict):
    # The run's id: also its ADK session id.
    id: str
    # The user the run belongs to: also its ADK user id.
    user: str
    # Which kind of run (runs.py RUN_TYPES).
    type: str


class Start(Strict):
    # The run's first message to its agent.
    text: str


class Resume(Strict):
    # The waiting call this answers, as the reply that parked the run named it.
    invocation_id: str
    call_id: str
    name: str
    response: dict[str, Any]


class RunRequest(Strict):
    seam: Literal[2]
    run: RunIdentity
    # The shell's number for this step: the step's hold and reply name it.
    step: int = Field(ge=1)
    start: Start | None = None
    resume: Resume | None = None

    @model_validator(mode="after")
    def _start_or_resume(self) -> "RunRequest":
        if (self.start is None) == (self.resume is None):
            raise ValueError("a run request is either a start or a resume")
        return self


class RunAccepted(Strict):
    seam: Literal[2] = SEAM
    image: str
    prompts: str
    outcome: Literal["accepted"] = "accepted"
    step: int


class Waiting(Strict):
    invocation_id: str
    call_id: str
    name: str
    args: dict[str, Any]


class Failure(Strict):
    # `bad_request`: the request names something this image does not have;
    # `model_refused`: models.cos refused or failed the call;
    # `busy`: this container is already running a step;
    # `agent_error`: anything else the run raised.
    kind: Literal["bad_request", "model_refused", "busy", "agent_error"]
    message: str


class RunReply(Strict):
    seam: Literal[2] = SEAM
    image: str
    prompts: str
    outcome: Literal["finished", "waiting", "failed"]
    # The agent's last words, when it finished.
    text: str | None = None
    waiting: Waiting | None = None
    error: Failure | None = None


class CheckRequest(Strict):
    seam: Literal[2]


class Reached(Strict):
    # The HTTP status the name answered with, or why nothing answered.
    status: int | None = None
    error: str | None = None


class CheckReply(Strict):
    seam: Literal[2] = SEAM
    image: str
    prompts: str
    # Each of the five names, and what it answered.
    names: dict[str, Reached]
    # A public host outside the five names, which must not answer.
    internet: dict[str, Reached]
