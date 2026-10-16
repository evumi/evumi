import {expect,test} from 'bun:test';
import {existsSync} from 'node:fs';
import {brandAsset,isInAppBrowser} from '../../apps/web/src/features/reports/brand-assets';
import {appBrowserNames,namedBrowserNames} from '../../apps/server/src/services/browser';
test('known source hosts and browser aliases resolve to shipped icons without URL spoofing',()=>{
 for(const [kind,names] of Object.entries({source:['https://www.baidu.com/s?wd=abc','weixin110.qq.com','www.weixin.qq.com','LinkedIn','Facebook','Quora','Amazon','ChatGPT','Stack Overflow','accounts.google.com.hk','www.google.co.jp','Yandex','yandex.ru','aitoolbox.fyi','Claude','Discord','t.me','Medium','Notion','WhatsApp','LINE'],browser:['QQ Browser','WeChat','MIUI Browser','OPPO Browser','Samsung Internet','Instagram','Twitter','Baidu App','Electron','Mobile Safari'],os:['HarmonyOS','Android','iOS']}))for(const name of names){const asset=brandAsset(kind as 'source'|'browser'|'os',name);expect(asset).toBeDefined();expect(existsSync(new URL('../../apps/web/public/icons/brands/'+asset!.file,import.meta.url))).toBe(true);}
 expect(brandAsset('source','https://evil.test/baidu.com')).toBeUndefined();
 expect(brandAsset('source','baidu.com.evil.test')).toBeUndefined();
 expect(brandAsset('source','weixin110.qq.com')?.file).toBe(brandAsset('browser','WeChat')?.file);
 expect(isInAppBrowser('Instagram')).toBe(true);expect(isInAppBrowser('Electron')).toBe(false);expect(isInAppBrowser('MIUI Browser')).toBe(false);
 for (const name of ['Quark', 'QuarkPC', 'Quark Browser', '夸克浏览器']) {
  const asset = brandAsset('browser', name);
  expect(asset?.file).toBe('browser-quark.png');
  expect(existsSync(new URL('../../apps/web/public/icons/brands/'+asset!.file, import.meta.url))).toBe(true);
  expect(isInAppBrowser(name)).toBe(false);
 }
});
test('every identified in-app browser has a shipped icon and app label', () => {
 for (const name of appBrowserNames) {
  expect(isInAppBrowser(name)).toBe(true);
  const asset = brandAsset('browser', name);
  expect(asset, name).toBeDefined();
  expect(existsSync(new URL('../../apps/web/public/icons/brands/' + asset!.file, import.meta.url))).toBe(true);
 }
});
test('every named browser has a shipped icon, including desktop and hint-only brands', () => {
 for (const name of namedBrowserNames) {
  const asset = brandAsset('browser', name);
  expect(asset, name).toBeDefined();
  expect(existsSync(new URL('../../apps/web/public/icons/brands/' + asset!.file, import.meta.url))).toBe(true);
 }
 for (const name of ['Threads', 'TikTok', 'TikTok Lite', 'Douyin']) expect(brandAsset('browser', name)?.invertInDark).toBe(true);
});
