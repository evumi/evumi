import * as m from "@evumi/i18n/messages";
import { Minus, Plus, RotateCcw } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import countryCentroids from "../data/country-centroids.json";
import dots from "../data/globe-dots.json";

/** A located group (city or country) with a visitor count; coordinates are approximate. */
export type GlobeLocation = { key: string; label: string; longitude: number; latitude: number; visitors: number };
type View = { lon: number; lat: number; zoom: number };

const MIN_ZOOM = 1, MAX_ZOOM = 6, SPIN = 4; // degrees per second while idle
const radians = Math.PI / 180;
const clampLat = (lat: number) => Math.max(-80, Math.min(80, lat));
const clampZoom = (zoom: number) => Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, zoom));
const unit = (lon: number, lat: number) => [Math.cos(lat * radians) * Math.cos(lon * radians), Math.cos(lat * radians) * Math.sin(lon * radians), Math.sin(lat * radians)] as const;
const landCount = dots.length / 2;
const landX = new Float32Array(landCount);
const landY = new Float32Array(landCount);
const landZ = new Float32Array(landCount);
for (let i = 0; i < landCount; i++) {
	const [ux, uy, uz] = unit(dots[2 * i]!, dots[2 * i + 1]!);
	landX[i] = ux;
	landY[i] = uy;
	landZ[i] = uz;
}
const ALPHA_BANDS = 8;
const bandX = Array.from({ length: ALPHA_BANDS }, () => new Float32Array(landCount));
const bandY = Array.from({ length: ALPHA_BANDS }, () => new Float32Array(landCount));
const bandLen = new Int32Array(ALPHA_BANDS);

const centroids = countryCentroids as unknown as Record<string, [number, number]>;
/** Approximate country position for country-level bubbles; undefined for unknown codes. */
export function countryCentroid(code: string): [number, number] | undefined {
	return centroids[code];
}

/** Resolve theme tokens (including color-mix) to colors the canvas understands. */
function themeColors(element: HTMLElement) {
	const probe = document.createElement("span");
	element.appendChild(probe);
	const read = (value: string) => { probe.style.color = value; return getComputedStyle(probe).color; };
	const colors = {
		land: read("color-mix(in srgb, var(--views-1) 62%, var(--card))"),
		bubble: read("var(--views-1)"),
		center: read("var(--card)"),
		edge: read("color-mix(in srgb, var(--muted-foreground) 14%, var(--card))"),
		glow: read("color-mix(in srgb, var(--views-1) 22%, transparent)"),
		ring: read("var(--foreground)"),
	};
	probe.remove();
	return colors;
}

/**
 * Cloudflare-style dotted globe. Drag to rotate, pinch/Ctrl+wheel/buttons to zoom; the list beside
 * it turns the globe to a location. Compact markers grow slowly with visitors; positions are approximate.
 */
