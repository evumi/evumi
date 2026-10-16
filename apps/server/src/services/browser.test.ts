import { expect, test } from "bun:test";
import { browserDimensions } from "./browser";
import { dimensions } from "./identity";
import { parseEvent } from "@evumi/plausible-compat";
const android = "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/120.0.0.0 Mobile Safari/537.36 ";
const ios = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 ";
test.each([
  [android + "MicroMessenger/8.0.49", "WeChat", "8.0.49"],
  [ios + "MicroMessenger/8.0.50", "WeChat", "8.0.50"],
  [android + "MicroMessenger/7.0.1 wxwork/4.1.20", "WeCom", "4.1.20"],
  [android + "MQQBrowser/6.2 QQ/9.0.75.14720", "QQ", "9.0.75.14720"],
  [android + "MQQBrowser/15.1", "QQ Browser", "15.1"],
  [android + "AlipayClient/10.5.80", "Alipay", "10.5.80"],
  [ios + "Weibo(iPhone15,2__weibo__14.8.0__iphone__os17.0)", "Weibo", "14.8.0"],
  [android + "DingTalk/7.6.0", "DingTalk", "7.6.0"],
  [android + "aweme_30.1.0", "Douyin", "30.1.0"],
  [android + "SamsungBrowser/26.0", "Samsung Internet", "26.0"],
  [ios + "FxiOS/131.0", "Firefox", "131.0"],
  [ios + "CriOS/130.0.6723.37", "Chrome", "130.0.6723.37"],
  [ios + "EdgiOS/130.0", "Edge", "130.0"],
  [android + "EdgA/130.0", "Edge", "130.0"],
  [android + "OPR/85.0", "Opera", "85.0"],
  [ios + "Version/17.0 Mobile/15E148 Safari/604.1", "Safari", "17.0"],
])("classifies %s before its embedded engine", (ua, browser, browserVersion) => {
  expect(browserDimensions(ua)).toEqual({ browser, browserVersion });
});
test("app browser classification preserves OS/device and does not guess Brave or Safari", () => {
  const event = parseEvent({ n: "pageview", d: "site.test", u: "https://site.test/" });
  expect(dimensions(event, android + "MicroMessenger/8.0.49")).toMatchObject({ browser: "WeChat", os: "Android", device: "Mobile" });
  expect(dimensions(event, ios + "MicroMessenger/8.0.50")).toMatchObject({ browser: "WeChat", os: "iOS", device: "Mobile" });
  expect(browserDimensions(android).browser).toBe("Chrome");
  expect(browserDimensions(ios).browser).toBe("Mobile App");
});

test("anonymous mobile webviews are distinct from Chrome and unknown clients", () => {
  const webview = android.replace("Pixel 8)", "Pixel 8; wv)");
  expect(browserDimensions(webview)).toEqual({ browser: "Mobile App", browserVersion: "" });
  expect(browserDimensions(webview + "MicroMessenger/8.0.49").browser).toBe("WeChat");
  expect(browserDimensions(android).browser).toBe("Chrome");
  expect(browserDimensions("unknown-client").browser).toBe("");
});

// Quark / QuarkPC tokens follow matomo-org/device-detector browser definitions.
// Keep the application version separate from its Chrome / UC rendering engine.
test.each([
  ["Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/132.0.0.0 Safari/537.36 Quark", "", "Windows", "Desktop"],
  ["Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/132.0.0.0 Safari/537.36 QuarkPC/2.0.0.206", "2.0.0.206", "Windows", "Desktop"],
  [android + "UCBrowser/15.0.0.0 Quark/7.10.5.701", "7.10.5.701", "Android", "Mobile"],
  [android.replace("Pixel 8)", "Pixel 8; wv)") + "Quark/7.10.5.701", "7.10.5.701", "Android", "Mobile"],
  [ios + "Version/17.0 Safari/604.1 Quark/7.10.5", "7.10.5", "iOS", "Mobile"],
])("recognizes Quark across platforms: %s", (ua, browserVersion, os, device) => {
  const event = parseEvent({ n: "pageview", d: "site.test", u: "https://site.test/" });
  expect(dimensions(event, ua)).toMatchObject({ browser: "Quark", browserVersion, os, device });
});

test("Quark detection requires an explicit token and preserves Electron precedence", () => {
  expect(browserDimensions(android + "NotQuark/1.2").browser).toBe("Chrome");
  expect(browserDimensions(android + "Quarkish/1.2").browser).toBe("Chrome");
  expect(browserDimensions(android + "QuarkPC")).toEqual({ browser: "Quark", browserVersion: "" });
  expect(browserDimensions(android + "Quark/7.10 Electron/33.2.1")).toEqual({ browser: "Electron", browserVersion: "33.2.1" });
});

