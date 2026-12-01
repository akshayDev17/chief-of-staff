"""The remote view (design-v3 3.6; T27): the step's Chrome, streamed to the
user's own screen, with the user's taps, scrolls and keys sent back.

  serve_view(socket, browser_now, viewers)    GET /v1/view, a WebSocket

One viewer at a time. Chrome's screencast belongs to one viewer: a second
one started on the same page takes it over. So a view opened on another
screen replaces the one before it, which says so and closes (Viewers).

The shell's `Run` object forwards the user's WebSocket here only after it has
checked the single-use link and the user it is bound to
(shell/src/objects/view.ts). Port 8080 is reachable only from that object.
The image trusts the connection and only reads input of the shapes below.

Chrome's own DevTools protocol does the work: `Page.startScreencast` sends a
JPEG of the page whenever it changes, and each one is passed on as a binary
message and acknowledged. The viewer's input comes back as JSON text:

  {"t": "down" | "move" | "up", "x", "y"}   a pointer, in page pixels (CSS px)
  {"t": "wheel", "x", "y", "dx", "dy"}       a scroll
  {"t": "text", "text"}                       typed text (Input.insertText)
  {"t": "key", "key"}                         one of KEYS

The image sends JSON text about the view:

  {"view": "starting"}                Chrome is not open yet (the step is starting it)
  {"view": "live", "width", "height"} the page's size, before the frames that follow
  {"view": "ended", "why"}            no step has a browser now, and the socket closes

Input that is not one of these shapes is dropped.
"""

import asyncio
import base64
import json
from collections.abc import Callable
from typing import Any

from fastapi import WebSocket, WebSocketDisconnect
from playwright.async_api import CDPSession, Page
from playwright.async_api import Error as PlaywrightError

from .browser import VIEWPORT, ActorBrowser

# How long the view waits for the step to open Chrome once the viewer has
# connected: the user's settings arrive with the connection, and Chrome then
# starts in a few seconds.
START_WAIT_S = 90.0
# Chrome refuses a screencast on a page that is changing its renderer (the
# first navigation, a cross-site one): "Not attached to an active page".
# It takes a moment, so the view asks again.
CAST_RETRY_S = 0.2
JPEG_QUALITY = 70
MAX_TEXT = 1000

# The keys the view sends as key presses (anything printable is text):
# key -> (code, Windows virtual key code, the text the key types).
KEYS: dict[str, tuple[str, int, str | None]] = {
    "Enter": ("Enter", 13, "\r"),
    "Backspace": ("Backspace", 8, None),
    "Tab": ("Tab", 9, None),
    "Escape": ("Escape", 27, None),
    "Delete": ("Delete", 46, None),
    "ArrowLeft": ("ArrowLeft", 37, None),
    "ArrowUp": ("ArrowUp", 38, None),
    "ArrowRight": ("ArrowRight", 39, None),
    "ArrowDown": ("ArrowDown", 40, None),
}

MOUSE = {"down": "mousePressed", "move": "mouseMoved", "up": "mouseReleased"}


def _number(value: Any, low: float, high: float) -> float | None:
    if isinstance(value, bool) or not isinstance(value, int | float):
        return None
    return value if low <= value <= high else None


def input_command(message: Any) -> list[tuple[str, dict[str, Any]]]:
    """The DevTools commands one viewer message asks for; none for any other shape."""
    if not isinstance(message, dict):
        return []
    kind = message.get("t")
    if kind in MOUSE:
        x = _number(message.get("x"), 0, VIEWPORT["width"])
        y = _number(message.get("y"), 0, VIEWPORT["height"])
        if x is None or y is None:
            return []
        params: dict[str, Any] = {"type": MOUSE[kind], "x": x, "y": y, "button": "left" if kind != "move" else "none", "clickCount": 1 if kind != "move" else 0}
        if kind == "move":
            params["buttons"] = 1
        return [("Input.dispatchMouseEvent", params)]
    if kind == "wheel":
        x = _number(message.get("x"), 0, VIEWPORT["width"])
        y = _number(message.get("y"), 0, VIEWPORT["height"])
        dx = _number(message.get("dx"), -5000, 5000)
        dy = _number(message.get("dy"), -5000, 5000)
        if None in (x, y, dx, dy):
            return []
        return [("Input.dispatchMouseEvent", {"type": "mouseWheel", "x": x, "y": y, "deltaX": dx, "deltaY": dy})]
    if kind == "text":
        text = message.get("text")
        if not isinstance(text, str) or not text or len(text) > MAX_TEXT:
            return []
        return [("Input.insertText", {"text": text})]
    if kind == "key":
        key = message.get("key")
        if key not in KEYS:
            return []
        code, vk, text = KEYS[key]
        down: dict[str, Any] = {"type": "keyDown", "key": key, "code": code, "windowsVirtualKeyCode": vk}
        if text:
            down["text"] = text
        return [("Input.dispatchKeyEvent", down), ("Input.dispatchKeyEvent", {"type": "keyUp", "key": key, "code": code, "windowsVirtualKeyCode": vk})]
    return []


