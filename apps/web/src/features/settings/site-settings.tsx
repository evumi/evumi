import { PublicSettingsPanel } from "./public-settings";
import * as m from "@evumi/i18n/messages";
import { settingSections } from "../../lib/site-routes";
import { GoogleConnection } from '../details/seo-page';
import { Ga4Import } from './ga4-import';
import { ImportSettings } from './import-settings';
import { TrackingInstallation } from './tracking-installation';
import { SiteDetails } from './site-details';
import { McpSettings } from './mcp-settings';
import { PaymentSettingsPanel } from './payments-settings';
import { AiIntegration } from './ai-integration';
import { AnnotationSettings } from '../reports/annotations';
import { SiteRetentionSection, SiteExportSection, SiteDeleteSection } from './danger-zone';
import { useEffect, useState, useRef, type ReactNode } from "react";
import { Link } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@evumi/ui/components/button";
import { Input } from "@evumi/ui/components/input";
import { Textarea } from "@evumi/ui/components/textarea";
import { Label } from "@evumi/ui/components/label";
import { Checkbox } from "@evumi/ui/components/checkbox";
import { Card, CardContent } from "@evumi/ui/components/card";
import {
  Select,
  SelectTrigger,
  SelectContent,
  SelectItem,
  SelectValue,
} from "@evumi/ui/components/select";
import {
  Dialog,
  DialogContent,
  DialogTitle,
  DialogHeader,
  DialogDescription,
} from "@evumi/ui/components/dialog";
import { Skeleton } from "@evumi/ui/components/skeleton";
import { ErrorState, formatNumber } from "@evumi/ui";
import {
  ArrowLeft,
  Rocket,
  Plug,
  Users,
  CircleCheck,
  FileText,
  Shield,
  TriangleAlert,
  Code2,
  Plus,
  Pencil,
  Trash2,
  Check,
  ChevronDown,
  ExternalLink,
  Download,
  BookOpen,
  Eye,
  Flag,
} from "lucide-react";
import {
  COMMON_CURRENCIES,
  isIsoCurrency,
  trackerFeatures,
  type Site,
  type SitePreferences,
  type SiteMember,
  type GoalDefinition,
} from "@evumi/shared";
import { api } from "../../lib/api";
import { formatGoalRule } from "../../lib/goal-rule";
import { TimezoneSelect } from "../../components/timezone-select";
export { TimezoneSelect };

function trackerFeatureCopy(feature: (typeof trackerFeatures)[number]) {
  switch (feature.id) {
    case "outbound-links":
      return { label: m.tracker_feature_outbound_links_label(), description: m.tracker_feature_outbound_links_desc() };
    case "file-downloads":
      return { label: m.tracker_feature_file_downloads_label(), description: m.tracker_feature_file_downloads_desc() };
    case "tagged-events":
      return { label: m.tracker_feature_tagged_events_label(), description: m.tracker_feature_tagged_events_desc() };
    case "pageview-props":
      return { label: m.tracker_feature_pageview_props_label(), description: m.tracker_feature_pageview_props_desc() };
    case "hash":
      return { label: m.tracker_feature_hash_label(), description: m.tracker_feature_hash_desc() };
    case "revenue":
      return { label: m.tracker_feature_revenue_label(), description: m.tracker_feature_revenue_desc() };
    case "web-vitals":
      return { label: m.vitals_feature_label(), description: m.vitals_feature_desc() };
    case "js-errors":
      return { label: m.errors_feature_label(), description: m.errors_feature_desc() };
  }
}
type Settings = {
  site: Site;
  preferences: SitePreferences;
  canManage: boolean;
  aliases: { domain: string }[];
  demo: { eventCount: number; dataset: string } | null;
};
const sections = [
  { id: "general", get label() { return m.general_f3f905(); }, icon: Rocket },
  { id: "visibility", get label() { return m.public_settings_title(); }, icon: Eye },
  { id: "people", get label() { return m.members_6e6d6d(); }, icon: Users },
  { id: "goals", get label() { return m.goals_57060c(); }, icon: CircleCheck },
  { id: "properties", get label() { return m.custom_properties_9d31ff(); }, icon: FileText },
  { id: "annotations", get label() { return m.annotations_title(); }, icon: Flag },
  { id: "integrations", get label() { return m.integrations_4115d6(); }, icon: Plug },
  { id: "imports", get label() { return m.historical_imports_c8c968(); }, icon: Download },
  { id: "installation", get label() { return m.installation_6dcf6f(); }, icon: Code2 },
  { id: "ai", get label() { return m.ai_integration_44feff(); }, icon: BookOpen },
  { id: "mcp", label: "MCP", icon: Plug },
  { id: "countries", get label() { return m.countries_0cc659(); }, icon: Shield, child: true },
  { id: "ip", get label() { return m.ip_addresses_572c01(); }, icon: Shield, child: true },
  { id: "pages", get label() { return m.pages_452c7b(); }, icon: Shield, child: true },
  { id: "hostnames", get label() { return m.hostnames_0224c3(); }, icon: Shield, child: true },
  { id: "danger", get label() { return m.danger_zone_cd8412(); }, icon: TriangleAlert },
];

