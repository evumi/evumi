import { createHash } from "node:crypto";
import type { ControlDatabase } from "@evumi/db";
// The settings entry point avoids loading the ORM schema in intake replicas.
import { excludes, sitePreferences, allowsCollection } from "@evumi/db/settings";
import { readEvent } from "@evumi/plausible-compat";
import { HttpError, type Receipt, type BotReceipt, type SitePreferences } from "@evumi/shared";
import {
  dimensions,
  resolveClient,
  rootDomain,
  visitorId,
  browserVisitorId,
  safeReferrer,
} from "./identity";
import { createTrafficFilter, isSpamReferrer } from "./traffic-filter";
import { geoLookup, geoFromHeaders, mergeGeo, parseGeoHeaderSources } from "./geoip";
import { trustedProxiesFromEnv } from "./trusted-proxies";
import type { ServerServices } from "./index";

export type IntakeSite = { id: string; teamId: string; domain: string };
/** Control data one event needs. The primary reads SQLite synchronously, as before replicas existed. */
export interface IngestSource {
  resolveDomain(domain: string): IntakeSite | null;
  preferences(siteId: string): SitePreferences;
  salts(at: number): [string, string];
  nextSequence(): string;
}
/** A replica loads the source for one event (sites, salts, reserved sequence values) up front. */
export type IngestSourceLoader = (event: { domains: string[]; occurredAt: number; now: number }) => Promise<IngestSource>;
export type IngestDependencies = Pick<ServerServices, "config" | "bots" | "getPeer" | "classifier"> & {
  queue: Pick<ServerServices["queue"], "enqueue">;
  source: IngestSource | IngestSourceLoader;
};

const INGEST_CACHE_LIMIT = 1024;

export function localIngestSource(db: ControlDatabase): IngestSource {
  let revision = db.ingestRevision;
  const domains = new Map<string, IntakeSite | null>();
  const prefs = new Map<string, SitePreferences>();
  const sync = () => {
    if (revision !== db.ingestRevision) {
      domains.clear();
      prefs.clear();
      revision = db.ingestRevision;
    }
  };
  return {
    resolveDomain(domain) {
      sync();
      if (domains.has(domain)) {
        const hit = domains.get(domain)!;
        domains.delete(domain);
        domains.set(domain, hit);
        return hit;
      }
      const site = db.resolveDomain(domain);
      const value = site
        ? { id: site.id, teamId: site.teamId, domain: site.domain }
        : null;
      if (domains.size >= INGEST_CACHE_LIMIT)
        domains.delete(domains.keys().next().value!);
      domains.set(domain, value);
      return value;
    },
    preferences(siteId) {
      sync();
      const hit = prefs.get(siteId);
      if (hit) {
        prefs.delete(siteId);
        prefs.set(siteId, hit);
        return hit;
      }
      const value = sitePreferences(db, siteId);
      if (prefs.size >= INGEST_CACHE_LIMIT)
        prefs.delete(prefs.keys().next().value!);
      prefs.set(siteId, value);
      return value;
    },
    salts: (at) => db.salts(at),
    nextSequence: () => db.nextSequence(),
  };
}

export function createIngestService({
  config: cfg,
  source: sourceOrLoader,
  queue,
  bots,
  getPeer,
  classifier,
}: IngestDependencies) {
  const locate = geoLookup(process.env.IP_GEOLOCATION_DB);
  const geoHeaders = parseGeoHeaderSources(process.env.GEO_HEADERS);
  const trustedProxies = trustedProxiesFromEnv();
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
    const peer = getPeer(request);
    // With TRUSTED_PROXIES, edge headers (address and location) count only from a trusted peer, and
    // Cloudflare's location only when the visitor reached the chain through a Cloudflare hop.
    const client = resolveClient(request, peer, geoHeaders.includes("berth"), trustedProxies);
    const ip = client.address;
    const locationSources = !client.edgeHeaders ? [] : client.cloudflare ? geoHeaders : geoHeaders.filter(name => name !== "cloudflare");
    // Spam referrers are dropped without diagnostics, bot or not.
    if (isSpamReferrer(input.referrer)) return { dropped: true, name: input.name, outcome: "spam_referrer", receipts: [] as string[] };
    const blockedNetwork = trafficFilter.blocked(ip);
    const geo = mergeGeo(locate(ip), geoFromHeaders(request.headers, locationSources));
    const { domains, browserId, referralSource, deliveryId, queueTime, ...data } = input;
    const source = typeof sourceOrLoader === "function" ? await sourceOrLoader({ domains, occurredAt, now }) : sourceOrLoader;
    data.referrer = safeReferrer(data.referrer, input.hostname);
    const seen = new Set<string>();
    const receipts: Receipt[] = [];
    const diagnostics: BotReceipt[] = [];
    const eligible: { site: IntakeSite; preferences: SitePreferences }[] = [];
    // Why nothing was enqueued, for the intake diagnostic log (no IP, User-Agent or URL).
    const reasons = new Set<string>();
    for (const domain of domains) {
      const site = source.resolveDomain(domain);
      if (!site) { reasons.add("unknown_site"); continue; }
      if (seen.has(site.id)) continue;
      seen.add(site.id);
      const preferences = source.preferences(site.id);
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
      if (!stableId) salts ??= source.salts(occurredAt);
      receipts.push({
        ...data,
        ...dimensions({ ...input, referrer: data.referrer }, ua, request.headers),
        ...geo,
        referrer: data.referrer,
        revenue: preferences.clientRevenue ? data.revenue : null,
        id: receiptId(site.id),
        sequence: source.nextSequence(),
        receivedAt: occurredAt,
        siteId: site.id,
        teamId: site.teamId,
        visitorId: stableId ?? visitorId(salts![0], identityDomain, ip, ua),
        ...(occurredAt < Math.floor(now / 86400000) * 86400000 && !stableId
          ? { followingVisitorId: visitorId(source.salts(now)[0], identityDomain, ip, ua) } : {}),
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
