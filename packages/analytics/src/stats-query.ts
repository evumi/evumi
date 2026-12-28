import type { DuckDBConnection, DuckDBValue } from '@duckdb/node-api';
import { HttpError, statsFilterHasDimension, statsDate, statsDayStart, shiftStatsDate, type StatsQuery, type StatsScope, type StatsFilter, type StatsDimension, type StatsResult, type GoalDefinition, type RevenueConfig } from '@evumi/shared';
import { HistoryReports } from './history-reports';
import type { ReportDimension, ReportFilter, HistoryCoverage } from '@evumi/shared';
import { goalSQL, goalJSON } from './goal-sql';
import { SESSION_WINDOW_MS, channelFallbackSQL, excludeDiagnosticSQL, excludeNonTrafficSQL, localTimestampSQL, nativePrecedenceSQL, type ReportTableSources } from './report-sql';

const nonEmptySessionlessCol: Partial<Record<StatsDimension, string>> = {
  'event:page': "e.pathname!=''",
  'event:hostname': "e.hostname!=''",
  'visit:referrer': "e.referrer!=''",
  'visit:country': "e.country!=''",
  'visit:country_name': "e.country!=''",
  'visit:region': "(coalesce(e.region_code,'')!='' OR coalesce(e.region,'')!='')",
  'visit:region_name': "coalesce(e.region,'')!=''",
  'visit:city': "coalesce(e.city_geoname_id,0)!=0",
  'visit:city_name': "coalesce(e.city,'')!=''",
  'visit:device': "e.device!=''",
  'visit:browser': "e.browser!=''",
  'visit:browser_version': "e.browser!=''",
  'visit:os': "e.os!=''",
  'visit:os_version': "e.os!=''",
};

type SQL={sql:string;values:DuckDBValue[]};
type Row=Record<string,any>;
const literal=(s:string)=>"'"+s.replaceAll("'","''")+"'";
const countryNames:Record<string,string>={};const names=new Intl.DisplayNames(['en'],{type:'region'});
for(let a=65;a<=90;a++)for(let b=65;b<=90;b++){const code=String.fromCharCode(a,b),name=names.of(code);if(name&&name!==code)countryNames[code]=name;}
const numeric=(v:unknown)=>{if(v===null||v===undefined)return null;const n=Number(v);if(!Number.isFinite(n)||Math.abs(n)>Number.MAX_SAFE_INTEGER)throw new HttpError(422,'Metric exceeds safe JSON number precision');return n;};
const round=(n:number,digits=1)=>Math.round(n*10**digits)/10**digits;

