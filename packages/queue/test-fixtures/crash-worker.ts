import { AnalyticsStore } from '../../analytics/src/index';
import { ingestWorker } from '../src/index';

const [url, name, directory, stage] = process.argv.slice(2);
if (!name?.startsWith('evumi-test-') || !url || !directory) throw new Error('Isolated fixture required');
const store = await AnalyticsStore.open(directory);
ingestWorker(url, async batch => {
  if (stage === 'after-commit') await store.ingest(batch);
  console.log('CRASH_POINT');
  await new Promise(() => {});
}, { name, lockDuration: 1000, stalledInterval: 1000, retryDelay: 50 });
