# Team notifications and AI configuration

Team owners and administrators can configure notifications at
`/teams/:teamId/settings/notifications`. Channels, Rules and Delivery history
share the same services as MCP. Saving a channel does not send anything; rules
start as drafts. Use a separate test or preview/send action, or explicitly enable
a schedule. The Agents and MCP section shows team grants and can revoke them.

## Connect a channel

| Provider | Required | Optional |
| --- | --- | --- |
| Telegram (TG) | Bot token, numeric chat ID or public `@channel` | HTTPS server override (defaults to `https://api.telegram.org`), positive topic/thread ID |
| Feishu | Custom bot webhook at `https://open.feishu.cn/open-apis/bot/v2/hook/...` | Signing secret |
| Bark | Device key | HTTPS server override (defaults to `https://api.day.app`), group |
| Webhook | Public HTTPS endpoint, Standard Webhooks signing key | Bearer credential |
| Honk | Bot token from the Honk app | HTTPS gateway override (defaults to `https://honk.evumi.dev`), end-to-end encryption key (32-byte base64) |
| Email | Recipient address | — (uses the deployment's `RESEND_API_KEY` and `EMAIL_FROM`) |

Telegram defaults to `https://api.telegram.org`; its prefilled server URL is editable
under More options. Changing the endpoint requires re-entering the bot token.
Feishu webhook URLs are unique to each bot and must be copied in full. Generic
webhooks require your own receiver URL and signing key; neither has a shared
default. Optional topic IDs, groups, Feishu signing secrets and Bearer credentials
remain unset until configured.

Create a Telegram bot with BotFather and add it to the destination chat. For
Feishu, use a custom group bot and copy its webhook and signing configuration.
For Bark, copy the push Key from the app's home-screen URL: the `YOUR_KEY` in
`https://api.day.app/YOUR_KEY/message`. This is the `device_key` used for pushing;
the **Device Token** in device information is used for device registration and
must not be entered as a push Key. The server origin is stored with the
credential; changing it requires re-entering the device key. Webhook signing keys
use `whsec_`
followed by a base64-encoded 32-byte secret. Only HTTPS port 443 is supported.
Private network, loopback, metadata and reserved destinations are blocked;
redirects are not followed. There is no team-controlled private-network override.

Email channels require the deployment's `RESEND_API_KEY` and `EMAIL_FROM`.
Each channel has one encrypted recipient, shown masked (`o***@example.com`).
Instance administrators control email channels per team (default 3; archived
channels do not count). Lowering the cap blocks creation/reactivation beyond it;
setting 0 also stops existing channels from sending, including tests.
An additional per-team daily cap defaults to 20 send attempts, including tests
and retries, resetting at 00:00 UTC. Notification emails also consume the shared
per-recipient allowance used by sign-in, verification and invitation mail.
Disabled or exhausted deliveries are skipped before calling Resend and do not
consume more quota. Each delivery uses a stable Resend idempotency key within
the report's bounded lifetime. Quotas count attempts rather than read receipts.

For Honk, create a bot in the Honk app and paste its token (`<bot id>:<secret>`).
By default Evumi posts to `https://honk.evumi.dev`; override **Honk gateway URL** under **More options** for a self-hosted gateway. The token travels in the gateway URL path, so changing the gateway requires
re-entering it. If the bot has end-to-end encryption turned on in the Honk app, paste its 32-byte base64 encryption key under **More options** as well: Evumi delivers through `@evumi/honk` over its pinned public-only transport and seals the title, body, card HTML, and report URL with AES-256-GCM before leaving Evumi, so the gateway only sees routing metadata and ciphertext. Reports arrive as cards that follow the email layout: lead metric,
an inline SVG visitor trend with a one-line range and peak caption, supporting metrics, and (Trend) source/page rankings;
alerts show the condition, a triggered/recovered badge and each site's value.
Colors follow the app's light/dark theme. Cards stay under Honk's 32 KB / 4 KB
(zlib) limits by dropping later charts, rankings and scope first, then falling back
to the plain-text body. A retried delivery reuses its message id, so Honk replaces
rather than duplicates it; triggered alerts are sent as time-sensitive. Honk
apps draw inline SVG from evumi/honk#25; older builds show the card without its
charts, and each chart has an accessible title. The design
preview is `docs/design/honk-card-preview.html`
(`bun scripts/honk-card-preview.ts > docs/design/honk-card-preview.html`).

Select the sites whose reports may use the channel. A rule's sites must be a
subset of every selected channel's sites. Credentials are encrypted with
`TOKEN_ENCRYPTION_KEY` and bound to the team, provider and credential ID. Reading
configuration never returns plaintext tokens, secret URLs or signing keys.
Blank secret fields on edit retain the existing value; optional values have an
explicit clear control. Changing credentials invalidates older queued deliveries.

Channel tests contain no analytics data and can test a paused channel. A queued
result means work was persisted, not that the provider accepted it. Check Delivery
history for the outcome. `accepted` means provider acceptance, never read receipt.

Bark's on-device history is separate from Evumi's delivery history. Evumi omits
`isArchive` and `ttl`, so Bark follows the app's history-saving setting without
an Evumi-imposed expiry. In manual requests, `isArchive: "1"` requests history
storage, while `ttl: 600` deletes an archived message after ten minutes. Check
the app's saving setting and selected group if a received message is missing.
If saving is enabled but history still fails, Bark's
[official FAQ](https://bark.day.app/#/faq) recommends restarting the device because
its notification service extension may not have run.

## Rules, previews and schedules

- Daily summaries cover the previous completed calendar day in each site's
  timezone. Weekly summaries cover the previous seven completed days. Each site
  has its own values, comparisons and top sources/pages; unique visitors are
  never summed as deduplicated people across sites.
- Daily and weekly reports use the three layouts from the standalone design
  preview: **Overview** pairs a lead metric with a line chart and supporting
  metrics below; **Trend summary** puts the larger line chart first, followed by
  metrics and source/page rankings; **Multiple sites** shows each site's identity,
  metrics and small line chart independently. New reports default to all six
  overview metrics; existing selections remain unchanged.
  Every template queries real hourly (daily) or daily (weekly) visitor buckets.
  Buckets are never added up as period unique visitors. Charts are generated as
  inline PNG attachments referenced by content ID, with no public image hosting
  or external chart service. Email includes readable HTML and plain text; clients
  that block images still show metrics. Links open existing dashboards/settings.
  Rules saved before templates existed use Overview.
- Threshold alerts compare an absolute metric with an above/below threshold.
  Change alerts compare the same metric with the preceding equal window.
  Bounce-rate change is measured in percentage points. A zero baseline has no
  percentage change and defers a change alert.
- Event alerts require an event-name filter or saved goal IDs. They aggregate
  committed data, not individual incoming requests. Saved goal IDs belong to one
  site, so a goal-ID rule must select exactly that site.
- Anomaly alerts (`kind: "anomaly"`) tell you when traffic is unusually high or
  low for this time, with no threshold to tune. **Method:** the most recent
  complete window (an hour or a day, per rule) is compared with the same slot of
  the previous weeks: the same hour of the week (previous 5 weeks) or the same
  weekday (previous 8 weeks), taken in the site's timezone by local calendar
  arithmetic. The expected value is the median of those slots and the spread is
  `max(1.4826 x MAD, sqrt(expected), 10% of expected, 1)`. A window is anomalous
  only when it is outside `expected +/- max(z x spread, relative x expected,
  absolute)`. Sensitivity presets (hourly traffic; daily floors in parentheses):
  low `z=5`, 50%, 20 (60); medium `z=4`, 35%, 10 (30); high `z=3`, 25%, 5 (15).
  Goal conversions use lower count floors (hourly 5/3/2, daily 10/5/3). Direction
  is spike, drop or both. Metrics are visitors, pageviews, or conversions
  (`metric: "events"` with a saved goal or event filter).
  **Guards:** a window is judged only when it ended at least five minutes ago
  and at least three same-slot weeks exist after the site's first recorded
  traffic; otherwise the rule is `learning` (shown in the rule list and form) and
  sends nothing. If the expected value is below the minimum expected volume
  (`minVisitors`, default 10) the slot is `low_volume` and skipped. Hours that do
  not happen exactly once locally (a DST gap or the repeated fall-back hour) are
  never judged and are dropped from the baseline. Like the other alert rules it
  reads native events only (imported history is not included). **Cost:** one
  bounded hourly or daily series query per selected site, 5 weeks of hours (about
  850 buckets) or 8 weeks of days, through the same authorized query service.
  **Delivery:** an ongoing anomaly alerts once, regardless of cooldown or how many
  evaluations still see it. The episode ends when the window is back within the
  expected range, which sends a single recovered message when recovery is on;
  while a site is learning, quiet or unavailable the alert state is held, never
  recovered. Every message states the observed value, expected range, baseline
  period and sensitivity in one sentence, in the rule's language.
- Rules use validated Stats v2 filter tuples. For example,
  `["is","visit:country",["CN"]]` or `["is","event:name",["Signup"]]`.
- Schedule timezone controls when to deliver; site timezone controls reporting
  days. A skipped DST time moves forward; a repeated time runs only once.
- Alerts evaluate every five minutes, ending two minutes behind the evaluation
  boundary. Defaults: 10 minimum visitors, two consecutive qualifying windows,
  30-minute cooldown. Optional recovery sends once when the condition clears
  and does not restart the cooldown. An `above` rule needs the minimum visitors
  in the current window; a `below` rule needs them in the baseline window, so a
  drop to zero still alerts. After a confirmed drop, its per-site baseline is
  retained across rolling windows and restarts until recovery or a rule edit.
  Reports identify retained baselines; an unreadable site does not clear them.
  Too small an initial sample defers evaluation and cannot
  trigger recovery. In multi-site rules any breaching site qualifies; otherwise
  a site with insufficient data defers the evaluation.
- Optional SEO uses the latest date with finalized Search Console rows in the
  preceding 14 days. Its date and `America/Los_Angeles` timezone are separate from
  analytics. Missing connection or unavailable finalized data defers evaluation.

Preview builds an actual report without sending. It expires after 15 minutes
and is bound to the caller's grant and rule/channel/credential versions. Editing
any of those invalidates the preview. Manual sending requires active channels
and a draft or active rule. Paused/archived rules cannot send. Enable a rule to
start from its next future occurrence, without a surprise historical send.

Readiness checks confirm only that acknowledged server intake has drained. They
do not prove that every browser collected successfully. Queued/failed intake or
unavailable required data defers evaluation instead of producing a false zero.
Deferrals keep the consecutive-window count. Daily/weekly deferrals retain
their original occurrence and reporting window for up to one day, then move on
to the next occurrence (`occurrence_expired`). Errors that retrying cannot fix,
such as a removed goal, an oversized report or a disabled channel, pause the
rule with `configuration_invalid`. An active rule requires active channels.
Deleting an OAuth client pauses the rules created through it. Their authorization
remains revoked until a web administrator explicitly takes ownership; deleting
the client never converts old queued reports into web-authorized deliveries.

## MCP permissions

Analytics remains read-only. Notification changes require explicit additional
OAuth scopes, selected teams/sites/channels and a current Owner/Admin role.
Existing analytics grants are not upgraded. Reconnect with the requested scopes
and review the consent page. Team notification grants expire after 30 days.

| Scope | Capability |
| --- | --- |
| `analytics:read` | Read selected sites; required for report preview/payload/send |
| `notifications:read` | Provider schemas, allowed configuration and delivery metadata |
| `notifications:write` | Create/edit configuration; save drafts, pause and archive |
| `notifications:send` | Test, send, retry; required with write to enable or edit active rules/channels |
| `notifications:credentials:write` | Create/rotate credentials and change destinations; never read secrets |

An existing-channel-only grant cannot create a destination; creation requires an
explicit all-channel grant. Scope checks happen before list totals/pagination,
report evaluation and each send. A shared channel cannot expose other sites.
Team revocation stops that team's schedules and queued work. Site MCP revocation
continues to revoke the application's global OAuth connection. Requests already
in flight cannot be recalled. Re-consent pauses old schedules; an administrator
can explicitly take ownership of a schedule in the web UI.

### End-to-end AI workflow

1. Call `list_teams`, then `list_notification_providers` with the intended team ID.
   Read field schemas/defaults/secret markers; ask only for missing parameters.
2. Create a channel with inline parameters or use `create_notification_credential`
   and pass its `credentialId`. Web entry is optional. Secrets pasted into an AI
   client's conversation may be retained by that client; use web entry plus a
   credential reference when preferred.
3. Create a draft rule. Preview it and show sites, dates, destinations and metrics.
4. On the user's explicit request, test/send/enable. Poll delivery history and
   report queued, accepted, failed or uncertain accurately.

`create_notification_channel` example (placeholders, not usable credentials):

```json
{
  "teamId": "TEAM_ID", "idempotencyKey": "unique-create-key",
  "name": "Product reports", "provider": "telegram",
  "parameters": {"token": "123456:REPLACE_WITH_BOT_TOKEN", "chatId": "-100123456"},
  "siteIds": ["SITE_ID"], "status": "paused"
}
```

Create a draft with `create_notification_rule` after the channel exists:

```json
{
  "teamId": "TEAM_ID", "idempotencyKey": "unique-rule-key", "name": "Daily traffic",
  "status": "draft",
  "config": {
    "kind": "daily", "siteIds": ["SITE_ID"], "channelIds": ["CHANNEL_ID"],
    "timezone": "Asia/Shanghai", "hour": 9, "minute": 0, "language": "en",
    "metrics": ["visitors", "visits", "pageviews", "bounce_rate", "visit_duration"]
  }
}
```

Use `update_notification_channel` to activate the channel with its current
`version`, then `preview_notification` with `teamId` and `ruleId`. An explicit
one-off send uses `send_notification_report` with `previewId` and a fresh
`idempotencyKey`. A recurring rule uses `update_notification_rule` with its
current `version` and `status: "active"`. Omitted fields remain unchanged;
supplying `config` replaces the complete rule configuration. Fetch before editing.
For secret changes use `rotate_notification_credential`; omitted secret fields
are retained, and `clear` accepts only optional fields.

Reuse an idempotency key for retries of the same request. A changed payload with
the same key is rejected. Create/send/test idempotency records persist for seven
days; successful send retries return the original run even after preview expiry
or cleanup, rechecking current site/channel permissions and the original grant.
They never enqueue another delivery. Request bodies are represented only by a
keyed digest. Never echo
credentials into an AI response or store them in project documentation.

## Delivery and recovery

The app owns the SQLite scheduler/outbox and a separate BullMQ delivery queue.
Only the analytics process opens DuckDB. Redis jobs contain delivery IDs, never
credentials or report bodies. A replayable dispatcher recovers pending outbox
work after Redis loss. A conditional delivery lease protects concurrent workers.
Slow report evaluation does not block the delivery dispatcher or ingest worker.

| State | Meaning / next step |
| --- | --- |
| `queued` / `sending` | Pending or currently attempting delivery |
| `accepted` | Provider accepted the message; no recipient-read guarantee |
| `retrying` | Transient failure or rate limit; automatic bounded retry |
| `failed` | Rejected, invalid configuration or exhausted retries; inspect safe error code |
| `skipped` | Expired report, changed configuration or revoked authorization |
| `ambiguous` | Request may have been accepted but its receipt was lost |

Channel tests make one attempt per explicit request, with no automatic retries. An uncertain response stops delivery to avoid duplicates. Explicit retries retain the attempt count and require duplicate-risk confirmation for uncertain outcomes.

Scheduled reports default to six attempts, at most one hour for alerts and 24 hours for
summaries. Backoff includes jitter and provider Retry-After. Ambiguous receipts
are not automatically resent. Manual retry requires explicit duplicate-risk
acceptance and rechecks permissions, age and versions. Webhook receivers should
deduplicate the stable `webhook-id` and validate `webhook-timestamp` and
`webhook-signature` over `id.timestamp.body` (HMAC-SHA256).

Payload snapshots and no-send evaluation records expire after seven days;
delivery metadata and audit history expire after 90 days. Expired preview rows
and old rate buckets are cleaned up hourly. The
instance can tune `NOTIFICATIONS_TEAM_PER_MINUTE` (default 30),
`NOTIFICATIONS_CHANNEL_PER_MINUTE` (10), `NOTIFICATIONS_TESTS_PER_FIVE_MINUTES`
(3), and `NOTIFICATIONS_MAX_ATTEMPTS` (6). Both the shared per-recipient quota and the team notification quota apply.

## Deployment and validation boundary

The additive SQLite migration runs when ControlDatabase opens. The email
migration rebuilds `notification_credentials` in one transaction to accept the
`email` provider; existing credentials, channel references and ciphertext are
copied unchanged. Back up SQLite
and preserve `TOKEN_ENCRYPTION_KEY` before rollout; changing the key without
re-encryption makes saved credentials unusable. Keep app and analytics versions
compatible and start the app runtime for scheduling/delivery. Stopping it stops
sends; configuration and pending outbox rows persist. For rollback, pause active
rules first, stop new workers, and retain the migrated database; do not drop
notification tables or restore an old backup over newer control-plane changes.

Automated provider tests use fixtures and do not contact real Telegram, Feishu,
Bark, Webhook or Resend destinations. A production release still requires authorized
provider smoke tests and workload-specific measurements of ingest latency,
query latency, memory and queue backlog. A successful web build or PR is not
proof of deployment or actual delivery to a user's device.
