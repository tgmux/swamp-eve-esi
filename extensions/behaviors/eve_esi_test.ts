import { assert, assertEquals, assertRejects } from "jsr:@std/assert@1.0.19";
import { createModelTestContext } from "jsr:@swamp-club/swamp-testing@0.20261209.87";
import { behavior, GlobalArgsSchema } from "./eve_esi.ts";
import { EsiHoldError } from "./_lib/esi_client.ts";

const globalArgs = GlobalArgsSchema.parse({
  userAgent: "eve-esi-test/1.0 (+https://example.org/test)",
  minIntervalMs: 50,
});

interface Seen {
  method: string;
  url: string;
  headers: Headers;
  body: string | null;
}

function fakeEsi(...handlers: Array<(req: Seen) => Response>) {
  const seen: Seen[] = [];
  const fetchFn = (input: RequestInfo | URL, init?: RequestInit) => {
    const req: Seen = {
      method: init?.method ?? "GET",
      url: String(input),
      headers: new Headers(init?.headers),
      body: typeof init?.body === "string" ? init.body : null,
    };
    seen.push(req);
    const handler = handlers[seen.length - 1];
    if (!handler) {
      throw new Error(`unexpected request ${seen.length}: ${req.url}`);
    }
    return Promise.resolve(handler(req));
  };
  return { fetch: fetchFn as typeof fetch, seen };
}

function json(
  body: unknown,
  status = 200,
  headers: Record<string, string> = {},
) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

const inAnHour = () => new Date(Date.now() + 3_600_000).toUTCString();
const status = {
  players: 21000,
  server_version: "3000000",
  start_time: "2026-12-11T11:05:00Z",
  vip: false,
};

Deno.test("status stores the response with its cache metadata", async () => {
  const esi = fakeEsi(() =>
    json(status, 200, { "ETag": '"e1"', "Expires": inAnHour() })
  );
  const { context, getWrittenResources } = createModelTestContext({
    globalArgs,
  });
  await behavior.methods.status.execute({ _fetch: esi.fetch }, context);
  const [written] = getWrittenResources();
  assertEquals(written.specName, "status");
  assertEquals(written.name, "status");
  assertEquals(written.data.source, "esi");
  assertEquals(written.data.etag, '"e1"');
  assertEquals(written.data.compatibilityDate, "2026-11-19");
  assertEquals((written.data.data as typeof status).players, 21000);
});

Deno.test("a stored copy before Expires is reused without a request", async () => {
  const esi = fakeEsi();
  const { context, getWrittenResources } = createModelTestContext({
    globalArgs,
    storedResources: {
      status: {
        url: "https://esi.evetech.net/status",
        fetchedAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        lastModified: null,
        etag: '"e1"',
        compatibilityDate: "2026-11-19",
        tenant: "tranquility",
        language: "en",
        source: "esi",
        data: status,
      },
    },
  });
  const result = await behavior.methods.status.execute(
    { _fetch: esi.fetch },
    context,
  );
  assertEquals(esi.seen.length, 0);
  // Reuse writes no new version, so it never pushes older ones out of retention.
  assertEquals(getWrittenResources().length, 0);
  assertEquals(result.dataHandles.length, 0);
});

Deno.test("an expired copy is revalidated with If-None-Match", async () => {
  const esi = fakeEsi(() =>
    new Response(null, {
      status: 304,
      headers: { "ETag": '"e1"', "Expires": inAnHour() },
    })
  );
  const { context, getWrittenResources } = createModelTestContext({
    globalArgs,
    storedResources: {
      status: {
        url: "https://esi.evetech.net/status",
        fetchedAt: new Date(Date.now() - 120_000).toISOString(),
        expiresAt: new Date(Date.now() - 90_000).toISOString(),
        lastModified: null,
        etag: '"e1"',
        compatibilityDate: "2026-11-19",
        tenant: "tranquility",
        language: "en",
        source: "esi",
        data: status,
      },
    },
  });
  await behavior.methods.status.execute({ _fetch: esi.fetch }, context);
  assertEquals(esi.seen[0].headers.get("If-None-Match"), '"e1"');
  const written = getWrittenResources()[0].data;
  assertEquals(written.source, "not-modified");
  assertEquals((written.data as typeof status).players, 21000);
});

