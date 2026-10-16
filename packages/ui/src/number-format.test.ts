import { expect, test } from 'bun:test';
import { formatNumber, formatExactNumber } from './lib/number-format';
import { paraglideMiddleware } from '../../i18n/src/paraglide/server.js';
test('uses the requested 5k threshold without changing exact values',async()=>{
 for(const locale of ['en','zh-CN'])await paraglideMiddleware(new Request('https://evumi.example',{headers:{cookie:`evumi-locale=${locale}`}}),()=>{
  expect(formatNumber(0)).toBe('0');expect(formatNumber(4999)).toBe('4,999');
  expect(formatNumber(5000)).toBe('5k');expect(formatNumber(5240)).toBe('5.2k');
  expect(formatNumber(12_345)).toBe('12.3k');expect(formatNumber(1_200_000)).toBe('1.2M');
  expect(formatNumber(-5000)).toBe('-5k');expect(formatNumber(null)).toBe('—');expect(formatNumber(NaN)).toBe('—');
  expect(formatExactNumber(5240)).toBe('5,240');return new Response('ok');
 });
});
