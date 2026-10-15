import type { DuckDBConnection, DuckDBValue } from "@duckdb/node-api";
import type { Receipt } from "@evumi/shared";

type Row = Record<string, any>;
const attributionKeys = [
  "referrer",
  "utmSource",
  "utmMedium",
  "utmCampaign",
  "utmContent",
  "utmTerm",
  "browser",
  "browserVersion",
  "os",
  "osVersion",
  "device",
  "country",
  "region",
  "regionCode",
  "city",
  "cityGeonameId",
  "latitude",
  "longitude",
] as const;
const attributionColumns = [
  "referrer",
  "utm_source",
  "utm_medium",
  "utm_campaign",
  "utm_content",
  "utm_term",
  "browser",
  "browser_version",
  "os",
  "os_version",
  "device",
  "country",
  "region",
  "region_code",
  "city",
  "city_geoname_id",
  "latitude",
  "longitude",
];
const sessionTypes = {
  id: "VARCHAR",
  site_id: "VARCHAR",
  visitor_id: "VARCHAR",
  latest_visitor_id: "VARCHAR",
  started_at: "BIGINT",
  last_at: "BIGINT",
  last_behavior_at: "BIGINT",
  pageviews: "BIGINT",
  events: "BIGINT",
  is_bounce: "BOOLEAN",
  entry_page: "VARCHAR",
  exit_page: "VARCHAR",
  source: "VARCHAR",
  attribution: "JSON",
};
const eventTypes = {
  id: "VARCHAR",
  site_id: "VARCHAR",
  received_at: "BIGINT",
  sequence: "BIGINT",
  visitor_id: "VARCHAR",
  session_id: "VARCHAR",
  name: "VARCHAR",
  hostname: "VARCHAR",
  pathname: "VARCHAR",
  props: "JSON",
  interactive: "BOOLEAN",
  referrer: "VARCHAR",
  source: "VARCHAR",
  utm_source: "VARCHAR",
  utm_medium: "VARCHAR",
  utm_campaign: "VARCHAR",
  utm_content: "VARCHAR",
  utm_term: "VARCHAR",
  browser: "VARCHAR",
  os: "VARCHAR",
  device: "VARCHAR",
  country: "VARCHAR",
  scroll_depth: "INTEGER",
  engagement_time: "BIGINT",
  revenue_amount: "DECIMAL(18,3)",
  revenue_currency: "VARCHAR",
  region: "VARCHAR",
  city: "VARCHAR",
  latitude: "DOUBLE",
  longitude: "DOUBLE",
  region_code: "VARCHAR",
  city_geoname_id: "BIGINT",
  browser_version: "VARCHAR",
  os_version: "VARCHAR",
};
const jsonRows = "SELECT r.* FROM (SELECT unnest(from_json(?, ?)) r)";
async function write(
  connection: DuckDBConnection,
  db: string,
  table: string,
  types: Record<string, string>,
  data: Row[],
  upsert = false,
) {
  if (!data.length) return;
  const columns = Object.keys(types);
  await connection.run(
    `INSERT INTO ${db}.${table} (${columns.join(",")}) ${jsonRows}${
      upsert
        ? ` ON CONFLICT(id) DO UPDATE SET ${columns
            .filter((c) => c !== "id")
            .map((c) => `${c}=excluded.${c}`)
            .join(",")}`
        : ""
    }`,
    [JSON.stringify(data), JSON.stringify([types])],
  );
}

