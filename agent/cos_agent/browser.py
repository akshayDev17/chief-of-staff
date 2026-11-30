"""The actor browser (design-v3 3.3; T27): one Chrome per step, driven by
Playwright, started the first time the step needs it.

  chrome_version() -> str                       the Chrome Playwright's pinned release installed
  read_settings(client) -> BrowserSettings      the user's own locale and time zone, from sessions.cos
  ActorBrowser(client, state?, launch?)         the step's Chrome
    .page() -> Page                             started on first use
    .ready                                      set once a page is open, or the browser closed (the remote view waits on it)
    .current                                    the page the remote view shows
    .storage_state() -> dict | None             cookies and site storage, for a cold resume
    .close()
  save_browser_state(client, state)             PUT files.cos /v1/browser-state
  fetch_browser_state(client) -> dict | None    GET files.cos /v1/browser-state

One Chrome version. Playwright's release pins one Chromium build ("Chrome for
Testing"), which the image installs with `playwright install` (Dockerfile).
So the version moves only when the Playwright pin in pyproject.toml moves.
`/v1/info` reports it from Playwright's own list of the builds it installs,
and every step records it (shell/src/objects/run.ts).

The same device every sitting (design-v3 4.3, "the same browser version,
window size, locale and time zone every time"). The window is always
VIEWPORT. The locale and time zone are the user's own: they are taken once
from the user's own browser the first time the user opens the remote view,
and kept for every sitting (shell/src/objects/chief.ts). Chrome starts only
once they are known. On a user's first sitting the step waits for them
(`read_settings`, a held long poll) while the user opens the remote view, for
at most the hold time (L17). With none in that time the step ends and says so
(NoViewOpened).

The network. Chrome reaches nothing by itself here: a run's container starts
with the internet off (shell/src/agent/container.ts). A Chrome run goes out
only through the user's NodeMaven session (T28), which is passed to
`launch` as its proxy, with Chrome's traffic held to it (launch_options).
Without one, Chrome reaches only pages the container serves itself (the
browser check, agents/browser_check.py).
"""

import asyncio
import json
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from importlib.resources import files
from typing import Any
from urllib.parse import urlsplit

import httpx
from playwright.async_api import Browser, BrowserContext, Page, Playwright, async_playwright

from .idempotent import send_idempotent
from .names import name_url

# The window every sitting has (design-v3 4.3): a common laptop size, the
# same every time. The remote view scales it to the viewer's screen.
VIEWPORT = {"width": 1280, "height": 800}

# How long one poll for the user's settings is held by the shell (at most its
# POLL_HOLD_MAX_SECONDS, shell/src/objects/waits.ts).
SETTINGS_POLL_SECONDS = 20

BROWSER_STATE = "/v1/browser-state"


def chrome_version() -> str:
    """The Chrome version of the Chromium build Playwright's release installs."""
    listed = json.loads(files("playwright").joinpath("driver", "package", "browsers.json").read_text())
    return next(b["browserVersion"] for b in listed["browsers"] if b["name"] == "chromium")


@dataclass(frozen=True)
class BrowserSettings:
    # A BCP 47 tag such as "en-IN", and an IANA time zone such as "Asia/Kolkata".
    locale: str
    time_zone: str


@dataclass(frozen=True)
class Proxy:
    # The user's NodeMaven session (T28): the gateway and the session's
    # credentials, which reach the container for this session only and are
    # never written to disk or a log.
    server: str
    username: str
    password: str


class NoViewOpened(Exception):
    """The user's locale and time zone are not known yet, and no one opened
    the remote view within the hold time."""


async def read_settings(client: httpx.AsyncClient) -> BrowserSettings:
    """The user's own locale and time zone. Held while the shell waits for
    the user's first remote view, for at most the hold time (L17)."""
    url = name_url("sessions.cos", "/v1/browser/settings")
    while True:
        response = await send_idempotent(client, "GET", url, params={"waitSeconds": SETTINGS_POLL_SECONDS})
        if response.is_error:
            raise RuntimeError(f"sessions.cos refused the browser settings: {response.status_code} {response.text[:300]}")
        body = response.json()
        settings = body.get("settings")
        if settings:
            return BrowserSettings(locale=settings["locale"], time_zone=settings["timeZone"])
        if not body.get("holding"):
            raise NoViewOpened("no one opened the remote view within the hold time")


Launch = Callable[[BrowserSettings, dict[str, Any] | None, Proxy | None], Awaitable["Started"]]


@dataclass
class Started:
    playwright: Playwright | None
    browser: Browser | None
    context: BrowserContext


