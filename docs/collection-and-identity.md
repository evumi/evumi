# Collection, identity and storage audit

Updated 2026-10-15. This describes implemented behavior and its limits, not a claim of complete Plausible/OpenPanel parity.

## Visitor identity

The default is `cookieless`, compatible with Plausible's identification model: the server hashes a daily random salt, the configured site/root-domain partition, the effective IP and User-Agent. Like Plausible's `root_domain`, the partition is the registrable domain (public suffix list, private suffixes such as `github.io` included), so `example.com` and `docs.example.com` share one visitor; another registrable domain stays separate unless cross-domain identification is enabled. Raw IP and User-Agent do not enter Redis or DuckDB. The current and previous day's salts support sessions crossing midnight; older salts are removed when the salt store is next used.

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

Cross-domain collection and cross-domain identification are distinct: allowed hosts control collection. Cross-domain mode removes the server root-domain partition for a site, but first-party storage does not automatically cross origins. No cross-domain linker is implemented.

## Before enqueueing

1. Bound the request to 64 KiB; validate event names, URLs, properties, revenue and optional UUIDs.
2. Obtain the visitor address in Plausible CE's `RemoteIP` order: `X-Plausible-IP`, `CF-Connecting-IP`, `B-Forwarded-For`, the first `X-Forwarded-For` entry, `Forwarded: for=`, then the socket. Ports and IPv6 brackets are stripped. Like Plausible, collection trusts these headers without `TRUST_PROXY`, so a proxy, CDN or first-party `/api/event` rewrite never collapses visitors into its own address; a client can forge its own address, as it can against Plausible. `TRUST_PROXY` still governs authentication rate limits, where only the last hop of a trusted proxy is used. With `TRUSTED_PROXIES` set (IPs, CIDRs, `loopback`, `private`, `cloudflare`), headers count only when the socket peer is listed: then `X-Berth-Client-IP` (with `GEO_HEADERS=berth`), the first unlisted `X-Forwarded-For` hop from the right, the same for `Forwarded`, the farthest listed hop, and the peer. The walk stops at a listed hop in Cloudflare's published ranges (the peer included) and takes Cloudflare's `CF-Connecting-IP`, which a Worker cannot override, since any Cloudflare customer's Worker connects from those ranges and writes its own chain; only then are `cloudflare` location headers read. `X-Plausible-IP` and `B-Forwarded-For` are ignored, because Cloudflare and nginx pass a client-sent value through. The same walk over `X-Forwarded-For` replaces `TRUST_PROXY` for rate limits. See [geolocation](geolocation.md). Canonicalize IPv6 and IPv4-mapped IPv6 before hashing, GeoIP and shields; an IPv6 zone ID (`fe80::1%eth0`) is not an address and is skipped like any invalid value.
3. Classify bots with the rule Plausible CE v3.2.1 uses: Matomo device-detector 6.3.2 `bots.yml` patterns plus Headless Chrome, with UAInspector's matching rules (see `apps/server/src/data/README.md`). Bare curl or HTTP-library User-Agents are not bots under this rule. Pinned `isbot` 5.2.2 no longer decides; events only it would drop are counted and listed with the `isbot only` detector in Bot traffic for comparison. Some Matomo patterns backtrack super-linearly on hostile input, so the rules run in one separate classifier process, never on the collector's event loop, and only for events that a site would accept. The process is killed and restarted when one classification exceeds 200 ms (`UA_CLASSIFIER_TIMEOUT_MS`; Plausible also stops User-Agent parsing after 200 ms). A User-Agent longer than 1,024 characters, a timeout, a wait longer than 250 ms or an unavailable process leaves the event **unclassified**: it is counted as a human visit, gets no bot diagnostic, and increments `uaClassifier` in `/health/ready`. It is never recorded as a confirmed bot. For one minute after a timeout, the length limit drops to 256 characters. Results are cached by a SHA-256 digest of the User-Agent, in memory only. Then discard known referrer spam using 2,352 pinned public-domain Matomo entries. Missing browser headers or a native/Electron runtime alone are not sufficient evidence of a bot.
4. When the site enables **Exclude data center and VPN networks** (Settings → IP addresses, off by default), drop addresses in the bundled X4BNet ASN list of data centers and VPN providers, excluding iCloud Private Relay egress, as hosted Plausible drops `dc_ip` addresses. Then classify optional operator-supplied bot CIDRs and apply per-site IP/CIDR, country, page and hostname shields, pause state and allowed-origin/page-host rules. Country rules require a local GeoIP database; unknown locations are retained. Manual shields and spam discard events before either queue. Eligible known bots go to separate diagnostic queues and return 202 + `X-Plausible-Dropped: 1`: excluded from human metrics, with best-effort diagnostic capture.
5. Resolve source precedence (`utm_source`, then `source`, then `ref`, then external referrer). Strip referrer credentials, query values and fragments. Raw page URLs are reduced to path, hostname and supported attribution fields.
6. Strip raw browser IDs and gate browser-supplied revenue by the site's setting. Generate a unique receipt ID and monotonic sequence; queue normalized dimensions and anonymous hashes only.

