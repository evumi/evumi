import { expect, test } from 'bun:test';
import type { ControlDatabase } from '@evumi/db';
import { createAnalyticsClient } from './analytics';
import { ReportService } from './reports';
import { userPrincipal } from './report-principal';
import type { ServerConfig } from '../types';
const cfg = { analyticsUrl: 'http://analytics.test', internalSecret: 'test-only' } as ServerConfig;
const site = { id: 'site-a', teamId: 'team-a', timezone: 'UTC', publicAccess: false };
const db = { reportSite: () => site, site: () => site } as unknown as ControlDatabase;

test('a disconnected dashboard request aborts its forwarded analytics query', async () => {
  const forwarded: AbortSignal[] = [];
  const analytics = createAnalyticsClient(cfg, {
    now: Date.now, sleep: async () => {},
    fetch: (async (_url: string, init?: RequestInit) => {
      forwarded.push(init!.signal!);
      return new Promise<Response>((_resolve, reject) => init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason), { once: true }));
    }) as typeof fetch,
  });
  const reports = new ReportService(db, analytics);
  const browser = new AbortController();
  const pending = reports.forRequest(browser.signal).breakdown(userPrincipal('user'), 'site-a', { start: 0, end: 1000 }, 'source');
  await Bun.sleep(1);
  expect(forwarded[0]!.aborted).toBe(false);
  browser.abort();
  await expect(pending).rejects.toMatchObject({ status: 408 });
  expect(forwarded[0]!.aborted).toBe(true);
  // The shared service is unchanged: another request keeps its own signal.
  expect(reports.forRequest(undefined)).toBe(reports);
});
