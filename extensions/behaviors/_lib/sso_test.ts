import { assert, assertEquals, assertRejects } from "jsr:@std/assert@1.0.19";
import { base64url, newPkce, SsoClient, SsoError } from "./sso.ts";
import {
  claims,
  CLIENT_ID,
  fakeKeys,
  json,
  metadata,
  METADATA_URL,
  routedFetch,
  signToken,
  SSO,
} from "./fake_sso_test_util.ts";

const UA = "eve-esi-test/1.0 (+https://example.org/test)";

function client(
  fetchFn: typeof fetch,
  extra: { clientSecret?: string } = {},
) {
  return new SsoClient({
    userAgent: UA,
    clientId: CLIENT_ID,
    fetch: fetchFn,
    ...extra,
  });
}

Deno.test("PKCE challenge is the unpadded base64url SHA-256 of the verifier", async () => {
  const { verifier, challenge } = await newPkce();
  assertEquals(verifier.length, 43);
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(verifier),
  );
  assertEquals(challenge, base64url(new Uint8Array(digest)));
  assert(!challenge.includes("="));
});

Deno.test("authorizeUrl uses the metadata endpoint and asks for PKCE S256", async () => {
  const sso = routedFetch({ [`GET ${METADATA_URL}`]: () => json(metadata) });
  const url = new URL(
    await client(sso.fetch).authorizeUrl({
      callbackUrl: "http://localhost:8080/callback",
      scopes: ["esi-a.v1", "esi-b.v1"],
      state: "st",
      codeChallenge: "ch",
    }),
  );
  assertEquals(url.origin + url.pathname, `${SSO}/v2/oauth/authorize`);
  assertEquals(url.searchParams.get("response_type"), "code");
  assertEquals(url.searchParams.get("client_id"), CLIENT_ID);
  assertEquals(url.searchParams.get("scope"), "esi-a.v1 esi-b.v1");
  assertEquals(url.searchParams.get("code_challenge_method"), "S256");
  assertEquals(url.searchParams.get("state"), "st");
  assertEquals(sso.seen[0].headers.get("User-Agent"), UA);
});

Deno.test("verify accepts RS256 and ES256 tokens and reads the claims", async () => {
  const keys = await fakeKeys();
  const sso = routedFetch({
    [`GET ${METADATA_URL}`]: () => json(metadata),
    [`GET ${SSO}/oauth/jwks`]: () => json(keys.jwks),
  });
  const c = client(sso.fetch);
  for (const alg of ["RS256", "ES256"] as const) {
    const got = await c.verify(await signToken(keys, claims(), { alg }));
    assertEquals(got.characterId, 2112000001);
    assertEquals(got.characterName, "Test Pilot");
    assertEquals(got.owner, "owner-hash-1");
    assertEquals(got.scopes.length, 2);
  }
  // Metadata and keys are fetched once per client.
  assertEquals(sso.seen.length, 2);
});

Deno.test("verify reads a single scope sent as a string", async () => {
  const keys = await fakeKeys();
  const sso = routedFetch({
    [`GET ${METADATA_URL}`]: () => json(metadata),
    [`GET ${SSO}/oauth/jwks`]: () => json(keys.jwks),
  });
  const got = await client(sso.fetch).verify(
    await signToken(
      keys,
      claims({ scp: "esi-characters.read_notifications.v1" }),
    ),
  );
  assertEquals(got.scopes, ["esi-characters.read_notifications.v1"]);
});

Deno.test("verify rejects bad tokens", async () => {
  const keys = await fakeKeys();
  const other = await fakeKeys();
  const sso = routedFetch({
    [`GET ${METADATA_URL}`]: () => json(metadata),
    [`GET ${SSO}/oauth/jwks`]: () => json(keys.jwks),
  });
  const c = client(sso.fetch);
  const cases: Array<[string, Promise<string>, RegExp]> = [
    [
      "signed by another key",
      signToken(keys, claims(), { key: other.rsa.privateKey }),
      /signature/,
    ],
    [
      "wrong audience",
      signToken(keys, claims({ aud: ["someone-else", "EVE Online"] })),
      /audience/,
    ],
    [
      "no EVE Online audience",
      signToken(keys, claims({ aud: CLIENT_ID })),
      /audience/,
    ],
    [
      "wrong issuer",
      signToken(keys, claims({ iss: "https://evil.example" })),
      /issuer/,
    ],
    [
      "expired",
      signToken(keys, claims({ exp: Math.floor(Date.now() / 1000) - 120 })),
      /expired/,
    ],
    [
      "not a character",
      signToken(keys, claims({ sub: "CORPORATION:EVE:1" })),
      /subject/,
    ],
  ];
  for (const [name, token, pattern] of cases) {
    await assertRejects(
      async () => await c.verify(await token),
      SsoError,
      undefined,
      name,
    ).then((err) =>
      assert(pattern.test(err.message), `${name}: ${err.message}`)
    );
  }
  const unsigned = `${base64url(new TextEncoder().encode('{"alg":"none"}'))}.${
    base64url(new TextEncoder().encode(JSON.stringify(claims())))
  }.`;
  await assertRejects(() => c.verify(unsigned), SsoError, "algorithm");
});