/** The caller holds the owner transaction. No per-event database round trips or persistent session cache. */
export async function insertReceipts(
  connection: DuckDBConnection,
  db: string,
  input: Receipt[],
): Promise<number> {
  if (!input.length) return 0;
  const rows = async (sql: string, values: DuckDBValue[] = []) =>
    (await connection.runAndReadAll(sql, values)).getRowObjectsJson() as Row[];
  const existing = new Set(
    (
      await rows(
        `SELECT id FROM ${db}.events WHERE id IN (${input.map(() => "?").join(",")})`,
        input.map((e) => e.id),
      )
    ).map((r) => r.id),
  );
  const events = input.filter((e) => {
    if (existing.has(e.id)) return false;
    existing.add(e.id);
    return true;
  });
  if (!events.length) return 0;
  const visitors = [
    ...new Set(events.flatMap((e) => [e.visitorId, e.previousVisitorId])),
  ];
  const sites = [...new Set(events.map((e) => e.siteId))];
  const times = events.map((e) => e.receivedAt);
  // A bounded parameterized IN filter lets DuckDB probe its single-column ART
  // index. Composite indexes/correlated aliases force scans of active history.
  // Candidate lookup below still keys by both site and visitor.
  const candidates = await rows(
    `WITH candidates AS MATERIALIZED (
      SELECT * FROM ${db}.sessions
      WHERE latest_visitor_id IN (${visitors.map(() => "?").join(",")})
    ) SELECT s.* FROM candidates s
      WHERE s.site_id IN (${sites.map(() => "?").join(",")})
        AND s.last_at>=? AND s.started_at<=?`,
    [
      ...visitors,
      ...sites,
      BigInt(Math.min(...times) - 1800000),
      BigInt(Math.max(...times)),
    ],
  );
  const legacy = candidates.filter((s) => !s.attribution);
  if (legacy.length) {
    const firsts = await rows(
      `SELECT session_id,${attributionColumns.join(",")} FROM ${db}.events
      WHERE session_id IN (SELECT unnest(from_json(?, '["VARCHAR"]')))
      QUALIFY row_number() OVER(PARTITION BY session_id ORDER BY received_at,sequence,id)=1`,
      [JSON.stringify(legacy.map((s) => s.id))],
    );
    for (const first of firsts)
      legacy.find((s) => s.id === first.session_id)!.attribution =
        Object.fromEntries(
          attributionKeys.map((key, i) => [
            key,
            first[attributionColumns[i]!] ?? null,
          ]),
        );
  }
  const lookup = new Map<string, Row[]>();
  const key = (site: string, visitor: string) =>
    JSON.stringify([site, visitor]);
  function add(session: Row) {
    const k = key(session.site_id, session.latest_visitor_id),
      group = lookup.get(k) || [];
    group.push(session);
    lookup.set(k, group);
  }
  for (const session of candidates) {
    for (const field of [
      "started_at",
      "last_at",
      "last_behavior_at",
      "pageviews",
      "events",
    ])
      session[field] = Number(session[field]);
    if (typeof session.attribution === "string")
      session.attribution = JSON.parse(session.attribution);
    add(session);
  }
  const dirty = new Map<string, Row>(),
    inserted: Row[] = [];
  for (const e of events) {
    const matches = [
      ...(lookup.get(key(e.siteId, e.visitorId)) || []),
      ...(e.previousVisitorId === e.visitorId
        ? []
        : lookup.get(key(e.siteId, e.previousVisitorId)) || []),
    ];
    let session = matches
      .filter(
        (s) =>
          s.last_at >= e.receivedAt - 1800000 && s.started_at <= e.receivedAt,
      )
      .sort((a, b) => b.last_at - a.last_at)[0];
    if (e.name === "engagement" && !session) continue;
    const attribution =
      session?.attribution ||
      Object.fromEntries(attributionKeys.map((k) => [k, e[k] ?? null]));
    const a = { ...e, ...attribution } as Receipt,
      pageview = e.name === "pageview";
    if (!session) {
      session = {
        id: crypto.randomUUID(),
        site_id: e.siteId,
        visitor_id: e.visitorId,
        latest_visitor_id: e.visitorId,
        started_at: e.receivedAt,
        last_at: e.receivedAt,
        last_behavior_at: e.receivedAt,
        pageviews: pageview ? 1 : 0,
        events: 1,
        is_bounce: pageview || !e.interactive,
        entry_page: pageview ? e.pathname : "",
        exit_page: pageview ? e.pathname : "",
        source: e.source,
        attribution,
      };
      add(session);
    } else {
      session.attribution = attribution;
      session.last_at = Math.max(session.last_at, e.receivedAt);
      if (e.name !== "engagement") {
        if (session.latest_visitor_id !== e.visitorId) {
          const oldKey = key(session.site_id, session.latest_visitor_id);
          lookup.set(
            oldKey,
            lookup.get(oldKey)!.filter((s) => s !== session),
          );
          session.latest_visitor_id = e.visitorId;
          add(session);
        }
        session.last_behavior_at = Math.max(
          session.last_behavior_at,
          e.receivedAt,
        );
        session.pageviews += pageview ? 1 : 0;
        session.events++;
        session.is_bounce &&= !(
          session.pageviews >= 2 ||
          (e.interactive && !pageview)
        );
        if (pageview) {
          if (!session.entry_page) session.entry_page = e.pathname;
          session.exit_page = e.pathname;
        }
      }
    }
    dirty.set(session.id, session);
    inserted.push({
      id: e.id,
      site_id: e.siteId,
      received_at: e.receivedAt,
      sequence: e.sequence,
      visitor_id: e.visitorId,
      session_id: session.id,
      name: e.name,
      hostname: e.hostname,
      pathname: e.pathname,
      props: e.props,
      interactive: e.interactive,
      referrer: a.referrer,
      source: session.source,
      utm_source: a.utmSource,
      utm_medium: a.utmMedium,
      utm_campaign: a.utmCampaign,
      utm_content: a.utmContent,
      utm_term: a.utmTerm,
      browser: a.browser,
      os: a.os,
      device: a.device,
      country: a.country,
      scroll_depth: e.scrollDepth,
      engagement_time: e.engagementTime,
      revenue_amount: e.revenue?.amount ?? null,
      revenue_currency: e.revenue?.currency ?? null,
      region: a.region || "",
      city: a.city || "",
      latitude: a.latitude ?? null,
      longitude: a.longitude ?? null,
      region_code: a.regionCode || "",
      city_geoname_id: a.cityGeonameId ?? null,
      browser_version: a.browserVersion || "",
      os_version: a.osVersion || "",
    });
  }
  await write(
    connection,
    db,
    "sessions",
    sessionTypes,
    [...dirty.values()],
    true,
  );
  await write(connection, db, "events", eventTypes, inserted);
  return inserted.length;
}