function Section({
  title,
  description,
  children,
}: {
  title: string;
  description: string;
  children: ReactNode;
}) {
  return (
    <Card className="gap-0 py-0">
      <CardContent className="p-5 sm:p-6">
        <div className="mb-6 border-b border-border pb-5">
          <h2 className="text-base font-medium">{title}</h2>
          <p className="mt-1.5 text-sm leading-6 text-muted-foreground">
            {description}
          </p>
        </div>
        {children}
      </CardContent>
    </Card>
  );
}
function Feedback({
  error,
  success,
}: {
  error?: Error | null;
  success?: boolean;
}) {
  return (
    <>
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error.message}
        </p>
      )}
      {success && (
        <p
          role="status"
          className="flex items-center gap-1.5 text-sm text-success"
        >
          <Check className="size-4" />
          {m.saved_1bd91a()} </p>
      )}
    </>
  );
}
function Field({
  label,
  id,
  children,
  hint,
}: {
  label: string;
  id: string;
  children: ReactNode;
  hint?: string;
}) {
  return (
    <div className="space-y-2">
      <Label htmlFor={id}>{label}</Label>
      {children}
      {hint && (
        <p className="text-xs leading-5 text-muted-foreground">{hint}</p>
      )}
    </div>
  );
}
export function SiteSettings({
  site,
  section = "general",
  importSource = "csv",
  onImport,
  onSection,
  onSiteChanged,
}: {
  site: Site;
  section?: string;
  importSource?: "csv" | "umami" | "ce" | "ga4";
  onImport: (source: "csv" | "umami" | "ce" | "ga4") => void;
  onSection: (value: string) => void;
  onSiteChanged: (site: Site) => void;
}) {
  const query = useQuery({
    queryKey: ["site-settings", site.id],
    queryFn: () => api<Settings>(`/api/sites/${site.id}/settings`),
  });
  const current = settingSections.includes(section) ? section : "general";
  return (
    <div className="pb-8">
      <Link
        to="/$domain"
        params={{ domain: site.domain }}
        search={{}}
        className="mb-2 inline-flex items-center gap-2 text-sm font-medium text-primary hover:underline"
      >
        <ArrowLeft className="size-4" />
        {m.back_to_analytics_1e7f03()} </Link>
      <h1 className="break-words border-b border-border pb-6 text-2xl font-semibold tracking-tight sm:text-[28px]">
        {site.domain} {m.settings_b81608()} </h1>
      <div className="mt-7 grid min-w-0 grid-cols-1 items-start gap-6 md:grid-cols-[220px_minmax(0,1fr)]">
        <div className="md:hidden">
          <Select value={current} onValueChange={onSection}>
            <SelectTrigger aria-label={m.site_settings_sections_95c027()} className="h-11">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {sections.map((s) => (
                <SelectItem key={s.id} value={s.id}>
                  {s.child ? m.block_fa375f() : ""}
                  {s.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <nav
          aria-label={m.site_settings_f0cac3()}
          className="hidden min-w-0 space-y-1 md:block"
        >
          {sections.map((s) => (
            <div key={s.id}>
              {s.id === "countries" && (
                <div className="mt-2 flex h-10 items-center gap-3 px-3 text-sm text-muted-foreground">
                  <Shield className="size-4" />
                  {m.traffic_exclusions_3d89b8()} <ChevronDown className="ml-auto size-3" />
                </div>
              )}
              <Button
                variant="ghost"
                aria-current={current === s.id ? "page" : undefined}
                onClick={() => onSection(s.id)}
                className={`h-10 w-full justify-start gap-3 text-sm font-normal ${s.child ? "pl-10" : ""} ${current === s.id ? "bg-muted font-medium" : "text-muted-foreground"}`}
              >
                {!s.child && <s.icon className="size-4" />}
                {s.label}
              </Button>
            </div>
          ))}
        </nav>
        <div className="min-w-0">
          {query.error ? (
            <ErrorState error={query.error} />
          ) : query.isPending ? (
            <Skeleton className="h-96" />
          ) : (
            <SettingsContent
              key={site.id + current}
              site={site}
              settings={query.data}
              section={current}
              importSource={importSource}
              onImport={onImport}
              onSection={onSection}
              onSiteChanged={onSiteChanged}
            />
          )}
        </div>
      </div>
    </div>
  );
}
function SettingsContent({
  site,
  settings,
  section,
  importSource,
  onImport,
  onSection,
  onSiteChanged,
}: {
  site: Site;
  settings: Settings;
  section: string;
  importSource: "csv" | "umami" | "ce" | "ga4";
  onImport: (source: "csv" | "umami" | "ce" | "ga4") => void;
  onSection: (v: string) => void;
  onSiteChanged: (s: Site) => void;
}) {
  if (section === "visibility") return <PublicSettingsPanel site={settings.site} canManage={settings.canManage} />;
  if (section === "imports") return <div className="space-y-6">
    <ImportSettings site={site} canManage={settings.canManage} source={importSource} onSource={onImport}/>
    <SiteExportSection site={site} />
  </div>;
  if (section === "mcp") return <McpSettings siteId={site.id}/>;
  if (section === "ai") return <AiIntegration siteId={site.id} onSection={onSection}/>;
  if (section === "integrations") return <div className="space-y-6">
    <PaymentSettingsPanel siteId={site.id}/>
    <Section title="Google Analytics 4" description={m.authorize_google_select_a_property_0b0429()}>
      <Ga4Import site={site} canManage={settings.canManage} onStarted={()=>onImport('ga4')}/>
      <Button variant="link" className="mt-3 px-0" onClick={()=>onImport('ga4')}>{m.view_ga4_imports_d3494b()}</Button>
    </Section>
    <Section title="Plausible" description={m.migrate_existing_plausible_data_to_2aca28()}>
      <div className="divide-y divide-border">
        <div className="flex flex-col items-start gap-3 pb-5 sm:flex-row sm:items-center sm:justify-between sm:gap-6"><div className="min-w-0"><h3 className="text-sm font-medium">{m.csv_history_d7d2f6()}</h3><p className="mt-1 text-sm leading-6 text-muted-foreground">{m.upload_zip_csv_or_csv_3242a7()}</p></div><Button variant="outline" className="shrink-0" iconLeft={<Download/>} onClick={()=>onImport('csv')}>{m.import_csv_e56378()}</Button></div>
        <div className="flex flex-col items-start gap-3 pt-5 sm:flex-row sm:items-center sm:justify-between sm:gap-6"><div className="min-w-0"><h3 className="text-sm font-medium">{m.ce_raw_data_ffc67d()}</h3><p className="mt-1 text-sm leading-6 text-muted-foreground">{m.upload_a_migration_folder_to_2d84c4()}</p></div><Button variant="outline" className="shrink-0" iconLeft={<Download/>} onClick={()=>onImport('ce')}>{m.migrate_ce_data_16f23e()}</Button></div>
      </div>
    </Section>
    <Section title="Google Search Console" description={m.connect_search_data_to_view_b7063b()}>
      <GoogleConnection site={site}/><Button asChild variant="link" className="mt-3 px-0"><Link to="/$domain/$view" params={{domain:site.domain,view:"seo"}} search={{}}>{m.open_seo_report_e62d3a()}</Link></Button>
    </Section>
  </div>;
  if (section === "general")
    return (
      <div className="space-y-6">
        <SiteDetails site={settings.site} preferences={settings.preferences} canManage={settings.canManage} aliases={settings.aliases} onSiteChanged={onSiteChanged}/>
        <RevenueSettings site={site} settings={settings} />
        <GeneralForm
          site={site}
          settings={settings}
          field="timezone"
          onSiteChanged={onSiteChanged}
        />
        <Section
          title={m.website_installation_748a69()}
          description={m.choose_interactions_to_track_get_2d27df()}
        >
          <Button onClick={() => onSection("installation")}>{m.check_installation_8c53c1()}</Button>
        </Section>
        {settings.demo && (
          <p className="text-xs text-muted-foreground">
            {m.demo_site_submitted_ba9716()} {formatNumber(settings.demo.eventCount)}{" "}
            {m.synthetic_events_for_exploring_reports_6eb1c1()} </p>
        )}
      </div>
    );
  if (section === "goals") return <GoalsSettings site={site} />;
  if (section === "annotations") return <Section title={m.annotations_title()} description={m.annotations_settings_description()}>
    <AnnotationSettings site={site} />
  </Section>;
  if (section === "people")
    return <PeopleSettings site={site} canManage={settings.canManage} />;
  if (section === "properties")
    return <PropertySettings site={site} settings={settings} />;
  if (section === "installation")
    return <InstallationSettings site={site} settings={settings} />;
  if (section === "danger")
    return (
      <div className="space-y-6">
        <PauseSettings site={site} settings={settings} />
        <SiteRetentionSection site={site} canManage={settings.canManage} />
        <SiteDeleteSection site={site} canManage={settings.canManage} />
      </div>
    );
  if (section === "hostnames") return <div className="space-y-6">
    <HostnameAllowSettings site={site} settings={settings}/>
    <ShieldSettings site={site} settings={settings} section={section}/>
  </div>;
  if (section === "ip") return <div className="space-y-6">
    <DatacenterSetting site={site} settings={settings}/>
    <ShieldSettings site={site} settings={settings} section={section}/>
  </div>;
  return <ShieldSettings site={site} settings={settings} section={section} />;
}
function usePreferenceSave(siteId: string) {
  const client = useQueryClient();
  return useMutation({meta:{successMessage:m.settings_saved_bd03c0()},
    mutationFn: (value: Partial<SitePreferences>) =>
      api<SitePreferences>(
        `/api/sites/${siteId}/settings/preferences`,
        value,
        "PUT",
      ),
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: ["site-settings", siteId] });
      await client.invalidateQueries({ queryKey: ["properties"] });
      await client.invalidateQueries({ queryKey: ["filter-properties"] });
    },
  });
}
function RevenueSettings({
  site,
  settings,
}: {
  site: Site;
  settings: Settings;
}) {
  const client = useQueryClient();
  const initialCurrency = settings.preferences.reportingCurrency || "";
  const initialIsCustom =
    !!initialCurrency && !(COMMON_CURRENCIES as readonly string[]).includes(initialCurrency);
  const [mode, setMode] = useState<string>(
    !initialCurrency ? "__none__" : initialIsCustom ? "__custom__" : initialCurrency,
  );
  const [customCurrency, setCustomCurrency] = useState(
    initialIsCustom ? initialCurrency : "",
  );
  const [rates, setRates] = useState<[string, string][]>(
    Object.entries(settings.preferences.exchangeRates || {}).map(([code, rate]) => [
      code,
      String(rate),
    ]),
  );
  const [validationError, setValidationError] = useState<Error | null>(null);
  const save = usePreferenceSave(site.id);
  const reportingCurrency =
    mode === "__none__"
      ? ""
      : mode === "__custom__"
        ? customCurrency.trim().toUpperCase()
        : mode;

  return (
    <Section
      title={m.revenue_settings_title()}
      description={m.revenue_settings_description()}
    >
      <form
        className="space-y-5"
        onSubmit={(event) => {
          event.preventDefault();
          setValidationError(null);
          if (reportingCurrency && !isIsoCurrency(reportingCurrency)) {
            setValidationError(new Error(m.revenue_invalid_rate()));
            return;
          }
          const exchangeRates: Record<string, number> = {};
          if (reportingCurrency) {
            const seen = new Set<string>();
            for (const [rawCode, rawRate] of rates) {
              const code = rawCode.trim().toUpperCase();
              const rate = Number(rawRate);
              if (!code && !rawRate.trim()) continue;
              if (!isIsoCurrency(code) || !Number.isFinite(rate) || rate <= 0) {
                setValidationError(new Error(m.revenue_invalid_rate()));
                return;
              }
              if (seen.has(code)) {
                setValidationError(new Error(m.revenue_duplicate_currency()));
                return;
              }
              seen.add(code);
              if (code === reportingCurrency) {
                if (rate !== 1) {
                  setValidationError(new Error(m.revenue_invalid_rate()));
                  return;
                }
                continue;
              }
              exchangeRates[code] = rate;
            }
          }
          save.mutate(
            {
              reportingCurrency: (reportingCurrency || null) as unknown as string | undefined,
              exchangeRates: (reportingCurrency ? exchangeRates : null) as unknown as Record<string, number> | undefined,
            },
            {
              onSuccess: () => {
                void client.invalidateQueries({
                  predicate: (q) => q.queryKey.includes(site.id),
                });
              },
            },
          );
        }}
      >
        <div className="grid max-w-lg gap-3 sm:grid-cols-2">
          <Field
            id="reporting-currency"
            label={m.revenue_reporting_currency_label()}
            hint={m.revenue_reporting_currency_hint()}
          >
            <Select
              value={mode}
              disabled={!settings.canManage || save.isPending}
              onValueChange={(value) => {
                setMode(value);
                setValidationError(null);
                save.reset();
              }}
            >
              <SelectTrigger id="reporting-currency" className="h-11">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="__none__">{m.revenue_reporting_currency_none()}</SelectItem>
                {COMMON_CURRENCIES.map((code) => (
                  <SelectItem key={code} value={code}>
                    {code}
                  </SelectItem>
                ))}
                <SelectItem value="__custom__">{m.revenue_currency_custom()}</SelectItem>
              </SelectContent>
            </Select>
          </Field>
          {mode === "__custom__" && (
            <Field
              id="reporting-currency-custom"
              label={m.revenue_currency_custom_label()}
            >
              <Input
                id="reporting-currency-custom"
                className="h-11 font-mono uppercase"
                maxLength={3}
                placeholder="SEK"
                disabled={!settings.canManage || save.isPending}
                value={customCurrency}
                onChange={(e) => {
                  setCustomCurrency(e.target.value.toUpperCase());
                  setValidationError(null);
                  save.reset();
                }}
              />
            </Field>
          )}
        </div>

        {reportingCurrency && (
          <div className="space-y-3 border-t border-border pt-5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="min-w-0">
                <p className="text-sm font-medium">{m.revenue_exchange_rates_label()}</p>
                <p className="mt-0.5 text-xs leading-5 text-muted-foreground">
                  {m.revenue_exchange_rates_hint({ currency: reportingCurrency })}
                </p>
              </div>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="min-h-11 sm:min-h-9"
                disabled={!settings.canManage || save.isPending || rates.length >= 50}
                onClick={() => {
                  setRates([...rates, ["", ""]]);
                  setValidationError(null);
                  save.reset();
                }}
              >
                <Plus className="size-3.5" />
                {m.revenue_add_rate()}
              </Button>
            </div>
            {rates.map(([code, rate], index) => (
              <div
                key={index}
                className="grid max-w-lg grid-cols-[minmax(0,1fr)_44px] items-end gap-2"
              >
                <div className="grid min-w-0 gap-2 sm:grid-cols-2">
                  <Field
                    id={`exchange-rate-code-${index}`}
                    label={m.revenue_source_currency()}
                  >
                    <Input
                      id={`exchange-rate-code-${index}`}
                      className="h-11 font-mono uppercase"
                      maxLength={3}
                      placeholder="EUR"
                      disabled={!settings.canManage || save.isPending}
                      value={code}
                      onChange={(e) => {
                        setRates(
                          rates.map((entry, i) =>
                            i === index ? [e.target.value.toUpperCase(), entry[1]] : entry,
                          ),
                        );
                        setValidationError(null);
                        save.reset();
                      }}
                    />
                  </Field>
                  <Field
                    id={`exchange-rate-val-${index}`}
                    label={m.revenue_rate_value({ currency: reportingCurrency })}
                  >
                    <Input
                      id={`exchange-rate-val-${index}`}
                      type="number"
                      step="any"
                      min="0"
                      className="h-11 tabular-nums"
                      placeholder="1.10"
                      disabled={!settings.canManage || save.isPending}
                      value={rate}
                      onChange={(e) => {
                        setRates(
                          rates.map((entry, i) =>
                            i === index ? [entry[0], e.target.value] : entry,
                          ),
                        );
                        setValidationError(null);
                        save.reset();
                      }}
                    />
                  </Field>
                </div>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="size-11"
                  disabled={!settings.canManage || save.isPending}
                  aria-label={m.revenue_remove_rate({ p0: index + 1 })}
                  onClick={() => {
                    setRates(rates.filter((_, i) => i !== index));
                    setValidationError(null);
                    save.reset();
                  }}
                >
                  <Trash2 className="size-4" />
                </Button>
              </div>
            ))}
          </div>
        )}

        <Feedback error={validationError || save.error} success={save.isSuccess} />
        <Button
          type="submit"
          className="min-h-11 sm:min-h-9"
          disabled={!settings.canManage || save.isPending}
        >
          {save.isPending ? m.saving_ff509c() : m.revenue_save_settings()}
        </Button>
      </form>
    </Section>
  );
}
function GeneralForm({
  site,
  settings,
  field,
  onSiteChanged,
}: {
  site: Site;
  settings: Settings;
  field: "domain" | "timezone";
  onSiteChanged: (s: Site) => void;
}) {
  const [value, setValue] = useState(site[field]),
    client = useQueryClient();
  const save = useMutation({meta:{successMessage:m.saved_1bd91a()},
    mutationFn: () =>
      api<Site>(
        `/api/sites/${site.id}/settings/general`,
        { [field]: value },
        "PUT",
      ),
    onSuccess: async (updated) => {
      await Promise.all([
        client.invalidateQueries({ queryKey: ["workspace"] }),
        client.invalidateQueries({ queryKey: ["site-access"] }),
        client.invalidateQueries({ queryKey: ["site-settings", site.id] }),
      ]);
      onSiteChanged(updated);
    },
  });
  return (
    <Section
      title={field === "domain" ? m.website_domain_db993e() : m.website_timezone_2ce832()}
      description={
        field === "domain"
          ? m.moved_to_a_new_domain_ed0922()
          : m.sets_report_date_boundaries_all_cd3e0a()
      }
    >
      <form
        className="space-y-5"
        onSubmit={(e) => {
          e.preventDefault();
          save.mutate();
        }}
      >
        <div className="max-w-sm">
          <Field
            id={"site-" + field}
            label={field === "domain" ? m.domain_222952() : m.report_timezone_f23415()}
          >
            {field === "domain" ? (
              <Input
                id="site-domain"
                value={value}
                onChange={(e) => setValue(e.target.value)}
                required
                disabled={!settings.canManage}
                className="h-11"
              />
            ) : (
              <TimezoneSelect
                value={value}
                onChange={setValue}
                disabled={!settings.canManage}
              />
            )}
          </Field>
        </div>
        {field === "domain" && settings.aliases.length > 0 && (
          <p className="text-xs text-muted-foreground">
            {m.still_accepting_events_for_list({ domains: settings.aliases.map((a) => a.domain).join(m.list_separator()) })}
          </p>
        )}
        <Feedback error={save.error} success={save.isSuccess} />
        <Button
          type="submit"
          disabled={
            !settings.canManage || save.isPending || value === site[field]
          }
        >
          {save.isPending
            ? m.saving_ff509c()
            : field === "domain"
              ? m.change_domain_0a0ec1()
              : m.save_timezone_63f22e()}
        </Button>
      </form>
    </Section>
  );
}
function InstallationSettings({
  site,
  settings,
}: {
  site: Site;
  settings: Settings;
}) {
  const [features, setFeatures] = useState(
      settings.preferences.trackerFeatures,
    ),
    [origin, setOrigin] = useState("");
  useEffect(() => setOrigin(location.origin), []);
  const save = usePreferenceSave(site.id);
  return (
    <div className="space-y-6">
      <Section
        title={m.install_the_analytics_script_330f1f()}
        description={m.copy_the_script_or_select_58d5dd()}
      >
        <TrackingInstallation visitorIdentity={settings.preferences.visitorIdentity} site={site} features={features} origin={origin}/>
      </Section>
      <Section
        title={m.tracking_options_bb1795()}
        description={m.the_html_script_reflects_selected_f032eb()}
      >
        <div className="space-y-5">
          {trackerFeatures.map((feature) => {
            const copy = trackerFeatureCopy(feature);
            return (
            <div key={feature.id} className="flex items-start gap-3">
              <Checkbox
                id={feature.id}
                className="mt-0.5"
                disabled={!settings.canManage}
                checked={features.includes(feature.id)}
                onCheckedChange={(checked) =>
                  setFeatures(
                    checked
                      ? [...features, feature.id]
                      : features.filter((v) => v !== feature.id),
                  )
                }
              />
              <div>
                <Label htmlFor={feature.id}>{copy.label}</Label>
                <p className="mt-1 text-xs leading-5 text-muted-foreground">
                  {copy.description}{feature.id === "revenue" && !settings.preferences.clientRevenue && m.client_side_revenue_is_disabled_1d1225()}
                </p>
              </div>
            </div>
            );
          })}
          <Feedback error={save.error} />
          <Button
            disabled={!settings.canManage || save.isPending}
            onClick={() => save.mutate({ trackerFeatures: features })}
          >
            {m.save_options_347b4d()} </Button>
        </div>
      </Section>
    </div>
  );
}
function GoalsSettings({ site }: { site: Site }) {
  const opener = useRef<HTMLButtonElement|null>(null);
  const restoreFocus=(e:Event)=>{e.preventDefault();if(opener.current?.isConnected)opener.current.focus();else document.querySelector<HTMLButtonElement>('[data-add-goal]')?.focus();};
  const client = useQueryClient(),
    [draft, setDraft] = useState<(Partial<GoalDefinition> & {propertyEntries?:[string,string][];currencyMode?:string}) | null>(null),
    [remove, setRemove] = useState<GoalDefinition | null>(null);
  const query = useQuery({
    queryKey: ["goal-definitions", site.id],
    queryFn: () => api<GoalDefinition[]>(`/api/sites/${site.id}/goals`),
  });
  const refresh = () => {
    void client.invalidateQueries({ queryKey: ["goal-definitions", site.id] });
    void client.invalidateQueries({ queryKey: ["goals"] });
    void client.invalidateQueries({ queryKey: ["filter-goals", site.id] });
    void client.invalidateQueries({ queryKey: ["goal-templates", site.id] });
    void client.invalidateQueries({predicate: q=>q.queryKey.includes(site.id)});
  };
  const save = useMutation({meta:{successMessage:m.saved_1bd91a()},
      mutationFn: () => {
        const entries=draft?.propertyEntries||[];
        if(new Set(entries.map(([k])=>k)).size!==entries.length) throw new Error(m.property_names_must_be_unique_9232a6());
        const currency = draft?.kind === "event" && draft.currency?.trim() ? draft.currency.trim().toUpperCase() : undefined;
        return api(`/api/sites/${site.id}/goals${draft?.id ? "/" + draft.id : ""}`, {
          name: draft?.name,
          kind: draft?.kind,
          value: draft?.value,
          scrollThreshold: draft?.scrollThreshold,
          customProps: Object.fromEntries(entries),
          ...(currency ? { currency } : {}),
        }, draft?.id ? "PUT" : "POST");
      },
      onSuccess: () => {
        setDraft(null);
        refresh();
      },
    }),
    del = useMutation({meta:{successMessage:m.deleted_077a6d()},
      mutationFn: () =>
        api(`/api/sites/${site.id}/goals/${remove!.id}`, undefined, "DELETE"),
      onSuccess: () => {
        setRemove(null);
        refresh();
      },
    });
  return (
    <Section
      title={m.conversion_goals_9caa16()}
      description={m.track_page_visits_custom_events_5168c9()}
    >
      <div className="mb-5 flex justify-end">
        <Button
          data-add-goal
          disabled={site.canEdit === false}
          onClick={(e) => {
            opener.current=e.currentTarget;
            save.reset();
            setDraft({ name: "", kind: "event", value: "" });
          }}
        >
          <Plus />
          {m.add_goal_e15714()} </Button>
      </div>
      {query.error ? (
        <ErrorState error={query.error} />
      ) : query.isPending ? (
        <Skeleton className="h-40" />
      ) : query.data.length ? (
        <div className="divide-y divide-border">
          {query.data.map((goal) => (
            <div key={goal.id} className="flex min-w-0 items-center gap-3 py-4">
              <CircleCheck className="size-4 shrink-0 text-muted-foreground" />
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-medium">{goal.name}</p>
                <p className="mt-1 truncate text-xs text-muted-foreground">
                  {formatGoalRule(goal)}{goal.currency ? ` · ${goal.currency}` : ""}
                </p>
              </div>
              {site.canEdit !== false && (
                <>
                  <Button
                    variant="ghost"
                    size="icon"
                    aria-label={m.edit_value_8865ac({p0: goal.name})}
                    onClick={(e) => {
                      opener.current=e.currentTarget;
                      save.reset();
                      setDraft({
                        ...goal,
                        propertyEntries: Object.entries(goal.customProps || {}),
                        currencyMode: !goal.currency
                          ? "__none__"
                          : (COMMON_CURRENCIES as readonly string[]).includes(goal.currency)
                            ? goal.currency
                            : "__custom__",
                      });
                    }}
                  >
                    <Pencil className="size-4" />
                  </Button>
                  <Button
                    variant="ghost"
                    size="icon"
                    aria-label={m.delete_value_242ad2({p0: goal.name})}
                    onClick={(e) => {opener.current=e.currentTarget;del.reset();setRemove(goal);}}
                  >
                    <Trash2 className="size-4 text-muted-foreground" />
                  </Button>
                </>
              )}
            </div>
          ))}
        </div>
      ) : (
        <p className="py-8 text-center text-sm text-muted-foreground">
          {m.add_your_first_goal_to_18ad3e()} </p>
      )}
      <Dialog open={!!draft} onOpenChange={(open) => !open && setDraft(null)}>
        <DialogContent className="max-h-[85dvh] overflow-y-auto" onCloseAutoFocus={restoreFocus}>
          <DialogHeader>
            <DialogTitle>{draft?.id ? m.edit_goal_127636() : m.add_goal_e15714()}</DialogTitle>
            <DialogDescription>
              {m.existing_events_can_be_queried_8f5d61()} </DialogDescription>
          </DialogHeader>
          {draft && (
            <form
              className="space-y-5"
              onSubmit={(e) => {
                e.preventDefault();
                save.mutate();
              }}
            >
              <Field id="goal-name" label={m.goal_name_cb9877()}>
                <Input
                  id="goal-name"
                  value={draft.name || ""}
                  onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                  required
                />
              </Field>
              <Field id="goal-kind" label={m.type_ba4001()}>
                <Select
                  value={draft.scrollThreshold!==undefined?'scroll':draft.kind}
                  onValueChange={(kind) => setDraft({ ...draft, kind:kind==='event'?'event':'page', scrollThreshold:kind==='scroll'?50:undefined,propertyEntries:kind==='event'?draft.propertyEntries:[],customProps:undefined,currency:kind==='event'?draft.currency:undefined,currencyMode:kind==='event'?draft.currencyMode:'__none__' })}
                >
                  <SelectTrigger id="goal-kind">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="event">{m.custom_event_430dfe()}</SelectItem>
                    <SelectItem value="page">{m.page_visit_874ff1()}</SelectItem>
                    <SelectItem value="scroll">{m.scroll_depth_503fce()}</SelectItem>
                  </SelectContent>
                </Select>
              </Field>
              <Field
                id="goal-value"
                label={draft.kind === "page" ? m.page_path_c481e0() : m.event_name_cb48b5()}
              >
                <Input
                  id="goal-value"
                  value={draft.value || ""}
                  placeholder={draft.kind === "page" ? "/thank-you" : "Signup"}
                  onChange={(e) =>
                    setDraft({ ...draft, value: e.target.value })
                  }
                  required
                />
              </Field>
              {draft.kind==='page' && <p className="text-xs leading-5 text-muted-foreground">{m.use_or_to_match_paths_fc4573()}</p>}
              {draft.scrollThreshold!==undefined && <Field id="goal-scroll" label={m.minimum_scroll_depth_e9adef()}><Input id="goal-scroll" type="number" min={0} max={100} step={1} required value={Number.isFinite(draft.scrollThreshold)?draft.scrollThreshold:''} onChange={e=>setDraft({...draft,scrollThreshold:e.target.value===''?NaN:Number(e.target.value)})}/></Field>}
              {draft.kind==='event' && <div className="space-y-3">
                <div className="grid gap-3 sm:grid-cols-2">
                  <Field id="goal-currency" label={m.revenue_currency_label()} hint={m.revenue_currency_hint()}>
                    <Select
                      value={draft.currencyMode || (!draft.currency ? "__none__" : (COMMON_CURRENCIES as readonly string[]).includes(draft.currency) ? draft.currency : "__custom__")}
                      onValueChange={(value) =>
                        setDraft({
                          ...draft,
                          currencyMode: value,
                          currency: value === "__none__" ? undefined : value === "__custom__" ? (draft.currency || "") : value,
                        })
                      }
                    >
                      <SelectTrigger id="goal-currency" className="h-11">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="__none__">{m.revenue_currency_none()}</SelectItem>
                        {COMMON_CURRENCIES.map((code) => (
                          <SelectItem key={code} value={code}>{code}</SelectItem>
                        ))}
                        <SelectItem value="__custom__">{m.revenue_currency_custom()}</SelectItem>
                      </SelectContent>
                    </Select>
                  </Field>
                  {draft.currencyMode === "__custom__" && (
                    <Field id="goal-currency-custom" label={m.revenue_currency_custom_label()}>
                      <Input
                        id="goal-currency-custom"
                        className="h-11 font-mono uppercase"
                        maxLength={3}
                        placeholder="SEK"
                        value={draft.currency || ""}
                        onChange={(e) => setDraft({ ...draft, currency: e.target.value.toUpperCase() })}
                      />
                    </Field>
                  )}
                </div>
                <div className="flex items-center justify-between gap-2"><span className="text-sm font-medium">{m.property_conditions_b838b3()}</span><Button type="button" variant="ghost" size="sm" disabled={(draft.propertyEntries?.length||0)>=3} onClick={()=>setDraft({...draft,propertyEntries:[...(draft.propertyEntries||[]),['','']]})}><Plus className="size-3.5"/>{m.add_condition_236878()}</Button></div>
                {!!draft.propertyEntries?.length && <p className="text-xs text-muted-foreground">{m.all_conditions_must_match_up_94c9b5()}</p>}
                {draft.propertyEntries?.map(([key,value],i)=><div key={i} className="grid grid-cols-[minmax(0,1fr)_44px] items-end gap-2"><div className="grid min-w-0 gap-2 sm:grid-cols-2"><Field id={`goal-prop-key-${i}`} label={m.property_name_a6f92a()}><Input id={`goal-prop-key-${i}`} required maxLength={200} value={key} placeholder="plan" onChange={e=>setDraft({...draft,propertyEntries:draft.propertyEntries!.map((p,n)=>n===i?[e.target.value,p[1]]:p)})}/></Field><Field id={`goal-prop-value-${i}`} label={m.equals_4bc69a()}><Input id={`goal-prop-value-${i}`} required maxLength={2000} value={value} placeholder="pro" onChange={e=>setDraft({...draft,propertyEntries:draft.propertyEntries!.map((p,n)=>n===i?[p[0],e.target.value]:p)})}/></Field></div><Button type="button" variant="ghost" size="icon" className="size-11" aria-label={m.remove_property_condition_value_f66666({p0: i+1})} onClick={()=>setDraft({...draft,propertyEntries:draft.propertyEntries!.filter((_,n)=>n!==i)})}><Trash2 className="size-4"/></Button></div>)}
              </div>}
              <Feedback error={save.error} />
              <Button disabled={save.isPending}>{m.save_goal_6fc469()}</Button>
            </form>
          )}
        </DialogContent>
      </Dialog>
      <Dialog open={!!remove} onOpenChange={(open) => !open && setRemove(null)}>
        <DialogContent onCloseAutoFocus={restoreFocus}>
          <DialogHeader>
            <DialogTitle>{m.delete_goal_confirm({ name: remove?.name || "" })}</DialogTitle>
            <DialogDescription>
              {m.only_the_goal_configuration_is_8ead94()} </DialogDescription>
          </DialogHeader>
          <Feedback error={del.error} />
          <div className="flex justify-end gap-2">
            <Button variant="outline" onClick={() => setRemove(null)}>
              {m.cancel_2cd0f3()} </Button>
            <Button
              variant="destructive"
              disabled={del.isPending}
              onClick={() => del.mutate()}
            >
              {m.delete_goal_b528ac()} </Button>
          </div>
        </DialogContent>
      </Dialog>
    </Section>
  );
}
function PropertySettings({
  site,
  settings,
}: {
  site: Site;
  settings: Settings;
}) {
  const [hidden, setHidden] = useState(settings.preferences.hiddenProperties),
    save = usePreferenceSave(site.id);
  const query = useQuery({
    queryKey: ["setting-properties", site.id],
    queryFn: () => api<string[]>(`/api/sites/${site.id}/settings/properties`),
  });
  return (
    <Section
      title={m.custom_properties_9d31ff()}
      description={m.choose_event_properties_to_show_358ac3()}
    >
      <div className="space-y-5">
        {query.error ? (
          <ErrorState error={query.error} />
        ) : query.isPending ? (
          <Skeleton className="h-32" />
        ) : query.data.length ? (
          query.data.map((key) => (
            <div key={key} className="flex min-h-10 items-center gap-3">
              <Checkbox
                id={"prop-" + key}
                disabled={!settings.canManage}
                checked={!hidden.includes(key)}
                onCheckedChange={(checked) =>
                  setHidden(
                    checked
                      ? hidden.filter((v) => v !== key)
                      : [...hidden, key],
                  )
                }
              />
              <Label htmlFor={"prop-" + key} className="break-all font-mono">
                {key}
              </Label>
            </div>
          ))
        ) : (
          <p className="py-5 text-sm text-muted-foreground">
            {m.no_properties_received_yet_attach_f3843c()} </p>
        )}
        <Feedback error={save.error} />
        <Button
          disabled={
            !settings.canManage || save.isPending || !query.data?.length
          }
          onClick={() => save.mutate({ hiddenProperties: hidden })}
        >
          {m.save_properties_c911d9()} </Button>
      </div>
    </Section>
  );
}
function PeopleSettings({
  site,
  canManage,
}: {
  site: Site;
  canManage: boolean;
}) {
  const [open, setOpen] = useState(false),
    [email, setEmail] = useState(""),
    [role, setRole] = useState("viewer"),
    [remove, setRemove] = useState<SiteMember | null>(null),
    client = useQueryClient();
  const query = useQuery({
    queryKey: ["site-people", site.id],
    queryFn: () => api<SiteMember[]>(`/api/sites/${site.id}/settings/people`),
  });
  const save = useMutation({meta:{successMessage:m.saved_1bd91a()},
      mutationFn: () =>
        api(`/api/sites/${site.id}/settings/people`, { email, role }),
      onSuccess: () => {
        setOpen(false);
        void client.invalidateQueries({ queryKey: ["site-people", site.id] });
      },
    }),
    del = useMutation({meta:{successMessage:m.deleted_077a6d()},
      mutationFn: () =>
        api(
          `/api/sites/${site.id}/settings/people/${remove!.id}`,
          undefined,
          "DELETE",
        ),
      onSuccess: () => {
        setRemove(null);
        void client.invalidateQueries({ queryKey: ["site-people", site.id] });
      },
    });
  const labels: Record<string, string> = {
    owner: m.owner_43a7f4(),
    admin: m.administrator_e19796(),
    editor: m.editor_e129fa(),
    viewer: m.viewer_392a69(),
  };
  return (
    <Section
      title={m.members_and_access_09a1b1()}
      description={m.team_members_inherit_team_permissions_ad6dae()}
    >
      <div className="mb-4 flex justify-end">
        <Button
          disabled={!canManage}
          onClick={() => {
            save.reset();
            setEmail("");
            setOpen(true);
          }}
        >
          <Plus />
          {m.add_site_member_b990c8()} </Button>
      </div>
      {query.error ? (
        <ErrorState error={query.error} />
      ) : query.isPending ? (
        <Skeleton className="h-40" />
      ) : (
        <div className="divide-y divide-border">
          {query.data.map((member) => (
            <div key={member.id} className="flex items-center gap-3 py-4">
              <span className="flex size-9 shrink-0 items-center justify-center rounded-full bg-muted text-sm font-medium">
                {member.name[0]}
              </span>
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-medium">{member.name}</p>
                <p className="mt-1 truncate text-xs text-muted-foreground">
                  {member.email}
                </p>
              </div>
              <div className="text-right text-xs">
                <p>{labels[member.role]}</p>
                <p className="mt-1 text-muted-foreground">
                  {member.scope === "team" ? m.team_access_343daf() : m.this_site_only_a403aa()}
                </p>
              </div>
              {canManage && member.scope === "site" && (
                <Button
                  size="icon"
                  variant="ghost"
                  aria-label={m.remove_value_912bb1({p0: member.name})}
                  onClick={() => setRemove(member)}
                >
                  <Trash2 className="size-4" />
                </Button>
              )}
            </div>
          ))}
        </div>
      )}
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{m.add_site_member_b990c8()}</DialogTitle>
            <DialogDescription>
              {m.enter_an_email_registered_on_80e24c()} </DialogDescription>
          </DialogHeader>
          <form
            className="space-y-5"
            onSubmit={(e) => {
              e.preventDefault();
              save.mutate();
            }}
          >
            <Field label={m.email_730752()} id="member-email">
              <Input
                id="member-email"
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                required
              />
            </Field>
            <Field label={m.role_c47b54()} id="member-role">
              <Select value={role} onValueChange={setRole}>
                <SelectTrigger id="member-role">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="viewer">{m.viewer_read_only_reports_e4d42d()}</SelectItem>
                  <SelectItem value="editor">
                    {m.editor_manage_goals_and_funnels_bc19f2()} </SelectItem>
                </SelectContent>
              </Select>
            </Field>
            <Feedback error={save.error} />
            <Button disabled={save.isPending}>{m.add_member_ad9737()}</Button>
          </form>
        </DialogContent>
      </Dialog>
      <Dialog open={!!remove} onOpenChange={(o) => !o && setRemove(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{m.remove_access_to_this_site_71116f()}</DialogTitle>
            <DialogDescription>
              {remove?.email} {m.will_no_longer_be_able_b02cf5()} </DialogDescription>
          </DialogHeader>
          <Feedback error={del.error} />
          <Button
            variant="destructive"
            onClick={() => del.mutate()}
            disabled={del.isPending}
          >
            {m.remove_member_d7e57c()} </Button>
        </DialogContent>
      </Dialog>
    </Section>
  );
}
function HostnameAllowSettings({site, settings}: {site: Site; settings: Settings}) {
  const rules = settings.preferences.allowedHostnames;
  const [enabled, setEnabled] = useState(rules !== null);
  const [text, setText] = useState((rules ?? []).join("\n"));
  const save = usePreferenceSave(site.id);
  return <Section title={m.allowed_hostnames_1e3e23()} description={m.only_collect_pages_matching_the_973f39()}>
    <form className="space-y-5" onSubmit={event => {
      event.preventDefault();
      save.mutate({allowedHostnames: enabled ? text.split("\n").map(value => value.trim()).filter(Boolean) : null});
    }}>
      <div className="flex items-center gap-3">
        <Checkbox id="hostname-allow-enabled" checked={enabled} disabled={!settings.canManage || save.isPending} onCheckedChange={value => {setEnabled(value === true); save.reset();}}/>
        <Label className="flex min-h-11 items-center" htmlFor="hostname-allow-enabled">{m.enable_hostname_allowlist_d5ea68()}</Label>
      </div>
      {enabled && <Field id="hostname-allow-rules" label={m.one_hostname_or_pattern_per_6ae60f()} hint={m.as_in_plausible_ce_and_a18d50()}>
        <Textarea id="hostname-allow-rules" className="min-h-40 max-w-lg font-mono text-sm" disabled={!settings.canManage || save.isPending} value={text} onChange={event => {setText(event.target.value); save.reset();}} placeholder={"example.com\n*.example.com"}/>
      </Field>}
      {enabled && !text.trim() && <p role="status" className="text-sm text-destructive">{m.the_allowlist_is_empty_saving_54b418()}</p>}
      <Feedback error={save.error}/>
      {save.isSuccess && <p role="status" className="text-sm text-muted-foreground">{m.hostname_allowlist_saved_ef3be6()}</p>}
      <Button disabled={!settings.canManage || save.isPending} aria-busy={save.isPending}>{save.isPending ? m.saving_6bdb44() : m.save_allowlist_c55342()}</Button>
    </form>
  </Section>;
}
function ShieldSettings({
  site,
  settings,
  section,
}: {
  site: Site;
  settings: Settings;
  section: string;
}) {
  const key =
      section === "countries"
        ? "blockedCountries"
        : section === "ip"
        ? "blockedIPs"
        : section === "pages"
          ? "blockedPages"
          : "blockedHostnames",
    title =
      section === "countries"
        ? m.block_countries_32f62c()
        : section === "ip"
        ? m.block_ip_addresses_622b57()
        : section === "pages"
          ? m.block_pages_2c994e()
          : m.block_hostnames_82a931();
  const [text, setText] = useState(settings.preferences[key].join("\n")),
    save = usePreferenceSave(site.id);
  return (
    <Section
      title={title}
      description={section === "countries" ? m.country_detection_uses_the_local_fc6fff() : m.new_events_matching_these_rules_ddc097()}
    >
      <form
        className="space-y-5"
        onSubmit={(e) => {
          e.preventDefault();
          save.mutate({
            [key]: text
              .split("\n")
              .map((v) => v.trim())
              .filter(Boolean),
          });
        }}
      >
        <Field
          id="shield-rules"
          label={m.one_rule_per_line_6a8287()}
          hint={
            section === "countries" ? m.two_letter_country_codes_one_cf0db3() : section === "ip"
              ? m.supports_ipv4_ipv6_and_cidr_76028a()
              : m.supports_wildcards_without_a_wildcard_272a37()
          }
        >
          <Textarea
            id="shield-rules"
            className="min-h-40 max-w-lg font-mono text-sm"
            disabled={!settings.canManage}
            value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder={
              section === "countries" ? "CN\nUS" : section === "ip"
                ? "192.0.2.1\n198.51.100.0/24"
                : section === "pages"
                  ? "/admin*\n/preview/*"
                  : "localhost\nstaging.example.com"
            }
          />
        </Field>
        <Feedback error={save.error} />
        <Button disabled={!settings.canManage || save.isPending}>
          {m.save_exclusion_rules_4a56a7()} </Button>
      </form>
    </Section>
  );
}
function DatacenterSetting({ site, settings }: { site: Site; settings: Settings }) {
  const save = usePreferenceSave(site.id),
    checked = save.isPending && save.variables?.excludeDatacenters !== undefined
      ? save.variables.excludeDatacenters
      : settings.preferences.excludeDatacenters;
  return (
    <Section title={m.datacenter_networks_title()} description={m.datacenter_networks_hint()}>
      <Label className="flex cursor-pointer items-center gap-3">
        <Checkbox
          checked={checked}
          disabled={!settings.canManage || save.isPending}
          onCheckedChange={(v) => save.mutate({ excludeDatacenters: v === true })}
        />
        <span className="text-sm font-medium">{m.datacenter_networks_label()}</span>
      </Label>
      <Feedback error={save.error} />
    </Section>
  );
}
function PauseSettings({ site, settings }: { site: Site; settings: Settings }) {
  const [confirm, setConfirm] = useState(false),
    save = usePreferenceSave(site.id),
    enabled = settings.preferences.collectionEnabled;
  return (
    <Section
      title={enabled ? m.pause_collection_c0d291() : m.resume_collection_0dc91c()}
      description={
        enabled
          ? m.stops_accepting_new_events_for_3e3d12()
          : m.this_site_is_not_accepting_c27f28()
      }
    >
      <Button
        variant={enabled ? "destructive" : "default"}
        disabled={!settings.canManage}
        onClick={() => setConfirm(true)}
      >
        {enabled ? m.pause_collection_933da8() : m.resume_collection_012f3c()}
      </Button>
      <Dialog open={confirm} onOpenChange={setConfirm}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              {enabled ? m.pause_8d12fc() : m.resume_e0534b()} {site.domain} {m.data_collection_06dd02()} </DialogTitle>
            <DialogDescription>
              {enabled
                ? m.visits_during_the_pause_will_973a09()
                : m.new_visits_will_be_tracked_7767e2()}
            </DialogDescription>
          </DialogHeader>
          <Feedback error={save.error} />
          <div className="flex justify-end gap-2">
            <Button variant="outline" onClick={() => setConfirm(false)}>
              {m.cancel_2cd0f3()} </Button>
            <Button
              variant={enabled ? "destructive" : "default"}
              disabled={save.isPending}
              onClick={() => save.mutate({ collectionEnabled: !enabled })}
            >
              {m.confirm_36f33a()}{enabled ? m.pause_8d12fc() : m.resume_e0534b()}
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </Section>
  );
}
