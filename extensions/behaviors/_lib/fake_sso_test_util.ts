/**
 * Test helpers: a fake EVE SSO that signs real RS256/ES256 access tokens with
 * keys generated per test, plus a URL-routed fake fetch. Used only by tests.
 *
 * @module
 */
import { base64url } from "./sso.ts";

/** A request the fake fetch saw. */
export interface Seen {
  method: string;
  url: string;
  headers: Headers;
  body: string | null;
}

/** Handler for one route: return a Response for the request. */
export type Handler = (req: Seen) => Response | Promise<Response>;

/** Fake fetch routing by "METHOD url-prefix"; unknown routes throw. */
export function routedFetch(routes: Record<string, Handler | Handler[]>) {
  const seen: Seen[] = [];
  const calls = new Map<string, number>();
  const fetchFn = async (input: RequestInfo | URL, init?: RequestInit) => {
    const req: Seen = {
      method: init?.method ?? "GET",
      url: String(input),
      headers: new Headers(init?.headers),
      body: typeof init?.body === "string" ? init.body : null,
    };
    seen.push(req);
    const key = Object.keys(routes).find((k) => {
      const [m, prefix] = k.split(" ");
      return m === req.method && req.url.startsWith(prefix);
    });
    if (!key) throw new Error(`unexpected request ${req.method} ${req.url}`);
    const n = calls.get(key) ?? 0;
    calls.set(key, n + 1);
    const route = routes[key];
    const handler = Array.isArray(route) ? route[n] : route;
    if (!handler) {
      throw new Error(`no response ${n + 1} for ${key}`);
    }
    return await handler(req);
  };
  return { fetch: fetchFn as typeof fetch, seen };
}

/** JSON response helper. */
export function json(
  body: unknown,
  status = 200,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

export const SSO = "https://login.eveonline.com";
export const METADATA_URL = `${SSO}/.well-known/oauth-authorization-server`;
export const CLIENT_ID = "0123456789abcdef0123456789abcdef";

/** The metadata document as the SSO served it on 2026-12-13. */
export const metadata = {
  issuer: SSO,
  authorization_endpoint: `${SSO}/v2/oauth/authorize`,
  token_endpoint: `${SSO}/v2/oauth/token`,
  userinfo_endpoint: `${SSO}/v2/oauth/verify`,
  revocation_endpoint: `${SSO}/v2/oauth/revoke`,
  jwks_uri: `${SSO}/oauth/jwks`,
  code_challenge_methods_supported: ["S256"],
};

/** Signing keys and a JWKS like the SSO's (one RSA, one EC key). */
export interface FakeKeys {
  rsa: CryptoKeyPair;
  ec: CryptoKeyPair;
  jwks: {
    keys: Array<Record<string, unknown>>;
    SkipUnresolvedJsonWebKeys: boolean;
  };
}

/** Generate an RS256 and an ES256 key pair and their JWKS. */
export async function fakeKeys(): Promise<FakeKeys> {
  const rsa = await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  ) as CryptoKeyPair;
  const ec = await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"],
  ) as CryptoKeyPair;
  const rsaJwk = await crypto.subtle.exportKey("jwk", rsa.publicKey);
  const ecJwk = await crypto.subtle.exportKey("jwk", ec.publicKey);
  return {
    rsa,
    ec,
    jwks: {
      keys: [
        {
          alg: "RS256",
          e: rsaJwk.e,
          kid: "JWT-Signature-Key",
          kty: "RSA",
          n: rsaJwk.n,
          use: "sig",
        },
        {
          alg: "ES256",
          crv: "P-256",
          kid: "8878a23f-test",
          kty: "EC",
          use: "sig",
          x: ecJwk.x,
          y: ecJwk.y,
        },
      ],
      SkipUnresolvedJsonWebKeys: true,
    },
  };
}

/** Claims of a typical EVE access token, overridable. */
export function claims(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  const now = Math.floor(Date.now() / 1000);
  return {
    scp: [
      "esi-characters.read_notifications.v1",
      "esi-corporations.read_structures.v1",
    ],
    jti: crypto.randomUUID(),
    kid: "JWT-Signature-Key",
    sub: "CHARACTER:EVE:2112000001",
    azp: CLIENT_ID,
    tenant: "tranquility",
    tier: "live",
    region: "world",
    aud: [CLIENT_ID, "EVE Online"],
    name: "Test Pilot",
    owner: "owner-hash-1",
    exp: now + 1199,
    iat: now,
    iss: SSO,
    ...overrides,
  };
}

/** Sign claims as a JWT with the fake RSA (default) or EC key. */
export async function signToken(
  keys: FakeKeys,
  payload: Record<string, unknown>,
  options: { alg?: "RS256" | "ES256"; kid?: string; key?: CryptoKey } = {},
): Promise<string> {
  const alg = options.alg ?? "RS256";
  const header = {
    alg,
    kid: options.kid ??
      (alg === "RS256" ? "JWT-Signature-Key" : "8878a23f-test"),
    typ: "JWT",
  };
  const enc = (o: unknown) =>
    base64url(new TextEncoder().encode(JSON.stringify(o)));
  const signed = `${enc(header)}.${enc(payload)}`;
  const key = options.key ??
    (alg === "RS256" ? keys.rsa.privateKey : keys.ec.privateKey);
  const sig = await crypto.subtle.sign(
    alg === "RS256" ? "RSASSA-PKCS1-v1_5" : { name: "ECDSA", hash: "SHA-256" },
    key,
    new TextEncoder().encode(signed),
  );
  return `${signed}.${base64url(new Uint8Array(sig))}`;
}
