import * as m from "@evumi/i18n/messages";
import { Minus, Plus, RotateCcw } from "lucide-react";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { geoNaturalEarth1, geoPath, type GeoPermissibleObjects } from "d3-geo";
import world from "../data/world.json";
type Country = GeoPermissibleObjects & {
	properties: { code: string; name: string };
};
const countries = world.features as unknown as Country[];
const WIDTH = 1000, HEIGHT = 520, MAX_ZOOM = 8;
type View = { k: number; x: number; y: number };
const clamp = ({ k, x, y }: View): View => {
	const zoom = Math.max(1, Math.min(MAX_ZOOM, k));
	// Keep the map covering the frame: no panning past its edges.
	return { k: zoom, x: Math.min(0, Math.max(WIDTH * (1 - zoom), x)), y: Math.min(0, Math.max(HEIGHT * (1 - zoom), y)) };
};

const WorldMapPaths = memo(function WorldMapPaths({
	shapes,
	counts,
	maximum,
	visitorsLabel,
	onHover,
	onSelect,
	onKeySelect,
}: {
	shapes: { f: Country; d: string }[];
	counts: Map<string, number | null>;
	maximum: number;
	visitorsLabel: string;
	onHover: (country: Country | null) => void;
	onSelect: (code: string) => void;
	onKeySelect: (code: string) => void;
}) {
	return (
		<>
			{shapes.map(({ f, d }) => {
				const code = f.properties.code, count = counts.get(code), active = count != null;
				return (
					<path
						key={code + f.properties.name}
						d={d}
						fill={active ? `color-mix(in srgb, var(--views-1) ${Math.round(25 + (75 * (count ?? 0)) / maximum)}%, var(--map-empty))` : "var(--map-empty)"}
						stroke="var(--card)"
						strokeWidth={0.6}
						vectorEffect="non-scaling-stroke"
						tabIndex={active ? 0 : undefined}
						role={active ? "button" : undefined}
						aria-label={active ? `${f.properties.name} · ${count} ${visitorsLabel}` : undefined}
						className={active ? "cursor-pointer outline-none hover:opacity-75 focus-visible:opacity-75" : undefined}
						onMouseEnter={() => onHover(f)}
						onMouseLeave={() => onHover(null)}
						onFocus={() => onHover(f)}
						onBlur={() => onHover(null)}
						onClick={() => onSelect(code)}
						onKeyDown={(e) => { if (active && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); onKeySelect(code); } }}
					/>
				);
			})}
		</>
	);
});

