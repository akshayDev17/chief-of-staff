"""The actor browser (browser.py), the remote view's input (view.py) and the
browser check (agents/browser_check.py), with a stand-in for Chrome. The real
Chrome in the real image is the smoke test's (smoke/drive.py)."""

import asyncio
import json

import pytest
from playwright.async_api import Error as PlaywrightError

from cos_agent.agents.browser_check import NO_DONE, NO_VIEW, make_browser_check_agent
from cos_agent.browser import VIEWPORT, ActorBrowser, BrowserSettings, NoViewOpened, Proxy, Started, launch_options
from cos_agent.runs import run_step
from cos_agent.seam import Info, RunRequest
from cos_agent.steps import StepDriver
from cos_agent.view import KEYS, Viewers, input_command, serve_view

from fakes import FakeSessionStore

INFO = Info(image="agent-v0.2.0-1", prompts="prompts-v2", adk="2.15.0", chrome="159.0.8154.6")


class FakePage:
    def __init__(self, context: "FakeContext"):
        self.context = context
        self.visited: list[str] = []
        self.seen = {"typed": "hello", "taps": 2, "locale": "en-IN", "timeZone": "Asia/Kolkata", "window": "1280x800"}
        self._closed = False

    async def goto(self, url: str) -> None:
        self.visited.append(url)

    async def evaluate(self, _script: str) -> dict:
        return self.seen

    def on(self, _event, _callback) -> None:
        pass

    def is_closed(self) -> bool:
        return self._closed


class FakeContext:
    def __init__(self, state):
        self.state = state
        self.pages: list[FakePage] = []
        self.listeners = []
        self.closed = False

    def on(self, event, callback) -> None:
        assert event == "page"
        self.listeners.append(callback)

    async def new_page(self) -> FakePage:
        page = FakePage(self)
        self.pages.append(page)
        for listener in self.listeners:
            listener(page)
        return page

    async def storage_state(self) -> dict:
        return {"cookies": [{"name": "kept", "value": "1"}], "origins": []}

    async def close(self) -> None:
        self.closed = True


class Launches:
    """A launcher that records what Chrome was started with."""

    def __init__(self):
        self.calls: list[tuple] = []
        self.contexts: list[FakeContext] = []

    async def __call__(self, settings, state, proxy) -> Started:
        self.calls.append((settings, state, proxy))
        context = FakeContext(state)
        self.contexts.append(context)
        return Started(playwright=None, browser=None, context=context)


def start(run_type: str = "browser_check", step: int = 1) -> RunRequest:
    return RunRequest.model_validate({"seam": 2, "step": step, "run": {"id": "run-1", "user": "user-1", "type": run_type}, "start": {"text": "Check the browser."}})


def run_check(store: FakeSessionStore, launches: Launches):
    async def go():
        async with store.client() as client:
            browser = ActorBrowser(client, launcher=launches)
            try:
                return await run_step(start(), client, INFO, {"browser_check": lambda c, b: make_browser_check_agent(c, b, "http://127.0.0.1:8080/proof/page")}, browser)
            finally:
                await browser.close()

    return asyncio.run(go())


def test_chrome_starts_with_the_users_own_locale_and_time_zone_and_the_same_window():
    store = FakeSessionStore()
    store.answer_any = {"status": "answered", "answer": "done"}
    launches = Launches()
    reply = run_check(store, launches)
    assert launches.calls == [(BrowserSettings(locale="en-IN", time_zone="Asia/Kolkata"), None, None)]
    assert VIEWPORT == {"width": 1280, "height": 800}
    assert reply.outcome == "finished"
    assert "typed “hello”, 2 taps" in reply.text and "time zone Asia/Kolkata" in reply.text and "Chrome " in reply.text
    assert launches.contexts[0].pages[0].visited == ["http://127.0.0.1:8080/proof/page"]
    assert launches.contexts[0].closed


def test_the_check_holds_its_container_with_an_ask_owner_record_as_ask_owner_does():
    store = FakeSessionStore()
    store.answer_any = {"status": "answered", "answer": "done"}
    run_check(store, Launches())
    [wait] = store.waits.values()
    assert wait["name"] == "ask_owner" and wait["hold"] is True
    assert wait["args"] == {"question": "Use the page in the remote view, then press Done."}


def test_with_no_done_in_the_hold_time_the_sitting_ends_and_says_so():
    store = FakeSessionStore()
    reply = run_check(store, Launches())
    assert reply.outcome == "finished" and reply.text == NO_DONE


def test_on_a_first_sitting_chrome_waits_for_the_remote_view_and_ends_when_none_opens():
    store = FakeSessionStore()
    store.settings = None
    launches = Launches()
    reply = run_check(store, launches)
    assert reply.outcome == "finished" and reply.text == NO_VIEW
    assert launches.calls == [], "Chrome never started without the user's settings"


