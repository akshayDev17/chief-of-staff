# The owner-cost meter (T23, design-v3 11.5)

Every account, the owner's included, has a meter in dollars of what the
owner pays Cloudflare to run it. Cloudflare cannot cap container spending,
so this meter is what the caps (A1, A2: T54) will count against. Model spend
is not in it: each user pays OpenRouter for their own, shown on Models ›
Usage (design-v3 10.1: Platform Usage "holds only non-model running cost").

## What it counts

| What the owner pays for | Counted | From |
| --- | --- | --- |
| Container time, by size | Yes | `container_runs` (migration 0015), one row per container a run's step starts |
| The agent image's live checks | Yes, on Admin · Users only, as no account's | `agent_image_checks` (migration 0018): each finished check, start to end, at `basic` |
| Reader browser time | Not yet | each call's `X-Browser-Ms-Used`, when company research uses the reader (T80) |
| Storage | Not yet | with the storage quota (T70); no user's files are stored at Cloudflare yet |
| Mail | Not yet; $0 | the app's mail goes only to each user's own verified address, which Cloudflare does not charge for (A5) |

## How a container run is counted

- **The row.** Each step of a `Run` (`src/objects/run.ts`) writes the row
  just before its container starts and closes it just after the container
  is stopped (`container-runs.ts`), so the row holds the container's whole
  billed life.
  A tag the image map lacks is refused before the row; a row that cannot be
  written refuses the step before its container starts, so no container
  runs unmetered. A start first closes any earlier row of the same run left
  open, so one run has at most one open row.
