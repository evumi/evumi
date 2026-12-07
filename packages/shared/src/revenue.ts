import { HttpError, object } from "./index";

export const COMMON_CURRENCIES = [
	"USD",
	"EUR",
	"CNY",
	"GBP",
	"JPY",
	"CAD",
	"AUD",
	"CHF",
	"HKD",
	"SGD",
	"KRW",
	"INR",
	"BRL",
	"TWD",
] as const;

const FALLBACK_ISO_CURRENCIES = [
	"AED", "AFN", "ALL", "AMD", "ANG", "AOA", "ARS", "AUD", "AWG", "AZN",
	"BAM", "BBD", "BDT", "BGN", "BHD", "BIF", "BMD", "BND", "BOB", "BRL",
	"BSD", "BTN", "BWP", "BYN", "BZD", "CAD", "CDF", "CHF", "CLP", "CNY",
	"COP", "CRC", "CUP", "CVE", "CZK", "DJF", "DKK", "DOP", "DZD", "EGP",
	"ERN", "ETB", "EUR", "FJD", "FKP", "GBP", "GEL", "GHS", "GIP", "GMD",
	"GNF", "GTQ", "GYD", "HKD", "HNL", "HTG", "HUF", "IDR", "ILS", "INR",
	"IQD", "IRR", "ISK", "JMD", "JOD", "JPY", "KES", "KGS", "KHR", "KMF",
	"KPW", "KRW", "KWD", "KYD", "KZT", "LAK", "LBP", "LKR", "LRD", "LSL",
	"LYD", "MAD", "MDL", "MGA", "MKD", "MMK", "MNT", "MOP", "MRU", "MUR",
	"MVR", "MWK", "MXN", "MYR", "MZN", "NAD", "NGN", "NIO", "NOK", "NPR",
	"NZD", "OMR", "PAB", "PEN", "PGK", "PHP", "PKR", "PLN", "PYG", "QAR",
	"RON", "RSD", "RUB", "RWF", "SAR", "SBD", "SCR", "SDG", "SEK", "SGD",
	"SHP", "SLE", "SOS", "SRD", "SSP", "STN", "SVC", "SYP", "SZL", "THB",
	"TJS", "TMT", "TND", "TOP", "TRY", "TTD", "TWD", "TZS", "UAH", "UGX",
	"USD", "UYU", "UZS", "VED", "VES", "VND", "VUV", "WST", "XAF", "XCD",
	"XOF", "XPF", "YER", "ZAR", "ZMW", "ZWL",
];

let cachedIsoCurrencies: Set<string> | undefined;

function isoCurrencies(): Set<string> {
	if (cachedIsoCurrencies) return cachedIsoCurrencies;
	const set = new Set<string>(FALLBACK_ISO_CURRENCIES);
	const supported = (
		Intl as unknown as { supportedValuesOf?: (key: string) => string[] }
	).supportedValuesOf;
	if (typeof supported === "function") {
		try {
			for (const code of supported("currency")) {
				const upper = code.toUpperCase();
				if (/^[A-Z]{3}$/.test(upper)) set.add(upper);
			}
		} catch {
			// Fall back to built-in ISO 4217 list.
		}
	}
	cachedIsoCurrencies = set;
	return set;
}

export function isIsoCurrency(value: string): boolean {
	return /^[A-Z]{3}$/.test(value) && isoCurrencies().has(value);
}

export function validCurrency(value: unknown, label = "currency"): string {
	if (typeof value !== "string")
		throw new HttpError(400, `Invalid ${label}; expected a 3-letter ISO 4217 currency code`);
	const code = value.trim().toUpperCase();
	if (!isIsoCurrency(code))
		throw new HttpError(400, `Invalid ${label}; expected a 3-letter ISO 4217 currency code`);
	return code;
}

export function validOptionalCurrency(
	value: unknown,
	label = "currency",
): string | undefined {
	if (value === undefined || value === null) return undefined;
	if (typeof value === "string" && !value.trim()) return undefined;
	return validCurrency(value, label);
}

