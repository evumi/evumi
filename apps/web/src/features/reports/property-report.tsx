import { HistoryNote } from "./history-note";
import { useQuery } from "@tanstack/react-query";
import { Skeleton } from "@evumi/ui/components/skeleton";
import { EmptyState, ErrorState } from "@evumi/ui";
import type { DimensionReport, ReportDimension } from "@evumi/shared";
import { api } from "../../lib/api";
import { ReportRows, type Scope } from "./report-panel";
export function usePropertyKeys(scope: Scope) {
  return useQuery({
    queryKey: ["properties", scope.site.teamId, scope.site.id, scope.start, scope.end, scope.filters, scope.includeImported, scope.interval],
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
  if (!name) return <EmptyState title="还没有自定义属性">事件中携带的属性会出现在这里，可按属性值查看访客和筛选报表。</EmptyState>;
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
	const dimension = `prop:${name}` as const;
	const query = useQuery({
		queryKey: [
			"property-values",
			scope.site.teamId,
			scope.site.id,
			scope.start,
			scope.end,
			scope.filters,
            scope.includeImported, scope.interval,
			name,
		],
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
