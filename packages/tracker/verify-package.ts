import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createHash} from 'node:crypto';
import metadata from './package.json';

const archive=join(import.meta.dir,'../tracker-assets/public',`evumi-tracker-${metadata.version}.tgz`);
const run=async(args:string[],cwd?:string)=>{
  const process=Bun.spawn(args,{cwd,stdout:'pipe',stderr:'pipe'});
  const [out,error,code]=await Promise.all([new Response(process.stdout).text(),new Response(process.stderr).text(),process.exited]);
  if(code)throw new Error(error||`Command failed: ${args[0]}`);
  return out;
};
const names=(await run(['tar','-tzf',archive])).trim().split('\n');
for(const name of names){
  if(!/^package\/(?:dist\/[A-Za-z0-9_./-]+|react-native\/package\.json|package\.json|README(?:\.zh-CN)?\.md|LICENSE|THIRD_PARTY_NOTICES\.md)$/.test(name)||name.split('/').includes('..'))throw new Error(`Unexpected package file: ${name}`);
}
const directory=await mkdtemp(join(tmpdir(),'evumi-package-'));
try{
  await run(['tar','-xzf',archive,'-C',directory]);
  const packed=JSON.parse(await readFile(join(directory,'package/package.json'),'utf8'));
  if(packed.name!=='@evumi/tracker'||packed.version!==metadata.version||packed.publishConfig!==undefined)throw new Error('Invalid package publication metadata');
  for(const entry of Object.values(packed.exports) as {types:string;import:string}[]){
    await readFile(join(directory,'package',entry.types));
    await readFile(join(directory,'package',entry.import));
  }
  await writeFile(join(directory,'smoke.mjs'),`import {createTracker} from './package/dist/index.js';\nimport {createElectronTracker} from './package/dist/electron.js';\nimport {captureWebVitals} from './package/dist/vitals.js';\nimport {captureErrors} from './package/dist/errors.js';\nimport {createServerTracker} from './package/dist/server.js';\nfor(const tracker of [createTracker({domain:'example.com',apiHost:'https://stats.example.com',webVitals:true,errors:{auto:true}}),createElectronTracker({domain:'example.com',apiHost:'https://stats.example.com',webVitals:true,errors:{auto:true}})]){const result=await tracker.pageview();if(result.status!=='skipped')throw new Error('SSR must skip');const stop=captureWebVitals(tracker);stop();captureErrors(tracker)();if((await tracker.captureException(new Error('x'))).status!=='skipped')throw new Error('SSR must skip errors');}\nconst server=createServerTracker({domain:'example.com',apiHost:'https://stats.example.com/_proxy',fetch:async()=>new Response(null,{status:202})});const sent=await server.pageview({url:'https://example.com/',userAgent:'Mozilla/5.0'});if(sent.status!=='sent'||sent.httpStatus!==202)throw new Error('Server SDK smoke failed');\n`);
  await run([process.execPath,join(directory,'smoke.mjs')]);
  // Metro before 0.82 ignores the exports map by default and resolves @evumi/tracker/react-native as a directory.
  const directoryEntry=JSON.parse(await readFile(join(directory,'package/react-native/package.json'),'utf8'));
  for(const field of ['main','module','types'])await readFile(join(directory,'package/react-native',directoryEntry[field]));
  if(join('react-native',directoryEntry.main)!==packed.exports['./react-native'].import.slice(2)||join('react-native',directoryEntry.types)!==packed.exports['./react-native'].types.slice(2))throw new Error('react-native directory entry differs from the exports map');
  // The mobile entry must stay free of the browser tracker: a React Native bundle has no DOM.
  for(const file of ['react-native.js','mobile.js','delivery.js']){
    const source=await readFile(join(directory,'package/dist',file),'utf8');
    if(/upstream\.js|core\.js|browser-identity\.js/.test(source)||/\b(?:document|window|sessionStorage|localStorage|indexedDB)\b/.test(source))throw new Error(`Browser-only code in mobile entry: ${file}`);
  }
  // react-native itself is the application's; the platform-neutral core runs anywhere.
  await writeFile(join(directory,'mobile.mjs'),`import {createMobileTrackerRuntime,mobileUserAgent} from './package/dist/mobile.js';\nconst sent=[];\nconst tracker=createMobileTrackerRuntime({domain:'example.com',apiHost:'https://stats.example.com/_proxy',appVersion:'1.2.3'},{userAgent:mobileUserAgent({os:'ios',osVersion:'17.4'},'1.2.3'),fetch:async(url,init)=>{sent.push({url,init});return new Response(null,{status:202});},now:()=>Date.now(),monotonic:()=>performance.now(),random:()=>Math.random(),later:(fn,ms)=>setTimeout(fn,ms),cancel:timer=>clearTimeout(timer),isActive:()=>true,onActiveChange:()=>()=>{}});\nconst result=await tracker.trackScreen('/users/1',{routeTemplate:'/users/[id]'});\nconst body=JSON.parse(sent[0].init.body);\nif(result.status!=='sent'||sent[0].url!=='https://stats.example.com/_proxy/api/event'||body.u!=='app://example.com/users/:id'||sent[0].init.headers['User-Agent']!=='EvumiApp/1.2.3 (iPhone; iOS 17.4; Mobile)'||!/^[0-9a-f-]{36}$/.test(body.evumi_event_id))throw new Error('Mobile SDK smoke failed');\ntracker.destroy();\n`);
  await run([process.execPath,join(directory,'mobile.mjs')]);
  const digest=createHash('sha256').update(await readFile(archive)).digest('hex');
  await writeFile(archive+'.sha256',`${digest}  evumi-tracker-${metadata.version}.tgz\n`);
  console.log(`Verified ${metadata.name}@${metadata.version}: ${names.length} files, exports, SSR and SHA-256`);
}finally{await rm(directory,{recursive:true,force:true});}
