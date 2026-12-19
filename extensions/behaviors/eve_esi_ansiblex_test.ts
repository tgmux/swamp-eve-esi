import { assert, assertEquals, assertRejects } from "jsr:@std/assert@1.0.19";
import { createModelTestContext } from "jsr:@swamp-club/swamp-testing@0.20261209.87";
import {
  ANSIBLEX_SCOPES,
  behavior,
  GlobalArgsSchema,
  parseBridgeName,
} from "./eve_esi.ts";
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
const SEARCH = `${ESI}/characters/${CHAR}/search`;
const STRUCT = `${ESI}/universe/structures`;

const globalArgs = GlobalArgsSchema.parse({
  userAgent: "eve-esi-test/1.0 (+https://example.org/test)",
  minIntervalMs: 50,
  clientId: CLIENT_ID,
});

const inAnHour = () => new Date(Date.now() + 3_600_000).toUTCString();

function storedToken(scopes: string[] = ANSIBLEX_SCOPES) {
  return {
    characterId: CHAR,
    characterName: "Test Pilot",
    owner: "owner-hash-1",
    clientId: CLIENT_ID,
    scopes,
    refreshToken: "refresh-1",
    accessToken: "access-1",
    accessValidUntil: new Date(Date.now() + 15 * 60_000).toISOString(),
    loggedInAt: "2026-12-18T10:00:00.000Z",
    refreshedAt: "2026-12-18T10:00:00.000Z",
  };
}

const args = {
  characterId: CHAR,
  maxStructures: 500,
  maxForbidden: 10,
  resolveDestinations: true,
  forbiddenRecheckHours: 24,
  allowEmpty: false,
};

function bridgeBody(name: string, system: number, type = 35841) {
  return {
    name,
    owner_id: 98000001,
    solar_system_id: system,
    type_id: type,
    position: { x: 1, y: 2, z: 3 },
  };
}

/** A network answering the search with ids 1..3: two bridges and a citadel. */
function network() {
  return routedFetch({
    [`GET ${SEARCH}`]: () =>
      json({ structure: [3, 1, 2, 1] }, 200, {
        "Expires": inAnHour(),
        "ETag": '"search-1"',
      }),
    [`GET ${STRUCT}/1`]: () =>
      json(bridgeBody("1DQ1-A \u00bb 5-CQDA - Home", 30004759), 200, {
        "Expires": inAnHour(),
        "ETag": '"s1"',
      }),
    [`GET ${STRUCT}/2`]: () =>
      json(bridgeBody("5-CQDA \u00bb 1DQ1-A", 30004774), 200, {
        "Expires": inAnHour(),
        "ETag": '"s2"',
      }),
    [`GET ${STRUCT}/3`]: () =>
      json(bridgeBody("1DQ1-A \u00bb Keepstar", 30004759, 35834), 200, {
        "Expires": inAnHour(),
      }),
    [`POST ${ESI}/universe/ids`]: (req) => {
      assertEquals(JSON.parse(req.body ?? "[]").sort(), ["1DQ1-A", "5-CQDA"]);
      return json({
        systems: [
          { id: 30004774, name: "5-CQDA" },
          { id: 30004759, name: "1DQ1-A" },
        ],
      });
    },
  });
}

Deno.test("parseBridgeName splits FROM » TO - label", () => {
  assertEquals(parseBridgeName("3G-LFX \u00bb SAH-AD - 6 jumps to 4-h"), {
    from: "3G-LFX",
    to: "SAH-AD",
    label: "6 jumps to 4-h",
  });
  assertEquals(parseBridgeName("A \u00bb B"), {
    from: "A",
    to: "B",
    label: null,
  });
  assertEquals(parseBridgeName("Jita IV - Moon 4"), null);
});

