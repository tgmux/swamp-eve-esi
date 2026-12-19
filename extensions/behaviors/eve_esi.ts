/**
 * EVE Online ESI behavior for swamp: read public data from CCP's ESI API
 * (https://esi.evetech.net) into versioned swamp data that workflows and CEL
 * expressions can use.
 *
 * Methods cover server status, character / corporation / alliance info with
 * their history, bulk id/name lookups and affiliations, killmails, sovereignty,
 * per-system kills and jumps, market history, route planning, and a generic
 * `request` method for any other public route.
 *
 * Every request follows ESI's etiquette (compatibility date, descriptive
 * User-Agent, request spacing, error-limit and rate-limit pauses). GET results
 * are stored with their `Expires` and `ETag`: a method run before `Expires`
 * reuses the stored copy without contacting ESI, and a later run sends
 * `If-None-Match`. A pause ESI imposes that outlasts `maxWaitSeconds` is
 * recorded as an `esi-hold` resource and honoured by later runs.
 *
 * `ansiblexScan` lists the Ansiblex jump bridges a logged-in character can see.
 *
 * Authenticated routes use EVE SSO: `ssoLogin` and `ssoComplete` log a
 * character in once (authorization code with PKCE), and its refresh token is
 * kept as a sensitive field in the vault. `request` with `characterId` then
 * calls an authenticated route as that character, refreshing the access token
 * when needed and storing the rotated refresh token before using it.
 *
 * @module
 */
import { z } from "npm:zod@4";
import {
  DEFAULT_BASE_URL,
  DEFAULT_COMPATIBILITY_DATE,
  ESI_LANGUAGES,
  EsiClient,
  EsiError,
  type EsiLogLevel,
  lookupInBatches,
  MIN_INTERVAL_FLOOR_MS,
} from "./_lib/esi_client.ts";
import {
  DEFAULT_SSO_METADATA_URL,
  newPkce,
  randomToken,
  SsoClient,
  SsoError,
} from "./_lib/sso.ts";

// ---------------------------------------------------------------------------
// Global arguments
// ---------------------------------------------------------------------------

/** Global arguments shared by every method of an `eve-esi` behavior. */
export const GlobalArgsSchema = z.object({
  userAgent: z.string().trim().min(8).describe(
    "User-Agent sent on every request. ESI asks for contact details: an email address or project URL, plus app name and version.",
  ),
  compatibilityDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).default(
    DEFAULT_COMPATIBILITY_DATE,
  ).describe(
    "ESI compatibility date (X-Compatibility-Date) that pins response shapes. List valid dates with the request method on /meta/compatibility-dates.",
  ),
  baseUrl: z.url({ protocol: /^https$/ }).default(DEFAULT_BASE_URL).describe(
    "ESI base URL.",
  ),
  tenant: z.enum(["tranquility", "singularity"]).default("tranquility")
    .describe(
      "ESI tenant (X-Tenant): tranquility (live) or singularity (test server).",
    ),
  language: z.enum(ESI_LANGUAGES).default("en").describe(
    "Accept-Language for localized names.",
  ),
  minIntervalMs: z.number().int().min(MIN_INTERVAL_FLOOR_MS).default(100)
    .describe("Minimum spacing between requests in milliseconds (floor 50)."),
  errorLimitFloor: z.number().int().min(10).max(99).default(50).describe(
    "Pause when ESI's shared error budget (X-Esi-Error-Limit-Remain, 100 per minute per IP) is at or below this.",
  ),
  maxWaitSeconds: z.number().int().min(0).max(900).default(120).describe(
    "Longest pause ESI imposes that a run waits out; a longer one fails the run and records an esi-hold.",
  ),
  clientId: z.string().trim().min(1).optional().describe(
    "EVE SSO application client id (developers.eveonline.com). Needed only for the sso* methods and authenticated requests.",
  ),
  clientSecret: z.string().trim().min(1).optional().meta({ sensitive: true })
    .describe(
      "EVE SSO application secret, e.g. ${{ vault.get(<vault>, EVE_SSO_SECRET) }}. Omit to log in as a public client with PKCE only.",
    ),
  callbackUrl: z.url().optional().describe(
    "Callback URL registered with the SSO application. The browser is sent there after login; nothing needs to listen on it: copy the URL from the address bar into ssoComplete.",
  ),
  ssoMetadataUrl: z.url({ protocol: /^https$/ }).default(
    DEFAULT_SSO_METADATA_URL,
  ).describe(
    "EVE SSO metadata document (/.well-known/oauth-authorization-server); endpoints are read from it.",
  ),
});

/** Validated global arguments. */
export type GlobalArgs = z.infer<typeof GlobalArgsSchema>;

// ---------------------------------------------------------------------------
// Resource schemas
// ---------------------------------------------------------------------------

/** Wrap a data schema in the stored envelope (request URL and cache metadata). */
function envelope<T extends z.ZodType>(data: T) {
  return z.object({
    url: z.string().describe("Request URL"),
    fetchedAt: z.string().describe("When ESI last answered (ISO-8601)"),
    expiresAt: z.string().nullable().describe(
      "ESI's Expires: the data won't change before this",
    ),
    lastModified: z.string().nullable(),
    etag: z.string().nullable(),
    compatibilityDate: z.string().describe("Compatibility date requested"),
    tenant: z.string(),
    language: z.string(),
    source: z.enum(["esi", "not-modified", "stored"]).describe(
      "esi: fetched now; not-modified: ESI confirmed the stored copy (304); stored: reused before Expires without a request",
    ),
    data,
  });
}

const ServerStatus = z.looseObject({
  players: z.number(),
  server_version: z.string(),
  start_time: z.string(),
  vip: z.boolean().optional(),
});

const Character = z.looseObject({
  name: z.string(),
  corporation_id: z.number(),
  alliance_id: z.number().optional(),
  faction_id: z.number().optional(),
  birthday: z.string(),
  security_status: z.number().optional(),
});

const CorporationHistory = z.array(z.looseObject({
  corporation_id: z.number(),
  record_id: z.number(),
  start_date: z.string(),
  is_deleted: z.boolean().optional(),
}));

const Corporation = z.looseObject({
  name: z.string(),
  ticker: z.string(),
  member_count: z.number(),
  alliance_id: z.number().optional(),
  ceo_id: z.number().optional(),
  creator_id: z.number().optional(),
  date_founded: z.string().optional(),
  enlisted_faction_id: z.number().optional(),
  home_station_id: z.number().optional(),
  war_eligible: z.boolean().optional(),
});

const AllianceHistory = z.array(z.looseObject({
  alliance_id: z.number().optional(),
  record_id: z.number(),
  start_date: z.string(),
  is_deleted: z.boolean().optional(),
}));

const Alliance = z.looseObject({
  name: z.string(),
  ticker: z.string(),
  creator_corporation_id: z.number(),
  creator_id: z.number(),
  date_founded: z.string(),
  executor_corporation_id: z.number().optional(),
  faction_id: z.number().optional(),
});

const Killmail = z.looseObject({
  killmail_id: z.number(),
  killmail_time: z.string(),
  solar_system_id: z.number(),
  moon_id: z.number().optional(),
  war_id: z.number().optional(),
  victim: z.looseObject({
    ship_type_id: z.number(),
    damage_taken: z.number(),
    character_id: z.number().optional(),
    corporation_id: z.number().optional(),
    alliance_id: z.number().optional(),
    faction_id: z.number().optional(),
  }),
  attackers: z.array(z.looseObject({
    damage_done: z.number(),
    final_blow: z.boolean(),
    security_status: z.number(),
    character_id: z.number().optional(),
    corporation_id: z.number().optional(),
    alliance_id: z.number().optional(),
    ship_type_id: z.number().optional(),
    weapon_type_id: z.number().optional(),
  })),
});

const NamedId = z.object({ id: z.number(), name: z.string() });

const NamesResult = z.object({
  requested: z.number().describe("Unique ids asked for"),
  resolved: z.array(z.object({
    id: z.number(),
    name: z.string(),
    category: z.string(),
  })),
  unresolved: z.array(z.number()).describe("Ids ESI could not resolve"),
  unprocessed: z.array(z.number()).describe(
    "Ids not looked up: the run stopped isolating invalid ids to protect ESI's error budget",
  ),
  fetchedAt: z.string(),
});

const IdsResult = z.object({
  requested: z.number().describe("Unique names asked for"),
  alliances: z.array(NamedId),
  characters: z.array(NamedId),
  constellations: z.array(NamedId),
  corporations: z.array(NamedId),
  factions: z.array(NamedId),
  inventory_types: z.array(NamedId),
  regions: z.array(NamedId),
  stations: z.array(NamedId),
  systems: z.array(NamedId),
  agents: z.array(NamedId),
  other: z.record(z.string(), z.array(NamedId)).describe(
    "Categories ESI returned that this version does not know",
  ),
  unmatched: z.array(z.string()).describe(
    "Names (compared case-insensitively) that matched nothing",
  ),
  fetchedAt: z.string(),
});

const Affiliation = z.object({
  character_id: z.number(),
  corporation_id: z.number(),
  alliance_id: z.number().optional(),
  faction_id: z.number().optional(),
});

const AffiliationsResult = z.object({
  requested: z.number(),
  affiliations: z.array(Affiliation),
  rejected: z.array(z.number()).describe("Ids ESI rejected as invalid"),
  unprocessed: z.array(z.number()).describe(
    "Ids not looked up: the run stopped isolating invalid ids to protect ESI's error budget",
  ),
  fetchedAt: z.string(),
});

const SovereigntySystems = z.looseObject({
  solar_systems: z.array(z.looseObject({
    solar_system_id: z.number(),
    claim: z.record(z.string(), z.unknown()),
  })),
});

const SovereigntyCampaigns = z.array(z.looseObject({
  campaign_id: z.number(),
  solar_system_id: z.number(),
  event_type: z.string(),
  start_time: z.string(),
}));

const SystemKills = z.array(z.object({
  system_id: z.number(),
  npc_kills: z.number(),
  ship_kills: z.number(),
  pod_kills: z.number(),
}));

