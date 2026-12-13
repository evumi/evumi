import { HttpError, object, string, validTimezone } from './index';
export const statsMetrics=['visitors','visits','pageviews','events','bounce_rate','visit_duration','views_per_visit','percentage','conversion_rate','group_conversion_rate','scroll_depth','time_on_page','total_revenue','average_revenue'] as const;
export type StatsMetric=typeof statsMetrics[number];
export const statsDimensions=['event:page','event:hostname','event:goal','event:name','visit:entry_page','visit:entry_page_hostname','visit:exit_page','visit:exit_page_hostname','visit:source','visit:referrer','visit:channel','visit:utm_source','visit:utm_medium','visit:utm_campaign','visit:utm_content','visit:utm_term','visit:device','visit:browser','visit:browser_version','visit:os','visit:os_version','visit:country','visit:region','visit:city','visit:country_name','visit:region_name','visit:city_name','time','time:minute','time:hour','time:day','time:week','time:month'] as const;
export type StatsDimension=typeof statsDimensions[number]|`event:props:${string}`;
export type StatsFilter=['is'|'is_not'|'contains'|'contains_not'|'matches'|'matches_not',StatsDimension,string[],{case_sensitive:boolean}?]|['and'|'or',StatsFilter[]]|['not'|'has_done'|'has_not_done',StatsFilter];
export type StatsQuery={site_id:string;metrics:StatsMetric[];date_range:string|[string,string];dimensions:StatsDimension[];filters:StatsFilter[];order_by:[string,'asc'|'desc'][];include:{imports?:boolean;time_labels?:boolean;total_rows?:boolean};pagination:{limit:number;offset:number}};
export type StatsScope={teamId:string;siteId:string;timezone:string;start:number;end:number};
export type StatsResult={results:{dimensions:(string|number)[];metrics:(number|null|object)[]}[];meta:Record<string,unknown>;query:StatsQuery};
export function validStatsDimension(value:unknown,filter=false):StatsDimension{
  if(typeof value!=='string'||!(statsDimensions.includes(value as any)||value.startsWith('event:props:')&&value.length>12&&value.length<=212)||filter&&value.startsWith('time'))throw new HttpError(400,'Invalid dimension: '+String(value).slice(0,220));
  return value as StatsDimension;
}
export function statsFilterHasDimension(f:StatsFilter,d:string):boolean {
  if(f[0]==='and'||f[0]==='or')return (f[1] as StatsFilter[]).some(child=>statsFilterHasDimension(child,d));
  if(f[0]==='not'||f[0]==='has_done'||f[0]==='has_not_done')return statsFilterHasDimension(f[1] as StatsFilter,d);
  return f[1]===d;
}
export function validStatsQuery(input:unknown):StatsQuery {
  const v=object(input),site_id=string(v.site_id,'site_id',253);
  if(!Array.isArray(v.metrics)||!v.metrics.length||v.metrics.length>statsMetrics.length||v.metrics.some(m=>!statsMetrics.includes(m as any)))throw new HttpError(400,'Invalid metrics');
  if(new Set(v.metrics).size!==v.metrics.length)throw new HttpError(400,'Duplicate metrics');
  const metrics=v.metrics as StatsMetric[];
  const ds=v.dimensions??[];
  if(!Array.isArray(ds)||ds.length>9)throw new HttpError(400,'At most 9 dimensions are supported');
  const dimensions=ds.map(d=>validStatsDimension(d));
  if(new Set(dimensions).size!==dimensions.length||dimensions.filter(d=>d.startsWith('time')).length>1)throw new HttpError(400,'Duplicate or multiple time dimensions');
  let nodes=0;
  function filter(raw:unknown,depth=0,inBehavior=false):StatsFilter{
    if(++nodes>100||depth>8||!Array.isArray(raw))throw new HttpError(400,'Invalid or overly complex filters');
    const [op,field,clauses,modifiers]=raw;
    if(['and','or'].includes(op)){
      if(raw.length!==2||!Array.isArray(field)||!field.length)throw new HttpError(400,'Invalid logical filter');
      return [op,field.map(f=>filter(f,depth+1,inBehavior))] as StatsFilter;
    }
    if(['not','has_done','has_not_done'].includes(op)){
      if(raw.length!==2||inBehavior&&op!=='not')throw new HttpError(400,'Invalid behavioral filter');
      return [op,filter(field,depth+1,inBehavior||op!=='not')] as StatsFilter;
    }
    const dimension=validStatsDimension(field,true);
    const normalized=dimension==='visit:city'&&Array.isArray(clauses)?clauses.map(x=>typeof x==='number'&&Number.isSafeInteger(x)&&x>=0?String(x):x):clauses;
    if(!['is','is_not','contains','contains_not','matches','matches_not'].includes(op)||raw.length<3||raw.length>4||!Array.isArray(normalized)||!normalized.length||normalized.length>100||normalized.some(x=>typeof x!=='string'||x.length>2000))throw new HttpError(400,'Invalid filter clauses');
    if(dimension==='event:goal'&&!['is','contains'].includes(op))throw new HttpError(400,'Goal filters support is and contains');
    if(modifiers!==undefined&&(typeof modifiers!=='object'||modifiers===null||Array.isArray(modifiers)||typeof modifiers.case_sensitive!=='boolean'||Object.keys(modifiers).some(k=>k!=='case_sensitive')||!['is','contains'].includes(op)))throw new HttpError(400,'Invalid filter modifiers');
    return modifiers===undefined?[op,dimension,normalized] as StatsFilter:[op,dimension,normalized,{case_sensitive:modifiers.case_sensitive}] as StatsFilter;
  }
  if(v.filters!==undefined&&!Array.isArray(v.filters))throw new HttpError(400,'Invalid filters');
  const filters=(v.filters as unknown[]||[]).map(f=>filter(f));
  const has=(d:string)=>dimensions.includes(d as StatsDimension)||filters.some(f=>statsFilterHasDimension(f,d));
  if(metrics.includes('percentage')&&!dimensions.length)throw new HttpError(400,'percentage requires dimensions');
  if(metrics.some(m=>['conversion_rate','group_conversion_rate'].includes(m))&&!has('event:goal'))throw new HttpError(400,'Conversion rate requires a goal filter or dimension');
  const complexGoal=(f:StatsFilter):boolean=>f[0]==='and'?(f[1] as StatsFilter[]).some(complexGoal):['or','not','has_done','has_not_done'].includes(f[0])&&statsFilterHasDimension(f,'event:goal');
  if(metrics.some(m=>['conversion_rate','group_conversion_rate'].includes(m))&&filters.some(complexGoal))throw new HttpError(400,'Conversion metrics currently require goal filters combined only with AND');
  if(metrics.some(m=>['time_on_page','scroll_depth'].includes(m))&&!has('event:page'))throw new HttpError(400,'Page metrics require event:page');
  if(metrics.some(m=>['bounce_rate','visit_duration','views_per_visit'].includes(m))&&dimensions.some(d=>d.startsWith('event:')&&d!=='event:page'&&!(d==='event:hostname'&&dimensions.includes('event:page'))))throw new HttpError(400,'Session metrics cannot be grouped by this event dimension');
  const include:StatsQuery['include']={};
  if(v.include!==undefined)for(const [k,value]of Object.entries(object(v.include))){if(!['imports','time_labels','total_rows'].includes(k)||typeof value!=='boolean')throw new HttpError(400,'Invalid include option');(include as any)[k]=value;}
  if(include.time_labels&&!dimensions.some(d=>d.startsWith('time')))throw new HttpError(400,'time_labels requires a time dimension');
  const pagination=v.pagination===undefined?{}:object(v.pagination),limit=pagination.limit??10000,offset=pagination.offset??0;
  if(typeof limit!=='number'||!Number.isInteger(limit)||limit<1||limit>10000||typeof offset!=='number'||!Number.isSafeInteger(offset)||offset<0||offset>1000000)throw new HttpError(400,'Invalid pagination');
  const defaultOrder:[string,'asc'|'desc'][]=dimensions.filter(d=>d.startsWith('time')).map(d=>[d,'asc']);defaultOrder.push([metrics[0]!,'desc']);
  const order=v.order_by??defaultOrder;
  if(!Array.isArray(order)||order.length>metrics.length+dimensions.length||order.some(o=>!Array.isArray(o)||o.length!==2||![...dimensions,...metrics].includes(o[0])||!['asc','desc'].includes(o[1])))throw new HttpError(400,'Invalid order_by');
  const range=v.date_range;
  if(!(typeof range==='string'&&['day','24h','7d','28d','30d','91d','month','6mo','12mo','year','all'].includes(range)||Array.isArray(range)&&range.length===2&&range.every(d=>typeof d==='string'&&d.length<=35)))throw new HttpError(400,'Invalid date_range');
  return {site_id,metrics,date_range:range as StatsQuery['date_range'],dimensions,filters,order_by:order as StatsQuery['order_by'],include,pagination:{limit,offset}};
}
const day=86400000;
const statsDateFormatters = new Map<string, Intl.DateTimeFormat>();
export function statsDate(at:number,timezone:string){
  let fmt = statsDateFormatters.get(timezone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-CA',{timeZone:timezone,year:'numeric',month:'2-digit',day:'2-digit'});
    if (statsDateFormatters.size >= 64) statsDateFormatters.delete(statsDateFormatters.keys().next().value!);
    statsDateFormatters.set(timezone, fmt);
  }
  const s = fmt.format(at);
  if (s.length === 10 && s[4] === '-' && s[7] === '-') return s;
  const p = fmt.formatToParts(at);
  return ['year','month','day'].map(k=>p.find(x=>x.type===k)!.value).join('-');
}
export const shiftStatsDate=(date:string,days:number)=>new Date(Date.parse(date+'T12:00:00Z')+days*day).toISOString().slice(0,10);
export function statsDayStart(date:string,timezone:string){
  const stamp=Date.parse(date+'T00:00:00Z');if(!/^\d{4}-\d{2}-\d{2}$/.test(date)||!Number.isFinite(stamp)||new Date(stamp).toISOString().slice(0,10)!==date)throw new HttpError(400,'Invalid date_range date');
  let lo=stamp-2*day,hi=stamp+2*day;
  while(lo<hi){const mid=Math.floor((lo+hi)/2);if(statsDate(mid,timezone)<date)lo=mid+1;else hi=mid;}return lo;
}
export function statsRange(range:StatsQuery['date_range'],timezone:string,now=Date.now()):{start:number;end:number}{
  validTimezone(timezone);const today=statsDate(now,timezone),month=today.slice(0,7)+'-01';let start:number,end=statsDayStart(shiftStatsDate(today,1),timezone);
  if(Array.isArray(range)){
    const isDate=range.every(x=>/^\d{4}-\d{2}-\d{2}$/.test(x));
    if(isDate){start=statsDayStart(range[0],timezone);statsDayStart(range[1],timezone);end=statsDayStart(shiftStatsDate(range[1],1),timezone);}
    else {if(!range.every(x=>/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?(Z|[+-]\d{2}:\d{2})$/.test(x)))throw new HttpError(400,'Timestamps require an ISO8601 timezone');for(const stamp of range)statsDayStart(stamp.slice(0,10),'UTC');start=Date.parse(range[0]);end=Date.parse(range[1])+1;}
  } else if(range==='24h'){end=now+1;start=now-day;}
  else if(range==='all')start=0;
  else if(range==='day'){start=statsDayStart(today,timezone);end=now+1;}
  else if(range==='month'){start=statsDayStart(month,timezone);const d=new Date(month+'T00:00:00Z');d.setUTCMonth(d.getUTCMonth()+1);end=statsDayStart(d.toISOString().slice(0,10),timezone);}
  else if(range==='year'){start=statsDayStart(today.slice(0,4)+'-01-01',timezone);end=statsDayStart(String(Number(today.slice(0,4))+1)+'-01-01',timezone);}
  else if(range==='6mo'||range==='12mo'){const d=new Date(month+'T00:00:00Z');d.setUTCMonth(d.getUTCMonth()-parseInt(range));start=statsDayStart(d.toISOString().slice(0,10),timezone);end=statsDayStart(month,timezone);}
  else {start=statsDayStart(shiftStatsDate(today,-parseInt(range)),timezone);end=statsDayStart(today,timezone);}
  if(!Number.isSafeInteger(start)||!Number.isSafeInteger(end)||start<0||end<=start||end-start>100*366*day)throw new HttpError(400,'Invalid date_range bounds');
  return {start,end};
}
