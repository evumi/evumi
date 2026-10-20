import { createHash } from "node:crypto";
import { excludes, sitePreferences, allowsCollection } from "@evumi/db";
import { readEvent } from "@evumi/plausible-compat";
import { HttpError, type Receipt, type BotReceipt } from "@evumi/shared";
import {
  dimensions,
  clientAddress,
  rootDomain,
  visitorId,
  browserVisitorId,
  safeReferrer,
} from "./identity";
import { createTrafficFilter, isSpamReferrer } from "./traffic-filter";
import { geoLookup } from "./geoip";
import type { ServerServices } from "./index";
export function createIngestService({
  config: cfg,
  db,
  queue,
  bots,
  getPeer,
  classifier,
}: ServerServices) {
  const locate = geoLookup(process.env.IP_GEOLOCATION_DB);
  const trafficFilter = createTrafficFilter(process.env.BOT_IP_BLOCKLIST_PATH);
  let receiving = 0;
  return async (request: Request) => {
    // Bound concurrent parsing/enqueue promises, independently of database throughput.
    if (receiving >= 256)
      throw new HttpError(503, "Event intake is busy; retry later");
    receiving++;
    try {
      return await receive(request);
    } finally {
      receiving--;
    }
  };
  async function receive(request: Request) {
    const input = await readEvent(request);
    const ua = request.headers.get("user-agent") || "";

    const now = Date.now();
    // Queue age is bounded, rather than trusting a browser wall clock or historical timestamp.
    const occurredAt = now - (input.queueTime || 0);
    const receiptId = (siteId: string) => input.deliveryId
      ? createHash("sha256").update(JSON.stringify([siteId, input.deliveryId])).digest("hex")
      : crypto.randomUUID();
    let salts: [string, string] | undefined;
    const ip = clientAddress(request, getPeer(request));
    // Spam referrers are dropped without diagnostics, bot or not.
    if (isSpamReferrer(input.referrer)) return { dropped: true, name: input.name, outcome: "spam_referrer", receipts: [] as string[] };
    const blockedNetwork = trafficFilter.blocked(ip);
    const geo = locate(ip);
    const { domains, browserId, referralSource, deliveryId, queueTime, ...data } = input;
    data.referrer = safeReferrer(data.referrer, input.hostname);
    const seen = new Set<string>();
    const receipts: Receipt[] = [];
    const diagnostics: BotReceipt[] = [];
    const eligible: { site: NonNullable<ReturnType<typeof db.resolveDomain>>; preferences: ReturnType<typeof sitePreferences> }[] = [];
    // Why nothing was enqueued, for the intake diagnostic log (no IP, User-Agent or URL).
    const reasons = new Set<string>();
    for (const domain of domains) {
      const site = db.resolveDomain(domain);
      if (!site) { reasons.add("unknown_site"); continue; }
      if (seen.has(site.id)) continue;
      seen.add(site.id);
      const preferences = sitePreferences(db, site.id);
      if (!preferences.collectionEnabled) { reasons.add("paused"); continue; }
      if (excludes(preferences, { ...input, country: geo.country }, ip)) { reasons.add("excluded"); continue; }
      if (!allowsCollection(preferences, input.hostname, request.headers.get("origin"))) { reasons.add("host_not_allowed"); continue; }
      eligible.push({ site, preferences });
    }
    // Classify only events some site would accept. The bounded classifier runs the
    // User-Agent rules in a separate, killable process; see ua-classifier.ts.
    const agent = eligible.length ? await classifier.classify(ua) : null;
    // Only sites that exclude data centers wait for (and, the first time, build) that list.
    const datacenter = !blockedNetwork && eligible.some(({ preferences }) => preferences.excludeDatacenters) && await trafficFilter.datacenter(ip);
    for (const { site, preferences } of eligible) {
      const diagnostic = (label: Pick<BotReceipt, "bot" | "category" | "detector">) =>
        diagnostics.push({
          id: receiptId(site.id),
          teamId: site.teamId,
          siteId: site.id,
          receivedAt: occurredAt,
          name: input.name,
          hostname: input.hostname,
          pathname: input.pathname,
          ...label,
        });
      if (agent!.bot) {
        reasons.add("bot");
        diagnostic({ ...agent!.label!, detector: agent!.detector! });
        continue;
      }
      // Hosted Plausible drops data-center addresses (dc_ip); here it is the site's choice.
      if (blockedNetwork || (datacenter && preferences.excludeDatacenters)) {
        reasons.add(blockedNetwork ? "blocked_network" : "datacenter");
        diagnostic({ bot: blockedNetwork ? "Known bot network" : "Data center network", category: "blocked_network", detector: "blocklist" });
        continue;
      }
      // Plausible counts this event; record that isbot alone would have dropped it.
      if (agent!.detector === "isbot") diagnostic({ ...agent!.label!, detector: "isbot" });
      // Plausible hashes the registrable root domain, so subdomains share a visitor. Hosts under the
      // site's own root keep its historical identity; other roots stay partitioned unless cross-domain.
      const root = rootDomain(input.hostname);
      const sameRoot = preferences.crossDomain || root === rootDomain(site.domain);
      const identityDomain = sameRoot ? site.domain : JSON.stringify([site.domain, root]);
      const stableId =
        preferences.visitorIdentity === "browser" && browserId
          ? browserVisitorId(
              cfg.authSecret,
              site.id,
              sameRoot ? "" : root,
              browserId,
            )
          : undefined;
      if (!stableId) salts ??= db.salts(occurredAt);
      receipts.push({
        ...data,
        ...dimensions({ ...input, referrer: data.referrer }, ua, request.headers),
        ...geo,
        referrer: data.referrer,
        revenue: preferences.clientRevenue ? data.revenue : null,
        id: receiptId(site.id),
        sequence: db.nextSequence(),
        receivedAt: occurredAt,
        siteId: site.id,
        teamId: site.teamId,
        visitorId: stableId ?? visitorId(salts![0], identityDomain, ip, ua),
        ...(occurredAt < Math.floor(now / 86400000) * 86400000 && !stableId
          ? { followingVisitorId: visitorId(db.salts(now)[0], identityDomain, ip, ua) } : {}),
        previousVisitorId:
          stableId ?? visitorId(salts![1], identityDomain, ip, ua),
      });
    }
    // Diagnostics do not hold normal intake slots while waiting for their slower flush.
    if (diagnostics.length) void bots?.enqueue(diagnostics).catch(() => {});
    if (receipts.length) await queue.enqueue(receipts);
    return {
      dropped: receipts.length === 0,
      name: input.name,
      outcome: receipts.length ? "enqueued" : [...reasons].sort().join(",") || "no_site",
      receipts: receipts.map((receipt) => receipt.id),
    };
  }
}
