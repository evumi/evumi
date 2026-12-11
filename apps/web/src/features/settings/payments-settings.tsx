import { getLocale } from "@evumi/i18n";
import * as m from "@evumi/i18n/messages";
import { useId, useRef, useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@evumi/ui/components/button";
import { Card, CardContent } from "@evumi/ui/components/card";
import { Checkbox } from "@evumi/ui/components/checkbox";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@evumi/ui/components/dialog";
import { Input } from "@evumi/ui/components/input";
import { Label } from "@evumi/ui/components/label";
import { Skeleton } from "@evumi/ui/components/skeleton";
import { ErrorState } from "@evumi/ui";
import { Check, Copy } from "lucide-react";
import { STRIPE_WEBHOOK_EVENT_TYPES, type PaymentConnectionStatus, type PaymentDeliveryOutcome, type PaymentSettings } from "@evumi/shared";
import { api } from "../../lib/api";
import { copyText } from "../../lib/feedback";

export function paymentOutcomeLabel(outcome: PaymentDeliveryOutcome): string {
  switch (outcome) {
    case "accepted_attributed": return m.payments_outcome_accepted_attributed();
    case "accepted_inherited": return m.payments_outcome_accepted_inherited();
    case "accepted_unattributed": return m.payments_outcome_accepted_unattributed();
    case "duplicate": return m.payments_outcome_duplicate();
    case "ignored_event_type": return m.payments_outcome_ignored_event_type();
    case "ignored_test_mode": return m.payments_outcome_ignored_test_mode();
    case "ignored_paused": return m.payments_outcome_ignored_paused();
    case "ignored_not_paid": return m.payments_outcome_ignored_not_paid();
    case "ignored_zero_amount": return m.payments_outcome_ignored_zero_amount();
    case "rejected_signature": return m.payments_outcome_rejected_signature();
    case "rejected_timestamp": return m.payments_outcome_rejected_timestamp();
    case "rejected_payload": return m.payments_outcome_rejected_payload();
    case "failed_queue": return m.payments_outcome_failed_queue();
  }
}

/** The SDK call the site's own code makes before sending a visitor to checkout. */
export function paymentAttributionSnippet(visitorIdentity: PaymentSettings["visitorIdentity"]) {
  return [
    "// Browser: before redirecting to Stripe",
    "const attribution = await analytics.paymentAttribution();",
    "",
    "// Checkout Session (your server): pass both",
    "client_reference_id: attribution?.clientReferenceId,",
    "metadata: attribution?.metadata,",
    "subscription_data: { metadata: attribution?.metadata }, // subscriptions",
    "",
    "// Payment Link",
    "location.href = withPaymentAttribution(paymentLink, attribution);",
    ...(visitorIdentity === "browser" ? ["", "// This site uses the anonymous browser ID: the token is issued for it."] : []),
  ].join("\n");
}

function CopyField({ value, label }: { value: string; label: string }) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  return (
    <div className="space-y-2">
      <div className="flex min-w-0 items-center gap-2 rounded-md bg-muted p-3">
        <code className="min-w-0 flex-1 break-all text-xs leading-5">{value}</code>
        <Button
          variant="ghost"
          size="icon-32"
          aria-label={label}
          onClick={async () => {
            try { await copyText(value); setState("copied"); } catch { setState("failed"); }
          }}
        >
          {state === "copied" ? <Check /> : <Copy />}
        </Button>
      </div>
      {state === "failed" && <p role="alert" className="text-sm text-destructive">{m.payments_copy_failed()}</p>}
    </div>
  );
}

const time = (value: number) => new Date(value).toLocaleString(getLocale(), { dateStyle: "medium", timeStyle: "short" });

function Deliveries({ connection }: { connection: PaymentConnectionStatus }) {
  return (
    <div className="space-y-3">
      <h3 className="text-sm font-medium">{m.payments_deliveries_title()}</h3>
      <p className="text-sm leading-6 text-muted-foreground">
        {connection.lastReceivedAt && connection.lastOutcome
          ? m.payments_last_received({ time: time(connection.lastReceivedAt), outcome: paymentOutcomeLabel(connection.lastOutcome) })
          : m.payments_never_received()}
      </p>
      {connection.recent.length > 0 && (
        <ul className="divide-y divide-border text-sm">
          {connection.recent.map((entry) => (
            <li key={entry.outcome} className="flex items-center justify-between gap-4 py-2">
              <span className="min-w-0">{paymentOutcomeLabel(entry.outcome)}</span>
              <span className="shrink-0 tabular-nums text-muted-foreground">{entry.count.toLocaleString(getLocale())}</span>
            </li>
          ))}
        </ul>
      )}
      <p className="text-xs leading-5 text-muted-foreground">{m.payments_deliveries_note()}</p>
    </div>
  );
}

