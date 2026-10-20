import { expect, test } from 'bun:test';
import { build } from 'esbuild';
import { runInNewContext } from 'node:vm';

async function fixture({ hidden = false, scripts = [] as { src: string; api?: string }[] } = {}) {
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
  const listeners = (target: Record<string, ((event: any) => void)[]>) => ({
    addEventListener(type: string, listener: (event: any) => void) { (target[type] ??= []).push(listener); },
    removeEventListener(type: string, listener: (event: any) => void) { target[type] = (target[type] ?? []).filter(l => l !== listener); },
  });
  const documentListeners: Record<string, ((event: any) => void)[]> = {}, windowListeners: Record<string, ((event: any) => void)[]> = {};
  const document: any = { visibilityState: hidden ? 'hidden' : 'visible', ...listeners(documentListeners),
    querySelectorAll: () => scripts.map(script => ({ src: script.src, getAttribute: (name: string) => name === 'data-api' ? script.api ?? null : null })) };
  const context: any = { URL, URLSearchParams, console, location:new URL('https://site.test/'), document, ...listeners(windowListeners),
    setTimeout(){ return 1; }, clearTimeout(){},
    upstream: () => { evaluations++; return instance; },
  };
  context.window=context;
  const emit = (target: Record<string, ((event: any) => void)[]>, type: string, event: any = {}) => { for (const listener of target[type] ?? []) listener(event); };
  runInNewContext(output.outputFiles[0]!.text,context);
  const tracker=context.sdk.createTracker({domain:'site.test',apiHost:'https://collector.test',onError:(error:Error)=>errors.push(error)});
  return {tracker,events,errors,evaluations:()=>evaluations,initializations:()=>initializations,initOptions:()=>initOptions,
    show(){ document.visibilityState='visible'; emit(documentListeners,'visibilitychange'); },
    restore(){ emit(windowListeners,'pageshow',{persisted:true}); }};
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

test('like Plausible SPA autocapture, only pathname changes are pageviews', async()=>{
  const f=await fixture();
  const statuses:string[]=[];
  for(const url of ['/a','/a?page=2','/a#section','/b','/a']) statuses.push((await f.tracker.pageview({url})).status);
  expect(statuses).toEqual(['sent','skipped','skipped','sent','sent']);
  expect(f.events.map(e=>new URL(e.url).pathname)).toEqual(['/a','/b','/a']);
});

test('the first pageview of a hidden or prerendered page waits until the page is shown', async()=>{
  const f=await fixture({hidden:true});
  let settled=false;
  const first=f.tracker.pageview({url:'/landing'}).then((result:{status:string})=>{settled=true;return result;});
  await new Promise(resolve=>setTimeout(resolve,5));
  expect(settled).toBe(false);
  expect(f.events).toHaveLength(0);
  f.show();
  expect((await first).status).toBe('sent');
  expect(f.events.map(e=>e.url)).toEqual(['https://site.test/landing']);
});

test('a back/forward cache restore sends the restored pageview again', async()=>{
  const f=await fixture();
  await f.tracker.pageview({url:'/article',props:{section:'news'}});
  f.restore();
  await new Promise(resolve=>setTimeout(resolve,5));
  expect(f.events.map(e=>[e.name,e.url])).toEqual([['pageview','https://site.test/article'],['pageview','https://site.test/article']]);
  expect((await f.tracker.pageview({url:'/article'})).status).toBe('skipped');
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
