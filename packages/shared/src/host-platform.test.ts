import { describe, expect, test } from 'bun:test';
import { advertiseHost, writerModeError } from './host-platform';

describe('host platform settings', () => {
  test('the instance address prefers the generic name', () => {
    expect(advertiseHost({ BERTH_INSTANCE_HOST: 'a--i1', EVUMI_HANDOFF_HOST: '10.0.0.2' })).toBe('a--i1');
    expect(advertiseHost({ EVUMI_HANDOFF_HOST: '10.0.0.2' })).toBe('10.0.0.2');
    expect(advertiseHost({})).toBeUndefined();
  });

  test.each([
    [{}, false],
    [{ EVUMI_HANDOFF: '1' }, false],
    [{ DUCKDB_WRITER: 'handoff-v1', EVUMI_HANDOFF: '1' }, false],
    [{ DUCKDB_WRITER: 'lease-v1', EVUMI_OWNERSHIP: 'redis' }, false],
    [{ DUCKDB_WRITER: 'handoff-v1' }, true],
    [{ DUCKDB_WRITER: 'handoff-v1', EVUMI_HANDOFF: '1', EVUMI_OWNERSHIP: 'redis' }, true],
    [{ DUCKDB_WRITER: 'lease-v1', EVUMI_HANDOFF: '1' }, true],
    [{ DUCKDB_WRITER: 'other-v1', EVUMI_HANDOFF: '1' }, true],
  ] as const)('%o refused: %p', (env, refused) => {
    expect(writerModeError(env) !== undefined).toBe(refused);
  });
});
