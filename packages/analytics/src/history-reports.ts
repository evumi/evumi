import type { DuckDBConnection, DuckDBValue } from '@duckdb/node-api';
import { aggregateRevenueBuckets, hourBuckets, hasBreakdownSessionMetrics, parseDecimalToMilliunits, type BreakdownOrder, type ReportingRevenueTotal, type RevenueCurrencyBucket, type RevenueCurrencyTotal } from '@evumi/shared';
import type { DimensionReport, GoalDefinition, GoalReport, HistoryCoverage, HistoryExclusion, HistoryRange, Overview, OverviewCard, OverviewMetrics, ReportDimension, ReportFilter, ReportRequest } from '@evumi/shared';
import { goalJSON } from './goal-sql';
import { field, filterSQL, reportScope, channelFallbackSQL, bounceEligibility, localTimestampSQL, dimensionNeedsSessions, excludeNonTrafficSQL } from './report-sql';

type Row = Record<string, any>;
type File = HistoryRange & { filename: string; columns: string[]; first: string; until: string };
type Plan = { table: string; files: File[]; history: HistoryCoverage };
type SQL = { sql: string; values: DuckDBValue[] };
export type SiteReadFacts = {
  firstAllAt: number | null;
  lastAllAt: number | null;
  firstNativeAt: number | null;
  lastNativeAt: number | null;
  hasRevenue: boolean;
};
// A single authorized report may derive daily/entrance/goal scopes. Their site,
// time range and timezone are unchanged, so reuse these reads until it returns.
export type ReportMetadata = {
  files?: Promise<Row[]>;
  bounds?: Promise<Row>;
  totals?: SharedTotals;
  peekTotals?: (key: string) => Promise<Totals> | undefined;
  putTotals?: (key: string, value: Totals) => void;
  getSiteFacts?: () => Promise<SiteReadFacts>;
  peekSiteFacts?: () => SiteReadFacts | undefined;
};
type Totals = {plan: Plan; total: Record<Metric,number|null>; revenue?: RevenueCurrencyTotal[]; reportingRevenue?: ReportingRevenueTotal};
/** Supplied by AnalyticsStore: reuses an identical denominator until the next committed write. */
export type SharedTotals = (key:string, compute:()=>Promise<Totals>) => Promise<Totals>;
const metricNames = ['visitors','visits','pageviews','events','bounces','duration','bounce_visits'] as const;
const revenueBreakdownDimensions = new Set<ReportDimension>(['source','channel','entry_page','utm_source','utm_medium','utm_campaign','utm_content','utm_term','event']);
const hasEventOrGoalFilter = (filters: ReportFilter[] = []) =>
  filters.some((f) => f.dimension === 'goal' || (f.dimension === 'event' && (f.operator === 'is' || f.operator === 'contains')));
function revenueResolutionSQL(alias = 'e', goalCurrencyExpr?: string) {
  const srcAmt = `${alias}.revenue_amount`;
  const srcCur = `nullif(upper(trim(${alias}.revenue_currency)),'')`;
  const repAmt = `${alias}.revenue_reporting_amount`;
  const repCur = `nullif(upper(trim(${alias}.revenue_reporting_currency)),'')`;
  const srcRate = `TRY_CAST(json_extract_string(rcfg.rates_json,'/'||${srcCur}) AS DOUBLE)>0`;
  const repRate = `TRY_CAST(json_extract_string(rcfg.rates_json,'/'||${repCur}) AS DOUBLE)>0`;
  const unscopedAmt = `CASE WHEN rcfg.rep_cur IS NOT NULL AND ${srcAmt} IS NOT NULL AND ${srcCur}=rcfg.rep_cur THEN ${srcAmt} WHEN rcfg.rep_cur IS NOT NULL AND ${repAmt} IS NOT NULL AND ${repCur}=rcfg.rep_cur THEN ${repAmt} WHEN rcfg.rep_cur IS NOT NULL AND ${srcAmt} IS NOT NULL AND ${srcCur} IS NOT NULL AND ${srcRate} THEN ${srcAmt} WHEN rcfg.rep_cur IS NOT NULL AND ${repAmt} IS NOT NULL AND ${repCur} IS NOT NULL AND ${repRate} THEN ${repAmt} WHEN ${srcAmt} IS NOT NULL AND ${srcCur} IS NOT NULL THEN ${srcAmt} WHEN ${repAmt} IS NOT NULL AND ${repCur} IS NOT NULL THEN ${repAmt} ELSE NULL END`;
  const unscopedCur = `CASE WHEN rcfg.rep_cur IS NOT NULL AND ${srcAmt} IS NOT NULL AND ${srcCur}=rcfg.rep_cur THEN ${srcCur} WHEN rcfg.rep_cur IS NOT NULL AND ${repAmt} IS NOT NULL AND ${repCur}=rcfg.rep_cur THEN ${repCur} WHEN rcfg.rep_cur IS NOT NULL AND ${srcAmt} IS NOT NULL AND ${srcCur} IS NOT NULL AND ${srcRate} THEN ${srcCur} WHEN rcfg.rep_cur IS NOT NULL AND ${repAmt} IS NOT NULL AND ${repCur} IS NOT NULL AND ${repRate} THEN ${repCur} WHEN ${srcAmt} IS NOT NULL AND ${srcCur} IS NOT NULL THEN ${srcCur} WHEN ${repAmt} IS NOT NULL AND ${repCur} IS NOT NULL THEN ${repCur} ELSE NULL END`;
  if (!goalCurrencyExpr) return { amt: unscopedAmt, cur: unscopedCur };
  return {
    amt: `CASE WHEN ${goalCurrencyExpr} IS NOT NULL THEN CASE WHEN ${srcAmt} IS NOT NULL AND ${srcCur}=${goalCurrencyExpr} THEN ${srcAmt} WHEN ${repAmt} IS NOT NULL AND ${repCur}=${goalCurrencyExpr} THEN ${repAmt} WHEN ${goalCurrencyExpr}=rcfg.rep_cur AND ${srcAmt} IS NOT NULL AND ${srcCur} IS NOT NULL AND ${srcRate} THEN ${srcAmt} WHEN ${goalCurrencyExpr}=rcfg.rep_cur AND ${repAmt} IS NOT NULL AND ${repCur} IS NOT NULL AND ${repRate} THEN ${repAmt} ELSE NULL END ELSE ${unscopedAmt} END`,
    cur: `CASE WHEN ${goalCurrencyExpr} IS NOT NULL THEN CASE WHEN ${srcAmt} IS NOT NULL AND ${srcCur}=${goalCurrencyExpr} THEN ${srcCur} WHEN ${repAmt} IS NOT NULL AND ${repCur}=${goalCurrencyExpr} THEN ${repCur} WHEN ${goalCurrencyExpr}=rcfg.rep_cur AND ${srcAmt} IS NOT NULL AND ${srcCur} IS NOT NULL AND ${srcRate} THEN ${srcCur} WHEN ${goalCurrencyExpr}=rcfg.rep_cur AND ${repAmt} IS NOT NULL AND ${repCur} IS NOT NULL AND ${repRate} THEN ${repCur} ELSE NULL END ELSE ${unscopedCur} END`,
  };
}
type Metric = typeof metricNames[number];
const columns: Record<string,string> = { source:'source',page:'page',hostname:'hostname',entry_page:'entry_page',exit_page:'exit_page',event:'name',browser:'browser',os:'operating_system',device:'device',country:'country',region:'region',city:'city_name',utm_source:'utm_source',utm_medium:'utm_medium',utm_campaign:'utm_campaign',utm_content:'utm_content',utm_term:'utm_term','prop:url':'link_url','prop:path':'path' };
const tables: Record<string,string> = { source:'sources',channel:'sources',utm_source:'sources',utm_medium:'sources',utm_campaign:'sources',utm_content:'sources',utm_term:'sources',page:'pages',hostname:'pages',entry_page:'entry_pages',exit_page:'exit_pages',event:'custom_events',browser:'browsers',os:'operating_systems',device:'devices',country:'locations',region:'locations',city:'locations','prop:url':'custom_events','prop:path':'custom_events' };
const emptyCoverage = (): HistoryCoverage => ({ included:[],excluded:[],unavailableMetrics:[],dailyAggregates:false,groupedVisitors:false });
const sum = (name:string) => `CASE WHEN count(*) FILTER(WHERE ${name} IS NULL)>0 THEN NULL ELSE coalesce(sum(${name}),0) END`;
function safe(value: unknown): number | null {
  if(value == null) return null;
  const n=Number(value);
  return Number.isFinite(n) && Math.abs(n)<=Number.MAX_SAFE_INTEGER ? n : null;
}
function importedField(dimension:ReportDimension):SQL {
  return {sql:dimension==='channel' ? `coalesce(r.channel,${channelFallbackSQL.replaceAll(/\be\./g,'r.')})` : `r."${columns[dimension]}"::VARCHAR`,values:[]};
}
function metrics(table:string):Record<Metric,string|null> {
  return {visitors:'visitors',visits:table.endsWith('custom_events')?null:table.endsWith('entry_pages')?'entrances':table.endsWith('exit_pages')?'exits':'visits',pageviews:table.endsWith('custom_events')?null:'pageviews',events:table.endsWith('custom_events')?'events':table.endsWith('pages')?'pageviews':null,bounces:table==='imported_pages'||table.endsWith('custom_events')?null:'bounces',duration:table==='imported_pages'||table.endsWith('custom_events')?null:'visit_duration',bounce_visits:table==='imported_pages'||table.endsWith('custom_events')?null:table.endsWith('entry_pages')?'entrances':table.endsWith('exit_pages')?'exits':'visits'};
}
function coverageKey(ranges:HistoryRange[]):string {
  const merged:Array<[number,number]>=[];
  for(const range of [...ranges].sort((a,b)=>a.start-b.start)) {
    const last=merged.at(-1);
    if(last && range.start<=last[1]) last[1]=Math.max(last[1],range.end);
    else merged.push([range.start,range.end]);
  }
  return JSON.stringify(merged);
}