class _Screencast:
    """One page's screencast, sent to the socket until stopped."""

    def __init__(self, socket: WebSocket, page: Page, session: CDPSession):
        self.page = page
        self.session = session
        self._socket = socket
        self._size: tuple[int, int] | None = None
        session.on("Page.screencastFrame", self._frame)

    def _frame(self, event: dict[str, Any]) -> None:
        asyncio.ensure_future(self._send(event))

    async def _send(self, event: dict[str, Any]) -> None:
        meta = event.get("metadata", {})
        size = (round(meta.get("deviceWidth", VIEWPORT["width"])), round(meta.get("deviceHeight", VIEWPORT["height"])))
        try:
            if size != self._size:
                self._size = size
                await self._socket.send_text(json.dumps({"view": "live", "width": size[0], "height": size[1]}))
            await self._socket.send_bytes(base64.b64decode(event["data"]))
            await self.session.send("Page.screencastFrameAck", {"sessionId": event["sessionId"]})
        except Exception:
            # The viewer left, or the page closed: the socket loop ends the view.
            pass

    async def start(self) -> None:
        await self.session.send(
            "Page.startScreencast",
            {"format": "jpeg", "quality": JPEG_QUALITY, "maxWidth": VIEWPORT["width"], "maxHeight": VIEWPORT["height"], "everyNthFrame": 1},
        )

    async def stop(self) -> None:
        try:
            await self.session.send("Page.stopScreencast")
            await self.session.detach()
        except Exception:
            pass


async def _start_cast(socket: WebSocket, page: Page) -> _Screencast | None:
    """The page's screencast, started once Chrome will take it. None when the
    page closed first or stayed unavailable for START_WAIT_S."""
    deadline = asyncio.get_running_loop().time() + START_WAIT_S
    while True:
        cast: _Screencast | None = None
        try:
            cast = _Screencast(socket, page, await page.context.new_cdp_session(page))
            await cast.start()
            return cast
        except PlaywrightError:
            if cast is not None:
                await cast.stop()
            if page.is_closed() or asyncio.get_running_loop().time() > deadline:
                return None
            await asyncio.sleep(CAST_RETRY_S)


class Viewers:
    """Who is viewing now: each new view replaces the one before it."""

    def __init__(self) -> None:
        self._current: asyncio.Event | None = None

    def take(self) -> asyncio.Event:
        """Ends the current view, if any; the event ends this one in turn."""
        if self._current is not None:
            self._current.set()
        self._current = asyncio.Event()
        return self._current


async def _ended(socket: WebSocket, why: str) -> None:
    try:
        await socket.send_text(json.dumps({"view": "ended", "why": why}))
        await socket.close()
    except Exception:
        pass


REPLACED = "the view was opened again on another screen"


async def serve_view(socket: WebSocket, browser_now: Callable[[], ActorBrowser | None], viewers: Viewers) -> None:
    await socket.accept()
    browser = browser_now()
    if browser is None:
        await _ended(socket, "no step is running a browser now")
        return
    replaced = viewers.take()
    if not browser.ready.is_set():
        await socket.send_text(json.dumps({"view": "starting"}))
        try:
            await asyncio.wait_for(browser.ready.wait(), START_WAIT_S)
        except TimeoutError:
            await _ended(socket, "the browser did not open in time")
            return
    cast: _Screencast | None = None
    receive: asyncio.Future[str] | None = None
    changed: asyncio.Future[bool] | None = None
    ending: asyncio.Future[bool] = asyncio.ensure_future(replaced.wait())
    try:
        while True:
            if replaced.is_set():
                await _ended(socket, REPLACED)
                return
            page = browser.current
            if browser_now() is not browser or page is None or page.is_closed():
                await _ended(socket, "the step's browser closed")
                return
            if cast is None or cast.page is not page:
                if cast is not None:
                    await cast.stop()
                cast = await _start_cast(socket, page)
                if cast is None:
                    if page.is_closed():
                        continue
                    await _ended(socket, "the page could not be shown")
                    return
            # The next message, a change of page (a page the site opened, or
            # the browser closing), or another screen taking the view,
            # whichever comes first.
            receive = receive or asyncio.ensure_future(socket.receive_text())
            changed = changed or asyncio.ensure_future(browser.changed.wait())
            await asyncio.wait({receive, changed, ending}, return_when=asyncio.FIRST_COMPLETED)
            if ending.done():
                continue
            if changed.done():
                browser.changed.clear()
                changed = None
            if not receive.done():
                continue
            raw, receive = receive.result(), None
            try:
                message = json.loads(raw)
            except ValueError:
                continue
            for method, params in input_command(message):
                await cast.session.send(method, params)
    except WebSocketDisconnect:
        return
    finally:
        for pending in (receive, changed, ending):
            if pending is not None and not pending.done():
                pending.cancel()
        if cast is not None:
            await cast.stop()
