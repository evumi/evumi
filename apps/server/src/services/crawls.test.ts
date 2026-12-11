import { expect, test } from "bun:test";
import { ControlDatabase } from "@evumi/db";
import type { BotReceipt } from "@evumi/shared";
import { canonicalIp, createCrawlService } from "./crawls";

test("canonicalIp unwraps compressed and expanded RFC 4291 IPv4-mapped IPv6 forms while leaving non-mapped IPv6 untouched", () => {
  expect(canonicalIp("20.125.66.80")).toBe("20.125.66.80");
  expect(canonicalIp("::ffff:20.125.66.80")).toBe("20.125.66.80");
  expect(canonicalIp("::FFFF:20.125.66.80")).toBe("20.125.66.80");
  expect(canonicalIp("::ffff:147d:4250")).toBe("20.125.66.80");
  expect(canonicalIp("0:0:0:0:0:ffff:20.125.66.80")).toBe("20.125.66.80");
  expect(canonicalIp("0000:0000:0000:0000:0000:ffff:147d:4250")).toBe("20.125.66.80");
  expect(canonicalIp("0000:0000:0000:0000:0000:FFFF:20.125.66.80")).toBe("20.125.66.80");
  expect(canonicalIp("0:0::0:ffff:20.125.66.80")).toBe("20.125.66.80");
  expect(canonicalIp("::ffff:0:0")).toBe("0.0.0.0");

  // Non-mapped IPv6 addresses (including deprecated IPv4-compatible ::w.x.y.z) stay untouched.
  expect(canonicalIp("0:0:0:0:0:0:20.125.66.80")).toBe("0:0:0:0:0:0:20.125.66.80");
  expect(canonicalIp("2001:db8::ffff:20.125.66.80")).toBe("2001:db8::ffff:20.125.66.80");
  expect(canonicalIp("2001:db8::1")).toBe("2001:db8::1");
  expect(canonicalIp("not-an-ip")).toBeNull();
  expect(canonicalIp("::ffff:999.0.0.1")).toBeNull();
});

test("createCrawlService verifies expanded IPv4-mapped IPv6 crawler addresses against published IPv4 CIDR ranges", async () => {
  const db = new ControlDatabase(":memory:");
  try {
    db.sqlite
      .query("INSERT INTO user(id,name,email,email_verified,image,created_at,updated_at) VALUES ('u','U','u@test.invalid',1,NULL,0,0)")
      .run();
    const team = db.createTeam("u", "Team");
    const site = db.createSite("u", team.id, "crawl.test", "UTC");
    const queued: BotReceipt[] = [];
    const ingest = createCrawlService({
      db,
      bots: { enqueue: async (events) => { queued.push(...events); return true; } },
    });
    const now = Date.now();
    const ua = "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; GPTBot/1.2; +https://openai.com/gptbot)";
    const res = await ingest(
      { keyId: "k1", userId: "u", teamId: team.id, siteIds: null, kind: "crawls", remaining: 599, resetAt: now + 3600000 },
      {
        batch_id: "batch-v6-expanded",
        site_id: site.domain,
        records: [
          { timestamp: now - 1000, path: "/expanded-dotted", status: 200, user_agent: ua, ip: "0:0:0:0:0:ffff:20.125.66.80" },
          { timestamp: now - 1000, path: "/expanded-hex", status: 200, user_agent: ua, ip: "0000:0000:0000:0000:0000:ffff:147d:4250" },
          { timestamp: now - 1000, path: "/expanded-outside", status: 200, user_agent: ua, ip: "0:0:0:0:0:ffff:198.51.100.7" },
        ],
      },
      now,
    );
    expect(res).toEqual({ batch_id: "batch-v6-expanded", received: 3, accepted: 3, ignored: 0 });
    expect(queued.map((e) => [e.pathname, e.crawl!.verified])).toEqual([
      ["/expanded-dotted", true],
      ["/expanded-hex", true],
      ["/expanded-outside", false],
    ]);
  } finally {
    db.close();
  }
});
