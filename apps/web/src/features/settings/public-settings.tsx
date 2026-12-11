import * as m from "@evumi/i18n/messages";
import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
  canViewSection,
  defaultPublicSettings,
  publicSections,
  type Site,
  type PublicSection,
} from "@evumi/shared";
import { Card, CardContent } from "@evumi/ui/components/card";
import { Button } from "@evumi/ui/components/button";
import { Input } from "@evumi/ui/components/input";
import { Label } from "@evumi/ui/components/label";
import { Checkbox } from "@evumi/ui/components/checkbox";
import { toast } from "@evumi/ui/components/sonner";
import { Copy, ExternalLink } from "lucide-react";
import { api } from "../../lib/api";
import { ShareLinksPanel } from "./share-links-panel";

export function PublicSettingsPanel({
  site,
  canManage,
}: {
  site: Site;
  canManage: boolean;
}) {
  const client = useQueryClient();
  const [isPublic, setIsPublic] = useState(!!site.isPublic);
  const [isListed, setIsListed] = useState(!!site.isListed);
  const [settings, setSettings] = useState(
    site.publicSettings || defaultPublicSettings(),
  );
  const labels: Record<PublicSection, string> = {
    sources: m.sources_a488e9(),
    pages: m.pages_452c7b(),
    geography: m.geography_cc8cc0(),
    devices: m.devices_e15064(),
    goals: m.goals_57060c(),
    properties: m.properties_86de52(),
    funnels: m.funnels_895948(),
    explore: m.explore_98ceb5(),
    events: m.custom_event_430dfe(),
    sessions: m.sessions_a63280(),
    realtime: m.realtime_c69ec2(),
    seo: "SEO",
    bots: m.bot_traffic_a5e738(),
    retention: m.retention_title(),
    vitals: m.vitals_title(),
  };
  const save = useMutation({
    meta: { successMessage: m.saved_1bd91a() },
    mutationFn: () =>
      api<Site>(
        `/api/sites/${site.id}/settings/visibility`,
        { isPublic, isListed: isPublic && isListed, publicSettings: settings },
        "PUT",
      ),
    onSuccess: async (updated) => {
      setIsPublic(!!updated.isPublic);
      setIsListed(!!updated.isListed);
      setSettings(updated.publicSettings!);
      await Promise.all(
        ["site-settings", "site-access", "workspace", "public-sites"].map(
          (key) => client.invalidateQueries({ queryKey: [key] }),
        ),
      );
    },
  });
  const disabled = !canManage || save.isPending;
  const dirty =
    isPublic !== !!site.isPublic ||
    (isPublic && isListed) !== !!site.isListed ||
    JSON.stringify(settings) !==
      JSON.stringify(site.publicSettings || defaultPublicSettings());
  const path = "/" + (site.publicPath || site.domain).split("/").map(encodeURIComponent).join("/");
  const link =
    typeof window === "undefined" ? path : window.location.origin + path;
  return (
    <div className="space-y-6">
    <Card className="gap-0 py-0">
      <CardContent className="space-y-7 p-5 sm:p-6">
        <div>
          <h2 className="text-base font-semibold">
            {m.public_settings_title()}
          </h2>
          <p className="mt-2 max-w-2xl text-sm leading-6 text-muted-foreground">
            {m.public_settings_description()}
          </p>
        </div>
        <Label className="flex items-center gap-3">
          <Checkbox
            checked={isPublic}
            disabled={disabled}
            onCheckedChange={(v) => {setIsPublic(v === true); if (v !== true) setIsListed(false);}}
          />
          {m.public_analytics_page_bf286f()}
        </Label>
        <div className="space-y-2">
          <Label className="flex items-center gap-3">
            <Checkbox checked={isPublic && isListed} disabled={disabled || !isPublic} onCheckedChange={v => setIsListed(v === true)}/>
            {m.publish_to_explore()}
          </Label>
          <p className="pl-7 text-sm leading-6 text-muted-foreground">{m.publish_to_explore_help()}</p>
        </div>
        <fieldset
          disabled={disabled}
          className="min-w-0 space-y-5 border-t border-border pt-5"
        >
          <legend className="sr-only">{m.public_identity_title()}</legend>
          <h3 className="text-sm font-semibold">{m.public_identity_title()}</h3>
          <Label className="flex items-start gap-3 leading-5">
            <Checkbox
              className="mt-0.5"
              checked={settings.hideName}
              disabled={disabled}
              onCheckedChange={(v) =>
                setSettings((s) => ({ ...s, hideName: v === true }))
              }
            />
            <span>
              {m.public_hide_name()}
              <span className="mt-1 block font-normal text-muted-foreground">
                {m.public_hide_name_help()}
              </span>
            </span>
          </Label>
          {settings.hideName && (
            <div className="max-w-sm space-y-2 pl-7">
              <Label htmlFor="public-label">{m.public_label()}</Label>
              <Input
                id="public-label"
                value={settings.label}
                maxLength={80}
                onChange={(e) =>
                  setSettings((s) => ({ ...s, label: e.target.value }))
                }
              />
            </div>
          )}
          <Label className="flex items-start gap-3 leading-5">
            <Checkbox
              className="mt-0.5"
              checked={settings.hidePaths}
              disabled={disabled}
              onCheckedChange={(v) =>
                setSettings((s) => ({ ...s, hidePaths: v === true }))
              }
            />
            <span>
              {m.public_hide_paths()}
              <span className="mt-1 block font-normal text-muted-foreground">
                {m.public_hide_paths_help()}
              </span>
            </span>
          </Label>
        </fieldset>
        <fieldset className="min-w-0 space-y-4 border-t border-border pt-5">
          <legend className="sr-only">{m.public_sections_title()}</legend>
          <div>
            <h3 className="text-sm font-semibold">
              {m.public_sections_title()}
            </h3>
            <p className="mt-1 text-sm leading-6 text-muted-foreground">
              {m.public_sections_help()}
            </p>
          </div>
          <div className="grid gap-x-6 gap-y-2 sm:grid-cols-2">
            {publicSections.map((key) => {
              const effective = canViewSection(
                { ...site, publicAccess: true, publicSettings: settings },
                key,
              );
              return (
                <Label
                  key={key}
                  className="flex min-h-11 items-start gap-3 py-2 sm:min-h-9"
                >
                  <Checkbox
                    className="mt-0.5"
                    checked={settings.sections[key]}
                    disabled={disabled}
                    onCheckedChange={(v) =>
                      setSettings((s) => ({
                        ...s,
                        sections: { ...s.sections, [key]: v === true },
                      }))
                    }
                  />
                  <span className="leading-5">
                    {labels[key]}
                    {settings.sections[key] && !effective && (
                      <span className="block text-xs font-normal text-muted-foreground">
                        {m.public_restricted_dependency()}
                      </span>
                    )}
                  </span>
                </Label>
              );
            })}
          </div>
        </fieldset>
        {site.isPublic && (
          <div className="space-y-2 border-t border-border pt-5">
            <Label htmlFor="public-link">{m.public_link()}</Label>
            <div className="flex flex-wrap gap-2">
              <Input
                id="public-link"
                readOnly
                value={link}
                className="min-w-0 flex-1 basis-64 font-mono text-xs"
              />
              <Button
                variant="outline"
                iconLeft={<Copy />}
                onClick={async () => {
                  try {
                    await navigator.clipboard.writeText(link);
                    toast.success(m.copied_8f6f8d());
                  } catch {
                    toast.error(m.operation_failed_please_try_again_e113c7());
                  }
                }}
              >
                {m.public_copy_link()}
              </Button>
              <Button
                asChild
                variant="outline"
                size="icon"
                aria-label={m.open_public_analytics_63cb24()}
              >
                <a href={path} target="_blank" rel="noopener noreferrer">
                  <ExternalLink className="size-4" />
                </a>
              </Button>
            </div>
          </div>
        )}
        <p className="text-xs leading-5 text-muted-foreground">
          {m.public_saved_link_help()}
        </p>
        <div className="flex flex-wrap items-center gap-3">
          <Button
            disabled={disabled || !dirty || !settings.label.trim()}
            onClick={() => save.mutate()}
          >
            {save.isPending ? m.saving_ff509c() : m.save_visibility_f4910a()}
          </Button>
          {save.error && (
            <p role="alert" className="text-sm text-destructive">
              {save.error.message}
            </p>
          )}
        </div>
        {!canManage && (
          <p className="text-sm text-muted-foreground">
            {m.only_team_owners_or_administrators_fcbd13()}
          </p>
        )}
      </CardContent>
    </Card>
    <ShareLinksPanel site={site} canManage={canManage} />
    </div>
  );
}
