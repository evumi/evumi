import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { settleOrAbort } from '@evumi/shared/shutdown';
import { BotQueue, Ga4Queue, ImportQueue, IngestQueue, NotificationQueue, botWorker, ga4Worker, importWorker, ingestWorker } from './index';

// Kills or freezes Redis, so it always starts its own and never uses a configured one.
const available = !!Bun.which('redis-server');
const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

for (const [name, signal] of [['refuses connections', 'SIGKILL'], ['stops answering', 'SIGSTOP']] as const) {
  test.skipIf(!available)(`every queue client can be abandoned after Redis ${name}`, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'evumi-abort-')); cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const port = await new Promise<number>(done => { const s = createServer().listen(0, '127.0.0.1', () => { const { port } = s.address() as { port: number }; s.close(() => done(port)); }); });
    const redis = Bun.spawn(['redis-server', '--port', String(port), '--bind', '127.0.0.1', '--dir', dir, '--save', ''], { stdout: 'ignore', stderr: 'ignore' });
    cleanup.push(async () => { redis.kill('SIGCONT'); redis.kill('SIGKILL'); await redis.exited; });
    for (let i = 0; i < 100; i++) {
      const up = await Bun.connect({ hostname: '127.0.0.1', port, socket: { data() {} } }).then(socket => { socket.end(); return true; }, () => false);
      if (up) break;
      await Bun.sleep(50);
    }
    const url = `redis://127.0.0.1:${port}/0`;
    const notifications = new NotificationQueue(url); notifications.start(async () => {});
    const intake = new IngestQueue(url);
    const clients = [notifications, intake, new BotQueue(url), new ImportQueue(url), new Ga4Queue(url), ingestWorker(url, async () => {}),
      botWorker(url, async () => {}, async () => false), importWorker(url, async () => {}), ga4Worker(url, async () => {})];
    await intake.health(10_000); await Bun.sleep(300);
    redis.kill(signal); await Bun.sleep(300);
    const pending = intake.enqueue([{ id: 'one', teamId: 'team', siteId: 'site' } as never]).then(() => 'accepted', () => 'refused');
    const started = performance.now(), limit = AbortSignal.timeout(300);
    await Promise.all(clients.map(client => settleOrAbort(client.close(), () => client.abort(), limit)));
    expect(performance.now() - started).toBeLessThan(1500);
    // A sender must never hear that an event was accepted when Redis did not take it.
    expect(await Promise.race([pending, Bun.sleep(6000).then(() => 'unanswered')])).toBe('refused');
  }, 20_000);
}
