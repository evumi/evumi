import {
  useRef,
  useState,
  useEffect,
  type FormEvent,
  type ReactNode,
} from "react";
import * as m from "@evumi/i18n/messages";
import {
  notificationProviderDescriptors,
  validNotificationRule,
  validProviderParameters,
  type NotificationChannel,
  type NotificationRule,
  type NotificationProvider,
  type ProviderParameters,
  type Site,
} from "@evumi/shared";
import { Button } from "@evumi/ui/components/button";
import { Input } from "@evumi/ui/components/input";
import { Label } from "@evumi/ui/components/label";
import { Checkbox } from "@evumi/ui/components/checkbox";
import {
  Select,
  SelectTrigger,
  SelectValue,
  SelectContent,
  SelectItem,
} from "@evumi/ui/components/select";
import {
  Tabs,
  TabsList,
  TabsTrigger,
  TabsContent,
} from "@evumi/ui/components/tabs";
import { Textarea } from "@evumi/ui/components/textarea";
import { toast } from "@evumi/ui/components/sonner";
import { ChevronDown } from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuCheckboxItem,
} from "@evumi/ui/components/dropdown-menu";
import { api } from "../../lib/api";
import { Feedback, message } from "./settings-shared";

export const notificationStatus = () => ({
  active: m.notification_active(),
  paused: m.notification_paused(),
  draft: m.notification_draft(),
  archived: m.notification_archived(),
  queued: m.notification_queued_state(),
  accepted: m.notification_accepted(),
  failed: m.notification_failed(),
  ambiguous: m.notification_ambiguous(),
  retrying: m.notification_retrying(),
  skipped: m.notification_skipped(),
  sending: m.notification_sending(),
});
export function NotificationSelect({
  id,
  value,
  options,
  onChange,
  disabled = false,
}: {
  id?: string;
  value: string;
  options: { value: string; label: string }[];
  onChange: (value: string) => void;
  disabled?: boolean;
}) {
  return (
    <Select value={value} onValueChange={onChange} disabled={disabled}>
      <SelectTrigger id={id}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {options.map((o) => (
          <SelectItem key={o.value} value={o.value}>
            {o.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
export function NotificationField({
  label,
  id,
  children,
}: {
  label: string;
  id?: string;
  children: ReactNode;
}) {
  return (
    <div className="min-w-0 space-y-2">
      <Label htmlFor={id}>{label}</Label>
      {children}
    </div>
  );
}
export function NotificationChecks({
  label,
  options,
  value,
  onChange,
  disabled = false,
}: {
  label: string;
  options: { id: string; name: string }[];
  value: string[];
  onChange: (value: string[]) => void;
  disabled?: boolean;
}) {
  const names = options.filter((o) => value.includes(o.id)).map((o) => o.name);
  return (
    <NotificationField label={label}>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            disabled={disabled}
            type="button"
            variant="outline"
            className="h-10 w-full justify-between rounded-md px-3 font-normal"
            aria-label={label}
          >
            <span
              className={`truncate ${names.length ? "" : "text-muted-foreground"}`}
            >
              {names.length ? names.join(", ") : m.notification_choose()}
            </span>
            <ChevronDown className="size-4 shrink-0 text-muted-foreground" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="start"
          className="max-h-56 w-[var(--radix-dropdown-menu-trigger-width)] min-w-48"
        >
          {options.map((o) => (
            <DropdownMenuCheckboxItem
              key={o.id}
              checked={value.includes(o.id)}
              onSelect={(e) => e.preventDefault()}
              onCheckedChange={(checked) =>
                onChange(
                  checked
                    ? [...value, o.id]
                    : value.filter((id) => id !== o.id),
                )
              }
            >
              <span className="truncate">{o.name}</span>
            </DropdownMenuCheckboxItem>
          ))}
          {!options.length && (
            <p className="px-3 py-2 text-xs text-muted-foreground">
              {m.notification_empty()}
            </p>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
    </NotificationField>
  );
}
export function NotificationFormFooter({
  pending,
  onCancel,
  children,
}: {
  pending: boolean;
  onCancel: () => void;
  children?: ReactNode;
}) {
  return (
    <div className="flex shrink-0 items-center justify-end gap-2 border-t border-border px-4 py-3 sm:px-6 sm:py-4">
      {children}
      <Button
        size="36"
        disabled={pending}
        type="button"
        variant="outline"
        onClick={onCancel}
      >
        {m.notification_cancel()}
      </Button>
      <Button size="36" disabled={pending} type="submit">
        {pending ? m.notification_saving() : m.notification_save()}
      </Button>
    </div>
  );
}
export function ChannelForm({
  teamId,
  sites,
  channel,
  onSaved,
  onCancel,
  onPending,
}: {
  teamId: string;
  sites: Site[];
  channel?: NotificationChannel & { credentialVersion: number };
  onSaved: () => void;
  onCancel: () => void;
  onPending: (value: boolean) => void;
}) {
  const [provider, setProvider] = useState<NotificationProvider>(
      channel?.provider ?? "telegram",
    ),
    [name, setName] = useState(channel?.name ?? ""),
    [parameters, setParameters] = useState<Record<string, string>>(() =>
      Object.fromEntries(
        Object.entries(channel?.parameters ?? {}).map(([k, v]) => [
          k,
          String(v),
        ]),
      ),
    ),
    [siteIds, setSiteIds] = useState(channel?.siteIds ?? []),
    [status, setStatus] = useState(channel?.status ?? "paused"),
    [clear, setClear] = useState<string[]>([]),
    [pending, setPending] = useState(false),
    [error, setError] = useState("");
  const idem = useRef(crypto.randomUUID()),
    tabsRef = useRef<HTMLDivElement>(null),
    descriptor = notificationProviderDescriptors.find(
      (p) => p.id === provider,
    )!;
  useEffect(() => {
    tabsRef.current
      ?.querySelector<HTMLElement>('[data-state="active"]')
      ?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [provider]);
  const labels: Record<string, string> = {
    token: m.notification_bot_token(),
    chatId: m.notification_chat_id(),
    threadId: m.notification_topic(),
    url:
      provider === "feishu"
        ? m.notification_feishu_url()
        : provider === "slack"
          ? m.notification_slack_url()
          : provider === "discord"
            ? m.notification_discord_url()
            : m.notification_url(),
    signingSecret: m.notification_signing(),
    serverUrl:
      provider === "telegram"
        ? m.notification_telegram_server()
        : provider === "honk"
          ? m.notification_honk_server()
          : m.notification_server(),
    encryptionKey: m.notification_honk_encryption_key(),
    deviceKey: m.notification_device_key(),
    group: m.notification_group(),
    bearerToken: m.notification_bearer(),
    email: m.notification_recipient_email(),
  };
  useEffect(() => {
    onPending(pending);
    return () => onPending(false);
  }, [pending, onPending]);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const providerHelp: Record<NotificationProvider, string> = {
    telegram: m.notification_telegram_help(),
    feishu: m.notification_feishu_help(),
    bark: m.notification_bark_help(),
    webhook: m.notification_webhook_help(),
    email: m.notification_email_help(),
    honk: m.notification_honk_help(),
    slack: m.notification_slack_help(),
    discord: m.notification_discord_help(),
  };
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (pending) return;
    setError("");
    const errors: Record<string, string> = {};
    if (!name.trim()) errors.name = m.notification_required();
    if (!siteIds.length) errors.siteIds = m.notification_select_sites();
    const values: ProviderParameters = {};
    for (const field of descriptor.fields) {
      const value =
        parameters[field.key] || (!channel ? field.default : undefined);
      if (field.required && (!channel || !field.secret) && !value?.trim())
        errors[field.key] = m.notification_required();
      if (value && !clear.includes(field.key)) {
        const parsed = field.type === "integer" ? Number(value) : value.trim();
        try {
          validProviderParameters(provider, { [field.key]: parsed }, true);
          values[field.key] = parsed;
        } catch {
          errors[field.key] = m.notification_invalid_field();
        }
      }
    }
    if (channel && provider === "bark" && values.serverUrl && !values.deviceKey)
      errors.deviceKey = m.notification_bark_rotation_help();
    // The bot token travels in the endpoint URL: a new endpoint needs the token again.
    if (
      channel &&
      (provider === "honk" || provider === "telegram") &&
      values.serverUrl &&
      !values.token
    )
      errors.token =
        provider === "honk"
          ? m.notification_honk_rotation_help()
          : m.notification_telegram_rotation_help();
    setFieldErrors(errors);
    if (Object.keys(errors).length) {
      document.getElementById(`channel-${Object.keys(errors)[0]}`)?.focus();
      return;
    }
    setPending(true);
    try {
      const secrets = Object.fromEntries(
        Object.entries(values).filter(([key]) =>
          descriptor.fields.some((f) => f.key === key && f.secret),
        ),
      );
      const publicFields = Object.fromEntries(
        Object.entries(values).filter(
          ([key]) => !descriptor.fields.some((f) => f.key === key && f.secret),
        ),
      );
      const secretClear = clear.filter((k) =>
        descriptor.fields.some((f) => f.key === k && f.secret),
      );
      await api(
        `/api/teams/${teamId}/notifications/channels${channel ? `/${channel.id}` : ""}`,
        {
          name: name.trim(),
          provider,
          siteIds,
          status,
          parameters: channel ? publicFields : values,
          ...(channel
            ? {
                version: channel.version,
                clear: clear.filter((k) => !secretClear.includes(k)),
                ...(Object.keys(secrets).length || secretClear.length
                  ? {
                      credentialPatch: {
                        version: channel.credentialVersion,
                        parameters: secrets,
                        clear: secretClear,
                      },
                    }
                  : {}),
              }
            : { idempotencyKey: idem.current }),
        },
        channel ? "PATCH" : "POST",
      );
      toast.success(m.notification_saved());
      onSaved();
    } catch (e) {
      setError(message(e));
      toast.error(message(e));
    } finally {
      setPending(false);
    }
  }
  const fieldError = (key: string) =>
    fieldErrors[key] ? (
      <p
        id={`channel-${key}-error`}
        role="alert"
        className="text-xs text-destructive"
      >
        {fieldErrors[key]}
      </p>
    ) : null;
  const providerField = (field: (typeof descriptor.fields)[number]) => (
    <NotificationField
      key={field.key}
      id={`channel-${field.key}`}
      label={labels[field.key] || field.label}
    >
      <Input
        id={`channel-${field.key}`}
        type={
          field.inputType === "url"
            ? "url"
            : field.inputType === "email"
              ? "email"
              : field.secret
              ? "password"
              : field.type === "integer"
                ? "number"
                : "text"
        }
        min={field.min}
        maxLength={field.maxLength}
        autoComplete="off"
        autoCapitalize="none"
        spellCheck={false}
        value={parameters[field.key] ?? (!channel ? (field.default ?? "") : "")}
        onChange={(e) => {
          setParameters((p) => ({ ...p, [field.key]: e.target.value }));
          setClear((c) => c.filter((k) => k !== field.key));
          setFieldErrors((v) => ({ ...v, [field.key]: "" }));
        }}
        placeholder={
          channel && field.secret
            ? m.notification_configured()
            : (field.placeholder ?? field.default)
        }
        aria-invalid={!!fieldErrors[field.key]}
        aria-describedby={
          fieldErrors[field.key] ? `channel-${field.key}-error` : undefined
        }
        disabled={pending || clear.includes(field.key)}
      />
      {fieldError(field.key)}
      {channel && !field.required && (
        <Label className="flex min-h-8 items-center gap-2 text-xs font-normal text-muted-foreground">
          <Checkbox
            disabled={pending}
            checked={clear.includes(field.key)}
            onCheckedChange={(v) =>
              setClear((c) =>
                v ? [...c, field.key] : c.filter((k) => k !== field.key),
              )
            }
          />
          {m.notification_clear()}
        </Label>
      )}
    </NotificationField>
  );
  return (
    <form onSubmit={submit} noValidate className="flex min-h-0 flex-1 flex-col">
      <Tabs
        className="min-h-0 flex-1 gap-0"
        value={provider}
        onValueChange={(value) => {
          setProvider(value as NotificationProvider);
          setParameters({});
          setClear([]);
          setFieldErrors({});
        }}
      >
        <div className="overflow-y-auto px-4 py-4 sm:px-6 sm:py-5">
          {" "}
          {/* Providers do not all fit 320px: scroll left-aligned inside the grey track, never overflow it. */}
          <TabsList
            ref={tabsRef}
            aria-label={m.notification_provider()}
            className="w-full justify-start overflow-x-auto [scrollbar-width:none]"
          >
            {notificationProviderDescriptors.map((p) => (
              <TabsTrigger
                key={p.id}
                className="min-w-max flex-1 basis-0 px-2 text-xs sm:text-sm"
                value={p.id}
                disabled={pending || (!!channel && provider !== p.id)}
              >
                {p.id === "email" ? m.notification_provider_email() : p.id === "feishu" ? m.notification_provider_feishu() : p.name}
              </TabsTrigger>
            ))}
          </TabsList>
          <TabsContent value={provider} className="mt-4 space-y-4 sm:mt-5 sm:space-y-5">
            <NotificationField label={m.notification_name()} id="channel-name">
              <Input
                id="channel-name"
                value={name}
                onChange={(e) => {
                  setName(e.target.value);
                  setFieldErrors((v) => ({ ...v, name: "" }));
                }}
                maxLength={100}
                disabled={pending}
                placeholder={m.notification_name_placeholder()}
                aria-invalid={!!fieldErrors.name}
                aria-describedby={
                  fieldErrors.name ? "channel-name-error" : undefined
                }
              />
              {fieldError("name")}
            </NotificationField>
            <p className="text-xs leading-5 text-muted-foreground">
              {providerHelp[provider]}
            </p>
            {channel && (provider === "bark" || provider === "telegram" || provider === "honk") && (
              <p className="text-xs leading-5 text-muted-foreground">
                {provider === "bark"
                  ? m.notification_bark_rotation_help()
                  : provider === "honk"
                    ? m.notification_honk_rotation_help()
                    : m.notification_telegram_rotation_help()}
              </p>
            )}
            {descriptor.fields
              .filter((f) => f.required && f.key !== "serverUrl")
              .map(providerField)}
            <div className="grid gap-4 sm:grid-cols-[1fr_150px]">
              <div id="channel-siteIds" tabIndex={-1} className="min-w-0">
                <NotificationChecks
                  label={m.notification_sites()}
                  options={sites.map((s) => ({
                    id: s.id,
                    name: s.name || s.domain,
                  }))}
                  value={siteIds}
                  onChange={(ids) => {
                    setSiteIds(ids);
                    setFieldErrors((v) => ({ ...v, siteIds: "" }));
                  }}
                  disabled={pending}
                />
                {fieldError("siteIds")}
              </div>
              <NotificationField
                label={m.notification_status()}
                id="channel-status"
              >
                <NotificationSelect
                  id="channel-status"
                  value={status}
                  disabled={pending}
                  options={["paused", "active"].map((value) => ({
                    value,
                    label: notificationStatus()[value as "paused" | "active"],
                  }))}
                  onChange={(v) => setStatus(v as typeof status)}
                />
              </NotificationField>
            </div>
            {descriptor.fields.some(
              (f) => !f.required || f.key === "serverUrl",
            ) && (
              <details className="group" open={undefined}>
                <summary className="flex cursor-pointer list-none items-center gap-1.5 text-sm text-muted-foreground [&::-webkit-details-marker]:hidden">
                  <ChevronDown className="size-4 transition-transform group-open:rotate-180" />
                  {m.notification_more_options()}
                </summary>
                <div className="mt-4 space-y-4">
                  {descriptor.fields
                    .filter((f) => !f.required || f.key === "serverUrl")
                    .map(providerField)}
                </div>
              </details>
            )}
            <p className="text-xs leading-5 text-muted-foreground">
              {channel
                ? m.notification_secret_edit()
                : m.notification_secret_create()}
            </p>
            <Feedback error={error} />
          </TabsContent>
        </div>
      </Tabs>
      <NotificationFormFooter pending={pending} onCancel={onCancel} />
    </form>
  );
}

export function RuleForm({
  teamId,
  sites,
  channels,
  rule,
  onSaved,
  onCancel,
  onPending,
}: {
  teamId: string;
  sites: Site[];
  channels: NotificationChannel[];
  rule?: NotificationRule;
  onSaved: () => void;
  onCancel: () => void;
  onPending: (value: boolean) => void;
}) {
  const defaults = validNotificationRule({
    kind: "daily",
    siteIds: ["placeholder"],
    channelIds: ["placeholder"],
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  });
  const [config, setConfig] = useState({
      ...defaults,
      ...rule?.config,
      dayOfMonth: rule?.config.dayOfMonth ?? defaults.dayOfMonth,
      siteIds: rule?.config.siteIds ?? [],
      channelIds: rule?.config.channelIds ?? [],
    }),
    [name, setName] = useState(rule?.name ?? ""),
    [status, setStatus] = useState(rule?.status ?? "draft"),
    [filters, setFilters] = useState(
      JSON.stringify(rule?.config.filters ?? [], null, 2),
    ),
    [goals, setGoals] = useState(rule?.config.goals.join(", ") ?? ""),
    [takeOwnership, setTakeOwnership] = useState(false),
    [pending, setPending] = useState(false),
    [error, setError] = useState("");
  const idem = useRef(crypto.randomUUID()),
    patch = (key: string, value: unknown) =>
      setConfig((c) => ({ ...c, [key]: value }));
  const types = {
    daily: m.notification_daily(),
    weekly: m.notification_weekly(),
    monthly: m.notification_monthly(),
    threshold: m.notification_threshold(),
    change: m.notification_change(),
    event: m.notification_event(),
    anomaly: m.anomaly_kind(),
  };
  const anomaly = config.kind === "anomaly",
    alert = !["daily", "weekly", "monthly"].includes(config.kind),
    metricOptions = [
      "visitors",
      "visits",
      "pageviews",
      "events",
      "bounce_rate",
      "visit_duration",
      "views_per_visit",
    ];
  const numbers = [
    { key: "windowMinutes", label: m.notification_window(), min: 5, max: 1440 },
    {
      key: "threshold",
      label: m.notification_threshold_value(),
      min: -1e12,
      max: 1e12,
    },
    {
      key: "minVisitors",
      label: m.notification_min_visitors(),
      min: 0,
      max: 1e9,
    },
    {
      key: "consecutive",
      label: m.notification_consecutive(),
      min: 1,
      max: 12,
    },
    {
      key: "cooldownMinutes",
      label: m.notification_cooldown(),
      min: 5,
      max: 10080,
    },
  ];
  useEffect(() => {
    onPending(pending);
    return () => onPending(false);
  }, [pending, onPending]);
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (pending) return;
    setError("");
    if (!name.trim()) {
      setError(m.notification_required());
      setStep("report");
      return;
    }
    if (!config.siteIds.length) {
      setError(m.notification_select_sites());
      setStep("report");
      return;
    }
    if (!config.channelIds.length) {
      setError(m.notification_select_channels());
      setStep("delivery");
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(filters);
      if (!Array.isArray(parsed)) throw Error();
    } catch {
      setError(m.notification_invalid_json());
      return;
    }
    setPending(true);
    try {
      const definition = validNotificationRule({
        ...config,
        filters: parsed,
        goals: goals
          .split(",")
          .map((g) => g.trim())
          .filter(Boolean),
      });
      await api(
        `/api/teams/${teamId}/notifications/rules${rule ? `/${rule.id}` : ""}`,
        {
          name,
          status,
          config: definition,
          ...(rule
            ? { version: rule.version, takeOwnership }
            : { idempotencyKey: idem.current }),
        },
        rule ? "PATCH" : "POST",
      );
      toast.success(m.notification_saved());
      onSaved();
    } catch (e) {
      setError(message(e));
      toast.error(message(e));
    } finally {
      setPending(false);
    }
  }
  const [step, setStep] = useState<"report" | "delivery">("report");
  const metricNames: Record<string, string> = {
    visitors: m.visitors_8b358d(),
    visits: m.notification_visits(),
    pageviews: m.pageviews_cdf0bd(),
    events: m.notification_events_metric(),
    bounce_rate: m.bounce_rate_2ec91d(),
    visit_duration: m.visit_duration_a7d86f(),
    views_per_visit: m.views_per_visit_aa3b65(),
  };
  return (
    <form onSubmit={submit} noValidate className="flex min-h-0 flex-1 flex-col">
      <Tabs
        value={step}
        onValueChange={(value) => setStep(value as typeof step)}
        className="min-h-0 flex-1 gap-0"
      >
        <div className="shrink-0 px-4 pb-1 sm:px-6">
          <TabsList aria-label={m.notification_rules()}>
            <TabsTrigger value="report">
              {m.notification_report_content()}
            </TabsTrigger>
            <TabsTrigger value="delivery">
              {m.notification_delivery_setup()}
            </TabsTrigger>
          </TabsList>
        </div>
        <div className="overflow-y-auto px-4 py-4 sm:px-6 sm:py-5">
          <TabsContent
            value="report"
            forceMount
            hidden={step !== "report"}
            className="space-y-5"
          >
            <NotificationField label={m.notification_name()} id="rule-name">
              <Input
                id="rule-name"
                value={name}
                disabled={pending}
                onChange={(e) => setName(e.target.value)}
                maxLength={100}
              />
            </NotificationField>
            <div className="grid gap-4 sm:grid-cols-2">
              <NotificationField label={m.notification_type()} id="rule-type">
                <NotificationSelect
                  id="rule-type"
                  value={config.kind}
                  disabled={pending}
                  options={Object.entries(types).map(([value, label]) => ({
                    value,
                    label,
                  }))}
                  onChange={(v) => {
                    patch("kind", v);
                    if (v === "event") patch("metric", "events");
                    if (
                      v === "anomaly" &&
                      !["visitors", "pageviews", "events"].includes(
                        config.metric,
                      )
                    )
                      patch("metric", "visitors");
                  }}
                />
              </NotificationField>
              <NotificationChecks
                disabled={pending}
                label={m.notification_sites()}
                options={sites.map((s) => ({
                  id: s.id,
                  name: s.name || s.domain,
                }))}
                value={config.siteIds}
                onChange={(v) => patch("siteIds", v)}
              />
            </div>
            {anomaly && (
              <div className="space-y-4">
                <p className="text-sm leading-6 text-muted-foreground">
                  {m.anomaly_help()}
                </p>
                {rule?.config.kind === "anomaly" &&
                  ["learning", "low_volume"].includes(rule.lastState ?? "") && (
                    <p
                      role="status"
                      className="rounded-md border border-border bg-muted/40 px-3 py-2 text-sm leading-6"
                    >
                      {rule.lastState === "learning"
                        ? m.anomaly_learning()
                        : m.anomaly_low_volume()}
                    </p>
                  )}
                <div className="grid gap-4 sm:grid-cols-2">
                  <NotificationField
                    label={m.notification_metric()}
                    id="rule-metric"
                  >
                    <NotificationSelect
                      disabled={pending}
                      id="rule-metric"
                      value={config.metric}
                      options={["visitors", "pageviews", "events"].map(
                        (value) => ({ value, label: metricNames[value]! }),
                      )}
                      onChange={(v) => patch("metric", v)}
                    />
                  </NotificationField>
                  <NotificationField
                    label={m.anomaly_granularity()}
                    id="rule-anomaly-granularity"
                  >
                    <NotificationSelect
                      disabled={pending}
                      id="rule-anomaly-granularity"
                      value={config.anomalyGranularity}
                      options={[
                        { value: "hour", label: m.anomaly_hour() },
                        { value: "day", label: m.anomaly_day() },
                      ]}
                      onChange={(v) => patch("anomalyGranularity", v)}
                    />
                  </NotificationField>
                  <NotificationField
                    label={m.anomaly_direction()}
                    id="rule-anomaly-direction"
                  >
                    <NotificationSelect
                      disabled={pending}
                      id="rule-anomaly-direction"
                      value={config.anomalyDirection}
                      options={[
                        { value: "both", label: m.anomaly_both() },
                        { value: "spike", label: m.anomaly_spike() },
                        { value: "drop", label: m.anomaly_drop() },
                      ]}
                      onChange={(v) => patch("anomalyDirection", v)}
                    />
                  </NotificationField>
                  <NotificationField
                    label={m.anomaly_sensitivity()}
                    id="rule-anomaly-sensitivity"
                  >
                    <NotificationSelect
                      disabled={pending}
                      id="rule-anomaly-sensitivity"
                      value={config.anomalySensitivity}
                      options={[
                        { value: "low", label: m.anomaly_low() },
                        { value: "medium", label: m.anomaly_medium() },
                        { value: "high", label: m.anomaly_high() },
                      ]}
                      onChange={(v) => patch("anomalySensitivity", v)}
                    />
                  </NotificationField>
                </div>
                {config.metric === "events" && (
                  <p className="text-xs leading-5 text-muted-foreground">
                    {m.anomaly_conversions_help()}
                  </p>
                )}
              </div>
            )}
            {alert && !anomaly && (
              <>
                <div className="grid gap-4 sm:grid-cols-2">
                  <NotificationField
                    label={m.notification_metric()}
                    id="rule-metric"
                  >
                    <NotificationSelect
                      disabled={pending}
                      id="rule-metric"
                      value={config.metric}
                      options={metricOptions.map((value) => ({
                        value,
                        label: metricNames[value]!,
                      }))}
                      onChange={(v) => patch("metric", v)}
                    />
                  </NotificationField>
                  <NotificationField
                    label={m.notification_operator()}
                    id="rule-operator"
                  >
                    <NotificationSelect
                      disabled={pending}
                      id="rule-operator"
                      value={config.operator}
                      options={[
                        { value: "above", label: m.notification_above() },
                        { value: "below", label: m.notification_below() },
                      ]}
                      onChange={(v) => patch("operator", v)}
                    />
                  </NotificationField>
                </div>
                <div className="grid gap-4 sm:grid-cols-2">
                  {numbers.slice(0, 2).map((n) => (
                    <NotificationField
                      key={n.key}
                      id={`rule-${n.key}`}
                      label={n.label}
                    >
                      <Input
                        disabled={pending}
                        id={`rule-${n.key}`}
                        type="number"
                        min={n.min}
                        max={n.max}
                        step={n.key === "threshold" ? "any" : 1}
                        value={Number(config[n.key as keyof typeof config])}
                        onChange={(e) => patch(n.key, Number(e.target.value))}
                      />
                    </NotificationField>
                  ))}
                </div>
              </>
            )}
            {!anomaly && (
              <NotificationChecks
                disabled={pending}
                label={m.notification_metrics()}
                options={metricOptions.map((id) => ({
                  id,
                  name: metricNames[id]!,
                }))}
                value={config.metrics}
                onChange={(v) => patch("metrics", v)}
              />
            )}
            <details
              className="group"
              open={
                config.kind === "event" ||
                (anomaly && config.metric === "events")
                  ? true
                  : undefined
              }
            >
              <summary className="flex cursor-pointer list-none items-center gap-1.5 text-sm text-muted-foreground [&::-webkit-details-marker]:hidden">
                <ChevronDown className="size-4 group-open:rotate-180" />
                {m.notification_filters_goals()}
              </summary>
              <div className="mt-4 space-y-4">
                <NotificationField
                  label={m.notification_goals()}
                  id="rule-goals"
                >
                  <Input
                    disabled={pending}
                    id="rule-goals"
                    value={goals}
                    onChange={(e) => setGoals(e.target.value)}
                  />
                </NotificationField>
                <NotificationField
                  label={m.notification_filters()}
                  id="rule-filters"
                >
                  <Textarea
                    disabled={pending}
                    id="rule-filters"
                    className="min-h-24 font-mono text-xs"
                    value={filters}
                    onChange={(e) => setFilters(e.target.value)}
                  />
                  <p className="text-xs leading-5 text-muted-foreground">
                    {m.notification_filters_help()}
                  </p>
                </NotificationField>
              </div>
            </details>
            {!anomaly && (
              <Label className="flex min-h-10 items-center gap-2 font-normal">
                <Checkbox
                  disabled={pending}
                  checked={config.includeSeo}
                  onCheckedChange={(v) => patch("includeSeo", v === true)}
                />
                {m.notification_seo()}
              </Label>
            )}
          </TabsContent>
          <TabsContent
            value="delivery"
            forceMount
            hidden={step !== "delivery"}
            className="space-y-5"
          >
            <NotificationChecks
              disabled={pending}
              label={m.notification_channels()}
              options={channels
                .filter(
                  (c) =>
                    c.status !== "archived" || config.channelIds.includes(c.id),
                )
                .map((c) => ({
                  id: c.id,
                  name: `${c.name} · ${notificationStatus()[c.status]}`,
                }))}
              value={config.channelIds}
              onChange={(v) => patch("channelIds", v)}
            />
            <div className="grid gap-4 sm:grid-cols-2">
              <NotificationField
                label={m.notification_timezone()}
                id="rule-timezone"
              >
                <Input
                  disabled={pending}
                  id="rule-timezone"
                  value={config.timezone}
                  onChange={(e) => patch("timezone", e.target.value)}
                  placeholder="Asia/Shanghai"
                />
              </NotificationField>
              <NotificationField
                label={m.notification_language()}
                id="rule-language"
              >
                <NotificationSelect
                  disabled={pending}
                  id="rule-language"
                  value={config.language}
                  options={[
                    { value: "en", label: "English" },
                    { value: "zh", label: "中文" },
                  ]}
                  onChange={(v) => patch("language", v)}
                />
              </NotificationField>
            </div>
            {!alert ? (
              <div className="grid gap-4 sm:grid-cols-2">
                <div className="min-w-0 space-y-2 sm:col-span-2">
                  <NotificationField
                    label={m.notification_template()}
                    id="rule-template"
                  >
                    <NotificationSelect
                      id="rule-template"
                      value={config.template}
                      disabled={pending}
                      options={[
                        {
                          value: "overview",
                          label: m.notification_template_overview(),
                        },
                        {
                          value: "trend",
                          label: m.notification_template_trend(),
                        },
                        {
                          value: "sites",
                          label: m.notification_template_sites(),
                        },
                      ]}
                      onChange={(v) => patch("template", v)}
                    />
                  </NotificationField>
                  <p className="text-xs leading-5 text-muted-foreground">
                    {m.notification_template_hint()}
                  </p>
                </div>
                <NotificationField label={m.notification_hour()} id="rule-hour">
                  <Input
                    disabled={pending}
                    id="rule-hour"
                    type="number"
                    min={0}
                    max={23}
                    value={config.hour}
                    onChange={(e) => patch("hour", Number(e.target.value))}
                  />
                </NotificationField>
                <NotificationField
                  label={m.notification_minute()}
                  id="rule-minute"
                >
                  <Input
                    disabled={pending}
                    id="rule-minute"
                    type="number"
                    min={0}
                    max={59}
                    value={config.minute}
                    onChange={(e) => patch("minute", Number(e.target.value))}
                  />
                </NotificationField>
                {config.kind === "weekly" && (
                  <NotificationField
                    label={m.notification_weekday()}
                    id="rule-weekday"
                  >
                    <Input
                      disabled={pending}
                      id="rule-weekday"
                      type="number"
                      min={0}
                      max={6}
                      value={config.weekday}
                      onChange={(e) => patch("weekday", Number(e.target.value))}
                    />
                  </NotificationField>
                )}
                {config.kind === "monthly" && (
                  <div className="min-w-0 space-y-2 sm:col-span-2">
                    <NotificationField
                      label={m.notification_day_of_month()}
                      id="rule-dayOfMonth"
                    >
                      <Input
                        disabled={pending}
                        id="rule-dayOfMonth"
                        type="number"
                        min={1}
                        max={28}
                        value={config.dayOfMonth ?? 1}
                        onChange={(e) =>
                          patch("dayOfMonth", Number(e.target.value))
                        }
                      />
                    </NotificationField>
                    <p className="text-xs leading-5 text-muted-foreground">
                      {m.notification_day_of_month_help()}
                    </p>
                  </div>
                )}
              </div>
            ) : (
              <>
                <div className="grid gap-4 sm:grid-cols-2">
                  {numbers
                    .slice(2)
                    .filter((n) => !anomaly || n.key !== "consecutive")
                    .map((n) => (
                    <NotificationField
                      key={n.key}
                      id={`rule-${n.key}`}
                      label={
                        anomaly && n.key === "minVisitors"
                          ? m.anomaly_min_volume()
                          : n.label
                      }
                    >
                      <Input
                        disabled={pending}
                        id={`rule-${n.key}`}
                        type="number"
                        min={n.min}
                        max={n.max}
                        value={Number(config[n.key as keyof typeof config])}
                        onChange={(e) => patch(n.key, Number(e.target.value))}
                      />
                    </NotificationField>
                  ))}
                </div>
                {anomaly && (
                  <p className="text-xs leading-5 text-muted-foreground">
                    {m.anomaly_min_volume_help()}
                  </p>
                )}
                <Label className="flex min-h-10 items-center gap-2 font-normal">
                  <Checkbox
                    disabled={pending}
                    checked={config.recovery}
                    onCheckedChange={(v) => patch("recovery", v === true)}
                  />
                  {m.notification_recovery()}
                </Label>
              </>
            )}
            <NotificationField label={m.notification_status()} id="rule-status">
              <NotificationSelect
                disabled={pending}
                id="rule-status"
                value={status}
                options={["draft", "active", "paused"].map((value) => ({
                  value,
                  label:
                    notificationStatus()[
                      value as "draft" | "active" | "paused"
                    ],
                }))}
                onChange={(v) => setStatus(v as typeof status)}
              />
            </NotificationField>
            {(rule?.grantId || rule?.authorizationRevoked) && (
              <div className="space-y-1">
                <Label className="flex min-h-10 items-center gap-2 font-normal">
                  <Checkbox
                    disabled={pending}
                    checked={takeOwnership}
                    onCheckedChange={(v) => setTakeOwnership(v === true)}
                  />
                  {m.notification_takeover()}
                </Label>
                <p className="text-xs leading-5 text-muted-foreground">
                  {m.notification_takeover_help()}
                </p>
              </div>
            )}
          </TabsContent>
          <Feedback error={error} />
        </div>
      </Tabs>
      <NotificationFormFooter pending={pending} onCancel={onCancel} />
    </form>
  );
}
