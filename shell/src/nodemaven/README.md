# NodeMaven residential proxies (T28, AKS-32)

Every user's LinkedIn browser (T27) and portal browsers (T34) go out through
NodeMaven residential proxies on the owner's own NodeMaven account, with a
sticky session per sitting and per application, in the one Indian state the
owner chooses. This directory holds the parts that need only the vault: the
Admin · NodeMaven card, Connect NodeMaven, the state, each user's sub-user,
the session username, when NodeMaven can be used, and the proxy cost. The
exit check (NodeMaven's location check, then the container's own check that
every request leaves through the gateway) comes with T27's Chrome, and so
does handing a session to a browser through `vault.cos`.

NodeMaven's shapes are taken from its API reference,
https://dashboard.nodemaven.com/documentation/v2/ (OpenAPI 3.0.3, served
without sign-in), and https://docs.nodemaven.com/proxy-api/, both read
2026-11-30. Each call in `api.ts` names the documented shape it relies on;
the tests' stand-in NodeMaven (`test/fake-nodemaven.ts`) holds every request
to it and answers with its schemas. No test or check calls NodeMaven.

## Each deployment's own names (`api.ts`)

The real app and the sandbox may be connected to the same NodeMaven
account, so each names its key and its sub-users as its own, and the owner
can tell them apart in NodeMaven's dashboard:

| | Real app | Sandbox |
| --- | --- | --- |
| The app's key (`APP_KEY_NAME`) | `chief-of-staff` | `chief-of-staff-sandbox` |
| Each sub-user's name (`SUB_USER_PREFIX`, then 24 random characters) | `cos_…` | `cos_sbx_…` |

Both are written into the Worker when it is built, as
`define.COS_NODEMAVEN_KEY_NAME` and `define.COS_NODEMAVEN_SUBUSER_PREFIX`
in `shell/wrangler.jsonc` and `shell/wrangler.sandbox.jsonc`. The sandbox's
config is refused when either is missing or the real app's
(`src/release/sandbox-config.ts`). Below, "the app's key" is the
deployment's own key, under its own name. Each deployment revokes only the
key it minted, by the id it keeps, and forgets only its own records.

## Connect NodeMaven (`connect.ts`, `page.ts`)

`/chief-of-staff/admin/nodemaven`, owner only.

1. The card shows the vendor guide's action lines (sign up with an email
   address; buy the trial or a plan, in crypto; copy the API key from the
   account menu, Profile, API key; paste it and choose the state), the
   details collapsed with their "checked on" date and NodeMaven's pages.