Deno.test("ansiblexScan searches as the character and keeps only bridges", async () => {
  const net = network();
  const { context, getWrittenResources } = createModelTestContext({
    globalArgs,
    storedResources: { [`sso-${CHAR}`]: storedToken() },
  });
  await behavior.methods.ansiblexScan.execute(
    { ...args, _fetch: net.fetch },
    context,
  );
  const search = new URL(net.seen[0].url);
  assertEquals(search.searchParams.get("search"), " \u00bb ");
  assertEquals(search.searchParams.get("categories"), "structure");
  assert(net.seen[0].url.includes("search=%20%C2%BB%20"));
  for (const req of net.seen.filter((r) => r.method === "GET")) {
    assertEquals(req.headers.get("Authorization"), "Bearer access-1");
  }
  const [w] = getWrittenResources();
  assertEquals(w.specName, "ansiblex");
  assertEquals(w.name, `ansiblex-${CHAR}`);
  const data = w.data as Record<string, unknown> & {
    bridges: Array<Record<string, unknown>>;
    otherStructures: Array<Record<string, unknown>>;
  };
  assertEquals(
    (data.search as { structureIds: number[] }).structureIds,
    [1, 2, 3],
  );
  assertEquals(data.bridges.map((b) => b.structureId), [1, 2]);
  assertEquals(data.bridges.map((b) => b.toSystemId), [30004774, 30004759]);
  assertEquals(data.bridges[0].label, "Home");
  assertEquals(data.otherStructures.map((b) => b.structureId), [3]);
  assertEquals(data.complete, true);
  assertEquals(
    data.importText,
    "1DQ1-A \u00bb 5-CQDA - Home\n5-CQDA \u00bb 1DQ1-A",
  );
});

Deno.test("ansiblexScan before Expires sends and stores nothing", async () => {
  const first = network();
  const one = createModelTestContext({
    globalArgs,
    storedResources: { [`sso-${CHAR}`]: storedToken() },
  });
  await behavior.methods.ansiblexScan.execute(
    { ...args, _fetch: first.fetch },
    one.context,
  );
  const [stored] = one.getWrittenResources();

  const second = routedFetch({});
  const two = createModelTestContext({
    globalArgs,
    storedResources: {
      [`sso-${CHAR}`]: storedToken(),
      [`ansiblex-${CHAR}`]: stored.data,
    },
  });
  await behavior.methods.ansiblexScan.execute(
    { ...args, _fetch: second.fetch },
    two.context,
  );
  assertEquals(second.seen.length, 0);
  assertEquals(two.getWrittenResources().length, 0);
});

Deno.test("ansiblexScan revalidates expired copies with their ETags", async () => {
  const first = network();
  const one = createModelTestContext({
    globalArgs,
    storedResources: { [`sso-${CHAR}`]: storedToken() },
  });
  await behavior.methods.ansiblexScan.execute(
    { ...args, _fetch: first.fetch },
    one.context,
  );
  const prev = one.getWrittenResources()[0].data as {
    search: Record<string, unknown>;
    bridges: Array<Record<string, unknown>>;
    otherStructures: Array<Record<string, unknown>>;
  };
  const past = new Date(Date.now() - 1000).toISOString();
  const expired = {
    ...prev,
    search: { ...prev.search, expiresAt: past },
    bridges: prev.bridges.map((b) => ({ ...b, expiresAt: past })),
    otherStructures: prev.otherStructures.map((b) => ({
      ...b,
      expiresAt: past,
    })),
  };

  const notModified = () =>
    new Response(null, { status: 304, headers: { "Expires": inAnHour() } });
  const net = routedFetch({
    [`GET ${SEARCH}`]: notModified,
    [`GET ${STRUCT}/1`]: notModified,
    [`GET ${STRUCT}/2`]: notModified,
    [`GET ${STRUCT}/3`]: notModified,
  });
  const two = createModelTestContext({
    globalArgs,
    storedResources: {
      [`sso-${CHAR}`]: storedToken(),
      [`ansiblex-${CHAR}`]: expired,
    },
  });
  await behavior.methods.ansiblexScan.execute(
    { ...args, _fetch: net.fetch },
    two.context,
  );
  assertEquals(net.seen[0].headers.get("If-None-Match"), '"search-1"');
  assertEquals(net.seen[1].headers.get("If-None-Match"), '"s1"');
  // Destinations were resolved before: no POST /universe/ids.
  assertEquals(net.seen.length, 4);
  const [w] = two.getWrittenResources();
  const data = w.data as {
    search: { source: string };
    bridges: Array<{ source: string; toSystemId: number }>;
  };
  assertEquals(data.search.source, "not-modified");
  assertEquals(data.bridges.map((b) => b.source), [
    "not-modified",
    "not-modified",
  ]);
  assertEquals(data.bridges.map((b) => b.toSystemId), [30004774, 30004759]);
});

