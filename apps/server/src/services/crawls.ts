import { createHash } from "node:crypto";
import { isIP } from "node:net";
import { apiKeySite, sitePreferences, type ApiAccess, type ControlDatabase } from "@evumi/db";
import { HttpError, object, string, type BotReceipt } from "@evumi/shared";
import type { BotQueue } from "@evumi/queue";
import ranges from "../data/crawler-ip-ranges.json";
import { aiCrawlerInfo } from "./bot-rules";
import { cidrRanges } from "./traffic-filter";
import type { AgentClassifier } from "./ua-classifier";

/** Records per request and body bytes. 250 records average about 80 KiB; a User-Agent is capped at 1,024 characters. */
export const CRAWL_MAX_RECORDS = 250;
export const CRAWL_MAX_BODY_BYTES = 512 * 1024;
const MAX_USER_AGENTS = 64;
const MAX_PATH = 2000;
const RETENTION_MS = 30 * 86400000;
const FUTURE_SKEW_MS = 5 * 60000;

type Contains = (address: string) => boolean;
let verifiers: Promise<Map<string, Contains>> | undefined;
/** Operator-published ranges, built once. A crawler without published ranges is never "verified". */
function verifiersByBot() {
  verifiers ??= (async () => {
    const out = new Map<string, Contains>();
    for (const [bot, entry] of Object.entries(ranges.bots)) out.set(bot, await cidrRanges(entry.prefixes, `${bot} ranges`));
    return out;
  })();
  return verifiers;
}

const timestamp = (value: unknown): number | null => {
  const at = typeof value === "number" ? value : typeof value === "string" && value.length <= 40 ? Date.parse(value) : NaN;
  return Number.isSafeInteger(at) ? at : null;
};
/**
 * Only the path is a page identity: the query string and fragment are dropped because they carry
 * tokens, search terms and e-mail addresses, and no report groups by them.
 */
export function crawlPath(value: unknown): string | null {
  if (typeof value !== "string" || !value || value.length > 4 * MAX_PATH) return null;
  let path = value;
  if (!path.startsWith("/")) {
    try { path = new URL(path).pathname; } catch { return null; }
  }
  path = path.split(/[?#]/, 1)[0]!;
  return path.startsWith("/") && path.length <= MAX_PATH && !/[\u0000-\u001f\u007f]/.test(path) ? path : null;
}
const receiptId = (siteId: string, batch: string, index: number) =>
  createHash("sha256").update(`crawl-v1\0${siteId}\0${batch}\0${index}`).digest("hex").slice(0, 32);

export type CrawlServiceDependencies = { db: ControlDatabase; bots?: Pick<BotQueue, "enqueue">; classifier: Pick<AgentClassifier, "classify"> };
export type CrawlResult = { batch_id: string; received: number; accepted: number; ignored: number };

/**
 * Meters AI crawlers from a site's own request log. The records go to the existing best-effort bot
 * queue; nothing here creates a visit, session or visitor. The client address is read from the
 * request body, compared with the operator's published ranges in memory, and then dropped: it
 * is not part of the queued record, the response or any log line.
 */
export function createCrawlService({ db, bots, classifier }: CrawlServiceDependencies) {
  return async function ingest(access: ApiAccess, body: unknown, now = Date.now()): Promise<CrawlResult> {
    const input = object(body);
    if (Object.keys(input).some((key) => !["batch_id", "site_id", "records"].includes(key))) throw new HttpError(400, "Unsupported request field");
    const batch = string(input.batch_id, "batch_id", 100);
    if (batch.length < 8 || !/^[A-Za-z0-9._:-]+$/.test(batch)) throw new HttpError(400, "Invalid batch_id");
    const site = apiKeySite(db, access, input.site_id);
    if (!Array.isArray(input.records) || !input.records.length || input.records.length > CRAWL_MAX_RECORDS)
      throw new HttpError(400, `records must hold 1 to ${CRAWL_MAX_RECORDS} entries`);
    const records = input.records as unknown[];
    const result = (accepted: number): CrawlResult => ({ batch_id: batch, received: records.length, accepted, ignored: records.length - accepted });
    if (!sitePreferences(db, site.id).collectionEnabled) return result(0);
    // Classify each distinct User-Agent once. The classifier runs the rules in its killable child process.
    const agents = new Map<string, ReturnType<typeof aiCrawlerInfo> & { bot: string } | null>();
    const wanted = new Set<string>();
    for (const record of records) {
      const agent = record && typeof record === "object" ? (record as Record<string, unknown>).user_agent : undefined;
      if (typeof agent === "string" && agent && agent.length <= 1024 && wanted.size < MAX_USER_AGENTS) wanted.add(agent);
    }
    await Promise.all([...wanted].map(async (agent) => {
      const decision = await classifier.classify(agent);
      const info = decision.status === "classified" && decision.bot && decision.label?.category === "ai_crawler" ? aiCrawlerInfo(decision.label.bot) : null;
      agents.set(agent, info ? { ...info, bot: decision.label!.bot } : null);
    }));
    const verify = await verifiersByBot();
    const receipts: BotReceipt[] = [];
    records.forEach((raw, index) => {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
      const record = raw as Record<string, unknown>;
      const agent = typeof record.user_agent === "string" ? agents.get(record.user_agent) : null;
      const at = timestamp(record.timestamp), path = crawlPath(record.path);
      const status = record.status;
      if (!agent || at === null || at < now - RETENTION_MS || at > now + FUTURE_SKEW_MS || !path) return;
      if (typeof status !== "number" || !Number.isInteger(status) || status < 100 || status > 599) return;
      const bytes = typeof record.bytes === "number" && Number.isSafeInteger(record.bytes) && record.bytes >= 0 && record.bytes <= 2 ** 40 ? record.bytes : null;
      const ip = typeof record.ip === "string" && record.ip.length <= 45 && isIP(record.ip) ? record.ip : null;
      receipts.push({
        id: receiptId(site.id, batch, index),
        teamId: site.teamId,
        siteId: site.id,
        receivedAt: at,
        name: "crawl",
        hostname: site.domain,
        pathname: path,
        bot: agent.bot,
        category: "ai_crawler",
        detector: "plausible",
        crawl: { status, bytes, operator: agent.operator, purpose: agent.purpose, verified: !!ip && verify.get(agent.bot)?.(ip) === true },
      });
    });
    if (receipts.length && !(await bots?.enqueue(receipts))) {
      // Replaying the same batch_id is safe: record identities derive from it.
      throw new HttpError(503, "Crawler buffer is busy; retry the same batch later");
    }
    return result(receipts.length);
  };
}
