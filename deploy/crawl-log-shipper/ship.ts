import { createCrawlReporter, type CrawlRecord } from "@evumi/tracker/server";

/**
 * Reads web server access-log lines from stdin and reports AI crawler requests to Evumi.
 *   tail -F /var/log/nginx/access.log | EVUMI_SITE=example.com EVUMI_API_HOST=https://analytics.example.com EVUMI_CRAWL_KEY=evumi_… bun ship.ts
 * Understands nginx/Apache "combined" lines and Caddy JSON access logs. Lines that are not a
 * request are skipped; no line is printed or kept.
 */
const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
// $remote_addr - $remote_user [$time_local] "$request" $status $body_bytes_sent "$http_referer" "$http_user_agent"
const combined = /^(\S+) \S+ \S+ \[(\d{2})\/(\w{3})\/(\d{4}):(\d{2}:\d{2}:\d{2}) ([+-]\d{4})\] "[A-Z]+ (\S+) [^"]*" (\d{3}) (\d+|-) "[^"]*" "([^"]*)"/;

export function parseLine(line: string): CrawlRecord | null {
  if (line.startsWith("{")) {
    try {
      const entry = JSON.parse(line);
      const agent = entry.request?.headers?.["User-Agent"]?.[0];
      if (typeof entry.request?.uri !== "string" || typeof agent !== "string" || !Number.isInteger(entry.status)) return null;
      const ip = entry.request.client_ip ?? entry.request.remote_ip;
      return { timestamp: Math.round(Number(entry.ts) * 1000), path: entry.request.uri, status: entry.status, bytes: Number.isInteger(entry.size) ? entry.size : undefined, userAgent: agent, ip: typeof ip === "string" ? ip : undefined };
    } catch { return null; }
  }
  const match = combined.exec(line);
  if (!match) return null;
  const [, ip, day, month, year, time, zone, path, status, bytes, userAgent] = match;
  const monthIndex = months.indexOf(month!);
  if (monthIndex < 0) return null;
  const timestamp = Date.parse(`${year}-${String(monthIndex + 1).padStart(2, "0")}-${day}T${time}${zone!.slice(0, 3)}:${zone!.slice(3)}`);
  return Number.isNaN(timestamp) ? null : { timestamp, path: path!, status: Number(status), bytes: bytes === "-" ? undefined : Number(bytes), userAgent: userAgent!, ip };
}

if (import.meta.main) {
  const env = process.env;
  if (!env.EVUMI_SITE || !env.EVUMI_API_HOST || !env.EVUMI_CRAWL_KEY) {
    console.error("Set EVUMI_SITE, EVUMI_API_HOST and EVUMI_CRAWL_KEY.");
    process.exit(1);
  }
  const reporter = createCrawlReporter({ domain: env.EVUMI_SITE, apiHost: env.EVUMI_API_HOST, apiKey: env.EVUMI_CRAWL_KEY, onError: (error) => console.error(error.message) });
  let buffer = "";
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    buffer += chunk.toString("utf8");
    const lines = buffer.split("\n");
    buffer = lines.pop()!;
    for (const line of lines) {
      const record = parseLine(line);
      if (record) reporter.record(record);
    }
  }
  await reporter.close();
}
