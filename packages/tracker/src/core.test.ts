import { expect, test } from 'bun:test';
import { build } from 'esbuild';
import { runInNewContext } from 'node:vm';

async function fixture() {
  // Replace only the bundled upstream capture; runtime, queue and URL logic stay real.
  const output = await build({ entryPoints:[import.meta.dir+'/core.ts'], bundle:true, write:false, format:'iife', globalName:'sdk',
    plugins:[{ name:'upstream', setup(b) {
      b.onResolve({filter:/^\.\/upstream\.js$/}, () => ({path:'upstream', namespace:'fake'}));
      b.onLoad({filter:/.*/, namespace:'fake'}, () => ({contents:'export const upstream = () => globalThis.upstream()', loader:'js'}));
    } }] });
  const events: {name:string;url:string}[] = [], errors: Error[] = [];
  let evaluations=0, initializations=0, transform: (payload: any) => any;
  const instance = {
    init(options: any) { initializations++; transform=options.transformRequest; },
    track(name: string, options: any) {
      events.push({name,url:transform({u:'https://site.test/'}).u});
      options.callback({status:202});
    },
  };
  const context: any = { URL, URLSearchParams, console, location:new URL('https://site.test/'), document:{querySelector:()=>null},
    setTimeout(){ return 1; }, clearTimeout(){},
    upstream: () => { evaluations++; return instance; },
  };
  context.window=context;
  runInNewContext(output.outputFiles[0]!.text,context);
  const tracker=context.sdk.createTracker({domain:'site.test',apiHost:'https://collector.test',onError:(error:Error)=>errors.push(error)});
  return {tracker,events,errors,evaluations:()=>evaluations,initializations:()=>initializations};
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
