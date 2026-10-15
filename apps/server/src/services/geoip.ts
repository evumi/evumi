import { Reader, type CityResponse } from "mmdb-lib";
import { isIP } from "node:net";
import { statSync, copyFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
export type GeoLocation = {
  country: string;
  region: string;
  city: string;
  latitude?: number;
  longitude?: number;
  regionCode?: string;
  cityGeonameId?: number;
};
const empty: GeoLocation = { country: "", region: "", city: "" };
/** Never retain addresses. Decode only the local MMDB; the mapped pages are reclaimable. */
export function geoLookup(path?: string): (ip: string) => GeoLocation {
  if (!path) return () => ({ ...empty });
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
  return (ip) => {
    try {
      const normalized = ip.replace(/^::ffff:/i, "");
      if (!isIP(normalized)) return { ...empty };
      const entry = reader.get(normalized);
      return normalizeGeo(entry);
    } catch {
      return { ...empty };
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
