import * as m from "@evumi/i18n/messages";
import { useMemo, useState } from "react";
import { defineChart } from "@tanstack/charts";
import { geoShape } from "@tanstack/charts/geo";
import { Chart } from "@tanstack/charts/react";
import { geoNaturalEarth1, type GeoPermissibleObjects } from "d3-geo";
import world from "../data/world.json";
type Country = GeoPermissibleObjects & {
	properties: { code: string; name: string };
};
const countries = world.features as unknown as Country[];
export function WorldMap({
	rows,
	onCountry,
}: {
	rows: { name: string; visitors: number | null }[];
	onCountry?: (code: string) => void;
}) {
	const [hover, setHover] = useState<Country | null>(null);
	const known = rows.filter((r) => /^[A-Z]{2}$/.test(r.name)),
		maximum = Math.max(1, ...known.map((r) => r.visitors ?? 0));
	const definition = useMemo(() => {
		const counts = new Map(known.map((r) => [r.name, r.visitors]));
		return defineChart({
			marks: [
				geoShape(countries, {
					projection: { type: geoNaturalEarth1, fit: "data", inset: 4 },
					key: (f) => f.properties.code + f.properties.name,
					fill: (f) => {
						const count = counts.get(f.properties.code);
						return count == null
							? "var(--map-empty)"
							: `color-mix(in srgb, var(--views-1) ${Math.round(25 + (75 * count) / maximum)}%, var(--map-empty))`;
					},
					stroke: "var(--card)",
					strokeWidth: 0.6,
				}),
			],
			scales: { x: null, y: null },
			margin: 0,
		});
	}, [rows]);
	return (
		<div className="relative min-w-0">
			<Chart
				definition={definition}
				initialWidth={500}
				height={310}
				ariaLabel={m.visitor_countries_map_860407()}
				onFocusChange={(point) => setHover(point?.datum || null)}
				onSelect={(point) => {
					const code = point?.datum.properties.code;
					if (code && /^[A-Z]{2}$/.test(code)) onCountry?.(code);
				}}
			/>
			{hover && (
				<div className="absolute left-3 top-2 rounded bg-popover px-2 py-1 text-xs text-popover-foreground">
					{hover.properties.name} ·{" "}
					{rows.find((r) => r.name === hover.properties.code)?.visitors ?? "—"}{" "}
					{m.visitors_b3cb4d()}</div>
			)}
			{!known.length && (
				<p className="mt-3 text-center text-xs text-muted-foreground">
					{m.no_geolocated_country_data_received_7076cf()}</p>
			)}
			<p className="mt-2 text-right text-[10px] text-muted-foreground">
				Natural Earth · <a href="https://db-ip.com" target="_blank" rel="noreferrer">IP Geolocation by DB-IP</a>
			</p>
		</div>
	);
}
