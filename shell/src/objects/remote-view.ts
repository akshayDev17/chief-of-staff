// The remote view (design-v3 3.6; T27): a browser run's Chrome, streamed from
// its container to the user's own screen, phone or computer, with the user's
// taps, scrolls and typing sent back. Behind T15's Access rule, which lets in
// only the owner's email, and bound to its user: every route checks the run is
// the signed-in user's own, through their own Chief.
//
//   GET  REMOTE_VIEW_PATH?run=<id>&t=<token>   the view's page, from a single-use link (view.ts)
//   GET  REMOTE_VIEW_SOCKET_PATH?run=<id>&k=<key>&locale=&tz=   its WebSocket, forwarded to the
//                                              run's `Run` object and on to the container's /v1/view
//   POST REMOTE_VIEW_DONE_PATH  run=<id>       Done: answers the record holding the container
//
// The link comes from the run's page (Open the remote view, reply-control.ts),
// once the step's image has accepted the step: until then the run's page
// shows the action disabled under "Browser starting…", and a link opened then
// says the same and stays unused.
// A link opens once and ends within minutes. A used or ended one shows why,
// with a button for a new one. The page sends the user's browser locale and
// time zone with its WebSocket; the run keeps them the first time only, and
// every sitting's Chrome starts with them (chief.ts).
//
// The page reloads nothing and reads nothing on a timer: frames arrive on the
// WebSocket when the page changes, and every action is a message or a fetch.

import { REMOTE_VIEW_DONE_PATH, REMOTE_VIEW_PATH, REMOTE_VIEW_SOCKET_PATH, REPLY_CONTROL_PATH } from "../paths";
import { CONTROLS_CSS, esc, PAGE_CSS } from "../prices/page";
import { ownRun, Refused, runStubFor, VIEW_STARTING, type ReplyControlEnv } from "./reply-control";
import { VIEW_SOCKET_PATH } from "./run";
import { VIEW_LINK_SECONDS } from "./view";

export const isRemoteViewPath = (pathname: string): boolean => pathname === REMOTE_VIEW_PATH || pathname === REMOTE_VIEW_SOCKET_PATH || pathname === REMOTE_VIEW_DONE_PATH;

const html = (text: string, status = 200) => new Response(text, { status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });

const REFUSED: Record<string, string> = {
  used: "This link was used already: each link opens once.",
  expired: `This link has ended: each link lasts ${VIEW_LINK_SECONDS / 60} minutes.`,
  unknown: "This link is not one of this run's.",
  no_browser: "This run has no browser open now.",
  starting: VIEW_STARTING,
};

const newLinkForm = (runId: string, label = "Open a new link") =>
  `<form method="post" action="${REPLY_CONTROL_PATH}" class="inline"><input type="hidden" name="action" value="view-link"><input type="hidden" name="run" value="${esc(runId)}"><button type="submit" class="btn">${label}</button></form>`;

const backLink = (runId: string) => `<a href="${REPLY_CONTROL_PATH}?run=${encodeURIComponent(runId)}">Back to the run</a>`;

const page = (body: string, script = "") => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="referrer" content="same-origin">
<title>Remote view · Chief of staff</title>
<style>${PAGE_CSS}${CONTROLS_CSS}
.inline { display: inline; margin: 0; }
[hidden] { display: none !important; }
.rv { max-width: 1280px; margin: 0 auto; padding: 12px 12px calc(84px + env(safe-area-inset-bottom)); }
.rv-head { display: flex; justify-content: space-between; align-items: baseline; gap: 8px; margin: 0 0 10px; }
.rv-head h1 { font-size: 1.15rem; margin: 0; }
.rv-status { font-size: .85rem; color: var(--muted); white-space: nowrap; }
.rv-status.live { color: var(--ok); }
.rv-stage { position: relative; width: 100%; aspect-ratio: 1280 / 800; background: var(--card); border: 1px solid var(--line); border-radius: 10px; overflow: hidden; outline: none; }
.rv-stage:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.rv-stage img { display: block; width: 100%; height: 100%; object-fit: contain; touch-action: pinch-zoom; user-select: none; -webkit-user-select: none; -webkit-touch-callout: none; cursor: default; }
.rv-stage.zoomed { aspect-ratio: auto; overflow-x: auto; overflow-y: hidden; overscroll-behavior-x: contain; }
.rv-stage.zoomed img { width: 200%; height: auto; touch-action: pan-x pinch-zoom; }
.rv-stage.zoomed .rv-wait { position: static; min-height: 12em; }
.rv-wait { position: absolute; inset: 0; display: grid; place-items: center; margin: 0; padding: 16px; text-align: center; color: var(--muted); }
.rv-bar { position: fixed; left: 0; right: 0; bottom: 0; display: flex; gap: 10px; justify-content: center; padding: 10px 12px calc(10px + env(safe-area-inset-bottom)); background: var(--bg); border-top: 1px solid var(--line); }
.rv-bar .btn { min-height: 44px; padding: 8px 22px; font-size: 1rem; }
.rv-kbd { position: fixed; left: 0; bottom: 0; width: 1px; height: 1px; opacity: 0; border: 0; padding: 0; font-size: 16px; }
.rv-said { margin: 10px 0 0; }
.rv-actions { margin: 6px 0 10px; display: flex; flex-wrap: wrap; gap: 12px; align-items: center; }
</style>
</head>
<body>
${body}
${script}
</body>
</html>`;

// A link that did not open. One opened while the browser is starting is
// still unused, and opens once the browser is.
function refusedPage(runId: string, why: string): string {
  const starting = why === "starting";
  const action = why === "no_browser" || starting ? "" : newLinkForm(runId);
  const said = starting ? 'class="banner ok" role="status"' : 'class="banner warn" role="alert"';
  return page(`<main class="rv"><div class="rv-head"><h1>Remote view</h1></div><div ${said}>${esc(REFUSED[why] ?? why)}</div><div class="rv-actions">${action}<span class="small">${backLink(runId)}</span></div></main>`);
}

function viewPage(runId: string, key: string): string {
  const config = JSON.stringify({ run: runId, key, socket: REMOTE_VIEW_SOCKET_PATH, done: REMOTE_VIEW_DONE_PATH });
  const body = `<main class="rv">
