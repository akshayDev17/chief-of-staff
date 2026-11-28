"""ADK's session service, kept in the run's `Run` object through sessions.cos
(design-v3 2.1, 2.4, 8.4).

The container keeps nothing: every session read and write goes over plain
HTTP to sessions.cos, which the shell answers from the run's own `Run`
object, for that run's user only (shell/src/objects/sessions.ts, whose
header is the contract). ADK's own camelCase field names; the store applies
each event's state delta, drops `temp:` keys, and refuses an append to a
session that changed after it was read. An ADK upgrade that changes the
event format ships only in a new image tag, while parked runs finish on
their own (8.4).

  POST   /apps/<app>/users/<user>/sessions               {state?, sessionId?} -> session | 409 exists
  GET    /apps/<app>/users/<user>/sessions               -> {sessions: [session without events]}
  GET    /apps/<app>/users/<user>/sessions/<id>          ?numRecentEvents&afterTimestamp -> session | 404
  DELETE /apps/<app>/users/<user>/sessions/<id>          -> 204
  POST   /apps/<app>/users/<user>/sessions/<id>/events   {event, lastUpdateTime} -> {lastUpdateTime, stored} | 409 stale

A session is {appName, userId, id, state, lastUpdateTime, events}; times are
seconds since the epoch, as ADK keeps them.
"""

from typing import Any
from urllib.parse import quote

import httpx
from google.adk.errors import StaleSessionError
from google.adk.events import Event
from google.adk.sessions import BaseSessionService, Session
from google.adk.sessions.base_session_service import GetSessionConfig, ListSessionsResponse

from .names import name_url


class SessionStoreError(RuntimeError):
    """sessions.cos refused or failed a request."""


def _path(app_name: str, user_id: str, session_id: str | None = None, events: bool = False) -> str:
    path = f"/apps/{quote(app_name, safe='')}/users/{quote(user_id, safe='')}/sessions"
    if session_id is not None:
        path += f"/{quote(session_id, safe='')}"
    return name_url("sessions.cos", path + ("/events" if events else ""))


def session_from_wire(raw: dict[str, Any]) -> Session:
    return Session(
        id=raw["id"],
        app_name=raw["appName"],
        user_id=raw["userId"],
        state=dict(raw.get("state") or {}),
        events=[Event.model_validate(e) for e in raw.get("events") or []],
        last_update_time=raw.get("lastUpdateTime") or 0.0,
    )


def event_to_wire(event: Event) -> dict[str, Any]:
    return event.model_dump(mode="json", by_alias=True, exclude_none=True)


def _check(response: httpx.Response, what: str) -> None:
    if response.is_error:
        raise SessionStoreError(f"sessions.cos refused {what}: {response.status_code} {response.text[:300]}")


class CosSessionService(BaseSessionService):
    """Every session read and write goes to sessions.cos; nothing is kept here."""

    def __init__(self, client: httpx.AsyncClient):
        self._client = client

    async def create_session(
        self,
        *,
        app_name: str,
        user_id: str,
        state: dict[str, Any] | None = None,
        session_id: str | None = None,
    ) -> Session:
        body: dict[str, Any] = {"state": state or {}}
        if session_id:
            body["sessionId"] = session_id
        response = await self._client.post(_path(app_name, user_id), json=body)
        _check(response, "creating the session")
        return session_from_wire(response.json())

    async def get_session(
        self,
        *,
        app_name: str,
        user_id: str,
        session_id: str,
        config: GetSessionConfig | None = None,
    ) -> Session | None:
        params: dict[str, Any] = {}
        if config and config.num_recent_events is not None:
            params["numRecentEvents"] = config.num_recent_events
        if config and config.after_timestamp is not None:
            params["afterTimestamp"] = config.after_timestamp
        response = await self._client.get(_path(app_name, user_id, session_id), params=params)
        if response.status_code == 404:
            return None
        _check(response, "reading the session")
        return session_from_wire(response.json())

    async def list_sessions(self, *, app_name: str, user_id: str | None = None) -> ListSessionsResponse:
        if user_id is None:
            raise ValueError("a run's sessions are listed for its own user")
        response = await self._client.get(_path(app_name, user_id))
        _check(response, "listing sessions")
        return ListSessionsResponse(sessions=[session_from_wire(s) for s in response.json()["sessions"]])

    async def delete_session(self, *, app_name: str, user_id: str, session_id: str) -> None:
        response = await self._client.delete(_path(app_name, user_id, session_id))
        _check(response, "deleting the session")

    async def append_event(self, session: Session, event: Event) -> Event:
        if event.partial:
            return event
        # ADK's own rules first (temp state stays in memory only), then the
        # event as ADK will read it back, stored before the run goes on.
        event = await super().append_event(session, event)
        body = {"event": event_to_wire(event), "lastUpdateTime": session.last_update_time}
        response = await self._client.post(_path(session.app_name, session.user_id, session.id, events=True), json=body)
        if response.status_code == 409 and "stale" in response.text:
            raise StaleSessionError(f"sessions.cos: {response.text[:300]}")
        _check(response, "storing an event")
        session.last_update_time = response.json()["lastUpdateTime"]
        return event