Deno.test("ansiblexScan lists refused and gone structures and is then incomplete", async () => {
  const net = routedFetch({
    [`GET ${SEARCH}`]: () => json({ structure: [1, 2, 3, 4] }),
    [`GET ${STRUCT}/1`]: () =>
      json(bridgeBody("1DQ1-A \u00bb 5-CQDA", 30004759)),
    [`GET ${STRUCT}/2`]: () => json({ error: "Forbidden" }, 403),
    [`GET ${STRUCT}/3`]: () => json({ error: "Structure not found" }, 404),
    [`POST ${ESI}/universe/ids`]: () =>
      json({ systems: [{ id: 30004774, name: "5-CQDA" }] }),
  });
  const { context, getWrittenResources } = createModelTestContext({
    globalArgs,
    storedResources: { [`sso-${CHAR}`]: storedToken() },
  });
  await behavior.methods.ansiblexScan.execute(
    { ...args, maxForbidden: 1, _fetch: net.fetch },
    context,
  );
  const data = getWrittenResources()[0].data as Record<string, unknown> & {
    forbidden: Array<{ structureId: number; checkedAt: string }>;
    incomplete: string[];
  };
  assertEquals(data.forbidden.map((f) => f.structureId), [2]);
  // maxForbidden 1: lookups stop after the first 403, so 3 and 4 are left.
  assertEquals(data.missing, []);
  assertEquals(data.unprocessed, [3, 4]);
  assertEquals(data.complete, false);
  assertEquals(data.incomplete.length, 2);
  assertEquals(net.seen.filter((r) => r.url.startsWith(STRUCT)).length, 2);
});

Deno.test("ansiblexScan records a 404 as missing and stays complete", async () => {
  const net = routedFetch({
    [`GET ${SEARCH}`]: () => json({ structure: [1, 3] }),
    [`GET ${STRUCT}/1`]: () =>
      json(bridgeBody("1DQ1-A \u00bb 5-CQDA", 30004759)),
    [`GET ${STRUCT}/3`]: () => json({ error: "Structure not found" }, 404),
    [`POST ${ESI}/universe/ids`]: () =>
      json({ systems: [{ id: 30004774, name: "5-CQDA" }] }),
  });
  const { context, getWrittenResources } = createModelTestContext({
    globalArgs,
    storedResources: { [`sso-${CHAR}`]: storedToken() },
  });
  await behavior.methods.ansiblexScan.execute(
    { ...args, _fetch: net.fetch },
    context,
  );
  const data = getWrittenResources()[0].data as Record<string, unknown>;
  assertEquals(data.missing, [3]);
  assertEquals(data.complete, true);
});

