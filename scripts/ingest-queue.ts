import { IngestQueue, BotQueue } from '@evumi/queue';

const command = process.argv[2];
const teamId = process.argv.find(value => value.startsWith('--team='))?.slice(7);
if (!['status', 'retry-failed'].includes(command || '')) throw new Error('Usage: bun run scripts/ingest-queue.ts status|retry-failed [--team=TEAM_ID] [--bots]');
const Factory = process.argv.includes('--bots') ? BotQueue : IngestQueue;
const queue = new Factory(process.env.REDIS_URL || 'redis://localhost:6379/0');
try {
  console.log(JSON.stringify(command === 'status' ? teamId ? await queue.teamStatus(teamId) : await queue.status() : await queue.retryFailed(teamId), null, 2));
} finally { await queue.close(); }
