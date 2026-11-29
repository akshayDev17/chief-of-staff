"""The smoke test's driver: plays the shell's `Run` object against the image.

Runs in a plain Python container on the same internal network as the image
(`agent`) and the stand-in for the five names (`fake_cos.py`), with no
internet. Checks, against the real image:

- /v1/info answers with the seam version, the tag it was built with and its
  prompt label;
- /v1/check reaches all five names and nothing outside them;
- a proof run makes its one model call through models.cos, by task, with no
  key, streamed, keeps its record in sessions.cos, and finishes with the reply;
- a call models.cos refuses ends the step failed, and is never retried;
- a proof run whose question no fact answers opens an ask_owner wait with
  sessions.cos and parks after one model call; resumed with the answer, it
  finishes with it, the earlier call not made again;
- held for an answer (proof_hot), it takes an answer given during the hold
  and finishes in the same step;
- an email proof run opens an await_email wait and finishes with the code
  its resume delivers.
- a usage check run makes its eight calls through models.cos and reports
  each reply's usage, none for the call it cuts.

Exits non-zero on the first thing that is not so. Usage:
  python drive.py <expected image tag>
"""

import json
import sys
import threading
import time
import urllib.error
import urllib.request

AGENT = "http://agent:8080"
NAMES = ("sessions.cos", "hub.cos", "vault.cos", "models.cos", "files.cos")


def call(method: str, url: str, body=None):
    data = json.dumps(body).encode() if body is not None else None
    request = urllib.request.Request(url, data=data, method=method, headers={"content-type": "application/json"})
    with urllib.request.urlopen(request, timeout=120) as response:
        return json.loads(response.read())


def expect(condition: bool, what: str, seen) -> None:
    if not condition:
        sys.exit(f"FAIL: {what}\n  saw: {json.dumps(seen)[:2000]}")
    print(f"ok: {what}")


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
    expect(info["seam"] == 1 and info["image"] == tag and info["prompts"].startswith("prompts-v"), "info names seam 1, the built tag and the prompt label", info)

    check = call("POST", f"{AGENT}/v1/check", {"seam": 1})
    expect(all(check["names"][n]["status"] == 200 for n in NAMES), "all five names answer", check)
    expect(all(r["status"] is None for r in check["internet"].values()), "nothing outside the five names answers", check)

    start = {"seam": 1, "run": {"id": "run-smoke-1", "user": "user-smoke", "type": "proof"}, "start": {"text": 'A form asks: "Years of experience with SQL?" Facts: "Used SQL daily for 4 years"; "Speaks French".'}}
    reply = call("POST", f"{AGENT}/v1/run", start)
    expect(reply["outcome"] == "finished" and reply["text"] == "Used SQL daily for 4 years", "the proof run finishes with the model's reply", reply)
    expect(reply["image"] == tag, "the reply names the image's tag", reply)

    recorded = call("GET", "http://models.cos/recorded")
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
        run = {"seam": 1, "run": {"id": f"run-smoke-refused-{n}", "user": "user-smoke", "type": "proof"}, "start": {"text": f"This call: {words}."}}
        reply = call("POST", f"{AGENT}/v1/run", run)
        expect(reply["outcome"] == "failed" and reply["error"]["kind"] == "model_refused" and kind in reply["error"]["message"], f"{kind}: the step ends failed, in the shell's words", reply)
        recorded = call("GET", "http://models.cos/recorded")
        asked = [r for r in recorded if r["path"] == "/v1/chat/completions" and words in json.dumps(r["body"])]
        expect(len(asked) == 1, f"{kind}: the call is never asked again", len(asked))

    # The usage check (M3 step 12): one call of each kind, all through
    # models.cos on the task it was given, each reply's usage in its report.
    before = len([r for r in call("GET", "http://models.cos/recorded") if r["path"] == "/v1/chat/completions"])
    run = {"seam": 1, "run": {"id": "run-smoke-usage", "user": "user-smoke", "type": "usage_check"}, "start": {"text": "extract"}}
    reply = call("POST", f"{AGENT}/v1/run", run)
    expect(reply["outcome"] == "finished", "the usage check run finishes", reply)
    report = json.loads(reply["text"])
    kinds = [c["kind"] for c in report["calls"]]
    expect(kinds == ["connector_stream", "plain", "streamed", "cache_5m_write", "cache_5m_read", "cache_1h_write", "cache_1h_read", "cut"], "the usage check makes each kind of call in order", kinds)
    sent = [r for r in call("GET", "http://models.cos/recorded") if r["path"] == "/v1/chat/completions"][before:]
    expect(len(sent) == 8 and all(r["body"]["model"] == "extract" for r in sent), "all eight go to models.cos, naming the task", [r["body"].get("model") for r in sent])
    expect(all(c.get("usage") for c in report["calls"][:-1]), "each reply's usage is read, but the cut call's", report["calls"])
    expect(report["calls"][-1].get("usage") is None, "the cut call's reply carries no usage", report["calls"][-1])

    waits(tag)


