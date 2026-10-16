import { reportQueryOptions } from "../../lib/report-query";
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@evumi/ui/components/button";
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
const modeLabels = {
	sequential: "顺序",
	strict: "严格连续",
	flexible: "可跳步",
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
		queryFn: () =>
			api<FunnelResult>(`/api/sites/${scope.site.id}/report`, {
				report: "funnel",
				...scope,
				site: undefined,
                refreshWindow: undefined,
				definition: funnel!.definition,
			}),
	});
	const remove = useMutation({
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
					<h3 className="text-sm font-medium">转化漏斗</h3>
				)}
				{scope.site.canEdit !== false && (
					<div className="flex items-center gap-1">
						<Button variant="ghost" size="sm" onClick={() => setEditor({})}>
							<Plus className="size-3.5" />
							新建漏斗
						</Button>
						{funnel && (
							<DropdownMenu>
								<DropdownMenuTrigger asChild>
									<Button
										variant="ghost"
										size="icon"
										className="size-8"
										aria-label="漏斗操作"
									>
										<MoreHorizontal />
									</Button>
								</DropdownMenuTrigger>
								<DropdownMenuContent align="end">
									<DropdownMenuItem onSelect={() => setEditor({ funnel })}>
										<Pencil />
										编辑漏斗
									</DropdownMenuItem>
									<DropdownMenuItem
										onSelect={() => setEditor({ funnel, copy: true })}
									>
										<Copy />
										复制漏斗
									</DropdownMenuItem>
									<DropdownMenuItem onSelect={() => setArchive(true)}>
										<Trash2 />
										归档漏斗
									</DropdownMenuItem>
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
				<EmptyState title="创建你的第一个转化漏斗">
					选择页面或事件，查看访客从开始到完成在哪一步流失。
				</EmptyState>
			) : (
				<>
					<div className="mb-4 flex flex-wrap items-center gap-x-5 gap-y-2 text-xs text-muted-foreground">
						<span>
							{funnel.definition.steps.length} 个步骤 ·{" "}
							{modeLabels[funnel.definition.mode]}
						</span>
						<span>
							{funnel.definition.windowMinutes
								? `${funnel.definition.windowMinutes} 分钟内`
								: "同一会话内"}
						</span>
						<span>
							{funnel.definition.counting === "sessions"
								? "会话转化"
								: "日访客转化"}
						</span>
						<span>
							总转化率{" "}
							<strong className="text-foreground">
								{report.data?.steps.at(-1)?.rate == null
									? "—"
									: report.data.steps.at(-1)!.rate!.toFixed(1) + "%"}
							</strong>
						</span>
					</div>
					{report.error ? (
						<ErrorState error={report.error} />
					) : report.data ? (
						<FunnelChart result={report.data} />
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
						<DialogTitle>归档“{funnel?.name}”</DialogTitle>
						<DialogDescription>
							归档后从当前列表隐藏，已有定义和分析数据会保留。
						</DialogDescription>
					</DialogHeader>
					{remove.error && <ErrorState error={remove.error} />}
					<div className="flex justify-end gap-2">
						<Button variant="outline" onClick={() => setArchive(false)}>
							取消
						</Button>
						<Button disabled={remove.isPending} onClick={() => remove.mutate()}>
							归档
						</Button>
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
			funnel ? funnel.name + (copy ? "（副本）" : "") : "",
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
	const save = useMutation({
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
			api<FunnelResult>(`/api/sites/${scope.site.id}/report`, {
				...scope,
				site: undefined,
                refreshWindow: undefined,
				report: "funnel",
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
						{funnel && !copy ? "编辑漏斗" : "创建转化漏斗"}
					</DialogTitle>
					<DialogDescription>
						选择 2–8 个步骤，可使用已有目标，也可以直接填写页面或事件。
					</DialogDescription>
				</DialogHeader>
				<form
					className="grid gap-6"
					onSubmit={(e) => {
						e.preventDefault();
						save.mutate();
					}}
				>
					<div className="grid gap-2">
						<Label htmlFor="funnel-name">漏斗名称</Label>
						<Input
							id="funnel-name"
							value={name}
							maxLength={200}
							onChange={(e) => setName(e.target.value)}
							placeholder="例如：访问定价 → 注册 → 购买"
							required
						/>
					</div>
					<div className="grid gap-3 sm:grid-cols-3">
						<Choice
							label="步骤模式"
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
							label="转换窗口"
							value={String(definition.windowMinutes)}
							options={[
								["0", "完整会话"],
								...[5, 15, 30, 60].map((n) => [String(n), `${n} 分钟`]),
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
							label="计数方式"
							value={definition.counting}
							options={[
								["sessions", "会话"],
								["visitors", "日访客"],
							]}
							onChange={(counting) => {
								setDefinition((d) => ({
									...d,
									counting: counting as FunnelDefinition["counting"],
								}));
								preview.reset();
							}}
						/>
					</div>
					<div className="divide-y divide-border">
						{definition.steps.map((s, i) => (
							<section key={i} className="grid gap-3 py-5 first:pt-0">
								<div className="flex items-center justify-between gap-2">
									<h4 className="text-sm font-medium">步骤 {i + 1}</h4>
									<div className="flex items-center gap-1">
										<Button
											type="button"
											variant="ghost"
											size="icon"
											className="size-8"
											disabled={!i}
											aria-label={`上移步骤 ${i + 1}`}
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
											aria-label={`下移步骤 ${i + 1}`}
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
											aria-label={`删除步骤 ${i + 1}`}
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
										<SelectTrigger aria-label={`步骤 ${i + 1} 使用已有目标`}>
											<SelectValue placeholder="使用已有目标…" />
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
										label={`步骤 ${i + 1} 类型`}
										value={s.scrollThreshold!==undefined?"scroll":s.kind}
										options={[
											["event", "自定义事件"],
											["page", "页面访问"],
                          ["scroll", "滚动深度"],
										]}
										onChange={(kind) =>
											update(i, {
												kind: kind === "event" ? "event" : "page",
                        scrollThreshold:kind === "scroll"?50:undefined,
												match: "exact",
											})
										}
									/>
									<div className="grid gap-2">
										<Label htmlFor={`step-value-${i}`}>
											{s.kind === "page" ? "页面路径" : "事件名称"}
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
										<Label htmlFor={`step-name-${i}`}>显示名称</Label>
										<Input
											id={`step-name-${i}`}
											value={s.name}
											required
											maxLength={200}
											onChange={(e) => update(i, { name: e.target.value })}
										/>
									</div>
									{s.kind === "page" && (
										<Choice
											label="匹配方式"
											value={s.match}
											options={[
												["exact", "完全匹配"],
												["prefix", "路径前缀"],
                          ["glob", "通配符 * / **"],
											]}
											onChange={(match) =>
												update(i, { match: match as "exact" | "prefix" | "glob" })
											}
										/>
									)}
								</div>
                {s.scrollThreshold!==undefined && <div className="grid gap-2"><Label htmlFor={`step-scroll-${i}`}>最小滚动深度（%）</Label><Input id={`step-scroll-${i}`} type="number" min={0} max={100} step={1} required value={Number.isFinite(s.scrollThreshold)?s.scrollThreshold:''} onChange={e=>update(i,{scrollThreshold:e.target.value===''?NaN:Number(e.target.value)})}/></div>}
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
										属性条件
									</Button>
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
							添加步骤
						</Button>
					)}
					{save.error && <ErrorState error={save.error} />}{" "}
					{preview.error && <ErrorState error={preview.error} />}{" "}
					{preview.data && preview.variables === definition && (
						<FunnelChart result={preview.data} />
					)}
					<div className="flex flex-wrap justify-end gap-2">
						<Button type="button" variant="ghost" onClick={onClose}>
							取消
						</Button>
						<Button
							type="button"
							variant="outline"
							disabled={preview.isPending}
							onClick={() => preview.mutate(definition)}
						>
							预览结果
						</Button>
						<Button disabled={save.isPending}>
							{save.isPending ? "保存中…" : "保存漏斗"}
						</Button>
					</div>
				</form>
			</DialogContent>
		</Dialog>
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
	eq: "等于",
	ne: "不等于",
	contains: "包含",
	exists: "存在",
	missing: "不存在",
	gt: "大于",
	gte: "大于等于",
	lt: "小于",
	lte: "小于等于",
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
						<SelectTrigger className="w-44" aria-label="条件组合">
							<SelectValue />
						</SelectTrigger>
						<SelectContent>
							<SelectItem value="and">满足全部条件 AND</SelectItem>
							<SelectItem value="or">满足任一条件 OR</SelectItem>
						</SelectContent>
					</Select>
					<Button
						type="button"
						variant="ghost"
						size="icon"
						className="size-8"
						aria-label="删除条件组"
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
						添加条件
					</Button>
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
							添加条件组
						</Button>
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
				aria-label="属性名"
				value={value.key}
				placeholder="属性名"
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
				<SelectTrigger aria-label="属性条件" className="w-28">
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
					aria-label="属性值"
					placeholder="属性值"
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
				aria-label="删除属性条件"
				onClick={onRemove}
			>
				<Trash2 className="size-3" />
			</Button>
		</div>
	);
}