2. The owner pastes their NodeMaven API key and taps **Connect NodeMaven**.
   The app uses it for one call, `POST /api-keys` with
   `{ name: APP_KEY_NAME, expires_at: null }` (`"chief-of-staff"`, the
   sandbox's `"chief-of-staff-sandbox"`), which mints the app's own
   key (`201 { id, secret, ... }`), and drops the owner's key. It is never
   stored, logged, echoed back or put in a problem. The vault must open
   before the call, and a key that cannot be kept is revoked again, so no
   minted key is left valid with nowhere to keep it.
3. With the app's key the card reads `GET /locations/regions/?country__code=in`
   and asks **Which state?** from NodeMaven's own list. The state is kept
   until the owner changes it on the card (Change); the app never changes
   it by itself.
4. Only the app's key (`{ id, secret }`) and the state (`{ code, name }`) go
   into the owner's vault (`store.ts`, `src/vault.ts`). D1 holds only whose
   vault that is (`nodemaven_connection`, migration 0025). No main proxy
   username or password is ever asked for or kept.

NodeMaven offers no OAuth and no way to limit what a key can do, so the
app's key has the account's full API access. It is the app's alone and can
be revoked without touching the owner's own key.

**Disconnect** (with a confirm) revokes the app's key at NodeMaven,
`DELETE /api-keys/{id}` with that key, and only then forgets the key, the
state and every sub-user record. A key NodeMaven answers 401 or 404 for is
already gone there and is forgotten too; any other failure keeps the
connection and says so, so the key is never left valid at NodeMaven while the
card says Disconnected. A 403 may mean the key is dead or that it may not
revoke itself, so the app reads `GET /account/` once with that key: refused
again (401 or 403), the key is dead and is forgotten too; answered, the key
is live, so the connection stays and the card says only that NodeMaven
refused to revoke the app's key, so it is still connected. Disconnect forgets the
sub-user records only; nothing is deleted at NodeMaven for them. **Connect a
different NodeMaven account** is Disconnect followed by Connect: in v1
everything tied to the old account is lost, its sub-users and their usage
included. Connect is refused as already connected only while the app's key is
in the vault; a connection row left without its key does not block it, and
the next Connect clears what is left.

## Every extra key on the account (AKS-182, `api.ts`, `connect.ts`, `page.ts`)

Anyone holding the owner's main key can mint sub-keys with the account's
full power (`POST /api-keys`), and NodeMaven's dashboard lists only the main
key. The app's own key is one of these sub-keys. So, whenever the card is
connected:

- **The list.** As the card opens it reads `GET /api-keys` with the app's key
  (`200 { results: [{ id, name, enabled, expires_at, created_at }] }`, no
  paging, no secret) and lists each key: its name, when it was made, its
  expiry if any, and Active, Expired or Revoked. The app's own is the one
  whose `id` is the app's key's id in the vault. A failed read says so in
  place with Try again; the rest of the card still shows.
- **Regenerate.** One line says that regenerating the main key in NodeMaven
  does not revoke these keys: in the owner's live sandbox test (2026-12-01),
  after Regenerate the card's live read with the app's key still worked.
- **Revoke every extra key** (with a confirm naming the consequence) sends
  `POST /api-keys/revoke-all` with the app's key (`200 { revoked }`). When
  NodeMaven refuses that key (401 or 403), the card asks for the owner's main
  key, which is used for that one call and dropped, as at Connect. Then the
  app's key is read once (`GET /account/`): refused (401 or 403), it is gone
  and the app forgets its key, state and sub-user records as Disconnect does,
  so the card shows Not connected and Connect works again; still accepted
  (a main key from another account, say), or not clearly answered (no reply,
  5xx, 429, an unreadable body), the connection stays and the card says so,
  so the key is never left valid while the card says Not connected.

## When NodeMaven can be used (`gate.ts`)

`readGate` reads the condition when it is needed, never on a timer. No
LinkedIn or portal browser starts, and none goes on to its next page load,
while it gives a stop:

| Stop | When | The card's one action |
| --- | --- | --- |
| `app_not_configured` | `VAULT_KEY` is not set | (the owner's one-time step) |
| `not_connected` | no account on the card | Connect NodeMaven |
| `no_state` | no state chosen | Use this state |
| `key_refused` | 401 or 403 on the app's key | Connect NodeMaven again |
| `traffic_out` | `GET /account/` says `traffic_limit_reached`, or no traffic left | Top up |
| `account_off` | `traffic_allowed` false for another reason, in NodeMaven's words | Open NodeMaven |
| `sub_users_off` | `POST /sub-users/` answers 400 "You don't have permission to create sub users" | Open NodeMaven |
| `no_answer` | NodeMaven did not answer, or answered with another error | Try again |

There is no fallback to Cloudflare's own addresses.

`openSession(deps, userId, ttlSeconds, now)` is what a sitting or an
application calls as its browser is about to start (T27, T29). It reads the
condition, makes the user's own sub-user on the connected account when they
have none (`POST /sub-users/`, a random name after the deployment's prefix,
`cos_` or the sandbox's `cos_sbx_`, and a random password, of NodeMaven's
9 to 100 letters, digits or underscores, kept in the owner's vault), and
builds a new session:

```
<sub-user>-country-in-region-<state>-sid-<13 characters>-ttl-<length>-filter-medium-norotate-true
```

at `gate.nodemaven.com:8080` with the sub-user's password (`session.ts`). No
city, so NodeMaven picks one in the state; the state is NodeMaven's own value
with an underscore for any space; the length is 60 seconds to 24 hours in
lowercase units. With `-norotate-true` NodeMaven never changes the session's
address and documents no limit on waiting for it to come back, so the
browser (T27, T29) waits at most its own minute, then ends that sitting or
pauses that application cleanly.

## The proxy cost (`cost.ts`)

Each user with a sub-user: their data this UTC month,
`GET /statistics/data/?proxy_username=<their sub-user>&start=01-mm-yyyy&end=<today>`
(`period=today` on the 1st, since a range must end after it starts), costed at
NodeMaven's pay-as-you-go price in `prices/nodemaven.json`, and the month's
total. NodeMaven's API gives no price for the account's own plan, so the card
names the price it uses and its source. The card says NodeMaven's figures
arrive several minutes late. A user's figure that cannot be read is shown as
such and left out of the total. Counting each session's bytes in the app,
for an account whose per-sub-user figures are missing, needs the browser
(T27, T29).

## Not documented by NodeMaven

- Whether a sub-key may revoke itself (`DELETE /api-keys/{id}` with that same
  key); the app holds no other key. A 403 there is told apart by one `GET /account/`.
- Whether a sub-key may call `POST /api-keys/revoke-all`, and its error
  statuses; the card treats 401 and 403 as a refusal and asks for the main key.
- Which field of a listed key says it is revoked; revoking is documented as a
  soft delete, and `enabled: false` is read as revoked.
- The status `POST /api-keys` answers for a key NodeMaven does not accept;
  `GET /users/me` documents 403. The card treats 401 and 403 as that.
- Whether a GB in NodeMaven's price is 1000³ or 1024³ bytes; the cost uses
  1000³, so it is never under-counted.
- Whether sub-user names are unique across NodeMaven or per account; the
  app's are random, so a second account can never already hold one.