/** Called only while AnalyticsStore holds its serial gate. No second DuckDB connection. */
export class HistoryReports {
  private totalResult?: Promise<Totals>;
  constructor(private connection:DuckDBConnection,private db:string,private q:ReportRequest,private metadata:ReportMetadata={}) {}
  private derived(changes:Partial<Pick<ReportRequest,'interval'|'filters'>>) {
    return new HistoryReports(this.connection,this.db,{...this.q,...changes},this.metadata);
  }
  private async rows(sql:string,values:DuckDBValue[]=[]):Promise<Row[]> {
    return (await this.connection.runAndReadAll(sql,values)).getRowObjectsJson() as Row[];
  }
  private files() {
    return this.metadata.files ??= this.rows(`SELECT m.id,m.source,m.timezone,f.filename,f.dataset,f.columns_json,
      epoch_ms(timezone(m.timezone,CAST(f.start_date AS TIMESTAMP))) start_at,
      epoch_ms(timezone(m.timezone,CAST(f.end_date AS TIMESTAMP)+INTERVAL '1 day')) end_at
      FROM ${this.db}.import_manifests m JOIN ${this.db}.import_files f ON f.import_id=m.id
      WHERE m.site_id=? AND m.state='published' ORDER BY start_at,m.id,f.filename`,[this.q.siteId]);
  }
  private wholeDays() {
    const q=this.q;
    // Whole source calendar days only, including 23/25-hour DST days.
    return this.metadata.bounds ??= this.rows(`WITH local AS (SELECT timezone(?,to_timestamp(?/1000.0)) a,timezone(?,to_timestamp(?/1000.0)) b), days AS (SELECT CAST(CAST(a AS DATE)+CASE WHEN a=CAST(CAST(a AS DATE) AS TIMESTAMP) THEN 0 ELSE 1 END AS DATE) first_day,CAST(b AS DATE) until_day FROM local) SELECT first_day::VARCHAR first_day,until_day::VARCHAR until_day,epoch_ms(timezone(?,CAST(first_day AS TIMESTAMP))) start_at,epoch_ms(timezone(?,CAST(until_day AS TIMESTAMP))) end_at FROM days`,[q.timezone,BigInt(q.start),q.timezone,BigInt(q.end),q.timezone,q.timezone]).then(rows=>rows[0]!);
  }
  private historyFilters() {
    return (this.q.filters||[]).map(f=>{
      if(f.dimension!=='goal')return f;
      const goals=f.values.map(id=>this.q.goalDefinitions?.find(g=>g.id===id));
      if(goals.some(g=>!g||g.scrollThreshold!==undefined||Object.keys(g.customProps||{}).length||g.kind==='page'&&g.value.includes('*')) || new Set(goals.map(g=>g!.kind)).size!==1)return f;
      return {...f,dimension:goals[0]!.kind==='page'?'page' as const:'event' as const,values:goals.map(g=>g!.value)};
    });
  }
  async plan(dimension?:ReportDimension,additionalDimensions:ReportDimension[]=[]):Promise<Plan> {
    const q=this.q, history=emptyCoverage(), dims=[...this.historyFilters().map(f=>f.dimension),...(dimension?[dimension]:[]),...additionalDimensions];
    const targets=new Set(dims.map(d=>tables[d]));
    const table='imported_'+(targets.size===1?[...targets][0]:'visitors');
    let reason:HistoryExclusion['reason']|undefined;
    if(q.includeImported===false) reason='disabled';
    else if(q.interval==='hour'||q.interval==='minute') reason='intraday';
    else if(dims.some(d=>!tables[d])) reason=dimension&&!tables[dimension]?'unsupported_dimension':'unsupported_filters';
    else if(targets.size>1) reason='unsupported_filters';
    else if(dims.some(d=>d.startsWith('prop:'))) {
      const allowed=dims.includes('prop:path')?['404']:['Outbound Link: Click','File Download','Cloaked Link: Click'];
      if(dims.includes('prop:path')&&dims.includes('prop:url') || !this.historyFilters().some(f=>f.dimension==='event'&&f.operator==='is'&&f.values.length>0&&f.values.every(v=>allowed.includes(v)))) reason='unsupported_filters';
    }
    const all=(await this.files()).filter(f=>Number(f.start_at)<q.end&&Number(f.end_at)>q.start);
    const files:File[]=[];
    const toRange=(f:Row):HistoryRange=>({importId:f.id,source:f.source,dataset:f.dataset,start:Math.max(q.start,Number(f.start_at)),end:Math.min(q.end,Number(f.end_at)),timezone:f.timezone});
    if(reason) {
      history.excluded=all.map(f=>({...toRange(f),reason:reason!}));
      return {table,files,history};
    }
    if(!all.length)return {table,files,history};
    const bounds=await this.wholeDays();
    const targetFiles=all.filter(f=>f.dataset===table);
    // Warn about uncovered parts even if this import contains the target table for other days.
    for(const id of new Set(all.map(f=>f.id))) {
      const source=all.find(f=>f.id===id)!;
      const extents=JSON.parse(coverageKey(all.filter(f=>f.id===id).map(toRange))) as [number,number][];
      const covered=JSON.parse(coverageKey(targetFiles.filter(f=>f.id===id).map(toRange))) as [number,number][];
      for(const [a,b] of extents) {
        let cursor=a;
        for(const [x,y] of covered) {
          if(y<=cursor || x>=b)continue;
          if(x>cursor)history.excluded.push({...toRange(source),dataset:table,start:cursor,end:Math.min(x,b),reason:'dataset_missing'});
          cursor=Math.max(cursor,y);
        }
        if(cursor<b)history.excluded.push({...toRange(source),dataset:table,start:cursor,end:b,reason:'dataset_missing'});
      }
    }
    for(const f of targetFiles) {
      const range=toRange(f), present=JSON.parse(f.columns_json) as string[];
      const required=dims.flatMap(d=>d==='channel'?(present.includes('channel')?['channel']:['source','utm_medium']):[columns[d]!]);
      const why=f.timezone!==q.timezone?'timezone_mismatch':dims.includes('city')&&!present.includes('city_name')?'city_identifier':required.some(k=>!present.includes(k))?'dimension_missing':undefined;
      if(why) {history.excluded.push({...range,reason:why});continue;}
      const start=Math.max(range.start,Number(bounds.start_at)),end=Math.min(range.end,Number(bounds.end_at));
      if(start>=end) {history.excluded.push({...range,reason:'partial_day'});continue;}
      if(start>range.start)history.excluded.push({...range,end:start,reason:'partial_day'});
      if(end<range.end)history.excluded.push({...range,start:end,reason:'partial_day'});
      const included={...range,start,end};
      history.included.push(included);
      files.push({...included,filename:f.filename,columns:present,first:bounds.first_day,until:bounds.until_day});
    }
    history.dailyAggregates=files.length>0;
    history.groupedVisitors=files.length>0&&table!=='imported_visitors';
    return {table,files,history};
  }
  private parseRevenue(raw:unknown,goalCurrency?:string):{revenue?:RevenueCurrencyTotal[];reportingRevenue?:ReportingRevenueTotal} {
    if(!raw)return {};
    const parsed=(typeof raw==='string'?JSON.parse(raw):raw) as Array<{currency:string;sum:string;conversions:number|string}>;
    if(!Array.isArray(parsed)||!parsed.length)return {};
    const rates=this.q.exchangeRates||{};
    const buckets:RevenueCurrencyBucket[]=[];
    for(const entry of parsed) {
      const currency=String(entry.currency||'').trim().toUpperCase();
      const totalMilliunits=parseDecimalToMilliunits(entry.sum);
      const conversions=Number(entry.conversions||0);
      if(!currency||totalMilliunits===null||!Number.isFinite(conversions)||conversions<=0)continue;
      if(goalCurrency&&currency!==goalCurrency&&!(this.q.reportingCurrency===goalCurrency&&typeof rates[currency]==='number'&&rates[currency]!>0))continue;
      buckets.push({currency,totalMilliunits,conversions});
    }
    if(!buckets.length)return {};
    const aggregated=aggregateRevenueBuckets(buckets,{reportingCurrency:this.q.reportingCurrency,exchangeRates:this.q.exchangeRates});
    return {
      ...(aggregated.revenue.length?{revenue:aggregated.revenue}:{}),
      ...(aggregated.reportingRevenue?{reportingRevenue:aggregated.reportingRevenue}:{}),
    };
  }
  private async canSkipNativePrecedence(): Promise<boolean> {
    if (this.q.includeImported === false) return true;
    const all = await this.files();
    return all.every((f) => Number(f.start_at) >= this.q.end || Number(f.end_at) <= this.q.start);
  }
  private siteHasRevenueHint(): boolean {
    const cached = this.metadata.peekSiteFacts?.();
    return cached ? cached.hasRevenue : true;
  }
  private async siteHasRevenue(): Promise<boolean> {
    const cached = this.metadata.peekSiteFacts?.();
    if (cached) return cached.hasRevenue;
    if (this.metadata.getSiteFacts) return (await this.metadata.getSiteFacts()).hasRevenue;
    return true;
  }
  private totalsCacheKey(): string {
    const q = this.q;
    return JSON.stringify([this.db,q.siteId,q.start,q.end,q.timezone,q.interval??null,q.includeImported??null,q.filters??[],q.goalDefinitions??[],q.reportingCurrency??null,q.exchangeRates??null]);
  }
  private native(group:'all'|'date'|ReportDimension,includePageviewEvents=false,skipNativePrecedence=false,hasRevenue=true):SQL {
    const q=this.q,interval=q.interval||(q.end-q.start>366*86400000?'month':'day');
    const needSessionMetrics=group==='all'||group==='date'||hasBreakdownSessionMetrics(group);
    const strictSessions=group!=='all'&&group!=='date'&&dimensionNeedsSessions(group);
    const needSessions=needSessionMetrics||strictSessions;
    const includeRevenue=hasRevenue&&(group==='all'||(group!=='date'&&revenueBreakdownDimensions.has(group)));
    const eventOrGoalFiltered=hasEventOrGoalFilter(q.filters);
    const scope=reportScope(q,this.db,false,true,needSessions,strictSessions,false,skipNativePrecedence);
    let {from,values}=scope;
    // Hour keys are bucket start instants from the shared hourBuckets contract, so
    // repeated and shortened DST hours stay distinct and match the dashboard's keys.
    const hourly=group==='date'&&interval==='hour';
    if(hourly){
      const joinMarker=' WHERE ';
      const whereIdx=from.indexOf(joinMarker);
      from=from.slice(0,whereIdx)+` ASOF JOIN (SELECT unnest(from_json(?, '["BIGINT"]')) AS at) hb ON e.received_at>=hb.at`+from.slice(whereIdx);
      const beforeWhereCount=(from.slice(0,whereIdx).match(/\?/g)||[]).length;
      values=[...values.slice(0,beforeWhereCount),JSON.stringify(hourBuckets(q.start,q.end,q.timezone)),...values.slice(beforeWhereCount)];
    }
    const bucket=interval==='minute'?{sql:`CAST(CAST(floor(e.received_at/60000)*60000 AS BIGINT) AS VARCHAR)`,values:[]}:interval==='hour'?{sql:`CAST(hb.at AS VARCHAR)`,values:[]}: {sql:`strftime(${localTimestampSQL('e.received_at',q.start,q.end,q.timezone)},'${interval==='month'?'%Y-%m-01':'%Y-%m-%d'}')`,values:[]};
    const expr=group==='all'?{sql:"'all'",values:[]}:group==='date'?bucket:field(group);
    const isPropGroup=group!=='all'&&group!=='date'&&group.startsWith('prop:');
    const nonRevenueTrafficBreakdown=group!=='all'&&group!=='date'&&!includeRevenue&&!isPropGroup;
    const extraParts:string[]=[];
    const extraValues:DuckDBValue[]=[];
    if(group==='page')extraParts.push("e.name IN ('pageview','engagement')");
    else if(group==='date'&&!eventOrGoalFiltered)extraParts.push("e.session_id!=''");
    else if(group==='event'&&!includePageviewEvents)extraParts.push("e.name NOT IN ('pageview','engagement')");
    if(nonRevenueTrafficBreakdown&&!eventOrGoalFiltered)extraParts.push("e.session_id!=''");
    if(isPropGroup&&!eventOrGoalFiltered){
      extraParts.push(`(e.session_id!='' OR ${expr.sql} IS NOT NULL)`);
      extraValues.push(...expr.values);
    }
    const extra=extraParts.length?` AND ${extraParts.join(' AND ')}`:'';
    const revExpr=includeRevenue?revenueResolutionSQL('e'):null;
    const revCfgCTE=includeRevenue?'rev_cfg AS (SELECT CAST(? AS VARCHAR) rep_cur,? rates_json), ':'';
    const revCfgValues:DuckDBValue[]=includeRevenue?[q.reportingCurrency??null,JSON.stringify(q.exchangeRates||{})]:[];
    const revFrom=includeRevenue?from.replace(' WHERE ',' CROSS JOIN rev_cfg rcfg WHERE '):from;
    const revCols=includeRevenue?`,${revExpr!.amt} rev_amt,${revExpr!.cur} rev_cur`:'';
    const revCTEs=includeRevenue?`, rev_by_cur AS (SELECT group_key,rev_cur,sum(rev_amt)::VARCHAR rev_sum,count(*)::BIGINT rev_n FROM filtered WHERE rev_amt IS NOT NULL AND rev_cur IS NOT NULL GROUP BY group_key,rev_cur), rev_agg AS (SELECT group_key,to_json(list({'currency':rev_cur,'sum':rev_sum,'conversions':rev_n} ORDER BY rev_cur))::VARCHAR revenue_json FROM rev_by_cur GROUP BY group_key)`:'';
    const countSessionlessVisitors=group==='event'||eventOrGoalFiltered;
    const visitorCount=countSessionlessVisitors
      ?'count(DISTINCT visitor_id)::HUGEINT'
      :isPropGroup
        ?"count(DISTINCT visitor_id) FILTER(WHERE session_id!='' OR group_key IS NOT NULL)::HUGEINT"
        :"count(DISTINCT visitor_id) FILTER(WHERE session_id!='')::HUGEINT";
    const visitCount=`count(DISTINCT session_id) FILTER(WHERE session_id!='')::HUGEINT`;
    if(!needSessionMetrics) {
      if(!includeRevenue)return {sql:`SELECT ${expr.sql} group_key,${countSessionlessVisitors||isPropGroup?'count(DISTINCT e.visitor_id)::HUGEINT':"count(DISTINCT e.visitor_id) FILTER(WHERE e.session_id!='')::HUGEINT"} visitors,count(DISTINCT e.session_id) FILTER(WHERE e.session_id!='')::HUGEINT visits,count(*) FILTER(WHERE e.name='pageview')::HUGEINT pageviews,count(*)::HUGEINT events,0::HUGEINT bounces,0.0 duration,0::HUGEINT bounce_visits ${from}${extra} GROUP BY group_key`,values:[...expr.values,...values,...extraValues]};
      return {sql:`WITH ${revCfgCTE}filtered AS (SELECT ${expr.sql} group_key,e.visitor_id,e.session_id,e.name${revCols} ${revFrom}${extra}), counts AS (SELECT group_key,${visitorCount} visitors,${visitCount} visits,count(*) FILTER(WHERE name='pageview')::HUGEINT pageviews,count(*)::HUGEINT events,0::HUGEINT bounces,0.0 duration,0::HUGEINT bounce_visits FROM filtered GROUP BY group_key)${revCTEs} SELECT c.*,r.revenue_json FROM counts c LEFT JOIN rev_agg r ON c.group_key IS NOT DISTINCT FROM r.group_key`,values:[...revCfgValues,...expr.values,...values,...extraValues]};
    }
    const bounce=bounceEligibility(q,group==='all'||group==='date'?undefined:group);
    const includePageEngagement=group==='page';
    const engScope=includePageEngagement?reportScope(q,this.db,true,true,false,false,false,skipNativePrecedence):null;
    const engCTEs=includePageEngagement?`, page_eng_sessions AS (SELECT e.pathname group_key,e.session_id,max(e.scroll_depth) FILTER(WHERE e.scroll_depth BETWEEN 0 AND 100) max_scroll,GREATEST(0.0,sum(coalesce(e.engagement_time,0))/1000.0) eng_sec ${engScope!.from} AND e.name='engagement' GROUP BY e.pathname,e.session_id), page_eng AS (SELECT group_key,avg(max_scroll) scroll_depth,avg(eng_sec) time_on_page FROM page_eng_sessions GROUP BY group_key)`:'';
    return {sql:`WITH ${revCfgCTE}filtered AS (SELECT ${expr.sql} group_key,e.visitor_id,e.session_id,e.name,s.is_bounce,${bounce.sql} bounce_eligible,(s.last_behavior_at-s.started_at)/1000.0 duration${revCols} ${revFrom}${extra}), counts AS (SELECT group_key,${visitorCount} visitors,${visitCount} visits,count(*) FILTER(WHERE name='pageview')::HUGEINT pageviews,count(*)::HUGEINT events FROM filtered GROUP BY group_key), sessions AS (SELECT group_key,count(*) FILTER(WHERE session_id!='' AND is_bounce AND bounce_eligible)::HUGEINT bounces,coalesce(sum(duration) FILTER(WHERE session_id!=''),0.0) duration,count(*) FILTER(WHERE session_id!='' AND bounce_eligible)::HUGEINT bounce_visits FROM (SELECT DISTINCT group_key,session_id,is_bounce,duration,bounce_eligible FROM filtered) GROUP BY group_key)${engCTEs}${revCTEs} SELECT c.*,s.bounces,s.duration,s.bounce_visits${includePageEngagement?',pe.scroll_depth,pe.time_on_page':''}${includeRevenue?',r.revenue_json':''} FROM counts c JOIN sessions s ON c.group_key IS NOT DISTINCT FROM s.group_key${includePageEngagement?' LEFT JOIN page_eng pe ON c.group_key IS NOT DISTINCT FROM pe.group_key':''}${includeRevenue?' LEFT JOIN rev_agg r ON c.group_key IS NOT DISTINCT FROM r.group_key':''}`,values:[...revCfgValues,...expr.values,...bounce.values,...values,...extraValues,...(engScope?.values||[])]};
  }
  private async combined(plan:Plan,group:'all'|'date'|ReportDimension,includePageviewEvents=false):Promise<SQL> {
    const skipPrecedence=await this.canSkipNativePrecedence();
    const hasRevenue=this.siteHasRevenueHint();
    const includeRevenue=hasRevenue&&(group==='all'||(group!=='date'&&revenueBreakdownDimensions.has(group)));
    const includePageEngagement=group==='page';
    const native=this.native(group,includePageviewEvents,skipPrecedence,hasRevenue),interval=this.q.interval||(this.q.end-this.q.start>366*86400000?'month':'day');
    const imported=plan.files.length?(await this.statsContribution(group==='all'?[]:[group],interval,false)).query:null;
    const historySQL=imported?`SELECT ${group==='all'?'group_key':'d0'} group_key,${metricNames.join(',')}${includePageEngagement?',NULL::DOUBLE scroll_depth,NULL::DOUBLE time_on_page':''}${includeRevenue?',NULL::VARCHAR revenue_json':''} FROM (${imported.sql}) h`:null;
    if (!historySQL) {
      return {sql:`SELECT group_key,${metricNames.map(k=>`${k}::VARCHAR ${k}`).join(',')}${includePageEngagement?',scroll_depth,time_on_page':''}${includeRevenue?',revenue_json':''} FROM (${native.sql}) n`,values:native.values};
    }
    return {sql:`WITH contributions AS (SELECT * FROM (${native.sql}) n UNION ALL ${historySQL}) SELECT group_key,${metricNames.map(k=>`${sum(k)}::VARCHAR ${k}`).join(',')}${includePageEngagement?',any_value(scroll_depth) FILTER(WHERE scroll_depth IS NOT NULL) scroll_depth,any_value(time_on_page) FILTER(WHERE time_on_page IS NOT NULL) time_on_page':''}${includeRevenue?',any_value(revenue_json) FILTER(WHERE revenue_json IS NOT NULL) revenue_json':''} FROM contributions GROUP BY group_key`,values:[...native.values,...imported!.values]};
  }
  private result(row:Row|undefined,history:HistoryCoverage) {
    const result={} as Record<Metric,number|null>;
    for(const k of metricNames) {
      result[k]=row?safe(row[k]):0;
      if(result[k]===null&&!history.unavailableMetrics.includes(k))history.unavailableMetrics.push(k);
    }
    return result;
  }
  private totals() {
    const compute=async ():Promise<Totals> => {
      const plan=await this.plan(), query=await this.combined(plan,'all');
      const row=(await this.rows(query.sql,query.values))[0];
      return {plan,total:this.result(row,plan.history),...this.parseRevenue(row?.revenue_json)};
    };
    const key=this.totalsCacheKey();
    return this.totalResult ??= this.metadata.totals ? this.metadata.totals(key,compute) : compute();
  }
  private async overviewResolution():Promise<HistoryReports> {
    // Daily exports have no hourly distribution. Keep their totals and report the
    // actual chart resolution, instead of silently excluding the entire day.
    if(this.q.interval==='hour'||this.q.interval==='minute') {
      const daily=this.derived({interval:'day'});
      if((await daily.plan()).files.length) return daily;
    }
    return this;
  }
  /** The dashboard's main card never calculates unrelated rankings. */
  async overviewCard():Promise<OverviewCard> {
    const reports=await this.overviewResolution(),card=await reports.overviewMetrics();
    return reports===this?card:{...card,seriesInterval:'day'};
  }
  /** Changes against a previous period need totals, not another chart or site scan. */
  async overviewTotals():Promise<OverviewMetrics> {
    const reports=await this.overviewResolution(),totals=await reports.totals();
    return reports.metricTotals(totals);
  }
  private metricTotals({total,plan,revenue,reportingRevenue}:Totals):OverviewMetrics {
    return {visitors:total.visitors,visits:total.visits,pageviews:total.pageviews,events:total.events,bounceRate:total.bounce_visits===null||total.bounces===null?null:total.bounce_visits?100*total.bounces/total.bounce_visits:0,visitDuration:total.visits&&total.duration!==null?total.duration/total.visits:null,...(revenue?.length?{revenue}:{}),...(reportingRevenue?{reportingRevenue}:{}),history:plan.history,rawOnly:!plan.files.length};
  }
  /** Compatibility report for consumers that still need all three rankings. */
  async overview():Promise<Overview> {
    const reports=await this.overviewResolution(),card=await reports.overviewMetrics();
    const pages=await reports.breakdown('page',20),sources=await reports.breakdown('source',20),eventNames=await reports.breakdown('event',20);
    return {...card,...(reports===this?{}:{seriesInterval:'day' as const}),pages:pages.rows,sources:sources.rows,eventNames:eventNames.rows,breakdownHistory:{pages:pages.history!,sources:sources.history!,eventNames:eventNames.history!}};
  }
  private async nativeFusedOverview(plan:Plan,skipNativePrecedence:boolean,hasRevenue:boolean):Promise<{totals:Totals;seriesRows:Row[]}> {
    const q=this.q,interval=q.interval||(q.end-q.start>366*86400000?'month':'day');
    const eventOrGoalFiltered=hasEventOrGoalFilter(q.filters);
    const scope=reportScope(q,this.db,false,true,true,false,false,skipNativePrecedence);
    let {from,values}=scope;
    const hourly=interval==='hour';
    if(hourly){
      const joinMarker=' WHERE ';
      const whereIdx=from.indexOf(joinMarker);
      from=from.slice(0,whereIdx)+` ASOF JOIN (SELECT unnest(from_json(?, '["BIGINT"]')) AS at) hb ON e.received_at>=hb.at`+from.slice(whereIdx);
      const beforeWhereCount=(from.slice(0,whereIdx).match(/\?/g)||[]).length;
      values=[...values.slice(0,beforeWhereCount),JSON.stringify(hourBuckets(q.start,q.end,q.timezone)),...values.slice(beforeWhereCount)];
    }
    const bucket=interval==='minute'?`CAST(CAST(floor(e.received_at/60000)*60000 AS BIGINT) AS VARCHAR)`:interval==='hour'?`CAST(hb.at AS VARCHAR)`:`strftime(${localTimestampSQL('e.received_at',q.start,q.end,q.timezone)},'${interval==='month'?'%Y-%m-01':'%Y-%m-%d'}')`;
    const bounce=bounceEligibility(q);
    const revExpr=hasRevenue?revenueResolutionSQL('e'):null;
    const revCfgCTE=hasRevenue?'rev_cfg AS (SELECT CAST(? AS VARCHAR) rep_cur,? rates_json), ':'';
    const revCfgValues:DuckDBValue[]=hasRevenue?[q.reportingCurrency??null,JSON.stringify(q.exchangeRates||{})]:[];
    const revFrom=hasRevenue?from.replace(' WHERE ',' CROSS JOIN rev_cfg rcfg WHERE '):from;
    const revCols=hasRevenue?`,${revExpr!.amt} rev_amt,${revExpr!.cur} rev_cur`:'';
    const revCTEs=hasRevenue?`, tot_rev_by_cur AS (SELECT rev_cur,sum(rev_amt)::VARCHAR rev_sum,count(*)::BIGINT rev_n FROM filtered WHERE rev_amt IS NOT NULL AND rev_cur IS NOT NULL GROUP BY rev_cur), tot_rev_agg AS (SELECT to_json(list({'currency':rev_cur,'sum':rev_sum,'conversions':rev_n} ORDER BY rev_cur))::VARCHAR revenue_json FROM tot_rev_by_cur)`:'';
    const visitorCount=eventOrGoalFiltered?'count(DISTINCT visitor_id)::HUGEINT':"count(DISTINCT visitor_id) FILTER(WHERE session_id!='')::HUGEINT";
    const visitCount=`count(DISTINCT session_id) FILTER(WHERE session_id!='')::HUGEINT`;
    const seriesWhere=eventOrGoalFiltered?'':" WHERE session_id!=''";
    const sql=`WITH ${revCfgCTE}filtered AS (SELECT ${bucket} group_key,e.visitor_id,e.session_id,e.name,s.is_bounce,${bounce.sql} bounce_eligible,(s.last_behavior_at-s.started_at)/1000.0 duration${revCols} ${revFrom}),
      tot_counts AS (SELECT ${visitorCount} visitors,${visitCount} visits,count(*) FILTER(WHERE name='pageview')::HUGEINT pageviews,count(*)::HUGEINT events FROM filtered),
      tot_sessions AS (SELECT count(*) FILTER(WHERE session_id!='' AND is_bounce AND bounce_eligible)::HUGEINT bounces,coalesce(sum(duration) FILTER(WHERE session_id!=''),0.0) duration,count(*) FILTER(WHERE session_id!='' AND bounce_eligible)::HUGEINT bounce_visits FROM (SELECT DISTINCT session_id,is_bounce,duration,bounce_eligible FROM filtered))${revCTEs},
      ser_filtered AS (SELECT * FROM filtered${seriesWhere}),
      ser_counts AS (SELECT group_key,${visitorCount} visitors,${visitCount} visits,count(*) FILTER(WHERE name='pageview')::HUGEINT pageviews,count(*)::HUGEINT events FROM ser_filtered GROUP BY group_key),
      ser_sessions AS (SELECT group_key,count(*) FILTER(WHERE session_id!='' AND is_bounce AND bounce_eligible)::HUGEINT bounces,coalesce(sum(duration) FILTER(WHERE session_id!=''),0.0) duration,count(*) FILTER(WHERE session_id!='' AND bounce_eligible)::HUGEINT bounce_visits FROM (SELECT DISTINCT group_key,session_id,is_bounce,duration,bounce_eligible FROM ser_filtered) GROUP BY group_key)
      SELECT '__total__' AS row_kind,NULL::VARCHAR AS group_key,tc.visitors::VARCHAR visitors,tc.visits::VARCHAR visits,tc.pageviews::VARCHAR pageviews,tc.events::VARCHAR events,ts.bounces::VARCHAR bounces,ts.duration::VARCHAR duration,ts.bounce_visits::VARCHAR bounce_visits,${hasRevenue?'tr.revenue_json':'NULL::VARCHAR'} AS revenue_json FROM tot_counts tc CROSS JOIN tot_sessions ts${hasRevenue?' LEFT JOIN tot_rev_agg tr ON true':''}
      UNION ALL
      SELECT 'series' AS row_kind,sc.group_key,sc.visitors::VARCHAR visitors,sc.visits::VARCHAR visits,sc.pageviews::VARCHAR pageviews,sc.events::VARCHAR events,ss.bounces::VARCHAR bounces,ss.duration::VARCHAR duration,ss.bounce_visits::VARCHAR bounce_visits,NULL::VARCHAR AS revenue_json FROM ser_counts sc JOIN ser_sessions ss ON sc.group_key IS NOT DISTINCT FROM ss.group_key
      ORDER BY row_kind ASC,group_key ASC`;
    const rows=await this.rows(sql,[...revCfgValues,...bounce.values,...values]);
    const totalRow=rows.find(r=>r.row_kind==='__total__');
    const seriesRows=rows.filter(r=>r.row_kind==='series');
    const totals:Totals={plan,total:this.result(totalRow,plan.history),...this.parseRevenue(totalRow?.revenue_json)};
    return {totals,seriesRows};
  }
  private async overviewMetrics():Promise<OverviewCard> {
    const q=this.q;
    // Warm per-site bounds + revenue flag once (0 SQL on warm hits), avoiding repeated all-time scans.
    let firstRaw: number | null;
    let lastRaw: number | null;
    let hasRevenue = true;
    if (this.metadata.getSiteFacts) {
      const facts = await this.metadata.getSiteFacts();
      firstRaw = q.includeImported === false ? facts.firstNativeAt : facts.firstAllAt;
      lastRaw = q.includeImported === false ? facts.lastNativeAt : facts.lastAllAt;
      hasRevenue = facts.hasRevenue;
    } else {
      const timing=(await this.rows(`SELECT min(received_at) FILTER(WHERE ${excludeNonTrafficSQL()}) first_at,max(received_at) FILTER(WHERE ${excludeNonTrafficSQL()}) last_at FROM ${this.db}.events WHERE site_id=?${q.includeImported===false?" AND source_id='native'":''}`,[q.siteId]))[0]!;
      firstRaw = safe(timing.first_at);
      lastRaw = safe(timing.last_at);
    }
    const plan=await this.plan();
    const totalsKey=this.totalsCacheKey();
    const cachedTotals=this.totalResult ?? this.metadata.peekTotals?.(totalsKey);
    let totals:Totals;
    let seriesRows:Row[];
    if (!cachedTotals && !plan.files.length) {
      const skipPrecedence=await this.canSkipNativePrecedence();
      const fused=await this.nativeFusedOverview(plan,skipPrecedence,hasRevenue);
      totals=fused.totals;
      seriesRows=fused.seriesRows;
      this.totalResult=Promise.resolve(totals);
      this.metadata.putTotals?.(totalsKey,totals);
    } else {
      totals = cachedTotals ? await (this.totalResult ??= cachedTotals) : await this.totals();
      const seriesSQL=await this.combined(totals.plan,'date');
      seriesRows=await this.rows(seriesSQL.sql+' ORDER BY group_key',seriesSQL.values);
    }
    const series=seriesRows.map(r=>{
      const n=this.result(r,totals.plan.history);
      return {date:r.group_key,visitors:n.visitors,visits:n.visits,pageviews:n.pageviews,viewsPerVisit:n.visits&&n.pageviews!==null?n.pageviews/n.visits:null,bounceRate:n.bounce_visits===null||n.bounces===null?null:n.bounce_visits?100*n.bounces/n.bounce_visits:0,visitDuration:n.visits&&n.duration!==null?n.duration/n.visits:null};
    });
    const firsts=[firstRaw,...(q.includeImported===false?[]:(await this.files()).filter(f=>f.timezone===q.timezone).map(f=>Number(f.start_at)))].filter((n):n is number=>n!==null);
    return {...this.metricTotals(totals),series,firstEvent:firsts.length?Math.min(...firsts):null,watermark:lastRaw};
  }
  async breakdown(dimension:ReportDimension,limit:number,search='',offset=0,order:BreakdownOrder={sort:'visitors',direction:'desc'}):Promise<DimensionReport> {
    if(this.q.interval==='hour'||this.q.interval==='minute') {
      const daily=this.derived({interval:'day'});
      if((await daily.plan(dimension)).files.length) return daily.breakdown(dimension,limit,search,offset,order);
    }
    const plan=await this.plan(dimension),{plan:denominator,total}=await this.totals(),query=await this.combined(plan,dimension);
    // Compute ratios after combining native and imported counts; never average percentages.
    const sortColumn={name:'group_key',visitors:'CAST(visitors AS HUGEINT)',bounceRate:'bounce_rate',visitDuration:'visit_duration'}[order.sort];
    const rows=await this.rows(`SELECT *,100.0*CAST(bounces AS DOUBLE)/NULLIF(CAST(bounce_visits AS DOUBLE),0) bounce_rate,
      CAST(duration AS DOUBLE)/NULLIF(CAST(visits AS DOUBLE),0) visit_duration
      FROM (${query.sql}) combined ${search?'WHERE contains(lower(group_key),lower(?))':''}
      ORDER BY ${sortColumn} ${order.direction} NULLS LAST,group_key ASC NULLS LAST LIMIT ? OFFSET ?`,[...query.values,...(search?[search]:[]),limit+1,offset]);
    const sameCoverage=coverageKey(plan.history.included)===coverageKey(denominator.history.included);
    plan.history.denominatorUnavailable=!sameCoverage;
    const page=rows.slice(0,limit),located=dimension==='city'?await this.cityLocations(page.map(r=>r.group_key).filter((c):c is string=>typeof c==='string')):new Map();
    const pagedRevenue=dimension==='page'&&(await this.siteHasRevenue())?await this.pageRevenue(page.map(r=>r.group_key).filter((p):p is string=>typeof p==='string')):new Map();
    return {dimension,totalVisitors:sameCoverage?total.visitors:null,hasMore:rows.length>limit,history:plan.history,rows:page.map(r=>{const n=this.result(r,plan.history);const rev=dimension==='page'?(pagedRevenue.get(r.group_key)||{}):this.parseRevenue(r.revenue_json);const rawScroll=dimension==='page'?safe(r.scroll_depth):null;const rawTime=dimension==='page'?safe(r.time_on_page):null;const pageEngagement=dimension==='page'?{scrollDepth:rawScroll===null?null:Math.max(0,Math.min(100,Math.round(rawScroll))),timeOnPage:rawTime===null?null:Math.max(0,Math.round(rawTime))}:{};return {name:r.group_key??'',missing:r.group_key===null,visitors:n.visitors,pageviews:n.pageviews,events:n.events,
      ...(hasBreakdownSessionMetrics(dimension)?{bounceRate:safe(r.bounce_rate),visitDuration:safe(r.visit_duration)}:{}),...pageEngagement,...rev,...located.get(r.group_key)};})};
  }
  /** Revenue attributed to displayed page paths (includes custom conversion events on those paths). */
  private async pageRevenue(pages:string[]) {
    if(!pages.length)return new Map<string,{revenue?:RevenueCurrencyTotal[];reportingRevenue?:ReportingRevenueTotal}>();
    const skipPrecedence=await this.canSkipNativePrecedence();
    const {from,values}=reportScope(this.q,this.db,false,true,false,false,false,skipPrecedence);
    const revExpr=revenueResolutionSQL('e');
    const rows=await this.rows(`WITH rev_cfg AS (SELECT CAST(? AS VARCHAR) rep_cur,? rates_json), resolved AS (SELECT e.pathname group_key,${revExpr.amt} rev_amt,${revExpr.cur} rev_cur ${from.replace(' WHERE ',' CROSS JOIN rev_cfg rcfg WHERE ')} AND e.pathname IN (SELECT unnest(from_json(?, '["VARCHAR"]')))), rev_by_cur AS (SELECT group_key,rev_cur,sum(rev_amt)::VARCHAR rev_sum,count(*)::BIGINT rev_n FROM resolved WHERE rev_amt IS NOT NULL AND rev_cur IS NOT NULL GROUP BY group_key,rev_cur) SELECT group_key,to_json(list({'currency':rev_cur,'sum':rev_sum,'conversions':rev_n} ORDER BY rev_cur))::VARCHAR revenue_json FROM rev_by_cur GROUP BY group_key`,[this.q.reportingCurrency??null,JSON.stringify(this.q.exchangeRates||{}),...values,JSON.stringify(pages)]);
    return new Map(rows.map(r=>[String(r.group_key),this.parseRevenue(r.revenue_json)]));
  }
  /** Approximate (0.1°) location per city name: its most frequent country/coordinates among native events in range. */
  private async cityLocations(cities:string[]) {
    if(!cities.length)return new Map<string,{country:string;latitude:number;longitude:number}>();
    const rows=await this.rows(`SELECT city,arg_max(country,n) country,arg_max(latitude,n) latitude,arg_max(longitude,n) longitude FROM (SELECT city,country,latitude,longitude,count(*) n FROM ${this.db}.events WHERE site_id=? AND received_at>=? AND received_at<? AND ${excludeNonTrafficSQL()} AND latitude IS NOT NULL AND longitude IS NOT NULL AND city IN (SELECT unnest(from_json(?, '["VARCHAR"]'))) GROUP BY ALL) GROUP BY city`,[this.q.siteId,BigInt(this.q.start),BigInt(this.q.end),JSON.stringify(cities)]);
    return new Map(rows.map(r=>[String(r.city),{country:String(r.country??''),latitude:Number(r.latitude),longitude:Number(r.longitude)}]));
  }

