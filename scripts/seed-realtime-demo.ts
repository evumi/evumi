/** Explicit synthetic fixture for the local demo site; never other sites. */
import { ControlDatabase } from '@evumi/db';
import { IngestQueue } from '@evumi/queue';
import { createHash } from 'node:crypto';
import type { Receipt } from '@evumi/shared';
if(!process.argv.includes('--local-demo') || !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(process.env.APP_URL||''))throw new Error('Only the explicitly enabled localhost demo is supported');
const db=new ControlDatabase(process.env.SQLITE_PATH||'./data/control.sqlite');
const site=(db.resolveDomain('demo.evumi.test') || db.resolveDomain('demo.mizu.test'));if(!site)throw new Error('Demo site missing');
const now=Math.floor(Date.now()/60000)*60000;
const id=(s:string)=>createHash('sha256').update(`${site.id}:realtime-demo:${now}:${s}`).digest('hex');
const cities:[string,string,string,number,number][]=[['US','California','San Francisco',37.8,-122.4],['US','New York','New York',40.7,-74],['GB','England','London',51.5,-.1],['DE','Berlin','Berlin',52.5,13.4],['FR','Île-de-France','Paris',48.9,2.4],['CN','Shanghai','Shanghai',31.2,121.5],['JP','Tokyo','Tokyo',35.7,139.7],['SG','Singapore','Singapore',1.4,103.8],['BR','São Paulo','São Paulo',-23.6,-46.6],['AU','New South Wales','Sydney',-33.9,151.2],['IN','Karnataka','Bengaluru',13,77.6],['CA','Ontario','Toronto',43.7,-79.4]];
const sources=['Google','','GitHub','ChatGPT','Bing','Newsletter','X','DuckDuckGo'];
const pages=['/','/pricing','/docs','/blog/duckdb-for-analytics','/features/funnels','/integrations'];
const events:Receipt[]=[];
for(let i=0;i<96;i++){
 const [country,region,city,latitude,longitude]=cities[i%cities.length]!;
 const visitor=id(`visitor:${i}`),source=sources[i%sources.length]!,start=now-(i*17331)%1500000-120000;
 for(let step=0;step<1+i%5;step++)events.push({id:id(`event:${i}:${step}`),teamId:site.teamId,siteId:site.id,receivedAt:start+step*21000,sequence:'0',visitorId:visitor,previousVisitorId:visitor,hostname:site.domain,pathname:pages[(i+step)%pages.length]!,name:step===3?'Signup':'pageview',props:{demo:'true',dataset:'realtime-demo',plan:i%3?'free':'pro'},interactive:true,referrer:'',source,utmSource:source==='Newsletter'?'newsletter':'',utmMedium:source==='Newsletter'?'email':'',utmCampaign:'',utmContent:'',utmTerm:'',trackerVersion:32,scrollDepth:null,engagementTime:0,revenue:null,browser:['Chrome','Safari','Firefox','Edge'][i%4]!,os:['Windows','iOS','Linux','Android','macOS'][i%5]!,device:i%3?'Desktop':'Mobile',country,region,city,latitude,longitude});
}
events.sort((a,b)=>a.receivedAt-b.receivedAt);
const counter=db.sqlite.query<{value:number},[number]>("UPDATE counters SET value=value+? WHERE name='ingress' RETURNING value").get(events.length)!.value;
events.forEach((e,i)=>e.sequence=String(counter-events.length+i+1));
const queue=new IngestQueue(process.env.REDIS_URL||'redis://localhost:6379/0');
try{for(let i=0;i<events.length;i+=64)await queue.enqueue(events.slice(i,i+64));console.log(JSON.stringify({site:site.domain,synthetic:true,sessions:96,events:events.length}));}finally{await queue.close();db.close();}
