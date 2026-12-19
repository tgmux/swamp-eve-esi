import { assert, assertEquals, assertRejects } from "jsr:@std/assert@1.0.19";
import { createModelTestContext } from "jsr:@swamp-club/swamp-testing@0.20261209.87";
import {
  ANSIBLEX_SCOPES,
  behavior,
  GlobalArgsSchema,
  parseBridgeName,
} from "./eve_esi.ts";
import { CLIENT_ID, json, routedFetch } from "./_lib/fake_sso_test_util.ts";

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
  const data = getWrittenResources()[0].data as Record<string, unknown>;
  assertEquals(data.forbidden, [2]);
  // maxForbidden 1: lookups stop after the first 403, so 3 and 4 are left.
  assertEquals(data.missing, []);
  assertEquals(data.unprocessed, [3, 4]);
  assertEquals(data.complete, false);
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
