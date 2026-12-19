import {
  assert,
  assertEquals,
  assertRejects,
  assertThrows,
} from "jsr:@std/assert@1.0.19";
import {
  EsiClient,
  type EsiClientOptions,
  EsiError,
  EsiHoldError,
  lookupInBatches,
} from "./esi_client.ts";

/** A recorded request. */
interface Seen {
  method: string;
  url: string;
  headers: Headers;
  body: string | null;
}

/** Fake ESI: answers requests from a list of handlers, in order. */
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
    if (!handler) throw new Error(`unexpected request ${seen.length}`);
    return Promise.resolve(handler(req));
  };
  return { fetch: fetchFn as typeof fetch, seen };
}

/** A clock that only moves when the client sleeps. */
function fakeClock(start = Date.parse("2026-12-11T12:00:00Z")) {
  let t = start;
  const sleeps: number[] = [];
  return {
    now: () => t,
    sleep: (ms: number) => {
      sleeps.push(ms);
      t += ms;
      return Promise.resolve();
    },
    sleeps,
  };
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

function client(
  f: { fetch: typeof fetch },
  clock: ReturnType<typeof fakeClock>,
  extra: Partial<EsiClientOptions> = {},
) {
  return new EsiClient({
    userAgent: "test-app/1.0 (+https://example.org/test)",
    fetch: f.fetch,
    now: clock.now,
    sleep: clock.sleep,
    ...extra,
  });
}

Deno.test("sends ESI's required headers and reads response metadata", async () => {
  const esi = fakeEsi(() =>
    json({ players: 20000 }, 200, {
      "ETag": '"abc"',
      "Expires": "Fri, 11 Dec 2026 12:00:30 GMT",
      "Last-Modified": "Fri, 11 Dec 2026 11:59:30 GMT",
      "X-Compatibility-Date": "2026-11-19",
      "X-Ratelimit-Group": "status",
      "X-Ratelimit-Limit": "600/15m",
      "X-Ratelimit-Remaining": "598",
      "X-Ratelimit-Used": "2",
      "X-Esi-Error-Limit-Remain": "100",
    })
  );
  const c = client(esi, fakeClock(), { language: "de", tenant: "singularity" });
  const resp = await c.get<{ players: number }>("/status");
  const h = esi.seen[0].headers;
  assertEquals(esi.seen[0].url, "https://esi.evetech.net/status");
  assertEquals(h.get("User-Agent"), "test-app/1.0 (+https://example.org/test)");
  assertEquals(h.get("X-Compatibility-Date"), "2026-11-19");
  assertEquals(h.get("Accept-Language"), "de");
  assertEquals(h.get("X-Tenant"), "singularity");
  assertEquals(resp.data?.players, 20000);
  assertEquals(resp.etag, '"abc"');
  assertEquals(resp.expiresAt, "2026-12-11T12:00:30.000Z");
  assertEquals(resp.rateLimit, {
    group: "status",
    limit: "600/15m",
    remaining: 598,
    used: 2,
  });
  assertEquals(resp.errorLimitRemain, 100);
});

Deno.test("refuses a blank User-Agent", () => {
  assertThrows(() => new EsiClient({ userAgent: "  " }), Error, "User-Agent");
});

Deno.test("buildUrl keeps requests on the ESI host", () => {
  const c = client(fakeEsi(), fakeClock());
  for (
    const bad of ["status", "//evil.example/x", "/a/../b", "/x?y=1", "/a b"]
  ) {
    assertThrows(() => c.buildUrl(bad), Error, "invalid ESI path");
  }
  assertEquals(
    c.buildUrl("/markets/10000002/history", { type_id: 34, ids: [1, 2] }),
    "https://esi.evetech.net/markets/10000002/history?type_id=34&ids=1%2C2",
  );
  // Spaces go out as %20, a literal "+" as %2B.
  assertEquals(
    c.buildUrl("/characters/1/search", { search: " \u00bb ", q: "a+b" }),
    "https://esi.evetech.net/characters/1/search?search=%20%C2%BB%20&q=a%2Bb",
  );
});

Deno.test("spaces requests by the minimum interval, never below 50 ms", async () => {
  const esi = fakeEsi(() => json({}), () => json({}));
  const clock = fakeClock();
  const c = client(esi, clock, { minIntervalMs: 10 });
  await c.get("/status");
  await c.get("/status");
  assertEquals(clock.sleeps, [50]);
});

Deno.test("pauses when the shared error budget reaches the floor", async () => {
  const esi = fakeEsi(
    () =>
      json({}, 200, {
        "X-Esi-Error-Limit-Remain": "40",
        "X-Esi-Error-Limit-Reset": "30",
      }),
    () => json({}),
  );
  const clock = fakeClock();
  const c = client(esi, clock);
  await c.get("/status");
  await c.get("/status");
  assertEquals(clock.sleeps, [31_000]);
});

Deno.test("a low error budget past maxWaitSeconds raises a hold without sending", async () => {
  const esi = fakeEsi(() =>
    json({}, 200, {
      "X-Esi-Error-Limit-Remain": "5",
      "X-Esi-Error-Limit-Reset": "50",
    })
  );
  const c = client(esi, fakeClock(), { maxWaitSeconds: 10 });
  await c.get("/status");
  const err = await assertRejects(() => c.get("/status"), EsiHoldError);
  assert(err.reason.includes("error budget low"));
  assertEquals(esi.seen.length, 1);
});

Deno.test("429 pauses at least 60 s and retries once", async () => {
  const esi = fakeEsi(
    () => json({ error: "slow down" }, 429, { "Retry-After": "5" }),
    () => json({ ok: true }),
  );
  const clock = fakeClock();
  const c = client(esi, clock);
  const resp = await c.get<{ ok: boolean }>("/killmails/1/abc");
  assertEquals(resp.data?.ok, true);
  assertEquals(clock.sleeps[0], 60_000);
});

Deno.test("429 with a pause longer than maxWaitSeconds raises a hold", async () => {
  const esi = fakeEsi(() =>
    json({ error: "x" }, 429, { "Retry-After": "900" })
  );
  const clock = fakeClock();
  const c = client(esi, clock, { maxWaitSeconds: 120 });
  const err = await assertRejects(() => c.get("/status"), EsiHoldError);
  assertEquals(err.until, clock.now() + 900_000);
  assertEquals(esi.seen.length, 1);
  // Later requests on the same client are refused too.
  await assertRejects(() => c.get("/status"), EsiHoldError);
  assertEquals(esi.seen.length, 1);
});

Deno.test("420 twice in a row raises a hold", async () => {
  const esi = fakeEsi(
    () => json({ error: "error limited" }, 420),
    () => json({ error: "error limited" }, 420),
  );
  const c = client(esi, fakeClock());
  await assertRejects(() => c.get("/status"), EsiHoldError);
  assertEquals(esi.seen.length, 2);
});

Deno.test("honours a pause carried over from an earlier run", async () => {
  const clock = fakeClock();
  const esi = fakeEsi();
  const c = client(esi, clock, {
    pausedUntil: clock.now() + 3_600_000,
    pauseReason: "earlier 420",
  });
  const err = await assertRejects(() => c.get("/status"), EsiHoldError);
  assertEquals(err.reason, "earlier 420");
  assertEquals(esi.seen.length, 0);
});

Deno.test("retries 5xx with backoff, then gives up", async () => {
  const ok = fakeEsi(
    () => json({}, 503),
    () => json({}, 502),
    () => json({ v: 1 }),
  );
  const clock = fakeClock();
  assertEquals(
    (await client(ok, clock).get<{ v: number }>("/status")).data?.v,
    1,
  );
  assertEquals(clock.sleeps, [1000, 2000]);

  const bad = fakeEsi(
    () => json({}, 503),
    () => json({}, 503),
    () => json({ error: "down" }, 503),
  );
  const err = await assertRejects(
    () => client(bad, fakeClock()).get("/status"),
    EsiError,
  );
  assertEquals(err.status, 503);
});

Deno.test("4xx is not retried and carries ESI's error text", async () => {
  const esi = fakeEsi(() => json({ error: "Character not found" }, 404));
  const err = await assertRejects(
    () => client(esi, fakeClock()).get("/characters/1"),
    EsiError,
    "Character not found",
  );
  assertEquals(err.status, 404);
  assertEquals(esi.seen.length, 1);
});

Deno.test("sends If-None-Match and returns 304 without data", async () => {
  const esi = fakeEsi(() =>
    new Response(null, {
      status: 304,
      headers: { "ETag": '"abc"', "Expires": "Fri, 11 Dec 2026 13:00:00 GMT" },
    })
  );
  const resp = await client(esi, fakeClock()).get("/status", { etag: '"abc"' });
  assertEquals(esi.seen[0].headers.get("If-None-Match"), '"abc"');
  assertEquals(resp.status, 304);
  assertEquals(resp.data, undefined);
  assertEquals(resp.expiresAt, "2026-12-11T13:00:00.000Z");
});

Deno.test("POST sends a JSON body", async () => {
  const esi = fakeEsi(() => json([]));
  await client(esi, fakeClock()).post("/universe/names", [1, 2]);
  assertEquals(esi.seen[0].method, "POST");
  assertEquals(esi.seen[0].headers.get("Content-Type"), "application/json");
  assertEquals(esi.seen[0].body, "[1,2]");
});

Deno.test("getAllPages concatenates pages and stops at maxPages", async () => {
  const page = (n: number) => () =>
    json([n], 200, {
      "X-Pages": "3",
      "Expires": `Fri, 11 Dec 2026 12:0${n}:00 GMT`,
    });
  const all = await client(fakeEsi(page(1), page(2), page(3)), fakeClock())
    .getAllPages<number>("/alliances");
  assertEquals(all.items, [1, 2, 3]);
  assertEquals(all.truncated, false);
  assertEquals(all.expiresAt, "2026-12-11T12:01:00.000Z");

  const esi = fakeEsi(page(1), page(2));
  const some = await client(esi, fakeClock()).getAllPages<number>(
    "/alliances",
    {
      maxPages: 2,
    },
  );
  assertEquals(some.items, [1, 2]);
  assertEquals(some.truncated, true);
  assert(esi.seen[1].url.endsWith("page=2"));
});

Deno.test("lookupInBatches batches, dedupes and isolates bad ids", async () => {
  const calls: number[][] = [];
  const bad = new Set([7, 42]);
  const result = await lookupInBatches<number>(
    [...Array(50).keys(), 7, 7],
    20,
    (batch) => {
      calls.push(batch);
      if (batch.some((id) => bad.has(id))) {
        return Promise.reject(new EsiError("bad", 404, "u", ""));
      }
      return Promise.resolve(batch);
    },
    (e) => e instanceof EsiError && e.status === 404,
  );
  assertEquals(result.rejected.sort((a, b) => a - b), [7, 42]);
  assertEquals(result.results.length, 48);
  assertEquals(calls[0].length, 20);
  assert(result.failedRequests > 2);
});

Deno.test("lookupInBatches stops at maxFailedRequests but keeps what it has", async () => {
  const result = await lookupInBatches<number>(
    [...Array(3000).keys()].map((i) => i + 1),
    1000,
    (batch) =>
      batch.some((id) => id > 1000 && id % 97 === 0)
        ? Promise.reject(new EsiError("bad", 400, "u", ""))
        : Promise.resolve(batch),
    (e) => e instanceof EsiError,
    3,
  );
  assertEquals(result.failedRequests, 3);
  assert(result.results.length >= 1000, "first batch kept");
  assert(result.unprocessed.includes(3000), "later batches left unprocessed");
  assertEquals(
    result.results.length + result.rejected.length + result.unprocessed.length,
    3000,
  );
});

Deno.test("lookupInBatches rethrows errors that are not bad input", async () => {
  await assertRejects(
    () =>
      lookupInBatches<number>(
        [1, 2],
        10,
        () => Promise.reject(new Error("network")),
        () => false,
      ),
    Error,
    "network",
  );
});

// --- Regression tests from the independent review (2026-12-11) ---

Deno.test("Retry-After as an HTTP-date is honoured, not cut to 60 s", async () => {
  const clock = fakeClock();
  const in15 = new Date(clock.now() + 900_000).toUTCString();
  const esi = fakeEsi(() => json({ error: "x" }, 429, { "Retry-After": in15 }));
  const c = client(esi, clock, { maxWaitSeconds: 120 });
  const err = await assertRejects(() => c.get("/status"), EsiHoldError);
  assertEquals(esi.seen.length, 1);
  assert(err.until >= clock.now() + 899_000, "held for the full 15 min");
});

Deno.test("an unparseable Retry-After is not retried", async () => {
  const esi = fakeEsi(() =>
    json({ error: "x" }, 429, { "Retry-After": "soon" })
  );
  const c = client(esi, fakeClock());
  await assertRejects(() => c.get("/status"), EsiHoldError);
  assertEquals(esi.seen.length, 1);
});

Deno.test("420 pauses for the error window when it is longer than 60 s", async () => {
  const clock = fakeClock();
  const esi = fakeEsi(() =>
    json({ error: "limited" }, 420, { "X-Esi-Error-Limit-Reset": "90" })
  );
  const err = await assertRejects(
    () => client(esi, clock, { maxWaitSeconds: 60 }).get("/status"),
    EsiHoldError,
  );
  assertEquals(err.until, clock.now() + 90_000);
});

Deno.test("encoded dot segments cannot escape a base path", () => {
  const c = client(fakeEsi(), fakeClock(), {
    baseUrl: "https://proxy.example/esi",
  });
  for (const bad of ["/%2e%2e/admin", "/%2E%2e/x", "/a%2fb", "/a%5cb"]) {
    assertThrows(() => c.buildUrl(bad), Error, "invalid ESI path");
  }
  assertEquals(c.buildUrl("/status"), "https://proxy.example/esi/status");
});

Deno.test("expiry is measured with ESI's Date, so local clock skew does not matter", async () => {
  const clock = fakeClock(); // local clock: 12:00:00
  const esi = fakeEsi(() =>
    json({}, 200, {
      // ESI's clock runs 10 minutes ahead; the copy is good for 5 minutes.
      "Date": "Fri, 11 Dec 2026 12:10:00 GMT",
      "Expires": "Fri, 11 Dec 2026 12:15:00 GMT",
    })
  );
  const resp = await client(esi, clock).get("/status");
  assertEquals(resp.expiresAt, "2026-12-11T12:05:00.000Z");
});

Deno.test("getAllPages refuses pages from different snapshots", async () => {
  const esi = fakeEsi(
    () =>
      json([1], 200, {
        "X-Pages": "3",
        "Last-Modified": "Fri, 11 Dec 2026 11:00:00 GMT",
      }),
    () =>
      json([2], 200, {
        "X-Pages": "2",
        "Last-Modified": "Fri, 11 Dec 2026 11:05:00 GMT",
      }),
  );
  await assertRejects(
    () => client(esi, fakeClock()).getAllPages("/alliances"),
    Error,
    "changed while paging",
  );
  assertEquals(esi.seen.length, 2);
});

Deno.test("lookupInBatches does not resend a half already known to be bad", async () => {
  let failures = 0;
  let calls = 0;
  const result = await lookupInBatches<number>(
    [...Array(1000).keys()].map((i) => i + 1),
    1000,
    (batch) => {
      calls++;
      if (batch.includes(1000)) {
        failures++;
        return Promise.reject(new EsiError("bad", 404, "u", ""));
      }
      return Promise.resolve(batch);
    },
    () => true,
  );
  assertEquals(result.rejected, [1000]);
  assertEquals(result.results.length, 999);
  // Only the first request fails: each clean left half proves the right half bad.
  assertEquals(failures, 1);
  assertEquals(calls, 10); // the final single id is known bad and never sent
});

Deno.test("lookupInBatches isolates two bad ids in one batch of 1000", async () => {
  const bad = new Set([13, 777]);
  const result = await lookupInBatches<number>(
    [...Array(1000).keys()].map((i) => i + 1),
    1000,
    (batch) =>
      batch.some((id) => bad.has(id))
        ? Promise.reject(new EsiError("bad", 400, "u", ""))
        : Promise.resolve(batch),
    () => true,
  );
  assertEquals(result.rejected.sort((a, b) => a - b), [13, 777]);
  assertEquals(result.results.length, 998);
  assertEquals(result.unprocessed, []);
  assert(result.failedRequests <= 21);
});
