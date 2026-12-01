# The Durable Objects (T21, design-v3 2.4, 8.4, 11.2)

Three classes, each object with its own SQLite storage, declared in
`wrangler.jsonc`'s `exports` map and reached through the bindings `CHIEF`,
`RUN` and `OWNER`:

| Class | One per | Named | Holds |
| --- | --- | --- | --- |
| `Chief` (`chief.ts`) | user | the user's id | the user it serves, the user's runs, the user's waiting list (T22), and the user's LinkedIn account safety (T26, `linkedin.ts`): the one sitting slot, the LinkedIn switch, each sitting's signals, the stop rule's alerts and the learning record, and the user's browser locale and time zone (T27); later the user's caps and schedule (T54) |
| `Run` (`run.ts`) | run | `<user id>/<run id>` (`runObjectName`) | the run's record, its ADK session, its waiting records and effect keys, its steps, and its remote-view links (T27); its containers' meter rows are in D1 (`../meter/README.md`) |
| `Owner` (`owner.ts`) | app | `owner` | nothing yet: the base tier's meter against its monthly ceiling (T54) and the user cap's count (T53) arrive as its first storage steps |

A Chief serves one user and a Run object one run of one user: a call naming
another user or run is refused.

## Declaring a class

A class is added, renamed or deleted only in `wrangler.jsonc`'s `exports`
map, never with the older `migrations` array (a Worker uses one or the
other, and once `exports` is deployed it cannot go back). Each such change
is reviewed on its own, because none can be undone:

- Cloudflare provisions a class's namespace at the first deploy that
  declares it, and a Worker rollback cannot cross that deploy ("Rollbacks
  cannot cross a lifecycle change", Cloudflare's Durable Object class
  exports page, updated 2026-09-28). The release that first declares these
  three classes is the earliest version later releases can roll back to.
- `deleted` removes the class's every object and its storage permanently,
  with no Trash, so it is never released without the owner's word.
- A class's storage type (`sqlite`) is fixed once its namespace exists.

Changing a class's code, including how it uses its storage, needs no change
to `exports`.

## Each object upgrades its own storage

`PRAGMA user_version` is not available in a Durable Object's SQLite, so each
class lists its storage steps in its own file (`CHIEF_STEPS`, `RUN_STEPS`,
`OWNER_STEPS`) and each object records the steps it has applied in its own
`_sql_schema_migrations` table. Its constructor applies the steps its
storage lacks before any request reaches it (`storage.ts`): forward only, in
order, each step and its row in one transaction. The rules for a step:

- **Append, never edit.** Once released, a step is never edited, reordered,
  renamed or removed; a change is a new step at the end. An object whose
  stored steps do not match the code's by number and name refuses to wake.
- **Expand only**, as for D1 (README "Releasing the shell"): add tables,
  columns and rows. The previous Worker, a rollback target, then meets
  storage newer than its code; it applies nothing and still works, because
  it reads nothing a newer step changed. Removing something is a later step,
  once no Worker version that may still run reads it.
- **Small.** The whole upgrade has the 30-second limit of
  `blockConcurrencyWhile`; a long reshaping is a data migration instead
  (`src/data-migrations.ts`).
- **A Run object's session stays readable by its image tag.** A parked run
  resumes on the image tag it started on (T22), so a step that changes the
  session's form keeps the old form readable, and a session-format or ADK
  change ships only in a new image tag (design-v3 2.6, 8.4).

A step that throws rolls back whole, the object is reset, and its next
request tries again. Each object also has Cloudflare's own 30-day
point-in-time restore, one object at a time.

The steps today:

