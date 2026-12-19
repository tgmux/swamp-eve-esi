/**
 * EVE Single Sign-On (OAuth 2.0) for authenticated ESI routes.
 *
 * Follows CCP's SSO documentation (https://developers.eveonline.com/docs/services/sso/,
 * read 2026-12-13):
 *
 * - endpoints come from the metadata document
 *   (`/.well-known/oauth-authorization-server`), not hard-coded URLs;
 * - the authorization code flow always uses PKCE (S256). Without a client
 *   secret the token requests carry `client_id` (a public client); with one
 *   they use HTTP Basic authentication;
 * - access tokens are JWTs: the signature is checked against the SSO's JWKS
 *   (RS256 and ES256 keys are both published), `iss` must be the SSO, `aud`
 *   must contain the client id and `"EVE Online"`, and `exp` must lie ahead.
 *   `sub` is `CHARACTER:EVE:<id>`; `scp` holds the granted scopes (a string
 *   when only one was granted);
 * - every response to a refresh may carry a new refresh token, which replaces
 *   the old one; callers must store it before using the access token.
 *
 * Signatures are checked with WebCrypto, so no JWT library is bundled.
 *
 * @module
 */

/** The SSO's metadata document on Tranquility. */
export const DEFAULT_SSO_METADATA_URL =
  "https://login.eveonline.com/.well-known/oauth-authorization-server";

/** The fixed audience every EVE access token carries besides the client id. */
export const SSO_AUDIENCE = "EVE Online";

/** Issuers the SSO uses in `iss` (the docs say both forms occur). */
export const ACCEPTED_ISSUERS = [
  "https://login.eveonline.com",
  "https://login.eveonline.com/",
  "login.eveonline.com",
] as const;

/** Clock skew allowed when checking `exp`, in milliseconds. */
export const CLOCK_SKEW_MS = 30_000;

/** Endpoints from the SSO's metadata document. */
export interface SsoMetadata {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  revocation_endpoint?: string;
  jwks_uri: string;
}

/** The token endpoint's answer. */
export interface TokenResponse {
  access_token: string;
  /** Lifetime of the access token in seconds. */
  expires_in: number;
  token_type: string;
  /** A new refresh token; when present it replaces the old one. */
  refresh_token?: string;
}

/** What a verified access token says. */
export interface TokenClaims {
  characterId: number;
  characterName: string;
  /** Scopes granted to this token. */
  scopes: string[];
  /** Epoch ms when the access token expires. */
  expiresAt: number;
  /** Owner hash: changes when the character is transferred to another account. */
  owner: string | null;
}

/** The SSO refused a request, or answered with something unusable. */
export class SsoError extends Error {
  /** HTTP status, when the SSO answered. */
  readonly status: number | null;
  /** OAuth error code (`invalid_grant`, ...), when sent. */
  readonly oauthError: string | null;

  /** Create an SSO error. */
  constructor(
    message: string,
    status: number | null = null,
    oauthError: string | null = null,
  ) {
    super(message);
    this.name = "SsoError";
    this.status = status;
    this.oauthError = oauthError;
  }
}

/** Options for {@link SsoClient}. */
export interface SsoClientOptions {
  /** User-Agent sent on every request. */
  userAgent: string;
  /** The application's client id. */
  clientId: string;
  /** The application's secret; omit to act as a public (PKCE-only) client. */
  clientSecret?: string;
  /** Metadata document URL. Defaults to {@link DEFAULT_SSO_METADATA_URL}. */
  metadataUrl?: string;
  /** Per-request timeout in ms. Default 30 s. */
  timeoutMs?: number;
  /** Cancels requests. */
  signal?: AbortSignal;
  /** Injected for tests. Defaults to the global `fetch`. */
  fetch?: typeof fetch;
  /** Injected for tests. Defaults to `Date.now`. */
  now?: () => number;
}

// ---------------------------------------------------------------------------
// Encoding helpers
// ---------------------------------------------------------------------------

/** Base64url without padding (RFC 4648 §5). */
export function base64url(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Decode base64url (padding optional). */
export function fromBase64url(text: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9_-]*$/.test(text)) {
    throw new SsoError("token is not base64url");
  }
  const b64 = text.replace(/-/g, "+").replace(/_/g, "/");
  const bin = atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

/** A random base64url string of `bytes` random bytes. */
export function randomToken(bytes = 32): string {
  return base64url(crypto.getRandomValues(new Uint8Array(bytes)));
}

/** A PKCE verifier (32 random bytes) and its S256 challenge. */
export async function newPkce(): Promise<
  { verifier: string; challenge: string }
> {
  const verifier = randomToken(32);
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(verifier),
  );
  return { verifier, challenge: base64url(new Uint8Array(digest)) };
}

