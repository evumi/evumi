/**
 * Local baseline-transfer benchmark for the native online migration. Synthetic data, two
 * temporary analytics stores in this process, no network: it isolates the cost of reading,
 * verifying and importing the snapshot, not bandwidth or a production host.
 *
 *   bun scripts/benchmark-migration.ts [events=100000] [chunkRows=1024]
 *
 * It only uses the store's migration commands and the relay's prepareTeam, so the same file
 * runs unchanged against an older checkout for a before/after comparison.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import type { Receipt } from '@evumi/shared';
import { AnalyticsStore } from '../packages/analytics/src/index';
import { MigrationClient, prepareTeam } from './native-migrate';

const events = Number(process.argv[2] || 100_000), chunkRows = Number(process.argv[3] || 1024);
if (!Number.isSafeInteger(events) || events < 1 || !Number.isSafeInteger(chunkRows) || chunkRows < 1 || chunkRows > 8192) throw new Error('Invalid benchmark size');
const teamId = 'bench-team', migrationId = 'bench-' + randomUUID(), cutoff = Date.UTC(2026, 9, 30);
const root = mkdtempSync(join(tmpdir(), 'evumi-migration-bench-'));
const open = (mode: 'source' | 'receiver') => AnalyticsStore.open(join(root, mode), { memoryLimit: '256MB', threads: 1, maxAttached: 4, migration: { mode, minFreeBytes: 0 } });
const event = (n: number): Receipt => ({ id: randomUUID(), teamId, siteId: 'site-' + n % 3, sequence: String(n + 1), receivedAt: cutoff - 86_400_000 + n * 50,
  visitorId: 'visitor-' + n % 5000, previousVisitorId: 'visitor-' + n % 5000, name: n % 5 ? 'pageview' : 'signup', hostname: 'bench.test', pathname: '/page/' + n % 100,
  props: { plan: n % 2 ? 'free' : 'pro' }, interactive: true, referrer: '', source: n % 7 ? '' : 'Search', utmSource: '', utmMedium: '', utmCampaign: '', utmContent: '', utmTerm: '',
  browser: 'Firefox', os: 'Linux', device: 'Desktop', country: 'JP', trackerVersion: 1, scrollDepth: null, engagementTime: 0, revenue: null });

const timings: { action: string; ms: number; offset?: number }[] = [];
class Direct extends MigrationClient {
  constructor(private store: AnalyticsStore) { super({ url: 'http://127.0.0.1/migration', internalSecret: 'i'.repeat(32), migrationSecret: 'm'.repeat(32) }); }
  override async call<T = any>(team: string, id: string, action: string, fields: Record<string, unknown> = {}): Promise<T> {
    // The relay's only tunable here is the chunk size; older relays always ask for 1,024 rows.
    if (action === 'chunk') fields = { ...fields, limit: chunkRows };
    const at = performance.now();
    // Round-trip through JSON as the HTTP transport does, so encoding cost is included.
    const result = JSON.parse(JSON.stringify(await this.store.migration(JSON.parse(JSON.stringify({ teamId: team, migrationId: id, action, ...fields })))));
    timings.push({ action, ms: performance.now() - at, ...(typeof fields.offset === 'number' ? { offset: fields.offset } : {}) });
    return result as T;
  }
}
const sum = (action: string) => timings.filter(t => t.action === action).reduce((n, t) => n + t.ms, 0);
const round = (n: number) => Math.round(n * 10) / 10;
let source: AnalyticsStore | undefined, receiver: AnalyticsStore | undefined;
try {
  source = await open('source'); receiver = await open('receiver');
  const seedAt = performance.now();
  for (let n = 0; n < events; n += 128) await source.ingest({ id: randomUUID(), teamId, events: Array.from({ length: Math.min(128, events - n) }, (_, i) => event(n + i)) });
  const seedSeconds = (performance.now() - seedAt) / 1000;
  const started = performance.now();
  await prepareTeam(new Direct(source), new Direct(receiver), teamId, migrationId, cutoff);
  const seconds = (performance.now() - started) / 1000;
  const expected = await source.migration({ teamId, migrationId, action: 'fingerprints' }), actual = await receiver.migration({ teamId, migrationId, action: 'fingerprints' });
  if (JSON.stringify(expected) !== JSON.stringify(actual)) throw new Error('Receiver fingerprints differ from the source');
  const chunks = timings.filter(t => t.action === 'chunk'), tenth = Math.max(1, Math.floor(chunks.length / 10));
  const mean = (list: typeof chunks) => list.reduce((n, t) => n + t.ms, 0) / list.length;
  const rows = (expected as { tables: Record<string, { count: number }> }).tables;
  console.log(JSON.stringify({
    events, chunkRows, totalRows: Object.values(rows).reduce((n, t) => n + t.count, 0), chunks: chunks.length,
    seedSeconds: round(seedSeconds), baselineSeconds: round(seconds),
    sourceChunkSeconds: round(sum('chunk') / 1000), receiveChunkSeconds: round(sum('receive-chunk') / 1000), receiveSealSeconds: round(sum('receive-seal') / 1000),
    firstTenthChunkMs: round(mean(chunks.slice(0, tenth))), lastTenthChunkMs: round(mean(chunks.slice(-tenth))),
    verified: true,
  }));
} finally {
  await source?.close(); await receiver?.close();
  rmSync(root, { recursive: true, force: true });
}