const SystemJumps = z.array(z.object({
  system_id: z.number(),
  ship_jumps: z.number(),
}));

const MarketHistory = z.array(z.object({
  date: z.string(),
  average: z.number(),
  highest: z.number(),
  lowest: z.number(),
  volume: z.number(),
  order_count: z.number(),
}));

const RouteResult = z.object({
  origin: z.number(),
  destination: z.number(),
  preference: z.string(),
  securityPenalty: z.number().nullable(),
  avoidSystems: z.array(z.number()),
  connections: z.array(z.object({ from: z.number(), to: z.number() })),
  systems: z.array(z.number()).describe("Systems on the route, in order"),
  jumps: z.number(),
  fetchedAt: z.string(),
});

const RequestResult = z.object({
  method: z.enum(["GET", "POST"]),
  characterId: z.number().nullable().optional().describe(
    "Character whose SSO token authenticated the request; null for public routes",
  ),
  path: z.string(),
  query: z.record(z.string(), z.unknown()),
  url: z.string(),
  allPages: z.boolean(),
  status: z.number(),
  pages: z.number().nullable(),
  fetchedPages: z.number(),
  truncated: z.boolean().describe(
    "True when ESI had more pages than were stored",
  ),
  expiresAt: z.string().nullable(),
  etag: z.string().nullable(),
  compatibilityDate: z.string(),
  tenant: z.string(),
  language: z.string(),
  source: z.enum(["esi", "not-modified"]),
  fetchedAt: z.string(),
  data: z.unknown(),
});

/** Stored form of a `request` result. */
type RequestRecord = z.infer<typeof RequestResult>;

const StructureInfo = z.object({
  structureId: z.number(),
  name: z.string(),
  typeId: z.number().nullable().describe(
    "Structure type (35841 = Ansiblex Jump Bridge); ESI may omit it",
  ),
  solarSystemId: z.number().describe("System the structure is in"),
  ownerCorporationId: z.number(),
  position: z.object({ x: z.number(), y: z.number(), z: z.number() })
    .nullable(),
  fromSystemName: z.string().nullable().describe(
    'FROM in a "FROM » TO - label" name',
  ),
  toSystemName: z.string().nullable().describe(
    'TO in a "FROM » TO - label" name: where the bridge leads',
  ),
  toSystemId: z.number().nullable().describe(
    "toSystemName resolved with POST /universe/ids; null if not resolved",
  ),
  label: z.string().nullable().describe("Text after TO, if any"),
  expiresAt: z.string().nullable(),
  etag: z.string().nullable(),
  source: z.enum(["esi", "not-modified", "stored"]),
});

/** Stored form of one structure looked up by `ansiblexScan`. */
type StructureInfoRecord = z.infer<typeof StructureInfo>;

const AnsiblexScan = z.object({
  characterId: z.number().describe("Character the search ran as"),
  scannedAt: z.string(),
  compatibilityDate: z.string(),
  tenant: z.string(),
  search: z.object({
    url: z.string(),
    fetchedAt: z.string(),
    expiresAt: z.string().nullable(),
    etag: z.string().nullable(),
    source: z.enum(["esi", "not-modified", "stored"]),
    structureIds: z.array(z.number()).describe(
      "Structures whose name contains the search text",
    ),
  }),
  bridges: z.array(StructureInfo).describe(
    "Ansiblex jump bridges, by structure id",
  ),
  otherStructures: z.array(StructureInfo).describe(
    "Structures the search found that are not Ansiblexes",
  ),
  forbidden: z.array(z.object({
    structureId: z.number(),
    checkedAt: z.string().describe("When ESI last refused it"),
  })).describe(
    "Structures ESI refused (403: not on their access list); asked again after forbiddenRecheckHours",
  ),
  missing: z.array(z.number()).describe("Structures ESI no longer knows (404)"),
  unprocessed: z.array(z.number()).describe(
    "Structures not looked up: maxStructures or maxForbidden reached (looked up first next run)",
  ),
  complete: z.boolean().describe(
    "True when every structure found was looked up and nothing looks truncated: bridges absent from this scan are gone. False: treat it as a partial list (see incomplete)",
  ),
  incomplete: z.array(z.string()).describe(
    "Why complete is false; empty when it is true",
  ),
  lastNonEmptyBridges: z.number().describe(
    "Bridges in the latest scan whose search found something (carried over empty searches, reset by allowEmpty)",
  ),
  importText: z.string().describe(
    'Bridge names, one per line ("FROM » TO - label"), for a bridge-list importer',
  ),
});

/** Stored form of an `ansiblexScan` result. */
type AnsiblexScanRecord = z.infer<typeof AnsiblexScan>;

const Hold = z.object({
  until: z.string().describe("Requests resume after this (ISO-8601)"),
  reason: z.string(),
  recordedAt: z.string(),
});

const Scope = z.string().regex(/^[a-z0-9_.-]+\.v\d+$/).describe(
  "An ESI scope, e.g. esi-characters.read_notifications.v1",
);

const SsoLogin = z.object({
  state: z.string().describe("Random value the SSO hands back with the code"),
  codeVerifier: z.string().meta({ sensitive: true }).describe(
    "PKCE verifier for this login",
  ),
  clientId: z.string(),
  callbackUrl: z.string(),
  scopes: z.array(z.string()),
  authorizeUrl: z.string().describe("Open this in a browser to log in"),
  createdAt: z.string(),
  expiresAt: z.string().describe("Complete the login before this"),
});

type SsoLoginRecord = z.infer<typeof SsoLogin>;

const SsoToken = z.object({
  characterId: z.number(),
  characterName: z.string(),
  owner: z.string().nullable().describe(
    "Owner hash: changes when the character moves to another account",
  ),
  clientId: z.string(),
  scopes: z.array(z.string()).describe("Scopes granted"),
  refreshToken: z.string().meta({ sensitive: true }),
  accessToken: z.string().meta({ sensitive: true }),
  accessValidUntil: z.string(),
  loggedInAt: z.string(),
  refreshedAt: z.string(),
});

type SsoTokenRecord = z.infer<typeof SsoToken>;

/** Stored form of a GET result. */
type Envelope<T> = {
  url: string;
  fetchedAt: string;
  expiresAt: string | null;
  lastModified: string | null;
  etag: string | null;
  compatibilityDate: string;
  tenant: string;
  language: string;
  source: "esi" | "not-modified" | "stored";
  data: T;
};

// ---------------------------------------------------------------------------
// Method arguments
// ---------------------------------------------------------------------------

const EntityId = z.number().int().positive();

const Label = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,62}$/).default("latest")
  .describe(
    "Names the stored result (e.g. names-<label>), so several lookups can be kept side by side.",
  );

const IdList = z.array(EntityId).min(1).max(10_000);

const CharacterArgs = z.object({
  characterId: EntityId.describe("Character id"),
  history: z.boolean().default(true).describe(
    "Also fetch the corporation history",
  ),
});

const CorporationArgs = z.object({
  corporationId: EntityId.describe("Corporation id"),
  history: z.boolean().default(true).describe(
    "Also fetch the alliance history",
  ),
});

const AllianceArgs = z.object({
  allianceId: EntityId.describe("Alliance id"),
  corporations: z.boolean().default(true).describe(
    "Also fetch the member corporation ids",
  ),
});

const KillmailArgs = z.object({
  killmailId: EntityId.describe("Killmail id"),
  killmailHash: z.string().regex(/^[0-9a-f]{40}$/).describe(
    "Killmail hash (40 hex characters, e.g. from zKillboard)",
  ),
});

const NamesArgs = z.object({
  ids: IdList.describe(
    "Ids to name (characters, corporations, alliances, factions, types, systems, ...); sent in batches of 1000",
  ),
  label: Label,
});

const IdsArgs = z.object({
  names: z.array(z.string().min(1).max(100)).min(1).max(5_000).describe(
    "Exact names to resolve to ids; sent in batches of 500",
  ),
  label: Label,
});

const AffiliationsArgs = z.object({
  characterIds: IdList.describe(
    "Character ids; sent in batches of 1000",
  ),
  label: Label,
});

const SovereigntyArgs = z.object({
  campaigns: z.boolean().default(true).describe(
    "Also fetch the active sovereignty campaigns",
  ),
});

const MarketHistoryArgs = z.object({
  regionId: EntityId.describe("Region id, e.g. 10000002 (The Forge)"),
  typeId: EntityId.describe("Item type id"),
});

const RouteArgs = z.object({
  origin: EntityId.describe("Origin solar system id"),
  destination: EntityId.describe("Destination solar system id"),
  preference: z.enum(["Shorter", "Safer", "LessSecure"]).default("Shorter"),
  securityPenalty: z.number().int().min(0).max(100).optional().describe(
    "Strictness of the preference (ESI default 50)",
  ),
  avoidSystems: z.array(EntityId).max(1000).default([]),
  connections: z.array(z.object({ from: EntityId, to: EntityId })).max(1000)
    .default([]).describe(
      "Extra one-way connections, e.g. jump bridges",
    ),
  label: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,62}$/).optional().describe(
    "Store as route-<label> instead of route-<origin>-<destination>, to keep variants apart",
  ),
});

const RequestArgs = z.object({
  method: z.enum(["GET", "POST"]).default("GET"),
  path: z.string().describe(
    "Route path as in the ESI spec, e.g. /incursions or /wars/{war_id} with the id filled in",
  ),
  query: z.record(
    z.string(),
    z.union([z.string(), z.number(), z.boolean()]),
  ).default({}),
  body: z.unknown().optional().describe("JSON body for POST"),
  allPages: z.boolean().default(false).describe(
    "Follow X-Pages and concatenate every page (array routes only)",
  ),
  maxPages: z.number().int().min(1).max(500).default(50),
  characterId: EntityId.optional().describe(
    "Call the route as this character, with the SSO token ssoComplete stored for it",
  ),
  scopes: z.array(Scope).max(50).optional().describe(
    "Scopes the route needs; checked against the token before sending, so a missing scope costs no ESI error budget",
  ),
  label: Label,
});

