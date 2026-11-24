import { test, expect } from "bun:test";
import { normalizeGeo, geoLookup, geoFromHeaders, mergeGeo, parseGeoHeaderSources } from "./geoip";
import type { CityResponse } from "mmdb-lib";
test("GeoIP handles missing/private data and keeps only coarse location fields", () => {
  expect(geoLookup()("127.0.0.1")).toEqual({
    country: "",
    region: "",
    city: "",
  });
  expect(normalizeGeo(null).country).toBe("");
  expect(
    normalizeGeo({
      country: { iso_code: "ZZ" },
      city: { names: { en: "Unknown" } },
    } as CityResponse).city,
  ).toBe("");
  expect(
    normalizeGeo({
      country: { iso_code: "US" },
      subdivisions: [{ names: { en: "California" } }],
      city: { names: { en: "Mountain View" } },
      location: { latitude: 37.42199, longitude: -122.084 },
    } as CityResponse),
  ).toEqual({
    country: "US",
    region: "California",
    city: "Mountain View",
    latitude: 37.4,
    longitude: -122.1,
  });
  expect(
    normalizeGeo({
      country: { iso_code: "US" },
      location: { latitude: 37, longitude: -122 },
    } as CityResponse).latitude,
  ).toBeUndefined();
});

test("GeoIP retains provider region codes and city IDs for public API dimensions", () => {
  expect(
    normalizeGeo({
      country: { iso_code: "US" },
      subdivisions: [{ iso_code: "CA", names: { en: "California" } }],
      city: { geoname_id: 5391959, names: { en: "San Francisco" } },
    } as any),
  ).toMatchObject({
    country: "US",
    region: "California",
    regionCode: "US-CA",
    city: "San Francisco",
    cityGeonameId: 5391959,
  });
  expect(
    normalizeGeo({
      country: { iso_code: "US" },
      city: { geoname_id: -1 },
    } as any),
  ).not.toHaveProperty("cityGeonameId");
});

test("GEO_HEADERS names known edges in priority order and rejects typos at startup", () => {
  expect(parseGeoHeaderSources()).toEqual([]);
  expect(parseGeoHeaderSources(" Berth, cloudflare,berth ")).toEqual(["berth", "cloudflare"]);
  expect(() => parseGeoHeaderSources("cloudflair")).toThrow("GEO_HEADERS");
});

test("edge location headers are read only from configured sources and validated", () => {
  const headers = new Headers({
    "cf-ipcountry": "us", "cf-region-code": "CA", "cf-region": "California", "cf-ipcity": "San Francisco",
    "cf-iplatitude": "37.7749", "cf-iplongitude": "-122.4194", "x-berth-client-country": "SG",
  });
  expect(geoFromHeaders(headers, [])).toBeNull();
  expect(geoFromHeaders(headers, ["cloudflare"])).toEqual({
    country: "US", region: "California", regionCode: "US-CA", city: "San Francisco", latitude: 37.8, longitude: -122.4,
  });
  // Priority follows GEO_HEADERS; Berth carries only the country.
  expect(geoFromHeaders(headers, ["berth", "cloudflare"])).toEqual({ country: "SG", region: "", city: "" });
  // Unknown, Tor and malformed countries fall through to the next source.
  for (const country of ["XX", "T1", "ZZ", "USA", ""])
    expect(geoFromHeaders(new Headers({ "cf-ipcountry": country, "x-berth-client-country": "JP" }), ["cloudflare", "berth"])?.country).toBe("JP");
  // Without a city there is no point; an invalid region code is dropped.
  expect(geoFromHeaders(new Headers({ "cloudfront-viewer-country": "DE", "cloudfront-viewer-country-region": "B<", "cloudfront-viewer-latitude": "52.5", "cloudfront-viewer-longitude": "13.4" }), ["cloudfront"]))
    .toEqual({ country: "DE", region: "", city: "" });
});

