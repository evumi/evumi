import { createHmac } from 'node:crypto';
import { HttpError, type SitePreferences } from '@evumi/shared';
import type { IngestSourceLoader, IntakeSite } from './ingest';

export const intakeAuthHeader = 'x-evumi-intake-auth';
/** Replicas present a derived token, so a leaked token does not reveal INTERNAL_API_SECRET. */
export const intakeToken = (secret: string) => createHmac('sha256', secret).update('evumi-intake-config-v1').digest('hex');
export const utcDay = (at: number) => new Date(at).toISOString().slice(0, 10);

export const intakeCache = {
  siteFreshMs: 30_000,
  /** Known sites keep collecting this long through a primary outage. */
  siteStaleMs: 5 * 60_000,
  missingFreshMs: 10_000,
  maxSites: 10_000,
  /** Late events (queue time is at most 5 minutes) keep the salts their day started with. */
  saltGraceMs: 10 * 60_000,
  /** Sequence values reserved from the primary per request. */
  sequenceBlock: 1_000,
  /** Largest block the primary hands out in one reservation. */
  maxSequenceBlock: 10_000,
};

export type DirectorySite = { site: IntakeSite; preferences: SitePreferences };
type SiteEntry = { value: DirectorySite | null; freshUntil: number; staleUntil: number };
type SaltEntry = { value: [string, string]; until: number };

/**
 * Control data for an intake replica, read from the primary's internal endpoint. Sites are cached
 * briefly and may be served stale while the primary is unavailable; unknown sites are not, so an
 * outage yields a retryable 503 rather than silently dropped events. Salts are never made up
 * locally. Sequence values come in blocks reserved from the primary's SQLite counter.
 */