const AnsiblexScanArgs = z.object({
  characterId: EntityId.describe(
    "Character to search as (logged in with ssoLogin with the scopes esi-search.search_structures.v1 and esi-universe.read_structures.v1); it sees the bridges on its access lists",
  ),
  maxStructures: z.number().int().min(1).max(2000).default(500).describe(
    "Most structure requests to send in one run (copies still before their Expires are reused and do not count); the rest are listed as unprocessed and requested first next run",
  ),
  maxForbidden: z.number().int().min(1).max(50).default(10).describe(
    "Stop looking structures up after this many 403s (each costs ESI error budget); the rest are listed as unprocessed",
  ),
  resolveDestinations: z.boolean().default(true).describe(
    "Resolve destination system names to ids with POST /universe/ids",
  ),
  forbiddenRecheckHours: z.number().min(0).max(720).default(24).describe(
    "Ask again about a structure ESI refused only after this many hours (each refusal costs ESI error budget)",
  ),
  allowEmpty: z.boolean().default(false).describe(
    "Accept a search that finds nothing as complete even though the previous scan had bridges (otherwise it is marked incomplete, so an importer does not remove the whole network)",
  ),
});

const SsoLoginArgs = z.object({
  scopes: z.array(Scope).min(1).max(100).describe(
    "Scopes to request; the SSO application must have them enabled",
  ),
});

const SsoCompleteArgs = z.object({
  redirectUrl: z.string().min(1).max(4096).describe(
    "The full URL the browser landed on after login (it carries code and state)",
  ),
});

const SsoRevokeArgs = z.object({
  characterId: EntityId.describe(
    "Character whose stored token to revoke and delete",
  ),
});

// ---------------------------------------------------------------------------
// Context and helpers
// ---------------------------------------------------------------------------

/** Handle returned by `writeResource`. */
type DataHandle = { name: string };

/** The parts of swamp's method context these methods use. */
interface MethodContext {
  globalArgs: GlobalArgs;
  methodName?: string;
  signal?: AbortSignal;
  logger: {
    debug(message: string, properties?: Record<string, unknown>): void;
    info(message: string, properties?: Record<string, unknown>): void;
    warning(message: string, properties?: Record<string, unknown>): void;
  };
  writeResource: (
    specName: string,
    name: string,
    data: Record<string, unknown>,
  ) => Promise<DataHandle>;
  readResource?: (
    name: string,
    version?: number,
  ) => Promise<Record<string, unknown> | null>;
  queryData?: (predicate: string) => Promise<unknown[]>;
  deleteResource?: (name: string) => Promise<void>;
}

/** Test hook: methods accept an injected fetch (stripped by swamp's argument parsing). */
type Injected = { _fetch?: typeof fetch };

/** Method result. */
type MethodResult = { dataHandles: DataHandle[] };

const HOLD_INSTANCE = "esi-hold";

/** Latest hold any `eve-esi` behavior in the repo recorded (ESI's limits are per IP). */
async function storedHold(
  context: MethodContext,
): Promise<{ until: number; reason: string } | null> {
  const candidates: unknown[] = [];
  if (context.readResource) {
    candidates.push(await context.readResource(HOLD_INSTANCE));
  }
  if (context.queryData) {
    try {
      const records = await context.queryData(
        `modelType == "${behavior.type}" && name == "${HOLD_INSTANCE}"`,
      );
      for (const r of records) {
        candidates.push((r as { attributes?: unknown }).attributes);
      }
    } catch (err) {
      context.logger.warning(
        "could not read holds of other eve-esi behaviors: {error}",
        { error: err instanceof Error ? err.message : String(err) },
      );
    }
  }
  let best: { until: number; reason: string } | null = null;
  for (const c of candidates) {
    const rec = c as { until?: unknown; reason?: unknown } | null | undefined;
    if (typeof rec?.until !== "string") continue;
    const until = Date.parse(rec.until);
    if (Number.isNaN(until) || (best && best.until >= until)) continue;
    best = {
      until,
      reason: typeof rec.reason === "string" ? rec.reason : "unknown",
    };
  }
  return best;
}

/**
 * Build a client for this run, honouring a hold an earlier run recorded, and
 * record a new hold if ESI makes us back off longer than `maxWaitSeconds`.
 */
