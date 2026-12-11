# @evumi/tracker

**English** · [简体中文](README.zh-CN.md)

One analytics core with React, Next.js, TanStack Router/Start, Vue, and Electron adapters, plus a React Native / Expo entry for mobile apps. The SDK wraps the verified Plausible v3.2.1 MIT tracker and adds route templates, initialization, and duplicate-navigation suppression. Its capture implementation is statically imported; the SDK does not dynamically fetch another tracker module before the first event. Your application's bundler still determines how its JavaScript is split and loaded. The SDK leaves `window.plausible` alone, so Plausible's own script or npm SDK may run on the same page; it refuses to start only when an Evumi script tag already reports to the same server.

Do not enable both the original automatic pageview script and this SDK on the same page.

## Installation

Install the public npm package; no registry credentials are required:

```sh
npm install @evumi/tracker
# pnpm add @evumi/tracker
# yarn add @evumi/tracker
# bun add @evumi/tracker
```

If migrating from GitHub Packages, remove the old `@evumi:registry=https://npm.pkg.github.com` override from your project's `.npmrc`, or change that scope to `https://registry.npmjs.org`. Keep unrelated registry settings. The GitHub Packages mirror is still published for existing consumers; see [publishing](https://github.com/evumi/evumi/blob/main/docs/publishing.md).

For a version pinned to a self-hosted release, use `@evumi/tracker@<version>`. The site's installation guide also provides an instance-hosted `.tgz` download as a fallback.

To build locally, run `bun run build` inside `packages/tracker`, then `npm pack --ignore-scripts`. The site installation guide generates examples for your domain and framework.

## Shared configuration

Import the SDK directly as below and keep one instance. Do not add an
`import('@evumi/tracker')` loader solely to initialize analytics: if that separate
download fails, the SDK has not started and cannot retain the first event.
Static imports are safe during server rendering; browser capture starts when
the client dispatches an event. If consent requires delayed tracking, wait for
consent before dispatching or mounting the pageview adapter.

```ts
import { createTracker } from '@evumi/tracker'

export const analytics = createTracker({
  domain: 'example.com',
  apiHost: 'https://stats.example.com',
  routePatterns: ['/users/new', '/users/:id', '/products/:id/reviews'],
  outboundLinks: true,
  fileDownloads: true,
})

await analytics.pageview({ routeTemplate: '/users/:id' })
await analytics.track('Signup', { props: { plan: 'pro' } })
await analytics.track('Purchase', { revenue: { amount: 29, currency: 'USD' } })
```

`domain` is the site created in Evumi. `apiHost` is your Evumi server origin, such as `https://analytics.example.com` or `http://localhost:8787`; the SDK appends `/api/event`. It must not include a path, query, fragment or credentials. All adapters, including Electron, use this setting. Use HTTPS in production and allow this origin in CSP `connect-src`. No Evumi API key belongs in browser configuration.

`/users/123` and `/users/456` both report as `/users/:id`, while still counting two actual navigations. Static patterns take precedence. Unmatched paths are reported unchanged; IDs are never inferred from numeric or UUID-like strings.

Supported templates include `:id`, Next `[id]` / `[...slug]` / `[[...slug]]`, TanStack `$id` / `$` / `{-$id}`, and Vue `:pathMatch(.*)*`. Reports normalize parameter names to `:name`. Unsupported complex route regexes throw a configuration error.

Only UTM, `ref`, and `source` query parameters are retained by default. Add explicit query names with `includeSearchParams: ['sort']`. Hashes are excluded. Localhost tracking requires `captureOnLocalhost: true`; Plausible's `localStorage.plausible_ignore` opt-out remains supported. By default no persistent visitor ID or tracking cookie is created.

`pageview` and `track` return `{ status: 'sent' | 'skipped' | 'error' }`. `sent` means the receiver accepted the HTTP request, not that analytics storage has committed it. `onError` receives terminal failures after bounded retries (up to five minutes); framework adapters do not throw network errors into the page. SSR calls return `skipped` without accessing browser globals.

## Optional browser identity

The default is Plausible-compatible cookieless identification. To keep one anonymous visitor across reloads, tabs and days, enable **Browser anonymous ID** in site settings and set `identity: 'browser'` in the shared tracker options. React, Next, TanStack, Vue and Electron use the same implementation.

The SDK stores one first-party random UUID in IndexedDB per origin and tracked site, with transactional creation across concurrent tabs. The server hashes it per site and removes the raw ID before queueing. Unavailable storage falls back to cookieless mode. Clearing site data or using another browser profile/device creates a different ID. Shared browser profiles cannot distinguish different people; there is no cross-origin linker or logged-in-account identification. Original Plausible scripts retain their default behavior.

Browser-side revenue is accepted only when enabled in site settings. Public collector requests and anonymous IDs are not authentication.

