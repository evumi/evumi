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
import type { Site } from "@evumi/shared";
export const Route = createFileRoute("/oauth/consent")({
  component: () => <AuthGate>{() => <Consent />}</AuthGate>,
});
function Consent() {
  const [oauthQuery, setOauthQuery] = useState<string | null>(null),
    [selected, setSelected] = useState<string[]>([]);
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
      }>("/api/mcp/consent-context", { oauth_query: oauthQuery }),
  });
  const submit = useMutation({
    mutationFn: (accept: boolean) =>
      api<{ url?: string; redirect?: boolean; redirect_uri?: string }>(
        "/api/mcp/consent",
        { oauth_query: oauthQuery, accept, siteIds: selected },
      ),
    onSuccess: (result) => {
      const url = result.url || result.redirect_uri;
      if (url) window.location.assign(url);
    },
  });
  return (
    <main className="mx-auto max-w-lg px-5 py-12 sm:py-20">
      <div className="mb-8 flex justify-center">
        <EvumiBrand large />
      </div>
      <h1 className="text-center text-2xl font-semibold">{m.authorize_analytics_access_15de52()}</h1>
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
            {m.wants_to_read_the_sites_d0a515()} </p>
          <div className="space-y-2 rounded-md bg-muted p-4 text-xs leading-5 text-muted-foreground">
            <p>
              {m.permission_read_only_analytics_aab63b()} {context.data.scopes.includes("offline_access")
                ? m.stay_connected_revocable_at_any_8dd2dd()
                : ""}
            </p>
            <p className="break-all">{m.callback_url_a7de12()}{context.data.redirectUri}</p>
          </div>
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
            {m.the_app_cannot_change_configuration_6ed7c1()} </p>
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
              disabled={submit.isPending || !selected.length}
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