def test_reading_the_settings_holds_while_the_shell_holds():
    store = FakeSessionStore()
    store.settings = None
    store.settings_holding = True

    async def go():
        async with store.client() as client:
            browser = ActorBrowser(client, launcher=Launches())
            task = asyncio.ensure_future(browser.page())
            while store.requests.count("GET sessions.cos/v1/browser/settings") < 3:
                await asyncio.sleep(0)
            store.settings = {"locale": "de-DE", "timeZone": "Europe/Berlin"}
            await task
            return browser.settings

    assert asyncio.run(go()) == BrowserSettings(locale="de-DE", time_zone="Europe/Berlin")


def test_no_view_opened_is_raised_when_the_shell_stops_holding():
    store = FakeSessionStore()
    store.settings = None

    async def go():
        async with store.client() as client:
            await ActorBrowser(client, launcher=Launches()).page()

    with pytest.raises(NoViewOpened):
        asyncio.run(go())


def test_a_restored_browser_state_is_what_the_next_step_starts_chrome_from():
    store = FakeSessionStore()
    store.browser_state = json.dumps({"cookies": [{"name": "kept", "value": "1"}], "origins": []}).encode()
    store.answer_any = {"status": "answered", "answer": "done"}
    launches = Launches()

    async def go():
        async with store.client() as client:
            driver = StepDriver(client, INFO, {"browser_check": lambda c, b: make_browser_check_agent(c, b, "http://127.0.0.1:8080/proof/page")}, launches)
            await driver.restore_state()
            accepted = await driver.accept(start())
            assert accepted.outcome == "accepted"
            await driver.wait_idle()

    asyncio.run(go())
    assert launches.calls[0][1] == {"cookies": [{"name": "kept", "value": "1"}], "origins": []}
    assert store.replies[1]["outcome"] == "finished"


def test_a_chrome_that_will_not_close_does_not_lose_the_steps_reply():
    class BrokenContext(FakeContext):
        async def storage_state(self) -> dict:
            raise RuntimeError("the browser has been closed")

        async def close(self) -> None:
            raise RuntimeError("the browser has been closed")

    class BrokenLaunches(Launches):
        async def __call__(self, settings, state, proxy) -> Started:
            self.calls.append((settings, state, proxy))
            context = BrokenContext(state)
            self.contexts.append(context)
            return Started(playwright=None, browser=None, context=context)

    store = FakeSessionStore()
    store.answer_any = {"status": "answered", "answer": "done"}

    async def go():
        async with store.client() as client:
            driver = StepDriver(client, INFO, {"browser_check": lambda c, b: make_browser_check_agent(c, b, "http://127.0.0.1:8080/proof/page")}, BrokenLaunches())
            await driver.accept(start())
            await driver.wait_idle()
            return driver

    driver = asyncio.run(go())
    assert store.replies[1]["outcome"] == "finished"
    assert driver.browser is None and not driver._lock.locked()


def test_without_a_session_chrome_is_launched_plainly():
    assert launch_options(None) == {"channel": "chromium"}


def test_with_a_session_chrome_keeps_its_traffic_on_it():
    options = launch_options(Proxy(server="http://gate.nodemaven.com:8080", username="cos_user_1-country-in-region-maharashtra-sid-abc", password="made-up"))
    assert options["channel"] == "chromium"
    assert options["proxy"] == {"server": "http://gate.nodemaven.com:8080", "username": "cos_user_1-country-in-region-maharashtra-sid-abc", "password": "made-up"}
    assert "bypass" not in options["proxy"], "no host goes around the session"
    flags = dict(arg.removeprefix("--").split("=", 1) for arg in options["args"])
    assert flags == {
        "force-webrtc-ip-handling-policy": "disable_non_proxied_udp",
        "host-resolver-rules": "MAP * ~NOTFOUND , EXCLUDE gate.nodemaven.com",
    }


def test_a_session_whose_proxy_names_no_gateway_is_refused():
    with pytest.raises(ValueError):
        launch_options(Proxy(server="gate-without-scheme", username="u", password="p"))


def test_a_view_opened_on_another_screen_replaces_the_one_before_it():
    async def go():
        viewers = Viewers()
        first = viewers.take()
        assert not first.is_set()
        second = viewers.take()
        return first.is_set(), second.is_set()

    assert asyncio.run(go()) == (True, False)


def test_a_viewer_waiting_for_chrome_is_told_when_the_step_ends_without_opening_it():
    class FakeSocket:
        def __init__(self):
            self.sent: list[str] = []
            self.closed = False

        async def accept(self) -> None:
            pass

        async def send_text(self, text: str) -> None:
            self.sent.append(text)

        async def close(self) -> None:
            self.closed = True

    async def go():
        browser = ActorBrowser(FakeSessionStore().client())
        socket = FakeSocket()
        view = asyncio.create_task(serve_view(socket, lambda: current[0], Viewers()))
        current = [browser]
        await asyncio.sleep(0.05)
        # The step failed before its Chrome opened: the driver closes the
        # browser and forgets it.
        current[0] = None
        await browser.close()
        await asyncio.wait_for(view, 2)
        return socket

    socket = asyncio.run(go())
    assert [json.loads(m) for m in socket.sent] == [{"view": "starting"}, {"view": "ended", "why": "the step's browser closed"}]
    assert socket.closed


