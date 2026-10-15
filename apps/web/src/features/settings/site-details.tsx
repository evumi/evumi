import { useState, useRef, useEffect } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Button } from "@evumi/ui/components/button";
import { Input } from "@evumi/ui/components/input";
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
import { Check, Plus, X } from "lucide-react";
import type { Site, SitePreferences } from "@evumi/shared";
import { api } from "../../lib/api";

export function SiteDetails({
  site,
  preferences,
  canManage,
  aliases,
  onSiteChanged,
}: {
  site: Site;
  preferences: SitePreferences;
  canManage: boolean;
  aliases: { domain: string }[];
  onSiteChanged: (site: Site) => void;
}) {
  const client = useQueryClient();
  const saveButton = useRef<HTMLButtonElement>(null);
  const [name, setName] = useState(site.name || site.domain);
  const [domain, setDomain] = useState(site.domain);
  const [prefs, setPrefs] = useState(preferences);
  const [draft, setDraft] = useState("");
  const save = useMutation({
    mutationFn: () =>
      api<{ site: Site; preferences: SitePreferences }>(
        `/api/sites/${site.id}/settings/details`,
        {
          name,
          domain,
          allowedDomains: draft.trim()
            ? [...prefs.allowedDomains, draft.trim()]
            : prefs.allowedDomains,
          allowAllDomains: prefs.allowAllDomains,
          crossDomain: prefs.crossDomain,
          clientRevenue: prefs.clientRevenue,
          collectionEnabled: prefs.collectionEnabled,
          visitorIdentity: prefs.visitorIdentity,
        },
        "PUT",
      ),
    onSuccess: async (result) => {
      setDraft("");
      setName(result.site.name || result.site.domain);
      setDomain(result.site.domain);
      setPrefs(result.preferences);
      await client.invalidateQueries({ queryKey: ["workspace"] });
      await client.invalidateQueries({ queryKey: ["site-settings", site.id] });
      onSiteChanged(result.site);
    },
  });
  useEffect(() => {
    if (
      (save.isSuccess || save.isError) &&
      document.activeElement === document.body
    )
      saveButton.current?.focus({ preventScroll: true });
  }, [save.isSuccess, save.isError]);
  function addDomain() {
    if (!draft.trim()) return;
    setPrefs({
      ...prefs,
      allowedDomains: [...new Set([...prefs.allowedDomains, draft.trim()])],
    });
    setDraft("");
    save.reset();
  }
  return (
    <Card className="gap-0 py-0">
      <CardContent className="p-5 sm:p-6">
        <header className="mb-6 border-b border-border pb-5">
          <h2 className="text-base font-medium">站点详情</h2>
          <p className="mt-1.5 text-sm leading-6 text-muted-foreground">
            管理站点名称、采集域名与跨域统计。
          </p>
        </header>
        <form
          className="space-y-6"
          onSubmit={(event) => {
            event.preventDefault();
            save.mutate();
          }}
        >
          <div className="grid gap-5 sm:grid-cols-2">
            <div className="space-y-2">
              <Label htmlFor="site-name">名称</Label>
              <Input
                id="site-name"
                value={name}
                maxLength={100}
                required
                disabled={!canManage}
                onChange={(e) => setName(e.target.value)}
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="site-domain">统计域名</Label>
              <Input
                id="site-domain"
                value={domain}
                required
                disabled={!canManage}
                onChange={(e) => setDomain(e.target.value)}
              />
              <p className="text-xs leading-5 text-muted-foreground">
                用于脚本的 data-domain。更改后保留原域名作为别名。
              </p>
            </div>
          </div>
          {aliases.length > 0 && (
            <p className="break-words text-xs text-muted-foreground">
              原域名别名：{aliases.map((a) => a.domain).join("、")}
            </p>
          )}
          <div className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <Label htmlFor="allowed-domain">允许采集的域名</Label>
              <Label className="flex min-h-9 cursor-pointer items-center gap-2 text-sm font-normal">
                <Checkbox
                  checked={prefs.allowAllDomains}
                  disabled={!canManage}
                  onCheckedChange={(v) =>
                    setPrefs({
                      ...prefs,
                      allowAllDomains: v === true,
                      allowedDomains: prefs.allowedDomains.length
                        ? prefs.allowedDomains
                        : [domain],
                    })
                  }
                />
                允许所有域名
              </Label>
            </div>
            {prefs.allowAllDomains ? (
              <p className="rounded-md bg-muted px-3 py-2.5 text-sm text-muted-foreground">
                接受使用此站点标识的所有域名。关闭后可以指定域名列表。
              </p>
            ) : (
              <>
                <div className="flex min-w-0 flex-wrap gap-2">
                  {prefs.allowedDomains.map((item) => (
                    <span
                      key={item}
                      className="inline-flex min-w-0 max-w-full items-center gap-1 rounded-md bg-muted py-1 pl-3 pr-1 text-sm"
                    >
                      <span className="break-all">{item}</span>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-32"
                        aria-label={`移除 ${item}`}
                        disabled={!canManage}
                        onClick={() =>
                          setPrefs({
                            ...prefs,
                            allowedDomains: prefs.allowedDomains.filter(
                              (d) => d !== item,
                            ),
                          })
                        }
                      >
                        <X className="size-3.5" />
                      </Button>
                    </span>
                  ))}
                </div>
                <div className="flex gap-2">
                  <Input
                    id="allowed-domain"
                    value={draft}
                    disabled={!canManage}
                    placeholder="example.com 或 *.example.com"
                    onChange={(e) => setDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        addDomain();
                      }
                    }}
                  />
                  <Button
                    type="button"
                    variant="outline"
                    size="icon"
                    aria-label="添加域名"
                    disabled={!canManage || !draft.trim()}
                    onClick={addDomain}
                  >
                    <Plus />
                  </Button>
                </div>
                <p className="text-xs leading-5 text-muted-foreground">
                  同时检查页面域名与浏览器来源。*.example.com 仅包含子域名；www
                  与主域名视为同一站点。Electron 使用配置的统计域名。
                </p>
              </>
            )}
          </div>
          <div className="max-w-lg space-y-2">
            <Label htmlFor="visitor-identity">访客识别方式</Label>
            <Select
              value={prefs.visitorIdentity}
              disabled={!canManage}
              onValueChange={(value) =>
                setPrefs({
                  ...prefs,
                  visitorIdentity: value as SitePreferences["visitorIdentity"],
                })
              }
            >
              <SelectTrigger id="visitor-identity">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="cookieless">
                  无 Cookie · Plausible 兼容
                </SelectItem>
                <SelectItem value="browser">
                  第一方浏览器匿名 ID · Evumi SDK
                </SelectItem>
              </SelectContent>
            </Select>
            <p className="text-xs leading-5 text-muted-foreground">
              {prefs.visitorIdentity === "browser"
                ? 'SDK 需设置 identity: "browser"。同一浏览器的多个标签页共用第一方 ID；清除站点数据后重新生成。原版 Plausible JS 和禁用存储的浏览器仍使用无 Cookie 方式。'
                : "按站点、IP、浏览器信息和每日随机盐识别。同网络、同浏览器信息的不同人可能合并；跨天重新计算访客。"}
            </p>
          </div>
          <div className="divide-y divide-border">
            {(
              [
                [
                  "collectionEnabled",
                  "启用数据采集",
                  "关闭后暂停接收新事件，已存储的报表不受影响。",
                ],
                [
                  "crossDomain",
                  "跨域统计",
                  "在同一站点内共用身份分区，关闭时按页面域名区分。浏览器匿名 ID 仍受第一方存储限制，不能自动跨不同网站共享。",
                ],
                [
                  "clientRevenue",
                  "允许客户端上报收入",
                  "接收浏览器与 SDK 事件中的金额和货币。客户端金额可被修改，不可作为支付凭证；关闭后仍保留事件。",
                ],
              ] as const
            ).map(([key, label, hint]) => (
              <Label
                key={key}
                className="flex cursor-pointer items-start gap-3 py-4 first:pt-0 last:pb-0"
              >
                <Checkbox
                  className="mt-0.5"
                  checked={prefs[key]}
                  disabled={!canManage}
                  onCheckedChange={(v) =>
                    setPrefs({ ...prefs, [key]: v === true })
                  }
                />
                <span className="min-w-0 space-y-1">
                  <span className="block text-sm font-medium">{label}</span>
                  <span className="block text-xs font-normal leading-5 text-muted-foreground">
                    {hint}
                  </span>
                </span>
              </Label>
            ))}
          </div>
          {save.error && (
            <p role="alert" className="text-sm text-destructive">
              {save.error.message}
            </p>
          )}
          <div className="flex flex-wrap items-center gap-3">
            <Button
              ref={saveButton}
              type="submit"
              disabled={!canManage || save.isPending}
              aria-busy={save.isPending}
            >
              {save.isPending ? "保存中…" : "保存设置"}
            </Button>
            {save.isSuccess && (
              <span
                role="status"
                className="flex items-center gap-1 text-sm text-success"
              >
                <Check className="size-4" />
                已保存
              </span>
            )}
          </div>
        </form>
      </CardContent>
    </Card>
  );
}
