import { parseKey } from "@evumi/honk";
import {
  anomalyDirections,
  anomalyGranularities,
  anomalySensitivities,
  type AnomalyDirection,
  type AnomalyGranularity,
  type AnomalySensitivity,
} from "./anomaly";
import {
  HttpError,
  object,
  string,
  validTimezone,
  validStatsQuery,
  statsFilterHasDimension,
  type StatsMetric,
  type StatsFilter,
} from "./index";

export const notificationScopes = [
  "notifications:read",
  "notifications:write",
  "notifications:send",
  "notifications:credentials:write",
] as const;
export type NotificationScope = (typeof notificationScopes)[number];
export const notificationProviders = [
  "telegram",
  "feishu",
  "bark",
  "webhook",
  "email",
  "honk",
  "slack",
  "discord",
] as const;
export type NotificationProvider = (typeof notificationProviders)[number];
export type ProviderField = {
  key: string;
  label: string;
  type: "string" | "integer";
  inputType?: "url" | "email";
  required: boolean;
  secret: boolean;
  default?: string;
  placeholder?: string;
  pattern?: string;
  min?: number;
  maxLength?: number;
};
export const notificationProviderDescriptors: {
  id: NotificationProvider;
  name: string;
  fields: ProviderField[];
}[] = [
  {
    id: "telegram",
    name: "Telegram",
    fields: [
      {
        key: "serverUrl",
        label: "Server URL",
        type: "string",
        inputType: "url",
        required: true,
        secret: true,
        default: "https://api.telegram.org",
        maxLength: 2048,
      },
      {
        key: "token",
        label: "Bot token",
        type: "string",
        required: true,
        secret: true,
        pattern: "^[0-9]+:[A-Za-z0-9_-]+$",
        maxLength: 256,
      },
      {
        key: "chatId",
        label: "Chat ID",
        type: "string",
        required: true,
        secret: false,
        pattern: "^-?[0-9]+$|^@[A-Za-z0-9_]{5,}$",
        maxLength: 128,
      },
      {
        key: "threadId",
        label: "Topic ID",
        type: "integer",
        required: false,
        secret: false,
        min: 1,
      },
    ],
  },
  {
    id: "feishu",
    name: "Feishu",
    fields: [
      {
        key: "url",
        label: "Bot webhook URL",
        placeholder: "https://open.feishu.cn/open-apis/bot/v2/hook/…",
        type: "string",
        inputType: "url",
        required: true,
        secret: true,
        maxLength: 2048,
      },
      {
        key: "signingSecret",
        label: "Signing secret",
        type: "string",
        required: false,
        secret: true,
        maxLength: 256,
      },
    ],
  },
  {
    id: "bark",
    name: "Bark",
    fields: [
      {
        key: "serverUrl",
        label: "Server URL",
        type: "string",
        inputType: "url",
        required: true,
        secret: true,
        default: "https://api.day.app",
        maxLength: 2048,
      },
      {
        key: "deviceKey",
        label: "Device key",
        type: "string",
        required: true,
        secret: true,
        maxLength: 256,
      },
      {
        key: "group",
        label: "Group",
        type: "string",
        required: false,
        secret: false,
        maxLength: 100,
      },
    ],
  },
  {
    id: "webhook",
    name: "Webhook",
    fields: [
      {
        key: "url",
        label: "HTTPS endpoint",
        placeholder: "https://example.com/webhooks/evumi",
        type: "string",
        inputType: "url",
        required: true,
        secret: true,
        maxLength: 2048,
      },
      {
        key: "signingSecret",
        label: "Standard Webhooks signing key (whsec_ + base64)",
        type: "string",
        required: true,
        secret: true,
        maxLength: 256,
      },
      {
        key: "bearerToken",
        label: "Bearer credential",
        type: "string",
        required: false,
        secret: true,
        maxLength: 4096,
      },
    ],
  },
  {
    // Honk (github.com/evumi/honk): a Telegram-style bot gateway that pushes to
    // the Honk app and renders an HTML card. The token travels in the URL path.
    id: "honk",
    name: "Honk",
    fields: [
      {
        key: "serverUrl",
        label: "Gateway URL",
        type: "string",
        inputType: "url",
        required: true,
        secret: true,
        default: "https://honk.evumi.dev",
        maxLength: 2048,
      },
      {
        key: "token",
        label: "Bot token",
        type: "string",
        required: true,
        secret: true,
        // "<bot id>:<secret>"; placed in the URL path, so no path or query syntax.
        pattern: "^[A-Za-z0-9]{1,32}:[^\\s/?#%\\\\]{8,190}$",
        maxLength: 224,
      },
      {
        key: "encryptionKey",
        label: "End-to-end encryption key",
        placeholder: "32-byte base64 key from Honk bot settings",
        type: "string",
        required: false,
        secret: true,
        maxLength: 128,
      },
    ],
  },
  {
    id: "email",
    name: "Email",
    fields: [
      {
        // Sealed like other destinations: a recipient address is personal data.
        key: "email",
        label: "Recipient email",
        type: "string",
        inputType: "email",
        required: true,
        secret: true,
        placeholder: "team@example.com",
        // A single bare mailbox, never a provider-parsed recipient list/display name.
        pattern: "^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)+$",
        maxLength: 254,
      },
    ],
  },
  {
    id: "slack",
    name: "Slack",
    fields: [
      {
        key: "url",
        label: "Incoming webhook URL",
        placeholder: "https://hooks.slack.com/services/T00000000/B00000000/…",
        type: "string",
        inputType: "url",
        required: true,
        secret: true,
        maxLength: 2048,
      },
    ],
  },
  {
    id: "discord",
    name: "Discord",
    fields: [
      {
        key: "url",
        label: "Discord webhook URL",
        placeholder: "https://discord.com/api/webhooks/…",
        type: "string",
        inputType: "url",
        required: true,
        secret: true,
        maxLength: 2048,
      },
    ],
  },
];
export type ProviderParameters = Record<string, string | number>;
export function validNotificationProvider(
  value: unknown,
): NotificationProvider {
  if (!notificationProviders.includes(value as NotificationProvider))
    throw new HttpError(400, "Choose a supported notification provider");
  return value as NotificationProvider;
}
export function validProviderParameters(
  provider: NotificationProvider,
  value: unknown,
  partial = false,
): ProviderParameters {
  const raw = object(value),
    descriptor = notificationProviderDescriptors.find(
      (p) => p.id === provider,
    )!;
  const result: ProviderParameters = {};
  if (Object.keys(raw).some((k) => !descriptor.fields.some((f) => f.key === k)))
    throw new HttpError(400, "Unknown provider parameter");
  for (const field of descriptor.fields) {
    const rawInput = raw[field.key];
    const input =
      rawInput === undefined || rawInput === ""
        ? partial
          ? undefined
          : field.default
        : rawInput;
    if (input === undefined || input === "") {
      if (field.required && !partial)
        throw new HttpError(400, `${field.key}: required`);
      continue;
    }
    if (field.type === "integer") {
      if (!Number.isSafeInteger(input) || Number(input) < (field.min ?? 0))
        throw new HttpError(400, `${field.key}: invalid integer`);
      result[field.key] = Number(input);
    } else {
      if (
        typeof input !== "string" ||
        input.length > (field.maxLength ?? 2048) ||
        /[\r\n\x00]/.test(input) ||
        (field.pattern && !new RegExp(field.pattern).test(input))
      )
        throw new HttpError(400, `${field.key}: invalid value`);
      result[field.key] = input;
    }
  }
  for (const field of ["url", "serverUrl"])
    if (result[field]) {
      let url: URL;
      try {
        url = new URL(String(result[field]));
      } catch {
        throw new HttpError(400, `${field}: use an HTTPS URL`);
      }
      if (
        url.protocol !== "https:" ||
        url.username ||
        url.password ||
        url.hash ||
        (url.port && url.port !== "443")
      )
        throw new HttpError(
          400,
          `${field}: use HTTPS on port 443 without user info or fragment`,
        );
      if (
        provider === "feishu" &&
        (url.hostname !== "open.feishu.cn" ||
          !/^\/open-apis\/bot\/v2\/hook\/[a-zA-Z0-9-]+$/.test(url.pathname) ||
          url.search)
      )
        throw new HttpError(400, "url: use a Feishu custom bot webhook");
      if (
        provider === "slack" &&
        (url.hostname !== "hooks.slack.com" ||
          !/^\/services\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+$/.test(
            url.pathname,
          ) ||
          url.search)
      )
        throw new HttpError(400, "url: use a Slack incoming webhook URL");
      if (
        provider === "discord" &&
        (![
          "discord.com",
          "discordapp.com",
          "canary.discord.com",
          "ptb.discord.com",
        ].includes(url.hostname) ||
          !/^\/api\/(?:v\d+\/)?webhooks\/[0-9]+\/[A-Za-z0-9_-]+$/.test(
            url.pathname,
          ) ||
          url.search)
      )
        throw new HttpError(400, "url: use a Discord webhook URL");
      if (field === "serverUrl" && (url.search || url.pathname !== "/"))
        throw new HttpError(400, "serverUrl: use an HTTPS origin");
    }
  if (
    result.signingSecret &&
    provider === "webhook" &&
    !/^whsec_[A-Za-z0-9+/]{43}=$/.test(String(result.signingSecret))
  )
    throw new HttpError(
      400,
      "signingSecret: use whsec_ followed by a base64-encoded 32-byte key",
    );
  if (result.encryptionKey && provider === "honk") {
    const trimmed = String(result.encryptionKey).trim();
    try {
      parseKey(trimmed);
    } catch {
      throw new HttpError(
        400,
        "encryptionKey: use a base64-encoded 32-byte Honk encryption key",
      );
    }
    result.encryptionKey = trimmed;
  }
  return result;
}
export const notificationDefaults = {
  evaluationMs: 300000,
  consecutive: 2,
  cooldownMinutes: 30,
  maxAttempts: 6,
  teamPerMinute: 30,
  channelPerMinute: 10,
  testsPerFiveMinutes: 3,
  metadataDays: 90,
  payloadDays: 7,
};
export const notificationReportTemplates = [
  "overview",
  "trend",
  "sites",
] as const;
export type NotificationReportTemplate =
  (typeof notificationReportTemplates)[number];
