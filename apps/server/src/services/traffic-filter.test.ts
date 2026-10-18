import { test, expect } from "bun:test";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createTrafficFilter,
  isKnownBot,
  isSpamReferrer,
} from "./traffic-filter";
import { defaultPreferences } from "@evumi/shared";
import { excludes, validatePreferences } from "@evumi/db";

export const humanAgent =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";
test("known crawlers, previews and automation are dropped; browsers and Electron are retained", () => {
  for (const ua of [
    "Googlebot/2.1",
    "bingbot/2.0",
    "GPTBot/1.0",
    "ClaudeBot/1.0",
    "facebookexternalhit/1.1",
    "Slackbot-LinkExpanding 1.0",
    "Twitterbot/1.0",
    "curl/8.0",
    humanAgent.replace("Chrome/", "HeadlessChrome/"),
    "Mozilla/5.0 Chrome-Lighthouse",
  ])
    expect(isKnownBot(ua)).toBe(true);
  for (const ua of [
    "",
    "node",
    "Node.js/22.0.0",
    "undici",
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
    const filter = createTrafficFilter(file),
      input = { userAgent: humanAgent, referrer: "" };
    for (const ip of [
      "192.0.2.10",
      "::ffff:192.0.2.10",
      "2001:db8::1",
      "198.51.100.2",
    ])
      expect(filter({ ...input, ip })).toBe("blocked_ip");
    for (const ip of ["192.0.3.1", "2001:db9::1", "198.51.100.3", "unknown"])
      expect(filter({ ...input, ip })).toBeNull();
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

test("Chinese in-app browsers that only trip generic isbot substrings stay human; crawlers remain bots", () => {
  for (const ua of [
    "Mozilla/5.0 (Linux; Android 11; PDVM00 Build/RP1A.200720.011; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/83.0.4103.106 Mobile Safari/537.36 SogouMobileBrowser/6.5.0",
    "Mozilla/5.0 (Linux; Android 13; 22041216C Build/TP1A.220624.014; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/116.0.0.0 Mobile Safari/537.36 JsSdk/2 NewsArticle/9.5.8 NetType/wifi",
    "Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Nebula AlipayDefined(nt:WIFI,ws:390|0|3.0) AliApp(AP/10.5.60) AlipayClient/10.5.60 Language/zh-Hans",
  ])
    expect(isKnownBot(ua)).toBe(false);
  for (const ua of [
    "Sogou web spider/4.0(+http://www.sogou.com/docs/help/webmasters.htm#07)",
    "Mozilla/5.0 (compatible; Googlebot/2.1) NewsArticle/9.5.8",
    "Mozilla/5.0 AlipayClient/10.5 HeadlessChrome/129.0.0.0",
  ])
    expect(isKnownBot(ua)).toBe(true);
});
