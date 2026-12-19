/**
 * A small HTTP client for the public routes of EVE Online's ESI API
 * (https://esi.evetech.net), built to follow CCP's published etiquette:
 *
 * - every request carries `X-Compatibility-Date`, a `User-Agent` with contact
 *   details, `Accept-Language` and `X-Tenant`;
 * - requests are spaced by a minimum interval (never below 50 ms);
 * - ESI's error limit (100 non-2xx/3xx responses per minute per IP, then HTTP
 *   420 on every route) is shared with everything behind the same IP, so the
 *   client pauses when `X-Esi-Error-Limit-Remain` drops to a floor;
 * - 420 and 429 pause for at least 60 s (or `Retry-After` if longer); a pause
 *   longer than the caller is willing to wait raises {@link EsiHoldError};
 * - 5xx responses and network errors are retried a few times with backoff;
 * - conditional requests (`If-None-Match`) are supported, so callers can honour
 *   ESI's cache instead of refetching.
 *
 * Authenticated routes take an EVE SSO access token per request
 * (`accessToken`), sent as `Authorization: Bearer`; see `sso.ts` for getting
 * one. The token never appears in logs or errors.
 *
 * @module
 */

/** ESI's production host. */
export const DEFAULT_BASE_URL = "https://esi.evetech.net";

/**
 * Newest ESI compatibility date when this client was written (2026-12-11). It
 * pins response shapes; bump it deliberately after reading
 * `GET /meta/changelog`. ESI rejects dates in the future.
 */
export const DEFAULT_COMPATIBILITY_DATE = "2026-11-19";

/** Hard floor for the spacing between two requests, in milliseconds. */
export const MIN_INTERVAL_FLOOR_MS = 50;

/** Shortest pause after an HTTP 420 or 429, in seconds. */
export const MIN_RATE_LIMIT_PAUSE_SECONDS = 60;

/** Languages ESI accepts in `Accept-Language`. */
export const ESI_LANGUAGES = [
  "en",
  "de",
  "fr",
  "ja",
  "ru",
  "zh",
  "ko",
  "es",
] as const;

/** One of the languages ESI accepts. */
export type EsiLanguage = typeof ESI_LANGUAGES[number];

/** Severity levels the client logs at. */
export type EsiLogLevel = "debug" | "info" | "warning";

/** Receives the client's log lines; properties are structured fields. */
export type EsiLogFn = (
  level: EsiLogLevel,
  message: string,
  properties: Record<string, unknown>,
) => void;

/** Options for {@link EsiClient}. Only `userAgent` is required. */
export interface EsiClientOptions {
  /** User-Agent sent on every request; include an email or project URL. */
  userAgent: string;
  /** ESI base URL. Defaults to {@link DEFAULT_BASE_URL}. */
  baseUrl?: string;
  /** `X-Compatibility-Date` (YYYY-MM-DD). Defaults to {@link DEFAULT_COMPATIBILITY_DATE}. */
  compatibilityDate?: string;
  /** `Accept-Language`. Defaults to `en`. */
  language?: EsiLanguage;
  /** `X-Tenant`: `tranquility` (default) or `singularity`. */
  tenant?: string;
  /** Minimum spacing between requests in ms; clamped to {@link MIN_INTERVAL_FLOOR_MS}. Default 100. */
  minIntervalMs?: number;
  /** Pause when `X-Esi-Error-Limit-Remain` is at or below this. Default 50. */
  errorLimitFloor?: number;
  /** Longest pause the client sleeps through before giving up with {@link EsiHoldError}. Default 120 s. */
  maxWaitSeconds?: number;
  /** Retries for 5xx responses and network errors. Default 2. */
  maxRetries?: number;
  /** A pause carried over from an earlier run (epoch ms), honoured before the first request. */
  pausedUntil?: number;
  /** Why {@link EsiClientOptions.pausedUntil} was set. */
  pauseReason?: string;
  /** Cancels sleeps and requests. */
  signal?: AbortSignal;
  /** Log sink. Defaults to no logging. */
  log?: EsiLogFn;
  /** Injected for tests. Defaults to the global `fetch`. */
  fetch?: typeof fetch;
  /** Injected for tests. Defaults to an abortable `setTimeout`. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Injected for tests. Defaults to `Date.now`. */
  now?: () => number;
}

