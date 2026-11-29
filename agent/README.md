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
  the record.
- **models.cos**: every model call (`cos_agent/models.py`). The request
  names the app's task (such as `match`), never a model; the shell routes it
  to the model the user chose for that task through its model proxy (the
  user's own OpenRouter key, the budget stop, the fallback, the ledger).
  Calls are never retried here: the proxy owns the one fallback, and a
  refused call is not asked again. Every run's model calls stream
  (`cos_agent/runs.py` `RUN_CONFIG`): the shell passes OpenRouter's stream
  through and reads each call's usage from its last chunk.
- `hub.cos`, `vault.cos`, `files.cos`: answer their ping; their tickets give
  them work.

## Run types

`cos_agent/runs.py` `RUN_TYPES`: `proof`, M3's one real model call
(`agents/proof.py`), and `usage_check`, M3 step 12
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
                      # beside a stand-in for the five names (smoke/run.sh)
```

Releasing, rolling back and what it costs to run: the repository README,
"Releasing the agent image".