Deno.test("ansiblexScan stops at maxStructures", async () => {
  const net = routedFetch({
    [`GET ${SEARCH}`]: () => json({ structure: [1, 2] }),
    [`GET ${STRUCT}/1`]: () =>
      json(bridgeBody("1DQ1-A \u00bb 5-CQDA", 30004759)),
  });
  const { context, getWrittenResources } = createModelTestContext({
    globalArgs,
    storedResources: { [`sso-${CHAR}`]: storedToken() },
  });
  await behavior.methods.ansiblexScan.execute(
    {
      ...args,
      maxStructures: 1,
      resolveDestinations: false,
      _fetch: net.fetch,
    },
    context,
  );
  const data = getWrittenResources()[0].data as Record<string, unknown> & {
    bridges: Array<Record<string, unknown>>;
  };
  assertEquals(data.unprocessed, [2]);
  assertEquals(data.complete, false);
  assertEquals(data.bridges[0].toSystemId, null);
});

Deno.test("ansiblexScan without the scopes fails before anything is sent", async () => {
  const net = routedFetch({});
  const { context, getWrittenResources } = createModelTestContext({
    globalArgs,
    storedResources: {
      [`sso-${CHAR}`]: storedToken(["esi-search.search_structures.v1"]),
    },
  });
  await assertRejects(
    () =>
      behavior.methods.ansiblexScan.execute(
        { ...args, _fetch: net.fetch },
        context,
      ),
    Error,
    "esi-universe.read_structures.v1",
  );
  assertEquals(net.seen.length, 0);
  assertEquals(getWrittenResources().length, 0);
});

Deno.test("ansiblexScan fails on other errors and stores nothing", async () => {
  const net = routedFetch({
    [`GET ${SEARCH}`]: () => json({ structure: [1] }),
    [`GET ${STRUCT}/1`]: () => json({ error: "bad request" }, 400),
  });
  const { context, getWrittenResources } = createModelTestContext({
    globalArgs,
    storedResources: { [`sso-${CHAR}`]: storedToken() },
  });
  await assertRejects(
    () =>
      behavior.methods.ansiblexScan.execute(
        { ...args, _fetch: net.fetch },
        context,
      ),
    Error,
    "HTTP 400",
  );
  assertEquals(getWrittenResources().length, 0);
});

/** Run one scan and return what it stored (or null) and what it sent. */
async function scan(
  routes: Parameters<typeof routedFetch>[0],
  stored: Record<string, unknown> | null = null,
  overrides: Partial<typeof args> = {},
) {
  const net = routedFetch(routes);
  const { context, getWrittenResources } = createModelTestContext({
    globalArgs,
    storedResources: {
      [`sso-${CHAR}`]: storedToken(),
      ...(stored ? { [`ansiblex-${CHAR}`]: stored } : {}),
    },
  });
  await behavior.methods.ansiblexScan.execute(
    { ...args, ...overrides, _fetch: net.fetch },
    context,
  );
  const w = getWrittenResources().find((r) => r.specName === "ansiblex");
  return {
    net,
    data: (w?.data ?? null) as
      | null
      | Record<string, unknown> & {
        bridges: Array<Record<string, unknown>>;
        forbidden: Array<{ structureId: number; checkedAt: string }>;
        unprocessed: number[];
        incomplete: string[];
        complete: boolean;
        importText: string;
      },
  };
}

/** A complete earlier scan (from the standard network), with everything expired. */
async function expiredScan() {
  const net = network();
  const one = createModelTestContext({
    globalArgs,
    storedResources: { [`sso-${CHAR}`]: storedToken() },
  });
  await behavior.methods.ansiblexScan.execute(
    { ...args, _fetch: net.fetch },
    one.context,
  );
  type Entry = Record<string, unknown> & { structureId: number };
  const prev = one.getWrittenResources()[0].data as Record<string, unknown> & {
    search: Record<string, unknown>;
    bridges: Entry[];
    otherStructures: Entry[];
  };
  const past = new Date(Date.now() - 1000).toISOString();
  return {
    ...prev,
    search: { ...prev.search, expiresAt: past },
    bridges: prev.bridges.map((b) => ({ ...b, expiresAt: past })),
    otherStructures: prev.otherStructures.map((b) => ({
      ...b,
      expiresAt: past,
    })),
  };
}

