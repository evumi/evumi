import { excludes, sitePreferences } from "@evumi/db";
import { readEvent } from "@evumi/plausible-compat";
import type { Receipt } from "@evumi/shared";
import { dimensions, peerAddress, visitorId } from "./identity";
import { geoLookup } from "./geoip";
import type { ServerServices } from "./index";
export function createIngestService({
  config: cfg,
  db,
  queue,
  getPeer,
}: ServerServices) {
  const locate = geoLookup(process.env.IP_GEOLOCATION_DB);
  return async function receive(request: Request) {
    const input = await readEvent(request);
    const ua = request.headers.get("user-agent") || "";
    if (/bot\b|crawler|spider|HeadlessChrome/i.test(ua))
      return { dropped: true };
    const now = Date.now(),
      salts = db.salts(now);
    const ip = peerAddress(request, getPeer(request), cfg.trustProxy);
    const geo = locate(ip);
    const { domains, ...data } = input;
    const seen = new Set<string>();
    const receipts: Receipt[] = [];
    for (const domain of domains) {
      const site = db.resolveDomain(domain);
      if (!site || seen.has(site.id)) continue;
      seen.add(site.id);
      if (excludes(sitePreferences(db, site.id), input, ip)) continue;
      receipts.push({
        ...data,
        ...dimensions(input, ua),
        ...geo,
        id: crypto.randomUUID(),
        sequence: db.nextSequence(),
        receivedAt: now,
        siteId: site.id,
        teamId: site.teamId,
        visitorId: visitorId(salts[0], site.domain, ip, ua),
        previousVisitorId: visitorId(salts[1], site.domain, ip, ua),
      });
    }
    await queue.enqueue(receipts);
    return { dropped: receipts.length === 0 };
  };
}