/** Token-bucket state from the `X-Ratelimit-*` headers, when the route has a group. */
export interface EsiRateLimit {
  /** Rate-limit group, e.g. `killmail`. */
  group: string;
  /** Bucket size and window, e.g. `3600/15m`. */
  limit: string | null;
  /** Tokens left in the window. */
  remaining: number | null;
  /** Tokens used in the window. */
  used: number | null;
}

/** A successful (2xx) or not-modified (304) ESI response. */
export interface EsiResponse<T> {
  /** HTTP status: 2xx, or 304 when an `If-None-Match` ETag still matched. */
  status: number;
  /** Parsed JSON body; undefined on 304 or an empty body. */
  data: T | undefined;
  /** The full request URL. */
  url: string;
  /** `ETag`, for a later conditional request. */
  etag: string | null;
  /** `Expires` as ISO-8601: don't request the same URL again before this. */
  expiresAt: string | null;
  /** `Last-Modified` as ISO-8601. */
  lastModified: string | null;
  /** `X-Pages`, for paginated routes. */
  pages: number | null;
  /** The compatibility date ESI actually matched (`X-Compatibility-Date`). */
  compatibilityDate: string | null;
  /** Route's token bucket, if it has one. */
  rateLimit: EsiRateLimit | null;
  /** `X-Esi-Error-Limit-Remain`, if sent. */
  errorLimitRemain: number | null;
}

/** All pages of a paginated array route. */
export interface EsiPagedResult<T> {
  /** Items from every fetched page, in page order. */
  items: T[];
  /** Pages ESI reported (`X-Pages`). */
  pages: number;
  /** Pages actually fetched. */
  fetchedPages: number;
  /** True when `maxPages` stopped the fetch before the last page. */
  truncated: boolean;
  /** Earliest `Expires` across the fetched pages. */
  expiresAt: string | null;
  /** `Last-Modified` of the first page. */
  lastModified: string | null;
}

/** Options for a single request. */
export interface EsiRequestOptions {
  /** Query parameters; arrays are comma-joined. */
  query?: Record<string, string | number | boolean | Array<string | number>>;
  /** JSON body (POST only). */
  body?: unknown;
  /** Send `If-None-Match` with this ETag. */
  etag?: string | null;
  /** EVE SSO access token for an authenticated route. */
  accessToken?: string;
}

/** ESI answered with an error status that the client does not retry. */
export class EsiError extends Error {
  /** HTTP status. */
  readonly status: number;
  /** Request URL. */
  readonly url: string;
  /** Response body (ESI sends `{"error": "..."}`). */
  readonly body: string;

  /** Create an error for an ESI response. */
  constructor(message: string, status: number, url: string, body: string) {
    super(message);
    this.name = "EsiError";
    this.status = status;
    this.url = url;
    this.body = body;
  }
}

/**
 * ESI asked us to back off (HTTP 420/429, or the shared error budget ran low)
 * for longer than the caller is willing to wait. Nothing more was sent.
 */
export class EsiHoldError extends Error {
  /** Epoch ms when requests may resume. */
  readonly until: number;
  /** Why the client paused. */
  readonly reason: string;

  /** Create a hold error. */
  constructor(until: number, reason: string) {
    super(
      `ESI paused until ${
        new Date(until).toISOString()
      } (${reason}); request not sent`,
    );
    this.name = "EsiHoldError";
    this.until = until;
    this.reason = reason;
  }
}

