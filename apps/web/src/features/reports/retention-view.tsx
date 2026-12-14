import { useMemo, useState, type CSSProperties } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import * as m from "@evumi/i18n/messages";
import {
	RETENTION_DEFAULT_BUCKETS,
	canViewSection,
	siteRouteKey,
	type DashboardFilter,
	type GoalDefinition,
	type RetentionEventSpec,
	type RetentionInterval,
	type RetentionReport,
	type Site,
} from "@evumi/shared";
import { EmptyState, ErrorState, formatExactNumber, formatNumber } from "@evumi/ui";
import { Button } from "@evumi/ui/components/button";
import { Card, CardContent } from "@evumi/ui/components/card";
import { Input } from "@evumi/ui/components/input";
import {
	Select,
	SelectContent,
	SelectGroup,
	SelectItem,
	SelectLabel,
	SelectTrigger,
	SelectValue,
} from "@evumi/ui/components/select";
import { Skeleton } from "@evumi/ui/components/skeleton";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@evumi/ui/components/table";
import { Tabs, TabsList, TabsTrigger } from "@evumi/ui/components/tabs";
import { ArrowUpDown, Download, Info } from "lucide-react";
import { api } from "../../lib/api";
import { reportBody, reportQueryOptions, reportRefreshWindow, type ReportScope } from "../../lib/report-query";
import { safeReportRange, type DateSelection } from "../../lib/report-range";

const bucketPrefix: Record<RetentionInterval, string> = {
	day: "D",
	week: "W",
	month: "M",
};

type EventPickerState = {
	mode: "any" | "pageview" | "pageview:path" | "event:custom" | `goal:${string}`;
	draft: string;
	applied: string;
};

function toEventSpec(
	state: EventPickerState,
	permissions: { allowPageviews: boolean; allowPaths: boolean; allowEvents: boolean },
): RetentionEventSpec {
	if (state.mode === "any") return { kind: "any" };
	if (state.mode === "pageview") {
		return permissions.allowPageviews ? { kind: "pageview" } : { kind: "any" };
	}
	if (state.mode === "pageview:path") {
		if (!permissions.allowPageviews) return { kind: "any" };
		const path = state.applied.trim();
		return permissions.allowPaths && path.startsWith("/")
			? { kind: "pageview", pathname: path }
			: { kind: "pageview" };
	}
	if (state.mode === "event:custom") {
		if (!permissions.allowEvents) return { kind: "any" };
		const name = state.applied.trim();
		return name && name !== "engagement" ? { kind: "event", name } : { kind: "any" };
	}
	return { kind: "goal", goalId: state.mode.slice(5) };
}

/**
 * Indigo heatmap cell styling tuned for WCAG AA contrast in both light and dark themes
 * via `--primary` (`#4f46e5` light, `#6366f1` dark) and `--primary-foreground` (`#ffffff`).
 */
function heatmapCellAppearance(rate: number): { style?: CSSProperties; className: string } {
	if (rate <= 0) {
		return { className: "text-muted-foreground" };
	}
	if (rate < 60) {
		const mixPct = Math.round(8 + (rate / 60) * 32); // 8%..40%
		return {
			style: { backgroundColor: `color-mix(in srgb, var(--primary) ${mixPct}%, transparent)` },
			className: "text-foreground",
		};
	}
	const mixPct = Math.round(82 + ((Math.min(100, rate) - 60) / 40) * 18); // 82%..100%
	return {
		style: { backgroundColor: `color-mix(in srgb, var(--primary) ${mixPct}%, transparent)` },
		className: "text-primary-foreground",
	};
}

