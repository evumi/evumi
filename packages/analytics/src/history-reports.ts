import type { DuckDBConnection, DuckDBValue } from '@duckdb/node-api';
import { aggregateRevenueBuckets, hourBuckets, hasBreakdownSessionMetrics, parseDecimalToMilliunits, type BreakdownOrder, type ReportingRevenueTotal, type RevenueCurrencyBucket, type RevenueCurrencyTotal } from '@evumi/shared';
import type { DimensionReport, GoalDefinition, GoalReport, HistoryCoverage, HistoryExclusion, HistoryRange, Overview, OverviewCard, OverviewMetrics, ReportDimension, ReportFilter, ReportRequest } from '@evumi/shared';
import { goalJSON } from './goal-sql';
import { field, filterSQL, filtersNeedSessions, reportScope, channelFallbackSQL, bounceEligibility, localTimestampSQL, dimensionNeedsSessions, excludeNonTrafficSQL, SESSION_WINDOW_MS, type ReportTableSources } from './report-sql';
import { canUseSessionRollup, ROLLUP_SESSION_DIMENSIONS, rollupFieldExpr, rollupFilterSQL, type SessionRollupState } from './rollup';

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
  hasEngagement: boolean;
};
// A single authorized report may derive daily/entrance/goal scopes. Their site,
// time range and timezone are unchanged, so reuse these reads until it returns.
export type CoalescedBreakdownSpec = {
  dimension: ReportDimension;
  limit: number;
  search: string;
  offset: number;
  order: BreakdownOrder;
  onResult: (report: DimensionReport) => void;
};
export type ReportMetadata = {
  files?: Promise<Row[]>;
  getPublishedFiles?: () => Promise<Row[]>;
  bounds?: Promise<Row>;
  totals?: SharedTotals;
  peekTotals?: (key: string) => Promise<Totals> | undefined;
  putTotals?: (key: string, value: Totals) => void;
  getSiteFacts?: () => Promise<SiteReadFacts>;
  peekSiteFacts?: () => SiteReadFacts | undefined;
  tableSources?: ReportTableSources;
  sessionRollup?: SessionRollupState;
  rollupDb?: string;
  boundaryEventsSource?: (start: number, end: number) => string;
  coalesceBreakdowns?: () => CoalescedBreakdownSpec[];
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
    return (this.metadata.files ??= this.metadata.getPublishedFiles
      ? this.metadata.getPublishedFiles()
      : this.rows(`SELECT m.id,m.source,m.timezone,f.filename,f.dataset,f.columns_json,
      epoch_ms(timezone(m.timezone,CAST(f.start_date AS TIMESTAMP))) start_at,
      epoch_ms(timezone(m.timezone,CAST(f.end_date AS TIMESTAMP)+INTERVAL '1 day')) end_at
      FROM ${this.db}.import_manifests m JOIN ${this.db}.import_files f ON f.import_id=m.id
      WHERE m.site_id=? AND m.state='published' ORDER BY start_at,m.id,f.filename`,[this.q.siteId]));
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
  private async siteHasEngagement(): Promise<boolean> {
    const cached = this.metadata.peekSiteFacts?.();
    if (cached) return cached.hasEngagement;
    if (this.metadata.getSiteFacts) return (await this.metadata.getSiteFacts()).hasEngagement;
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
    const effectiveSources =
      needSessions &&
      this.metadata.sessionRollup?.ready &&
      this.metadata.rollupDb &&
      (q.includeImported !== false || !this.metadata.sessionRollup.hasNonNative)
        ? { ...this.metadata.tableSources, sessions: `${this.metadata.rollupDb}.rollup.session_facts` }
        : this.metadata.tableSources;
    const scope=reportScope(q,this.db,false,true,needSessions,strictSessions,false,skipNativePrecedence,effectiveSources);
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
      // Breakdowns without session metrics (country, browser, os, device, event, etc.) never expose or sort by visits,
      // so skip the expensive count(DISTINCT session_id) UUID hash aggregation.
      if(!includeRevenue)return {sql:`SELECT ${expr.sql} group_key,${countSessionlessVisitors||isPropGroup?'count(DISTINCT e.visitor_id)::HUGEINT':"count(DISTINCT e.visitor_id) FILTER(WHERE e.session_id!='')::HUGEINT"} visitors,0::HUGEINT visits,count(*) FILTER(WHERE e.name='pageview')::HUGEINT pageviews,count(*)::HUGEINT events,0::HUGEINT bounces,0.0 duration,0::HUGEINT bounce_visits ${from}${extra} GROUP BY group_key`,values:[...expr.values,...values,...extraValues]};
      return {sql:`WITH ${revCfgCTE}filtered AS (SELECT ${expr.sql} group_key,e.visitor_id,e.session_id,e.name${revCols} ${revFrom}${extra}), counts AS (SELECT group_key,${visitorCount} visitors,0::HUGEINT visits,count(*) FILTER(WHERE name='pageview')::HUGEINT pageviews,count(*)::HUGEINT events,0::HUGEINT bounces,0.0 duration,0::HUGEINT bounce_visits FROM filtered GROUP BY group_key)${revCTEs} SELECT c.*,r.revenue_json FROM counts c LEFT JOIN rev_agg r ON c.group_key IS NOT DISTINCT FROM r.group_key`,values:[...revCfgValues,...expr.values,...values,...extraValues]};
    }
    const bounce=bounceEligibility(q,group==='all'||group==='date'?undefined:group);
    return {sql:`WITH ${revCfgCTE}filtered AS MATERIALIZED (SELECT ${expr.sql} group_key,e.visitor_id,e.session_id,e.name,s.is_bounce,${bounce.sql} bounce_eligible,(s.last_behavior_at-s.started_at)/1000.0 duration${revCols} ${revFrom}${extra}), counts AS (SELECT group_key,${visitorCount} visitors,count(*) FILTER(WHERE name='pageview')::HUGEINT pageviews,count(*)::HUGEINT events FROM filtered GROUP BY group_key), sessions AS (SELECT group_key,count(*)::HUGEINT visits,count(*) FILTER(WHERE is_bounce AND bounce_eligible)::HUGEINT bounces,coalesce(sum(duration),0.0) duration,count(*) FILTER(WHERE bounce_eligible)::HUGEINT bounce_visits FROM (SELECT group_key,session_id,any_value(is_bounce) is_bounce,any_value(duration) duration,bool_or(bounce_eligible) bounce_eligible FROM filtered WHERE session_id!='' GROUP BY group_key,session_id) GROUP BY group_key)${revCTEs} SELECT c.group_key,c.visitors,coalesce(s.visits,0::HUGEINT) visits,c.pageviews,c.events,coalesce(s.bounces,0::HUGEINT) bounces,coalesce(s.duration,0.0) duration,coalesce(s.bounce_visits,0::HUGEINT) bounce_visits${includeRevenue?',r.revenue_json':''} FROM counts c LEFT JOIN sessions s ON c.group_key IS NOT DISTINCT FROM s.group_key${includeRevenue?' LEFT JOIN rev_agg r ON c.group_key IS NOT DISTINCT FROM r.group_key':''}`,values:[...revCfgValues,...expr.values,...bounce.values,...values,...extraValues]};
  }
  private async combined(plan:Plan,group:'all'|'date'|ReportDimension,includePageviewEvents=false):Promise<SQL> {
    const skipPrecedence=await this.canSkipNativePrecedence();
    const hasRevenue=this.siteHasRevenueHint();
    const includeRevenue=hasRevenue&&(group==='all'||(group!=='date'&&revenueBreakdownDimensions.has(group)));
    const native=this.native(group,includePageviewEvents,skipPrecedence,hasRevenue),interval=this.q.interval||(this.q.end-this.q.start>366*86400000?'month':'day');
    const imported=plan.files.length?(await this.statsContribution(group==='all'?[]:[group],interval,false)).query:null;
    const historySQL=imported?`SELECT ${group==='all'?'group_key':'d0'} group_key,${metricNames.join(',')}${includeRevenue?',NULL::VARCHAR revenue_json':''} FROM (${imported.sql}) h`:null;
    if (!historySQL) {
      return {sql:`SELECT group_key,${metricNames.map(k=>`${k}::VARCHAR ${k}`).join(',')}${includeRevenue?',revenue_json':''} FROM (${native.sql}) n`,values:native.values};
    }
    return {sql:`WITH contributions AS (SELECT * FROM (${native.sql}) n UNION ALL ${historySQL}) SELECT group_key,${metricNames.map(k=>`${sum(k)}::VARCHAR ${k}`).join(',')}${includeRevenue?',any_value(revenue_json) FILTER(WHERE revenue_json IS NOT NULL) revenue_json':''} FROM contributions GROUP BY group_key`,values:[...native.values,...imported!.values]};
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
      const plan=await this.plan();
      if (!plan.files.length && this.metadata.sessionRollup?.ready && this.metadata.rollupDb) {
        const skipPrecedence = await this.canSkipNativePrecedence();
        const hasRevenue = await this.siteHasRevenue();
        if (canUseSessionRollup(this.q, this.metadata.sessionRollup, hasRevenue, !skipPrecedence, undefined, false)) {
          return this.rollupTotals(plan);
        }
      }
      const query=await this.combined(plan,'all');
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
    const scope=reportScope(q,this.db,false,true,true,false,false,skipNativePrecedence,this.metadata.tableSources);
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
    const seriesWhere=eventOrGoalFiltered?'':" WHERE session_id!=''";
    // Demand-driven dashboard coalescing: only fold sibling breakdowns when no published import
    // of ANY dataset overlaps [q.start, q.end) (`skipNativePrecedence`), and no revenue/page/city extras apply.
    const coalesced = skipNativePrecedence && !hasRevenue && this.metadata.coalesceBreakdowns ? this.metadata.coalesceBreakdowns() : [];
    const extraDims: Array<{ spec: CoalescedBreakdownSpec; alias: string; needSes: boolean; extraFilter: string }> = [];
    const extraCols: string[] = [];
    const extraColValues: DuckDBValue[] = [];
    const seenDimCol = new Map<ReportDimension, string>();
    for (let i = 0; i < coalesced.length; i++) {
      const spec = coalesced[i]!;
      const dim = spec.dimension;
      // Only fold dimensions that use the exact same events+sessions scan (no separate engagement/city/strict-session pass).
      if (dim === 'page' || dim === 'city' || dimensionNeedsSessions(dim)) continue;
      let colAlias = seenDimCol.get(dim);
      if (!colAlias) {
        const expr = field(dim);
        colAlias = `d_${seenDimCol.size}`;
        seenDimCol.set(dim, colAlias);
        extraCols.push(`,${expr.sql} ${colAlias}`);
        extraColValues.push(...expr.values);
      }
      const needSes = hasBreakdownSessionMetrics(dim);
      const isProp = dim.startsWith('prop:');
      const extraConds: string[] = [];
      if (dim === 'event') extraConds.push("name NOT IN ('pageview','engagement')");
      if (!isProp && !eventOrGoalFiltered) extraConds.push("session_id!=''");
      if (isProp && !eventOrGoalFiltered) extraConds.push(`(session_id!='' OR ${colAlias} IS NOT NULL)`);
      extraDims.push({ spec, alias: colAlias, needSes, extraFilter: extraConds.length ? ` WHERE ${extraConds.join(' AND ')}` : '' });
    }
    const extraCtes: string[] = [];
    const extraUnions: string[] = [];
    const extraTailValues: DuckDBValue[] = [];
    for (let i = 0; i < extraDims.length; i++) {
      const { spec, alias, needSes, extraFilter } = extraDims[i]!;
      const rk = `b_${i}`;
      const isProp = spec.dimension.startsWith('prop:');
      const countSessionless = spec.dimension === 'event' || eventOrGoalFiltered;
      const vExpr = countSessionless
        ? 'count(DISTINCT visitor_id)::HUGEINT'
        : isProp
          ? `count(DISTINCT visitor_id) FILTER(WHERE session_id!='' OR ${alias} IS NOT NULL)::HUGEINT`
          : "count(DISTINCT visitor_id) FILTER(WHERE session_id!='')::HUGEINT";
      const searchCond = spec.search ? ' WHERE contains(lower(group_key),lower(?))' : '';
      const sortCol = { name: 'group_key', visitors: 'CAST(visitors AS HUGEINT)', bounceRate: '100.0*CAST(bounces AS DOUBLE)/NULLIF(CAST(bounce_visits AS DOUBLE),0)', visitDuration: 'CAST(duration AS DOUBLE)/NULLIF(CAST(visits AS DOUBLE),0)' }[spec.order.sort];
      if (!needSes) {
        extraCtes.push(`, ${rk}_agg AS (SELECT ${alias} group_key,${vExpr} visitors,0::HUGEINT visits,count(*) FILTER(WHERE name='pageview')::HUGEINT pageviews,count(*)::HUGEINT events,0::HUGEINT bounces,0.0 duration,0::HUGEINT bounce_visits FROM filtered${extraFilter} GROUP BY ${alias})`);
        extraUnions.push(`UNION ALL SELECT * FROM (SELECT '${rk}' AS row_kind,group_key,visitors::VARCHAR visitors,visits::VARCHAR visits,pageviews::VARCHAR pageviews,events::VARCHAR events,bounces::VARCHAR bounces,duration::VARCHAR duration,bounce_visits::VARCHAR bounce_visits,NULL::VARCHAR AS revenue_json FROM ${rk}_agg${searchCond} ORDER BY ${sortCol} ${spec.order.direction} NULLS LAST,group_key ASC NULLS LAST LIMIT ? OFFSET ?)`);
      } else {
        extraCtes.push(`, ${rk}_c AS (SELECT ${alias} group_key,${vExpr} visitors,count(*) FILTER(WHERE name='pageview')::HUGEINT pageviews,count(*)::HUGEINT events FROM filtered${extraFilter} GROUP BY ${alias}), ${rk}_s AS (SELECT group_key,count(*)::HUGEINT visits,count(*) FILTER(WHERE is_bounce AND bounce_eligible)::HUGEINT bounces,coalesce(sum(duration),0.0) duration,count(*) FILTER(WHERE bounce_eligible)::HUGEINT bounce_visits FROM (SELECT ${alias} group_key,session_id,any_value(is_bounce) is_bounce,any_value(duration) duration,bool_or(bounce_eligible) bounce_eligible FROM filtered${extraFilter ? `${extraFilter} AND session_id!=''` : " WHERE session_id!=''"} GROUP BY 1,2) GROUP BY group_key), ${rk}_j AS (SELECT c.group_key,c.visitors,coalesce(s.visits,0::HUGEINT) visits,c.pageviews,c.events,coalesce(s.bounces,0::HUGEINT) bounces,coalesce(s.duration,0.0) duration,coalesce(s.bounce_visits,0::HUGEINT) bounce_visits FROM ${rk}_c c LEFT JOIN ${rk}_s s ON c.group_key IS NOT DISTINCT FROM s.group_key)`);
        extraUnions.push(`UNION ALL SELECT * FROM (SELECT '${rk}' AS row_kind,group_key,visitors::VARCHAR visitors,visits::VARCHAR visits,pageviews::VARCHAR pageviews,events::VARCHAR events,bounces::VARCHAR bounces,duration::VARCHAR duration,bounce_visits::VARCHAR bounce_visits,NULL::VARCHAR AS revenue_json FROM ${rk}_j${searchCond} ORDER BY ${sortCol} ${spec.order.direction} NULLS LAST,group_key ASC NULLS LAST LIMIT ? OFFSET ?)`);
      }
      if (spec.search) extraTailValues.push(spec.search);
      extraTailValues.push(spec.limit + 1, spec.offset);
    }
    const sql=`WITH ${revCfgCTE}filtered AS MATERIALIZED (SELECT ${bucket} group_key,e.visitor_id,e.session_id,e.name,s.is_bounce,${bounce.sql} bounce_eligible,(s.last_behavior_at-s.started_at)/1000.0 duration${revCols}${extraCols.join('')} ${revFrom}),
      tot_counts AS (SELECT ${visitorCount} visitors,count(*) FILTER(WHERE name='pageview')::HUGEINT pageviews,count(*)::HUGEINT events FROM filtered),
      tot_sessions AS (SELECT count(*)::HUGEINT visits,count(*) FILTER(WHERE is_bounce AND bounce_eligible)::HUGEINT bounces,coalesce(sum(duration),0.0) duration,count(*) FILTER(WHERE bounce_eligible)::HUGEINT bounce_visits FROM (SELECT session_id,any_value(is_bounce) is_bounce,any_value(duration) duration,bool_or(bounce_eligible) bounce_eligible FROM filtered WHERE session_id!='' GROUP BY session_id))${revCTEs},
      ser_filtered AS (SELECT group_key,visitor_id,session_id,name,is_bounce,bounce_eligible,duration FROM filtered${seriesWhere}),
      ser_counts AS (SELECT group_key,${visitorCount} visitors,count(*) FILTER(WHERE name='pageview')::HUGEINT pageviews,count(*)::HUGEINT events FROM ser_filtered GROUP BY group_key),
      ser_sessions AS (SELECT group_key,count(*)::HUGEINT visits,count(*) FILTER(WHERE is_bounce AND bounce_eligible)::HUGEINT bounces,coalesce(sum(duration),0.0) duration,count(*) FILTER(WHERE bounce_eligible)::HUGEINT bounce_visits FROM (SELECT group_key,session_id,any_value(is_bounce) is_bounce,any_value(duration) duration,bool_or(bounce_eligible) bounce_eligible FROM ser_filtered WHERE session_id!='' GROUP BY group_key,session_id) GROUP BY group_key)${extraCtes.join('')}
      SELECT '__total__' AS row_kind,NULL::VARCHAR AS group_key,tc.visitors::VARCHAR visitors,ts.visits::VARCHAR visits,tc.pageviews::VARCHAR pageviews,tc.events::VARCHAR events,ts.bounces::VARCHAR bounces,ts.duration::VARCHAR duration,ts.bounce_visits::VARCHAR bounce_visits,${hasRevenue?'tr.revenue_json':'NULL::VARCHAR'} AS revenue_json FROM tot_counts tc CROSS JOIN tot_sessions ts${hasRevenue?' LEFT JOIN tot_rev_agg tr ON true':''}
      UNION ALL
      SELECT * FROM (SELECT 'series' AS row_kind,sc.group_key,sc.visitors::VARCHAR visitors,coalesce(ss.visits,0::HUGEINT)::VARCHAR visits,sc.pageviews::VARCHAR pageviews,sc.events::VARCHAR events,coalesce(ss.bounces,0::HUGEINT)::VARCHAR bounces,coalesce(ss.duration,0.0)::VARCHAR duration,coalesce(ss.bounce_visits,0::HUGEINT)::VARCHAR bounce_visits,NULL::VARCHAR AS revenue_json FROM ser_counts sc LEFT JOIN ser_sessions ss ON sc.group_key IS NOT DISTINCT FROM ss.group_key ORDER BY sc.group_key ASC)
      ${extraUnions.join('\n      ')}`;
    const rows=await this.rows(sql,[...revCfgValues,...bounce.values,...extraColValues,...values,...extraTailValues]);
    let totalRow: Row | undefined;
    const seriesRows: Row[] = [];
    const byCoalesced = extraDims.length ? new Map<string, Row[]>() : null;
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i]!;
      if (r.row_kind === '__total__') totalRow = r;
      else if (r.row_kind === 'series') seriesRows.push(r);
      else if (byCoalesced) {
        const list = byCoalesced.get(r.row_kind);
        if (list) list.push(r);
        else byCoalesced.set(r.row_kind, [r]);
      }
    }
    seriesRows.sort((a, b) => (a.group_key < b.group_key ? -1 : a.group_key > b.group_key ? 1 : 0));
    const totals:Totals={plan,total:this.result(totalRow,plan.history),...this.parseRevenue(totalRow?.revenue_json)};
    if (extraDims.length) {
      for (let i = 0; i < extraDims.length; i++) {
        const { spec, needSes } = extraDims[i]!;
        const dimRows = byCoalesced?.get(`b_${i}`) ?? [];
        const page = dimRows.slice(0, spec.limit);
        const dimPlan = await this.plan(spec.dimension);
        const sameCoverage = coverageKey(dimPlan.history.included) === coverageKey(plan.history.included);
        dimPlan.history.denominatorUnavailable = !sameCoverage;
        spec.onResult({
          dimension: spec.dimension,
          totalVisitors: sameCoverage ? totals.total.visitors : null,
          hasMore: dimRows.length > spec.limit,
          history: dimPlan.history,
          rows: page.map((r) => {
            const n = this.result(r, dimPlan.history);
            const bounceRate = n.bounce_visits && n.bounces !== null ? (100 * n.bounces) / n.bounce_visits : null;
            const visitDuration = n.visits && n.duration !== null ? n.duration / n.visits : null;
            return {
              name: r.group_key ?? '',
              missing: r.group_key === null,
              visitors: n.visitors,
              pageviews: n.pageviews,
              events: n.events,
              ...(needSes ? { bounceRate, visitDuration } : {}),
            };
          }),
        });
      }
    }
    return {totals,seriesRows};
  }
  private async rollupBoundaryChunks(rFilter: { sql: string; values: DuckDBValue[] }) {
    const q = this.q;
    const rollupDb = this.metadata.rollupDb!;
    const boundaryRows = await this.rows(
      `SELECT id, first_ev_at, last_ev_at FROM ${rollupDb}.rollup.session_facts sf
       WHERE sf.site_id=? AND sf.last_ev_at>=? AND sf.first_ev_at<? AND (sf.first_ev_at<? OR sf.last_ev_at>=?)${rFilter.sql}`,
      [q.siteId, BigInt(q.start), BigInt(q.end), BigInt(q.start), BigInt(q.end), ...rFilter.values],
    );
    if (!boundaryRows.length) return [];
    const startRows: Row[] = [];
    const endRows: Row[] = [];
    for (let i = 0; i < boundaryRows.length; i++) {
      const r = boundaryRows[i]!;
      if (Number(r.first_ev_at) < q.start) startRows.push(r);
      else endRows.push(r);
    }
    const chunks: Array<{ ids: string[]; winStart: number; winEnd: number; eventsSrc: string }> = [];
    if (startRows.length) {
      let maxLast = -Infinity;
      const ids: string[] = [];
      for (const r of startRows) {
        ids.push(String(r.id));
        const lt = Number(r.last_ev_at);
        if (lt > maxLast) maxLast = lt;
      }
      const winStart = q.start;
      const winEnd = Math.min(q.end, maxLast + 1);
      if (winEnd > winStart) {
        const eventsSrc =
          this.metadata.boundaryEventsSource?.(winStart, winEnd) ??
          this.metadata.tableSources?.events ??
          `${this.db}.events`;
        chunks.push({ ids, winStart, winEnd, eventsSrc });
      }
    }
    if (endRows.length) {
      let minFirst = Infinity;
      const ids: string[] = [];
      for (const r of endRows) {
        ids.push(String(r.id));
        const ft = Number(r.first_ev_at);
        if (ft < minFirst) minFirst = ft;
      }
      const winStart = Math.max(q.start, minFirst);
      const winEnd = q.end;
      if (winEnd > winStart) {
        const eventsSrc =
          this.metadata.boundaryEventsSource?.(winStart, winEnd) ??
          this.metadata.tableSources?.events ??
          `${this.db}.events`;
        chunks.push({ ids, winStart, winEnd, eventsSrc });
      }
    }
    return chunks;
  }
  private buildBoundaryCTE(
    chunks: Array<{ ids: string[]; winStart: number; winEnd: number; eventsSrc: string }>,
    bucketExpr: string | null,
    hourly: boolean,
    extraSelect: string,
  ): { sql: string; values: DuckDBValue[] } {
    const q = this.q;
    const rollupDb = this.metadata.rollupDb!;
    const parts: string[] = [];
    const values: DuckDBValue[] = [];
    for (const c of chunks) {
      const inSql = c.ids.length <= 64 ? `(${c.ids.map(() => '?').join(',')})` : `(SELECT unnest(from_json(?, '["VARCHAR"]')))`;
      const inArgs: DuckDBValue[] = c.ids.length <= 64 ? c.ids : [JSON.stringify(c.ids)];
      parts.push(
        `SELECT sf.id session_id,e.visitor_id${bucketExpr ? `,${bucketExpr} group_key` : ''},(e.name='pageview')::BIGINT pv,1::BIGINT ev,sf.is_bounce,sf.duration${extraSelect} FROM ${c.eventsSrc} e JOIN ${rollupDb}.rollup.session_facts sf ON sf.site_id=e.site_id AND sf.id=e.session_id${hourly ? ' ASOF JOIN hb ON e.received_at>=hb.at' : ''} WHERE e.site_id=? AND e.received_at>=? AND e.received_at<? AND e.session_id IN ${inSql} AND ${excludeNonTrafficSQL('e')}`,
      );
      values.push(q.siteId, BigInt(c.winStart), BigInt(c.winEnd), ...inArgs);
    }
    return { sql: `, boundary_ev AS MATERIALIZED (${parts.join(' UNION ALL ')})`, values };
  }
  private async rollupTotals(plan: Plan): Promise<Totals> {
    const q = this.q;
    const rollup = this.metadata.sessionRollup!;
    const rollupDb = this.metadata.rollupDb!;
    const rFilter = rollupFilterSQL(q.filters);
    const chunks = await this.rollupBoundaryChunks(rFilter);
    const hasBoundary = chunks.length > 0;
    const hasMultiVisitor = rollup.hasMultiVisitor;
    if (!hasMultiVisitor && !hasBoundary) {
      const row = (
        await this.rows(
          `SELECT count(DISTINCT sf.visitor_id)::VARCHAR visitors,
            count(*)::VARCHAR visits,
            coalesce(sum(sf.pageviews),0)::VARCHAR pageviews,
            coalesce(sum(sf.events),0)::VARCHAR events,
            count(*) FILTER(WHERE sf.is_bounce)::VARCHAR bounces,
            coalesce(sum(sf.duration),0.0)::VARCHAR duration,
            count(*)::VARCHAR bounce_visits
          FROM ${rollupDb}.rollup.session_facts sf
          WHERE sf.site_id=? AND sf.first_ev_at>=? AND sf.last_ev_at<?${rFilter.sql}`,
          [q.siteId, BigInt(q.start), BigInt(q.end), ...rFilter.values],
        )
      )[0];
      return { plan, total: this.result(row, plan.history) };
    }
    const boundary = hasBoundary ? this.buildBoundaryCTE(chunks, null, false, '') : null;
    const complexV = hasMultiVisitor
      ? `, complex_v AS (SELECT hs.visitor_id FROM interior i JOIN ${rollupDb}.rollup.session_hour_splits hs ON hs.site_id=? AND hs.session_id=i.id WHERE i.multi_visitor)`
      : '';
    const vUnion = [
      hasMultiVisitor ? 'SELECT visitor_id FROM interior WHERE NOT multi_visitor' : 'SELECT visitor_id FROM interior',
      ...(hasMultiVisitor ? ['SELECT visitor_id FROM complex_v'] : []),
      ...(hasBoundary ? ['SELECT visitor_id FROM boundary_ev'] : []),
    ].join(' UNION ALL ');
    const mUnion = [
      `SELECT count(*)::HUGEINT visits,coalesce(sum(pageviews),0)::HUGEINT pageviews,coalesce(sum(events),0)::HUGEINT events,count(*) FILTER(WHERE is_bounce)::HUGEINT bounces,coalesce(sum(duration),0.0) duration,count(*)::HUGEINT bounce_visits FROM interior`,
      ...(hasBoundary
        ? [
            `SELECT 0::HUGEINT,coalesce(sum(pv),0)::HUGEINT,coalesce(sum(ev),0)::HUGEINT,0::HUGEINT,0.0,0::HUGEINT FROM boundary_ev`,
            `SELECT count(*)::HUGEINT,0::HUGEINT,0::HUGEINT,count(*) FILTER(WHERE is_bounce)::HUGEINT,coalesce(sum(duration),0.0),count(*)::HUGEINT FROM (SELECT DISTINCT session_id,is_bounce,duration FROM boundary_ev)`,
          ]
        : []),
    ].join(' UNION ALL ');
    const sql = `WITH interior AS MATERIALIZED (
        SELECT sf.id,sf.visitor_id,sf.pageviews,sf.events,sf.is_bounce,sf.duration,sf.multi_visitor
        FROM ${rollupDb}.rollup.session_facts sf
        WHERE sf.site_id=? AND sf.first_ev_at>=? AND sf.last_ev_at<?${rFilter.sql}
      )${complexV}${boundary ? boundary.sql : ''},
      tv AS (SELECT count(DISTINCT visitor_id)::HUGEINT visitors FROM (${vUnion})),
      tm AS (SELECT coalesce(sum(visits),0)::HUGEINT visits,coalesce(sum(pageviews),0)::HUGEINT pageviews,coalesce(sum(events),0)::HUGEINT events,coalesce(sum(bounces),0)::HUGEINT bounces,coalesce(sum(duration),0.0) duration,coalesce(sum(bounce_visits),0)::HUGEINT bounce_visits FROM (${mUnion}))
      SELECT tv.visitors::VARCHAR visitors,tm.visits::VARCHAR visits,tm.pageviews::VARCHAR pageviews,tm.events::VARCHAR events,tm.bounces::VARCHAR bounces,tm.duration::VARCHAR duration,tm.bounce_visits::VARCHAR bounce_visits FROM tv CROSS JOIN tm`;
    const row = (
      await this.rows(sql, [
        q.siteId,
        BigInt(q.start),
        BigInt(q.end),
        ...rFilter.values,
        ...(hasMultiVisitor ? [q.siteId] : []),
        ...(boundary ? boundary.values : []),
      ])
    )[0];
    return { plan, total: this.result(row, plan.history) };
  }
  private async rollupFusedOverview(plan: Plan): Promise<{ totals: Totals; seriesRows: Row[] }> {
    const q = this.q;
    const rollup = this.metadata.sessionRollup!;
    const rollupDb = this.metadata.rollupDb!;
    const interval = q.interval || (q.end - q.start > 366 * 86400000 ? 'month' : 'day');
    const hourly = interval === 'hour';
    const rFilter = rollupFilterSQL(q.filters);
    const chunks = await this.rollupBoundaryChunks(rFilter);
    const hasBoundary = chunks.length > 0;
    const hasMultiVisitor = rollup.hasMultiVisitor;

    const coalesced = this.metadata.coalesceBreakdowns ? this.metadata.coalesceBreakdowns() : [];
    const extraDims: Array<{ spec: CoalescedBreakdownSpec; alias: string; needSes: boolean }> = [];
    const extraSelectCols: string[] = [];
    const extraPassCols: string[] = [];
    const seenDimCol = new Map<ReportDimension, string>();
    for (let i = 0; i < coalesced.length; i++) {
      const spec = coalesced[i]!;
      const dim = spec.dimension;
      if (dim === 'city' || !ROLLUP_SESSION_DIMENSIONS.has(dim)) continue;
      let colAlias = seenDimCol.get(dim);
      if (!colAlias) {
        colAlias = `d_${seenDimCol.size}`;
        seenDimCol.set(dim, colAlias);
        extraSelectCols.push(`,${rollupFieldExpr(dim)} ${colAlias}`);
        extraPassCols.push(`,i.${colAlias}`);
      }
      extraDims.push({ spec, alias: colAlias, needSes: hasBreakdownSessionMetrics(dim) });
    }
    const extraSelectSQL = extraSelectCols.join('');
    const extraPassSQL = extraPassCols.join('');

    const fmt = interval === 'month' ? '%Y-%m-01' : '%Y-%m-%d';
    const cleanBucket = hourly ? 'CAST(hb.at AS VARCHAR)' : `strftime(${localTimestampSQL('i.first_ev_at', q.start, q.end, q.timezone)},'${fmt}')`;
    const hsBucket = hourly ? 'CAST(hb.at AS VARCHAR)' : `strftime(${localTimestampSQL('hs.hour_ts', q.start, q.end, q.timezone)},'${fmt}')`;
    const bBucket = hourly ? 'CAST(hb.at AS VARCHAR)' : `strftime(${localTimestampSQL('e.received_at', q.start, q.end, q.timezone)},'${fmt}')`;
    const hbCTE = hourly ? `hb AS MATERIALIZED (SELECT unnest(from_json(?, '["BIGINT"]')) AS at), ` : '';
    const boundary = hasBoundary ? this.buildBoundaryCTE(chunks, bBucket, hourly, extraSelectSQL) : null;

    const totCte =
      !hasMultiVisitor && !hasBoundary
        ? `tot_row AS (SELECT count(DISTINCT visitor_id)::HUGEINT visitors,count(*)::HUGEINT visits,coalesce(sum(pageviews),0)::HUGEINT pageviews,coalesce(sum(events),0)::HUGEINT events,count(*) FILTER(WHERE is_bounce)::HUGEINT bounces,coalesce(sum(duration),0.0) duration,count(*)::HUGEINT bounce_visits FROM interior)`
        : `tot_v AS (SELECT count(DISTINCT visitor_id)::HUGEINT visitors FROM (${[
            hasMultiVisitor ? 'SELECT visitor_id FROM interior WHERE NOT multi_visitor' : 'SELECT visitor_id FROM interior',
            ...(hasMultiVisitor ? ['SELECT visitor_id FROM complex_splits WHERE multi_visitor'] : []),
            ...(hasBoundary ? ['SELECT visitor_id FROM boundary_ev'] : []),
          ].join(' UNION ALL ')})),
          tot_m AS (SELECT coalesce(sum(visits),0)::HUGEINT visits,coalesce(sum(pageviews),0)::HUGEINT pageviews,coalesce(sum(events),0)::HUGEINT events,coalesce(sum(bounces),0)::HUGEINT bounces,coalesce(sum(duration),0.0) duration,coalesce(sum(bounce_visits),0)::HUGEINT bounce_visits FROM (${[
            `SELECT count(*)::HUGEINT visits,coalesce(sum(pageviews),0)::HUGEINT pageviews,coalesce(sum(events),0)::HUGEINT events,count(*) FILTER(WHERE is_bounce)::HUGEINT bounces,coalesce(sum(duration),0.0) duration,count(*)::HUGEINT bounce_visits FROM interior`,
            ...(hasBoundary
              ? [
                  `SELECT 0::HUGEINT,coalesce(sum(pv),0)::HUGEINT,coalesce(sum(ev),0)::HUGEINT,0::HUGEINT,0.0,0::HUGEINT FROM boundary_ev`,
                  `SELECT count(*)::HUGEINT,0::HUGEINT,0::HUGEINT,count(*) FILTER(WHERE is_bounce)::HUGEINT,coalesce(sum(duration),0.0),count(*)::HUGEINT FROM (SELECT DISTINCT session_id,is_bounce,duration FROM boundary_ev)`,
                ]
              : []),
          ].join(' UNION ALL ')})),
          tot_row AS (SELECT tv.visitors,tm.visits,tm.pageviews,tm.events,tm.bounces,tm.duration,tm.bounce_visits FROM tot_v tv CROSS JOIN tot_m tm)`;

    const cleanSeriesFrom = hourly ? 'interior i ASOF JOIN hb ON i.first_ev_at>=hb.at' : 'interior i';
    const serCtes = `ser_v AS (SELECT group_key,count(DISTINCT visitor_id)::HUGEINT visitors FROM (
        SELECT ${cleanBucket} group_key,i.visitor_id FROM ${cleanSeriesFrom} WHERE NOT i.multi_hour AND NOT i.multi_visitor
        UNION ALL SELECT group_key,visitor_id FROM complex_splits
        ${hasBoundary ? 'UNION ALL SELECT group_key,visitor_id FROM boundary_ev' : ''}
      ) GROUP BY 1),
      ser_m AS (SELECT group_key,sum(visits)::HUGEINT visits,sum(pageviews)::HUGEINT pageviews,sum(events)::HUGEINT events,sum(bounces)::HUGEINT bounces,sum(duration) duration,sum(bounce_visits)::HUGEINT bounce_visits FROM (
        SELECT ${cleanBucket} group_key,count(*)::HUGEINT visits,sum(i.pageviews)::HUGEINT pageviews,sum(i.events)::HUGEINT events,count(*) FILTER(WHERE i.is_bounce)::HUGEINT bounces,coalesce(sum(i.duration),0.0) duration,count(*)::HUGEINT bounce_visits FROM ${cleanSeriesFrom} WHERE NOT i.multi_hour AND NOT i.multi_visitor GROUP BY 1
        UNION ALL SELECT group_key,0::HUGEINT,sum(pageviews)::HUGEINT,sum(events)::HUGEINT,0::HUGEINT,0.0,0::HUGEINT FROM complex_splits GROUP BY 1
        UNION ALL SELECT group_key,count(*)::HUGEINT,0::HUGEINT,0::HUGEINT,count(*) FILTER(WHERE is_bounce)::HUGEINT,coalesce(sum(duration),0.0),count(*)::HUGEINT FROM (SELECT DISTINCT group_key,session_id,is_bounce,duration FROM complex_splits) GROUP BY 1
        ${hasBoundary ? `UNION ALL SELECT group_key,0::HUGEINT,sum(pv)::HUGEINT,sum(ev)::HUGEINT,0::HUGEINT,0.0,0::HUGEINT FROM boundary_ev GROUP BY 1
        UNION ALL SELECT group_key,count(*)::HUGEINT,0::HUGEINT,0::HUGEINT,count(*) FILTER(WHERE is_bounce)::HUGEINT,coalesce(sum(duration),0.0),count(*)::HUGEINT FROM (SELECT DISTINCT group_key,session_id,is_bounce,duration FROM boundary_ev) GROUP BY 1` : ''}
      ) GROUP BY 1)`;

    const extraCtes: string[] = [];
    const extraUnions: string[] = [];
    const extraTailValues: DuckDBValue[] = [];
    for (let i = 0; i < extraDims.length; i++) {
      const { spec, alias, needSes } = extraDims[i]!;
      const rk = `b_${i}`;
      const searchCond = spec.search ? ' WHERE contains(lower(group_key),lower(?))' : '';
      const sortCol = { name: 'group_key', visitors: 'CAST(visitors AS HUGEINT)', bounceRate: '100.0*CAST(bounces AS DOUBLE)/NULLIF(CAST(bounce_visits AS DOUBLE),0)', visitDuration: 'CAST(duration AS DOUBLE)/NULLIF(CAST(visits AS DOUBLE),0)' }[spec.order.sort];
      if (!hasMultiVisitor && !hasBoundary) {
        extraCtes.push(
          `, ${rk}_agg AS (SELECT ${alias} group_key,count(DISTINCT visitor_id)::HUGEINT visitors,${needSes ? 'count(*)::HUGEINT' : '0::HUGEINT'} visits,sum(pageviews)::HUGEINT pageviews,sum(events)::HUGEINT events,${needSes ? 'count(*) FILTER(WHERE is_bounce)::HUGEINT' : '0::HUGEINT'} bounces,${needSes ? 'coalesce(sum(duration),0.0)' : '0.0'} duration,${needSes ? 'count(*)::HUGEINT' : '0::HUGEINT'} bounce_visits FROM interior GROUP BY 1)`,
        );
      } else {
        const dvUnion = [
          hasMultiVisitor ? `SELECT ${alias} group_key,visitor_id FROM interior WHERE NOT multi_visitor` : `SELECT ${alias} group_key,visitor_id FROM interior`,
          ...(hasMultiVisitor ? [`SELECT ${alias} group_key,visitor_id FROM complex_splits WHERE multi_visitor`] : []),
          ...(hasBoundary ? [`SELECT ${alias} group_key,visitor_id FROM boundary_ev`] : []),
        ].join(' UNION ALL ');
        const dmUnion = [
          `SELECT ${alias} group_key,${needSes ? 'count(*)::HUGEINT' : '0::HUGEINT'} visits,sum(pageviews)::HUGEINT pageviews,sum(events)::HUGEINT events,${needSes ? 'count(*) FILTER(WHERE is_bounce)::HUGEINT' : '0::HUGEINT'} bounces,${needSes ? 'coalesce(sum(duration),0.0)' : '0.0'} duration,${needSes ? 'count(*)::HUGEINT' : '0::HUGEINT'} bounce_visits FROM interior GROUP BY 1`,
          ...(hasBoundary
            ? [
                `SELECT ${alias} group_key,0::HUGEINT,sum(pv)::HUGEINT,sum(ev)::HUGEINT,0::HUGEINT,0.0,0::HUGEINT FROM boundary_ev GROUP BY 1`,
                ...(needSes
                  ? [`SELECT ${alias} group_key,count(*)::HUGEINT,0::HUGEINT,0::HUGEINT,count(*) FILTER(WHERE is_bounce)::HUGEINT,coalesce(sum(duration),0.0),count(*)::HUGEINT FROM (SELECT DISTINCT ${alias},session_id,is_bounce,duration FROM boundary_ev) GROUP BY 1`]
                  : []),
              ]
            : []),
        ].join(' UNION ALL ');
        extraCtes.push(
          `, ${rk}_v AS (SELECT group_key,count(DISTINCT visitor_id)::HUGEINT visitors FROM (${dvUnion}) GROUP BY 1), ${rk}_m AS (SELECT group_key,sum(visits)::HUGEINT visits,sum(pageviews)::HUGEINT pageviews,sum(events)::HUGEINT events,sum(bounces)::HUGEINT bounces,sum(duration) duration,sum(bounce_visits)::HUGEINT bounce_visits FROM (${dmUnion}) GROUP BY 1), ${rk}_agg AS (SELECT v.group_key,v.visitors,m.visits,m.pageviews,m.events,m.bounces,m.duration,m.bounce_visits FROM ${rk}_v v JOIN ${rk}_m m ON v.group_key IS NOT DISTINCT FROM m.group_key)`,
        );
      }
      extraUnions.push(
        `UNION ALL SELECT * FROM (SELECT '${rk}' AS row_kind,group_key,visitors::VARCHAR visitors,visits::VARCHAR visits,pageviews::VARCHAR pageviews,events::VARCHAR events,bounces::VARCHAR bounces,duration::VARCHAR duration,bounce_visits::VARCHAR bounce_visits FROM ${rk}_agg${searchCond} ORDER BY ${sortCol} ${spec.order.direction} NULLS LAST,group_key ASC NULLS LAST LIMIT ? OFFSET ?)`,
      );
      if (spec.search) extraTailValues.push(spec.search);
      extraTailValues.push(spec.limit + 1, spec.offset);
    }

    const sql = `WITH ${hbCTE}interior AS MATERIALIZED (
        SELECT sf.id,sf.visitor_id,sf.first_ev_at,sf.pageviews,sf.events,sf.is_bounce,sf.duration,sf.multi_hour,sf.multi_visitor${extraSelectSQL}
        FROM ${rollupDb}.rollup.session_facts sf
        WHERE sf.site_id=? AND sf.first_ev_at>=? AND sf.last_ev_at<?${rFilter.sql}
      ),
      complex_splits AS MATERIALIZED (
        SELECT i.id session_id,hs.visitor_id,${hsBucket} group_key,hs.pageviews,hs.events,i.is_bounce,i.duration,i.multi_visitor${extraPassSQL}
        FROM interior i
        JOIN ${rollupDb}.rollup.session_hour_splits hs ON hs.site_id=? AND hs.session_id=i.id
        ${hourly ? 'ASOF JOIN hb ON hs.hour_ts>=hb.at' : ''}
        WHERE i.multi_hour OR i.multi_visitor
      )${boundary ? boundary.sql : ''},
      ${totCte},
      ${serCtes}${extraCtes.join('')}
      SELECT '__total__' AS row_kind,NULL::VARCHAR AS group_key,visitors::VARCHAR visitors,visits::VARCHAR visits,pageviews::VARCHAR pageviews,events::VARCHAR events,bounces::VARCHAR bounces,duration::VARCHAR duration,bounce_visits::VARCHAR bounce_visits FROM tot_row
      UNION ALL
      SELECT * FROM (SELECT 'series' AS row_kind,v.group_key,v.visitors::VARCHAR visitors,m.visits::VARCHAR visits,m.pageviews::VARCHAR pageviews,m.events::VARCHAR events,m.bounces::VARCHAR bounces,m.duration::VARCHAR duration,m.bounce_visits::VARCHAR bounce_visits FROM ser_v v JOIN ser_m m ON v.group_key IS NOT DISTINCT FROM m.group_key ORDER BY v.group_key ASC)
      ${extraUnions.join('\n      ')}`;

    const rows = await this.rows(sql, [
      ...(hourly ? [JSON.stringify(hourBuckets(q.start, q.end, q.timezone))] : []),
      q.siteId,
      BigInt(q.start),
      BigInt(q.end),
      ...rFilter.values,
      q.siteId,
      ...(boundary ? boundary.values : []),
      ...extraTailValues,
    ]);
    let totalRow: Row | undefined;
    const seriesRows: Row[] = [];
    const byCoalesced = extraDims.length ? new Map<string, Row[]>() : null;
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i]!;
      if (r.row_kind === '__total__') totalRow = r;
      else if (r.row_kind === 'series') seriesRows.push(r);
      else if (byCoalesced) {
        const list = byCoalesced.get(r.row_kind);
        if (list) list.push(r);
        else byCoalesced.set(r.row_kind, [r]);
      }
    }
    seriesRows.sort((a, b) => (a.group_key < b.group_key ? -1 : a.group_key > b.group_key ? 1 : 0));
    const totals: Totals = { plan, total: this.result(totalRow, plan.history) };
    if (extraDims.length) {
      for (let i = 0; i < extraDims.length; i++) {
        const { spec, needSes } = extraDims[i]!;
        const dimRows = byCoalesced?.get(`b_${i}`) ?? [];
        const page = dimRows.slice(0, spec.limit);
        const dimPlan = await this.plan(spec.dimension);
        const sameCoverage = coverageKey(dimPlan.history.included) === coverageKey(plan.history.included);
        dimPlan.history.denominatorUnavailable = !sameCoverage;
        spec.onResult({
          dimension: spec.dimension,
          totalVisitors: sameCoverage ? totals.total.visitors : null,
          hasMore: dimRows.length > spec.limit,
          history: dimPlan.history,
          rows: page.map((r) => {
            const n = this.result(r, dimPlan.history);
            const bounceRate = n.bounce_visits && n.bounces !== null ? (100 * n.bounces) / n.bounce_visits : null;
            const visitDuration = n.visits && n.duration !== null ? n.duration / n.visits : null;
            return {
              name: r.group_key ?? '',
              missing: r.group_key === null,
              visitors: n.visitors,
              pageviews: n.pageviews,
              events: n.events,
              ...(needSes ? { bounceRate, visitDuration } : {}),
            };
          }),
        });
      }
    }
    return { totals, seriesRows };
  }
  private async rollupBreakdown(
    dimension: ReportDimension,
    limit: number,
    search: string,
    offset: number,
    order: BreakdownOrder,
    plan: Plan,
    denominator: Plan,
    total: Record<Metric, number | null>,
  ): Promise<DimensionReport> {
    const q = this.q;
    const rollup = this.metadata.sessionRollup!;
    const rollupDb = this.metadata.rollupDb!;
    const needSes = hasBreakdownSessionMetrics(dimension);
    const dimExpr = rollupFieldExpr(dimension);
    const rFilter = rollupFilterSQL(q.filters);
    const chunks = await this.rollupBoundaryChunks(rFilter);
    const hasBoundary = chunks.length > 0;
    const hasMultiVisitor = rollup.hasMultiVisitor;
    const sortCol = { name: 'group_key', visitors: 'CAST(visitors AS HUGEINT)', bounceRate: 'bounce_rate', visitDuration: 'visit_duration' }[order.sort];
    const searchCond = search ? 'WHERE contains(lower(group_key),lower(?))' : '';
    let sql: string;
    let params: DuckDBValue[];
    if (!hasMultiVisitor && !hasBoundary) {
      sql = `WITH agg AS (
        SELECT ${dimExpr} group_key,
          count(DISTINCT sf.visitor_id)::HUGEINT visitors,
          ${needSes ? 'count(*)::HUGEINT' : '0::HUGEINT'} visits,
          sum(sf.pageviews)::HUGEINT pageviews,
          sum(sf.events)::HUGEINT events,
          ${needSes ? 'count(*) FILTER(WHERE sf.is_bounce)::HUGEINT' : '0::HUGEINT'} bounces,
          ${needSes ? 'coalesce(sum(sf.duration),0.0)' : '0.0'} duration,
          ${needSes ? 'count(*)::HUGEINT' : '0::HUGEINT'} bounce_visits
        FROM ${rollupDb}.rollup.session_facts sf
        WHERE sf.site_id=? AND sf.first_ev_at>=? AND sf.last_ev_at<?${rFilter.sql}
        GROUP BY 1
      )
      SELECT group_key,visitors::VARCHAR visitors,visits::VARCHAR visits,pageviews::VARCHAR pageviews,events::VARCHAR events,bounces::VARCHAR bounces,duration::VARCHAR duration,bounce_visits::VARCHAR bounce_visits,
        100.0*CAST(bounces AS DOUBLE)/NULLIF(CAST(bounce_visits AS DOUBLE),0) bounce_rate,
        CAST(duration AS DOUBLE)/NULLIF(CAST(visits AS DOUBLE),0) visit_duration
      FROM agg ${searchCond}
      ORDER BY ${sortCol} ${order.direction} NULLS LAST,group_key ASC NULLS LAST LIMIT ? OFFSET ?`;
      params = [q.siteId, BigInt(q.start), BigInt(q.end), ...rFilter.values, ...(search ? [search] : []), limit + 1, offset];
    } else {
      const boundary = hasBoundary ? this.buildBoundaryCTE(chunks, null, false, `,${dimExpr} d_key`) : null;
      const complexV = hasMultiVisitor
        ? `, complex_v AS (SELECT i.d_key group_key,hs.visitor_id FROM interior i JOIN ${rollupDb}.rollup.session_hour_splits hs ON hs.site_id=? AND hs.session_id=i.id WHERE i.multi_visitor)`
        : '';
      const vUnion = [
        hasMultiVisitor ? 'SELECT d_key group_key,visitor_id FROM interior WHERE NOT multi_visitor' : 'SELECT d_key group_key,visitor_id FROM interior',
        ...(hasMultiVisitor ? ['SELECT group_key,visitor_id FROM complex_v'] : []),
        ...(hasBoundary ? ['SELECT d_key group_key,visitor_id FROM boundary_ev'] : []),
      ].join(' UNION ALL ');
      const mUnion = [
        `SELECT d_key group_key,${needSes ? 'count(*)::HUGEINT' : '0::HUGEINT'} visits,sum(pageviews)::HUGEINT pageviews,sum(events)::HUGEINT events,${needSes ? 'count(*) FILTER(WHERE is_bounce)::HUGEINT' : '0::HUGEINT'} bounces,${needSes ? 'coalesce(sum(duration),0.0)' : '0.0'} duration,${needSes ? 'count(*)::HUGEINT' : '0::HUGEINT'} bounce_visits FROM interior GROUP BY 1`,
        ...(hasBoundary
          ? [
              `SELECT d_key group_key,0::HUGEINT,sum(pv)::HUGEINT,sum(ev)::HUGEINT,0::HUGEINT,0.0,0::HUGEINT FROM boundary_ev GROUP BY 1`,
              ...(needSes
                ? [`SELECT d_key group_key,count(*)::HUGEINT,0::HUGEINT,0::HUGEINT,count(*) FILTER(WHERE is_bounce)::HUGEINT,coalesce(sum(duration),0.0),count(*)::HUGEINT FROM (SELECT DISTINCT d_key,session_id,is_bounce,duration FROM boundary_ev) GROUP BY 1`]
                : []),
            ]
          : []),
      ].join(' UNION ALL ');
      sql = `WITH interior AS MATERIALIZED (
          SELECT sf.id,sf.visitor_id,${dimExpr} d_key,sf.pageviews,sf.events,sf.is_bounce,sf.duration,sf.multi_visitor
          FROM ${rollupDb}.rollup.session_facts sf
          WHERE sf.site_id=? AND sf.first_ev_at>=? AND sf.last_ev_at<?${rFilter.sql}
        )${complexV}${boundary ? boundary.sql : ''},
        v_agg AS (SELECT group_key,count(DISTINCT visitor_id)::HUGEINT visitors FROM (${vUnion}) GROUP BY 1),
        m_agg AS (SELECT group_key,sum(visits)::HUGEINT visits,sum(pageviews)::HUGEINT pageviews,sum(events)::HUGEINT events,sum(bounces)::HUGEINT bounces,sum(duration) duration,sum(bounce_visits)::HUGEINT bounce_visits FROM (${mUnion}) GROUP BY 1),
        agg AS (SELECT v.group_key,v.visitors,m.visits,m.pageviews,m.events,m.bounces,m.duration,m.bounce_visits FROM v_agg v JOIN m_agg m ON v.group_key IS NOT DISTINCT FROM m.group_key)
        SELECT group_key,visitors::VARCHAR visitors,visits::VARCHAR visits,pageviews::VARCHAR pageviews,events::VARCHAR events,bounces::VARCHAR bounces,duration::VARCHAR duration,bounce_visits::VARCHAR bounce_visits,
          100.0*CAST(bounces AS DOUBLE)/NULLIF(CAST(bounce_visits AS DOUBLE),0) bounce_rate,
          CAST(duration AS DOUBLE)/NULLIF(CAST(visits AS DOUBLE),0) visit_duration
        FROM agg ${searchCond}
        ORDER BY ${sortCol} ${order.direction} NULLS LAST,group_key ASC NULLS LAST LIMIT ? OFFSET ?`;
      params = [
        q.siteId,
        BigInt(q.start),
        BigInt(q.end),
        ...rFilter.values,
        ...(hasMultiVisitor ? [q.siteId] : []),
        ...(boundary ? boundary.values : []),
        ...(search ? [search] : []),
        limit + 1,
        offset,
      ];
    }
    const rows = await this.rows(sql, params);
    const sameCoverage = coverageKey(plan.history.included) === coverageKey(denominator.history.included);
    plan.history.denominatorUnavailable = !sameCoverage;
    const page = rows.slice(0, limit);
    const located =
      dimension === 'city'
        ? await this.cityLocations(page.map((r) => r.group_key).filter((c): c is string => typeof c === 'string'))
        : new Map();
    return {
      dimension,
      totalVisitors: sameCoverage ? total.visitors : null,
      hasMore: rows.length > limit,
      history: plan.history,
      rows: page.map((r) => {
        const n = this.result(r, plan.history);
        return {
          name: r.group_key ?? '',
          missing: r.group_key === null,
          visitors: n.visitors,
          pageviews: n.pageviews,
          events: n.events,
          ...(needSes ? { bounceRate: safe(r.bounce_rate), visitDuration: safe(r.visit_duration) } : {}),
          ...located.get(r.group_key),
        };
      }),
    };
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
      const useRollup =
        Boolean(this.metadata.rollupDb) &&
        canUseSessionRollup(q, this.metadata.sessionRollup, hasRevenue, !skipPrecedence, undefined, true);
      const fused = useRollup
        ? await this.rollupFusedOverview(plan)
        : await this.nativeFusedOverview(plan, skipPrecedence, hasRevenue);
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
    const plan=await this.plan(dimension),{plan:denominator,total}=await this.totals();
    if (!plan.files.length && this.metadata.sessionRollup?.ready && this.metadata.rollupDb) {
      const skipPrecedence = await this.canSkipNativePrecedence();
      const hasRevenue = await this.siteHasRevenue();
      if (canUseSessionRollup(this.q, this.metadata.sessionRollup, hasRevenue, !skipPrecedence, dimension, false)) {
        return this.rollupBreakdown(dimension, limit, search, offset, order, plan, denominator, total);
      }
    }
    if (
      dimension === 'page' &&
      !plan.files.length &&
      this.metadata.sessionRollup?.ready &&
      !this.metadata.sessionRollup.hasOrphanedSessions &&
      (order.sort === 'visitors' || order.sort === 'name') &&
      !hasEventOrGoalFilter(this.q.filters) &&
      !filtersNeedSessions(this.q.filters)
    ) {
      return this.fastPageBreakdown(limit, search, offset, order, plan, denominator, total);
    }
    const query=await this.combined(plan,dimension);
    // Compute ratios after combining native and imported counts; never average percentages.
    const sortColumn={name:'group_key',visitors:'CAST(visitors AS HUGEINT)',bounceRate:'bounce_rate',visitDuration:'visit_duration'}[order.sort];
    const rows=await this.rows(`SELECT *,100.0*CAST(bounces AS DOUBLE)/NULLIF(CAST(bounce_visits AS DOUBLE),0) bounce_rate,
      CAST(duration AS DOUBLE)/NULLIF(CAST(visits AS DOUBLE),0) visit_duration
      FROM (${query.sql}) combined ${search?'WHERE contains(lower(group_key),lower(?))':''}
      ORDER BY ${sortColumn} ${order.direction} NULLS LAST,group_key ASC NULLS LAST LIMIT ? OFFSET ?`,[...query.values,...(search?[search]:[]),limit+1,offset]);
    const sameCoverage=coverageKey(plan.history.included)===coverageKey(denominator.history.included);
    plan.history.denominatorUnavailable=!sameCoverage;
    const page=rows.slice(0,limit);
    const pageKeys=page.map(r=>r.group_key).filter((p):p is string=>typeof p==='string');
    const located=dimension==='city'?await this.cityLocations(pageKeys):new Map();
    const pagedRevenue=dimension==='page'&&(await this.siteHasRevenue())?await this.pageRevenue(pageKeys):new Map();
    const pagedEng=dimension==='page'&&(await this.siteHasEngagement())?await this.pageEngagement(pageKeys):new Map();
    return {dimension,totalVisitors:sameCoverage?total.visitors:null,hasMore:rows.length>limit,history:plan.history,rows:page.map(r=>{const n=this.result(r,plan.history);const rev=dimension==='page'?(pagedRevenue.get(r.group_key)||{}):this.parseRevenue(r.revenue_json);const pageEngagement=dimension==='page'?(pagedEng.get(r.group_key)??{scrollDepth:null,timeOnPage:null}):{};return {name:r.group_key??'',missing:r.group_key===null,visitors:n.visitors,pageviews:n.pageviews,events:n.events,
      ...(hasBreakdownSessionMetrics(dimension)?{bounceRate:safe(r.bounce_rate),visitDuration:safe(r.visit_duration)}:{}),...pageEngagement,...rev,...located.get(r.group_key)};})};
  }
  /**
   * Two-stage top-N page breakdown for visitor/name ordering:
   * 1) Rank pages directly from `events` (no `sessions` join, no 321k `(pathname, session_id)` hash).
   * 2) Enrich ONLY the displayed top-N paths with session bounce/duration AND scroll/time-on-page
   *    in a single pruned scan (joining local `rollup.session_facts` when available).
   */
  private async fastPageBreakdown(
    limit: number,
    search: string,
    offset: number,
    order: BreakdownOrder,
    plan: Plan,
    denominator: Plan,
    total: Record<Metric, number | null>,
  ): Promise<DimensionReport> {
    const q = this.q;
    const skipPrecedence = await this.canSkipNativePrecedence();
    const rankScope = reportScope(q, this.db, false, true, false, false, false, skipPrecedence, this.metadata.tableSources);
    const searchCond = search ? ' AND contains(lower(e.pathname),lower(?))' : '';
    const sortCol = order.sort === 'name' ? 'group_key' : 'CAST(visitors AS HUGEINT)';
    const rows = await this.rows(
      `SELECT e.pathname group_key,
        count(DISTINCT e.visitor_id)::VARCHAR visitors,
        count(*)::VARCHAR pageviews,
        count(*)::VARCHAR events
      ${rankScope.from} AND e.name='pageview' AND e.session_id!=''${searchCond}
      GROUP BY e.pathname
      ORDER BY ${sortCol} ${order.direction} NULLS LAST,group_key ASC NULLS LAST
      LIMIT ? OFFSET ?`,
      [...rankScope.values, ...(search ? [search] : []), limit + 1, offset],
    );
    const sameCoverage = coverageKey(plan.history.included) === coverageKey(denominator.history.included);
    plan.history.denominatorUnavailable = !sameCoverage;
    const page = rows.slice(0, limit);
    const pageKeys = page.map((r) => r.group_key).filter((p): p is string => typeof p === 'string');
    const enriched = new Map<string, { bounceRate: number | null; visitDuration: number | null; scrollDepth: number | null; timeOnPage: number | null }>();
    if (pageKeys.length) {
      const hasEng = await this.siteHasEngagement();
      const engScope = reportScope(q, this.db, hasEng, true, false, false, false, skipPrecedence, this.metadata.tableSources);
      const sessionsSource =
        this.metadata.sessionRollup?.ready &&
        this.metadata.rollupDb &&
        (q.includeImported !== false || !this.metadata.sessionRollup.hasNonNative)
          ? `${this.metadata.rollupDb}.rollup.session_facts`
          : (this.metadata.tableSources?.sessions ?? `${this.db}.sessions`);
      const inSql = pageKeys.length <= 32 ? `(${pageKeys.map(() => '?').join(',')})` : `(SELECT unnest(from_json(?, '["VARCHAR"]')))`;
      const inArgs: DuckDBValue[] = pageKeys.length <= 32 ? pageKeys : [JSON.stringify(pageKeys)];
      const pagesFilter = filterSQL((q.filters || []).filter((f) => f.dimension === 'page'), () => ({ sql: 's.entry_page', values: [] }));
      const bounceExpr = `(s.entry_page=f.group_key${pagesFilter.sql})`;
      const nameFilter = hasEng ? "e.name IN ('pageview','engagement')" : "e.name='pageview'";
      const engCTEs = hasEng
        ? `, eng_sessions AS (
            SELECT group_key,session_id,
              max(scroll_depth) FILTER(WHERE scroll_depth BETWEEN 0 AND 100) max_scroll,
              GREATEST(0.0,sum(coalesce(engagement_time,0))/1000.0) eng_sec
            FROM filtered WHERE name='engagement' GROUP BY group_key,session_id
          ), page_eng AS (
            SELECT group_key,avg(max_scroll) scroll_depth,avg(eng_sec) time_on_page FROM eng_sessions GROUP BY group_key
          )`
        : '';
      const enrichRows = await this.rows(
        `WITH filtered AS MATERIALIZED (
          SELECT e.pathname group_key,e.session_id,e.name${hasEng ? ',e.scroll_depth,e.engagement_time' : ''}
          ${engScope.from} AND ${nameFilter} AND e.pathname IN ${inSql}
        ), pv_sessions AS (
          SELECT f.group_key,
            count(*)::HUGEINT visits,
            count(*) FILTER(WHERE s.is_bounce AND ${bounceExpr})::HUGEINT bounces,
            coalesce(sum((s.last_behavior_at-s.started_at)/1000.0),0.0) duration,
            count(*) FILTER(WHERE ${bounceExpr})::HUGEINT bounce_visits
          FROM (SELECT DISTINCT group_key,session_id FROM filtered WHERE name='pageview' AND session_id!='') f
          JOIN ${sessionsSource} s ON s.id=f.session_id AND s.site_id=? AND s.last_at>=? AND s.started_at<?
          GROUP BY f.group_key
        )${engCTEs}
        SELECT p.group_key,
          100.0*CAST(p.bounces AS DOUBLE)/NULLIF(CAST(p.bounce_visits AS DOUBLE),0) bounce_rate,
          CAST(p.duration AS DOUBLE)/NULLIF(CAST(p.visits AS DOUBLE),0) visit_duration
          ${hasEng ? ',pe.scroll_depth,pe.time_on_page' : ',NULL::DOUBLE scroll_depth,NULL::DOUBLE time_on_page'}
        FROM pv_sessions p${hasEng ? ' LEFT JOIN page_eng pe ON p.group_key IS NOT DISTINCT FROM pe.group_key' : ''}`,
        [
          ...engScope.values,
          ...inArgs,
          ...pagesFilter.values,
          ...pagesFilter.values,
          q.siteId,
          BigInt(q.start - SESSION_WINDOW_MS),
          BigInt(q.end + SESSION_WINDOW_MS),
        ],
      );
      for (const r of enrichRows) {
        const rawScroll = safe(r.scroll_depth);
        const rawTime = safe(r.time_on_page);
        enriched.set(String(r.group_key), {
          bounceRate: safe(r.bounce_rate),
          visitDuration: safe(r.visit_duration),
          scrollDepth: rawScroll === null ? null : Math.max(0, Math.min(100, Math.round(rawScroll))),
          timeOnPage: rawTime === null ? null : Math.max(0, Math.round(rawTime)),
        });
      }
    }
    const pagedRevenue = (await this.siteHasRevenue()) ? await this.pageRevenue(pageKeys) : new Map();
    return {
      dimension: 'page',
      totalVisitors: sameCoverage ? total.visitors : null,
      hasMore: rows.length > limit,
      history: plan.history,
      rows: page.map((r) => {
        const visitors = safe(r.visitors);
        const pageviews = safe(r.pageviews);
        const events = safe(r.events);
        const e = enriched.get(r.group_key) ?? { bounceRate: null, visitDuration: null, scrollDepth: null, timeOnPage: null };
        const rev = pagedRevenue.get(r.group_key) || {};
        return {
          name: r.group_key ?? '',
          missing: r.group_key === null,
          visitors,
          pageviews,
          events,
          bounceRate: e.bounceRate,
          visitDuration: e.visitDuration,
          scrollDepth: e.scrollDepth,
          timeOnPage: e.timeOnPage,
          ...rev,
        };
      }),
    };
  }
  /** Scroll depth & time-on-page computed ONLY for the displayed top-N page paths (after LIMIT). */
  private async pageEngagement(pages:string[]) {
    if(!pages.length)return new Map<string,{scrollDepth:number|null;timeOnPage:number|null}>();
    const skipPrecedence=await this.canSkipNativePrecedence();
    const engScope=reportScope(this.q,this.db,true,true,false,false,false,skipPrecedence,this.metadata.tableSources);
    const inSql=pages.length<=32?`(${pages.map(()=>'?').join(',')})`:`(SELECT unnest(from_json(?, '["VARCHAR"]')))`;
    const inArgs:DuckDBValue[]=pages.length<=32?pages:[JSON.stringify(pages)];
    const rows=await this.rows(
      `WITH page_eng_sessions AS (
        SELECT e.pathname group_key,e.session_id,
          max(e.scroll_depth) FILTER(WHERE e.scroll_depth BETWEEN 0 AND 100) max_scroll,
          GREATEST(0.0,sum(coalesce(e.engagement_time,0))/1000.0) eng_sec
        ${engScope.from} AND e.name='engagement' AND e.pathname IN ${inSql}
        GROUP BY e.pathname,e.session_id
      )
      SELECT group_key,avg(max_scroll) scroll_depth,avg(eng_sec) time_on_page
      FROM page_eng_sessions GROUP BY group_key`,
      [...engScope.values,...inArgs],
    );
    return new Map(rows.map(r=>{
      const rawScroll=safe(r.scroll_depth);
      const rawTime=safe(r.time_on_page);
      return [String(r.group_key),{
        scrollDepth:rawScroll===null?null:Math.max(0,Math.min(100,Math.round(rawScroll))),
        timeOnPage:rawTime===null?null:Math.max(0,Math.round(rawTime)),
      }];
    }));
  }
  /** Revenue attributed to displayed page paths (includes custom conversion events on those paths). */
  private async pageRevenue(pages:string[]) {
    if(!pages.length)return new Map<string,{revenue?:RevenueCurrencyTotal[];reportingRevenue?:ReportingRevenueTotal}>();
    const skipPrecedence=await this.canSkipNativePrecedence();
    const {from,values}=reportScope(this.q,this.db,false,true,false,false,false,skipPrecedence,this.metadata.tableSources);
    const revExpr=revenueResolutionSQL('e');
    const rows=await this.rows(`WITH rev_cfg AS (SELECT CAST(? AS VARCHAR) rep_cur,? rates_json), resolved AS (SELECT e.pathname group_key,${revExpr.amt} rev_amt,${revExpr.cur} rev_cur ${from.replace(' WHERE ',' CROSS JOIN rev_cfg rcfg WHERE ')} AND e.pathname IN (SELECT unnest(from_json(?, '["VARCHAR"]')))), rev_by_cur AS (SELECT group_key,rev_cur,sum(rev_amt)::VARCHAR rev_sum,count(*)::BIGINT rev_n FROM resolved WHERE rev_amt IS NOT NULL AND rev_cur IS NOT NULL GROUP BY group_key,rev_cur) SELECT group_key,to_json(list({'currency':rev_cur,'sum':rev_sum,'conversions':rev_n} ORDER BY rev_cur))::VARCHAR revenue_json FROM rev_by_cur GROUP BY group_key`,[this.q.reportingCurrency??null,JSON.stringify(this.q.exchangeRates||{}),...values,JSON.stringify(pages)]);
    return new Map(rows.map(r=>[String(r.group_key),this.parseRevenue(r.revenue_json)]));
  }
  /** Approximate (0.1°) location per city name: its most frequent country/coordinates among native events in range. */
  private async cityLocations(cities:string[]) {
    if(!cities.length)return new Map<string,{country:string;latitude:number;longitude:number}>();
    const eventsSource=this.metadata.tableSources?.events ?? `${this.db}.events`;
    const rows=await this.rows(`SELECT city,arg_max(country,n) country,arg_max(latitude,n) latitude,arg_max(longitude,n) longitude FROM (SELECT city,country,latitude,longitude,count(*) n FROM ${eventsSource} WHERE site_id=? AND received_at>=? AND received_at<? AND ${excludeNonTrafficSQL()} AND latitude IS NOT NULL AND longitude IS NOT NULL AND city IN (SELECT unnest(from_json(?, '["VARCHAR"]'))) GROUP BY ALL) GROUP BY city`,[this.q.siteId,BigInt(this.q.start),BigInt(this.q.end),JSON.stringify(cities)]);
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
    const hasScrollGoal=definitions.some(g=>g.scrollThreshold!==undefined);
    const hasPropGoal=definitions.some(g=>g.customProps&&Object.keys(g.customProps).length>0);
    const {from,values}=reportScope(this.q,this.db,hasScrollGoal,true,false,false,false,skipPrecedence,this.metadata.tableSources);
    const scrollClause=hasScrollGoal?' AND (g.threshold IS NULL OR e.scroll_depth BETWEEN g.threshold AND 100)':'';
    const propClause=hasPropGoal?" AND NOT EXISTS(SELECT 1 FROM json_each(g.props) p WHERE json_extract_string(e.props,'/'||replace(replace(p.key,'~','~0'),'/','~1')) IS DISTINCT FROM json_extract_string(p.value,'$'))":'';
    const rulesJson=JSON.stringify((JSON.parse(goalJSON(definitions)) as Record<string,unknown>[]).map((rule,i)=>({...rule,currency:definitions[i]?.currency??null})));
    const raw=hasRevenue
      ? await (async () => {
          const goalRevExpr=revenueResolutionSQL('matched','matched.goal_currency');
          return this.rows(`WITH rules AS (SELECT value->>'id' id,value->>'event' event_name,value->>'path' path,value->>'pattern' pattern,(value->>'threshold')::INTEGER threshold,value->'props' props,value->>'currency' goal_currency FROM json_each(?)),
            rev_cfg AS (SELECT CAST(? AS VARCHAR) rep_cur,? rates_json),
            matched AS MATERIALIZED (SELECT g.id,g.goal_currency,e.visitor_id,e.revenue_amount,e.revenue_currency,e.revenue_reporting_amount,e.revenue_reporting_currency ${from.replace(' WHERE ',' JOIN rules g ON e.name=g.event_name WHERE ')}
              AND (g.path IS NULL OR CASE WHEN g.pattern IS NULL THEN e.pathname=g.path ELSE regexp_matches(e.pathname,g.pattern) END)${scrollClause}${propClause}),
            counts AS (SELECT id,count(DISTINCT visitor_id)::VARCHAR visitors,count(*)::VARCHAR events FROM matched GROUP BY id),
            rev_by_cur AS (SELECT id,rev_cur,sum(rev_amt)::VARCHAR rev_sum,count(*)::BIGINT rev_n FROM (SELECT matched.id,${goalRevExpr.amt} rev_amt,${goalRevExpr.cur} rev_cur FROM matched CROSS JOIN rev_cfg rcfg) r WHERE rev_amt IS NOT NULL AND rev_cur IS NOT NULL GROUP BY id,rev_cur),
            rev_agg AS (SELECT id,to_json(list({'currency':rev_cur,'sum':rev_sum,'conversions':rev_n} ORDER BY rev_cur))::VARCHAR revenue_json FROM rev_by_cur GROUP BY id)
            SELECT c.id,c.visitors,c.events,r.revenue_json FROM counts c LEFT JOIN rev_agg r ON r.id=c.id`,[rulesJson,this.q.reportingCurrency??null,JSON.stringify(this.q.exchangeRates||{}),...values]);
        })()
      : await this.rows(`WITH rules AS (SELECT value->>'id' id,value->>'event' event_name,value->>'path' path,value->>'pattern' pattern,(value->>'threshold')::INTEGER threshold,value->'props' props FROM json_each(?)),
          matched AS (SELECT g.id,e.visitor_id ${from.replace(' WHERE ',' JOIN rules g ON e.name=g.event_name WHERE ')}
            AND (g.path IS NULL OR CASE WHEN g.pattern IS NULL THEN e.pathname=g.path ELSE regexp_matches(e.pathname,g.pattern) END)${scrollClause}${propClause})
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
