import * as m from "@evumi/i18n/messages";
import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
	isSegmentFilter, maxSegmentNameLength, canViewSection,
	type DashboardFilter, type GoalDefinition, type ReportFilter, type SavedSegment, type SegmentFilter, type SegmentType, type Site,
} from "@evumi/shared";
import { Button } from "@evumi/ui/components/button";
import { Input } from "@evumi/ui/components/input";
import { Label } from "@evumi/ui/components/label";
import { Checkbox } from "@evumi/ui/components/checkbox";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@evumi/ui/components/select";
import { DropdownMenuGroup, DropdownMenuItem, DropdownMenuLabel } from "@evumi/ui/components/dropdown-menu";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@evumi/ui/components/dialog";
import { ErrorState } from "@evumi/ui";
import { Bookmark, BookmarkPlus, Check, LoaderCircle, Settings2, X } from "lucide-react";
import { api } from "../../lib/api";
import { describeFilter } from "./filters";
import { applySegment, expandedFilterCount, filtersAfterSegmentUpdate, fitFilterLimit, fits, reportFiltersOf, segmentFilter } from "./segment-filters";

/** Segments belong to members' dashboards; public share pages and Explore never show them. */
export const segmentsAvailable = (site: Site) => !site.publicAccess;
const segmentsKey = (siteId: string) => ["segments", siteId] as const;

export function useSegments(site: Site, enabled = true) {
	return useQuery({
		queryKey: segmentsKey(site.id),
		queryFn: ({ signal }: { signal: AbortSignal }) => api<SavedSegment[]>(`/api/sites/${site.id}/segments`, undefined, undefined, signal),
		enabled: enabled && segmentsAvailable(site),
	});
}

function useGoals(site: Site, enabled: boolean) {
	return useQuery({
		queryKey: ["filter-goals", site.id],
		queryFn: () => api<GoalDefinition[]>(`/api/sites/${site.id}/goals`),
		enabled: enabled && canViewSection(site, "goals"),
	});
}

export { applySegment, expandedFilterCount, fitFilterLimit, reportFiltersOf };

export type SegmentDialogState =
	| { kind: "save" }
	| { kind: "manage" }
	| { kind: "edit"; segmentId: string };

function TypeBadge({ type }: { type: SegmentType }) {
	return <span className="shrink-0 rounded-sm bg-muted px-1.5 py-0.5 text-[11px] leading-4 text-muted-foreground">
		{type === "site" ? m.segments_type_site() : m.segments_type_personal()}
	</span>;
}

/** Shown inline in the filter menu; "Manage segments…" lists all of them. */
const menuLimit = 6;

/**
 * The segments section of the filter menu. It is inline rather than a submenu so it stays on
 * screen at phone widths, where the filter menu already spans most of the viewport.
 */
export function SegmentMenu({ site, filters, onApply, onDialog }: {
	site: Site; filters: DashboardFilter[]; onApply: (segment: SavedSegment) => void; onDialog: (state: SegmentDialogState) => void;
}) {
	const segments = useSegments(site);
	const applied = new Set(filters.filter(isSegmentFilter).map((f) => f.values[0]));
	return <DropdownMenuGroup aria-label={m.segments_title()}>
		<DropdownMenuLabel className="px-2 pt-1.5 pb-1 text-xs font-normal text-muted-foreground">{m.segments_title()}</DropdownMenuLabel>
		{segments.data?.slice(0, menuLimit).map((s) => {
			const tooMany = !applied.has(s.id) && !fits(filters, s);
			return <DropdownMenuItem key={s.id} disabled={tooMany || applied.has(s.id)} title={tooMany ? m.segments_too_many_filters() : s.name}
				onSelect={() => onApply(s)} className="min-h-11 gap-2 sm:min-h-9">
				<span className="min-w-0 flex-1 truncate">{s.name}</span>
				{applied.has(s.id) ? <Check className="size-4 text-primary" aria-label={m.segments_applied()} /> : <TypeBadge type={s.type} />}
			</DropdownMenuItem>;
		})}
		{!segments.data?.length && <DropdownMenuItem disabled className="text-xs">
			{segments.isPending ? m.loading_21bd73() : segments.error ? m.segments_could_not_load() : m.segments_empty()}
		</DropdownMenuItem>}
		{reportFiltersOf(filters).length > 0 && <DropdownMenuItem className="min-h-11 gap-2 sm:min-h-9" onSelect={() => onDialog({ kind: "save" })}>
			<BookmarkPlus className="size-4" />{m.segments_save_as()}
		</DropdownMenuItem>}
		<DropdownMenuItem className="min-h-11 gap-2 sm:min-h-9" onSelect={() => onDialog({ kind: "manage" })}>
			<Settings2 className="size-4" />{m.segments_manage()}
		</DropdownMenuItem>
	</DropdownMenuGroup>;
}