  /** Public API contributions, before metrics/ordering. Keeps aggregation in the owner database. */
  async statsContribution(dimensions:Array<ReportDimension|'date'>,interval='day',normalizeSource=true) {
    const ordinary=dimensions.filter((d):d is ReportDimension=>d!=='date'),plan=await this.plan(ordinary[0],ordinary.slice(1)),q=this.q;
    if(!plan.files.length)return {query:null,history:plan.history};
    const m=metrics(plan.table),filters=filterSQL(this.historyFilters(),importedField);
    const expressions=dimensions.map(d=>d==='date'?`strftime(date_trunc('${interval}',r.date),'%Y-%m-%d')`:d==='source'&&normalizeSource?"CASE WHEN coalesce(r.source,'')='' THEN 'Direct / None' ELSE r.source END":`coalesce(${importedField(d).sql},${d.startsWith('prop:')?"'(none)'":"''"})`);
    const selections=expressions.map((sql,i)=>`${sql} d${i}`).join(',')||"'all' group_key",keys=dimensions.map((_,i)=>'d'+i).join(',')||'group_key';
    const fileJSON=JSON.stringify(plan.files.map(f=>({id:f.importId,filename:f.filename,first:f.first,until:f.until,start:f.start,end:f.end,missing:metricNames.filter(k=>!m[k]||!f.columns.includes(m[k]!))})));
    const select=metricNames.map(k=>`${m[k]?`r."${m[k]}"::${k==='duration'?'DOUBLE':'HUGEINT'}`:'NULL::HUGEINT'} ${k}`).join(',');
    const scaffold=!ordinary.length?` UNION ALL SELECT ${dimensions.length?dimensions.map((_,i)=>`strftime(date_trunc('${interval}',d.day),'%Y-%m-%d') d${i}`).join(','):"'all' group_key"},${metricNames.map(k=>`CASE WHEN json_contains(f.missing,to_json('${k}')) THEN NULL ELSE 0 END ${k}`).join(',')} FROM eligible_imports f,generate_series(timezone(?,to_timestamp(f.start_at/1000.0)),timezone(?,to_timestamp(f.end_at/1000.0))-INTERVAL '1 day',INTERVAL '1 day') d(day)` : '';
    const raw=`WITH eligible_imports AS (SELECT value->>'id' id,value->>'filename' filename,value->>'first' first_day,value->>'until' until_day,(value->>'start')::BIGINT start_at,(value->>'end')::BIGINT end_at,value->'missing' missing FROM json_each(?))
      SELECT ${selections},${select} FROM ${this.db}.${plan.table} r JOIN eligible_imports f ON f.id=r.import_id AND f.filename=r.file_id WHERE r.date>=CAST(f.first_day AS DATE) AND r.date<CAST(f.until_day AS DATE) AND epoch_ms(timezone(?,CAST(r.date AS TIMESTAMP)))>=f.start_at AND epoch_ms(timezone(?,CAST(r.date AS TIMESTAMP)))<f.end_at${filters.sql}${scaffold}`;
    let query:SQL={sql:`SELECT ${keys},${metricNames.map(k=>`${sum(k)} ${k}`).join(',')},NULL::DOUBLE scroll_depth,NULL::DOUBLE time_on_page FROM (${raw}) h GROUP BY ${keys}`,values:[fileJSON,q.timezone,q.timezone,...filters.values,...(scaffold?[q.timezone,q.timezone]:[])]};
    // Page totals and entrances are independent datasets. Never use page visits as the bounce divisor.
    if(plan.table==='imported_pages'&&(ordinary.includes('page')||q.filters?.some(f=>f.dimension==='page'))) {
      const entrances=this.derived({filters:q.filters?.map(f=>f.dimension==='page'?{...f,dimension:'entry_page'}:f)});
      const entry=await entrances.statsContribution(dimensions.map(d=>d==='page'?'entry_page':d),interval,normalizeSource);
      const key=(ranges:HistoryRange[])=>JSON.stringify([...new Set(ranges.map(r=>r.importId))].sort().map(id=>[id,coverageKey(ranges.filter(r=>r.importId===id))]));
      if(entry.query&&key(plan.history.included)===key(entry.history.included)) {
        const join=dimensions.length?dimensions.map((_,i)=>`p.d${i} IS NOT DISTINCT FROM b.d${i}`).join(' AND '):'true';
        // An absent entrance row is zero; a present row with an absent metric remains null.
        const projection=metricNames.map(k=>['bounces','bounce_visits'].includes(k)?`CASE WHEN b.present THEN b.${k} ELSE 0 END ${k}`:`p.${k}`).join(',');
        query={sql:`SELECT ${dimensions.length?dimensions.map((_,i)=>`p.d${i}`).join(','):'p.group_key'},${projection},p.scroll_depth,p.time_on_page FROM (${query.sql}) p LEFT JOIN (SELECT *,true present FROM (${entry.query.sql}) e) b ON ${join}`,values:[...query.values,...entry.query.values]};
      } else plan.history.unavailableMetrics.push('bounces','bounce_visits');
    }
    return {history:plan.history,query};
  }
  async propertyKeys():Promise<string[]> {
    const plan=await this.plan('event');
    return ['url','path'].filter(name=>plan.files.some(f=>f.columns.includes(name==='url'?'link_url':'path')));
  }
  async goals(definitions:GoalDefinition[]):Promise<GoalReport[]> {
    if(!definitions.length && !this.q.filters?.some(f=>f.dimension==='goal')) return [];
    if(this.q.interval==='hour'||this.q.interval==='minute') {
      const daily=this.derived({interval:'day'});
      if((await daily.plan()).files.length) return daily.goals(definitions);
    }
    const {plan:denominator,total}=await this.totals();
    const skipPrecedence=await this.canSkipNativePrecedence();
    const hasRevenue=this.siteHasRevenueHint();
    const {from,values}=reportScope(this.q,this.db,true,true,false,false,false,skipPrecedence);
    const rulesJson=JSON.stringify((JSON.parse(goalJSON(definitions)) as Record<string,unknown>[]).map((rule,i)=>({...rule,currency:definitions[i]?.currency??null})));
    const raw=hasRevenue
      ? await (async () => {
          const goalRevExpr=revenueResolutionSQL('matched','matched.goal_currency');
          return this.rows(`WITH rules AS (SELECT value->>'id' id,value->>'event' event_name,value->>'path' path,value->>'pattern' pattern,(value->>'threshold')::INTEGER threshold,value->'props' props,value->>'currency' goal_currency FROM json_each(?)),
            rev_cfg AS (SELECT CAST(? AS VARCHAR) rep_cur,? rates_json),
            matched AS MATERIALIZED (SELECT g.id,g.goal_currency,e.visitor_id,e.revenue_amount,e.revenue_currency,e.revenue_reporting_amount,e.revenue_reporting_currency ${from.replace(' WHERE ',' CROSS JOIN rules g WHERE ')}
              AND e.name=g.event_name AND (g.path IS NULL OR CASE WHEN g.pattern IS NULL THEN e.pathname=g.path ELSE regexp_matches(e.pathname,g.pattern) END)
              AND (g.threshold IS NULL OR e.scroll_depth BETWEEN g.threshold AND 100)
              AND NOT EXISTS(SELECT 1 FROM json_each(g.props) p WHERE json_extract_string(e.props,'/'||replace(replace(p.key,'~','~0'),'/','~1')) IS DISTINCT FROM json_extract_string(p.value,'$'))),
            counts AS (SELECT id,count(DISTINCT visitor_id)::VARCHAR visitors,count(*)::VARCHAR events FROM matched GROUP BY id),
            rev_by_cur AS (SELECT id,rev_cur,sum(rev_amt)::VARCHAR rev_sum,count(*)::BIGINT rev_n FROM (SELECT matched.id,${goalRevExpr.amt} rev_amt,${goalRevExpr.cur} rev_cur FROM matched CROSS JOIN rev_cfg rcfg) r WHERE rev_amt IS NOT NULL AND rev_cur IS NOT NULL GROUP BY id,rev_cur),
            rev_agg AS (SELECT id,to_json(list({'currency':rev_cur,'sum':rev_sum,'conversions':rev_n} ORDER BY rev_cur))::VARCHAR revenue_json FROM rev_by_cur GROUP BY id)
            SELECT c.id,c.visitors,c.events,r.revenue_json FROM counts c LEFT JOIN rev_agg r ON r.id=c.id`,[rulesJson,this.q.reportingCurrency??null,JSON.stringify(this.q.exchangeRates||{}),...values]);
        })()
      : await this.rows(`WITH rules AS (SELECT value->>'id' id,value->>'event' event_name,value->>'path' path,value->>'pattern' pattern,(value->>'threshold')::INTEGER threshold,value->'props' props FROM json_each(?)),
          matched AS (SELECT g.id,e.visitor_id ${from.replace(' WHERE ',' CROSS JOIN rules g WHERE ')}
            AND e.name=g.event_name AND (g.path IS NULL OR CASE WHEN g.pattern IS NULL THEN e.pathname=g.path ELSE regexp_matches(e.pathname,g.pattern) END)
            AND (g.threshold IS NULL OR e.scroll_depth BETWEEN g.threshold AND 100)
            AND NOT EXISTS(SELECT 1 FROM json_each(g.props) p WHERE json_extract_string(e.props,'/'||replace(replace(p.key,'~','~0'),'/','~1')) IS DISTINCT FROM json_extract_string(p.value,'$')))
          SELECT id,count(DISTINCT visitor_id)::VARCHAR visitors,count(*)::VARCHAR events,NULL::VARCHAR revenue_json FROM matched GROUP BY id`,[rulesJson,...values]);
    const imported=new Map<string,{rows:Row[];history:HistoryCoverage}>();
    for(const kind of new Set(definitions.map(g=>g.kind))) {
      const dimension=kind==='page'?'page':'event',plan=await this.plan(dimension);
      let rows:Row[]=[];
      if(plan.files.length) { const sql=(await this.statsContribution([dimension])).query!; rows=await this.rows(`SELECT d0 group_key,${sum('visitors')}::VARCHAR visitors,${sum(kind==='page'?'pageviews':'events')}::VARCHAR events FROM (${sql.sql}) h GROUP BY d0`,sql.values); }
      imported.set(kind,{rows,history:plan.history});
    }
    const excluded=await this.derived({filters:[...(this.q.filters||[]),{dimension:'goal',operator:'is',values:['coverage-only']}]}).plan();
    const add=(a:number|null,b:number|null)=>a===null||b===null?null:safe(BigInt(a)+BigInt(b));
    return definitions.map(g=>{
      // Daily exports cannot reconstruct distinct visitors across paths, property combinations or scroll observations.
      const complex=g.scrollThreshold!==undefined || !!Object.keys(g.customProps||{}).length || g.kind==='page'&&g.value.includes('*');
      const report=imported.get(g.kind)!,history=structuredClone(complex?excluded.history:report.history),n=raw.find(r=>r.id===g.id),h=complex?undefined:report.rows.find(r=>r.group_key===g.value);
      const visitors=add(n?safe(n.visitors):0,h?safe(h.visitors):0), events=g.scrollThreshold!==undefined?null:add(n?safe(n.events):0,h?safe(h.events):0);
      if(events===null&&g.scrollThreshold===undefined)history.unavailableMetrics.push('events');
      if(visitors===null)history.unavailableMetrics.push('visitors');
      history.denominatorUnavailable=coverageKey(history.included)!==coverageKey(denominator.history.included);
      return {...g,visitors,events,rate:!history.denominatorUnavailable&&total.visitors&&visitors!==null?visitors/total.visitors*100:null,...this.parseRevenue(n?.revenue_json,g.currency),history};
    });
  }
}
