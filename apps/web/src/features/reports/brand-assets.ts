import assets from "../../../public/icons/brands/sources.json";

export type BrandKind = "source" | "browser" | "os" | "device";
const browsers: Record<string, string> = {
  "mobile-chrome": "chrome", "chrome-mobile": "chrome", "chrome-ios": "chrome",
  "mobile-safari": "safari", "safari-mobile": "safari", "mobile-firefox": "firefox",
  "microsoft-edge": "edge", "edge-mobile": "edge", "opera-mobile": "opera", "opera-mini": "opera",
  "internet-explorer": "ie", "ie-mobile": "ie", "samsung-browser": "samsung-internet",
  micromessenger: "wechat", "微信": "wechat", "微信浏览器": "wechat", "wechat-browser": "wechat",
  wxwork: "wecom", "企业微信": "wecom", mqqbrowser: "qq-browser", qqbrowser: "qq-browser", "qq浏览器": "qq-browser",
  "ucbrowser": "uc-browser", "uc浏览器": "uc-browser",
  quarkpc: "quark", "quark-browser": "quark", "夸克": "quark", "夸克浏览器": "quark",
  "mi-browser": "miui-browser", "xiaomi-browser": "miui-browser", "miui": "miui-browser", "小米浏览器": "miui-browser",
  "heytapbrowser": "oppo-browser", "heytap-browser": "oppo-browser", "oppobrowser": "oppo-browser", "oppo浏览器": "oppo-browser",
  "huaweibrowser": "huawei-browser", "华为浏览器": "huawei-browser", "vivobrowser": "vivo-browser", "vivo浏览器": "vivo-browser",
  "支付宝": "alipay", "微博": "weibo", "钉钉": "dingtalk", "抖音": "douyin",
  "小红书": "xiaohongshu", "哔哩哔哩": "bilibili", "今日头条": "toutiao", "newsarticle-app": "toutiao",
  "百度app": "baidu", "baidu-app": "baidu", "淘宝": "taobao", "google-app": "google", gsa: "google",
  "bing-app": "bing", "linkedin-app": "linkedin", x: "twitter",
  "facebook-messenger": "messenger", "facebook-messenger-lite": "messenger-lite", "teams": "microsoft-teams",
};
const sources: Record<string, string> = {
  "yandex.com":"yandex", "yandex.ru":"yandex", "ya.ru":"yandex",
  "aitoolbox.fyi":"aitoolbox", "ai-toolbox":"aitoolbox",
  "claude.ai":"claude", "anthropic.com":"claude", anthropic:"claude",
  "discord.com":"discord", "discord.gg":"discord",
  "telegram.org":"telegram", "t.me":"telegram", "web.telegram.org":"telegram",
  "medium.com":"medium", "notion.so":"notion", "notion.site":"notion", "notion.com":"notion",
  "google.co.jp":"google", "google.de":"google", "google.fr":"google", "google.ca":"google", "google.com.au":"google", "google.co.in":"google", "google.com.sg":"google", "google.com.tw":"google", "google.co.kr":"google", "google.es":"google", "google.it":"google", "google.com.br":"google",
  "whatsapp.com":"browser-whatsapp", "wa.me":"browser-whatsapp", whatsapp:"browser-whatsapp",
  "line.me":"browser-line", line:"browser-line", "snapchat.com":"browser-snapchat", snapchat:"browser-snapchat",
  "naver.com":"browser-naver", naver:"browser-naver", "daum.net":"browser-daum", daum:"browser-daum", "kakao.com":"browser-kakaotalk", kakaotalk:"browser-kakaotalk", "zalo.me":"browser-zalo", zalo:"browser-zalo",
  "alipay.com":"browser-alipay", alipay:"browser-alipay", "dingtalk.com":"browser-dingtalk", dingtalk:"browser-dingtalk", "taobao.com":"browser-taobao", taobao:"browser-taobao",
  "threads.net":"browser-threads", threads:"browser-threads", "slack.com":"browser-slack", slack:"browser-slack",

  twitter: "x", "t.co": "x", "x.com": "x", "twitter.com": "x",
  "google.com": "google", "google.co.uk": "google", "google.com.hk": "google", "google.cn": "google",
  "chatgpt.com": "chatgpt", "chat.openai.com": "chatgpt", "openai.com": "chatgpt", openai: "chatgpt",
  "doubao.com": "doubao", "豆包": "doubao",
  "vercel.com": "vercel", "vercel.app": "vercel",
  "bing.com": "bing", "bing.cn": "bing", "github.com": "github", "duckduckgo.com": "duckduckgo", "brave.com": "brave",
  "gmail.com": "gmail", "news.ycombinator.com": "hacker-news", "hackernews": "hacker-news",
  "linkedin.com": "linkedin", "lnkd.in": "linkedin", "bitbucket.org": "bitbucket", "bitbucket.com": "bitbucket",
  "aol.com": "aol", "instagram.com": "instagram", instagram: "browser-instagram",
  "youtube.com": "youtube", "youtu.be": "youtube", "facebook.com": "facebook", "fb.com": "facebook", facebook: "browser-facebook",
  "tumblr.com": "tumblr", "quora.com": "quora", "gitlab.com": "gitlab", "amazon.com": "amazon",
  "perplexity.ai": "perplexity", "pinterest.com": "pinterest", "pin.it": "pinterest", "reddit.com": "reddit",
  "ask.com": "ask", "yahoo.com": "yahoo", "yahoo!": "yahoo", "stackoverflow.com": "stack-overflow", stackoverflow: "stack-overflow",
  "heroku.com": "heroku", "wechat": "browser-wechat", "weixin.qq.com": "browser-wechat", "weixin110.qq.com": "browser-wechat",
  "qq.com": "browser-qq", "baidu.com": "browser-baidu", baidu: "browser-baidu",
  "bilibili.com": "browser-bilibili", "b23.tv": "browser-bilibili", bilibili: "browser-bilibili", "xiaohongshu.com": "browser-xiaohongshu", "xhslink.com": "browser-xiaohongshu", xiaohongshu: "browser-xiaohongshu",
  "tiktok.com": "browser-tiktok", tiktok: "browser-tiktok", "douyin.com": "browser-douyin", douyin: "browser-douyin",
  "weibo.com": "browser-weibo", "weibo.cn": "browser-weibo", weibo: "browser-weibo", "toutiao.com": "browser-toutiao",
};
const appBrowsers = new Set(["wechat", "wecom", "qq", "alipay", "weibo", "dingtalk", "douyin", "tiktok", "instagram", "facebook", "line", "baidu", "xiaohongshu", "toutiao", "bilibili", "taobao", "linkedin", "twitter", "snapchat", "pinterest", "reddit", "whatsapp", "kakaotalk", "naver", "zalo", "google", "bing", "threads", "messenger", "messenger-lite", "tiktok-lite", "kakaostory", "daum", "klarna", "chatgpt", "discord", "slack", "microsoft-teams", "notion", "mattermost", "flipboard", "evernote", "yahoo!-japan"]);
const normalize = (name: string) => name.trim().toLowerCase().replace(/\s+/g, "-");
function browserName(name: string) { const key = normalize(name); return browsers[key] || key; }
export function isInAppBrowser(name: string) { return appBrowsers.has(browserName(name)); }

