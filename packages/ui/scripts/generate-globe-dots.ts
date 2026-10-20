// Regenerates packages/ui/src/data/globe-dots.json: land sample points for the dotted globe,
// evenly spaced on the sphere, from the bundled Natural Earth countries (world.json).
// Usage: bun packages/ui/scripts/generate-globe-dots.ts
import { geoBounds, geoContains, type GeoPermissibleObjects } from "d3-geo";
import { resolve } from "node:path";
import world from "../src/data/world.json";

const STEP = 1.5;
const features = (world.features as unknown as GeoPermissibleObjects[]).map(feature => ({ feature, bounds: geoBounds(feature) }));
const inside = ([[west, south], [east, north]]: [[number, number], [number, number]], lon: number, lat: number) =>
  lat >= south && lat <= north && (west <= east ? lon >= west && lon <= east : lon >= west || lon <= east);
const dots: number[] = [];
for (let lat = -90 + STEP / 2; lat < 90; lat += STEP) {
  const step = STEP / Math.max(Math.cos((lat * Math.PI) / 180), 0.05);
  for (let lon = -180 + step / 2; lon < 180; lon += step)
    if (features.some(({ feature, bounds }) => inside(bounds, lon, lat) && geoContains(feature, [lon, lat])))
      dots.push(Math.round(lon * 10) / 10, Math.round(lat * 10) / 10);
}
await Bun.write(resolve(import.meta.dir, "../src/data/globe-dots.json"), JSON.stringify(dots));
console.log(`Wrote ${dots.length / 2} globe dots`);