Deno.test("an empty search after a scan with bridges is incomplete unless allowEmpty", async () => {
  const prev = await expiredScan();
  const routes = { [`GET ${SEARCH}`]: () => json({}) };
  const { data } = await scan(routes, prev);
  assertEquals(data?.bridges, []);
  assertEquals(data?.complete, false);
  assert(data?.incomplete[0].includes("found nothing"));

  // A second empty scan in a row is still incomplete.
  const twice = await scan(routes, data);
  assertEquals(twice.data?.complete, false);
  assertEquals(twice.data?.lastNonEmptyBridges, 2);

  const accepted = await scan(routes, prev, { allowEmpty: true });
  assertEquals(accepted.data?.complete, true);
  assertEquals(accepted.data?.lastNonEmptyBridges, 0);
  const after = await scan(routes, accepted.data);
  assertEquals(after.data?.complete, true);
});

Deno.test("a search with no body fails and stores nothing", async () => {
  await assertRejects(
    () =>
      scan({ [`GET ${SEARCH}`]: () => new Response(null, { status: 200 }) }),
    Error,
    "not an array of ids",
  );
});

Deno.test("a search result count at a possible ESI cap is incomplete", async () => {
  const ids = Array.from({ length: 500 }, (_, i) => i + 1);
  const { data } = await scan(
    {
      [`GET ${SEARCH}`]: () => json({ structure: ids }),
      [`GET ${STRUCT}/1`]: () => json({ error: "Structure not found" }, 404),
    },
    null,
    { maxStructures: 1 },
  );
  assertEquals(data?.complete, false);
  assert(data?.incomplete.some((r) => r.includes("round number")));
});

Deno.test("fresh copies do not count against maxStructures; leftovers go first next run", async () => {
  // Bridge 1 is still fresh, 2 and 3 were left unprocessed last run.
  const fresh = new Date(Date.now() + 3_600_000).toISOString();
  const prev = await expiredScan();
  const stored = {
    ...prev,
    search: { ...prev.search, expiresAt: fresh },
    bridges: prev.bridges.filter((b) => b.structureId === 1).map((b) => ({
      ...b,
      expiresAt: fresh,
    })),
    otherStructures: [],
    unprocessed: [3],
    complete: false,
  };
  const { net, data } = await scan(
    {
      [`GET ${STRUCT}/2`]: () =>
        json(bridgeBody("5-CQDA \u00bb 1DQ1-A", 30004774)),
      [`GET ${STRUCT}/3`]: () =>
        json(bridgeBody("1DQ1-A \u00bb Keepstar", 30004759, 35834)),
      [`POST ${ESI}/universe/ids`]: () =>
        json({ systems: [{ id: 30004759, name: "1DQ1-A" }] }),
    },
    stored,
    { maxStructures: 1 },
  );
  // One request allowed: it goes to 3 (left over), not 2.
  assertEquals(
    net.seen.filter((r) => r.url.startsWith(STRUCT)).map((r) => r.url),
    [
      `${STRUCT}/3`,
    ],
  );
  assertEquals(data?.bridges.map((b) => b.structureId), [1]);
  assertEquals(data?.unprocessed, [2]);
});

Deno.test("a structure refused recently is not asked again until forbiddenRecheckHours", async () => {
  const prev = await expiredScan();
  const recently = new Date(Date.now() - 3_600_000).toISOString();
  const stored = {
    ...prev,
    bridges: prev.bridges.filter((b) => b.structureId === 1),
    forbidden: [{ structureId: 2, checkedAt: recently }],
  };
  const notModified = () =>
    new Response(null, { status: 304, headers: { "Expires": inAnHour() } });
  const routes = {
    [`GET ${SEARCH}`]: notModified,
    [`GET ${STRUCT}/1`]: notModified,
    [`GET ${STRUCT}/2`]: () => json({ error: "Forbidden" }, 403),
    [`GET ${STRUCT}/3`]: notModified,
  };
  const { net, data } = await scan(routes, stored);
  assert(!net.seen.some((r) => r.url === `${STRUCT}/2`));
  assertEquals(data?.forbidden, [{ structureId: 2, checkedAt: recently }]);
  assertEquals(data?.complete, false);

  const again = await scan(routes, stored, { forbiddenRecheckHours: 0.5 });
  assert(again.net.seen.some((r) => r.url === `${STRUCT}/2`));
  assert(again.data?.forbidden[0].checkedAt !== recently);
});