/** Read `{error, error_description}` from an OAuth error body. */
function oauthErrorOf(
  body: string,
): { code: string | null; text: string } {
  try {
    const parsed = JSON.parse(body);
    if (parsed && typeof parsed === "object") {
      const code = typeof parsed.error === "string" ? parsed.error : null;
      const desc = typeof parsed.error_description === "string"
        ? parsed.error_description
        : null;
      if (code || desc) {
        return { code, text: [code, desc].filter(Boolean).join(": ") };
      }
    }
  } catch {
    // not JSON
  }
  return {
    code: null,
    text: body.length > 200 ? `${body.slice(0, 200)}…` : body,
  };
}

// ---------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------

type Jwk = JsonWebKey & { kid?: string; alg?: string };

/** Talks to the EVE SSO for one run: metadata and keys are fetched once. */
export class SsoClient {
  readonly clientId: string;
  readonly #clientSecret?: string;
  readonly #userAgent: string;
  readonly #metadataUrl: string;
  readonly #timeoutMs: number;
  readonly #signal?: AbortSignal;
  readonly #fetch: typeof fetch;
  readonly #now: () => number;
  #metadata: Promise<SsoMetadata> | null = null;
  #keys: Jwk[] | null = null;
  #requests = 0;

  /** Create a client; throws on a blank client id or User-Agent. */
  constructor(options: SsoClientOptions) {
    if (!options.clientId || options.clientId.trim() === "") {
      throw new SsoError(
        "EVE SSO needs the application's clientId (global argument clientId)",
      );
    }
    if (!options.userAgent || options.userAgent.trim() === "") {
      throw new SsoError("EVE SSO requests need a User-Agent");
    }
    this.clientId = options.clientId.trim();
    this.#clientSecret = options.clientSecret?.trim() || undefined;
    this.#userAgent = options.userAgent.trim();
    this.#metadataUrl = options.metadataUrl ?? DEFAULT_SSO_METADATA_URL;
    this.#timeoutMs = options.timeoutMs ?? 30_000;
    this.#signal = options.signal;
    this.#fetch = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.#now = options.now ?? Date.now;
  }

  /** True when a client secret is configured (confidential client). */
  get confidential(): boolean {
    return this.#clientSecret !== undefined;
  }

  /** Requests sent to the SSO so far. */
  get requestCount(): number {
    return this.#requests;
  }

  /** Fetch (once) and check the metadata document. */
  metadata(): Promise<SsoMetadata> {
    this.#metadata ??= this.#loadMetadata();
    return this.#metadata;
  }

  async #loadMetadata(): Promise<SsoMetadata> {
    const resp = await this.#send(this.#metadataUrl, { method: "GET" }, true);
    const text = await resp.text();
    if (!resp.ok) {
      throw new SsoError(
        `SSO metadata ${this.#metadataUrl}: HTTP ${resp.status}`,
        resp.status,
      );
    }
    let meta: Partial<SsoMetadata>;
    try {
      meta = JSON.parse(text);
    } catch {
      throw new SsoError(`SSO metadata ${this.#metadataUrl} is not JSON`);
    }
    const host = new URL(this.#metadataUrl).host;
    for (
      const key of [
        "authorization_endpoint",
        "token_endpoint",
        "jwks_uri",
      ] as const
    ) {
      const value = meta[key];
      if (typeof value !== "string") {
        throw new SsoError(`SSO metadata lacks ${key}`);
      }
      const url = new URL(value);
      // Tokens and secrets go to these URLs: only over HTTPS, only to the SSO.
      if (url.protocol !== "https:" || url.host !== host) {
        throw new SsoError(
          `SSO metadata ${key} ${value} is not https on ${host}`,
        );
      }
    }
    if (meta.revocation_endpoint !== undefined) {
      const url = new URL(meta.revocation_endpoint);
      if (url.protocol !== "https:" || url.host !== host) {
        throw new SsoError(
          `SSO metadata revocation_endpoint ${meta.revocation_endpoint} is not https on ${host}`,
        );
      }
    }
    return meta as SsoMetadata;
  }

  /** The URL to open in a browser to start a login. */
  async authorizeUrl(params: {
    callbackUrl: string;
    scopes: string[];
    state: string;
    codeChallenge: string;
  }): Promise<string> {
    const meta = await this.metadata();
    const url = new URL(meta.authorization_endpoint);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("client_id", this.clientId);
    url.searchParams.set("redirect_uri", params.callbackUrl);
    url.searchParams.set("scope", params.scopes.join(" "));
    url.searchParams.set("state", params.state);
    url.searchParams.set("code_challenge", params.codeChallenge);
    url.searchParams.set("code_challenge_method", "S256");
    return url.toString();
  }

