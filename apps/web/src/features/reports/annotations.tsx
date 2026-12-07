import * as m from "@evumi/i18n/messages";
import { getLocale } from "@evumi/i18n";
import { useState } from "react";
import { Link } from "@tanstack/react-router";
import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { maxAnnotationTextLength, siteRouteKey, type Annotation, type AnnotationList, type AnnotationSource, type Site } from "@evumi/shared";
import { Button } from "@evumi/ui/components/button";
import { Input } from "@evumi/ui/components/input";
import { Label } from "@evumi/ui/components/label";
import { Skeleton } from "@evumi/ui/components/skeleton";
import {
	DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger,
} from "@evumi/ui/components/dropdown-menu";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@evumi/ui/components/dialog";
import { ErrorState, type TrendMarkerGroup } from "@evumi/ui";
import { Flag, LoaderCircle, Pencil, Plus, Settings2, Trash2 } from "lucide-react";
import { api } from "../../lib/api";
import { dayStart } from "../../lib/report-range";
import { formatAnnotationTime, zonedInputInstant, zonedInputValue } from "../../lib/annotations";

/** Annotations belong to members' dashboards; public share pages and Explore never show them. */
export const annotationsAvailable = (site: Site) => !site.publicAccess;
const annotationsKey = (siteId: string) => ["annotations", siteId] as const;

/** Everything from `start` on (a site keeps at most 1000), so refreshing "today" keeps the same query. */
export function useAnnotations(site: Site, start?: number, enabled = true) {
	return useQuery({
		queryKey: [...annotationsKey(site.id), start ?? null],
		queryFn: ({ signal }) => api<AnnotationList>(`/api/sites/${site.id}/annotations?limit=1000${start === undefined ? "" : `&start=${start}`}`, undefined, undefined, signal),
		enabled: enabled && annotationsAvailable(site),
		placeholderData: keepPreviousData,
		staleTime: 30_000,
	});
}

const sourceLabel = (source: AnnotationSource) =>
	source === "api" ? m.annotations_source_api() : source === "integration" ? m.annotations_source_integration() : m.annotations_source_console();

/** "API · CI deploys" — where it came from, and who added it when that is still known. */
export function annotationOrigin(a: Annotation) {
	return a.creator.name ? `${sourceLabel(a.source)} · ${a.creator.name}` : sourceLabel(a.source);
}

const errorText = (error: unknown) => error instanceof Error ? error.message : null;

export type AnnotationDialogState = { kind: "add"; at: number } | { kind: "edit"; annotation: Annotation; confirmDelete?: boolean };

