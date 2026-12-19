# @telecommuting/eve-esi

A swamp behavior for the public routes of EVE Online's ESI API
(`https://esi.evetech.net`). Each method fetches one kind of game data and
stores it as versioned swamp data, so workflows and CEL expressions can use it:
character, corporation and alliance details with their histories, bulk id ↔ name
lookups, character affiliations, killmails, sovereignty, per-system kills and
jumps, regional market history, and route planning. A generic `request` method
reaches any other route.

Public routes need no login. Authenticated routes (notifications, corporation
structures, assets, ...) need an EVE SSO login per character; see
[Authenticated routes](#authenticated-routes-eve-sso).

## Installation

```sh
swamp extension pull @telecommuting/eve-esi
```

## Usage

Create a behavior. ESI asks every client for a User-Agent that names the app and
gives contact details (an email address or project URL):

```sh
swamp behavior create @telecommuting/eve-esi esi \
  --global-arg 'userAgent=my-app/1.0 (you@example.com; +https://example.com/my-app)'
```

Then run methods:

```sh
swamp behavior run esi status
swamp behavior run esi corporation --input corporationId=109299958   # C C P
swamp behavior run esi killmail --input killmailId=128000000 --input killmailHash=<40-hex hash>
swamp behavior run esi route --input origin=30000142 --input destination=30002187 --input preference=Safer
swamp behavior run esi resolveIds --input-file names.json   # {"names": ["Jita", "Tritanium"]}
swamp behavior run esi request --input path=/incursions --input label=incursions
```

Read results with CEL, for example in a workflow step:

```yaml
members: ${{ data.latest("esi", "corporation-109299958").attributes.data.member_count }}
```

| Method           | ESI route(s)                                                                       | Stored as                                  |
| ---------------- | ---------------------------------------------------------------------------------- | ------------------------------------------ |
| `status`         | `GET /status`                                                                      | `status`                                   |
| `character`      | `GET /characters/{id}`, `.../corporationhistory`                                   | `character-<id>`, `corphistory-<id>`       |
| `corporation`    | `GET /corporations/{id}`, `.../alliancehistory`                                    | `corporation-<id>`, `alliancehistory-<id>` |
| `alliance`       | `GET /alliances/{id}`, `.../corporations`                                          | `alliance-<id>`, `alliancecorps-<id>`      |
| `killmail`       | `GET /killmails/{id}/{hash}`                                                       | `killmail-<id>`                            |
| `resolveNames`   | `POST /universe/names` (batches of 1000)                                           | `names-<label>`                            |
| `resolveIds`     | `POST /universe/ids` (batches of 500)                                              | `ids-<label>`                              |
| `affiliations`   | `POST /characters/affiliation` (batches of 1000)                                   | `affiliations-<label>`                     |
| `sovereignty`    | `GET /sovereignty/systems`, `/sovereignty/campaigns`                               | `sov-systems`, `sov-campaigns`             |
| `systemActivity` | `GET /universe/system_kills`, `/universe/system_jumps`                             | `system-kills`, `system-jumps`             |
| `marketHistory`  | `GET /markets/{region}/history?type_id=`                                           | `market-history-<region>-<type>`           |
| `route`          | `POST /route/{origin}/{destination}`                                               | `route-<origin>-<destination>`             |
| `request`        | any public route, optionally all pages                                             | `request-<label>`                          |
| `ansiblexScan`   | structure search as a character, `/universe/structures/{id}`, `POST /universe/ids` | `ansiblex-<characterId>`                   |

GET results are stored in an envelope: `url`, `fetchedAt`, `expiresAt`, `etag`,
`compatibilityDate`, `tenant`, `language`, `source` and the response itself
under `data`. `route` takes an optional `label` (stored as `route-<label>`) to
keep variants of the same trip apart.

## How it works

The behavior follows CCP's ESI guidelines
(https://developers.eveonline.com/docs/services/esi/best-practices/):

- **Compatibility date.** Every request sends `X-Compatibility-Date` (default
  `2026-11-19`, the newest when this version was written). It pins response
  shapes. The 2026-11-19 date removed the static `/universe/*` routes (types,
  systems, regions, ...); take those from the SDE.
- **Caching.** A GET result is stored with ESI's `ETag` and its expiry, measured
  on the local clock from ESI's `Expires` minus `Date` (so clock skew does not
  matter). Running a method again before the expiry sends nothing and writes
  nothing: the run reports no new data and `data.latest(...)` still returns the
  stored copy. After it, the request carries `If-None-Match`, and a 304 stores
  the same data with a new expiry (`source: not-modified`). Killmails never
  change and are never refetched. `request` caches single-page GETs the same
  way; `allPages` fetches and POSTs are not cached.
- **Retention.** Each result keeps its last 10 versions; `system-kills` and
  `system-jumps` keep 336 (two weeks of hourly snapshots, which ESI does not
  keep) and `sov-systems` / `sov-campaigns` keep 48.
- **Spacing and limits.** Requests are at least `minIntervalMs` apart (default
  100, floor 50). ESI's error limit (100 error responses per minute per IP, then
  HTTP 420 on every route) is shared with everything behind your IP, so the
  behavior pauses when `X-Esi-Error-Limit-Remain` reaches `errorLimitFloor`
  (default 50) until the window resets. HTTP 420 and 429 pause for at least 60
  s, or longer if `Retry-After` (seconds or HTTP date) or the error window says
  so, and are retried once only if that pause fits in `maxWaitSeconds`. 5xx
  responses are retried twice with backoff.
