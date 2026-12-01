# The agent image (design-v3 2.4, 2.5, 2.6)

One container image: Python 3.13, Google ADK and ADK's LiteLLM connector,
Playwright and Chrome (T27), serving the seam with the shell on port 8080
(`cos_agent/server.py`). The shell's `Run` object starts one container per
run step on the image tag the run's record holds, and stops it when the step
ends. The container holds no key and keeps nothing on disk.

Chrome is the one Chromium build ("Chrome for Testing") the locked Playwright
release pins, installed by `playwright install` in the Dockerfile, so its
version moves only with the Playwright pin (`cos_agent/browser.py`
`chrome_version`). A step's Chrome starts the first time its agent asks for a
page, in Playwright's new headless mode, with the same window every time and
the user's own locale and time zone, which it asks the shell for
(`GET sessions.cos /v1/browser/settings`). On a user's first sitting that
waits while the user opens the remote view, for at most the hold time. It
closes when the step ends. The container starts with the internet off, so
Chrome reaches only pages the container serves itself until T28 gives it the
user's NodeMaven session (`launch`'s `proxy`).

## The seam

`cos_agent/seam.py`, version 2; the Worker's side is
`shell/src/agent/seam.ts`, which also still speaks version 1, and both read
the examples in `../testdata/seam/v<N>/`.

| Route | What it does |
| --- | --- |
| `GET /v1/info` | The seam version, the image's own tag (baked in at build as `COS_IMAGE_TAG`), its prompt label, its ADK version and its Chrome version. Also the readiness probe |
| `POST /v1/run` | One step of a run, numbered by the shell (`step`): `start` (its first message) or `resume` (the result of the call it waits on). Answers `accepted` at once, and the step runs on (`cos_agent/steps.py`) |
| `POST /v1/check` | Which of the five names answer, and that a host outside them does not |
| `GET /v1/view` | The remote view, a WebSocket: the step's Chrome as JPEG frames, and the viewer's taps, scrolls and typing back (`cos_agent/view.py`). A view opened again replaces the one before it |
| `GET /proof/page` | The browser check's page, which the container's own Chrome opens |

A step's length is not bound to the shell's alarm call (15 minutes of wall
time) that sends it. While it runs, the image holds it open on sessions.cos
(`GET /v1/steps/<step>/hold`, sent again every 20 seconds or so); a hold
that answers `{"open": false}`, or a 404 or 409, stops it; a 5xx is held
again after a pause. When it ends, the image sends its
reply there (`POST /v1/steps/<step>/reply`): `finished` with the agent's last
words, `waiting` with the pending long-running call, or `failed` with why.

A container runs one step at a time; a second is refused as `busy`.

## The five names

The container reaches only `sessions.cos`, `hub.cos`, `vault.cos`,
`models.cos` and `files.cos` (`cos_agent/names.py`), over plain HTTP, each
answered by the shell for the run's own user; it starts with the internet
switched off.