/** The applied segment as a filter chip: opens its details, removes it from the filters. */
export function SegmentChip({ site, filter, onOpen, onRemove }: { site: Site; filter: SegmentFilter; onOpen: (id: string) => void; onRemove: () => void }) {
	const segments = useSegments(site);
	const segment = segments.data?.find((s) => s.id === filter.values[0]);
	const missing = segments.isSuccess && !segment;
	const name = segment?.name ?? (missing ? m.segments_unavailable() : "…");
	return <div className="inline-flex max-w-full items-center overflow-hidden rounded-md border border-border" title={missing ? m.segments_unavailable_help() : undefined}>
		<Button variant="ghost" size="sm" className="min-w-0 gap-1.5 rounded-none px-2 text-xs" disabled={!segment}
			aria-label={m.segments_edit_value({ p0: name })} onClick={() => onOpen(filter.values[0]!)}>
			<Bookmark className="size-3.5 shrink-0 text-muted-foreground" />
			<span className={`truncate ${missing ? "text-destructive" : ""}`}>{missing ? name : `${m.segments_chip_label()} ${name}`}</span>
		</Button>
		<Button variant="ghost" size="icon" className="size-8 shrink-0 rounded-none" aria-label={m.segments_remove_value({ p0: name })} onClick={onRemove}>
			<X className="size-3" />
		</Button>
	</div>;
}

/** "Save as segment" next to the filter chips when there are report filters to save. */
export function SaveSegmentButton({ filters, onDialog }: { filters: DashboardFilter[]; onDialog: (state: SegmentDialogState) => void }) {
	if (!reportFiltersOf(filters).length) return null;
	return <Button variant="ghost" size="sm" className="gap-1 text-xs text-muted-foreground" onClick={() => onDialog({ kind: "save" })}>
		<BookmarkPlus className="size-3.5" />{m.segments_save_as()}
	</Button>;
}

function TypeField({ site, value, onChange, locked }: { site: Site; value: SegmentType; onChange: (type: SegmentType) => void; locked?: boolean }) {
	return <div className="grid gap-1.5">
		<Label htmlFor="segment-type">{m.segments_visibility_label()}</Label>
		<Select value={value} onValueChange={(v) => onChange(v as SegmentType)} disabled={locked}>
			<SelectTrigger id="segment-type"><SelectValue /></SelectTrigger>
			<SelectContent>
				<SelectItem value="personal">{m.segments_type_personal()}</SelectItem>
				<SelectItem value="site" disabled={!site.canEdit}>{m.segments_type_site()}</SelectItem>
			</SelectContent>
		</Select>
		<p className="text-xs text-muted-foreground">
			{value === "site" ? m.segments_type_site_help() : m.segments_type_personal_help()}
			{!site.canEdit && <> {m.segments_type_site_requires_editor()}</>}
		</p>
	</div>;
}

function FilterList({ site, filters, onRemove }: { site: Site; filters: ReportFilter[]; onRemove?: (index: number) => void }) {
	const goals = useGoals(site, filters.some((f) => f.dimension === "goal"));
	return <ul className="grid gap-1" aria-label={m.segments_filters_label()}>
		{filters.map((f, i) => {
			const text = describeFilter(f, goals.data);
			return <li key={i} className="flex min-h-9 items-center gap-2 rounded-md bg-muted/60 px-2.5 text-sm">
				<span className="min-w-0 flex-1 truncate" title={text}>{text}</span>
				{onRemove && <Button variant="ghost" size="icon-32" className="-mr-1.5" disabled={filters.length < 2}
					aria-label={m.segments_remove_filter({ p0: text })} title={filters.length < 2 ? m.segments_keep_one_filter() : undefined} onClick={() => onRemove(i)}>
					<X className="size-3.5" />
				</Button>}
			</li>;
		})}
	</ul>;
}