/** Sleep that rejects when the signal aborts. */
function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error("aborted"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error("aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** Parse an integer header; null when absent or malformed. */
function intHeader(headers: Headers, name: string): number | null {
  const raw = headers.get(name);
  if (raw === null || raw.trim() === "") return null;
  const n = Number(raw);
  return Number.isFinite(n) ? Math.trunc(n) : null;
}

/** Parse an HTTP date header into ISO-8601; null when absent or malformed. */
function dateHeader(headers: Headers, name: string): string | null {
  const raw = headers.get(name);
  if (!raw) return null;
  const t = Date.parse(raw);
  return Number.isNaN(t) ? null : new Date(t).toISOString();
}

/**
 * `Expires` as ISO-8601, measured on our clock: ESI's `Expires` minus its
 * `Date` (the cache lifetime) added to `now`, so a skewed local clock neither
 * serves stale copies nor refetches early. Falls back to `Expires` as sent.
 */
function expiresOf(headers: Headers, now: number): string | null {
  const expires = dateHeader(headers, "Expires");
  const date = dateHeader(headers, "Date");
  if (expires === null || date === null) return expires;
  const lifetime = Date.parse(expires) - Date.parse(date);
  return new Date(now + Math.max(lifetime, 0)).toISOString();
}

/**
 * `Retry-After` in seconds, in either form (delta-seconds or HTTP-date).
 * `raw` is the header as sent; `seconds` is null when absent or unparseable.
 */
function retryAfterSeconds(
  headers: Headers,
  now: number,
): { raw: string | null; seconds: number | null } {
  const raw = headers.get("Retry-After");
  if (raw === null || raw.trim() === "") return { raw: null, seconds: null };
  if (/^\s*\d+\s*$/.test(raw)) return { raw, seconds: Number(raw) };
  const at = Date.parse(raw);
  if (Number.isNaN(at)) return { raw, seconds: null };
  return { raw, seconds: Math.max(0, Math.ceil((at - now) / 1000)) };
}

/** Pull ESI's `{"error": "..."}` message out of a body, else a short prefix. */
function errorText(body: string): string {
  try {
    const parsed = JSON.parse(body);
    if (parsed && typeof parsed.error === "string") return parsed.error;
  } catch {
    // not JSON
  }
  return body.length > 200 ? `${body.slice(0, 200)}…` : body;
}

/**
 * Polite client for ESI's public routes. One instance per run: it keeps the
 * request spacing and any pause in memory.
 */
export class EsiClient {
  /** Base URL requests resolve against. */
  readonly baseUrl: string;
  /** Compatibility date sent on every request. */
  readonly compatibilityDate: string;
  readonly #userAgent: string;
  readonly #language: string;
  readonly #tenant: string;
  readonly #minIntervalMs: number;
  readonly #errorLimitFloor: number;
  readonly #maxWaitMs: number;
  readonly #maxRetries: number;
  readonly #signal?: AbortSignal;
  readonly #log: EsiLogFn;
  readonly #fetch: typeof fetch;
  readonly #sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly #now: () => number;
  #lastRequestAt = Number.NEGATIVE_INFINITY;
  #pausedUntil: number;
  #pauseReason: string;
  #requests = 0;

  /** Create a client; throws if the User-Agent is blank. */
  constructor(options: EsiClientOptions) {
    if (!options.userAgent || options.userAgent.trim() === "") {
      throw new Error(
        "ESI needs a descriptive User-Agent with contact details (email or project URL)",
      );
    }
    this.baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
    this.compatibilityDate = options.compatibilityDate ??
      DEFAULT_COMPATIBILITY_DATE;
    this.#userAgent = options.userAgent.trim();
    this.#language = options.language ?? "en";
    this.#tenant = options.tenant ?? "tranquility";
    this.#minIntervalMs = Math.max(
      options.minIntervalMs ?? 100,
      MIN_INTERVAL_FLOOR_MS,
    );
    this.#errorLimitFloor = options.errorLimitFloor ?? 50;
    this.#maxWaitMs = (options.maxWaitSeconds ?? 120) * 1000;
    this.#maxRetries = options.maxRetries ?? 2;
    this.#signal = options.signal;
    this.#log = options.log ?? (() => {});
    this.#fetch = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.#sleep = options.sleep ?? defaultSleep;
    this.#now = options.now ?? Date.now;
    this.#pausedUntil = options.pausedUntil ?? 0;
    this.#pauseReason = options.pauseReason ?? "carried over from earlier run";
  }

  /** Epoch ms until which the client will not send (0 when not paused). */
  get pausedUntil(): number {
    return this.#pausedUntil;
  }

  /** Why the client is paused, if it is. */
  get pauseReason(): string {
    return this.#pauseReason;
  }

  /** Requests sent so far, retries included. */
  get requestCount(): number {
    return this.#requests;
  }

  /** Resolve a route path and query against the base URL, refusing anything off-host. */
  buildUrl(path: string, query?: EsiRequestOptions["query"]): string {
    if (
      !path.startsWith("/") || path.startsWith("//") || path.includes("..") ||
      /[?#\\\s]/.test(path) || /%(2e|2f|5c)/i.test(path)
    ) {
      throw new Error(
        `invalid ESI path ${
          JSON.stringify(path)
        }: must start with "/" and hold no query, fragment, "..", encoded "." "/" "\\" or whitespace`,
      );
    }
    const base = new URL(this.baseUrl);
    const basePath = base.pathname.replace(/\/+$/, "");
    const url = new URL(basePath + path, base);
    if (
      url.origin !== base.origin || !url.pathname.startsWith(basePath + "/")
    ) {
      throw new Error(
        `ESI path ${JSON.stringify(path)} leaves ${base.origin}${basePath}`,
      );
    }
    for (const [key, value] of Object.entries(query ?? {})) {
      url.searchParams.set(
        key,
        Array.isArray(value) ? value.join(",") : String(value),
      );
    }
    // URLSearchParams writes a space as "+", which only form decoding reads
    // as a space; send %20, which every decoder reads the same (a literal "+"
    // is already %2B, so this changes spaces only).
    url.search = url.searchParams.toString().replace(/\+/g, "%20");
    return url.toString();
  }

  /** GET a route. Returns 304 (no data) when `etag` still matches. */
  get<T>(
    path: string,
    options: Omit<EsiRequestOptions, "body"> = {},
  ): Promise<EsiResponse<T>> {
    return this.request<T>("GET", path, options);
  }

  /** POST a JSON body to a route (ESI's bulk lookups and route planner). */
  post<T>(
    path: string,
    body: unknown,
    options: Omit<EsiRequestOptions, "body" | "etag"> = {},
  ): Promise<EsiResponse<T>> {
    return this.request<T>("POST", path, { ...options, body });
  }

  /** GET every page of a paginated array route, up to `maxPages`. */
  async getAllPages<T>(
    path: string,
    options: {
      query?: EsiRequestOptions["query"];
      maxPages?: number;
      accessToken?: string;
    } = {},
  ): Promise<EsiPagedResult<T>> {
    const maxPages = Math.max(1, options.maxPages ?? 50);
    const first = await this.get<T[]>(path, {
      query: { ...options.query, page: 1 },
      accessToken: options.accessToken,
    });
    const items: T[] = [...asArray<T>(first.data, path)];
    const pages = first.pages ?? 1;
    let expiresAt = first.expiresAt;
    const last = Math.min(pages, maxPages);
    for (let page = 2; page <= last; page++) {
      const next = await this.get<T[]>(path, {
        query: { ...options.query, page },
        accessToken: options.accessToken,
      });
      if (
        next.pages !== first.pages || next.lastModified !== first.lastModified
      ) {
        throw new Error(
          `ESI ${path} changed while paging (page ${page}: X-Pages ${first.pages} -> ${next.pages}, ` +
            `Last-Modified ${first.lastModified} -> ${next.lastModified}); run again for a consistent snapshot`,
        );
      }
      items.push(...asArray<T>(next.data, path));
      if (
        next.expiresAt && (!expiresAt || next.expiresAt < expiresAt)
      ) expiresAt = next.expiresAt;
    }
    return {
      items,
      pages,
      fetchedPages: last,
      truncated: pages > last,
      expiresAt,
      lastModified: first.lastModified,
    };
  }

  /** Send one request with spacing, pauses and retries applied. */
  async request<T>(
    method: "GET" | "POST",
    path: string,
    options: EsiRequestOptions = {},
  ): Promise<EsiResponse<T>> {
    const url = this.buildUrl(path, options.query);
    const headers: Record<string, string> = {
      "Accept": "application/json",
      "Accept-Language": this.#language,
      "User-Agent": this.#userAgent,
      "X-Compatibility-Date": this.compatibilityDate,
      "X-Tenant": this.#tenant,
    };
    if (options.etag && method === "GET") {
      headers["If-None-Match"] = options.etag;
    }
    if (options.accessToken) {
      headers["Authorization"] = `Bearer ${options.accessToken}`;
    }
    let body: string | undefined;
    if (method === "POST") {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(options.body ?? null);
    }

    for (let attempt = 0;; attempt++) {
      await this.#waitTurn();
      let resp: Response;
      try {
        this.#requests++;
        this.#lastRequestAt = this.#now();
        resp = await this.#fetch(url, {
          method,
          headers,
          body,
          signal: this.#signal,
        });
      } catch (err) {
        if (this.#signal?.aborted || attempt >= this.#maxRetries) throw err;
        const backoff = 1000 * 2 ** attempt;
        this.#log("warning", "ESI request failed; retrying in {backoffMs} ms", {
          method,
          url,
          error: err instanceof Error ? err.message : String(err),
          backoffMs: backoff,
        });
        await this.#sleep(backoff, this.#signal);
        continue;
      }

      this.#checkErrorLimit(resp.headers);

      if (resp.status === 304 || (resp.status >= 200 && resp.status < 300)) {
        const text = resp.status === 304 ? "" : await resp.text();
        if (resp.status === 304) await resp.body?.cancel();
        let data: T | undefined;
        if (text.trim() !== "") {
          try {
            data = JSON.parse(text) as T;
          } catch {
            throw new EsiError(
              `ESI ${method} ${path}: HTTP ${resp.status} with a body that is not JSON`,
              resp.status,
              url,
              text.slice(0, 500),
            );
          }
        }
        this.#log("debug", "ESI {method} {path}: HTTP {status}", {
          method,
          path,
          status: resp.status,
        });
        return {
          status: resp.status,
          data,
          url,
          etag: resp.headers.get("ETag"),
          expiresAt: expiresOf(resp.headers, this.#now()),
          lastModified: dateHeader(resp.headers, "Last-Modified"),
          pages: intHeader(resp.headers, "X-Pages"),
          compatibilityDate: resp.headers.get("X-Compatibility-Date"),
          rateLimit: rateLimitOf(resp.headers),
          errorLimitRemain: intHeader(resp.headers, "X-Esi-Error-Limit-Remain"),
        };
      }

      const text = await resp.text();
      const retryAfter = retryAfterSeconds(resp.headers, this.#now());
      this.#log("warning", "ESI {method} {path}: HTTP {status}: {error}", {
        method,
        path,
        status: resp.status,
        error: errorText(text),
        retryAfter: resp.headers.get("Retry-After"),
        errorLimitRemain: resp.headers.get("X-Esi-Error-Limit-Remain"),
        rateLimitGroup: resp.headers.get("X-Ratelimit-Group"),
        rateLimitRemaining: resp.headers.get("X-Ratelimit-Remaining"),
      });

      if (resp.status === 420 || resp.status === 429) {
        const pauseSeconds = Math.max(
          retryAfter.seconds ?? 0,
          intHeader(resp.headers, "X-Esi-Error-Limit-Reset") ?? 0,
          MIN_RATE_LIMIT_PAUSE_SECONDS,
        );
        this.#pause(
          this.#now() + pauseSeconds * 1000,
          `HTTP ${resp.status} from ${method} ${path} (Retry-After ${
            retryAfter.raw ?? "none"
          })`,
        );
        // One retry after waiting out the pause, if the caller allows the wait
        // and ESI's Retry-After (when sent) was understood.
        const understood = retryAfter.raw === null ||
          retryAfter.seconds !== null;
        if (
          attempt === 0 && understood && pauseSeconds * 1000 <= this.#maxWaitMs
        ) continue;
        throw new EsiHoldError(this.#pausedUntil, this.#pauseReason);
      }

      if (resp.status >= 500 && attempt < this.#maxRetries) {
        const backoff = 1000 * 2 ** attempt;
        await this.#sleep(backoff, this.#signal);
        continue;
      }

      throw new EsiError(
        `ESI ${method} ${path}: HTTP ${resp.status}: ${errorText(text)}`,
        resp.status,
        url,
        text.slice(0, 2000),
      );
    }
  }

  /** Extend the pause; never shortens one already in place. */
  #pause(until: number, reason: string): void {
    if (until > this.#pausedUntil) {
      this.#pausedUntil = until;
      this.#pauseReason = reason;
    }
  }

  /** Pause until the error window resets when the shared error budget runs low. */
  #checkErrorLimit(headers: Headers): void {
    const remain = intHeader(headers, "X-Esi-Error-Limit-Remain");
    if (remain === null || remain > this.#errorLimitFloor) return;
    const reset = intHeader(headers, "X-Esi-Error-Limit-Reset") ?? 60;
    this.#pause(
      this.#now() + (reset + 1) * 1000,
      `ESI error budget low (${remain} left, floor ${this.#errorLimitFloor}); waiting for the window to reset`,
    );
    this.#log(
      "warning",
      "ESI error budget low ({remain} left); pausing {resetSeconds} s",
      { remain, resetSeconds: reset + 1, floor: this.#errorLimitFloor },
    );
  }

  /** Wait out any pause (or give up), then keep the minimum spacing. */
  async #waitTurn(): Promise<void> {
    const now = this.#now();
    if (this.#pausedUntil > now) {
      const wait = this.#pausedUntil - now;
      if (wait > this.#maxWaitMs) {
        throw new EsiHoldError(this.#pausedUntil, this.#pauseReason);
      }
      this.#log("warning", "ESI paused; waiting {waitMs} ms ({reason})", {
        waitMs: wait,
        reason: this.#pauseReason,
      });
      await this.#sleep(wait, this.#signal);
    }
    const since = this.#now() - this.#lastRequestAt;
    if (since < this.#minIntervalMs) {
      await this.#sleep(this.#minIntervalMs - since, this.#signal);
    }
  }
}