export function validExchangeRates(
	raw: unknown,
	reportingCurrency?: string,
): Record<string, number> {
	const input = object(raw);
	const entries = Object.entries(input);
	if (entries.length > 50)
		throw new HttpError(400, "At most 50 exchange rates are supported");
	const normalized: [string, number][] = [];
	const seen = new Set<string>();
	for (const [rawCode, rawRate] of entries) {
		const code = validCurrency(rawCode, "exchange rate currency");
		if (seen.has(code))
			throw new HttpError(400, `Duplicate exchange rate for ${code}`);
		seen.add(code);
		if (
			typeof rawRate !== "number" ||
			!Number.isFinite(rawRate) ||
			rawRate < 1e-8 ||
			rawRate > 1e9
		)
			throw new HttpError(400, `Invalid exchange rate for ${code}`);
		if (reportingCurrency && code === reportingCurrency) {
			if (rawRate !== 1)
				throw new HttpError(
					400,
					`Exchange rate for reporting currency ${code} must be 1`,
				);
			continue;
		}
		normalized.push([code, rawRate]);
	}
	normalized.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
	return Object.fromEntries(normalized);
}

export type RevenueMetricValue = {
	value: number;
	currency: string;
};

export type RevenueCurrencyTotal = {
	currency: string;
	total: number;
	average: number;
	conversions: number;
};

export type ReportingRevenueTotal = {
	currency: string;
	total: number;
	average: number;
};

export type RevenueConfig = {
	reportingCurrency?: string;
	exchangeRates?: Record<string, number>;
};

export type RevenueCurrencyBucket = {
	currency: string;
	totalMilliunits: bigint;
	conversions: number;
};

const RATE_DECIMALS = 8;
const RATE_SCALE = 100_000_000n;

/** Half-away-from-zero integer division for exact decimal rounding. */
export function divideAndRoundBigInt(
	numerator: bigint,
	denominator: bigint,
): bigint {
	if (denominator === 0n) return 0n;
	const negative = (numerator < 0n) !== (denominator < 0n);
	const absNum = numerator < 0n ? -numerator : numerator;
	const absDen = denominator < 0n ? -denominator : denominator;
	const q = (absNum * 2n + absDen) / (absDen * 2n);
	return negative ? -q : q;
}

/** Parse a decimal value into exact integer milliunits (10^-3), matching DECIMAL(18,3). */
export function parseDecimalToMilliunits(
	value: string | number | bigint | null | undefined,
): bigint | null {
	if (value === null || value === undefined) return null;
	if (typeof value === "bigint") return value * 1000n;
	let text: string;
	if (typeof value === "number") {
		if (!Number.isFinite(value)) return null;
		text = value.toFixed(6);
	} else {
		text = value.trim();
	}
	const match = /^([+-])?(\d+)(?:\.(\d+))?$/.exec(text);
	if (!match) return null;
	const negative = match[1] === "-";
	const intPart = BigInt(match[2]!);
	const fracRaw = match[3] || "";
	let fracMilli: bigint;
	if (fracRaw.length <= 3) {
		fracMilli = BigInt(fracRaw.padEnd(3, "0"));
	} else {
		const head = BigInt(fracRaw.slice(0, 3));
		const nextDigit = Number(fracRaw[3]);
		fracMilli = nextDigit >= 5 ? head + 1n : head;
	}
	const total = intPart * 1000n + fracMilli;
	return negative ? -total : total;
}

function parseRateToScaled(rate: number): bigint {
	const text = rate.toFixed(RATE_DECIMALS);
	const [intPart, fracPart = ""] = text.split(".");
	return BigInt(intPart!) * RATE_SCALE + BigInt(fracPart.padEnd(RATE_DECIMALS, "0"));
}

export function convertMilliunits(milli: bigint, rate: number): bigint {
	return divideAndRoundBigInt(milli * parseRateToScaled(rate), RATE_SCALE);
}

function formatScaledBigInt(value: bigint, decimals: number): number {
	const negative = value < 0n;
	const abs = negative ? -value : value;
	if (decimals === 0) {
		const n = Number(negative ? -abs : abs);
		if (!Number.isFinite(n)) throw new HttpError(422, "Revenue exceeds numeric display precision");
		return n;
	}
	const factor = 10n ** BigInt(decimals);
	const whole = abs / factor;
	const frac = (abs % factor).toString().padStart(decimals, "0");
	const n = Number(`${negative ? "-" : ""}${whole}.${frac}`);
	if (!Number.isFinite(n)) throw new HttpError(422, "Revenue exceeds numeric display precision");
	return n;
}