## React

```tsx
import { EvumiProvider, EvumiPageview, useEvumi } from '@evumi/tracker/react'
import { analytics } from './analytics'

function App({ pathname, search }: { pathname: string; search: string }) {
  return <EvumiProvider tracker={analytics}>
    <EvumiPageview url={pathname + search} />
    <YourRoutes />
  </EvumiProvider>
}
// In a descendant: const analytics = useEvumi(); analytics.track('Signup')
```

Pass the state from your router. The adapter does not patch History API. Pageviews follow Plausible's SPA rule: one is sent when the pathname changes, so query or hash changes, repeated notifications and React StrictMode effect replays are coalesced, while A→B→A navigations and repeated custom events remain separate. Changing props alone does not send another pageview. `navigationId` is deprecated and ignored. As in Plausible, the first pageview of a hidden or prerendered page waits until it is shown, and a page restored from the back/forward cache sends a pageview again.

## Next.js App Router

```tsx
// app/analytics.tsx
'use client'
import { createTracker } from '@evumi/tracker'
import { EvumiNext } from '@evumi/tracker/nextjs'
const tracker = createTracker({
  domain: 'example.com', apiHost: 'https://stats.example.com',
  routePatterns: ['/products/[id]', '/users/[id]'],
})
export default function Analytics() { return <EvumiNext tracker={tracker} /> }
// Mount <Analytics /> once inside the body in app/layout.tsx.
```

`usePathname()` returns the actual path, not a file route template. Configure `routePatterns` or pass `routeTemplate` explicitly. The adapter includes a Suspense boundary. Rewrites require an explicit mapping too.

## Next.js Pages Router

```tsx
// pages/_app.tsx
import { EvumiNextPages } from '@evumi/tracker/nextjs/pages'
import { analytics } from '../analytics'
export default function App({ Component, pageProps }) {
  return <><EvumiNextPages tracker={analytics} /><Component {...pageProps} /></>
}
```

Uses `router.pathname`, such as `/products/[id]`, after `isReady`. Use the adapter for your routing architecture; do not mount both on the same page.

## TanStack Router / Start

```tsx
import { EvumiTanStack } from '@evumi/tracker/tanstack'
import { Outlet } from '@tanstack/react-router'
import { analytics } from './analytics'
// In the root route component, below RouterProvider:
export function Root() { return <><EvumiTanStack tracker={analytics} /><Outlet /></> }
```

After a successful navigation, the adapter reads the deepest match's `fullPath` and normalizes `/users/$id` to `/users/:id`. Preloads, pending navigations, and failed navigations are not counted.

## Vue 3 / Vue Router

```ts
import { createEvumiPlugin } from '@evumi/tracker/vue'
import { analytics } from './analytics'
app.use(router)
app.use(createEvumiPlugin({ tracker: analytics, router }))
app.mount('#app')
```

Successful navigation uses the deepest matched record's `path`; the first pageview waits for the initial route. Cancelled and failed navigations are ignored. `useEvumi()` sends events inside components. For manual wiring, `installVueRouter(analytics, router)` returns an unsubscribe function. Unmounting the app removes the router listener; upstream engagement listeners live for the page lifetime.

## Electron renderer

```ts
// src/analytics.ts — renderer only, not main/preload.
import { createElectronTracker } from '@evumi/tracker/electron'
export const analytics = createElectronTracker({
  domain: 'desktop.example.com', // Create this site in Evumi first.
  apiHost: 'https://stats.example.com',
  routePatterns: ['/projects/:id'],
})
```

For a plain Hash router:

```ts
import { installElectronHashRouter } from '@evumi/tracker/electron'
import { analytics } from './analytics'
const stop = installElectronHashRouter(analytics)
window.addEventListener('beforeunload', stop, { once: true })

// Call from the successful business action, not during initialization.
export function onProjectCreated() {
  void analytics.track('Project created', { props: { plan: 'pro' } })
}
```

For React, TanStack, or Vue desktop apps, pass this `analytics` instance to that framework's adapter and omit the Hash listener. Manual navigation can call `analytics.pageview({ url: '/projects/123' })`. Windows without a router can pass application paths such as `/settings`.

| Renderer URL | Reported URL with the pattern above |
| --- | --- |
| `file:///Users/alice/app/index.html` | `https://desktop.example.com/` |
| `file:///…/index.html#/projects/123` | `https://desktop.example.com/projects/:id` |
| `app://renderer/projects/123` | `https://desktop.example.com/projects/:id` |
| `http://localhost:5173/#/projects/123` | `https://desktop.example.com/projects/:id` |

`#/` and `#!/` are recognized by default; disable them with `hashRouting: false`. File paths, file-URL query parameters, and referrers are not automatically sent. Route queries use the shared allowlist. Explicit properties, URLs, and event names remain the integrator's responsibility; avoid local directories and identity data.

