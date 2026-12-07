import * as m from "@evumi/i18n/messages";
import { createFileRoute } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { AuthGate } from "../components/app-frame";
import { EvumiBrand } from "../components/evumi-brand";
import { Button } from "@evumi/ui/components/button";
import { Checkbox } from "@evumi/ui/components/checkbox";
import { Label } from "@evumi/ui/components/label";
import { Skeleton } from "@evumi/ui/components/skeleton";
import { ErrorState } from "@evumi/ui";
import { api } from "../lib/api";
import { isSdkConsentSearch } from "../lib/sdk-consent";
import { SdkConsent } from "../features/sdk-consent/sdk-consent";
import { noIndexHead } from "../lib/route-meta";
import type { Site } from "@evumi/shared";
export const Route = createFileRoute("/oauth/consent")({
  head: noIndexHead,
  component: () => <AuthGate>{() => <ConsentRouter />}</AuthGate>,
});
function ConsentRouter() {
  const [search, setSearch] = useState<string | null>(null);
  useEffect(() => setSearch(window.location.search.slice(1)), []);
  if (search === null) return <Skeleton className="mx-auto mt-20 h-64 max-w-lg" />;
  return isSdkConsentSearch(search, window.location.origin) ? <SdkConsent search={search} /> : <Consent />;
}
function Consent() {
  const [oauthQuery, setOauthQuery] = useState<string | null>(null),
    [selected, setSelected] = useState<string[]>([]);
  const [teamGrants,setTeamGrants]=useState<Record<string,string[]|"*">>({});
  useEffect(() => setOauthQuery(window.location.search.slice(1)), []);
  const context = useQuery({
    queryKey: ["mcp-consent", oauthQuery],
    enabled: oauthQuery !== null,
    queryFn: () =>
      api<{
        clientName: string;
        redirectUri: string;
        scopes: string[];
        sites: (Site & { teamName: string })[];
        teams: {id:string;name:string;channels:{id:string;name:string;provider:string}[]}[];
      }>("/api/mcp/consent-context", { oauth_query: oauthQuery }),
  });
  const submit = useMutation({
    mutationFn: (accept: boolean) =>
      api<{ url?: string; redirect?: boolean; redirect_uri?: string }>(
        "/api/mcp/consent",
        { oauth_query: oauthQuery, accept, siteIds: selected,teams:Object.entries(teamGrants).map(([teamId,channelIds])=>({teamId,channelIds})) },
      ),
    onSuccess: (result) => {
      const url = result.url || result.redirect_uri;
      if (url) window.location.assign(url);
    },
  });
  const notificationAccess=context.data?.scopes.some(scope=>scope.startsWith("notifications:"));
  const scopes:Record<string,string>={"analytics:read":m.notification_scope_analytics(),"notifications:read":m.notification_scope_read(),"notifications:write":m.notification_scope_write(),"notifications:send":m.notification_scope_send(),"notifications:credentials:write":m.notification_scope_credentials()};
  return (
    <main className="mx-auto max-w-lg px-5 py-12 sm:py-20">
      <div className="mb-8 flex justify-center">
        <EvumiBrand large />
      </div>
      <h1 className="text-center text-2xl font-semibold">{notificationAccess?m.notification_consent_title():m.authorize_analytics_access_15de52()}</h1>
      {context.error ? (
        <div className="mt-6">
          <ErrorState error={context.error} />
        </div>
      ) : !context.data ? (
        <Skeleton className="mt-6 h-64" />
      ) : (
        <div className="mt-6 space-y-6">
          <p className="text-center text-sm leading-6">
            <strong className="break-all font-medium">
              {context.data.clientName}
            </strong>{" "}
            {notificationAccess?m.notification_consent_intro():m.wants_to_read_the_sites_d0a515()} </p>
          <div className="space-y-2 rounded-md bg-muted p-4 text-xs leading-5 text-muted-foreground">
            <p>
              {!notificationAccess&&m.permission_read_only_analytics_aab63b()} {context.data.scopes.includes("offline_access")
                ? m.stay_connected_revocable_at_any_8dd2dd()
                : ""}
            </p>
            {notificationAccess&&<ul className="list-inside list-disc space-y-2">{context.data.scopes.filter(s=>s!=="offline_access").map(scope=><li key={scope}>{scopes[scope]||scope}</li>)}</ul>}
            <p className="break-all">{m.callback_url_a7de12()}{context.data.redirectUri}</p>
          </div>
          {notificationAccess&&<div className="space-y-4"><h2 className="text-sm font-medium">{m.notification_choose_teams()}</h2><p className="text-sm leading-6 text-muted-foreground">{m.notification_consent_help()}</p>{context.data.teams.map(team=><fieldset key={team.id} className="space-y-2 border-b border-border pb-4"><Label className="flex min-h-10 items-center gap-3"><Checkbox checked={teamGrants[team.id]!==undefined} disabled={submit.isPending} onCheckedChange={checked=>setTeamGrants(before=>{const next={...before};if(checked)next[team.id]=[];else delete next[team.id];return next;})}/>{team.name}</Label>{teamGrants[team.id]!==undefined&&<div className="space-y-2 pl-7"><Label className="flex min-h-10 items-center gap-3"><Checkbox checked={teamGrants[team.id]==="*"} disabled={submit.isPending} onCheckedChange={checked=>setTeamGrants(before=>({...before,[team.id]:checked?"*":[]}))}/><span>{m.notification_all_channels()}</span></Label>{teamGrants[team.id]!=="*"&&team.channels.map(channel=><Label key={channel.id} className="flex min-h-10 items-center gap-3"><Checkbox disabled={submit.isPending} checked={(teamGrants[team.id] as string[]).includes(channel.id)} onCheckedChange={checked=>setTeamGrants(before=>({...before,[team.id]:checked?[...(before[team.id] as string[]),channel.id]:(before[team.id] as string[]).filter(id=>id!==channel.id)}))}/>{channel.name}</Label>)}</div>}</fieldset>)}{context.data.scopes.includes("notifications:credentials:write")&&<p className="text-xs leading-5 text-muted-foreground">{m.notification_credentials_warning()}</p>}</div>}
          <div>
            <h2 className="mb-3 text-sm font-medium">{m.choose_sites_to_share_d72e24()}</h2>
            <div className="max-h-64 space-y-1 overflow-y-auto rounded-md bg-card p-2">
              {context.data.sites.map((site) => (
                <Label
                  key={site.id}
                  className="flex min-h-12 cursor-pointer items-center gap-3 rounded-md px-2 py-2 hover:bg-muted"
                >
                  <Checkbox
                    checked={selected.includes(site.id)}
                    disabled={submit.isPending}
                    onCheckedChange={(checked) =>
                      setSelected((ids) =>
                        checked
                          ? [...ids, site.id]
                          : ids.filter((id) => id !== site.id),
                      )
                    }
                  />
                  <span className="min-w-0">
                    <span className="block break-all text-sm">
                      {site.name || site.domain}
                    </span>
                    <span className="mt-0.5 block text-xs font-normal text-muted-foreground">
                      {site.teamName}
                      {site.name ? " · " + site.domain : ""}
                    </span>
                  </span>
                </Label>
              ))}
              {!context.data.sites.length && (
                <p className="p-3 text-sm text-muted-foreground">
                  {m.your_account_has_no_sites_524dbf()} </p>
              )}
            </div>
          </div>
          <p className="text-xs leading-5 text-muted-foreground">
            {notificationAccess?m.notification_no_secrets():m.the_app_cannot_change_configuration_6ed7c1()} </p>
          {submit.error && (
            <p role="alert" className="text-sm text-destructive">
              {submit.error.message}
            </p>
          )}
          <div className="flex gap-3">
            <Button
              className="flex-1"
              variant="outline"
              disabled={submit.isPending}
              onClick={() => submit.mutate(false)}
            >
              {m.deny_136de7()} </Button>
            <Button
              className="flex-1"
              disabled={submit.isPending || !selected.length || !!notificationAccess&&!Object.keys(teamGrants).length}
              onClick={() => submit.mutate(true)}
            >
              {submit.isPending ? m.processing_d3d211() : m.allow_access_54536b()}
            </Button>
          </div>
        </div>
      )}
    </main>
  );
}