Deno.test("a copy stored under another compatibility date is refetched without an ETag", async () => {
  const esi = fakeEsi(() => json(status, 200, { "Expires": inAnHour() }));
  const { context } = createModelTestContext({
    globalArgs,
    storedResources: {
      status: {
        url: "https://esi.evetech.net/status",
        fetchedAt: "2026-12-11T10:00:00.000Z",
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        lastModified: null,
        etag: '"old"',
        compatibilityDate: "2026-08-18",
        tenant: "tranquility",
        language: "en",
        source: "esi",
        data: status,
      },
    },
  });
  await behavior.methods.status.execute({ _fetch: esi.fetch }, context);
  assertEquals(esi.seen.length, 1);
  assertEquals(esi.seen[0].headers.get("If-None-Match"), null);
});

Deno.test("character fetches info and corporation history", async () => {
  const esi = fakeEsi(
    () =>
      json({
        name: "Pilot",
        corporation_id: 98000001,
        birthday: "2010-01-01T00:00:00Z",
      }),
    () =>
      json([{
        corporation_id: 98000001,
        record_id: 2,
        start_date: "2020-01-01T00:00:00Z",
      }]),
  );
  const { context, getWrittenResources } = createModelTestContext({
    globalArgs,
  });
  await behavior.methods.character.execute(
    { characterId: 90000001, history: true, _fetch: esi.fetch },
    context,
  );
  assertEquals(esi.seen.map((s) => new URL(s.url).pathname), [
    "/characters/90000001",
    "/characters/90000001/corporationhistory",
  ]);
  assertEquals(getWrittenResources().map((w) => w.name), [
    "character-90000001",
    "corphistory-90000001",
  ]);
});

Deno.test("a stored killmail is never refetched", async () => {
  const esi = fakeEsi();
  const hash = "a".repeat(40);
  const { context, getWrittenResources } = createModelTestContext({
    globalArgs,
    storedResources: {
      "killmail-1": {
        url: `https://esi.evetech.net/killmails/1/${hash}`,
        fetchedAt: "2026-01-01T00:00:00.000Z",
        expiresAt: null,
        lastModified: null,
        etag: null,
        compatibilityDate: "2026-11-19",
        tenant: "tranquility",
        language: "en",
        source: "esi",
        data: { killmail_id: 1 },
      },
    },
  });
  await behavior.methods.killmail.execute(
    { killmailId: 1, killmailHash: hash, _fetch: esi.fetch },
    context,
  );
  assertEquals(esi.seen.length, 0);
  assertEquals(getWrittenResources().length, 0);
});

Deno.test("resolveNames isolates ids ESI rejects", async () => {
  const handler = (req: Seen) => {
    const ids: number[] = JSON.parse(req.body!);
    if (ids.includes(13)) {
      return json({ error: "Ensure all IDs are valid before resolving." }, 404);
    }
    return json(
      ids.map((id) => ({ id, name: `n${id}`, category: "character" })),
    );
  };
  const esi = fakeEsi(...Array(10).fill(handler));
  const { context, getWrittenResources } = createModelTestContext({
    globalArgs,
  });
  await behavior.methods.resolveNames.execute(
    { ids: [11, 12, 13, 14, 12], label: "test", _fetch: esi.fetch },
    context,
  );
  const written = getWrittenResources()[0];
  assertEquals(written.name, "names-test");
  assertEquals(written.data.requested, 4);
  assertEquals(written.data.unresolved, [13]);
  assertEquals(
    (written.data.resolved as Array<{ id: number }>).map((r) => r.id).sort(),
    [11, 12, 14],
  );
});

Deno.test("resolveIds merges categories and lists unmatched names", async () => {
  const esi = fakeEsi(() =>
    json({
      systems: [{ id: 30000142, name: "Jita" }],
      characters: [{ id: 1, name: "Someone" }],
    })
  );
  const { context, getWrittenResources } = createModelTestContext({
    globalArgs,
  });
  await behavior.methods.resolveIds.execute(
    {
      names: ["Jita", "someone", "Nobody Here"],
      label: "latest",
      _fetch: esi.fetch,
    },
    context,
  );
  const data = getWrittenResources()[0].data;
  assertEquals(data.systems, [{ id: 30000142, name: "Jita" }]);
  assertEquals(data.alliances, []);
  assertEquals(data.unmatched, ["Nobody Here"]);
});

