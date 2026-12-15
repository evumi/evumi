import { DELIVERY_QUEUE_LIMIT_MS, ERROR_EVENT_NAME, HttpError, WEB_VITALS_EVENT_NAME, normalizeDomain, object, type EventInput, type Properties } from '@evumi/shared';

const fail = (message: string): never => { throw new HttpError(400, message, 'invalid_event'); };
const byteLength = (s: string) => Buffer.byteLength(s, 'utf8');
const utf8Decoder = new TextDecoder('utf-8', { ignoreBOM: true });
function integer(v: unknown): number | null {
  if (typeof v === 'string' && /^\d+$/.test(v)) v = Number(v);
  return typeof v === 'number' && Number.isSafeInteger(v) ? v : null;
}
function decode(path: string) {
  if (!path.includes('%')) return path;
  try { return decodeURIComponent(path); } catch { return path; }
}
function properties(value: unknown): Properties {
  if (typeof value === 'string') { try { value = JSON.parse(value); } catch { return {}; } }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const props: Properties = Object.create(null);
  let count = 0;
  for (const [key, v] of Object.entries(value)) {
    if (count === 30) break;
    if (v == null || typeof v === 'object' || !key.trim() || !String(v).trim()) continue;
    const sv = String(v);
    if (byteLength(key) > 300 || byteLength(sv) > 2000) fail('Property key or value is too long');
    props[key] = sv;
    count++;
  }
  return props;
}
/** Public protocol adapter; deliberately independent of Plausible's backend implementation. */
export function parseEvent(payload: unknown): EventInput {
  const v = object(payload);
  const browserId = v.evumi_id;
  if (browserId !== undefined && (typeof browserId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(browserId))) fail('Invalid browser identifier');
  const deliveryId = v.evumi_event_id;
  const queueTime = v.evumi_qt;
  if (deliveryId !== undefined || queueTime !== undefined) {
    if (typeof deliveryId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(deliveryId)
      || typeof queueTime !== 'number' || !Number.isSafeInteger(queueTime) || queueTime < 0 || queueTime > DELIVERY_QUEUE_LIMIT_MS)
      fail('Invalid delivery identity or queue time');
  }
  const rawName = v.n ?? v.name;
  const name = typeof rawName === 'string' || (typeof rawName === 'number' && Number.isInteger(rawName)) ? String(rawName) : '';
  if (!name.trim() || (name.length > 120 && [...name].length > 120)) fail('Event name is required and must be at most 120 characters');
  const rawUrl = v.u ?? v.url;
  if (typeof rawUrl !== 'string' || byteLength(rawUrl) > 2000) fail('A URL of at most 2000 bytes is required');
  let url: URL;
  try { url = new URL(rawUrl as string); } catch { return fail('Invalid event URL'); }
  if (url.protocol === 'data:') fail('URL scheme is not allowed');
  const hostname = normalizeDomain(url.hostname || '(none)');
  const rawDomains = v.d ?? v.domain ?? hostname;
  if (typeof rawDomains !== 'string' || !rawDomains.trim()) return fail('Domain is required');
  const domainsStr = rawDomains as string;
  const domains = domainsStr.includes(',')
    ? [...new Set(domainsStr.split(',').map(normalizeDomain))]
    : [normalizeDomain(domainsStr)];
  if (domains.some(d => !d || d.length > 253) || domains.length > 10) fail('Invalid domains');
  const hash = Number(v.h ?? v.hashMode) === 1 ? decode(url.hash) : '';
  const scroll = integer(v.sd), engagement = integer(v.e);
  const scrollDepth = scroll !== null && scroll >= 0 ? Math.min(scroll, 100) : null;
  const engagementTime = engagement !== null && engagement >= 0 && engagement < 2592000000 ? engagement : 0;
  if (name === 'engagement' && scrollDepth === null && engagementTime === 0) fail('Engagement requires scroll depth or engagement time');
  const rawRevenue = v.$ ?? v.revenue;
  let revenue: EventInput['revenue'] = null;
  if (rawRevenue && typeof rawRevenue === 'object') {
    const r = object(rawRevenue);
    const amount = String(r.amount ?? ''); const currency = String(r.currency ?? '').toUpperCase();
    if (!/^-?\d{1,15}(\.\d{1,3})?$/.test(amount) || !/^[A-Z]{3}$/.test(currency)) fail('Invalid revenue');
    revenue = { amount, currency };
  }
  const ref = v.r ?? v.referrer;
  const diagnosticEvent = name === ERROR_EVENT_NAME || name === WEB_VITALS_EVENT_NAME;
  const hasSearch = url.search.length > 1;
  const params = hasSearch ? url.searchParams : null;
  return {
    ...(deliveryId ? { deliveryId: String(deliveryId).toLowerCase(), queueTime: queueTime as number } : {}),
    ...(browserId ? {browserId: String(browserId).toLowerCase()} : {}),
    referralSource: params ? (params.get('source') || params.get('ref') || '') : '',
    name, domains, hostname, pathname: decode(url.pathname || '/').trimEnd() + hash,
    referrer: typeof ref === 'string' ? ref.slice(0, 2000) : '',
    props: properties(v.m ?? v.meta ?? v.p ?? v.props),
    interactive: diagnosticEvent ? false : typeof (v.i ?? v.interactive) === 'boolean' ? Boolean(v.i ?? v.interactive) : true,
    scrollDepth: name === 'engagement' ? scrollDepth : null,
    engagementTime: name === 'engagement' ? engagementTime : 0,
    trackerVersion: integer(v.v) ?? 0, revenue,
    utmSource: params ? (params.get('utm_source') || '') : '', utmMedium: params ? (params.get('utm_medium') || '') : '',
    utmCampaign: params ? (params.get('utm_campaign') || '') : '', utmContent: params ? (params.get('utm_content') || '') : '', utmTerm: params ? (params.get('utm_term') || '') : '',
  };
}

export async function readEvent(request: Request): Promise<EventInput> {
  if (Number(request.headers.get('content-length')) > 64000) throw new HttpError(413, 'Event payload is too large');
  const reader = request.body?.getReader();
  if (!reader) fail('Missing event body');
  let size = 0; const chunks: Uint8Array[] = [];
  try {
    while (true) {
      const { done, value } = await reader!.read(); if (done) break;
      size += value.length;
      if (size > 64000) { await reader!.cancel(); throw new HttpError(413, 'Event payload is too large'); }
      chunks.push(value);
    }
    const text = chunks.length === 1 ? utf8Decoder.decode(chunks[0]!) : Buffer.concat(chunks, size).toString('utf8');
    let payload: unknown;
    try { payload = JSON.parse(text); } catch { return fail('Unable to parse request body as json'); }
    return parseEvent(payload);
  } finally { reader!.releaseLock(); }
}
