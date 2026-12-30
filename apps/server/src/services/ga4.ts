import { createHash } from "node:crypto";
import { mkdir, open, rename } from "node:fs/promises";
import { join } from "node:path";
import type { ControlDatabase } from "@evumi/db";
import { HttpError, object, string, validTimezone } from "@evumi/shared";
import { Ga4Queue, ga4Worker, type Ga4Job } from "@evumi/queue";
import {
  csvLine,
  day,
  emptyGa4Quality,
  ga4File,
  ga4PageSize,
  ga4Reports,
  ga4Request,
  ga4Rows,
  ga4Shape,
  importDirectory,
  importLimits,
  mergeGa4Quality,
  nextDay,
  sourceDigest,
  type Ga4Quality,
  type Ga4SpoolManifest,
} from "@evumi/imports";
import { GoogleIntegration } from "./google";
type Analytics = (path: string, payload: unknown) => Promise<any>;
type Config = {
  property: string;
  name: string;
  connectionId: string;
  startDate: string;
  endDate: string;
  timezone: string;
};
type Checkpoint = {
  reportIndex: number;
  day: string;
  fileBytes: number;
  totalBytes: number;
  totalRows: number;
  quality: Ga4Quality;
  checked: boolean;
};
type Run = {
  id: string;
  site_id: string;
  team_id: string;
  user_id: string;
  state: string;
  config: string;
  checkpoint: string;
};
const propertyId = (v: unknown) => {
  if (typeof v !== "string" || !/^properties\/\d{1,20}$/.test(v))
    throw new HttpError(422, "请选择有效的 GA4 资源");
  return v;
};
const localDay = (tz: string) =>
  new Intl.DateTimeFormat("en-CA", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
export class Ga4Imports {
  private dispatching: Promise<void> | null = null;
  private worker?: ReturnType<typeof ga4Worker>;
  private stopping = false;
  constructor(
    private db: ControlDatabase,
    readonly google: GoogleIntegration,
    private queue: Ga4Queue,
    private dir: string,
  ) {}
  startWorker(url: string) {
    this.worker = ga4Worker(url, (job) => this.download(job));
  }
  private admin(userId: string, siteId: string) {
    const site = this.db.site(userId, siteId);
    this.db.requireTeamAdmin(userId, site.teamId);
    return site;
  }
  private request(
    userId: string,
    siteId: string,
    id: string,
    api: "admin" | "data",
    path: string,
    body?: object,
  ) {
    if (this.stopping) throw new HttpError(503, "导入将在重启后继续");
    return this.google.ga4Request(userId, siteId, id, api, path, body);
  }
  async properties(userId: string, siteId: string, token?: string) {
    this.admin(userId, siteId);
    const id = this.google.ga4Connection(userId, siteId);
    if (token && token.length > 4096) throw new HttpError(422, "分页标记无效");
    const q = new URLSearchParams({
      pageSize: "50",
      ...(token ? { pageToken: token } : {}),
    });
    const r = await this.request(
      userId,
      siteId,
      id,
      "admin",
      "accountSummaries?" + q,
    );
    return {
      properties: (r.accountSummaries || []).flatMap((a: any) =>
        (a.propertySummaries || [])
          .filter((p: any) => /^properties\/\d+$/.test(p.property))
          .map((p: any) => ({
            id: p.property,
            name: String(p.displayName || p.property).slice(0, 200),
            account: String(a.displayName || a.account).slice(0, 200),
          })),
      ),
      nextPageToken: r.nextPageToken || null,
    };
  }
  private async property(
    userId: string,
    siteId: string,
    property: string,
    id: string,
  ) {
    const p = await this.request(userId, siteId, id, "admin", property);
    if (p.name !== property) throw new HttpError(422, "Google 资源响应不一致");
    return {
      id: property,
      name: string(p.displayName || property, "GA4 name", 200),
      timezone: validTimezone(p.timeZone),
    };
  }
  async info(userId: string, siteId: string, value: unknown) {
    this.admin(userId, siteId);
    const id = this.google.ga4Connection(userId, siteId),
      property = propertyId(value),
      p = await this.property(userId, siteId, property, id),
      until = new Date(Date.parse(localDay(p.timezone)) - 86400000)
        .toISOString()
        .slice(0, 10);
    const dates = {
      dimensions: [{ name: "date" }],
      metrics: [{ name: "totalUsers" }],
      dateRanges: [{ startDate: "2015-08-14", endDate: until }],
      limit: "1",
    };
    const [first, last] = await Promise.all(
      [false, true].map((desc) =>
        this.request(userId, siteId, id, "data", property + ":runReport", {
          ...dates,
          orderBys: [{ dimension: { dimensionName: "date" }, desc }],
        }),
      ),
    );
    const convert = (r: any) => {
      const v = r.rows?.[0]?.dimensionValues?.[0]?.value;
      return typeof v === "string" && /^\d{8}$/.test(v)
        ? day(v.slice(0, 4) + "-" + v.slice(4, 6) + "-" + v.slice(6))
        : null;
    };
    return { ...p, firstDate: convert(first), lastDate: convert(last) };
  }
  async preview(
    userId: string,
    siteId: string,
    input: unknown,
    analytics: Analytics,
  ) {
    const site = this.admin(userId, siteId),
      v = object(input),
      property = propertyId(v.property),
      id = this.google.ga4Connection(userId, siteId),
      p = await this.property(userId, siteId, property, id),
      startDate = day(v.startDate),
      endDate = day(v.endDate);
    if (
      startDate > endDate ||
      startDate < "2015-08-14" ||
      endDate >= localDay(p.timezone) ||
      Date.parse(endDate) - Date.parse(startDate) > 3660 * 86400000
    )
      throw new HttpError(422, "请选择已结束的日期，单次导入最多十年");
    const [coverage, hosts] = await Promise.all([
      analytics("/imports/check", {
        teamId: site.teamId,
        siteId,
        timezone: p.timezone,
        startDate,
        endDate,
        datasets: ga4Reports.map((x) => x.dataset),
      }),
      this.request(userId, siteId, id, "data", property + ":runReport", {
        dimensions: [{ name: "hostName" }],
        metrics: [{ name: "screenPageViews" }],
        dateRanges: [{ startDate, endDate }],
        orderBys: [{ metric: { metricName: "screenPageViews" }, desc: true }],
        limit: "20",
      }),
    ]);
    return {
      property: p,
      startDate,
      endDate,
      siteTimezone: site.timezone,
      hosts: (hosts.rows || []).map((r: any) =>
        String(r.dimensionValues?.[0]?.value || "").slice(0, 500),
      ),
      moreHosts: Number(hosts.rowCount || 0) > 20,
      ...coverage,
    };
  }
  async create(
    userId: string,
    siteId: string,
    input: unknown,
    analytics: Analytics,
  ) {
    const site = this.admin(userId, siteId),
      v = object(input);
    if (v.confirmWholeProperty !== true)
      throw new HttpError(422, "请确认将整个 GA4 资源导入此站点");
    const preview = await this.preview(userId, siteId, v, analytics);
    if (!preview.canImport)
      throw new HttpError(409, "导入日期与已有数据重叠，请调整范围");
    const connectionId = this.google.ga4Connection(userId, siteId),
      config: Config = {
        property: preview.property.id,
        name: preview.property.name,
        timezone: preview.property.timezone,
        startDate: preview.startDate,
        endDate: preview.endDate,
        connectionId,
      };
    const id = crypto.randomUUID(),
      checkpoint: Checkpoint = {
        reportIndex: 0,
        day: config.startDate,
        fileBytes: 0,
        totalBytes: 0,
        totalRows: 0,
        quality: emptyGa4Quality(),
        checked: false,
      };
    this.db.sqlite.transaction(() => {
      const counts = this.db.sqlite
        .query<
          { total: number; team: number },
          [string]
        >("SELECT count(*) total,coalesce(sum(team_id=?),0) team FROM import_runs WHERE state!='revoked'")
        .get(site.teamId)!;
      if (counts.total >= 20 || counts.team >= 10)
        throw new HttpError(409, "导入数量已达上限，请先移除不再需要的导入");
      const same = this.db.sqlite
        .query(
          "SELECT 1 FROM ga4_import_runs g JOIN import_runs r ON r.id=g.id WHERE r.site_id=? AND r.state!='revoked' AND json_extract(g.config,'$.property')=? AND json_extract(g.config,'$.startDate')<=? AND json_extract(g.config,'$.endDate')>=? LIMIT 1",
        )
        .get(siteId, config.property, config.endDate, config.startDate);
      if (same)
        throw new HttpError(
          409,
          "已有相同资源的重叠导入，请继续原任务或先移除",
        );
      this.db.sqlite
        .query(
          "INSERT INTO import_runs(id,site_id,team_id,user_id,timezone,filename,bytes,state,created_at,source) VALUES (?,?,?,?,?,?,0,'ga4-download',?,'ga4')",
        )
        .run(
          id,
          siteId,
          site.teamId,
          userId,
          config.timezone,
          `GA4 · ${config.name} · ${config.startDate} — ${config.endDate}`,
          Date.now(),
        );
      this.db.sqlite
        .query("INSERT INTO ga4_import_runs VALUES (?,?,?,?,NULL)")
        .run(
          id,
          JSON.stringify(config),
          JSON.stringify(checkpoint),
          JSON.stringify({
            rows: 0,
            date: config.startDate,
            dataset: ga4Reports[0]!.dataset,
            offset: 0,
          }),
        );
      this.db.sqlite
        .query(
          "INSERT INTO outbox(id,kind,payload,created_at) VALUES (?,'import-ga4',?,?)",
        )
        .run(
          id,
          JSON.stringify({ id, siteId, teamId: site.teamId }),
          Date.now(),
        );
    })();
    void this.dispatch();
    return { id, state: "ga4-download" };
  }
  dispatch() {
    if (this.dispatching) return this.dispatching;
    this.dispatching = (async () => {
      const pending = this.db.sqlite
        .query<
          { id: string; payload: string },
          []
        >("SELECT id,payload FROM outbox WHERE kind='import-ga4' AND dispatched_at IS NULL ORDER BY created_at LIMIT 20")
        .all();
      for (const item of pending) {
        await this.queue.add(JSON.parse(item.payload));
        this.db.sqlite
          .query(
            "UPDATE outbox SET dispatched_at=? WHERE id=? AND kind='import-ga4' AND payload=?",
          )
          .run(Date.now(), item.id, item.payload);
      }
    })()
      .catch(() => {})
      .finally(() => (this.dispatching = null));
    return this.dispatching;
  }
  async state(id: string) {
    return this.queue.state(id);
  }
  async retry(userId: string, siteId: string, id: string) {
    this.admin(userId, siteId);
    const run = this.db.sqlite
      .query<
        Run,
        [string, string]
      >("SELECT r.*,g.config,g.checkpoint FROM import_runs r JOIN ga4_import_runs g ON g.id=r.id WHERE r.id=? AND r.site_id=? AND r.state='ga4-download'")
      .get(id, siteId);
    if (!run) throw new HttpError(409, "任务已移除或已进入校验阶段");
    if ((await this.queue.state(id)) !== "failed")
      throw new HttpError(409, "仅失败任务可以重试");
    const cfg = JSON.parse(run.config) as Config;
    cfg.connectionId = this.google.ga4Connection(userId, siteId);
    this.db.sqlite
      .query("UPDATE import_runs SET user_id=? WHERE id=?")
      .run(userId, id);
    this.db.sqlite
      .query("UPDATE ga4_import_runs SET config=?,error=NULL WHERE id=?")
      .run(JSON.stringify(cfg), id);
    await this.queue.retry(id);
    return { id, state: "ga4-download" };
  }
  async remove(id: string) {
    await this.dispatch();
    await this.queue.remove(id);
  }
  async download(job: Ga4Job) {
    const run = this.db.sqlite
      .query<
        Run,
        [string]
      >("SELECT r.*,g.config,g.checkpoint FROM import_runs r JOIN ga4_import_runs g ON g.id=r.id WHERE r.id=?")
      .get(job.id);
    if (!run || run.site_id !== job.siteId || run.team_id !== job.teamId)
      throw new HttpError(404, "GA4 import not found");
    if (run.state === "queued") return { alreadyAccepted: true };
    if (run.state !== "ga4-download") throw new HttpError(409, "导入已移除");
    const config = JSON.parse(run.config) as Config;
    let cp = JSON.parse(run.checkpoint) as Checkpoint;
    const dir = importDirectory(this.dir, job.id);
    const request = (api: "admin" | "data", path: string, body?: object) =>
      this.request(
        run.user_id,
        run.site_id,
        config.connectionId,
        api,
        path,
        body,
      );
    const save = () =>
      this.db.sqlite
        .query("UPDATE ga4_import_runs SET checkpoint=?,error=NULL WHERE id=?")
        .run(JSON.stringify(cp), job.id);
    try {
      const site = this.admin(run.user_id, run.site_id);
      if (site.teamId !== job.teamId)
        throw new HttpError(409, "站点团队已改变");
      const property = await this.property(
        run.user_id,
        run.site_id,
        config.property,
        config.connectionId,
      );
      if (property.timezone !== config.timezone)
        throw new HttpError(409, "GA4 时区已改变，请重新创建导入");
      if (!cp.checked) {
        const metadata = await request("data", config.property + "/metadata");
        const dims = new Set(
            (metadata.dimensions || []).map((x: any) => x.apiName),
          ),
          metrics = new Set(
            (metadata.metrics || []).map((x: any) => x.apiName),
          );
        for (const report of ga4Reports) {
          if (
            report.dimensions.some((x) => !dims.has(x)) ||
            report.metrics.some((x) => !metrics.has(x))
          )
            throw new HttpError(422, "GA4 资源缺少导入所需的字段");
          const compat = await request(
            "data",
            config.property + ":checkCompatibility",
            ga4Shape(report),
          );
          for (const [kind, names] of [
            ["dimension", report.dimensions],
            ["metric", report.metrics],
          ] as const) {
            for (const name of names) {
              if (
                !(compat[kind + "Compatibilities"] || []).some(
                  (x: any) =>
                    x[kind + "Metadata"]?.apiName === name &&
                    x.compatibility === "COMPATIBLE",
                )
              )
                throw new HttpError(422, "GA4 报表维度与指标不兼容");
            }
          }
        }
        cp.checked = true;
        save();
      }
      await mkdir(dir, { recursive: true, mode: 0o700 });
      for (; cp.reportIndex < ga4Reports.length; ) {
        const report = ga4Reports[cp.reportIndex]!,
          file = ga4File(report, config.startDate, config.endDate),
          path = join(dir, file.filename);
        const handle = await open(path, cp.fileBytes ? "r+" : "w+", 0o600);
        try {
          if ((await handle.stat()).size < cp.fileBytes)
            throw new HttpError(409, "已保存的下载文件不完整，请重新创建导入");
          await handle.truncate(cp.fileBytes);
          let position = cp.fileBytes;
          const write = async (text: string) => {
            // After a handoff gave up on this job, the new owner downloads into the same file.
            if (this.stopping) throw new HttpError(503, "导入将在重启后继续");
            const bytes = Buffer.from(text);
            let n = 0;
            while (n < bytes.length) {
              const r = await handle.write(
                bytes,
                n,
                bytes.length - n,
                position + n,
              );
              if (!r.bytesWritten) throw new Error("write failed");
              n += r.bytesWritten;
            }
            position += n;
          };
          if (!position) await write(csvLine(file.columns));
          for (let date = cp.day; date <= config.endDate; date = cp.day) {
            let offset = 0,
              rowCount: number | undefined,
              rowsThisDay = 0,
              quality = structuredClone(cp.quality),
              lastDimensions: string | undefined;
            const byteStart = cp.fileBytes;
            do {
              const response = await request(
                  "data",
                  config.property + ":runReport",
                  ga4Request(report, date, offset),
                ),
                rows = ga4Rows(report, file, response, date),
                count = Number(response.rowCount || 0);
              if (
                !Number.isSafeInteger(count) ||
                count < 0 ||
                count > 10_000_000 ||
                (rowCount !== undefined && rowCount !== count)
              )
                throw new HttpError(
                  409,
                  "Google 报表分页期间发生变化，请重试当天",
                );
              rowCount = count;
              if (
                (!rows.length && offset < count) ||
                offset + rows.length > count
              )
                throw new HttpError(422, "Google 分页未返回完整数据");
              for (const raw of response.rows || []) {
                const key = JSON.stringify(raw.dimensionValues);
                if (key === lastDimensions)
                  throw new HttpError(
                    409,
                    "Google 分页出现重复维度，请重试当天",
                  );
                lastDimensions = key;
              }
              quality = mergeGa4Quality(
                quality,
                response.metadata,
                config.timezone,
              );
              for (const row of rows) {
                await write(csvLine(file.columns.map((c) => row[c] ?? null)));
                if (
                  cp.totalBytes + position - byteStart >
                  importLimits.compressedBytes
                )
                  throw new HttpError(
                    413,
                    "GA4 导入超过 512 MiB，请缩小日期范围",
                  );
              }
              rowsThisDay += rows.length;
              if (cp.totalRows + rowsThisDay > 10_000_000)
                throw new HttpError(413, "GA4 导入超过千万行，请缩小日期范围");
              offset += rows.length;
              this.db.sqlite
                .query("UPDATE ga4_import_runs SET progress=? WHERE id=?")
                .run(
                  JSON.stringify({
                    dataset: report.dataset,
                    date,
                    offset,
                    total: count,
                    rows: cp.totalRows + rowsThisDay,
                    quality,
                    quota: response.propertyQuota || null,
                  }),
                  job.id,
                );
            } while (offset < rowCount!);
            // Commit only complete days. A retry truncates partial pages and replaces that day.
            await handle.sync();
            const directory = await open(dir, "r");
            try {
              await directory.sync();
            } finally {
              await directory.close();
            }
            cp = {
              ...cp,
              day: nextDay(date),
              fileBytes: position,
              totalBytes: cp.totalBytes + position - byteStart,
              totalRows: cp.totalRows + rowsThisDay,
              quality,
            };
            save();
          }
        } finally {
          await handle.close();
        }
        cp = {
          ...cp,
          reportIndex: cp.reportIndex + 1,
          day: config.startDate,
          fileBytes: 0,
        };
        save();
      }
      const sources = [];
      for (const report of ga4Reports) {
        const file = ga4File(report, config.startDate, config.endDate);
        sources.push({
          filename: file.filename,
          ...(await sourceDigest(join(dir, file.filename))),
        });
      }
      if (sources.reduce((n, x) => n + x.bytes, 0) !== cp.totalBytes)
        throw new HttpError(409, "下载文件大小与检查点不符");
      const manifest: Ga4SpoolManifest = {
        spec: {
          id: job.id,
          siteId: job.siteId,
          teamId: job.teamId,
          timezone: config.timezone,
          source: "ga4:" + config.property,
        },
        sources,
      };
      const content = JSON.stringify(manifest),
        sha = createHash("sha256").update(content).digest("hex");
      const handle = await open(join(dir, "manifest.part"), "w", 0o600);
      try {
        await handle.writeFile(content);
        await handle.sync();
      } finally {
        await handle.close();
      }
      await rename(join(dir, "manifest.part"), join(dir, "manifest.json"));
      const directory = await open(dir, "r");
      try {
        await directory.sync();
      } finally {
        await directory.close();
      }
      if (
        this.google.ga4Connection(run.user_id, run.site_id) !==
        config.connectionId
      )
        throw new HttpError(409, "Google 连接已改变，请确认后重试");
      this.db.sqlite.transaction(() => {
        this.db.sqlite
          .query(
            "UPDATE import_runs SET state='queued',bytes=?,manifest_sha256=? WHERE id=? AND state='ga4-download'",
          )
          .run(cp.totalBytes, sha, job.id);
        this.db.sqlite
          .query(
            "INSERT INTO outbox(id,kind,payload,created_at) VALUES (?,'import-csv',?,?) ON CONFLICT(id) DO UPDATE SET kind=excluded.kind,payload=excluded.payload,created_at=excluded.created_at,dispatched_at=NULL",
          )
          .run(
            job.id,
            JSON.stringify({ ...job, manifestSha256: sha }),
            Date.now(),
          );
      })();
      return { id: job.id, state: "queued" };
    } catch (e) {
      this.db.sqlite
        .query("UPDATE ga4_import_runs SET error=? WHERE id=?")
        .run(
          e instanceof HttpError
            ? e.message
            : "GA4 下载失败；已完成日期已保留，可以重试。",
          job.id,
        );
      throw e;
    }
  }
  async close() {
    this.stopping = true;
    await this.worker?.close();
    await this.queue.close();
  }
  abort() {
    this.stopping = true;
    this.worker?.abort();
    this.queue.abort();
  }
}