Deno.test("an unknown key id reloads the JWKS once, then fails", async () => {
  const keys = await fakeKeys();
  const sso = routedFetch({
    [`GET ${METADATA_URL}`]: () => json(metadata),
    [`GET ${SSO}/oauth/jwks`]: () => json(keys.jwks),
  });
  await assertRejects(
    async () =>
      await client(sso.fetch).verify(
        await signToken(keys, claims(), { kid: "rotated-key" }),
      ),
    SsoError,
    "no SSO signing key",
  );
  assertEquals(sso.seen.filter((s) => s.url.endsWith("/jwks")).length, 2);
});

Deno.test("a public client sends client_id and the PKCE verifier, no secret", async () => {
  const sso = routedFetch({
    [`GET ${METADATA_URL}`]: () => json(metadata),
    [`POST ${SSO}/v2/oauth/token`]: () =>
      json({
        access_token: "a",
        expires_in: 1199,
        token_type: "Bearer",
        refresh_token: "r",
      }),
  });
  await client(sso.fetch).exchangeCode("the-code", "the-verifier");
  const req = sso.seen[1];
  const form = new URLSearchParams(req.body ?? "");
  assertEquals(form.get("grant_type"), "authorization_code");
  assertEquals(form.get("code"), "the-code");
  assertEquals(form.get("code_verifier"), "the-verifier");
  assertEquals(form.get("client_id"), CLIENT_ID);
  assertEquals(req.headers.get("Authorization"), null);
  assertEquals(
    req.headers.get("Content-Type"),
    "application/x-www-form-urlencoded",
  );
});

Deno.test("a confidential client authenticates with Basic", async () => {
  const sso = routedFetch({
    [`GET ${METADATA_URL}`]: () => json(metadata),
    [`POST ${SSO}/v2/oauth/token`]: () =>
      json({ access_token: "a", expires_in: 1199, token_type: "Bearer" }),
  });
  await client(sso.fetch, { clientSecret: "s3cret" }).refresh("old-refresh");
  const req = sso.seen[1];
  const form = new URLSearchParams(req.body ?? "");
  assertEquals(form.get("grant_type"), "refresh_token");
  assertEquals(form.get("refresh_token"), "old-refresh");
  assertEquals(form.get("client_id"), null);
  assertEquals(
    req.headers.get("Authorization"),
    `Basic ${btoa(`${CLIENT_ID}:s3cret`)}`,
  );
});

Deno.test("invalid_grant on refresh says to log in again", async () => {
  const sso = routedFetch({
    [`GET ${METADATA_URL}`]: () => json(metadata),
    [`POST ${SSO}/v2/oauth/token`]: () =>
      json(
        { error: "invalid_grant", error_description: "Invalid refresh token" },
        400,
      ),
  });
  const err = await assertRejects(
    () => client(sso.fetch).refresh("revoked"),
    SsoError,
    "log in again",
  );
  assertEquals(err.oauthError, "invalid_grant");
  assertEquals(err.status, 400);
});

Deno.test("token requests are not retried; metadata is retried once on 5xx", async () => {
  const sso = routedFetch({
    [`GET ${METADATA_URL}`]: [
      () => new Response("down", { status: 503 }),
      () => json(metadata),
    ],
    [`POST ${SSO}/v2/oauth/token`]: () => new Response("oops", { status: 502 }),
  });
  await assertRejects(
    () => client(sso.fetch).refresh("r"),
    SsoError,
    "HTTP 502",
  );
  assertEquals(sso.seen.map((s) => s.method), ["GET", "GET", "POST"]);
});

Deno.test("metadata pointing tokens off the SSO host is refused", async () => {
  const sso = routedFetch({
    [`GET ${METADATA_URL}`]: () =>
      json({ ...metadata, token_endpoint: "https://evil.example/token" }),
  });
  await assertRejects(
    () => client(sso.fetch).refresh("r"),
    SsoError,
    "token_endpoint",
  );
  assertEquals(sso.seen.length, 1);
});

Deno.test("revoke posts the refresh token to the revocation endpoint", async () => {
  const sso = routedFetch({
    [`GET ${METADATA_URL}`]: () => json(metadata),
    [`POST ${SSO}/v2/oauth/revoke`]: () => new Response(null, { status: 200 }),
  });
  await client(sso.fetch).revoke("r-token");
  const form = new URLSearchParams(sso.seen[1].body ?? "");
  assertEquals(form.get("token"), "r-token");
  assertEquals(form.get("token_type_hint"), "refresh_token");
});