def launch_options(proxy: Proxy | None) -> dict[str, Any]:
    """How Chrome is launched (Playwright's `chromium.launch` arguments).

    With the user's NodeMaven session (T28), Chrome's traffic stays on it
    (the owner's option A, 2026-11-30):
      - the session is Chrome's only proxy, with no direct fallback: Chrome
        fails a request the gateway refuses rather than going direct, and
        every request, loopback included, goes to the gateway, so the
        container's own pages are not reachable in a session run;
      - Chrome resolves no host name itself but the gateway's: every other
        lookup fails (`--host-resolver-rules`), so page names are resolved by
        the gateway, never by the container.
    WebRTC sends no UDP outside the proxy either, in every launch: that is
    the image's Chrome policy (Dockerfile), not a launch argument, because
    the switch for it changed nothing in this Chrome
    (smoke/webrtc_probe.py checks the built image).
    T28's exit check proves this before every start. Without a session the
    container's internet is off, and Chrome is launched plainly.
    """
    options: dict[str, Any] = {"channel": "chromium"}
    if proxy is None:
        return options
    gateway = urlsplit(proxy.server).hostname
    if not gateway:
        raise ValueError(f"the session's proxy names no gateway host: {proxy.server!r}")
    options["proxy"] = {"server": proxy.server, "username": proxy.username, "password": proxy.password}
    options["args"] = [f"--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE {gateway}"]
    return options


async def launch(settings: BrowserSettings, state: dict[str, Any] | None, proxy: Proxy | None) -> Started:
    """Chrome in Playwright's new headless mode, the full Chrome build
    (`channel="chromium"`), with the user's own locale and time zone and the
    same window every time, its traffic kept on the user's NodeMaven session
    when it has one (launch_options)."""
    playwright = await async_playwright().start()
    try:
        browser = await playwright.chromium.launch(**launch_options(proxy))
        context = await browser.new_context(
            locale=settings.locale,
            timezone_id=settings.time_zone,
            viewport=VIEWPORT,
            storage_state=state,
        )
    except BaseException:
        await playwright.stop()
        raise
    return Started(playwright=playwright, browser=browser, context=context)


class ActorBrowser:
    """The step's one Chrome. Started by the first `page()` the step's agent
    asks for, with the user's settings from sessions.cos; closed when the
    step ends (server.py)."""

    def __init__(self, client: httpx.AsyncClient, state: dict[str, Any] | None = None, launcher: Launch = launch, proxy: Proxy | None = None):
        self._client = client
        self._state = state
        self._launch = launcher
        self._proxy = proxy
        self._started: Started | None = None
        self._starting = asyncio.Lock()
        self.current: Page | None = None
        self.settings: BrowserSettings | None = None
        self.ready = asyncio.Event()
        # Set when the page the remote view shows changes, or the browser closes.
        self.changed = asyncio.Event()

    async def page(self) -> Page:
        async with self._starting:
            if self._started is None:
                self.settings = await read_settings(self._client)
                self._started = await self._launch(self.settings, self._state, self._proxy)
                self._started.context.on("page", self._follow)
                self.current = await self._started.context.new_page()
                self.ready.set()
        assert self.current is not None
        return self.current

    def _follow(self, page: Page) -> None:
        # A page the site opens (a sign-in window) is the one the user sees,
        # until it closes.
        page.on("close", lambda _: self._closed(page))
        self.current = page
        self.changed.set()

    def _closed(self, page: Page) -> None:
        if self.current is page and self._started is not None:
            still_open = [p for p in self._started.context.pages if not p.is_closed()]
            self.current = still_open[-1] if still_open else None
        self.changed.set()

    async def storage_state(self) -> dict[str, Any] | None:
        if self._started is None:
            return None
        return await self._started.context.storage_state()

    async def close(self) -> None:
        started, self._started = self._started, None
        self.current = None
        self.changed.set()
        # A viewer waiting for the first page must not wait on a step that has ended.
        self.ready.set()
        if started is None:
            return
        try:
            await started.context.close()
            if started.browser is not None:
                await started.browser.close()
        finally:
            if started.playwright is not None:
                await started.playwright.stop()


async def save_browser_state(client: httpx.AsyncClient, state: dict[str, Any]) -> None:
    """Keeps a browser run's state for its cold resume (files.cos, sealed with
    the user's own key under the user's own prefix)."""
    url = name_url("files.cos", BROWSER_STATE)
    response = await send_idempotent(client, "PUT", url, content=json.dumps(state).encode(), headers={"content-type": "application/octet-stream"})
    if response.is_error:
        raise RuntimeError(f"files.cos refused the browser state: {response.status_code} {response.text[:300]}")


async def fetch_browser_state(client: httpx.AsyncClient) -> dict[str, Any] | None:
    """The browser run's state saved before it parked, or None when it saved none."""
    response = await send_idempotent(client, "GET", name_url("files.cos", BROWSER_STATE))
    if response.status_code == 404:
        return None
    if response.is_error:
        raise RuntimeError(f"files.cos refused the browser state: {response.status_code} {response.text[:300]}")
    return json.loads(response.content)
