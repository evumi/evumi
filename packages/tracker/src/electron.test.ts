import { expect, test } from 'bun:test';
import { createElectronTracker, electronPageUrl, installElectronHashRouter } from './electron';
import { compileRoutes, reportUrl } from './routes';

test('Electron never uses local file paths or file query strings as report paths', () => {
  for (const url of ['file:///Users/private/Documents/app/index.html?token=secret', 'file:///C:/Users/Alice/app/index.html#section', 'file://server/private/app.html'])
    expect(electronPageUrl(url, 'desktop.test')).toBe('https://desktop.test/');
  expect(electronPageUrl('file:///private/app.html#/projects/42?email=secret&utm_source=app', 'desktop.test')).toBe('https://desktop.test/projects/42?email=secret&utm_source=app');
  expect(reportUrl(electronPageUrl('file:///private/app.html#/projects/42?email=secret&utm_source=app', 'desktop.test'), compileRoutes(['/projects/:id']))).toBe('https://desktop.test/projects/:id?utm_source=app');
});
test('Electron handles custom schemes, hashbang and explicit framework routes with one site origin', () => {
  expect(electronPageUrl('app://renderer/projects/42', 'desktop.test')).toBe('https://desktop.test/projects/42');
  expect(electronPageUrl('http://localhost:5173/#!/projects/42', 'desktop.test')).toBe('https://desktop.test/projects/42');
  expect(electronPageUrl('/projects/42', 'desktop.test')).toBe('https://desktop.test/projects/42');
  expect(electronPageUrl('app://renderer/settings#/projects/42', 'desktop.test', false)).toBe('https://desktop.test/settings');
  for (const hash of ['//evil.test/private', '/\\evil.test/private'])
    expect(electronPageUrl(`file:///private/index.html#${hash}`, 'desktop.test')).toBe('https://desktop.test/');
  expect(() => electronPageUrl('data:text/html,secret', 'desktop.test')).toThrow();
});
test('Electron entry is safe to import in main/SSR but sends only from a renderer', async () => {
  const tracker = createElectronTracker({ domain:'desktop.test', apiHost:'https://stats.test' });
  expect((await tracker.pageview()).status).toBe('skipped');
  expect((await tracker.track('Project created')).status).toBe('skipped');
  expect(() => installElectronHashRouter(tracker)()).not.toThrow();
});