Deno.test("route posts preference, avoided systems and jump bridges", async () => {
  const esi = fakeEsi(() => json({ route: [30000142, 30000144, 30002187] }));
  const { context, getWrittenResources } = createModelTestContext({
    globalArgs,
  });
  await behavior.methods.route.execute(
    {
      origin: 30000142,
      destination: 30002187,
      preference: "Safer",
      securityPenalty: 0,
      avoidSystems: [30002813, 30002813],
      connections: [{ from: 30000144, to: 30002187 }],
      _fetch: esi.fetch,
    },
    context,
  );
  assertEquals(esi.seen[0].method, "POST");
  assertEquals(JSON.parse(esi.seen[0].body!), {
    preference: "Safer",
    security_penalty: 0,
    avoid_systems: [30002813],
    connections: [{ from: 30000144, to: 30002187 }],
  });
  const data = getWrittenResources()[0].data;
  assertEquals(data.jumps, 2);
  assertEquals(getWrittenResources()[0].name, "route-30000142-30002187");
});

Deno.test("request follows pages when asked", async () => {
  const esi = fakeEsi(
    () => json([1, 2], 200, { "X-Pages": "2" }),
    () => json([3], 200, { "X-Pages": "2" }),
  );
  const { context, getWrittenResources } = createModelTestContext({
    globalArgs,
  });
  await behavior.methods.request.execute(
    {
      method: "GET",
      path: "/alliances",
      query: {},
      allPages: true,
      maxPages: 10,
      label: "alliances",
      _fetch: esi.fetch,
    },
    context,
  );
  const data = getWrittenResources()[0].data;
  assertEquals(data.data, [1, 2, 3]);
  assertEquals(data.pages, 2);
  assertEquals(getWrittenResources()[0].name, "request-alliances");
});

Deno.test("request refuses an off-host path", async () => {
  const { context } = createModelTestContext({ globalArgs });
  await assertRejects(
    () =>
      behavior.methods.request.execute(
        {
          method: "GET",
          path: "//evil.example/x",
          query: {},
          allPages: false,
          maxPages: 1,
          label: "latest",
          _fetch: fakeEsi().fetch,
        },
        context,
      ),
    Error,
    "invalid ESI path",
  );
});

Deno.test("a long back-off is recorded as esi-hold and honoured by the next run", async () => {
  const esi = fakeEsi(() =>
    json({ error: "rate limited" }, 429, { "Retry-After": "900" })
  );
  const first = createModelTestContext({ globalArgs });
  await assertRejects(
    () => behavior.methods.status.execute({ _fetch: esi.fetch }, first.context),
    EsiHoldError,
  );
  const [hold] = first.getWrittenResources();
  assertEquals(hold.specName, "hold");
  assertEquals(hold.name, "esi-hold");
  assert(Date.parse(hold.data.until as string) > Date.now() + 800_000);

  const later = fakeEsi();
  const second = createModelTestContext({
    globalArgs,
    storedResources: { "esi-hold": hold.data },
  });
  await assertRejects(
    () =>
      behavior.methods.status.execute({ _fetch: later.fetch }, second.context),
    EsiHoldError,
    "earlier run",
  );
  assertEquals(later.seen.length, 0);
  // The same hold is not written again.
  assertEquals(second.getWrittenResources().length, 0);
});

Deno.test("nothing is stored when a later request of the method fails", async () => {
  const esi = fakeEsi(
    () =>
      json({
        name: "Pilot",
        corporation_id: 98000001,
        birthday: "2010-01-01T00:00:00Z",
      }),
    () => json({ error: "Character has been deleted" }, 404),
  );
  const { context, getWrittenResources } = createModelTestContext({
    globalArgs,
  });
  await assertRejects(
    () =>
      behavior.methods.character.execute(
        { characterId: 90000001, history: true, _fetch: esi.fetch },
        context,
      ),
    Error,
    "Character has been deleted",
  );
  assertEquals(getWrittenResources().length, 0);
});

Deno.test("a copy stored for another tenant is not reused", async () => {
  const esi = fakeEsi(() => json(status, 200, { "Expires": inAnHour() }));
  const { context } = createModelTestContext({
    globalArgs: { ...globalArgs, tenant: "singularity" as const },
    storedResources: {
      status: {
        url: "https://esi.evetech.net/status",
        fetchedAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        lastModified: null,
        etag: '"e1"',
        compatibilityDate: "2026-11-19",
        tenant: "tranquility",
        language: "en",
        source: "esi",
        data: status,
      },
    },
  });
  await behavior.methods.status.execute({ _fetch: esi.fetch }, context);
  assertEquals(esi.seen.length, 1);
  assertEquals(esi.seen[0].headers.get("X-Tenant"), "singularity");
});

