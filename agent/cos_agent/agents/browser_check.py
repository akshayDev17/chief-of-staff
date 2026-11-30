"""The browser check (T27): the container's Chrome, the remote view and a long
browser step, proved on a page the container serves itself. No model call,
and nothing outside the container.

  make_browser_check_agent(client, browser, page_url?) -> BrowserCheckAgent

Its one step:

1. Starts Chrome with the user's own locale and time zone (browser.py). On
   the user's first sitting the step waits until they open the remote view,
   for at most the hold time (L17).
2. Opens the check page (`/proof/page` on the image's own port), which shows
   what the browser reports about itself and takes taps, scrolls and typing.
3. Holds its container open for the user, as `ask_owner` holds it: it opens
   an `ask_owner` record with the hold (shell/src/objects/waits.ts), and the
   remote view's Done answers it. This is the hold the first LinkedIn
   sign-in will use (T29).
4. Ends with what the page saw: the user's typing and taps, the locale and
   time zone the browser reported, and its Chrome version. With no Done
   within the hold time, the sitting ends and says so.

The first wait (for the remote view) and the second (for Done) can together
last longer than one alarm call of the shell's `Run` object (15 minutes):
the step is driven as seam version 2 drives every step (steps.py).
"""

import json
import os
import uuid
from collections.abc import AsyncGenerator
from typing import Any

import httpx
from google.adk.agents import BaseAgent
from google.adk.agents.invocation_context import InvocationContext
from google.adk.events import Event
from google.genai import types

from ..browser import ActorBrowser, NoViewOpened, chrome_version
from ..waits import WaitRefused, held_result, open_wait

QUESTION = "Use the page in the remote view, then press Done."
NO_VIEW = "No one opened the remote view within 10 minutes, so the sitting ended."
NO_DONE = "Done was not pressed in the remote view within 10 minutes, so the sitting ended."

PAGE_PATH = "/proof/page"


def page_url() -> str:
    return f"http://127.0.0.1:{os.environ.get('PORT', '8080')}{PAGE_PATH}"


# What the page reports about the browser and what the user did on it.
READ_PAGE = """() => ({
  typed: document.getElementById('typed').value,
  taps: Number(document.getElementById('taps').textContent),
  locale: navigator.language,
  timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  window: `${window.innerWidth}x${window.innerHeight}`,
})"""


def said(seen: dict[str, Any]) -> str:
    typed = seen.get("typed") or ""
    return (
        f"You pressed Done. The page saw: typed “{typed}”, {seen.get('taps', 0)} taps; "
        f"the browser reported locale {seen.get('locale')}, time zone {seen.get('timeZone')}, "
        f"window {seen.get('window')}, Chrome {chrome_version()}."
    )


class BrowserCheckAgent(BaseAgent):
    """Opens the check page, holds it for the user, and ends with what it saw."""

    client: httpx.AsyncClient
    browser: ActorBrowser
    page_url: str

    def _words(self, ctx: InvocationContext, text: str) -> Event:
        return Event(invocation_id=ctx.invocation_id, author=self.name, branch=ctx.branch, content=types.Content(role="model", parts=[types.Part(text=text)]))

    async def _run_async_impl(self, ctx: InvocationContext) -> AsyncGenerator[Event, None]:
        try:
            page = await self.browser.page()
        except NoViewOpened:
            yield self._words(ctx, NO_VIEW)
            return
        await page.goto(self.page_url)
        call_id = f"browser-check-{uuid.uuid4().hex[:12]}"
        try:
            wait = await open_wait(self.client, call_id, ctx.invocation_id, "ask_owner", {"question": QUESTION}, hold=True)
        except WaitRefused as e:
            yield self._words(ctx, f"The shell refused the hold: {e}")
            return
        result = await held_result(self.client, call_id) if wait["state"] == "open" else None
        if not result or result.get("status") != "answered":
            yield self._words(ctx, NO_DONE)
            return
        seen = await self.browser.current.evaluate(READ_PAGE) if self.browser.current else {}
        yield self._words(ctx, said(json.loads(json.dumps(seen))))


def make_browser_check_agent(client: httpx.AsyncClient, browser: ActorBrowser, url: str | None = None) -> BrowserCheckAgent:
    return BrowserCheckAgent(
        name="browser_check",
        description="T27: the container's Chrome on a page the container serves, held for the user in the remote view.",
        client=client,
        browser=browser,
        page_url=url or page_url(),
    )


# The check page: everything inline, nothing fetched from anywhere.
PAGE_HTML = """<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Browser check · Chief of staff</title>
<style>
  body { font: 18px/1.5 Georgia, serif; margin: 0; background: #f6f3ee; color: #1f1d1a; }
  main { max-width: 720px; margin: 0 auto; padding: 32px 24px 64px; }
  h1 { font-size: 28px; margin: 0 0 4px; }
  .muted { color: #6b665e; font-size: 15px; }
  dl { display: grid; grid-template-columns: max-content 1fr; gap: 6px 16px; margin: 20px 0; }
  dt { color: #6b665e; }
  dd { margin: 0; font-family: ui-monospace, Menlo, monospace; font-size: 16px; }
  input { font: inherit; padding: 10px 12px; border: 1px solid #b9b2a6; border-radius: 8px; width: 100%; box-sizing: border-box; }
  button { font: inherit; padding: 10px 18px; border: 0; border-radius: 8px; background: #2f5d50; color: #fff; margin-top: 12px; }
  ol { padding-left: 24px; }
  li { padding: 10px 0; border-bottom: 1px solid #e3ddd2; }
</style>
</head>
<body>
<main>
  <h1>Browser check</h1>
  <p class="muted">A page served by the agent's own container. Nothing here leaves it.</p>
  <dl>
    <dt>Locale</dt><dd id="locale"></dd>
    <dt>Time zone</dt><dd id="tz"></dd>
    <dt>Local time</dt><dd id="now"></dd>
    <dt>Window</dt><dd id="win"></dd>
  </dl>
  <label for="typed">Type something</label>
  <input id="typed" autocomplete="off">
  <button id="tap" type="button">Tap me</button>
  <p>Taps: <span id="taps">0</span></p>
  <h2>Scroll down</h2>
  <ol id="rows"></ol>
  <p id="end">The end of the page.</p>
</main>
<script>
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  document.getElementById('locale').textContent = navigator.language;
  document.getElementById('tz').textContent = zone;
  document.getElementById('now').textContent = new Date().toLocaleString(navigator.language, { timeZone: zone, dateStyle: 'medium', timeStyle: 'short' });
  document.getElementById('win').textContent = innerWidth + ' × ' + innerHeight;
  const taps = document.getElementById('taps');
  document.getElementById('tap').addEventListener('click', () => { taps.textContent = String(Number(taps.textContent) + 1); });
  const rows = document.getElementById('rows');
  for (let i = 1; i <= 40; i++) { const li = document.createElement('li'); li.textContent = 'Row ' + i; rows.appendChild(li); }
</script>
</body>
</html>
"""
