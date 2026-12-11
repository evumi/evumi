# Reliable event delivery

Evumi's hosted scripts and npm SDK use the same delivery overlay; the checksummed Plausible capture sources stay unchanged. Deploy the matching collector and analytics release **before** upgrading npm consumers. These retry guarantees require the updated Evumi collector; a third-party Plausible endpoint or older Evumi server does not deduplicate this protocol.

- Snapshot every event (including engagement) with a random `evumi_event_id`. Send the same ID on each attempt. This is a per-event receipt ID, not a persistent visitor ID.
- Keep a FIFO buffer in first-party `sessionStorage`, scoped to collector URL and site. Limit it to 64 events / 256 KB and five minutes. Reloads and same-origin navigation can resume the buffer; blocked/full storage falls back to memory. Clearing storage, closing the tab, leaving for another origin without returning, blocked JavaScript, or exceeding the limits can still lose events. Respect `plausible_ignore` when retrying.
- Send each event as soon as it is captured, like Plausible (at most eight requests in flight per collector and site), so a slow response cannot hold later events until the visitor leaves. After a failure, only the oldest buffered event is retried until the collector acknowledges again; later events, including engagement, wait behind it rather than overtaking a retried pageview.
- When the page is hidden or left (`visibilitychange`, `pagehide`), send every buffered event that has not started with `navigator.sendBeacon`, once. Requests already started use `fetch` with `keepalive` and also outlive the page. A beacon has no readable response, so a 500/503 cannot be distinguished from success: beaconed events stay buffered, keep retrying while the page remains, are beaconed again on each later departure, and are sent again by the next Evumi page in the same tab. The collector deduplicates them by `evumi_event_id`.
- Retry network errors, eight-second request timeouts, 408, 429 and 5xx with jittered exponential backoff, capped around 30 seconds. Respect a longer `Retry-After` without extending the five-minute lifetime. Other 4xx responses are terminal. Do not retry by calling `track()` again: that creates a different event.
- Report `evumi_qt` as elapsed queue milliseconds (0–300000). The collector subtracts it from its receive clock; it does not trust an arbitrary client wall-clock timestamp. This estimates occurrence time, subject to network transit and reload clock changes. Late events reconcile session entry, exit and first-touch attribution without rewriting unrelated history.
- Hash the ID with the resolved site ID. DuckDB commits events and sessions atomically and deduplicates that stable ID across retries and restarts. Identical legitimate events have different IDs and remain separate. Raw IP and User-Agent never enter the buffer's server receipts.
- A normal, unfiltered HTTP 202 means the Redis enqueue completed; it does not mean DuckDB has committed. Redis must retain AOF `appendfsync always` and `noeviction`. A queue/storage failure must return an error, never a successful acknowledgement.

The SDK promise resolves after a terminal response or expiry (up to five minutes); `onError` receives terminal delivery failures. A later page's replay cannot invoke callbacks belonging to a destroyed document. This is bounded recovery from transient failures, not guaranteed delivery or an archival event log.

### Mobile apps

`@evumi/tracker/react-native` runs the same overlay (`createDelivery`) with a different environment: the buffer is persisted through the app's storage (AsyncStorage) instead of `sessionStorage`, so it survives the app being closed and is resumed by the first event of the next launch; there is no beacon, since an app has no page unload; returning to the foreground wakes the queue. The limits are unchanged (64 events / 256 KB / five minutes), because the five minutes are the collector's `evumi_qt` bound and half the window in which analytics deduplicates a receipt. An app that stays offline longer loses those events rather than recording them at the wrong time. Withdrawing consent (`setEnabled(false)`) cancels and deletes the buffer.

### Fault verification

Use a disposable validation site. Interrupt collector access, generate a pageview and engagement, restore it within five minutes, then verify persisted IDs/counts and the original time bucket. Also test a lost HTTP response after enqueue, reload while offline, 429 with Retry-After, rejected 400, midnight, and a delayed pageview arriving behind a newer page. The same ID must count once; two identical events with distinct IDs must count twice. Never infer recovery from a 202 alone.

Monitor intake 5xx, app OOM/restart counters, Redis memory/AOF errors, queue age/failed/blocked counts, analytics readiness and disk space. A higher app memory cap prevents one known failure but does not replace the delivery protocol or capacity planning. See [queue recovery](ingest-recovery.md) for retained server-side jobs.

### Cloudflare gateway

Use [`deploy/cloudflare-gateway/worker.ts`](../deploy/cloudflare-gateway/worker.ts)
when Cloudflare Workers proxies the collector. The Worker registers event
forwarding with `ctx.waitUntil()` before awaiting the body or origin. Once the
complete body has arrived (at most 64,000 bytes, matching the collector), the
origin receives an independent buffered request, with a 25-second timeout.
Cloudflare permits up to 30 seconds of continued work after a client disconnect.
The original origin response is still awaited and returned; the gateway never
returns an early 202 or retries with a new event identity.

Use the example Wrangler configuration, set your existing custom domain and
`ORIGIN_URL`, and retain `ORIGIN_SECRET` as a Worker secret. The origin must reject
requests without that secret and use `x-evumi-client-ip` from this gateway only.
Caller-supplied alternative IP headers are removed. Do not expose an unprotected
origin or accept the custom header directly from the Internet. The one exception is
the calls a hosting panel makes through its own ingress, which carry their own proof:
discovery (`/.well-known/evumi`, OAuth metadata), the OAuth token and revocation
endpoints, and bearer-authenticated `/api/sdk/v1` grant, site and report calls.

Only collection requests emit `gateway_intake` logs: `received`, `forwarding`,
and `completed`. Join their `requestId` to the application's intake log. The
gateway sets `X-Request-ID` from its edge Ray ID (or a generated UUID); ensure the
authenticated origin proxy preserves it. Cloudflare assigns a different Ray ID
to the origin subrequest, so directly joining both `cf-ray` headers will fail.
The final status distinguishes origin acceptance, deliberate drops and failures.
`received` without `forwarding` can indicate an incomplete upload; `forwarding`
without a matching application receipt still needs origin/log investigation.
Disable automatic invocation logs and traces as in the example: do not log
requests, IPs, User-Agents, credentials, page URLs, event payloads or error objects.
Log retention is bounded by the Cloudflare plan; absence of an old log is not
proof that a request never arrived.

These guarantees start after the gateway receives a complete event. They cannot
recover a script that never loaded or bytes the browser never uploaded, and
they do not change cookieless visitor identity. Requests from a changed public
IP can produce another anonymous visitor even when their browser is unchanged.
