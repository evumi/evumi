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

const normalizeUnixTimestamp = (numeric: number) =>
  Math.round(numeric >= 1e12 ? numeric : numeric * 1000);

function parseCaddyTimestamp(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return normalizeUnixTimestamp(value);
  if (typeof value === "string" && value.trim()) {
    const numeric = Number(value);
    if (Number.isFinite(numeric)) return normalizeUnixTimestamp(numeric);
    const parsed = Date.parse(value);
    if (!Number.isNaN(parsed)) return parsed;
  }
  return null;
}

export function parseLine(line: string): CrawlRecord | null {
  const clean = line.replace(/\r$/, "");
  if (clean.startsWith("{")) {
    try {
      const entry = JSON.parse(clean);
      const agent = entry.request?.headers?.["User-Agent"]?.[0];
      const timestamp = parseCaddyTimestamp(entry.ts);
      if (timestamp === null || typeof entry.request?.uri !== "string" || typeof agent !== "string" || !Number.isInteger(entry.status)) return null;
      const ip = entry.request.client_ip ?? entry.request.remote_ip;
      return { timestamp, path: entry.request.uri, status: entry.status, bytes: Number.isInteger(entry.size) ? entry.size : undefined, userAgent: agent, ip: typeof ip === "string" ? ip : undefined };
    } catch { return null; }
  }
  const match = combined.exec(clean);
  if (!match) return null;
  const [, ip, day, month, year, time, zone, path, status, bytes, userAgent] = match;
  const monthIndex = months.indexOf(month!);
  if (monthIndex < 0) return null;
  const timestamp = Date.parse(`${year}-${String(monthIndex + 1).padStart(2, "0")}-${day}T${time}${zone!.slice(0, 3)}:${zone!.slice(3)}`);
  return Number.isNaN(timestamp) ? null : { timestamp, path: path!, status: Number(status), bytes: bytes === "-" ? undefined : Number(bytes), userAgent: userAgent!, ip };
}

export async function shipStream(stream: AsyncIterable<Buffer | string>, record: (entry: CrawlRecord) => void) {
  let buffer = "";
  for await (const chunk of stream) {
    buffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    const lines = buffer.split("\n");
    buffer = lines.pop()!;
    for (const line of lines) {
      const parsed = parseLine(line);
      if (parsed) record(parsed);
    }
  }
  if (buffer) {
    const parsed = parseLine(buffer);
    if (parsed) record(parsed);
  }
}

if (import.meta.main) {
  const env = process.env;
  if (!env.EVUMI_SITE || !env.EVUMI_API_HOST || !env.EVUMI_CRAWL_KEY) {
    console.error("Set EVUMI_SITE, EVUMI_API_HOST and EVUMI_CRAWL_KEY.");
    process.exit(1);
  }
  const reporter = createCrawlReporter({ domain: env.EVUMI_SITE, apiHost: env.EVUMI_API_HOST, apiKey: env.EVUMI_CRAWL_KEY, onError: (error) => console.error(error.message) });
  await shipStream(process.stdin as AsyncIterable<Buffer>, (entry) => reporter.record(entry));
  await reporter.close();
}