Deno.test("a bridge known only by name stays out of importText unless its destination resolves", async () => {
  const typeless = (name: string) => {
    const b: Record<string, unknown> = bridgeBody(name, 30004759);
    delete b.type_id;
    return b;
  };
  const { data } = await scan({
    [`GET ${SEARCH}`]: () => json({ structure: [1, 2] }),
    [`GET ${STRUCT}/1`]: () => json(typeless("1DQ1-A \u00bb Keepstar")),
    [`GET ${STRUCT}/2`]: () => json(typeless("1DQ1-A \u00bb 5-CQDA")),
    [`POST ${ESI}/universe/ids`]: () =>
      json({ systems: [{ id: 30004774, name: "5-CQDA" }] }),
  });
  assertEquals(data?.bridges.length, 2);
  assertEquals(data?.importText, "1DQ1-A \u00bb 5-CQDA");
  // The one left out could be a real bridge: not complete.
  assertEquals(data?.complete, false);
  assert(data?.incomplete[0].includes("left out of importText"));
});

Deno.test("a failed destination lookup keeps the scan but marks it incomplete", async () => {
  const { data } = await scan({
    [`GET ${SEARCH}`]: () => json({ structure: [1] }),
    [`GET ${STRUCT}/1`]: () =>
      json(bridgeBody("1DQ1-A \u00bb 5-CQDA", 30004759)),
    [`POST ${ESI}/universe/ids`]: () => json({ systems: "nope" }),
  });
  assertEquals(data?.bridges[0].toSystemId, null);
  assertEquals(data?.complete, false);
  assert(data?.incomplete[0].includes("could not be resolved"));
  // An Ansiblex by type is still listed for the importer.
  assertEquals(data?.importText, "1DQ1-A \u00bb 5-CQDA");
});

Deno.test("an access token that nears expiry during a scan is refreshed", async () => {
  const keys = await fakeKeys();
  const access = await signToken(keys, claims({ scp: ANSIBLEX_SCOPES }));
  const net = routedFetch({
    [`GET ${SEARCH}`]: async () => {
      await new Promise((r) => setTimeout(r, 400));
      return json({ structure: [1] });
    },
    [`GET ${STRUCT}/1`]: () =>
      json(bridgeBody("1DQ1-A \u00bb 5-CQDA", 30004759)),
    [`POST ${ESI}/universe/ids`]: () =>
      json({ systems: [{ id: 30004774, name: "5-CQDA" }] }),
    [`GET ${METADATA_URL}`]: () => json(metadata),
    [`GET ${SSO}/oauth/jwks`]: () => json(keys.jwks),
    [`POST ${SSO}/v2/oauth/token`]: () =>
      json({ access_token: access, expires_in: 1199, token_type: "Bearer" }),
  });
  const { context } = createModelTestContext({
    globalArgs,
    storedResources: {
      [`sso-${CHAR}`]: {
        ...storedToken(),
        // Just over the one-minute margin when the scan starts.
        accessValidUntil: new Date(Date.now() + 60_300).toISOString(),
      },
    },
  });
  await behavior.methods.ansiblexScan.execute(
    { ...args, _fetch: net.fetch },
    context,
  );
  const auth = (url: string) =>
    net.seen.find((r) => r.url.startsWith(url))?.headers.get("Authorization");
  assertEquals(auth(SEARCH), "Bearer access-1");
  assertEquals(auth(`${STRUCT}/1`), `Bearer ${access}`);
});