  /** Exchange an authorization code (with its PKCE verifier) for tokens. */
  exchangeCode(code: string, codeVerifier: string): Promise<TokenResponse> {
    return this.#token({
      grant_type: "authorization_code",
      code,
      code_verifier: codeVerifier,
    });
  }

  /** Get a new access token (and possibly a new refresh token). */
  refresh(refreshToken: string): Promise<TokenResponse> {
    return this.#token({
      grant_type: "refresh_token",
      refresh_token: refreshToken,
    });
  }

  /** Revoke a refresh token at the SSO. */
  async revoke(refreshToken: string): Promise<void> {
    const meta = await this.metadata();
    if (!meta.revocation_endpoint) {
      throw new SsoError("SSO metadata has no revocation_endpoint");
    }
    const resp = await this.#send(meta.revocation_endpoint, {
      method: "POST",
      ...this.#formRequest({
        token_type_hint: "refresh_token",
        token: refreshToken,
      }),
    });
    const text = await resp.text();
    if (!resp.ok) {
      const err = oauthErrorOf(text);
      throw new SsoError(
        `SSO revoke: HTTP ${resp.status}: ${err.text}`,
        resp.status,
        err.code,
      );
    }
  }

  async #token(form: Record<string, string>): Promise<TokenResponse> {
    const meta = await this.metadata();
    // Not retried: a refresh the SSO received but whose answer was lost may
    // already have replaced the refresh token we hold.
    const resp = await this.#send(meta.token_endpoint, {
      method: "POST",
      ...this.#formRequest(form),
    });
    const text = await resp.text();
    if (!resp.ok) {
      const err = oauthErrorOf(text);
      const hint = err.code === "invalid_grant"
        ? form.grant_type === "refresh_token"
          ? " (the refresh token was revoked or expired: log in again with ssoLogin)"
          : " (the code was already used or expired: start again with ssoLogin)"
        : "";
      throw new SsoError(
        `SSO token request (${form.grant_type}): HTTP ${resp.status}: ${err.text}${hint}`,
        resp.status,
        err.code,
      );
    }
    let body: Partial<TokenResponse>;
    try {
      body = JSON.parse(text);
    } catch {
      throw new SsoError("SSO token response is not JSON", resp.status);
    }
    if (
      typeof body.access_token !== "string" ||
      typeof body.expires_in !== "number"
    ) {
      throw new SsoError(
        "SSO token response lacks access_token or expires_in",
        resp.status,
      );
    }
    if (
      body.refresh_token !== undefined && typeof body.refresh_token !== "string"
    ) {
      throw new SsoError("SSO token response has a malformed refresh_token");
    }
    return body as TokenResponse;
  }

  /** Form body plus client authentication (Basic with a secret, else client_id). */
  #formRequest(form: Record<string, string>): RequestInit {
    const headers: Record<string, string> = {
      "Content-Type": "application/x-www-form-urlencoded",
    };
    const body = new URLSearchParams(form);
    if (this.#clientSecret) {
      headers["Authorization"] = `Basic ${
        btoa(`${this.clientId}:${this.#clientSecret}`)
      }`;
    } else {
      body.set("client_id", this.clientId);
    }
    return { headers, body: body.toString() };
  }

  /**
   * Verify an access token's signature and claims; returns what it grants.
   * Fetches the JWKS once per client, and again if the token names a key id
   * not in it (key rotation).
   */
  async verify(accessToken: string): Promise<TokenClaims> {
    const parts = accessToken.split(".");
    if (parts.length !== 3) throw new SsoError("access token is not a JWT");
    const [h, p, s] = parts;
    let header: { alg?: unknown; kid?: unknown };
    let payload: Record<string, unknown>;
    try {
      header = JSON.parse(new TextDecoder().decode(fromBase64url(h)));
      payload = JSON.parse(new TextDecoder().decode(fromBase64url(p)));
    } catch (err) {
      if (err instanceof SsoError) throw err;
      throw new SsoError("access token header or payload is not JSON");
    }
    const alg = header.alg;
    if (alg !== "RS256" && alg !== "ES256") {
      throw new SsoError(`access token algorithm ${String(alg)} not accepted`);
    }
    const kid = typeof header.kid === "string" ? header.kid : null;
    let key = await this.#findKey(kid, alg, false);
    if (!key) key = await this.#findKey(kid, alg, true);
    if (!key) {
      throw new SsoError(
        `no SSO signing key for kid ${String(kid)} and ${alg}`,
      );
    }
    const ok = await verifySignature(
      key,
      alg,
      new TextEncoder().encode(`${h}.${p}`),
      fromBase64url(s),
    );
    if (!ok) throw new SsoError("access token signature does not verify");

    const iss = payload.iss;
    if (
      typeof iss !== "string" ||
      !(ACCEPTED_ISSUERS as readonly string[]).includes(iss)
    ) {
      throw new SsoError(`access token issuer ${String(iss)} not accepted`);
    }
    const aud = Array.isArray(payload.aud)
      ? payload.aud
      : typeof payload.aud === "string"
      ? [payload.aud]
      : [];
    if (!aud.includes(this.clientId) || !aud.includes(SSO_AUDIENCE)) {
      throw new SsoError(
        `access token audience ${
          JSON.stringify(payload.aud)
        } lacks the client id or "${SSO_AUDIENCE}"`,
      );
    }
    if (typeof payload.exp !== "number") {
      throw new SsoError("access token has no exp");
    }
    const expiresAt = payload.exp * 1000;
    if (expiresAt + CLOCK_SKEW_MS <= this.#now()) {
      throw new SsoError(
        `access token expired at ${new Date(expiresAt).toISOString()}`,
      );
    }
    const sub = typeof payload.sub === "string"
      ? /^CHARACTER:EVE:(\d+)$/.exec(payload.sub)
      : null;
    if (!sub) {
      throw new SsoError(
        `access token subject ${String(payload.sub)} is not a character`,
      );
    }
    const scp = payload.scp;
    const scopes = Array.isArray(scp)
      ? scp.filter((x): x is string => typeof x === "string")
      : typeof scp === "string"
      ? [scp]
      : [];
    return {
      characterId: Number(sub[1]),
      characterName: typeof payload.name === "string" ? payload.name : "",
      scopes,
      expiresAt,
      owner: typeof payload.owner === "string" ? payload.owner : null,
    };
  }

  async #findKey(
    kid: string | null,
    alg: "RS256" | "ES256",
    reload: boolean,
  ): Promise<Jwk | null> {
    if (reload || this.#keys === null) {
      const meta = await this.metadata();
      const resp = await this.#send(meta.jwks_uri, { method: "GET" }, true);
      const text = await resp.text();
      if (!resp.ok) {
        throw new SsoError(`SSO JWKS: HTTP ${resp.status}`, resp.status);
      }
      let parsed: { keys?: unknown };
      try {
        parsed = JSON.parse(text);
      } catch {
        throw new SsoError("SSO JWKS is not JSON");
      }
      this.#keys = Array.isArray(parsed.keys) ? parsed.keys as Jwk[] : [];
    }
    const kty = alg === "RS256" ? "RSA" : "EC";
    return this.#keys.find((k) =>
      k.kty === kty && (k.alg === undefined || k.alg === alg) &&
      (k.use === undefined || k.use === "sig") &&
      (kid === null || k.kid === kid)
    ) ?? null;
  }

  /** One request with User-Agent and timeout; GETs retry once on 5xx or network errors. */
  async #send(
    url: string,
    init: RequestInit,
    retry = false,
  ): Promise<Response> {
    const headers = new Headers(init.headers);
    headers.set("User-Agent", this.#userAgent);
    headers.set("Accept", "application/json");
    for (let attempt = 0;; attempt++) {
      const signals = [AbortSignal.timeout(this.#timeoutMs)];
      if (this.#signal) signals.push(this.#signal);
      this.#requests++;
      try {
        const resp = await this.#fetch(url, {
          ...init,
          headers,
          // A redirected POST would carry the code or refresh token to
          // wherever it points; the SSO has no reason to redirect one.
          redirect: init.method === "POST" ? "error" : init.redirect,
          signal: AbortSignal.any(signals),
        });
        if (retry && resp.status >= 500 && attempt === 0) {
          await resp.body?.cancel();
          continue;
        }
        return resp;
      } catch (err) {
        if (!retry || attempt > 0 || this.#signal?.aborted) {
          throw new SsoError(
            `SSO request to ${new URL(url).host}${
              new URL(url).pathname
            } failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    }
  }
}

/** Check a JWS signature with WebCrypto. */
async function verifySignature(
  jwk: Jwk,
  alg: "RS256" | "ES256",
  signed: Uint8Array<ArrayBuffer>,
  signature: Uint8Array<ArrayBuffer>,
): Promise<boolean> {
  try {
    if (alg === "RS256") {
      const key = await crypto.subtle.importKey(
        "jwk",
        { kty: "RSA", n: jwk.n, e: jwk.e },
        { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
        false,
        ["verify"],
      );
      return await crypto.subtle.verify(
        "RSASSA-PKCS1-v1_5",
        key,
        signature,
        signed,
      );
    }
    const key = await crypto.subtle.importKey(
      "jwk",
      { kty: "EC", crv: jwk.crv, x: jwk.x, y: jwk.y },
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["verify"],
    );
    // A JWS ES256 signature is r || s (64 bytes), the form WebCrypto expects.
    return await crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      key,
      signature,
      signed,
    );
  } catch {
    return false;
  }
}