/** Read the `X-Ratelimit-*` headers; null when the route has no group. */
function rateLimitOf(headers: Headers): EsiRateLimit | null {
  const group = headers.get("X-Ratelimit-Group");
  if (!group) return null;
  return {
    group,
    limit: headers.get("X-Ratelimit-Limit"),
    remaining: intHeader(headers, "X-Ratelimit-Remaining"),
    used: intHeader(headers, "X-Ratelimit-Used"),
  };
}

/** Narrow a page body to an array, failing loudly if a route is not paginated. */
function asArray<T>(data: unknown, path: string): T[] {
  if (data === undefined) return [];
  if (!Array.isArray(data)) {
    throw new Error(`ESI ${path} did not return an array; it is not paginated`);
  }
  return data as T[];
}

/** Result of {@link lookupInBatches}. */
export interface BatchLookupResult<R> {
  /** Results of every batch ESI accepted. */
  results: R[];
  /** Ids ESI rejected on their own (each failed alone). */
  rejected: number[];
  /** Ids not looked up because `maxFailedRequests` was reached. */
  unprocessed: number[];
  /** Requests ESI rejected while isolating bad ids. */
  failedRequests: number;
}

/**
 * Look up ids in batches of `batchSize` for ESI's bulk POST routes, which fail
 * the whole batch when one id is bad. A rejected batch (`isBadInput`) is split
 * in halves to isolate the bad ids; when the first half of a rejected batch
 * succeeds, the second is known to be bad and is split without being sent.
 * Each rejected request costs ESI error budget, so after `maxFailedRequests`
 * the remaining ids are returned as `unprocessed` instead of being sent; the
 * results gathered so far are kept.
 */
