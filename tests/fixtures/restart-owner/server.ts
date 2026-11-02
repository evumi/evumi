import { Database } from 'bun:sqlite';
import { serveWithHandoff } from '../../../packages/shared/src/handoff';
let db: Database | undefined;
const app = serveWithHandoff({ directory: '/data/owners', port: 8787, secret: 'isolated-fixture-secret-for-restart-test-only', compatibility: 'fixture-v1', bootstrap: true }, () => ({
 async open() { db = new Database('/data/counter.sqlite'); db.run('CREATE TABLE IF NOT EXISTS counter(n INTEGER)'); db.run('INSERT INTO counter SELECT 0 WHERE NOT EXISTS (SELECT 1 FROM counter)'); },
 async close() { db?.close(); db = undefined; },
 fetch(request) {
  const path = new URL(request.url).pathname;
  if (path === '/crash') { setTimeout(() => process.abort(), 50); return new Response('crashing'); }
  if (path === '/write') { db!.run('UPDATE counter SET n=n+1'); }
  return Response.json({ count: db!.query('SELECT n FROM counter').get(), owner: app.owner.id });
 }
}));
await app.ready;
console.log('ready', app.owner.id, 'pid', process.pid);
