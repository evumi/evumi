import * as m from "@evumi/i18n/messages";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Button } from "@evumi/ui/components/button";
import { Checkbox } from "@evumi/ui/components/checkbox";
import { Label } from "@evumi/ui/components/label";
import { Skeleton } from "@evumi/ui/components/skeleton";
import { ErrorState } from "@evumi/ui";
import { EvumiBrand } from "../../components/evumi-brand";
import { fetchSdkConsentContext, submitSdkConsent, type SdkConsentContext } from "../../lib/sdk-api";
import {
  approvalScopes,
  canApproveSdk,
  defaultTeamId,
  sdkWriteScope,
  toggleId,
  type SdkConsentTeam,
} from "../../lib/sdk-consent";

export function scopeLabel(scope: string) {
  const labels: Record<string, string> = {
    "reports:read": m.sdk_scope_reports_read_925ab3(),
    offline_access: m.sdk_scope_offline_access_ee2a78(),
    [sdkWriteScope]: m.sdk_scope_sites_write_c5cb07(),
  };
  return labels[scope] ?? scope;
}

export function SdkConsent({ search }: { search: string }) {
  const context = useQuery({
    queryKey: ["sdk-consent", search],
    queryFn: () => fetchSdkConsentContext(search),
  });
  return (
    <main className="mx-auto max-w-lg px-5 py-12 sm:py-20">
      <div className="mb-8 flex justify-center">
        <EvumiBrand large />
      </div>
      <h1 className="text-center text-2xl font-semibold">{m.sdk_consent_title_c99004()}</h1>
      {context.error ? (
        <div className="mt-6">
          <ErrorState error={context.error} />
        </div>
      ) : !context.data ? (
        <Skeleton className="mt-6 h-64" />
      ) : (
        <SdkConsentForm search={search} context={context.data} />
      )}
    </main>
  );
}