/** Exports the retention cohort matrix as RFC-4180 CSV with formula-injection protection. */
export function retentionCsv(report: RetentionReport, descending = false): string {
	const prefix = bucketPrefix[report.interval];
	const maxOffset =
		report.averageRetention.length > 0
			? Math.max(...report.averageRetention.map((b) => b.offset))
			: 0;
	const offsets = Array.from({ length: maxOffset + 1 }, (_, i) => i);
	const cell = (value: unknown) => {
		let text = value == null ? "" : String(value);
		if (/^[=+\-@\t\r]/.test(text)) text = "'" + text;
		return '"' + text.replaceAll('"', '""') + '"';
	};
	const avgByOffset = new Map(report.averageRetention.map((b) => [b.offset, b]));
	const orderedCohorts = descending ? [...report.cohorts].reverse() : report.cohorts;

	const header = ["cohort", "users", ...offsets.map((o) => `${prefix}${o} (%)`)];
	const averageRow = [
		"Average",
		report.totalUsers,
		...offsets.map((o) => {
			const avg = avgByOffset.get(o);
			return avg ? avg.rate.toFixed(1) : "";
		}),
	];
	const dataRows = orderedCohorts.map((row) => {
		const byOffset = new Map(row.buckets.map((b) => [b.offset, b]));
		return [
			row.cohort,
			row.size,
			...offsets.map((o) => {
				const b = byOffset.get(o);
				return b ? b.rate.toFixed(1) : "";
			}),
		];
	});

	return [header, averageRow, ...dataRows]
		.map((line) => line.map(cell).join(","))
		.join("\r\n");
}