- **Holds.** A pause still in force when a run ends, however it ends (success,
  error, abort), is recorded as an `esi-hold` resource. Runs of any `eve-esi`
  behavior in the repository read holds when they start and send nothing until
  the hold has passed (waiting it out if it ends within `maxWaitSeconds`). Holds
  are not seen by runs already in progress, and each behavior keeps its own
  request spacing, so avoid running several `eve-esi` behaviors in parallel.
- **Bulk lookups.** ESI fails a whole names or affiliation batch when one id is
  invalid. The behavior recognizes that answer by status and message, and splits
  the batch in halves to isolate the bad ids (listed as `unresolved` /
  `rejected`); when the first half of a rejected batch succeeds, the second is
  split without being sent. After 60 rejected requests it stops, keeps what it
  has, and lists the rest as `unprocessed`.
- **Partial results.** A method that makes several requests stores nothing
  unless all of them succeed. A `request` that pages refuses to mix pages from
  two ESI snapshots.

Global arguments: `userAgent` (required), `compatibilityDate`, `baseUrl`,
`tenant` (`tranquility` or `singularity`), `language`, `minIntervalMs`,
`errorLimitFloor`, `maxWaitSeconds`, and for SSO `clientId`, `clientSecret`,
`callbackUrl`, `ssoMetadataUrl`.

## Authenticated routes (EVE SSO)

1. **Register an application** at https://developers.eveonline.com/ with the
   scopes you need and a callback URL. Nothing has to listen on the callback
   URL: after login you copy the address the browser lands on. A localhost URL
   such as `http://localhost:8080/callback` works.
2. **Configure the behavior.** Put the client id in `clientId` and the callback
   URL in `callbackUrl`. The secret is optional: without it the behavior logs in
   as a public client with PKCE only; with it, keep it in a vault:

   ```sh
   swamp vault put default EVE_SSO_SECRET
   swamp behavior edit esi   # clientSecret: ${{ vault.get(default, EVE_SSO_SECRET) }}
   ```
