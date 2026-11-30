"""The smoke test's driver: plays the shell's `Run` object against the image.

Runs in a plain Python container on the same internal network as the image
(`agent`) and the stand-in for the five names (`fake_cos.py`), with no
internet. Checks, against the real image:

- /v1/info answers with the seam version, the tag it was built with, its
  prompt label, and its Chrome version;
- /v1/check reaches all five names and nothing outside them;
- every step is accepted at once, held open while it runs, and its reply
  reaches sessions.cos (seam 2);
- a proof run makes its one model call through models.cos, by task, with no
  key, streamed, keeps its record in sessions.cos, and finishes with the reply;
- a call models.cos refuses ends the step failed, and is never retried;
- a proof run whose question no fact answers opens an ask_owner wait with
  sessions.cos and parks after one model call; resumed with the answer, it
  finishes with it, the earlier call not made again;
- held for an answer (proof_hot), it takes an answer given during the hold
  and finishes in the same step;
- an email proof run opens an await_email wait and finishes with the code
  its resume delivers;
- a usage check run makes its eight calls through models.cos and reports
  each reply's usage, none for the call it cuts;
- the browser check (T27), in the image's real Chrome: on a first sitting it
  waits for the user's locale and time zone, then opens its page with them;
  the remote view streams the page as JPEG frames and takes keys and typing;
  Done ends the step with what the page saw. The last frame read, after the
  typing and the tap, is written to /out/browser-check.jpg when /out is
  mounted.

Exits non-zero on the first thing that is not so. Usage:
  python drive.py <expected image tag>
"""

import base64
import json
import os
import socket
import struct
import sys
import time
import urllib.error
import urllib.request

AGENT = "http://agent:8080"
NAMES = ("sessions.cos", "hub.cos", "vault.cos", "models.cos", "files.cos")
STEPS = iter(range(1, 1000))


def call(method: str, url: str, body=None):
    data = json.dumps(body).encode() if body is not None else None
    request = urllib.request.Request(url, data=data, method=method, headers={"content-type": "application/json"})
    with urllib.request.urlopen(request, timeout=150) as response:
        return json.loads(response.read())


def expect(condition: bool, what: str, seen) -> None:
    if not condition:
        sys.exit(f"FAIL: {what}\n  saw: {json.dumps(seen)[:2000]}")
    print(f"ok: {what}")


def send_step(run: dict, body: dict) -> int:
    """Sends a step; the image must accept it at once. Returns its number."""
    step = next(STEPS)
    accepted = call("POST", f"{AGENT}/v1/run", {"seam": 2, "run": run, "step": step, **body})
    expect(accepted["outcome"] == "accepted" and accepted["step"] == step, f"step {step} is accepted at once", accepted)
    return step


def reply_of(step: int) -> dict:
    """The step's reply, as it reaches sessions.cos."""
    return call("GET", f"http://sessions.cos/reply?step={step}")


def run_step(run: dict, body: dict) -> dict:
    return reply_of(send_step(run, body))


