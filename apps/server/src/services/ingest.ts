import { excludes, sitePreferences, allowsCollection } from "@evumi/db";
import { readEvent } from "@evumi/plausible-compat";
import { HttpError, type Receipt, type BotReceipt } from "@evumi/shared";
import {
  dimensions,
  peerAddress,
  visitorId,
  browserVisitorId,
  safeReferrer,
} from "./identity";
import {
  createTrafficFilter,
  classifyAgent,
  isSpamReferrer,
} from "./traffic-filter";
import { geoLookup } from "./geoip";
import type { ServerServices } from "./index";
export function createIngestService({
  config: cfg,
  db,
  queue,
  bots,
  getPeer,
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
    let salts: [string, string] | undefined;
    const ip = peerAddress(request, getPeer(request), cfg.trustProxy);
    const agent = classifyAgent(ua);
    const filtered = trafficFilter({
      userAgent: ua,
      referrer: input.referrer,
      ip,
      bot: agent.bot,
    });
    if (
      filtered === "spam_referrer" ||
      (filtered && isSpamReferrer(input.referrer))
    )
      return { dropped: true };
    const geo = locate(ip);
    const { domains, browserId, referralSource, ...data } = input;
    data.referrer = safeReferrer(data.referrer, input.hostname);
    const seen = new Set<string>();
    const receipts: Receipt[] = [];
    const diagnostics: BotReceipt[] = [];
    for (const domain of domains) {
      const site = db.resolveDomain(domain);
      if (!site || seen.has(site.id)) continue;
      seen.add(site.id);
      const preferences = sitePreferences(db, site.id);
      if (
        excludes(preferences, { ...input, country: geo.country }, ip) ||
        !allowsCollection(
          preferences,
          input.hostname,
          request.headers.get("origin"),
        )
      )
        continue;
      const diagnostic = (label: Pick<BotReceipt, "bot" | "category" | "detector">) =>
        diagnostics.push({
          id: crypto.randomUUID(),
          teamId: site.teamId,
          siteId: site.id,
          receivedAt: now,
          name: input.name,
          hostname: input.hostname,
          pathname: input.pathname,
          ...label,
        });
      if (filtered) {
        diagnostic(filtered === "blocked_ip"
          ? { bot: "Known bot network", category: "blocked_network", detector: "blocklist" }
          : { ...agent.label!, detector: agent.detector! });
        continue;
      }
      // Plausible counts this event; record that isbot alone would have dropped it.
      if (agent.detector === "isbot") diagnostic({ ...agent.label!, detector: "isbot" });
      // Keep the primary host's historical identity; partition additional hosts unless explicitly enabled.
      const identityDomain =
        preferences.crossDomain || input.hostname === site.domain
          ? site.domain
          : JSON.stringify([site.domain, input.hostname]);
      const stableId =
        preferences.visitorIdentity === "browser" && browserId
          ? browserVisitorId(
              cfg.authSecret,
              site.id,
              preferences.crossDomain ? "" : input.hostname,
              browserId,
            )
          : undefined;
      if (!stableId) salts ??= db.salts(now);
      receipts.push({
        ...data,
        ...dimensions({ ...input, referrer: data.referrer }, ua, request.headers),
        ...geo,
        referrer: data.referrer,
        revenue: preferences.clientRevenue ? data.revenue : null,
        id: crypto.randomUUID(),
        sequence: db.nextSequence(),
        receivedAt: now,
        siteId: site.id,
        teamId: site.teamId,
        visitorId: stableId ?? visitorId(salts![0], identityDomain, ip, ua),
        previousVisitorId:
          stableId ?? visitorId(salts![1], identityDomain, ip, ua),
      });
    }
    // Diagnostics do not hold normal intake slots while waiting for their slower flush.
    if (diagnostics.length) void bots?.enqueue(diagnostics).catch(() => {});
    if (receipts.length) await queue.enqueue(receipts);
    return { dropped: receipts.length === 0 };
  }
}
