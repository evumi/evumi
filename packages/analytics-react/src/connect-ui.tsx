import { useState, type FormEvent, type ReactNode } from "react";
import { ProviderMark } from "./brand";
import { format, type Messages } from "./i18n";
import { useEvumi } from "./provider";
import type { HostClient, HostState, SiteOption } from "./types";

type ConnectTarget = { providerId: string } | { url: string };
import { Button, ErrorState, Notice, Panel } from "./ui";

export const connectParam = "evumi_connect";

/** Reads and removes the one-shot `evumi_connect` marker the host redirect appends. */
export function takeConnectResult(href: string): { href: string; result: string | null } {
  const url = new URL(href);
  const result = url.searchParams.get(connectParam);
  url.searchParams.delete(connectParam);
  return { href: url.toString(), result };
}

export function connectNotice(result: string | null, messages: Messages): string | null {
  if (result === "cancelled") return messages.cancelledNotice;
  if (result === "failed") return messages.failedNotice;
  return null;
}

export function ConnectView({
  client,
  state,
  notice,
  onState,
  onRetry,
}: {
  client: HostClient;
  state: HostState;
  notice: string | null;
  onState: (next: HostState) => void;
  onRetry: () => void;
}) {
  const { messages } = useEvumi();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (cause) {
      setError(cause);
    } finally {
      setBusy(false);
    }
  };

  const redirect = (target: ConnectTarget) =>
    run(async () => {
      const { authorizeUrl } = await client.connect({ ...target, returnTo: currentHref() });
      window.location.assign(authorizeUrl);
    });

  const bind = (site: SiteOption) =>
    run(async () => {
      onState(await client.bind({ siteId: site.id }));
    });

  let view: ReactNode;
  switch (state.status) {
    case "needs_connection":
      view = (
        <Panel title={messages.connectTitle}>
          {state.providers.length === 0 ? (
            <Notice>{messages.connectNoProvider}</Notice>
          ) : (
            <>
              <p className="ev:text-[0.8125rem] ev:text-[var(--evumi-muted-foreground)]">{messages.connectProviderHint}</p>
              <ul className="ev:flex ev:flex-col ev:gap-2">
                {state.providers.map((provider) => (
                  <li key={provider.id} className="ev:flex ev:flex-wrap ev:items-center ev:justify-between ev:gap-2">
                    <span className="ev:flex ev:items-center ev:gap-2 ev:text-[0.875rem]">
                      <ProviderMark provider={provider} />
                      {provider.name}
                      {provider.recommended ? (
                        <span className="ev:rounded ev:bg-[var(--evumi-accent)] ev:px-1.5 ev:text-xs">
                          {messages.connectRecommended}
                        </span>
                      ) : null}
                    </span>
                    <Button
                      variant="primary"
                      disabled={busy}
                      onClick={() => void redirect({ providerId: provider.id })}
                    >
                      {messages.connectAction}
                    </Button>
                  </li>
                ))}
              </ul>
            </>
          )}
          {state.capabilities.customProvider ? (
            <CustomProviderForm disabled={busy} onSubmit={(url) => void redirect({ url })} title={messages.connectOtherTitle} />
          ) : null}
        </Panel>
      );
      break;
    case "needs_site":
      view = (
        <Panel title={messages.siteTitle}>
          <p className="ev:text-[0.8125rem] ev:text-[var(--evumi-muted-foreground)]">{messages.siteHint}</p>
          {state.sites.length === 0 ? (
            <Notice>{format(messages.siteNoMatch, { domain: state.dataDomain ?? "" })}</Notice>
          ) : (
            <ul className="ev:flex ev:flex-col ev:gap-2">
              {state.sites.map((site) => (
                <li key={site.id} className="ev:flex ev:flex-wrap ev:items-center ev:justify-between ev:gap-2">
                  <span className="ev:text-[0.875rem]">
                    {site.domain}
                    <span className="ev:ml-2 ev:text-xs ev:text-[var(--evumi-muted-foreground)]">
                      {siteStatus(site, messages)}
                    </span>
                  </span>
                  <Button variant="primary" disabled={busy} onClick={() => void bind(site)}>
                    {messages.siteUse}
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </Panel>
      );
      break;
    case "reauth_required": {
      const providerId = state.connection?.providerId ?? state.providers[0]?.id;
      view = (
        <Panel title={messages.reauthTitle}>
          <Notice tone="error">{messages.reauthBody}</Notice>
          {providerId ? (
            <Button variant="primary" disabled={busy} onClick={() => void redirect({ providerId })}>
              {messages.reauthAction}
            </Button>
          ) : (
            <Notice>{messages.unavailable}</Notice>
          )}
        </Panel>
      );
      break;
    }
    case "provider_unavailable":
      view = (
        <Panel title={messages.unavailableTitle}>
          <Notice tone="error">{messages.unavailableBody}</Notice>
          <Button onClick={onRetry}>{messages.retry}</Button>
        </Panel>
      );
      break;
    default:
      view = <Notice>{messages.unavailable}</Notice>;
  }

  return (
    <div className="ev:flex ev:flex-col ev:gap-3">
      {notice ? <Notice>{notice}</Notice> : null}
      {error ? <ErrorState error={error} /> : null}
      {view}
    </div>
  );
}

function CustomProviderForm({ title, disabled, onSubmit }: { title: string; disabled: boolean; onSubmit: (url: string) => void }) {
  const { messages } = useEvumi();
  const [address, setAddress] = useState("");
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (address.trim()) onSubmit(address.trim());
  };
  return (
    <form onSubmit={submit} className="ev:flex ev:flex-col ev:gap-2 ev:border-t ev:border-[var(--evumi-border)] ev:pt-3">
      <h3 className="ev:text-[0.875rem] ev:font-medium">{title}</h3>
      <p className="ev:text-xs ev:text-[var(--evumi-muted-foreground)]">{messages.connectOtherHint}</p>
      <label className="ev:flex ev:flex-col ev:gap-1 ev:text-xs ev:font-medium">
        {messages.connectOtherAddress}
        <input
          type="url"
          required
          value={address}
          onChange={(event) => setAddress(event.target.value)}
          className="ev:h-8 ev:rounded-[var(--evumi-radius)] ev:border ev:border-[var(--evumi-border)] ev:px-2 ev:text-[0.8125rem]"
          placeholder="https://"
        />
      </label>
      <Button type="submit" disabled={disabled} className="ev:self-start">
        {messages.connectAction}
      </Button>
    </form>
  );
}

function siteStatus(site: SiteOption, messages: Messages) {
  if (site.dataStatus === "receiving") return messages.siteStatusReceiving;
  if (site.dataStatus === "stale") return messages.siteStatusStale;
  return messages.siteStatusEmpty;
}

function currentHref() {
  return takeConnectResult(window.location.href).href;
}