`BOT_IP_BLOCKLIST_PATH` accepts IPv4/IPv6 and CIDR lines (comments allowed), loaded locally at startup. Mount `TRAFFIC_FILTER_DATA_DIR` read-only in Docker. Invalid files fail startup. Data-center drops are recorded in Bot traffic as "Data center network"; sources, licenses and the update script are in `apps/server/src/data/README.md`. Because the list is ASN-based it also drops commercial VPN exits; compare that diagnostic with the gap against Plausible before tuning. The Matomo source and update checksum are in `apps/server/src/data/README.md`.

`UA_CLASSIFIER_TIMEOUT_MS` is forwarded to the app by the standard Compose file. It limits an in-flight classification, not process startup: a child that never becomes ready is killed after 10 seconds, while individual waiting events still fall back after 250 ms. Unexpected exits, spawn/IPC failures and startup failures impose a one-second restart delay, including when the queue was empty. A classification timeout replaces the child immediately and activates the length guard. Closing the classifier cancels delayed restarts and resolves its pending events.

Plausible's hosted product also describes proprietary traffic-pattern filtering and maintained data-center intelligence. OpenPanel distinguishes known bots from weaker combined suspicion signals. Evumi does **not** claim those proprietary systems or identical detection rates. It drops data-center and VPN-provider networks from a public list, never requests merely for missing headers. References: [Plausible bot filtering](https://plausible.io/docs/bot-traffic-filtering), [OpenPanel bot code at the reviewed revision](https://github.com/Openpanel-dev/openpanel/tree/7c4d22ae4b6b20fb08eb5c94a0cd3cfebb3d32ca/apps/api/src).

## Intake diagnostics

