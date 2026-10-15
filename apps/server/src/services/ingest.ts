import { excludes, sitePreferences, allowsCollection } from "@evumi/db";
import { readEvent } from "@evumi/plausible-compat";
import type { Receipt } from "@evumi/shared";
import { dimensions, peerAddress, visitorId, browserVisitorId, safeReferrer } from "./identity";
import { createTrafficFilter } from "./traffic-filter";
import { geoLookup } from "./geoip";
import type { ServerServices } from "./index";
export function createIngestService({
  config: cfg,
  db,
  queue,
  getPeer,
}: ServerServices) {
  const locate = geoLookup(process.env.IP_GEOLOCATION_DB);
  const trafficFilter = createTrafficFilter(process.env.BOT_IP_BLOCKLIST_PATH);
  return async function receive(request: Request) {
    const input = await readEvent(request);
    const ua = request.headers.get("user-agent") || "";

    const now = Date.now();
    let salts: [string, string] | undefined;
    const ip = peerAddress(request, getPeer(request), cfg.trustProxy);
    if (trafficFilter({ userAgent: ua, referrer: input.referrer, ip })) return { dropped: true };
    const geo = locate(ip);
    const { domains, browserId, referralSource, ...data } = input;
    data.referrer = safeReferrer(data.referrer, input.hostname);
    const seen = new Set<string>();
    const receipts: Receipt[] = [];
    for (const domain of domains) {
      const site = db.resolveDomain(domain);
      if (!site || seen.has(site.id)) continue;
      seen.add(site.id);
      const preferences = sitePreferences(db, site.id);
      if (excludes(preferences, { ...input, country: geo.country }, ip) || !allowsCollection(preferences, input.hostname, request.headers.get("origin"))) continue;
      // Keep the primary host's historical identity; partition additional hosts unless explicitly enabled.
      const identityDomain = preferences.crossDomain || input.hostname === site.domain
        ? site.domain : JSON.stringify([site.domain, input.hostname]);
      const stableId = preferences.visitorIdentity === 'browser' && browserId
        ? browserVisitorId(cfg.authSecret, site.id, preferences.crossDomain ? '' : input.hostname, browserId) : undefined;
      if (!stableId) salts ??= db.salts(now);
      receipts.push({
        ...data,
        ...dimensions({...input, referrer: data.referrer}, ua),
        ...geo,
        referrer: data.referrer,
        revenue: preferences.clientRevenue ? data.revenue : null,
        id: crypto.randomUUID(),
        sequence: db.nextSequence(),
        receivedAt: now,
        siteId: site.id,
        teamId: site.teamId,
        visitorId: stableId ?? visitorId(salts![0], identityDomain, ip, ua),
        previousVisitorId: stableId ?? visitorId(salts![1], identityDomain, ip, ua),
      });
    }
    if (receipts.length) await queue.enqueue(receipts);
    return { dropped: receipts.length === 0 };
  };
}
