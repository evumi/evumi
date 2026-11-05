import { useQuery } from "@tanstack/react-query";
import { useEvumi } from "../provider";
import type { CardName, CardResult, ReportScope, SiteSummary } from "../types";

const clientIds = new WeakMap<object, number>();
let lastClientId = 0;

/** Distinguishes cache entries per client instance without ever reading the host's own keys. */
export function clientId(client: object) {
  let id = clientIds.get(client);
  if (id === undefined) {
    id = ++lastClientId;
    clientIds.set(client, id);
  }
  return id;
}

export function useSiteQuery(siteKey: string) {
  const { client } = useEvumi();
  return useQuery<SiteSummary>({
    queryKey: ["evumi", clientId(client), siteKey, "site"],
    queryFn: ({ signal }) => client.site({ signal }),
  });
}

export function useCardQuery<C extends CardName>(
  siteKey: string,
  card: C,
  scope: ReportScope,
  enabled: boolean,
  refetchInterval?: number,
) {
  const { client } = useEvumi();
  return useQuery<CardResult<C>>({
    queryKey: ["evumi", clientId(client), siteKey, card, scope],
    queryFn: ({ signal }) => client.query(card, scope, { signal }),
    enabled,
    refetchInterval,
  });
}
