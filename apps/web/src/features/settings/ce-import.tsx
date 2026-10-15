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
import { api, ApiError } from '../../lib/api';

type Package = { files: Map<string, File>; text: string; checksum: string; manifest: { snapshotId: string; files: { filename: string; bytes: number; siteId: string; day: string; table: string }[]; config: { bytes: number }; createdAt: string }; sites: { id: string; domain: string; timezone: string }[] };
type Summary = { events: string; sessions: string; uncertain_order_sessions: string; excludedHistorySources: number; configuration: string };
type Run = { configuration: 'applied'|'rolled-back'|null; id: string; snapshotId: string; sourceSiteId: string; state: string; error: string | null; progress: { received: number; verified: number; total: number }; bytes: number; summary: Summary | null };
type Preview = { id: string; state: string; summary: Summary; canPublish: boolean; conflicts: { reason: string }[]; ranges: { import_id: string; dataset: string; start_at: number | string; end_at: number | string }[] };
const datasets: Record<string, string> = { imported_visitors: '总览', imported_sources: '来源', imported_pages: '页面', imported_entry_pages: '入口页面', imported_exit_pages: '出口页面', imported_custom_events: '事件', imported_locations: '地理位置', imported_devices: '设备', imported_browsers: '浏览器', imported_operating_systems: '操作系统' };
function CoverageRanges({ ranges }: { ranges: Preview['ranges'] }) {
  const grouped = new Map<string, { raw: boolean; start: number | string; end: number | string; names: string[] }>();
  for (const r of ranges) {
    const key = `${r.import_id}:${r.start_at}:${r.end_at}`, group = grouped.get(key) ?? { raw: r.dataset === 'ce-raw', start: r.start_at, end: r.end_at, names: [] };
    group.names.push(datasets[r.dataset] || r.dataset); grouped.set(key, group);
  }
  return <div className="divide-y divide-border" aria-label="CE 迁移范围">{[...grouped.entries()].map(([key, r]) => <div key={key} className="py-3 first:pt-0 last:pb-0"><p className="text-sm font-medium">{r.raw ? '原始事件与会话' : '已完成的历史汇总'}</p>{!r.raw && <p className="mt-1 text-xs leading-5 text-muted-foreground">{r.names.join('、')}</p>}<dl className="mt-2 grid gap-2 text-xs sm:grid-cols-2"><div><dt className="text-muted-foreground">开始（UTC）</dt><dd className="mt-1 tabular-nums">{rangeDate(r.start)}</dd></div><div><dt className="text-muted-foreground">截止（不含，UTC）</dt><dd className="mt-1 tabular-nums">{rangeDate(r.end)}</dd></div></dl></div>)}</div>;
}
const labels: Record<string, string> = { uploading: '等待上传 / 可续传', queued: '等待后台校验', processing: '正在校验', ready: '待发布', published: '已发布', failed: '校验失败', revoking: '正在移除', revoked: '已移除' };
const reasons: Record<string, string> = { unfinished_coverage: '覆盖范围包含尚未结束的时间', overlapping_source_coverage: '导出包中的原始数据与历史范围重叠', published_coverage: '与已发布的导入范围重叠', existing_event_coverage: '与现有采集数据重叠' };
const utcInput = (n: number) => new Date(n).toISOString().slice(0, 16);
const utc = (v: string) => Date.parse(v + ':00Z');
const count = (v: string) => BigInt(v).toLocaleString();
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
      if (files.length > 40003) throw new Error('目录文件过多，请拆分导出站点');
      const map = new Map<string, File>();
      for (const f of Array.from(files)) {
        const relative = f.webkitRelativePath.split('/');
        if (relative.length !== 2 || map.has(f.name)) throw new Error('请选择导出包本身的目录，不能包含嵌套目录或重复文件');
        map.set(f.name, f);
      }
      const manifestFile = map.get('manifest.json'), checksumFile = map.get('manifest.sha256'), configFile = map.get('config.json');
      if (!manifestFile || !checksumFile || !configFile || manifestFile.size > 8 * 1024 ** 2 || configFile.size > 16 * 1024 ** 2 || checksumFile.size > 128) throw new Error('未找到完整的 CE 导出包，请使用 Evumi 的 CE 导出命令');
      const text = await manifestFile.text(), checksum = (await checksumFile.text()).trim(), manifest = JSON.parse(text), config = JSON.parse(await configFile.text());
      if (manifest.format !== 'mizu-plausible-ce/1' || manifest.state !== 'complete' || !Array.isArray(manifest.files) || !Array.isArray(config.tables?.sites)) throw new Error('导出包尚未完成，或格式不受支持');
      const expected = ['manifest.json', 'manifest.sha256', 'config.json', ...manifest.files.map((f: any) => f.filename)];
      if (expected.length !== map.size || expected.some(n => !map.has(n)) || manifest.files.some((f: any) => map.get(f.filename)!.size !== f.bytes)) throw new Error('目录缺少文件或文件大小有变化，请重新完成导出');
      const p: Package = { files: map, text, checksum, manifest, sites: config.tables.sites };
      setPackage(p); chooseSource(p, p.sites[0]!.id);
    } catch (e) { setError(e instanceof Error ? e.message : '无法读取导出目录'); }
    finally { setReading(false); if (input.current) input.current.value = ''; }
  }
  const upload = useMutation({ mutationFn: async () => {
    if (!pkg) throw new Error('请选择导出目录');
    const mapping = pkg.sites.find(s => s.id === source)!;
    if (!mapping || !Number.isFinite(utc(start)) || !Number.isFinite(utc(end)) || utc(start) >= utc(end)) throw new Error('请输入有效的 UTC 覆盖范围');
    const run = await api<{ id: string; state: string; chunkBytes: number; files: { filename: string; received: number; verified: number }[] }>(base, { manifestText: pkg.text, manifestChecksum: pkg.checksum, sourceSiteId: source, timezone: mapping.timezone, start: utc(start), end: utc(end) });
    if (run.state === 'uploading') {
      const total = pkg.manifest.config.bytes + pkg.manifest.files.reduce((n, f) => n + f.bytes, 0);
      let received = run.files.reduce((n, f) => n + f.received, 0); setProgress(Math.round(received / total * 100));
      for (const f of run.files) {
        const file = pkg.files.get(f.filename)!; let offset = f.received;
        while (offset < file.size) {
          const response = await fetch(`${base}/${run.id}/files/${encodeURIComponent(f.filename)}?offset=${offset}`, { method: 'PUT', credentials: 'same-origin', headers: { 'content-type': 'application/octet-stream' }, body: file.slice(offset, offset + run.chunkBytes) });
          const data = await response.json(); if (!response.ok) throw new ApiError(response.status, data.error || '上传中断，请重新选择同一目录后续传');
          if (data.received <= offset) throw new Error('上传进度异常，请重试');
          received += data.received - offset; offset = data.received; setProgress(Math.round(received / total * 100));
        }
      }
      await api(`${base}/${run.id}/complete`, {});
    }
    setPackage(null); setProgress(100);
  }, onSettled: refresh });
  const action = useMutation({ mutationFn: ({ run, action }: { run: Run; action: string }) => api(`${base}/${run.id}/${action}`, {}), onSuccess: () => { setSelected(null); setRemoving(null); }, onSettled: refresh });
  const preview = useQuery({ queryKey: ['ce-import-preview', site.id, selected?.id], enabled: !!selected, queryFn: () => api<Preview>(`${base}/${selected!.id}/preview`, {}) });
  const busy = reading || upload.isPending, visible = runs.data?.filter(r => showRemoved || r.state !== 'revoked') ?? [];
  return <div className="space-y-5">
    <p className="text-sm leading-6 text-muted-foreground">从 CE v3.2.1 的只读快照导出目录，迁移原始事件、会话及已完成的历史导入。配置会随包保留，管理员可在校验后预览并选择应用。</p>
    {canManage && <div className="max-w-xl space-y-4">
      <Input ref={input} type="file" multiple {...{ webkitdirectory: '' } as Record<string, string>} className="hidden" aria-label="CE 导出目录" disabled={busy} onChange={e => void select(e.target.files)} />
      <Button ref={trigger} variant="outline" iconLeft={<FolderOpen />} disabled={busy} onClick={() => input.current?.click()}>{reading ? '读取目录…' : pkg ? '重新选择目录' : '选择 CE 导出目录'}</Button>
      {pkg && <>
        <p className="break-all text-sm">{pkg.manifest.snapshotId}<span className="text-muted-foreground"> · {pkg.files.size} 个文件</span></p>
        <div className="space-y-2"><Label htmlFor="ce-source">来源站点</Label><Select value={source} disabled={busy} onValueChange={id => chooseSource(pkg, id)}><SelectTrigger id="ce-source"><SelectValue /></SelectTrigger><SelectContent>{pkg.sites.map(s => <SelectItem key={s.id} value={s.id}>{s.domain} · {s.timezone}</SelectItem>)}</SelectContent></Select><p className="text-xs text-muted-foreground">导入到 {site.domain}；所有时间边界按 UTC 输入。</p></div>
        <div className="grid gap-4 sm:grid-cols-2"><div className="min-w-0 space-y-2"><Label htmlFor="ce-start">原始数据开始（UTC）</Label><Input className="min-w-0 w-full" id="ce-start" type="datetime-local" value={start} disabled={busy} onChange={e => setStart(e.target.value)} /></div><div className="min-w-0 space-y-2"><Label htmlFor="ce-end">截止时间（不含，UTC）</Label><Input className="min-w-0 w-full" id="ce-end" type="datetime-local" value={end} disabled={busy} onChange={e => setEnd(e.target.value)} /></div></div>
        <p className="text-xs leading-5 text-muted-foreground">确认范围包含完整会话，且结束于已完成的切换时间。不会截断越界会话；与当前采集或已发布历史重叠时，会阻止发布。</p>
        <Button iconLeft={<Upload />} disabled={busy || !start || !end} aria-busy={upload.isPending} onClick={() => upload.mutate()}>{upload.isPending ? `正在上传 · ${progress}%` : '上传 / 续传并校验'}</Button>
      </>}
      {upload.isPending && <div role="status" className="h-1.5 overflow-hidden rounded-full bg-muted"><div className="h-full bg-primary" style={{ width: `${progress}%` }} /></div>}
      {(error || upload.error) && <p role="alert" className="break-words text-sm text-destructive">{error || upload.error?.message}</p>}
      {upload.isSuccess && <p role="status" className="flex items-center gap-2 text-sm text-success"><Check className="size-4" />文件已接收，请在下方查看校验结果</p>}
      <p className="text-xs leading-5 text-muted-foreground">中断后选择同一目录、来源和时间范围即可续传。服务端校验通过后，才可预览和发布。</p>
    </div>}
    <div className="border-t border-border pt-4">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2"><h3 className="text-sm font-medium">CE 迁移记录</h3>{runs.data?.some(r => r.state === 'revoked') && <Button variant="ghost" size="sm" aria-pressed={showRemoved} onClick={() => setShowRemoved(!showRemoved)}>{showRemoved ? '隐藏已移除' : '显示已移除'}</Button>}</div>
      {runs.isPending ? <Skeleton className="h-20" /> : runs.error ? <ErrorState error={runs.error} retry={() => runs.refetch()} /> : visible.length ? <div className="divide-y divide-border">{visible.map(run => <div key={run.id} className="flex flex-wrap items-center gap-2 py-3 first:pt-0 last:pb-0"><div className="min-w-0 flex-1 basis-44"><p className="break-all text-sm font-medium">{run.snapshotId}</p><p className="mt-1 text-xs leading-5 text-muted-foreground">{labels[run.state]} · 来源站点 {run.sourceSiteId}{run.state === 'uploading' ? ` · ${size(run.progress.received)} 已接收` : run.summary ? ` · ${count(run.summary.events)} 事件 / ${count(run.summary.sessions)} 会话` : ''}</p>{run.error && <p className="mt-1 break-words text-xs text-destructive">{run.error}</p>}</div><div className="flex gap-1">
        {['ready', 'published'].includes(run.state) && <Button variant="ghost" size="sm" iconLeft={<Eye />} onClick={e => { opener.current = e.currentTarget; action.reset(); setSelected(run); }}>预览</Button>}
        {canManage && (['ready','published'].includes(run.state) || run.configuration) && <Button variant="ghost" size="sm" iconLeft={<Settings2 />} onClick={e=>{opener.current=e.currentTarget;setConfiguring(run);}}>配置</Button>}
        {canManage && run.state === 'failed' && <Button variant="ghost" size="sm" iconLeft={<RotateCcw />} disabled={action.isPending} onClick={() => action.mutate({ run, action: 'retry' })}>重试</Button>}
        {canManage && !['revoked', 'revoking', 'processing'].includes(run.state) && <Button variant="ghost" size="icon-32" aria-label={`移除 CE 快照 ${run.snapshotId}`} disabled={action.isPending || busy} onClick={e => { opener.current = e.currentTarget; action.reset(); setRemoving(run); }}><Trash2 className="size-4" /></Button>}
      </div></div>)}</div> : <p className="py-4 text-sm text-muted-foreground">暂无 CE 原始迁移记录</p>}
      {action.error && !selected && !removing && <p role="alert" className="mt-3 text-sm text-destructive">{action.error.message}</p>}
    </div>
    {configuring&&<CeConfigurationDialog key={configuring.id} siteId={site.id} run={configuring} onClose={()=>setConfiguring(null)} restoreFocus={restoreFocus}/>}
    <Dialog open={!!selected} onOpenChange={open => { if (!open && !action.isPending) setSelected(null); }}><DialogContent onCloseAutoFocus={restoreFocus} className="max-h-[85dvh] overflow-y-auto sm:max-w-2xl"><DialogHeader><DialogTitle>检查 CE 原始迁移</DialogTitle><DialogDescription className="break-all">{selected?.snapshotId} · 发布前核对完整范围</DialogDescription></DialogHeader>
      {preview.isPending ? <Skeleton className="h-40" /> : preview.error ? <ErrorState error={preview.error} /> : preview.data && <>
        <div className="flex flex-wrap gap-x-8 gap-y-2 text-sm"><span>原始事件 <strong className="ml-2 tabular-nums">{count(preview.data.summary.events)}</strong></span><span>会话 <strong className="ml-2 tabular-nums">{count(preview.data.summary.sessions)}</strong></span></div>
        <CoverageRanges ranges={preview.data.ranges} />
        {preview.data.conflicts.length > 0 && <div role="alert" className="rounded-md bg-destructive/5 p-3 text-sm leading-6 text-destructive">{[...new Set(preview.data.conflicts.map(c => reasons[c.reason] || c.reason))].map(reason => <p key={reason}>{reason}</p>)}</div>}
        <p className="text-xs leading-5 text-muted-foreground">{count(preview.data.summary.uncertain_order_sessions)} 个会话存在同秒事件顺序歧义，不参与顺序漏斗和路径分析。{preview.data.summary.excludedHistorySources} 个未完成的旧导入已排除。历史汇总无法还原事件顺序。</p>
        <p className="text-xs leading-5 text-muted-foreground">配置通过迁移记录的「配置」按钮单独预览并选择应用。账户、Google 连接和分享凭据需要重新配置；这次发布只迁移统计数据。</p>
        {action.error && <p role="alert" className="text-sm text-destructive">{action.error.message}</p>}
        {canManage && preview.data.state === 'ready' && <div className="flex flex-wrap justify-end gap-2"><Button variant="ghost" disabled={action.isPending} onClick={() => setSelected(null)}>返回</Button><Button disabled={!preview.data.canPublish || action.isPending} aria-busy={action.isPending} onClick={() => action.mutate({ run: selected!, action: 'publish' })}>{action.isPending ? '正在发布…' : '发布统计数据'}</Button></div>}
      </>}
    </DialogContent></Dialog>
    <Dialog open={!!removing} onOpenChange={open => { if (!open && !action.isPending) setRemoving(null); }}><DialogContent onCloseAutoFocus={restoreFocus}><DialogHeader><DialogTitle>移除这次 CE 迁移？</DialogTitle><DialogDescription>删除这次迁移的文件、原始事件、会话及历史汇总。站点自身采集的数据会保留。若后台仍在处理，会完成处理后自动移除。已应用的配置会保留，仍可从已移除记录的「配置」中查看或撤销。</DialogDescription></DialogHeader><p className="break-all text-sm">{removing?.snapshotId}</p>{action.error && <p role="alert" className="text-sm text-destructive">{action.error.message}</p>}<div className="flex justify-end gap-2"><Button variant="ghost" disabled={action.isPending} onClick={() => setRemoving(null)}>取消</Button><Button variant="destructive" disabled={action.isPending} onClick={() => action.mutate({ run: removing!, action: 'revoke' })}>{action.isPending ? '正在移除…' : '移除迁移'}</Button></div></DialogContent></Dialog>
  </div>;
}