- **The sweep.** A row is left open only when its step's object ended
  mid-step (a deploy, a crash) or the closing write failed. Every minute the
  cron lists the open rows (one read on the partial index of migration
  0019) and asks each one's `Run` object to end it
  (`Run.endStrandedContainerRun`): one with a step in its container keeps it
  open; one whose step is still open but whose container has gone has that
  step counted as lost, which closes the row (`../objects/README.md`, "How
  long a step may run"); any other stops a container still running for no
  step and closes the row then. A stranded row over-counts by about a minute
  at most.
- **The sums** (`meter.ts`). Each row's time, up to now while it is open, is
  clipped to the window, cut at each UTC midnight, and each piece rounded up
  to Cloudflare's 10 ms tick. The total and the lines per size, per day and
  per site are sums of the same pieces, so they always add up.
- **The prices** (`prices.ts`) are Cloudflare's published rates and instance
  types, kept as data in `prices/cloudflare-containers.json` with their
  source pages, the pages' own dates and the date read. Memory and disk at
  the size's provisioned amount, as Cloudflare bills them; CPU as if always
  busy, though Cloudflare bills only active CPU; at the full rate, before the
  monthly amounts Cloudflare includes for the whole account, which the
  owner's own runs use first. So the meter counts more than Cloudflare bills,
  never less. A size with no price is counted in time and named, never
  costed as $0.

Worked, from design-v3 11.5: an hour of `basic` (1/4 vCPU, 1 GiB, 4 GB) is
$0.0090 + $0.0180 + $0.0010 = $0.0280; an hour of `standard-1` (1/2 vCPU,
4 GiB, 8 GB) is $0.0360 + $0.0360 + $0.0020 = $0.0740 (`test/meter.test.ts`).

## The readouts

- **Platform Usage**, `GET /chief-of-staff/platform-usage`
  (`platform-usage-page.ts`): the signed-in owner's own meter this month,
  "Running it, paid by you to Cloudflare", today's figure, and the
  breakdown per size (with the resources in Cloudflare's own units:
  GiB-hours, vCPU-minutes, GB-hours), per day and per job site.
- **Admin · Users**, `GET /chief-of-staff/admin/users`
  (`admin-users-page.ts`): every account's meter, the owner's first, the
  image checks, and the total of all of them, beside Cloudflare's own
  figures for the month and the gap (below).

## Beside Cloudflare's own figures

Admin · Users sets the meter's total for the month beside Cloudflare's own
Containers usage for the same month (`cloudflare-usage.ts`): memory in
GiB-hours, CPU in vCPU-minutes and disk in GB-hours, each also in dollars at
the same rates, and the gap, the meter minus Cloudflare.

- **The source.** One read-only query of Cloudflare's GraphQL Analytics API,
  `containersUsageAdaptiveGroups`, by UTC day from the month's 1st to today
  and by container application (`applicationId`, "The Containers
  application the instance belongs to"), summed. Cloudflare's docs name
  this dataset as the one behind the dashboard's usage estimates and "the
  ones to use when estimating your billing costs" (Querying Containers
  metrics with GraphQL, dateModified 2026-04-23). Its sums are `cpuTimeSec`
  (seconds), and `allocatedMemory` and `allocatedDisk` (byte-seconds). It
  has no instance-type dimension, so the comparison is per resource, not
  per size.
- **Whose containers.** Each release reads the account's container
  applications (`scripts/container-applications.mjs`, `wrangler containers
  list`) and passes the Worker `CONTAINER_APPLICATIONS`: this app's own
  application as `this`, and the sandbox's as `sandbox` (README "The
  sandbox"). The list gives each id as 32 lowercase hex digits and the
  Analytics API gives the same digits as a dashed UUID, so ids are compared
  without dashes (`applicationKey`). The meter is then set beside this app's own
  containers only. Below it, "Not this app's, not in the meter" gives the
  sandbox's usage on its own line, always shown, $0 included, so sandbox
  spend never hides in the real numbers. Any other application on the
  account gets its own line too, shown only when it used anything. Without
  the variable, or when it names no `this`, the page compares with the
  whole account and says the sandbox's containers are in those figures.
  That is so when a release could not read the list (it logs a warning and
  deploys without the variable), and on the sandbox's own deployment,
  whose deploy passes none.
- **The units.** Memory byte-seconds are divided by 2^30 (GiB) and disk
  byte-seconds by 10^9 (GB), the units Cloudflare's prices are in; CPU
  seconds are vCPU-seconds.
- **The credentials.** The token is the Worker secret `CF_ANALYTICS_TOKEN`
  (Account Analytics: Read only); the account id is `CF_ACCOUNT_ID`, which
  each release passes from the production environment's
  `CLOUDFLARE_ACCOUNT_ID`. The token is sent only in the read's
  Authorization header. A failed read is one of a few short codes, never a
  message from Cloudflare or the runtime, so no page, log or route carries
  the token (`test/cloudflare-usage.test.ts`).
- **The live read.** Each view reads Cloudflare once (five-second limit)
  and stores nothing. A failed read is a short note saying the figures
  could not be read and to compare on the dashboard. Never an error page.
- **Its cost.** One GraphQL query and one subrequest per view, no D1
  write, and nothing when no one views the page. Cloudflare's GraphQL docs
  list a quota (300 queries per five minutes) and no price for the API (a
  docs figure: the limits page, read 2026-11-29).

Both are owner only, behind Cloudflare Access: every viewer is the owner
until invitations bring friends (T45), and a friend never sees either. The
full screens, their per-task breakdown and their place in the menu are T50's;
the rest of Admin · Users (states, caps, pause, remove, Invites) comes with
T50, T53 and T61.

## What it costs to run

- **Idle**: the sweep rides the Worker's existing every-minute Cron Trigger
  (no trigger of its own) and, with no open row, costs one D1 read on the
  open rows' partial index (migration 0019), which reads no row however
  many closed rows there are, and no write: 43,200 reads a month
  (`test/meter.test.ts` holds it to that one SELECT).
- **Running**: two D1 writes per container a step starts (the row and its
  close); while a container runs, the sweep adds one Durable Object request
  a minute for it, and still no write.
- **Reading**: one read per readout page view of every row that started
  before the month's end, not only the month's: all of the account's rows
  for Platform Usage (on its `(user_id, started_at)` index), the whole
  table for Admin · Users. So a view's reads grow with the meter's history.

All within Workers Paid's included D1 (25 billion rows read, 50 million
written a month) and Durable Object (1 million requests) amounts: $0. The
meter itself starts no container.

## What it does not prove

- Cent-exact agreement with Cloudflare's invoice, which can be compared only
  once a billing cycle closes. The meter over-counts CPU on purpose.
- That Cloudflare's analytics equal its invoice: its GraphQL docs say the
  datasets "should not be used as a measure for usage that Cloudflare uses
  for billing purposes", while its Containers page names this dataset for
  estimating billing. The figures are compared, not billed from.
- The unit of Cloudflare's byte-seconds (binary or decimal) is not stated
  in its docs; the conversion above is the one to check if memory or disk
  differ by about 7%.
- Per-size agreement: Cloudflare's dataset has no instance type.
- That an application is named correctly between releases: the map is read
  at each release. An application created after the last release (the
  sandbox's, before the real app's next release) counts under "Other apps
  on the account" until then. That keeps it out of this app's figures, but
  it is not named as the sandbox's yet. `wrangler containers list` reads one
  page of applications, enough for the few on this account.
- Cost per submitted application (design-v3 1.7): no application exists
  before M12; `container_runs` carries `site`, `company` and `run_id` for it.
- A base account's meter is checked live in M8, on the owner's base account
  (T60).