def main(tag: str) -> None:
    deadline = time.monotonic() + 90
    while True:
        try:
            info = call("GET", f"{AGENT}/v1/info")
            break
        except (urllib.error.URLError, ConnectionError):
            if time.monotonic() > deadline:
                sys.exit("FAIL: the image never answered /v1/info")
            time.sleep(1)
    print(f"ready after {90 - (deadline - time.monotonic()):.1f}s")
    expect(info["seam"] == 2 and info["image"] == tag and info["prompts"].startswith("prompts-v"), "info names seam 2, the built tag and the prompt label", info)
    expect(info["chrome"].count(".") == 3, "info names the image's Chrome version", info)

    check = call("POST", f"{AGENT}/v1/check", {"seam": 2})
    expect(all(check["names"][n]["status"] == 200 for n in NAMES), "all five names answer", check)
    expect(all(r["status"] is None for r in check["internet"].values()), "nothing outside the five names answers", check)

    run = {"id": "run-smoke-1", "user": "user-smoke", "type": "proof"}
    step = send_step(run, {"start": {"text": 'A form asks: "Years of experience with SQL?" Facts: "Used SQL daily for 4 years"; "Speaks French".'}})
    reply = reply_of(step)
    expect(reply["outcome"] == "finished" and reply["text"] == "Used SQL daily for 4 years", "the proof run finishes with the model's reply", reply)
    expect(reply["image"] == tag, "the reply names the image's tag", reply)

    recorded = call("GET", "http://models.cos/recorded")
    holds = [r for r in recorded if r["host"] == "sessions.cos" and r["path"] == f"/v1/steps/{step}/hold"]
    expect(len(holds) >= 1, "the step was held open on sessions.cos while it ran", len(holds))
    model_calls = [r for r in recorded if r["host"] == "models.cos" and r["path"] == "/v1/chat/completions"]
    expect(len(model_calls) == 1, "exactly one model call, to models.cos", recorded)
    expect(model_calls[0]["body"]["model"] == "match", "the call names its task, not a model", model_calls[0]["body"])
    expect(model_calls[0]["body"].get("stream") is True, "the run's model call streams", model_calls[0]["body"])
    expect(model_calls[0]["authorization"] == "Bearer none", "the container sends no key", model_calls[0]["authorization"])
    stored = [r for r in recorded if r["host"] == "sessions.cos" and r["path"] == "/apps/chief_of_staff/users/user-smoke/sessions/run-smoke-1/events"]
    expect(len(stored) >= 2, "the run's events are stored in sessions.cos", recorded)
    outside = [r for r in recorded if r["host"] not in NAMES]
    expect(not outside, "the image asked for nothing outside the five names", outside)

    # The statuses the shell answers a refused or failed call with
    # (fake_cos.py REFUSALS): each ends the step, and none is asked again.
    for n, (words, kind) in enumerate((("budget is spent", "budget_spent"), ("no model for this task", "no_model"), ("provider failed", "provider_error"))):
        reply = run_step({"id": f"run-smoke-refused-{n}", "user": "user-smoke", "type": "proof"}, {"start": {"text": f"This call: {words}."}})
        expect(reply["outcome"] == "failed" and reply["error"]["kind"] == "model_refused" and kind in reply["error"]["message"], f"{kind}: the step ends failed, in the shell's words", reply)
        recorded = call("GET", "http://models.cos/recorded")
        asked = [r for r in recorded if r["path"] == "/v1/chat/completions" and words in json.dumps(r["body"])]
        expect(len(asked) == 1, f"{kind}: the call is never asked again", len(asked))

    # The usage check (M3 step 12): one call of each kind, all through
    # models.cos on the task it was given, each reply's usage in its report.
    before = len([r for r in call("GET", "http://models.cos/recorded") if r["path"] == "/v1/chat/completions"])
    reply = run_step({"id": "run-smoke-usage", "user": "user-smoke", "type": "usage_check"}, {"start": {"text": "extract"}})
    expect(reply["outcome"] == "finished", "the usage check run finishes", reply)
    report = json.loads(reply["text"])
    kinds = [c["kind"] for c in report["calls"]]
    expect(kinds == ["connector_stream", "plain", "streamed", "cache_5m_write", "cache_5m_read", "cache_1h_write", "cache_1h_read", "cut"], "the usage check makes each kind of call in order", kinds)
    sent = [r for r in call("GET", "http://models.cos/recorded") if r["path"] == "/v1/chat/completions"][before:]
    expect(len(sent) == 8 and all(r["body"]["model"] == "extract" for r in sent), "all eight go to models.cos, naming the task", [r["body"].get("model") for r in sent])
    expect(all(c.get("usage") for c in report["calls"][:-1]), "each reply's usage is read, but the cut call's", report["calls"])
    expect(report["calls"][-1].get("usage") is None, "the cut call's reply carries no usage", report["calls"][-1])

    waits(tag)
    browser_check(info["chrome"])


def model_calls_since(before: int) -> list[dict]:
    recorded = call("GET", "http://models.cos/recorded")
    return [r for r in recorded[before:] if r["host"] == "models.cos" and r["path"] == "/v1/chat/completions"]


def recorded_count() -> int:
    return len(call("GET", "http://models.cos/recorded"))


def resume_of(waiting: dict, response: dict) -> dict:
    return {"resume": {"invocation_id": waiting["invocation_id"], "call_id": waiting["call_id"], "name": waiting["name"], "response": response}}


