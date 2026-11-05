/** Who a report read acts for. A null user is an anonymous reader of a public site. */
export type ReportPrincipal =
  | { kind: "user"; userId: string | null }
  | { kind: "grant"; grantId: string; teamId: string; siteIds: string[]; scopes: string[] };

export const userPrincipal = (userId: string | null): ReportPrincipal => ({ kind: "user", userId });