async function withClient<T extends MethodResult>(
  context: MethodContext,
  injected: Injected,
  fn: (client: EsiClient) => Promise<T>,
): Promise<T> {
  const g = context.globalArgs;
  const method = context.methodName ?? "method";
  const hold = await storedHold(context);
  const activeHold = hold && hold.until > Date.now() ? hold : null;
  const log = (
    level: EsiLogLevel,
    message: string,
    properties: Record<string, unknown>,
  ) => context.logger[level](message, properties);
  const client = new EsiClient({
    userAgent: g.userAgent,
    baseUrl: g.baseUrl,
    compatibilityDate: g.compatibilityDate,
    language: g.language,
    tenant: g.tenant,
    minIntervalMs: g.minIntervalMs,
    errorLimitFloor: g.errorLimitFloor,
    maxWaitSeconds: g.maxWaitSeconds,
    pausedUntil: activeHold?.until ?? 0,
    pauseReason: activeHold
      ? `${activeHold.reason} (recorded by an earlier run)`
      : undefined,
    signal: context.signal,
    fetch: injected._fetch,
    log,
  });
  context.logger.info(
    "ESI {method}: starting ({tenant}, compatibility date {date})",
    {
      method,
      tenant: g.tenant,
      date: g.compatibilityDate,
    },
  );
  // Persist a pause still in force when the run ends, however it ends
  // (success, ESI error, give-up, abort), so the next run does not send into it.
  const recordPause = async () => {
    const until = client.pausedUntil;
    if (until <= Date.now() || until <= (hold?.until ?? 0)) return;
    try {
      await context.writeResource("hold", HOLD_INSTANCE, {
        until: new Date(until).toISOString(),
        reason: client.pauseReason,
        recordedAt: new Date().toISOString(),
      });
      context.logger.warning(
        "ESI asked us to back off until {until}; recorded as {instance} so later runs wait",
        { until: new Date(until).toISOString(), instance: HOLD_INSTANCE },
      );
    } catch (err) {
      context.logger.warning("could not record ESI back-off: {error}", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };
  let result: T;
  try {
    result = await fn(client);
  } catch (err) {
    await recordPause();
    throw err;
  }
  await recordPause();
  context.logger.info(
    "ESI {method}: stored {count} result(s) with {requests} request(s)",
    {
      method,
      count: result.dataHandles.length,
      requests: client.requestCount,
    },
  );
  return result;
}

/** A fetched (or reused) GET result, ready to store. */
type Fetched<T> = { spec: string; instance: string; envelope: Envelope<T> };

/**
 * GET a route, honouring ESI's cache through the stored copy `instance`: one
 * still before its `Expires` (or any, when `immutable`) is reused without a
 * request; an expired one is revalidated with `If-None-Match`. Stores nothing:
 * pass the results to {@link storeAll} once every request has succeeded.
 */
async function cachedGet<T>(
  client: EsiClient,
  context: MethodContext,
  spec: string,
  instance: string,
  path: string,
  options: {
    query?: Record<string, string | number>;
    immutable?: boolean;
  } = {},
): Promise<Fetched<T>> {
  const g = context.globalArgs;
  const url = client.buildUrl(path, options.query);
  const stored = context.readResource
    ? await context.readResource(instance) as Envelope<T> | null
    : null;
  const usable = stored !== null && stored.url === url &&
    stored.compatibilityDate === client.compatibilityDate &&
    stored.tenant === g.tenant &&
    (options.immutable || stored.language === g.language) &&
    stored.data !== undefined;
  let env: Envelope<T>;
  if (
    usable &&
    (options.immutable ||
      (stored.expiresAt !== null && Date.parse(stored.expiresAt) > Date.now()))
  ) {
    env = { ...stored, source: "stored" };
  } else {
    const resp = await client.get<T>(path, {
      query: options.query,
      etag: usable ? stored.etag : null,
    });
    const fetchedAt = new Date().toISOString();
    if (resp.status === 304 && usable) {
      env = {
        ...stored,
        fetchedAt,
        expiresAt: resp.expiresAt,
        lastModified: resp.lastModified ?? stored.lastModified,
        etag: resp.etag ?? stored.etag,
        source: "not-modified",
      };
    } else {
      if (resp.data === undefined) {
        throw new EsiError(
          `ESI GET ${path}: HTTP ${resp.status} without a body`,
          resp.status,
          url,
          "",
        );
      }
      env = {
        url,
        fetchedAt,
        expiresAt: resp.expiresAt,
        lastModified: resp.lastModified,
        etag: resp.etag,
        compatibilityDate: client.compatibilityDate,
        tenant: g.tenant,
        language: g.language,
        source: "esi",
        data: resp.data,
      };
    }
  }
  context.logger.info("{instance}: {source}, fresh until {expiresAt}", {
    instance,
    source: env.source,
    expiresAt: options.immutable ? "forever" : env.expiresAt ?? "unknown",
  });
  return { spec, instance, envelope: env };
}

/**
 * Store fetched results, after every request of the method has succeeded. A
 * stored copy reused before its `Expires` is not written again, so reuse never
 * pushes older versions out of the retention window.
 */
async function storeAll(
  context: MethodContext,
  fetched: Array<Fetched<unknown>>,
): Promise<MethodResult> {
  const dataHandles: DataHandle[] = [];
  for (const f of fetched) {
    if (f.envelope.source === "stored") continue;
    dataHandles.push(
      await context.writeResource(
        f.spec,
        f.instance,
        f.envelope as unknown as Record<string, unknown>,
      ),
    );
  }
  return { dataHandles };
}

/**
 * Recognize ESI's "an id in this batch is invalid" answer for a bulk route by
 * status and message (checked 2026-12-11), so other 400/404s (a wrong base
 * URL, a rejected header) fail at once instead of being bisected.
 */
function badBatch(status: number, message: RegExp): (err: unknown) => boolean {
  return (err) =>
    err instanceof EsiError && err.status === status &&
    message.test(err.message);
}

/** `POST /universe/names`: 404 "Ensure all IDs are valid before resolving." */
const isBadNamesBatch = badBatch(404, /ensure all ids are valid/i);

/** `POST /characters/affiliation`: 400 "Invalid character ID". */
const isBadAffiliationBatch = badBatch(400, /invalid character id/i);

// ---------------------------------------------------------------------------
// Ansiblex jump bridges
// ---------------------------------------------------------------------------

/** SDE type id of the Ansiblex Jump Bridge. */
export const ANSIBLEX_TYPE_ID = 35841;

/**
 * Search text: the in-game bridge names read "FROM » TO - label". ESI's search
 * needs at least 3 characters, so the spaces are part of it.
 */
export const ANSIBLEX_SEARCH = " \u00bb ";

/**
 * A search result count that is a multiple of this may be ESI's cap rather
 * than every match (not yet checked against Tranquility).
 */
const SEARCH_SUSPECT_CAP = 500;

/** Scopes `ansiblexScan` needs. */
export const ANSIBLEX_SCOPES = [
  "esi-search.search_structures.v1",
  "esi-universe.read_structures.v1",
];

/** Split a bridge name "FROM » TO - label" into its parts; null if it is not one. */
export function parseBridgeName(
  name: string,
): { from: string; to: string; label: string | null } | null {
  const m = /^\s*(\S+)\s*\u00bb\s*(\S+)(?:\s+-\s*(.*?))?\s*$/u.exec(name);
  if (!m) return null;
  return { from: m[1], to: m[2], label: m[3] ? m[3] : null };
}

/** `GET /universe/structures/{id}` body (checked against the 2026-08-18 spec). */
type StructureBody = {
  name?: unknown;
  owner_id?: unknown;
  solar_system_id?: unknown;
  type_id?: unknown;
  position?: { x?: unknown; y?: unknown; z?: unknown };
};

/** Validate a structure body and describe it; throws on a body without its required fields. */
function describeStructure(
  structureId: number,
  body: StructureBody | undefined,
  url: string,
  status: number,
): Omit<StructureInfoRecord, "expiresAt" | "etag" | "source"> {
  if (
    !body || typeof body.name !== "string" ||
    !Number.isInteger(body.solar_system_id) || !Number.isInteger(body.owner_id)
  ) {
    throw new EsiError(
      `ESI GET /universe/structures/${structureId}: response lacks name, solar_system_id or owner_id`,
      status,
      url,
      JSON.stringify(body ?? null).slice(0, 500),
    );
  }
  const p = body.position;
  const position = p && typeof p.x === "number" && typeof p.y === "number" &&
      typeof p.z === "number"
    ? { x: p.x, y: p.y, z: p.z }
    : null;
  const parsed = parseBridgeName(body.name);
  return {
    structureId,
    name: body.name,
    typeId: Number.isInteger(body.type_id) ? body.type_id as number : null,
    solarSystemId: body.solar_system_id as number,
    ownerCorporationId: body.owner_id as number,
    position,
    fromSystemName: parsed?.from ?? null,
    toSystemName: parsed?.to ?? null,
    toSystemId: null,
    label: parsed?.label ?? null,
  };
}

/** An Ansiblex by type, or (when ESI omits the type) by its "FROM » TO" name. */
function isAnsiblex(s: StructureInfoRecord): boolean {
  return s.typeId === ANSIBLEX_TYPE_ID ||
    (s.typeId === null && s.toSystemName !== null);
}

/** True when a stored copy is still before its Expires. */
const fresh = (expiresAt: string | null | undefined): boolean =>
  typeof expiresAt === "string" && Date.parse(expiresAt) > Date.now();

// ---------------------------------------------------------------------------
// EVE SSO
// ---------------------------------------------------------------------------

const SSO_LOGIN_INSTANCE = "sso-login";

/** How long a started login can be completed. */
const SSO_LOGIN_TTL_MS = 15 * 60_000;

/** Refresh an access token that expires within this. */
const ACCESS_TOKEN_MARGIN_MS = 60_000;

/** Stored instance name of a character's token. */
const ssoInstance = (characterId: number) => `sso-${characterId}`;

/** An SSO client from the global arguments; fails clearly without a client id. */
function ssoClient(context: MethodContext, injected: Injected): SsoClient {
  const g = context.globalArgs;
  if (!g.clientId) {
    throw new Error(
      "EVE SSO needs the global argument clientId (and callbackUrl to log in); see the README",
    );
  }
  return new SsoClient({
    userAgent: g.userAgent,
    clientId: g.clientId,
    clientSecret: g.clientSecret,
    metadataUrl: g.ssoMetadataUrl,
    signal: context.signal,
    fetch: injected._fetch,
  });
}

/** True when `granted` covers every scope in `needed`. */
function missingScopes(granted: string[], needed: string[]): string[] {
  const have = new Set(granted);
  return needed.filter((s) => !have.has(s));
}

/**
 * A valid access token for `characterId`: the stored one while it has more
 * than a minute left, else a refreshed one. A rotated refresh token is stored
 * before the access token is used, so a failure later in the run cannot lose
 * it. Swamp runs one method of a behavior at a time, so two runs never refresh
 * the same token at once.
 */
async function accessTokenFor(
  context: MethodContext,
  injected: Injected,
  characterId: number,
  neededScopes: string[],
): Promise<{ token: string; validUntil: number; handle: DataHandle | null }> {
  const instance = ssoInstance(characterId);
  let stored: SsoTokenRecord | null;
  try {
    stored = context.readResource
      ? await context.readResource(instance) as SsoTokenRecord | null
      : null;
  } catch (err) {
    if ((err as { code?: string })?.code === "secret_not_found") {
      throw new Error(
        `the vault no longer holds the SSO token of character ${characterId}; log in again with ssoLogin`,
      );
    }
    throw err;
  }
  if (!stored) {
    throw new Error(
      `no SSO token stored for character ${characterId} (${instance}); log in with ssoLogin and ssoComplete`,
    );
  }
  const g = context.globalArgs;
  if (g.clientId && stored.clientId !== g.clientId) {
    throw new Error(
      `the token of character ${characterId} was issued to client ${stored.clientId}, not ${g.clientId}; log in again`,
    );
  }
  const missing = missingScopes(stored.scopes, neededScopes);
  if (missing.length > 0) {
    throw new Error(
      `the token of character ${characterId} lacks scope(s) ${
        missing.join(", ")
      }; log in again with them`,
    );
  }
  if (
    Date.parse(stored.accessValidUntil) - ACCESS_TOKEN_MARGIN_MS >
      Date.now()
  ) {
    return {
      token: stored.accessToken,
      validUntil: Date.parse(stored.accessValidUntil),
      handle: null,
    };
  }

  const sso = ssoClient(context, injected);
  const resp = await sso.refresh(stored.refreshToken);
  // The SSO may have replaced the refresh token: keep the new one even if the
  // access token turns out to be unusable.
  const refreshToken = resp.refresh_token ?? stored.refreshToken;
  let claims;
  try {
    claims = await sso.verify(resp.access_token);
  } catch (err) {
    if (refreshToken !== stored.refreshToken) {
      await context.writeResource("ssoToken", instance, {
        ...stored,
        refreshToken,
        refreshedAt: new Date().toISOString(),
      });
    }
    throw err;
  }
  if (claims.characterId !== characterId) {
    throw new SsoError(
      `refreshed token is for character ${claims.characterId}, not ${characterId}`,
    );
  }
  if (stored.owner && claims.owner && claims.owner !== stored.owner) {
    context.logger.warning(
      "character {characterId} changed owner (transferred to another account) since login",
      { characterId },
    );
  }
  const record: SsoTokenRecord = {
    ...stored,
    characterName: claims.characterName || stored.characterName,
    owner: claims.owner ?? stored.owner,
    scopes: claims.scopes,
    refreshToken,
    accessToken: resp.access_token,
    accessValidUntil: new Date(claims.expiresAt).toISOString(),
    refreshedAt: new Date().toISOString(),
  };
  let handle: DataHandle;
  try {
    handle = await context.writeResource("ssoToken", instance, record);
  } catch (err) {
    throw new Error(
      `refreshed the SSO token of character ${characterId} but could not store it (${
        err instanceof Error ? err.message : String(err)
      }); if the SSO rotated the refresh token, log in again`,
    );
  }
  context.logger.info(
    "SSO: refreshed the access token of {name} ({characterId}), valid until {expiresAt}",
    {
      name: record.characterName,
      characterId,
      expiresAt: record.accessValidUntil,
    },
  );
  const stillMissing = missingScopes(claims.scopes, neededScopes);
  if (stillMissing.length > 0) {
    throw new Error(
      `the token of character ${characterId} lacks scope(s) ${
        stillMissing.join(", ")
      }; log in again with them`,
    );
  }
  return { token: resp.access_token, validUntil: claims.expiresAt, handle };
}

/** Pull `code` and `state` out of the callback URL (or a bare query string). */
function callbackParams(
  redirectUrl: string,
): { code: string | null; state: string | null; error: string | null } {
  const trimmed = redirectUrl.trim();
  let params: URLSearchParams;
  try {
    params = new URL(trimmed).searchParams;
  } catch {
    params = new URLSearchParams(trimmed.replace(/^[^?]*\?/, ""));
  }
  const error = params.get("error");
  return {
    code: params.get("code"),
    state: params.get("state"),
    error: error
      ? [error, params.get("error_description")].filter(Boolean).join(": ")
      : null,
  };
}

/** Constant-time comparison of two strings. */
function sameText(a: string, b: string): boolean {
  const x = new TextEncoder().encode(a);
  const y = new TextEncoder().encode(b);
  if (x.length !== y.length) return false;
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

/** Resource lifetime and retention: the last 10 versions of each result. */
const keep = { lifetime: "infinite" as const, garbageCollection: 10 };

/** Retention for hourly snapshots that ESI does not keep (two weeks of hours). */
const keepHourly = { lifetime: "infinite" as const, garbageCollection: 336 };

/** Retention for sovereignty snapshots (cached 5 min by ESI). */
const keepSov = { lifetime: "infinite" as const, garbageCollection: 48 };

// ---------------------------------------------------------------------------
// Behavior
// ---------------------------------------------------------------------------

/** The `@telecommuting/eve-esi` behavior type. */
export const behavior = {
  type: "@telecommuting/eve-esi",
  version: "2026.12.18.1",
  upgrades: [
    {
      toVersion: "2026.12.13.1",
      description:
        "Add optional EVE SSO arguments (clientId, clientSecret, callbackUrl, ssoMetadataUrl); existing values are unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.12.18.1",
      description:
        "Add the ansiblexScan method; global arguments are unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
  ],
  globalArguments: GlobalArgsSchema,
  resources: {
    status: {
      description: "Tranquility server status (GET /status)",
      schema: envelope(ServerStatus),
      ...keep,
    },
    character: {
      description: "Public character info (GET /characters/{id})",
      schema: envelope(Character),
      ...keep,
    },
    corporationHistory: {
      description:
        "A character's corporation history (GET /characters/{id}/corporationhistory)",
      schema: envelope(CorporationHistory),
      ...keep,
    },
    corporation: {
      description: "Public corporation info (GET /corporations/{id})",
      schema: envelope(Corporation),
      ...keep,
    },
    allianceHistory: {
      description:
        "A corporation's alliance history (GET /corporations/{id}/alliancehistory)",
      schema: envelope(AllianceHistory),
      ...keep,
    },
    alliance: {
      description: "Public alliance info (GET /alliances/{id})",
      schema: envelope(Alliance),
      ...keep,
    },
    allianceCorporations: {
      description:
        "Member corporation ids of an alliance (GET /alliances/{id}/corporations)",
      schema: envelope(z.array(z.number())),
      ...keep,
    },
    killmail: {
      description: "A killmail (GET /killmails/{id}/{hash})",
      schema: envelope(Killmail),
      ...keep,
    },
    names: {
      description: "Ids resolved to names (POST /universe/names)",
      schema: NamesResult,
      ...keep,
    },
    ids: {
      description: "Names resolved to ids (POST /universe/ids)",
      schema: IdsResult,
      ...keep,
    },
    affiliations: {
      description:
        "Current corporation, alliance and faction of characters (POST /characters/affiliation)",
      schema: AffiliationsResult,
      ...keep,
    },
    sovereignty: {
      description:
        "Sovereignty claim of every system (GET /sovereignty/systems)",
      schema: envelope(SovereigntySystems),
      ...keepSov,
    },
    sovereigntyCampaigns: {
      description: "Active sovereignty campaigns (GET /sovereignty/campaigns)",
      schema: envelope(SovereigntyCampaigns),
      ...keepSov,
    },
    systemKills: {
      description:
        "NPC, ship and pod kills per system in the last hour (GET /universe/system_kills)",
      schema: envelope(SystemKills),
      ...keepHourly,
    },
    systemJumps: {
      description:
        "Jumps per system in the last hour (GET /universe/system_jumps)",
      schema: envelope(SystemJumps),
      ...keepHourly,
    },
    marketHistory: {
      description:
        "Daily market history of one type in one region (GET /markets/{region}/history)",
      schema: envelope(MarketHistory),
      ...keep,
    },
    route: {
      description:
        "Route between two systems (POST /route/{origin}/{destination})",
      schema: RouteResult,
      ...keep,
    },
    response: {
      description: "Result of the generic request method",
      schema: RequestResult,
      ...keep,
    },
    ansiblex: {
      description:
        "Ansiblex jump bridges a character can see (ansiblex-<characterId>), from ESI's structure search and /universe/structures",
      schema: AnsiblexScan,
      ...keep,
    },
    hold: {
      description:
        "Back-off ESI imposed that outlasted maxWaitSeconds; later runs send nothing before `until`",
      schema: Hold,
      lifetime: "infinite" as const,
      garbageCollection: 10,
    },
    ssoLogin: {
      description:
        "A login started by ssoLogin and not yet completed (state and PKCE verifier)",
      schema: SsoLogin,
      lifetime: "infinite" as const,
      garbageCollection: 1,
      display: false,
    },
    ssoToken: {
      description:
        "A character's EVE SSO tokens (sso-<characterId>); the tokens themselves are kept in the vault",
      schema: SsoToken,
      lifetime: "infinite" as const,
      garbageCollection: 2,
      display: false,
    },
  },
  methods: {
    status: {
      description:
        "Fetch the server status: players online, version, start time",
      kind: "read" as const,
      arguments: z.object({}),
      execute: (
        args: Injected,
        context: MethodContext,
      ): Promise<MethodResult> =>
        withClient(context, args, async (client) => {
          const fetched = await cachedGet<z.infer<typeof ServerStatus>>(
            client,
            context,
            "status",
            "status",
            "/status",
          );
          context.logger.info("{players} players online, version {version}", {
            players: fetched.envelope.data.players,
            version: fetched.envelope.data.server_version,
          });
          return storeAll(context, [fetched]);
        }),
    },

    character: {
      description:
        "Fetch a character's public info and corporation history (stored as character-<id> and corphistory-<id>)",
      kind: "read" as const,
      arguments: CharacterArgs,
      execute: (
        args: z.infer<typeof CharacterArgs> & Injected,
        context: MethodContext,
      ): Promise<MethodResult> =>
        withClient(context, args, async (client) => {
          const id = args.characterId;
          const fetched: Array<Fetched<unknown>> = [
            await cachedGet(
              client,
              context,
              "character",
              `character-${id}`,
              `/characters/${id}`,
            ),
          ];
          if (args.history !== false) {
            fetched.push(
              await cachedGet(
                client,
                context,
                "corporationHistory",
                `corphistory-${id}`,
                `/characters/${id}/corporationhistory`,
              ),
            );
          }
          return storeAll(context, fetched);
        }),
    },

    corporation: {
      description:
        "Fetch a corporation's public info and alliance history (stored as corporation-<id> and alliancehistory-<id>)",
      kind: "read" as const,
      arguments: CorporationArgs,
      execute: (
        args: z.infer<typeof CorporationArgs> & Injected,
        context: MethodContext,
      ): Promise<MethodResult> =>
        withClient(context, args, async (client) => {
          const id = args.corporationId;
          const fetched: Array<Fetched<unknown>> = [
            await cachedGet(
              client,
              context,
              "corporation",
              `corporation-${id}`,
              `/corporations/${id}`,
            ),
          ];
          if (args.history !== false) {
            fetched.push(
              await cachedGet(
                client,
                context,
                "allianceHistory",
                `alliancehistory-${id}`,
                `/corporations/${id}/alliancehistory`,
              ),
            );
          }
          return storeAll(context, fetched);
        }),
    },

    alliance: {
      description:
        "Fetch an alliance's public info and member corporations (stored as alliance-<id> and alliancecorps-<id>)",
      kind: "read" as const,
      arguments: AllianceArgs,
      execute: (
        args: z.infer<typeof AllianceArgs> & Injected,
        context: MethodContext,
      ): Promise<MethodResult> =>
        withClient(context, args, async (client) => {
          const id = args.allianceId;
          const fetched: Array<Fetched<unknown>> = [
            await cachedGet(
              client,
              context,
              "alliance",
              `alliance-${id}`,
              `/alliances/${id}`,
            ),
          ];
          if (args.corporations !== false) {
            fetched.push(
              await cachedGet(
                client,
                context,
                "allianceCorporations",
                `alliancecorps-${id}`,
                `/alliances/${id}/corporations`,
              ),
            );
          }
          return storeAll(context, fetched);
        }),
    },

    killmail: {
      description:
        "Fetch a killmail by id and hash (stored as killmail-<id>; killmails never change, so a stored one is reused)",
      kind: "read" as const,
      arguments: KillmailArgs,
      execute: (
        args: z.infer<typeof KillmailArgs> & Injected,
        context: MethodContext,
      ): Promise<MethodResult> =>
        withClient(context, args, async (client) => {
          const fetched = await cachedGet(
            client,
            context,
            "killmail",
            `killmail-${args.killmailId}`,
            `/killmails/${args.killmailId}/${args.killmailHash}`,
            { immutable: true },
          );
          return storeAll(context, [fetched]);
        }),
    },

    resolveNames: {
      description:
        "Resolve ids to names and categories (stored as names-<label>); invalid ids are isolated and listed as unresolved",
      kind: "read" as const,
      arguments: NamesArgs,
      execute: (
        args: z.infer<typeof NamesArgs> & Injected,
        context: MethodContext,
      ): Promise<MethodResult> =>
        withClient(context, args, async (client) => {
          type Named = { id: number; name: string; category: string };
          const result = await lookupInBatches<Named>(
            args.ids,
            1000,
            async (batch) =>
              (await client.post<Named[]>("/universe/names", batch)).data ??
                [],
            isBadNamesBatch,
          );
          const unique = new Set(args.ids);
          if (result.unprocessed.length > 0) {
            context.logger.warning(
              "stopped isolating invalid ids after {failed} rejected requests; {count} ids not looked up (listed as unprocessed)",
              {
                failed: result.failedRequests,
                count: result.unprocessed.length,
              },
            );
          }
          const handle = await context.writeResource(
            "names",
            `names-${args.label ?? "latest"}`,
            {
              requested: unique.size,
              resolved: result.results,
              unresolved: result.rejected,
              unprocessed: result.unprocessed,
              fetchedAt: new Date().toISOString(),
            },
          );
          context.logger.info("resolved {resolved} of {requested} ids", {
            resolved: result.results.length,
            requested: unique.size,
          });
          return { dataHandles: [handle] };
        }),
    },

    resolveIds: {
      description:
        "Resolve exact names to ids, grouped by category (stored as ids-<label>)",
      kind: "read" as const,
      arguments: IdsArgs,
      execute: (
        args: z.infer<typeof IdsArgs> & Injected,
        context: MethodContext,
      ): Promise<MethodResult> =>
        withClient(context, args, async (client) => {
          const categories = [
            "agents",
            "alliances",
            "characters",
            "constellations",
            "corporations",
            "factions",
            "inventory_types",
            "regions",
            "stations",
            "systems",
          ] as const;
          const merged: Record<string, Array<{ id: number; name: string }>> =
            Object.fromEntries(categories.map((c) => [c, []]));
          const other: Record<string, Array<{ id: number; name: string }>> = {};
          const unique = [...new Set(args.names)];
          for (let i = 0; i < unique.length; i += 500) {
            const resp = await client.post<
              Record<string, Array<{ id: number; name: string }>>
            >("/universe/ids", unique.slice(i, i + 500));
            for (const [category, entries] of Object.entries(resp.data ?? {})) {
              if (!Array.isArray(entries)) continue;
              const known = (categories as readonly string[]).includes(
                category,
              );
              if (!known) {
                context.logger.warning(
                  "ESI returned unknown id category {category}; stored under other",
                  { category },
                );
              }
              ((known ? merged : other)[category] ??= []).push(...entries);
            }
          }
          const matched = new Set(
            [...Object.values(merged), ...Object.values(other)].flat().map((
              e,
            ) => e.name.toLowerCase()),
          );
          const handle = await context.writeResource(
            "ids",
            `ids-${args.label ?? "latest"}`,
            {
              requested: unique.length,
              ...merged,
              other,
              unmatched: unique.filter((n) => !matched.has(n.toLowerCase())),
              fetchedAt: new Date().toISOString(),
            },
          );
          return { dataHandles: [handle] };
        }),
    },

    affiliations: {
      description:
        "Current corporation, alliance and faction of up to 10,000 characters (stored as affiliations-<label>)",
      kind: "read" as const,
      arguments: AffiliationsArgs,
      execute: (
        args: z.infer<typeof AffiliationsArgs> & Injected,
        context: MethodContext,
      ): Promise<MethodResult> =>
        withClient(context, args, async (client) => {
          type Aff = z.infer<typeof Affiliation>;
          const result = await lookupInBatches<Aff>(
            args.characterIds,
            1000,
            async (batch) =>
              (await client.post<Aff[]>("/characters/affiliation", batch))
                .data ?? [],
            isBadAffiliationBatch,
          );
          if (result.unprocessed.length > 0) {
            context.logger.warning(
              "stopped isolating invalid ids after {failed} rejected requests; {count} ids not looked up (listed as unprocessed)",
              {
                failed: result.failedRequests,
                count: result.unprocessed.length,
              },
            );
          }
          const handle = await context.writeResource(
            "affiliations",
            `affiliations-${args.label ?? "latest"}`,
            {
              requested: new Set(args.characterIds).size,
              affiliations: result.results,
              rejected: result.rejected,
              unprocessed: result.unprocessed,
              fetchedAt: new Date().toISOString(),
            },
          );
          return { dataHandles: [handle] };
        }),
    },

    sovereignty: {
      description:
        "Sovereignty claim of every system, and active campaigns (stored as sov-systems and sov-campaigns)",
      kind: "read" as const,
      arguments: SovereigntyArgs,
      execute: (
        args: z.infer<typeof SovereigntyArgs> & Injected,
        context: MethodContext,
      ): Promise<MethodResult> =>
        withClient(context, args, async (client) => {
          const fetched: Array<Fetched<unknown>> = [
            await cachedGet(
              client,
              context,
              "sovereignty",
              "sov-systems",
              "/sovereignty/systems",
            ),
          ];
          if (args.campaigns !== false) {
            fetched.push(
              await cachedGet(
                client,
                context,
                "sovereigntyCampaigns",
                "sov-campaigns",
                "/sovereignty/campaigns",
              ),
            );
          }
          return storeAll(context, fetched);
        }),
    },

    systemActivity: {
      description:
        "Kills and jumps per system for the last hour (stored as system-kills and system-jumps). ESI keeps no history: an hour not fetched is lost",
      kind: "read" as const,
      arguments: z.object({}),
      execute: (
        args: Injected,
        context: MethodContext,
      ): Promise<MethodResult> =>
        withClient(context, args, async (client) => {
          const kills = await cachedGet(
            client,
            context,
            "systemKills",
            "system-kills",
            "/universe/system_kills",
          );
          const jumps = await cachedGet(
            client,
            context,
            "systemJumps",
            "system-jumps",
            "/universe/system_jumps",
          );
          return storeAll(context, [kills, jumps]);
        }),
    },

    marketHistory: {
      description:
        "Daily market history of one type in one region (stored as market-history-<region>-<type>)",
      kind: "read" as const,
      arguments: MarketHistoryArgs,
      execute: (
        args: z.infer<typeof MarketHistoryArgs> & Injected,
        context: MethodContext,
      ): Promise<MethodResult> =>
        withClient(context, args, async (client) => {
          const fetched = await cachedGet(
            client,
            context,
            "marketHistory",
            `market-history-${args.regionId}-${args.typeId}`,
            `/markets/${args.regionId}/history`,
            { query: { type_id: args.typeId } },
          );
          return storeAll(context, [fetched]);
        }),
    },

    route: {
      description:
        "Plan a stargate route between two systems, optionally avoiding systems or adding jump bridges (stored as route-<origin>-<destination>, or route-<label>)",
      kind: "read" as const,
      arguments: RouteArgs,
      execute: (
        args: z.infer<typeof RouteArgs> & Injected,
        context: MethodContext,
      ): Promise<MethodResult> =>
        withClient(context, args, async (client) => {
          const avoid = args.avoidSystems ?? [];
          const connections = args.connections ?? [];
          const preference = args.preference ?? "Shorter";
          const body: Record<string, unknown> = { preference };
          if (args.securityPenalty !== undefined) {
            body.security_penalty = args.securityPenalty;
          }
          if (avoid.length > 0) body.avoid_systems = [...new Set(avoid)];
          if (connections.length > 0) body.connections = connections;
          const resp = await client.post<{ route: number[] }>(
            `/route/${args.origin}/${args.destination}`,
            body,
          );
          const systems = resp.data?.route;
          if (
            !Array.isArray(systems) ||
            !systems.every((id) => Number.isInteger(id))
          ) {
            throw new EsiError(
              `ESI POST /route/${args.origin}/${args.destination}: response has no route array`,
              resp.status,
              resp.url,
              JSON.stringify(resp.data ?? null).slice(0, 500),
            );
          }
          const handle = await context.writeResource(
            "route",
            args.label
              ? `route-${args.label}`
              : `route-${args.origin}-${args.destination}`,
            {
              origin: args.origin,
              destination: args.destination,
              preference,
              securityPenalty: args.securityPenalty ?? null,
              avoidSystems: avoid,
              connections,
              systems,
              jumps: Math.max(systems.length - 1, 0),
              fetchedAt: new Date().toISOString(),
            },
          );
          context.logger.info("{jumps} jumps", {
            jumps: Math.max(systems.length - 1, 0),
          });
          return { dataHandles: [handle] };
        }),
    },

    request: {
      description:
        "Call any ESI route not covered by another method, with the same etiquette and caching for single-page GETs (stored as request-<label>). With characterId it calls an authenticated route as that character",
      kind: "read" as const,
      arguments: RequestArgs,
      execute: (
        args: z.infer<typeof RequestArgs> & Injected,
        context: MethodContext,
      ): Promise<MethodResult> =>
        withClient(context, args, async (client) => {
          const g = context.globalArgs;
          const method = args.method ?? "GET";
          const query = args.query ?? {};
          const instance = `request-${args.label ?? "latest"}`;
          if (method === "GET" && args.body !== undefined) {
            throw new Error("body is only sent with method POST");
          }
          if (method === "POST" && args.body === undefined) {
            throw new Error("method POST needs a body");
          }
          if (method === "POST" && args.allPages) {
            throw new Error("allPages applies to method GET only");
          }
          const url = client.buildUrl(args.path, query);
          const characterId = args.characterId ?? null;
          if (characterId === null && (args.scopes ?? []).length > 0) {
            throw new Error("scopes apply only with characterId");
          }
          // The token is fetched (and refreshed if needed) only when a request
          // is actually sent, not when a stored copy is reused.
          let accessToken: string | undefined;
          const bearer = async (): Promise<string | undefined> => {
            if (characterId === null) return undefined;
            accessToken ??= (await accessTokenFor(
              context,
              args,
              characterId,
              args.scopes ?? [],
            )).token;
            return accessToken;
          };
          const common = {
            method,
            characterId,
            path: args.path,
            query,
            url,
            compatibilityDate: client.compatibilityDate,
            tenant: g.tenant,
            language: g.language,
          };
          const fetchedAt = new Date().toISOString();
          let record: RequestRecord;
          if (method === "GET" && args.allPages) {
            const paged = await client.getAllPages<unknown>(args.path, {
              query,
              maxPages: args.maxPages ?? 50,
              accessToken: await bearer(),
            });
            if (paged.truncated) {
              context.logger.warning(
                "stopped after {fetched} of {pages} pages (maxPages)",
                { fetched: paged.fetchedPages, pages: paged.pages },
              );
            }
            record = {
              ...common,
              allPages: true,
              status: 200,
              pages: paged.pages,
              fetchedPages: paged.fetchedPages,
              truncated: paged.truncated,
              expiresAt: paged.expiresAt,
              etag: null,
              source: "esi",
              fetchedAt,
              data: paged.items,
            };
          } else if (method === "GET") {
            // Single GETs honour ESI's cache like the other methods.
            const stored = context.readResource
              ? await context.readResource(instance) as RequestRecord | null
              : null;
            const usable = stored !== null && stored.method === "GET" &&
              !stored.allPages && stored.url === url &&
              (stored.characterId ?? null) === characterId &&
              stored.compatibilityDate === client.compatibilityDate &&
              stored.tenant === g.tenant && stored.language === g.language;
            if (
              usable && stored.expiresAt !== null &&
              Date.parse(stored.expiresAt) > Date.now()
            ) {
              context.logger.info(
                "{instance}: stored copy fresh until {expiresAt}; not refetched",
                { instance, expiresAt: stored.expiresAt },
              );
              return { dataHandles: [] };
            }
            const resp = await client.get<unknown>(args.path, {
              query,
              etag: usable ? stored.etag : null,
              accessToken: await bearer(),
            });
            if (resp.status === 304 && usable) {
              record = {
                ...stored,
                fetchedAt,
                expiresAt: resp.expiresAt,
                etag: resp.etag ?? stored.etag,
                source: "not-modified",
              };
            } else {
              const paged = query.page === undefined && (resp.pages ?? 1) > 1;
              if (paged) {
                context.logger.warning(
                  "route has {pages} pages; only page 1 stored (set allPages)",
                  { pages: resp.pages },
                );
              }
              record = {
                ...common,
                allPages: false,
                status: resp.status,
                pages: resp.pages,
                fetchedPages: 1,
                truncated: paged,
                expiresAt: resp.expiresAt,
                etag: resp.etag,
                source: "esi",
                fetchedAt,
                data: resp.data ?? null,
              };
            }
          } else {
            const resp = await client.post<unknown>(args.path, args.body, {
              query,
              accessToken: await bearer(),
            });
            record = {
              ...common,
              allPages: false,
              status: resp.status,
              pages: resp.pages,
              fetchedPages: 1,
              truncated: false,
              expiresAt: resp.expiresAt,
              etag: null,
              source: "esi",
              fetchedAt,
              data: resp.data ?? null,
            };
          }
          const handle = await context.writeResource(
            "response",
            instance,
            record,
          );
          return { dataHandles: [handle] };
        }),
    },

    ansiblexScan: {
      description:
        'List the Ansiblex jump bridges a character can see: ESI structure search for " » " as the character, then each structure\'s name, system and owner, with destinations resolved to system ids (stored as ansiblex-<characterId>)',
      kind: "read" as const,
      arguments: AnsiblexScanArgs,
      execute: (
        args: z.infer<typeof AnsiblexScanArgs> & Injected,
        context: MethodContext,
      ): Promise<MethodResult> =>
        withClient(context, args, async (client) => {
          const g = context.globalArgs;
          const characterId = args.characterId;
          const instance = `ansiblex-${characterId}`;
          const maxStructures = args.maxStructures ?? 500;
          const maxForbidden = args.maxForbidden ?? 10;
          const prev = context.readResource
            ? await context.readResource(instance) as AnsiblexScanRecord | null
            : null;
          // A copy made under another compatibility date or tenant is not reused.
          const comparable = prev !== null &&
            prev.compatibilityDate === client.compatibilityDate &&
            prev.tenant === g.tenant;

          // The token is checked (scopes) and refreshed only when a request is
          // sent, and again whenever it nears expiry during a long scan.
          // A token refreshed in this run is used until it really expires, so
          // a short-lived token or a fast clock cannot cause a refresh per request.
          let token:
            | { token: string; validUntil: number; refreshed: boolean }
            | undefined;
          const bearer = async (): Promise<string> => {
            const margin = token?.refreshed ? 0 : ACCESS_TOKEN_MARGIN_MS;
            if (!token || token.validUntil - margin <= Date.now()) {
              const t = await accessTokenFor(
                context,
                args,
                characterId,
                ANSIBLEX_SCOPES,
              );
              token = { ...t, refreshed: t.handle !== null };
            }
            return token.token;
          };
          const incomplete: string[] = [];

          // 1. The search, cached like any GET.
          const searchPath = `/characters/${characterId}/search`;
          const searchQuery = {
            categories: "structure",
            search: ANSIBLEX_SEARCH,
            strict: "false",
          };
          const searchUrl = client.buildUrl(searchPath, searchQuery);
          const prevSearch = comparable && prev.search.url === searchUrl
            ? prev.search
            : null;
          let search: AnsiblexScanRecord["search"];
          if (prevSearch && fresh(prevSearch.expiresAt)) {
            search = { ...prevSearch, source: "stored" };
          } else {
            const resp = await client.get<{ structure?: unknown }>(searchPath, {
              query: searchQuery,
              etag: prevSearch?.etag ?? null,
              accessToken: await bearer(),
            });
            const fetchedAt = new Date().toISOString();
            if (resp.status === 304 && prevSearch) {
              search = {
                ...prevSearch,
                fetchedAt,
                expiresAt: resp.expiresAt,
                etag: resp.etag ?? prevSearch.etag,
                source: "not-modified",
              };
            } else {
              // ESI answers {} when nothing matches; no body at all is an error.
              const ids = resp.data === undefined || resp.data === null
                ? undefined
                : resp.data.structure ?? [];
              if (
                !Array.isArray(ids) || !ids.every((id) => Number.isInteger(id))
              ) {
                throw new EsiError(
                  `ESI GET ${searchPath}: structure is not an array of ids`,
                  resp.status,
                  resp.url,
                  JSON.stringify(resp.data ?? null).slice(0, 500),
                );
              }
              search = {
                url: searchUrl,
                fetchedAt,
                expiresAt: resp.expiresAt,
                etag: resp.etag,
                source: "esi",
                structureIds: [...new Set(ids as number[])].sort((a, b) =>
                  a - b
                ),
              };
            }
          }
          const found = search.structureIds.length;
          context.logger.info("search: {count} structure(s) ({source})", {
            count: found,
            source: search.source,
          });
          if (found > 0 && found % SEARCH_SUSPECT_CAP === 0) {
            incomplete.push(
              `the search returned ${found} structures, a round number ESI may cap results at`,
            );
          }
          // Kept across empty searches, so a second empty scan in a row is
          // still suspect.
          const prevBridges = prev
            ? (prev.lastNonEmptyBridges ?? prev.bridges.length)
            : 0;
          if (found === 0 && prevBridges > 0 && !args.allowEmpty) {
            incomplete.push(
              `the search found nothing, but the last scan that found structures had ${prevBridges} bridge(s) (pass allowEmpty to accept)`,
            );
          }

          // 2. Each structure. A copy still before its Expires is reused (free,
          // not counted against the caps); a structure ESI refused is asked
          // again only after forbiddenRecheckHours; the rest are requested,
          // those left over last run first, refused ones last.
          const previous = new Map<number, StructureInfoRecord>();
          const prevForbidden = new Map<number, string>();
          const prevUnprocessed = new Set<number>();
          if (comparable) {
            for (const s of [...prev.bridges, ...prev.otherStructures]) {
              previous.set(s.structureId, s);
            }
            for (const f of prev.forbidden) {
              prevForbidden.set(f.structureId, f.checkedAt);
            }
            for (const id of prev.unprocessed) prevUnprocessed.add(id);
          }
          const recheckMs = (args.forbiddenRecheckHours ?? 24) * 3_600_000;
          const looked: StructureInfoRecord[] = [];
          const forbidden: AnsiblexScanRecord["forbidden"] = [];
          const missing: number[] = [];
          const unprocessed: number[] = [];
          const toSend: number[] = [];
          for (const id of search.structureIds) {
            const old = previous.get(id);
            if (old && fresh(old.expiresAt)) {
              looked.push({ ...old, source: "stored" });
              continue;
            }
            const refusedAt = prevForbidden.get(id);
            if (
              refusedAt !== undefined &&
              Date.parse(refusedAt) + recheckMs > Date.now()
            ) {
              forbidden.push({ structureId: id, checkedAt: refusedAt });
              continue;
            }
            toSend.push(id);
          }
          const rank = (id: number) =>
            prevUnprocessed.has(id) ? 0 : prevForbidden.has(id) ? 2 : 1;
          toSend.sort((a, b) => rank(a) - rank(b) || a - b);

          let sent = search.source !== "stored";
          let requests = 0;
          let refusals = 0;
          for (const id of toSend) {
            if (requests >= maxStructures || refusals >= maxForbidden) {
              unprocessed.push(id);
              continue;
            }
            const old = previous.get(id);
            const path = `/universe/structures/${id}`;
            let resp;
            try {
              sent = true;
              requests++;
              resp = await client.get<StructureBody>(path, {
                etag: old?.etag ?? null,
                accessToken: await bearer(),
              });
            } catch (err) {
              if (err instanceof EsiError && err.status === 403) {
                refusals++;
                forbidden.push({
                  structureId: id,
                  checkedAt: new Date().toISOString(),
                });
                continue;
              }
              if (err instanceof EsiError && err.status === 404) {
                missing.push(id);
                continue;
              }
              throw err;
            }
            if (resp.status === 304 && old) {
              looked.push({
                ...old,
                expiresAt: resp.expiresAt,
                etag: resp.etag ?? old.etag,
                source: "not-modified",
              });
              continue;
            }
            const info = describeStructure(
              id,
              resp.data,
              resp.url,
              resp.status,
            );
            looked.push({
              ...info,
              // Keep a destination resolved earlier for the same name.
              toSystemId: old && old.toSystemName === info.toSystemName
                ? old.toSystemId
                : null,
              expiresAt: resp.expiresAt,
              etag: resp.etag,
              source: "esi",
            });
          }
          if (refusals >= maxForbidden && unprocessed.length > 0) {
            context.logger.warning(
              "stopped after {forbidden} refused structure(s) (maxForbidden); {count} not looked up",
              { forbidden: refusals, count: unprocessed.length },
            );
          } else if (unprocessed.length > 0) {
            context.logger.warning(
              "sent {max} structure request(s) (maxStructures); {count} not looked up",
              { max: maxStructures, count: unprocessed.length },
            );
          }
          looked.sort((a, b) => a.structureId - b.structureId);
          forbidden.sort((a, b) => a.structureId - b.structureId);
          unprocessed.sort((a, b) => a - b);
          if (forbidden.length > 0) {
            incomplete.push(
              `${forbidden.length} structure(s) refused (403), so they may be bridges`,
            );
          }
          if (unprocessed.length > 0) {
            incomplete.push(
              `${unprocessed.length} structure(s) not looked up (maxStructures or maxForbidden)`,
            );
          }

          const bridges = looked.filter(isAnsiblex);
          const otherStructures = looked.filter((s) => !isAnsiblex(s));

          // 3. Destination names to system ids (public route, batches of 500).
          if (args.resolveDestinations !== false) {
            const names = [
              ...new Set(
                bridges.filter((b) => b.toSystemId === null && b.toSystemName)
                  .map((b) => b.toSystemName as string),
              ),
            ];
            const ids = new Map<string, number>();
            for (let i = 0; i < names.length; i += 500) {
              sent = true;
              try {
                const resp = await client.post<{ systems?: unknown }>(
                  "/universe/ids",
                  names.slice(i, i + 500),
                );
                const systems = resp.data?.systems ?? [];
                if (
                  !Array.isArray(systems) ||
                  !systems.every((x) =>
                    x !== null && typeof x === "object" &&
                    Number.isInteger((x as { id?: unknown }).id) &&
                    typeof (x as { name?: unknown }).name === "string"
                  )
                ) {
                  throw new EsiError(
                    "ESI POST /universe/ids: systems is not a list of {id, name}",
                    resp.status,
                    resp.url,
                    JSON.stringify(resp.data ?? null).slice(0, 500),
                  );
                }
                for (
                  const x of systems as Array<{ id: number; name: string }>
                ) {
                  ids.set(x.name.toLowerCase(), x.id);
                }
              } catch (err) {
                // A hold still stops the run; any other ESI error leaves the
                // destinations unresolved and the scan marked incomplete.
                if (!(err instanceof EsiError)) throw err;
                context.logger.warning(
                  "could not resolve destination names: {error}",
                  { error: err.message },
                );
                incomplete.push(
                  `destination names could not be resolved (${err.message})`,
                );
                break;
              }
            }
            for (const b of bridges) {
              if (b.toSystemId === null && b.toSystemName) {
                b.toSystemId = ids.get(b.toSystemName.toLowerCase()) ?? null;
              }
            }
            const unresolved = bridges.filter((b) =>
              b.toSystemName && b.toSystemId === null
            );
            if (unresolved.length > 0) {
              context.logger.warning(
                "{count} destination name(s) did not resolve to a system: {names}",
                {
                  count: unresolved.length,
                  names: unresolved.map((b) => b.toSystemName).join(", "),
                },
              );
            }
          }

          // A bridge the importer will not see would read as removed.
          const importable = bridges.filter((b) => b.toSystemName !== null &&
            (b.typeId === ANSIBLEX_TYPE_ID || b.toSystemId !== null)
          );
          if (importable.length < bridges.length) {
            incomplete.push(
              `${
                bridges.length - importable.length
              } bridge(s) known only by name have no resolved destination and are left out of importText`,
            );
          }

          if (!sent) {
            context.logger.info(
              "{instance}: everything fresh until its Expires; nothing sent or stored",
              { instance },
            );
            return { dataHandles: [] };
          }
          const record: AnsiblexScanRecord = {
            characterId,
            scannedAt: new Date().toISOString(),
            compatibilityDate: client.compatibilityDate,
            tenant: g.tenant,
            search,
            bridges,
            otherStructures,
            forbidden,
            missing,
            unprocessed,
            complete: incomplete.length === 0,
            incomplete,
            lastNonEmptyBridges: found > 0
              ? bridges.length
              : args.allowEmpty
              ? 0
              : prevBridges,
            // An Ansiblex by type, or one recognized by name whose destination
            // is a real system; anything else would be noise for an importer.
            importText: importable.map((b) => b.name).join("\n"),
          };
          const handle = await context.writeResource(
            "ansiblex",
            instance,
            record,
          );
          context.logger.info(
            "{bridges} Ansiblex bridge(s), {others} other structure(s), {forbidden} refused, {missing} gone, {unprocessed} not looked up",
            {
              bridges: bridges.length,
              others: otherStructures.length,
              forbidden: forbidden.length,
              missing: missing.length,
              unprocessed: unprocessed.length,
            },
          );
          return { dataHandles: [handle] };
        }),
    },

    ssoLogin: {
      description:
        "Start an EVE SSO login: stores state and a PKCE verifier and logs the URL to open in a browser. Finish with ssoComplete within 15 minutes",
      arguments: SsoLoginArgs,
      execute: async (
        args: z.infer<typeof SsoLoginArgs> & Injected,
        context: MethodContext,
      ): Promise<MethodResult> => {
        const g = context.globalArgs;
        if (!g.callbackUrl) {
          throw new Error(
            "ssoLogin needs the global argument callbackUrl: the callback URL registered with the SSO application",
          );
        }
        const sso = ssoClient(context, args);
        const scopes = [...new Set(args.scopes)].sort();
        const pkce = await newPkce();
        const state = randomToken(16);
        const authorizeUrl = await sso.authorizeUrl({
          callbackUrl: g.callbackUrl,
          scopes,
          state,
          codeChallenge: pkce.challenge,
        });
        const now = Date.now();
        const record: SsoLoginRecord = {
          state,
          codeVerifier: pkce.verifier,
          clientId: sso.clientId,
          callbackUrl: g.callbackUrl,
          scopes,
          authorizeUrl,
          createdAt: new Date(now).toISOString(),
          expiresAt: new Date(now + SSO_LOGIN_TTL_MS).toISOString(),
        };
        const handle = await context.writeResource(
          "ssoLogin",
          SSO_LOGIN_INSTANCE,
          record,
        );
        context.logger.info(
          "Open this URL, log in and pick the character: {authorizeUrl}",
          { authorizeUrl },
        );
        context.logger.info(
          "Then run ssoComplete with redirectUrl set to the URL the browser lands on (before {expiresAt})",
          { expiresAt: record.expiresAt },
        );
        return { dataHandles: [handle] };
      },
    },

    ssoComplete: {
      description:
        "Finish an EVE SSO login: exchange the code from the callback URL for tokens, verify them and store them as sso-<characterId>",
      arguments: SsoCompleteArgs,
      execute: async (
        args: z.infer<typeof SsoCompleteArgs> & Injected,
        context: MethodContext,
      ): Promise<MethodResult> => {
        const pending = context.readResource
          ? await context.readResource(SSO_LOGIN_INSTANCE) as
            | SsoLoginRecord
            | null
          : null;
        if (!pending) {
          throw new Error("no login in progress; start one with ssoLogin");
        }
        const params = callbackParams(args.redirectUrl);
        if (params.error) {
          throw new Error(`the SSO reported an error: ${params.error}`);
        }
        if (!params.code || !params.state) {
          throw new Error(
            "redirectUrl has no code and state; paste the whole URL the browser landed on",
          );
        }
        if (!sameText(params.state, pending.state)) {
          throw new Error(
            "state does not match the login in progress; start again with ssoLogin",
          );
        }
        if (Date.parse(pending.expiresAt) <= Date.now()) {
          throw new Error("the login expired; start again with ssoLogin");
        }
        const sso = ssoClient(context, args);
        if (sso.clientId !== pending.clientId) {
          throw new Error(
            "clientId changed since ssoLogin; start again with ssoLogin",
          );
        }
        // The code is single-use: whatever happens next, this login is spent.
        await context.deleteResource?.(SSO_LOGIN_INSTANCE);
        const tokens = await sso.exchangeCode(
          params.code,
          pending.codeVerifier,
        );
        if (!tokens.refresh_token) {
          throw new SsoError("the SSO returned no refresh token");
        }
        const claims = await sso.verify(tokens.access_token);
        const missing = missingScopes(claims.scopes, pending.scopes);
        if (missing.length > 0) {
          context.logger.warning(
            "the SSO granted fewer scopes than requested; missing {missing}",
            { missing: missing.join(", ") },
          );
        }
        const now = new Date().toISOString();
        const record: SsoTokenRecord = {
          characterId: claims.characterId,
          characterName: claims.characterName,
          owner: claims.owner,
          clientId: sso.clientId,
          scopes: claims.scopes,
          refreshToken: tokens.refresh_token,
          accessToken: tokens.access_token,
          accessValidUntil: new Date(claims.expiresAt).toISOString(),
          loggedInAt: now,
          refreshedAt: now,
        };
        const handle = await context.writeResource(
          "ssoToken",
          ssoInstance(claims.characterId),
          record,
        );
        context.logger.info(
          "Logged in {name} ({characterId}) with {count} scope(s); stored as {instance}",
          {
            name: claims.characterName,
            characterId: claims.characterId,
            count: claims.scopes.length,
            instance: ssoInstance(claims.characterId),
          },
        );
        return { dataHandles: [handle] };
      },
    },

    ssoRevoke: {
      description:
        "Revoke a character's refresh token at the SSO and delete its stored tokens (sso-<characterId>)",
      arguments: SsoRevokeArgs,
      execute: async (
        args: z.infer<typeof SsoRevokeArgs> & Injected,
        context: MethodContext,
      ): Promise<MethodResult> => {
        const instance = ssoInstance(args.characterId);
        const stored = context.readResource
          ? await context.readResource(instance) as SsoTokenRecord | null
          : null;
        if (!stored) {
          throw new Error(`no SSO token stored as ${instance}`);
        }
        if (!context.deleteResource) {
          throw new Error(
            `this swamp cannot delete ${instance}; nothing revoked. Revoke the application's access on the EVE website and delete ${instance} with swamp data`,
          );
        }
        const sso = ssoClient(context, args);
        try {
          await sso.revoke(stored.refreshToken);
        } catch (err) {
          // A token the SSO no longer accepts is already dead: delete it anyway.
          if (
            !(err instanceof SsoError) ||
            (err.oauthError !== "invalid_grant" &&
              err.oauthError !== "invalid_token")
          ) {
            throw err;
          }
          context.logger.warning(
            "the SSO no longer accepts the refresh token of character {characterId} ({error}); deleting it",
            { characterId: args.characterId, error: err.oauthError },
          );
        }
        await context.deleteResource(instance);
        context.logger.info(
          "Revoked and deleted the SSO token of {name} ({characterId})",
          { name: stored.characterName, characterId: args.characterId },
        );
        return { dataHandles: [] };
      },
    },
  },
};
