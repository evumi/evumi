import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  notificationProviderDescriptors,
  notificationProviders,
  notificationReportTemplates,
  statsMetrics,
} from "@evumi/shared";
import type { NotificationEngine } from "./notification-engine";
import type { NotificationActor } from "./notification-access";

export function registerNotificationTools(
  server: McpServer,
  engine: NotificationEngine,
  actor: NotificationActor,
  result: (action: () => unknown) => Promise<any>,
) {
  const service = engine.service;
  const team = { teamId: z.string().min(1).max(200) },
    id = { id: z.string().min(1).max(200) },
    version = { version: z.number().int().positive() },
    idem = { idempotencyKey: z.string().min(1).max(128) };
  const parameters = z
    .record(z.string(), z.union([z.string().max(4096), z.number().int()]))
    .describe(
      "Use list_notification_providers for exact field schemas. Never echo secret values. Omitted fields are preserved when updating.",
    );
  const page = {
    search: z.string().max(200).optional(),
    status: z.string().max(30).optional(),
    sort: z.enum(["name", "createdAt", "updatedAt", "status"]).optional(),
    direction: z.enum(["asc", "desc"]).optional(),
    limit: z.number().int().min(1).max(100).optional(),
    offset: z.number().int().min(0).max(100000).optional(),
  };
  const read = {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  };
  const write = {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  };
  const send = { ...write, openWorldHint: true };
  server.registerTool(
    "list_teams",
    {
      description:
        "List currently authorized notification teams. Team administration and explicit notification grants are required; public sites are not grants.",
      inputSchema: {},
      annotations: read,
    },
    () =>
      result(() =>
        service.db.accessibleTeams(actor.userId).flatMap((t) => {
          try {
            const grant = service.authorize(actor, t.id, [
              "notifications:read",
            ]);
            return [
              {
                id: t.id,
                name: t.name,
                slug: t.slug,
                siteIds: grant?.siteIds,
                channelIds: grant?.channelIds,
                scopes: grant?.scopes,
                expiresAt: grant?.expiresAt,
              },
            ];
          } catch {
            return [];
          }
        }),
      ),
  );
  server.registerTool(
    "list_notification_providers",
    {
      description:
        "Discover Telegram/TG, Feishu, Bark, Webhook, Honk and Email fields, defaults, required parameters, validation and write-only secret markers. Supports setup entirely through MCP. Users may alternatively enter secrets in the web UI and provide a credential reference.",
      inputSchema: team,
      annotations: read,
    },
    (a) =>
      result(() => {
        service.authorize(actor, a.teamId, ["notifications:read"]);
        return notificationProviderDescriptors;
      }),
  );
  for (const kind of ["channels", "rules", "deliveries"] as const)
    server.registerTool(
      `list_notification_${kind}`,
      {
        description: `List authorized notification ${kind}; server-side scope filtering, sorting and pagination. Accepted means provider acceptance, not recipient delivery.`,
        inputSchema: { ...team, ...page },
        annotations: read,
      },
      (a) => result(() => service.list(actor, a.teamId, kind, a)),
    );
  server.registerTool(
    "get_notification_channel",
    {
      description:
        "Read channel parameters and redacted credential status. Never returns secret values.",
      inputSchema: { ...team, ...id },
      annotations: read,
    },
    (a) => result(() => service.getChannel(actor, a.teamId, a.id)),
  );
  server.registerTool(
    "create_notification_channel",
    {
      description:
        "Create a channel from scratch with provider parameters (including secrets) or a credentialId plus public parameters. Requires write and credentials:write with an all-channel grant; active additionally requires send. Default paused; saving does not send. Email channels need the deployment's email configuration and count toward the instance's per-team email channel limit.",
      inputSchema: {
        ...team,
        ...idem,
        name: z.string().min(1).max(100),
        provider: z.enum(notificationProviders),
        parameters,
        credentialId: z.string().optional(),
        siteIds: z.array(z.string()).min(1).max(20),
        status: z.enum(["active", "paused"]).default("paused"),
      },
      annotations: write,
    },
    (a) => result(() => service.createChannel(actor, a.teamId, a)),
  );
  server.registerTool(
    "update_notification_channel",
    {
      description:
        "Update explicit fields with optimistic version. Omitted fields remain unchanged. Parameters are non-secret; rotate credentials separately. Changing a destination requires credentials:write, and active changes need send. clear removes optional public fields.",
      inputSchema: {
        ...team,
        ...id,
        ...version,
        name: z.string().max(100).optional(),
        parameters: parameters.optional(),
        credentialId: z.string().optional(),
        siteIds: z.array(z.string()).min(1).max(20).optional(),
        status: z.enum(["active", "paused"]).optional(),
        clear: z.array(z.string()).max(10).optional(),
      },
      annotations: write,
    },
    (a) => result(() => service.updateChannel(actor, a.teamId, a.id, a)),
  );
  server.registerTool(
    "archive_notification_channel",
    {
      description:
        "Archive a channel and stop future sends. Cannot recall messages already in flight.",
      inputSchema: { ...team, ...id, ...version },
      annotations: { ...write, destructiveHint: true },
    },
    (a) =>
      result(() =>
        service.updateChannel(actor, a.teamId, a.id, {
          version: a.version,
          status: "archived",
        }),
      ),
  );
  server.registerTool(
    "create_notification_credential",
    {
      description:
        "Store a provider's secret fields encrypted with team binding; return only a write-only reference. Requires credentials:write and permission to create destinations. Never include plaintext in subsequent responses.",
      inputSchema: {
        ...team,
        ...idem,
        provider: z.enum(notificationProviders),
        parameters,
      },
      annotations: write,
    },
    (a) => result(() => service.createCredential(actor, a.teamId, a)),
  );
  server.registerTool(
    "rotate_notification_credential",
    {
      description:
        "Replace explicitly supplied secret fields. Omitted secrets remain unchanged; clear only removes optional fields. Rotation invalidates queued sends using the old credential version. Requires credentials:write and current channel scope.",
      inputSchema: {
        ...team,
        ...id,
        ...version,
        parameters,
        clear: z.array(z.string()).max(10).optional(),
      },
      annotations: write,
    },
    (a) => result(() => service.rotateCredential(actor, a.teamId, a.id, a)),
  );
  const config = z.object({
    kind: z.enum(["daily", "weekly", "threshold", "change", "event", "anomaly"]),
    template: z
      .enum(notificationReportTemplates)
      .optional()
      .describe(
        "Daily/weekly report layout: overview, trend (adds visitors by hour/day, sources and pages) or sites. Email renders it; other channels receive text and a report link.",
      ),
    siteIds: z.array(z.string()).min(1).max(10),
    channelIds: z.array(z.string()).min(1).max(10),
    timezone: z.string().default("UTC"),
    language: z.enum(["en", "zh"]).default("en"),
    hour: z.number().int().min(0).max(23).optional(),
    minute: z.number().int().min(0).max(59).optional(),
    weekday: z.number().int().min(0).max(6).optional(),
    metrics: z.array(z.enum(statsMetrics)).optional(),
    filters: z
      .array(z.unknown())
      .max(100)
      .optional()
      .describe(
        "Validated Stats v2 filter tuples. Event alerts require an event filter or goal IDs.",
      ),
    goals: z.array(z.string()).max(10).optional(),
    includeSeo: z.boolean().optional(),
    metric: z
      .enum([
        "visitors",
        "visits",
        "pageviews",
        "events",
        "bounce_rate",
        "visit_duration",
        "views_per_visit",
      ])
      .optional(),
    operator: z.enum(["above", "below"]).optional(),
    threshold: z.number().optional(),
    windowMinutes: z.number().int().min(5).max(1440).optional(),
    minVisitors: z.number().int().min(0).optional(),
    consecutive: z.number().int().min(1).max(12).optional(),
    cooldownMinutes: z.number().int().min(5).max(10080).optional(),
    recovery: z.boolean().optional(),
    anomalyGranularity: z
      .enum(["hour", "day"])
      .optional()
      .describe(
        "Anomaly alerts: compare the latest complete hour or day with the same hour of the week / day of the week over previous weeks. Default hour.",
      ),
    anomalyDirection: z.enum(["both", "spike", "drop"]).optional(),
    anomalySensitivity: z.enum(["low", "medium", "high"]).optional(),
  });
  server.registerTool(
    "get_notification_rule",
    {
      description:
        "Read an authorized rule with configuration, status, version, next execution and evaluation state.",
      inputSchema: { ...team, ...id },
      annotations: read,
    },
    (a) => result(() => service.getRule(actor, a.teamId, a.id)),
  );
  server.registerTool(
    "create_notification_rule",
    {
      description:
        "Create a deterministic daily/weekly summary or aggregated metric/change/event/anomaly alert (anomaly: unusually high or low traffic for this hour or day of the week, no threshold to tune; metric visitors, pageviews or events with goals). Default draft. active requires send and analytics:read. Schedule timezone is separate from site reporting timezones; no messages are sent on save.",
      inputSchema: {
        ...team,
        ...idem,
        name: z.string().min(1).max(100),
        config,
        status: z.enum(["draft", "active", "paused"]).default("draft"),
      },
      annotations: write,
    },
    (a) => result(() => service.saveRule(actor, a.teamId, a)),
  );
  server.registerTool(
    "update_notification_rule",
    {
      description:
        "Update a rule by version. Supplied config replaces the full rule configuration; omitted config is retained. Config-only grants may save drafts or pause; enabling/changing an active rule requires send and analytics:read.",
      inputSchema: {
        ...team,
        ...id,
        ...version,
        name: z.string().max(100).optional(),
        config: config.optional(),
        status: z.enum(["draft", "active", "paused"]).optional(),
      },
      annotations: write,
    },
    (a) => result(() => service.saveRule(actor, a.teamId, a, a.id)),
  );
  server.registerTool(
    "archive_notification_rule",
    {
      description:
        "Archive a rule and stop future or queued sends; in-flight acceptance cannot be recalled.",
      inputSchema: { ...team, ...id, ...version },
      annotations: { ...write, destructiveHint: true },
    },
    (a) =>
      result(() =>
        service.saveRule(
          actor,
          a.teamId,
          { version: a.version, status: "archived" },
          a.id,
        ),
      ),
  );
  server.registerTool(
    "preview_notification",
    {
      description:
        "Build a real, permission-checked report without sending. Returns an expiring previewId bound to rule, channel and credential versions. Requires analytics:read and notifications:read. Ingestion delays or unavailable metrics defer evaluation.",
      inputSchema: { ...team, ruleId: z.string() },
      annotations: read,
    },
    (a) => result(() => engine.preview(actor, a.teamId, a.ruleId)),
  );
  server.registerTool(
    "send_notification_test",
    {
      description:
        "Queue an explicitly requested test to an authorized configured channel, including paused channels. Contains no analytics data. Requires notifications:send. Does not accept arbitrary destination URLs. Reuse the same idempotencyKey on transport retries.",
      inputSchema: { ...team, ...idem, channelId: z.string() },
      annotations: send,
    },
    (a) => result(() => engine.test(actor, a.teamId, a)),
  );
  server.registerTool(
    "send_notification_report",
    {
      description:
        "Queue an explicitly requested report using a current previewId. Requires send, analytics:read, site and channel grants. Reuse the same idempotencyKey on retries. Read delivery history for provider acceptance; queued does not mean delivered.",
      inputSchema: { ...team, ...idem, previewId: z.string() },
      annotations: send,
    },
    (a) => result(() => engine.sendPreview(actor, a.teamId, a)),
  );
  server.registerTool(
    "retry_notification_delivery",
    {
      description:
        "Explicitly retry a failed, unexpired delivery after rechecking authorization and configuration. Ambiguous receipt may cause a duplicate and requires acceptDuplicateRisk:true. Six attempts maximum by default.",
      inputSchema: {
        ...team,
        ...id,
        ...idem,
        acceptDuplicateRisk: z.boolean().optional(),
      },
      annotations: send,
    },
    (a) => result(() => engine.retry(actor, a.teamId, a.id, a)),
  );
  server.registerTool(
    "get_notification_delivery",
    {
      description:
        "Read sanitized delivery metadata and report payload with site-scoped analytics permission. Credentials and raw provider error bodies are never returned.",
      inputSchema: { ...team, ...id },
      annotations: read,
    },
    (a) => result(() => service.delivery(actor, a.teamId, a.id, true)),
  );
}