Each renderer window initializes separately, using the server's anonymous session rules without adding a permanent device identifier. Local renderer traffic, including development traffic, is enabled; mount conditionally by environment if needed. Automatic outbound-link, download, and form capture are disabled. Main-process calls return `skipped`; there is no main-process Node SDK or persistent offline queue.

No Electron dependency, preload bridge, or IPC is required. Keep `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`, and default `webSecurity`. Add your Evumi HTTPS origin to CSP `connect-src`. Public event CORS supports `file://` renderers without disabling security. See [Electron security](https://www.electronjs.org/docs/latest/tutorial/security).

## React Native / Expo

```ts
// src/analytics.ts
import AsyncStorage from '@react-native-async-storage/async-storage'
import { createMobileTracker } from '@evumi/tracker/react-native'

export const analytics = createMobileTracker({
  domain: 'app.example.com', // Create this site in Evumi first.
  apiHost: 'https://stats.example.com',
  appVersion: '2.3.1',
  storage: AsyncStorage,
  // identity: 'install', // with "Browser anonymous ID" enabled for the site
})
```

Mount one screen integration:

```tsx
// Expo Router, in app/_layout.tsx: /orders/981 reports as /orders/:id
useExpoRouterScreens(analytics, usePathname(), useSegments())

// React Navigation: routes report by name; route params are not sent
const screens = trackReactNavigation(analytics, navigationRef)
<NavigationContainer ref={navigationRef} onReady={screens.onReady} onStateChange={screens.onStateChange} />

// Any other router
void analytics.trackScreen('/orders/981', { routeTemplate: '/orders/:id' })
void analytics.track('Purchase', { revenue: { amount: '49.90', currency: 'USD' } })
```

This entry does not load the browser tracker. A screen is sent as a pageview for `app://<site domain>/<screen path>` with the User-Agent `EvumiApp/<appVersion> (iPhone; iOS 17.4; Mobile)`, which Evumi reports as **Mobile App** with the app version, OS and phone or tablet. No device model, advertising identifier or location permission is used.

- **Identity.** Cookieless identification changes when a phone changes network. `identity: 'install'` keeps one random UUID per installation in `storage`; it also needs the site's Browser anonymous ID mode. Without storage the SDK stays cookieless.
- **Consent.** Create with `enabled: false`, then `await analytics.setEnabled(true)`. Disabling drops buffered events and deletes the stored ID.
- **Engagement.** `AppState` drives time on screen; returning to the foreground after 30 minutes reports the current screen again.
- **Delivery.** The same retry rules as the browser: receipt IDs, 64 events / 256 KB / five minutes, persisted through `storage` so the next launch can finish a delivery. Longer offline periods lose events. `analytics.flush()` retries now.

`appVersion`, `hostname`, `routePatterns`, `includeSearchParams`, `deviceType`, `userAgent`, `randomUUID`, `fetch` and `onError` are optional. Hermes has no `crypto.randomUUID`; pass `randomUUID` from `expo-crypto` for a cryptographic source. Swift, Kotlin and Flutter apps send the same request directly; the [mobile guide](https://github.com/evumi/evumi/blob/main/docs-site/guides/mobile.mdx) specifies it.

Not run on a device or simulator in this repository: the entry is covered by unit tests against injected React Native APIs and by tests that post its events to the collector.

## Package boundaries

Core imports do not pull in React, Vue, or Next. Frameworks are optional peer dependencies. The browser runtime loads on demand and is shared once per page; adapters do not register duplicate tracker instances. Conflicting configurations on the same page return an error.

References: [Next.js usePathname](https://nextjs.org/docs/app/api-reference/functions/use-pathname), [TanStack RouteMatch](https://tanstack.com/router/latest/docs/framework/react/api/router/RouteMatchType), [Vue Router afterEach](https://router.vuejs.org/guide/advanced/navigation-guards.html#Global-After-Hooks).

## Transient delivery failures

Hosted scripts and the SDK share a bounded retry transport. Pending events use per-event UUIDs and a first-party `sessionStorage` buffer (64 events / 256 KB / five minutes); this does not create a persistent visitor ID. Network errors, timeouts, 408, 429 and 5xx retry with backoff. Reloads can resume delivery; closing the tab or clearing storage can still lose events. Storage denial falls back to memory. Do not call `track()` again to retry a pending event.

Upgrade the Evumi collector and analytics service before the SDK; older servers and third-party Plausible endpoints cannot guarantee retry deduplication. Successful HTTP acceptance follows Redis enqueue, and DuckDB deduplicates receipt IDs transactionally. See [delivery guarantees and limits](../../docs/delivery-retries.md).
