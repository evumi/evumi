import { getLocale } from "@evumi/i18n";
import * as m from "@evumi/i18n/messages";
import { useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { FolderOpen, Upload, Eye, Trash2, RotateCcw, Check, Settings2 } from 'lucide-react';
import { Button } from '@evumi/ui/components/button';
import { Input } from '@evumi/ui/components/input';
import { Label } from '@evumi/ui/components/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@evumi/ui/components/select';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from '@evumi/ui/components/dialog';
import { Skeleton } from '@evumi/ui/components/skeleton';
import { ErrorState } from '@evumi/ui';
import type { Site } from '@evumi/shared';
import { CeConfigurationDialog } from './ce-configuration';
import { api, ApiError, apiErrorMessage, readJson } from '../../lib/api';

type Package = { files: Map<string, File>; text: string; checksum: string; manifest: { snapshotId: string; files: { filename: string; bytes: number; siteId: string; day: string; table: string }[]; config: { bytes: number }; createdAt: string }; sites: { id: string; domain: string; timezone: string }[] };
type Summary = { events: string; sessions: string; uncertain_order_sessions: string; excludedHistorySources: number; configuration: string };
type Run = { configuration: 'applied'|'rolled-back'|null; id: string; snapshotId: string; sourceSiteId: string; state: string; error: string | null; progress: { received: number; verified: number; total: number }; bytes: number; summary: Summary | null };
type Preview = { id: string; state: string; summary: Summary; canPublish: boolean; conflicts: { reason: string }[]; ranges: { import_id: string; dataset: string; start_at: number | string; end_at: number | string }[] };
const datasets: Record<string, string> = { get imported_visitors() { return m.overview_a33db5(); }, get imported_sources() { return m.sources_a488e9(); }, get imported_pages() { return m.pages_452c7b(); }, get imported_entry_pages() { return m.entry_pages_b2fc1f(); }, get imported_exit_pages() { return m.exit_pages_68962c(); }, get imported_custom_events() { return m.events_c56020(); }, get imported_locations() { return m.locations_8dc9d6(); }, get imported_devices() { return m.devices_e15064(); }, get imported_browsers() { return m.browsers_e19c3b(); }, get imported_operating_systems() { return m.operating_systems_360480(); } };
function CoverageRanges({ ranges }: { ranges: Preview['ranges'] }) {
  const grouped = new Map<string, { raw: boolean; start: number | string; end: number | string; names: string[] }>();
  for (const r of ranges) {
    const key = `${r.import_id}:${r.start_at}:${r.end_at}`, group = grouped.get(key) ?? { raw: r.dataset === 'ce-raw', start: r.start_at, end: r.end_at, names: [] };
    group.names.push(datasets[r.dataset] || r.dataset); grouped.set(key, group);
  }
  return <div className="divide-y divide-border" aria-label={m.ce_migration_range_157eb0()}>{[...grouped.entries()].map(([key, r]) => <div key={key} className="py-3 first:pt-0 last:pb-0"><p className="text-sm font-medium">{r.raw ? m.raw_events_and_sessions_f6b9aa() : m.completed_historical_aggregates_3712fb()}</p>{!r.raw && <p className="mt-1 text-xs leading-5 text-muted-foreground">{r.names.join(m.list_separator())}</p>}<dl className="mt-2 grid gap-2 text-xs sm:grid-cols-2"><div><dt className="text-muted-foreground">{m.start_utc_350a99()}</dt><dd className="mt-1 tabular-nums">{rangeDate(r.start)}</dd></div><div><dt className="text-muted-foreground">{m.end_exclusive_utc_fbe86f()}</dt><dd className="mt-1 tabular-nums">{rangeDate(r.end)}</dd></div></dl></div>)}</div>;
}
const labels: Record<string, string> = { get uploading() { return m.awaiting_upload_resumable_1e2fbf(); }, get queued() { return m.awaiting_background_validation_5ff255(); }, get processing() { return m.validating_322bbe(); }, get ready() { return m.ready_to_publish_07901d(); }, get published() { return m.published_d33472(); }, get failed() { return m.validation_failed_a096c1(); }, get revoking() { return m.removing_c3f9f2(); }, get revoked() { return m.removed_174688(); } };
const reasons: Record<string, string> = { get unfinished_coverage() { return m.coverage_includes_time_that_has_75f6e6(); }, get overlapping_source_coverage() { return m.raw_data_and_historical_coverage_d76677(); }, get published_coverage() { return m.overlaps_published_import_coverage_52407e(); }, get existing_event_coverage() { return m.overlaps_collected_data_cea46e(); } };
const utcInput = (n: number) => new Date(n).toISOString().slice(0, 16);
const utc = (v: string) => Date.parse(v + ':00Z');
const count = (v: string) => BigInt(v).toLocaleString(getLocale());
const size = (n: number) => n < 1024 ** 2 ? `${Math.ceil(n / 1024)} KiB` : `${(n / 1024 ** 2).toFixed(1)} MiB`;
const rangeDate = (v: number | string) => new Date(Number(v)).toISOString().replace('T', ' ').slice(0, 16);
export function CeImport({ site, canManage }: { site: Site; canManage: boolean }) {
  const base = `/api/sites/${site.id}/ce-imports`, client = useQueryClient(), input = useRef<HTMLInputElement>(null), trigger = useRef<HTMLButtonElement>(null), opener = useRef<HTMLButtonElement | null>(null);
  const [pkg, setPackage] = useState<Package | null>(null), [source, setSource] = useState(''), [start, setStart] = useState(''), [end, setEnd] = useState(''), [error, setError] = useState(''), [progress, setProgress] = useState(0), [reading, setReading] = useState(false);
  const [configuring,setConfiguring] = useState<Run|null>(null);
  const [selected, setSelected] = useState<Run | null>(null), [removing, setRemoving] = useState<Run | null>(null), [showRemoved, setShowRemoved] = useState(false);
  const runs = useQuery({ queryKey: ['ce-imports', site.id], queryFn: () => api<Run[]>(base), refetchInterval: q => q.state.data?.some(r => ['queued', 'processing', 'revoking'].includes(r.state)) ? 2000 : false, refetchIntervalInBackground: false });
  const refresh = () => { void client.invalidateQueries({ predicate: q => q.queryKey.includes(site.id) }); };
  const restoreFocus = (event: Event) => { event.preventDefault(); (opener.current?.isConnected ? opener.current : trigger.current)?.focus({ preventScroll: true }); };
  function chooseSource(p: Package, id: string) {
    setSource(id);
    const days = p.manifest.files.filter(f => f.siteId === id && ['events_v2', 'sessions_v2'].includes(f.table)).map(f => f.day).sort();
    // Include whole last UTC day; a partial current day requires an explicit completed cutover.
    const startAt = days[0] ? Date.parse(days[0] + 'T00:00:00Z') : NaN, last = days.at(-1);
    setStart(Number.isFinite(startAt) ? utcInput(startAt) : '');
    setEnd(last ? utcInput(Math.min(Date.parse(last + 'T00:00:00Z') + 86400000, Math.floor(Date.parse(p.manifest.createdAt) / 60000) * 60000)) : '');
  }
  async function select(files: FileList | null) {
    setError(''); setPackage(null); upload.reset(); setProgress(0);
    if (!files?.length) return;
    setReading(true);
    try {
      if (files.length > 40003) throw new Error(m.too_many_files_split_the_266da3());
      const map = new Map<string, File>();
      for (const f of Array.from(files)) {
        const relative = f.webkitRelativePath.split('/');
        if (relative.length !== 2 || map.has(f.name)) throw new Error(m.select_the_export_folder_itself_05e43f());
        map.set(f.name, f);
      }
      const manifestFile = map.get('manifest.json'), checksumFile = map.get('manifest.sha256'), configFile = map.get('config.json');
      if (!manifestFile || !checksumFile || !configFile || manifestFile.size > 8 * 1024 ** 2 || configFile.size > 16 * 1024 ** 2 || checksumFile.size > 128) throw new Error(m.no_complete_ce_export_found_4ece25());
      const text = await manifestFile.text(), checksum = (await checksumFile.text()).trim(), manifest = JSON.parse(text), config = JSON.parse(await configFile.text());
      if (manifest.format !== 'mizu-plausible-ce/1' || manifest.state !== 'complete' || !Array.isArray(manifest.files) || !Array.isArray(config.tables?.sites)) throw new Error(m.the_export_is_incomplete_or_30bf0e());
      const expected = ['manifest.json', 'manifest.sha256', 'config.json', ...manifest.files.map((f: any) => f.filename)];
      if (expected.length !== map.size || expected.some(n => !map.has(n)) || manifest.files.some((f: any) => map.get(f.filename)!.size !== f.bytes)) throw new Error(m.files_are_missing_or_their_cfa5d0());
      const p: Package = { files: map, text, checksum, manifest, sites: config.tables.sites };
      setPackage(p); chooseSource(p, p.sites[0]!.id);
    } catch (e) { setError(e instanceof Error ? e.message : m.could_not_read_the_export_8f8b5a()); }
    finally { setReading(false); if (input.current) input.current.value = ''; }
  }
  const upload = useMutation({meta:{successMessage:m.file_uploaded_validation_is_in_1ab37a()}, mutationFn: async () => {
    if (!pkg) throw new Error(m.select_an_export_folder_fd1e2d());
    const mapping = pkg.sites.find(s => s.id === source)!;
    if (!mapping || !Number.isFinite(utc(start)) || !Number.isFinite(utc(end)) || utc(start) >= utc(end)) throw new Error(m.enter_a_valid_utc_coverage_f498d5());
    const run = await api<{ id: string; state: string; chunkBytes: number; files: { filename: string; received: number; verified: number }[] }>(base, { manifestText: pkg.text, manifestChecksum: pkg.checksum, sourceSiteId: source, timezone: mapping.timezone, start: utc(start), end: utc(end) });
    if (run.state === 'uploading') {
      const total = pkg.manifest.config.bytes + pkg.manifest.files.reduce((n, f) => n + f.bytes, 0);
      let received = run.files.reduce((n, f) => n + f.received, 0); setProgress(Math.round(received / total * 100));
      for (const f of run.files) {
        const file = pkg.files.get(f.filename)!; let offset = f.received;
        while (offset < file.size) {
          const response = await fetch(`${base}/${run.id}/files/${encodeURIComponent(f.filename)}?offset=${offset}`, { method: 'PUT', credentials: 'same-origin', headers: { 'content-type': 'application/octet-stream' }, body: file.slice(offset, offset + run.chunkBytes) });
          const data = await readJson(response) as { received: number } | undefined; if (!response.ok || !data) throw new ApiError(response.status, apiErrorMessage(response.status, data, m.upload_interrupted_select_the_same_7e259c()));
          if (data.received <= offset) throw new Error(m.unexpected_upload_progress_please_retry_f4cfa6());
          received += data.received - offset; offset = data.received; setProgress(Math.round(received / total * 100));
        }
      }
      await api(`${base}/${run.id}/complete`, {});
    }
    setPackage(null); setProgress(100);
  }, onSettled: refresh });
  const action = useMutation({meta:{successMessage:m.request_submitted_check_the_import_bf51be()}, mutationFn: ({ run, action }: { run: Run; action: string }) => api(`${base}/${run.id}/${action}`, {}), onSuccess: () => { setSelected(null); setRemoving(null); }, onSettled: refresh });
  const preview = useQuery({ queryKey: ['ce-import-preview', site.id, selected?.id], enabled: !!selected, queryFn: () => api<Preview>(`${base}/${selected!.id}/preview`, {}) });
  const busy = reading || upload.isPending, visible = runs.data?.filter(r => showRemoved || r.state !== 'revoked') ?? [];
  return <div className="space-y-5">
    <p className="text-sm leading-6 text-muted-foreground">{m.export_a_folder_from_a_ef9185()}</p>
    {canManage && <div className="max-w-xl space-y-4">
      <Input ref={input} type="file" multiple {...{ webkitdirectory: '' } as Record<string, string>} className="hidden" aria-label={m.ce_export_folder_2e9bbd()} disabled={busy} onChange={e => void select(e.target.files)} />
      <Button ref={trigger} variant="outline" iconLeft={<FolderOpen />} disabled={busy} onClick={() => input.current?.click()}>{reading ? m.reading_folder_836eba() : pkg ? m.choose_another_folder_da9afe() : m.choose_ce_export_folder_50cb12()}</Button>
      {pkg && <>
        <p className="break-all text-sm">{pkg.manifest.snapshotId}<span className="text-muted-foreground"> · {pkg.files.size} {m.files_2d4a2a()}</span></p>
        <div className="space-y-2"><Label htmlFor="ce-source">{m.source_site_cb88ee()}</Label><Select value={source} disabled={busy} onValueChange={id => chooseSource(pkg, id)}><SelectTrigger id="ce-source"><SelectValue /></SelectTrigger><SelectContent>{pkg.sites.map(s => <SelectItem key={s.id} value={s.id}>{s.domain} · {s.timezone}</SelectItem>)}</SelectContent></Select><p className="text-xs text-muted-foreground">{m.import_into_a9fc80()} {site.domain}{m.enter_all_time_boundaries_in_2b1c1a()}</p></div>
        <div className="grid gap-4 sm:grid-cols-2"><div className="min-w-0 space-y-2"><Label htmlFor="ce-start">{m.raw_data_start_utc_53d09e()}</Label><Input className="min-w-0 w-full" id="ce-start" type="datetime-local" value={start} disabled={busy} onChange={e => setStart(e.target.value)} /></div><div className="min-w-0 space-y-2"><Label htmlFor="ce-end">{m.end_time_exclusive_utc_e87d24()}</Label><Input className="min-w-0 w-full" id="ce-end" type="datetime-local" value={end} disabled={busy} onChange={e => setEnd(e.target.value)} /></div></div>
        <p className="text-xs leading-5 text-muted-foreground">{m.confirm_the_range_contains_complete_a9d233()}</p>
        <Button iconLeft={<Upload />} disabled={busy || !start || !end} aria-busy={upload.isPending} onClick={() => upload.mutate()}>{upload.isPending ? m.uploading_value_da00b5({p0: progress}) : m.upload_resume_and_validate_d515b2()}</Button>
      </>}
      {upload.isPending && <div role="status" className="h-1.5 overflow-hidden rounded-full bg-muted"><div className="h-full bg-primary" style={{ width: `${progress}%` }} /></div>}
      {(error || upload.error) && <p role="alert" className="break-words text-sm text-destructive">{error || upload.error?.message}</p>}
      {upload.isSuccess && <p role="status" className="flex items-center gap-2 text-sm text-success"><Check className="size-4" />{m.files_received_review_the_validation_ad0855()}</p>}
      <p className="text-xs leading-5 text-muted-foreground">{m.after_an_interruption_select_the_522cb5()}</p>
    </div>}
    <div className="border-t border-border pt-4">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2"><h3 className="text-sm font-medium">{m.ce_migrations_8cf494()}</h3>{runs.data?.some(r => r.state === 'revoked') && <Button variant="ghost" size="sm" aria-pressed={showRemoved} onClick={() => setShowRemoved(!showRemoved)}>{showRemoved ? m.hide_removed_imports_e41c35() : m.show_removed_imports_2a6c5f()}</Button>}</div>
      {runs.isPending ? <Skeleton className="h-20" /> : runs.error ? <ErrorState error={runs.error} retry={() => runs.refetch()} /> : visible.length ? <div className="divide-y divide-border">{visible.map(run => <div key={run.id} className="flex flex-wrap items-center gap-2 py-3 first:pt-0 last:pb-0"><div className="min-w-0 flex-1 basis-44"><p className="break-all text-sm font-medium">{run.snapshotId}</p><p className="mt-1 text-xs leading-5 text-muted-foreground">{labels[run.state]} {m.source_site_aa6f4c()} {run.sourceSiteId}{run.state === 'uploading' ? m.value_received_2b40d5({p0: size(run.progress.received)}) : run.summary ? m.value_events_value_sessions_47d802({p0: count(run.summary.events), p1: count(run.summary.sessions)}) : ''}</p>{run.error && <p className="mt-1 break-words text-xs text-destructive">{run.error}</p>}</div><div className="flex gap-1">
        {['ready', 'published'].includes(run.state) && <Button variant="ghost" size="sm" iconLeft={<Eye />} onClick={e => { opener.current = e.currentTarget; action.reset(); setSelected(run); }}>{m.preview_13d61f()}</Button>}
        {canManage && (['ready','published'].includes(run.state) || run.configuration) && <Button variant="ghost" size="sm" iconLeft={<Settings2 />} onClick={e=>{opener.current=e.currentTarget;setConfiguring(run);}}>{m.configuration_148d19()}</Button>}
        {canManage && run.state === 'failed' && <Button variant="ghost" size="sm" iconLeft={<RotateCcw />} disabled={action.isPending} onClick={() => action.mutate({ run, action: 'retry' })}>{m.retry_b8784c()}</Button>}
        {canManage && !['revoked', 'revoking', 'processing'].includes(run.state) && <Button variant="ghost" size="icon-32" aria-label={m.remove_ce_snapshot_value_fcc847({p0: run.snapshotId})} disabled={action.isPending || busy} onClick={e => { opener.current = e.currentTarget; action.reset(); setRemoving(run); }}><Trash2 className="size-4" /></Button>}
      </div></div>)}</div> : <p className="py-4 text-sm text-muted-foreground">{m.no_ce_raw_data_migrations_ef7b46()}</p>}
      {action.error && !selected && !removing && <p role="alert" className="mt-3 text-sm text-destructive">{action.error.message}</p>}
    </div>
    {configuring&&<CeConfigurationDialog key={configuring.id} siteId={site.id} run={configuring} onClose={()=>setConfiguring(null)} restoreFocus={restoreFocus}/>}
    <Dialog open={!!selected} onOpenChange={open => { if (!open && !action.isPending) setSelected(null); }}><DialogContent onCloseAutoFocus={restoreFocus} className="max-h-[85dvh] overflow-y-auto sm:max-w-2xl"><DialogHeader><DialogTitle>{m.review_ce_migration_3c4937()}</DialogTitle><DialogDescription className="break-all">{selected?.snapshotId} {m.check_the_complete_range_before_24e81a()}</DialogDescription></DialogHeader>
      {preview.isPending ? <Skeleton className="h-40" /> : preview.error ? <ErrorState error={preview.error} /> : preview.data && <>
        <div className="flex flex-wrap gap-x-8 gap-y-2 text-sm"><span>{m.raw_events_e54915()} <strong className="ml-2 tabular-nums">{count(preview.data.summary.events)}</strong></span><span>{m.sessions_a63280()} <strong className="ml-2 tabular-nums">{count(preview.data.summary.sessions)}</strong></span></div>
        <CoverageRanges ranges={preview.data.ranges} />
        {preview.data.conflicts.length > 0 && <div role="alert" className="rounded-md bg-destructive/5 p-3 text-sm leading-6 text-destructive">{[...new Set(preview.data.conflicts.map(c => reasons[c.reason] || c.reason))].map(reason => <p key={reason}>{reason}</p>)}</div>}
        <p className="text-xs leading-5 text-muted-foreground">{count(preview.data.summary.uncertain_order_sessions)} {m.sessions_have_ambiguous_event_order_c7d930()}{preview.data.summary.excludedHistorySources} {m.incomplete_legacy_imports_were_excluded_19fcbd()}</p>
        <p className="text-xs leading-5 text-muted-foreground">{m.review_and_apply_configuration_separately_df6c00()}</p>
        {action.error && <p role="alert" className="text-sm text-destructive">{action.error.message}</p>}
        {canManage && preview.data.state === 'ready' && <div className="flex flex-wrap justify-end gap-2"><Button variant="ghost" disabled={action.isPending} onClick={() => setSelected(null)}>{m.back_572cf4()}</Button><Button disabled={!preview.data.canPublish || action.isPending} aria-busy={action.isPending} onClick={() => action.mutate({ run: selected!, action: 'publish' })}>{action.isPending ? m.publishing_d8d0b8() : m.publish_analytics_data_352381()}</Button></div>}
      </>}
    </DialogContent></Dialog>
    <Dialog open={!!removing} onOpenChange={open => { if (!open && !action.isPending) setRemoving(null); }}><DialogContent onCloseAutoFocus={restoreFocus}><DialogHeader><DialogTitle>{m.remove_this_ce_migration_a40376()}</DialogTitle><DialogDescription>{m.deletes_this_migration_s_files_475cbb()}</DialogDescription></DialogHeader><p className="break-all text-sm">{removing?.snapshotId}</p>{action.error && <p role="alert" className="text-sm text-destructive">{action.error.message}</p>}<div className="flex justify-end gap-2"><Button variant="ghost" disabled={action.isPending} onClick={() => setRemoving(null)}>{m.cancel_2cd0f3()}</Button><Button variant="destructive" disabled={action.isPending} onClick={() => action.mutate({ run: removing!, action: 'revoke' })}>{action.isPending ? m.removing_1722f3() : m.remove_migration_d89c3b()}</Button></div></DialogContent></Dialog>
  </div>;
}