Deno.test("a hold recorded by another eve-esi behavior is honoured", async () => {
  const later = fakeEsi();
  const { context } = createModelTestContext({ globalArgs });
  const withQuery = {
    ...context,
    queryData: () =>
      Promise.resolve([{
        attributes: {
          until: new Date(Date.now() + 3_600_000).toISOString(),
          reason: "HTTP 420 from GET /status",
          recordedAt: new Date().toISOString(),
        },
      }]),
  };
  await assertRejects(
    () => behavior.methods.status.execute({ _fetch: later.fetch }, withQuery),
    EsiHoldError,
    "HTTP 420",
  );
  assertEquals(later.seen.length, 0);
});

Deno.test("resolveIds keeps categories it does not know under other", async () => {
  const esi = fakeEsi(() => json({ mercenary_dens: [{ id: 5, name: "Den" }] }));
  const { context, getWrittenResources } = createModelTestContext({
    globalArgs,
  });
  await behavior.methods.resolveIds.execute(
    { names: ["Den"], label: "latest", _fetch: esi.fetch },
    context,
  );
  const data = getWrittenResources()[0].data;
  assertEquals(data.other, { mercenary_dens: [{ id: 5, name: "Den" }] });
  assertEquals(data.unmatched, []);
});

Deno.test("route fails on a response without a route array", async () => {
  const esi = fakeEsi(() => json({ error_hint: "?" }));
  const { context, getWrittenResources } = createModelTestContext({
    globalArgs,
  });
  await assertRejects(
    () =>
      behavior.methods.route.execute(
        {
          origin: 30000142,
          destination: 30002187,
          preference: "Shorter",
          avoidSystems: [],
          connections: [],
          _fetch: esi.fetch,
        },
        context,
      ),
    Error,
    "no route array",
  );
  assertEquals(getWrittenResources().length, 0);
});

// --- Regression tests from the independent review (2026-12-11) ---

const lowBudget = {
  "X-Esi-Error-Limit-Remain": "3",
  "X-Esi-Error-Limit-Reset": "50",
};

Deno.test("a 4xx that leaves the error budget low records a hold", async () => {
  const esi = fakeEsi(() =>
    json({ error: "Character not found" }, 404, lowBudget)
  );
  const first = createModelTestContext({ globalArgs });
  await assertRejects(
    () =>
      behavior.methods.character.execute({
        characterId: 1,
        history: false,
        _fetch: esi.fetch,
      }, first.context),
    Error,
    "Character not found",
  );
  const holds = first.getWrittenResources().filter((w) =>
    w.name === "esi-hold"
  );
  assertEquals(holds.length, 1);
  assert((holds[0].data.reason as string).includes("error budget low"));
});

Deno.test("a successful run that leaves the error budget low records a hold", async () => {
  const esi = fakeEsi(() =>
    json(status, 200, { ...lowBudget, "Expires": inAnHour() })
  );
  const { context, getWrittenResources } = createModelTestContext({
    globalArgs,
  });
  await behavior.methods.status.execute({ _fetch: esi.fetch }, context);
  assertEquals(getWrittenResources().map((w) => w.name).sort(), [
    "esi-hold",
    "status",
  ]);
});

Deno.test("an abort while waiting out a 420 still records the hold", async () => {
  const esi = fakeEsi(() => json({ error: "error limited" }, 420));
  const controller = new AbortController();
  const { context, getWrittenResources } = createModelTestContext({
    globalArgs,
    signal: controller.signal,
  });
  setTimeout(() => controller.abort(), 50);
  await assertRejects(() =>
    behavior.methods.status.execute({ _fetch: esi.fetch }, context)
  );
  assertEquals(esi.seen.length, 1);
  const hold = getWrittenResources().find((w) => w.name === "esi-hold");
  assert(hold, "hold recorded");
  assert(Date.parse(hold.data.until as string) > Date.now() + 50_000);
});

Deno.test("affiliations keeps every good result when two ids in a batch are bad", async () => {
  const bad = new Set([90000013, 90000777]);
  const handler = (req: Seen) => {
    const ids: number[] = JSON.parse(req.body!);
    if (ids.some((id) => bad.has(id))) {
      return json({ error: "Invalid character ID" }, 400);
    }
    return json(
      ids.map((character_id) => ({ character_id, corporation_id: 98000001 })),
    );
  };
  const esi = fakeEsi(...Array(40).fill(handler));
  const { context, getWrittenResources } = createModelTestContext({
    globalArgs,
  });
  const ids = [...Array(1000).keys()].map((i) => 90000001 + i);
  await behavior.methods.affiliations.execute({
    characterIds: ids,
    label: "latest",
    _fetch: esi.fetch,
  }, context);
  const data = getWrittenResources()[0].data;
  assertEquals((data.rejected as number[]).sort(), [90000013, 90000777]);
  assertEquals((data.affiliations as unknown[]).length, 998);
  assertEquals(data.unprocessed, []);
});

