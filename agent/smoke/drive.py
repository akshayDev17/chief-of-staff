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
- a usage check run makes its eight calls through models.cos and reports
  each reply's usage, none for the call it cuts.

Exits non-zero on the first thing that is not so. Usage:
  python drive.py <expected image tag>
"""

import json
import sys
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


if __name__ == "__main__":
    main(sys.argv[1])