test.each([
 ['AliApp(TB/10.42.0)','Taobao','10.42.0'],['baiduboxapp/13.82.0','Baidu App','13.82.0'],
 ['XiaoHongShu/8.55.0','Xiaohongshu','8.55.0'],['BiliApp/8.21.0','Bilibili','8.21.0'],
 ['NewsArticle/9.9.0','Toutiao','9.9.0'],['Instagram 350.1.0','Instagram','350.1.0'],
 ['[FB_IAB/FB4A;FBAV/490.0.0.0]','Facebook','490.0.0.0'],['[LinkedInApp]','LinkedIn',''],
 ['Twitter for iPhone/10.59','Twitter','10.59'],['Pinterest for Android/12.34.0','Pinterest','12.34.0'],
 ['Reddit/Version 2024.42.0','Reddit','2024.42.0'],['Snapchat/13.12.0','Snapchat','13.12.0'],
 ['musical_ly_2024801000 app_version/37.3.2','TikTok','37.3.2'],['Line/14.3.0','LINE','14.3.0'],
 ['WA4A/2.24.21','WhatsApp','2.24.21'],['KAKAOTALK/11.0.0','KakaoTalk','11.0.0'],
 ['NAVER(inapp; search; 12.9.0)','Naver','12.9.0'],['ZaloApp/24.1.1','Zalo','24.1.1'],
 ['GSA/340.0','Google App','340.0'],['BingSapphire/29.1','Bing App','29.1'],
 ['MiuiBrowser/18.0.0','MIUI Browser','18.0.0'],['HeyTapBrowser/40.2','OPPO Browser','40.2'],
 ['VivoBrowser/24.1','Vivo Browser','24.1'],['HuaweiBrowser/15.0.2','Huawei Browser','15.0.2'],
])('recognizes a marked app/browser %s without recording its engine', (token,browser,browserVersion)=>{
 expect(browserDimensions(android+token)).toEqual({browser,browserVersion});
});
test('Electron version wins over app tokens; OS needs explicit evidence',()=>{
 const event=parseEvent({n:'pageview',d:'site.test',u:'https://site.test/'});
 expect(browserDimensions(android+'Instagram 350.0 Electron/33.2.1')).toEqual({browser:'Electron',browserVersion:'33.2.1'});
 expect(dimensions(event,android.replace('Android 14','HarmonyOS 4.0')+'HuaweiBrowser/15.0')).toMatchObject({os:'HarmonyOS',browser:'Huawei Browser'});
 expect(dimensions(event,android.replace('Pixel 8','HUAWEI P60')+'HuaweiBrowser/15.0')).toMatchObject({os:'Android'});
 expect(browserDimensions(android.replace('Pixel 8','Xiaomi 14')).browser).toBe('Chrome');
});

test('client hints identify Chromium brands without replacing apps or WebViews', () => {
 const hints = new Headers({'sec-ch-ua':'"Not(A:Brand";v="99", "Chromium";v="130", "Microsoft Edge";v="130"'});
 expect(browserDimensions(android, hints)).toEqual({browser:'Edge',browserVersion:'130'});
 expect(browserDimensions(android + 'Instagram 350.0', hints)).toEqual({browser:'Instagram',browserVersion:'350.0'});
 expect(browserDimensions(android + 'Quark/7.0', hints)).toEqual({browser:'Quark',browserVersion:'7.0'});
 expect(browserDimensions(android + 'Electron/33.0', hints)).toEqual({browser:'Electron',browserVersion:'33.0'});
 expect(browserDimensions(android.replace('Pixel 8)', 'Pixel 8; wv)'), hints).browser).toBe('Mobile App');
 hints.set('sec-ch-ua-full-version-list', '"Chromium";v="130.0.1.2"');
 expect(browserDimensions(android, hints).browser).toBe('Edge');
 hints.set('sec-ch-ua-full-version-list', '"Microsoft Edge";v="130.1.2.3"');
 expect(browserDimensions(android, hints).browserVersion).toBe('130.1.2.3');
 hints.delete('sec-ch-ua-full-version-list');
 hints.set('sec-ch-ua','"Not;A Brand";v="99", "Chromium";v="130"');
 expect(browserDimensions(android, hints)).toEqual({browser:'Chrome',browserVersion:'120.0.0.0'});
 hints.set('sec-ch-ua','"Invented Browser";v="1", "Google Chrome";v="120"');
 expect(browserDimensions(android, hints).browserVersion).toBe('120.0.0.0');
});

