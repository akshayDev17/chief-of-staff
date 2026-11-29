import asyncio

import httpx
import pytest
from google.adk.errors import StaleSessionError
from google.adk.events import Event, EventActions

from cos_agent.sessions import CosSessionService, SessionStoreError

from fakes import FakeSessionStore


def run(coro_fn, store=None):
    store = store or FakeSessionStore()

    async def go():
        async with store.client() as client:
            return await coro_fn(CosSessionService(client))

    return store, asyncio.run(go())


def test_events_and_state_are_kept_in_sessions_cos_and_temp_state_never_leaves():
    async def go(svc):
        s = await svc.create_session(app_name="a", user_id="u", session_id="r", state={"run": {"id": "r"}})
        await svc.append_event(s, Event(author="x", invocation_id="i", actions=EventActions(state_delta={"answers": {"q": "a"}, "temp:page": "big"})))
        return s, await svc.get_session(app_name="a", user_id="u", session_id="r")

    store, (live, read) = run(go)
    assert live.state["temp:page"] == "big"
    assert read.state == {"run": {"id": "r"}, "answers": {"q": "a"}}
    assert "temp:page" not in str(store.sessions["r"])
    assert read.events[0].author == "x"
    assert "POST sessions.cos/apps/a/users/u/sessions/r/events" in store.requests


def test_another_users_or_a_missing_session_reads_as_none():
    async def go(svc):
        await svc.create_session(app_name="a", user_id="u", session_id="r")
        return await svc.get_session(app_name="a", user_id="someone-else", session_id="r"), await svc.get_session(app_name="a", user_id="u", session_id="nope")

    _, (other, missing) = run(go)
    assert other is None and missing is None


def test_an_append_to_a_session_changed_since_it_was_read_is_stale():
    async def go(svc):
        first = await svc.create_session(app_name="a", user_id="u", session_id="r")
        second = await svc.get_session(app_name="a", user_id="u", session_id="r")
        await svc.append_event(second, Event(author="x", invocation_id="i", timestamp=first.last_update_time + 5))
        await svc.append_event(first, Event(author="y", invocation_id="i"))

    with pytest.raises(StaleSessionError):
        run(go)


def test_a_refusal_is_an_error():
    async def refused():
        transport = httpx.MockTransport(lambda r: httpx.Response(503, text="no record store"))
        async with httpx.AsyncClient(transport=transport) as client:
            await CosSessionService(client).create_session(app_name="a", user_id="u", session_id="r")

    with pytest.raises(SessionStoreError, match="503"):
        asyncio.run(refused())
