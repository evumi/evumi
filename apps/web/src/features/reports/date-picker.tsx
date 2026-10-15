import { Fragment, useEffect, useState,useRef } from "react";
import { Button } from "@evumi/ui/components/button";
import { Calendar } from "@evumi/ui/components/calendar";
import { Input } from "@evumi/ui/components/input";
import { Label } from "@evumi/ui/components/label";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuSeparator,
	DropdownMenuTrigger,DropdownMenuSub,DropdownMenuSubTrigger,DropdownMenuSubContent,
} from "@evumi/ui/components/dropdown-menu";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogHeader,
	DialogTitle,
} from "@evumi/ui/components/dialog";
import { CalendarDays, Check, ChevronDown, X } from "lucide-react";
import {
	periods,
	validDate,
	calendarDate,
	type DateSelection,
	type Period,
} from "../../lib/report-range";
const localDate = (s?: string) =>
	s && validDate(s) ? new Date(s + "T12:00:00") : undefined;
const dateString = (d?: Date) =>
	d
		? `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`
		: undefined;
export function DatePicker({
	value,
	onChange,
	timezone,
  allowComparison = true,
  calendarOnly = false,
}: {
	value: DateSelection;
	onChange: (v: DateSelection) => void;
	timezone: string;
  allowComparison?: boolean;
  calendarOnly?: boolean;
}) {
	const availablePeriods = calendarOnly ? periods.filter(p=>!['realtime','24h','all'].includes(p.id)) : periods;
	const trigger=useRef<HTMLButtonElement>(null);
	const [dialog, setDialog] = useState<"range" | "compare" | null>(null),
		[from, setFrom] = useState(""),
		[to, setTo] = useState("");
	const open = (kind: "range" | "compare") => {
		setFrom((kind === "range" ? value.from : value.compareFrom) || "");
		setTo((kind === "range" ? value.to : value.compareTo) || "");
		setDialog(kind);
	};
	const choose = (period: Period) =>
		period === "custom"
			? open("range")
			: onChange({
					...value,
					period,
					from: undefined,
					to: undefined,
					...(period === "realtime" ? { comparison: undefined } : {}),
				});
	useEffect(() => {
		const handler = (e: KeyboardEvent) => {
			if (
				e.metaKey ||
				e.ctrlKey ||
				e.altKey ||
				e.repeat ||
				(e.target instanceof HTMLElement &&
					e.target.closest(
						"input,textarea,select,[contenteditable=true],[role=dialog],[role=menu],[role=listbox]",
					)) ||
				document.querySelector("[role=dialog],[role=menu],[role=listbox]")
			)
				return;
			const key = e.key.toUpperCase(),
				item = availablePeriods.find((p) => p.key === key);
			if (item) {
				e.preventDefault();
				choose(item.id);
			} else if (key === "X" && allowComparison) {
				e.preventDefault();
				onChange({
					...value,
					comparison: value.comparison ? undefined : "previous_period",
				});
			}
		};
		window.addEventListener("keydown", handler);
		return () => window.removeEventListener("keydown", handler);
	}, [value, allowComparison, calendarOnly]);
	const label =
		value.period === "custom"
			? `${value.from?.slice(5)} – ${value.to?.slice(5)}`
			: periods.find((p) => p.id === (value.period || "today"))!.label;
	const today = calendarDate(Date.now(), timezone),
		valid =
			validDate(from) &&
			validDate(to) &&
			from <= to &&
			from <= today &&
			to <= today;
	return (
		<>
			<DropdownMenu>
				<DropdownMenuTrigger asChild>
					<Button
						variant="ghost"
						className="gap-1.5 px-2 sm:gap-2"
						ref={trigger} aria-label={`日期范围：${label}`}
					>
						<CalendarDays className="size-4" />
						<span>{label}</span>
						<ChevronDown className="size-3.5" />
					</Button>
				</DropdownMenuTrigger>
				<DropdownMenuContent
					align="end"
					className="w-56 max-h-[calc(100dvh-96px)] overflow-y-auto"
				>
					{availablePeriods.map((item) => (
						<Fragment key={item.id}>
							{"divider" in item && <DropdownMenuSeparator />}
							<DropdownMenuItem
								className="min-h-10 gap-2"
								onSelect={() => choose(item.id)}
							>
								<span className="flex-1">{item.label}</span>
								{(value.period || "today") === item.id && (
									<Check className="size-3.5" />
								)}
								<kbd className="w-5 rounded border border-border text-center text-xs text-muted-foreground">
									{item.key}
								</kbd>
							</DropdownMenuItem>
						</Fragment>
					))}
          {allowComparison&&value.comparison&&<DropdownMenuSub><DropdownMenuSubTrigger>对比设置</DropdownMenuSubTrigger><DropdownMenuSubContent><DropdownMenuItem onSelect={()=>onChange({...value,comparison:'previous_period'})}>上一周期</DropdownMenuItem><DropdownMenuItem onSelect={()=>onChange({...value,comparison:'previous_year'})}>去年同期</DropdownMenuItem><DropdownMenuItem onSelect={()=>open('compare')}>自定义对比日期</DropdownMenuItem></DropdownMenuSubContent></DropdownMenuSub>}
					{allowComparison && <><DropdownMenuSeparator />
					<DropdownMenuItem
						className="min-h-10"
						disabled={value.period === "realtime"}
						onSelect={() =>
							onChange({
								...value,
								comparison: value.comparison ? undefined : "previous_period",
							})
						}
					>
						<span className="flex-1">
							{value.comparison ? "关闭对比" : "对比"}
						</span>
						<kbd className="w-5 rounded border border-border text-center text-xs">
							X
						</kbd>
					</DropdownMenuItem></>}
				</DropdownMenuContent>
			</DropdownMenu>
			{allowComparison && value.comparison && (
				<DropdownMenu>
					<DropdownMenuTrigger asChild>
						<Button
							variant="ghost"
							size="sm"
							className="hidden gap-1 text-muted-foreground sm:inline-flex"
						>
							{value.comparison === "previous_period"
								? "对比上一周期"
								: value.comparison === "previous_year"
									? "对比去年同期"
									: "自定义对比"}
							<ChevronDown className="size-3" />
						</Button>
					</DropdownMenuTrigger>
					<DropdownMenuContent align="end">
						<DropdownMenuItem
							onSelect={() =>
								onChange({ ...value, comparison: "previous_period" })
							}
						>
							上一周期
						</DropdownMenuItem>
						<DropdownMenuItem
							onSelect={() =>
								onChange({ ...value, comparison: "previous_year" })
							}
						>
							去年同期
						</DropdownMenuItem>
						<DropdownMenuItem onSelect={() => open("compare")}>
							自定义对比日期
						</DropdownMenuItem>
						<DropdownMenuSeparator />
						<DropdownMenuItem
							onSelect={() => onChange({ ...value, comparison: undefined })}
						>
							<X />
							关闭对比
						</DropdownMenuItem>
					</DropdownMenuContent>
				</DropdownMenu>
			)}
			<Dialog open={!!dialog} onOpenChange={(v) => !v && setDialog(null)}>
				<DialogContent onCloseAutoFocus={e=>{e.preventDefault();trigger.current?.focus();}} className="max-h-[90dvh] overflow-y-auto sm:max-w-md">
					<DialogHeader>
						<DialogTitle>
							{dialog === "compare" ? "选择对比日期" : "自定义日期范围"}
						</DialogTitle>
						<DialogDescription>
							按 {timezone} 时区，包含开始和结束当天。
						</DialogDescription>
					</DialogHeader>
					<div className="grid grid-cols-2 gap-3">
						<div className="grid gap-2">
							<Label htmlFor="range-from">开始日期</Label>
							<Input
								id="range-from"
								value={from}
								placeholder="YYYY-MM-DD"
								onChange={(e) => setFrom(e.target.value)}
							/>
						</div>
						<div className="grid gap-2">
							<Label htmlFor="range-to">结束日期</Label>
							<Input
								id="range-to"
								value={to}
								placeholder="YYYY-MM-DD"
								onChange={(e) => setTo(e.target.value)}
							/>
						</div>
					</div>
					<Calendar
						mode="range"
						className="mx-auto"
						selected={{ from: localDate(from), to: localDate(to) }}
						defaultMonth={localDate(from) || new Date()}
						disabled={{ after: localDate(today)! }}
						onSelect={(range) => {
							setFrom(dateString(range?.from) || "");
							setTo(dateString(range?.to) || "");
						}}
					/>
					<Button
						disabled={!valid}
						onClick={() => {
							onChange(
								dialog === "compare"
									? {
											...value,
											comparison: "custom",
											compareFrom: from,
											compareTo: to,
										}
									: { ...value, period: "custom", from, to },
							);
							setDialog(null);
						}}
					>
						应用日期
					</Button>
				</DialogContent>
			</Dialog>
		</>
	);
}
