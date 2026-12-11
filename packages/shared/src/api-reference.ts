import { statsMetrics, statsDimensions } from './stats';
import { addDashboardSpecification } from './dashboard-api-reference';
export { dashboardReportEndpoints } from './dashboard-api-reference';
export const apiEndpoints = [
  ['POST','/api/v2/query','Stats / Sites','Query analytics'],
  ['GET','/api/v1/stats/realtime/visitors','Stats / Sites','Realtime visitors'],
  ['GET','/api/v1/stats/aggregate','Stats / Sites','Aggregate metrics'],
  ['GET','/api/v1/stats/timeseries','Stats / Sites','Time series'],
  ['GET','/api/v1/stats/breakdown','Stats / Sites','Dimension breakdown'],
  ['GET','/api/v1/sites','Stats / Sites','List authorized sites'],
  ['POST','/api/v1/sites','Sites · Team-wide','Create site'],
  ['GET','/api/v1/sites/teams','Stats / Sites','List key team'],
  ['GET','/api/v1/sites/{site_id}','Stats / Sites','Get site'],
  ['PUT','/api/v1/sites/{site_id}','Sites','Update site'],
  ['GET','/api/v1/sites/goals','Stats / Sites','List goals'],
  ['PUT','/api/v1/sites/goals','Sites','Create goal idempotently'],
  ['DELETE','/api/v1/sites/goals/{goal_id}','Sites · Owner','Delete goal'],
  ['GET','/api/v1/sites/custom-props','Stats / Sites','List properties'],
  ['PUT','/api/v1/sites/custom-props','Sites','Enable property'],
  ['DELETE','/api/v1/sites/custom-props/{property}','Sites · Owner','Hide property, retain historical values'],
  ['GET','/api/v1/sites/guests','Stats / Sites','List accepted site guests'],
  ['GET','/api/v1/sites/annotations','Stats / Sites','List chart annotations'],
  ['POST','/api/v1/sites/annotations','Sites','Add a chart annotation'],
  ['PUT','/api/v1/sites/annotations/{annotation_id}','Sites','Update a chart annotation'],
  ['DELETE','/api/v1/sites/annotations/{annotation_id}','Sites','Delete a chart annotation'],
  ['POST','/api/v1/crawls','Crawler ingest key','Meter AI crawler requests from a server or edge log'],
] as const;
export const apiErrors = [
  ['400','Invalid parameters or JSON. Check metrics, dimensions, and filters.'],
  ['401','Missing, expired, or revoked key, or the creator no longer has access.'],
  ['403','The key type or member role does not permit this operation.'],
  ['404','Site not found or outside the key scope.'],
  ['409','Resource conflict or capacity limit reached.'],
  ['422','Unsupported configuration, such as tracker_script_configuration.'],
  ['429','Rate limited. Retry after Retry-After seconds.'],
  ['502 / 503','Analytics service temporarily unavailable. Retry with backoff.'],
] as const;
export function statsExamples(site:string) {return [
  {name:'Today overview',body:{site_id:site,metrics:['visitors','visits','pageviews'],date_range:'day'}},
  {name:'Countries',body:{site_id:site,metrics:['visitors','pageviews'],date_range:'7d',dimensions:['visit:country'],include:{imports:true,total_rows:true},pagination:{limit:50,offset:0}}},
  {name:'App, OS and version',body:{site_id:site,metrics:['visitors'],date_range:'day',dimensions:['visit:browser','visit:browser_version','visit:os'],pagination:{limit:100,offset:0}}},
  {name:'Events and properties',body:{site_id:site,metrics:['events','visitors'],date_range:'day',dimensions:['event:name','event:props:plan'],filters:[['is','event:name',['Signup']]],pagination:{limit:100,offset:0}}},
  {name:'Hourly trend',body:{site_id:site,metrics:['visitors','pageviews'],date_range:'day',dimensions:['time:hour'],include:{time_labels:true},order_by:[['time:hour','asc']]}},
];}
/** Data APIs only: session management and token issuance are deliberately excluded. */
export function apiSpecification(version:string) {
  const queryParam=(name:string,required=false,description='')=>({in:'query',name,required,description,schema:{type:'string'}});
  const paths:Record<string,any>={};
  for(const [method,path,scope,summary] of apiEndpoints) {
    const parameters:any[]=[];
    for(const match of path.matchAll(/\{([^}]+)\}/g))parameters.push({in:'path',name:match[1],required:true,schema:{type:'string'},description:match[1]==='site_id'?'URL-encoded site domain':'URL-encoded resource identifier'});
    if(path.includes('/stats/'))parameters.push(queryParam('site_id',true,'Site domain'));
    const annotations=path.startsWith('/api/v1/sites/annotations');
    if(['/api/v1/sites/goals','/api/v1/sites/custom-props','/api/v1/sites/guests','/api/v1/sites/annotations'].includes(path)&&method==='GET'||method==='DELETE')parameters.push(queryParam('site_id',true,'Site domain'));
    if(annotations&&method==='GET')parameters.push({in:'query',name:'start',schema:{type:'integer',minimum:0},description:'Inclusive UTC epoch milliseconds'},{in:'query',name:'end',schema:{type:'integer',minimum:1},description:'Exclusive UTC epoch milliseconds'},{in:'query',name:'limit',schema:{type:'integer',minimum:1,maximum:1000,default:100},description:'Newest first. A site keeps at most 1000 annotations, so limit=1000 returns all of them; meta.has_more reports truncation.'});
    else if(method==='GET'&&path.startsWith('/api/v1/sites')&&!path.includes('{'))parameters.push({in:'query',name:'limit',schema:{type:'integer',minimum:1,maximum:100,default:100}},queryParam('after',false,'Use meta.after from the response. Do not combine with before.'),queryParam('before',false,'Use meta.before from the response. Do not combine with after.'));
    if(path.includes('/stats/')&&!path.endsWith('/visitors'))parameters.push(queryParam('period',false,'day/7d/30d/month/6mo/12mo/custom'),queryParam('date',false,'YYYY-MM-DD; for custom use start_date,end_date'),queryParam('metrics',false,'Comma-separated metrics; defaults to visitors'),queryParam('filters',false,'v1 filter syntax, for example visit:country==CN'),queryParam('with_imported',false,'true includes compatible imported history'));
    if(path.endsWith('/breakdown'))parameters.push(queryParam('property',true,'For example, visit:browser'),queryParam('limit'),queryParam('page'));
    if(path.endsWith('/timeseries'))parameters.push(queryParam('interval',false,'hour/date/month'));
    const op:any={operationId:method.toLowerCase()+path.replace(/[^a-zA-Z0-9]+/g,'_'),tags:[path==='/api/v1/crawls'?['Crawlers']:path.includes('/stats/')||path.includes('/v2/')?['Statistics']:['Sites']].flat(),summary,description:`Permission: ${scope}. Up to 600 requests per key per hour.`,security:[{bearerAuth:[]}],parameters,responses:{'200':{description:'Success. v2 array order matches the requested metrics and dimensions.'},'400':{description:'Invalid parameters'},'401':{description:'Invalid API key'},'403':{description:'Insufficient permission'},'404':{description:'Site outside authorized scope'},'429':{description:'Too many requests',headers:{'Retry-After':{schema:{type:'integer'},description:'Seconds to wait before retrying'}}}}};
    if(path==='/api/v2/query') {
      op.responses['200'].content={
        'application/json': {
          schema: {
            type:'object', required:['results','query','meta'],
            properties: {
              results: {type:'array', items: {
                type:'object', required:['dimensions','metrics'],
                properties: {
                  dimensions:{type:'array',items:{type:['string','number','null']}},
                  metrics:{type:'array',items:{type:['number','null']}}
                }
              }},
              query:{type:'object',description:'Normalized query, including requested metrics and dimensions'},
              meta:{type:'object',description:'Coverage, imported-history warnings, pagination and optional time labels'}
            }
          },
          example:{results:[{dimensions:[],metrics:[12,15,28]}],query:{site_id:'example.com',metrics:['visitors','visits','pageviews'],date_range:'day',dimensions:[]},meta:{}}
        }
      };
    }
    if(path==='/api/v1/crawls') {
      delete op.responses['200'];
      op.description='Permission: crawler ingest key (create one under API keys; it can do nothing else). Up to 600 requests per key per hour. Records are classified server side against the curated AI crawler rules; other User-Agents are ignored and never become visits. The path is stored without its query string or fragment. A client address is optional, used only in memory to check the operator\'s published ranges (verified or claimed), and never stored. Replaying a batch_id is safe: record identities derive from it, so a retry after a 503 cannot double count.';
      op.responses['202']={description:'Queued. Counts are for this request; ignored covers non-AI User-Agents, unusable records and records older than 30 days.',content:{'application/json':{schema:{type:'object',required:['batch_id','received','accepted','ignored'],properties:{batch_id:{type:'string'},received:{type:'integer'},accepted:{type:'integer'},ignored:{type:'integer'}}},example:{batch_id:'2026-12-11T10:00:00Z-web-1',received:2,accepted:1,ignored:1}}}};
      op.responses['413']={description:'Body larger than 512 KiB.'};
      op.responses['503']={description:'The bot buffer is busy or paused. Retry the same batch after Retry-After seconds.'};
    }
    if(method==='POST'||method==='PUT') {
      let schema:any;
      if(path==='/api/v2/query')schema={$ref:'#/components/schemas/StatsQuery'};
      else if(path==='/api/v1/crawls')schema={type:'object',required:['batch_id','site_id','records'],additionalProperties:false,properties:{batch_id:{type:'string',minLength:8,maxLength:100,pattern:'^[A-Za-z0-9._:-]+$',description:'Your unique id for this batch; reuse it when retrying.'},site_id:{type:'string',description:'Site domain'},records:{type:'array',minItems:1,maxItems:250,items:{type:'object',required:['timestamp','path','status','user_agent'],properties:{timestamp:{oneOf:[{type:'integer',description:'UTC epoch milliseconds'},{type:'string',format:'date-time'}]},path:{type:'string',maxLength:2000,description:'Request path. A query string or fragment is dropped.'},status:{type:'integer',minimum:100,maximum:599},bytes:{type:'integer',minimum:0,description:'Response size, optional'},user_agent:{type:'string',maxLength:1024},ip:{type:'string',description:'Optional client address, used in memory to verify the crawler and never stored'}}}}},example:{batch_id:'2026-12-11T10:00:00Z-web-1',site_id:'example.com',records:[{timestamp:'2026-12-11T10:00:00Z',path:'/pricing?ref=x',status:200,bytes:5120,user_agent:'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; GPTBot/1.2; +https://openai.com/gptbot)',ip:'20.125.66.80'}]}};
      else if(annotations)schema={type:'object',properties:{site_id:{type:'string',description:'Site domain'},text:{type:'string',minLength:1,maxLength:200,description:'Plain text on one line, trimmed. Shown escaped.'},timestamp:{oneOf:[{type:'integer',description:'UTC epoch milliseconds'},{type:'string',format:'date-time',description:'ISO 8601 with Z or an offset'}],description:method==='POST'?'Defaults to now. Between 2000 and one year from now.':'Between 2000 and one year from now.'}},required:method==='POST'?['site_id','text']:['site_id'],additionalProperties:false};
      else {const props:any=path.endsWith('/goals')?{site_id:{type:'string'},goal_type:{enum:['event','page']},event_name:{type:'string'},page_path:{type:'string'},display_name:{type:'string'},custom_props:{type:'object',additionalProperties:{type:'string'}}}:path.endsWith('/custom-props')?{site_id:{type:'string'},property:{type:'string'}}:{domain:{type:'string'},timezone:{type:'string',example:'Asia/Shanghai'}};schema={type:'object',properties:props,required:path.endsWith('/goals')?['site_id','goal_type']:path.endsWith('/custom-props')?['site_id','property']:method==='POST'?['domain']:[],additionalProperties:false};}
      op.requestBody={required:true,content:{'application/json':{schema,...(path==='/api/v2/query'?{examples:Object.fromEntries(statsExamples('example.com').map((v,i)=>[v.name.toLowerCase().replace(/[^a-z0-9]+/g,"_"),{summary:v.name,value:v.body}]))}:{})}}};
    }
    (paths[path]||={})[method.toLowerCase()]=op;
  }
  return addDashboardSpecification({openapi:'3.1.0',info:{title:'Evumi Stats & Sites API',version,description:'Team-scoped Bearer API for server-side scripts. MCP uses separate OAuth authorization. This reference documents implemented endpoints and does not promise complete Plausible compatibility.'},servers:[{url:'/'}],paths,components:{securitySchemes:{bearerAuth:{type:'http',scheme:'bearer',description:'Authorization: Bearer evumi_…'}},schemas:{StatsQuery:{type:'object',required:['site_id','metrics','date_range'],properties:{site_id:{type:'string',description:'Site domain, not a teamId or site UUID'},metrics:{type:'array',minItems:1,uniqueItems:true,items:{enum:statsMetrics},description:'Revenue metrics currently return null. Time on page is also null when unavailable.'},date_range:{oneOf:[{enum:['day','24h','7d','28d','30d','91d','month','6mo','12mo','year','all']},{type:'array',items:{type:'string'},minItems:2,maxItems:2}],description:'Uses the site timezone. day is today so far; 7d and similar ranges exclude today. Custom date ranges include both endpoints.'},dimensions:{type:'array',maxItems:9,items:{anyOf:[{enum:statsDimensions},{type:'string',pattern:'^event:props:.+'}]}},filters:{type:'array',items:{type:'array'},description:'Leaf: [is|is_not|contains|contains_not|matches|matches_not, dimension, [values]]. and/or take a child-node array; not/has_done/has_not_done take one node. Maximum 100 nodes and 8 levels. A top-level ["is","segment",[segmentId]] applies a saved segment: a site segment, or a personal segment of the key creator. Its stored dashboard filters are translated to Stats filters; a segment goal whose name another goal shares returns 400.'},order_by:{type:'array',items:{type:'array',prefixItems:[{type:'string'},{enum:['asc','desc']}],minItems:2,maxItems:2}},include:{type:'object',properties:{imports:{type:'boolean',default:false},time_labels:{type:'boolean'},total_rows:{type:'boolean'}},additionalProperties:false},pagination:{type:'object',properties:{limit:{type:'integer',minimum:1,maximum:10000,default:10000},offset:{type:'integer',minimum:0,maximum:1000000,default:0}},additionalProperties:false}}}}}});
}