def test_the_view_starts_once_chrome_will_take_the_screencast_of_a_page_still_changing_renderer():
    # Chrome answers "Not attached to an active page" while a page swaps its
    # renderer, as the check page's first navigation does.
    class FakeSocket:
        def __init__(self):
            self.sent: list = []

        async def accept(self) -> None:
            pass

        async def send_text(self, text: str) -> None:
            self.sent.append(text)

        async def send_bytes(self, data: bytes) -> None:
            self.sent.append(data)

        async def receive_text(self) -> str:
            await asyncio.sleep(3600)
            return ""

        async def close(self) -> None:
            pass

    class FakeCast:
        def __init__(self, refusals: list):
            self.refusals = refusals
            self.started = 0
            self.handlers: dict = {}

        def on(self, event, handler) -> None:
            self.handlers[event] = handler

        async def send(self, method, params=None):
            if method == "Page.startScreencast":
                if self.refusals:
                    self.refusals.pop()
                    raise PlaywrightError("CDPSession.send: Protocol error (Page.startScreencast): Not attached to an active page")
                self.started += 1
                self.handlers["Page.screencastFrame"]({"data": "/9j/", "sessionId": 1, "metadata": {"deviceWidth": 1280, "deviceHeight": 800}})

        async def detach(self) -> None:
            pass

    async def go():
        launches = Launches()
        browser = ActorBrowser(FakeSessionStore().client(), launcher=launches)
        browser.settings = BrowserSettings(locale="en-IN", time_zone="Asia/Kolkata")
        browser._started = await launches(browser.settings, None, None)
        page = browser.current = await browser._started.context.new_page()
        browser.ready.set()
        refusals = [1, 1]
        casts: list[FakeCast] = []

        async def new_cdp_session(_page):
            casts.append(FakeCast(refusals))
            return casts[-1]

        page.context.new_cdp_session = new_cdp_session
        socket = FakeSocket()
        view = asyncio.create_task(serve_view(socket, lambda: browser, Viewers()))
        for _ in range(100):
            await asyncio.sleep(0.05)
            if any(isinstance(m, bytes) for m in socket.sent):
                break
        view.cancel()
        return socket, casts

    socket, casts = asyncio.run(go())
    assert [m for m in socket.sent if isinstance(m, bytes)] == [b"\xff\xd8\xff"]
    assert len(casts) == 3 and casts[-1].started == 1


@pytest.mark.parametrize(
    "message, commands",
    [
        ({"t": "down", "x": 10, "y": 20}, [("Input.dispatchMouseEvent", {"type": "mousePressed", "x": 10, "y": 20, "button": "left", "clickCount": 1})]),
        ({"t": "up", "x": 10.5, "y": 20}, [("Input.dispatchMouseEvent", {"type": "mouseReleased", "x": 10.5, "y": 20, "button": "left", "clickCount": 1})]),
        ({"t": "move", "x": 1, "y": 2}, [("Input.dispatchMouseEvent", {"type": "mouseMoved", "x": 1, "y": 2, "button": "none", "clickCount": 0, "buttons": 1})]),
        ({"t": "wheel", "x": 5, "y": 5, "dx": 0, "dy": 240}, [("Input.dispatchMouseEvent", {"type": "mouseWheel", "x": 5, "y": 5, "deltaX": 0, "deltaY": 240})]),
        ({"t": "text", "text": "héllo"}, [("Input.insertText", {"text": "héllo"})]),
    ],
)
def test_the_viewers_input_becomes_devtools_input(message, commands):
    assert input_command(message) == commands


def test_enter_types_a_return_and_other_keys_press_only():
    down, up = input_command({"t": "key", "key": "Enter"})
    assert down == ("Input.dispatchKeyEvent", {"type": "keyDown", "key": "Enter", "code": "Enter", "windowsVirtualKeyCode": 13, "text": "\r"})
    assert up[1]["type"] == "keyUp"
    assert "text" not in input_command({"t": "key", "key": "Backspace"})[0][1]
    assert set(KEYS) >= {"Enter", "Backspace", "Tab", "Escape"}


@pytest.mark.parametrize(
    "message",
    [
        None,
        "down",
        {"t": "down", "x": -1, "y": 0},
        {"t": "down", "x": 0, "y": 801},
        {"t": "down", "x": True, "y": 0},
        {"t": "down", "x": "1", "y": 0},
        {"t": "wheel", "x": 0, "y": 0, "dx": 0, "dy": 99999},
        {"t": "text", "text": ""},
        {"t": "text", "text": "x" * 1001},
        {"t": "key", "key": "F12"},
        {"t": "eval", "js": "alert(1)"},
    ],
)
def test_any_other_input_is_dropped(message):
    assert input_command(message) == []
