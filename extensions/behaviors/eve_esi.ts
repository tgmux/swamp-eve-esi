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
 * Authenticated (EVE SSO) routes are not supported yet.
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
  EsiHoldError,
  type EsiLogLevel,
  lookupInBatches,
  MIN_INTERVAL_FLOOR_MS,
} from "./_lib/esi_client.ts";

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
  path: z.string(),
  query: z.record(z.string(), z.unknown()),
  url: z.string(),
  status: z.number(),
  pages: z.number().nullable(),
  fetchedPages: z.number(),
  truncated: z.boolean(),
  expiresAt: z.string().nullable(),
  fetchedAt: z.string(),
  data: z.unknown(),
});

const Hold = z.object({
  until: z.string().describe("Requests resume after this (ISO-8601)"),
  reason: z.string(),
  recordedAt: z.string(),
});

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
  label: Label,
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
  try {
    const result = await fn(client);
    context.logger.info(
      "ESI {method}: stored {count} result(s) with {requests} request(s)",
      {
        method,
        count: result.dataHandles.length,
        requests: client.requestCount,
      },
    );
    return result;
  } catch (err) {
    if (err instanceof EsiHoldError && err.until > (hold?.until ?? 0)) {
      await context.writeResource("hold", HOLD_INSTANCE, {
        until: new Date(err.until).toISOString(),
        reason: err.reason,
        recordedAt: new Date().toISOString(),
      });
      context.logger.warning(
        "ESI asked us to back off until {until}; recorded as {instance} so later runs wait",
        { until: new Date(err.until).toISOString(), instance: HOLD_INSTANCE },
      );
    }
    throw err;
  }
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
    stored.tenant === g.tenant && stored.language === g.language &&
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

/** Store fetched results, after every request of the method has succeeded. */
async function storeAll(
  context: MethodContext,
  fetched: Array<Fetched<unknown>>,
): Promise<MethodResult> {
  const dataHandles: DataHandle[] = [];
  for (const f of fetched) {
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

/** True for the 400/404 ESI's bulk routes answer when an id in the batch is invalid. */
function isBadBatch(err: unknown): boolean {
  return err instanceof EsiError && (err.status === 400 || err.status === 404);
}

/** Resource lifetime and retention shared by every spec. */
const keep = { lifetime: "infinite" as const, garbageCollection: 5 };

// ---------------------------------------------------------------------------
// Behavior
// ---------------------------------------------------------------------------

/** The `@telecommuting/eve-esi` behavior type. */
export const behavior = {
  type: "@telecommuting/eve-esi",
  version: "2026.12.11.1",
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
      ...keep,
    },
    sovereigntyCampaigns: {
      description: "Active sovereignty campaigns (GET /sovereignty/campaigns)",
      schema: envelope(SovereigntyCampaigns),
      ...keep,
    },
    systemKills: {
      description:
        "NPC, ship and pod kills per system in the last hour (GET /universe/system_kills)",
      schema: envelope(SystemKills),
      ...keep,
    },
    systemJumps: {
      description:
        "Jumps per system in the last hour (GET /universe/system_jumps)",
      schema: envelope(SystemJumps),
      ...keep,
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
    hold: {
      description:
        "Back-off ESI imposed that outlasted maxWaitSeconds; later runs send nothing before `until`",
      schema: Hold,
      lifetime: "infinite" as const,
      garbageCollection: 10,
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
            isBadBatch,
          );
          const unique = new Set(args.ids);
          const handle = await context.writeResource(
            "names",
            `names-${args.label ?? "latest"}`,
            {
              requested: unique.size,
              resolved: result.results,
              unresolved: result.rejected,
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
            isBadBatch,
          );
          const handle = await context.writeResource(
            "affiliations",
            `affiliations-${args.label ?? "latest"}`,
            {
              requested: new Set(args.characterIds).size,
              affiliations: result.results,
              rejected: result.rejected,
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
        "Plan a stargate route between two systems, optionally avoiding systems or adding jump bridges (stored as route-<origin>-<destination>)",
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
            `route-${args.origin}-${args.destination}`,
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
        "Call any public ESI route not covered by another method, with the same etiquette (stored as request-<label>)",
      kind: "read" as const,
      arguments: RequestArgs,
      execute: (
        args: z.infer<typeof RequestArgs> & Injected,
        context: MethodContext,
      ): Promise<MethodResult> =>
        withClient(context, args, async (client) => {
          const method = args.method ?? "GET";
          const query = args.query ?? {};
          const fetchedAt = new Date().toISOString();
          let record: z.infer<typeof RequestResult>;
          if (method === "GET" && args.allPages) {
            const paged = await client.getAllPages<unknown>(args.path, {
              query,
              maxPages: args.maxPages ?? 50,
            });
            if (paged.truncated) {
              context.logger.warning(
                "stopped after {fetched} of {pages} pages (maxPages)",
                { fetched: paged.fetchedPages, pages: paged.pages },
              );
            }
            record = {
              method,
              path: args.path,
              query,
              url: client.buildUrl(args.path, query),
              status: 200,
              pages: paged.pages,
              fetchedPages: paged.fetchedPages,
              truncated: paged.truncated,
              expiresAt: paged.expiresAt,
              fetchedAt,
              data: paged.items,
            };
          } else {
            if (method === "GET" && args.body !== undefined) {
              throw new Error("body is only sent with method POST");
            }
            const resp = method === "GET"
              ? await client.get<unknown>(args.path, { query })
              : await client.post<unknown>(args.path, args.body ?? null, {
                query,
              });
            record = {
              method,
              path: args.path,
              query,
              url: resp.url,
              status: resp.status,
              pages: resp.pages,
              fetchedPages: 1,
              truncated: (resp.pages ?? 1) > 1,
              expiresAt: resp.expiresAt,
              fetchedAt,
              data: resp.data ?? null,
            };
            if (record.truncated) {
              context.logger.warning(
                "route has {pages} pages; only page 1 stored (set allPages)",
                { pages: resp.pages },
              );
            }
          }
          const handle = await context.writeResource(
            "response",
            `request-${args.label ?? "latest"}`,
            record,
          );
          return { dataHandles: [handle] };
        }),
    },
  },
};
