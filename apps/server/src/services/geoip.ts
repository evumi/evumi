import { Reader, type CityResponse } from "mmdb-lib";
import { randomBytes } from "node:crypto";
import { isIP } from "node:net";
import { statSync, copyFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const GEO_CACHE_LIMIT = 16_384;
const geoSaltA = randomBytes(8).readBigUInt64LE(0);
const geoSaltB = randomBytes(8).readBigUInt64LE(0);
function geoCacheKey(ip: string): string {
  return `${Bun.hash.wyhash(ip, geoSaltA).toString(36)}:${Bun.hash.wyhash(ip, geoSaltB).toString(36)}`;
}
export type GeoLocation = {
  country: string;
  region: string;
  city: string;
  latitude?: number;
  longitude?: number;
  regionCode?: string;
  cityGeonameId?: number;
};
const empty: GeoLocation = Object.freeze({ country: "", region: "", city: "" });
/** Never retain addresses. Decode only the local MMDB; the mapped pages are reclaimable. */
export function geoLookup(path?: string): (ip: string) => GeoLocation {
  if (!path) return () => empty;
  if (statSync(path).size > 512 * 1024 * 1024)
    throw new Error("GeoIP MMDB must be smaller than 512 MiB");
  // Bun opens mmap paths read/write even for private maps. Keep the source volume
  // read-only; a disk-backed private working copy avoids a 126 MB heap allocation.
  let mapped: Uint8Array<ArrayBuffer>;
  try {
    mapped = Bun.mmap(path, { shared: false });
  } catch (error) {
    if (
      !["EROFS", "EACCES"].includes((error as NodeJS.ErrnoException).code || "")
    )
      throw error;
    const working = join(tmpdir(), `evumi-geoip-${process.pid}.mmdb`);
    copyFileSync(path, working);
    mapped = Bun.mmap(working, { shared: false });
  }
  const reader = new Reader<CityResponse>(
    Buffer.from(mapped.buffer, mapped.byteOffset, mapped.byteLength),
  );
  // Bounded salted-digest LRU: zero raw IPs retained in memory, O(1) hits for repeat visitors.
  const cache = new Map<string, GeoLocation>();
  return (ip) => {
    try {
      const normalized = ip.replace(/^::ffff:/i, "");
      if (!isIP(normalized)) return empty;
      const key = geoCacheKey(normalized);
      const hit = cache.get(key);
      if (hit !== undefined) {
        cache.delete(key);
        cache.set(key, hit);
        return hit;
      }
      const entry = reader.get(normalized);
      const geo = Object.freeze(normalizeGeo(entry));
      cache.set(key, geo);
      if (cache.size > GEO_CACHE_LIMIT) cache.delete(cache.keys().next().value!);
      return geo;
    } catch {
      return empty;
    }
  };
}
export function normalizeGeo(entry: CityResponse | null): GeoLocation {
  const country = entry?.country?.iso_code || "";
  if (!/^[A-Z]{2}$/.test(country) || ["ZZ", "XX", "T1"].includes(country))
    return { ...empty };
  const city = entry?.city?.names?.en || "",
    sub = entry?.subdivisions?.[0];
  const region =
    sub?.names?.en || (sub?.iso_code ? `${country}-${sub.iso_code}` : "");
  const regionCode =
    sub?.iso_code && /^[A-Z0-9]{1,6}$/.test(sub.iso_code)
      ? `${country}-${sub.iso_code}`
      : undefined;
  const cityGeonameId = entry?.city?.geoname_id;
  const latitude = entry?.location?.latitude,
    longitude = entry?.location?.longitude;
  // Approximate city centroid, not a visitor's precise position. Country-only records have no point.
  return {
    country,
    region: region.slice(0, 200),
    city: city.slice(0, 200),
    ...(regionCode ? { regionCode } : {}),
    ...(Number.isSafeInteger(cityGeonameId) &&
    cityGeonameId! > 0 &&
    cityGeonameId! <= 4294967295
      ? { cityGeonameId }
      : {}),
    ...(city &&
    typeof latitude === "number" &&
    typeof longitude === "number" &&
    Math.abs(latitude) <= 90 &&
    Math.abs(longitude) <= 180
      ? {
          latitude: Math.round(latitude * 10) / 10,
          longitude: Math.round(longitude * 10) / 10,
        }
      : {}),
  };
}

/**
 * Visitor location headers a trusted edge adds. Read only for the sources named in
 * GEO_HEADERS: a client can send any of these names, so each is trusted only when the
 * origin is reachable solely through that edge (or an Evumi gateway that resets them), or a
 * proxy in front strips client values. With TRUSTED_PROXIES, ingest.ts reads none of them from an
 * unlisted peer, and `cloudflare` only when the visitor reached the chain through a Cloudflare
 * address (identity.ts resolveClient).
 */
export const geoHeaderSources = {
  // Berth's edge strips client-sent X-Berth-* and sets only the country.
  berth: { country: "x-berth-client-country" },
  // "Add visitor location headers" managed transform (country alone without it).
  cloudflare: {
    country: "cf-ipcountry", regionCode: "cf-region-code", region: "cf-region", city: "cf-ipcity",
    latitude: "cf-iplatitude", longitude: "cf-iplongitude",
  },
  // Vercel URL-encodes the city.
  vercel: {
    country: "x-vercel-ip-country", regionCode: "x-vercel-ip-country-region", city: "x-vercel-ip-city",
    latitude: "x-vercel-ip-latitude", longitude: "x-vercel-ip-longitude", encoded: true,
  },
  cloudfront: {
    country: "cloudfront-viewer-country", regionCode: "cloudfront-viewer-country-region",
    region: "cloudfront-viewer-country-region-name", city: "cloudfront-viewer-city",
    latitude: "cloudfront-viewer-latitude", longitude: "cloudfront-viewer-longitude",
  },
} as const satisfies Record<string, { country: string; regionCode?: string; region?: string; city?: string; latitude?: string; longitude?: string; encoded?: boolean }>;
export type GeoHeaderSource = keyof typeof geoHeaderSources;

/** Parse GEO_HEADERS (comma-separated, in priority order). Unknown names fail startup. */
export function parseGeoHeaderSources(value = ""): GeoHeaderSource[] {
  const names = value.split(",").map(name => name.trim().toLowerCase()).filter(Boolean);
  for (const name of names)
    if (!Object.hasOwn(geoHeaderSources, name))
      throw new Error(`GEO_HEADERS: unknown source "${name}"; use ${Object.keys(geoHeaderSources).join(", ")}`);
  return [...new Set(names)] as GeoHeaderSource[];
}

/** Bun exposes non-ASCII header bytes as Latin-1; edges send UTF-8. */
function headerText(value: string, encoded = false) {
  let text = value;
  if (/[^\x00-\x7f]/.test(text) && ![...text].some(c => c.charCodeAt(0) > 255)) {
    try { text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(text, "latin1")); } catch { /* keep as sent */ }
  }
  if (encoded) { try { text = decodeURIComponent(text); } catch { return ""; } }
  // eslint-disable-next-line no-control-regex
  return /[\x00-\x1f\x7f]/.test(text) ? "" : text.trim().slice(0, 200);
}

