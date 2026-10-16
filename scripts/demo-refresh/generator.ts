import { createHash } from "node:crypto";
import { statsDate, type Receipt, type Site } from "@evumi/shared";

export const demoVersion = "evumi-continuous-demo-v1";
export const minuteMs = 60_000;
const slotMs = 5 * minuteMs;
export function assertDemoSite(site: Site, expectedId: string) {
  if (site.id !== expectedId || site.domain !== "demo.evumi.test" || !site.isDemo || !site.isPublic)
    throw new Error("Only the explicitly selected public demo.evumi.test fixture can be refreshed");
}
function hash(value: string) { return createHash("sha256").update(value).digest("hex"); }
function rng(value: string) {
  let seed = Number.parseInt(hash(value).slice(0, 8), 16);
  return () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 4294967296; };
}
const places = [
  ["US", "US-CA", "California", "San Francisco", 37.77, -122.42],
  ["US", "US-NY", "New York", "New York", 40.71, -74.01],
  ["CN", "CN-SH", "Shanghai", "Shanghai", 31.23, 121.47],
  ["CN", "CN-BJ", "Beijing", "Beijing", 39.90, 116.40],
  ["SG", "SG-01", "Singapore", "Singapore", 1.35, 103.82],
  ["GB", "GB-ENG", "England", "London", 51.51, -0.13],
  ["DE", "DE-BE", "Berlin", "Berlin", 52.52, 13.40],
  ["FR", "FR-IDF", "Île-de-France", "Paris", 48.86, 2.35],
  ["JP", "JP-13", "Tokyo", "Tokyo", 35.68, 139.69],
  ["AU", "AU-NSW", "New South Wales", "Sydney", -33.87, 151.21],
  ["IN", "IN-KA", "Karnataka", "Bengaluru", 12.97, 77.59],
  ["BR", "BR-SP", "São Paulo", "São Paulo", -23.55, -46.63],
] as const;
const devices = [
  ["Chrome", "129.0", "Windows", "11", "Desktop"],
  ["Chrome", "129.0", "macOS", "15", "Desktop"],
  ["Safari", "18.0", "macOS", "15", "Desktop"],
  ["Edge", "129.0", "Windows", "11", "Desktop"],
  ["Firefox", "131.0", "Linux", "", "Desktop"],
  ["Safari", "18.0", "iOS", "18", "Mobile"],
  ["Chrome", "129.0", "Android", "14", "Mobile"],
  ["WeChat", "8.0", "iOS", "18", "Mobile"],
  ["WeChat", "8.0", "Android", "14", "Mobile"],
  ["Instagram", "350.0", "iOS", "18", "Mobile"],
  ["X", "10.0", "Android", "14", "Mobile"],
  ["Samsung Internet", "27.0", "Android", "14", "Mobile"],
  ["Mi Browser", "18.0", "Android", "14", "Mobile"],
  ["OPPO Browser", "45.0", "Android", "14", "Mobile"],
  ["Huawei Browser", "15.0", "HarmonyOS", "4", "Mobile"],
] as const;
const sources = [
  ["", "", "", ""], ["", "", "", ""],
  ["Google", "https://www.google.com/", "", ""],
  ["Google", "https://www.google.com/", "", ""],
  ["Bing", "https://www.bing.com/", "", ""],
  ["GitHub", "https://github.com/evumi/evumi", "", ""],
  ["ChatGPT", "https://chatgpt.com/", "", ""],
  ["Baidu", "https://www.baidu.com/", "", ""],
  ["X", "https://x.com/", "x", "social"],
  ["Newsletter", "", "newsletter", "email"],
  ["DuckDuckGo", "https://duckduckgo.com/", "", ""],
  ["LinkedIn", "https://www.linkedin.com/", "linkedin", "social"],
] as const;
const pages = ["/", "/", "/docs", "/pricing", "/blog/privacy-first-analytics", "/blog/duckdb-for-analytics", "/features/funnels", "/integrations"];