def held_wait(seconds: float = 120) -> dict | None:
    """The open wait held for an answer, once a step has opened one."""
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        held = next((w for w in call("GET", "http://sessions.cos/waits").values() if w.get("hold") and w["result"] is None), None)
        if held:
            return held
        time.sleep(0.2)
    return None


def waits(tag: str) -> None:
    question = 'A form asks: "Notice period?" Facts: "Used SQL daily for 4 years"; "Speaks French".'

    # Cold: one model call, the wait opened, the run parked.
    run = {"id": "run-smoke-ask", "user": "user-smoke", "type": "proof"}
    before = recorded_count()
    parked = run_step(run, {"start": {"text": question}})
    expect(parked["outcome"] == "waiting" and parked["waiting"]["name"] == "ask_owner", "a question no fact answers parks on ask_owner", parked)
    expect(parked["waiting"]["args"] == {"question": "Notice period?"}, "ask_owner names the form's question", parked["waiting"])
    expect(len(model_calls_since(before)) == 1, "the run parks after one model call", model_calls_since(before))
    opened = call("GET", "http://sessions.cos/waits").get(parked["waiting"]["call_id"])
    expect(opened is not None and opened["name"] == "ask_owner" and opened["invocationId"] == parked["waiting"]["invocation_id"], "the tool opened the call's waiting record", opened)

    before = recorded_count()
    finished = run_step(run, resume_of(parked["waiting"], {"status": "answered", "answer": "one month"}))
    expect(finished["outcome"] == "finished" and finished["text"] == "one month", "resumed with the answer, it finishes with it", finished)
    expect(len(model_calls_since(before)) == 1, "the resume makes one new call, not the earlier one again", model_calls_since(before))

    # Hot: the answer comes during the hold, in the same step.
    step = send_step({"id": "run-smoke-hot", "user": "user-smoke", "type": "proof_hot"}, {"start": {"text": question}})
    held = held_wait(60)
    expect(held is not None, "the held run opened its wait with hold", held)
    call("POST", "http://sessions.cos/answer", {"callId": held["callId"], "result": {"status": "answered", "answer": "two weeks"}})
    reply = reply_of(step)
    expect(reply["outcome"] == "finished" and reply["text"] == "two weeks", "an answer during the hold reaches the live container, and the run finishes in the same step", reply)

    # Email: the wait opened with its kind, the code delivered on resume.
    mail_run = {"id": "run-smoke-mail", "user": "user-smoke", "type": "proof_email"}
    waiting = run_step(mail_run, {"start": {"text": "Wait for the email with your verification code, then reply with the code."}})
    expect(waiting["outcome"] == "waiting" and waiting["waiting"]["name"] == "await_email" and waiting["waiting"]["args"] == {"kind": "code"}, "an email proof run waits on await_email for a code", waiting)
    mail = {"status": "received", "code": "4821", "from": "owner@example.com", "received_at": "2026-11-29T10:05:00.000Z"}
    done = run_step(mail_run, resume_of(waiting["waiting"], mail))
    expect(done["outcome"] == "finished" and done["text"] == "4821", "the email proof run finishes with the code", done)
    expect(done["image"] == tag, "every reply names the image's tag", done)


class ViewSocket:
    """Just enough of a WebSocket client (RFC 6455) for the remote view:
    the handshake, masked text frames out, text and binary frames in."""

    def __init__(self, host: str, port: int, path: str):
        self.sock = socket.create_connection((host, port), timeout=120)
        key = base64.b64encode(os.urandom(16)).decode()
        self.sock.sendall(f"GET {path} HTTP/1.1\r\nHost: {host}:{port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n\r\n".encode())
        head = b""
        while b"\r\n\r\n" not in head:
            head += self.sock.recv(1)
        if b" 101 " not in head.split(b"\r\n")[0]:
            sys.exit(f"FAIL: the view refused the WebSocket: {head!r}")

    def _read(self, n: int) -> bytes:
        data = b""
        while len(data) < n:
            chunk = self.sock.recv(n - len(data))
            if not chunk:
                raise ConnectionError("the view closed")
            data += chunk
        return data

    def receive(self) -> tuple[int, bytes]:
        first, second = self._read(2)
        length = second & 0x7F
        if length == 126:
            length = struct.unpack(">H", self._read(2))[0]
        elif length == 127:
            length = struct.unpack(">Q", self._read(8))[0]
        return first & 0x0F, self._read(length)

    def send(self, message: dict) -> None:
        data = json.dumps(message).encode()
        mask = os.urandom(4)
        header = bytes([0x81])
        header += bytes([0x80 | len(data)]) if len(data) < 126 else bytes([0x80 | 126]) + struct.pack(">H", len(data))
        self.sock.sendall(header + mask + bytes(b ^ mask[i % 4] for i, b in enumerate(data)))

    def close(self) -> None:
        self.sock.close()


