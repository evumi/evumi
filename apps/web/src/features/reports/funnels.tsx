import * as m from "@evumi/i18n/messages";
import { reportBody, reportQueryOptions } from "../../lib/report-query";
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@evumi/ui/components/button";
import { Checkbox } from "@evumi/ui/components/checkbox";
import { Input } from "@evumi/ui/components/input";
import { Label } from "@evumi/ui/components/label";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@evumi/ui/components/select";
import {
	Dialog,
	DialogContent,
	DialogHeader,
	DialogTitle,
	DialogDescription,
} from "@evumi/ui/components/dialog";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from "@evumi/ui/components/dropdown-menu";
import { Skeleton } from "@evumi/ui/components/skeleton";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@evumi/ui/components/table";
import { ErrorState, EmptyState, formatNumber } from "@evumi/ui";
import { FunnelChart } from "@evumi/ui/components/funnel-chart";
import {
	Plus,
	ArrowUp,
	ArrowDown,
	Trash2,
	ChevronDown,
	MoreHorizontal,
	Copy,
	Pencil,
} from "lucide-react";
import {
	COMMON_CURRENCIES,
	validFunnel,
	type Funnel,
	type FunnelDefinition,
	type FunnelStep,
	type FunnelResult,
	type PropertyCondition,
	type GoalDefinition,
  goalToFunnelStep,
} from "@evumi/shared";
import { api } from "../../lib/api";
import type { Scope } from "./report-panel";
import { RevenueMetricList, RevenueValue } from "./revenue-display";
const modeLabels = {
	get sequential() { return m.ordered_9249ca(); },
	get strict() { return m.strict_sequence_fd6357(); },
	get flexible() { return m.allow_skipped_steps_13b665(); },
};
const blankStep = (): FunnelStep => ({
	name: "",
	kind: "event",
	value: "",
	match: "exact",
});
const initialDefinition = (): FunnelDefinition => ({
	mode: "sequential",
	windowMinutes: 0,
	counting: "sessions",
	steps: [blankStep(), blankStep()],
});
export function Funnels({
	scope,
	initialPath,
}: {
	scope: Scope;
	initialPath?: FunnelStep[];
}) {
	const client = useQueryClient(),
		[selected, setSelected] = useState(""),
		[editor, setEditor] = useState<{
			funnel?: Funnel;
			copy?: boolean;
			steps?: FunnelStep[];
		} | null>(initialPath ? { steps: initialPath } : null),
		[archive, setArchive] = useState(false);
	const list = useQuery({
		queryKey: ["funnels", scope.site.id],
		queryFn: () => api<Funnel[]>(`/api/sites/${scope.site.id}/funnels`),
	});
	const funnel = list.data?.find((f) => f.id === selected) || list.data?.[0];
	const report = useQuery({
		...reportQueryOptions<FunnelResult>(client, scope, "funnel-result", [funnel?.id, funnel?.version]),
		enabled: !!funnel,
		queryFn: ({ signal }: { signal: AbortSignal }) =>
			api<FunnelResult>(`/api/sites/${scope.site.id}/reports/funnel`, {
				...reportBody(scope),
				funnelId: funnel!.id,
                definition: scope.site.publicAccess ? undefined : funnel!.definition,
			}, undefined, signal),
	});
	const remove = useMutation({meta:{successMessage:m.archived_82395d()},
		mutationFn: () =>
			api(
				`/api/sites/${scope.site.id}/funnels/${funnel!.id}`,
				undefined,
				"DELETE",
			),
		onSuccess: () => {
			setArchive(false);
			void client.invalidateQueries({ queryKey: ["funnels", scope.site.id] });
		},
	});
	return (
		<>
			<div className="mb-3 flex flex-wrap items-center justify-between gap-3">
				{funnel ? (
					<DropdownMenu>
						<DropdownMenuTrigger asChild>
							<Button
								variant="ghost"
								className="-ml-2 max-w-full justify-start px-2 font-medium"
							>
								<span className="truncate">{funnel.name}</span>
								<ChevronDown className="size-3" />
							</Button>
						</DropdownMenuTrigger>
						<DropdownMenuContent>
							{list.data?.map((f) => (
								<DropdownMenuItem key={f.id} onSelect={() => setSelected(f.id)}>
									{f.name}
								</DropdownMenuItem>
							))}
						</DropdownMenuContent>
					</DropdownMenu>
				) : (
					<h3 className="text-sm font-medium">{m.conversion_funnels_ec6e12()}</h3>
				)}
				{scope.site.canEdit !== false && (
					<div className="flex items-center gap-1">
						<Button variant="ghost" size="sm" onClick={() => setEditor({})}>
							<Plus className="size-3.5" />
							{m.new_funnel_34dd94()}</Button>
						{funnel && (
							<DropdownMenu>
								<DropdownMenuTrigger asChild>
									<Button
										variant="ghost"
										size="icon"
										className="size-8"
										aria-label={m.funnel_actions_8b43c5()}
									>
										<MoreHorizontal />
									</Button>
								</DropdownMenuTrigger>
								<DropdownMenuContent align="end">
									<DropdownMenuItem onSelect={() => setEditor({ funnel })}>
										<Pencil />
										{m.edit_funnel_e80963()}</DropdownMenuItem>
									<DropdownMenuItem
										onSelect={() => setEditor({ funnel, copy: true })}
									>
										<Copy />
										{m.duplicate_funnel_5d82bc()}</DropdownMenuItem>
									<DropdownMenuItem onSelect={() => setArchive(true)}>
										<Trash2 />
										{m.archive_funnel_e6b1bd()}</DropdownMenuItem>
								</DropdownMenuContent>
							</DropdownMenu>
						)}
					</div>
				)}
			</div>
			{list.error ? (
				<ErrorState error={list.error} />
			) : list.isPending ? (
				<Skeleton className="h-64" />
			) : !funnel ? (
				<EmptyState title={m.create_your_first_conversion_funnel_b18aed()}>
					{m.choose_pages_or_events_to_3502da()}</EmptyState>
			) : (
				<>
					<div className="mb-4 flex flex-wrap items-center gap-x-5 gap-y-2 text-xs text-muted-foreground">
						<span>
							{funnel.definition.steps.length} {m.steps_d446e6()}{" "}
							{modeLabels[funnel.definition.mode]}
						</span>
						<span>
							{funnel.definition.windowMinutes
								? m.within_value_minutes_86a790({p0: funnel.definition.windowMinutes})
								: funnel.definition.crossSession
									? m.funnel_window_full_range()
									: m.within_one_session_8861d2()}
						</span>
						<span>
							{funnel.definition.counting === "sessions"
								? m.session_conversions_40c38e()
								: m.daily_visitor_conversions_a4ae27()}
						</span>
						{funnel.definition.crossSession && (
							<span className="inline-flex items-center rounded-sm bg-muted px-1.5 py-0.5 text-[11px] font-medium text-foreground">
								{m.funnel_cross_session_badge()}
							</span>
						)}
						<span>
							{m.overall_conversion_rate_d8f72d()}{" "}
							<strong className="text-foreground">
								{report.data?.steps.at(-1)?.rate == null
									? "—"
									: report.data.steps.at(-1)!.rate!.toFixed(1) + "%"}
							</strong>
						</span>
						{(report.data?.steps.at(-1)?.revenue?.length ||
							report.data?.steps.at(-1)?.reportingRevenue) && (
							<>
								<span>
									{m.revenue_total_label()}{" "}
									<strong className="text-foreground">
										<RevenueValue
											revenue={report.data.steps.at(-1)!.revenue}
											reportingRevenue={report.data.steps.at(-1)!.reportingRevenue}
										/>
									</strong>
								</span>
								<span>
									{m.revenue_rpv_short()}{" "}
									<strong className="text-foreground">
										<RevenueMetricList
											values={report.data.steps.at(-1)!.revenuePerVisitor}
											reportingValue={report.data.steps.at(-1)!.reportingRevenuePerVisitor}
										/>
									</strong>
								</span>
							</>
						)}
					</div>
					{report.error ? (
						<ErrorState error={report.error} />
					) : report.data ? (
						<>
							<FunnelChart result={report.data} />
							<FunnelRevenueTable result={report.data} />
						</>
					) : (
						<Skeleton className="h-72" />
					)}
				</>
			)}
			{editor && (
				<FunnelEditor
					scope={scope}
					funnel={editor.funnel}
					copy={editor.copy}
					steps={editor.steps}
					onClose={() => setEditor(null)}
					onSaved={(f) => {
						setSelected(f.id);
						setEditor(null);
						void client.invalidateQueries({
							queryKey: ["funnels", scope.site.id],
						});
					}}
				/>
			)}
			<Dialog open={archive} onOpenChange={setArchive}>
				<DialogContent>
					<DialogHeader>
						<DialogTitle>{m.archive_7e3554()}{funnel?.name}”</DialogTitle>
						<DialogDescription>
							{m.archiving_hides_this_funnel_from_e3aba2()}</DialogDescription>
					</DialogHeader>
					{remove.error && <ErrorState error={remove.error} />}
					<div className="flex justify-end gap-2">
						<Button variant="outline" onClick={() => setArchive(false)}>
							{m.cancel_2cd0f3()}</Button>
						<Button disabled={remove.isPending} onClick={() => remove.mutate()}>
							{m.archive_5292ab()}</Button>
					</div>
				</DialogContent>
			</Dialog>
		</>
	);
}
export function FunnelEditor({
	scope,
	funnel,
	copy,
	steps,
	onClose,
	onSaved,
}: {
	scope: Scope;
	funnel?: Funnel;
	copy?: boolean;
	steps?: FunnelStep[];
	onClose: () => void;
	onSaved: (f: Funnel) => void;
}) {
	const [name, setName] = useState(
			funnel ? funnel.name + (copy ? m.copy_f60aba() : "") : "",
		),
		[definition, setDefinition] = useState<FunnelDefinition>(
			funnel?.definition || {
				...initialDefinition(),
				...(steps ? { steps } : {}),
			},
		);
	const goals = useQuery({
		queryKey: ["goal-templates", scope.site.id],
		queryFn: () => api<GoalDefinition[]>(`/api/sites/${scope.site.id}/goals`),
	});
	const save = useMutation({meta:{successMessage:m.saved_1bd91a()},
		mutationFn: () => {
			const d = validFunnel(definition);
			return api<Funnel>(
				`/api/sites/${scope.site.id}/funnels${funnel && !copy ? "/" + funnel.id : ""}`,
				{ name, definition: d, version: funnel?.version },
				funnel && !copy ? "PUT" : "POST",
			);
		},
		onSuccess: onSaved,
	});
	const preview = useMutation({
		mutationFn: (draft: FunnelDefinition) =>
			api<FunnelResult>(`/api/sites/${scope.site.id}/reports/funnel`, {
				...reportBody(scope),
				definition: validFunnel(draft),
			}),
	});
	const update = (i: number, step: Partial<FunnelStep>) => {
		setDefinition((d) => ({
			...d,
			steps: d.steps.map((s, n) => (n === i ? { ...s, ...step } : s)),
		}));
		preview.reset();
	};
	const move = (i: number, delta: number) =>
		setDefinition((d) => {
			const steps = [...d.steps];
			[steps[i], steps[i + delta]] = [steps[i + delta]!, steps[i]!];
			return { ...d, steps };
		});
	return (
		<Dialog open onOpenChange={(v) => !v && onClose()}>
			<DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-3xl">
				<DialogHeader>
					<DialogTitle>
						{funnel && !copy ? m.edit_funnel_e80963() : m.create_conversion_funnel_b59be3()}
					</DialogTitle>
					<DialogDescription>
						{m.choose_2_8_steps_using_2fca46()}</DialogDescription>
				</DialogHeader>
				<form
					className="grid gap-6"
					onSubmit={(e) => {
						e.preventDefault();
						save.mutate();
					}}
				>
					<div className="grid gap-2">
						<Label htmlFor="funnel-name">{m.funnel_name_6d23b6()}</Label>
						<Input
							id="funnel-name"
							value={name}
							maxLength={200}
							onChange={(e) => setName(e.target.value)}
							placeholder={m.for_example_pricing_signup_purchase_e02ef0()}
							required
						/>
					</div>
					<div className="grid gap-3 sm:grid-cols-3">
						<Choice
							label={m.step_mode_64f6bb()}
							value={definition.mode}
							options={Object.entries(modeLabels)}
							onChange={(mode) => {
								setDefinition((d) => ({
									...d,
									mode: mode as FunnelDefinition["mode"],
								}));
								preview.reset();
							}}
						/>
						<Choice
							label={m.conversion_window_3c5fe1()}
							value={String(definition.windowMinutes)}
							options={[
								[
									"0",
									definition.crossSession
										? m.funnel_window_full_range()
										: m.full_session_d8dde7(),
								],
								...[5, 15, 30, 60].map((n) => [String(n), m.value_minutes_c36f6e({p0: n})]),
							]}
							onChange={(n) => {
								setDefinition((d) => ({
									...d,
									windowMinutes: Number(n) as FunnelDefinition["windowMinutes"],
								}));
								preview.reset();
							}}
						/>
						<Choice
							label={m.count_by_a52755()}
							value={definition.counting}
							options={[
								["sessions", m.sessions_a63280()],
								["visitors", m.daily_visitors_ec0cc5()],
							]}
							onChange={(counting) => {
								const nextCounting = counting as FunnelDefinition["counting"];
								setDefinition((d) => ({
									...d,
									counting: nextCounting,
									crossSession: nextCounting === "visitors" ? d.crossSession : false,
								}));
								preview.reset();
							}}
						/>
					</div>
					{definition.counting === "visitors" && (
						<div className="flex items-start gap-2.5">
							<Checkbox
								id="funnel-cross-session"
								className="mt-0.5"
								checked={!!definition.crossSession}
								onCheckedChange={(checked) => {
									setDefinition((d) => ({
										...d,
										crossSession: checked === true,
									}));
									preview.reset();
								}}
							/>
							<div className="grid gap-1 leading-snug">
								<Label
									htmlFor="funnel-cross-session"
									className="cursor-pointer font-normal"
								>
									{m.funnel_cross_session_label()}
								</Label>
								<p className="text-xs text-muted-foreground">
									{m.funnel_cross_session_help()}
								</p>
							</div>
						</div>
					)}
					<div className="divide-y divide-border">
						{definition.steps.map((s, i) => (
							<section key={i} className="grid gap-3 py-5 first:pt-0">
								<div className="flex items-center justify-between gap-2">
									<h4 className="text-sm font-medium">{m.steps_4ec7d4()} {i + 1}</h4>
									<div className="flex items-center gap-1">
										<Button
											type="button"
											variant="ghost"
											size="icon"
											className="size-8"
											disabled={!i}
											aria-label={m.move_step_value_up_7216a1({p0: i + 1})}
											onClick={() => move(i, -1)}
										>
											<ArrowUp className="size-3.5" />
										</Button>
										<Button
											type="button"
											variant="ghost"
											size="icon"
											className="size-8"
											disabled={i === definition.steps.length - 1}
											aria-label={m.move_step_value_down_cfbeb9({p0: i + 1})}
											onClick={() => move(i, 1)}
										>
											<ArrowDown className="size-3.5" />
										</Button>
										<Button
											type="button"
											variant="ghost"
											size="icon"
											className="size-8"
											disabled={definition.steps.length <= 2}
											aria-label={m.delete_step_value_16cfef({p0: i + 1})}
											onClick={() =>
												setDefinition((d) => ({
													...d,
													steps: d.steps.filter((_, n) => n !== i),
												}))
											}
										>
											<Trash2 className="size-3.5" />
										</Button>
									</div>
								</div>
								{goals.data?.length ? (
									<Select
										value=""
										onValueChange={(id) => {
											const g = goals.data?.find((g) => g.id === id);
											if (g)
												update(i, goalToFunnelStep(g));
										}}
									>
										<SelectTrigger aria-label={m.use_an_existing_goal_for_d877f9({p0: i + 1})}>
											<SelectValue placeholder={m.use_an_existing_goal_8141ce()} />
										</SelectTrigger>
										<SelectContent>
											{goals.data.map((g) => (
												<SelectItem key={g.id} value={g.id}>
													{g.name}
												</SelectItem>
											))}
										</SelectContent>
									</Select>
								) : null}
								<div className="grid gap-3 sm:grid-cols-[140px_1fr]">
									<Choice
										label={m.step_value_type_17df00({p0: i + 1})}
										value={s.scrollThreshold!==undefined?"scroll":s.kind}
										options={[
											["event", m.custom_event_430dfe()],
											["page", m.page_visit_874ff1()],
                          ["scroll", m.scroll_depth_503fce()],
										]}
										onChange={(kind) =>
											update(i, {
												kind: kind === "event" ? "event" : "page",
                        scrollThreshold:kind === "scroll"?50:undefined,
												currency: kind === "event" ? s.currency : undefined,
												match: "exact",
											})
										}
									/>
									<div className="grid gap-2">
										<Label htmlFor={`step-value-${i}`}>
											{s.kind === "page" ? m.page_path_c481e0() : m.event_name_cb48b5()}
										</Label>
										<Input
											id={`step-value-${i}`}
											value={s.value}
											required
											maxLength={2000}
											placeholder={s.kind === "page" ? "/pricing" : "Signup"}
											onChange={(e) =>
												update(i, {
													value: e.target.value,
													...(!s.name || s.name === s.value
														? { name: e.target.value }
														: {}),
												})
											}
										/>
									</div>
								</div>
								<div className="grid gap-3 sm:grid-cols-2">
									<div className="grid gap-2">
										<Label htmlFor={`step-name-${i}`}>{m.display_name_a98585()}</Label>
										<Input
											id={`step-name-${i}`}
											value={s.name}
											required
											maxLength={200}
											onChange={(e) => update(i, { name: e.target.value })}
										/>
									</div>
									{s.kind === "event" && (
										<Choice
											label={m.revenue_currency_label()}
											value={s.currency || "__none__"}
											options={[
												["__none__", m.revenue_currency_none()],
												...(s.currency && !(COMMON_CURRENCIES as readonly string[]).includes(s.currency)
													? [[s.currency, s.currency]]
													: []),
												...COMMON_CURRENCIES.map((code) => [code, code]),
											]}
											onChange={(value) =>
												update(i, {
													currency: value === "__none__" ? undefined : value,
												})
											}
										/>
									)}
									{s.kind === "page" && (
										<Choice
											label={m.match_type_e1f0f1()}
											value={s.match}
											options={[
												["exact", m.exact_match_6d42ca()],
												["prefix", m.path_prefix_25ff4e()],
                          ["glob", m.wildcard_04d5ba()],
											]}
											onChange={(match) =>
												update(i, { match: match as "exact" | "prefix" | "glob" })
											}
										/>
									)}
								</div>
                {s.scrollThreshold!==undefined && <div className="grid gap-2"><Label htmlFor={`step-scroll-${i}`}>{m.minimum_scroll_depth_e9adef()}</Label><Input id={`step-scroll-${i}`} type="number" min={0} max={100} step={1} required value={Number.isFinite(s.scrollThreshold)?s.scrollThreshold:''} onChange={e=>update(i,{scrollThreshold:e.target.value===''?NaN:Number(e.target.value)})}/></div>}
								{s.condition ? (
									<ConditionEditor
										value={s.condition}
										onChange={(condition) => update(i, { condition })}
										onRemove={() => update(i, { condition: undefined })}
									/>
								) : (
									<Button
										type="button"
										variant="ghost"
										size="sm"
										className="justify-self-start text-muted-foreground"
										onClick={() =>
											update(i, {
												condition: {
													group: "and",
													conditions: [{ key: "", operator: "eq", value: "" }],
												},
											})
										}
									>
										<Plus className="size-3" />
										{m.property_conditions_b838b3()}</Button>
								)}
							</section>
						))}
					</div>
					{definition.steps.length < 8 && (
						<Button
							type="button"
							variant="outline"
							className="justify-self-start"
							onClick={() =>
								setDefinition((d) => ({
									...d,
									steps: [...d.steps, blankStep()],
								}))
							}
						>
							<Plus />
							{m.add_step_f2ee4d()}</Button>
					)}
					{save.error && <ErrorState error={save.error} />}{" "}
					{preview.error && <ErrorState error={preview.error} />}{" "}
					{preview.data && preview.variables === definition && (
						<>
							<FunnelChart result={preview.data} />
							<FunnelRevenueTable result={preview.data} />
						</>
					)}
					<div className="flex flex-wrap justify-end gap-2">
						<Button type="button" variant="ghost" onClick={onClose}>
							{m.cancel_2cd0f3()}</Button>
						<Button
							type="button"
							variant="outline"
							disabled={preview.isPending}
							onClick={() => preview.mutate(definition)}
						>
							{m.preview_results_96f5dc()}</Button>
						<Button disabled={save.isPending}>
							{save.isPending ? m.saving_ff509c() : m.save_funnel_699599()}
						</Button>
					</div>
				</form>
			</DialogContent>
		</Dialog>
	);
}
function FunnelRevenueTable({ result }: { result: FunnelResult }) {
	const hasRevenue = result.steps.some(
		(step) => (step.revenue && step.revenue.length > 0) || !!step.reportingRevenue,
	);
	if (!hasRevenue) return null;
	return (
		<div className="mt-5 border-t border-border pt-4">
			<h4 className="mb-3 text-xs font-medium text-muted-foreground">
				{m.revenue_step_breakdown_label()}
			</h4>
			<div className="min-w-0 overflow-x-auto">
				<Table className="w-full min-w-[420px] border-collapse text-sm">
					<TableHeader className="bg-transparent">
						<TableRow className="border-b border-border text-xs font-medium text-muted-foreground hover:bg-transparent">
							<TableHead className="h-auto py-2 pl-0 pr-3 text-left font-medium">{m.steps_4ec7d4()}</TableHead>
							<TableHead className="h-auto w-32 px-3 py-2 text-right font-medium">{m.revenue_column()}</TableHead>
							<TableHead className="h-auto w-28 px-3 py-2 text-right font-medium">{m.revenue_average_column()}</TableHead>
							<TableHead className="h-auto w-32 py-2 pl-3 pr-0 text-right font-medium">{m.revenue_rpv_column()}</TableHead>
						</TableRow>
					</TableHeader>
					<TableBody className="divide-y divide-border">
						{result.steps.map((step, index) => (
							<TableRow key={index}>
								<TableCell className="max-w-0 truncate py-2.5 pl-0 pr-3" title={step.name}>
									<span className="mr-1.5 text-xs tabular-nums text-muted-foreground">
										{index + 1}.
									</span>
									<span>{step.name}</span>
								</TableCell>
								<TableCell className="px-3 py-2.5 text-right tabular-nums">
									<RevenueValue
										revenue={step.revenue}
										reportingRevenue={step.reportingRevenue}
									/>
								</TableCell>
								<TableCell className="px-3 py-2.5 text-right tabular-nums">
									<RevenueValue
										revenue={step.revenue}
										reportingRevenue={step.reportingRevenue}
										metric="average"
									/>
								</TableCell>
								<TableCell className="py-2.5 pl-3 pr-0 text-right tabular-nums">
									<RevenueMetricList
										values={step.revenuePerVisitor}
										reportingValue={step.reportingRevenuePerVisitor}
									/>
								</TableCell>
							</TableRow>
						))}
					</TableBody>
				</Table>
			</div>
		</div>
	);
}
function Choice({
	label,
	value,
	options,
	onChange,
}: {
	label: string;
	value: string;
	options: string[][];
	onChange: (v: string) => void;
}) {
	return (
		<div className="grid gap-2">
			<Label>{label}</Label>
			<Select value={value} onValueChange={onChange}>
				<SelectTrigger aria-label={label}>
					<SelectValue />
				</SelectTrigger>
				<SelectContent>
					{options.map(([v, label]) => (
						<SelectItem key={v} value={v!}>
							{label}
						</SelectItem>
					))}
				</SelectContent>
			</Select>
		</div>
	);
}
const opLabels = {
	get eq() { return m.equals_4bc69a(); },
	get ne() { return m.does_not_equal_9678e3(); },
	get contains() { return m.contains_107319(); },
	get exists() { return m.exists_4a5583(); },
	get missing() { return m.does_not_exist_4e51b6(); },
	get gt() { return m.greater_than_b4614a(); },
	get gte() { return m.greater_than_or_equal_e1feef(); },
	get lt() { return m.less_than_a39acc(); },
	get lte() { return m.less_than_or_equal_035d78(); },
};
function ConditionEditor({
	value,
	onChange,
	onRemove,
	depth = 0,
}: {
	value: PropertyCondition;
	onChange: (c: PropertyCondition) => void;
	onRemove: () => void;
	depth?: number;
}) {
	if ("group" in value)
		return (
			<div className="grid gap-3 border-l border-border pl-3">
				<div className="flex items-center gap-2">
					<Select
						value={value.group}
						onValueChange={(group) =>
							onChange({ ...value, group: group as "and" | "or" })
						}
					>
						<SelectTrigger className="w-44" aria-label={m.condition_group_6edbe4()}>
							<SelectValue />
						</SelectTrigger>
						<SelectContent>
							<SelectItem value="and">{m.match_all_conditions_and_851b16()}</SelectItem>
							<SelectItem value="or">{m.match_any_condition_or_277c2d()}</SelectItem>
						</SelectContent>
					</Select>
					<Button
						type="button"
						variant="ghost"
						size="icon"
						className="size-8"
						aria-label={m.delete_condition_group_718135()}
						onClick={onRemove}
					>
						<Trash2 className="size-3" />
					</Button>
				</div>
				{value.conditions.map((c, i) => (
					<ConditionEditor
						key={i}
						depth={depth + 1}
						value={c}
						onChange={(next) =>
							onChange({
								...value,
								conditions: value.conditions.map((x, n) =>
									n === i ? next : x,
								),
							})
						}
						onRemove={() =>
							value.conditions.length === 1
								? onRemove()
								: onChange({
										...value,
										conditions: value.conditions.filter((_, n) => n !== i),
									})
						}
					/>
				))}
				<div className="flex gap-2">
					<Button
						type="button"
						variant="ghost"
						size="sm"
						disabled={value.conditions.length >= 8}
						onClick={() =>
							onChange({
								...value,
								conditions: [
									...value.conditions,
									{ key: "", operator: "eq", value: "" },
								],
							})
						}
					>
						{m.add_condition_236878()}</Button>
					{depth < 2 && (
						<Button
							type="button"
							variant="ghost"
							size="sm"
							onClick={() =>
								onChange({
									...value,
									conditions: [
										...value.conditions,
										{
											group: "or",
											conditions: [{ key: "", operator: "eq", value: "" }],
										},
									],
								})
							}
						>
							{m.add_condition_group_cb35cc()}</Button>
					)}
				</div>
			</div>
		);
	const numeric = ["gt", "gte", "lt", "lte"].includes(value.operator),
		exists = ["exists", "missing"].includes(value.operator);
	return (
		<div className="flex flex-wrap items-center gap-2">
			<Input
				className="w-32 flex-1"
				aria-label={m.property_name_a6f92a()}
				value={value.key}
				placeholder={m.property_name_a6f92a()}
				onChange={(e) => onChange({ ...value, key: e.target.value })}
			/>
			<Select
				value={value.operator}
				onValueChange={(operator) =>
					onChange({
						...value,
						operator: operator as typeof value.operator,
						value: ["gt", "gte", "lt", "lte"].includes(operator) ? 0 : "",
					})
				}
			>
				<SelectTrigger aria-label={m.property_conditions_b838b3()} className="w-28">
					<SelectValue />
				</SelectTrigger>
				<SelectContent>
					{Object.entries(opLabels).map(([k, l]) => (
						<SelectItem key={k} value={k}>
							{l}
						</SelectItem>
					))}
				</SelectContent>
			</Select>
			{!exists && (
				<Input
					type={numeric ? "number" : "text"}
					step="any"
					className="w-32 flex-1"
					aria-label={m.property_value_839fc8()}
					placeholder={m.property_value_839fc8()}
					value={value.value ?? ""}
					onChange={(e) =>
						onChange({
							...value,
							value: numeric ? Number(e.target.value) : e.target.value,
						})
					}
				/>
			)}
			<Button
				type="button"
				variant="ghost"
				size="icon"
				className="size-8"
				aria-label={m.delete_property_condition_8e3fba()}
				onClick={onRemove}
			>
				<Trash2 className="size-3" />
			</Button>
		</div>
	);
}
