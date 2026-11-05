import { expect, test } from "bun:test";
import { compileRoutes, normalizeRouteTemplate, reportUrl } from "./routes";
import { createTracker } from "./index";
test('framework templates share the same canonical path', () => {
  for (const template of ['/users/:id', '/users/$id', '/users/[id]'])
    expect(reportUrl('https://shop.test/users/42?email=private&utm_source=google#fragment', [], template)).toBe('https://shop.test/users/:id?utm_source=google');
  expect(normalizeRouteTemplate('/(shop)/products/[id]')).toBe('/products/:id');
  expect(reportUrl('https://shop.test/docs/a/b', [], '/docs/[...slug]')).toBe('https://shop.test/docs/:slug');
  expect(reportUrl('https://shop.test/docs', [], '/docs/[[...slug]]')).toBe('https://shop.test/docs/:slug');
  expect(reportUrl('https://shop.test/docs/a', [], '/docs/:pathMatch(.*)*')).toBe('https://shop.test/docs/:pathMatch');
});
test('explicit matching respects static routes, optional and catch-all segments', () => {
  const routes = compileRoutes(['/users/:id', '/users/new', '/docs/[...slug]', '/shop/{-$category}', '/files/$']);
  expect(reportUrl('https://shop.test/users/new', routes)).toBe('https://shop.test/users/new');
  expect(reportUrl('https://shop.test/users/123', routes)).toBe('https://shop.test/users/:id');
  expect(reportUrl('https://shop.test/docs/a/b', routes)).toBe('https://shop.test/docs/:slug');
  expect(reportUrl('https://shop.test/shop', routes)).toBe('https://shop.test/shop/:category');
  expect(reportUrl('https://shop.test/files', routes)).toBe('https://shop.test/files/:splat');
  expect(reportUrl('https://shop.test/orders/123', routes)).toBe('https://shop.test/orders/123');
  expect(reportUrl('https://shop.test/product/123?sort=new', [], undefined, ['sort'])).toBe('https://shop.test/product/123?sort=new');
});
test('patterns cannot become URLs or smuggle queries; literal regex characters are escaped', () => {
  for (const path of ['https://evil.test/', '//evil.test/', '/foo?email=secret', '/x#secret']) expect(() => normalizeRouteTemplate(path)).toThrow();
  expect(reportUrl('https://shop.test/x/y', compileRoutes(['/x.y']))).toBe('https://shop.test/x/y');
});
test('core import and invocation are safe during SSR', async () => {
  // Bun shares globals across test files, and the React SDK tests install a DOM.
  const globals = globalThis as Record<string, unknown>;
  const saved = { window: globals.window, document: globals.document };
  delete globals.window;
  delete globals.document;
  try {
    const tracker = createTracker({ domain: 'shop.test', apiHost: 'https://stats.test', routePatterns: ['/users/:id'] });
    expect((await tracker.pageview()).status).toBe('skipped');
    expect((await tracker.track('Signup')).status).toBe('skipped');
  } finally {
    for (const [key, value] of Object.entries(saved)) if (value !== undefined) globals[key] = value;
  }
});
