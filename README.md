# @telecommuting/eve-esi

A swamp behavior for the public routes of EVE Online's ESI API
(`https://esi.evetech.net`). Each method fetches one kind of game data and
stores it as versioned swamp data, so workflows and CEL expressions can use it:
character, corporation and alliance details with their histories, bulk id ↔ name
lookups, character affiliations, killmails, sovereignty, per-system kills and
jumps, regional market history, and route planning. A generic `request` method
reaches any other public route.

No login is needed. Authenticated (EVE SSO) routes are not supported yet; see
`TODO.md` in the source repository.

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

| Method           | ESI route(s)                                           | Stored as                                  |
| ---------------- | ------------------------------------------------------ | ------------------------------------------ |
| `status`         | `GET /status`                                          | `status`                                   |
| `character`      | `GET /characters/{id}`, `.../corporationhistory`       | `character-<id>`, `corphistory-<id>`       |
| `corporation`    | `GET /corporations/{id}`, `.../alliancehistory`        | `corporation-<id>`, `alliancehistory-<id>` |
| `alliance`       | `GET /alliances/{id}`, `.../corporations`              | `alliance-<id>`, `alliancecorps-<id>`      |
| `killmail`       | `GET /killmails/{id}/{hash}`                           | `killmail-<id>`                            |
| `resolveNames`   | `POST /universe/names` (batches of 1000)               | `names-<label>`                            |
| `resolveIds`     | `POST /universe/ids` (batches of 500)                  | `ids-<label>`                              |
| `affiliations`   | `POST /characters/affiliation` (batches of 1000)       | `affiliations-<label>`                     |
| `sovereignty`    | `GET /sovereignty/systems`, `/sovereignty/campaigns`   | `sov-systems`, `sov-campaigns`             |
| `systemActivity` | `GET /universe/system_kills`, `/universe/system_jumps` | `system-kills`, `system-jumps`             |
| `marketHistory`  | `GET /markets/{region}/history?type_id=`               | `market-history-<region>-<type>`           |
| `route`          | `POST /route/{origin}/{destination}`                   | `route-<origin>-<destination>`             |
| `request`        | any public route, optionally all pages                 | `request-<label>`                          |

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
`errorLimitFloor`, `maxWaitSeconds`.

## License

MIT; see LICENSE.
