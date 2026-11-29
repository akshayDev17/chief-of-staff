"""The image's HTTP server: the versioned seam on port 8080 (seam.py).

  make_app(client?, run_types?) -> FastAPI

A container serves one run, one step at a time: a second step sent while
one is running is refused (`busy`), never run beside it. Started by the
image's entrypoint: `python -m cos_agent.server`.
"""

import asyncio
import os
from collections.abc import Callable

import httpx
import uvicorn
from fastapi import FastAPI
from google.adk.agents import BaseAgent

from .labels import image_info
from .names import NAMES, name_url
from .runs import RUN_TYPES, failed, run_step
from .seam import CheckReply, CheckRequest, Info, Reached, RunReply, RunRequest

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


def make_app(client: httpx.AsyncClient | None = None, run_types: dict[str, Callable[[httpx.AsyncClient], BaseAgent]] = RUN_TYPES) -> FastAPI:
    info: Info = image_info()
    # Model calls can take minutes, and a held wait's poll up to its own
    # POLL_SECONDS; nothing else here is slow.
    http = client or httpx.AsyncClient(timeout=httpx.Timeout(600.0, connect=10.0))
    step_lock = asyncio.Lock()
    app = FastAPI(title="chief-of-staff agent", docs_url=None, redoc_url=None, openapi_url=None)

    @app.get("/v1/info")
    async def get_info() -> Info:
        return info

    @app.post("/v1/run")
    async def post_run(request: RunRequest) -> RunReply:
        if step_lock.locked():
            return failed(info, "busy", "this container is already running a step")
        async with step_lock:
            return await run_step(request, http, info, run_types)

    @app.post("/v1/check")
    async def post_check(_: CheckRequest) -> CheckReply:
        names = await asyncio.gather(*(_reach(http, name_url(n, "/v1/ping")) for n in NAMES))
        outside = await _reach(http, f"http://{OUTSIDE_HOST}/")
        return CheckReply(image=info.image, prompts=info.prompts, names=dict(zip(NAMES, names)), internet={OUTSIDE_HOST: outside})

    return app


def main() -> None:
    uvicorn.run(make_app(), host="0.0.0.0", port=int(os.environ.get("PORT", PORT)), log_level="info", access_log=False)


if __name__ == "__main__":
    main()
