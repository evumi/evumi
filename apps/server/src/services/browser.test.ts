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
