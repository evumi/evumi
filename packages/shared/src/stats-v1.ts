import { HttpError, object, string } from './index';
import { statsDate, statsDayStart, shiftStatsDate, statsRange, validStatsQuery, type StatsQuery, type StatsMetric, type StatsDimension, type StatsFilter, type StatsResult } from './stats';

export type StatsV1Endpoint = 'aggregate' | 'breakdown' | 'timeseries' | 'realtime';
export type StatsV1Plan = { endpoint:StatsV1Endpoint; query:StatsQuery; metrics:StatsMetric[]; comparison?:StatsQuery };
const metrics:StatsMetric[]=['visitors','visits','pageviews','events','bounce_rate','visit_duration','views_per_visit','conversion_rate','time_on_page'];
const properties = new Set(['event:page','event:name','event:goal','event:hostname','visit:source','visit:channel','visit:country','visit:region','visit:city','visit:entry_page','visit:exit_page','visit:referrer','visit:utm_medium','visit:utm_source','visit:utm_campaign','visit:utm_content','visit:utm_term','visit:device','visit:os','visit:os_version','visit:browser','visit:browser_version']);
function property(value:string):StatsDimension {
  if(!properties.has(value)&&!(value.startsWith('event:props:')&&value.length>12&&value.length<=212))throw new HttpError(400,'Invalid property: '+value.slice(0,220));
  return value as StatsDimension;
}