export function remoteIntakeDirectory(options: {
  /** A fixed origin, or the current lease holder's (undefined while none is known). */
  primaryUrl: string | (() => string | undefined); secret: string;
  /** The primary's lease generation. A new primary may have restored an older counter, so a block
   * reserved from an earlier one is dropped rather than handed out again. */
  primaryEpoch?: () => number | undefined; fetch?: typeof fetch; now?: () => number; timeoutMs?: number;
}) {
  const fixed = typeof options.primaryUrl === 'string' ? primaryOrigin(options.primaryUrl) : undefined;
  const origin = () => {
    if (fixed) return fixed;
    const current = (options.primaryUrl as () => string | undefined)();
    if (!current) throw new Error('No lease holder');
    return primaryOrigin(current);
  };
  const token = intakeToken(options.secret);
  const request = options.fetch ?? fetch;
  const now = options.now ?? Date.now;
  const sites = new Map<string, SiteEntry>();
  const salts = new Map<string, SaltEntry>();
  const loadingSites = new Map<string, Promise<DirectorySite | null>>();
  const loadingSalts = new Map<string, Promise<[string, string]>>();
  // Unused values of the current block; [next, last] inclusive.
  let block: [number, number] | undefined;
  let blockEpoch: number | undefined;
  let reserving: Promise<void> | undefined;
  let warned = 0;
  const unavailable = () => {
    // One generic line per minute: no URL, domain, token or response body.
    if (now() - warned > 60_000) { warned = now(); console.error('Evumi intake cannot reach the primary for site configuration'); }
    return new HttpError(503, 'Event intake configuration unavailable; retry later');
  };
  async function call(path: string, params: Record<string, string>, method = 'GET') {
    const url = new URL(path, origin());
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
    const response = await request(url, { method, headers: { [intakeAuthHeader]: token }, redirect: 'error', signal: AbortSignal.timeout(options.timeoutMs ?? 3000) });
    if (!response.ok) { await response.body?.cancel(); throw new Error('Primary rejected intake configuration request'); }
    return await response.json() as Record<string, unknown>;
  }
  function remember(domain: string, entry: SiteEntry) {
    sites.delete(domain);
    sites.set(domain, entry);
    // Map order is insertion order, so the first key is the least recently refreshed.
    while (sites.size > intakeCache.maxSites) sites.delete(sites.keys().next().value!);
  }
  const remaining = () => (block ? block[1] - block[0] + 1 : 0);

  async function site(domain: string) {
    const cached = sites.get(domain);
    if (cached && now() < cached.freshUntil) return cached.value;
    let loading = loadingSites.get(domain);
    if (!loading) {
      loading = call('/_evumi/intake/site', { domain }).then(body => {
        const value = validSite(body.site);
        const at = now();
        const fresh = at + (value ? intakeCache.siteFreshMs : intakeCache.missingFreshMs);
        remember(domain, { value, freshUntil: fresh, staleUntil: value ? at + intakeCache.siteStaleMs : fresh });
        return value;
      }).finally(() => loadingSites.delete(domain));
      loadingSites.set(domain, loading);
    }
    try { return await loading; }
    catch {
      if (cached?.value && now() < cached.staleUntil) return cached.value;
      throw unavailable();
    }
  }
  async function daySalts(at: number) {
    const day = utcDay(at);
    const cached = salts.get(day);
    if (cached && now() < cached.until) return cached.value;
    let loading = loadingSalts.get(day);
    if (!loading) {
      loading = call('/_evumi/intake/salts', { at: String(at) }).then(body => {
        if (!Array.isArray(body.days) || body.days[0] !== day || !validSalts(body.salts)) throw new Error('Invalid salts');
        const value = body.salts as [string, string];
        for (const [key, entry] of salts) if (now() >= entry.until) salts.delete(key);
        salts.set(day, { value, until: Date.parse(day) + 86_400_000 + intakeCache.saltGraceMs });
        return value;
      }).finally(() => loadingSalts.delete(day));
      loadingSalts.set(day, loading);
    }
    try { return await loading; }
    catch { throw unavailable(); }
  }
  async function reserve() {
    // Concurrent requests share one reservation.
    const epoch = options.primaryEpoch?.();
    reserving ??= call('/_evumi/intake/sequence', { count: String(intakeCache.sequenceBlock) }, 'POST').then(body => {
      const last = body.last;
      if (!Number.isSafeInteger(last) || (last as number) < intakeCache.sequenceBlock) throw new Error('Invalid sequence');
      block = [(last as number) - intakeCache.sequenceBlock + 1, last as number];
      blockEpoch = epoch;
    }).finally(() => { reserving = undefined; });
    try { await reserving; } catch { throw unavailable(); }
  }
  /** Takes `count` values from the local block, reserving a new block when it runs out. */
  async function sequence(count: number) {
    const values: string[] = [];
    if (block && options.primaryEpoch && options.primaryEpoch() !== blockEpoch) block = undefined;
    while (values.length < count) {
      if (!block) { await reserve(); continue; }
      values.push(String(block[0]));
      block = block[0] < block[1] ? [block[0] + 1, block[1]] : undefined;
    }
    return values;
  }

  const load: IngestSourceLoader = async ({ domains, occurredAt, now: at }) => {
    const found = new Map<string, DirectorySite | null>();
    for (const domain of new Set(domains)) found.set(domain, await site(domain));
    const known = new Map<string, DirectorySite>();
    for (const value of found.values()) if (value) known.set(value.site.id, value);
    // Unknown sites need neither salts nor sequence values.
    const pairs = new Map<string, [string, string]>();
    if (known.size) {
      for (const time of [occurredAt, at]) if (!pairs.has(utcDay(time))) pairs.set(utcDay(time), await daySalts(time));
    }
    const sequences = await sequence(known.size);
    return {
      resolveDomain: domain => found.get(domain)?.site ?? null,
      preferences: siteId => known.get(siteId)!.preferences,
      salts: time => pairs.get(utcDay(time))!,
      nextSequence: () => sequences.shift()!,
    };
  };

  return {
    load,
    site,
    salts: daySalts,
    sequence,
    /** Readiness: today's salts and a sequence block are available. */
    async ready() {
      try {
        await daySalts(now());
        if (!block) await reserve();
        return true;
      } catch { return false; }
    },
    stats: () => ({ sites: sites.size, salts: salts.size, sequence: remaining() }),
  };
}

export function primaryOrigin(raw: string) {
  let url: URL;
  try { url = new URL(raw); } catch { throw new Error('EVUMI_PRIMARY_URL must be an absolute http(s) URL'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.pathname !== '/' || url.search || url.hash)
    throw new Error('EVUMI_PRIMARY_URL must be an http(s) origin without credentials, path or query');
  return url;
}

const strings = (value: unknown) => Array.isArray(value) && value.every(v => typeof v === 'string');
function validSite(value: unknown): DirectorySite | null {
  if (value === null) return null;
  const v = value as DirectorySite | undefined;
  if (!v || typeof v.site?.id !== 'string' || typeof v.site.teamId !== 'string' || typeof v.site.domain !== 'string'
    || !v.preferences || typeof v.preferences !== 'object' || !strings(v.preferences.allowedDomains)) throw new Error('Invalid site');
  return { site: { id: v.site.id, teamId: v.site.teamId, domain: v.site.domain }, preferences: v.preferences };
}
const validSalts = (value: unknown) => Array.isArray(value) && value.length === 2 && value.every(v => typeof v === 'string' && v.length >= 32 && v.length <= 256);