export async function lookupInBatches<R>(
  ids: number[],
  batchSize: number,
  call: (batch: number[]) => Promise<R[]>,
  isBadInput: (err: unknown) => boolean,
  maxFailedRequests = 60,
): Promise<BatchLookupResult<R>> {
  const unique = [...new Set(ids)];
  const results: R[] = [];
  const rejected: number[] = [];
  const unprocessed: number[] = [];
  let failedRequests = 0;

  /** Look up `batch`; returns true if it held at least one bad id. */
  async function isolate(batch: number[], knownBad: boolean): Promise<boolean> {
    if (failedRequests >= maxFailedRequests) {
      unprocessed.push(...batch);
      return false;
    }
    if (!knownBad) {
      try {
        results.push(...await call(batch));
        return false;
      } catch (err) {
        if (!isBadInput(err)) throw err;
        failedRequests++;
      }
    }
    if (batch.length === 1) {
      rejected.push(batch[0]);
      return true;
    }
    const mid = Math.ceil(batch.length / 2);
    const leftBad = await isolate(batch.slice(0, mid), false);
    // A rejected batch whose first half was clean has its bad id(s) on the right.
    await isolate(
      batch.slice(mid),
      !leftBad && failedRequests < maxFailedRequests,
    );
    return true;
  }

  for (let i = 0; i < unique.length; i += batchSize) {
    await isolate(unique.slice(i, i + batchSize), false);
  }
  return { results, rejected, unprocessed, failedRequests };
}
