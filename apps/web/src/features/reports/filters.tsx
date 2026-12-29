import { breakdownCard, canViewSection, canFilterDimension, isSegmentFilter, maxReportFilters } from "@evumi/shared";
import * as m from "@evumi/i18n/messages";
import { useMemo, useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { Button } from "@evumi/ui/components/button";
import { Input } from "@evumi/ui/components/input";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@evumi/ui/components/select";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
	DropdownMenuSub,
	DropdownMenuSubTrigger,
	DropdownMenuSubContent,
	DropdownMenuSeparator,
} from "@evumi/ui/components/dropdown-menu";
import {
	Dialog,
	DialogContent,
	DialogHeader,
	DialogTitle,
	DialogDescription,
} from "@evumi/ui/components/dialog";
import { ErrorState } from "@evumi/ui";
import { ListFilter, X, Check, Search, Plus } from "lucide-react";
import type {
	DashboardFilter,
	ReportFilter,
	ReportDimension,
	SegmentFilter,
	DimensionReport,
	Site,
	GoalDefinition,
} from "@evumi/shared";
import { dimensionLabel } from "./report-panel";
import { displayName, hasTranslatedValues, storedValue } from "./report-rows";
import { api } from "../../lib/api";
import { safeReportRange, type DateSelection } from "../../lib/report-range";
import { useDebouncedValue } from "../../lib/use-debounced-value";
type FilterProps = {
	/** Report filters and saved-segment references; the server expands segments. */
	filters: DashboardFilter[];
	onChange: (filters: DashboardFilter[]) => void;
	site: Site;
	selection: DateSelection;
    includeImported?: boolean;
    adapter?: {
      request: (dimension: ReportDimension, filters: ReportFilter[], search: string, signal: AbortSignal) => Promise<DimensionReport>;
      locale?: "en" | "zh-CN";
      cacheKey?: unknown;
      portalContainer?: HTMLElement | null;
    };
};
export const operatorsFor = (locale?: "en" | "zh-CN"): Record<ReportFilter["operator"], string> => ({
	get is() { return m.equals_4bc69a({}, { locale }); },
	get is_not() { return m.does_not_equal_9678e3({}, { locale }); },
	get contains() { return m.contains_107319({}, { locale }); },
	get does_not_contain() { return m.does_not_contain_5f60ff({}, { locale }); },
	get is_set() { return m.is_set_e025f1({}, { locale }); },
	get is_not_set() { return m.not_set_2f5f1d({}, { locale }); },
});
/** One readable line for a stored filter, as in the filter chips. */
export function describeFilter(f: ReportFilter, goals?: GoalDefinition[]) {
	const values = f.operator.endsWith("set") ? [] : f.values.map((v) => f.dimension === "goal" ? (goals?.find((g) => g.id === v)?.name || m.goals_57060c()) : v || m.empty_value_3d872b());
	return `${dimensionLabel(f.dimension)} ${operatorsFor()[f.operator]}${values.length ? " " + values.join(m.or_60ab74()) : ""}`;
}
const groups: { label: string; items: ReportDimension[] }[] = [
	{ get label() { return m.pages_452c7b(); }, items: ["page", "entry_page", "exit_page"] },
	{ get label() { return m.hostnames_0224c3(); }, items: ["hostname"] },
	{ get label() { return m.sources_a488e9(); }, items: ["source", "channel", "referrer"] },
	{
		get label() { return m.utm_tags_118628(); },
		items: [
			"utm_source",
			"utm_medium",
			"utm_campaign",
			"utm_content",
			"utm_term",
		],
	},
	{ get label() { return m.location_1fb4d5(); }, items: ["country", "region", "city"] },
	{ get label() { return m.devices_e15064(); }, items: ["device"] },
	{ get label() { return m.browsers_e19c3b(); }, items: ["browser", "browser_version"] },
	{ get label() { return m.operating_systems_360480(); }, items: ["os", "os_version"] },
	{ get label() { return m.custom_event_430dfe(); }, items: ["event"] },
];
export function FilterButton(props: FilterProps & {
	/** Extra menu content, such as saved segments, rendered after the filter groups. */
	menuExtra?: (close: () => void) => ReactNode;
	/** Filters after expanding saved segments; the 12-filter limit applies to this count. */
	filterCount?: number;
	/** Explains the disabled button once the limit is reached. */
	limitMessage?: string;
}) {
	const full = (props.filterCount ?? props.filters.length) >= maxReportFilters;
	const [menu, setMenu] = useState(false),
		[draft, setDraft] = useState<ReportFilter | null>(null);
	const scope = safeReportRange(props.selection, Date.now(), props.site.timezone);
	const properties = useQuery({
		queryKey: ["filter-properties", props.site.id, props.selection, props.filters, props.includeImported],
		enabled: menu && canViewSection(props.site,"properties"),
		queryFn: ({ signal }: { signal: AbortSignal }) =>
			api<string[]>(`/api/sites/${props.site.id}/reports/properties`, {
				...scope,
                includeImported: props.includeImported,
				filters: props.filters,
			}, undefined, signal),
	});
	const goals = useQuery({
		queryKey: ["filter-goals", props.site.id],
		enabled: menu && canViewSection(props.site,"goals"),
		queryFn: () => api<GoalDefinition[]>(`/api/sites/${props.site.id}/goals`),
	});
	const choose = (dimension: ReportDimension) => {
		setDraft({ dimension, operator: "is", values: [] });
		setMenu(false);
	};
	return (
		<>
			<DropdownMenu open={menu} onOpenChange={setMenu}>
				<DropdownMenuTrigger asChild>
					<Button
						variant="ghost"
						className="gap-1.5 px-2"
						data-add-filter aria-label={m.add_filter_bd80c6()} disabled={full} title={full ? props.limitMessage : undefined}
					>
						<ListFilter className="size-4" />
						<span className="hidden sm:inline">{m.filter_b5f154()}</span>
					</Button>
				</DropdownMenuTrigger>
				<DropdownMenuContent
					align="end"
					className="w-52 max-h-[80dvh] overflow-y-auto"
				>
					{groups.map(g=>({...g,items:g.items.filter(d=>canFilterDimension(props.site,d))})).filter(g=>g.items.length).map((g) =>
						g.items.length === 1 ? (
							<DropdownMenuItem
								key={g.label}
								onSelect={() => choose(g.items[0]!)}
							>
								{g.label}
							</DropdownMenuItem>
						) : (
							<DropdownMenuSub key={g.label}>
								<DropdownMenuSubTrigger>{g.label}</DropdownMenuSubTrigger>
								<DropdownMenuSubContent>
									{g.items.map((d) => (
										<DropdownMenuItem key={d} onSelect={() => choose(d)}>
											{dimensionLabel(d)}
										</DropdownMenuItem>
									))}
								</DropdownMenuSubContent>
							</DropdownMenuSub>
						),
					)}
					{canViewSection(props.site,"goals") && <DropdownMenuSub>
						<DropdownMenuSubTrigger>{m.goals_57060c()}</DropdownMenuSubTrigger>
						<DropdownMenuSubContent>
							{goals.data?.map((g) => (
								<DropdownMenuItem
									key={g.id}
									onSelect={() => {
										setMenu(false);
										setDraft({
											dimension: "goal",
											operator: "is",
											values: [g.id],
										});
									}}
								>
									{g.name}
								</DropdownMenuItem>
							))}
							{!goals.data?.length && (
								<DropdownMenuItem disabled>
									{goals.isPending
										? m.loading_21bd73()
										: goals.error
											? m.could_not_load_d1d044()
											: m.no_goals_yet_eb9e69()}
								</DropdownMenuItem>
							)}
						</DropdownMenuSubContent>
					</DropdownMenuSub>}
					{canViewSection(props.site,"properties") && <DropdownMenuSub>
						<DropdownMenuSubTrigger>{m.properties_86de52()}</DropdownMenuSubTrigger>
						<DropdownMenuSubContent className="max-h-72 overflow-auto">
							{properties.data?.map((key) => (
								<DropdownMenuItem
									key={key}
									onSelect={() => choose(`prop:${key}`)}
								>
									{key}
								</DropdownMenuItem>
							))}
							{!properties.data?.length && (
								<DropdownMenuItem disabled>
									{properties.isPending
										? m.loading_21bd73()
										: properties.error
											? m.could_not_load_d1d044()
											: m.no_properties_received_819c37()}
								</DropdownMenuItem>
							)}
						</DropdownMenuSubContent>
					</DropdownMenuSub>}
					{props.menuExtra && <>
						<DropdownMenuSeparator />
						{props.menuExtra(() => setMenu(false))}
					</>}
				</DropdownMenuContent>
			</DropdownMenu>
			{draft && (
				<FilterEditor
					{...props}
					initial={draft}
					onClose={() => setDraft(null)}
					onSave={(filter) => {
						props.onChange([...props.filters, filter]);
						setDraft(null);
					}}
				/>
			)}
		</>
	);
}
function FilterEditor(props: FilterProps & {initial:ReportFilter;onClose:()=>void;onSave:(filter:ReportFilter)=>void}) {
  return props.initial.dimension==='goal'?<GoalFilterEditor {...props}/>:<DimensionFilterEditor {...props}/>;
}
function GoalFilterEditor({initial,onClose,onSave,site}:FilterProps & {initial:ReportFilter;onClose:()=>void;onSave:(filter:ReportFilter)=>void}) {
  const [selected,setSelected]=useState(initial.values),[search,setSearch]=useState('');
  const query=useQuery({queryKey:['filter-goals',site.id],queryFn:()=>api<GoalDefinition[]>(`/api/sites/${site.id}/goals`)});
  return <Dialog open onOpenChange={open=>!open&&onClose()}><DialogContent className="max-h-[85dvh] overflow-y-auto" onCloseAutoFocus={e=>{e.preventDefault();document.querySelector<HTMLButtonElement>('[data-add-filter]')?.focus();}}><DialogHeader><DialogTitle>{m.filter_goals_e80e81()}</DialogTitle><DialogDescription>{m.matches_the_complete_rule_of_8de424()}</DialogDescription></DialogHeader><Input aria-label={m.search_goals_0bc327()} placeholder={m.search_goals_cf6543()} value={search} onChange={e=>setSearch(e.target.value)}/><div className="max-h-64 overflow-y-auto">{query.error?<ErrorState error={query.error} retry={()=>void query.refetch()}/>:query.isPending?<p className="py-4 text-sm text-muted-foreground">{m.loading_21bd73()}</p>:query.data.filter(g=>g.name.toLowerCase().includes(search.toLowerCase())).map(g=><Button key={g.id} variant="ghost" className="min-h-11 w-full justify-start" aria-pressed={selected.includes(g.id)} onClick={()=>setSelected(prev=>prev.includes(g.id)?prev.filter(v=>v!==g.id):prev.length<20?[...prev,g.id]:prev)}><span className="size-4 shrink-0">{selected.includes(g.id)&&<Check className="size-4"/>}</span><span className="truncate">{g.name}</span></Button>)}</div><Button disabled={query.isPending||!!query.error||!selected.length||selected.some(id=>!query.data?.some(g=>g.id===id))} onClick={()=>onSave({dimension:'goal',operator:'is',values:selected})}>{m.apply_filter_dd0a97()}</Button>{query.data&&selected.some(id=>!query.data?.some(g=>g.id===id))&&<p className="text-sm text-destructive">{m.the_selected_goal_was_deleted_6d8c5e()}</p>}</DialogContent></Dialog>;
}
function DimensionFilterEditor({
	initial,
	onClose,
	onSave,
	...props
}: FilterProps & {
	initial: ReportFilter;
	onClose: () => void;
	onSave: (filter: ReportFilter) => void;
}) {
	const [operator, setOperator] = useState(initial.operator),
		[values, setValues] = useState(initial.values),
		[search, setSearch] = useState(""),
		[now] = useState(() => Date.now());
	const translated = hasTranslatedValues(initial.dimension);
	// What the typed text stands for; for translated dimensions "美国" and "us" both become "US".
	const typed = search && storedValue(search, initial.dimension, props.adapter?.locale);
	// The server only knows stored values: send a resolved one, and match partial labels in the list below.
	const debouncedSearch = useDebouncedValue(translated && typed === search ? "" : typed, 200);
	const scope = useMemo(
		() => (props.adapter ? undefined : safeReportRange(props.selection, now, props.site.timezone)),
		[props.adapter, props.selection, now, props.site.timezone],
	), card = breakdownCard(initial.dimension);
	const filterScope = useMemo(
		() => JSON.stringify([props.site.teamId, props.adapter?.cacheKey ?? null, props.site.id, props.selection, props.includeImported, props.filters, initial.dimension]),
		[props.site.teamId, props.adapter?.cacheKey, props.site.id, props.selection, props.includeImported, props.filters, initial.dimension],
	);
	const query = useQuery({
		queryKey: [
			"filter-values",
            props.site.teamId,
            props.adapter?.cacheKey,
			props.site.id,
			props.selection,
            props.includeImported,
			props.filters,
			initial.dimension,
			debouncedSearch,
		],
		meta: { filterScope },
		placeholderData: (previous, previousQuery) =>
			previousQuery?.meta?.filterScope === filterScope ? previous : undefined,
		queryFn: ({ signal }: { signal: AbortSignal }) =>
            props.adapter ? props.adapter.request(initial.dimension, props.filters.filter((f): f is ReportFilter => !isSegmentFilter(f) && f.dimension !== initial.dimension), debouncedSearch, signal) :
			api<DimensionReport>(`/api/sites/${props.site.id}${card.path}`, {
				property: card.property,
				...scope,
                includeImported: props.includeImported,
				filters: props.filters.filter((f) => f.dimension !== initial.dimension),
				limit: 100,
				search: debouncedSearch,
			}, undefined, signal),
	});
	const toggle = (value: string) =>
		setValues((v) =>
			v.includes(value)
				? v.filter((x) => x !== value)
				: v.length < 20
					? [...v, value]
					: v,
		);
	const valueLabel = (value: string) =>
		value ? displayName(value, initial.dimension, props.adapter?.locale) : m.empty_value_3d872b({}, { locale: props.adapter?.locale });
	const matches = (name: string) =>
		!translated || (name + "\n" + valueLabel(name)).toLowerCase().includes(search.trim().toLowerCase());
	const addTyped = () => {
		if (!values.includes(typed)) toggle(typed);
		setSearch("");
	};
	const exists = operator.endsWith("set"),
		label = dimensionLabel(initial.dimension, props.adapter?.locale);
	return (
		<Dialog open onOpenChange={(open) => !open && onClose()}>
			<DialogContent portalContainer={props.adapter?.portalContainer} onCloseAutoFocus={e=>{e.preventDefault();document.querySelector<HTMLButtonElement>('[data-add-filter]')?.focus();}} className="max-h-[85dvh] overflow-y-auto">
				<DialogHeader>
					<DialogTitle>{m.filter_b5f154({}, { locale: props.adapter?.locale })}{label}</DialogTitle>
					<DialogDescription>
						{m.any_value_within_one_condition_af6b1a({}, { locale: props.adapter?.locale })}</DialogDescription>
				</DialogHeader>
				<Select
					value={operator}
					onValueChange={(v) => setOperator(v as ReportFilter["operator"])}
				>
					<SelectTrigger aria-label={m.filter_operator_f83e4b({}, { locale: props.adapter?.locale })}>
						<SelectValue />
					</SelectTrigger>
					<SelectContent portalContainer={props.adapter?.portalContainer}>
						{Object.entries(operatorsFor(props.adapter?.locale)).map(([v, label]) => (
							<SelectItem key={v} value={v}>
								{label}
							</SelectItem>
						))}
					</SelectContent>
				</Select>
				{!exists && (
					<>
						<div className="flex min-h-7 flex-wrap gap-2">
							{values.map((v) => (
								<Button
									key={v}
									variant="secondary"
									size="sm"
									className="max-w-full"
									onClick={() => toggle(v)}
								>
									<span className="truncate">{valueLabel(v)}</span>
									<X className="size-3" />
								</Button>
							))}
						</div>
						<div className="relative">
							<Search className="absolute top-3 left-3 size-4 text-muted-foreground" />
							<Input
								aria-label={m.search_value_ae41bc({p0: label}, { locale: props.adapter?.locale })}
								className="pl-9"
								value={search}
								maxLength={2000}
								onChange={(e) => setSearch(e.target.value)}
								placeholder={m.search_or_enter_value_5a5eab({p0: label}, { locale: props.adapter?.locale })}
								onKeyDown={(e) => {
									if (e.key === "Enter" && search) {
										e.preventDefault();
										addTyped();
									}
								}}
							/>
						</div>
						<div className="max-h-56 overflow-y-auto">
							{query.error ? (
								<ErrorState
									error={query.error}
									retry={() => {
										void query.refetch();
									}}
								/>
							) : query.isPending ? (
								<p className="py-5 text-center text-sm text-muted-foreground">
									{m.loading_21bd73({}, { locale: props.adapter?.locale })}</p>
							) : (
								query.data.rows
									.filter((r) => !r.missing && matches(r.name))
									.map((r) => (
										<Button
											key={r.name}
											variant="ghost"
											aria-pressed={values.includes(r.name)}
											className="h-10 w-full justify-start font-normal"
											onClick={() => toggle(r.name)}
										>
											<span className="size-4">
												{values.includes(r.name) && (
													<Check className="size-4" />
												)}
											</span>
											<span className="min-w-0 flex-1 truncate text-left">
												{!r.name && initial.dimension === "source"
													? m.direct_none_16a099({}, { locale: props.adapter?.locale })
													: valueLabel(r.name)}
											</span>
											<span className="text-xs text-muted-foreground">
												{r.visitors}
											</span>
										</Button>
									))
							)}
							{search && !query.data?.rows.some((r) => r.name === typed) && (
								<Button
									variant="ghost"
									className="h-10 w-full justify-start"
									onClick={addTyped}
								>
									<Plus className="size-4" />
									<span className="truncate">{m.use_be79dc({}, { locale: props.adapter?.locale })}{valueLabel(typed)}”</span>
								</Button>
							)}
							{!search && query.data && !query.data.rows.length && (
								<p className="py-5 text-center text-sm text-muted-foreground">
									{m.no_matching_values_you_can_a1c831({}, { locale: props.adapter?.locale })}</p>
							)}
						</div>
					</>
				)}
				<Button
					disabled={!exists && !values.length}
					onClick={() =>
						onSave({
							dimension: initial.dimension,
							operator,
							values: exists ? [] : values,
						})
					}
				>
					{m.apply_filter_dd0a97({}, { locale: props.adapter?.locale })}</Button>
			</DialogContent>
		</Dialog>
	);
}
export function FilterChips(props: FilterProps & {
	/** Renders a saved-segment chip; without it segment references show a generic label. */
	segmentChip?: (filter: SegmentFilter, remove: () => void) => ReactNode;
	/** Extra actions shown before "Clear filters". */
	actions?: ReactNode;
}) {
	const [editing, setEditing] = useState<number | null>(null);
  const [portalContainer, setPortalContainer] = useState<HTMLElement | null>(null);
  const goals=useQuery({queryKey:['filter-goals',props.site.id],queryFn:()=>api<GoalDefinition[]>(`/api/sites/${props.site.id}/goals`),enabled:props.filters.some(f=>f.dimension==='goal')});
	return props.filters.length ? (
		<>
			<div className="mb-4 flex flex-wrap items-center gap-2">
				{props.filters.map((f, i) => isSegmentFilter(f) ? (
					<span key={`segment:${i}`} className="contents">
						{props.segmentChip?.(f, () => props.onChange(props.filters.filter((_, n) => n !== i))) ?? (
							<span className="inline-flex h-8 items-center rounded-md border border-border px-2 text-xs">{f.dimension}</span>
						)}
					</span>
				) : (
					<div
						key={`${f.dimension}:${i}`}
						className="inline-flex max-w-full items-center overflow-hidden rounded-md border border-border"
					>
						<Button
							variant="ghost"
							size="sm"
							className="min-w-0 rounded-none px-2 text-xs"
							onClick={(event) => { if (props.adapter) setPortalContainer(event.currentTarget.closest<HTMLElement>(".evumi-root")); setEditing(i); }}
							aria-label={m.edit_filter_value_0069b7({p0: dimensionLabel(f.dimension, props.adapter?.locale)}, { locale: props.adapter?.locale })}
						>
							<span className="truncate">
								{dimensionLabel(f.dimension, props.adapter?.locale)} {operatorsFor(props.adapter?.locale)[f.operator]}{" "}
								{f.values.map((v) => f.dimension==='goal'?(goals.data?.find(g=>g.id===v)?.name||m.goals_57060c({}, { locale: props.adapter?.locale })):v ? displayName(v, f.dimension, props.adapter?.locale) : m.empty_value_3d872b({}, { locale: props.adapter?.locale })).join(m.or_60ab74({}, { locale: props.adapter?.locale }))}
							</span>
						</Button>
						<Button
							variant="ghost"
							size="icon"
							className="size-8 shrink-0 rounded-none"
							aria-label={m.remove_filter_value_4871b9({p0: dimensionLabel(f.dimension, props.adapter?.locale)}, { locale: props.adapter?.locale })}
							onClick={() =>
								props.onChange(props.filters.filter((_, n) => n !== i))
							}
						>
							<X className="size-3" />
						</Button>
					</div>
				))}
				{props.actions}
				<Button
					variant="ghost"
					size="sm"
					className="text-xs text-muted-foreground"
					onClick={() => props.onChange([])}
				>
					{m.clear_filters_657d9c({}, { locale: props.adapter?.locale })}</Button>
			</div>
			{editing !== null && props.filters[editing] && !isSegmentFilter(props.filters[editing]!) && (
				<FilterEditor
					{...props}
          adapter={props.adapter ? { ...props.adapter, portalContainer } : undefined}
					initial={props.filters[editing] as ReportFilter}
					onClose={() => setEditing(null)}
					onSave={(f) => {
						props.onChange(
							props.filters.map((x, i) => (i === editing ? f : x)),
						);
						setEditing(null);
					}}
				/>
			)}
		</>
	) : null;
}
