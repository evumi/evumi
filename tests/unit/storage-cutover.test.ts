import { afterEach, expect, test } from 'bun:test';
import { verifyStorageMigration, commitStorageMigration, abandonStorageMigration, type MigrationReceipt, type StorageMigrationConfig } from '../../scripts/storage-cutover';

const cleanup: Array<() => unknown> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
function fixture() {
  let phase = 'serving';
  const actions: string[] = [];
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
    const body = await request.json();
    if (new URL(request.url).pathname === '/migration') {
      if (body.action === 'end') actions.push('end-capture');
      return Response.json({ cursor: 2, tables: { events: { count: 2, fingerprint: 'new' } } });
    }
    actions.push(body.action);
    if (body.action === 'pause') phase = 'paused';
    if (body.action === 'resume') phase = 'serving';
    return Response.json({ phase, metadata: { teamIds: ['team', 'new-team'] } });
  } });
  cleanup.push(() => server.stop(true));
  const peer = { url: `http://127.0.0.1:${server.port}/`, internalSecret: 'internal-proof-'.repeat(4), migrationSecret: 'migration-proof-'.repeat(4) };
  const config: StorageMigrationConfig = { id: 'migration-1', cutoffUtc: '2026-11-10T00:00:00Z', sourceApp: peer, sourceAnalytics: peer,
    receiver: { ...peer, url: peer.url + 'migration' }, targetApp: peer, targetAnalytics: peer };
  const receipt: MigrationReceipt = { id: config.id, peers: [peer.url, peer.url, config.receiver.url, peer.url, peer.url], teams: ['team'] };
  return { config, receipt, actions, phase: () => phase, pause: () => { phase = 'paused'; }, commit: () => { phase = 'committed'; } };
}

test('a team created during copying prevents cutover and resumes the source', async () => {
  const f = fixture();
  await expect(verifyStorageMigration(f.config, f.receipt)).rejects.toThrow('team list changed');
  expect(f.phase()).toBe('serving');
  expect(f.actions).toEqual(['pause', 'status', 'resume']);
});

test('a receipt cannot commit without receiver shutdown confirmation', async () => {
  const f = fixture();
  f.receipt.verified = { team: { cursor: 1, tables: {} } };
  await expect(commitStorageMigration(f.config, f.receipt, () => {}, false)).rejects.toThrow('receiver shutdown');
  expect(f.actions).toEqual([]);
});

test('a receipt with stale source data cannot publish target admission', async () => {
  const f = fixture(); f.pause();
  f.receipt.teams = ['new-team', 'team'];
  f.receipt.verified = Object.fromEntries(f.receipt.teams.map(team => [team, { cursor: 1, tables: {} }]));
  await expect(commitStorageMigration(f.config, f.receipt, () => {}, true)).rejects.toThrow('data changed');
  expect(f.actions).toEqual(['status', 'status']);
});

test('abandon resumes source capture and durably prevents stale receipt reuse', async () => {
  const f = fixture(); f.pause();
  await abandonStorageMigration(f.config, f.receipt, receipt => {
    expect(receipt.abandoned).toBe(true);
    expect(f.actions).not.toContain('end-capture');
  });
  expect(f.phase()).toBe('serving');
  expect(f.actions.at(-1)).toBe('end-capture');
  await expect(verifyStorageMigration(f.config, f.receipt)).rejects.toThrow('abandoned');
  await abandonStorageMigration(f.config, f.receipt, () => {});
});

test('abandon cannot resume or end capture after a source commits', async () => {
  const f = fixture(); f.commit();
  await expect(abandonStorageMigration(f.config, f.receipt, () => { throw new Error('Unexpected save'); })).rejects.toThrow('committed');
  expect(f.actions).toEqual(['status', 'status']);
  expect(f.receipt.abandoned).toBeUndefined();
});
