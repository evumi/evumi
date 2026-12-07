export const trackerFeatures = [
  {
    id: "outbound-links",
    label: "出站链接",
    description: "统计点击外部网站的链接。",
  },
  {
    id: "file-downloads",
    label: "文件下载",
    description: "统计 PDF、压缩包等文件的下载。",
  },
  {
    id: "tagged-events",
    label: "自定义事件",
    description: "使用 CSS 类名标记按钮和表单事件。",
  },
  {
    id: "pageview-props",
    label: "页面自定义属性",
    description: "通过脚本属性为页面浏览附加属性。",
  },
  {
    id: "hash",
    label: "Hash 路由",
    description: "将 URL 中的 # 路径作为独立页面。",
  },
  {
    id: "revenue",
    label: "收入跟踪",
    description: "允许事件携带收入金额和货币。",
  },
] as const;
export type SitePreferences = {
  allowedDomains: string[];
  allowAllDomains: boolean;
  crossDomain: boolean;
  /** Drop data-center/VPN-provider networks, like hosted Plausible's dc_ip. Off by default. */
  excludeDatacenters: boolean;
  clientRevenue: boolean;
  visitorIdentity: "cookieless" | "browser";
  trackerFeatures: string[];
  hiddenProperties: string[];
  blockedIPs: string[];
  blockedCountries: string[];
  blockedPages: string[];
  blockedHostnames: string[];
  /** Plausible Shield allowlist: null disables it; [] rejects every hostname. */
  allowedHostnames: string[] | null;
  collectionEnabled: boolean;
  /** Optional ISO 4217 currency code for unified revenue reporting. */
  reportingCurrency?: string;
  /** Optional fixed exchange rates mapping source ISO 4217 currency -> reportingCurrency. */
  exchangeRates?: Record<string, number>;
};
export const defaultPreferences = (): SitePreferences => ({
  allowedDomains: [],
  allowAllDomains: true,
  crossDomain: false,
  excludeDatacenters: false,
  clientRevenue: false,
  visitorIdentity: "cookieless",
  trackerFeatures: [],
  hiddenProperties: [],
  blockedIPs: [],
  blockedCountries: [],
  blockedPages: [],
  blockedHostnames: [],
  allowedHostnames: null,
  collectionEnabled: true,
});
export type SiteMember = {
  id: string;
  name: string;
  email: string;
  role: string;
  scope: "team" | "site";
};