def model_calls_since(before: int) -> list[dict]:
    recorded = call("GET", "http://models.cos/recorded")
    return [r for r in recorded[before:] if r["host"] == "models.cos" and r["path"] == "/v1/chat/completions"]


def recorded_count() -> int:
    return len(call("GET", "http://models.cos/recorded"))


def resume_of(run: dict, waiting: dict, response: dict) -> dict:
    return {"seam": 1, "run": run, "resume": {"invocation_id": waiting["invocation_id"], "call_id": waiting["call_id"], "name": waiting["name"], "response": response}}


def waits(tag: str) -> None:
    question = 'A form asks: "Notice period?" Facts: "Used SQL daily for 4 years"; "Speaks French".'

    # Cold: one model call, the wait opened, the run parked.
    run = {"id": "run-smoke-ask", "user": "user-smoke", "type": "proof"}
    before = recorded_count()
    parked = call("POST", f"{AGENT}/v1/run", {"seam": 1, "run": run, "start": {"text": question}})
    expect(parked["outcome"] == "waiting" and parked["waiting"]["name"] == "ask_owner", "a question no fact answers parks on ask_owner", parked)
    expect(parked["waiting"]["args"] == {"question": "Notice period?"}, "ask_owner names the form's question", parked["waiting"])
    expect(len(model_calls_since(before)) == 1, "the run parks after one model call", model_calls_since(before))
    opened = call("GET", "http://sessions.cos/waits").get(parked["waiting"]["call_id"])
    expect(opened is not None and opened["name"] == "ask_owner" and opened["invocationId"] == parked["waiting"]["invocation_id"], "the tool opened the call's waiting record", opened)

    before = recorded_count()
    finished = call("POST", f"{AGENT}/v1/run", resume_of(run, parked["waiting"], {"status": "answered", "answer": "one month"}))
    expect(finished["outcome"] == "finished" and finished["text"] == "one month", "resumed with the answer, it finishes with it", finished)
    expect(len(model_calls_since(before)) == 1, "the resume makes one new call, not the earlier one again", model_calls_since(before))

    # Hot: the answer comes during the hold, in the same step.
    hot_run = {"id": "run-smoke-hot", "user": "user-smoke", "type": "proof_hot"}
    replies: list[dict] = []
    step = threading.Thread(target=lambda: replies.append(call("POST", f"{AGENT}/v1/run", {"seam": 1, "run": hot_run, "start": {"text": question}})))
    step.start()
    deadline = time.monotonic() + 60
    held = None
    while held is None and time.monotonic() < deadline:
        held = next((w for w in call("GET", "http://sessions.cos/waits").values() if w.get("hold") and w["result"] is None), None)
        time.sleep(0.2)
    expect(held is not None, "the held run opened its wait with hold", held)
    call("POST", "http://sessions.cos/answer", {"callId": held["callId"], "result": {"status": "answered", "answer": "two weeks"}})
    step.join(timeout=60)
    expect(replies and replies[0]["outcome"] == "finished" and replies[0]["text"] == "two weeks", "an answer during the hold reaches the live container, and the run finishes in the same step", replies)

    # Email: the wait opened with its kind, the code delivered on resume.
    mail_run = {"id": "run-smoke-mail", "user": "user-smoke", "type": "proof_email"}
    waiting = call("POST", f"{AGENT}/v1/run", {"seam": 1, "run": mail_run, "start": {"text": "Wait for the email with your verification code, then reply with the code."}})
    expect(waiting["outcome"] == "waiting" and waiting["waiting"]["name"] == "await_email" and waiting["waiting"]["args"] == {"kind": "code"}, "an email proof run waits on await_email for a code", waiting)
    mail = {"status": "received", "code": "4821", "from": "owner@example.com", "received_at": "2026-11-29T10:05:00.000Z"}
    done = call("POST", f"{AGENT}/v1/run", resume_of(mail_run, waiting["waiting"], mail))
    expect(done["outcome"] == "finished" and done["text"] == "4821", "the email proof run finishes with the code", done)
    expect(done["image"] == tag, "every reply names the image's tag", done)


if __name__ == "__main__":
    main(sys.argv[1])