Each `/api/event` request writes one JSON log line: `requestId` (the proxy's `X-Request-ID`, e.g. nginx `proxy_set_header X-Request-ID $request_id`), Cloudflare `ray`, HTTP `status`, `outcome`, event `name`, the receipt IDs that were enqueued and the duration. `outcome` is `enqueued`, a sorted list of drop reasons (`spam_referrer`, `unknown_site`, `paused`, `excluded`, `host_not_allowed`, `bot`, `blocked_network`, `datacenter`), or a rejection (`invalid`, `too_large`, `busy`, `error`). Receipt IDs are the event IDs stored in analytics, so persistence can be checked per request. The log never contains IP addresses, User-Agents, URLs, referrers or properties, and the reason is not exposed to the client beyond `X-Plausible-Dropped`. Set `INTAKE_DIAGNOSTICS=false` to disable it. Requests that never reach the app (blocked at the edge, or never sent by the browser) do not appear; use the edge's own logs by Ray ID.

## Separate bot diagnostics

Open **More → Bot traffic** (机器人流量) for site-scoped date filtering, search and pagination. Rows group by bot, category, host, path and event, with counts and last-seen time. The shared date presets retain their existing semantics: Last 28 days excludes today; select Today for new test traffic. Queries expose at most the last 30 days. Expired rows are deleted on the next bot batch for that team, so inactive teams may retain older rows on disk until another write.

Each team has its own `evumi-bots-v1` queue and a `bot_events` table in its existing team database. The detector is stored in a separate `bot_event_detectors` table so an analytics service rolled back to an earlier release can still insert bot rows. Queue messages written by an earlier collector carry no detector; they are accepted and shown as "Detector not recorded". Records contain a receipt ID, site/team scope, timestamp, normalized bot label/category, hostname, path and event name. They contain no visitor hashes, raw IP, User-Agent, properties or revenue and never update human events/sessions/goals. Replaying a receipt does not double count it. The original tracker receives the dropped header because it did not generate a human event; this response is **not** a durable acknowledgement of bot capture.

The diagnostic producer admits at most 64 concurrent capture calls per app, coalesces for up to one second into batches of at most 16 KiB, and permits eight pending batches per team. A soft global admission check stops new diagnostics at 128 pending batches or 50% of configured Redis maxmemory. Concurrent producers can cross this soft threshold; it is not a reserved memory partition. Redis must still have a real maxmemory/noeviction configuration. Overflow or unavailable Redis may omit bot diagnostics without blocking human requests.

One bot worker waits while normal ingestion has pending batches. Its writes also yield to already queued human writes/reports at the sole DuckDB owner. This provides lower priority, not zero shared-resource cost or guaranteed diagnostic completion under continuous saturation. Bot batches older than 30 days may expire. See [queue operations](ingest-recovery.md) for independent status and recovery.

## Writing and counting

For normal valid events (202 without the dropped header), the bounded BullMQ queue acknowledges HTTP only after its Redis transaction succeeds. A 202 means accepted into the queue, not committed to DuckDB. Queue unavailability/capacity/recovery failure returns 503. The analytics process is the only DuckDB writer, with one serialized connection and a shared memory budget across team catalogs.

Within a DuckDB transaction, receipt IDs prevent repeat delivery, events update sessions, and the batch commit marker is saved. Only after COMMIT does the worker advance the durable FIFO head and acknowledge the job. A crash after COMMIT but before acknowledgement replays safely. Legitimate identical pageviews/custom events have distinct receipts and remain counted. A client repeating a request after losing its HTTP response cannot be distinguished from a real repeated action in the original Plausible protocol.

Tabs share a session when the visitor identity is the same and the inactivity gap is at most 30 minutes. Midnight's previous identity bridges an active cookieless session while daily unique visitor hashes rotate. Browser-ID mode retains one visitor across days but still starts a new session after inactivity. Engagement alone cannot create a visit or alter bounce/behavior duration.

Session acquisition dimensions (source, referrer, UTM, browser/device/location) are fixed from the first event, so a later checkout retains the entry campaign. Existing active sessions load their first recorded attribution lazily. This fixes future ingestion; historical rows are not silently rewritten.

Compose Redis uses AOF `appendfsync always` and `noeviction`. External Redis durability depends on its configuration; verify AOF/replication and recovery with that provider. Redis and DuckDB require a coordinated backup boundary. AOF is not a backup. See [recovery procedure](ingest-recovery.md) and [Redis persistence](https://redis.io/docs/latest/operate/oss_and_stack/management/persistence/).

## Verification and remaining work

Tests cover concurrent first-page identity creation, browser-storage failure, site separation, server hashing, cookie-less fallback, raw-ID removal, bots/spam/CIDR, proxy address normalization, daily rotation, same-visitor tabs, real repeated pageviews, campaign attribution through restart, transaction replay, and FIFO crash recovery with real Redis/DuckDB.

Still pending: full browser/source/channel classifier parity, hosted proprietary bot intelligence, cross-origin/cross-device identity, power-loss/disk-full and 24-hour load/backup tests, and real production-source count reconciliation. Do not treat a test suite or low idle memory as production replacement acceptance.

## Bounded delivery recovery

Evumi transport now adds per-event retry identities and a five-minute sessionStorage outbox. These are not visitor identities. See [delivery retries](delivery-retries.md) for acknowledgement, expiry, upgrade ordering and timestamp limitations. Legacy clients retain their existing behavior.
