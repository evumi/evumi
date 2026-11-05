import { errorFromResponse } from "./errors";
import type {
  CardName,
  CardResult,
  ConnectRequest,
  HostClient,
  HostState,
  QueryOptions,
  ReportScope,
  SessionClient,
  SiteSummary,
} from "./types";

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

type Json = Record<string, unknown> | unknown[];

async function send<T>(
  fetchImpl: FetchLike,
  method: "GET" | "POST" | "DELETE",
  url: string,
  options: { body?: Json; signal?: AbortSignal; credentials?: RequestCredentials },
): Promise<T> {
  const headers: Record<string, string> = { accept: "application/json" };
  if (options.body !== undefined) headers["content-type"] = "application/json";
  const response = await fetchImpl(url, {
    method,
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
    signal: options.signal,
    credentials: options.credentials,
  });
  if (!response.ok) throw await errorFromResponse(response);
  return (await response.json()) as T;
}

const trimBase = (base: string) => base.replace(/\/+$/, "");
const defaultFetch: FetchLike = (input, init) => globalThis.fetch(input, init);

export function createSessionClient({
  base,
  siteId,
  fetch: fetchImpl = defaultFetch,
}: {
  base: string;
  siteId: string;
  fetch?: FetchLike;
}): SessionClient {
  const root = `${trimBase(base)}/sites/${encodeURIComponent(siteId)}`;
  return {
    kind: "session",
    query<C extends CardName>(card: C, scope: ReportScope, options: QueryOptions) {
      return send<CardResult<C>>(fetchImpl, "POST", `${root}/reports/${card}`, {
        body: scope as unknown as Json,
        signal: options.signal,
        credentials: "same-origin",
      });
    },
    site(options) {
      return send<SiteSummary>(fetchImpl, "GET", root, { signal: options?.signal, credentials: "same-origin" });
    },
  };
}

export function createHostClient({ base, fetch: fetchImpl = defaultFetch }: { base: string; fetch?: FetchLike }): HostClient {
  const root = trimBase(base);
  return {
    kind: "host",
    query<C extends CardName>(card: C, scope: ReportScope, options: QueryOptions) {
      return send<CardResult<C>>(fetchImpl, "POST", `${root}/reports/${card}`, {
        body: scope as unknown as Json,
        signal: options.signal,
      });
    },
    site(options) {
      return send<SiteSummary>(fetchImpl, "GET", `${root}/site`, { signal: options?.signal });
    },
    state(options) {
      return send<HostState>(fetchImpl, "GET", root, { signal: options?.signal });
    },
    connect(request: ConnectRequest, options) {
      return send<{ authorizeUrl: string }>(fetchImpl, "POST", `${root}/connect`, {
        body: request as unknown as Json,
        signal: options?.signal,
      });
    },
    bind(request, options) {
      return send<HostState>(fetchImpl, "POST", `${root}/bind`, { body: request, signal: options?.signal });
    },
    unbind(options) {
      return send<HostState>(fetchImpl, "DELETE", root, { signal: options?.signal });
    },
    discover(options) {
      return send<HostState>(fetchImpl, "POST", `${root}/discover`, { signal: options?.signal });
    },
  };
}