/** Add or edit one annotation; editing also deletes it after a confirmation. */
export function AnnotationDialog({ site, state, onClose }: { site: Site; state: AnnotationDialogState; onClose: () => void }) {
	const client = useQueryClient();
	const editing = state.kind === "edit" ? state.annotation : undefined;
	const [text, setText] = useState(editing?.text ?? "");
	const [time, setTime] = useState(zonedInputValue(editing?.timestamp ?? (state.kind === "add" ? state.at : Date.now()), site.timezone));
	const [confirm, setConfirm] = useState(state.kind === "edit" && !!state.confirmDelete);
	// Focus goes back where it was, unless that element is gone (a deleted row, a menu item, a moved marker).
	const [opener] = useState(() => typeof document === "undefined" ? null : document.activeElement as HTMLElement | null);
	const restoreFocus = (event: Event) => {
		event.preventDefault();
		const target = opener?.isConnected && opener !== document.body && !opener.closest("[role=menu]") ? opener : null;
		// After the dialog unmounts, so the scope's own restore cannot take focus back.
		setTimeout(() => (target?.isConnected ? target : document.querySelector<HTMLButtonElement>("[data-add-annotation]"))?.focus());
	};
	const at = zonedInputInstant(time, site.timezone);
	const length = [...text.trim()].length;
	const refresh = () => client.invalidateQueries({ queryKey: annotationsKey(site.id) });
	const save = useMutation({
		meta: { successMessage: editing ? m.annotations_saved() : m.annotations_added() },
		mutationFn: () => editing
			? api<Annotation>(`/api/sites/${site.id}/annotations/${encodeURIComponent(editing.id)}`, { text, timestamp: at }, "PUT")
			: api<Annotation>(`/api/sites/${site.id}/annotations`, { text, timestamp: at }),
		onSuccess: async () => { await refresh(); onClose(); },
	});
	const remove = useMutation({
		meta: { successMessage: m.annotations_deleted() },
		mutationFn: () => api(`/api/sites/${site.id}/annotations/${encodeURIComponent(editing!.id)}`, undefined, "DELETE"),
		onSuccess: async () => { await refresh(); onClose(); },
	});
	const pending = save.isPending || remove.isPending;
	return <Dialog open onOpenChange={(open) => !open && !pending && onClose()}>
		<DialogContent className="max-h-[85dvh] overflow-y-auto sm:max-w-[30rem]" onCloseAutoFocus={restoreFocus}>
			<DialogHeader>
				<DialogTitle>{confirm && editing ? m.annotations_delete_title() : editing ? m.annotations_edit_title() : m.annotations_add_title()}</DialogTitle>
				<DialogDescription className="break-words">
					{editing ? `${m.annotations_added_via({ p0: annotationOrigin(editing) })}` : m.annotations_dialog_description()}
				</DialogDescription>
			</DialogHeader>
			{confirm && editing ? <div className="grid gap-4">
				<p className="break-words text-sm">{m.annotations_delete_confirm({ p0: editing.text })}</p>
				{remove.error && <p role="alert" className="text-sm text-destructive">{errorText(remove.error)}</p>}
				<DialogFooter>
					<Button variant="outline" disabled={pending} onClick={() => state.kind === "edit" && state.confirmDelete ? onClose() : setConfirm(false)}>{m.cancel_2cd0f3()}</Button>
					<Button variant="destructive" disabled={pending} aria-busy={remove.isPending}
						iconLeft={remove.isPending ? <LoaderCircle className="animate-spin" /> : undefined} onClick={() => remove.mutate()}>{m.annotations_delete()}</Button>
				</DialogFooter>
			</div> : <form className="grid gap-4" onSubmit={(e) => { e.preventDefault(); if (length && at !== null) save.mutate(); }}>
				<div className="grid gap-1.5">
					<Label htmlFor="annotation-text">{m.annotations_text_label()}</Label>
					<Input id="annotation-text" value={text} autoComplete="off" required aria-describedby="annotation-text-count"
						placeholder={m.annotations_text_placeholder()} aria-invalid={length > maxAnnotationTextLength || undefined}
						onChange={(e) => setText(e.target.value.replace(/[\r\n]+/g, " "))} />
					<p id="annotation-text-count" className={`text-right text-xs tabular-nums ${length > maxAnnotationTextLength ? "text-destructive" : "text-muted-foreground"}`}>
						{length}/{maxAnnotationTextLength}
					</p>
				</div>
				<div className="grid gap-1.5">
					<Label htmlFor="annotation-time">{m.annotations_time_label({ p0: site.timezone })}</Label>
					<Input id="annotation-time" type="datetime-local" step={60} required value={time} aria-invalid={at === null || undefined}
						aria-describedby={at === null ? "annotation-time-error" : undefined} onChange={(e) => setTime(e.target.value)} />
					{at === null && <p id="annotation-time-error" className="text-xs text-destructive">{m.annotations_time_invalid()}</p>}
				</div>
				{save.error && <p role="alert" className="text-sm text-destructive">{errorText(save.error)}</p>}
				<DialogFooter className="gap-2 sm:justify-between">
					{editing ? <Button type="button" variant="ghost" className="text-muted-foreground hover:text-destructive" disabled={pending}
						onClick={() => setConfirm(true)}>{m.annotations_delete()}</Button> : <span className="hidden sm:block" />}
					<div className="flex flex-col-reverse gap-2 sm:flex-row">
						<Button type="button" variant="outline" disabled={pending} onClick={onClose}>{m.cancel_2cd0f3()}</Button>
						<Button type="submit" disabled={!length || length > maxAnnotationTextLength || at === null || pending} aria-busy={save.isPending}
							iconLeft={save.isPending ? <LoaderCircle className="animate-spin" /> : undefined}>{editing ? m.annotations_save() : m.annotations_add()}</Button>
					</div>
				</DialogFooter>
			</form>}
		</DialogContent>
	</Dialog>;
}