function NameField({ value, onChange }: { value: string; onChange: (name: string) => void }) {
	return <div className="grid gap-1.5">
		<Label htmlFor="segment-name">{m.segments_name_label()}</Label>
		<Input id="segment-name" value={value} maxLength={maxSegmentNameLength} autoComplete="off"
			placeholder={m.segments_name_placeholder()} onChange={(e) => onChange(e.target.value)} />
	</div>;
}

const errorText = (error: unknown) => error instanceof Error ? error.message : null;
const focusFilterButton = (event: Event) => {
	event.preventDefault();
	document.querySelector<HTMLButtonElement>("[data-add-filter]")?.focus();
};

function SaveDialog({ site, filters, onClose, onSaved }: { site: Site; filters: DashboardFilter[]; onClose: () => void; onSaved: (segment: SavedSegment) => void }) {
	const client = useQueryClient();
	const toSave = reportFiltersOf(filters);
	const [name, setName] = useState(""), [type, setType] = useState<SegmentType>("personal");
	const save = useMutation({
		meta: { successMessage: m.segments_saved() },
		mutationFn: () => api<SavedSegment>(`/api/sites/${site.id}/segments`, { name, type, filters: toSave }),
		onSuccess: (segment) => {
			client.setQueryData<SavedSegment[]>(segmentsKey(site.id), (list) => list ? [...list, segment] : list);
			void client.invalidateQueries({ queryKey: segmentsKey(site.id) });
			onSaved(segment);
		},
	});
	return <Dialog open onOpenChange={(open) => !open && onClose()}>
		<DialogContent className="max-h-[85dvh] overflow-y-auto" onCloseAutoFocus={focusFilterButton}>
			<DialogHeader>
				<DialogTitle>{m.segments_save_title()}</DialogTitle>
				<DialogDescription>{m.segments_save_description()}</DialogDescription>
			</DialogHeader>
			<form className="grid gap-4" onSubmit={(e) => { e.preventDefault(); if (name.trim()) save.mutate(); }}>
				<NameField value={name} onChange={setName} />
				<TypeField site={site} value={type} onChange={setType} />
				<div className="grid gap-1.5">
					<span className="text-sm font-medium">{m.segments_filters_label()}</span>
					<FilterList site={site} filters={toSave} />
				</div>
				{save.error && <p role="alert" className="text-sm text-destructive">{errorText(save.error)}</p>}
				<DialogFooter>
					<Button type="button" variant="outline" onClick={onClose}>{m.cancel_2cd0f3()}</Button>
					<Button type="submit" disabled={!name.trim() || !toSave.length || save.isPending} aria-busy={save.isPending}
						iconLeft={save.isPending ? <LoaderCircle className="animate-spin" /> : undefined}>{m.segments_save()}</Button>
				</DialogFooter>
			</form>
		</DialogContent>
	</Dialog>;
}

