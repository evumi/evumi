import type { DuckDBConnection, DuckDBValue } from '@duckdb/node-api';
import { HttpError, statsFilterHasDimension, statsDate, statsDayStart, shiftStatsDate, type StatsQuery, type StatsScope, type StatsFilter, type StatsDimension, type StatsResult, type GoalDefinition } from '@evumi/shared';
import { HistoryReports } from './history-reports';
import type { ReportDimension, ReportFilter, HistoryCoverage } from '@evumi/shared';
import { goalSQL, goalJSON } from './goal-sql';
import { channelFallbackSQL, localTimestampSQL, nativePrecedenceSQL } from './report-sql';

type SQL={sql:string;values:DuckDBValue[]};
type Row=Record<string,any>;
const literal=(s:string)=>"'"+s.replaceAll("'","''")+"'";
const countryNames:Record<string,string>={};const names=new Intl.DisplayNames(['en'],{type:'region'});
for(let a=65;a<=90;a++)for(let b=65;b<=90;b++){const code=String.fromCharCode(a,b),name=names.of(code);if(name&&name!==code)countryNames[code]=name;}
const numeric=(v:unknown)=>{if(v===null||v===undefined)return null;const n=Number(v);if(!Number.isFinite(n)||Math.abs(n)>Number.MAX_SAFE_INTEGER)throw new HttpError(422,'Metric exceeds safe JSON number precision');return n;};
const round=(n:number,digits=1)=>Math.round(n*10**digits)/10**digits;

