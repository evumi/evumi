import { describe, expect, test } from "bun:test";
import { connectNotice, takeConnectResult } from "./connect-ui";
import { messagesFor } from "./i18n";

describe("takeConnectResult", () => {
  test("removes evumi_connect and keeps other parameters", () => {
    const { href, result } = takeConnectResult("https://host.example.test/reports?range=7d&evumi_connect=cancelled#top");
    expect(result).toBe("cancelled");
    expect(href).toBe("https://host.example.test/reports?range=7d#top");
  });

  test("leaves URLs without the marker unchanged", () => {
    const { href, result } = takeConnectResult("https://host.example.test/reports?range=7d");
    expect(result).toBeNull();
    expect(href).toBe("https://host.example.test/reports?range=7d");
  });
});

describe("connectNotice", () => {
  const messages = messagesFor("en");

  test("maps the cancelled and failed results", () => {
    expect(connectNotice("cancelled", messages)).toBe(messages.cancelledNotice);
    expect(connectNotice("failed", messages)).toBe(messages.failedNotice);
    expect(connectNotice("other", messages)).toBeNull();
  });
});