/** Executed only by AnalyticsStore under its global serial gate and timeout. */
export class StatsQueryEngine {
  private q:StatsQuery;private scope:StatsScope & RevenueConfig;private db:string;private goals:GoalDefinition[];
  private reportingCurrency?:string;private exchangeRates?:Record<string,number>;
  constructor(private c:DuckDBConnection,db:string,scope:StatsScope & RevenueConfig,q:StatsQuery,goals:GoalDefinition[],private options:{legacy?:boolean;reportingCurrency?:string;exchangeRates?:Record<string,number>;tableSources?:ReportTableSources;sessionTableSources?:ReportTableSources;fullReadDb?:string;hasPublishedImports?:boolean;getPublishedFiles?:()=>Promise<Row[]>}={}){this.q=q;this.scope=scope;this.db=db;this.goals=goals;this.reportingCurrency=options.reportingCurrency??scope.reportingCurrency;this.exchangeRates=options.exchangeRates??scope.exchangeRates;}
  private async rows(sql:string,values:DuckDBValue[]=[]):Promise<Row[]>{try{return (await this.c.runAndReadAll(sql,values)).getRowObjectsJson() as Row[];}catch(error){if(/invalid perl operator|invalid escape|missing \)|invalid repetition|invalid character class|unterminated|invalid range|pattern too large/i.test(String(error)))throw new HttpError(400,'Invalid regular expression');throw error;}}
  private interval(d:string){return d==='time'?(this.scope.end-this.scope.start<=2*86400000?'hour':this.scope.end-this.scope.start>366*86400000?'month':'day'):d.slice(5);}
  private expr(d:StatsDimension,alias='e'):SQL {
    const e=alias,entry='sm.entry_',exit='sm.exit_';
    if(d.startsWith('time'))return {sql:`strftime(date_trunc('${this.interval(d)}',${localTimestampSQL(`${e}.received_at`,this.scope.start,this.scope.end,this.scope.timezone)}),'${['hour','minute'].includes(this.interval(d))?'%Y-%m-%d %H:%M:00':'%Y-%m-%d'}')`,values:[]};
    if(d.startsWith('event:props:'))return {sql:`coalesce(json_extract_string(${e}.props,?),'(none)')`,values:['/'+d.slice(12).replaceAll('~','~0').replaceAll('/','~1')]};
    const column=d.split(':')[1]!;
    const eventFields:Record<string,string>={page:'pathname',hostname:'hostname',name:'name'};
    if(d==='event:goal')return {sql:'g.goal_name',values:[]};
    if(eventFields[column]&&d.startsWith('event:'))return {sql:`${e}.${eventFields[column]}`,values:[]};
    if(column==='entry_page'||column==='exit_page')return {sql:`${column==='entry_page'?entry:exit}pathname`,values:[]};
    if(column==='entry_page_hostname')return {sql:`${entry}hostname`,values:[]};
    if(column==='exit_page_hostname')return {sql:`${exit}hostname`,values:[]};
    if(column==='source')return {sql:`CASE WHEN coalesce(${entry}source,${e}.source,'')='' THEN 'Direct / None' ELSE coalesce(${entry}source,${e}.source) END`,values:[]};
    if(column==='referrer')return {sql:`regexp_replace(regexp_replace(coalesce(${entry}referrer,${e}.referrer,''),'^https?://',''),'^(www\\.)','')`,values:[]};
    if(column==='channel')return {sql:`coalesce(nullif(coalesce(${entry}acquisition_channel,${e}.acquisition_channel),''),${channelFallbackSQL.replaceAll(/\be\.(\w+)/g,`coalesce(${entry}$1,${e}.$1,'')`)})`,values:[]};
    if(column==='city')return {sql:`coalesce(${entry}city_geoname_id,${e}.city_geoname_id,0)`,values:[]};
    if(column==='city_name')return {sql:`coalesce(${entry}city,${e}.city,'')`,values:[]};
    if(column==='region')return {sql:`coalesce(nullif(coalesce(${entry}region_code,${e}.region_code),''),nullif(regexp_extract(coalesce(${entry}region,${e}.region,''),'^[A-Z]{2}-[A-Z0-9]+$'),''),'')`,values:[]};
    if(column==='region_name')return {sql:`CASE WHEN regexp_full_match(coalesce(${entry}region,${e}.region,''),'[A-Z]{2}-[A-Z0-9]+') THEN '' ELSE coalesce(${entry}region,${e}.region,'') END`,values:[]};
    if(column==='country_name')return {sql:`coalesce(json_extract_string(?, '/'||coalesce(${entry}country,${e}.country,'')),'')`,values:[JSON.stringify(countryNames)]};
    return {sql:`coalesce(${entry}${column},${e}.${column},'')`,values:[]};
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
    if(op==='has_done'||op==='has_not_done'){const item=this.filter(f[1] as StatsFilter,'b');return {sql:`${op==='has_not_done'?'NOT ':''}EXISTS(SELECT 1 FROM eligible b WHERE ${alias}.session_id!='' AND b.session_id=${alias}.session_id AND (b.name!='engagement' OR ${statsFilterHasDimension(f,'event:goal')?'true':'false'}) AND (${item.sql}))`,values:item.values};}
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
  private neededMeta(includeDimensions:boolean,includeBounce:boolean,omitGoals=false) {
    const entry=new Set<string>(),exit=new Set<string>();
    const addDimension=(d:StatsDimension)=>{
      if(!d.startsWith('visit:'))return;
      const column=d.slice(6);
      if(column==='entry_page')entry.add('pathname');
      else if(column==='entry_page_hostname')entry.add('hostname');
      else if(column==='exit_page')exit.add('pathname');
      else if(column==='exit_page_hostname')exit.add('hostname');
      else if(column==='source')entry.add('source');
      else if(column==='referrer')entry.add('referrer');
      else if(column==='channel'){entry.add('acquisition_channel');entry.add('utm_medium');entry.add('source');}
      else if(column==='city')entry.add('city_geoname_id');
      else if(column==='city_name')entry.add('city');
      else if(column==='region'){entry.add('region_code');entry.add('region');}
      else if(column==='region_name')entry.add('region');
      else if(column==='country'||column==='country_name')entry.add('country');
      else entry.add(column);
    };
    const walk=(f:StatsFilter)=>{
      if(f[0]==='and'||f[0]==='or'){for(const child of f[1] as StatsFilter[])walk(child);return;}
      if(f[0]==='not'||f[0]==='has_done'||f[0]==='has_not_done'){walk(f[1] as StatsFilter);return;}
      addDimension((f as Extract<StatsFilter,[string,StatsDimension,string[],unknown?]>)[1]);
    };
    if(includeDimensions)for(const d of this.q.dimensions)addDimension(d);
    for(const f of this.q.filters){const effective=omitGoals?this.withoutGoals(f):f;if(effective)walk(effective);}
    if(includeBounce&&this.q.metrics.includes('bounce_rate')){
      if(this.q.dimensions.includes('event:page')){
        entry.add('pathname');
        if(this.q.dimensions.includes('event:hostname'))entry.add('hostname');
      }
      if(this.q.filters.some(f=>statsFilterHasDimension(f,'event:page')))entry.add('pathname');
    }
    return {entry,exit,needed:entry.size>0||exit.size>0};
  }
  private bounceEligibility():SQL {
    if(!this.q.metrics.includes('bounce_rate'))return {sql:'true',values:[]};
    const pageFilters=this.q.filters.filter(f=>statsFilterHasDimension(f,'event:page')).map(f=>this.filter(f,'e',true));
    const checks=["e.name!='engagement'",...pageFilters.map(f=>f.sql)];
    if(this.q.dimensions.includes('event:page')) {
      checks.push('sm.entry_pathname=e.pathname');
      if(this.q.dimensions.includes('event:hostname'))checks.push('sm.entry_hostname=e.hostname');
    }
    return {sql:checks.map(s=>'('+s+')').join(' AND '),values:pageFilters.flatMap(f=>f.values)};
  }
  private base(meta:{entry:Set<string>;exit:Set<string>;needed:boolean},needSessions:boolean):SQL{
    const s=this.scope;
    const eventsSource=this.options.tableSources?.events ?? `${this.db}.events`;
    const fullDb=this.options.fullReadDb ?? this.db;
    // Sessions and session_meta must read across full site hot+cold partitions so sessions
    // spanning a UTC midnight cold-Parquet boundary never lose entry/exit/bounce context.
    const sessionsSource=this.options.sessionTableSources?.sessions ?? `${fullDb}.sessions`;
    const sessionEventsSource=this.options.sessionTableSources?.events ?? `${fullDb}.events`;
    const applyPrecedence=this.q.include.imports && this.options.hasPublishedImports !== false;
    const parts=[`eligible AS (SELECT * FROM ${eventsSource} e WHERE e.site_id=? AND e.received_at>=? AND e.received_at<? AND ${excludeDiagnosticSQL('e')}${applyPrecedence ? nativePrecedenceSQL(this.db) : ''})`];
    const values:DuckDBValue[]=[s.siteId,BigInt(s.start),BigInt(s.end)];
    if(needSessions||meta.needed){
      parts.push(`site_sessions AS (SELECT id,site_id,started_at,last_at,last_behavior_at,is_bounce FROM ${sessionsSource} WHERE site_id=? AND last_at>=? AND started_at<?)`);
      values.push(s.siteId,BigInt(s.start - SESSION_WINDOW_MS),BigInt(s.end + SESSION_WINDOW_MS));
    }
    if(meta.needed){
      const entryKey="row(CASE WHEN a.name='pageview' THEN 0 ELSE 1 END,a.received_at,a.sequence,a.id)";
      const exitKey="row(CASE WHEN a.name='pageview' THEN 1 ELSE 0 END,a.received_at,a.sequence,a.id)";
      const cols=[
        ...[...meta.entry].map(col=>`arg_min(a.${col},${entryKey}) entry_${col}`),
        ...[...meta.exit].map(col=>`arg_max(a.${col},${exitKey}) exit_${col}`),
      ].join(',');
      parts.push(`selected_sessions AS (SELECT s.id AS session_id,s.started_at,s.last_at FROM site_sessions s WHERE s.id IN (SELECT DISTINCT session_id FROM eligible))`);
      parts.push(`session_meta AS (SELECT a.session_id,${cols} FROM ${sessionEventsSource} a JOIN selected_sessions ss ON ss.session_id=a.session_id WHERE a.site_id=? AND ${excludeNonTrafficSQL('a')} AND a.received_at>=(SELECT min(started_at) FROM selected_sessions) AND a.received_at<=(SELECT max(last_at) FROM selected_sessions) AND a.received_at>=ss.started_at AND a.received_at<=ss.last_at GROUP BY a.session_id)`);
      values.push(s.siteId);
    }
    return {sql:`WITH ${parts.join(',')}`,values};
  }
  private from(needSessions:boolean,needMeta:boolean){
    const requireEntryExit=this.q.dimensions.some(d=>d==='visit:entry_page'||d==='visit:exit_page'||d==='visit:entry_page_hostname'||d==='visit:exit_page_hostname');
    return `FROM eligible e${needSessions?" LEFT JOIN site_sessions s ON s.id=e.session_id AND s.id!=''":''}${needMeta?(requireEntryExit?" JOIN session_meta sm ON sm.session_id=e.session_id":" LEFT JOIN session_meta sm ON sm.session_id=e.session_id AND sm.session_id!=''"):''}`;
  }
  private groups():SQL{const exprs=this.q.dimensions.map(d=>this.expr(d));return {sql:exprs.map((x,i)=>`${x.sql} d${i}`).join(','),values:exprs.flatMap(x=>x.values)};}
  private goalJoin():SQL{
    if(!this.q.dimensions.includes('event:goal'))return {sql:'',values:[]};
    const json=JSON.parse(goalJSON(this.goals)).map((g:any)=>{const def=this.goals.find(x=>x.id===g.id)!;return {...g,goal_name:def.name,goal_currency:def.currency??null};});
    return {sql:` JOIN (SELECT value->>'goal_name' goal_name,value->>'goal_currency' goal_currency,value->>'event' event_name,value->>'path' path,value->>'pattern' pattern,(value->>'threshold')::INTEGER threshold,value->'props' props FROM json_each(?)) g
      ON e.name=g.event_name AND (g.path IS NULL OR CASE WHEN g.pattern IS NULL THEN e.pathname=g.path ELSE regexp_matches(e.pathname,g.pattern) END)
      AND (g.threshold IS NULL OR e.scroll_depth BETWEEN g.threshold AND 100)
      AND NOT EXISTS(SELECT 1 FROM json_each(g.props) p WHERE json_extract_string(e.props,'/'||replace(replace(p.key,'~','~0'),'/','~1')) IS DISTINCT FROM json_extract_string(p.value,'$'))`,values:[JSON.stringify(json)]};
  }
  private filteredGoalCurrency():string|null {
    if(this.q.dimensions.includes('event:goal'))return null;
    const required=new Set<string>();
    const walk=(f:StatsFilter)=>{
      if(f[0]==='and'){for(const child of f[1] as StatsFilter[])walk(child);return;}
      // Never traverse into or, not, has_done, has_not_done, or negated/substring filters.
      if(f[0]!=='is')return;
      const [,d,clauses,modifier]=f as Extract<StatsFilter,[string,StatsDimension,string[],{case_sensitive:boolean}?]>;
      if(d!=='event:goal')return;
      const normalize=(s:string)=>modifier?.case_sensitive===false?s.toLowerCase():s;
      const matching=this.goals.filter(g=>clauses.some(v=>normalize(g.name)===normalize(v)));
      if(!matching.length)return;
      const clauseCurrencies=new Set<string>();
      for(const g of matching){if(!g.currency)return;clauseCurrencies.add(g.currency);}
      if(clauseCurrencies.size===1)required.add([...clauseCurrencies][0]!);
    };
    for(const f of this.q.filters)walk(f);
    return required.size===1?[...required][0]!:null;
  }
  private hasPositiveEventFilter(f:StatsFilter):boolean {
    const op=f[0];
    if(op==='and'||op==='or')return (f[1] as StatsFilter[]).some(child=>this.hasPositiveEventFilter(child));
    if(op==='not'||op==='has_done'||op==='has_not_done')return false;
    const [,d]=f as Extract<StatsFilter,[string,StatsDimension,string[],unknown?]>;
    if(d==='event:goal')return op==='is'||op==='contains';
    if(d==='event:name')return op==='is'||op==='contains'||op==='matches';
    return false;
  }
  private hasMatchingRevenueGoal():boolean {
    let sawGoalFilter=false;
    let matchedCurrencyGoal=false;
    const walk=(f:StatsFilter)=>{
      if(f[0]==='and'||f[0]==='or'){for(const child of f[1] as StatsFilter[])walk(child);return;}
      if(f[0]==='not'||f[0]==='has_done'||f[0]==='has_not_done')return;
      const [op,d,clauses,modifier]=f as Extract<StatsFilter,[string,StatsDimension,string[],{case_sensitive:boolean}?]>;
      if(d!=='event:goal'||(op!=='is'&&op!=='contains'))return;
      sawGoalFilter=true;
      const normalize=(s:string)=>modifier?.case_sensitive===false?s.toLowerCase():s;
      const matching=this.goals.filter(g=>clauses.some(v=>op==='is'?normalize(g.name)===normalize(v):normalize(g.name).includes(normalize(v))));
      if(matching.some(g=>Boolean(g.currency)))matchedCurrencyGoal=true;
    };
    for(const f of this.q.filters)walk(f);
    if(sawGoalFilter)return matchedCurrencyGoal;
    return this.goals.some(g=>Boolean(g.currency));
  }
  private async history(omitGoals=false,withoutDimensions=false) {
    if(!this.q.include.imports)return {query:null,history:{included:[],excluded:[],unavailableMetrics:[],dailyAggregates:false,groupedVisitors:false}};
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
    const reports=new HistoryReports(this.c,this.db,{...this.scope,includeImported:this.q.include.imports===true,filters,goalDefinitions:this.goals,interval:interval==='hour'||interval==='minute'?interval:'day'},{getPublishedFiles:this.options.getPublishedFiles});
    return reports.statsContribution(dimensions.filter(Boolean) as Array<ReportDimension|'date'>,interval);
  }
  async run():Promise<StatsResult>{
    const q=this.q;
    if(q.date_range==='all'){
      const eventsSource=this.options.tableSources?.events ?? `${this.db}.events`;
      const raw=(await this.rows(`SELECT min(received_at) first_at FROM ${eventsSource} WHERE site_id=? AND ${excludeNonTrafficSQL()}`,[this.scope.siteId]))[0]?.first_at;
      const imported=q.include.imports && this.options.hasPublishedImports !== false ? (await this.rows(`SELECT min(epoch_ms(timezone(m.timezone,CAST(f.start_date AS TIMESTAMP)))) first_at FROM ${this.db}.import_manifests m JOIN ${this.db}.import_files f ON f.import_id=m.id WHERE m.site_id=? AND m.state='published'`,[this.scope.siteId]))[0]?.first_at:null;
      const candidates=[raw,imported].filter(x=>x!==null&&x!==undefined).map(Number);
      this.scope={...this.scope,start:statsDayStart(statsDate(candidates.length?Math.min(...candidates,this.scope.end-1):this.scope.end-1,this.scope.timezone),this.scope.timezone)};
    }
    const needSessions=q.metrics.includes('bounce_rate')||q.metrics.includes('visit_duration');
    const mainMeta=this.neededMeta(true,true);
    const base=this.base(mainMeta,needSessions),groups=this.groups(),filters=this.filters(),goal=this.goalJoin(),bounce=this.bounceEligibility();
    const hasGoal=q.dimensions.includes('event:goal')||q.filters.some(f=>statsFilterHasDimension(f,'event:goal'));
    const hasEventOrGoalDim=q.dimensions.includes('event:name')||q.dimensions.includes('event:goal');
    const hasEventOrGoalFilter=q.filters.some(f=>this.hasPositiveEventFilter(f));
    const includeSessionlessVisitors=hasEventOrGoalDim||hasEventOrGoalFilter;
    const groupColumns=q.dimensions.map((_,i)=>'d'+i),keys=groupColumns.length?groupColumns.join(','):'group_key';
    const groupSelect=groups.sql||"'all' group_key";
    const join=groupColumns.length?groupColumns.map(d=>`c.${d} IS NOT DISTINCT FROM t.${d}`).join(' AND '):'true';
    const needsConversionRate=q.metrics.includes('conversion_rate');
    const needsPercentage=q.metrics.includes('percentage');
    const needsGroupConversionRate=q.metrics.includes('group_conversion_rate');
    const needsRevenue=q.metrics.some(m=>m==='total_revenue'||m==='average_revenue');
    const history=await this.history();
    const denominatorHistory=needsConversionRate?await this.history(true):null;
    const sessionCols=`${needSessions?'s.is_bounce':'false is_bounce'},${bounce.sql} bounce_eligible,${needSessions?'(s.last_behavior_at-s.started_at)/1000.0':'0.0'} duration`;
    const filterGoalCurrency=needsRevenue?this.filteredGoalCurrency():null;
    const revSelect=needsRevenue?`,e.revenue_amount,e.revenue_currency,e.revenue_reporting_amount,e.revenue_reporting_currency,${q.dimensions.includes('event:goal')?'g.goal_currency':'CAST(? AS VARCHAR) goal_currency'}`:'';
    const revSelectValues:DuckDBValue[]=needsRevenue&&!q.dimensions.includes('event:goal')?[filterGoalCurrency]:[];
    const revJoin=groupColumns.length?groupColumns.map(d=>`c.${d} IS NOT DISTINCT FROM rev.${d}`).join(' AND '):'true';
    const revCTEs=needsRevenue?`,
      revenue_cfg AS (SELECT CAST(? AS VARCHAR) rep_cur,? rates_json),
      revenue_candidates AS (
        SELECT ${keys},id,
          CASE
            WHEN goal_currency IS NOT NULL THEN
              CASE
                WHEN revenue_amount IS NOT NULL AND upper(trim(revenue_currency))=goal_currency THEN CAST(revenue_amount AS DECIMAL(38,11))
                WHEN revenue_reporting_amount IS NOT NULL AND upper(trim(revenue_reporting_currency))=goal_currency THEN CAST(revenue_reporting_amount AS DECIMAL(38,11))
                WHEN goal_currency=cfg.rep_cur AND revenue_amount IS NOT NULL AND nullif(upper(trim(revenue_currency)),'') IS NOT NULL AND TRY_CAST(json_extract_string(cfg.rates_json,'/'||upper(trim(revenue_currency))) AS DECIMAL(18,8))>0
                  THEN CAST(revenue_amount AS DECIMAL(18,3))*TRY_CAST(json_extract_string(cfg.rates_json,'/'||upper(trim(revenue_currency))) AS DECIMAL(18,8))
                WHEN goal_currency=cfg.rep_cur AND revenue_reporting_amount IS NOT NULL AND nullif(upper(trim(revenue_reporting_currency)),'') IS NOT NULL AND TRY_CAST(json_extract_string(cfg.rates_json,'/'||upper(trim(revenue_reporting_currency))) AS DECIMAL(18,8))>0
                  THEN CAST(revenue_reporting_amount AS DECIMAL(18,3))*TRY_CAST(json_extract_string(cfg.rates_json,'/'||upper(trim(revenue_reporting_currency))) AS DECIMAL(18,8))
                ELSE NULL
              END
            ELSE
              CASE
                WHEN cfg.rep_cur IS NOT NULL AND revenue_amount IS NOT NULL AND upper(trim(revenue_currency))=cfg.rep_cur THEN CAST(revenue_amount AS DECIMAL(38,11))
                WHEN cfg.rep_cur IS NOT NULL AND revenue_reporting_amount IS NOT NULL AND upper(trim(revenue_reporting_currency))=cfg.rep_cur THEN CAST(revenue_reporting_amount AS DECIMAL(38,11))
                WHEN cfg.rep_cur IS NOT NULL AND revenue_amount IS NOT NULL AND nullif(upper(trim(revenue_currency)),'') IS NOT NULL AND TRY_CAST(json_extract_string(cfg.rates_json,'/'||upper(trim(revenue_currency))) AS DECIMAL(18,8))>0
                  THEN CAST(revenue_amount AS DECIMAL(18,3))*TRY_CAST(json_extract_string(cfg.rates_json,'/'||upper(trim(revenue_currency))) AS DECIMAL(18,8))
                WHEN cfg.rep_cur IS NOT NULL AND revenue_reporting_amount IS NOT NULL AND nullif(upper(trim(revenue_reporting_currency)),'') IS NOT NULL AND TRY_CAST(json_extract_string(cfg.rates_json,'/'||upper(trim(revenue_reporting_currency))) AS DECIMAL(18,8))>0
                  THEN CAST(revenue_reporting_amount AS DECIMAL(18,3))*TRY_CAST(json_extract_string(cfg.rates_json,'/'||upper(trim(revenue_reporting_currency))) AS DECIMAL(18,8))
                WHEN revenue_amount IS NOT NULL AND nullif(upper(trim(revenue_currency)),'') IS NOT NULL THEN CAST(revenue_amount AS DECIMAL(38,11))
                ELSE CAST(revenue_reporting_amount AS DECIMAL(38,11))
              END
          END eff_amt,
          CASE
            WHEN goal_currency IS NOT NULL THEN
              CASE
                WHEN revenue_amount IS NOT NULL AND upper(trim(revenue_currency))=goal_currency THEN goal_currency
                WHEN revenue_reporting_amount IS NOT NULL AND upper(trim(revenue_reporting_currency))=goal_currency THEN goal_currency
                WHEN goal_currency=cfg.rep_cur AND revenue_amount IS NOT NULL AND nullif(upper(trim(revenue_currency)),'') IS NOT NULL AND TRY_CAST(json_extract_string(cfg.rates_json,'/'||upper(trim(revenue_currency))) AS DECIMAL(18,8))>0 THEN goal_currency
                WHEN goal_currency=cfg.rep_cur AND revenue_reporting_amount IS NOT NULL AND nullif(upper(trim(revenue_reporting_currency)),'') IS NOT NULL AND TRY_CAST(json_extract_string(cfg.rates_json,'/'||upper(trim(revenue_reporting_currency))) AS DECIMAL(18,8))>0 THEN goal_currency
                ELSE NULL
              END
            ELSE
              CASE
                WHEN cfg.rep_cur IS NOT NULL AND revenue_amount IS NOT NULL AND upper(trim(revenue_currency))=cfg.rep_cur THEN cfg.rep_cur
                WHEN cfg.rep_cur IS NOT NULL AND revenue_reporting_amount IS NOT NULL AND upper(trim(revenue_reporting_currency))=cfg.rep_cur THEN cfg.rep_cur
                WHEN cfg.rep_cur IS NOT NULL AND revenue_amount IS NOT NULL AND nullif(upper(trim(revenue_currency)),'') IS NOT NULL AND TRY_CAST(json_extract_string(cfg.rates_json,'/'||upper(trim(revenue_currency))) AS DECIMAL(18,8))>0 THEN cfg.rep_cur
                WHEN cfg.rep_cur IS NOT NULL AND revenue_reporting_amount IS NOT NULL AND nullif(upper(trim(revenue_reporting_currency)),'') IS NOT NULL AND TRY_CAST(json_extract_string(cfg.rates_json,'/'||upper(trim(revenue_reporting_currency))) AS DECIMAL(18,8))>0 THEN cfg.rep_cur
                WHEN revenue_amount IS NOT NULL AND nullif(upper(trim(revenue_currency)),'') IS NOT NULL THEN upper(trim(revenue_currency))
                ELSE upper(trim(revenue_reporting_currency))
              END
          END eff_cur
        FROM filtered CROSS JOIN revenue_cfg cfg
        WHERE (revenue_amount IS NOT NULL AND nullif(upper(trim(revenue_currency)),'') IS NOT NULL)
           OR (revenue_reporting_amount IS NOT NULL AND nullif(upper(trim(revenue_reporting_currency)),'') IS NOT NULL)
      ),
      revenue_resolved AS (
        SELECT ${keys},id,eff_cur,min(eff_amt) eff_amt
        FROM revenue_candidates
        WHERE eff_amt IS NOT NULL AND eff_cur IS NOT NULL
        GROUP BY ${keys},id,eff_cur
      ),
      revenue_sums AS (
        SELECT ${keys},
          count(DISTINCT eff_cur) cur_count,
          min(eff_cur) min_cur,
          sum(eff_amt) total_amt,
          CAST(trunc(sum(eff_amt)) AS HUGEINT)*100000000000::HUGEINT+CAST((sum(eff_amt)-trunc(sum(eff_amt)))*100000000000::DECIMAL(12,0) AS HUGEINT) total_scaled,
          CAST(count(*) AS HUGEINT)*1000000000::HUGEINT denom_scaled
        FROM revenue_resolved
        GROUP BY ${keys}
      ),
      revenue_agg AS (
        SELECT ${keys},
          CASE WHEN cur_count=1 THEN round(total_amt,2)::DECIMAL(38,2) ELSE NULL END rev_total,
          CASE WHEN cur_count=1 THEN
            ((CASE WHEN total_scaled>=0
              THEN (total_scaled*2+denom_scaled)//(denom_scaled*2)
              ELSE -((-total_scaled*2+denom_scaled)//(denom_scaled*2))
            END)::DECIMAL(36,0)*CAST(0.01 AS DECIMAL(3,2)))::DECIMAL(38,2)
          ELSE NULL END rev_avg,
          CASE WHEN cur_count=1 THEN min_cur ELSE NULL END rev_currency,
          cur_count>1 rev_mixed
        FROM revenue_sums
      )`:'';
    const revCfgValues:DuckDBValue[]=needsRevenue?[this.reportingCurrency??null,JSON.stringify(this.exchangeRates||{})]:[];
    const nonRevenueGuards=q.dimensions.map(d=>nonEmptySessionlessCol[d]).filter((x):x is string=>Boolean(x));
    const allowSessionless=includeSessionlessVisitors||needsRevenue||q.metrics.includes('events');
    const sessionlessWhere=!allowSessionless
      ?"e.session_id!='' AND "
      :(!includeSessionlessVisitors&&nonRevenueGuards.length
        ?`(e.session_id!='' OR (${nonRevenueGuards.join(' AND ')})) AND `
        :'');
    let native=`WITH filtered AS (SELECT ${groupSelect},e.id,e.visitor_id,e.session_id,e.name,e.scroll_depth,e.engagement_time,${sessionCols}${revSelect} ${this.from(needSessions,mainMeta.needed)}${goal.sql} WHERE ${needSessions?"(e.session_id='' OR s.id IS NOT NULL) AND ":''}${sessionlessWhere}${filters.sql}),
      counts AS (SELECT ${keys},count(DISTINCT visitor_id) FILTER(WHERE (name!='engagement' OR ${hasGoal?'true':'false'}) AND (session_id!='' OR ${includeSessionlessVisitors?'true':'false'})) visitors,count(DISTINCT session_id) FILTER(WHERE (name!='engagement' OR ${hasGoal?'true':'false'}) AND session_id!='') visits,count(DISTINCT id) FILTER(WHERE name='pageview') pageviews,CASE WHEN bool_and(name='engagement') AND ${hasGoal?'true':'false'} THEN NULL ELSE count(DISTINCT id) FILTER(WHERE name!='engagement') END events FROM filtered GROUP BY ${keys}),
      session_values AS (SELECT ${keys},session_id,bool_or(is_bounce) is_bounce,bool_or(bounce_eligible) bounce_eligible,max(duration) duration,max(scroll_depth) FILTER(WHERE name='engagement' AND scroll_depth BETWEEN 0 AND 100) scroll_depth,bool_or(name='engagement') has_engagement,sum(engagement_time)/1000.0 engagement FROM filtered GROUP BY ${keys},session_id),
      totals AS (SELECT ${keys},count(*) FILTER(WHERE session_id!='' AND is_bounce AND bounce_eligible) bounces,coalesce(sum(duration) FILTER(WHERE session_id!=''),0.0) duration,count(*) FILTER(WHERE session_id!='' AND bounce_eligible) bounce_visits,avg(scroll_depth) scroll_depth,CASE WHEN count(*) FILTER(WHERE has_engagement)>0 THEN sum(engagement)/(count(*) FILTER(WHERE has_engagement)) ELSE NULL END time_on_page FROM session_values GROUP BY ${keys})${revCTEs}
      SELECT c.*,t.bounces,t.duration,t.bounce_visits,t.scroll_depth,t.time_on_page${needsRevenue?',rev.rev_total,rev.rev_avg,rev.rev_currency,coalesce(rev.rev_mixed,false) rev_mixed,false rev_imported':''} FROM counts c JOIN totals t ON ${join}${needsRevenue?` LEFT JOIN revenue_agg rev ON ${revJoin}`:''}`;
    const queryValues:DuckDBValue[]=[...base.values,...groups.values,...bounce.values,...revSelectValues,...goal.values,...filters.values,...revCfgValues];
    // Grouping and ordering stay in DuckDB. The unbounded group set never enters JS.
    const denominatorFilter=needsConversionRate||needsGroupConversionRate?this.filters(true):null;
    let denominatorValue=0;
    if(needsConversionRate){
      const denomMeta=this.neededMeta(false,false,true),denomBase=this.base(denomMeta,false);
      const denominator=(await this.rows(`${denomBase.sql} SELECT count(DISTINCT e.visitor_id) n ${this.from(false,denomMeta.needed)} WHERE e.name!='engagement' AND e.session_id!='' AND ${denominatorFilter!.sql}`,[...denomBase.values,...denominatorFilter!.values]))[0]?.n??0;
      const importedDenominator=denominatorHistory?.query?(await this.rows(`SELECT sum(visitors) n FROM (${denominatorHistory.query.sql}) h`,denominatorHistory.query.values))[0]?.n:0;
      denominatorValue=(numeric(denominator)||0)+(numeric(importedDenominator)||0);
    }
    let percentageValue=0;
    const percentageHistory=needsPercentage?await this.history(false,true):null;
    if(needsPercentage){
      const pctMeta=this.neededMeta(false,false,false),pctBase=this.base(pctMeta,false);
      const percentageNative=(await this.rows(`${pctBase.sql} SELECT count(DISTINCT e.visitor_id) n ${this.from(false,pctMeta.needed)}${goal.sql} WHERE (e.name!='engagement' OR ${hasGoal?'true':'false'}) AND (e.session_id!='' OR ${includeSessionlessVisitors?'true':'false'}) AND ${filters.sql}`,[...pctBase.values,...goal.values,...filters.values]))[0]?.n??0;
      const percentageImported=percentageHistory?.query?(await this.rows(`SELECT sum(visitors) n FROM (${percentageHistory.query.sql}) h`,percentageHistory.query.values))[0]?.n:0;
      percentageValue=(numeric(percentageNative)||0)+(numeric(percentageImported)||0);
    }
    const coverage=(h:HistoryCoverage)=>JSON.stringify(h.included.map(r=>[r.importId,r.start,r.end]).sort());
    const comparable=!denominatorHistory||coverage(history.history)===coverage(denominatorHistory.history);
    const percentageComparable=!percentageHistory||coverage(history.history)===coverage(percentageHistory.history);
    const expressions:Record<string,string>={visitors:'visitors',visits:'visits',pageviews:'pageviews',events:'events',bounce_rate:`CASE WHEN bounce_visits=0 THEN 0 ELSE round(100.0*bounces/bounce_visits,${this.options.legacy?0:1}) END`,visit_duration:'CASE WHEN visits=0 THEN 0 ELSE round(duration/visits) END',views_per_visit:'CASE WHEN visits=0 THEN 0 ELSE round(pageviews::DOUBLE/visits,2) END',percentage:`CASE WHEN ${percentageValue}=0 THEN 0 ELSE round(100.0*visitors/${percentageValue||1},1) END`,conversion_rate:`CASE WHEN ${denominatorValue}=0 THEN 0 ELSE round(100.0*visitors/${denominatorValue||1},1) END`,scroll_depth:'round(scroll_depth)',time_on_page:'round(time_on_page)',total_revenue:'rev_total',average_revenue:'rev_avg'};
    // Group conversion denominator uses the same dimension values, but removes only the goal restriction.
    let groupDenominator='';const groupValues:DuckDBValue[]=[];
    if(needsGroupConversionRate){
      const ds=q.dimensions.filter(d=>d!=='event:goal');const xs=ds.map(d=>this.expr(d));
      const checks=ds.map((d,i)=>{groupValues.push(...xs[i]!.values);return `${xs[i]!.sql} IS NOT DISTINCT FROM result.d${q.dimensions.indexOf(d)}`;});
      groupValues.push(...denominatorFilter!.values);
      groupDenominator=`(SELECT count(DISTINCT e.visitor_id) ${this.from(false,mainMeta.needed)} WHERE e.name!='engagement' AND e.session_id!='' AND ${checks.length?checks.join(' AND ')+' AND ':''}${denominatorFilter!.sql})`;
      expressions.group_conversion_rate=`CASE WHEN gd=0 THEN 0 ELSE round(100.0*visitors/gd,1) END`;
    }
    if(history.query){
      const mergeMetrics=['visitors','visits','pageviews','events','bounces','duration','bounce_visits','scroll_depth','time_on_page'];
      const revMerge=needsRevenue?',CASE WHEN bool_or(has_import) THEN NULL ELSE any_value(rev_total) FILTER(WHERE rev_total IS NOT NULL) END rev_total,CASE WHEN bool_or(has_import) THEN NULL ELSE any_value(rev_avg) FILTER(WHERE rev_avg IS NOT NULL) END rev_avg,CASE WHEN bool_or(has_import) THEN NULL ELSE any_value(rev_currency) FILTER(WHERE rev_currency IS NOT NULL) END rev_currency,CASE WHEN bool_or(has_import) THEN false ELSE bool_or(rev_mixed) END rev_mixed,bool_or(has_import) rev_imported':'';
      const revHistorySelect=needsRevenue?',NULL::DECIMAL(38,2) rev_total,NULL::DECIMAL(38,2) rev_avg,NULL::VARCHAR rev_currency,false rev_mixed,true rev_imported':'';
      native=`SELECT ${keys},${mergeMetrics.map(m=>`CASE WHEN count(*) FILTER(WHERE ${m} IS NULL)>0 THEN NULL ELSE sum(${m}) END ${m}`).join(',')}${revMerge} FROM (SELECT n.*,false has_import FROM (${native}) n UNION ALL SELECT h.*${revHistorySelect},true has_import FROM (${history.query.sql}) h) contributions GROUP BY ${keys}`;
      queryValues.push(...history.query.values);
    }
    const projected=`${base.sql},result AS (${native}) SELECT result.*,${groupDenominator||'0'} gd FROM result`;
    queryValues.push(...groupValues);
    if(!comparable)expressions.conversion_rate='NULL';
    if(!percentageComparable)expressions.percentage='NULL';
    if(history.history.included.length&&needsGroupConversionRate)expressions.group_conversion_rate='NULL';
    const wantTotal=Boolean(q.include.total_rows&&q.dimensions.length);
    const revProjection=needsRevenue?',rev_currency,rev_mixed,rev_imported':'';
    const computedBase=`SELECT ${keys},${q.metrics.map((m,i)=>`${expressions[m]} m${i}`).join(',')}${revProjection} FROM (${projected}) p`;
    const windowCols=[
      ...(wantTotal?['count(*) OVER() __total_rows']:[]),
      ...(needsRevenue?[
        'bool_or(rev_mixed) OVER() __any_rev_mixed',
        "bool_or(rev_currency IS NOT NULL AND rev_currency!='') OVER() __any_rev_present",
        'bool_or(rev_imported) OVER() __any_rev_imported',
        "(min(nullif(rev_currency,'')) OVER() IS DISTINCT FROM max(nullif(rev_currency,'')) OVER()) __multi_rev_cur",
      ]:[]),
    ];
    const computed=windowCols.length
      ? (needsRevenue ? `SELECT r.*,${windowCols.join(',')} FROM (${computedBase}) r` : `SELECT ${keys},${q.metrics.map((m,i)=>`${expressions[m]} m${i}`).join(',')}${revProjection},count(*) OVER() __total_rows FROM (${projected}) p`)
      : computedBase;
    const orders=q.order_by.map(([key,direction])=>{
      const dir=direction.toUpperCase();
      if(needsRevenue&&(key==='total_revenue'||key==='average_revenue')){
        const col='m'+q.metrics.indexOf(key as any);
        return `CASE WHEN __multi_rev_cur THEN rev_currency ELSE NULL END ASC NULLS LAST,${col} ${dir} NULLS LAST`;
      }
      return `${q.metrics.includes(key as any)?'m'+q.metrics.indexOf(key as any):'d'+q.dimensions.indexOf(key as any)} ${dir} NULLS LAST`;
    });
    for(const key of groupColumns)if(!orders.some(o=>o.startsWith(key+' ')))orders.push(key+' ASC NULLS LAST');
    const finalSql=needsRevenue
      ? `SELECT * FROM (${computed}) ranked${orders.length?' ORDER BY '+orders.join(','):''} LIMIT ? OFFSET ?`
      : `${computed}${orders.length?' ORDER BY '+orders.join(','):''} LIMIT ? OFFSET ?`;
    let rows=await this.rows(finalSql,[...queryValues,q.pagination.limit,q.pagination.offset]);
    let total:number|undefined;
    let hasMixed=false,hasAnyRevenue=false,hasAnyImported=false,hasMultiCurrency=false;
    if(rows.length){
      if(wantTotal)total=Number(rows[0]!.__total_rows);
      if(needsRevenue){
        hasMixed=Boolean(rows[0]!.__any_rev_mixed);
        hasAnyRevenue=Boolean(rows[0]!.__any_rev_present);
        hasAnyImported=Boolean(rows[0]!.__any_rev_imported);
        hasMultiCurrency=Boolean(rows[0]!.__multi_rev_cur);
      }
    }else{
      const needFallback=(wantTotal&&(q.pagination.offset>0||q.pagination.limit===0))||(needsRevenue&&(q.pagination.offset>0||q.pagination.limit===0));
      if(wantTotal&&q.pagination.offset===0&&q.pagination.limit>0)total=0;
      if(needFallback){
        const summary=(await this.rows(
          `SELECT count(*) n${needsRevenue?",coalesce(bool_or(rev_mixed),false) __any_rev_mixed,coalesce(bool_or(rev_currency IS NOT NULL AND rev_currency!=''),false) __any_rev_present,coalesce(bool_or(rev_imported),false) __any_rev_imported,(min(nullif(rev_currency,'')) IS DISTINCT FROM max(nullif(rev_currency,''))) __multi_rev_cur":''} FROM (${computedBase}) r`,
          queryValues,
        ))[0]!;
        if(wantTotal)total=Number(summary.n);
        if(needsRevenue){
          hasMixed=Boolean(summary.__any_rev_mixed);
          hasAnyRevenue=Boolean(summary.__any_rev_present);
          hasAnyImported=Boolean(summary.__any_rev_imported);
          hasMultiCurrency=Boolean(summary.__multi_rev_cur);
        }
      }
    }
    if(!q.dimensions.length&&!rows.length&&q.pagination.offset===0)rows=[Object.fromEntries(q.metrics.map((m,i)=>['m'+i,['total_revenue','average_revenue','scroll_depth','time_on_page','visit_duration'].includes(m)?null:0]))];
    const meta:Record<string,unknown>={};
    if(q.include.total_rows)meta.total_rows=q.dimensions.length?total:1;
    if(q.include.imports){meta.imports_included=history.history.included.length>0;if(history.history.excluded.length){meta.imports_skip_reason=['hour','minute'].includes(this.q.dimensions.find(d=>d.startsWith('time'))?.slice(5)||'')?'unsupported_interval':'unsupported_query';meta.imports_warning='Some imported aggregates cannot answer this combination of dimensions, filters, dates or timezone; those ranges are excluded.';}meta.imports_coverage=history.history;if(!comparable||!percentageComparable)meta.denominator_warning='Conversion and percentage metrics are null because numerator and denominator have different imported coverage.';}
    if(history.history.included.length&&q.metrics.includes('group_conversion_rate'))meta.group_conversion_warning='Grouped conversion rates are unavailable for imported aggregates.';
    if(needsRevenue){
      const revMetrics=q.metrics.filter(m=>m==='total_revenue'||m==='average_revenue');
      if(hasAnyImported){
        meta.revenue_imports_warning='Revenue metrics are null for groups covered by imported aggregates because imported aggregate data does not include revenue.';
        if(history.history.included.length){
          for(const m of revMetrics)if(!history.history.unavailableMetrics.includes(m))history.history.unavailableMetrics.push(m);
        }
      }
      if(hasMixed){
        meta.metric_warnings=Object.fromEntries(revMetrics.map(m=>[m,{code:'mixed_currencies_without_rates',warning:'Revenue metrics are null because matched events contain multiple currencies without configured exchange rates.'}]));
      }else if(hasMultiCurrency){
        meta.metric_warnings=Object.fromEntries(revMetrics.map(m=>[m,{code:'mixed_currencies_across_groups',warning:'Result groups contain multiple currencies without a unified reporting currency; rows are ordered by currency then value.'}]));
      }else if(hasAnyImported&&!hasAnyRevenue){
        meta.metric_warnings=Object.fromEntries(revMetrics.map(m=>[m,{code:'imports_lack_revenue',warning:'Revenue metrics are null because imported aggregate data does not include revenue.'}]));
      }else if(!hasAnyRevenue&&!this.hasMatchingRevenueGoal()){
        meta.metric_warnings=Object.fromEntries(revMetrics.map(m=>[m,{code:'no_revenue_goals_matching',warning:'Revenue metrics are null because no revenue currency has been configured for the matching goals.'}]));
      }
    }
    if(q.include.time_labels)meta.time_labels=await this.timeLabels();
    return {results:rows.map(r=>({dimensions:q.dimensions.map((d,i)=>d==='visit:city'?Number(r['d'+i]??0):String(r['d'+i]??'')),metrics:q.metrics.map((m,i)=>{if(m==='total_revenue'||m==='average_revenue'){const val=numeric(r['m'+i]);return val===null||!r.rev_currency?null:{value:val,currency:String(r.rev_currency)};}return numeric(r['m'+i]);})})),meta,query:{...q,date_range:[new Date(this.scope.start).toISOString(),new Date(this.scope.end-1).toISOString()]}};
  }
  private async timeLabels(){
    const d=this.q.dimensions.find(d=>d.startsWith('time'))!,interval=this.interval(d),s=this.scope;
    const unit=interval==='minute'?60000:interval==='hour'?3600000:interval==='month'?28*86400000:interval==='week'?7*86400000:86400000;
    if((s.end-s.start)/unit>10000)throw new HttpError(400,'Choose a coarser time dimension for time_labels');
    const format=interval==='hour'||interval==='minute'?'%Y-%m-%d %H:%M:00':'%Y-%m-%d';
    return (await this.rows(`SELECT strftime(bucket,?) AS bucket_label FROM generate_series(date_trunc('${interval}',timezone(?,to_timestamp(?/1000.0))),date_trunc('${interval}',timezone(?,to_timestamp(?/1000.0))),INTERVAL '1 ${interval}') t(bucket)`,[format,s.timezone,BigInt(s.start),s.timezone,BigInt(s.end-1)])).map(r=>r.bucket_label);
  }
}
