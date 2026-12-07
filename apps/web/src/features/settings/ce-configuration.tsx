import { getLocale } from "@evumi/i18n";
import * as m from "@evumi/i18n/messages";
import type { GoalDefinition } from '@evumi/shared';
import { formatGoalRule } from '../../lib/goal-rule';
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
const labels = { get add() { return m.new_0006d6(); }, get update() { return m.update_3055a0(); }, get unchanged() { return m.already_matches_47db22(); }, get conflict() { return m.conflict_45fb95(); }, get unsupported() { return m.unsupported_f20094(); } };
function describe(value: unknown, type?: string): string {
  const sep = m.list_separator();
  if (type === 'allowedHostnames') return value === null ? m.all_hostnames_allowed_6aaa3a() : Array.isArray(value) && !value.length ? m.all_hostnames_rejected_65193c() : (value as string[]).join(sep);
  if (value === null || value === undefined) return m.none_484d55();
  if (Array.isArray(value)) return value.length ? value.join(sep) : m.none_484d55();
  if (typeof value === 'object') { const g = value as {name?:string;kind?:string;value?:string}; return `${g.name} · ${formatGoalRule(value as GoalDefinition)}`; }
  return String(value);
}
export function CeConfigurationDialog({siteId,run,onClose,restoreFocus}:{siteId:string;run:{id:string;snapshotId:string};onClose:()=>void;restoreFocus:(event:Event)=>void}) {
  const base = `/api/sites/${siteId}/ce-imports/${run.id}/configuration`, client = useQueryClient();
  const [keys,setKeys] = useState<string[]>([]), [search,setSearch] = useState(''), [page,setPage] = useState(0), [confirmRollback,setConfirmRollback] = useState(false);
  const query = useQuery({queryKey:['ce-configuration',siteId,run.id],queryFn:()=>api<Result>(base),refetchOnWindowFocus:false,staleTime:Infinity});
  useEffect(()=>{setKeys([]);setPage(0);},[query.data?.preview?.token]);
  const action = useMutation({meta:{successMessage:m.configuration_updated_f3019e()},mutationFn:(kind:'apply'|'rollback')=>api<Result>(base+'/'+kind,kind==='apply'?{token:query.data!.preview!.token,keys}:{}),onSuccess:data=>{client.setQueryData(['ce-configuration',siteId,run.id],data);setKeys([]);setConfirmRollback(false);void client.invalidateQueries({predicate:q=>q.queryKey.includes(siteId)&&q.queryKey[0]!=='ce-configuration'});}});
  const p=query.data?.preview, record=query.data?.application;
  const items=(p?.items||record?.changes||[]).filter(i=>(i.label+' '+describe(i.after,i.type)).toLocaleLowerCase().includes(search.toLocaleLowerCase())), pages=Math.max(1,Math.ceil(items.length/10));
  const visible=items.slice(page*10,(page+1)*10), canSelect=(i:Item)=>['add','update'].includes(i.state);
  const selectedCount=keys.length;
  return <Dialog open onOpenChange={open=>{if(!open&&!action.isPending)onClose();}}><DialogContent onCloseAutoFocus={restoreFocus} className="max-h-[90dvh] overflow-y-auto sm:max-w-2xl"><DialogHeader><DialogTitle>{m.migrate_site_configuration_da719b()}</DialogTitle><DialogDescription className="break-all">{run.snapshotId}{p?` · ${p.sourceDomain}`:''}</DialogDescription></DialogHeader>
    {query.isPending?<Skeleton className="h-40"/>:query.error?<ErrorState error={query.error} retry={()=>query.refetch()}/>:<>
      {p&&<p className="text-sm leading-6 text-muted-foreground">{m.select_configuration_to_apply_to_328c1b()}</p>}
      {record&&<div role="status" className="text-sm leading-6"><p className="font-medium">{record.state==='applied'?m.configuration_applied_90b646():m.configuration_reverted_4587a8()}</p><p className="mt-1 text-xs text-muted-foreground">{new Date(record.appliedAt).toLocaleString(getLocale())} · {record.changes.length} {m.items_49ccde()}</p></div>}
      {items.length>10||search?<Input aria-label={m.search_migration_configuration_e29bed()} placeholder={m.search_names_or_rules_26f026()} value={search} onChange={e=>{setSearch(e.target.value);setPage(0);}}/>:null}
      <div className="divide-y divide-border" aria-label={m.configuration_changes_425f96()}>{visible.map(item=><div key={item.key} className="py-3 first:pt-0 last:pb-0">
        <div className="flex items-start gap-3">{p&&<Checkbox className="mt-3.5 sm:mt-0.5" id={'ce-config-'+item.key} aria-label={m.apply_value_ce2963({p0: item.label})} disabled={!canSelect(item)||action.isPending} checked={keys.includes(item.key)} onCheckedChange={checked=>setKeys(k=>checked?[...k,item.key]:k.filter(v=>v!==item.key))}/>}
          <div className="min-w-0 flex-1"><div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">{p?<Label htmlFor={'ce-config-'+item.key} className="flex min-h-11 flex-1 items-center break-words leading-5 sm:min-h-0">{item.label}</Label>:<span className="text-sm font-medium">{item.label}</span>}{p&&<span className={`text-xs ${['conflict','unsupported'].includes(item.state)?'text-destructive':'text-muted-foreground'}`}>{labels[item.state]}</span>}</div>
            <dl className="mt-2 grid gap-2 text-xs leading-5 sm:grid-cols-2"><div><dt className="text-muted-foreground">{record?m.before_9c7371():m.current_cb62eb()}</dt><dd className="break-words">{describe(item.before,item.type)}</dd></div><div><dt className="text-muted-foreground">{record?m.applied_value_c268ea():m.after_import_d8bccb()}</dt><dd className="break-words">{describe(item.after,item.type)}</dd></div></dl>
            {item.reason&&<p className="mt-2 text-xs leading-5 text-destructive">{item.reason}</p>}
          </div>
        </div>
      </div>)}</div>
      {!items.length&&<p className="py-3 text-sm text-muted-foreground">{search?m.no_matching_configuration_882b36():m.no_configuration_to_migrate_e49332()}</p>}
      {pages>1&&<div className="flex items-center justify-between gap-2"><span className="text-xs text-muted-foreground">{page+1} / {pages}</span><div className="flex gap-1"><Button variant="ghost" size="sm" disabled={page===0} onClick={()=>setPage(page-1)}>{m.previous_c9b9ae()}</Button><Button variant="ghost" size="sm" disabled={page+1>=pages} onClick={()=>setPage(page+1)}>{m.next_8a8542()}</Button></div></div>}
      {p&&<div className="space-y-2 border-t border-border pt-3 text-xs leading-5 text-muted-foreground">{p.notices.map((n,i)=><p key={i}>{n}</p>)}{p.missingTables.length>0&&<p>{m.the_source_instance_is_missing_05b916()} {p.missingTables.length} {m.configuration_tables_those_sections_were_8c56c1()}</p>}{Object.keys(p.missingColumns).length>0&&<p>{m.some_source_fields_are_missing_dd30f8()}</p>}</div>}
      {record?.state==='applied'&&<p className="text-xs leading-5 text-muted-foreground">{m.reverting_restores_changed_fields_and_6c61cd()}</p>}
      {!!record?.conflicts.length&&<p role="alert" className="text-sm leading-6 text-destructive">{m.ce_config_changed_after_apply({ items: record.conflicts.join(m.list_separator()) })}</p>}
      {action.error&&<p role="alert" className="text-sm leading-6 text-destructive">{action.error.message}</p>}
      {confirmRollback?<div className="space-y-3 border-t border-border pt-3"><p className="text-sm">{m.revert_these_2d77fe()} {record!.changes.length} {m.configuration_changes_74912b()}</p><div className="flex flex-wrap justify-end gap-2"><Button variant="ghost" disabled={action.isPending} onClick={()=>setConfirmRollback(false)}>{m.cancel_2cd0f3()}</Button><Button variant="destructive" aria-busy={action.isPending} disabled={action.isPending} onClick={()=>action.mutate('rollback')}>{action.isPending?m.reverting_d32f69():m.confirm_revert_71114c()}</Button></div></div>:<div className="flex flex-wrap items-center justify-end gap-2"><Button variant="ghost" disabled={action.isPending} onClick={onClose}>{m.close_3fd47e()}</Button><Button variant="ghost" disabled={action.isPending||query.isFetching} onClick={()=>{setKeys([]);action.reset();void query.refetch();}}>{p?m.refresh_preview_6edfd8():m.refresh_status_802a40()}</Button>{p&&<Button disabled={!selectedCount||action.isPending||query.isFetching} aria-busy={action.isPending} onClick={()=>action.mutate('apply')}>{action.isPending?m.applying_7c6fb6():m.apply_value_selected_items_1b3215({p0: selectedCount})}</Button>}{record?.state==='applied'&&<Button variant="outline" disabled={!record.canRollback||action.isPending||query.isFetching} onClick={()=>setConfirmRollback(true)}>{m.revert_configuration_changes_34f2a5()}</Button>}</div>}
    </>}
  </DialogContent></Dialog>;
}