const validCountry = (value: string) => /^[A-Z]{2}$/.test(value) && !["ZZ", "XX", "T1"].includes(value);

/** The first configured source that names a valid country, or null. */
export function geoFromHeaders(headers: Headers, sources: readonly GeoHeaderSource[]): GeoLocation | null {
  for (const name of sources) {
    const source: { country: string; regionCode?: string; region?: string; city?: string; latitude?: string; longitude?: string; encoded?: boolean } = geoHeaderSources[name];
    const get = (header?: string) => header ? headers.get(header)?.trim() || "" : "";
    const country = get(source.country).toUpperCase();
    if (!validCountry(country)) continue;
    const code = get(source.regionCode).toUpperCase();
    const regionCode = /^[A-Z0-9]{1,3}$/.test(code) ? `${country}-${code}` : undefined;
    const region = headerText(get(source.region)) || regionCode || "";
    const city = headerText(get(source.city), source.encoded);
    const latitude = Number(get(source.latitude)), longitude = Number(get(source.longitude));
    return {
      country,
      region,
      city,
      ...(regionCode ? { regionCode } : {}),
      // Like the MMDB: an approximate point only for a known city, rounded to 0.1°.
      ...(city && get(source.latitude) && get(source.longitude) && Number.isFinite(latitude) && Number.isFinite(longitude)
        && Math.abs(latitude) <= 90 && Math.abs(longitude) <= 180
        ? { latitude: Math.round(latitude * 10) / 10, longitude: Math.round(longitude * 10) / 10 }
        : {}),
    };
  }
  return null;
}

/**
 * Combine the local database with edge headers. When both name the same country the database
 * result is kept (it carries city IDs), and a city and its region always come from one source:
 * - the database has no city and the edge has one: the edge's city, region and point replace the
 *   database's region (a database region could belong to another city);
 * - the database has a city: the edge's region fills a missing region only when the edge names
 *   the same city;
 * - neither has a city: the edge's region fills a missing region.
 * So a country-only header never discards a known city. When they disagree on the country, or there
 * is no database, the edge wins: it saw the visitor's connection.
 */
export function mergeGeo(database: GeoLocation, edge: GeoLocation | null): GeoLocation {
  if (!edge) return database;
  if (database.country !== edge.country) return edge;
  const merged: GeoLocation = { ...database };
  const takeRegion = () => {
    merged.region = edge.region;
    delete merged.regionCode;
    if (edge.regionCode) merged.regionCode = edge.regionCode;
  };
  const sameCity = (a: string, b: string) => a.localeCompare(b, "en", { sensitivity: "base" }) === 0;
  if (!merged.city && edge.city) {
    merged.city = edge.city;
    delete merged.cityGeonameId;
    delete merged.latitude; delete merged.longitude;
    takeRegion();
    if (edge.latitude !== undefined) { merged.latitude = edge.latitude; merged.longitude = edge.longitude; }
  } else if (!merged.region && edge.region && (!merged.city || sameCity(merged.city, edge.city))) takeRegion();
  return merged;
}
