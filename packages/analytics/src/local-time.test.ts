import { expect, test } from 'bun:test';
import { DuckDBInstance } from '@duckdb/node-api';
import { localTimestampSQL } from './report-sql';

// Bucketing must not change: compare the inlined offsets with DuckDB's own ICU conversion.
test('localTimestampSQL buckets exactly like timezone() across DST, half-hour and fractional zones', async () => {
  const instance = await DuckDBInstance.create(':memory:', { threads: '1' }), c = await instance.connect();
  try {
    for (const [timezone, from, days] of [
      ['America/New_York', '2025-12-01', 400], ['Australia/Lord_Howe', '2026-03-01', 400], ['Europe/London', '2026-03-20', 20],
      ['Asia/Kathmandu', '2026-10-01', 10], ['Asia/Shanghai', '2026-10-01', 3], ['UTC', '2026-10-01', 3],
    ] as const) {
      const start = Date.parse(from + 'T00:00:00Z'), end = start + days * 86_400_000;
      const local = localTimestampSQL('t', start, end, timezone);
      // Every 7m13s plus every exact transition second and its neighbours.
      const rows = (await c.runAndReadAll(`WITH s AS (SELECT range t FROM range(${start}::BIGINT, ${end}::BIGINT, 433000) UNION ALL SELECT unnest(?::BIGINT[]) t)
        SELECT count(*) FILTER (WHERE ${local} IS DISTINCT FROM timezone('${timezone}', to_timestamp(t/1000.0))) bad,
          count(*) FILTER (WHERE date_trunc('week', ${local}) IS DISTINCT FROM date_trunc('week', timezone('${timezone}', to_timestamp(t/1000.0)))) bad_week,
          count(*) n FROM s`, [JSON.stringify([start, end - 1, Date.parse('2026-03-29T00:59:59.999Z'), Date.parse('2026-03-29T01:00:00Z'), Date.parse('2026-11-01T05:59:59.999Z'), Date.parse('2026-11-01T06:00:00Z'), Date.parse('2026-10-03T15:30:00Z'), Date.parse('2026-10-03T15:29:59.999Z')].filter(t => t >= start && t < end))])).getRowObjectsJson()[0]!;
      expect({ timezone, bad: Number(rows.bad), bad_week: Number(rows.bad_week) }).toEqual({ timezone, bad: 0, bad_week: 0 });
      expect(Number(rows.n)).toBeGreaterThan(100);
    }
  } finally { c.closeSync(); instance.closeSync(); }
});

test('localTimestampSQL inlines only integer literals', () => {
  const sql = localTimestampSQL('e.received_at', Date.parse('2026-01-01T00:00:00Z'), Date.parse('2027-01-01T00:00:00Z'), 'America/New_York');
  expect(sql.replaceAll('e.received_at', 'X')).toMatch(/^make_timestamp\(\(X\+CASE( WHEN X>=\d+ THEN -?\d+)+ ELSE -?\d+ END\)\*1000\)$/);
  expect(localTimestampSQL('t', 0, 86_400_000, 'Asia/Shanghai')).toBe('make_timestamp((t+28800000)*1000)');
});
