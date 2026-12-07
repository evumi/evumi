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
  if(!/^package\/(?:dist\/[A-Za-z0-9_./-]+|package\.json|README(?:\.zh-CN)?\.md|LICENSE|THIRD_PARTY_NOTICES\.md)$/.test(name)||name.split('/').includes('..'))throw new Error(`Unexpected package file: ${name}`);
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
  await writeFile(join(directory,'smoke.mjs'),`import {createTracker} from './package/dist/index.js';\nimport {createElectronTracker} from './package/dist/electron.js';\nimport {captureWebVitals} from './package/dist/vitals.js';\nimport {createServerTracker} from './package/dist/server.js';\nfor(const tracker of [createTracker({domain:'example.com',apiHost:'https://stats.example.com'}),createElectronTracker({domain:'example.com',apiHost:'https://stats.example.com'})]){const result=await tracker.pageview();if(result.status!=='skipped')throw new Error('SSR must skip');const stop=captureWebVitals(tracker);stop();}\nconst server=createServerTracker({domain:'example.com',apiHost:'https://stats.example.com/_proxy',fetch:async()=>new Response(null,{status:202})});const sent=await server.pageview({url:'https://example.com/',userAgent:'Mozilla/5.0'});if(sent.status!=='sent'||sent.httpStatus!==202)throw new Error('Server SDK smoke failed');\n`);
  await run([process.execPath,join(directory,'smoke.mjs')]);
  const digest=createHash('sha256').update(await readFile(archive)).digest('hex');
  await writeFile(archive+'.sha256',`${digest}  evumi-tracker-${metadata.version}.tgz\n`);
  console.log(`Verified ${metadata.name}@${metadata.version}: ${names.length} files, exports, SSR and SHA-256`);
}finally{await rm(directory,{recursive:true,force:true});}
