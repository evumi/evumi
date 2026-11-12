import type { DuckDBConnection, DuckDBValue } from "@duckdb/node-api";
import { DELIVERY_QUEUE_LIMIT_MS, type Receipt } from "@evumi/shared";

import type { NativeMutation } from "./native-mutations";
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
export const attributionColumns = [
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
export const sessionTypes = {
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
export const eventTypes = {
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
/**
 * Copies of one receipt carry receivedAt = server time - queue age, so they differ only
 * by delivery latency, and the tracker stops retrying at DELIVERY_QUEUE_LIMIT_MS.
 * Twice that limit leaves margin without scanning more history than needed.
 */
export const receiptWindow = 2 * DELIVERY_QUEUE_LIMIT_MS;

/**
 * Events once had a VARCHAR primary key. Its ART index grows with every event,
 * must stay in memory for inserts and exhausted a 256MB limit at about 3M events.
 * The constraint itself marks the pending rebuild, so no schema_migrations version
 * is added: native online migration compares that table between releases.
 */
export async function eventsHavePrimaryKey(connection: DuckDBConnection, db: string) {
  return (await connection.runAndReadAll(`SELECT 1 FROM duckdb_constraints() WHERE database_name=? AND schema_name='main' AND table_name='events' AND constraint_type='PRIMARY KEY'`, [db])).getRows().length > 0;
}

/**
 * Rebuilds events once without the primary key, keeping every column, default and
 * NOT NULL, in one transaction. Returns the rows copied, or null when already done.
 */
export async function dropEventsPrimaryKey(connection: DuckDBConnection, db: string): Promise<number | null> {
  const rows = async (sql: string, values: DuckDBValue[] = []) =>
    (await connection.runAndReadAll(sql, values)).getRowObjectsJson() as Row[];
  if (!(await eventsHavePrimaryKey(connection, db))) return null;
  const columns = await rows(`SELECT column_name,data_type,column_default,is_nullable FROM duckdb_columns() WHERE database_name=? AND schema_name='main' AND table_name='events' ORDER BY column_index`, [db]);
  const ident = (name: string) => '"' + name.replaceAll('"', '""') + '"';
  const ddl = columns.map((c) => `${ident(c.column_name)} ${c.data_type}${c.column_default === null ? "" : ` DEFAULT ${c.column_default}`}${c.is_nullable ? "" : " NOT NULL"}`).join(",");
  const names = columns.map((c) => ident(c.column_name)).join(",");
  await connection.run("BEGIN TRANSACTION");
  try {
    await connection.run(`DROP TABLE IF EXISTS ${db}.events_rebuild`);
    await connection.run(`CREATE TABLE ${db}.events_rebuild (${ddl})`);
    await connection.run(`INSERT INTO ${db}.events_rebuild (${names}) SELECT ${names} FROM ${db}.events`);
    await connection.run(`DROP TABLE ${db}.events`);
    await connection.run(`ALTER TABLE ${db}.events_rebuild RENAME TO events`);
    const copied = Number((await rows(`SELECT count(*)::VARCHAR n FROM ${db}.events`))[0]!.n);
    await connection.run("COMMIT");
    return copied;
  } catch (error) {
    await connection.run("ROLLBACK").catch(() => {});
    throw error;
  }
}
export async function writeNativeRows(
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
  mutations?: NativeMutation[],
): Promise<number> {
  if (!input.length) return 0;
  const rows = async (sql: string, values: DuckDBValue[] = []) =>
    (await connection.runAndReadAll(sql, values)).getRowObjectsJson() as Row[];
  // Queue replays are stopped by ingest_batches. A repeated receipt id can only
  // come from a tracker re-delivery, whose receivedAt stays within receiptWindow
  // of the original, so only that window is probed. Row groups are
  // time-ordered, so zone maps skip the rest and no id index is needed.
  const inputTimes = input.map((e) => e.receivedAt);
  const existing = new Set(
    (
      await rows(
        `SELECT id FROM ${db}.events WHERE received_at>=? AND received_at<=? AND id IN (${input.map(() => "?").join(",")})`,
        [
          BigInt(Math.min(...inputTimes) - receiptWindow),
          BigInt(Math.max(...inputTimes) + receiptWindow),
          ...input.map((e) => e.id),
        ],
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
    ...new Set(events.flatMap((e) => [e.visitorId, e.previousVisitorId, ...(e.followingVisitorId ? [e.followingVisitorId] : [])])),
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
      BigInt(Math.max(...times) + 1800000),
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
  const repair = new Set<string>();
  const dirty = new Map<string, Row>(),
    inserted: Row[] = [];
  for (const e of events) {
    const matches = [
      ...(lookup.get(key(e.siteId, e.visitorId)) || []),
      ...(e.followingVisitorId ? lookup.get(key(e.siteId, e.followingVisitorId)) || [] : []),
      ...(e.previousVisitorId === e.visitorId
        ? []
        : lookup.get(key(e.siteId, e.previousVisitorId)) || []),
    ];
    const overlapping = [...new Set(matches)].filter(s =>
      s.last_at >= e.receivedAt - 1800000 && s.started_at <= e.receivedAt + (e.name === "engagement" ? 0 : 1800000),
    ).sort((a, b) => a.started_at - b.started_at);
    let session = overlapping[0];
    if (e.name === "engagement" && !session) continue;
    // A bounded delayed event can bridge two previously separate sessions. Merge
    // only identities already matched above, within the same owner transaction.
    for (const other of overlapping.slice(1)) {
      repair.add(session!.id);
      mutations?.push({ kind: "merge-session", into: session!.id, from: other.id, site: e.siteId });
      await connection.run(`UPDATE ${db}.events SET session_id=? WHERE session_id=? AND site_id=?`, [session!.id, other.id, e.siteId]);
      for (const row of inserted) if (row.session_id === other.id) row.session_id = session!.id;
      await connection.run(`DELETE FROM ${db}.sessions WHERE id=? AND site_id=?`, [other.id, e.siteId]);
      dirty.delete(other.id);
      repair.delete(other.id);
      for (const [k, group] of lookup) lookup.set(k, group.filter(s => s !== other));
      if (other.last_behavior_at > session!.last_behavior_at && session!.latest_visitor_id !== other.latest_visitor_id) {
        const oldKey = key(session!.site_id, session!.latest_visitor_id);
        lookup.set(oldKey, (lookup.get(oldKey) || []).filter(s => s !== session));
        session!.latest_visitor_id = other.latest_visitor_id;
        add(session!);
      }
      session!.last_at = Math.max(session!.last_at, other.last_at);
      session!.last_behavior_at = Math.max(session!.last_behavior_at, other.last_behavior_at);
      session!.pageviews += other.pageviews;
      session!.events += other.events;
      session!.is_bounce &&= other.is_bounce && session!.pageviews < 2;
    }
    const earlier = session && e.name !== "engagement" && e.receivedAt < session.started_at;
    if (session && (earlier || e.receivedAt < session.last_at)) repair.add(session.id);
    const attribution =
      (!earlier && session?.attribution) ||
      Object.fromEntries(attributionKeys.map((k) => [k, e[k] ?? null]));
    if (earlier) {
      session!.started_at = e.receivedAt;
      session!.visitor_id = e.visitorId;
      session!.source = e.source;
    }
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
        if (e.receivedAt >= session.last_behavior_at && session.latest_visitor_id !== e.visitorId) {
          const oldKey = key(session.site_id, session.latest_visitor_id);
          lookup.set(
            oldKey,
            (lookup.get(oldKey) || []).filter((s) => s !== session),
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
  await writeNativeRows(connection, db, "events", eventTypes, inserted);
  if (inserted.length) mutations?.push({ kind: "events", rows: inserted });
  // Reconcile only affected late sessions. Ordinary in-order batches keep the
  // bulk fast path. Raw IP/UA are never needed to repair chronology.
  for (const id of repair) {
    const session = dirty.get(id);
    if (!session) continue;
    const first = (await rows(`SELECT visitor_id,source,${attributionColumns.join(",")} FROM ${db}.events WHERE session_id=? AND name!='engagement' ORDER BY received_at,sequence,id LIMIT 1`, [id]))[0];
    const pages = await rows(`SELECT first(pathname ORDER BY received_at,sequence,id) AS entry_page,last(pathname ORDER BY received_at,sequence,id) AS exit_page FROM ${db}.events WHERE session_id=? AND name='pageview'`, [id]);
    session.entry_page = pages[0]?.entry_page || "";
    session.exit_page = pages[0]?.exit_page || "";
    if (first) {
      session.visitor_id = first.visitor_id;
      session.source = first.source;
      session.attribution = Object.fromEntries(attributionKeys.map((k, i) => [k, first[attributionColumns[i]!] ?? null]));
      mutations?.push({ kind: "attribution", session: id, source: first.source, values: attributionColumns.map(c => first[c] ?? null) });
      await connection.run(`UPDATE ${db}.events SET source=?,${attributionColumns.map(c => `${c}=?`).join(",")} WHERE session_id=?`, [first.source, ...attributionColumns.map(c => first[c] ?? null), id]);
    }
  }
  await writeNativeRows(
    connection,
    db,
    "sessions",
    sessionTypes,
    [...dirty.values()],
    true,
  );
  if (dirty.size) mutations?.push({ kind: "sessions", rows: [...dirty.values()].map(row => Object.fromEntries(Object.keys(sessionTypes).map(key => [key, row[key]]))) });
  return inserted.length;
}
