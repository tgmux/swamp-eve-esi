import { assert, assertEquals, assertRejects } from "jsr:@std/assert@1.0.19";
import { createModelTestContext } from "jsr:@swamp-club/swamp-testing@0.20261209.87";
import { behavior, GlobalArgsSchema } from "./eve_esi.ts";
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
} from "./_lib/fake_sso_test_util.ts";

const ESI = "https://esi.evetech.net";
const CHAR = 2112000001;
const NOTIFICATIONS = "esi-characters.read_notifications.v1";

const globalArgs = GlobalArgsSchema.parse({
  userAgent: "eve-esi-test/1.0 (+https://example.org/test)",
  minIntervalMs: 50,
  clientId: CLIENT_ID,
  callbackUrl: "http://localhost:8080/callback",
});

/** Record deleteResource calls (the pinned test context has no getDeletedResources). */
function withDeletes<C extends object>(context: C) {
  const deleted: string[] = [];
  return {
    ctx: {
      ...context,
      deleteResource: (name: string) => {
        deleted.push(name);
        return Promise.resolve();
      },
    },
    deleted,
  };
}

const inAnHour = () => new Date(Date.now() + 3_600_000).toUTCString();

function storedToken(overrides: Record<string, unknown> = {}) {
  return {
    characterId: CHAR,
    characterName: "Test Pilot",
    owner: "owner-hash-1",
    clientId: CLIENT_ID,
    scopes: [NOTIFICATIONS, "esi-corporations.read_structures.v1"],
    refreshToken: "refresh-1",
    accessToken: "access-1",
    accessValidUntil: new Date(Date.now() + 15 * 60_000).toISOString(),
    loggedInAt: "2026-12-13T10:00:00.000Z",
    refreshedAt: "2026-12-13T10:00:00.000Z",
    ...overrides,
  };
}

const notificationArgs = {
  method: "GET" as const,
  path: `/characters/${CHAR}/notifications`,
  query: {},
  allPages: false,
  maxPages: 50,
  label: "notifications",
  characterId: CHAR,
  scopes: [NOTIFICATIONS],
};

Deno.test("ssoLogin stores state and verifier and builds the authorize URL", async () => {
  const sso = routedFetch({ [`GET ${METADATA_URL}`]: () => json(metadata) });
  const { context, getWrittenResources } = createModelTestContext({
    globalArgs,
  });
  await behavior.methods.ssoLogin.execute(
    { scopes: [NOTIFICATIONS, NOTIFICATIONS], _fetch: sso.fetch },
    context,
  );
  const [w] = getWrittenResources();
  assertEquals(w.specName, "ssoLogin");
  assertEquals(w.name, "sso-login");
  assertEquals(w.data.scopes, [NOTIFICATIONS]);
  const url = new URL(w.data.authorizeUrl as string);
  assertEquals(url.searchParams.get("state"), w.data.state);
  assertEquals(
    url.searchParams.get("redirect_uri"),
    "http://localhost:8080/callback",
  );
  assert((w.data.codeVerifier as string).length >= 43);
  assert(
    !(w.data.authorizeUrl as string).includes(w.data.codeVerifier as string),
  );
});

Deno.test("ssoLogin needs clientId and callbackUrl", async () => {
  for (
    const [args, message] of [
      [{ ...globalArgs, clientId: undefined }, "clientId"],
      [{ ...globalArgs, callbackUrl: undefined }, "callbackUrl"],
    ] as const
  ) {
    const { context } = createModelTestContext({ globalArgs: args });
    await assertRejects(
      () =>
        behavior.methods.ssoLogin.execute(
          { scopes: [NOTIFICATIONS], _fetch: routedFetch({}).fetch },
          context,
        ),
      Error,
      message,
    );
  }
});

function pendingLogin(overrides: Record<string, unknown> = {}) {
  return {
    state: "the-state",
    codeVerifier: "the-verifier",
    clientId: CLIENT_ID,
    callbackUrl: "http://localhost:8080/callback",
    scopes: [NOTIFICATIONS],
    authorizeUrl: `${SSO}/v2/oauth/authorize?state=the-state`,
    createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 600_000).toISOString(),
    ...overrides,
  };
}

