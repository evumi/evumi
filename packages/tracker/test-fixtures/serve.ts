// Local-only browser verification fixture. Uses the explicitly authorized demo site.
import { build } from 'esbuild';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
const out = join(import.meta.dir,'../../../../../work/tracker-fixtures');
await mkdir(out,{recursive:true});
await build({ entryPoints: ['react','tanstack','vue'].map(name=>join(import.meta.dir,name+(name==='vue'?'.ts':'.tsx'))), outdir:out,bundle:true,splitting:true,format:'esm',platform:'browser',jsx:'automatic',define:{'process.env.NODE_ENV':'"development"'},nodePaths:[join(import.meta.dir,'../../../apps/web/node_modules'),join(import.meta.dir,'../../../packages/tracker/node_modules')] });
Bun.serve({ hostname:'127.0.0.1',port:18088,fetch(req){
 const path=new URL(req.url).pathname;
 if(path.endsWith('.js'))return new Response(Bun.file(join(out,path.split('/').pop()!)),{headers:{'Content-Type':'text/javascript'}});
 const name=path.includes('tanstack')?'tanstack':path.includes('vue')?'vue':'react';
 return new Response(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><title>Evumi SDK fixture</title><div id="root"></div><script type="module" src="/${name}.js"></script>`,{headers:{'Content-Type':'text/html'}});
}});
console.log('SDK fixtures on http://localhost:18088/sdk-react/users/1 (also sdk-tanstack and sdk-vue)');
