# To do

## EVE SSO (authenticated routes)

Done in 2026.12.13.1: `ssoLogin`, `ssoComplete`, `ssoRevoke`, and `request` with
`characterId`. Still to do:

- Test a real login against Tranquility (needs a registered application). In
  particular whether the SSO rotates the refresh token on every refresh, and
  whether a confidential client may send `code_verifier` with Basic
  authentication (it does here).
- Methods for the common authenticated routes (notifications, corporation
  structures, starbases, customs offices, skyhooks, sovereignty hubs), each with
  its scope listed, paging, and the corporation role it needs. `ansiblexScan`
  (2026.12.18.1) is the first. Check against Tranquility whether ESI's structure
  search caps its results (until then a count that is a multiple of 500 marks
  the scan incomplete), and whether it accepts the search text with spaces sent
  as %20.
- `ansiblexScan`: store what was looked up so far when a hold stops a scan
  part-way (now nothing is stored, and the next run repeats the lookups).
- SSO: keep only the current `ssoToken` version (garbageCollection 2 keeps the
  previous refresh token), revoke the old refresh token on re-login or rotation,
  and check that deleting the resource removes its vault secrets.
- A login that listens on a localhost callback, so the URL needn't be copied.
- Check the SSO metadata URL for Singularity before documenting it.

## Known limits (from the 2026-12-11 independent review)

- Holds are read only when a run starts, and request spacing is per run:
  `eve-esi` behaviors running in parallel do not coordinate.
- If the cross-behavior hold query fails, a run logs a warning and goes on with
  its own hold only.
- `storeAll` writes results one by one: a storage failure part-way through can
  leave some of a method's results stored.

## Other ideas

- Caching for `request` with `allPages`.
- A report that summarizes stored killmails or sovereignty changes.
- Warn when ESI lists a compatibility date newer than the configured one.
