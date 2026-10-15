import { HttpError } from '@evumi/shared';
import { day, normalizeRow, type Dataset, type ImportFile, type ImportRow } from './schema';

const common=['totalUsers','sessions','screenPageViews','engagedSessions','userEngagementDuration'];
export const ga4Reports: {dataset:Dataset;dimensions:string[];metrics:string[];columns:string[]}[]=[
 {dataset:'imported_visitors',dimensions:['date'],metrics:common,columns:['date','visitors','visits','pageviews','bounces','visit_duration']},
 {dataset:'imported_sources',dimensions:['date','sessionSource','sessionDefaultChannelGroup','sessionMedium','sessionCampaignName','sessionManualAdContent','sessionGoogleAdsKeyword'],metrics:common,columns:['date','source','channel','utm_medium','utm_campaign','utm_content','utm_term','visitors','visits','pageviews','bounces','visit_duration']},
 {dataset:'imported_pages',dimensions:['date','hostName','pagePath'],metrics:['totalUsers','sessions','screenPageViews','userEngagementDuration'],columns:['date','hostname','page','visitors','visits','pageviews','total_time_on_page','total_time_on_page_visits']},
 {dataset:'imported_entry_pages',dimensions:['date','landingPage'],metrics:common,columns:['date','entry_page','visitors','entrances','pageviews','bounces','visit_duration']},
 {dataset:'imported_custom_events',dimensions:['date','eventName','linkUrl'],metrics:['totalUsers','eventCount'],columns:['date','name','link_url','visitors','events']},
 {dataset:'imported_locations',dimensions:['date','countryId','region','city'],metrics:common,columns:['date','country','region','city_name','visitors','visits','pageviews','bounces','visit_duration']},
 {dataset:'imported_devices',dimensions:['date','deviceCategory'],metrics:common,columns:['date','device','visitors','visits','pageviews','bounces','visit_duration']},
 {dataset:'imported_browsers',dimensions:['date','browser'],metrics:common,columns:['date','browser','visitors','visits','pageviews','bounces','visit_duration']},
 {dataset:'imported_operating_systems',dimensions:['date','operatingSystem','operatingSystemVersion'],metrics:common,columns:['date','operating_system','operating_system_version','visitors','visits','pageviews','bounces','visit_duration']},
];
export type Ga4Report=typeof ga4Reports[number];
export const ga4PageSize=5000;
export const ga4Exclusion={notExpression:{filter:{fieldName:'eventName',inListFilter:{values:['page_view','session_start','first_visit','user_engagement'],caseSensitive:true}}}};
export function ga4Shape(report:Ga4Report){return {dimensions:report.dimensions.map(name=>({name})),metrics:report.metrics.map(name=>({name})),...(report.dataset==='imported_custom_events'?{dimensionFilter:ga4Exclusion}:{})};}
export function ga4Request(report:Ga4Report,date:string,offset:number){return {...ga4Shape(report),dateRanges:[{startDate:day(date),endDate:date}],orderBys:report.dimensions.map(dimensionName=>({dimension:{dimensionName,orderType:'ALPHANUMERIC'}})),offset:String(offset),limit:String(ga4PageSize),returnPropertyQuota:true};}
export const nextDay=(value:string)=>new Date(Date.parse(day(value))+86400000).toISOString().slice(0,10);
export function ga4File(report:Ga4Report,startDate:string,endDate:string):ImportFile {return {filename:`${report.dataset}_${startDate.replaceAll('-','')}_${endDate.replaceAll('-','')}.csv`,dataset:report.dataset,startDate,endDate,columns:report.columns};}
const missing=(v:string|undefined)=>v===undefined||['(none)','(not set)','(not provided)'].includes(v)?null:v;
function count(value:string|undefined,round=false):string {
 if(value===undefined||!/^\d{1,20}(?:\.\d{1,12})?$/.test(value))throw new HttpError(422,'Google 返回无效计数');
 const [whole,fraction='']=value.split('.');if(!round&&/[1-9]/.test(fraction))throw new HttpError(422,'Google 返回非整数计数');
 return (BigInt(whole!)+(round&&fraction[0]&&fraction[0]>='5'?1n:0n)).toString();
}
export function ga4Rows(report:Ga4Report,file:ImportFile,response:Record<string,any>,date:string):ImportRow[]{
 const dh=response.dimensionHeaders?.map((h:any)=>h.name),mh=response.metricHeaders?.map((h:any)=>h.name);
 if(JSON.stringify(dh)!==JSON.stringify(report.dimensions)||JSON.stringify(mh)!==JSON.stringify(report.metrics))throw new HttpError(422,'Google 报表字段与请求不一致');
 if(response.rows!==undefined&&!Array.isArray(response.rows)||response.rows?.length>ga4PageSize)throw new HttpError(422,'Google 报表分页无效');
 return (response.rows||[]).map((raw:any)=>{
  if(raw.dimensionValues?.length!==report.dimensions.length||raw.metricValues?.length!==report.metrics.length)throw new HttpError(422,'Google 报表行不完整');
  const d:Record<string,string>={},m:Record<string,string>={};
  report.dimensions.forEach((k,i)=>{const v=raw.dimensionValues[i]?.value;if(typeof v!=='string'||v.length>8192)throw new HttpError(422,'Google 维度无效');d[k]=v;});
  report.metrics.forEach((k,i)=>m[k]=count(raw.metricValues[i]?.value,k==='userEngagementDuration'));
  if(d.date!==date.replaceAll('-',''))throw new HttpError(422,'Google 返回了所选日期之外的数据');
  const values:ImportRow={date,visitors:m.totalUsers!,visits:m.sessions??null,pageviews:m.screenPageViews??null,visit_duration:m.userEngagementDuration??null};
  if(m.sessions!==undefined){const bounces=BigInt(m.sessions)-BigInt(m.engagedSessions||m.sessions);if(bounces<0n)throw new HttpError(422,'GA4 参与会话数超过会话总数');values.bounces=bounces.toString();}
  switch(report.dataset){
   case 'imported_sources':{const source=missing(d.sessionSource);const names:Record<string,string>={google:'Google',bing:'Bing',duckduckgo:'DuckDuckGo',yahoo:'Yahoo',baidu:'Baidu'};Object.assign(values,{source:source==='(direct)'?'':source?names[source]||source:null,channel:missing(d.sessionDefaultChannelGroup),utm_medium:missing(d.sessionMedium),utm_campaign:missing(d.sessionCampaignName),utm_content:missing(d.sessionManualAdContent),utm_term:missing(d.sessionGoogleAdsKeyword)});break;}
   case 'imported_pages':Object.assign(values,{hostname:missing(d.hostName),page:missing(d.pagePath),total_time_on_page:m.userEngagementDuration,total_time_on_page_visits:m.sessions});break;
   case 'imported_entry_pages':Object.assign(values,{entry_page:missing(d.landingPage),entrances:m.sessions});break;
   case 'imported_custom_events':Object.assign(values,{name:d.eventName==='file_download'?'File Download':d.eventName==='click'?'Outbound Link: Click':d.eventName,link_url:missing(d.linkUrl),events:m.eventCount});break;
   case 'imported_locations':Object.assign(values,{country:missing(d.countryId),region:missing(d.region),city_name:missing(d.city)});break;
   case 'imported_devices':values.device=d.deviceCategory?d.deviceCategory[0]!.toUpperCase()+d.deviceCategory.slice(1):null;break;
   case 'imported_browsers':values.browser=({'User-Agent:Opera':'Opera','Mozilla Compatible Agent':'Mobile App','Android Webview':'Mobile App','Android Browser':'Mobile App','Safari (in-app)':'Mobile App','User-Agent: Mozilla':'Firefox'} as Record<string,string>)[d.browser!]||missing(d.browser);break;
   case 'imported_operating_systems':values.operating_system=d.operatingSystem==='Macintosh'?'macOS':missing(d.operatingSystem);values.operating_system_version=missing(d.operatingSystemVersion);break;
  }
  return normalizeRow(file,Object.fromEntries(file.columns.map(k=>[k,values[k]??null])));
 });
}
export function csvLine(values:(string|null)[]){return values.map(v=>v===null?'\\N':`"${v.replaceAll('"','""')}"`).join(',')+'\n';}
export type Ga4Quality={thresholded:boolean;sampled:boolean;otherRow:boolean;restricted:boolean;truncated:boolean;emptyReasons:string[];minimumSamplingRatio:number|null};
export const emptyGa4Quality=():Ga4Quality=>({thresholded:false,sampled:false,otherRow:false,restricted:false,truncated:false,emptyReasons:[],minimumSamplingRatio:null});
export function mergeGa4Quality(previous:Ga4Quality,meta:Record<string,any>={},timezone:string):Ga4Quality{
 if(meta.timeZone&&meta.timeZone!==timezone)throw new HttpError(409,'GA4 资源时区已改变，请重新创建导入');
 const samples=(meta.samplingMetadatas||[]).map((s:any)=>Number(s.samplesReadCount)/Number(s.samplingSpaceSize)).filter((n:number)=>Number.isFinite(n)&&n>=0&&n<=1);
 return {thresholded:previous.thresholded||!!meta.subjectToThresholding,sampled:previous.sampled||samples.some((n:number)=>n<1),otherRow:previous.otherRow||!!meta.dataLossFromOtherRow,restricted:previous.restricted||!!meta.schemaRestrictionResponse?.activeMetricRestrictions?.length,truncated:previous.truncated||!!meta.dataTruncationReasons?.length,emptyReasons:[...new Set([...previous.emptyReasons,...(typeof meta.emptyReason==='string'&&meta.emptyReason?[meta.emptyReason.slice(0,300)]:[])])].slice(0,10),minimumSamplingRatio:samples.length?Math.min(previous.minimumSamplingRatio??1,...samples):previous.minimumSamplingRatio};
}