/** The instant a chart bucket starts: bucket keys are instants or site-timezone dates. */
export function bucketStart(key: string, timezone: string) {
	return /^\d+$/.test(key) ? Number(key) : dayStart(key, timezone);
}

/** "Add annotation" next to the chart's download button; prefilled with the picked point, else now. */
export function AddAnnotationButton({ onAdd }: { onAdd: () => void }) {
	return <Button data-add-annotation variant="ghost" size="icon-32" className="size-11 text-muted-foreground sm:size-8"
		aria-label={m.annotations_add()} title={m.annotations_add()} onClick={onAdd}>
		<Flag className="size-4" />
	</Button>;
}

/**
 * One target per marker group above the trend chart. It opens a menu that shows each
 * annotation's text, time and origin; editors can edit them, add another at this time, or
 * manage all of them. Keyboard (Tab, Enter, arrows, Escape) and touch use the same menu.
 */
export function AnnotationMarkers({ site, groups, annotations, canEdit, keys, onDialog }: {
	site: Site; groups: TrendMarkerGroup[]; annotations: Map<string, Annotation>; canEdit: boolean;
	keys: Map<string, string>; onDialog: (state: AnnotationDialogState) => void;
}) {
	const locale = getLocale();
	return <>{groups.map((group) => {
		const items = group.ids.flatMap((id) => annotations.get(id) ?? []).sort((a, b) => a.timestamp - b.timestamp);
		if (!items.length) return null;
		const first = items[0]!, time = formatAnnotationTime(first.timestamp, site.timezone, locale);
		const label = items.length === 1
			? m.annotations_marker_one({ p0: first.text, p1: time })
			: m.annotations_marker_many({ p0: items.length, p1: time });
		return <DropdownMenu key={group.ids.join(":")}>
			<DropdownMenuTrigger asChild>
				<button type="button" aria-label={label} title={items.length === 1 ? `${first.text} · ${time}` : label}
					style={{ left: group.x, top: group.y }}
					className="group/marker pointer-events-auto absolute flex size-8 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full outline-none pointer-coarse:size-11 focus-visible:ring-2 focus-visible:ring-ring">
					<span className="flex h-5 min-w-5 items-center justify-center rounded-full border border-border bg-background px-1 text-[11px] leading-none font-medium text-foreground tabular-nums transition-colors group-hover/marker:border-muted-foreground group-data-[state=open]/marker:border-foreground group-data-[state=open]/marker:bg-muted">
						{items.length > 1 ? items.length : <Flag className="size-3" aria-hidden />}
					</span>
				</button>
			</DropdownMenuTrigger>
			<DropdownMenuContent align="center" collisionPadding={16} className="w-[min(20rem,calc(100vw-2rem))]">
				<DropdownMenuLabel className="px-2.5 pt-1 pb-1.5 text-xs font-normal text-muted-foreground">
					{m.annotations_title()}
				</DropdownMenuLabel>
				{items.map((a) => {
					const body = <span className="grid min-w-0 gap-0.5">
						<span className="whitespace-normal break-words text-sm text-foreground">{a.text}</span>
						<span className="text-xs text-muted-foreground">{formatAnnotationTime(a.timestamp, site.timezone, locale)} · {annotationOrigin(a)}</span>
					</span>;
					return canEdit
						? <DropdownMenuItem key={a.id} className="items-start gap-2 py-2" aria-label={m.annotations_edit_value({ p0: a.text })}
							onSelect={() => onDialog({ kind: "edit", annotation: a })}>
							<span className="min-w-0 flex-1">{body}</span><Pencil className="mt-0.5 size-3.5" aria-hidden />
						</DropdownMenuItem>
						: <div key={a.id} className="px-2.5 py-1.5">{body}</div>;
				})}
				{canEdit && <>
					<DropdownMenuSeparator />
					<DropdownMenuItem className="min-h-11 sm:min-h-9" onSelect={() => {
						const key = keys.get(group.ids[0]!);
						onDialog({ kind: "add", at: key ? bucketStart(key, site.timezone) : first.timestamp });
					}}>
						<Plus className="size-4" />{m.annotations_add_here()}
					</DropdownMenuItem>
					<DropdownMenuItem asChild className="min-h-11 sm:min-h-9">
						<Link to="/$domain/settings/$section" params={{ domain: siteRouteKey(site), section: "annotations" }} search={{}}>
							<Settings2 className="size-4" />{m.annotations_manage()}
						</Link>
					</DropdownMenuItem>
				</>}
			</DropdownMenuContent>
		</DropdownMenu>;
	})}</>;
}