Deno.test("a 404 that is not ESI's invalid-id answer is not bisected", async () => {
  const esi = fakeEsi(() => json({ error: "Not found" }, 404));
  const { context, getWrittenResources } = createModelTestContext({
    globalArgs,
  });
  await assertRejects(
    () =>
      behavior.methods.resolveNames.execute({
        ids: [1, 2, 3, 4],
        label: "latest",
        _fetch: esi.fetch,
      }, context),
    Error,
    "Not found",
  );
  assertEquals(esi.seen.length, 1);
  assertEquals(getWrittenResources().length, 0);
});

const requestArgs = {
  method: "GET" as const,
  path: "/incursions",
  query: {},
  allPages: false,
  maxPages: 50,
  label: "incursions",
};

Deno.test("request GET honours the stored copy and revalidates once expired", async () => {
  const esi = fakeEsi(() =>
    json([{ state: "established" }], 200, {
      "ETag": '"i1"',
      "Expires": inAnHour(),
    })
  );
  const first = createModelTestContext({ globalArgs });
  await behavior.methods.request.execute(
    { ...requestArgs, _fetch: esi.fetch },
    first.context,
  );
  const stored = first.getWrittenResources()[0].data;
  assertEquals(stored.source, "esi");

  const fresh = fakeEsi();
  const second = createModelTestContext({
    globalArgs,
    storedResources: { "request-incursions": stored },
  });
  const result = await behavior.methods.request.execute({
    ...requestArgs,
    _fetch: fresh.fetch,
  }, second.context);
  assertEquals(fresh.seen.length, 0);
  assertEquals(result.dataHandles.length, 0);

  const expired = {
    ...stored,
    expiresAt: new Date(Date.now() - 1000).toISOString(),
  };
  const revalidate = fakeEsi(() =>
    new Response(null, { status: 304, headers: { "Expires": inAnHour() } })
  );
  const third = createModelTestContext({
    globalArgs,
    storedResources: { "request-incursions": expired },
  });
  await behavior.methods.request.execute({
    ...requestArgs,
    _fetch: revalidate.fetch,
  }, third.context);
  assertEquals(revalidate.seen[0].headers.get("If-None-Match"), '"i1"');
  const written = third.getWrittenResources()[0].data;
  assertEquals(written.source, "not-modified");
  assertEquals(written.data, [{ state: "established" }]);
});

Deno.test("request refuses POST without a body and allPages with a body", async () => {
  const { context } = createModelTestContext({ globalArgs });
  await assertRejects(
    () =>
      behavior.methods.request.execute({
        ...requestArgs,
        method: "POST",
        _fetch: fakeEsi().fetch,
      }, context),
    Error,
    "needs a body",
  );
  await assertRejects(
    () =>
      behavior.methods.request.execute({
        ...requestArgs,
        allPages: true,
        body: [1],
        _fetch: fakeEsi().fetch,
      }, context),
    Error,
    "only sent with method POST",
  );
});

Deno.test("an explicit page query is not reported as truncated", async () => {
  const esi = fakeEsi(() => json([3], 200, { "X-Pages": "3" }));
  const { context, getWrittenResources } = createModelTestContext({
    globalArgs,
  });
  await behavior.methods.request.execute(
    {
      ...requestArgs,
      path: "/alliances",
      query: { page: 3 },
      _fetch: esi.fetch,
    },
    context,
  );
  assertEquals(getWrittenResources()[0].data.truncated, false);
});

Deno.test("route variants can be kept apart with a label", async () => {
  const esi = fakeEsi(() => json({ route: [30000142, 30002187] }));
  const { context, getWrittenResources } = createModelTestContext({
    globalArgs,
  });
  await behavior.methods.route.execute(
    {
      origin: 30000142,
      destination: 30002187,
      preference: "Safer",
      avoidSystems: [],
      connections: [],
      label: "jita-amarr-safe",
      _fetch: esi.fetch,
    },
    context,
  );
  assertEquals(getWrittenResources()[0].name, "route-jita-amarr-safe");
});
