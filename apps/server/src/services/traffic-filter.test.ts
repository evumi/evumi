import { test, expect } from "bun:test";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cidrRanges, createTrafficFilter, isSpamReferrer } from "./traffic-filter";
import { classifyAgent, isKnownBot, plausibleBot } from "./bot-rules";
import { defaultPreferences } from "@evumi/shared";
import { excludes, validatePreferences } from "@evumi/db";

export const humanAgent =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";
test("Plausible-equivalent rule drops Matomo bots and Headless Chrome; browsers, Electron and HTTP libraries are retained", () => {
  for (const ua of [
    "Googlebot/2.1",
    "bingbot/2.0",
    "GPTBot/1.0",
    "ClaudeBot/1.0",
    "facebookexternalhit/1.1",
    "Slackbot-LinkExpanding 1.0",
    "Twitterbot/1.0",
    humanAgent.replace("Chrome/", "HeadlessChrome/"),
    "Mozilla/5.0 Chrome-Lighthouse",
  ])
    expect(isKnownBot(ua)).toBe(true);
  for (const ua of [
    "",
    "node",
    "Node.js/22.0.0",
    "undici",
    "curl/8.0",
    "python-requests/2.31",
    humanAgent,
    humanAgent.replace("Safari/537.36", "Electron/34.0.0 Safari/537.36"),
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:130.0) Gecko/20100101 Firefox/130.0",
  ])
    expect(isKnownBot(ua)).toBe(false);
});
test("referrer spam uses hostname boundaries, including subdomains, never paths or legitimate AI referrals", () => {
  for (const ref of [
    "https://semalt.com/",
    "https://a.semalt.com/x",
    "https://SEMALT.COM./",
  ])
    expect(isSpamReferrer(ref)).toBe(true);
  for (const ref of [
    "",
    "broken",
    "https://notsemalt.com/",
    "https://semalt.com.example.org/",
    "https://example.org/semalt.com",
    "https://google.com/",
    "https://chatgpt.com/",
    "https://claude.ai/",
  ])
    expect(isSpamReferrer(ref)).toBe(false);
});
test("optional IP intelligence handles IPv4, mapped IPv4 and IPv6, rejects invalid configuration", () => {
  const dir = mkdtempSync(join(tmpdir(), "evumi-bots-")),
    file = join(dir, "bots.txt");
  try {
    writeFileSync(
      file,
      "# operator list\n192.0.2.0/24\n2001:db8::/32\n198.51.100.2 # single host\n",
    );
    const filter = createTrafficFilter(file);
    for (const ip of [
      "192.0.2.10",
      "::ffff:192.0.2.10",
      "2001:db8::1",
      "198.51.100.2",
    ])
      expect(filter.blocked(ip)).toBe(true);
    for (const ip of ["192.0.3.1", "2001:db9::1", "198.51.100.3", "unknown"])
      expect(filter.blocked(ip)).toBe(false);
    writeFileSync(file, "192.0.2.0/33");
    expect(() => createTrafficFilter(file)).toThrow("line 1");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
test("country shields use resolved GeoIP and do not invent a country for unknown visitors", () => {
  const prefs = validatePreferences(defaultPreferences(), {
    blockedCountries: ["us", "CN"],
  });
  expect(
    excludes(
      prefs,
      { hostname: "example.com", pathname: "/", country: "US" },
      "192.0.2.1",
    ),
  ).toBe(true);
  expect(
    excludes(
      prefs,
      { hostname: "example.com", pathname: "/", country: "" },
      "192.0.2.1",
    ),
  ).toBe(false);
  expect(
    excludes(
      prefs,
      { hostname: "example.com", pathname: "/", country: "DE" },
      "192.0.2.1",
    ),
  ).toBe(false);
  expect(() =>
    validatePreferences(prefs, { blockedCountries: ["United States"] }),
  ).toThrow();
});

test("Chinese in-app browsers stay human while their crawlers are named; isbot disagreements are labeled without UA content", () => {
  const sogou = "Mozilla/5.0 (Linux; Android 11; PDVM00 Build/RP1A.200720.011; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/83.0.4103.106 Mobile Safari/537.36 SogouMobileBrowser/6.5.0";
  for (const ua of [
    sogou,
    "Mozilla/5.0 (Linux; Android 13; 22041216C Build/TP1A.220624.014; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/116.0.0.0 Mobile Safari/537.36 JsSdk/2 NewsArticle/9.5.8 NetType/wifi",
    "Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Nebula AlipayDefined(nt:WIFI,ws:390|0|3.0) AliApp(AP/10.5.60) AlipayClient/10.5.60 Language/zh-Hans",
    "Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 MicroMessenger/8.0.47(0x18002f2f) NetType/WIFI Language/zh_CN",
  ])
    expect(isKnownBot(ua)).toBe(false);
  expect(plausibleBot("Sogou web spider/4.0(+http://www.sogou.com/docs/help/webmasters.htm#07)")).toEqual({ name: "Sogou Spider", category: "Search bot" });
  expect(plausibleBot("Mozilla/5.0 (compatible; Baiduspider/2.0; +http://www.baidu.com/search/spider.html)")?.name).toBe("Baidu Spider");
  expect(plausibleBot("Mozilla/5.0 (compatible; Bytespider; spider-feedback@bytedance.com)")?.name).toBe("Bytespider");
  const compared = classifyAgent(sogou);
  expect(compared).toEqual({ bot: false, detector: "isbot", label: { bot: "isbot: sogou", category: "automation" } });
  expect(JSON.stringify(compared)).not.toContain("SogouMobileBrowser");
  expect(classifyAgent("Googlebot/2.1").detector).toBe("both");
  expect(classifyAgent("node").detector).toBeNull();
  expect(classifyAgent(humanAgent)).toEqual({ bot: false, detector: null, label: null });
});

test("bundled data-center networks are dropped like hosted Plausible dc_ip, keeping eyeball and Private Relay traffic", async () => {
  const filter = createTrafficFilter(undefined);
  for (const ip of ["3.5.140.2", "34.120.0.1", "47.88.1.1", "5.9.1.1", "2600:1f18::1", "::ffff:3.5.140.2"])
    expect(await filter.datacenter(ip)).toBe(true);
  // China Mobile/Telecom/Unicom, Comcast, a residential IPv6 range and iCloud Private Relay egress.
  for (const ip of ["223.104.3.1", "113.87.1.1", "112.96.1.1", "73.15.1.1", "2408:8207::1", "104.28.28.1", "2606:54c0::1", "unknown"])
    expect(await filter.datacenter(ip)).toBe(false);
});
test("the data-center list is built lazily without stalling the event loop", async () => {
  const filter = createTrafficFilter(undefined);
  let maxLag = 0, last = performance.now();
  const monitor = setInterval(() => { const now = performance.now(); maxLag = Math.max(maxLag, now - last - 5); last = now; }, 5);
  try {
    // Creating the filter does no data-center work; the first lookup builds the list in slices.
    expect(await filter.datacenter("3.5.140.2")).toBe(true);
  } finally { clearInterval(monitor); }
  expect(maxLag).toBeLessThan(60);
});
test("CIDR ranges merge overlaps, sort unsorted input and match boundaries for both families", async () => {
  const match = await cidrRanges(["10.128.0.0/9", "2001:db8::/32", "10.0.0.0/9", "10.1.0.0/16", "192.0.2.7"], "test");
  for (const ip of ["10.0.0.0", "10.255.255.255", "2001:db8:ffff:ffff::1", "192.0.2.7"]) expect(match(ip)).toBe(true);
  for (const ip of ["9.255.255.255", "11.0.0.0", "2001:db9::", "192.0.2.8", "nope"]) expect(match(ip)).toBe(false);
  await expect(cidrRanges(["10.0.0.0/33"], "test")).rejects.toThrow("Invalid test entry at line 1");
});
