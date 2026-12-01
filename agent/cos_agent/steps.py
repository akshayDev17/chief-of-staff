"""How a step is driven in seam version 2 (seam.py; T27): accepted at once,
then run in the container, held open with the shell while it runs, and its
reply sent to the shell when it ends.

  StepDriver(client, info, run_types)
    .accept(request) -> RunAccepted | RunReply   POST /v1/run
    .browser                                     the running step's Chrome, or None
    .restore_state()                             POST /v1/browser-state/restore
    .save_state()                                POST /v1/browser-state/save

Why. The shell's `Run` object takes each step from its alarm, and an alarm
call has 15 minutes of wall time. A browser step can last longer: the first
sign-in alone holds its container for the hold time (L17). So the step is
not tied to the request that sent it. The shell's request returns once the
step is accepted, and the step's own requests keep it alive. Each
`GET sessions.cos /v1/steps/<step>/hold` is held by the shell for up to
HOLD_POLL_SECONDS, then sent again for as long as the step runs (after a
pause on a 5xx or a dropped connection). A Durable Object that is handling a
request is not idle, so Cloudflare keeps the container running ("If the
Durable Object handles another request before the timeout ends, the same
container is still running", durable-objects/api/container/). Each answer also says whether the shell
still counts the step as running. When it does not (the step ran past its
longest time, or its run ended), the step is stopped here. The reply goes to
`POST sessions.cos /v1/steps/<step>/reply`, sent again on a dropped
connection or a 5xx until the shell answers.

One step at a time: a step sent while one runs is refused, `busy`, at once.

A browser step's Chrome is started by the step's agent when it first needs a
page (browser.py), and closed when the step ends. A step that ends waiting
first saves the browser's state to files.cos, so the step that resumes it in
a new container starts from it. The shell asks for that state back
(`/v1/browser-state/restore`) before it sends the resume.
"""

import asyncio
import logging
from collections.abc import Callable
from typing import Any

import httpx
from google.adk.agents import BaseAgent

from .browser import ActorBrowser, Launch, fetch_browser_state, launch, save_browser_state
from .names import name_url
from .runs import RUN_TYPES, failed, run_step
from .seam import Info, RunAccepted, RunReply, RunRequest

log = logging.getLogger(__name__)

# How long the shell holds one hold request (at most its POLL_HOLD_MAX_SECONDS).
HOLD_POLL_SECONDS = 20
# How many times a step's reply is sent before the image gives up on it; the
# pauses between double from REPLY_FIRST_PAUSE_S, so about two minutes in all.
REPLY_ATTEMPTS = 8
REPLY_FIRST_PAUSE_S = 0.5

# The shell's definite refusals of a hold: it has no such open step (404), or
# the step is not the one it holds (409).
NOT_THE_SHELLS_STEP = (404, 409)

RunTypes = dict[str, Callable[[httpx.AsyncClient, ActorBrowser], BaseAgent]]


class StepDriver:
    def __init__(self, client: httpx.AsyncClient, info: Info, run_types: RunTypes = RUN_TYPES, launcher: Launch = launch):
        self._client = client
        self._info = info
        self._run_types = run_types
        self._launch = launcher
        self._lock = asyncio.Lock()
        self._restored: dict[str, Any] | None = None
        self._tasks: set[asyncio.Task] = set()
        self.browser: ActorBrowser | None = None

    async def accept(self, request: RunRequest) -> RunAccepted | RunReply:
        if self._lock.locked():
            return failed(self._info, "busy", "this container is already running a step")
        await self._lock.acquire()
        self.browser = ActorBrowser(self._client, state=self._restored, launcher=self._launch)
        self._restored = None
        task = asyncio.create_task(self._drive(request, self.browser))
        self._tasks.add(task)
        task.add_done_callback(self._tasks.discard)
        return RunAccepted(image=self._info.image, prompts=self._info.prompts, step=request.step)

    async def _drive(self, request: RunRequest, browser: ActorBrowser) -> None:
        try:
            step = asyncio.create_task(run_step(request, self._client, self._info, self._run_types, browser))
            holding = asyncio.create_task(self._hold(request.step, step))
            try:
                reply = await step
            except asyncio.CancelledError:
                reply = failed(self._info, "agent_error", "the shell no longer counts this step as running, so it was stopped")
            finally:
                holding.cancel()
            if reply.outcome == "waiting":
                await self._save_before_wait(browser)
            await self._close(browser, request.step)
            await self._send_reply(request.step, reply)
        except Exception:
            log.exception("step %s: its reply was not sent", request.step)
        finally:
            self.browser = None
            self._lock.release()

    async def _hold(self, step: int, running: asyncio.Task) -> None:
        url = name_url("sessions.cos", f"/v1/steps/{step}/hold")
        while not running.done():
            try:
                response = await self._client.get(url, params={"waitSeconds": HOLD_POLL_SECONDS})
            except httpx.TransportError:
                await asyncio.sleep(REPLY_FIRST_PAUSE_S)
                continue
            if response.status_code in NOT_THE_SHELLS_STEP or (response.status_code == 200 and response.json().get("open") is False):
                log.warning("step %s: the shell no longer counts it as running: %s", step, response.status_code)
                running.cancel()
                return
            if response.status_code != 200:
                # A 5xx or 429 (a deploy, a Durable Object reset) says nothing
                # about the step: hold again after a pause.
                await asyncio.sleep(REPLY_FIRST_PAUSE_S)

    async def _save_before_wait(self, browser: ActorBrowser) -> None:
        try:
            state = await browser.storage_state()
            if state is not None:
                await save_browser_state(self._client, state)
        except Exception as e:
            # The state saved before (or none) is what the resume starts from.
            log.warning("the browser state was not saved before the wait: %s", e)

    async def _close(self, browser: ActorBrowser, step: int) -> None:
        try:
            await browser.close()
        except Exception as e:
            # A crashed Chrome must not take the step's result with it.
            log.warning("step %s: its browser did not close cleanly: %s", step, e)

    async def _send_reply(self, step: int, reply: RunReply) -> None:
        url = name_url("sessions.cos", f"/v1/steps/{step}/reply")
        body = reply.model_dump(mode="json")
        pause = REPLY_FIRST_PAUSE_S
        for attempt in range(1, REPLY_ATTEMPTS + 1):
            try:
                response = await self._client.post(url, json=body)
            except httpx.TransportError:
                response = None
            if response is not None and response.status_code < 500:
                if response.is_error:
                    log.warning("step %s: the shell refused its reply: %s %s", step, response.status_code, response.text[:300])
                return
            if attempt < REPLY_ATTEMPTS:
                await asyncio.sleep(pause)
                pause *= 2
        log.error("step %s: its reply could not be sent", step)

    async def restore_state(self) -> None:
        """Takes the run's saved browser state for the step about to start."""
        self._restored = await fetch_browser_state(self._client)

    async def save_state(self) -> None:
        """Saves the running step's browser state, if it has a browser open."""
        if self.browser is None:
            return
        state = await self.browser.storage_state()
        if state is not None:
            await save_browser_state(self._client, state)

    async def wait_idle(self) -> None:
        """Until no step is running (tests)."""
        while self._tasks:
            await asyncio.gather(*list(self._tasks), return_exceptions=True)
