import { expect, test } from 'bun:test';
import { objectStoreFromEnv } from './object-store';

test('an explicitly selected bucket can use its matching platform binding credentials', () => {
  const env = { EVUMI_S3_BUCKET: 'migration-data', EVUMI_S3_ENDPOINT: 'storage.example.test',
    BERTH_S3_BUCKET: 'migration-data', BERTH_S3_ACCESS_KEY_ID: 'fixture-access', BERTH_S3_SECRET_ACCESS_KEY: 'fixture-secret' };
  expect(objectStoreFromEnv(env)?.config.accessKeyId).toBe('fixture-access');
  expect(() => objectStoreFromEnv({ ...env, BERTH_S3_BUCKET: 'other-bucket' })).toThrow('scoped credentials');
  expect(objectStoreFromEnv({ ...env, EVUMI_S3_ACCESS_KEY_ID: 'explicit-access', EVUMI_S3_SECRET_ACCESS_KEY: 'explicit-secret' })?.config.accessKeyId).toBe('explicit-access');
  expect(objectStoreFromEnv({ BERTH_S3_BUCKET: 'migration-data' })).toBeNull();
});