/** Country choropleth. Buttons, pinch or Ctrl/⌘+wheel zoom; drag pans when zoomed; countries filter on click. */
export function WorldMap({
	rows,
	onCountry,
}: {
	rows: { name: string; visitors: number | null }[];
	onCountry?: (code: string) => void;
}) {
	const [hover, setHover] = useState<Country | null>(null);
	const [view, setView] = useState<View>({ k: 1, x: 0, y: 0 });
	const svg = useRef<SVGSVGElement>(null);
	const drag = useRef({ pointers: new Map<number, { x: number; y: number }>(), moved: 0 });
	const { known, maximum, counts } = useMemo(() => {
		const filtered = rows.filter((r) => /^[A-Z]{2}$/.test(r.name));
		let max = 1;
		const map = new Map<string, number | null>();
		for (const r of filtered) {
			if ((r.visitors ?? 0) > max) max = r.visitors ?? 0;
			map.set(r.name, r.visitors);
		}
		return { known: filtered, maximum: max, counts: map };
	}, [rows]);
	const shapes = useMemo(() => {
		const path = geoPath(geoNaturalEarth1().fitExtent([[4, 4], [WIDTH - 4, HEIGHT - 4]], world as unknown as GeoPermissibleObjects));
		return countries.map((f) => ({ f, d: path(f) || "" }));
	}, []);
	// Client point → SVG units, so zoom stays anchored under the cursor or pinch centre.
	const local = (clientX: number, clientY: number) => {
		const rect = svg.current!.getBoundingClientRect();
		return { x: ((clientX - rect.left) / rect.width) * WIDTH, y: ((clientY - rect.top) / rect.height) * HEIGHT };
	};
	const zoomAt = (factor: number, at = { x: WIDTH / 2, y: HEIGHT / 2 }) =>
		setView((v) => {
			const k = Math.max(1, Math.min(MAX_ZOOM, v.k * factor)), scale = k / v.k;
			return clamp({ k, x: at.x - (at.x - v.x) * scale, y: at.y - (at.y - v.y) * scale });
		});
	useEffect(() => {
		const element = svg.current!;
		// Plain wheel scrolls the page; trackpad pinch arrives as Ctrl+wheel.
		const wheel = (e: WheelEvent) => {
			if (!e.ctrlKey && !e.metaKey) return;
			e.preventDefault();
			zoomAt(Math.exp(-e.deltaY / 300), local(e.clientX, e.clientY));
		};
		element.addEventListener("wheel", wheel, { passive: false });
		return () => element.removeEventListener("wheel", wheel);
	}, []);
	const onPointerDown = (e: React.PointerEvent<SVGSVGElement>) => {
		drag.current.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
		drag.current.moved = 0;
	};
	const onPointerMove = (e: React.PointerEvent<SVGSVGElement>) => {
		const { pointers } = drag.current, previous = pointers.get(e.pointerId);
		if (!previous) return;
		if (pointers.size === 2) {
			const [a, b] = [...pointers.values()], before = Math.hypot(a!.x - b!.x, a!.y - b!.y);
			pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
			const [c, d] = [...pointers.values()], after = Math.hypot(c!.x - d!.x, c!.y - d!.y);
			if (before > 0) zoomAt(after / before, local((c!.x + d!.x) / 2, (c!.y + d!.y) / 2));
			drag.current.moved += 10;
			return;
		}
		const rect = svg.current!.getBoundingClientRect(), dx = ((e.clientX - previous.x) / rect.width) * WIDTH, dy = ((e.clientY - previous.y) / rect.height) * HEIGHT;
		drag.current.moved += Math.abs(dx) + Math.abs(dy);
		pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
		// Capture only once a real drag starts, so a plain click still reaches the country.
		if (drag.current.moved > 4 && !e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.setPointerCapture(e.pointerId);
		setView((v) => (v.k > 1 ? clamp({ ...v, x: v.x + dx, y: v.y + dy }) : v));
	};
	const onPointerUp = (e: React.PointerEvent<SVGSVGElement>) => { drag.current.pointers.delete(e.pointerId); };
	const onCountryRef = useRef(onCountry);
	onCountryRef.current = onCountry;
	const select = useCallback((code: string) => {
		if (drag.current.moved > 4) return;
		if (counts.has(code)) onCountryRef.current?.(code);
	}, [counts]);
	const keySelect = useCallback((code: string) => {
		onCountryRef.current?.(code);
	}, []);
	const visitorsLabel = m.visitors_b3cb4d();
	return (
		<div className="relative min-w-0">
			<svg
				ref={svg}
				viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
				role="group"
				aria-label={m.visitor_countries_map_860407()}
				aria-describedby="world-map-hint"
				className={`block w-full select-none ${view.k > 1 ? "cursor-grab active:cursor-grabbing" : ""}`}
				style={{ touchAction: view.k > 1 ? "none" : "pan-y" }}
				onPointerDown={onPointerDown}
				onPointerMove={onPointerMove}
				onPointerUp={onPointerUp}
				onPointerCancel={onPointerUp}
			>
				<g transform={`translate(${view.x} ${view.y}) scale(${view.k})`}>
					<WorldMapPaths
						shapes={shapes}
						counts={counts}
						maximum={maximum}
						visitorsLabel={visitorsLabel}
						onHover={setHover}
						onSelect={select}
						onKeySelect={keySelect}
					/>
				</g>
			</svg>
			<div className="absolute bottom-6 right-1 flex flex-col overflow-hidden rounded-md border border-border bg-card shadow-sm">
				{([[m.map_zoom_in(), Plus, () => zoomAt(1.5)], [m.map_zoom_out(), Minus, () => zoomAt(1 / 1.5)], [m.map_reset_view(), RotateCcw, () => setView({ k: 1, x: 0, y: 0 })]] as const).map(([label, Icon, action]) => (
					<button key={label} type="button" aria-label={label} title={label} onClick={action} className="grid size-8 place-items-center text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring [@media(pointer:coarse)]:size-11 [&+&]:border-t [&+&]:border-border">
						<Icon className="size-4" />
					</button>
				))}
			</div>
			<p id="world-map-hint" className="sr-only">{m.map_zoom_hint()}</p>
			{hover && (
				<div className="pointer-events-none absolute left-3 top-2 rounded border border-border bg-popover px-2 py-1 text-xs text-popover-foreground shadow-sm">
					{hover.properties.name} · {counts.get(hover.properties.code) ?? "—"} {visitorsLabel}
				</div>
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
