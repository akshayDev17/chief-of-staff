# The agent image (design-v3 2.4, 2.5, 2.6)

One container image: Python 3.13, Google ADK and ADK's LiteLLM connector,
serving the seam with the shell on port 8080 (`cos_agent/server.py`). The
shell's `Run` object starts one container per run step on the image tag the
run's record holds, and stops it when the step ends. The container holds no
key and keeps nothing on disk. Chrome and Playwright join it with the browser
(T27).

## The seam

`cos_agent/seam.py`, version 1; the Worker's side is
`shell/src/agent/seam.ts`, and both read the examples in
`../testdata/seam/v1/`.

| Route | What it does |
| --- | --- |
| `GET /v1/info` | The seam version, the image's own tag (baked in at build as `COS_IMAGE_TAG`), its prompt label and its ADK version. Also the readiness probe |
| `POST /v1/run` | One step of a run: `start` (its first message) or `resume` (the result of the call it waits on). Answers `finished` with the agent's last words, `waiting` with the pending long-running call, or `failed` with why |
| `POST /v1/check` | Which of the five names answer, and that a host outside them does not |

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
  The shell asks the image to save it (`POST /v1/browser-state/save`) before
  stopping a browser run's container on a waiting call, and to restore it
  (`POST /v1/browser-state/restore`) first on every cold resume; the image
  serves those two with Chrome (T27), and no run here drives a browser yet.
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
shell's Admin · Usage check starts it (`shell/src/proxy/README.md`).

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
                      # model calls, waits that park and resume, an answer
                      # during the hold, and the email wait
```

Releasing, rolling back and what it costs to run: the repository README,
"Releasing the agent image".
