import { expect, test } from 'bun:test';
import { build } from 'esbuild';
import { runInNewContext } from 'node:vm';

async function fixture({ scripts = [] as { src: string; api?: string }[] } = {}) {
  // Replace only the bundled upstream capture; runtime, queue and URL logic stay real.
  const output = await build({ entryPoints:[import.meta.dir+'/core.ts'], bundle:true, write:false, format:'iife', globalName:'sdk',
    plugins:[{ name:'upstream', setup(b) {
      b.onResolve({filter:/^\.\/upstream\.js$/}, () => ({path:'upstream', namespace:'fake'}));
      b.onLoad({filter:/.*/, namespace:'fake'}, () => ({contents:'export const upstream = () => globalThis.upstream()', loader:'js'}));
    } }] });
  const events: {name:string;url:string}[] = [], errors: Error[] = [];
  let evaluations=0, initializations=0, initOptions: any, transform: (payload: any) => any;
  const instance = {
    init(options: any) { initializations++; initOptions=options; transform=options.transformRequest; },
    track(name: string, options: any) {
      events.push({name,url:transform({u:'https://site.test/'}).u});
      options.callback({status:202});
    },
  };
  const context: any = { URL, URLSearchParams, console, location:new URL('https://site.test/'), document:{querySelectorAll:()=>scripts.map(script=>({src:script.src,getAttribute:(name:string)=>name==='data-api'?script.api??null:null}))},
    setTimeout(){ return 1; }, clearTimeout(){},
    upstream: () => { evaluations++; return instance; },
  };
  context.window=context;
  runInNewContext(output.outputFiles[0]!.text,context);
  const tracker=context.sdk.createTracker({domain:'site.test',apiHost:'https://collector.test',onError:(error:Error)=>errors.push(error)});
  return {tracker,events,errors,evaluations:()=>evaluations,initializations:()=>initializations,initOptions:()=>initOptions};
}

test('upstream evaluates on first dispatch and queued events keep their URLs and order', async()=>{
  const f=await fixture();
  expect(f.evaluations()).toBe(0);
  const results=await Promise.all([
    f.tracker.pageview({url:'https://site.test/first'}),
    f.tracker.pageview({url:'https://site.test/second'}),
    f.tracker.track('Signup'),
  ]);
  expect(results.map(r=>r.status)).toEqual(['sent','sent','sent']);
  expect(f.events.map(e=>[e.name,e.url])).toEqual([
    ['pageview','https://site.test/first'],['pageview','https://site.test/second'],['Signup','https://site.test/second'],
  ]);
  expect((await f.tracker.pageview({url:'https://site.test/second'})).status).toBe('skipped');
  expect(f.evaluations()).toBe(1);
  expect(f.initializations()).toBe(1);
  expect(f.errors).toHaveLength(0);
});

test('Plausible scripts may share the page; an Evumi script reporting to the same server is refused', async()=>{
  const shared=await fixture({scripts:[{src:'https://plausible.io/js/script.js'}]});
  expect((await shared.tracker.pageview()).status).toBe('sent');
  expect(shared.initOptions().bindToWindow).toBe(false);
  for(const script of [{src:'https://collector.test/js/script.js'},{src:'/js/script.js',api:'https://collector.test/api/event'}]){
    const duplicate=await fixture({scripts:[script]});
    expect((await duplicate.tracker.pageview()).status).toBe('error');
    expect(duplicate.errors[0]!.message).toContain('double counting');
  }
});
