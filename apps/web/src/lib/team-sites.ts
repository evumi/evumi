import type { Me } from "./session";

declare module "@tanstack/react-router" {
  interface HistoryState {
    exploreSites?: boolean;
  }
}

export function exploreSitesLocation() {
  return { to: "/sites" as const, search: {}, state: { exploreSites: true } };
}

export function teamSitesLocation(team?: Pick<Me["teams"][number], "slug"> | null) {
  return team
    ? { to: "/$teamSlug/sites" as const, params: { teamSlug: team.slug }, search: {} }
    : { to: "/sites" as const, search: {} };
}

export function directoryPreference(userId: string): { teamId?: string; explore?: boolean } {
  try {
    const value: unknown = JSON.parse(sessionStorage.getItem(`evumi-sites:${userId}`) || "{}");
    if (!value || typeof value !== "object") return {};
    return {
      teamId: "teamId" in value && typeof value.teamId === "string" ? value.teamId : undefined,
      explore: "explore" in value && value.explore === true,
    };
  }
  catch { return {}; }
}
export function rememberDirectory(userId: string, teamId: string | undefined, explore: boolean) {
  try { sessionStorage.setItem(`evumi-sites:${userId}`, JSON.stringify({ teamId, explore })); }
  catch { /* Explicit routes still work when storage is unavailable. */ }
}
