import * as m from "@evumi/i18n/messages";
import { toast } from "@evumi/ui/components/sonner";
import type { ReactNode } from "react";
import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@evumi/ui/components/button";
import { Checkbox } from "@evumi/ui/components/checkbox";
import { Label } from "@evumi/ui/components/label";
import { Skeleton } from "@evumi/ui/components/skeleton";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@evumi/ui/components/dialog";
import { ErrorState } from "@evumi/ui";
import {
  fetchTeamIntegrations,
  revokeTeamIntegration,
  updateIntegrationSites,
  type TeamIntegration,
} from "../../lib/sdk-api";
import { toggleId } from "../../lib/sdk-consent";
import { scopeLabel } from "../sdk-consent/sdk-consent";
import { Feedback, SettingsSection, message } from "./settings-shared";

type TeamSite = { id: string; domain: string };

export function TeamIntegrations({ teamId, sites }: { teamId: string; sites: TeamSite[] }) {
  const query = useQuery({
    queryKey: ["team-integrations", teamId],
    queryFn: () => fetchTeamIntegrations(teamId),
  });
  return (
    <SettingsSection title={m.sdk_integrations_title_2d872b()} description={m.sdk_integrations_description_03d192()}>
      {query.isPending ? (
        <Skeleton className="h-48" />
      ) : query.error ? (
        <ErrorState error={query.error} retry={() => void query.refetch()} />
      ) : !query.data.items.length ? (
        <p className="text-sm text-muted-foreground">{m.sdk_integrations_empty_e4d1a6()}</p>
      ) : (
        <ul className="space-y-4">
          {query.data.items.map((item) => (
            <IntegrationRow key={item.id} teamId={teamId} item={item} sites={sites} />
          ))}
        </ul>
      )}
    </SettingsSection>
  );
}

function IntegrationRow({ teamId, item, sites }: { teamId: string; item: TeamIntegration; sites: TeamSite[] }) {
  return (
    <li className="space-y-4 rounded-md border border-border p-4">
      <div className="min-w-0">
        <p className="break-all font-medium">{item.clientName}</p>
        <p className="mt-1 break-all text-xs text-muted-foreground">
          {m.sdk_host_redirects_9d9966({ origin: item.redirectOrigin })}
        </p>
      </div>
      <dl className="grid gap-3 text-sm sm:grid-cols-2">
        <Field label={m.sdk_integration_sites_65cad7()}>
          {item.sites.length ? item.sites.map((site) => site.domain).join(", ") : m.sdk_integration_no_sites_25a720()}
        </Field>
        <Field label={m.sdk_integration_scopes_a289cc()}>{item.scopes.map((scope) => scopeLabel(scope)).join(" · ")}</Field>
        <Field label={m.sdk_integration_approver_b35c44()}>
          {item.approvedBy ? item.approvedBy.name : m.sdk_integration_approver_deleted_7c9329()}
        </Field>
        <Field label={m.sdk_integration_last_used_9a6740()}>
          {item.lastUsedAt ? new Date(item.lastUsedAt).toLocaleString() : m.sdk_integration_never_used_addbec()}
        </Field>
      </dl>
      {item.approvedBy && !item.approverInTeam && (
        <p className="text-xs leading-5 text-destructive">{m.sdk_integration_approver_missing_6b97fd()}</p>
      )}
      <div className="flex flex-wrap gap-2">
        <EditSitesDialog teamId={teamId} item={item} sites={sites} />
        <RevokeDialog teamId={teamId} item={item} />
      </div>
    </li>
  );
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="mt-1 break-words">{children}</dd>
    </div>
  );
}

function EditSitesDialog({ teamId, item, sites }: { teamId: string; item: TeamIntegration; sites: TeamSite[] }) {
  const [open, setOpen] = useState(false),
    [siteIds, setSiteIds] = useState<string[]>([]),
    [pending, setPending] = useState(false),
    [error, setError] = useState("");
  const client = useQueryClient();
  async function save() {
    if (pending) return;
    setPending(true);
    setError("");
    try {
      await updateIntegrationSites(teamId, item.id, siteIds);
      await client.invalidateQueries({ queryKey: ["team-integrations", teamId] });
      toast.success(m.sdk_integration_sites_saved_0c72e0());
      setOpen(false);
    } catch (e) {
      setError(message(e));
      toast.error(message(e));
    } finally {
      setPending(false);
    }
  }
  return (
    <Dialog
      open={open}
      onOpenChange={(value) => {
        if (pending) return;
        if (value) setSiteIds(item.sites.map((site) => site.id));
        setOpen(value);
        setError("");
      }}
    >
      <DialogTrigger asChild>
        <Button variant="outline" size="sm">
          {m.sdk_integration_edit_sites_cf4a84()}
        </Button>
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{m.sdk_integration_edit_sites_cf4a84()}</DialogTitle>
          <DialogDescription>{item.clientName}</DialogDescription>
        </DialogHeader>
        <div className="max-h-64 space-y-1 overflow-y-auto rounded-md bg-card p-2">
          {sites.map((site) => (
            <Label
              key={site.id}
              className="flex min-h-10 cursor-pointer items-center gap-3 rounded-md px-2 hover:bg-muted"
            >
              <Checkbox
                checked={siteIds.includes(site.id)}
                disabled={pending}
                onCheckedChange={(checked) => setSiteIds((ids) => toggleId(ids, site.id, checked === true))}
              />
              <span className="break-all text-sm">{site.domain}</span>
            </Label>
          ))}
        </div>
        {!siteIds.length && <p className="text-xs text-muted-foreground">{m.sdk_choose_one_site_939e0f()}</p>}
        <Feedback error={error} />
        <DialogFooter>
          <DialogClose asChild>
            <Button variant="outline" disabled={pending}>
              {m.cancel_2cd0f3()}
            </Button>
          </DialogClose>
          <Button disabled={pending || !siteIds.length} onClick={() => void save()}>
            {m.sdk_integration_save_sites_747a44()}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function RevokeDialog({ teamId, item }: { teamId: string; item: TeamIntegration }) {
  const [open, setOpen] = useState(false),
    [pending, setPending] = useState(false),
    [error, setError] = useState("");
  const client = useQueryClient();
  async function revoke() {
    if (pending) return;
    setPending(true);
    setError("");
    try {
      await revokeTeamIntegration(teamId, item.id);
      await client.invalidateQueries({ queryKey: ["team-integrations", teamId] });
      toast.success(m.sdk_integration_revoked_853156());
      setOpen(false);
    } catch (e) {
      setError(message(e));
      toast.error(message(e));
    } finally {
      setPending(false);
    }
  }
  return (
    <Dialog
      open={open}
      onOpenChange={(value) => {
        if (!pending) {
          setOpen(value);
          setError("");
        }
      }}
    >
      <DialogTrigger asChild>
        <Button variant="outline" size="sm">
          {m.sdk_integration_revoke_64264c()}
        </Button>
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{m.sdk_integration_revoke_title_8c507d()}</DialogTitle>
          <DialogDescription>{m.sdk_integration_revoke_description_05ed1a({ name: item.clientName })}</DialogDescription>
        </DialogHeader>
        <Feedback error={error} />
        <DialogFooter>
          <DialogClose asChild>
            <Button variant="outline" disabled={pending}>
              {m.cancel_2cd0f3()}
            </Button>
          </DialogClose>
          <Button variant="destructive" disabled={pending} onClick={() => void revoke()}>
            {m.sdk_integration_revoke_64264c()}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
