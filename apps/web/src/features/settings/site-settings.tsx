import { settingSections } from "../../lib/site-routes";
import { GoogleConnection } from '../details/seo-page';
import { Ga4Import } from './ga4-import';
import { ImportSettings } from './import-settings';
import { TrackingInstallation } from './tracking-installation';
import { SiteDetails } from './site-details';
import { McpSettings } from './mcp-settings';
import { AiIntegration } from './ai-integration';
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
} from "lucide-react";
import {
  trackerFeatures,
  type Site,
  type SitePreferences,
  type SiteMember,
  type GoalDefinition,
  goalRuleLabel,
} from "@evumi/shared";
import { api } from "../../lib/api";
type Settings = {
  site: Site;
  preferences: SitePreferences;
  canManage: boolean;
  aliases: { domain: string }[];
  demo: { eventCount: number; dataset: string } | null;
};
const sections = [
  { id: "general", label: "基本设置", icon: Rocket },
  { id: "visibility", label: "可见性", icon: Eye },
  { id: "people", label: "成员", icon: Users },
  { id: "goals", label: "目标", icon: CircleCheck },
  { id: "properties", label: "自定义属性", icon: FileText },
  { id: "integrations", label: "集成", icon: Plug },
  { id: "imports", label: "历史导入", icon: Download },
  { id: "installation", label: "安装脚本", icon: Code2 },
  { id: "ai", label: "AI 接入", icon: BookOpen },
  { id: "mcp", label: "MCP", icon: Plug },
  { id: "countries", label: "国家", icon: Shield, child: true },
  { id: "ip", label: "IP 地址", icon: Shield, child: true },
  { id: "pages", label: "页面", icon: Shield, child: true },
  { id: "hostnames", label: "主机名", icon: Shield, child: true },
  { id: "danger", label: "危险操作", icon: TriangleAlert },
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
          已保存
        </p>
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
  importSource?: "csv" | "ce" | "ga4";
  onImport: (source: "csv" | "ce" | "ga4") => void;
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
        返回统计
      </Link>
      <h1 className="break-words border-b border-border pb-6 text-2xl font-semibold tracking-tight sm:text-[28px]">
        {site.domain} 的设置
      </h1>
      <div className="mt-7 grid min-w-0 grid-cols-1 items-start gap-6 md:grid-cols-[220px_minmax(0,1fr)]">
        <div className="md:hidden">
          <Select value={current} onValueChange={onSection}>
            <SelectTrigger aria-label="站点设置分类" className="h-11">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {sections.map((s) => (
                <SelectItem key={s.id} value={s.id}>
                  {s.child ? "屏蔽 · " : ""}
                  {s.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <nav
          aria-label="站点设置"
          className="hidden min-w-0 space-y-1 md:block"
        >
          {sections.map((s) => (
            <div key={s.id}>
              {s.id === "countries" && (
                <div className="mt-2 flex h-10 items-center gap-3 px-3 text-sm text-muted-foreground">
                  <Shield className="size-4" />
                  流量屏蔽
                  <ChevronDown className="ml-auto size-3" />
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
  importSource: "csv" | "ce" | "ga4";
  onImport: (source: "csv" | "ce" | "ga4") => void;
  onSection: (v: string) => void;
  onSiteChanged: (s: Site) => void;
}) {
  if (section === "visibility") return <VisibilitySettings site={settings.site} canManage={settings.canManage} />;
  if (section === "imports") return <ImportSettings site={site} canManage={settings.canManage} source={importSource} onSource={onImport}/>;
  if (section === "mcp") return <McpSettings siteId={site.id}/>;
  if (section === "ai") return <AiIntegration siteId={site.id} onSection={onSection}/>;
  if (section === "integrations") return <div className="space-y-6">
    <Section title="Google Analytics 4" description="通过 Google 授权迁移历史访问数据，选择资源与日期后在后台导入。">
      <Ga4Import site={site} canManage={settings.canManage} onStarted={()=>onImport('ga4')}/>
      <Button variant="link" className="mt-3 px-0" onClick={()=>onImport('ga4')}>查看 GA4 导入记录</Button>
    </Section>
    <Section title="Plausible" description="把现有 Plausible 数据迁移到此站点，校验日期与数据量后再发布。">
      <div className="divide-y divide-border">
        <div className="flex flex-col items-start gap-3 pb-5 sm:flex-row sm:items-center sm:justify-between sm:gap-6"><div className="min-w-0"><h3 className="text-sm font-medium">CSV 历史数据</h3><p className="mt-1 text-sm leading-6 text-muted-foreground">上传 ZIP、CSV 或 CSV.gz，保留历史访问、来源、页面与目标汇总。</p></div><Button variant="outline" className="shrink-0" iconLeft={<Download/>} onClick={()=>onImport('csv')}>导入 CSV</Button></div>
        <div className="flex flex-col items-start gap-3 pt-5 sm:flex-row sm:items-center sm:justify-between sm:gap-6"><div className="min-w-0"><h3 className="text-sm font-medium">CE 原始数据</h3><p className="mt-1 text-sm leading-6 text-muted-foreground">上传迁移目录，保留事件、会话和历史汇总；校验后可选择迁移配置。</p></div><Button variant="outline" className="shrink-0" iconLeft={<Download/>} onClick={()=>onImport('ce')}>迁移 CE 数据</Button></div>
      </div>
    </Section>
    <Section title="Google Search Console" description="连接搜索数据，在 SEO 报表中查看曝光、点击与关键词排名。此连接与 GA4 导入分别管理。">
      <GoogleConnection site={site}/><Button asChild variant="link" className="mt-3 px-0"><Link to="/$domain/$view" params={{domain:site.domain,view:"seo"}} search={{}}>打开 SEO 报表</Link></Button>
    </Section>
  </div>;
  if (section === "general")
    return (
      <div className="space-y-6">
        <SiteDetails site={settings.site} preferences={settings.preferences} canManage={settings.canManage} aliases={settings.aliases} onSiteChanged={onSiteChanged}/>
        <GeneralForm
          site={site}
          settings={settings}
          field="timezone"
          onSiteChanged={onSiteChanged}
        />
        <Section
          title="网站安装"
          description="选择要统计的互动，获取脚本并查看数据接收状态。"
        >
          <Button onClick={() => onSection("installation")}>检查安装</Button>
        </Section>
        {settings.demo && (
          <p className="text-xs text-muted-foreground">
            演示站 · 已提交 {formatNumber(settings.demo.eventCount)}{" "}
            条合成事件，仅用于体验报表。
          </p>
        )}
      </div>
    );
  if (section === "goals") return <GoalsSettings site={site} />;
  if (section === "people")
    return <PeopleSettings site={site} canManage={settings.canManage} />;
  if (section === "properties")
    return <PropertySettings site={site} settings={settings} />;
  if (section === "installation")
    return <InstallationSettings site={site} settings={settings} />;
  if (section === "danger")
    return <PauseSettings site={site} settings={settings} />;
  if (section === "hostnames") return <div className="space-y-6">
    <HostnameAllowSettings site={site} settings={settings}/>
    <ShieldSettings site={site} settings={settings} section={section}/>
  </div>;
  return <ShieldSettings site={site} settings={settings} section={section} />;
}
function usePreferenceSave(siteId: string) {
  const client = useQueryClient();
  return useMutation({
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
  const save = useMutation({
    mutationFn: () =>
      api<Site>(
        `/api/sites/${site.id}/settings/general`,
        { [field]: value },
        "PUT",
      ),
    onSuccess: async (updated) => {
      await client.invalidateQueries({ queryKey: ["workspace"] });
      await client.invalidateQueries({ queryKey: ["site-settings", site.id] });
      onSiteChanged(updated);
    },
  });
  return (
    <Section
      title={field === "domain" ? "网站域名" : "网站时区"}
      description={
        field === "domain"
          ? "网站迁移到了新域名？更新后可以继续查看已有数据。"
          : "设置报表的日期边界，所有趋势与日期筛选均按此时区展示。"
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
            label={field === "domain" ? "域名" : "报表时区"}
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
            仍接收旧域名的事件：
            {settings.aliases.map((a) => a.domain).join("、")}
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
            ? "保存中…"
            : field === "domain"
              ? "更改域名"
              : "保存时区"}
        </Button>
      </form>
    </Section>
  );
}
export function TimezoneSelect({
  value,
  onChange,
  disabled,
}: {
  value: string;
  onChange: (v: string) => void;
  disabled?: boolean;
}) {
  const zones = [
    ...new Set([
      "UTC",
      "Asia/Shanghai",
      "Asia/Hong_Kong",
      "Asia/Tokyo",
      "Asia/Singapore",
      "America/New_York",
      "America/Los_Angeles",
      "Europe/London",
      value,
      ...Intl.supportedValuesOf("timeZone"),
    ]),
  ];
  return (
    <Select value={value} onValueChange={onChange} disabled={disabled}>
      <SelectTrigger id="site-timezone" aria-label="报表时区" className="h-11">
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {zones.map((zone) => (
          <SelectItem key={zone} value={zone}>
            {zone}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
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
        title="安装统计脚本"
        description="复制脚本，或选择你的框架查看接入步骤。"
      >
        <TrackingInstallation visitorIdentity={settings.preferences.visitorIdentity} site={site} features={features} origin={origin}/>
      </Section>
      <Section
        title="跟踪选项"
        description="HTML 脚本按所选能力生成，保存后替换网站中的脚本。框架 SDK 请使用向导中的初始化配置。"
      >
        <div className="space-y-5">
          {trackerFeatures.map((feature) => (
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
                <Label htmlFor={feature.id}>{feature.label}</Label>
                <p className="mt-1 text-xs leading-5 text-muted-foreground">
                  {feature.description}{feature.id === "revenue" && !settings.preferences.clientRevenue && " 当前站点未开启客户端收入，请先在基本设置中开启。"}
                </p>
              </div>
            </div>
          ))}
          <Feedback error={save.error} />
          <Button
            disabled={!settings.canManage || save.isPending}
            onClick={() => save.mutate({ trackerFeatures: features })}
          >
            保存选项
          </Button>
        </div>
      </Section>
    </div>
  );
}
function GoalsSettings({ site }: { site: Site }) {
  const opener = useRef<HTMLButtonElement|null>(null);
  const restoreFocus=(e:Event)=>{e.preventDefault();if(opener.current?.isConnected)opener.current.focus();else document.querySelector<HTMLButtonElement>('[data-add-goal]')?.focus();};
  const client = useQueryClient(),
    [draft, setDraft] = useState<(Partial<GoalDefinition> & {propertyEntries?:[string,string][]}) | null>(null),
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
  const save = useMutation({
      mutationFn: () => {
        const entries=draft?.propertyEntries||[];
        if(new Set(entries.map(([k])=>k)).size!==entries.length) throw new Error('属性名称不能重复');
        return api(`/api/sites/${site.id}/goals${draft?.id ? "/" + draft.id : ""}`, {...draft,customProps:Object.fromEntries(entries)}, draft?.id ? "PUT" : "POST");
      },
      onSuccess: () => {
        setDraft(null);
        refresh();
      },
    }),
    del = useMutation({
      mutationFn: () =>
        api(`/api/sites/${site.id}/goals/${remove!.id}`, undefined, "DELETE"),
      onSuccess: () => {
        setRemove(null);
        refresh();
      },
    });
  return (
    <Section
      title="转化目标"
      description="关注页面访问、自定义事件或滚动深度，查看访客转化。"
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
          添加目标
        </Button>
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
                  {goalRuleLabel(goal)}
                </p>
              </div>
              {site.canEdit !== false && (
                <>
                  <Button
                    variant="ghost"
                    size="icon"
                    aria-label={`编辑 ${goal.name}`}
                    onClick={(e) => {
                      opener.current=e.currentTarget;
                      save.reset();
                      setDraft({...goal,propertyEntries:Object.entries(goal.customProps||{})});
                    }}
                  >
                    <Pencil className="size-4" />
                  </Button>
                  <Button
                    variant="ghost"
                    size="icon"
                    aria-label={`删除 ${goal.name}`}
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
          添加第一个目标，开始观察转化。
        </p>
      )}
      <Dialog open={!!draft} onOpenChange={(open) => !open && setDraft(null)}>
        <DialogContent className="max-h-[85dvh] overflow-y-auto" onCloseAutoFocus={restoreFocus}>
          <DialogHeader>
            <DialogTitle>{draft?.id ? "编辑目标" : "添加目标"}</DialogTitle>
            <DialogDescription>
              已有事件可立即用于计算；配置不会创建新的访问数据。
            </DialogDescription>
          </DialogHeader>
          {draft && (
            <form
              className="space-y-5"
              onSubmit={(e) => {
                e.preventDefault();
                save.mutate();
              }}
            >
              <Field id="goal-name" label="目标名称">
                <Input
                  id="goal-name"
                  value={draft.name || ""}
                  onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                  required
                />
              </Field>
              <Field id="goal-kind" label="类型">
                <Select
                  value={draft.scrollThreshold!==undefined?'scroll':draft.kind}
                  onValueChange={(kind) => setDraft({ ...draft, kind:kind==='event'?'event':'page', scrollThreshold:kind==='scroll'?50:undefined,propertyEntries:kind==='event'?draft.propertyEntries:[],customProps:undefined })}
                >
                  <SelectTrigger id="goal-kind">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="event">自定义事件</SelectItem>
                    <SelectItem value="page">页面访问</SelectItem>
                    <SelectItem value="scroll">滚动深度</SelectItem>
                  </SelectContent>
                </Select>
              </Field>
              <Field
                id="goal-value"
                label={draft.kind === "page" ? "页面路径" : "事件名称"}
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
              {draft.kind==='page' && <p className="text-xs leading-5 text-muted-foreground">使用 * 或 ** 匹配任意路径，例如 /blog/* 包括子页面。</p>}
              {draft.scrollThreshold!==undefined && <Field id="goal-scroll" label="最小滚动深度（%）"><Input id="goal-scroll" type="number" min={0} max={100} step={1} required value={Number.isFinite(draft.scrollThreshold)?draft.scrollThreshold:''} onChange={e=>setDraft({...draft,scrollThreshold:e.target.value===''?NaN:Number(e.target.value)})}/></Field>}
              {draft.kind==='event' && <div className="space-y-3">
                <div className="flex items-center justify-between gap-2"><span className="text-sm font-medium">属性条件</span><Button type="button" variant="ghost" size="sm" disabled={(draft.propertyEntries?.length||0)>=3} onClick={()=>setDraft({...draft,propertyEntries:[...(draft.propertyEntries||[]),['','']]})}><Plus className="size-3.5"/>添加条件</Button></div>
                {!!draft.propertyEntries?.length && <p className="text-xs text-muted-foreground">同时满足全部条件才计为转化，最多 3 个。</p>}
                {draft.propertyEntries?.map(([key,value],i)=><div key={i} className="grid grid-cols-[minmax(0,1fr)_44px] items-end gap-2"><div className="grid min-w-0 gap-2 sm:grid-cols-2"><Field id={`goal-prop-key-${i}`} label="属性名"><Input id={`goal-prop-key-${i}`} required maxLength={200} value={key} placeholder="plan" onChange={e=>setDraft({...draft,propertyEntries:draft.propertyEntries!.map((p,n)=>n===i?[e.target.value,p[1]]:p)})}/></Field><Field id={`goal-prop-value-${i}`} label="等于"><Input id={`goal-prop-value-${i}`} required maxLength={2000} value={value} placeholder="pro" onChange={e=>setDraft({...draft,propertyEntries:draft.propertyEntries!.map((p,n)=>n===i?[p[0],e.target.value]:p)})}/></Field></div><Button type="button" variant="ghost" size="icon" className="size-11" aria-label={`删除属性条件 ${i+1}`} onClick={()=>setDraft({...draft,propertyEntries:draft.propertyEntries!.filter((_,n)=>n!==i)})}><Trash2 className="size-4"/></Button></div>)}
              </div>}
              <Feedback error={save.error} />
              <Button disabled={save.isPending}>保存目标</Button>
            </form>
          )}
        </DialogContent>
      </Dialog>
      <Dialog open={!!remove} onOpenChange={(open) => !open && setRemove(null)}>
        <DialogContent onCloseAutoFocus={restoreFocus}>
          <DialogHeader>
            <DialogTitle>删除目标「{remove?.name}」？</DialogTitle>
            <DialogDescription>
              只删除目标配置，原始事件和已保存的漏斗规则会保留。
            </DialogDescription>
          </DialogHeader>
          <Feedback error={del.error} />
          <div className="flex justify-end gap-2">
            <Button variant="outline" onClick={() => setRemove(null)}>
              取消
            </Button>
            <Button
              variant="destructive"
              disabled={del.isPending}
              onClick={() => del.mutate()}
            >
              删除目标
            </Button>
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
      title="自定义属性"
      description="选择要在统计面板中展示的事件属性。隐藏属性不会删除已收集的数据。"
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
            尚未收到属性。发送事件时通过 props 附加属性。
          </p>
        )}
        <Feedback error={save.error} />
        <Button
          disabled={
            !settings.canManage || save.isPending || !query.data?.length
          }
          onClick={() => save.mutate({ hiddenProperties: hidden })}
        >
          保存属性
        </Button>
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
  const save = useMutation({
      mutationFn: () =>
        api(`/api/sites/${site.id}/settings/people`, { email, role }),
      onSuccess: () => {
        setOpen(false);
        void client.invalidateQueries({ queryKey: ["site-people", site.id] });
      },
    }),
    del = useMutation({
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
    owner: "所有者",
    admin: "管理员",
    editor: "编辑者",
    viewer: "查看者",
  };
  return (
    <Section
      title="成员与访问权限"
      description="团队成员继承团队权限，也可以将已注册用户加入此站点。"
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
          添加站点成员
        </Button>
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
                  {member.scope === "team" ? "团队权限" : "仅此站点"}
                </p>
              </div>
              {canManage && member.scope === "site" && (
                <Button
                  size="icon"
                  variant="ghost"
                  aria-label={`移除 ${member.name}`}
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
            <DialogTitle>添加站点成员</DialogTitle>
            <DialogDescription>
              输入已在此实例注册的邮箱。此操作只授予当前站点的访问权限。
            </DialogDescription>
          </DialogHeader>
          <form
            className="space-y-5"
            onSubmit={(e) => {
              e.preventDefault();
              save.mutate();
            }}
          >
            <Field label="邮箱" id="member-email">
              <Input
                id="member-email"
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                required
              />
            </Field>
            <Field label="角色" id="member-role">
              <Select value={role} onValueChange={setRole}>
                <SelectTrigger id="member-role">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="viewer">查看者 · 只读报表</SelectItem>
                  <SelectItem value="editor">
                    编辑者 · 管理目标与漏斗
                  </SelectItem>
                </SelectContent>
              </Select>
            </Field>
            <Feedback error={save.error} />
            <Button disabled={save.isPending}>添加成员</Button>
          </form>
        </DialogContent>
      </Dialog>
      <Dialog open={!!remove} onOpenChange={(o) => !o && setRemove(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>移除此站点的访问权限？</DialogTitle>
            <DialogDescription>
              {remove?.email} 将无法继续查看该站点。
            </DialogDescription>
          </DialogHeader>
          <Feedback error={del.error} />
          <Button
            variant="destructive"
            onClick={() => del.mutate()}
            disabled={del.isPending}
          >
            移除成员
          </Button>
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
  return <Section title="允许采集的主机名" description="只统计符合允许列表的网页。与基本设置中的允许域名及下方屏蔽规则同时生效。">
    <form className="space-y-5" onSubmit={event => {
      event.preventDefault();
      save.mutate({allowedHostnames: enabled ? text.split("\n").map(value => value.trim()).filter(Boolean) : null});
    }}>
      <div className="flex items-center gap-3">
        <Checkbox id="hostname-allow-enabled" checked={enabled} disabled={!settings.canManage || save.isPending} onCheckedChange={value => {setEnabled(value === true); save.reset();}}/>
        <Label className="flex min-h-11 items-center" htmlFor="hostname-allow-enabled">启用主机名允许列表</Label>
      </div>
      {enabled && <Field id="hostname-allow-rules" label="每行一个主机名或匹配规则" hint="与 Plausible CE 一致，* 和 ** 可匹配任意字符；网页主机名会先去掉 www. 前缀。">
        <Textarea id="hostname-allow-rules" className="min-h-40 max-w-lg font-mono text-sm" disabled={!settings.canManage || save.isPending} value={text} onChange={event => {setText(event.target.value); save.reset();}} placeholder={"example.com\n*.example.com"}/>
      </Field>}
      {enabled && !text.trim() && <p role="status" className="text-sm text-destructive">允许列表为空。保存后，所有主机名的新事件都会被拒绝。</p>}
      <Feedback error={save.error}/>
      {save.isSuccess && <p role="status" className="text-sm text-muted-foreground">主机名允许列表已保存。</p>}
      <Button disabled={!settings.canManage || save.isPending} aria-busy={save.isPending}>{save.isPending ? "正在保存…" : "保存允许列表"}</Button>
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
        ? "屏蔽国家"
        : section === "ip"
        ? "屏蔽 IP 地址"
        : section === "pages"
          ? "屏蔽页面"
          : "屏蔽主机名";
  const [text, setText] = useState(settings.preferences[key].join("\n")),
    save = usePreferenceSave(site.id);
  return (
    <Section
      title={title}
      description={section === "countries" ? "根据本地 GeoIP 数据库识别国家。无法定位的访问不会因此被屏蔽；需要配置 GeoIP 数据库。" : "匹配规则的新事件不会进入统计。已有历史数据保持不变。"}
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
          label="每行一条规则"
          hint={
            section === "countries" ? "两位国家代码，每行一个，例如 CN、US、DE。" : section === "ip"
              ? "支持 IPv4、IPv6 和 CIDR 网段。"
              : "支持 * 通配符；没有通配符时精确匹配。"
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
          保存屏蔽规则
        </Button>
      </form>
    </Section>
  );
}
function PauseSettings({ site, settings }: { site: Site; settings: Settings }) {
  const [confirm, setConfirm] = useState(false),
    save = usePreferenceSave(site.id),
    enabled = settings.preferences.collectionEnabled;
  return (
    <Section
      title={enabled ? "暂停数据收集" : "恢复数据收集"}
      description={
        enabled
          ? "暂停后将停止接收此站点的新事件，已有数据和配置会保留。"
          : "此站点已暂停接收新事件。恢复后，已安装的脚本可继续发送。"
      }
    >
      <Button
        variant={enabled ? "destructive" : "default"}
        disabled={!settings.canManage}
        onClick={() => setConfirm(true)}
      >
        {enabled ? "暂停收集" : "恢复收集"}
      </Button>
      <Dialog open={confirm} onOpenChange={setConfirm}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              {enabled ? "暂停" : "恢复"} {site.domain} 的数据收集？
            </DialogTitle>
            <DialogDescription>
              {enabled
                ? "暂停期间的访问不会被记录。"
                : "恢复后将继续统计新的访问。"}
            </DialogDescription>
          </DialogHeader>
          <Feedback error={save.error} />
          <div className="flex justify-end gap-2">
            <Button variant="outline" onClick={() => setConfirm(false)}>
              取消
            </Button>
            <Button
              variant={enabled ? "destructive" : "default"}
              disabled={save.isPending}
              onClick={() => save.mutate({ collectionEnabled: !enabled })}
            >
              确认{enabled ? "暂停" : "恢复"}
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </Section>
  );
}

function VisibilitySettings({ site, canManage }: { site: Site; canManage: boolean }) {
  const client = useQueryClient();
  const [isPublic, setIsPublic] = useState(!!site.isPublic);
  const save = useMutation({
    mutationFn: () => api<Site>(`/api/sites/${site.id}/settings/visibility`, { isPublic }, "PUT"),
    onSuccess: async () => {
      await Promise.all(["site-settings", "site-access", "workspace", "public-sites"].map(key => client.invalidateQueries({ queryKey: [key] })));
    },
  });
  return <Section title="统计页面可见性" description="公开分享只允许查看统计，不会授予任何修改权限。">
    <div className="max-w-lg space-y-5">
      <Label className="flex items-start gap-3 leading-6">
        <Checkbox checked={isPublic} disabled={!canManage || save.isPending} onCheckedChange={value => setIsPublic(value === true)} />
        <span>公开统计页面<span className="block font-normal text-muted-foreground">任何人无需登录即可查看概览、来源、页面、事件、会话、漏斗和已连接的 SEO 数据。站点设置、凭证和成员资料不会公开。</span></span>
      </Label>
      <p className="text-sm leading-6 text-muted-foreground">关闭后，只有组织成员或获得此站点权限的用户能查看。编辑和管理仍由成员角色决定。</p>
      {site.isPublic && <Button asChild variant="link" className="px-0"><Link to="/$domain" params={{ domain: site.domain }} search={{}}>打开公开统计页面<ExternalLink /></Link></Button>}
      <div className="flex flex-wrap items-center gap-3"><Button disabled={!canManage || save.isPending || isPublic === !!site.isPublic} onClick={() => save.mutate()}>{save.isPending ? "保存中…" : "保存可见性"}</Button><Feedback error={save.error} success={save.isSuccess} /></div>
      {!canManage && <p className="text-sm text-muted-foreground">只有组织所有者或管理员可以改变公开状态。</p>}
    </div>
  </Section>;
}
