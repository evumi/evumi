import type { HistoryCoverage, HistoryExclusion } from '@evumi/shared';
import { Button } from '@evumi/ui/components/button';
import { Dialog,DialogTrigger,DialogContent,DialogHeader,DialogTitle,DialogDescription } from '@evumi/ui/components/dialog';
import { Database } from 'lucide-react';
const reasons:Record<HistoryExclusion['reason'],string>={disabled:'已关闭导入历史',unsupported_filters:'这些筛选条件无法在同一张历史汇总表中计算',unsupported_dimension:'导入文件不支持这个维度',dataset_missing:'未导入这项报表的数据集',dimension_missing:'导入文件缺少所需维度',timezone_mismatch:'报表与导入来源的时区不同',intraday:'按日汇总无法用于小时或分钟报表',partial_day:'此日期只选中了部分时间，无法拆分每日汇总',city_identifier:'历史城市编号尚未与城市名称对应'};
const datasets:Record<string,string>={visitors:'全站访问',sources:'来源',pages:'页面',entry_pages:'入口页面',exit_pages:'出口页面',custom_events:'自定义事件',locations:'地域',devices:'设备',browsers:'浏览器',operating_systems:'操作系统'};
const datasetLabel=(value:string)=>datasets[value.replace('imported_','')]||'历史数据';
const metricLabels:Record<string,string>={visitors:'访客',visits:'访问次数',pageviews:'页面浏览量',events:'事件次数',bounce_visits:'可计算跳出率的入口会话',bounces:'跳出次数',duration:'访问总时长'};
export function mergeHistory(items:(HistoryCoverage|undefined)[]):HistoryCoverage|undefined {
 const all=items.filter((x):x is HistoryCoverage=>!!x);
 if(!all.length)return;
 const unique=<T,>(rows:T[])=>[...new Map(rows.map(r=>[JSON.stringify(r),r])).values()];
 return {included:unique(all.flatMap(x=>x.included)),excluded:unique(all.flatMap(x=>x.excluded)),unavailableMetrics:unique(all.flatMap(x=>x.unavailableMetrics)),dailyAggregates:all.some(x=>x.dailyAggregates),groupedVisitors:all.some(x=>x.groupedVisitors),denominatorUnavailable:all.some(x=>x.denominatorUnavailable)};
}
export function HistoryNote({history,label='数据来源'}:{history?:HistoryCoverage;label?:string}) {
 if(!history || !history.included.length&&!history.excluded.length)return null;
 const exclusions=[...new Map(history.excluded.map(r=>[JSON.stringify([r.start,r.end,r.timezone,r.reason]),r])).values()];
 const date=(n:number,tz:string)=>new Date(n).toLocaleString('zh-CN',{timeZone:tz,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit'});
 return <div className="mt-3 flex min-w-0 items-center text-xs text-muted-foreground"><Dialog><DialogTrigger asChild><Button variant="ghost" size="sm" className="max-w-full justify-start gap-1.5 px-2 text-xs text-muted-foreground" aria-label={`${label}说明`} iconLeft={<Database/>}>{history.included.length?'含导入历史':'导入历史未计入'}{history.included.length>0&&history.excluded.length>0?' · 部分范围除外':''}</Button></DialogTrigger><DialogContent className="max-h-[85dvh] overflow-y-auto sm:max-w-lg"><DialogHeader><DialogTitle>{label}</DialogTitle><DialogDescription>当前报表所选日期与筛选条件下的数据范围。</DialogDescription></DialogHeader><div className="space-y-4 text-sm leading-6">{history.included.some(r=>r.source.startsWith('ga4:'))&&<p>含 GA4 日汇总：跳出率与参与时长采用 Google 的定义。采样、阈值及资源范围请查看导入记录，汇总不包含可还原的访问轨迹。</p>}{history.dailyAggregates&&<p>历史访客按日汇总相加，无法跨日期去重。{history.groupedVisitors?'同一访客可能出现在多个分组，分组相加也可能重复。':''}</p>}{history.denominatorUnavailable&&<p>历史分子与分母的覆盖范围不同，占比和转化率显示为「—」。</p>}{history.unavailableMetrics.length>0&&<p>文件未提供或数值超过精确显示范围的指标显示为「—」：{history.unavailableMetrics.map(k=>metricLabels[k]||k).join('、')}。</p>}{history.included.length>0&&<div><h3 className="mb-2 font-medium">已计入历史</h3><ul className="space-y-2 text-xs text-muted-foreground">{history.included.slice(0,100).map((r,i)=><li key={i}>{date(r.start,r.timezone)} – {date(r.end-1,r.timezone)}<br/>{r.timezone} · {datasetLabel(r.dataset)}</li>)}</ul></div>}{history.excluded.length>0&&<div><h3 className="mb-2 font-medium">未计入历史</h3><ul className="space-y-3 text-xs text-muted-foreground">{exclusions.slice(0,100).map((r,i)=><li key={i}><span className="text-foreground">{reasons[r.reason]}</span><br/>{date(r.start,r.timezone)} – {date(r.end-1,r.timezone)} · {r.timezone}</li>)}</ul></div>}</div></DialogContent></Dialog></div>;
}