function SdkConsentForm({ search, context }: { search: string; context: SdkConsentContext }) {
  const { client } = context;
  const { domain, match } = context;
  // A host that names its domain shares exactly that domain's site; it is not a choice.
  const awaitingSite = domain !== null && match === null;
  const [teamId, setTeamId] = useState(() => match?.teamId ?? defaultTeamId(context.teams));
  const team = context.teams.find((item) => item.id === teamId);
  const [siteIds, setSiteIds] = useState<string[]>(() =>
    match ? [match.siteId] : domain ? [] : (team?.preselectedSiteIds ?? []),
  );
  const [siteWrite, setSiteWrite] = useState(false);
  const matchedTeam = match ? context.teams.find((item) => item.id === match.teamId) : undefined;
  const canWrite = context.scopes.includes(sdkWriteScope);
  const submit = useMutation({
    mutationFn: (accept: boolean) =>
      submitSdkConsent({
        oauth_query: search,
        accept,
        teamId: teamId ?? undefined,
        siteIds,
        scopes: approvalScopes(context.scopes, siteWrite),
      }),
    onSuccess: (result) => window.location.assign(result.redirectUri),
  });
  const busy = submit.isPending;
  function pickTeam(next: SdkConsentTeam) {
    setTeamId(next.id);
    if (!domain) setSiteIds(next.preselectedSiteIds);
  }
  return (
    <div className="mt-6 space-y-6">
      <div className="space-y-2 rounded-md bg-muted p-4 text-sm leading-6">
        {client.managed ? (
          <>
            <p className="break-all text-base font-semibold">{client.name}</p>
            <p className="text-xs text-muted-foreground">{m.sdk_host_verified_be9671()}</p>
          </>
        ) : (
          <>
            <p className="break-all text-base font-semibold">
              {m.sdk_host_redirects_9d9966({ origin: client.redirectOrigin })}
            </p>
            <p className="break-all text-xs text-muted-foreground">
              {m.sdk_host_self_named_20173e({ name: client.name })}
            </p>
          </>
        )}
        <p>{m.sdk_consent_intro_762d85()}</p>
      </div>

      {match ? (
        <div className="space-y-1 rounded-md bg-card p-4">
          <h2 className="text-sm font-medium">{m.sdk_sites_title_e99183()}</h2>
          <p className="break-all text-base font-semibold">{match.domain}</p>
          <p className="break-all text-xs text-muted-foreground">
            {m.sdk_domain_matched_4b1e20({ domain: domain ?? match.domain, team: matchedTeam?.name ?? "" })}
          </p>
        </div>
      ) : awaitingSite ? (
        <>
          <p role="status" className="rounded-md bg-card p-4 text-sm leading-6">
            {canWrite ? m.sdk_domain_unmatched_create_7d2c41({ domain }) : m.sdk_domain_unmatched_9a3f57({ domain })}
          </p>
          {canWrite && (
            <fieldset className="space-y-2">
              <legend className="mb-2 text-sm font-medium">{m.sdk_team_title_331ca1()}</legend>
              {context.teams.length ? (
                context.teams.map((item) => (
                  <Label key={item.id} className="flex min-h-10 cursor-pointer items-center gap-3">
                    <input
                      type="radio"
                      name="sdk-team"
                      className="size-4"
                      checked={item.id === teamId}
                      disabled={busy}
                      onChange={() => pickTeam(item)}
                    />
                    <span className="min-w-0 break-all">{item.name}</span>
                  </Label>
                ))
              ) : (
                <p role="alert" className="text-sm leading-6 text-muted-foreground">
                  {m.sdk_no_teams_2affdb()}
                </p>
              )}
            </fieldset>
          )}
        </>
      ) : (
        <>
        <fieldset className="space-y-2">
          <legend className="mb-2 text-sm font-medium">{m.sdk_team_title_331ca1()}</legend>
          {context.teams.length ? (
            <>
              <p className="text-xs leading-5 text-muted-foreground">{m.sdk_team_help_3a9441()}</p>
              {context.teams.map((item) => (
                <Label key={item.id} className="flex min-h-10 cursor-pointer items-center gap-3">
                  <input
                    type="radio"
                    name="sdk-team"
                    className="size-4"
                    checked={item.id === teamId}
                    disabled={busy}
                    onChange={() => pickTeam(item)}
                  />
                  <span className="min-w-0 break-all">{item.name}</span>
                </Label>
              ))}
            </>
          ) : (
            <p role="alert" className="text-sm leading-6 text-muted-foreground">
              {m.sdk_no_teams_2affdb()}
            </p>
          )}
        </fieldset>

        {team && (
          <div>
            <h2 className="mb-3 text-sm font-medium">{m.sdk_sites_title_e99183()}</h2>
            <div className="max-h-64 space-y-1 overflow-y-auto rounded-md bg-card p-2">
              {team.sites.map((site) => (
                <Label
                  key={site.id}
                  className="flex min-h-12 cursor-pointer items-center gap-3 rounded-md px-2 py-2 hover:bg-muted"
                >
                  <Checkbox
                    checked={siteIds.includes(site.id)}
                    disabled={busy}
                    onCheckedChange={(checked) => setSiteIds((ids) => toggleId(ids, site.id, checked === true))}
                  />
                  <span className="break-all text-sm">{site.domain}</span>
                </Label>
              ))}
              {!team.sites.length && <p className="p-3 text-sm text-muted-foreground">{m.sdk_no_team_sites_4acf11()}</p>}
            </div>
            {!siteIds.length && team.sites.length > 0 && (
              <p className="mt-2 text-xs text-muted-foreground">{m.sdk_choose_one_site_939e0f()}</p>
            )}
          </div>
        )}
        </>
      )}

      <div className="space-y-2">
        <h2 className="text-sm font-medium">{m.sdk_scopes_title_b77415()}</h2>
        <ul className="list-inside list-disc space-y-2 text-sm">
          {context.scopes
            .filter((scope) => scope !== sdkWriteScope)
            .map((scope) => (
              <li key={scope}>{scopeLabel(scope)}</li>
            ))}
        </ul>
        {context.scopes.includes(sdkWriteScope) && (
          <Label className="flex cursor-pointer items-start gap-3 rounded-md border border-destructive/40 p-3">
            <Checkbox
              className="mt-0.5"
              checked={siteWrite}
              disabled={busy}
              onCheckedChange={(checked) => setSiteWrite(checked === true)}
            />
            <span className="min-w-0">
              <span className="block text-sm font-medium">{m.sdk_scope_sites_write_c5cb07()}</span>
              <span className="mt-1 block text-xs leading-5 text-destructive">
                {m.sdk_scope_sites_write_warning_ed77f2()}
              </span>
            </span>
          </Label>
        )}
      </div>

      <p className="text-xs leading-5 text-muted-foreground">{m.sdk_visibility_note_b9d804()}</p>
      {submit.error && (
        <p role="alert" className="text-sm text-destructive">
          {submit.error.message}
        </p>
      )}
      <div className="flex gap-3">
        <Button className="flex-1" variant="outline" disabled={busy} onClick={() => submit.mutate(false)}>
          {m.deny_136de7()}
        </Button>
        <Button
          className="flex-1"
          disabled={busy || !canApproveSdk(teamId, siteIds, awaitingSite, siteWrite)}
          onClick={() => submit.mutate(true)}
        >
          {busy ? m.processing_d3d211() : m.allow_access_54536b()}
        </Button>
      </div>
    </div>
  );
}
