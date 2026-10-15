import { useState } from "react";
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
	ReportFilter,
	ReportDimension,
	DimensionReport,
	Site,
	GoalDefinition,
} from "@evumi/shared";
import { dimensionLabel } from "./report-panel";
import { api } from "../../lib/api";
import { reportRange, type DateSelection } from "../../lib/report-range";
type FilterProps = {
	filters: ReportFilter[];
	onChange: (filters: ReportFilter[]) => void;
	site: Site;
	selection: DateSelection;
    includeImported?: boolean;
};
const operators: Record<ReportFilter["operator"], string> = {
	is: "等于",
	is_not: "不等于",
	contains: "包含",
	does_not_contain: "不包含",
	is_set: "已设置",
	is_not_set: "未设置",
};
const groups: { label: string; items: ReportDimension[] }[] = [
	{ label: "页面", items: ["page", "entry_page", "exit_page"] },
	{ label: "主机名", items: ["hostname"] },
	{ label: "来源", items: ["source", "channel"] },
	{
		label: "UTM 标签",
		items: [
			"utm_source",
			"utm_medium",
			"utm_campaign",
			"utm_content",
			"utm_term",
		],
	},
	{ label: "位置", items: ["country", "region", "city"] },
	{ label: "设备", items: ["device"] },
	{ label: "浏览器", items: ["browser"] },
	{ label: "操作系统", items: ["os"] },
	{ label: "自定义事件", items: ["event"] },
];
export function FilterButton(props: FilterProps) {
	const [menu, setMenu] = useState(false),
		[draft, setDraft] = useState<ReportFilter | null>(null);
	const scope = reportRange(props.selection, Date.now(), props.site.timezone);
	const properties = useQuery({
		queryKey: ["filter-properties", props.site.id, props.selection, props.filters, props.includeImported],
		enabled: menu,
		queryFn: () =>
			api<string[]>(`/api/sites/${props.site.id}/report`, {
				report: "properties",
				...scope,
                includeImported: props.includeImported,
				filters: props.filters,
			}),
	});
	const goals = useQuery({
		queryKey: ["filter-goals", props.site.id],
		enabled: menu,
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
						aria-label="添加筛选" disabled={props.filters.length>=12}
					>
						<ListFilter className="size-4" />
						<span className="hidden sm:inline">筛选</span>
					</Button>
				</DropdownMenuTrigger>
				<DropdownMenuContent
					align="end"
					className="w-52 max-h-[80dvh] overflow-y-auto"
				>
					{groups.map((g) =>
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
					<DropdownMenuSub>
						<DropdownMenuSubTrigger>目标</DropdownMenuSubTrigger>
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
										? "正在加载…"
										: goals.error
											? "加载失败"
											: "还没有目标"}
								</DropdownMenuItem>
							)}
						</DropdownMenuSubContent>
					</DropdownMenuSub>
					<DropdownMenuSub>
						<DropdownMenuSubTrigger>属性</DropdownMenuSubTrigger>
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
										? "正在加载…"
										: properties.error
											? "加载失败"
											: "尚未收到属性"}
								</DropdownMenuItem>
							)}
						</DropdownMenuSubContent>
					</DropdownMenuSub>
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
  return <Dialog open onOpenChange={open=>!open&&onClose()}><DialogContent className="max-h-[85dvh] overflow-y-auto" onCloseAutoFocus={e=>{e.preventDefault();document.querySelector<HTMLButtonElement>('button[aria-label="添加筛选"]')?.focus();}}><DialogHeader><DialogTitle>筛选目标</DialogTitle><DialogDescription>匹配任一目标的完整规则，包含属性和滚动条件。</DialogDescription></DialogHeader><Input aria-label="搜索目标" placeholder="搜索目标…" value={search} onChange={e=>setSearch(e.target.value)}/><div className="max-h-64 overflow-y-auto">{query.error?<ErrorState error={query.error}/>:query.isPending?<p className="py-4 text-sm text-muted-foreground">正在加载…</p>:query.data.filter(g=>g.name.toLowerCase().includes(search.toLowerCase())).map(g=><Button key={g.id} variant="ghost" className="min-h-11 w-full justify-start" aria-pressed={selected.includes(g.id)} onClick={()=>setSelected(prev=>prev.includes(g.id)?prev.filter(v=>v!==g.id):prev.length<20?[...prev,g.id]:prev)}><span className="size-4 shrink-0">{selected.includes(g.id)&&<Check className="size-4"/>}</span><span className="truncate">{g.name}</span></Button>)}</div><Button disabled={query.isPending||!!query.error||!selected.length||selected.some(id=>!query.data?.some(g=>g.id===id))} onClick={()=>onSave({dimension:'goal',operator:'is',values:selected})}>应用筛选</Button>{query.data&&selected.some(id=>!query.data?.some(g=>g.id===id))&&<p className="text-sm text-destructive">所选目标已删除，请移除此筛选后重新选择。</p>}</DialogContent></Dialog>;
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
		[search, setSearch] = useState("");
	const scope = reportRange(props.selection, Date.now(), props.site.timezone);
	const query = useQuery({
		queryKey: [
			"filter-values",
			props.site.id,
			props.selection,
            props.includeImported,
			props.filters,
			initial.dimension,
			search,
		],
		queryFn: () =>
			api<DimensionReport>(`/api/sites/${props.site.id}/report`, {
				report: "breakdown",
				dimension: initial.dimension,
				...scope,
                includeImported: props.includeImported,
				filters: props.filters.filter((f) => f.dimension !== initial.dimension),
				limit: 100,
				search,
			}),
	});
	const toggle = (value: string) =>
		setValues((v) =>
			v.includes(value)
				? v.filter((x) => x !== value)
				: v.length < 20
					? [...v, value]
					: v,
		);
	const exists = operator.endsWith("set"),
		label = dimensionLabel(initial.dimension);
	return (
		<Dialog open onOpenChange={(open) => !open && onClose()}>
			<DialogContent onCloseAutoFocus={e=>{e.preventDefault();document.querySelector<HTMLButtonElement>('button[aria-label="添加筛选"]')?.focus();}} className="max-h-[85dvh] overflow-y-auto">
				<DialogHeader>
					<DialogTitle>筛选{label}</DialogTitle>
					<DialogDescription>
						同一条件内任一值匹配即可，不同条件同时生效。
					</DialogDescription>
				</DialogHeader>
				<Select
					value={operator}
					onValueChange={(v) => setOperator(v as ReportFilter["operator"])}
				>
					<SelectTrigger aria-label="筛选运算符">
						<SelectValue />
					</SelectTrigger>
					<SelectContent>
						{Object.entries(operators).map(([v, label]) => (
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
									<span className="truncate">{v || "空值"}</span>
									<X className="size-3" />
								</Button>
							))}
						</div>
						<div className="relative">
							<Search className="absolute top-3 left-3 size-4 text-muted-foreground" />
							<Input
								aria-label={`搜索${label}`}
								className="pl-9"
								value={search}
								maxLength={2000}
								onChange={(e) => setSearch(e.target.value)}
								placeholder={`搜索或输入${label}`}
								onKeyDown={(e) => {
									if (e.key === "Enter" && search) {
										e.preventDefault();
										if (!values.includes(search)) toggle(search);
										setSearch("");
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
									正在加载…
								</p>
							) : (
								query.data.rows
									.filter((r) => !r.missing)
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
												{r.name ||
													(initial.dimension === "source"
														? "直接访问 / 无来源"
														: "空值")}
											</span>
											<span className="text-xs text-muted-foreground">
												{r.visitors}
											</span>
										</Button>
									))
							)}
							{search && !query.data?.rows.some((r) => r.name === search) && (
								<Button
									variant="ghost"
									className="h-10 w-full justify-start"
									onClick={() => {
										if (!values.includes(search)) toggle(search);
										setSearch("");
									}}
								>
									<Plus className="size-4" />
									<span className="truncate">使用“{search}”</span>
								</Button>
							)}
							{!search && query.data && !query.data.rows.length && (
								<p className="py-5 text-center text-sm text-muted-foreground">
									没有匹配值，可直接输入。
								</p>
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
					应用筛选
				</Button>
			</DialogContent>
		</Dialog>
	);
}
export function FilterChips(props: FilterProps) {
	const [editing, setEditing] = useState<number | null>(null);
  const goals=useQuery({queryKey:['filter-goals',props.site.id],queryFn:()=>api<GoalDefinition[]>(`/api/sites/${props.site.id}/goals`),enabled:props.filters.some(f=>f.dimension==='goal')});
	return props.filters.length ? (
		<>
			<div className="mb-4 flex flex-wrap items-center gap-2">
				{props.filters.map((f, i) => (
					<div
						key={`${f.dimension}:${i}`}
						className="inline-flex max-w-full items-center overflow-hidden rounded-md border border-border"
					>
						<Button
							variant="ghost"
							size="sm"
							className="min-w-0 rounded-none px-2 text-xs"
							onClick={() => setEditing(i)}
							aria-label={`编辑筛选：${dimensionLabel(f.dimension)}`}
						>
							<span className="truncate">
								{dimensionLabel(f.dimension)} {operators[f.operator]}{" "}
								{f.values.map((v) => f.dimension==='goal'?(goals.data?.find(g=>g.id===v)?.name||'目标'):v || "空值").join(" 或 ")}
							</span>
						</Button>
						<Button
							variant="ghost"
							size="icon"
							className="size-8 shrink-0 rounded-none"
							aria-label={`移除筛选：${dimensionLabel(f.dimension)}`}
							onClick={() =>
								props.onChange(props.filters.filter((_, n) => n !== i))
							}
						>
							<X className="size-3" />
						</Button>
					</div>
				))}
				<Button
					variant="ghost"
					size="sm"
					className="text-xs text-muted-foreground"
					onClick={() => props.onChange([])}
				>
					清除筛选
				</Button>
			</div>
			{editing !== null && props.filters[editing] && (
				<FilterEditor
					{...props}
					initial={props.filters[editing]!}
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
