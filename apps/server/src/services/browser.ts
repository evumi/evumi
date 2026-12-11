// Embedded browsers include Chrome/Safari tokens too. Match the application
// before its rendering engine; absence of an app token is not evidence of it.
type Rule = readonly [string, RegExp];
const apps: readonly Rule[] = [
  ["WeCom", /\bwxwork(?:\/([\d.]+))?\b/i],
  ["WeChat", /\b(?:MicroMessenger|WeChat)(?:\/([\d.]+))?\b/i],
  ["QQ", /\bQQ\/([\d.]+)/i],
  ["Alipay", /(?:\bAlipayClient\/|\bAliApp\(AP\/)([\d.]+)/i],
  ["Taobao", /(?:\btaobao_android[\/ _]|\bAliApp\(TB\/)([\d.]+)/i],
  ["Baidu App", /\bbaiduboxapp\/([\d.]+)/i],
  ["Xiaohongshu", /\bXiaoHongShu\/([\d.]+)/i],
  ["Bilibili", /\bBiliApp\/([\d.]+)/i],
  ["Toutiao", /\bNewsArticle\/([\d.]+)/i],
  ["Weibo", /(?:\b|__)Weibo(?:__|\/)([\d.]+)/i],
  ["DingTalk", /\bDingTalk[\/ ]([\d.]+)/i],
  ["Douyin", /\baweme(?: app_version)?[\/_]([\d.]+)/i],
  ["TikTok Lite", /\bultralite\b[^\r\n]*?\bapp_version\/([\d.]+)/i],
  ["TikTok", /\b(?:musical_ly|trill)[^\r\n]*?\bapp_?version\/([\d.]+)/i],
  ["TikTok", /\b(?:TikTok[\/ ]|musical_ly_|trill_)([\d.]+)/i],
  ["Threads", /\bBarcelona[\/ ]([\d.]+)/i],
  ["Instagram", /\bInstagram(?:[\/ ]([\d.]+))?\b/i],
  ["Messenger Lite", /\b(?:FBAN|FB_IAB)\/(?:MessengerLiteForiOS|MessengerLite|mLite)\b[^\r\n]*?\bFBAV\/([\d.]+)/i],
  ["Messenger Lite", /\b(?:FBAN|FB_IAB)\/(?:MessengerLiteForiOS|MessengerLite|mLite)\b/i],
  ["Messenger", /\b(?:FBAN|FB_IAB)\/(?:MessengerForiOS|MESSENGER|Orca-Android)\b[^\r\n]*?\bFBAV\/([\d.]+)/i],
  ["Messenger", /\b(?:FBAN|FB_IAB)\/(?:MessengerForiOS|MESSENGER|Orca-Android)\b/i],
  ["Facebook", /\bFBAV\/([\d.]+)/i],
  ["Facebook", /\b(?:FBAN|FB_IAB)\/(?:FBIOS|FB4A)\b/i],
  ["LinkedIn", /\[LinkedInApp\]/i],
  ["Twitter", /\bTwitter(?: for iPhone|Android)?(?:\/([\d.]+))?\b/i],
  ["Snapchat", /\bSnapchat[\/ ]([\d.]+)/i],
  ["Pinterest", /\bPinterest(?: for (?:Android(?: Tablet)?|iOS))?(?:\/([\d.]+))?\b/i],
  ["Reddit", /\bReddit\/(?:Version )?([\d.]+)/i],
  ["WhatsApp", /\b(?:WA4A|WAiOS)[\/ ]([\d.]+)/i],
  ["KakaoTalk", /\bKakaoTalk[\/ ]([\d.]+)/i],
  ["KakaoStory", /\bKakaoStory[\/ ]([\d.]+)/i],
  ["Daum", /\bDaumApps[\/ ]([\d.]+)/i],
  ["Klarna", /\bKlarna[\/ ]([\d.]+)/i],
  ["Naver", /\bNAVER\([^)]*?([\d]+\.[\d.]+)/i],
  ["Zalo", /\bZalo(?:App)?[\/ ]([\d.]+)/i],
  ["Google App", /\bGSA\/([\d.]+)/i],
  ["Bing App", /\bBing(?:Web|Sapphire)\/([\d.]+)/i],
  ["LINE", /\bLine\/([\d.]+)/i],
  ["ChatGPT", /\bChatGPT[\/ ]([\d.]+)/i],
  ["Discord", /\bDiscord\/([\d.]+)/i],
  ["Slack", /\b(?:Slack|Chatlyio)\/([\d.]+)/i],
  ["Microsoft Teams", /\bTeams\/([\d.]+)/i],
  ["Microsoft Teams", /\bTeamsMobile-(?:iOS|Android|And)\b/i],
  ["Notion", /\bNotion\/([\d.]+)/i],
  ["Mattermost", /\bMattermost\/([\d.]+)/i],
  ["Flipboard", /\bFlipboard\/([\d.]+)/i],
  ["Evernote", /\bEvernote(?:[\/ ]([\d.]+)| Windows\b)/i],
  ["Yahoo! Japan", /\bjp\.co\.yahoo\.(?:android\.yjtop|ipn\.appli)\/([\d.]+)/i],
  // Explicit app identities without an app version must still beat their engine.
  ["Weibo", /\bWeibo\(/i],
];
export const appBrowserNames = [...new Set(apps.map(([name]) => name))];

const browsers: readonly Rule[] = [
  ["QQ Browser", /\b(?:MQQBrowser|QQBrowser)\/([\d.]+)/i],
  ["Samsung Internet", /\bSamsungBrowser\/([\d.]+)/i],
  // Quark mobile also advertises UCBrowser; desktop may omit its version.
  ["Quark", /\bQuark(?:PC)?(?:\/([\d.]+))?\b/i],
  ["UC Browser", /\bUCBrowser\/([\d.]+)/i],
  ["MIUI Browser", /\bMiuiBrowser\/([\d.]+)/i],
  ["OPPO Browser", /\b(?:HeyTap|Oppo)Browser\/([\d.]+)/i],
  ["Huawei Browser", /\b(?:HuaweiBrowser|HBPC)(?:\/([\d.]+))?\b/i],
  ["Vivo Browser", /\bVivoBrowser(?:\/([\d.]+))?\b/i],
  ["Yandex", /\bYa(?:Search)?Browser\/([\d.]+)/i],
  ["DuckDuckGo", /\b(?:DuckDuckGo|Ddg)\/([\d.]+)/i],
  ["Vivaldi", /\bVivaldi\/([\d.]+)/i],
  ["Sogou Browser", /\b(?:MetaSr|SogouMobileBrowser)[\/ ]([\d.]+)/i],
  ["360 Browser", /\bQihooBrowser(?:\/([\d.]+))?\b/i],
  ["IE", /\bMSIE ([\d.]+)/i],
  ["IE", /\bTrident\/[^;]+;[^)]*\brv:([\d.]+)/i],
  ["Edge", /\b(?:Edg|EdgA|EdgiOS|Edge)\/([\d.]+)/i],
  ["Opera GX", /\b(?:OPGX|OPX)\/([\d.]+)/i],
  ["Opera", /\b(?:OPR|OPiOS|Opera(?: Mini)?)\/([\d.]+)/i],
  ["Brave", /\bBrave\/([\d.]+)/i],
  ["Firefox Focus", /\bFocus\/([\d.]+)/i],
];
const engines: readonly Rule[] = [
  ["Firefox", /\b(?:Firefox|FxiOS)\/([\d.]+)/i],
  ["Chrome", /\b(?:Chrome|CriOS|CrMo)\/([\d.]+)/i],
  ["Chromium", /\bChromium\/([\d.]+)/i],
  ["Safari", /\bVersion\/([\d.]+).*\bSafari\//i],
];
export const namedBrowserNames = [...new Set(["Electron", ...appBrowserNames, ...browsers.map(([name]) => name), ...engines.map(([name]) => name)])];
function matchRules(ua: string, rules: readonly Rule[]) {
  for (const [browser, pattern] of rules) {
    const match = ua.match(pattern);
    if (match) return { browser, browserVersion: (match[1] || "").slice(0, 64) };
  }
}

// Read only hints already attached to the request. Never request extra device
// fingerprinting data or let Chromium/GREASE brands overwrite a named app.
function hintedBrowser(headers?: Headers) {
  const names: Record<string, string> = { "Google Chrome": "Chrome", Chromium: "Chromium", "Microsoft Edge": "Edge", Opera: "Opera", "Opera GX": "Opera GX", Brave: "Brave", Vivaldi: "Vivaldi", "Samsung Internet": "Samsung Internet", "Yandex Browser": "Yandex", Quark: "Quark" };
  const candidates: { browser: string; browserVersion: string; full: boolean }[] = [];
  for (const key of ["sec-ch-ua-full-version-list", "sec-ch-ua"]) {
    const value = headers?.get(key)?.slice(0, 2048) || "";
    const matches = [...value.matchAll(/"([^"\\]{1,64})"\s*;\s*v="(\d+(?:\.\d+){0,8})"/g)]
      .flatMap(m => names[m[1]!] ? [{ browser: names[m[1]!]!, browserVersion: m[2]!, full: key.endsWith("full-version-list") }] : []);
    candidates.push(...matches);
  }
  return candidates.find(m => !["Chrome", "Chromium"].includes(m.browser)) || candidates.find(m => m.browser === "Chrome") || candidates[0];
}

// A native app reporting through the mobile SDK or the documented Events API names itself:
// `EvumiApp/<app version> (<device>; <OS> <version>; Mobile|Tablet)`. The token is the first
// product, so a WebView that merely appends it elsewhere keeps its own classification. The
// app's version is the client version, as a browser's is.
const nativeAppToken = /^EvumiApp(?:\/([0-9A-Za-z][0-9A-Za-z._+-]{0,31}))?(?= \(|$)/;
function nativeApp(ua: string) {
  const match = ua.match(nativeAppToken);
  return match ? { browser: "Mobile App", browserVersion: match[1] || "" } : undefined;
}

export function browserDimensions(userAgent: string, headers?: Headers) {
  // Request parsing already bounds event size; bound classifier work as well.
  const ua = userAgent.slice(0, 8192);
  const identified = matchRules(ua, [["Electron", /\bElectron\/([\d.]+)/i]]) || nativeApp(ua) || matchRules(ua, apps);
  if (identified) return identified;
  if (/\bEdgW\//i.test(ua) || /\bWebView\/[\d.]+/i.test(ua) && /\bEdge\//i.test(ua))
    return { browser: "Mobile App", browserVersion: "" };
  const vendor = matchRules(ua, browsers);
  if (vendor) return vendor;
  if (/\bAndroid\b/i.test(ua) && /;\s*wv\)/i.test(ua))
    return { browser: "Mobile App", browserVersion: "" };
  const engine = matchRules(ua, engines);
  if (!engine || ["Chrome", "Chromium"].includes(engine.browser)) {
    const hint = hintedBrowser(headers);
    if (hint && !(hint.browser === "Chromium" && engine?.browser === "Chrome") && (!engine || hint.browser !== engine.browser || hint.full))
      return { browser: hint.browser, browserVersion: hint.browserVersion };
  }
  if (engine) return engine;
  // UAInspector/Plausible group unnamed WebKit webviews as Mobile App.
  // Do not guess this from an arbitrary unknown UA or a real Safari token.
  if (/\b(?:iPhone|iPad|iPod)\b/i.test(ua) && /AppleWebKit\//i.test(ua)
      && /\bMobile\//i.test(ua) && !/\bSafari\//i.test(ua))
    return { browser: "Mobile App", browserVersion: "" };
  return { browser: "", browserVersion: "" };
}
