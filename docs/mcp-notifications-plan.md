# MCP analytics coverage and team notifications implementation plan

Status: implemented and validated locally; ready for pull-request review. Production release remains separate.
Updated: 2026-10-21.
Code baseline reviewed: `0789aaeafa57dfe933425fdcd849032f210e6a70`.

This plan turns the [reviewed design](https://chatgpt.com/space/page_f9c8f9c49444819185566802956776a6)
into repository work items. It covers complete authorized analytics querying,
team notification settings, and AI management through MCP. Implementation status and evidence are recorded below; live provider and production-load checks remain release gates.

## 1. Confirmed product requirements

- Expose the analytics capabilities already available in Evumi through MCP,
  including flexible metrics, dimensions, filters, ordering and comparisons.
  Users describe questions naturally to their MCP client; the client assembles
  validated structured queries.
- Add **Notifications** to team settings, using the existing left navigation
  and right content layout, with **Channels**, **Rules** and **Delivery history** tabs.
- Support four providers: **Telegram**, **Feishu**, **Bark**, and **generic Webhook**.
  TG is an alias for Telegram, not a fifth provider.
- AI must be able to create a channel from scratch through MCP, configure all
  supported parameters and credentials, edit rules, test delivery and inspect
  results. Creating a channel in the web UI first must not be required.
- Web and MCP operations share configuration, validation, authorization,
  version checks and delivery services. Changes made through either surface
  are visible through the other.
- Preserve team and site isolation. Existing read-only MCP grants do not
  automatically acquire notification configuration or send permissions.
- Add a team **Agents and MCP** authorization view as a companion to notifications;
  retain the existing site MCP connection entry point.

The notification types proposed for this iteration are daily/weekly summaries,
metric thresholds, period-change alerts, and aggregated event/goal alerts.
The Feishu provider initially uses a custom group bot. Feishu application bots,
inbound chat commands and an embedded autonomous AI runtime are outside this
iteration. Email and Slack in the older [V1 roadmap](v1-plan.md) remain separate
roadmap items; this plan does not imply they are implemented or remove them.

## 2. Baseline and verified gaps

The reviewed baseline tools were `list_sites`, `query_report`, `list_goals`, `list_funnels`,
`query_funnel`, `query_realtime`, `get_seo_status` and `query_seo`.

| Area | Current implementation | Planned change |
| --- | --- | --- |
| Overview and trends | Main traffic metrics and time buckets | Shared comparison-period handling |
| Breakdowns | One dimension, filtering, search and pagination; supported rows include bounce rate and duration | Expose backend breakdown ordering in the MCP schema |
| Events and properties | Event details, property keys, property breakdowns and filters | Discover available dimensions, metrics and filter values |
| Sessions and journeys | Session lists, timelines and forward/backward exploration | Preserve native-data boundaries and query limits |
| Goals and funnels | Goals and saved funnel queries | Allow bounded ad hoc funnel calculation without saving a definition |
| Realtime | Activity and rankings over 5 or 30 minutes | Keep the separate five-minute current-visitor definition explicit |
| SEO | Search Console status, summaries, trends and dimension queries | Preserve connection requirements and delayed-data semantics |
| Bot diagnostics | Search and pagination of retained bot records | Document the distinct filtering contract; do not silently accept unsupported filters |
| Stats API v2 | Richer multi-dimensional queries, nested filters, ordering and additional metrics | Expose through OAuth-authorized MCP tools |
| Notifications | No notification MCP tools or scopes | Add team-scoped configuration, rules, credentials and delivery management |

The design review successfully sampled authorized live overview, browser
breakdown, session-list, realtime and SEO queries, plus saved-funnel listing.
Browser rows returned `bounceRate` and `visitDuration`. This is a bounded smoke
check, not evidence that every filter combination or failure case is correct.

Relevant existing code:

- [MCP registration and authorization](../apps/server/src/services/mcp.ts)
- [MCP query validation](../apps/server/src/services/mcp-query.ts)
- [Report service](../apps/server/src/services/reports.ts)
- [Stats v2 contract](../packages/shared/src/stats.ts)
- [Stats API routes](../apps/server/src/module/stats.ts)
- [Stats query implementation](../packages/analytics/src/stats-query.ts)
- [Team settings](../apps/web/src/features/account/team-settings.tsx)
- [Table query state](../apps/web/src/lib/table-query.ts)
- [Encrypted credentials](../apps/server/src/services/sealed-credentials.ts)

Fluxship is a reference for provider registration, scoped Agent grants,
write-only credentials, rule previews and delivery history. Adapt those
concepts to Evumi teams; do not copy its global administrator scope or modify
the reference repository. Bark requires a new provider adapter.

## 3. Analytics query contract

"All data" means analytical data that Evumi actually retains and the caller is
currently authorized to access. It does not mean arbitrary SQL, database files,
other teams, member credentials or Google tokens. Public dashboard access is
not an MCP grant. Missing source data must remain unavailable rather than be
invented by the client.

| Tool | Planned contract |
| --- | --- |
| `get_analytics_capabilities` | Available metrics, dimensions, operators, valid combinations, sources, limits and SEO availability for a site |
| `list_dimension_values` | Bounded searchable values within an authorized site, fixed time range and current filters |
| `query_analytics` | Reuse Stats v2 validation and analytics execution with OAuth site authorization; multiple dimensions, nested filters, ordering and pagination |
| `query_report` | Preserve compatibility and add breakdown `sort` / `direction` |
| `compare_analytics` | Evaluate the same query over current and comparison windows, returning values, deltas and comparison metadata |
| `query_funnel` | Accept either a saved funnel ID or a validated temporary definition; never save as a side effect |
| Existing specialized tools | Retain realtime, SEO, session timeline and journey semantics |

Use a shared authorized service rather than forwarding a user's API key or
calling public HTTP endpoints internally. Return the resolved range, timezone,
units, data sources, unavailable metrics, observation time and pagination
metadata. Define a response-size budget, query timeout, cancellation and
per-site concurrency budget. Proposed MCP defaults are 100 rows per page and a
maximum of 1,000; Stats v2 currently supports up to nine dimensions. Return a
clear limit error or explicit continuation rather than silently truncating.

Required semantics:

- Resolve calendar ranges in the site's timezone and use `[start, end)` internally.
  Adapt the existing Stats v2 date/timestamp boundary conventions explicitly.
- Compare today with the same elapsed portion of the comparison day by default.
  Compare completed days with completed days; show bounce-rate changes in
  percentage points and a missing comparison when the baseline is zero.
- Do not sum unique visitors across pages, days or sites and call the result
  deduplicated people. Team reports show per-site values; any sum is labeled
  as non-deduplicated site visitors.
- Preserve metric compatibility checks, including session metrics grouped by
  event dimensions, page metrics requiring pages, and conversion goal filters.
- Keep revenue separated by currency; do not sum unrelated currencies.
- Imported aggregates cannot supply raw sessions, journeys, realtime or funnels.
  Return null and a reason for unavailable metrics.
- SEO dates use `America/Los_Angeles` and inclusive calendar boundaries;
  analytics uses site timezones. SEO country filters use alpha-3 codes such as
  `CHN`; analytics uses alpha-2 codes such as `CN`.
- SEO delays, anonymized rows, query failures and missing connections are not zero.

## 4. Notification configuration and UI

Route: `/teams/:teamId/settings/notifications`. Extend the existing settings
section validation and navigation. Use the existing UI components and
[Evumi design rules](../.agents/skills/evumi-design-system/SKILL.md).

| Tab | Main content | Actions |
| --- | --- | --- |
| Channels | Name, provider, redacted destination, status, last delivery | Add, edit, test, enable/pause, archive |
| Rules | Name, sites, type, channels, next execution, status | Create, edit, preview, enable/pause, archive |
| Delivery history | Time, rule, site, channel, status, attempts | Inspect sanitized details, retry eligible failures |

Use shared DataTable components with the existing `NuqsAdapter`,
`DataTableProvider` and table-query helpers. Bind search, filters, sort and page
to the URL and team; apply server-side ordering before pagination. Reset
inapplicable state when changing teams. On narrow screens, use compact settings
navigation and table-local scrolling without page overflow.

Channel forms show only the selected provider's fields. Do not reveal secret
values in lists or read APIs. Saving configuration does not send a message.
Testing is a separate action with a queued/result state. Provider acceptance
must not be labeled as recipient delivery or read confirmation.

Rule editing uses shared Report content / Delivery Tabs: sites, report/alert type,
metrics and filters, followed by schedule/threshold, channels and language. Save
a draft, then preview it from the row menu before explicitly sending or enabling. Show next execution, data range, timezone and destinations in the
preview. Preserve drafts on errors and use explicit save controls.

Support English and Chinese, light and dark themes, keyboard access, field-level
errors and toast feedback for saves, copies and test requests. Use recognizable
provider icons and the current compact settings/table styling.

### Provider parameters

| Provider | Supported fields | Behavior |
| --- | --- | --- |
| Telegram | Bot token, chat ID, optional topic/thread ID | Send to an authorized private chat, group or channel |
| Feishu | Custom bot webhook URL, optional signing secret | Group bot text/card notifications; apply configured signature verification |
| Bark | Server URL, device key, optional group | Default or public HTTPS self-hosted service; concise message with a report link |
| Webhook | HTTPS URL, signing secret, optional Bearer credential | Versioned JSON payload with signatures, stable delivery IDs and retries |

Reference contracts: [Telegram Bot API](https://core.telegram.org/bots/api#sendmessage),
[Feishu custom bots](https://open.feishu.cn/document/client-docs/bot-v3/add-custom-bot),
[Bark](https://github.com/Finb/Bark#usage), and
[Standard Webhooks](https://github.com/standard-webhooks/standard-webhooks/blob/main/spec/standard-webhooks.md).

Generic webhooks use `webhook-id`, `webhook-timestamp` and `webhook-signature`.
Keep the logical delivery ID stable across retries and update the signing
timestamp per attempt. Support credential rotation. Report links retain normal
site authorization and must not create public shares automatically.

## 5. AI configuration through MCP

**End-to-end channel and parameter configuration through MCP is required for
the first release of this feature.** Web credential entry is an optional input
method, not a prerequisite for AI configuration.

1. The client discovers provider schemas, including field types, required and
   optional fields, defaults, enum values, validation rules and secret markers.
2. The client asks only for missing or ambiguous parameters. With complete
   parameters and sufficient existing authorization, it executes the user's request.
3. It creates or references a write-only credential and creates the channel.
4. It configures rules, previews the actual report and performs explicitly
   requested test/send/enable operations within the granted scope.
5. It reads configuration and delivery results through redacted responses.

Updates change only explicitly supplied fields. An omitted secret retains its
current value; clearing and rotating require explicit operations. Return
field-level validation errors and the configuration version. Idempotency keys
prevent duplicate channel creation after a repeated tool request.

### Planned notification tools

| Group | Tools |
| --- | --- |
| Scope | `list_teams` limited to authorized team metadata |
| Providers and channels | `list_notification_providers`, `list_notification_channels`, `get_notification_channel`, `create_notification_channel`, `update_notification_channel`, `archive_notification_channel` |
| Credentials | `create_notification_credential`, `rotate_notification_credential` |
| Rules | `list_notification_rules`, `get_notification_rule`, `create_notification_rule`, `update_notification_rule`, `archive_notification_rule` |
| Preview and delivery | `preview_notification`, `send_notification_test`, `send_notification_report`, `retry_notification_delivery` |
| History | `list_notification_deliveries`, `get_notification_delivery` |

All tools use the same service layer as the web UI. Report sending accepts a
validated rule or preview reference, not an arbitrary destination URL. Bind
previews to the rule version, sites, channels and expiry; invalidate them after
configuration changes. Tool annotations must accurately distinguish reads,
configuration mutations and external sends.

### Permissions and lifecycle

| Scope | Allowed behavior |
| --- | --- |
| `analytics:read` | Read selected sites' analytical data |
| `notifications:read` | Read authorized channels, rules and sanitized delivery metadata |
| `notifications:write` | Create/edit configuration, pause or archive; alone it may save drafts or pause, not start sending |
| `notifications:send` | Test, send and retry; enabling or modifying an active rule also requires write permission |
| `notifications:credentials:write` | Write/rotate secrets and change destinations; never read secret plaintext |

Real-data previews, delivery payload reads and sends also require access to
every included site. Restrict rule/history queries to the caller's site scope,
including metadata and totals. A shared channel must not expose another site's
report to an Agent that lacks its analytics authorization.

Initially, web management follows the existing team Owner/Admin requirement.
Effective MCP permissions are the intersection of the current user role,
OAuth scopes, teams, sites and channels. A grant restricted to existing channels
cannot create a new destination or widen its own scope. Channel re-enablement
that resumes deliveries requires send permission as well as write permission.

Add team-specific grant records and explicit consent for new scopes; existing
analytics grants stay read-only. The current user/client-wide revocation model
must not be presented as independent team revocation without backend support.
The authorization UI lists the application, grantor, sites, channels, scopes,
expiry, recent calls and revocation controls.

Secrets use the existing encryption foundation with team and purpose binding.
Return only a credential reference, configured status and redacted summaries.
Never echo secrets in errors, logs or audit records. Offer secure web entry or
credential references because an MCP client's conversation may retain secrets
the user pastes into it.

Rules retain their creator and authorization source. MCP-created schedules
pause on grant expiry/revocation, membership loss or site-scope removal. An
administrator can explicitly take ownership in the UI after reauthorization.
Recheck authorization and configuration before execution and delivery.

## 6. Rules and trustworthy report content

- Daily/weekly summaries include traffic metrics, comparisons, top sources and
  pages, and selected goals. SEO is optional and uses the latest completed date.
- Metric alerts support an absolute threshold or a change against a comparable
  window, with minimum sample sizes, consecutive evaluations and cooldowns.
- Event/goal alerts use committed, deduplicated analytics data and aggregate
  by default; do not send every pageview as a notification.
- Recovery messages are optional and emitted once when the condition clears.
- Store validated query definitions and deterministic templates. Scheduling
  does not depend on an AI client remaining connected or generating a new query.

Treat the rule's delivery timezone separately from each site's reporting
timezone. Show both when they differ. Handle daylight-saving skipped/repeated
times explicitly and send only once for a scheduled occurrence.

Add ingestion queue and processing-progress signals before using analytics
completeness to trigger alerts. The last event timestamp alone is not a complete
watermark. Queue delays, unavailable analytics or incomplete sources should
defer evaluation with an explicit status, not produce a false zero-traffic alert.
Server-side absence of traffic also does not prove client collection succeeded.

## 7. Persistence and delivery architecture

```mermaid
flowchart TD
  Web[Team settings] --> Auth[Current permissions and scope]
  MCP[MCP client] --> Auth
  Auth --> Service[Shared notification service]
  Service --> Control[SQLite configuration and audit]
  Control --> Schedule[Durable scheduling and rule evaluation]
  Schedule --> Analytics[Existing analytics service]
  Analytics --> DuckDB[Team DuckDB]
  Schedule --> Outbox[Durable delivery outbox]
  Outbox --> Queue[Separate notification queue]
  Queue --> Send[Revalidate and send]
  Send --> Provider[Telegram / Feishu / Bark / Webhook]
  Send --> History[Delivery status and sanitized receipt]
```

Only the existing analytics process opens DuckDB. Notification workers obtain
authorized data through the analytics service and use control-plane APIs for
configuration/state. Separate notification queue concurrency and resource
budgets from ingestion so a slow provider cannot block event persistence.

| Proposed entity | Key fields |
| --- | --- |
| `notification_credentials` | team, provider, encrypted fields, key/version metadata, creator, rotation time |
| `notification_channels` | team, provider, name, credential reference, destination, allowed sites, status, version |
| `notification_rules` | team, site IDs, query, schedule/threshold, timezone, channels, status, authorization source, version |
| `notification_runs` | rule/version, occurrence, fixed window, evaluation evidence, completeness, payload snapshot, unique run key |
| `notification_deliveries` | run, channel, status, attempts, next attempt, safe error code, provider receipt |
| `notification_audit` | team, actor, client/grant, action, redacted change summary, time |
| `team_mcp_grants` | user/client, team, sites, channels, scopes, expiry, revocation |

Persist the rule run and outbox entries in one control-database transaction.
A replayable dispatcher queues them and recovers after Redis outages. Use unique
occurrence keys and stable delivery identities. Editing a rule must not recreate
an already scheduled occurrence. Queue payloads contain identifiers, not secrets
or raw visitor data. Snapshot retention and deletion are explicit.

Use optimistic `version` checks for updates and `idempotencyKey` for creates,
tests and sends. Before sending, recheck the latest channel/rule state,
authorization and destination version. Cancel or skip stale queued work after
pause, archive or revocation. Record that an already in-flight provider request
cannot be recalled after acceptance.

Delivery states include queued, accepted by provider, retrying, failed, skipped
and an ambiguous receipt state. Retry network failures, 429 and eligible 5xx
responses with backoff, jitter and `Retry-After`; inspect provider-level failures
even on HTTP 200. Invalid credentials/destinations require intervention.

External delivery is at least once, not guaranteed exactly once: a lost receipt
may cause a duplicate. Webhook receivers can deduplicate the stable delivery ID.
Manual retries revalidate permissions, freshness and target configuration.

Webhook and self-hosted Bark endpoints require HTTPS, DNS and connection-level
SSRF checks, blocked private/loopback/metadata addresses, no redirects, bounded
ports, timeouts and response sizes. Internal endpoints, if needed for self-hosting,
require an explicit instance-operator egress policy rather than a team override.

### Proposed defaults to validate

| Setting | Initial proposal |
| --- | --- |
| Rule evaluation | Every 5 minutes; 2 consecutive qualifying evaluations |
| Alert cooldown | 30 minutes; optional one-time recovery notification |
| Delivery attempts | Up to 6 with backoff and jitter |
| Maximum retry age | 1 hour for timely alerts; 24 hours for summaries |
| Team/channel rate | 30 deliveries/minute/team; 10/minute/channel, subject to provider limits |
| Test limit | 3 requests per channel per 5 minutes |
| Retention | 90 days of delivery metadata; 7 days of payload snapshots |

These defaults need load and product validation. Allow instance administrators
to tune the limits. Queue normal rate-limited deliveries; give tests a clear
retry time. Keep existing recipient-email daily limits separate from this
notification system. Missing encryption configuration must block credential
storage with a clear administrative error.

## 8. Implementation checklist

### Phase 1 — Query coverage

- [x] Add shared capability/value-discovery contracts and bounded queries.
- [x] Expose breakdown ordering with backend metric/dimension validation.
- [x] Route `query_analytics` through shared Stats v2 validation and authorization.
- [x] Add comparison-window resolution and ad hoc funnel calculation.
- [x] Implement response/query budgets, pagination metadata and data provenance.
- [x] Add equivalence, invalid-combination and authorization regression tests.
- [x] Preserve the existing eight tools and both supported protocol flows.

### Phase 2 — Notification contracts and persistence

- [x] Define provider descriptors, rule schemas, delivery states and errors.
- [x] Add control-database migrations, constraints, team-scoped queries and indexes.
- [x] Extract/reuse credential encryption with rotation and team/purpose binding.
- [x] Add shared services for CRUD, preview, optimistic updates and idempotency.
- [x] Implement team grants, permission intersection and audited lifecycle changes.

### Phase 3 — Providers and reliable execution

- [x] Implement all four provider adapters and safe destination validation.
- [x] Add durable rule scheduling, run identities, outbox and recovery dispatcher.
- [x] Add separate delivery queue, processing budgets, retries and rate limits.
- [x] Implement data-readiness signals, timezone handling and deterministic messages.
- [x] Add pause/archive/revocation rechecks and bounded retention cleanup.
- [x] Verify provider receipt handling with local fixtures before authorized live tests.

### Phase 4 — Team settings

- [x] Extend the team settings route and add Channels, Rules and Delivery history.
- [x] Bind shared DataTable/URL providers and server-side sort/filter/pagination.
- [x] Add provider-specific forms, rule editing, previews and clear error/toast states.
- [x] Add the Agents and MCP authorization view with truthful revocation scope.
- [x] Verify English/Chinese, light/dark, keyboard and desktop/mobile layouts.

### Phase 5 — Complete MCP management

- [x] Expose discoverable provider parameter schemas and notification tools.
- [x] Support channel creation, parameter edits and credential rotation entirely via MCP.
- [x] Support rules, previews, explicit test/send actions and delivery inspection.
- [x] Add explicit consent for new scopes without upgrading existing grants.
- [x] Test missing-field handling, secret omission, repeat requests and version conflicts.
- [x] Verify web/MCP round trips on the same configuration and authorization rules.

### Phase 6 — Documentation and release gates

- [x] Update [MCP documentation](mcp.md) only when the new behavior exists.
- [x] Update [integration skill](../skills/evumi-integration/SKILL.md), its generated
  site-specific variant, and English examples for analytics and AI-managed notifications.
- [x] Document provider setup, scopes, failure recovery, deployment roles and limits.
- [x] Record implemented/verified/pending status in [progress](progress.md).
- [x] Run project checks, relevant behavior tests and the production web build.
- [ ] Record release artifacts, migration/rollback checks and authorized deployment
  verification separately; a merged commit is not proof of deployment.

## 9. Acceptance scenarios

| Scenario | Required result |
| --- | --- |
| Chinese Android WeChat users over seven days, grouped by page and ordered by bounce rate | MCP and equivalent Stats query agree on values, filters, ordering and page boundaries |
| Yesterday versus the prior day; today versus yesterday so far | Correct site-timezone windows, zero-baseline handling and percentage-point changes |
| Property values, sessions, journeys, temporary funnels, realtime and SEO | Each uses its supported filters and source/time semantics; unavailable data is not zero |
| AI starts with no existing channel | It can discover fields and create each of the four provider types through MCP, including credentials |
| AI changes a topic, Feishu URL/signature, Bark server/group or Webhook credential | Explicit fields change; omitted fields remain; responses and logs reveal no secret |
| UI and AI edit the same channel/rule | Changes are visible in both; stale versions fail without overwriting newer work |
| Read-only or site-A-only Agent accesses team rules/history | Writes/sends are rejected; site B data and metadata do not leak through shared channels |
| Configuration-only grant attempts to resume sending | Send permission is required; the caller cannot widen its own grant |
| Grant expires, membership changes, or channel/rule is paused | New and queued unauthorized sends stop; any already in-flight attempt is reported accurately |
| Worker restart, Redis outage, duplicate scheduling or repeated tool call | Durable work recovers without duplicate local runs or duplicate channel creation |
| 429, HTTP 200 with business failure, invalid credentials or lost receipt | Correct retry/intervention/ambiguous states and bounded attempts; no false success |
| Delayed ingestion, unavailable SEO, DST or mixed currencies | Deferred/qualified results and correct semantics rather than false alerts |
| Desktop, 390px and 320px; both languages and themes | Readable forms/tables, URL-state persistence, keyboard access and clear feedback |
| Notification load alongside event intake | Measure ingestion latency, query latency, memory and queue backlog against a baseline; tune budgets before release |

Use isolated Redis/database fixtures for automated tests. Do not flush shared
Redis. Live provider tests require explicitly authorized test destinations.
No tracker upgrade is required merely to query already collected data or
configure server-side notifications; newly unavailable source metrics must
retain their data-availability caveat.

## 10. Implementation evidence — 2026-10-21

- The original eight MCP tools are preserved. Four analytics tools and twenty
  notification tools are implemented, with protocol and permission regression coverage.
- `bun run check` and the production web build passed. The complete ordinary
  suite passed 419 tests (20 environment-dependent skips, zero failures).
- An isolated local Redis run passed 18 queue tests (one optional GA4 test
  skipped), including durable notification ID replay and existing intake recovery.
- Local external-Chrome validation used a dedicated SQLite/DuckDB fixture and
  an injected transport with no external network delivery. Channel edit/save,
  write-only credential retention, required-field feedback, rule tabs, actual
  analytics previews, delivery details, confirmation dialogs, search URL refresh
  and browser Back were exercised. Chinese/light and English/dark displays,
  desktop and 390px/320px layouts were checked. Menu archive text and icons now
  use the correct destructive text token. Tables scroll internally; dialogs
  retain their footer within the viewport.
- Real provider acceptance, production rollout, release artifacts and comparative
  notification-plus-ingestion load measurements remain release gates. Local mock
  receipts are not evidence of delivery to Telegram, Feishu, Bark or a real webhook.
