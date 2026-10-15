import { test, expect } from "bun:test";
import { normalizeGeo, geoLookup } from "./geoip";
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
