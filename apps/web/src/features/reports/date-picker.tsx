import * as m from "@evumi/i18n/messages";
import { Fragment, lazy, Suspense, useEffect, useState, useRef } from "react";
import { Button } from "@evumi/ui/components/button";
import { Input } from "@evumi/ui/components/input";
import { Label } from "@evumi/ui/components/label";
import { Skeleton } from "@evumi/ui/components/skeleton";

const LazyCalendar = lazy(() =>
	import("@evumi/ui/components/calendar").then((mod) => ({
		default: mod.Calendar,
	})),
);
import {
	DropdownMenu,
	DropdownMenuCheckboxItem,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
	DropdownMenuSub,
	DropdownMenuSubTrigger,
	DropdownMenuSubContent,
} from "@evumi/ui/components/dropdown-menu";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogHeader,
	DialogTitle,
} from "@evumi/ui/components/dialog";
import {
	CalendarDays,
	Check,
	ChevronDown,
	ChevronLeft,
	ChevronRight,
	Keyboard,
	X,
} from "lucide-react";
import {
	periods,
	validDate,
	calendarDate,
	stepPeriod,
	type DateSelection,
	type Period,
} from "../../lib/report-range";
const SHORTCUT_BLOCKED_SELECTOR =
	"input,textarea,select,[contenteditable],[role=dialog],[role=alertdialog],[role=menu],[role=listbox],[role=tablist],[role=tab],[role=radiogroup],[role=slider],[role=combobox],[data-radix-popper-content-wrapper]";