/**
 * Stripe revenue for one site: reserve the webhook URL, paste the signing secret, see what
 * arrived. Team owners and administrators manage it; everyone else sees whether it is connected.
 */
export function PaymentSettingsPanel({ siteId }: { siteId: string }) {
  const client = useQueryClient(), secretId = useId(), testId = useId();
  const [secret, setSecret] = useState(""), [rotating, setRotating] = useState(false), [confirming, setConfirming] = useState(false);
  const disconnectButton = useRef<HTMLButtonElement>(null), createUrlButton = useRef<HTMLButtonElement>(null);
  const key = ["payments", siteId], path = `/api/sites/${siteId}/payments`;
  const query = useQuery({ queryKey: key, queryFn: ({ signal }) => api<PaymentSettings>(path, undefined, "GET", signal) });
  const apply = (data: PaymentSettings) => client.setQueryData(key, data);
  const reserve = useMutation({
    mutationFn: () => api<PaymentSettings>(`${path}/stripe`, {}, "PUT"),
    onMutate: () => { save.reset(); testMode.reset(); disconnect.reset(); },
    onSuccess: apply,
  });
  const save = useMutation({
    meta: { successMessage: m.payments_secret_saved() },
    mutationFn: (value: string) => api<PaymentSettings>(`${path}/stripe`, { secret: value }, "PUT"),
    onMutate: () => { reserve.reset(); testMode.reset(); disconnect.reset(); },
    onSuccess: (data) => { apply(data); setSecret(""); setRotating(false); },
  });
  const testMode = useMutation({
    mutationFn: (acceptTestEvents: boolean) => api<PaymentSettings>(`${path}/stripe`, { acceptTestEvents }, "PUT"),
    onMutate: () => { reserve.reset(); save.reset(); disconnect.reset(); },
    onSuccess: apply,
  });
  const disconnect = useMutation({
    meta: { successMessage: m.payments_disconnected() },
    mutationFn: () => api<PaymentSettings>(`${path}/stripe`, undefined, "DELETE"),
    onMutate: () => { reserve.reset(); save.reset(); testMode.reset(); },
    onSuccess: (data) => { apply(data); setConfirming(false); setSecret(""); setRotating(false); },
  });

  const header = (
    <header className="mb-6 border-b border-border pb-5">
      <h2 className="text-base font-medium">{m.payments_title()}</h2>
      <p className="mt-1.5 text-sm leading-6 text-muted-foreground">
        {m.payments_description()}{" "}
        <a className="text-primary hover:underline" href="/docs/guides/payments" target="_blank" rel="noreferrer">{m.payments_docs_link()}</a>
      </p>
    </header>
  );
  if (query.error) return <ErrorState error={query.error} retry={() => void query.refetch()} />;
  if (!query.data) return <Skeleton className="h-56" />;
  const settings = query.data, connection = settings.connections.find((entry) => entry.provider === "stripe")!;
  const failure = reserve.error ?? save.error ?? testMode.error;
  const submit = (event: FormEvent) => { event.preventDefault(); if (secret.trim()) save.mutate(secret.trim()); };

  const secretForm = (
    <form className="space-y-3" onSubmit={submit}>
      <div className="space-y-2">
        <Label htmlFor={secretId}>{m.payments_secret_label()}</Label>
        <Input id={secretId} type="password" autoComplete="off" spellCheck={false} placeholder="whsec_…" value={secret}
          onChange={(event) => setSecret(event.target.value)} aria-describedby={`${secretId}-help`} />
        <p id={`${secretId}-help`} className="text-xs leading-5 text-muted-foreground">{m.payments_secret_help()}</p>
      </div>
      <div className="flex flex-wrap gap-2">
        <Button type="submit" disabled={!secret.trim() || save.isPending}>{connection.connected ? m.payments_rotate_save() : m.payments_connect()}</Button>
        {rotating && <Button type="button" variant="ghost" onClick={() => { setRotating(false); setSecret(""); save.reset(); }}>{m.payments_cancel()}</Button>}
      </div>
    </form>
  );

  return (
    <Card className="gap-0 py-0">
      <CardContent className="p-5 sm:p-6">
        {header}
        {!settings.canManage ? (
          <p className="text-sm leading-6 text-muted-foreground">
            {connection.connected ? m.payments_connected_readonly() : m.payments_not_connected_readonly()}
          </p>
        ) : (
          <div className="space-y-6">
            {!settings.canSave && <p role="alert" className="text-sm leading-6 text-destructive">{m.payments_key_missing()}</p>}
            {failure && <p role="alert" className="text-sm leading-6 text-destructive">{failure.message}</p>}
            {!connection.webhookUrl ? (
              <div className="space-y-3">
                <p className="text-sm leading-6">{m.payments_start_help()}</p>
                <Button ref={createUrlButton} disabled={!settings.canSave || reserve.isPending} onClick={() => reserve.mutate()}>{m.payments_create_url()}</Button>
              </div>
            ) : (
              <>
                <div className="space-y-2">
                  <h3 className="text-sm font-medium">{m.payments_webhook_url()}</h3>
                  <CopyField value={connection.webhookUrl} label={m.payments_copy_url()} />
                  <p className="text-xs leading-5 text-muted-foreground">{m.payments_webhook_url_note()}</p>
                </div>
                <div className="space-y-2">
                  <h3 className="text-sm font-medium">{m.payments_events_title()}</h3>
                  <p className="text-sm leading-6 text-muted-foreground">{m.payments_events_help()}</p>
                  <ul className="grid gap-1 text-xs leading-5 sm:grid-cols-2">
                    {STRIPE_WEBHOOK_EVENT_TYPES.map((type) => <li key={type}><code className="break-all">{type}</code></li>)}
                  </ul>
                </div>
                {!connection.connected ? secretForm : (
                  <div className="space-y-3">
                    <h3 className="text-sm font-medium">{m.payments_secret_label()}</h3>
                    <p className="text-sm leading-6 text-muted-foreground">
                      {m.payments_secret_stored({ hint: connection.secretHint ?? "" })}
                      {connection.previousSecretUntil ? " " + m.payments_previous_secret({ time: time(connection.previousSecretUntil) }) : ""}
                    </p>
                    {rotating ? secretForm : <Button variant="outline" onClick={() => setRotating(true)}>{m.payments_rotate()}</Button>}
                  </div>
                )}
                {connection.connected && (
                  <>
                    <Label htmlFor={testId} className="flex cursor-pointer items-start gap-3 text-sm font-normal leading-6">
                      <Checkbox id={testId} className="mt-1" checked={connection.acceptTestEvents} disabled={testMode.isPending}
                        onCheckedChange={(checked) => testMode.mutate(checked === true)} />
                      <span>
                        <span className="block font-medium">{m.payments_test_mode()}</span>
                        <span className="block text-muted-foreground">{m.payments_test_mode_help()}</span>
                      </span>
                    </Label>
                    <Deliveries connection={connection} />
                    <div className="space-y-2">
                      <h3 className="text-sm font-medium">{m.payments_attribution_title()}</h3>
                      <p className="text-sm leading-6 text-muted-foreground">{m.payments_attribution_help()}</p>
                      <pre className="overflow-x-auto rounded-md bg-muted p-3 text-xs leading-5"><code>{paymentAttributionSnippet(settings.visitorIdentity)}</code></pre>
                    </div>
                    {settings.clientRevenue && <p className="text-sm leading-6 text-muted-foreground">{m.payments_client_revenue_warning()}</p>}
                  </>
                )}
                <div className="border-t border-border pt-5">
                  <Button ref={disconnectButton} variant="outline" onClick={() => { disconnect.reset(); setConfirming(true); }}>
                    {connection.connected ? m.payments_disconnect() : m.payments_remove_url()}
                  </Button>
                </div>
              </>
            )}
          </div>
        )}
        <Dialog open={confirming} onOpenChange={(open) => { setConfirming(open); if (!open) disconnect.reset(); }}>
          <DialogContent onCloseAutoFocus={(event) => { event.preventDefault(); (disconnectButton.current ?? createUrlButton.current)?.focus(); }}>
            <DialogHeader>
              <DialogTitle>{m.payments_disconnect_title()}</DialogTitle>
              <DialogDescription>{m.payments_disconnect_description()}</DialogDescription>
            </DialogHeader>
            {disconnect.error && <p role="alert" className="text-sm leading-6 text-destructive">{disconnect.error.message}</p>}
            <DialogFooter>
              <DialogClose asChild><Button variant="ghost">{m.payments_cancel()}</Button></DialogClose>
              <Button variant="destructive" disabled={disconnect.isPending} onClick={() => disconnect.mutate()}>{m.payments_disconnect()}</Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      </CardContent>
    </Card>
  );
}
