// SIMULATION ONLY (never shipped: tests/ is excluded from the image). Makes a plain process look
// like a container's PID 1 so the restart-identity code runs without Docker. The native modules
// load first because they pick their binaries by platform.
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
for (const workspace of ['packages/analytics', 'packages/queue']) {
  const load = createRequire(resolve(import.meta.dir, '../../..', workspace, 'package.json'));
  for (const name of ['@duckdb/node-api', 'bullmq', 'ioredis']) { try { load(name); } catch { /* not a dependency here */ } }
}
Object.defineProperty(process, 'pid', { value: 1 });
Object.defineProperty(process, 'platform', { value: 'linux' });
