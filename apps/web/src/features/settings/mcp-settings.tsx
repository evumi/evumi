import { getLocale } from "@evumi/i18n";
import * as m from "@evumi/i18n/messages";
import { copyText } from "../../lib/feedback";
import { useState, useRef } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@evumi/ui/components/button";
import { Card, CardContent } from "@evumi/ui/components/card";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
  DialogClose,
} from "@evumi/ui/components/dialog";
import { Skeleton } from "@evumi/ui/components/skeleton";
import { ErrorState } from "@evumi/ui";
import { Copy, Check, Unplug, ShieldCheck, Plug } from "lucide-react";
import { api } from "../../lib/api";
type Connection = {
  clientId: string;
  name: string | null;
  siteIds: string[];
  authorizedAt: number;
  revokedAt: number | null;
};
export function McpSettings({ siteId }: { siteId: string }) {
  const heading = useRef<HTMLHeadingElement>(null);
  const client = useQueryClient(),
    [copied, setCopied] = useState(false),
    [error, setError] = useState(""),
    [selected, setSelected] = useState<Connection | null>(null);
  const query = useQuery({
    queryKey: ["mcp-connections"],
    queryFn: () =>
      api<{ endpoint: string; connections: Connection[] }>(
        "/api/mcp/connections",
      ),
  });
  const revoke = useMutation({meta:{successMessage:m.authorization_revoked_7e1d24()},
    mutationFn: (id: string) =>
      api(
        "/api/mcp/connections/" + encodeURIComponent(id),
        undefined,
        "DELETE",
      ),
    onSuccess: async () => {
      setSelected(null);
      await client.invalidateQueries({ queryKey: ["mcp-connections"] });
    },
  });
  if (query.error)
    return (
      <ErrorState error={query.error} retry={() => void query.refetch()} />
    );
  if (!query.data) return <Skeleton className="h-72" />;
  const connections = query.data.connections.filter((c) =>
    c.siteIds.includes(siteId),
  );
  return (
    <div className="space-y-6">
      <Card className="gap-0 py-0">
        <CardContent className="space-y-6 p-5 sm:p-6">
          <header className="border-b border-border pb-5">
            <h2 className="flex items-center gap-2 text-base font-medium">
              <Plug className="size-4" />
              {m.mcp_connection_4c7e0d()} </h2>
            <p className="mt-1.5 text-sm leading-6 text-muted-foreground">
              {m.in_an_mcp_compatible_ai_dd528c()} </p>
          </header>
          <div className="space-y-2">
            <p className="text-sm font-medium">{m.server_url_streamable_http_a9870f()}</p>
            <div className="flex min-w-0 items-center gap-2 rounded-md bg-muted p-3">
              <code className="min-w-0 flex-1 break-all text-xs leading-5">
                {query.data.endpoint}
              </code>
              <Button
                variant="ghost"
                size="icon-32"
                aria-label={m.copy_mcp_url_c9e1e2()}
                onClick={async () => {
                  try {
                    await copyText(query.data.endpoint);
                    setCopied(true);
                    setError("");
                  } catch {
                    setError(m.copy_failed_copy_the_url_5f3bea());
                  }
                }}
              >
                {copied ? <Check /> : <Copy />}
              </Button>
            </div>
            {error && (
              <p role="alert" className="text-sm text-destructive">
                {error}
              </p>
            )}
          </div>
          <ol className="space-y-3 text-sm leading-6">
            <li>
              <span className="mr-2 text-muted-foreground">1.</span>
              {m.add_a_remote_mcp_server_5ab62e()} </li>
            <li>
              <span className="mr-2 text-muted-foreground">2.</span>{m.choose_oauth_or_automatic_authentication_72e834()} </li>
            <li>
              <span className="mr-2 text-muted-foreground">3.</span>
              {m.review_the_app_name_and_ac61c8()} </li>
          </ol>
          <div className="flex items-start gap-2 text-xs leading-5 text-muted-foreground">
            <ShieldCheck className="mt-0.5 size-4 shrink-0" />
            <p>
              {m.read_only_access_covers_the_de492d()} </p>
          </div>
        </CardContent>
      </Card>
      <Card className="gap-0 py-0">
        <CardContent className="p-5 sm:p-6">
          <h2 ref={heading} tabIndex={-1} className="text-base font-medium">
            {m.authorized_apps_2c3998()} </h2>
          <p className="mb-4 mt-1.5 text-sm leading-6 text-muted-foreground">
            {m.apps_you_have_authorized_to_4a3c94()} </p>
          {connections.length ? (
            <ul className="divide-y divide-border">
              {connections.map((c) => (
                <li
                  key={c.clientId}
                  className="flex flex-wrap items-center justify-between gap-3 py-4"
                >
                  <div className="min-w-0">
                    <p className="break-all text-sm font-medium">
                      {c.name || m.mcp_app_0ccac5()}
                    </p>
                    <p className="mt-1 text-xs text-muted-foreground">
                      {c.revokedAt
                        ? m.revoked_fef96e()
                        : m.value_sites_read_only_7f981f({p0: c.siteIds.length})}{" "}
                      · {new Date(c.authorizedAt).toLocaleDateString(getLocale())}
                    </p>
                  </div>
                  {!c.revokedAt && (
                    <Button
                      size="sm"
                      variant="outline"
                      iconLeft={<Unplug />}
                      onClick={() => {
                        revoke.reset();
                        setSelected(c);
                      }}
                    >
                      {m.revoke_authorization_fdbab2()} </Button>
                  )}
                </li>
              ))}
            </ul>
          ) : (
            <p className="py-8 text-center text-sm text-muted-foreground">
              {m.you_have_not_authorized_any_823bc8()} </p>
          )}
        </CardContent>
      </Card>
      <Dialog
        open={!!selected}
        onOpenChange={(open) => {
          if (!open && !revoke.isPending) setSelected(null);
        }}
      >
        <DialogContent
          onCloseAutoFocus={(event) => {
            if (revoke.isSuccess) {
              event.preventDefault();
              heading.current?.focus();
            }
          }}
        >
          <DialogHeader>
            <DialogTitle>
              {m.revoke_926a50()} {selected?.name || m.mcp_app_0ccac5()} {m.authorization_1dc874()} </DialogTitle>
            <DialogDescription>
              {m.existing_access_and_refresh_tokens_264430()} </DialogDescription>
          </DialogHeader>
          {revoke.error && (
            <p role="alert" className="text-sm text-destructive">
              {revoke.error.message}
            </p>
          )}
          <DialogFooter>
            <DialogClose asChild>
              <Button variant="outline" disabled={revoke.isPending}>
                {m.cancel_2cd0f3()} </Button>
            </DialogClose>
            <Button
              variant="destructive"
              disabled={revoke.isPending}
              onClick={() => selected && revoke.mutate(selected.clientId)}
            >
              {m.revoke_authorization_fdbab2()} </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