function EditDialog({ site, segment, filters, onClose, onDeleted, onChange }: {
	site: Site; segment: SavedSegment; filters: DashboardFilter[]; onClose: () => void; onDeleted: (id: string) => void;
	onChange: (filters: DashboardFilter[]) => void;
}) {
	const client = useQueryClient();
	const current = reportFiltersOf(filters);
	const [name, setName] = useState(segment.name), [type, setType] = useState(segment.type);
	const [stored, setStored] = useState(segment.filters), [useCurrent, setUseCurrent] = useState(false);
	const [confirm, setConfirm] = useState(false);
	const next = useCurrent ? current : stored;
	const refresh = () => client.invalidateQueries({ queryKey: segmentsKey(site.id) });
	const update = useMutation({
		meta: { successMessage: m.segments_updated() },
		mutationFn: () => api<SavedSegment>(`/api/sites/${site.id}/segments/${encodeURIComponent(segment.id)}`, { name, type, filters: next }, "PUT"),
		onSuccess: async () => {
			await refresh();
			// The applied segment now holds the current filters: keep only segment references in the
			// URL, as after "Save as segment", so they are not applied twice (and past the limit).
			const replaced = filtersAfterSegmentUpdate(filters, segment.id, useCurrent);
			if (replaced) onChange(replaced);
			// Report cards keyed by the same URL filters must re-run with the edited segment. After a
			// URL change only the new keys should load, so stale entries are marked without refetching.
			void client.invalidateQueries({ predicate: (q) => q.queryKey[0] !== "segments", refetchType: replaced ? "none" : "active" });
			onClose();
		},
	});
	const remove = useMutation({
		meta: { successMessage: m.segments_deleted() },
		mutationFn: () => api(`/api/sites/${site.id}/segments/${encodeURIComponent(segment.id)}`, undefined, "DELETE"),
		onSuccess: async () => { await refresh(); onDeleted(segment.id); onClose(); },
	});
	const pending = update.isPending || remove.isPending, editable = segment.canEdit;
	return <Dialog open onOpenChange={(open) => !open && !pending && onClose()}>
		<DialogContent className="max-h-[85dvh] overflow-y-auto" onCloseAutoFocus={focusFilterButton}>
			<DialogHeader>
				<DialogTitle>{editable ? m.segments_edit_title() : m.segments_view_title()}</DialogTitle>
				<DialogDescription className="break-words">
					{editable ? (segment.createdByName ? m.segments_created_by({ p0: segment.createdByName }) : m.segments_manage_description()) : m.segments_read_only()}
				</DialogDescription>
			</DialogHeader>
			{confirm ? <div className="grid gap-4">
				<p className="break-words text-sm">{m.segments_delete_confirm({ p0: segment.name })}</p>
				{remove.error && <p role="alert" className="text-sm text-destructive">{errorText(remove.error)}</p>}
				<DialogFooter>
					<Button variant="outline" disabled={pending} onClick={() => setConfirm(false)}>{m.cancel_2cd0f3()}</Button>
					<Button variant="destructive" disabled={pending} aria-busy={remove.isPending}
						iconLeft={remove.isPending ? <LoaderCircle className="animate-spin" /> : undefined} onClick={() => remove.mutate()}>{m.segments_delete()}</Button>
				</DialogFooter>
			</div> : <form className="grid gap-4" onSubmit={(e) => { e.preventDefault(); if (editable && name.trim()) update.mutate(); }}>
				{editable ? <NameField value={name} onChange={setName} /> : <div className="flex min-w-0 items-center gap-2">
					<span className="truncate font-medium" title={segment.name}>{segment.name}</span><TypeBadge type={segment.type} />
				</div>}
				{editable && <TypeField site={site} value={type} onChange={setType} />}
				<div className="grid gap-1.5">
					<span className="text-sm font-medium">{m.segments_filters_label()}</span>
					<FilterList site={site} filters={next} onRemove={editable && !useCurrent ? (i) => setStored(stored.filter((_, n) => n !== i)) : undefined} />
					{editable && current.length > 0 && <label className="flex min-h-11 items-center gap-2 text-sm sm:min-h-9">
						<Checkbox checked={useCurrent} onCheckedChange={(v) => setUseCurrent(v === true)} />
						<span>{m.segments_use_current_filters({ p0: current.length })}</span>
					</label>}
				</div>
				{update.error && <p role="alert" className="text-sm text-destructive">{errorText(update.error)}</p>}
				<DialogFooter className="gap-2 sm:justify-between">
					{editable ? <Button type="button" variant="ghost" className="text-muted-foreground hover:text-destructive" disabled={pending}
						onClick={() => setConfirm(true)}>{m.segments_delete()}</Button> : <span />}
					<div className="flex flex-col-reverse gap-2 sm:flex-row">
						<Button type="button" variant="outline" disabled={pending} onClick={onClose}>{m.cancel_2cd0f3()}</Button>
						{editable && <Button type="submit" disabled={!name.trim() || !next.length || pending} aria-busy={update.isPending}
							iconLeft={update.isPending ? <LoaderCircle className="animate-spin" /> : undefined}>{m.segments_save_changes()}</Button>}
					</div>
				</DialogFooter>
			</form>}
		</DialogContent>
	</Dialog>;
}