test("edge city names are decoded from UTF-8 bytes and Vercel's URL encoding", async () => {
  // Bun hands non-ASCII header bytes over as Latin-1, as a real request shows.
  const server = Bun.serve({ port: 0, fetch: request => Response.json(geoFromHeaders(request.headers, ["cloudflare"])) });
  try {
    const { connect } = await import("node:net");
    const body = await new Promise<string>((resolve, reject) => {
      const socket = connect(server.port!, "127.0.0.1");
      let data = "";
      socket.on("data", chunk => { data += chunk.toString(); });
      socket.on("end", () => resolve(data.split("\r\n\r\n")[1] ?? ""));
      socket.on("error", reject);
      socket.write(Buffer.concat([Buffer.from("GET / HTTP/1.1\r\nHost: x\r\nConnection: close\r\ncf-ipcountry: BR\r\ncf-ipcity: "), Buffer.from("São Paulo", "utf8"), Buffer.from("\r\n\r\n")]));
    });
    expect(JSON.parse(body.slice(body.indexOf("{"), body.lastIndexOf("}") + 1)).city).toBe("São Paulo");
  } finally { server.stop(true); }
  expect(geoFromHeaders(new Headers({ "x-vercel-ip-country": "JP", "x-vercel-ip-country-region": "13", "x-vercel-ip-city": "T%C5%8Dky%C5%8D" }), ["vercel"]))
    .toMatchObject({ country: "JP", regionCode: "JP-13", region: "JP-13", city: "Tōkyō" });
  expect(geoFromHeaders(new Headers({ "x-vercel-ip-country": "JP", "x-vercel-ip-city": "%E0%A4%A" }), ["vercel"])?.city).toBe("");
});

test("the local database keeps its city unless the edge disagrees on the country", () => {
  const database = { country: "US", region: "California", regionCode: "US-CA", city: "San Francisco", cityGeonameId: 5391959, latitude: 37.8, longitude: -122.4 };
  const empty = { country: "", region: "", city: "" };
  expect(mergeGeo(database, null)).toBe(database);
  // A country-only edge (Berth) never discards a known city.
  expect(mergeGeo(database, { country: "US", region: "", city: "" })).toEqual(database);
  // Without a database the edge is the location.
  expect(mergeGeo(empty, { country: "SG", region: "", city: "" })).toEqual({ country: "SG", region: "", city: "" });
  // A disagreeing edge wins wholesale: it saw the connection.
  const edge = { country: "CA", region: "Ontario", regionCode: "CA-ON", city: "Toronto", latitude: 43.7, longitude: -79.4 };
  expect(mergeGeo(database, edge)).toEqual(edge);
  // A country-only database row takes the edge's city and region together.
  expect(mergeGeo({ country: "CA", region: "Quebec", regionCode: "CA-QC", city: "" }, edge)).toEqual({ country: "CA", region: "Ontario", regionCode: "CA-ON", city: "Toronto", latitude: 43.7, longitude: -79.4 });
  expect(mergeGeo({ country: "CA", region: "", city: "" }, { country: "CA", region: "CA-ON", regionCode: "CA-ON", city: "" })).toEqual({ country: "CA", region: "CA-ON", regionCode: "CA-ON", city: "" });
});

test("a merged city never pairs with another city's region", () => {
  const edge = { country: "US", region: "California", regionCode: "US-CA", city: "San Francisco", latitude: 37.8, longitude: -122.4 };
  // The database knows the city but not its region: another city's region is not borrowed.
  const austin = { country: "US", region: "", city: "Austin", cityGeonameId: 4671654, latitude: 30.3, longitude: -97.7 };
  expect(mergeGeo(austin, edge)).toEqual(austin);
  // The same city (spelling differences in case and accents aside) fills the region.
  expect(mergeGeo({ country: "US", region: "", city: "san francisco", cityGeonameId: 5391959 }, edge))
    .toEqual({ country: "US", region: "California", regionCode: "US-CA", city: "san francisco", cityGeonameId: 5391959 });
  expect(mergeGeo({ country: "BR", region: "", city: "Sao Paulo" }, { country: "BR", region: "Sao Paulo", regionCode: "BR-SP", city: "São Paulo" }))
    .toEqual({ country: "BR", region: "Sao Paulo", regionCode: "BR-SP", city: "Sao Paulo" });
  // A database without a city takes city and region together, even when the edge names no region.
  expect(mergeGeo({ country: "CA", region: "Quebec", regionCode: "CA-QC", city: "" }, { country: "CA", region: "", city: "Toronto" }))
    .toEqual({ country: "CA", region: "", city: "Toronto" });
  // Neither has a city: a known database region stays.
  expect(mergeGeo({ country: "CA", region: "Quebec", regionCode: "CA-QC", city: "" }, { country: "CA", region: "Ontario", regionCode: "CA-ON", city: "" }))
    .toEqual({ country: "CA", region: "Quebec", regionCode: "CA-QC", city: "" });
});
