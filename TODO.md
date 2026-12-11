# To do

## EVE SSO (authenticated routes)

Most of ESI needs an EVE SSO access token: assets, wallet, notifications,
corporation structures, sovereignty hubs, mail, fittings, contacts and so on.
Version 2026.12.11.1 covers public routes only.

What it needs:

- An application registered at https://developers.eveonline.com/ (client id,
  secret, callback URL, scopes). Verify the current SSO docs first:
  https://developers.eveonline.com/docs/services/sso/
- A one-time authorization (OAuth 2.0 authorization code with PKCE) per
  character, giving a refresh token. Probably a `login` method that prints the
  authorize URL and accepts the returned code, or a helper outside swamp.
- The refresh token and client secret kept in a swamp vault, referenced from
  global arguments with `vault.get(...)` and marked `sensitive`. Refresh tokens
  rotate: the new one must be written back to the vault on every refresh.
- Access tokens (JWT, ~20 min) cached in memory per run; validate the JWT
  (issuer, audience, expiry, signature from the SSO JWKS) and read the character
  id from `sub`.
- `Authorization: Bearer` on requests, and separate cache entries per character
  (authenticated responses must not be reused across characters).
- Methods for the common character and corporation routes, and `request`
  accepting authenticated paths.
- Per-route scopes checked before calling, so a missing scope fails without
  spending ESI error budget.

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
