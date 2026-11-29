"""Effect keys: an outside action is never taken twice (design-v3 2.6; T22).

ADK resumes a run at least once, so a tool may run again on a resume. Every
tool that changes something outside (submits an application, sends an
invitation, a message or an email) does it through `once`:

  once(client, key, act) -> outcome

It claims the action's key with the shell (sessions.cos, the run's own
`Run` object) before acting, and records the outcome after. A key already
claimed is not acted on again: `once` returns its recorded outcome, or,
when none was recorded (the earlier attempt may or may not have acted),
{"status": "unconfirmed"}, left for the confirmation path rather than tried
again: "a reconciliation problem, not a retry" (the course's module 13).
The key names the action and what it acts on, for example
`submit:<application id>`; 1 to 200 letters, digits and . _ : / -.

The claim is sent once and never again: a claim whose answer was lost reads
as "unconfirmed" next time, the safe side. Proven live with one email to the
user's own address in M6 (T43).
"""

from collections.abc import Awaitable, Callable
from typing import Any
from urllib.parse import quote

import httpx

from .idempotent import send_idempotent
from .names import name_url


def _url(key: str) -> str:
    return name_url("sessions.cos", f"/v1/effects/{quote(key, safe='')}")


def _check(response: httpx.Response, what: str) -> None:
    if response.is_error:
        raise RuntimeError(f"sessions.cos refused {what}: {response.status_code} {response.text[:300]}")


async def once(client: httpx.AsyncClient, key: str, act: Callable[[], Awaitable[dict[str, Any]]]) -> dict[str, Any]:
    claim = await client.post(_url(key))
    _check(claim, f"claiming the effect {key}")
    said = claim.json()
    if said["state"] == "done":
        return said["outcome"]
    if said["state"] == "unconfirmed":
        return {"status": "unconfirmed", "effect": key, "since": said["startedAt"]}
    outcome = await act()
    recorded = await send_idempotent(client, "PUT", _url(key), json={"outcome": outcome})
    _check(recorded, f"recording the outcome of {key}")
    return outcome
