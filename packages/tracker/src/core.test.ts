import { expect, test } from 'bun:test';
import { build } from 'esbuild';
import { runInNewContext } from 'node:vm';

async function fixture(failures: number) {
  // Inject only the module-loader boundary, leaving runtime/queue/URL logic intact.
  const source = (await Bun.file(import.meta.dir + '/core.ts').text())
    .replace('() => import("./upstream.js")', '() => globalThis.loadChunk()');
  const output = await build({ stdin: {contents:source,loader:'ts',resolveDir:import.meta.dir}, bundle:true,write:false,format:'iife',globalName:'sdk' });
  const events: {name:string;url:string}[] = [], errors: Error[] = [];
  let loads=0, initializations=0, transform: (payload: any) => any;
  const upstream = {
    init(options: any) { initializations++; transform=options.transformRequest; },
    track(name: string, options: any) {
      events.push({name,url:transform({u:'https://site.test/'}).u});
      options.callback({status:202});
    },
  };
  const context: any = { URL, URLSearchParams, console, location:new URL('https://site.test/'),document:{querySelector:()=>null},
    setTimeout(fn:()=>void,ms:number) { if(ms < 310000) queueMicrotask(fn); return 1; }, clearTimeout(){},
    loadChunk: async () => { if(++loads <= failures) throw Error('ChunkLoadError'); return upstream; },
  };
  context.window=context;
  runInNewContext(output.outputFiles[0]!.text,context);
  const tracker=context.sdk.createTracker({domain:'site.test',apiHost:'https://collector.test',onError:(error:Error)=>errors.push(error)});
  return {tracker,events,errors,loads:()=>loads,initializations:()=>initializations};
}

test('temporary chunk failure retries the original queued pageview and preserves later URLs', async()=>{
  const f=await fixture(1);
  const results=await Promise.all([
    f.tracker.pageview({url:'https://site.test/first'}),
    f.tracker.pageview({url:'https://site.test/second'}),
    f.tracker.track('Signup'),
  ]);
  expect(results.map(r=>r.status)).toEqual(['sent','sent','sent']);
  expect(f.events.map(e=>[e.name,e.url])).toEqual([
    ['pageview','https://site.test/first'],['pageview','https://site.test/second'],['Signup','https://site.test/second'],
  ]);
  expect(f.loads()).toBe(2);
  expect(f.initializations()).toBe(1);
  expect(f.errors).toHaveLength(0);
});

test('exhausted chunk retries do not poison subsequent navigation on the same page', async()=>{
  const f=await fixture(3);
  expect((await f.tracker.pageview()).status).toBe('error');
  expect(f.loads()).toBe(3);
  expect((await f.tracker.pageview()).status).toBe('sent');
  expect((await f.tracker.pageview()).status).toBe('skipped');
  expect(f.events).toHaveLength(1);
  expect(f.loads()).toBe(4);
  expect(f.initializations()).toBe(1);
});