test('platform detection is case insensitive, preserves HarmonyOS, and separates tablets', () => {
 const event=parseEvent({n:'pageview',d:'site.test',u:'https://site.test/'});
 const hints=new Headers({'sec-ch-ua-platform':'"Android"','sec-ch-ua-mobile':'?1'});
 expect(dimensions(event, android.toLowerCase()+'vivobrowser/24.1')).toMatchObject({os:'Android',device:'Mobile'});
 expect(dimensions(event,'Mozilla/5.0 (Windows NT 10.0) Chrome/132.0 Safari/537.36 QuarkPC/2.0'.toLowerCase())).toMatchObject({os:'Windows',device:'Desktop'});
 expect(dimensions(event, ios.replace('iPhone','iPod'))).toMatchObject({os:'iOS',device:'Mobile'});
 expect(dimensions(event, android.replace('Mobile ',''))).toMatchObject({os:'Android',device:'Tablet'});
 expect(dimensions(event, 'Mozilla/5.0 (X11; Linux x86_64) Chrome/130.0', hints)).toMatchObject({os:'Android',device:'Mobile'});
 expect(dimensions(event,android.replace('Android 14','HarmonyOS 4.0'),hints)).toMatchObject({os:'HarmonyOS',osVersion:'4.0'});
});

test('anonymous WebViews and lookalike tokens never invent an app identity', () => {
 expect(browserDimensions(android+'Twitterbot/1.0').browser).toBe('Chrome');
 expect(browserDimensions(android+'NotInstagram/1.0').browser).toBe('Chrome');
 expect(browserDimensions(ios+'Telegrambot/1.0').browser).toBe('Mobile App');
 expect(browserDimensions(ios).browser).toBe('Mobile App');
 const event=parseEvent({n:'pageview',d:'site.test',u:'https://site.test/',r:'https://instagram.com/'});
 expect(dimensions(event,android).browser).toBe('Chrome');
});

// Public app token forms checked against UAParser and Matomo; no visitor UAs.
test.each([
 ["MicroMessenger/8.0.50 wxwork", "WeCom", ""],
 ["MQQBrowser/6.2 MicroMessenger", "WeChat", ""],
 ["MQQBrowser/6.2 QQ/9.1.0", "QQ", "9.1.0"],
 ["Instagram [FBAV/350.0;]", "Instagram", ""],
 ["Barcelona/350.1 Instagram 350.0", "Threads", "350.1"],
 ["[FBAN/MessengerForiOS;FBAV/132.0.0.41.90;]", "Messenger", "132.0.0.41.90"],
 ["[FB_IAB/MESSENGER;FBAV/114.0.0.21.71;]", "Messenger", "114.0.0.21.71"],
 ["[FBAN/MessengerLiteForiOS;FBAV/255.0.0.30.124;]", "Messenger Lite", "255.0.0.30.124"],
 ["[FB_IAB/Orca-Android;]", "Messenger", ""],
 ["[FBAN/FB4A;]", "Facebook", ""],
 ["aweme app_version/30.0.0", "Douyin", "30.0.0"],
 ["AppName/ultralite app_version/27.2.3", "TikTok Lite", "27.2.3"],
 ["TwitterAndroid", "Twitter", ""],
 ["Snapchat 12.33.0", "Snapchat", "12.33.0"],
 ["WAiOS 2.26.31", "WhatsApp", "2.26.31"],
 ["KakaoStory/6.8.3_21046", "KakaoStory", "6.8.3"],
 ["DaumApps/7.5.1", "Daum", "7.5.1"],
 ["Klarna/23.36.223", "Klarna", "23.36.223"],
 ["Discord/52.0", "Discord", "52.0"],
 ["Mattermost/1.49.1", "Mattermost", "1.49.1"],
 ["TeamsMobile-iOS", "Microsoft Teams", ""],
 ["TeamsMobile-Android", "Microsoft Teams", ""],
 ["Chatlyio/4.1.0", "Slack", "4.1.0"],
 ["Flipboard/4.1.13/4342", "Flipboard", "4.1.13"],
 ["Evernote Windows/306387", "Evernote", ""],
 ["jp.co.yahoo.ipn.appli/4.131.0", "Yahoo! Japan", "4.131.0"],
 ["HBPC/11.0.2.302", "Huawei Browser", "11.0.2.302"],
 ["YaBrowser/23.3.3.330", "Yandex", "23.3.3.330"],
 ["Vivaldi/7.0", "Vivaldi", "7.0"],
 ["Ddg/7.0", "DuckDuckGo", "7.0"],
 ["QihooBrowser/14.1", "360 Browser", "14.1"],
 ["SogouMobileBrowser/6.1", "Sogou Browser", "6.1"]
]
) ("app/vendor variant %s overrides the embedded engine", (token, browser, browserVersion) => {
 for (const base of [android.replace("Pixel 8)", "Pixel 8; wv)"), ios]) {
  expect(browserDimensions(base + token)).toEqual({browser: browser!, browserVersion: browserVersion!});
 }
});