export type NotificationRuleConfig = {
  kind:
    | "daily"
    | "weekly"
    | "monthly"
    | "threshold"
    | "change"
    | "event"
    | "anomaly";
  /** Summary layout. Stored rules from before templates read as overview. */
  template: NotificationReportTemplate;
  siteIds: string[];
  channelIds: string[];
  timezone: string;
  language: "en" | "zh";
  hour: number;
  minute: number;
  weekday: number;
  /** Calendar day of month (1–28) for monthly summary reports. Defaults to 1. */
  dayOfMonth: number;
  metrics: StatsMetric[];
  filters: StatsFilter[];
  goals: string[];
  includeSeo: boolean;
  metric: StatsMetric;
  operator: "above" | "below";
  threshold: number;
  windowMinutes: number;
  minVisitors: number;
  consecutive: number;
  cooldownMinutes: number;
  recovery: boolean;
  /** Anomaly rules: window size compared with the same hour/day of previous weeks. */
  anomalyGranularity: AnomalyGranularity;
  anomalyDirection: AnomalyDirection;
  anomalySensitivity: AnomalySensitivity;
};
export function notificationIds(
  value: unknown,
  name: string,
  max = 20,
): string[] {
  if (
    !Array.isArray(value) ||
    value.length < 1 ||
    value.length > max ||
    value.some((v) => typeof v !== "string" || !v || v.length > 200) ||
    new Set(value).size !== value.length
  )
    throw new HttpError(400, `${name}: select 1–${max} unique identifiers`);
  return value as string[];
}
export function validNotificationRule(value: unknown): NotificationRuleConfig {
  const raw = object(value);
  const num = (
    key: string,
    fallback: number,
    min: number,
    max: number,
    integer = true,
  ) => {
    const n = raw[key] ?? fallback;
    if (
      typeof n !== "number" ||
      !Number.isFinite(n) ||
      (integer && !Number.isInteger(n)) ||
      n < min ||
      n > max
    )
      throw new HttpError(400, `${key}: invalid number`);
    return n;
  };
  const bool = (key: string) => {
    if (raw[key] !== undefined && typeof raw[key] !== "boolean")
      throw new HttpError(400, `${key}: expected boolean`);
    return raw[key] === true;
  };
  if (
    ![
      "daily",
      "weekly",
      "monthly",
      "threshold",
      "change",
      "event",
      "anomaly",
    ].includes(String(raw.kind))
  )
    throw new HttpError(400, "kind: invalid rule type");
  const template = raw.template ?? "overview";
  if (!notificationReportTemplates.includes(template as NotificationReportTemplate))
    throw new HttpError(400, "template: choose overview, trend or sites");
  const choice = <T extends string>(
    key: string,
    options: readonly T[],
    fallback: T,
  ): T => {
    const v = raw[key] ?? fallback;
    if (!options.includes(v as T))
      throw new HttpError(400, `${key}: choose ${options.join(", ")}`);
    return v as T;
  };
  const timezone = validTimezone(raw.timezone ?? "UTC");
  const language = raw.language ?? "en";
  if (language !== "en" && language !== "zh")
    throw new HttpError(400, "language: choose en or zh");
  const metrics = raw.metrics ?? [
    "visitors",
    "pageviews",
    "visits",
    "views_per_visit",
    "visit_duration",
    "bounce_rate",
  ];
  if (!Array.isArray(metrics) || !metrics.length)
    throw new HttpError(400, "metrics: select at least one metric");
  const metric = raw.metric ?? (raw.kind === "event" ? "events" : "visitors");
  const goals =
    raw.goals === undefined || (Array.isArray(raw.goals) && !raw.goals.length)
      ? []
      : notificationIds(raw.goals, "goals", 10);
  const filters = raw.filters ?? [];
  if (!Array.isArray(filters))
    throw new HttpError(400, "filters: expected an array");
  const query = validStatsQuery({
    site_id: "validation",
    metrics: [...new Set([...metrics, metric, "visitors"])],
    filters: goals.length
      ? [...filters, ["is", "event:goal", ["validation"]]]
      : filters,
    date_range: "day",
  });
  if (
    ![
      "visitors",
      "visits",
      "pageviews",
      "events",
      "bounce_rate",
      "visit_duration",
      "views_per_visit",
    ].includes(String(metric))
  )
    throw new HttpError(400, "metric: unsupported alert metric");
  if (
    raw.kind === "anomaly" &&
    !["visitors", "pageviews", "events"].includes(String(metric))
  )
    throw new HttpError(
      400,
      "metric: anomaly alerts support visitors, pageviews or goal conversions",
    );
  if (
    raw.operator !== undefined &&
    !["above", "below"].includes(String(raw.operator))
  )
    throw new HttpError(400, "operator: choose above or below");
  if (goals.length && (!Array.isArray(raw.siteIds) || raw.siteIds.length !== 1))
    throw new HttpError(400, "Saved goal IDs require a single-site rule");
  if (
    (raw.kind === "event" || (raw.kind === "anomaly" && metric === "events")) &&
    !query.filters.some(
      (f) =>
        statsFilterHasDimension(f, "event:name") ||
        statsFilterHasDimension(f, "event:goal"),
    ) &&
    !goals.length
  )
    throw new HttpError(
      400,
      raw.kind === "anomaly"
        ? "Anomaly alerts on conversions require an event filter or a goal"
        : "Event alerts require an event filter or a goal",
    );
  return {
    kind: raw.kind as NotificationRuleConfig["kind"],
    template: template as NotificationReportTemplate,
    siteIds: notificationIds(raw.siteIds, "siteIds", 10),
    channelIds: notificationIds(raw.channelIds, "channelIds", 10),
    timezone,
    language,
    hour: num("hour", 9, 0, 23),
    minute: num("minute", 0, 0, 59),
    weekday: num("weekday", 1, 0, 6),
    dayOfMonth: num("dayOfMonth", 1, 1, 28),
    metrics: metrics as StatsMetric[],
    filters: goals.length ? query.filters.slice(0, -1) : query.filters,
    goals,
    includeSeo: bool("includeSeo"),
    metric: metric as StatsMetric,
    operator: raw.operator === "below" ? "below" : "above",
    threshold: num("threshold", 1, -1e12, 1e12, false),
    windowMinutes: num("windowMinutes", 60, 5, 1440),
    minVisitors: num("minVisitors", 10, 0, 1e9),
    // An anomaly is judged on one complete window; repeating the same window adds no evidence.
    consecutive:
      raw.kind === "anomaly" ? 1 : num("consecutive", 2, 1, 12),
    cooldownMinutes: num("cooldownMinutes", 30, 5, 10080),
    recovery: bool("recovery"),
    anomalyGranularity: choice("anomalyGranularity", anomalyGranularities, "hour"),
    anomalyDirection: choice("anomalyDirection", anomalyDirections, "both"),
    anomalySensitivity: choice(
      "anomalySensitivity",
      anomalySensitivities,
      "medium",
    ),
  };
}
export type NotificationChannel = {
  id: string;
  teamId: string;
  name: string;
  provider: NotificationProvider;
  parameters: ProviderParameters;
  credentialId: string;
  siteIds: string[];
  status: "active" | "paused" | "archived";
  version: number;
  createdAt: number;
  updatedAt: number;
  lastDelivery?: number | null;
};
export type NotificationRule = {
  id: string;
  teamId: string;
  name: string;
  config: NotificationRuleConfig;
  status: "draft" | "active" | "paused" | "archived";
  version: number;
  userId: string;
  grantId: string | null;
  authorizationRevoked?: boolean;
  nextRunAt: number | null;
  lastState: string | null;
  createdAt: number;
  updatedAt: number;
};
export type NotificationDeliveryState =
  | "queued"
  | "sending"
  | "accepted"
  | "retrying"
  | "failed"
  | "skipped"
  | "ambiguous";
export type NotificationMessage = {
  schemaVersion: 1;
  title: string;
  text: string;
  reportUrl: string;
  data: unknown;
  observedAt: number;
};
