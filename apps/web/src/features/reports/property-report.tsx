import { canViewSection } from "@evumi/shared";
import * as m from "@evumi/i18n/messages";
import { reportQueryOptions } from "../../lib/report-query";
import { HistoryNote } from "./history-note";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Skeleton } from "@evumi/ui/components/skeleton";
import { EmptyState, ErrorState } from "@evumi/ui";
import type { DimensionReport, ReportDimension } from "@evumi/shared";
import { api } from "../../lib/api";
import { ReportRows, type Scope } from "./report-panel";
export function usePropertyKeys(scope: Scope) {
  const client = useQueryClient();
  return useQuery({
    ...reportQueryOptions<string[]>(client, scope, "properties"),
    enabled: canViewSection(scope.site, "properties"),
    queryFn: () => api<string[]>(`/api/sites/${scope.site.id}/report`, {
      includeImported: scope.includeImported, interval: scope.interval, report: "properties", start: scope.start, end: scope.end, filters: scope.filters,
    }),
  });
}
export function PropertyReport({ scope, name, onFilter }: {
  scope: Scope;
  name?: string;
  onFilter: (d: ReportDimension, value: string, missing?: boolean) => void;
}) {
  const keys = usePropertyKeys(scope);
  if (keys.isPending) return <Skeleton className="h-48" />;
  if (keys.error) return <ErrorState error={keys.error} />;
  if (!name) return <EmptyState title={m.no_custom_properties_yet_99bf6d()}>{m.properties_attached_to_events_appear_94e1b4()}</EmptyState>;
  return <PropertyValues key={name} scope={scope} name={name} onFilter={onFilter} />;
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
		queryFn: () =>
			api<DimensionReport>(`/api/sites/${scope.site.id}/report`, {
                includeImported: scope.includeImported, interval: scope.interval,
				report: "breakdown",
				dimension,
                limit: 9,
				start: scope.start,
				end: scope.end,
				filters: scope.filters,
			}),
	});
	return query.isPending ? (
		<Skeleton className="h-48" />
	) : query.error ? (
		<ErrorState error={query.error} />
	) : (
		<><ReportRows data={query.data} dimension={dimension} onFilter={onFilter} /><HistoryNote history={query.data.history} label={name}/></>
	);
}
