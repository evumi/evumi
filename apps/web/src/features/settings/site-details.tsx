import * as m from "@evumi/i18n/messages";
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
  const save = useMutation({meta:{successMessage:m.saved_1bd91a()},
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
      await Promise.all([
        client.invalidateQueries({ queryKey: ["workspace"] }),
        client.invalidateQueries({ queryKey: ["site-access"] }),
        client.invalidateQueries({ queryKey: ["site-settings", site.id] }),
      ]);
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
          <h2 className="text-base font-medium">{m.site_details_9d8944()}</h2>
          <p className="mt-1.5 text-sm leading-6 text-muted-foreground">
            {m.manage_the_site_name_collection_44ff98()} </p>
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
              <Label htmlFor="site-name">{m.name_d44e9b()}</Label>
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
              <Label htmlFor="site-domain">{m.tracking_domain_f3920b()}</Label>
              <Input
                id="site-domain"
                value={domain}
                required
                disabled={!canManage}
                onChange={(e) => setDomain(e.target.value)}
              />
              <p className="text-xs leading-5 text-muted-foreground">
                {m.used_as_the_script_s_12783a()} </p>
            </div>
          </div>
          {aliases.length > 0 && (
            <p className="break-words text-xs text-muted-foreground">
              {m.previous_domain_aliases_list({ domains: aliases.map((a) => a.domain).join(m.list_separator()) })}
            </p>
          )}
          <div className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <Label htmlFor="allowed-domain">{m.allowed_domains_933a51()}</Label>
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
                {m.allow_all_domains_d20730()} </Label>
            </div>
            {prefs.allowAllDomains ? (
              <p className="rounded-md bg-muted px-3 py-2.5 text-sm text-muted-foreground">
                {m.accept_all_domains_using_this_660332()} </p>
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
                        aria-label={m.remove_value_912bb1({p0: item})}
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
                    placeholder={m.example_com_or_example_com_4034e7()}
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
                    aria-label={m.add_domain_49ae6e()}
                    disabled={!canManage || !draft.trim()}
                    onClick={addDomain}
                  >
                    <Plus />
                  </Button>
                </div>
                <p className="text-xs leading-5 text-muted-foreground">
                  {m.checks_both_page_hostname_and_fb0059()} </p>
              </>
            )}
          </div>
          <div className="max-w-lg space-y-2">
            <Label htmlFor="visitor-identity">{m.visitor_identity_017000()}</Label>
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
                  {m.cookieless_plausible_compatible_c9584a()} </SelectItem>
                <SelectItem value="browser">
                  {m.first_party_anonymous_browser_id_69b033()} </SelectItem>
              </SelectContent>
            </Select>
            <p className="text-xs leading-5 text-muted-foreground">
              {prefs.visitorIdentity === "browser"
                ? m.set_identity_browser_in_the_d2aa56()
                : m.uses_the_site_ip_browser_108002()}
            </p>
          </div>
          <div className="divide-y divide-border">
            {(
              [
                [
                  "collectionEnabled",
                  m.enable_collection_125795(),
                  m.disable_to_stop_accepting_new_2138e7(),
                ],
                [
                  "crossDomain",
                  m.cross_domain_tracking_6c745c(),
                  m.shares_an_identity_partition_within_dd0d5d(),
                ],
                [
                  "clientRevenue",
                  m.allow_client_side_revenue_f480bb(),
                  m.accept_amounts_and_currencies_from_ed6d3b(),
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
              {save.isPending ? m.saving_ff509c() : m.save_settings_c85502()}
            </Button>
            {save.isSuccess && (
              <span
                role="status"
                className="flex items-center gap-1 text-sm text-success"
              >
                <Check className="size-4" />
                {m.saved_1bd91a()} </span>
            )}
          </div>
        </form>
      </CardContent>
    </Card>
  );
}
