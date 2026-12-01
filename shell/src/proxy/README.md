# The model proxy (T12, design-v3 1.4, 1.7, 1.8)

Every model call goes through `callModel` (`proxy.ts`), straight to the
user's own provider account (OpenRouter, the one provider). There is no AI
Gateway: the ledger is the app's count, and OpenRouter's own records (its
Activity page and each generation's record) are the independent check.

## Provider plug-ins

The core knows no provider. A plug-in (`plugin.ts`) supplies its Connect
method (`connect`, see `src/providers/README.md`), its price source
(`priceSource`) and its caller:

- `connectionFields`: the only fields its connection record may hold, none
  secret (for OpenRouter, how it was made and the key's SHA-256);
- `mintCredential(connection, { userId })`: the credential for one call, for
  that user alone (OpenRouter: the key OpenRouter issued, opened from the
  user's vault), kept in memory for that call and never stored again or
  logged;
- `call(...)`: the provider's own request, returning the status, the body
  untouched, the provider's ID for the call, and the usage figures (uncached
  input, cached input, 5-minute and 1-hour cache writes, output; disjoint
  counts; and the reasoning tokens among the output), whether the call
  reached long-prompt prices, and the cost the reply reports. A streamed
  reply comes back as the provider's bytes, untouched, for the caller
  (`stream`), and how the stream ended (`ended`: its usage from the last
  chunk, or why it had none); a reply with no usage the plug-in can read (a
  2xx reply, or a generation that failed after it began) comes with the
  plug-in's upper bound on its tokens instead (`unread`), and whether it
  could bound the output (`outputBounded`); a streamed reply always carries
  one, bounded from the request alone, which its row holds until the stream
  ends;
- `readCallRecord(credential, callId)`: the provider's own record of a call
  after it (OpenRouter's generation record), for the check below;
- `version`: recorded on every ledger row.

The one real plug-in is OpenRouter's (`src/providers/openrouter.ts`);
`test/test-plugin.ts` is the test-only one. A refusal the plug-in reads as
the key removed (`connect.classify` says `not_set_up`: OpenRouter's 401, or
no key in the vault) records the connection as revoked, for T49's alert
(`src/providers/revoked.ts`).

## What the proxy does with a call

1. Refuses a model the plug-in cannot call (`not_callable`, with the
   plug-in's `notCallableReason`): one OpenRouter no longer lists, or cannot
   be priced. Nothing is sent.
2. Prices it: the model needs an input and an output list price in the
   current price table (one read of its rows, `modelPrices`), else it is
   refused (`no_price`).
3. Enforces the provider's monthly budget: none set is refused (`no_budget`),
   except for a model's test call (Test on its row, `sendTestCall`),
   which runs before budgets are set; the user's spend at that provider since
   00:00 UTC on the 1st reaching it is refused (`budget_spent`) until the 1st,
   with the date it resumes. The call that crosses the budget is the last one:
   the check runs before each call, whose cost is known only from the reply.
4. Reads the user's connection (`not_connected`) and mints a credential
   (`credential_failed`; without `VAULT_KEY`, the app's own side is named as
   missing).
5. Sends the call and writes one ledger row (`model_calls`), answered or not.
   Its cost is the cost the reply reports (OpenRouter's `usage.cost`, plus the
   upstream cost when the user's account used its own provider key), what the
   user is billed (`cost_source` `reported`). Only when the reply reports none
   is it costed from the price table (`list_price`): every kind at its own
   row, the long-prompt rows when the prompt reached them; a kind with no row
   of its own never below what the provider charges (cached input at the
   input price, anything else at the dearest rate the table lists for the
   model), named on the row (`costed_conservatively`) with a `price_missing`
   alert on Admin · Price table, at most one a UTC day for each model and
   token kind. A call that used tokens adds the model's fee per call (its
   `request` row), and output is priced at the dearer of the completion and
   reasoning rates (src/prices/openrouter.ts). The row also keeps OpenRouter's generation ID
   (`provider_call_id`), the reasoning tokens, whether the call streamed, and
   where its figures came from (`usage_source`). A streamed call's row is
   written as its stream begins, at the plug-in's bound from the request
   alone (`usage_source` `none`), so the budget counts the call while it
   streams and should the stream never end (the Worker stopped mid-stream);
   its check is first due an hour later, past any stream. When the stream
   ends, or the caller closes it, which also stops the call at OpenRouter,
   the same row is updated in place: its usage is the stream's last chunk, a
   failure after output reached the caller (OpenRouter's mid-stream error
   chunk) is the row's status, and its check is due 30 seconds after the end. A reply
   with no readable usage (a stream cut before its last chunk, or an
   unstreamed generation that failed after it began, a 200 with an error in
   its body) is never $0; a refusal before any generation (a 4xx) stays $0
   and keeps no generation ID. The plug-in bounds its tokens from above (a
   token for every byte of the request as sent; output at the request's cap,
   or with none the most any of the model's hosts can give, since a call is
   not pinned to one host: the largest `max_completion_tokens` over every
   host in its endpoints list, stored with its price figure
   (`model_price_figures.max_output`), else, when any host lists none or the
   hosts were not read, the model's `context_length` from OpenRouter's model
   list; or a token per byte of output the reply carried, text, reasoning
   and tool calls, if more), the core costs that at the
   model's dearest input-side and output rates with its fee per call and,
   for a model that searches the web on its own, its fee per search
   (`boundCost`), and the row says so (`usage_source` `none`) until
   OpenRouter's record replaces it. Only when the request sets no cap and
   OpenRouter gives neither figure is the output what the reply carried: the
   row is then an estimate, flagged as not bounded (`output_unbounded`) on
   Models › Usage.
   The caller gets a stream only once it carries its first output (text,
   reasoning or a tool call): the plug-in reads ahead and holds what it read
   until then (`begun`, `passStream` in `src/providers/openrouter.ts`). A
   stream that fails (OpenRouter's mid-stream error chunk), is cut or ends
   before any output never reaches the caller: its row takes the end's usage
   and the failure's status (an empty reply is a 502, `empty_stream`), and
   the call is the provider failing it, so it falls back (6). Nothing falls
   back once output has reached the caller: the fallback is decided before
   the caller is handed the stream at all.
6. Falls back once, to the task's fallback, another model, when the provider
   refuses or fails the main call (any refusal of the call, no reply, or a
   stream that failed or ended before any output), within the same call, so
   the agent sees one reply, the fallback's: a free fallback answers where a paid main model needs credit, and another
   model where the account's settings refuse this one. The fallback passes
   every check above, and its ledger row carries `fallback` 1 and the reason;
   the outcome carries the main model's own (`fellBackFrom`), which marks its
   row Failed when used (`src/models/ready.ts` `recordUse`). With one
   provider, a spent budget or a missing key (a 401, or no credential) stop
   the fallback too; a fallback on another provider would also answer a spent
   budget or a failed credential at the main model's provider. A setup
   refusal made before any call is returned as it is.

No prompt, reply or credential is logged or stored anywhere.

## How token honesty is checked

Per-provider bill checks no longer apply. Each ledger row's tokens and cost
are OpenRouter's own figures from its reply (a streamed reply's last chunk),
counted with the model's native tokenizer, and each row keeps OpenRouter's
generation ID. The check is OpenRouter's own records, and since T118 the app
runs it itself (`checks.ts`):

- **Each call against its record.** A row with a generation ID gets a
  pending check (`model_call_checks`, migration 0022) in the same write. The
  Worker's existing every-minute Cron Trigger (no trigger of its own) takes
  the due checks, at most 25 a tick; a tick with none due is one indexed D1
  read, with no write, no plug-ins built and no request to OpenRouter. Each
  due check is one OpenRouter request and one D1 batch, with each user's key
  opened once a tick. It reads
  each call's record with that user's own key
  (`GET https://openrouter.ai/api/v1/generation?id=<provider_call_id>`: the
  native token counts, the cache reads and reasoning tokens among them,
  `total_cost`, plus `upstream_inference_cost` on a call through the user's
  own provider key). It agrees when every input token, the output, the cache
  reads, the reasoning and the cost (within half a micro-dollar) equal the
  row's; otherwise it differs, each figure kept as the row's and
  OpenRouter's. The record has no cache-write count, so cache writes are
  checked only within every input token. A row with no usage from its reply
  takes the record's figures (`filled`; `usage_source` `generation`), and a
  row whose cost is below the record's takes the record's cost (`corrected`,
  the row's own figures kept on the check), so the budget counts what
  OpenRouter billed. With no record yet, or when the app
  could not ask, the check tries again (after 1, 5 and 30 minutes, then 2
  and 12 hours), then ends `missing`, or `failed` when the last attempt
  could not ask (no key, a refusal, or the request timed out or failed,
  each recorded as such).
- **The bill over a period.** OpenRouter's figure for the current key since
  it was made (`GET /api/v1/key`, `usage` plus `byok_usage`: the credit drawn
  for the key's calls) against the app's count since that Connect, which
  made the key. The account's own balance (`GET /api/v1/credits`) needs a
  management key, which the app never holds.

Models › Usage shows both under the month's spend ("Checked against
OpenRouter", `src/models/usage-checks.ts`), with each call that differs, has
no record or is still estimated, in exact figures. OpenRouter's Activity page
(https://openrouter.ai/activity, filterable by model and by key, so the
"Chief of staff" key alone) stays the user's own view of the same records.

**Admin · Usage check** (`/chief-of-staff/admin/checks/usage`,
`src/agent/usage-check.ts`; M3 step 12) starts one `usage_check` run for the
signed-in user, on the model they chose for the task they pick: from inside
the run's container, through models.cos, a streamed call through ADK's own
connector, an unstreamed and a streamed call, a 5-minute and a 1-hour cache
write each followed by its read, and a streamed call the agent cuts
(`agent/cos_agent/agents/usage_check.py`). Its page shows, for each call, the
reply's own usage as the agent read it, the app's row and OpenRouter's
record, with a verdict for each. Its calls are the user's own, billed to
their credits; only Start makes them.
## Budgets

One monthly budget per user for OpenRouter (`provider_budgets`), required,
with no default, no daily and no per-model budget. Models › Setup › Budgets
(`GET`/`POST /chief-of-staff/models/setup/budgets`, `budgets-page.ts`)
suggests one before it is set: the dearest model, for one application, among
the models their tasks' saved choices use, else among the Ready models
(`src/models/ready.ts`) proposed for their tasks, at its price on OpenRouter's list (a
router at the user's price cap on it), and the design's tokens per
application (`TOKENS_PER_APPLICATION` in `budgets.ts`, from design-v3 12.2)
at the applications a day the user plans (5 until they type another; the
page works the figure out again as it is typed, with no request), marked
"estimate" with the date its prices were read. When that dearest model is
free, every model it was chosen among is, so the suggestion is instead the
floor: $1, the least budget that switches calls on, marked "floor", with no
volume field and no date. The user sets it with one tap or types their own,
and may change it later. Each happens in place (the
page's script posts with `Accept: application/json` and swaps in the page's
`<main>`); without the script the form posts and redirects back, with any
problem in a flash cookie.

### The budget bar

Once the budget is set, Budgets shows the month's spend as one bar
(`budget-bar.ts`; AKS-136, reworked for OpenRouter). The Providers page does
not show it; design-v3 section 1.8 says where else it will appear. The bar has
three parts:

- **Solid, spent as OpenRouter reports it**: the app's key's own figure for
  the current UTC month, `usage_monthly` plus `byok_usage_monthly` from
  `GET https://openrouter.ai/api/v1/key`, read on each page view, server side,
  with the key from the user's vault. The key never reaches the browser. An
  open does not wait for that read (AKS-179): the bar is drawn saying it is
  being read, and the page's one request reads it and swaps in the budget
  panel (the bar and the suggestion; what was typed stays). Without the
  script the page goes on to `?live=1`, which reads before it renders.
- **Striped, counted by the app but not in OpenRouter's figure yet**: the
  ledger's count this month beyond that figure. OpenRouter's docs (read
  2026-11-27) say nothing about how soon a call shows in the key's figures, so
  the stripe stays. It is usually $0. It also holds calls made with an earlier
  key before the user connected again.
- **Empty, budget left**: the budget less the larger of the two counts.

The line above the bar gives that larger count against the budget and names
whose it is: "by OpenRouter's figure" when OpenRouter's figure is more than
half a cent above the app's count, otherwise "by the app's count".

Under the bar the page shows the app's own count, which is what stops calls,
and any gap between that count and OpenRouter's figure. When the key has its
own credit limit on OpenRouter, the page shows that limit and what is left of
it, with links to the key's page there. The note is a warning when the key's
limit would refuse calls before the budget runs out. When OpenRouter's figure
cannot be read, the page says why (OpenRouter did not answer, refused the
request with a given status, or sent a reply with no monthly figure) and the
bar shows the app's own count. Hovering over, tapping or tabbing to a part of
the bar labels it, with a link to OpenRouter's Activity page
(https://openrouter.ai/activity).

## Connections and the vault

`connections.ts` is the only code that writes (the Connect step,
`src/providers/check.ts`) or reads (the proxy) `provider_connections`, and it
refuses any field the plug-in does not declare. `src/vault.ts` is the per-user
vault for what is secret: each user's own AES-256-GCM key, stored wrapped by
the one vault key (the Worker secret `VAULT_KEY`), with the user and item name
bound into every seal. It holds the key OpenRouter issued the app for the
user, and its PKCE verifier while the user is on OpenRouter's page
(`src/providers/secrets.ts`); later the portal passwords and the Gmail token.
No user ever pastes a key: the app never asks for one.
