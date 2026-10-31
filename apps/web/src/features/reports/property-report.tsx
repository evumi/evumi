import { canViewSection } from "@evumi/shared";
import * as m from "@evumi/i18n/messages";
import { reportBody, reportQueryOptions } from "../../lib/report-query";
import { HistoryNote } from "./history-note";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Skeleton } from "@evumi/ui/components/skeleton";
import { EmptyState, ErrorState } from "@evumi/ui";
import type { DimensionReport, ReportDimension } from "@evumi/shared";
import { api } from "../../lib/api";
import { ReportRows, type Scope } from "./report-panel";
export function usePropertyKeys(scope: Scope, enabled = true) {
  const client = useQueryClient();
  return useQuery({
    ...reportQueryOptions<string[]>(client, scope, "properties"),
    enabled: enabled && canViewSection(scope.site, "properties"),
    queryFn: ({ signal }: { signal: AbortSignal }) => api<string[]>(`/api/sites/${scope.site.id}/reports/properties`, reportBody(scope), undefined, signal),
  });
}
export function PropertyReport({ scope, name, onFilter }: {
  scope: Scope;
  name?: string;
  onFilter: (d: ReportDimension, value: string, missing?: boolean) => void;
}) {
  const keys = usePropertyKeys(scope, !name);
  // An explicit property can load its values while the menu discovers other keys.
  if (name) return <PropertyValues key={name} scope={scope} name={name} onFilter={onFilter} />;
  if (keys.isPending) return <Skeleton className="h-48" />;
  if (keys.error) return <ErrorState error={keys.error} />;
  return <EmptyState title={m.no_custom_properties_yet_99bf6d()}>{m.properties_attached_to_events_appear_94e1b4()}</EmptyState>;
}
function PropertyValues({
	scope,
	name,
	onFilter,
}: {
	scope: Scope;
	name: string;
	onFilter: (d: ReportDimension, value: string, missing?: boolean) => void;
}) {
	const client = useQueryClient();
	const dimension = `prop:${name}` as const;
	const query = useQuery({
		...reportQueryOptions<DimensionReport>(client, scope, "property-values", [name]),
		queryFn: ({ signal }: { signal: AbortSignal }) =>
			api<DimensionReport>(`/api/sites/${scope.site.id}/reports/property-values`, {
				...reportBody(scope), property: name, limit: 9,
			}, undefined, signal),
	});
	return query.isPending ? (
		<Skeleton className="h-48" />
	) : query.error ? (
		<ErrorState error={query.error} />
	) : (
		<><ReportRows data={query.data} dimension={dimension} onFilter={onFilter} /><HistoryNote history={query.data.history} label={name}/></>
	);
}