| Class | Step | What it adds |
| --- | --- | --- |
| `Chief` | 1 `chief's user and runs` | `chief` (the user it serves), `runs` (run id, type, image tag, started) |
| `Chief` | 2 `the user's waiting list` | `waits` (each open waiting record of the user's runs: run, call, tool, the mail it expects, opened, timeout) |
| `Chief` | 3 `linkedin safety` | `linkedin` (one row: the switch, who set it and when, any pause, the run holding the sitting slot; the switch starts on), `sittings` (each sitting's signal row), `linkedin_events` (what LinkedIn showed, each one that stopped LinkedIn work being its alert) and `linkedin_lessons` (what preceded each challenge) |
| `Chief` | 4 `the user's browser locale and time zone` | `browser_settings` (one row: the locale and time zone taken from the user's own browser the first time they open the remote view, and when; T27) |
| `Run` | 1 `run record and ADK session` | `run` (the record), `sessions` and `events` (ADK 2.15's SqliteSessionService layout) |
| `Run` | 2 `run moves` | `run_moves` (each change of the run's state, with its time) |
| `Run` | 3 `waits, effects and steps` | `waits` (each waiting record, waits.ts), `effects` (effect keys), `run_steps` (each step in a container, with its tag and how it ended), and three `run` columns: `start_text`, `mail`, `wait_timeout_seconds` |
| `Run` | 4 `step container size and start time` | three `run_steps` columns: `size` (the instance type the step's container started as), `ready_ms` (how long it took to answer, as the Worker timed it) and `refusal` (why an image that answered was then refused: the wrong tag, or an info the Worker could not read) |
| `Run` | 5 `failed run state` | `failed` among `run.state`'s allowed values. SQLite cannot widen a CHECK in place, so the `run` table is rebuilt with every column and row as it was. A rollback Worker of step 4 reads a `failed` run as not finished and refuses to move it (it has no such state), so such a run does nothing more until the newer Worker is back |
| `Run` | 6 `step versions, the run's site and remote-view links` | five `run_steps` columns: `seam`, `adk` and `chrome` (the versions the step's image reported on `/v1/info`), `container_run` (the step's meter row in D1) and `container_closed` (whether that row is closed: a seam 2 step's container outlives the alarm call that started it); the `run` column `site` (the site's main domain the run works on, or `none`); and `view_links` (the remote view's single-use links, `view.ts`) |
| `Owner` | none | |

## The run's record, and the seam with the agent image

The agent image, its pipeline and the Worker-to-container seam are T21's
part B; this side records what that side passes it:

- `Chief.startRun({ userId, type, imageTag, text?, mail?, waitTimeoutSeconds? })`
  names a new run, lists it in the user's Chief, records it in its `Run`
  object with `Run.begin`, and returns the run's record. With `text`, the
  run's first message, `begin` queues its start, which the object's alarm
  takes (below); `src/agent/start-run.ts` starts every new run on the
  current image tag this way.
- The **image tag** is fixed at `begin`: the same start again returns the
  record as it is, and another tag, user, type or run is refused. Every step
  starts its container on the tag the record holds, so a parked run resumes
  on the tag it started on whatever tag new runs start on by then (T22).
  `begin` also writes the run and its tag to D1's `agent_runs` (migration
  0021) and `finish` or `fail` marks it ended there, so the agent image's pipeline
  retires a tag only once no unfinished run uses it (`node scripts/agent-images.mjs
  retire`, README "Releasing the agent image").
- The **prompt version label** is recorded at `begin` when the caller knows
  it, or once afterwards with `Run.recordPromptVersion(label)` when the
  container reports it; another label for the same run is refused.
- **States**: `running` -> `parked` -> `running` -> ... -> `finished`, or
  `failed` when the run ends because a step failed (a failed or lost start,
  or a delivery that fails after the agent took it); either ends the run
  (`isOver`). Each move is a row in `run_moves`; each step in a container a
  row in `run_steps`. A run that ended before the `failed` state existed
  keeps its stored `finished`.
- **The meter.** Each step's container is a `container_runs` row in D1,
  written just before the container starts and closed just after it stops;
  a row that cannot be written refuses the step before the container starts.
  `Run.endStrandedContainerRun` is the every-minute sweep's way to close a
  row a step left open (`../meter/README.md`). No storage step: the rows are
  D1's.
- **`sessions.cos`**, the run's memory: `Run.sessions(request)` answers the
  container's session-service requests, ADK's BaseSessionService over HTTP,
  for that run's user only (`sessions.ts`'s header), and its waiting records
  and effect keys under `/v1/waits` and `/v1/effects` (`waits.ts`'s header).
  Every Worker release keeps answering each route an image tag still in use
  calls (ADR-017): a changed route is a new route beside the old one, which
  goes only once no parked run's image calls it.

## Waiting, and resuming by itself (T22, design-v3 2.6, ADR-012)

The agent's four waiting tools (`agent/cos_agent/waits.py`: `ask_owner`,
`await_email`, `await_acceptance`, `await_reply`) are ADK long-running
calls. Each opens a **waiting record** in its run's object (`waits.ts`)
naming its call, and the step's reply names the same call; the run parks and
its container stops. A record's timeout and its defined next step come from
`WAIT_POLICIES`, in code:

| Tool | Waits at most | Then |
| --- | --- | --- |
| `ask_owner` | 7 days (T22's starting value) | `stop`: the run stops, unanswered |
| `await_email` | 1 hour (T22's, until M6 measures the delay) | `ask_owner`: the user is asked for the code or link |
| `await_acceptance` | 3 weeks (L14) | `withdraw` |
| `await_reply` | 7 days (L13) | `follow_up` once, then `close_thread` |

A run started with `waitTimeoutSeconds` (the reply control's short-timeout
proof) waits at most that. `await_email` waits only for mail from the
senders set when the run starts (`mail`), never from senders the model names.

**One write closes a record.** A reply (`Run.answer`, the reply control), a
matching mail (`Chief.handMail`), or the timeout stores the record's result
in the same write that closes it; a second answer finds it closed and
changes nothing. The result is delivered once: to the agent as the function
response of the call it closes, in a new container on the run's own tag
(`deliveredBy: "resume"`), or, for an `ask_owner` holding its container open
for the hold time (L17, 10 minutes, the agent's `hold`), to that live
container's long poll (`deliveredBy: "live"`). Whichever takes it marks it
delivered in one write; a late poll of a result that went to a resume is
refused. A record still open when its run finishes is closed in the same turn,
`ended` with `{"status": "run_finished"}`, and delivered never: nothing
answers it after, and the reply control shows no question for it. A record
closed but not yet delivered when its run finishes is never delivered
either: its delivery is dropped in the same turn, and the reply control shows
it as never delivered, with no Deliver again.

**The alarm takes every step**, so nothing waits on a caller: a queued start,
a timeout (closing the record with `{"status": "timed_out", "next_step"}`),
and a delivery. A start that fails ends the run, its step failed, since what
it did is unknown. A delivery that fails parks the run again and is tried
again after 1 minute, 10 minutes and an hour (`DELIVERY_RETRY_SECONDS`), then
waits for the reply control's Deliver again. A step whose object's instance
ended during it is found still open by the next alarm and counted as failed
the same way, whatever state its run was left in, so no run is left running
with nothing taking it and no lost delivery is retried uncounted.

**How long a step may run** (T27; `steps.ts`). Cloudflare gives an alarm
handler 15 minutes of wall time ("Alarm handler invocations have a maximum
wall time of 15 minutes", durable-objects/platform/limits/). A seam 1 image
answers `/v1/run` when its step ends, so its step is bound to the alarm call
that sent it. From seam 2 the alarm only starts the step: the image accepts
it at once and runs it on. While it runs, the image keeps one request open on
sessions.cos (`GET /v1/steps/<step>/hold`, held up to 25 seconds and sent
again), which keeps the object handling a request and so its container
running. It sends the step's reply there when the step ends
(`POST /v1/steps/<step>/reply`). `Run.stepReplied` takes that reply as a seam
1 answer is taken, and the next alarm stops the container and closes its
meter row. So a browser step, a first sign-in's hold included, is not bound
to one alarm call. A seam 2 step still open is lost when its container has
gone (found by the next alarm, or within a minute by the meter's sweep) or
when it has run past `LONGEST_STEP_SECONDS` (60 minutes, T27's starting
value): its container is stopped, and it fails as a lost step does.

**A run with Chrome** (`browser` at start; T27) starts its containers at
standard-1 (1/2 vCPU, 4 GiB) instead of basic, with the internet still off
(T28 turns it on for a run with the user's NodeMaven session). Each step
records the seam, ADK and Chrome versions its image reported on `/v1/info`
(`run_steps.seam`, `adk`, `chrome`), so a resumed run shows it met the same
ADK and session format, and each container's meter row names its size and
the run's `site`. Chrome starts with the user's own locale and time zone:
taken once from the user's own browser the first time they open the remote
view and kept on their `Chief` for every sitting. A first sitting's image asks
for them on sessions.cos (`GET /v1/browser/settings`), held for up to the hold
time while the user opens the remote view.

**The remote view** (`remote-view.ts`, `view.ts`): while a browser run has a
step in its container, its page offers "Open the remote view". Until the
step's image has accepted the step (`Run.viewNow`), the action is shown
disabled under "Browser starting…", and no link is made, opened or spent; the
page's own refresh turns it live. The action makes a
single-use link, which opens once within 5 minutes and only for the run's own
user, and its page's one WebSocket goes through the Worker to the `Run`
object (`Run.fetch`) and on to the container's `/v1/view`. The view streams
the page's Chrome and sends back taps, scrolls and typing, with a Keyboard
button for a phone and Zoom for a narrow screen. Its Done answers the record
holding the container for the user (`Run.viewDone`).

**A browser run's state** (`browser` at start) survives a cold resume:
before its container stops on a waiting call, its browser state is saved
through files.cos (from seam 2 the image saves it itself, as it sends the
waiting reply), and every resume step has the new
container restore it first, before the step is sent (`src/agent/container.ts`
`saveBrowserState`, `restoreBrowserState`). files.cos keeps it as one opaque
blob per run under the user's own R2 prefix, sealed with the user's key
(`users/<user>/browser-state/<run>`, `src/files.ts`), in the bucket bound as
FILES; until the account has one, files.cos refuses with a plain reason.
The saved state lives only as long as its run: whenever the run ends
(finished, failed, given up after a timeout, or lost), `Run.finish` or
`Run.fail`, the path that frees its tag, deletes it, and only that run's own blob under its own
user's prefix. With no bucket bound, ending a run deletes nothing and still
ends it.
The image takes the saved state back into Chrome when it starts the resumed
step's browser (`agent/cos_agent/browser.py`). Reopening the form and
refilling it from the saved answers are the image's, proven on real forms in
M12 steps 6 and 7 and M13 steps 10 and 11; effect keys still guard submit.

**Effect keys.** A tool that acts on the outside world claims its key
(`POST /v1/effects/<key>`) before acting and records the outcome after
(`agent/cos_agent/effects.py`); a key claimed again is not acted on twice. No
tool acts on the outside world yet; T43 (M6) proves it live.

**The user's waiting list.** Each open record is listed on the user's
`Chief` when it opens and taken off when it closes. A mail for the user,
from any source, is handed to `Chief.handMail`, which gives it to the oldest
waiting `await_email` run whose expectation it meets (`src/mail/match.ts`);
the run's own record decides, so an entry left on the list after its record
closed only answers closed, and is dropped; a run whose object fails to
answer keeps its entry, so the next mail can still wake it. One mail source
is built, Cloudflare Email Routing to an address the app owns
(`src/mail/routed.ts`), but not set up: no app address or Email Routing is
configured in M3. T117 decides how real job mail arrives, and it hands mail
to the same point; the live email check is M6 step 10, by T117's route.

## The reply control (M3 steps 1, 4 to 7 and 9)

Admin · Runs, at `/chief-of-staff/admin/runs` (`reply-control.ts`), behind
the owner's sign-in: the signed-in user starts proof runs ("Asks you", the
same holding its container for the answer, and "Waits for an email", with
an optional "Give up after", and T27's "Browser check": the agent's Chrome on
a page its container serves, held for the user in the remote view until
Done), answers what a parked run asks, adds the app
mail address a mail source delivers to (none is set up in M3; the email
check is M6 step 10), and reads each run's record: its
waits, its steps with the image tag each ran on, its model calls from the
usage ledger with the step each fell in, and its moves. A run's page
refreshes itself while a step is under way.

The Record card also shows the run object's storage version (M3 step 10),
read only: "Storage step 4 of 4, the last applied at …", from the object's
`_sql_schema_migrations` rows (`Run.storageSteps`) against the code's
`RUN_STEPS`. Before a release that adds a step, a parked run's page shows
"step 3 of 3"; after it, the page's own read wakes the object, which applies
the new step first, so it shows "step 4 of 4" with that step's time, after
the release.

Each step's row also shows its container's start time and memory (M3 step
7), in the "Container start" and "Memory" columns:

- **Container start**: milliseconds from `container.start` to the image's
  first good `/v1/info` answer, timed by the Worker in `startAgent`
  (`src/agent/container.ts`) and kept on the step (`run_steps.ready_ms`).
  Cloudflare's container API gives the Worker no start or ready time:
  `start()` returns before the container is ready, and `inspect()` returns
  only the image and labels (Durable Object Container API docs,
  dateModified 2026-11-24). It is when the Worker's poll first got an
  answer, so it can be up to one poll gap late (the gaps start at 100 ms
  and double up to 2 s). An image that answered and was then refused (the
  wrong tag, or an info the Worker could not read) keeps its time, with the
  reason in `run_steps.refusal`: "answered in 3.0 s, then refused: …". "Never
  answered" is the readiness timeout only.
- **Memory**: the instance type the step asked for (`run_steps.size`),
  at the size Cloudflare's instance-type table publishes for it
  (`prices/cloudflare-containers.json`): `basic` is 1 GiB, `standard-1`
  (a run with Chrome) 4 GiB. It is the size
  the app requested, not a figure Cloudflare reported for that container.
  Cloudflare's account REST API lists each instance's allocated memory;
  the app does not call it.

A step recorded before this release, or one that started no container (a
tag not in the image map), shows "–" for both.

## LinkedIn account safety (T26, design-v3 4.3, ADR-015)

Each user's `Chief` keeps that account's safety, before the first LinkedIn
page load; `linkedin.ts`'s header is the contract, the container's routes
included:

- **One sitting at a time.** `Chief.startSitting` starts a sitting, a
  browser run that holds the user's one sitting slot, checked and taken in
  one synchronous write; a second is refused while it runs, and none starts
  while the switch is off, a stop is open or LinkedIn work is paused. The
  slot is freed when the run ends (`Run.finish` or `fail` tells the Chief),
  or, if that never reached the Chief, when the next sitting asks. A run with
  no record yet may still be starting, so it keeps the slot for
  `SITTING_START_SECONDS` (5 minutes) and is then closed as lost.
- **The page gate.** Before every LinkedIn page load the sitting's
  container asks `POST /v1/linkedin/page` on sessions.cos; its `Run` object
  asks the Chief, naming its own run. A run that does not hold the slot, the
  switch off, an open stop or a pause refuses the page; otherwise the page
  is counted, by kind, on the sitting's signal row. T30's page budget is
  checked in the same call.
- **The LinkedIn switch**, on Admin · Runs' LinkedIn card: off, the sitting
  in flight is refused its next page and no new sitting starts.
- **Signals.** Each sitting's row: pages by kind, the session at the start,
  the exit check, the browser's version, window size, locale and time zone,
  the start, the end, the gap since the previous sitting and the local time
  of day; the outreach and Easy Apply submission counts stay empty until
  M12 and M15. `POST /v1/linkedin/signals` fills it as T27 to T29 learn
  each part. Every prompt or warning LinkedIn shows is posted to
  `/v1/linkedin/events` with the page's own words and a screenshot, which
  the `Run` object seals into the user's files
  (`users/<user>/linkedin-screenshots/<run>/<id>`); with no bucket bound,
  the event records why the screenshot was not kept, and the stop rule acts
  all the same.
- **The stop rule** (`STOP_RULE`). A challenge shown during the agent's own
  work stops all of the user's LinkedIn work before the next page load; the
  event is the alert, on the LinkedIn card and the sitting's page, naming
  LinkedIn, the page's words and the job page. A security check, captcha or
  code request ends when the user presses "I solved it in the remote view",
  and LinkedIn work then pauses for a day (L19). An "unusual activity"
  notice, an Easy Apply pause, a limit warning, a restriction or a
  suspension turns the switch off, and LinkedIn stays off until the user
  turns it back on. A check during the user's own sign-in is recorded and
  stops nothing. A sign-in request stops nothing here: the signed-out stop
  is T29's. The restart at the lowest caps and the halved cap come with the
  caps (T73, T55). The halt stays **not proven live** until LinkedIn really
  shows a challenge.
- **The learning record.** Each challenge's lesson keeps what preceded it:
  the signal rows of its sitting and the three before, the exit address, the
  local time of day and the action under way. Across accounts, D1's
  `linkedin_counts` (migration 0024) holds counts and kinds only, never a
  user. The LinkedIn card's "What the account taught us" is the summary for
  each milestone gate: what changed between sittings, what was seen, and any
  cap the owner may want lowered.

## The run storage check (M3 step 10)

Admin · Run storage check, at `/chief-of-staff/admin/checks/run-storage`
(`storage-check.ts`), runs M3 step 10 on the deployed Worker without
touching any real user. **Seed** makes a made-up test user
(`storage-check-<uuid>`, never a users-table id) and run, has that run's
object write a parked run with its storage one step behind the code, and
ends the object's instance. The page it opens wakes a new instance, which
applies the last step in its constructor, and shows what that wake applied
(from step and to step, `Run.wakeUpgrade`), the object's
`_sql_schema_migrations` rows, the run's record and moves, and its session. **Answer the run** appends
the answer to the parked run's session, then resumes and finishes it, so an
answer that is not taken leaves the run parked. It writes nothing to D1 and
accepts no id but its own test runs'. Each seed leaves one test object of a
few rows behind; nothing deletes it.

## What it costs

Durable Objects are part of Workers Paid: 1 million requests and 400,000
GB-seconds a month included, then $0.15 a million and $12.50 a million
GB-seconds; SQLite storage 5 GB included (design-v3 12.1). An object is
billed only while it is awake, and these hold a few rows each, so they cost
$0 within the included amounts. A parked run's object sleeps: its one alarm
wakes it at its timeout. A `Run` object stays awake while its step's
container runs, a hot hold included (at most 10 minutes), and a seam 2 step
at most `LONGEST_STEP_SECONDS`; the container's own cost is in the README
("Releasing the agent image").