- **sessions.cos**: the run's ADK session, kept in its `Run` object
  (`cos_agent/sessions.py`, ADK's `BaseSessionService` over HTTP). Nothing
  is kept in the container, so a resume in a new container continues from
  the record. It also keeps the run's waiting records and effect keys
  (below).
- **models.cos**: every model call (`cos_agent/models.py`). The request
  names the app's task (such as `match`), never a model; the shell routes it
  to the model the user chose for that task through its model proxy (the
  user's own OpenRouter key, the budget stop, the fallback, the ledger).
  Calls are never retried here: the proxy owns the one fallback, and a
  refused call is not asked again. Every run's model calls stream
  (`cos_agent/runs.py` `RUN_CONFIG`): the shell passes OpenRouter's stream
  through and reads each call's usage from its last chunk. LiteLLM's MCP
  handler is switched off (`NO_MCP`): LiteLLM 1.106.2 would otherwise import
  an optional package this image does not install on every call that carries
  a tool, and fail it.
- `files.cos`: a browser run's state, one opaque blob per run
  (`PUT`/`GET /v1/browser-state`), kept sealed under the user's own prefix
  until the run ends, when the shell deletes it.
  The image saves its Chrome's cookies and site storage there itself when a
  browser step ends waiting (the shell's `POST /v1/browser-state/save` does
  the same for the step running now). The shell asks it to restore the state
  (`POST /v1/browser-state/restore`) first on every cold resume, and the
  resumed step's Chrome starts from it.
- `hub.cos`, `vault.cos`: answer their ping; their tickets give them work.

## Waiting (T22, design-v3 2.6)

The four waiting tools are ADK long-running calls (`cos_agent/waits.py`):
`ask_owner(question)`, `await_email(kind)`, `await_acceptance(person)` and
`await_reply(thread, followed_up)`. Each opens its call's waiting record on
sessions.cos and returns nothing, so the run pauses right after the model's
call; the step answers `waiting`, the shell parks the run and stops the
container, and the shell resumes it in a new container with the record's
result as the call's function response: the answer, the code from a
matching mail, or `{"status": "timed_out", "next_step": ...}`. How long each
waits and what follows are the shell's (`shell/src/objects/waits.ts`
WAIT_POLICIES), and so are the senders a mail may come from.
`ask_owner_tool(client, hold=True)`, for a run with a live page, first holds
the container open for the hold time (L17), long-polling its record, and an
answer in that time is the tool's ordinary result: the agent goes on in the
same step.

A tool that acts on the outside world does it through `effects.once(client,
key, act)`: the key is claimed before acting and the outcome recorded after,
so a resumed step never acts twice; a key claimed with no outcome reads
`unconfirmed`. No tool acts on the outside world yet (T43, M6).

The run types (`cos_agent/runs.py`) are M3's proof runs, which the shell's
reply control starts: `proof` (one model call, then `ask_owner` when no fact
answers the form's question), `proof_hot` (the same, holding its container
for the answer first) and `proof_email` (`await_email` for a code; when
none comes in time, its defined next step: `ask_owner` for the code).

## Run types

`cos_agent/runs.py` `RUN_TYPES`: M3's proof runs above (`proof`,
`proof_hot`, `proof_email`, `agents/proof.py`), and `usage_check`, M3 step 12
(`agents/usage_check.py`): one model call of each kind the app must count
exactly, on the task its start text names (a streamed call through ADK's
connector; unstreamed and streamed calls with no caching; a 5-minute and a
1-hour cache write, each followed by its read; and a streamed call it closes
before its last chunk), ending with each reply's usage as it read it. The
shell's Admin · Usage check starts it (`shell/src/proxy/README.md`). And
`browser_check`, T27 (`agents/browser_check.py`): no model call; the step's
Chrome opens `/proof/page`, served by the image itself, and the step holds its
container with an `ask_owner` record for the hold time, as the first LinkedIn
sign-in will (T29). The remote view's Done answers it, and the run ends with
what the page saw: the typing and taps, the locale and time zone Chrome
reported, its window and its Chrome version. With no remote view, or no Done,
within the hold time, the sitting ends and says so.

## Prompts and their label

Each agent's instruction and description are files under
`cos_agent/prompts/<agent>/`. The whole set carries one label,
`prompts-v<N>`, recorded on each run. `cos_agent/prompts/versions.json`
maps each label to the set's SHA-256 and is append-only: after changing a
prompt, add the next number with the digest the failing test names. The
image refuses to start on a set no label names.

## Commands

```sh
make check            # uv.lock matches pyproject.toml; install from it
make test             # the tests
make image TAG=...    # the image, for linux/amd64, with its tag baked in
make smoke TAG=...    # the image on an internal network with no internet,
                      # beside a stand-in for the five names (smoke/run.sh):
                      # every step accepted and its reply sent, model calls,
                      # waits that park and resume, an answer during the
                      # hold, the email wait, the browser check in the
                      # image's real Chrome through the remote view
                      # (SMOKE_OUT=<dir> keeps its last frame), and that
                      # Chrome with a session sends no WebRTC UDP
```

Releasing, rolling back and what it costs to run: the repository README,
"Releasing the agent image".