/** Generates the same minute regardless of when it is retried. Never future events. */
export function demoMinute(site: Site, minute: number): Receipt[] {
  if (!Number.isSafeInteger(minute) || minute % minuteMs) throw new Error("Expected a minute boundary");
  const slot = Math.floor(minute / slotMs) * slotMs;
  const prefix = `${demoVersion}:${site.id}:${slot}`;
  const random = rng(prefix);
  const pick = <T>(values: readonly T[]) => values[Math.floor(random() * values.length)]!;
  const date = statsDate(slot, site.timezone);
  const hour = Number(new Intl.DateTimeFormat("en-GB", { timeZone: site.timezone, hour: "2-digit", hourCycle: "h23" }).format(slot));
  const weekday = new Date(date + "T12:00:00Z").getUTCDay();
  const weight = (hour >= 8 && hour < 22 ? 1 : 0.35) * (weekday === 0 || weekday === 6 ? 0.75 : 1);
  const count = 1 + Math.floor(random() * 3 * weight);
  const events: Receipt[] = [];
  for (let s = 0; s < count; s++) {
    const returning = random() < 0.2;
    const visitorId = hash(returning ? `${demoVersion}:${site.id}:${date}:returning:${Math.floor(random() * 30)}` : `${prefix}:visitor:${s}`);
    // A returning synthetic visitor keeps a consistent device and location.
    const identity = rng(visitorId);
    const place = places[Math.floor(identity() * places.length)]!;
    const device = devices[Math.floor(identity() * devices.length)]!;
    const source = pick(sources), plan = pick(["free", "free", "starter", "pro", "business"]);
    const language = pick(["en", "en", "zh", "ja", "de"]);
    const route = [{ name: "pageview", path: pick(pages) }];
    if (random() < 0.66) {
      route.push({ name: "pageview", path: pick(["/docs/getting-started", "/features/funnels", "/integrations"]) });
      route.push({ name: "pageview", path: "/pricing" });
      if (random() < 0.5) {
        route.push({ name: "Signup", path: "/register" });
        if (random() < 0.72) {
          route.push({ name: "Create project", path: "/onboarding" });
          if (random() < 0.4) route.push({ name: "Purchase", path: "/checkout/success" });
        }
      }
      if (random() < 0.25) route.push({ name: "Download report", path: "/docs" });
    }
    const start = slot + Math.floor(random() * 35_000);
    for (const [step, item] of route.entries()) {
      events.push({
        id: hash(`${prefix}:${s}:${step}`), sequence: "0", receivedAt: start + step * 32_000,
        teamId: site.teamId, siteId: site.id, visitorId, previousVisitorId: visitorId,
        hostname: site.domain, pathname: item.path, name: item.name,
        props: { demo: "true", dataset: demoVersion, plan, language }, interactive: true,
        referrer: source[1], source: source[0], utmSource: source[2], utmMedium: source[3],
        utmCampaign: source[3] ? "demo-product-launch" : "", utmContent: "", utmTerm: "",
        trackerVersion: 32, scrollDepth: null, engagementTime: 0,
        revenue: item.name === "Purchase" ? { amount: plan === "business" ? "99" : "29", currency: "USD" } : null,
        browser: device[0], browserVersion: device[1], os: device[2], osVersion: device[3], device: device[4],
        country: place[0], regionCode: place[1], region: place[2], city: place[3], latitude: place[4], longitude: place[5],
      });
    }
    const last = events.at(-1)!;
    events.push({ ...last, id: hash(`${prefix}:${s}:engagement`), receivedAt: last.receivedAt + 20_000,
      name: "engagement", interactive: false, revenue: null, scrollDepth: Math.floor(30 + random() * 71), engagementTime: 20_000 });
  }
  return events.filter(e => e.receivedAt >= minute && e.receivedAt < minute + minuteMs)
    .sort((a, b) => a.receivedAt - b.receivedAt || a.id.localeCompare(b.id));
}