def browser_check(chrome: str) -> None:
    # A first sitting: no settings yet, so the step holds for them, and the
    # image starts no Chrome until they come.
    step = send_step({"id": "run-smoke-browser", "user": "user-smoke", "type": "browser_check"}, {"start": {"text": "Check the browser."}})
    time.sleep(3)
    asked = [r for r in call("GET", "http://models.cos/recorded") if r["path"] == "/v1/browser/settings"]
    expect(len(asked) >= 1, "a first sitting holds for the user's locale and time zone", len(asked))
    # What the shell does when the user first opens the remote view.
    call("POST", "http://sessions.cos/settings", {"locale": "en-IN", "timeZone": "Asia/Kolkata"})

    view = ViewSocket("agent", 8080, "/v1/view")
    frame = None
    said: list[dict] = []
    deadline = time.monotonic() + 120
    while frame is None and time.monotonic() < deadline:
        try:
            kind, data = view.receive()
        except ConnectionError:
            break
        if kind == 0x1:
            said.append(json.loads(data))
        elif kind == 0x2:
            frame = data
    if frame is None:
        # The view ended before any frame: say why, in its own words and in
        # the step's reply.
        view.close()
        sys.exit(f"FAIL: the remote view ended without a frame\n  the view said: {json.dumps(said)}\n  the step's reply: {json.dumps(reply_of(step))[:2000]}")
    expect(frame[:3] == b"\xff\xd8\xff", "the remote view streams the page as JPEG frames", said)
    expect({"view": "live", "width": 1280, "height": 800} in said, "the view says the page is 1280 by 800", said)

    held = held_wait(120)
    expect(held is not None and held["name"] == "ask_owner", "the check holds its container with an ask_owner record", held)
    # Keys and typing through the view: Tab to the box, type, Tab to the
    # button, Enter presses it.
    for message in ({"t": "key", "key": "Tab"}, {"t": "text", "text": "hello from the view"}, {"t": "key", "key": "Tab"}, {"t": "key", "key": "Enter"}, {"t": "wheel", "x": 640, "y": 400, "dx": 0, "dy": 600}):
        view.send(message)
        time.sleep(0.3)
    # Frames keep coming while the page changes; the last one shows the
    # typing and the tap.
    later = [data for kind, data in (view.receive() for _ in range(4)) if kind == 0x2]
    expect(len(later) >= 1, "the view keeps streaming as the page changes", len(later))
    if os.path.isdir("/out"):
        with open("/out/browser-check.jpg", "wb") as out:
            out.write(later[-1])
    call("POST", "http://sessions.cos/answer", {"callId": held["callId"], "result": {"status": "answered", "answer": "done"}})
    reply = reply_of(step)
    view.close()
    expect(reply["outcome"] == "finished", "Done ends the browser check's step", reply)
    text = reply.get("text") or ""
    expect("typed “hello from the view”, 1 taps" in text, "the page took the view's typing and its Enter", text)
    # Chrome's ICU names Asia/Kolkata by its older name, Asia/Calcutta: the
    # same zone.
    expect("locale en-IN, time zone Asia/Kolkata" in text or "locale en-IN, time zone Asia/Calcutta" in text, "Chrome reported the user's own locale and time zone", text)
    expect("window 1280x800" in text and f"Chrome {chrome}" in text, "the same window every time, on the image's own Chrome", text)


if __name__ == "__main__":
    main(sys.argv[1])