export function GlobeMap({ locations, onSelect }: { locations: GlobeLocation[]; onSelect?: (location: GlobeLocation) => void }) {
	const wrap = useRef<HTMLDivElement>(null), canvas = useRef<HTMLCanvasElement>(null);
	const sorted = useMemo(() => [...locations].filter((l) => l.visitors > 0).sort((a, b) => b.visitors - a.visitors), [locations]);
	const markersData = useMemo(
		() =>
			sorted.map((location) => {
				const [ux, uy, uz] = unit(location.longitude, location.latitude);
				return {
					location,
					ux,
					uy,
					uz,
					// CSS-pixel radius stays compact at every zoom, even for the busiest location.
					r: Math.min(5.5, 3 + 0.4 * Math.log2(location.visitors)),
				};
			}),
		[sorted],
	);
	const markersRef = useRef(markersData);
	markersRef.current = markersData;
	const top = sorted[0];
	const view = useRef<View>({ lon: top ? top.longitude : 10, lat: top ? clampLat(top.latitude * 0.6) : 20, zoom: 1 });
	const [active, setActive] = useState<string | null>(null);
	const [tip, setTip] = useState<{ x: number; y: number; location: GlobeLocation } | null>(null);
	const state = useRef({ size: 0, dragging: false, idleUntil: 0, tween: null as null | { from: View; to: View; start: number }, frame: 0, last: 0, resume: undefined as ReturnType<typeof setTimeout> | undefined });
	const draw = useRef<() => void>(() => {});
	const request = () => { if (!state.current.frame) state.current.frame = requestAnimationFrame(tick); };
	function tick(now: number) {
		const s = state.current;
		s.frame = 0;
		const elapsed = s.last ? Math.min(100, now - s.last) : 0;
		s.last = now;
		let moving = false;
		if (!s.dragging && document.hidden) {
			s.last = 0;
			return;
		}
		if (s.tween) {
			const t = Math.min(1, (now - s.tween.start) / 700), ease = 1 - (1 - t) ** 3, { from, to } = s.tween;
			const dLon = ((to.lon - from.lon + 540) % 360) - 180;
			view.current = { lon: from.lon + dLon * ease, lat: from.lat + (to.lat - from.lat) * ease, zoom: from.zoom + (to.zoom - from.zoom) * ease };
			if (t >= 1) s.tween = null;
			moving = true;
		} else if (!s.dragging && now > s.idleUntil && !matchMedia("(prefers-reduced-motion: reduce)").matches) {
			view.current = { ...view.current, lon: view.current.lon - (SPIN * elapsed) / 1000 };
			moving = true;
		}
		draw.current();
		if (moving) request();
		else {
			s.last = 0;
			// Frames stop during the pause after an interaction, so schedule the one that resumes the rotation.
			clearTimeout(s.resume);
			if (!s.dragging && now <= s.idleUntil && !matchMedia("(prefers-reduced-motion: reduce)").matches) s.resume = setTimeout(request, s.idleUntil - now + 1);
		}
	}
	const pause = (ms = 5000) => { state.current.idleUntil = performance.now() + ms; };
	const bubbles = () => {
		const { size } = state.current, v = view.current;
		if (!size) return [];
		const radius = (size / 2 - 12) * v.zoom, c = size / 2;
		const lonRad = v.lon * radians, latRad = v.lat * radians;
		const sinL = Math.sin(lonRad), cosL = Math.cos(lonRad);
		const sinP = Math.sin(latRad), cosP = Math.cos(latRad);
		const fx = cosL * cosP, fy = sinL * cosP, fz = sinP;
		const sx = -sinL, sy = cosL;
		const yx = -cosL * sinP, yy = -sinL * sinP, yz = cosP;
		const projected: { location: GlobeLocation; x: number; y: number; r: number }[] = [];
		for (const item of markersRef.current) {
			if (item.ux * fx + item.uy * fy + item.uz * fz <= 0.02) continue;
			projected.push({
				location: item.location,
				x: c + radius * (item.ux * sx + item.uy * sy),
				y: c - radius * (item.ux * yx + item.uy * yy + item.uz * yz),
				r: item.r,
			});
		}
		return projected;
	};

	useEffect(() => {
		const element = canvas.current!, container = wrap.current!;
		let colors = themeColors(container);
		draw.current = () => {
			const { size } = state.current, context = element.getContext("2d");
			if (!context || !size) return;
			const ratio = devicePixelRatio || 1, v = view.current, radius = (size / 2 - 12) * v.zoom, c = size / 2;
			context.setTransform(ratio, 0, 0, ratio, 0, 0);
			context.clearRect(0, 0, size, size);
			context.save();
			context.shadowColor = colors.glow;
			context.shadowBlur = 24;
			const shade = context.createRadialGradient(c - radius * 0.35, c - radius * 0.4, radius * 0.1, c, c, radius);
			shade.addColorStop(0, colors.center);
			shade.addColorStop(1, colors.edge);
			context.fillStyle = shade;
			context.beginPath();
			context.arc(c, c, radius, 0, 2 * Math.PI);
			context.fill();
			context.restore();
			// Direct 3D orthographic rotation on precomputed unit vectors (zero trig or d3 allocation per dot)
			// plus 8-band alpha batching so each animation frame completes in <1.5 ms instead of ~100 ms.
			const lonRad = v.lon * radians, latRad = v.lat * radians;
			const sinL = Math.sin(lonRad), cosL = Math.cos(lonRad);
			const sinP = Math.sin(latRad), cosP = Math.cos(latRad);
			const fx = cosL * cosP, fy = sinL * cosP, fz = sinP;
			const sx = -sinL, sy = cosL;
			const yx = -cosL * sinP, yy = -sinL * sinP, yz = cosP;
			const dot = Math.max(1.3, Math.min(3.2, radius / 105)), halfDot = dot / 2;
			bandLen.fill(0);
			for (let i = 0; i < landCount; i++) {
				const ux = landX[i]!, uy = landY[i]!, uz = landZ[i]!;
				const facing = ux * fx + uy * fy + uz * fz;
				if (facing <= 0) continue;
				const b = Math.min(ALPHA_BANDS - 1, (facing * ALPHA_BANDS) | 0);
				const idx = bandLen[b]!;
				bandLen[b] = idx + 1;
				bandX[b]![idx] = c + radius * (ux * sx + uy * sy) - halfDot;
				bandY[b]![idx] = c - radius * (ux * yx + uy * yy + uz * yz) - halfDot;
			}
			context.fillStyle = colors.land;
			for (let b = 0; b < ALPHA_BANDS; b++) {
				const len = bandLen[b]!;
				if (!len) continue;
				context.globalAlpha = 0.35 + 0.65 * ((b + 0.5) / ALPHA_BANDS);
				context.beginPath();
				const xs = bandX[b]!, ys = bandY[b]!;
				for (let j = 0; j < len; j++) {
					context.rect(xs[j]!, ys[j]!, dot, dot);
				}
				context.fill();
			}
			context.globalAlpha = 1;
			const markers = bubbles();
			for (const b of markers) {
				context.globalAlpha = 0.8;
				context.fillStyle = colors.bubble;
				context.beginPath();
				context.arc(b.x, b.y, b.r, 0, 2 * Math.PI);
				context.fill();
				context.globalAlpha = 1;
				context.strokeStyle = colors.center;
				context.lineWidth = 1;
				context.stroke();
			}
			// Draw the active ring last so nearby points cannot cover it.
			const highlighted = markers.find((b) => b.location.key === activeRef.current);
			if (highlighted) {
				context.strokeStyle = colors.ring;
				context.lineWidth = 1.25;
				context.beginPath();
				context.arc(highlighted.x, highlighted.y, highlighted.r + 2, 0, 2 * Math.PI);
				context.stroke();
			}
			context.globalAlpha = 1;
		};
		const resize = () => {
			const size = Math.round(container.clientWidth), ratio = devicePixelRatio || 1;
			state.current.size = size;
			element.width = size * ratio;
			element.height = size * ratio;
			element.style.height = `${size}px`;
			draw.current();
		};
		const observer = new ResizeObserver(resize);
		observer.observe(container);
		// Re-read tokens when the theme class changes.
		const theme = new MutationObserver(() => { colors = themeColors(container); draw.current(); });
		theme.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
		const onVis = () => { if (!document.hidden) request(); };
		document.addEventListener("visibilitychange", onVis);
		resize();
		request();
		return () => { document.removeEventListener("visibilitychange", onVis); observer.disconnect(); theme.disconnect(); cancelAnimationFrame(state.current.frame); state.current.frame = 0; clearTimeout(state.current.resume); };
	}, []);

	useEffect(() => { draw.current(); request(); }, [markersData]);

	const activeRef = useRef<string | null>(null);
	activeRef.current = active;
	useEffect(() => { draw.current(); }, [active]);

	const focus = (location: GlobeLocation) => {
		setActive(location.key);
		pause(8000);
		state.current.tween = { from: { ...view.current }, to: { lon: location.longitude, lat: clampLat(location.latitude), zoom: Math.max(view.current.zoom, 1.6) }, start: performance.now() };
		request();
	};
	const zoomBy = (factor: number) => {
		pause();
		state.current.tween = { from: { ...view.current }, to: { ...view.current, zoom: clampZoom(view.current.zoom * factor) }, start: performance.now() };
		request();
	};
	const reset = () => {
		pause(0);
		setActive(null);
		state.current.tween = { from: { ...view.current }, to: { lon: view.current.lon, lat: top ? clampLat(top.latitude * 0.6) : 20, zoom: 1 }, start: performance.now() };
		request();
	};

	// Pointer drag rotates; two pointers pinch-zoom.
	const pointers = useRef(new Map<number, { x: number; y: number }>());
	const onPointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
		e.currentTarget.setPointerCapture(e.pointerId);
		pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
		state.current.dragging = true;
		state.current.tween = null;
		setTip(null);
	};
	const onPointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
		const previous = pointers.current.get(e.pointerId);
		if (!previous) {
			const rect = e.currentTarget.getBoundingClientRect(), x = e.clientX - rect.left, y = e.clientY - rect.top;
			// Keep small points easy to reach without letting one mask its neighbours.
			let nearestDistance = 10 ** 2;
			let hit: ReturnType<typeof bubbles>[number] | undefined;
			for (const b of bubbles()) {
				const distance = (b.x - x) ** 2 + (b.y - y) ** 2;
				if (distance <= nearestDistance) { hit = b; nearestDistance = distance; }
			}
			if (hit) {
				setTip({ x, y, location: hit.location });
				setActive((prev) => (prev === hit.location.key ? prev : hit.location.key));
				pause();
			} else {
				setTip((prev) => (prev ? null : prev));
				setActive((prev) => (prev !== null ? null : prev));
			}
			return;
		}
		if (pointers.current.size === 2) {
			const [a, b] = [...pointers.current.values()], before = Math.hypot(a!.x - b!.x, a!.y - b!.y);
			pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
			const [c, d] = [...pointers.current.values()], after = Math.hypot(c!.x - d!.x, c!.y - d!.y);
			if (before > 0) view.current = { ...view.current, zoom: clampZoom(view.current.zoom * (after / before)) };
		} else {
			const degrees = 180 / Math.PI / ((state.current.size / 2 - 12) * view.current.zoom);
			view.current = { ...view.current, lon: view.current.lon - (e.clientX - previous.x) * degrees, lat: clampLat(view.current.lat + (e.clientY - previous.y) * degrees) };
			pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
		}
		pause();
		draw.current();
	};
	const onPointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
		pointers.current.delete(e.pointerId);
		if (!pointers.current.size) { state.current.dragging = false; pause(); request(); }
	};
	useEffect(() => {
		const element = canvas.current!;
		// Plain wheel scrolls the page; pinch gestures arrive as Ctrl+wheel.
		const wheel = (e: WheelEvent) => {
			if (!e.ctrlKey && !e.metaKey) return;
			e.preventDefault();
			pause();
			view.current = { ...view.current, zoom: clampZoom(view.current.zoom * Math.exp(-e.deltaY / 300)) };
			draw.current();
		};
		element.addEventListener("wheel", wheel, { passive: false });
		return () => element.removeEventListener("wheel", wheel);
	}, []);
	const onKeyDown = (e: React.KeyboardEvent<HTMLCanvasElement>) => {
		const step = 15 / view.current.zoom, v = view.current;
		const next = { ArrowLeft: { ...v, lon: v.lon - step }, ArrowRight: { ...v, lon: v.lon + step }, ArrowUp: { ...v, lat: clampLat(v.lat + step) }, ArrowDown: { ...v, lat: clampLat(v.lat - step) } }[e.key];
		if (next) { e.preventDefault(); pause(8000); state.current.tween = { from: { ...v }, to: next, start: performance.now() }; request(); }
		else if (e.key === "+" || e.key === "=") { e.preventDefault(); zoomBy(1.4); }
		else if (e.key === "-" || e.key === "_") { e.preventDefault(); zoomBy(1 / 1.4); }
		else if (e.key === "0") { e.preventDefault(); reset(); }
	};

	const max = Math.max(1, ...sorted.map((l) => l.visitors));
	return (
		<div className="grid min-w-0 gap-6 md:grid-cols-[minmax(0,1fr)_minmax(12rem,16rem)] md:items-center">
			<div ref={wrap} className="relative mx-auto w-full max-w-[520px]">
				<canvas
					ref={canvas}
					tabIndex={0}
					role="img"
					aria-label={m.globe_label()}
					aria-describedby="globe-hint"
					className="block w-full cursor-grab touch-none rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ring active:cursor-grabbing"
					onPointerDown={onPointerDown}
					onPointerMove={onPointerMove}
					onPointerUp={onPointerUp}
					onPointerCancel={onPointerUp}
					onPointerLeave={() => { if (!pointers.current.size) { setTip(null); setActive(null); } }}
					onKeyDown={onKeyDown}
					onClick={() => { if (tip) onSelect?.(tip.location); }}
				/>
				{tip && (
					<div className="pointer-events-none absolute z-10 -translate-x-1/2 -translate-y-full rounded-md border border-border bg-popover px-2.5 py-1.5 text-xs text-popover-foreground shadow-sm" style={{ left: tip.x, top: tip.y - 10 }}>
						<span className="font-medium">{tip.location.label}</span> · {tip.location.visitors} {m.visitors_b3cb4d()}
					</div>
				)}
				<div className="absolute bottom-1 right-1 flex flex-col overflow-hidden rounded-md border border-border bg-card shadow-sm">
					{([[m.map_zoom_in(), Plus, () => zoomBy(1.4)], [m.map_zoom_out(), Minus, () => zoomBy(1 / 1.4)], [m.map_reset_view(), RotateCcw, reset]] as const).map(([label, Icon, action]) => (
						<button key={label} type="button" aria-label={label} title={label} onClick={action} className="grid size-8 place-items-center text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring [@media(pointer:coarse)]:size-11 [&+&]:border-t [&+&]:border-border">
							<Icon className="size-4" />
						</button>
					))}
				</div>
				<p id="globe-hint" className="sr-only">{m.globe_hint()}</p>
			</div>
			<div className="min-w-0 md:border-l md:border-border md:pl-6">
				{sorted.length ? (
					<ol className="space-y-1">
						{sorted.slice(0, 12).map((location) => (
							<li key={location.key}>
								<button
									type="button"
									className={`report-bar flex w-full min-w-0 items-center justify-between gap-3 text-left text-sm focus-visible:outline-2 focus-visible:outline-ring ${active === location.key ? "text-primary" : ""}`}
									style={{ "--share": `${(100 * location.visitors) / max}%` } as React.CSSProperties}
									onMouseEnter={() => focus(location)}
									onFocus={() => focus(location)}
									onMouseLeave={() => setActive(null)}
									onClick={() => onSelect?.(location)}
								>
									<span className="truncate">{location.label}</span>
									<span className="shrink-0 tabular-nums text-muted-foreground">{location.visitors}</span>
								</button>
							</li>
						))}
					</ol>
				) : (
					<p className="py-8 text-center text-sm text-muted-foreground">{m.globe_no_locations()}</p>
				)}
			</div>
		</div>
	);
}
