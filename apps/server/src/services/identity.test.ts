import { test, expect } from "bun:test";
import {
  canonicalAddress,
  dimensions,
  visitorId,
  browserVisitorId,
  safeReferrer,
  peerAddress,
} from "./identity";
import { parseEvent } from "@evumi/plausible-compat";
import { ControlDatabase } from "@evumi/db";

test("cookieless identity separates IP, UA and site; daily rotation retains only the midnight bridge", () => {
  const db = new ControlDatabase(":memory:");
  try {
    const t = Date.UTC(2026, 9, 15),
      [today, yesterday] = db.salts(t);
    const id = visitorId(today, "site-a", "192.0.2.1", "browser");
    expect(visitorId(today, "site-a", "192.0.2.1", "browser")).toBe(id);
    for (const args of [
      [today, "site-b", "192.0.2.1", "browser"],
      [today, "site-a", "192.0.2.2", "browser"],
      [today, "site-a", "192.0.2.1", "other"],
      [yesterday, "site-a", "192.0.2.1", "browser"],
    ])
      expect(visitorId(...(args as [string, string, string, string]))).not.toBe(
        id,
      );
    const next = db.salts(t + 86400000);
    expect(next[1]).toBe(today);
    db.salts(t + 2 * 86400000);
    expect(
      db.sqlite.query("SELECT day FROM daily_salts ORDER BY day").all(),
    ).toEqual([{ day: "2026-10-16" }, { day: "2026-10-17" }]);
  } finally {
    db.close();
  }
});
test("stable browser identifiers are isolated by site, host partition and server secret", () => {
  const id = crypto.randomUUID(),
    a = browserVisitorId("secret", "site-a", "", id);
  expect(browserVisitorId("secret", "site-a", "", id)).toBe(a);
  expect(browserVisitorId("secret", "site-b", "", id)).not.toBe(a);
  expect(browserVisitorId("secret", "site-a", "second.test", id)).not.toBe(a);
  expect(browserVisitorId("other", "site-a", "", id)).not.toBe(a);
  expect(a).not.toContain(id);
});
test("referrers lose credentials, query and fragments before queueing, forwarded IP is trusted only by configuration", () => {
  expect(
    safeReferrer(
      "https://user:secret@search.test/path?q=email#token",
      "site.test",
    ),
  ).toBe("https://search.test/path");
  expect(safeReferrer("https://www.site.test/path?q=x", "site.test")).toBe("");
  expect(safeReferrer("file:///Users/private/index.html", "site.test")).toBe(
    "",
  );
  const request = new Request("https://collector.test/api/event", {
    headers: { "x-forwarded-for": "192.0.2.5, 198.51.100.9" },
  });
  expect(peerAddress(request, "127.0.0.1", false)).toBe("127.0.0.1");
  expect(peerAddress(request, "127.0.0.1", true)).toBe("198.51.100.9");
});

test('equivalent network addresses produce the same cookieless visitor',()=>{
  for(const ip of ['192.0.2.1','::ffff:192.0.2.1','0:0:0:0:0:ffff:c000:0201']) expect(canonicalAddress(ip)).toBe('192.0.2.1');
  expect(canonicalAddress('2001:0db8:0:0:0:0:0:1')).toBe('2001:db8::1');
  expect(canonicalAddress('untrusted')).toBe('unknown');
});

test('campaign/ref/source attribution follows precedence without inventing UTM parameters',()=>{
 for(const [query,source] of [['?ref=partner','partner'],['?source=email&ref=partner','email'],['?utm_source=ads&source=email','ads']]){
  const event=parseEvent({n:'pageview',d:'site.test',u:'https://site.test/'+query,r:'https://external.test/'});
  expect(dimensions(event,'').source).toBe(source!);
  if(!query!.includes('utm_source'))expect(event.utmSource).toBe('');
 }
});