/** The site settings list: every annotation, newest first, with edit and delete for editors. */
export function AnnotationSettings({ site }: { site: Site }) {
	const query = useAnnotations(site);
	const [dialog, setDialog] = useState<AnnotationDialogState | null>(null);
	const locale = getLocale();
	const canEdit = query.data?.canEdit ?? false;
	return <>
		<div className="mb-5 flex justify-end">
			<Button data-add-annotation disabled={!canEdit} onClick={() => setDialog({ kind: "add", at: Date.now() })}>
				<Plus />{m.annotations_add()}
			</Button>
		</div>
		{query.error ? <ErrorState error={query.error} retry={() => { void query.refetch(); }} />
			: query.isPending ? <Skeleton className="h-40" />
			: !query.data.annotations.length ? <div className="py-4 text-sm">
				<p className="font-medium">{m.annotations_empty()}</p>
				<p className="mt-1 text-muted-foreground">{m.annotations_empty_help()}</p>
			</div>
			: <ul className="divide-y divide-border" aria-label={m.annotations_title()}>
				{query.data.annotations.map((a) => <li key={a.id} className="flex min-w-0 items-start gap-3 py-4">
					<Flag className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden />
					<div className="min-w-0 flex-1">
						<p className="break-words text-sm font-medium">{a.text}</p>
						<p className="mt-1 text-xs text-muted-foreground">
							<time dateTime={new Date(a.timestamp).toISOString()}>{formatAnnotationTime(a.timestamp, site.timezone, locale)}</time> · {annotationOrigin(a)}
						</p>
					</div>
					{canEdit && <div className="-my-1.5 flex shrink-0 items-center">
						<Button variant="ghost" size="icon" className="size-11 sm:size-10" aria-label={m.annotations_edit_value({ p0: a.text })}
							onClick={() => setDialog({ kind: "edit", annotation: a })}>
							<Pencil />
						</Button>
						<Button variant="ghost" size="icon" className="size-11 text-muted-foreground hover:text-destructive sm:size-10" aria-label={m.annotations_delete_value({ p0: a.text })}
							onClick={() => setDialog({ kind: "edit", annotation: a, confirmDelete: true })}>
							<Trash2 />
						</Button>
					</div>}
				</li>)}
			</ul>}
		{query.data?.hasMore && <p className="mt-3 text-xs text-muted-foreground">{m.annotations_more_note({ p0: query.data.annotations.length })}</p>}
		{dialog && <AnnotationDialog key={dialog.kind === "edit" ? dialog.annotation.id + String(dialog.confirmDelete) : "add"} site={site} state={dialog} onClose={() => setDialog(null)} />}
	</>;
}

