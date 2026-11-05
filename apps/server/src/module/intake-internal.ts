import { timingSafeEqual } from 'node:crypto';
import { Elysia } from 'elysia';
import { sitePreferences, type ControlDatabase } from '@evumi/db';
import { normalizeDomain } from '@evumi/shared';
import { intakeAuthHeader, intakeCache, intakeToken, utcDay } from '../services/intake-directory';

const noStore = { 'cache-control': 'no-store' };
const notFound = () => new Response('Not found', { status: 404, headers: noStore });

/**
 * Primary-only control data for intake replicas. It lives under /_evumi/, which the origin
 * gateway never exposes; unauthenticated callers get the same 404 as an unknown path.
 */
export function intakeInternalModule(options: { secret: string; db: ControlDatabase }) {
  const { db } = options;
  const expected = Buffer.from(intakeToken(options.secret));
  const authorized = (request: Request) => {
    const supplied = Buffer.from(request.headers.get(intakeAuthHeader) || '');
    return supplied.length === expected.length && timingSafeEqual(supplied, expected);
  };
  const param = (request: Request, name: string) => new URL(request.url).searchParams.get(name) || '';
  return new Elysia({ name: 'evumi-intake-internal', prefix: '/_evumi/intake', aot: false })
    .get('/site', ({ request }) => {
      if (!authorized(request)) return notFound();
      const domain = normalizeDomain(param(request, 'domain'));
      if (!domain || domain.length > 253) return new Response('Invalid domain', { status: 400, headers: noStore });
      const site = db.resolveDomain(domain);
      return Response.json({
        site: site ? { site: { id: site.id, teamId: site.teamId, domain: site.domain }, preferences: sitePreferences(db, site.id) } : null,
      }, { headers: noStore });
    })
    .get('/salts', ({ request }) => {
      if (!authorized(request)) return notFound();
      const at = Number(param(request, 'at'));
      const now = Date.now();
      // Event time is at most five minutes in the past; tolerate modest clock skew between hosts.
      if (!Number.isSafeInteger(at) || at < now - 86_400_000 || at > now + 10 * 60_000)
        return new Response('Invalid time', { status: 400, headers: noStore });
      return Response.json({ days: [utcDay(at), utcDay(at - 86_400_000)], salts: db.salts(at) }, { headers: noStore });
    })
    // Same SQLite counter as the primary's own events, so values never collide across instances.
    .post('/sequence', ({ request }) => {
      if (!authorized(request)) return notFound();
      const count = Number(param(request, 'count'));
      if (!Number.isSafeInteger(count) || count < 1 || count > intakeCache.maxSequenceBlock)
        return new Response('Invalid count', { status: 400, headers: noStore });
      return Response.json({ last: db.reserveSequence(count) }, { headers: noStore });
    });
}
