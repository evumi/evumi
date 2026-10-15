import { IngestQueue } from '@evumi/queue';

const command = process.argv[2];
if (!['status', 'retry-failed'].includes(command || '')) throw new Error('Usage: bun run scripts/ingest-queue.ts status|retry-failed');
const queue = new IngestQueue(process.env.REDIS_URL || 'redis://localhost:6379/0');
try {
  console.log(JSON.stringify(command === 'status' ? await queue.status() : await queue.retryFailed(), null, 2));
} finally { await queue.close(); }
