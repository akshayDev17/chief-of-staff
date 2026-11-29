"""Requests to the five names that are safe to send twice.

  send_idempotent(client, method, url, **kwargs) -> httpx.Response

Sent again on a dropped connection or a 5xx, at most ATTEMPTS times in all,
waiting a little longer each time; any other answer is returned as it is,
for the caller to read. Only for requests the shell answers the same way
however often they arrive: opening a waiting record for a call, polling it,
recording an effect's outcome. Never for a model call (models.py) or an
effect key's claim (effects.py), which must not be sent twice.
"""

import asyncio
from typing import Any

import httpx

ATTEMPTS = 3
FIRST_PAUSE_S = 0.5


async def send_idempotent(client: httpx.AsyncClient, method: str, url: str, **kwargs: Any) -> httpx.Response:
    pause = FIRST_PAUSE_S
    for attempt in range(1, ATTEMPTS + 1):
        try:
            response = await client.request(method, url, **kwargs)
        except httpx.TransportError:
            if attempt == ATTEMPTS:
                raise
        else:
            if response.status_code < 500 or attempt == ATTEMPTS:
                return response
        await asyncio.sleep(pause)
        pause *= 2
    raise AssertionError("unreachable")
