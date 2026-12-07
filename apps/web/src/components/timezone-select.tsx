import * as m from "@evumi/i18n/messages";
import { useMemo } from "react";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@evumi/ui/components/select";

const commonTimezones = [
	"UTC",
	"Asia/Shanghai",
	"Asia/Hong_Kong",
	"Asia/Tokyo",
	"Asia/Singapore",
	"America/New_York",
	"America/Los_Angeles",
	"Europe/London",
];

export function detectBrowserTimezone(): string {
	try {
		return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
	} catch {
		return "UTC";
	}
}

export function TimezoneSelect({
	id = "site-timezone",
	value,
	onChange,
	disabled,
}: {
	id?: string;
	value: string;
	onChange: (v: string) => void;
	disabled?: boolean;
}) {
	const zones = useMemo(() => {
		const supported =
			typeof Intl.supportedValuesOf === "function"
				? Intl.supportedValuesOf("timeZone")
				: [];
		return [
			...new Set([...commonTimezones, ...(value ? [value] : []), ...supported]),
		];
	}, [value]);

	return (
		<Select value={value} onValueChange={onChange} disabled={disabled}>
			<SelectTrigger
				id={id}
				aria-label={m.report_timezone_f23415()}
				className="h-11"
			>
				<SelectValue />
			</SelectTrigger>
			<SelectContent>
				{zones.map((zone) => (
					<SelectItem key={zone} value={zone}>
						{zone}
					</SelectItem>
				))}
			</SelectContent>
		</Select>
	);
}
