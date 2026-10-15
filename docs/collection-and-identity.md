# Collection, identity and storage audit

Updated 2026-10-15. This describes implemented behavior and its limits, not a claim of complete Plausible/OpenPanel parity.

## Visitor identity

The default is `cookieless`, compatible with Plausible's identification model: the server hashes a daily random salt, the configured site/host partition, the effective IP and User-Agent. Raw IP and User-Agent do not enter Redis or DuckDB. The current and previous day's salts support sessions crossing midnight; older salts are removed when the salt store is next used.

Opening several tabs or refreshing does not create another visitor when these inputs remain the same. Pageviews still increase. Different people behind the same public IP with identical User-Agents can be merged. A changed IP, User-Agent or day can create another anonymous visitor. These are limits of the default model, not reliable person identification. See [Plausible's description](https://plausible.io/data-policy).

For persistent first-party browser identity, choose **Browser anonymous ID** in the site's basic settings and configure the SDK:

```ts
const analytics = createTracker({
  domain: 'example.com',
  apiHost: 'https://stats.example.com',
  identity: 'browser',
})
```

All framework and Electron adapters share this option. An IndexedDB read/write transaction creates one random UUID per origin and tracked site. Concurrent first tabs share the same value. The value persists across reloads/days until site data is cleared. Separate profiles, devices and private sessions have separate storage. Restricted/unavailable storage falls back to cookieless identification; no new per-page random identity is invented.

The server accepts the UUID only if the site has enabled this mode, then HMACs it with the server secret, site ID and host partition. The raw UUID is removed before queueing. This is a public browser identifier, not authentication. It cannot prove a person or prevent deliberate event forgery. Different people sharing one browser profile still share a visitor. There is no account `identify()` or automatic cross-device identity. Changing the server auth secret changes these hashes.

Original Plausible scripts continue using cookieless identification even when the site permits the optional mode. The SDK must be configured explicitly; changing a server setting cannot cause an unmodified third-party script to persist a browser ID. Existing historical visitors are not rewritten or merged when switching modes.

Cross-domain collection and cross-domain identification are distinct: allowed hosts control collection. Cross-domain mode removes the server host partition for a site, but first-party storage does not automatically cross origins. No cross-domain linker is implemented.

## Before enqueueing

1. Bound the request to 64 KiB; validate event names, URLs, properties, revenue and optional UUIDs.
2. Obtain the socket IP, or the last valid `X-Forwarded-For` hop only when `TRUST_PROXY=true`. The trusted proxy must overwrite forwarding headers and block direct access to the collector. Canonicalize IPv6 and IPv4-mapped IPv6 before hashing, GeoIP and shields.
3. Drop known User-Agent bots using pinned `isbot` 5.2.2, and known referrer spam using 2,352 pinned public-domain Matomo entries. Missing browser headers or a native/Electron runtime alone are not sufficient evidence of a bot.
4. Apply optional operator-supplied bot CIDRs, per-site IP/CIDR, country, page and hostname shields, pause state and allowed-origin/page-host rules. Country rules require a local GeoIP database; unknown locations are retained. Blocked events return the compatible 202 + `X-Plausible-Dropped: 1` without queueing.
5. Resolve source precedence (`utm_source`, then `source`, then `ref`, then external referrer). Strip referrer credentials, query values and fragments. Raw page URLs are reduced to path, hostname and supported attribution fields.
6. Strip raw browser IDs and gate browser-supplied revenue by the site's setting. Generate a unique receipt ID and monotonic sequence; queue normalized dimensions and anonymous hashes only.

`BOT_IP_BLOCKLIST_PATH` accepts IPv4/IPv6 and CIDR lines (comments allowed), loaded locally at startup. Mount `TRAFFIC_FILTER_DATA_DIR` read-only in Docker. Invalid files fail startup. This is optional operator intelligence, not a bundled data-center subscription. The Matomo source and update checksum are in `apps/server/src/data/README.md`.

Plausible's hosted product also describes proprietary traffic-pattern filtering and maintained data-center intelligence. OpenPanel distinguishes known bots from weaker combined suspicion signals. Evumi does **not** claim those proprietary systems or identical detection rates, and does not blindly drop VPN or missing-header requests. References: [Plausible bot filtering](https://plausible.io/docs/bot-traffic-filtering), [OpenPanel bot code at the reviewed revision](https://github.com/Openpanel-dev/openpanel/tree/7c4d22ae4b6b20fb08eb5c94a0cd3cfebb3d32ca/apps/api/src).

## Writing and counting

The bounded BullMQ queue acknowledges HTTP only after its Redis transaction succeeds. A 202 means accepted into the queue, not committed to DuckDB. Queue unavailability/capacity/recovery failure returns 503. The analytics process is the only DuckDB writer, with one serialized connection and a shared memory budget across team catalogs.

Within a DuckDB transaction, receipt IDs prevent repeat delivery, events update sessions, and the batch commit marker is saved. Only after COMMIT does the worker advance the durable FIFO head and acknowledge the job. A crash after COMMIT but before acknowledgement replays safely. Legitimate identical pageviews/custom events have distinct receipts and remain counted. A client repeating a request after losing its HTTP response cannot be distinguished from a real repeated action in the original Plausible protocol.

Tabs share a session when the visitor identity is the same and the inactivity gap is at most 30 minutes. Midnight's previous identity bridges an active cookieless session while daily unique visitor hashes rotate. Browser-ID mode retains one visitor across days but still starts a new session after inactivity. Engagement alone cannot create a visit or alter bounce/behavior duration.

Session acquisition dimensions (source, referrer, UTM, browser/device/location) are fixed from the first event, so a later checkout retains the entry campaign. Existing active sessions load their first recorded attribution lazily. This fixes future ingestion; historical rows are not silently rewritten.

Compose Redis uses AOF `appendfsync always` and `noeviction`. External Redis durability depends on its configuration; verify AOF/replication and recovery with that provider. Redis and DuckDB require a coordinated backup boundary. AOF is not a backup. See [recovery procedure](ingest-recovery.md) and [Redis persistence](https://redis.io/docs/latest/operate/oss_and_stack/management/persistence/).

## Verification and remaining work

Tests cover concurrent first-page identity creation, browser-storage failure, site separation, server hashing, cookie-less fallback, raw-ID removal, bots/spam/CIDR, proxy address normalization, daily rotation, same-visitor tabs, real repeated pageviews, campaign attribution through restart, transaction replay, and FIFO crash recovery with real Redis/DuckDB.

Still pending: full browser/source/channel classifier parity, hosted proprietary bot intelligence, HTTP retry identifiers, cross-origin/cross-device identity, power-loss/disk-full and 24-hour load/backup tests, and real production-source count reconciliation. Do not treat a test suite or low idle memory as production replacement acceptance.
