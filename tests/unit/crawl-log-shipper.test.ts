import { expect, test } from "bun:test";
import { parseLine } from "../../deploy/crawl-log-shipper/ship";

test("nginx combined and Caddy JSON access-log lines become crawl records", () => {
  const nginx = '20.125.66.80 - - [10/Dec/2026:13:55:36 +0200] "GET /pricing?a=b HTTP/1.1" 200 5123 "-" "Mozilla/5.0; compatible; GPTBot/1.2; +https://openai.com/gptbot"';
  expect(parseLine(nginx)).toEqual({ timestamp: Date.parse("2026-12-10T11:55:36Z"), path: "/pricing?a=b", status: 200, bytes: 5123, userAgent: "Mozilla/5.0; compatible; GPTBot/1.2; +https://openai.com/gptbot", ip: "20.125.66.80" });
  expect(parseLine(nginx.replace("5123", "-"))?.bytes).toBeUndefined();
  const caddy = JSON.stringify({ ts: 1796900000.25, status: 404, size: 12, request: { client_ip: "198.51.100.2", uri: "/gone", headers: { "User-Agent": ["ClaudeBot/1.0"] } } });
  expect(parseLine(caddy)).toEqual({ timestamp: 1796900000250, path: "/gone", status: 404, bytes: 12, userAgent: "ClaudeBot/1.0", ip: "198.51.100.2" });
  for (const junk of ["", "not a log line", "{broken", '{"ts":1}']) expect(parseLine(junk)).toBeNull();
});
