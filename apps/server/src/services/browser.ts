// Embedded browsers include Chrome/Safari tokens too. Match the application
// before its rendering engine; absence of an app token is not evidence of it.
const browsers: readonly (readonly [string, RegExp])[] = [
  ["Electron", /\bElectron\/([\d.]+)/i],
  ["WeCom", /\bwxwork\/([\d.]+)/i],
  ["WeChat", /\bMicroMessenger\/([\d.]+)/i],
  ["QQ", /\bQQ\/([\d.]+)/i],
  ["QQ Browser", /\b(?:MQQBrowser|QQBrowser)\/([\d.]+)/i],
  ["Alipay", /(?:\bAlipayClient\/|\bAliApp\(AP\/)([\d.]+)/i],
  ["Taobao", /(?:\btaobao_android[\/ _]|\bAliApp\(TB\/)([\d.]+)/i],
  ["Baidu App", /\bbaiduboxapp\/([\d.]+)/i],
  ["Xiaohongshu", /\bXiaoHongShu\/([\d.]+)/i],
  ["Bilibili", /\bBiliApp\/([\d.]+)/i],
  ["Toutiao", /\bNewsArticle\/([\d.]+)/i],
  ["Weibo", /(?:\b|__)Weibo(?:__|\/)([\d.]+)/i],
  ["DingTalk", /\bDingTalk[\/ ]([\d.]+)/i],
  ["Douyin", /\baweme_([\d.]+)/i],
  ["TikTok", /\b(?:musical_ly|trill)[^\r\n]*?\bapp_?version\/([\d.]+)/i],
  ["TikTok", /\b(?:TikTok[\/ ]|musical_ly_|trill_)([\d.]+)/i],
  ["Instagram", /\bInstagram[\/ ]([\d.]+)/i],
  ["Facebook", /\bFBAV\/([\d.]+)/i],
  ["Facebook", /\b(?:FBAN\/FBIOS|FB_IAB\/FB4A)\b/i],
  ["LinkedIn", /\[LinkedInApp\]/i],
  ["Twitter", /\bTwitter(?: for iPhone|Android)?(?:\/([\d.]+))?\b/i],
  ["Snapchat", /\bSnapchat\/?([\d.]+)/i],
  ["Pinterest", /\bPinterest(?: for (?:Android(?: Tablet)?|iOS))?(?:\/([\d.]+))?\b/i],
  ["Reddit", /\bReddit\/(?:Version )?([\d.]+)/i],
  ["WhatsApp", /\b(?:WA4A|WAiOS)\/([\d.]+)/i],
  ["KakaoTalk", /\bKakaoTalk[\/ ]([\d.]+)/i],
  ["Naver", /\bNAVER\([^)]*?([\d]+\.[\d.]+)/i],
  ["Zalo", /\bZalo(?:App)?[\/ ]([\d.]+)/i],
  ["Google App", /\bGSA\/([\d.]+)/i],
  ["Bing App", /\bBing(?:Web|Sapphire)\/([\d.]+)/i],
  ["LINE", /\bLine\/([\d.]+)/i],
  ["Samsung Internet", /\bSamsungBrowser\/([\d.]+)/i],
  ["UC Browser", /\bUCBrowser\/([\d.]+)/i],
  ["MIUI Browser", /\bMiuiBrowser\/([\d.]+)/i],
  ["OPPO Browser", /\b(?:HeyTap|Oppo)Browser\/([\d.]+)/i],
  ["Huawei Browser", /\bHuaweiBrowser(?:\/([\d.]+))?\b/i],
  ["Vivo Browser", /\bVivoBrowser(?:\/([\d.]+))?\b/i],
  ["IE", /\bMSIE ([\d.]+)/i],
  ["IE", /\bTrident\/[^;]+;[^)]*\brv:([\d.]+)/i],
  ["Edge", /\b(?:Edg|EdgA|EdgiOS|Edge)\/([\d.]+)/i],
  ["Opera", /\b(?:OPR|OPiOS|Opera)\/([\d.]+)/i],
  ["Brave", /\bBrave\/([\d.]+)/i],
  ["Firefox", /\b(?:Firefox|FxiOS)\/([\d.]+)/i],
  ["Chrome", /\b(?:Chrome|CriOS)\/([\d.]+)/i],
  ["Safari", /\bVersion\/([\d.]+).*\bSafari\//i],
];
export function browserDimensions(userAgent: string) {
  // Request parsing already bounds event size; bound classifier work as well.
  const ua = userAgent.slice(0, 8192);
  for (const [browser, pattern] of browsers) {
    const match = ua.match(pattern);
    if (match) {
      // Identified app browsers above still win; anonymous Android WebView
      // embeds Chrome tokens but is not the standalone Chrome browser.
      if (browser === "Chrome" && /\bAndroid\b/i.test(ua) && /;\s*wv\)/i.test(ua))
        return { browser: "Mobile App", browserVersion: "" };
      return { browser, browserVersion: (match[1] || "").slice(0, 64) };
    }
  }
  // UAInspector/Plausible group unnamed WebKit webviews as Mobile App.
  // Do not guess this from an arbitrary unknown UA or a real Safari token.
  if (/\b(?:iPhone|iPad|iPod)\b/i.test(ua) && /AppleWebKit\//i.test(ua)
      && /\bMobile\//i.test(ua) && !/\bSafari\//i.test(ua))
    return { browser: "Mobile App", browserVersion: "" };
  return { browser: "", browserVersion: "" };
}
