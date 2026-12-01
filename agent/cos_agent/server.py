"""The image's HTTP server: the versioned seam on port 8080 (seam.py).

  make_app(client?, run_types?) -> FastAPI

A container serves one run, one step at a time (steps.py): a step is
accepted at once and runs on in the container, and a second step sent while
one runs is refused (`busy`), never run beside it. Started by the image's
entrypoint: `python -m cos_agent.server`.
"""

import asyncio
import os

import httpx
import uvicorn
from fastapi import FastAPI, WebSocket
from fastapi.responses import HTMLResponse, JSONResponse

from .agents.browser_check import PAGE_HTML, PAGE_PATH
from .labels import image_info
from .names import NAMES, name_url
from .runs import RUN_TYPES
from .seam import CheckReply, CheckRequest, Info, Reached, RunAccepted, RunReply, RunRequest
from .steps import RunTypes, StepDriver
from .view import Viewers, serve_view

PORT = 8080
# A host outside the five names. With the internet switched off it must not
# answer; /v1/check reports what it did.
OUTSIDE_HOST = "example.com"
CHECK_TIMEOUT_S = 5.0


async def _reach(client: httpx.AsyncClient, url: str) -> Reached:
    try:
        response = await client.get(url, timeout=CHECK_TIMEOUT_S)
        return Reached(status=response.status_code)
    except httpx.HTTPError as e:
        return Reached(error=f"{type(e).__name__}: {e}"[:300])


def make_app(client: httpx.AsyncClient | None = None, run_types: RunTypes = RUN_TYPES) -> FastAPI:
    info: Info = image_info()
    # Model calls can take minutes, and a held wait's poll up to its own
    # POLL_SECONDS; nothing else here is slow.
    http = client or httpx.AsyncClient(timeout=httpx.Timeout(600.0, connect=10.0))
    steps = StepDriver(http, info, run_types)
    app = FastAPI(title="chief-of-staff agent", docs_url=None, redoc_url=None, openapi_url=None)
    app.state.steps = steps

    @app.get("/v1/info")
    async def get_info() -> Info:
        return info

    @app.post("/v1/run")
    async def post_run(request: RunRequest) -> RunAccepted | RunReply:
        return await steps.accept(request)

    @app.post("/v1/check")
    async def post_check(_: CheckRequest) -> CheckReply:
        names = await asyncio.gather(*(_reach(http, name_url(n, "/v1/ping")) for n in NAMES))
        outside = await _reach(http, f"http://{OUTSIDE_HOST}/")
        return CheckReply(image=info.image, prompts=info.prompts, names=dict(zip(NAMES, names)), internet={OUTSIDE_HOST: outside})

    viewers = Viewers()

    @app.websocket("/v1/view")
    async def view(socket: WebSocket) -> None:
        await serve_view(socket, lambda: steps.browser, viewers)

    # A browser run's state across a cold resume (shell/src/agent/container.ts):
    # saved through files.cos, and taken back before the resume is sent.
    @app.post("/v1/browser-state/save")
    async def save_state() -> JSONResponse:
        try:
            await steps.save_state()
        except Exception as e:
            return JSONResponse({"error": str(e)[:300]}, status_code=502)
        return JSONResponse({"saved": True})

    @app.post("/v1/browser-state/restore")
    async def restore_state() -> JSONResponse:
        try:
            await steps.restore_state()
        except Exception as e:
            return JSONResponse({"error": str(e)[:300]}, status_code=502)
        return JSONResponse({"restored": True})

    # The browser check's page (agents/browser_check.py), which the
    # container's own Chrome opens.
    @app.get(PAGE_PATH)
    async def check_page() -> HTMLResponse:
        return HTMLResponse(PAGE_HTML)

    return app


def main() -> None:
    uvicorn.run(make_app(), host="0.0.0.0", port=int(os.environ.get("PORT", PORT)), log_level="info", access_log=False)


if __name__ == "__main__":
    main()
