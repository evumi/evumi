// Embedded browsers include Chrome/Safari tokens too. Match the application
// before its rendering engine; absence of an app token is not evidence of it.
const browsers: readonly (readonly [string, RegExp])[] = [
  ["WeCom", /\bwxwork\/([\d.]+)/i],
  ["WeChat", /\bMicroMessenger\/([\d.]+)/i],
  ["QQ", /\bQQ\/([\d.]+)/i],
  ["QQ Browser", /\b(?:MQQBrowser|QQBrowser)\/([\d.]+)/i],
  ["Alipay", /\bAlipayClient\/([\d.]+)/i],
  ["Weibo", /(?:\b|__)Weibo(?:__|\/)([\d.]+)/i],
  ["DingTalk", /\bDingTalk[\/ ]([\d.]+)/i],
  ["Douyin", /\baweme_([\d.]+)/i],
  ["TikTok", /\bTikTok[\/ ]([\d.]+)/i],
  ["Instagram", /\bInstagram[\/ ]([\d.]+)/i],
  ["Facebook", /\bFBAV\/([\d.]+)/i],
  ["LINE", /\bLine\/([\d.]+)/i],
  ["Electron", /\bElectron\/([\d.]+)/i],
  ["Samsung Internet", /\bSamsungBrowser\/([\d.]+)/i],
  ["UC Browser", /\bUCBrowser\/([\d.]+)/i],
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
      return { browser, browserVersion: match[1]!.slice(0, 64) };
    }
  }
  // UAInspector/Plausible group unnamed WebKit webviews as Mobile App.
  // Do not guess this from an arbitrary unknown UA or a real Safari token.
  if (/\b(?:iPhone|iPad|iPod)\b/i.test(ua) && /AppleWebKit\//i.test(ua)
      && /\bMobile\//i.test(ua) && !/\bSafari\//i.test(ua))
    return { browser: "Mobile App", browserVersion: "" };
  return { browser: "", browserVersion: "" };
}