Deno.test("ssoComplete exchanges the code, verifies the token and stores it", async () => {
  const keys = await fakeKeys();
  const access = await signToken(keys, claims());
  const sso = routedFetch({
    [`GET ${METADATA_URL}`]: () => json(metadata),
    [`GET ${SSO}/oauth/jwks`]: () => json(keys.jwks),
    [`POST ${SSO}/v2/oauth/token`]: () =>
      json({
        access_token: access,
        expires_in: 1199,
        token_type: "Bearer",
        refresh_token: "refresh-new",
      }),
  });
  const { context, getWrittenResources } = createModelTestContext({
    globalArgs,
    storedResources: { "sso-login": pendingLogin() },
  });
  const { ctx, deleted } = withDeletes(context);
  await behavior.methods.ssoComplete.execute(
    {
      redirectUrl:
        "http://localhost:8080/callback?code=the-code&state=the-state",
      _fetch: sso.fetch,
    },
    ctx,
  );
  const form = new URLSearchParams(sso.seen[1].body ?? "");
  assertEquals(form.get("code"), "the-code");
  assertEquals(form.get("code_verifier"), "the-verifier");
  const [w] = getWrittenResources();
  assertEquals(w.specName, "ssoToken");
  assertEquals(w.name, `sso-${CHAR}`);
  assertEquals(w.data.refreshToken, "refresh-new");
  assertEquals(w.data.characterName, "Test Pilot");
  assertEquals(deleted, ["sso-login"]);
});

Deno.test("ssoComplete refuses a wrong state, an expired login and an SSO error", async () => {
  const cases: Array<[Record<string, unknown>, string, string]> = [
    [pendingLogin(), "?code=c&state=forged", "state does not match"],
    [
      pendingLogin({ expiresAt: new Date(Date.now() - 1000).toISOString() }),
      "?code=c&state=the-state",
      "expired",
    ],
    [pendingLogin(), "?error=access_denied&state=the-state", "access_denied"],
  ];
  for (const [pending, query, message] of cases) {
    const sso = routedFetch({});
    const { context } = createModelTestContext({
      globalArgs,
      storedResources: { "sso-login": pending },
    });
    await assertRejects(
      () =>
        behavior.methods.ssoComplete.execute(
          {
            redirectUrl: `http://localhost:8080/callback${query}`,
            _fetch: sso.fetch,
          },
          context,
        ),
      Error,
      message,
    );
    assertEquals(sso.seen.length, 0);
  }
});

Deno.test("request with characterId sends the stored access token", async () => {
  const net = routedFetch({
    [`GET ${ESI}/characters/${CHAR}/notifications`]: () =>
      json([{ notification_id: 1, type: "StructureUnderAttack" }], 200, {
        "Expires": inAnHour(),
      }),
  });
  const { context, getWrittenResources } = createModelTestContext({
    globalArgs,
    storedResources: { [`sso-${CHAR}`]: storedToken() },
  });
  await behavior.methods.request.execute(
    { ...notificationArgs, _fetch: net.fetch },
    context,
  );
  assertEquals(net.seen.length, 1);
  assertEquals(net.seen[0].headers.get("Authorization"), "Bearer access-1");
  const [w] = getWrittenResources();
  assertEquals(w.data.characterId, CHAR);
});

Deno.test("an expiring access token is refreshed and the rotated refresh token stored first", async () => {
  const keys = await fakeKeys();
  const access = await signToken(keys, claims());
  const net = routedFetch({
    [`GET ${METADATA_URL}`]: () => json(metadata),
    [`GET ${SSO}/oauth/jwks`]: () => json(keys.jwks),
    [`POST ${SSO}/v2/oauth/token`]: () =>
      json({
        access_token: access,
        expires_in: 1199,
        token_type: "Bearer",
        refresh_token: "refresh-2",
      }),
    // ESI fails afterwards: the new refresh token must already be stored.
    [`GET ${ESI}/characters/${CHAR}/notifications`]: () =>
      json({ error: "forbidden" }, 403),
  });
  const { context, getWrittenResources } = createModelTestContext({
    globalArgs,
    storedResources: {
      [`sso-${CHAR}`]: storedToken({
        accessValidUntil: new Date(Date.now() + 30_000).toISOString(),
      }),
    },
  });
  await assertRejects(
    () =>
      behavior.methods.request.execute(
        { ...notificationArgs, _fetch: net.fetch },
        context,
      ),
    Error,
    "403",
  );
  const form = new URLSearchParams(
    net.seen.find((s) => s.method === "POST")?.body ?? "",
  );
  assertEquals(form.get("refresh_token"), "refresh-1");
  const [w] = getWrittenResources();
  assertEquals(w.specName, "ssoToken");
  assertEquals(w.data.refreshToken, "refresh-2");
  assertEquals(w.data.accessToken, access);
  const esiCall = net.seen.find((s) => s.url.startsWith(ESI));
  assertEquals(esiCall?.headers.get("Authorization"), `Bearer ${access}`);
});