3. **Log a character in.** `ssoLogin` stores a random state and a PKCE verifier
   and logs the URL to open:

   ```sh
   swamp behavior run esi ssoLogin --input-file scopes.json
   # {"scopes": ["esi-characters.read_notifications.v1", "esi-corporations.read_structures.v1"]}
   ```

   Open the URL, log in, pick the character and accept. The browser then lands
   on the callback URL; copy the whole address into `ssoComplete` within 15
   minutes:

   ```sh
   swamp behavior run esi ssoComplete --input 'redirectUrl=http://localhost:8080/callback?code=...&state=...'
   ```

   It checks the state, exchanges the code, verifies the access token (signature
   against the SSO's published keys, issuer, audience, expiry) and stores the
   tokens as `sso-<characterId>`. The refresh and access tokens are sensitive
   fields, so swamp keeps them in the vault, not in the data.
4. **Call routes as the character** with `request` and `characterId`. List the
   route's scopes in `scopes` so a missing scope fails before anything is sent
   (a refused request costs ESI error budget):

   ```sh
   swamp behavior run esi request --input path=/characters/2112000001/notifications \
     --input characterId=2112000001 --input-file notification-scopes.json --input label=notifications
   ```

   The access token (about 20 minutes) is reused while it has more than a minute
   left, then refreshed. The SSO may hand back a new refresh token with each
   refresh; it is stored before the access token is used, so a failure later in
   the run cannot lose it. Swamp runs one method of a behavior at a time, so two
   runs never refresh the same token at once. Responses are cached per character
   like public ones: a copy stored for another character (or without one) is
   never reused.
5. **Log out** with `ssoRevoke --input characterId=...`: it revokes the refresh
   token at the SSO and deletes `sso-<characterId>`.

### Ansiblex jump bridges

No public route lists jump bridges: a bridge's name ("FROM » TO - label") is
visible only to characters on its access list. `ansiblexScan` finds the bridges
one logged-in character can see:

```sh
swamp behavior run esi ansiblexScan --input characterId=2112000001
```

The character needs the scopes `esi-search.search_structures.v1` and
`esi-universe.read_structures.v1`. The scan works in three steps:

1. It searches structure names for `" » "` as the character. ESI's search needs
   at least 3 characters, so the spaces count.
2. It looks up each structure found. Ansiblexes (type 35841, or a "FROM » TO"
   name when ESI omits the type) go to `bridges`, anything else to
   `otherStructures`.
3. It resolves the destination names to system ids with `POST /universe/ids`
   (`resolveDestinations`, default on).

Each search result and structure is stored with its `Expires` and `ETag`. A scan
before they expire sends and stores nothing. After that, the scan revalidates
with `If-None-Match`.

The stored result is `ansiblex-<characterId>`:

- `bridges`: structure id, name, system, owner corporation, position,
  `fromSystemName`, `toSystemName`, `toSystemId` and `label`.
- `forbidden`: structures that answered 403, with when. Each 403 costs ESI error
  budget, so the scan stops sending lookups after `maxForbidden` of them
  (default 10), and asks again about a refused structure only after
  `forbiddenRecheckHours` (default 24).
- `missing`: structures that answered 404, i.e. gone.
- `unprocessed`: structures left once `maxStructures` lookups (default 500) or
  `maxForbidden` refusals were reached. Copies still before their `Expires` are
  reused and don't count, and the next run looks up the leftovers first, so a
  large network is covered over a few runs.
- `complete`: true only when nothing was refused or left unprocessed, the search
  count isn't a round number ESI might cap at (a multiple of 500), destination
  lookups worked, every bridge made it into `importText`, and the search didn't
  come back empty after a scan that had bridges (`allowEmpty` accepts that;
  until then every empty scan is incomplete). Only then does a bridge missing
  from the scan mean the bridge is gone; treat an incomplete scan as a partial
  list. `incomplete` says why. A character that can always see a structure it
  may not look up never gets a complete scan: import its scans as partial lists.
- `importText`: the bridge names, one per line: Ansiblexes by type, and bridges
  known only by name whose destination resolved to a system.

Corporation routes also need an in-game role on the character (for example
Station_Manager for `/corporations/{id}/structures`, Director for starbases and
customs offices); ESI answers 403 without it.

## License

MIT; see LICENSE.
