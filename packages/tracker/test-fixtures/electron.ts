// Renderer acceptance fixture; bundled against the actual built SDK.
import { createElectronTracker, installElectronHashRouter } from '../dist/electron.js';
import type { TrackResult } from '../dist/index.js';
const endpoint = document.querySelector<HTMLMetaElement>('meta[name="collector"]')!.content;
const assert = (value:unknown,message:string) => { if(!value)throw new Error(message); };
const delay = (ms:number) => new Promise(resolve=>setTimeout(resolve,ms));
async function run(){
 assert(typeof (globalThis as any).require==='undefined','Node integration must be disabled');
 assert(typeof (globalThis as any).process==='undefined','Renderer must not expose Node process');
 const tracker=createElectronTracker({domain:'desktop.test',apiHost:endpoint,routePatterns:['/projects/:id']});
 assert((await tracker.track('Startup')).status==='sent','Custom event before pageview');
 assert((await tracker.pageview()).status==='sent','Initial pageview');
 assert((await tracker.pageview()).status==='skipped','Initial duplicate');
 assert((await tracker.pageview({url:'/projects/42'})).status==='sent','First dynamic page');
 assert((await tracker.pageview({url:'/projects/43'})).status==='sent','Second dynamic page');
 assert((await tracker.pageview({url:'/projects/43'})).status==='skipped','Repeated dynamic page');
 const navigations:Promise<TrackResult>[]=[];
 location.hash='/projects/44?email=private&utm_source=desktop';
 await delay(30);
 const stop=installElectronHashRouter({...tracker,pageview:options=>{const result=tracker.pageview(options);navigations.push(result);return result;}});
 await Promise.all(navigations);
 location.hash='/projects/45';
 for(let i=0;navigations.length<2&&i<100;i++)await delay(20);
 assert(navigations.length===2,'Hash router observes one navigation');
 assert((await navigations[1])?.status==='sent','Hash navigation sent');
 stop(); location.hash='/projects/46';await delay(70);
 assert(navigations.length===2,'Hash listener removed');
 assert((await tracker.track('Project created',{props:{plan:'pro'}})).status==='sent','Custom event after navigation');
 // Exercise an actual background engagement dispatch, using the last mapped page.
 window.dispatchEvent(new Event('blur'));
 await delay(70);
 return {ok:true,nodeIntegration:false};
}
run().then(result=>fetch(`${endpoint}/result`,{method:'POST',headers:{'Content-Type':'text/plain'},body:JSON.stringify(result)})).catch(error=>fetch(`${endpoint}/result`,{method:'POST',body:JSON.stringify({ok:false,error:String(error)})}));
