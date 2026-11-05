export const sdkWriteScope = "sites:write";

export type SdkConsentTeam = {
  id: string;
  name: string;
  sites: { id: string; domain: string }[];
  preselectedSiteIds: string[];
};

export function sdkResourceIdentifier(origin: string) {
  return new URL("/api/sdk", origin).href;
}

export function isSdkConsentSearch(search: string, origin: string) {
  return new URLSearchParams(search).get("resource") === sdkResourceIdentifier(origin);
}

export function sdkConsentContextPath(search: string) {
  const params = new URLSearchParams(search);
  const query = new URLSearchParams();
  for (const key of ["client_id", "scope", "evumi_site_hint"]) {
    const value = params.get(key);
    if (value) query.set(key, value);
  }
  return `/api/sdk/consent/context?${query}`;
}

export function defaultTeamId(teams: SdkConsentTeam[]) {
  return (teams.find((team) => team.preselectedSiteIds.length) ?? teams[0])?.id ?? null;
}

export function toggleId(ids: string[], id: string, on: boolean) {
  if (!on) return ids.filter((item) => item !== id);
  return ids.includes(id) ? ids : [...ids, id];
}

export function approvalScopes(requested: string[], siteWrite: boolean) {
  return requested.filter((scope) => scope !== sdkWriteScope || siteWrite);
}

/** Without a site for the host's domain, approval only lets the host create it (sites:write). */
export function canApproveSdk(teamId: string | null, siteIds: string[], awaitingSite = false, siteWrite = false) {
  if (teamId === null) return false;
  return awaitingSite ? siteWrite : siteIds.length > 0;
}
