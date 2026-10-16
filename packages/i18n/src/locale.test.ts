import { describe, expect, test } from 'bun:test';
import { paraglideMiddleware } from './paraglide/server.js';
import { getLocale } from './index';
import * as m from './paraglide/messages.js';
import en from '../messages/en.json';
import zh from '../messages/zh-CN.json';
async function render(locale?: string) {
  const request=new Request('https://evumi.example/example.com/realtime?period=yesterday', {headers:locale?{cookie:`evumi-locale=${locale}`}:{}});
  return paraglideMiddleware(request, async ({request}) => {
    await new Promise(resolve=>setTimeout(resolve,Math.random()*8));
    return Response.json({locale:getLocale(),language:m.language(),today:m.today_d5f5a7(),url:request.url});
  });
}
describe('console localization',()=>{
 test('isolates concurrent server requests and leaves report URLs intact',async()=>{
  const results=await Promise.all(Array.from({length:20},(_,i)=>render(i%2?'en':'zh-CN').then(r=>r.json())));
  results.forEach((result,i)=>{expect(result.locale).toBe(i%2?'en':'zh-CN');expect(result.language).toBe(i%2?'Language':'语言');expect(result.url).toBe('https://evumi.example/example.com/realtime?period=yesterday');});
 });
 test('uses Chinese for a missing or invalid cookie',async()=>{
  for(const value of [undefined,'invalid','en%3Bfoo'])expect((await (await render(value)).json()).locale).toBe('zh-CN');
 });
 test('catalogs have identical keys and interpolation parameters',()=>{
  expect(Object.keys(en).sort()).toEqual(Object.keys(zh).sort());
  for(const key of Object.keys(en) as (keyof typeof en)[]){
   expect([...en[key].matchAll(/\{([a-zA-Z_]\w*)\}/g)].map(m=>m[1]).sort()).toEqual([...zh[key].matchAll(/\{([a-zA-Z_]\w*)\}/g)].map(m=>m[1]).sort());
   if(key!=='chinese')expect(en[key]).not.toMatch(/\p{Script=Han}/u);
  }
 });
});