export function brandAsset(kind: BrandKind, name: string) {
  let key = normalize(name);
  if (kind === "source") {
    let host: string | undefined;
    // Parse URLs before matching: never resolve a brand from a path/query or a lookalike suffix.
    if (/^(?:https?:\/\/|android-app:\/\/|\/\/)/i.test(name) || (!name.includes(" ") && name.includes("."))) {
      try {
        const url = new URL(name.startsWith("//") ? `https:${name}` : name.includes("://") ? name : `https://${name}`);
        if (["http:", "https:", "android-app:"].includes(url.protocol)) host = url.hostname.toLowerCase().replace(/\.$/, "");
      } catch { /* Unknown sources use the fallback icon. */ }
    }
    if (host) {
      const domain = Object.keys(sources).filter(d => d.includes(".")).sort((a, b) => b.length - a.length)
        .find(d => host === d || host.endsWith(`.${d}`));
      key = domain ? sources[domain]! : "";
    } else key = sources[key] || key;
    key = sources[key] || key;
  } else if (kind === "browser") {
    key = browserName(name);
    key = `browser-${key}` in assets ? `browser-${key}` : sources[key] || key;
  } else if (kind === "os") {
    key = ({ "mac-os": "macos", "mac-os-x": "macos", "mac-osx": "macos", "ios": "ios", "openharmony": "harmonyos", "harmony-os": "harmonyos", "鸿蒙": "harmonyos" } as Record<string, string>)[key] || key;
    key = `os-${key}`;
  } else return undefined;
  const asset = assets[key as keyof typeof assets];
  return asset ? { ...asset,
    monochrome: ["browser-klarna.svg", "browser-electron.svg"].includes(asset.file),
    invertInDark: ["vercel.svg", "github.ico", "os-macos.png", "browser-tiktok.svg", "browser-threads.svg", "browser-electron.svg", "browser-klarna.svg", "browser-slack.svg", "browser-kakaotalk.svg", "browser-oppo-browser.svg", "browser-vivo-browser.svg", "browser-microsoft-teams.svg"].includes(asset.file),
  } : undefined;
}