const OPEN_OVERLAY_SELECTOR =
	"[role=dialog],[role=alertdialog],[role=menu],[role=listbox],[data-radix-popper-content-wrapper]";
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
	const trigger = useRef<HTMLButtonElement>(null);
	const onChangeRef = useRef(onChange);
	onChangeRef.current = onChange;
	const steppedFromRef = useRef<"12mo" | "year" | undefined>(undefined);
	if (value.period === "12mo" || value.period === "year") {
		steppedFromRef.current = value.period;
	} else if (value.period !== "custom") {
		steppedFromRef.current = undefined;
	}
	const [dialog, setDialog] = useState<"range" | "compare" | null>(null),
		[shortcutsOpen, setShortcutsOpen] = useState(false),
		[from, setFrom] = useState(""),
		[to, setTo] = useState("");
	const showSteppers = value.period !== "realtime" && value.period !== "all";
	const prevStep = showSteppers
		? stepPeriod(value, -1, timezone, undefined, steppedFromRef.current)
		: null;
	const nextStep = showSteppers
		? stepPeriod(value, 1, timezone, undefined, steppedFromRef.current)
		: null;
	const open = (kind: "range" | "compare") => {
		setFrom((kind === "range" ? value.from : value.compareFrom) || "");
		setTo((kind === "range" ? value.to : value.compareTo) || "");
		setDialog(kind);
	};
	const choose = (period: Period) =>
		period === "custom"
			? open("range")
			: onChangeRef.current({
					...value,
					period,
					from: undefined,
					to: undefined,
					...(period === "realtime"
						? { comparison: undefined, matchDayOfWeek: undefined }
						: {}),
				});
	const toggleMatchDayOfWeek = (checked: boolean) =>
		onChange({
			...value,
			comparison:
				value.comparison && value.comparison !== "custom"
					? value.comparison
					: "previous_period",
			matchDayOfWeek: checked ? true : undefined,
		});
	useEffect(() => {
		const handler = (e: KeyboardEvent) => {
			if (
				e.defaultPrevented ||
				e.metaKey ||
				e.ctrlKey ||
				e.altKey ||
				e.repeat ||
				(e.shiftKey && e.key !== "?")
			)
				return;
			const target = e.target instanceof Element ? e.target : null;
			if (
				(target instanceof HTMLElement && target.isContentEditable) ||
				target?.closest(SHORTCUT_BLOCKED_SELECTOR) ||
				document.querySelector(OPEN_OVERLAY_SELECTOR)
			)
				return;
			if (e.key === "?") {
				e.preventDefault();
				setShortcutsOpen(true);
				return;
			}
			if (e.key === "ArrowLeft" && showSteppers) {
				const prev = stepPeriod(value, -1, timezone, undefined, steppedFromRef.current);
				if (prev) {
					e.preventDefault();
					onChangeRef.current(prev);
				}
				return;
			}
			if (e.key === "ArrowRight" && showSteppers) {
				const next = stepPeriod(value, 1, timezone, undefined, steppedFromRef.current);
				if (next) {
					e.preventDefault();
					onChangeRef.current(next);
				}
				return;
			}
			if (e.key === "7" && availablePeriods.some((p) => p.id === "7d")) {
				e.preventDefault();
				choose("7d");
				return;
			}
			const key = e.key.toUpperCase(),
				item = availablePeriods.find((p) => p.key === key);
			if (item) {
				e.preventDefault();
				choose(item.id);
			} else if (key === "X" && allowComparison && value.period !== "realtime") {
				e.preventDefault();
				onChangeRef.current({
					...value,
					comparison: value.comparison ? undefined : "previous_period",
					...(value.comparison ? { matchDayOfWeek: undefined } : {}),
				});
			}
		};
		window.addEventListener("keydown", handler);
		return () => window.removeEventListener("keydown", handler);
	}, [value, timezone, allowComparison, calendarOnly, showSteppers]);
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
	const matchDayChecked =
		!!value.matchDayOfWeek &&
		(value.comparison === "previous_period" ||
			value.comparison === "previous_year");
	const shortcutRows: { keys: string[]; label: string }[] = [
		...availablePeriods.map((item) => ({
			keys: item.id === "7d" ? [item.key, "7"] : [item.key],
			label: item.label,
		})),
		{
			keys: ["←", "→"],
			label: m.date_shortcut_prev_next(),
		},
		...(allowComparison
			? [
					{
						keys: ["X"],
						label: m.date_shortcut_toggle_compare(),
					},
				]
			: []),
		{
			keys: ["?"],
			label: m.date_shortcut_help(),
		},
	];
	return (
		<>
			<div className="inline-flex items-center">
				{showSteppers && (
					<Button
						variant="ghost"
						size="icon"
						className="hidden size-8 shrink-0 text-muted-foreground hover:text-foreground sm:inline-flex"
						disabled={!prevStep}
						aria-label={m.date_previous_period_step()}
						title={`${m.date_previous_period_step()} (←)`}
						onClick={() => prevStep && onChange(prevStep)}
					>
						<ChevronLeft className="size-4" />
					</Button>
				)}
				<DropdownMenu>
					<DropdownMenuTrigger asChild>
						<Button
							variant="ghost"
							className="max-w-24 gap-1 px-1.5 min-[380px]:max-w-32 sm:max-w-none sm:gap-2 sm:px-2"
							ref={trigger} aria-label={m.date_range_value_12cc8a({p0: label})}
						>
							<CalendarDays className="size-4" />
							<span className="truncate">{label}</span>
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
						{allowComparison && value.period !== "realtime" && (
							<DropdownMenuSub>
								<DropdownMenuSubTrigger className="min-h-10">
									{m.comparison_settings_befda0()}
								</DropdownMenuSubTrigger>
								<DropdownMenuSubContent>
									<DropdownMenuItem
										className="min-h-10 gap-2 sm:min-h-9"
										onSelect={() =>
											onChange({ ...value, comparison: "previous_period" })
										}
									>
										<span className="flex-1">{m.previous_period_458829()}</span>
										{value.comparison === "previous_period" && (
											<Check className="size-3.5" />
										)}
									</DropdownMenuItem>
									<DropdownMenuItem
										className="min-h-10 gap-2 sm:min-h-9"
										onSelect={() =>
											onChange({ ...value, comparison: "previous_year" })
										}
									>
										<span className="flex-1">
											{m.same_period_last_year_03443c()}
										</span>
										{value.comparison === "previous_year" && (
											<Check className="size-3.5" />
										)}
									</DropdownMenuItem>
									<DropdownMenuItem
										className="min-h-10 gap-2 sm:min-h-9"
										onSelect={() => open("compare")}
									>
										<span className="flex-1">
											{m.custom_comparison_dates_dacff9()}
										</span>
										{value.comparison === "custom" && (
											<Check className="size-3.5" />
										)}
									</DropdownMenuItem>
									<DropdownMenuSeparator />
									<DropdownMenuCheckboxItem
										className="min-h-10 sm:min-h-9"
										checked={matchDayChecked}
										disabled={value.comparison === "custom"}
										onCheckedChange={(checked) =>
											toggleMatchDayOfWeek(checked === true)
										}
									>
										{m.date_match_day_of_week()}
									</DropdownMenuCheckboxItem>
								</DropdownMenuSubContent>
							</DropdownMenuSub>
						)}
						{allowComparison && (
							<>
								<DropdownMenuSeparator />
								<DropdownMenuItem
									className="min-h-10"
									disabled={value.period === "realtime"}
									onSelect={() =>
										onChange({
											...value,
											comparison: value.comparison
												? undefined
												: "previous_period",
											...(value.comparison ? { matchDayOfWeek: undefined } : {}),
										})
									}
								>
									<span className="flex-1">
										{value.comparison
											? m.disable_comparison_77d550()
											: m.compare_bc4b2d()}
									</span>
									<kbd className="w-5 rounded border border-border text-center text-xs">
										X
									</kbd>
								</DropdownMenuItem>
							</>
						)}
						<DropdownMenuSeparator />
						<DropdownMenuItem
							className="min-h-10 gap-2"
							onSelect={() => setShortcutsOpen(true)}
						>
							<Keyboard className="size-3.5 text-muted-foreground" />
							<span className="flex-1">
								{m.date_shortcuts_title()}
							</span>
							<kbd className="w-5 rounded border border-border text-center text-xs text-muted-foreground">
								?
							</kbd>
						</DropdownMenuItem>
					</DropdownMenuContent>
				</DropdownMenu>
				{showSteppers && (
					<Button
						variant="ghost"
						size="icon"
						className="hidden size-8 shrink-0 text-muted-foreground hover:text-foreground sm:inline-flex"
						disabled={!nextStep}
						aria-label={m.date_next_period_step()}
						title={`${m.date_next_period_step()} (→)`}
						onClick={() => nextStep && onChange(nextStep)}
					>
						<ChevronRight className="size-4" />
					</Button>
				)}
			</div>
			{allowComparison && value.comparison && (
				<DropdownMenu>
					<DropdownMenuTrigger asChild>
						<Button
							variant="ghost"
							size="sm"
							className="hidden gap-1 text-muted-foreground sm:inline-flex"
						>
							{value.comparison === "previous_period"
								? m.compare_to_previous_period_7f850c()
								: value.comparison === "previous_year"
									? m.compare_to_last_year_db8d35()
									: m.custom_comparison_fc6695()}
							<ChevronDown className="size-3" />
						</Button>
					</DropdownMenuTrigger>
					<DropdownMenuContent align="end">
						<DropdownMenuItem
							className="min-h-10 gap-2 sm:min-h-9"
							onSelect={() =>
								onChange({ ...value, comparison: "previous_period" })
							}
						>
							<span className="flex-1">{m.previous_period_458829()}</span>
							{value.comparison === "previous_period" && (
								<Check className="size-3.5" />
							)}
						</DropdownMenuItem>
						<DropdownMenuItem
							className="min-h-10 gap-2 sm:min-h-9"
							onSelect={() =>
								onChange({ ...value, comparison: "previous_year" })
							}
						>
							<span className="flex-1">{m.same_period_last_year_03443c()}</span>
							{value.comparison === "previous_year" && (
								<Check className="size-3.5" />
							)}
						</DropdownMenuItem>
						<DropdownMenuItem
							className="min-h-10 gap-2 sm:min-h-9"
							onSelect={() => open("compare")}
						>
							<span className="flex-1">{m.custom_comparison_dates_dacff9()}</span>
							{value.comparison === "custom" && <Check className="size-3.5" />}
						</DropdownMenuItem>
						<DropdownMenuSeparator />
						<DropdownMenuCheckboxItem
							className="min-h-10 sm:min-h-9"
							checked={matchDayChecked}
							disabled={value.comparison === "custom"}
							onCheckedChange={(checked) =>
								toggleMatchDayOfWeek(checked === true)
							}
						>
							{m.date_match_day_of_week()}
						</DropdownMenuCheckboxItem>
						<DropdownMenuSeparator />
						<DropdownMenuItem
							className="min-h-10 sm:min-h-9"
							onSelect={() =>
								onChange({
									...value,
									comparison: undefined,
									matchDayOfWeek: undefined,
								})
							}
						>
							<X />
							{m.disable_comparison_77d550()}
						</DropdownMenuItem>
					</DropdownMenuContent>
				</DropdownMenu>
			)}
			<Dialog open={!!dialog} onOpenChange={(v) => !v && setDialog(null)}>
				<DialogContent onCloseAutoFocus={e=>{e.preventDefault();trigger.current?.focus();}} className="max-h-[90dvh] overflow-y-auto sm:max-w-md">
					<DialogHeader>
						<DialogTitle>
							{dialog === "compare" ? m.choose_comparison_dates_1d02ed() : m.custom_date_range_9093b0()}
						</DialogTitle>
						<DialogDescription>
							{m.uses_eea50f()} {timezone} {m.timezone_including_both_start_and_9463ed()}</DialogDescription>
					</DialogHeader>
					<div className="grid grid-cols-2 gap-3">
						<div className="grid gap-2">
							<Label htmlFor="range-from">{m.start_date_760506()}</Label>
							<Input
								id="range-from"
								value={from}
								placeholder="YYYY-MM-DD"
								onChange={(e) => setFrom(e.target.value)}
							/>
						</div>
						<div className="grid gap-2">
							<Label htmlFor="range-to">{m.end_date_895cd5()}</Label>
							<Input
								id="range-to"
								value={to}
								placeholder="YYYY-MM-DD"
								onChange={(e) => setTo(e.target.value)}
							/>
						</div>
					</div>
					{dialog && (
						<Suspense fallback={<Skeleton className="mx-auto h-[300px] w-[280px]" />}>
							<LazyCalendar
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
						</Suspense>
					)}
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
											matchDayOfWeek: undefined,
										}
									: { ...value, period: "custom", from, to },
							);
							setDialog(null);
						}}
					>
						{m.apply_dates_23ddba()}</Button>
				</DialogContent>
			</Dialog>
			<Dialog open={shortcutsOpen} onOpenChange={setShortcutsOpen}>
				<DialogContent
					onCloseAutoFocus={(e) => {
						e.preventDefault();
						trigger.current?.focus();
					}}
					className="max-h-[85dvh] overflow-y-auto sm:max-w-md"
				>
					<DialogHeader>
						<DialogTitle>
							{m.date_shortcuts_title()}
						</DialogTitle>
						<DialogDescription>
							{m.date_shortcuts_description()}
						</DialogDescription>
					</DialogHeader>
					<dl className="divide-y divide-border text-sm">
						{shortcutRows.map((row) => (
							<div
								key={row.keys.join("+") + row.label}
								className="flex items-center justify-between gap-4 py-2"
							>
								<dt className="text-foreground">{row.label}</dt>
								<dd className="flex shrink-0 items-center gap-1">
									{row.keys.map((k, idx) => (
										<Fragment key={k}>
											{idx > 0 && (
												<span className="text-xs text-muted-foreground">/</span>
											)}
											<kbd className="inline-flex min-w-6 items-center justify-center rounded border border-border bg-muted px-1.5 py-0.5 text-xs font-medium text-muted-foreground">
												{k}
											</kbd>
										</Fragment>
									))}
								</dd>
							</div>
						))}
					</dl>
				</DialogContent>
			</Dialog>
		</>
	);
}
