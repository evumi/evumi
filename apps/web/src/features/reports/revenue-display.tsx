import {
	formatCurrencyAmount,
	type ReportingRevenueTotal,
	type RevenueCurrencyTotal,
	type RevenueMetricValue,
} from "@evumi/shared";
import { getLocale } from "@evumi/i18n";
import * as m from "@evumi/i18n/messages";

export function formatRevenueText(
	value: number,
	currency: string,
	locale?: "en" | "zh-CN",
): string {
	return formatCurrencyAmount(value, currency, locale ?? getLocale());
}

/**
 * Compact, currency-safe revenue cell/inline display.
 * Never sums different currencies: shows the converted reporting total when configured,
 * a single formatted amount for single-currency rows, or stacked/pill currency breakdown
 * with full hover title when multiple unmapped currencies are present.
 */
export function RevenueValue({
	revenue,
	reportingRevenue,
	metric = "total",
	locale,
}: {
	revenue?: RevenueCurrencyTotal[];
	reportingRevenue?: ReportingRevenueTotal;
	metric?: "total" | "average";
	locale?: "en" | "zh-CN";
}) {
	const loc = locale ?? getLocale();
	if (reportingRevenue) {
		const primary = formatRevenueText(reportingRevenue[metric], reportingRevenue.currency, loc);
		const breakdown =
			revenue && revenue.length > 0
				? revenue
						.map((entry) => formatRevenueText(entry[metric], entry.currency, loc))
						.join(" + ")
				: undefined;
		const title =
			breakdown && (revenue!.length > 1 || revenue![0]?.currency !== reportingRevenue.currency)
				? `${primary} (${breakdown})`
				: primary;
		return (
			<span
				className="inline-block whitespace-nowrap tabular-nums"
				title={title}
				aria-label={title}
			>
				{primary}
			</span>
		);
	}
	if (!revenue?.length) {
		return <span className="text-muted-foreground">—</span>;
	}
	if (revenue.length === 1) {
		const item = revenue[0]!;
		const text = formatRevenueText(item[metric], item.currency, loc);
		const title =
			metric === "total"
				? `${text} · ${m.revenue_conversions_count({ count: item.conversions }, { locale })}`
				: text;
		return (
			<span
				className="inline-block whitespace-nowrap tabular-nums"
				title={title}
				aria-label={title}
			>
				{text}
			</span>
		);
	}
	const fullTitle = revenue
		.map((item) => formatRevenueText(item[metric], item.currency, loc))
		.join(" · ");
	const visible = revenue.slice(0, 2);
	const remaining = revenue.length - visible.length;
	return (
		<span
			className="inline-flex flex-wrap items-center justify-end gap-1 tabular-nums"
			title={fullTitle}
			aria-label={fullTitle}
		>
			{visible.map((item) => (
				<span
					key={item.currency}
					className="inline-block whitespace-nowrap rounded bg-muted px-1.5 py-0.5 text-xs"
				>
					{formatRevenueText(item[metric], item.currency, loc)}
				</span>
			))}
			{remaining > 0 && (
				<span className="whitespace-nowrap text-xs text-muted-foreground">
					{m.revenue_multi_currency_more({ count: remaining }, { locale })}
				</span>
			)}
		</span>
	);
}

/** Compact currency-safe display for per-visitor / derived metrics (e.g. funnel RPV). */
export function RevenueMetricList({
	values,
	reportingValue,
	locale,
}: {
	values?: RevenueMetricValue[];
	reportingValue?: RevenueMetricValue;
	locale?: "en" | "zh-CN";
}) {
	const loc = locale ?? getLocale();
	if (reportingValue) {
		const primary = formatRevenueText(reportingValue.value, reportingValue.currency, loc);
		const breakdown =
			values && values.length > 0
				? values
						.map((entry) => formatRevenueText(entry.value, entry.currency, loc))
						.join(" + ")
				: undefined;
		const title =
			breakdown && (values!.length > 1 || values![0]?.currency !== reportingValue.currency)
				? `${primary} (${breakdown})`
				: primary;
		return (
			<span
				className="inline-block whitespace-nowrap tabular-nums"
				title={title}
				aria-label={title}
			>
				{primary}
			</span>
		);
	}
	if (!values?.length) {
		return <span className="text-muted-foreground">—</span>;
	}
	if (values.length === 1) {
		const item = values[0]!;
		const text = formatRevenueText(item.value, item.currency, loc);
		return (
			<span
				className="inline-block whitespace-nowrap tabular-nums"
				title={text}
				aria-label={text}
			>
				{text}
			</span>
		);
	}
	const fullTitle = values
		.map((item) => formatRevenueText(item.value, item.currency, loc))
		.join(" · ");
	const visible = values.slice(0, 2);
	const remaining = values.length - visible.length;
	return (
		<span
			className="inline-flex flex-wrap items-center justify-end gap-1 tabular-nums"
			title={fullTitle}
			aria-label={fullTitle}
		>
			{visible.map((item) => (
				<span
					key={item.currency}
					className="inline-block whitespace-nowrap rounded bg-muted px-1.5 py-0.5 text-xs"
				>
					{formatRevenueText(item.value, item.currency, loc)}
				</span>
			))}
			{remaining > 0 && (
				<span className="whitespace-nowrap text-xs text-muted-foreground">
					{m.revenue_multi_currency_more({ count: remaining }, { locale })}
				</span>
			)}
		</span>
	);
}