<div class="rv-head"><h1>Remote view <span class="small muted">your own browser</span></h1><span id="status" class="rv-status" role="status">Connecting…</span></div>
<div id="ended" class="rv-ended" hidden><div class="banner warn" role="alert" id="ended-why">The view closed.</div><div class="rv-actions"><div id="again">${newLinkForm(runId)}</div><span class="small">${backLink(runId)}</span></div></div>
<div id="stage" class="rv-stage" tabindex="0" aria-label="The agent's browser: tap to click, drag to scroll, type to enter text">
<img id="screen" alt="" draggable="false" hidden>
<p id="waiting" class="rv-wait">Connecting to your browser…</p>
</div>
<div id="said" class="rv-said" hidden></div>
<details class="more"><summary>About this view</summary><p class="small muted">It shows only your own browser, the one the agent uses. Tap to click and drag up or down to scroll. Zoom shows the page larger: drag sideways to move along it, or pinch. This link worked once and ends within minutes. The first time you open the remote view, your browser's language and time zone are given to the agent's browser, and kept for every sitting.</p></details>
</main>
<div class="rv-bar"><button type="button" id="zoom" class="btn secondary" aria-pressed="false">Zoom</button><button type="button" id="keyboard" class="btn secondary">Keyboard</button><button type="button" id="done" class="btn">Done</button></div>
<textarea id="kbd" class="rv-kbd" autocapitalize="off" autocomplete="off" autocorrect="off" spellcheck="false" aria-label="Type into the agent's browser"></textarea>
<script type="application/json" id="cfg">${config.replace(/</g, "\\u003c")}</script>`;
  return page(body, `<script>${VIEW_SCRIPT}</script>`);
}

// The page's script: frames in, input out, over one WebSocket.
const VIEW_SCRIPT = `
(() => {
  const cfg = JSON.parse(document.getElementById('cfg').textContent);
  const $ = (id) => document.getElementById(id);
  const stage = $('stage'), screen = $('screen'), waiting = $('waiting'), status = $('status'), kbd = $('kbd');
  const KEYS = ['Enter', 'Backspace', 'Tab', 'Escape', 'Delete', 'ArrowLeft', 'ArrowUp', 'ArrowRight', 'ArrowDown'];
  let size = { w: 1280, h: 800 }, shown = null, pending = null, open = true, doneTaken = false;
  // Why a view closes that a new link can open again: another screen took
  // it, or the connection dropped. One whose browser closed cannot.
  const REOPENS = [undefined, 'the view was opened again on another screen'];
  const say = (text, live) => { status.textContent = text; status.classList.toggle('live', !!live); };
  const q = new URLSearchParams({ run: cfg.run, k: cfg.key, locale: navigator.language || '', tz: Intl.DateTimeFormat().resolvedOptions().timeZone || '' });
  const ws = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + cfg.socket + '?' + q);
  ws.binaryType = 'blob';
  const send = (m) => { if (ws.readyState === 1) ws.send(JSON.stringify(m)); };
  const ended = (why) => {
    if (!open) return;
    open = false;
    say('Closed');
    waiting.textContent = 'Closed.';
    $('done').disabled = true; $('keyboard').disabled = true;
    if (doneTaken) {
      // Done ended the step, and its browser with it: nothing went wrong.
      $('ended-why').className = 'banner ok';
      $('ended-why').setAttribute('role', 'status');
      $('ended-why').textContent = 'Done. The run went on, and its browser has closed.';
      $('again').hidden = true;
      $('said').hidden = true;
    } else {
      if (why) $('ended-why').textContent = 'The view closed: ' + why + '.';
      $('again').hidden = !REOPENS.includes(why);
    }
    $('ended').hidden = false;
  };
  ws.onmessage = (e) => {
    if (typeof e.data === 'string') {
      let m; try { m = JSON.parse(e.data); } catch { return; }
      if (m.view === 'starting') { waiting.textContent = 'Opening your browser…'; say('Opening…'); }
      else if (m.view === 'live') { size = { w: m.width, h: m.height }; say('Live', true); }
      else if (m.view === 'ended') ended(m.why);
      return;
    }
    const next = URL.createObjectURL(e.data);
    const first = !shown;
    if (pending) URL.revokeObjectURL(pending);
    pending = next;
    screen.onload = () => {
      if (pending !== next) return;
      pending = null;
      if (shown) URL.revokeObjectURL(shown);
      shown = next;
      if (first) centre();
    };
    screen.onerror = () => { if (pending === next) { URL.revokeObjectURL(next); pending = null; } };
    screen.src = next;
    screen.hidden = false; waiting.hidden = true;
  };

  // Zoom: the page at twice the screen's width, a sideways drag moving
  // along it. On by default on a narrow screen, where the whole page at
  // once is too small to read.
  const zoom = $('zoom');
  const centre = () => { stage.scrollLeft = (stage.scrollWidth - stage.clientWidth) / 2; };
  const setZoom = (on) => {
    stage.classList.toggle('zoomed', on);
    zoom.textContent = on ? 'Fit' : 'Zoom';
    zoom.setAttribute('aria-pressed', String(on));
    zoom.setAttribute('aria-label', on ? 'Show the whole page' : 'Show the page larger');
    if (on && shown) centre();
  };
  zoom.addEventListener('click', () => setZoom(!stage.classList.contains('zoomed')));
  setZoom(window.matchMedia('(max-width: 700px)').matches);
  ws.onclose = () => ended();
  ws.onerror = () => ended();

  const clamp = (v, hi) => Math.max(0, Math.min(hi, v));
  const point = (e) => {
    const r = screen.getBoundingClientRect();
    return { x: clamp((e.clientX - r.left) * size.w / r.width, size.w), y: clamp((e.clientY - r.top) * size.h / r.height, size.h) };
  };
  let drag = null;
  screen.addEventListener('pointerdown', (e) => {
    if (!open) return;
    e.preventDefault();
    // Keeps a drag's moves coming when it leaves the frame; input works without it.
    try { screen.setPointerCapture(e.pointerId); } catch {}
    const p = point(e);
    drag = { id: e.pointerId, mouse: e.pointerType === 'mouse', x: e.clientX, y: e.clientY, lastX: e.clientX, lastY: e.clientY, scrolling: false, p };
    if (drag.mouse) { stage.focus({ preventScroll: true }); send({ t: 'down', ...p }); }
  });
  screen.addEventListener('pointermove', (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    if (drag.mouse) { send({ t: 'move', ...point(e) }); return; }
    if (!drag.scrolling && Math.hypot(e.clientX - drag.x, e.clientY - drag.y) > 8) drag.scrolling = true;
    if (drag.scrolling) {
      const scale = size.w / screen.getBoundingClientRect().width;
      // Zoomed, a sideways move pans the frame here (the browser's own pan), so only up and down go on.
      const dx = stage.classList.contains('zoomed') ? 0 : Math.round((drag.lastX - e.clientX) * scale);
      send({ t: 'wheel', ...drag.p, dx, dy: Math.round((drag.lastY - e.clientY) * scale) });
      drag.lastX = e.clientX; drag.lastY = e.clientY;
    }
  });
  const lift = (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    if (drag.mouse) send({ t: 'up', ...point(e) });
    else if (!drag.scrolling) { send({ t: 'down', ...drag.p }); send({ t: 'up', ...drag.p }); }
    drag = null;
  };
  screen.addEventListener('pointerup', lift);
  screen.addEventListener('pointercancel', (e) => { if (drag && e.pointerId === drag.id) drag = null; });
  screen.addEventListener('wheel', (e) => {
    e.preventDefault();
    const step = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? size.h : 1;
    send({ t: 'wheel', ...point(e), dx: Math.round(e.deltaX * step), dy: Math.round(e.deltaY * step) });
  }, { passive: false });

  // A computer's keyboard, while the view has focus.
  stage.addEventListener('keydown', (e) => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (KEYS.includes(e.key)) { e.preventDefault(); send({ t: 'key', key: e.key }); }
    else if (e.key.length === 1) { e.preventDefault(); send({ t: 'text', text: e.key }); }
  });

  // A phone's keyboard: a hidden box takes the typing, and each piece goes
  // to the browser. It keeps one space, so a backspace on it is seen.
  const SENTINEL = ' ';
  let composing = false;
  const flush = () => {
    const text = kbd.value.startsWith(SENTINEL) ? kbd.value.slice(1) : kbd.value;
    if (text) send({ t: 'text', text });
    kbd.value = SENTINEL;
  };
  $('keyboard').addEventListener('click', () => { kbd.value = SENTINEL; kbd.focus(); });
  kbd.addEventListener('compositionstart', () => { composing = true; });
  kbd.addEventListener('compositionend', () => { composing = false; flush(); });
  kbd.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); flush(); send({ t: 'key', key: 'Enter' }); }
    else if (e.key === 'Tab') { e.preventDefault(); send({ t: 'key', key: 'Tab' }); }
  });
  kbd.addEventListener('input', (e) => {
    if (e.inputType === 'deleteContentBackward') { send({ t: 'key', key: 'Backspace' }); kbd.value = SENTINEL; return; }
    if (!composing) flush();
  });

  $('done').addEventListener('click', async () => {
    const done = $('done');
    done.disabled = true;
    // Taken as sent at once: the step can end, and close this view, before
    // the answer to it arrives.
    doneTaken = true;
    const said = $('said');
    try {
      const r = await fetch(cfg.done, { method: 'POST', body: new URLSearchParams({ run: cfg.run }) });
      const body = await r.json().catch(() => ({}));
      // The view closed already, saying Done went through.
      if (r.ok && !open) return;
      said.innerHTML = '';
      const box = document.createElement('div');
      box.className = r.ok ? 'banner ok' : 'banner warn';
      box.setAttribute('role', r.ok ? 'status' : 'alert');
      box.textContent = r.ok ? 'Done. The run goes on from here.' : (body.error || 'Done did not go through.');
      said.appendChild(box);
      said.hidden = false;
      if (!r.ok) { doneTaken = false; if (open) done.disabled = false; }
    } catch {
      doneTaken = false;
      if (open) done.disabled = false;
    }
  });
})();
`;

const json = (body: unknown, status = 200) => Response.json(body, { status });

export interface RemoteViewDeps {
  userId: string;
}

export async function handleRemoteView(request: Request, env: ReplyControlEnv, deps: RemoteViewDeps): Promise<Response> {
  const url = new URL(request.url);
  const { userId } = deps;
  if (url.pathname === REMOTE_VIEW_SOCKET_PATH) {
    const runId = url.searchParams.get("run") ?? "";
    try {
      await ownRun(env, userId, runId);
    } catch (error) {
      if (error instanceof Refused) return new Response(error.message, { status: 404 });
      throw error;
    }
    const forwarded = new Request(`http://run${VIEW_SOCKET_PATH}${url.search}`, request);
    return runStubFor(env, userId, runId).fetch(forwarded);
  }
  if (url.pathname === REMOTE_VIEW_DONE_PATH) {
    if (request.method !== "POST") return new Response(null, { status: 405 });
    const origin = request.headers.get("origin");
    if (origin !== null && origin !== url.origin) return new Response(null, { status: 403 });
    const runId = String((await request.formData()).get("run") ?? "");
    try {
      await ownRun(env, userId, runId);
      await runStubFor(env, userId, runId).viewDone(userId);
      return json({ done: true });
    } catch (error) {
      if (error instanceof Refused) return json({ error: error.message }, 404);
      const words = error instanceof Error ? error.message : String(error);
      if (words.includes("waiting for Done")) return json({ error: "Nothing in this run is waiting for Done now." }, 409);
      throw error;
    }
  }
  if (request.method !== "GET") return new Response(null, { status: 405 });
  const runId = url.searchParams.get("run") ?? "";
  try {
    await ownRun(env, userId, runId);
  } catch (error) {
    if (!(error instanceof Refused)) throw error;
    return html(page(`<main class="rv"><div class="banner warn" role="alert">${esc(error.message)}</div><p><a href="${REPLY_CONTROL_PATH}">All runs</a></p></main>`), 404);
  }
  const opened = await runStubFor(env, userId, runId).openViewLink(userId, url.searchParams.get("t") ?? "");
  if ("refused" in opened) return html(refusedPage(runId, opened.refused), opened.refused === "starting" ? 409 : 410);
  return html(viewPage(runId, opened.key));
}
