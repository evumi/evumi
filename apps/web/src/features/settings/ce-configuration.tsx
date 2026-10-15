import { goalRuleLabel, type GoalDefinition } from '@evumi/shared';
import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Button } from '@evumi/ui/components/button';
import { Checkbox } from '@evumi/ui/components/checkbox';
import { Input } from '@evumi/ui/components/input';
import { Label } from '@evumi/ui/components/label';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from '@evumi/ui/components/dialog';
import { Skeleton } from '@evumi/ui/components/skeleton';
import { ErrorState } from '@evumi/ui';
import { api } from '../../lib/api';

type Item = { key: string; type: string; label: string; before: unknown; after: unknown; state: 'add'|'update'|'unchanged'|'conflict'|'unsupported'; reason?: string };
type Record = { state: 'applied'|'rolled-back'; appliedAt: number; rolledBackAt: number|null; changes: Item[]; conflicts: string[]; canRollback: boolean };
type Result = { preview: { token: string; sourceDomain: string; items: Item[]; notices: string[]; missingTables: string[]; missingColumns: {[key:string]:string[]} }|null; application: Record|null };
const labels = { add:'新增', update:'更新', unchanged:'已一致', conflict:'冲突', unsupported:'未支持' };
function describe(value: unknown, type?: string): string {
  if (type === 'allowedHostnames') return value === null ? '不限制主机名' : Array.isArray(value) && !value.length ? '拒绝所有主机名' : (value as string[]).join('、');
  if (value === null || value === undefined) return '无';
  if (Array.isArray(value)) return value.length ? value.join('、') : '无';
  if (typeof value === 'object') { const g = value as {name?:string;kind?:string;value?:string}; return `${g.name} · ${goalRuleLabel(value as GoalDefinition)}`; }
  return String(value);
}
export function CeConfigurationDialog({siteId,run,onClose,restoreFocus}:{siteId:string;run:{id:string;snapshotId:string};onClose:()=>void;restoreFocus:(event:Event)=>void}) {
  const base = `/api/sites/${siteId}/ce-imports/${run.id}/configuration`, client = useQueryClient();
  const [keys,setKeys] = useState<string[]>([]), [search,setSearch] = useState(''), [page,setPage] = useState(0), [confirmRollback,setConfirmRollback] = useState(false);
  const query = useQuery({queryKey:['ce-configuration',siteId,run.id],queryFn:()=>api<Result>(base),refetchOnWindowFocus:false,staleTime:Infinity});
  useEffect(()=>{setKeys([]);setPage(0);},[query.data?.preview?.token]);
  const action = useMutation({mutationFn:(kind:'apply'|'rollback')=>api<Result>(base+'/'+kind,kind==='apply'?{token:query.data!.preview!.token,keys}:{}),onSuccess:data=>{client.setQueryData(['ce-configuration',siteId,run.id],data);setKeys([]);setConfirmRollback(false);void client.invalidateQueries({predicate:q=>q.queryKey.includes(siteId)&&q.queryKey[0]!=='ce-configuration'});}});
  const p=query.data?.preview, record=query.data?.application;
  const items=(p?.items||record?.changes||[]).filter(i=>(i.label+' '+describe(i.after,i.type)).toLocaleLowerCase().includes(search.toLocaleLowerCase())), pages=Math.max(1,Math.ceil(items.length/10));
  const visible=items.slice(page*10,(page+1)*10), canSelect=(i:Item)=>['add','update'].includes(i.state);
  const selectedCount=keys.length;
  return <Dialog open onOpenChange={open=>{if(!open&&!action.isPending)onClose();}}><DialogContent onCloseAutoFocus={restoreFocus} className="max-h-[90dvh] overflow-y-auto sm:max-w-2xl"><DialogHeader><DialogTitle>迁移站点配置</DialogTitle><DialogDescription className="break-all">{run.snapshotId}{p?` · ${p.sourceDomain}`:''}</DialogDescription></DialogHeader>
    {query.isPending?<Skeleton className="h-40"/>:query.error?<ErrorState error={query.error} retry={()=>query.refetch()}/>:<>
      {p&&<p className="text-sm leading-6 text-muted-foreground">选择要应用到当前站点的配置。统计数据需要另行发布；未支持或冲突的项目会保留在源包，不会自动应用。</p>}
      {record&&<div role="status" className="text-sm leading-6"><p className="font-medium">{record.state==='applied'?'配置已应用':'配置已撤销'}</p><p className="mt-1 text-xs text-muted-foreground">{new Date(record.appliedAt).toLocaleString()} · {record.changes.length} 项</p></div>}
      {items.length>10||search?<Input aria-label="搜索迁移配置" placeholder="搜索配置名称或规则" value={search} onChange={e=>{setSearch(e.target.value);setPage(0);}}/>:null}
      <div className="divide-y divide-border" aria-label="配置变更列表">{visible.map(item=><div key={item.key} className="py-3 first:pt-0 last:pb-0">
        <div className="flex items-start gap-3">{p&&<Checkbox className="mt-3.5 sm:mt-0.5" id={'ce-config-'+item.key} aria-label={`应用 ${item.label}`} disabled={!canSelect(item)||action.isPending} checked={keys.includes(item.key)} onCheckedChange={checked=>setKeys(k=>checked?[...k,item.key]:k.filter(v=>v!==item.key))}/>}
          <div className="min-w-0 flex-1"><div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">{p?<Label htmlFor={'ce-config-'+item.key} className="flex min-h-11 flex-1 items-center break-words leading-5 sm:min-h-0">{item.label}</Label>:<span className="text-sm font-medium">{item.label}</span>}{p&&<span className={`text-xs ${['conflict','unsupported'].includes(item.state)?'text-destructive':'text-muted-foreground'}`}>{labels[item.state]}</span>}</div>
            <dl className="mt-2 grid gap-2 text-xs leading-5 sm:grid-cols-2"><div><dt className="text-muted-foreground">{record?'应用前':'当前'}</dt><dd className="break-words">{describe(item.before,item.type)}</dd></div><div><dt className="text-muted-foreground">{record?'应用值':'导入后'}</dt><dd className="break-words">{describe(item.after,item.type)}</dd></div></dl>
            {item.reason&&<p className="mt-2 text-xs leading-5 text-destructive">{item.reason}</p>}
          </div>
        </div>
      </div>)}</div>
      {!items.length&&<p className="py-3 text-sm text-muted-foreground">{search?'没有匹配的配置':'没有可迁移的配置'}</p>}
      {pages>1&&<div className="flex items-center justify-between gap-2"><span className="text-xs text-muted-foreground">{page+1} / {pages}</span><div className="flex gap-1"><Button variant="ghost" size="sm" disabled={page===0} onClick={()=>setPage(page-1)}>上一页</Button><Button variant="ghost" size="sm" disabled={page+1>=pages} onClick={()=>setPage(page+1)}>下一页</Button></div></div>}
      {p&&<div className="space-y-2 border-t border-border pt-3 text-xs leading-5 text-muted-foreground">{p.notices.map((n,i)=><p key={i}>{n}</p>)}{p.missingTables.length>0&&<p>源实例缺少 {p.missingTables.length} 张配置表，此部分未迁移。</p>}{Object.keys(p.missingColumns).length>0&&<p>部分源配置字段缺失，相关选项保持原设置。</p>}</div>}
      {record?.state==='applied'&&<p className="text-xs leading-5 text-muted-foreground">撤销会恢复本次修改的字段，并移除本次新增的目标；其他设置不变。移除统计数据不会撤销配置。</p>}
      {!!record?.conflicts.length&&<p role="alert" className="text-sm leading-6 text-destructive">这些项目在应用后有修改，暂时不能整体撤销：{record.conflicts.join('、')}。请先核对设置；当前修改会保留。</p>}
      {action.error&&<p role="alert" className="text-sm leading-6 text-destructive">{action.error.message}</p>}
      {confirmRollback?<div className="space-y-3 border-t border-border pt-3"><p className="text-sm">确认撤销这 {record!.changes.length} 项配置变更？</p><div className="flex flex-wrap justify-end gap-2"><Button variant="ghost" disabled={action.isPending} onClick={()=>setConfirmRollback(false)}>取消</Button><Button variant="destructive" aria-busy={action.isPending} disabled={action.isPending} onClick={()=>action.mutate('rollback')}>{action.isPending?'正在撤销…':'确认撤销配置'}</Button></div></div>:<div className="flex flex-wrap items-center justify-end gap-2"><Button variant="ghost" disabled={action.isPending} onClick={onClose}>关闭</Button><Button variant="ghost" disabled={action.isPending||query.isFetching} onClick={()=>{setKeys([]);action.reset();void query.refetch();}}>{p?'刷新预览':'刷新状态'}</Button>{p&&<Button disabled={!selectedCount||action.isPending||query.isFetching} aria-busy={action.isPending} onClick={()=>action.mutate('apply')}>{action.isPending?'正在应用…':`应用所选 ${selectedCount} 项`}</Button>}{record?.state==='applied'&&<Button variant="outline" disabled={!record.canRollback||action.isPending||query.isFetching} onClick={()=>setConfirmRollback(true)}>撤销配置变更</Button>}</div>}
    </>}
  </DialogContent></Dialog>;
}