export function milliunitsToNumber(
	milli: bigint,
	decimals: 0 | 2 | 3 = 3,
): number {
	if (decimals === 3) return formatScaledBigInt(milli, 3);
	if (decimals === 2) return formatScaledBigInt(divideAndRoundBigInt(milli, 10n), 2);
	return formatScaledBigInt(divideAndRoundBigInt(milli, 1000n), 0);
}

export function divideAndRoundMilliunits(
	milli: bigint,
	divisor: bigint,
	decimals: 2 | 3 = 2,
): number {
	if (divisor === 0n) return 0;
	if (decimals === 2)
		return formatScaledBigInt(divideAndRoundBigInt(milli, divisor * 10n), 2);
	return formatScaledBigInt(divideAndRoundBigInt(milli, divisor), 3);
}

/**
 * Aggregate per-currency revenue buckets without ever summing different currencies.
 * Only computes `reportingRevenue` when a reporting currency is configured and every
 * bucket is either in that currency or has a valid positive fixed exchange rate.
 */
export function aggregateRevenueBuckets(
	buckets: RevenueCurrencyBucket[],
	config?: RevenueConfig,
): {
	revenue: RevenueCurrencyTotal[];
	reportingRevenue?: ReportingRevenueTotal;
	reportingTotalMilliunits?: bigint;
	totalConversions: number;
} {
	const merged = new Map<string, { totalMilliunits: bigint; conversions: number }>();
	for (const bucket of buckets) {
		if (!bucket.conversions) continue;
		const currency = bucket.currency.trim().toUpperCase();
		if (!/^[A-Z]{3}$/.test(currency)) continue;
		const prev = merged.get(currency);
		if (prev) {
			prev.totalMilliunits += bucket.totalMilliunits;
			prev.conversions += bucket.conversions;
		} else {
			merged.set(currency, {
				totalMilliunits: bucket.totalMilliunits,
				conversions: bucket.conversions,
			});
		}
	}
	const sorted = [...merged.entries()].sort(([a], [b]) =>
		a < b ? -1 : a > b ? 1 : 0,
	);
	const revenue: RevenueCurrencyTotal[] = sorted.map(
		([currency, { totalMilliunits, conversions }]) => ({
			currency,
			total: milliunitsToNumber(totalMilliunits, 3),
			average: divideAndRoundMilliunits(totalMilliunits, BigInt(conversions), 2),
			conversions,
		}),
	);
	const totalConversions = sorted.reduce((acc, [, v]) => acc + v.conversions, 0);
	const reportingCurrency = config?.reportingCurrency
		? config.reportingCurrency.trim().toUpperCase()
		: undefined;
	if (!reportingCurrency || !sorted.length) {
		return { revenue, totalConversions };
	}
	const rates = config?.exchangeRates || {};
	let reportingTotalMilliunits = 0n;
	for (const [currency, { totalMilliunits }] of sorted) {
		if (currency === reportingCurrency) {
			reportingTotalMilliunits += totalMilliunits;
			continue;
		}
		const rate = rates[currency];
		if (
			typeof rate !== "number" ||
			!Number.isFinite(rate) ||
			rate < 1e-8 ||
			rate > 1e9
		) {
			// Mixed or unmapped currency without a configured rate: never guess or drop.
			return { revenue, totalConversions };
		}
		reportingTotalMilliunits += convertMilliunits(totalMilliunits, rate);
	}
	return {
		revenue,
		reportingRevenue: {
			currency: reportingCurrency,
			total: milliunitsToNumber(reportingTotalMilliunits, 2),
			average: divideAndRoundMilliunits(
				reportingTotalMilliunits,
				BigInt(totalConversions),
				2,
			),
		},
		reportingTotalMilliunits,
		totalConversions,
	};
}

export function formatCurrencyAmount(
	value: number,
	currency: string,
	locale = "en",
): string {
	const code = currency.trim().toUpperCase();
	try {
		return new Intl.NumberFormat(locale, {
			style: "currency",
			currency: code,
			minimumFractionDigits: undefined,
		}).format(value);
	} catch {
		return `${code} ${value.toFixed(2)}`;
	}
}