function downloadRetentionCsv(report: RetentionReport, site: Site, descending: boolean) {
	const csv = retentionCsv(report, descending);
	const url = URL.createObjectURL(new Blob(["\ufeff", csv], { type: "text/csv;charset=utf-8" }));
	const a = document.createElement("a");
	const hideName = site.publicAccess && site.publicSettings?.hideName;
	a.href = url;
	a.download = hideName
		? `evumi-retention-${report.interval}.csv`
		: `evumi-retention-${site.domain}-${report.interval}.csv`;
	a.click();
	setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function EventSelector({
	label,
	anyLabel,
	value,
	onChange,
	goals,
	allowPageviews,
	allowPaths,
	allowEvents,
}: {
	label: string;
	anyLabel: string;
	value: EventPickerState;
	onChange: (next: EventPickerState) => void;
	goals: GoalDefinition[];
	allowPageviews: boolean;
	allowPaths: boolean;
	allowEvents: boolean;
}) {
	const needsInput = value.mode === "pageview:path" || value.mode === "event:custom";
	const invalidPath =
		value.mode === "pageview:path" &&
		value.draft.trim().length > 0 &&
		!value.draft.trim().startsWith("/");
	const reservedEvent =
		value.mode === "event:custom" && value.draft.trim() === "engagement";
	const invalidInput = invalidPath || reservedEvent;

	const applyDraft = () => {
		const trimmed = value.draft.trim();
		if (value.mode === "pageview:path" && trimmed && !trimmed.startsWith("/")) return;
		if (value.mode === "event:custom" && trimmed === "engagement") return;
		onChange({ ...value, applied: trimmed });
	};

	return (
		<div className="flex min-w-0 flex-wrap items-center gap-1.5">
			<span className="text-xs text-muted-foreground">{label}</span>
			<Select
				value={value.mode}
				onValueChange={(next) => {
					const mode = next as EventPickerState["mode"];
					onChange({
						mode,
						draft: mode === value.mode ? value.draft : "",
						applied: mode === value.mode ? value.applied : "",
					});
				}}
			>
				<SelectTrigger
					aria-label={label}
					className="h-9 w-40 max-w-full text-xs sm:h-8 sm:w-44"
				>
					<SelectValue />
				</SelectTrigger>
				<SelectContent>
					<SelectItem value="any">{anyLabel}</SelectItem>
					{allowPageviews && (
						<SelectItem value="pageview">{m.retention_event_any_pageview()}</SelectItem>
					)}
					{allowPageviews && allowPaths && (
						<SelectItem value="pageview:path">{m.retention_event_specific_page()}</SelectItem>
					)}
					{allowEvents && (
						<SelectItem value="event:custom">{m.retention_event_custom()}</SelectItem>
					)}
					{goals.length > 0 && (
						<SelectGroup>
							<SelectLabel>{m.retention_event_goals_group()}</SelectLabel>
							{goals.map((goal) => (
								<SelectItem key={goal.id} value={`goal:${goal.id}`}>
									{goal.name}
								</SelectItem>
							))}
						</SelectGroup>
					)}
				</SelectContent>
			</Select>
			{needsInput && (
				<form
					className="flex min-w-0 flex-wrap items-center gap-1.5"
					onSubmit={(e) => {
						e.preventDefault();
						applyDraft();
					}}
				>
					<Input
						value={value.draft}
						onChange={(e) => onChange({ ...value, draft: e.target.value })}
						onBlur={applyDraft}
						aria-label={label}
						aria-invalid={invalidInput || undefined}
						placeholder={
							value.mode === "pageview:path"
								? m.retention_pathname_placeholder()
								: m.retention_custom_event_placeholder()
						}
						className="h-9 w-40 max-w-full text-xs sm:h-8 sm:w-44"
					/>
					<Button
						type="submit"
						variant="outline"
						size="sm"
						className="h-9 px-2.5 text-xs sm:h-8"
						disabled={invalidInput || value.draft.trim() === value.applied}
					>
						{m.retention_apply()}
					</Button>
					{invalidPath && (
						<span role="alert" className="text-xs text-destructive">
							{m.retention_path_validation()}
						</span>
					)}
					{reservedEvent && (
						<span role="alert" className="text-xs text-destructive">
							{m.retention_reserved_event_validation()}
						</span>
					)}
				</form>
			)}
		</div>
	);
}

export function RetentionView({
	scope,
	embedded = false,
}: {
	scope: ReportScope;
	/** Omit outer flat Card wrapper when embedded inside an existing Conversions Card. */
	embedded?: boolean;
}) {
	const client = useQueryClient();
	const [interval, setInterval] = useState<RetentionInterval>("day");
	const [descending, setDescending] = useState(false);
	const [cohortPicker, setCohortPicker] = useState<EventPickerState>({
		mode: "any",
		draft: "",
		applied: "",
	});
	const [returnPicker, setReturnPicker] = useState<EventPickerState>({
		mode: "any",
		draft: "",
		applied: "",
	});

	const canLoadGoals = canViewSection(scope.site, "goals");
	const allowPageviews = canViewSection(scope.site, "pages");
	const allowPaths = allowPageviews && !(scope.site.publicAccess && scope.site.publicSettings?.hidePaths);
	const allowEvents = canViewSection(scope.site, "events");

	const goalsQuery = useQuery({
		queryKey: ["site-goals", scope.site.id],
		queryFn: ({ signal }: { signal: AbortSignal }) =>
			api<GoalDefinition[]>(`/api/sites/${scope.site.id}/goals`, undefined, undefined, signal),
		enabled: canLoadGoals,
		staleTime: 60_000,
	});
	const goals = goalsQuery.data ?? [];

	const cohortEvent = useMemo(
		() => toEventSpec(cohortPicker, { allowPageviews, allowPaths, allowEvents }),
		[cohortPicker, allowPageviews, allowPaths, allowEvents],
	);
	const returnEvent = useMemo(
		() => toEventSpec(returnPicker, { allowPageviews, allowPaths, allowEvents }),
		[returnPicker, allowPageviews, allowPaths, allowEvents],
	);
	const maxBuckets = RETENTION_DEFAULT_BUCKETS[interval];

	const query = useQuery({
		...reportQueryOptions<RetentionReport>(client, scope, "retention", [
			interval,
			maxBuckets,
			cohortEvent,
			returnEvent,
		]),
		queryFn: ({ signal }: { signal: AbortSignal }) =>
			api<RetentionReport>(
				`/api/sites/${scope.site.id}/reports/retention`,
				{
					...reportBody(scope),
					interval,
					maxBuckets,
					cohortEvent,
					returnEvent,
				},
				undefined,
				signal,
			),
	});

	const report = query.data;
	const prefix = bucketPrefix[interval];
	const maxVisibleOffset = useMemo(() => {
		if (!report || !report.averageRetention.length) return 0;
		return Math.max(...report.averageRetention.map((b) => b.offset));
	}, [report]);
	const offsets = useMemo(
		() => Array.from({ length: maxVisibleOffset + 1 }, (_, i) => i),
		[maxVisibleOffset],
	);
	const averageByOffset = useMemo(
		() => new Map((report?.averageRetention ?? []).map((b) => [b.offset, b])),
		[report],
	);
	const rows = useMemo(() => {
		if (!report) return [];
		return descending ? [...report.cohorts].reverse() : report.cohorts;
	}, [report, descending]);

	const hasActiveFilters =
		scope.filters.length > 0 || cohortEvent.kind !== "any" || returnEvent.kind !== "any";

	const content = (
		<div className="min-w-0">
			{/* Top toolbar: interval tabs + sort + CSV export */}
			<div className="mb-4 flex min-w-0 flex-wrap items-center justify-between gap-3 border-b border-border pb-3">
				<div className="flex min-w-0 flex-wrap items-center gap-3">
					{!embedded && (
						<h2 className="text-[15px] font-semibold leading-6 text-foreground">
							{m.retention_title()}
						</h2>
					)}
					<div data-ui-density="compact">
						<Tabs
							value={interval}
							onValueChange={(next) => setInterval(next as RetentionInterval)}
						>
							<TabsList aria-label={m.retention_interval_label()}>
								<TabsTrigger value="day" className="px-3 text-xs">
									{m.retention_interval_day()}
								</TabsTrigger>
								<TabsTrigger value="week" className="px-3 text-xs">
									{m.retention_interval_week()}
								</TabsTrigger>
								<TabsTrigger value="month" className="px-3 text-xs">
									{m.retention_interval_month()}
								</TabsTrigger>
							</TabsList>
						</Tabs>
					</div>
					{report && report.totalCohorts > 0 && (
						<span className="hidden text-xs tabular-nums text-muted-foreground sm:inline">
							{formatNumber(report.totalCohorts)} {m.retention_summary_cohorts()} ·{" "}
							<span title={formatExactNumber(report.totalUsers)}>
								{formatNumber(report.totalUsers)}
							</span>{" "}
							{m.retention_summary_users()}
						</span>
					)}
				</div>
				<div className="flex shrink-0 items-center gap-1.5" data-ui-density="compact">
					<Button
						type="button"
						variant="ghost"
						size="sm"
						aria-label={m.retention_sort_toggle()}
						className="gap-1.5 px-2.5 text-xs text-muted-foreground"
						onClick={() => setDescending((v) => !v)}
					>
						<ArrowUpDown className="size-3.5" aria-hidden="true" />
						<span className="hidden min-[380px]:inline">
							{descending ? m.retention_sort_newest() : m.retention_sort_oldest()}
						</span>
					</Button>
					<Button
						type="button"
						variant="outline"
						size="sm"
						className="gap-1.5 px-2.5 text-xs"
						disabled={!report || report.cohorts.length === 0}
						onClick={() => report && downloadRetentionCsv(report, scope.site, descending)}
					>
						<Download className="size-3.5" aria-hidden="true" />
						<span>{m.retention_export_csv()}</span>
					</Button>
				</div>
			</div>

			{/* Cohort entry & return event selectors */}
			<div className="mb-4 flex min-w-0 flex-wrap items-center gap-x-5 gap-y-2.5">
				<EventSelector
					label={m.retention_cohort_event_label()}
					anyLabel={m.retention_event_any_visit()}
					value={cohortPicker}
					onChange={setCohortPicker}
					goals={goals}
					allowPageviews={allowPageviews}
					allowPaths={allowPaths}
					allowEvents={allowEvents}
				/>
				<EventSelector
					label={m.retention_return_event_label()}
					anyLabel={m.retention_event_any_return()}
					value={returnPicker}
					onChange={setReturnPicker}
					goals={goals}
					allowPageviews={allowPageviews}
					allowPaths={allowPaths}
					allowEvents={allowEvents}
				/>
			</div>

			{/* Calm, non-alarmist notice when cookieless daily hash identity is active */}
			{report && report.identityMode === "cookieless" && (
				<div
					role="note"
					className="mb-4 flex items-start gap-2.5 rounded-[6px] bg-muted/50 px-3.5 py-2.5 text-xs leading-5 text-muted-foreground"
				>
					<Info className="mt-0.5 size-4 shrink-0 text-primary" aria-hidden="true" />
					<div className="min-w-0 flex-1 space-y-1">
						<p className="font-medium text-foreground">{m.retention_cookieless_title()}</p>
						<p>
							{m.retention_cookieless_body()}{" "}
							{scope.site.canEdit !== false && (
								<Link
									to="/$domain/settings/$section"
									params={{ domain: siteRouteKey(scope.site), section: "general" }}
									search={{}}
									className="font-medium text-primary underline-offset-4 hover:underline"
								>
									{m.retention_cookieless_settings_link()}
								</Link>
							)}
						</p>
					</div>
				</div>
			)}

			{report?.truncated && (
				<p className="mb-3 text-xs leading-5 text-muted-foreground">
					{m.retention_truncated_notice()}
				</p>
			)}

			{/* Main states: error, loading skeleton, empty, or heatmap matrix */}
			{query.error ? (
				<ErrorState error={query.error} retry={() => void query.refetch()} />
			) : !report ? (
				<Skeleton className="h-72 w-full" />
			) : report.cohorts.length === 0 ? (
				<EmptyState title={m.retention_empty_title()}>
					{hasActiveFilters ? m.retention_empty_filtered_body() : m.retention_empty_body()}
				</EmptyState>
			) : (
				<div className="min-w-0 overflow-x-auto pb-1">
					<Table className="w-full border-collapse text-sm">
						<TableHeader className="bg-transparent">
							<TableRow className="border-b border-border hover:bg-transparent">
								<TableHead className="sticky left-0 z-10 min-w-[108px] bg-card px-2.5 py-2 text-left text-xs font-medium text-muted-foreground">
									{m.retention_col_cohort()}
								</TableHead>
								<TableHead className="min-w-[72px] px-2.5 py-2 text-right text-xs font-medium tabular-nums text-muted-foreground">
									{m.retention_col_users()}
								</TableHead>
								{offsets.map((offset) => (
									<TableHead
										key={offset}
										className="min-w-[68px] px-1.5 py-2 text-center text-xs font-medium tabular-nums text-muted-foreground"
									>
										{prefix}
										{offset}
									</TableHead>
								))}
							</TableRow>
						</TableHeader>
						<TableBody>
							{/* Pinned weighted average summary row */}
							<TableRow className="border-b border-border bg-secondary/70 font-medium hover:bg-secondary/70">
								<TableCell className="sticky left-0 z-10 bg-secondary px-2.5 py-2 text-xs font-medium text-foreground">
									{m.retention_average_row()}
								</TableCell>
								<TableCell
									className="px-2.5 py-2 text-right text-xs font-medium tabular-nums text-foreground"
									title={formatExactNumber(report.totalUsers)}
								>
									{formatNumber(report.totalUsers)}
								</TableCell>
								{offsets.map((offset) => {
									const avg = averageByOffset.get(offset);
									if (!avg) {
										return (
											<TableCell
												key={offset}
												className="px-1 py-1.5 text-center text-xs text-muted-foreground/45"
												aria-label={m.retention_not_elapsed()}
											>
												—
											</TableCell>
										);
									}
									const cellStyle = heatmapCellAppearance(avg.rate);
									return (
										<TableCell key={offset} className="px-1 py-1.5 text-center">
											<div
												style={cellStyle.style}
												title={`${m.retention_average_row()} · ${prefix}${offset}: ${formatExactNumber(avg.visitors)} / ${formatExactNumber(avg.eligibleUsers)} (${avg.rate.toFixed(1)}%)`}
												className={`rounded-[4px] px-1.5 py-1 ${cellStyle.className}`}
											>
												<div className="text-xs font-semibold leading-4 tabular-nums">
													{avg.rate.toFixed(1)}%
												</div>
												<div className="text-[11px] leading-4 tabular-nums opacity-75">
													{formatNumber(avg.visitors)}
												</div>
											</div>
										</TableCell>
									);
								})}
							</TableRow>

							{/* Individual cohort rows */}
							{rows.map((row) => {
								const byOffset = new Map(row.buckets.map((b) => [b.offset, b]));
								return (
									<TableRow
										key={row.cohort}
										className="border-b border-border/60 hover:bg-muted/30"
									>
										<TableCell className="sticky left-0 z-10 bg-card px-2.5 py-1.5 text-xs font-normal tabular-nums text-foreground">
											{row.cohort}
										</TableCell>
										<TableCell
											className="px-2.5 py-1.5 text-right text-xs tabular-nums text-muted-foreground"
											title={formatExactNumber(row.size)}
										>
											{formatNumber(row.size)}
										</TableCell>
										{offsets.map((offset) => {
											const bucket = byOffset.get(offset);
											if (!bucket) {
												return (
													<TableCell
														key={offset}
														className="px-1 py-1 text-center text-xs text-muted-foreground/45"
														aria-label={m.retention_not_elapsed()}
													>
														—
													</TableCell>
												);
											}
											const cellStyle = heatmapCellAppearance(bucket.rate);
											return (
												<TableCell key={offset} className="px-1 py-1 text-center">
													<div
														style={cellStyle.style}
														title={`${row.cohort} · ${prefix}${offset}: ${formatExactNumber(bucket.visitors)} / ${formatExactNumber(row.size)} (${bucket.rate.toFixed(1)}%)`}
														className={`rounded-[4px] px-1.5 py-1 ${cellStyle.className}`}
													>
														<div className="text-xs font-medium leading-4 tabular-nums">
															{bucket.rate.toFixed(1)}%
														</div>
														<div className="text-[11px] leading-4 tabular-nums opacity-75">
															{formatNumber(bucket.visitors)}
														</div>
													</div>
												</TableCell>
											);
										})}
									</TableRow>
								);
							})}
						</TableBody>
					</Table>
				</div>
			)}
		</div>
	);

	if (embedded) return content;

	return (
		<Card className="gap-0 py-0">
			<CardContent className="px-4 py-4 sm:px-5">{content}</CardContent>
		</Card>
	);
}

/**
 * Standalone page wrapper matching DetailPage / BotPage props for route-based mounting
 * (e.g. `/$domain/retention`).
 */
export function RetentionPage({
	site,
	selection,
	filters = [],
	includeImported = true,
	now,
}: {
	site: Site;
	selection: DateSelection;
	filters?: DashboardFilter[];
	includeImported?: boolean;
	now?: number;
}) {
	const { at, range } = useMemo(() => {
		const at = now ?? Date.now();
		return { at, range: safeReportRange(selection, at, site.timezone) };
	}, [selection.period, selection.from, selection.to, now, site.timezone]);
	const scope: ReportScope = useMemo(
		() => ({
			site,
			start: range.start,
			end: range.end,
			filters,
			includeImported,
			refreshWindow: reportRefreshWindow(selection, at, site.timezone),
		}),
		[site, range.start, range.end, filters, includeImported, selection, at],
	);
	return <RetentionView scope={scope} />;
}
