import type { Ga4Imports } from "./ga4";
import { createHash } from "node:crypto";
import { mkdir, open, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import type { ControlDatabase } from "@evumi/db";
import { ImportQueue, type ImportJob } from "@evumi/queue";
import { HttpError, object, validTimezone } from "@evumi/shared";
import {
  importDirectory,
  importLimits,
  parseFilename,
  validUmamiRange,
  type SpoolManifest,
} from "@evumi/imports";
type Run = {
  id: string;
  site_id: string;
  team_id: string;
  timezone: string;
  filename: string;
  bytes: number;
  state: string;
  source: string;
  manifest_sha256: string | null;
  created_at: number;
};
type Analytics = (path: string, payload: unknown) => Promise<any>;
/** Uploaded sources. GA4 runs are created by the Google import and never uploaded here. */
const uploadSources = ["plausible-csv", "umami"] as const;
type UploadSource = (typeof uploadSources)[number];
export class ImportService {
  private uploads = new Set<string>();
  private dispatching: Promise<void> | null = null;
  constructor(
    private db: ControlDatabase,
    private queue: ImportQueue,
    private dir: string,
    private ga4?: Ga4Imports,
  ) {}
  private authorize(userId: string, siteId: string, manage = false) {
    const site = this.db.site(userId, siteId);
    if (manage) this.db.requireTeamAdmin(userId, site.teamId);
    return site;
  }
  private run(siteId: string, id: string) {
    const row = this.db.sqlite
      .query<
        Run,
        [string, string]
      >("SELECT * FROM import_runs WHERE site_id=? AND id=?")
      .get(siteId, id);
    if (!row) throw new HttpError(404, "Import not found");
    return row;
  }
  create(userId: string, siteId: string, body: unknown) {
    const site = this.authorize(userId, siteId, true),
      input = object(body),
      filename = input.filename;
    if (
      typeof filename !== "string" ||
      filename.length > 200 ||
      /[\x00-\x1f/\\]/.test(filename)
    )
      throw new HttpError(422, "Invalid import filename");
    const source = (input.source ?? "plausible-csv") as UploadSource;
    if (!uploadSources.includes(source))
      throw new HttpError(422, "Unsupported import source");
    // An Umami export has no naming rule; its columns are checked when it is read.
    if (source === "umami") {
      if (!/\.(?:csv|csv\.gz|zip)$/i.test(filename))
        throw new HttpError(422, "Umami imports accept a .csv or .csv.gz export, or a .zip of .csv files");
    } else if (!/\.zip$/i.test(filename)) parseFilename(filename.replace(/\.gz$/, ""));
    const bytes = Number(input.bytes),
      timezone = validTimezone(input.timezone ?? site.timezone);
    if (
      !Number.isSafeInteger(bytes) ||
      bytes < 1 ||
      bytes > importLimits.compressedBytes
    )
      throw new HttpError(
        413,
        "Import file must be between 1 byte and 512 MiB",
      );
    const id = crypto.randomUUID();
    this.db.sqlite.transaction(() => {
      const counts = this.db.sqlite
        .query<
          { total: number; team: number },
          [string]
        >("SELECT count(*) total,coalesce(sum(team_id=?),0) team FROM import_runs WHERE state!='revoked'")
        .get(site.teamId)!;
      if (counts.total >= 20 || counts.team >= 10)
        throw new HttpError(
          409,
          "Import storage limit reached; remove unused imports first",
        );
      this.db.sqlite
        .query(
          "INSERT INTO import_runs(id,site_id,team_id,user_id,timezone,filename,bytes,state,created_at,source) VALUES (?,?,?,?,?,?,?,'uploading',?,?)",
        )
        .run(
          id,
          siteId,
          site.teamId,
          userId,
          timezone,
          filename,
          bytes,
          Date.now(),
          source,
        );
    })();
    return { id, state: "uploading" };
  }
  /**
   * The optional date range of an Umami upload travels with the upload request and is sealed
   * into the spool manifest, together with the site's own domains (internal referrers).
   */
  private umamiOptions(site: { id: string; domain: string }, request: Request) {
    const query = new URL(request.url).searchParams;
    const hostnames = this.db.sqlite
      .query<{ domain: string }, [string]>("SELECT domain FROM site_domains WHERE site_id=? ORDER BY domain LIMIT 20")
      .all(site.id)
      .map((row) => row.domain);
    return validUmamiRange({
      ...(query.get("startDate") ? { startDate: query.get("startDate") } : {}),
      ...(query.get("endDate") ? { endDate: query.get("endDate") } : {}),
      hostnames: [...new Set([site.domain, ...hostnames])].filter((name) => !name.includes("/")),
    });
  }
  async upload(userId: string, siteId: string, id: string, request: Request) {
    const site = this.authorize(userId, siteId, true);
    const run = this.run(siteId, id);
    // A lost HTTP response must not make a durably accepted upload look failed on retry.
    // The run is immutable once queued; replay never replaces its stored source.
    if (run.state === "queued")
      return { id, state: "queued", alreadyAccepted: true };
    if (run.state !== "uploading")
      throw new HttpError(409, "Import upload was removed");
    if (this.uploads.has(id) || this.uploads.size >= 2)
      throw new HttpError(409, "Another upload is in progress");
    if (!uploadSources.includes(run.source as UploadSource))
      throw new HttpError(409, "This import does not accept an upload");
    const umami = run.source === "umami" ? this.umamiOptions(site, request) : undefined;
    if (!request.body) throw new HttpError(422, "Missing import file");
    if (
      request.headers.has("content-length") &&
      Number(request.headers.get("content-length")) !== run.bytes
    )
      throw new HttpError(422, "Upload size does not match");
    this.uploads.add(id);
    const dir = importDirectory(this.dir, id),
      tmp = join(dir, "upload.part");
    let handle: Awaited<ReturnType<typeof open>> | undefined,
      reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await rm(tmp, { force: true });
      handle = await open(tmp, "wx", 0o600);
      const hash = createHash("sha256");
      let bytes = 0;
      reader = request.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > run.bytes)
          throw new HttpError(413, "Import exceeds declared upload size");
        hash.update(value);
        let offset = 0;
        while (offset < value.byteLength) {
          const { bytesWritten } = await handle.write(value, offset);
          if (!bytesWritten) throw new Error("Import disk write failed");
          offset += bytesWritten;
        }
      }
      if (bytes !== run.bytes)
        throw new HttpError(422, "Incomplete import upload");
      await handle.sync();
      await handle.close();
      handle = undefined;
      await rename(tmp, join(dir, "source.bin"));
      const manifest: SpoolManifest = {
        spec: {
          id,
          teamId: run.team_id,
          siteId,
          timezone: run.timezone,
          source: run.source,
        },
        filename: run.filename,
        bytes,
        sha256: hash.digest("hex"),
        ...(umami ? { umami } : {}),
      };
      const content = JSON.stringify(manifest),
        manifestSha256 = createHash("sha256").update(content).digest("hex");
      const meta = await open(join(dir, "manifest.part"), "w", 0o600);
      try {
        await meta.writeFile(content);
        await meta.sync();
      } finally {
        await meta.close();
      }
      await rename(join(dir, "manifest.part"), join(dir, "manifest.json"));
      const directory = await open(dir, "r");
      try {
        await directory.sync();
      } finally {
        await directory.close();
      }
      const job: ImportJob = {
        id,
        teamId: run.team_id,
        siteId,
        manifestSha256,
      };
      this.db.sqlite.transaction(() => {
        this.db.sqlite
          .query(
            "UPDATE import_runs SET state='queued',manifest_sha256=? WHERE id=?",
          )
          .run(manifestSha256, id);
        this.db.sqlite
          .query(
            "INSERT INTO outbox(id,kind,payload,created_at) VALUES (?,'import-csv',?,?)",
          )
          .run(id, JSON.stringify(job), Date.now());
      })();
      // The durable outbox retries Redis outages after returning the accepted upload.
      void this.dispatch();
      return { id, state: "queued" };
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw new HttpError(
        503,
        "Import upload could not be saved; retry the upload",
      );
    } finally {
      await reader?.cancel().catch(() => {});
      await handle?.close().catch(() => {});
      await rm(tmp, { force: true }).catch(() => {});
      this.uploads.delete(id);
    }
  }
  dispatch() {
    if (this.dispatching) return this.dispatching;
    this.dispatching = (async () => {
      const pending = this.db.sqlite
        .query<
          { id: string; payload: string },
          []
        >("SELECT id,payload FROM outbox WHERE kind='import-csv' AND dispatched_at IS NULL ORDER BY created_at LIMIT 20")
        .all();
      for (const item of pending) {
        await this.queue.add(JSON.parse(item.payload));
        this.db.sqlite
          .query(
            "UPDATE outbox SET dispatched_at=? WHERE id=? AND kind='import-csv' AND payload=?",
          )
          .run(Date.now(), item.id, item.payload);
      }
    })()
      .catch(() => {})
      .finally(() => {
        this.dispatching = null;
      });
    return this.dispatching;
  }
  async list(userId: string, siteId: string, analytics: Analytics) {
    const site = this.authorize(userId, siteId),
      runs = this.db.sqlite
        .query<
          Run,
          [string]
        >("SELECT * FROM import_runs WHERE site_id=? ORDER BY created_at DESC LIMIT 100")
        .all(siteId);
    if (!runs.length) return [];
    const manifests = (await analytics("/imports/list", {
      teamId: site.teamId,
      siteId,
    })) as Record<string, any>[];
    return Promise.all(
      runs.map(async (r) => {
        const ga4 = this.db.sqlite
          .query<
            {
              config: string;
              progress: string;
              checkpoint: string;
              error: string | null;
            },
            [string]
          >("SELECT * FROM ga4_import_runs WHERE id=?")
          .get(r.id);
        if (r.state === "ga4-download") {
          const queueState = await this.ga4?.state(r.id);
          return {
            id: r.id,
            source: r.source,
            filename: r.filename,
            timezone: r.timezone,
            bytes: r.bytes,
            createdAt: r.created_at,
            state:
              queueState === "failed"
                ? "failed"
                : queueState === "delayed"
                  ? "waiting-quota"
                  : "downloading",
            error: ga4?.error,
            summary: null,
            queueState,
            ga4: ga4
              ? {
                  property: JSON.parse(ga4.config).property,
                  progress: JSON.parse(ga4.progress),
                }
              : null,
          };
        }
        const m = manifests.find((m) => m.id === r.id),
          job = r.state === "queued" ? await this.queue.state(r.id) : null;
        const state =
          r.state === "revoked"
            ? "revoked"
            : m?.state === "published" || m?.state === "ready"
              ? m.state
              : job?.state === "failed"
                ? "failed"
                : m?.state === "staging" || job?.state === "active"
                  ? "processing"
                  : r.state;
        return {
          id: r.id,
          source: r.source,
          filename: r.filename,
          timezone: r.timezone,
          bytes: r.bytes,
          createdAt: r.created_at,
          state,
          error: m?.error || job?.error,
          summary: m?.summary ? JSON.parse(m.summary) : null,
          queueState: job?.state,
          ga4: ga4
            ? {
                quality: JSON.parse(ga4.checkpoint).quality,
                property: JSON.parse(ga4.config).property,
              }
            : null,
        };
      }),
    );
  }
  async action(
    userId: string,
    siteId: string,
    id: string,
    action: "preview" | "publish" | "revoke" | "retry",
    analytics: Analytics,
    options: { nativePolicy?: 'preserve-sequences' } = {},
  ) {
    const site = this.authorize(userId, siteId, action !== "preview" || options.nativePolicy !== undefined),
      run = this.run(siteId, id);
    // Explicit operator migration policy. Ordinary UI/API publication continues
    // to reject overlapping raw data unless an authorized caller opts in.
    if (options.nativePolicy !== undefined && (options.nativePolicy !== 'preserve-sequences' || !['preview','publish'].includes(action) || run.source !== 'ga4' || run.state !== 'queued')) throw new HttpError(422, 'Native precedence requires a completed GA4 import');
    if (run.state === "revoked") {
      if (action !== "revoke") throw new HttpError(409, "Import was removed");
      await rm(importDirectory(this.dir, id), { recursive: true, force: true });
      return { id, state: "revoked" };
    }
    if (action === "retry") {
      if (run.state === "ga4-download" && this.ga4)
        return this.ga4.retry(userId, siteId, id);
      await this.queue.retry(id);
      return { id, state: "queued" };
    }
    if (action === "revoke") {
      if (this.uploads.has(id))
        throw new HttpError(409, "Upload is in progress");
      if (run.source === "ga4") await this.ga4?.remove(id);
      await this.dispatch();
      await this.queue.remove(id);
      if (!["uploading", "ga4-download"].includes(run.state)) {
        try {
          await analytics("/imports/revoke", {
            teamId: site.teamId,
            siteId,
            id,
          });
        } catch (error) {
          if (!(error instanceof HttpError) || error.status !== 404)
            throw error;
        }
      }
      this.db.sqlite.transaction(() => {
        this.db.sqlite
          .query("UPDATE import_runs SET state='revoked' WHERE id=?")
          .run(id);
        this.db.sqlite.query("DELETE FROM outbox WHERE id=?").run(id);
      })();
      await rm(importDirectory(this.dir, id), { recursive: true, force: true });
      return { id, state: "revoked" };
    }
    return analytics(`/imports/${action}`, { teamId: site.teamId, siteId, id, ...options });
  }
  async report(
    userId: string,
    siteId: string,
    input: unknown,
    analytics: Analytics,
  ) {
    const site = this.authorize(userId, siteId);
    return analytics("/imports/report", {
      ...object(input),
      siteId,
      teamId: site.teamId,
    });
  }
  async close() {
    if (this.dispatching) await this.dispatching;
    await this.queue.close();
  }
  abort() { this.queue.abort(); }
}