function ManageDialog({ site, filters, onClose, onApply, onEdit }: {
	site: Site; filters: DashboardFilter[]; onClose: () => void; onApply: (segment: SavedSegment) => void; onEdit: (id: string) => void;
}) {
	const segments = useSegments(site);
	const applied = new Set(filters.filter(isSegmentFilter).map((f) => f.values[0]));
	return <Dialog open onOpenChange={(open) => !open && onClose()}>
		<DialogContent className="max-h-[85dvh] overflow-y-auto" onCloseAutoFocus={focusFilterButton}>
			<DialogHeader>
				<DialogTitle>{m.segments_title()}</DialogTitle>
				<DialogDescription>{m.segments_manage_description()}</DialogDescription>
			</DialogHeader>
			{segments.error ? <ErrorState error={segments.error} retry={() => { void segments.refetch(); }} />
				: segments.isPending ? <p className="py-4 text-sm text-muted-foreground">{m.loading_21bd73()}</p>
				: !segments.data.length ? <div className="py-4 text-sm">
					<p className="font-medium">{m.segments_empty()}</p>
					<p className="text-muted-foreground">{m.segments_empty_help()}</p>
				</div>
				: <ul className="grid divide-y divide-border">
					{segments.data.map((s) => {
						const tooMany = !applied.has(s.id) && !fits(filters, s);
						return <li key={s.id} className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 py-2">
							<div className="grid min-w-0 flex-1 basis-40">
								<span className="flex min-w-0 items-center gap-2">
									<span className="truncate text-sm font-medium" title={s.name}>{s.name}</span>
									<TypeBadge type={s.type} />
								</span>
								<span className="text-xs text-muted-foreground">
									{m.segments_filter_count({ p0: s.filters.length })}{tooMany && <> · {m.segments_too_many_filters()}</>}
								</span>
							</div>
							<div className="flex shrink-0 items-center gap-1">
								<Button variant="ghost" size="sm" className="min-h-11 sm:min-h-8" onClick={() => onEdit(s.id)}>
									{s.canEdit ? m.segments_edit() : m.segments_view()}
								</Button>
								<Button variant="outline" size="sm" className="min-h-11 sm:min-h-8" disabled={applied.has(s.id) || tooMany} onClick={() => onApply(s)}>
									{applied.has(s.id) ? m.segments_applied() : m.segments_apply()}
								</Button>
							</div>
						</li>;
					})}
				</ul>}
		</DialogContent>
	</Dialog>;
}

/** All segment dialogs for one dashboard; the state lives with the URL filters' owner. */
export function SegmentDialogs({ site, filters, state, onState, onChange }: {
	site: Site; filters: DashboardFilter[]; state: SegmentDialogState | null;
	onState: (state: SegmentDialogState | null) => void; onChange: (filters: DashboardFilter[]) => void;
}) {
	const segments = useSegments(site, state?.kind === "edit");
	const editing = state?.kind === "edit" ? segments.data?.find((s) => s.id === state.segmentId) : undefined;
	// A segment deleted elsewhere closes its editor instead of showing stale data.
	useEffect(() => { if (state?.kind === "edit" && segments.isSuccess && !editing) onState(null); }, [state, segments.isSuccess, editing]);
	if (!state || !segmentsAvailable(site)) return null;
	const apply = (segment: SavedSegment) => { onChange(applySegment(filters, segment)); onState(null); };
	if (state.kind === "save") return <SaveDialog site={site} filters={filters} onClose={() => onState(null)}
		// The saved filters are now the segment: keep the view, show it as one chip.
		onSaved={(segment) => { onChange([...filters.filter(isSegmentFilter), segmentFilter(segment.id)]); onState(null); }} />;
	if (state.kind === "manage") return <ManageDialog site={site} filters={filters} onClose={() => onState(null)} onApply={apply}
		onEdit={(segmentId) => onState({ kind: "edit", segmentId })} />;
	if (!editing) return null;
	return <EditDialog key={editing.id + editing.updatedAt} site={site} segment={editing} filters={filters} onClose={() => onState(null)}
		onChange={onChange} onDeleted={(id) => onChange(filters.filter((f) => !(isSegmentFilter(f) && f.values[0] === id)))} />;
}
