# Changelog

Versioned entries below are used verbatim in GitHub Releases. The application and
tracker share a release version; Docker and npm artifacts are recorded in each
release manifest. See [publishing](docs/publishing.md) for the tag workflow.

## [0.1.0] - 2026-10-15

First private Evumi development release. This version is not yet validated as a
complete production replacement for Plausible.

### Added

- Docker deployment with SQLite control data, BullMQ queues and bounded,
  team-isolated DuckDB analytics; externally supplied Redis and local SQLite files.
- Plausible-compatible collection and original tracker scripts, bot and spam
  filtering, domain/country/IP shields, and receipt-level transaction deduplication.
- Cookieless visitor identity by default, with optional first-party browser IDs
  shared across tabs; session attribution survives subsequent pageviews and restarts.
- Analytics overview, filters, comparisons, maps, goals, properties, funnels,
  journeys, realtime activity, and detailed page/event/session reports.
- Plausible CSV/CE migration and Google Analytics 4 OAuth import workflows;
  Google Search Console connection and SEO reports.
- `@evumi/tracker` with JavaScript, React, Next.js App/Pages, TanStack Router/Start,
  Vue and Electron entrypoints, plus dynamic route templates such as `/users/:id`.
- Read-only MCP with Better Auth browser OAuth, selected-site grants and revocation.
- Site-specific AI integration skill, downloadable in site settings, with SDK
  setup, collection verification and MCP query guidance.
- English and Chinese documentation, Evumi animal branding, and a version footer
  linked to this release.

### Fixed

- Management CORS and tenant checks remain separate from public collection.
- Bot/spam events are dropped before queueing; raw IP, user-agent and browser ID
  values are excluded from queued analytics receipts.
- Site settings retain focus and success feedback after saving.

### Distribution

- Private Docker image: `ghcr.io/evumi/evumi:0.1.0` (Linux amd64 and arm64).
- Private GitHub npm package: `@evumi/tracker@0.1.0`.
- Release assets: tracker tarball and SHA-256, image/package manifest, and a Compose
  image override pinned to the published image digest.

### Known limits

- Live Google OAuth/GA4/Search Console reconciliation, complete Plausible API and
  configuration parity, and production load/recovery acceptance remain pending.
- External MCP client interoperability still needs a real client authorization;
  protocol and permission tests do not prove every client's compatibility.
- Cookieless mode can merge visitors on a shared network with identical browser
  information. Browser IDs identify browser storage, not people or devices across origins.