/** Executed only by AnalyticsStore under its global serial gate and timeout. */
export class StatsQueryEngine {
  private q:StatsQuery;private scope:StatsScope;private db:string;private goals:GoalDefinition[];
  constructor(private c:DuckDBConnection,db:string,scope:StatsScope,q:StatsQuery,goals:GoalDefinition[],private options:{legacy?:boolean}={}){this.q=q;this.scope=scope;this.db=db;this.goals=goals;}
  private async rows(sql:string,values:DuckDBValue[]=[]):Promise<Row[]>{try{return (await this.c.runAndReadAll(sql,values)).getRowObjectsJson() as Row[];}catch(error){if(/invalid perl operator|invalid escape|missing \)|invalid repetition|invalid character class|unterminated|invalid range|pattern too large/i.test(String(error)))throw new HttpError(400,'Invalid regular expression');throw error;}}
  private interval(d:string){return d==='time'?(this.scope.end-this.scope.start<=2*86400000?'hour':this.scope.end-this.scope.start>366*86400000?'month':'day'):d.slice(5);}
  private expr(d:StatsDimension,alias='e'):SQL {
    const e=alias,entry='sm.entry_event',exit='sm.exit_event';
    if(d.startsWith('time'))return {sql:`strftime(date_trunc('${this.interval(d)}',${localTimestampSQL(`${e}.received_at`,this.scope.start,this.scope.end,this.scope.timezone)}),'${['hour','minute'].includes(this.interval(d))?'%Y-%m-%d %H:%M:00':'%Y-%m-%d'}')`,values:[]};
    if(d.startsWith('event:props:'))return {sql:`coalesce(json_extract_string(${e}.props,?),'(none)')`,values:['/'+d.slice(12).replaceAll('~','~0').replaceAll('/','~1')]};
    const column=d.split(':')[1]!;
    const eventFields:Record<string,string>={page:'pathname',hostname:'hostname',name:'name'};
    if(d==='event:goal')return {sql:'g.goal_name',values:[]};
    if(eventFields[column]&&d.startsWith('event:'))return {sql:`${e}.${eventFields[column]}`,values:[]};
    if(column==='entry_page'||column==='exit_page')return {sql:`${column==='entry_page'?entry:exit}.pathname`,values:[]};
    if(column==='entry_page_hostname')return {sql:`${entry}.hostname`,values:[]};
    if(column==='exit_page_hostname')return {sql:`${exit}.hostname`,values:[]};
    if(column==='source')return {sql:`CASE WHEN coalesce(${entry}.source,'')='' THEN 'Direct / None' ELSE ${entry}.source END`,values:[]};
    if(column==='referrer')return {sql:`regexp_replace(regexp_replace(${entry}.referrer,'^https?://',''),'^(www\\.)','')`,values:[]};
    if(column==='channel')return {sql:`coalesce(nullif(${entry}.acquisition_channel,''),${channelFallbackSQL.replaceAll('e.',entry+'.')})`,values:[]};
    if(column==='city')return {sql:`coalesce(${entry}.city_geoname_id,0)`,values:[]};
    if(column==='city_name')return {sql:`coalesce(${entry}.city,'')`,values:[]};
    if(column==='region')return {sql:`coalesce(nullif(${entry}.region_code,''),nullif(regexp_extract(${entry}.region,'^[A-Z]{2}-[A-Z0-9]+$'),''),'')`,values:[]};
    if(column==='region_name')return {sql:`CASE WHEN regexp_full_match(${entry}.region,'[A-Z]{2}-[A-Z0-9]+') THEN '' ELSE coalesce(${entry}.region,'') END`,values:[]};
    if(column==='country_name')return {sql:`coalesce(json_extract_string(?, '/'||${entry}.country),'')`,values:[JSON.stringify(countryNames)]};
    return {sql:`coalesce(${entry}.${column},'')`,values:[]};
  }
  private withoutGoals(f:StatsFilter):StatsFilter|null {
    if(f[0]==='and'||f[0]==='or'){const children=(f[1] as StatsFilter[]).map(child=>this.withoutGoals(child)).filter((child):child is StatsFilter=>child!==null);return children.length?[f[0],children]:null;}
    if(f[0]==='not'||f[0]==='has_done'||f[0]==='has_not_done'){const child=this.withoutGoals(f[1] as StatsFilter);return child?[f[0],child]:null;}
    return f[1]==='event:goal'?null:f;
  }
  private filter(f:StatsFilter,alias='e',pageAsEntry=false):SQL {
    const op=f[0];
    if(op==='and'||op==='or'){const items=(f[1] as StatsFilter[]).map(x=>this.filter(x,alias,pageAsEntry));return {sql:'('+items.map(x=>x.sql).join(op==='and'?' AND ':' OR ')+')',values:items.flatMap(x=>x.values)};}
    if(op==='not'){const item=this.filter(f[1] as StatsFilter,alias,pageAsEntry);return {sql:`NOT (${item.sql})`,values:item.values};}
    if(op==='has_done'||op==='has_not_done'){const item=this.filter(f[1] as StatsFilter,'b');return {sql:`${op==='has_not_done'?'NOT ':''}EXISTS(SELECT 1 FROM eligible b WHERE b.session_id=${alias}.session_id AND (b.name!='engagement' OR ${statsFilterHasDimension(f,'event:goal')?'true':'false'}) AND (${item.sql}))`,values:item.values};}
    const [,d,clauses,modifier]=f as Extract<StatsFilter,[string,StatsDimension,string[],unknown?]>;
    if(d==='event:goal'){
      const normalize=(s:string)=>modifier?.case_sensitive===false?s.toLowerCase():s;
      const matching=this.goals.filter(g=>clauses.some(v=>op==='is'?normalize(g.name)===normalize(v):normalize(g.name).includes(normalize(v))));
      if(!matching.length)throw new HttpError(400,'No configured goal matches the filter');
      if(alias==='e'&&this.q.dimensions.includes('event:goal'))return {sql:`g.goal_name IN (${matching.map(()=>'?').join(',')})`,values:matching.map(g=>g.name)};
      const rules=matching.map(g=>{const p=goalSQL(g);return {sql:p.sql.replaceAll('e.',alias+'.'),values:p.values};});
      return {sql:'('+rules.map(r=>'('+r.sql+')').join(' OR ')+')',values:rules.flatMap(r=>r.values)};
    }
    const x=this.expr(pageAsEntry&&d==='event:page'?'visit:entry_page':d,alias),vals:DuckDBValue[]=[],sensitive=modifier?.case_sensitive!==false;
    const tests=clauses.map(v=>{vals.push(...x.values,v);const column=`${x.sql}::VARCHAR`;
      if(op==='matches'||op==='matches_not')return `regexp_matches(${column},?)`;
      const left=sensitive?column:`lower(${column})`,right=sensitive?'?':'lower(?)';
      return op==='contains'||op==='contains_not'?`contains(${left},${right})`:`${left}=${right}`;
    });
    return {sql:`coalesce(${op.endsWith('_not')?'NOT ':''}(${tests.join(' OR ')}),false)`,values:vals};
  }
  private filters(omitGoals=false):SQL{const fs=this.q.filters.map(f=>omitGoals?this.withoutGoals(f):f).filter((f):f is StatsFilter=>f!==null).map(f=>this.filter(f));return {sql:fs.length?fs.map(f=>'('+f.sql+')').join(' AND '):'true',values:fs.flatMap(f=>f.values)};}
  private bounceEligibility():SQL {
    const pageFilters=this.q.filters.filter(f=>statsFilterHasDimension(f,'event:page')).map(f=>this.filter(f,'e',true));
    const checks=["e.name!='engagement'",...pageFilters.map(f=>f.sql)];
    if(this.q.dimensions.includes('event:page')) {
      checks.push('sm.entry_event.pathname=e.pathname');
      if(this.q.dimensions.includes('event:hostname'))checks.push('sm.entry_event.hostname=e.hostname');
    }
    return {sql:checks.map(s=>'('+s+')').join(' AND '),values:pageFilters.flatMap(f=>f.values)};
  }
  private base():SQL{
    const s=this.scope;
    return {sql:`WITH site_events AS (SELECT * FROM ${this.db}.events WHERE site_id=?),eligible AS (SELECT * FROM site_events e WHERE received_at>=? AND received_at<?${this.q.include.imports ? nativePrecedenceSQL(this.db) : ''}),session_meta AS (
      SELECT a.session_id,arg_min(a,row(CASE WHEN a.name='pageview' THEN 0 ELSE 1 END,a.received_at,a.sequence,a.id)) entry_event,
      arg_max(a,row(CASE WHEN a.name='pageview' THEN 1 ELSE 0 END,a.received_at,a.sequence,a.id)) exit_event
      FROM site_events a JOIN (SELECT DISTINCT session_id FROM eligible) selected ON selected.session_id=a.session_id GROUP BY a.session_id)`,values:[s.siteId,BigInt(s.start),BigInt(s.end)]};
  }
  private from(){return `FROM eligible e JOIN ${this.db}.sessions s ON s.id=e.session_id AND s.site_id=e.site_id JOIN session_meta sm ON sm.session_id=e.session_id`;}
  private groups():SQL{const exprs=this.q.dimensions.map(d=>this.expr(d));return {sql:exprs.map((x,i)=>`${x.sql} d${i}`).join(','),values:exprs.flatMap(x=>x.values)};}
  private goalJoin():SQL{
    if(!this.q.dimensions.includes('event:goal'))return {sql:'',values:[]};
    const json=JSON.parse(goalJSON(this.goals)).map((g:any)=>({...g,goal_name:this.goals.find(x=>x.id===g.id)!.name}));
    return {sql:` JOIN (SELECT value->>'goal_name' goal_name,value->>'event' event_name,value->>'path' path,value->>'pattern' pattern,(value->>'threshold')::INTEGER threshold,value->'props' props FROM json_each(?)) g
      ON e.name=g.event_name AND (g.path IS NULL OR CASE WHEN g.pattern IS NULL THEN e.pathname=g.path ELSE regexp_matches(e.pathname,g.pattern) END)
      AND (g.threshold IS NULL OR e.scroll_depth BETWEEN g.threshold AND 100)
      AND NOT EXISTS(SELECT 1 FROM json_each(g.props) p WHERE json_extract_string(e.props,'/'||replace(replace(p.key,'~','~0'),'/','~1')) IS DISTINCT FROM json_extract_string(p.value,'$'))`,values:[JSON.stringify(json)]};
  }
  private async history(omitGoals=false,withoutDimensions=false) {
    const mappings:Record<string,ReportDimension>={'event:page':'page','event:hostname':'hostname','event:name':'event','visit:source':'source','visit:channel':'channel','visit:entry_page':'entry_page','visit:exit_page':'exit_page','visit:browser':'browser','visit:os':'os','visit:device':'device','visit:country':'country','visit:region':'region','visit:city_name':'city',...Object.fromEntries(['source','medium','campaign','content','term'].map(k=>['visit:utm_'+k,'utm_'+k]))};
    const mapped=(d:string):ReportDimension|undefined=>mappings[d]||(d.startsWith('event:props:')?'prop:'+d.slice(12) as ReportDimension:undefined);
    let unsupported=false;const filters:ReportFilter[]=[];
    const walk=(f:StatsFilter)=>{
      if(f[0]==='and'){for(const child of f[1] as StatsFilter[])walk(child);return;}
      if(['or','not','has_done','has_not_done','matches','matches_not'].includes(f[0])){unsupported=true;return;}
      const [,dimension,values,mod]=f as Extract<StatsFilter,[string,StatsDimension,string[],unknown?]>;
      if(omitGoals&&dimension==='event:goal')return;
      if(dimension==='event:goal'&&f[0]==='is'&&!mod){filters.push({dimension:'goal',operator:'is',values:this.goals.filter(g=>values.includes(g.name)).map(g=>g.id)});return;}
      const d=mapped(dimension);if(!d||mod?.case_sensitive===false){unsupported=true;return;}
      filters.push({dimension:d,operator:f[0]==='contains_not'?'does_not_contain':f[0] as ReportFilter['operator'],values:values.map(v=>d==='source'&&v==='Direct / None'?'':v)});
    };
    this.q.filters.map(f=>omitGoals?this.withoutGoals(f):f).filter((f):f is StatsFilter=>f!==null).forEach(walk);
    const dimensions=omitGoals||withoutDimensions?[]:this.q.dimensions.map(d=>d.startsWith('time')?'date':mapped(d));
    if(dimensions.some(d=>!d))unsupported=true;
    if(unsupported)filters.push({dimension:'goal',operator:'is',values:['unsupported-public-query']});
    const time=this.q.dimensions.find(d=>d.startsWith('time')),interval=time?this.interval(time):'day';
    const reports=new HistoryReports(this.c,this.db,{...this.scope,includeImported:this.q.include.imports===true,filters,goalDefinitions:this.goals,interval:interval==='hour'||interval==='minute'?interval:'day'});
    return reports.statsContribution(dimensions.filter(Boolean) as Array<ReportDimension|'date'>,interval);
  }
  async run():Promise<StatsResult>{
    const q=this.q;
    if(q.date_range==='all'){
      const raw=(await this.rows(`SELECT min(received_at) first_at FROM ${this.db}.events WHERE site_id=? AND name!='engagement'`,[this.scope.siteId]))[0]?.first_at;
      const imported=q.include.imports?(await this.rows(`SELECT min(epoch_ms(timezone(m.timezone,CAST(f.start_date AS TIMESTAMP)))) first_at FROM ${this.db}.import_manifests m JOIN ${this.db}.import_files f ON f.import_id=m.id WHERE m.site_id=? AND m.state='published'`,[this.scope.siteId]))[0]?.first_at:null;
      const candidates=[raw,imported].filter(x=>x!==null&&x!==undefined).map(Number);
      this.scope={...this.scope,start:statsDayStart(statsDate(candidates.length?Math.min(...candidates,this.scope.end-1):this.scope.end-1,this.scope.timezone),this.scope.timezone)};
    }
    const base=this.base(),groups=this.groups(),filters=this.filters(),goal=this.goalJoin(),bounce=this.bounceEligibility();
    const hasGoal=q.dimensions.includes('event:goal')||q.filters.some(f=>statsFilterHasDimension(f,'event:goal'));
    const groupColumns=q.dimensions.map((_,i)=>'d'+i),keys=groupColumns.length?groupColumns.join(','):'group_key';
    const groupSelect=groups.sql||"'all' group_key";
    const join=groupColumns.length?groupColumns.map(d=>`c.${d} IS NOT DISTINCT FROM t.${d}`).join(' AND '):'true';
    const history=await this.history(),denominatorHistory=await this.history(true);
    const sql=`${base.sql},filtered AS (SELECT ${groupSelect},e.*,s.is_bounce,${bounce.sql} bounce_eligible,(s.last_behavior_at-s.started_at)/1000.0 duration ${this.from()}${goal.sql} WHERE ${filters.sql}),
      counts AS (SELECT ${keys},count(DISTINCT visitor_id) FILTER(WHERE name!='engagement' OR ${hasGoal?'true':'false'}) visitors,count(DISTINCT session_id) FILTER(WHERE name!='engagement' OR ${hasGoal?'true':'false'}) visits,count(DISTINCT id) FILTER(WHERE name='pageview') pageviews,CASE WHEN bool_and(name='engagement') AND ${hasGoal?'true':'false'} THEN NULL ELSE count(DISTINCT id) FILTER(WHERE name!='engagement') END events FROM filtered GROUP BY ${keys}),
      session_values AS (SELECT ${keys},session_id,bool_or(is_bounce) is_bounce,bool_or(bounce_eligible) bounce_eligible,max(duration) duration,max(scroll_depth) FILTER(WHERE name='engagement' AND scroll_depth BETWEEN 0 AND 100) scroll_depth,bool_or(name='engagement') has_engagement,sum(engagement_time)/1000.0 engagement FROM filtered GROUP BY ${keys},session_id),
      totals AS (SELECT ${keys},count(*) FILTER(WHERE is_bounce AND bounce_eligible) bounces,sum(duration) duration,count(*) FILTER(WHERE bounce_eligible) bounce_visits,avg(scroll_depth) scroll_depth,CASE WHEN count(*) FILTER(WHERE has_engagement)>0 THEN sum(engagement)/(count(*) FILTER(WHERE has_engagement)) ELSE NULL END time_on_page FROM session_values GROUP BY ${keys})
      SELECT c.*,t.bounces,t.duration,t.bounce_visits,t.scroll_depth,t.time_on_page FROM counts c JOIN totals t ON ${join}`;
    const values=[...base.values,...groups.values,...bounce.values,...goal.values,...filters.values];
    // Grouping and ordering stay in DuckDB. The unbounded group set never enters JS.
    const denominatorFilter=this.filters(true),denominator=(await this.rows(`${base.sql} SELECT count(DISTINCT e.visitor_id) n ${this.from()} WHERE e.name!='engagement' AND ${denominatorFilter.sql}`,[...base.values,...denominatorFilter.values]))[0]?.n??0;
    const importedDenominator=denominatorHistory.query?(await this.rows(`SELECT sum(visitors) n FROM (${denominatorHistory.query.sql}) h`,denominatorHistory.query.values))[0]?.n:0;
    const denominatorValue=(numeric(denominator)||0)+(numeric(importedDenominator)||0);
    const percentageNative=q.metrics.includes('percentage')?(await this.rows(`${base.sql} SELECT count(DISTINCT e.visitor_id) n ${this.from()}${goal.sql} WHERE (e.name!='engagement' OR ${hasGoal?'true':'false'}) AND ${filters.sql}`,[...base.values,...goal.values,...filters.values]))[0]?.n:0;
    const percentageHistory=q.metrics.includes('percentage')?await this.history(false, true):null;
    const percentageImported=percentageHistory?.query?(await this.rows(`SELECT sum(visitors) n FROM (${percentageHistory.query.sql}) h`,percentageHistory.query.values))[0]?.n:0;
    const percentageValue=(numeric(percentageNative)||0)+(numeric(percentageImported)||0);
    const coverage=(h:HistoryCoverage)=>JSON.stringify(h.included.map(r=>[r.importId,r.start,r.end]).sort());
    const comparable=coverage(history.history)===coverage(denominatorHistory.history);
    const expressions:Record<string,string>={visitors:'visitors',visits:'visits',pageviews:'pageviews',events:'events',bounce_rate:`CASE WHEN bounce_visits=0 THEN 0 ELSE round(100.0*bounces/bounce_visits,${this.options.legacy?0:1}) END`,visit_duration:'CASE WHEN visits=0 THEN 0 ELSE round(duration/visits) END',views_per_visit:'CASE WHEN visits=0 THEN 0 ELSE round(pageviews::DOUBLE/visits,2) END',percentage:`CASE WHEN ${percentageValue}=0 THEN 0 ELSE round(100.0*visitors/${percentageValue||1},1) END`,conversion_rate:`CASE WHEN ${denominatorValue}=0 THEN 0 ELSE round(100.0*visitors/${denominatorValue||1},1) END`,scroll_depth:'round(scroll_depth)',time_on_page:'round(time_on_page)',total_revenue:'NULL',average_revenue:'NULL'};
    // Group conversion denominator uses the same dimension values, but removes only the goal restriction.
    let groupDenominator='';const groupValues:DuckDBValue[]=[];
    if(q.metrics.includes('group_conversion_rate')){
      const ds=q.dimensions.filter(d=>d!=='event:goal');const xs=ds.map(d=>this.expr(d));
      const checks=ds.map((d,i)=>{groupValues.push(...xs[i]!.values);return `${xs[i]!.sql} IS NOT DISTINCT FROM result.d${q.dimensions.indexOf(d)}`;});
      groupValues.push(...denominatorFilter.values);
      groupDenominator=`(SELECT count(DISTINCT e.visitor_id) ${this.from()} WHERE e.name!='engagement' AND ${checks.length?checks.join(' AND ')+' AND ':''}${denominatorFilter.sql})`;
      expressions.group_conversion_rate=`CASE WHEN gd=0 THEN 0 ELSE round(100.0*visitors/gd,1) END`;
    }
    let native=sql.replace(base.sql+',','WITH '),queryValues=[...values];
    if(history.query){
      const mergeMetrics=['visitors','visits','pageviews','events','bounces','duration','bounce_visits','scroll_depth','time_on_page'];
      native=`SELECT ${keys},${mergeMetrics.map(m=>`CASE WHEN count(*) FILTER(WHERE ${m} IS NULL)>0 THEN NULL ELSE sum(${m}) END ${m}`).join(',')} FROM (${native} UNION ALL SELECT * FROM (${history.query.sql}) h) contributions GROUP BY ${keys}`;
      queryValues.push(...history.query.values);
    }
    const projected=`${base.sql},result AS (${native}) SELECT result.*,${groupDenominator||'0'} gd FROM result`;
    queryValues.push(...groupValues);
    if(!comparable)expressions.conversion_rate='NULL';
    if(percentageHistory&&coverage(history.history)!==coverage(percentageHistory.history))expressions.percentage='NULL';
    if(history.history.included.length&&q.metrics.includes('group_conversion_rate'))expressions.group_conversion_rate='NULL';
    const computed=`SELECT ${keys},${q.metrics.map((m,i)=>`${expressions[m]} m${i}`).join(',')} FROM (${projected}) p`;
    const orders=q.order_by.map(([key,direction])=>`${q.metrics.includes(key as any)?'m'+q.metrics.indexOf(key as any):'d'+q.dimensions.indexOf(key as any)} ${direction.toUpperCase()} NULLS LAST`);
    for(const key of groupColumns)if(!orders.some(o=>o.startsWith(key+' ')))orders.push(key+' ASC NULLS LAST');
    const total=q.include.total_rows?(await this.rows(`SELECT count(*) n FROM (${computed}) r`,queryValues))[0]!.n:undefined;
    let rows=await this.rows(`${computed}${orders.length?' ORDER BY '+orders.join(','):''} LIMIT ? OFFSET ?`,[...queryValues,q.pagination.limit,q.pagination.offset]);
    if(!q.dimensions.length&&!rows.length&&q.pagination.offset===0)rows=[Object.fromEntries(q.metrics.map((m,i)=>['m'+i,['total_revenue','average_revenue','scroll_depth','time_on_page','visit_duration'].includes(m)?null:0]))];
    const meta:Record<string,unknown>={};
    if(q.include.total_rows)meta.total_rows=q.dimensions.length?Number(total):1;
    if(q.include.imports){meta.imports_included=history.history.included.length>0;if(history.history.excluded.length){meta.imports_skip_reason=['hour','minute'].includes(this.q.dimensions.find(d=>d.startsWith('time'))?.slice(5)||'')?'unsupported_interval':'unsupported_query';meta.imports_warning='Some imported aggregates cannot answer this combination of dimensions, filters, dates or timezone; those ranges are excluded.';}meta.imports_coverage=history.history;if(!comparable)meta.denominator_warning='Conversion and percentage metrics are null because numerator and denominator have different imported coverage.';}
    if(history.history.included.length&&q.metrics.includes('group_conversion_rate'))meta.group_conversion_warning='Grouped conversion rates are unavailable for imported aggregates.';
    if(q.metrics.some(m=>m.endsWith('revenue')))meta.metric_warnings=Object.fromEntries(q.metrics.filter(m=>m.endsWith('revenue')).map(m=>[m,{code:'no_revenue_goals_matching',warning:'Revenue metrics are null because no revenue currency has been configured for the matching goals.'}]));
    if(q.include.time_labels)meta.time_labels=await this.timeLabels();
    return {results:rows.map(r=>({dimensions:q.dimensions.map((d,i)=>d==='visit:city'?Number(r['d'+i]??0):String(r['d'+i]??'')),metrics:q.metrics.map((_,i)=>numeric(r['m'+i]))})),meta,query:{...q,date_range:[new Date(this.scope.start).toISOString(),new Date(this.scope.end-1).toISOString()]}};
  }
  private async timeLabels(){
    const d=this.q.dimensions.find(d=>d.startsWith('time'))!,interval=this.interval(d),s=this.scope;
    const unit=interval==='minute'?60000:interval==='hour'?3600000:interval==='month'?28*86400000:interval==='week'?7*86400000:86400000;
    if((s.end-s.start)/unit>10000)throw new HttpError(400,'Choose a coarser time dimension for time_labels');
    const format=interval==='hour'||interval==='minute'?'%Y-%m-%d %H:%M:00':'%Y-%m-%d';
    return (await this.rows(`SELECT strftime(bucket,?) AS bucket_label FROM generate_series(date_trunc('${interval}',timezone(?,to_timestamp(?/1000.0))),date_trunc('${interval}',timezone(?,to_timestamp(?/1000.0))),INTERVAL '1 ${interval}') t(bucket)`,[format,s.timezone,BigInt(s.start),s.timezone,BigInt(s.end-1)])).map(r=>r.bucket_label);
  }
}
