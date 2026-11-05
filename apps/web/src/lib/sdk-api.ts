import { api } from "./api";
import { sdkConsentContextPath, type SdkConsentTeam } from "./sdk-consent";

export type SdkConsentContext = {
  client: { id: string; name: string; managed: boolean; redirectOrigin: string };
  scopes: string[];
  /** The host's domain, when it named one: only that domain's site can be shared. */
  domain: string | null;
  match: { teamId: string; siteId: string; domain: string } | null;
  teams: SdkConsentTeam[];
};

export type SdkConsentDecision = {
  oauth_query: string;
  accept: boolean;
  teamId?: string;
  siteIds: string[];
  scopes: string[];
};

export type TeamIntegration = {
  id: string;
  clientName: string;
  redirectOrigin: string;
  managed: boolean;
  sites: { id: string; domain: string }[];
  scopes: string[];
  approvedBy: { id: string; name: string } | null;
  approverInTeam: boolean;
  approvedAt: number;
  lastUsedAt: number | null;
};

export function fetchSdkConsentContext(search: string) {
  return api<SdkConsentContext>(sdkConsentContextPath(search));
}

export function submitSdkConsent(decision: SdkConsentDecision) {
  return api<{ redirectUri: string }>("/api/sdk/consent", decision);
}

export function fetchTeamIntegrations(teamId: string) {
  return api<{ items: TeamIntegration[] }>(`/api/teams/${encodeURIComponent(teamId)}/integrations`);
}

export function updateIntegrationSites(teamId: string, id: string, siteIds: string[]) {
  return api<TeamIntegration>(`/api/teams/${encodeURIComponent(teamId)}/integrations/${encodeURIComponent(id)}`, { siteIds }, "PATCH");
}

export function revokeTeamIntegration(teamId: string, id: string) {
  return api<unknown>(`/api/teams/${encodeURIComponent(teamId)}/integrations/${encodeURIComponent(id)}`, undefined, "DELETE");
}