Deno.test("a missing scope fails before anything is sent", async () => {
  const net = routedFetch({});
  const { context } = createModelTestContext({
    globalArgs,
    storedResources: {
      [`sso-${CHAR}`]: storedToken({ scopes: [NOTIFICATIONS] }),
    },
  });
  await assertRejects(
    () =>
      behavior.methods.request.execute(
        {
          ...notificationArgs,
          path: "/corporations/98000001/structures",
          scopes: ["esi-corporations.read_structures.v1"],
          _fetch: net.fetch,
        },
        context,
      ),
    Error,
    "lacks scope",
  );
  assertEquals(net.seen.length, 0);
});

Deno.test("request with characterId and no stored token says to log in", async () => {
  const { context } = createModelTestContext({ globalArgs });
  await assertRejects(
    () =>
      behavior.methods.request.execute(
        { ...notificationArgs, _fetch: routedFetch({}).fetch },
        context,
      ),
    Error,
    "ssoLogin",
  );
});

Deno.test("a stored public copy is not reused for an authenticated request", async () => {
  const net = routedFetch({
    [`GET ${ESI}/characters/${CHAR}/notifications`]: () =>
      json([], 200, { "Expires": inAnHour() }),
  });
  const { context } = createModelTestContext({
    globalArgs,
    storedResources: {
      [`sso-${CHAR}`]: storedToken(),
      "request-notifications": {
        method: "GET",
        characterId: null,
        path: `/characters/${CHAR}/notifications`,
        query: {},
        url: `${ESI}/characters/${CHAR}/notifications`,
        allPages: false,
        status: 200,
        pages: null,
        fetchedPages: 1,
        truncated: false,
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
        etag: '"e1"',
        compatibilityDate: "2026-11-19",
        tenant: "tranquility",
        language: "en",
        source: "esi",
        fetchedAt: new Date().toISOString(),
        data: [],
      },
    },
  });
  await behavior.methods.request.execute(
    { ...notificationArgs, _fetch: net.fetch },
    context,
  );
  assertEquals(net.seen.length, 1);
  // Not revalidated with the other copy's ETag either.
  assertEquals(net.seen[0].headers.get("If-None-Match"), null);
});

Deno.test("ssoRevoke revokes the refresh token and deletes the stored tokens", async () => {
  const net = routedFetch({
    [`GET ${METADATA_URL}`]: () => json(metadata),
    [`POST ${SSO}/v2/oauth/revoke`]: () => new Response(null, { status: 200 }),
  });
  const { context } = createModelTestContext({
    globalArgs,
    storedResources: { [`sso-${CHAR}`]: storedToken() },
  });
  const { ctx, deleted } = withDeletes(context);
  await behavior.methods.ssoRevoke.execute(
    { characterId: CHAR, _fetch: net.fetch },
    ctx,
  );
  assertEquals(
    new URLSearchParams(net.seen[1].body ?? "").get("token"),
    "refresh-1",
  );
  assertEquals(deleted, [`sso-${CHAR}`]);
});

Deno.test("ssoRevoke deletes a token the SSO no longer accepts", async () => {
  const net = routedFetch({
    [`GET ${METADATA_URL}`]: () => json(metadata),
    [`POST ${SSO}/v2/oauth/revoke`]: () =>
      json({ error: "invalid_grant", error_description: "expired" }, 400),
  });
  const { context } = createModelTestContext({
    globalArgs,
    storedResources: { [`sso-${CHAR}`]: storedToken() },
  });
  const { ctx, deleted } = withDeletes(context);
  await behavior.methods.ssoRevoke.execute(
    { characterId: CHAR, _fetch: net.fetch },
    ctx,
  );
  assertEquals(deleted, [`sso-${CHAR}`]);
});

Deno.test("ssoRevoke keeps the token when the SSO fails otherwise", async () => {
  const net = routedFetch({
    [`GET ${METADATA_URL}`]: () => json(metadata),
    [`POST ${SSO}/v2/oauth/revoke`]: () => json({ error: "server_error" }, 500),
  });
  const { context } = createModelTestContext({
    globalArgs,
    storedResources: { [`sso-${CHAR}`]: storedToken() },
  });
  const { ctx, deleted } = withDeletes(context);
  await assertRejects(
    () =>
      behavior.methods.ssoRevoke.execute(
        { characterId: CHAR, _fetch: net.fetch },
        ctx,
      ),
    Error,
    "500",
  );
  assertEquals(deleted, []);
});