/** Parse the documented legacy grammar. Reject invalid filters instead of silently dropping them. */
export function statsV1Filters(value:string|undefined):StatsFilter[] {
  if(!value)return [];
  if(value.length>16000)throw new HttpError(400,'Filters are too long');
  const parts=value.split(';');
  if(parts.length>50)throw new HttpError(400,'Too many filters');
  return parts.map(part=>{
    const match=/^\s*([^=!]+?)\s*(==|!=)\s*(.*?)\s*$/.exec(part);
    if(!match)throw new HttpError(400,'Invalid filters; use property==value separated by semicolons');
    const d=property(match[1]!),negated=match[2]==='!=',raw=match[3]!;
    // A backslash escapes only a pipe, matching the legacy wire format.
    const values=raw.split(/(?<!\\)\|/).map(v=>v.replaceAll('\\|','|'));
    if(values.some(v=>v.length>2000)||values.length>100)throw new HttpError(400,'Invalid filter values');
    if(d==='event:goal') {
      if(negated)throw new HttpError(400,'Goal inequality is not supported in Stats v1');
      return ['is',d,values];
    }
    if(negated&&values.length>1)throw new HttpError(400,'Stats v1 inequality supports one value');
    if(raw.includes('*')) {
      if(values.length>1)throw new HttpError(400,'Stats v1 wildcards cannot be combined with a value list');
      const regex='^'+values[0]!.split('*').map(v=>v.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')).join('.*')+'$';
      return [negated?'matches_not':'matches',d,[regex]];
    }
    if(d==='visit:country'&&values.some(v=>!/^([A-Z]{2}|\0\0)$/.test(v)))throw new HttpError(400,'Country filters require two-letter uppercase country codes');
    if(d==='visit:city'&&values.some(v=>!/^\d+$/.test(v)))throw new HttpError(400,'City filters require GeoNames identifiers');
    return [negated?'is_not':'is',d,values.map(v=>d==='visit:source'&&v==='(Direct / None)'?'Direct / None':d==='visit:referrer'&&v==='(Direct / None)'?'':v)];
  });
}
function parameters(input:unknown):Record<string,string> {
  const source=object(input),out:Record<string,string>={};
  if(Object.keys(source).length>30)throw new HttpError(400,'Too many query parameters');
  for(const [key,value] of Object.entries(source)){
    if(typeof value!=='string')throw new HttpError(400,'Query parameters must be strings');
    if(value.length>16000)throw new HttpError(400,'Query parameter is too long');
    Object.defineProperty(out,key,{value,enumerable:true});
  }
  return out;
}
export function statsV1Plan(endpoint:StatsV1Endpoint,input:unknown,timezone:string,now=Date.now()):StatsV1Plan {
  if(!['aggregate','breakdown','timeseries','realtime'].includes(endpoint))throw new HttpError(404,'Stats endpoint not found');
  const p=parameters(input),site_id=string(p.site_id,'site_id',253);
  if(endpoint==='realtime')return {endpoint,metrics:['visitors'],query:validStatsQuery({site_id,metrics:['visitors'],date_range:[new Date(Math.floor((now-300000)/1000)*1000).toISOString(),new Date(now).toISOString()]})};
  const period=p.period??'30d';
  if(!['day','7d','30d','month','6mo','12mo','custom'].includes(period))throw new HttpError(400,'Invalid period');
  const today=statsDate(now,timezone),date=p.date??today;
  let range:[string,string];
  if(period==='custom'){
    if(!p.date)throw new HttpError(400,'Custom period requires date=start,end');
    const dates=p.date.split(',').map(v=>v.trim());
    if(dates.length!==2)throw new HttpError(400,'Custom period requires two dates');
    range=[dates[0]!,dates[1]!];
    range.forEach(d=>statsDayStart(d,timezone));
  }else{
    statsDayStart(date,timezone);
    if(period==='day')range=[date,date];
    else {
      const resolved=statsRange(period,timezone,statsDayStart(date,timezone)+1000);
      range=[statsDate(resolved.start,timezone),statsDate(resolved.end-1,timezone)];
    }
  }
  statsRange(range,timezone);
  const requested=(p.metrics??'visitors').split(',') as StatsMetric[];
  if(!requested.length||requested.some(m=>!metrics.includes(m))||new Set(requested).size!==requested.length)throw new HttpError(400,'Invalid or duplicate metrics');
  if(p.with_imported!==undefined&&!['true','false'].includes(p.with_imported))throw new HttpError(400,'with_imported must be true or false');
  if(p.compare!==undefined&&p.compare!=='previous_period')throw new HttpError(400,'Invalid comparison; use previous_period');
  const filters=statsV1Filters(p.filters),fields=filters.map(f=>f[1] as string);
  let dimensions:StatsDimension[]=[],limit=10000,offset=0;
  let group:StatsDimension|undefined;
  if(endpoint==='breakdown'){
    group=property(string(p.property,'property',212));
    if(group==='event:hostname')throw new HttpError(400,'event:hostname is not supported for Stats v1 breakdowns');
    dimensions=group==='visit:browser_version'?['visit:browser',group]:group==='visit:os_version'?['visit:os',group]:[group];
    if(p.limit!==undefined&&!/^[1-9]\d*$/.test(p.limit)||p.page!==undefined&&!/^[1-9]\d*$/.test(p.page))throw new HttpError(400,'Invalid limit or page');
    limit=Number(p.limit??100);const page=Number(p.page??1);offset=(page-1)*limit;
    if(limit>1000||!Number.isSafeInteger(page)||!Number.isSafeInteger(offset)||offset>1000000)throw new HttpError(400,'Invalid limit or page');
    const excluded=group==='visit:city'?['0']:group==='visit:country'?['','\0\0','ZZ']:group==='visit:region'||group.startsWith('visit:utm_')||group==='visit:entry_page'||group==='visit:exit_page'?['']:null;
    if(excluded)filters.push(['is_not',group,excluded]);
  }
  const eventOnly=(d:string)=>d==='event:name'||d==='event:goal'||d.startsWith('event:props:');
  for(const m of requested){
    if(['visits','bounce_rate','visit_duration','views_per_visit'].includes(m)&&[...fields,...(group?[group]:[])].some(eventOnly))throw new HttpError(400,'Session metrics cannot be queried with event-only properties');
    if(m==='views_per_visit'&&(group||fields.includes('event:page')))throw new HttpError(400,'views_per_visit is not supported with a page filter or breakdown');
    if(m==='time_on_page'&&(endpoint==='timeseries'||group&&group!=='event:page'||fields.includes('event:name')||fields.includes('event:goal')))throw new HttpError(400,'time_on_page requires aggregate or page breakdown without event or goal filters');
  }
  if(endpoint==='timeseries'){
    const interval=p.interval==='date'?'day':p.interval;
    if(interval!==undefined&&!['day','month'].includes(interval))throw new HttpError(400,'Invalid interval; use day or month');
    dimensions=['time:'+(interval??(period==='day'?'hour':period==='6mo'||period==='12mo'?'month':'day')) as StatsDimension];
  }
  const queryMetrics=requested.map(m=>m==='conversion_rate'&&(endpoint==='timeseries'||group&&group!=='event:goal'&&!group.startsWith('event:props:'))?'group_conversion_rate':m);
  if(group&&requested.every(m=>m==='time_on_page'))queryMetrics.push('visitors');
  let order:unknown=endpoint==='timeseries'?[[dimensions[0],'asc']]:group?[[queryMetrics.find(m=>m!=='time_on_page')!,'desc']]:[];
  if(p.order_by&&endpoint==='breakdown') {try{order=JSON.parse(p.order_by);}catch{throw new HttpError(400,'Invalid order_by');}if(Array.isArray(order))order=order.map(o=>Array.isArray(o)&&o[0]==='conversion_rate'?[queryMetrics[requested.indexOf('conversion_rate')],o[1]]:o);}
  const query=validStatsQuery({site_id,metrics:queryMetrics,date_range:range,dimensions,filters,order_by:order,include:{imports:p.with_imported==='true',time_labels:endpoint==='timeseries'},pagination:{limit,offset}});
  let comparison:StatsQuery|undefined;
  if(p.compare==='previous_period'&&endpoint==='aggregate'){
    // Current month comparisons cover the elapsed calendar days (upstream trims trailing future days).
    const last=range[1]>today?(today<range[0]?range[0]:today):range[1];
    const days=(Date.parse(last+'T00:00:00Z')-Date.parse(range[0]+'T00:00:00Z'))/86400000+1;
    comparison={...query,date_range:[shiftStatsDate(range[0],-days),shiftStatsDate(last,-days)]};
    statsRange(comparison.date_range,timezone);
  }
  return {endpoint,query,metrics:requested,comparison};
}

function metricValue(value:unknown):number|null {return typeof value==='number'?value:null;}
const legacyRound=(v:number)=>Math.sign(v)*Math.round(Math.abs(v));
export function statsV1Change(metric:StatsMetric,before:number|null,after:number|null):number|null {
  if(before===null||after===null)return null;
  if(metric==='conversion_rate')return legacyRound((after-before)*10)/10;
  if(metric==='bounce_rate')return before>0?Number((after-before).toFixed(10)):null;
  return before===0?(after>0?100:0):legacyRound((after-before)/before*100);
}
export function formatStatsV1(plan:StatsV1Plan,result:StatsResult,comparison?:StatsResult):number|{results:Record<string,unknown>|Record<string,unknown>[];warning?:string} {
  if(plan.endpoint==='realtime')return metricValue(result.results[0]?.metrics[0])??0;
  const warnings=[result.meta.imports_warning,result.meta.denominator_warning,result.meta.group_conversion_warning,comparison?.meta.imports_warning,comparison?.meta.denominator_warning].filter(v=>typeof v==='string');
  const warning=warnings.length?Array.from(new Set(warnings)).join(' '):undefined;
  if(plan.endpoint==='aggregate'){
    const results=Object.fromEntries(plan.metrics.map((m,i)=>{
      const value=metricValue(result.results[0]?.metrics[i]),previous=metricValue(comparison?.results[0]?.metrics[i]);
      const rounded=(n:number|null)=>n!==null&&['bounce_rate','visit_duration'].includes(m)?legacyRound(n):n;
      return [m,{value:rounded(value),...(comparison?{comparison_value:rounded(previous),change:statsV1Change(m,previous,value)}:{})}];
    }));
    return {results,...(warning?{warning}:{})};
  }
  const row=(dimensions:(string|number)[],values:(number|null|object)[])=>Object.fromEntries([
    ...plan.query.dimensions.map((d,i)=>[d.startsWith('time:')?'date':d.startsWith('event:props:')?d.slice(12):d.split(':')[1]!,d==='visit:source'&&dimensions[i]==='Direct / None'?'(Direct / None)':d==='visit:referrer'&&dimensions[i]===''?'(Direct / None)':dimensions[i]]),
    ...plan.metrics.map((m,i)=>[m,metricValue(values[i])])
  ]);
  let results=result.results.map(r=>row(r.dimensions,r.metrics));
  if(plan.endpoint==='timeseries'){
    const indexed=new Map(results.map(r=>[r.date,r]));
    results=(result.meta.time_labels as string[]).map(label=>indexed.get(label)??row([label],plan.metrics.map(m=>m==='visit_duration'||m==='time_on_page'?null:0)));
  }
  return {results,...(warning?{warning}:{})};
}
