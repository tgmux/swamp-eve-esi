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
under `data`.

## How it works

The behavior follows CCP's ESI guidelines
(https://developers.eveonline.com/docs/services/esi/best-practices/):

- **Compatibility date.** Every request sends `X-Compatibility-Date` (default
  `2026-11-19`, the newest when this version was written). It pins response
  shapes. The 2026-11-19 date removed the static `/universe/*` routes (types,
  systems, regions, ...); take those from the SDE.
- **Caching.** A GET result is stored with ESI's `Expires` and `ETag`. Running a
  method again before `Expires` reuses the stored copy without contacting ESI
  (`source: stored`); after it, the request carries `If-None-Match` and a 304
  keeps the stored data (`source: not-modified`). Killmails never change and are
  never refetched.
- **Spacing and limits.** Requests are at least `minIntervalMs` apart (default
  100, floor 50). ESI's error limit (100 error responses per minute per IP, then
  HTTP 420 on every route) is shared with everything behind your IP, so the
  behavior pauses when `X-Esi-Error-Limit-Remain` reaches `errorLimitFloor`
  (default 50). HTTP 420 and 429 pause for at least 60 s, or `Retry-After` if
  longer. 5xx responses are retried twice with backoff.
- **Holds.** A pause longer than `maxWaitSeconds` (default 120) fails the run
  and records an `esi-hold` resource. Every `eve-esi` behavior in the repository
  sends nothing until that hold has passed.
- **Bulk lookups.** ESI fails a whole names or affiliation batch when one id is
  invalid. The behavior splits a rejected batch in halves until the bad ids are
  isolated (listed as `unresolved` / `rejected`), and gives up after 20 rejected
  requests to protect the error budget.
- **Partial results.** A method that makes several requests stores nothing
  unless all of them succeed.

Global arguments: `userAgent` (required), `compatibilityDate`, `baseUrl`,
`tenant` (`tranquility` or `singularity`), `language`, `minIntervalMs`,
`errorLimitFloor`, `maxWaitSeconds`.

## License

MIT; see LICENSE.
