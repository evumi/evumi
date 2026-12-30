import { constants } from "node:fs";
import { mkdir, open, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { createHash } from "node:crypto";
import type { ControlDatabase } from "@evumi/db";
import type { ImportJob, ImportQueue } from "@evumi/queue";
import { HttpError, object, validTimezone } from "@evumi/shared";
import { importDirectory } from "@evumi/imports";
import {
  ceLimits,
  ceUploadChunkBytes,
  sha,
  validCeManifest,
  readCePackageHeader,
  fileBytes,
  type CeManifest,
  type CeSpoolDescriptor,
} from "@evumi/imports/ce";

import {
  previewCeConfiguration,
  applyCeConfiguration,
  rollbackCeConfiguration,
  ceConfigurationApplication,
  type CeConfigurationSource,
} from "./ce-configuration";

type Analytics = (path: string, payload: unknown) => Promise<any>;
type Run = {
  id: string;
  site_id: string;
  team_id: string;
  source_site_id: string;
  timezone: string;
  start_at: number;
  end_at: number;
  snapshot_id: string;
  manifest_sha256: string;
  spool_sha256: string | null;
  bytes: number;
  state: string;
  created_at: number;
};
const runColumns =
  "id,site_id,team_id,source_site_id,timezone,start_at,end_at,snapshot_id,manifest_sha256,spool_sha256,bytes,state,created_at";
type FileRow = {
  filename: string;
  bytes: number;
  sha256: string;
  received: number;
  verified: number;
};
async function syncDir(dir: string) {
  const f = await open(dir, "r");
  try {
    await f.sync();
  } finally {
    await f.close();
  }
}
async function atomicFile(dir: string, name: string, content: string) {
  const path = join(dir, name + ".tmp"),
    handle = await open(
      path,
      constants.O_CREAT |
        constants.O_TRUNC |
        constants.O_WRONLY |
        constants.O_NOFOLLOW,
      0o600,
    );
  try {
    await handle.writeFile(content);
    await handle.sync();
  } finally {
    await handle.close();
  }
  await rename(path, join(dir, name));
  await syncDir(dir);
}
/** One control process owns uploads/outbox; DuckDB remains exclusively in the analytics process. */
export class CeImportService {
  private busy = new Set<string>();
  private uploading = 0;
  private dispatching: Promise<void> | null = null;
  private creating = false;
  private metadataReaders = 0;
  constructor(
    private db: ControlDatabase,
    private queue: ImportQueue,
    private root: string,
    private quotaBytes = 8 * 1024 ** 3,
  ) {
    if (
      !Number.isSafeInteger(quotaBytes) ||
      quotaBytes < 1 ||
      quotaBytes > ceLimits.totalBytes
    )
      throw new Error("Invalid CE import spool quota");
  }
  private authorize(user: string, siteId: string, manage = true) {
    const site = this.db.site(user, siteId);
    if (manage) this.db.requireTeamAdmin(user, site.teamId);
    return site;
  }
  private run(siteId: string, id: string) {
    const r = this.db.sqlite
      .query<
        Run,
        [string, string]
      >(`SELECT ${runColumns} FROM ce_import_runs WHERE site_id=? AND id=?`)
      .get(siteId, id);
    if (!r) throw new HttpError(404, "CE import not found");
    return r;
  }
  private files(id: string) {
    return this.db.sqlite
      .query<
        FileRow,
        [string]
      >("SELECT filename,bytes,sha256,received,verified FROM ce_import_files WHERE run_id=? ORDER BY filename")
      .all(id);
  }
  private async locked<T>(id: string, fn: () => Promise<T>) {
    if (this.busy.has(id))
      throw new HttpError(409, "CE import is busy; retry shortly");
    this.busy.add(id);
    try {
      return await fn();
    } finally {
      this.busy.delete(id);
    }
  }
  // Metadata is read incrementally too: Content-Length is not a trusted memory bound.
  async metadata(user: string, siteId: string, request: Request) {
    this.authorize(user, siteId);
    if (!request.body) throw new HttpError(422, "Missing CE manifest");
    if (this.metadataReaders >= 1)
      throw new HttpError(409, "Another CE manifest is being read");
    this.metadataReaders++;
    const reader = request.body.getReader(),
      chunks: Uint8Array[] = [];
    let bytes = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.length;
        if (bytes > ceLimits.manifestBytes * 2 + 8192)
          throw new HttpError(413, "CE manifest exceeds limit");
        chunks.push(value);
      }
    } finally {
      await reader.cancel().catch(() => {});
      this.metadataReaders--;
    }
    let input: unknown;
    try {
      input = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      throw new HttpError(422, "Invalid CE metadata");
    }
    return this.create(user, siteId, input);
  }
  async create(user: string, siteId: string, body: unknown) {
    const site = this.authorize(user, siteId),
      input = object(body);
    if (this.creating)
      throw new HttpError(409, "Another CE package is being registered");
    const raw = input.manifestText;
    if (
      typeof raw !== "string" ||
      Buffer.byteLength(raw) > ceLimits.manifestBytes ||
      sha(raw) !== input.manifestChecksum
    )
      throw new HttpError(422, "CE manifest checksum or size mismatch");
    let manifest: CeManifest;
    try {
      manifest = validCeManifest(JSON.parse(raw));
    } catch {
      throw new HttpError(
        422,
        "Unsupported or invalid CE manifest; export a complete CE v3.2.1 snapshot",
      );
    }
    const source = input.sourceSiteId,
      start = input.start,
      end = input.end,
      timezone = validTimezone(input.timezone);
    if (
      manifest.state !== "complete" ||
      typeof source !== "string" ||
      !manifest.siteIds.includes(source) ||
      typeof start !== "number" ||
      typeof end !== "number" ||
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(end) ||
      start < 0 ||
      start >= end ||
      end > Date.now()
    )
      throw new HttpError(422, "Invalid CE source mapping or UTC range");
    const bytes =
      manifest.config.bytes +
      manifest.files.reduce((n, f) => n + f.bytes, 0) +
      Buffer.byteLength(raw) +
      65;
    this.creating = true;
    try {
      const id = this.db.sqlite.transaction(() => {
        const existing = this.db.sqlite
          .query<
            { id: string },
            any[]
          >("SELECT id FROM ce_import_runs WHERE site_id=? AND manifest_sha256=? AND source_site_id=? AND timezone=? AND start_at=? AND end_at=? AND state NOT IN ('revoked','revoking')")
          .get(siteId, input.manifestChecksum, source, timezone, start, end);
        if (existing) return existing.id;
        const quota = this.db.sqlite
          .query<
            { count: number; bytes: number },
            []
          >("SELECT count(*) count,coalesce(sum(bytes),0) bytes FROM ce_import_runs WHERE state!='revoked'")
          .get()!;
        if (quota.count >= 20 || quota.bytes + bytes > this.quotaBytes)
          throw new HttpError(
            409,
            "CE import storage quota reached; remove unused imports or raise CE_IMPORT_SPOOL_BYTES",
          );
        const id = crypto.randomUUID();
        this.db.sqlite
          .query(
            "INSERT INTO ce_import_runs(id,site_id,team_id,user_id,source_site_id,timezone,start_at,end_at,snapshot_id,manifest,manifest_sha256,bytes,state,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,'uploading',?)",
          )
          .run(
            id,
            siteId,
            site.teamId,
            user,
            source,
            timezone,
            start,
            end,
            manifest.snapshotId,
            raw,
            String(input.manifestChecksum),
            bytes,
            Date.now(),
          );
        const insert = this.db.sqlite.query(
          "INSERT INTO ce_import_files(run_id,filename,bytes,sha256) VALUES (?,?,?,?)",
        );
        for (const f of [manifest.config, ...manifest.files])
          insert.run(id, f.filename, f.bytes, f.sha256);
        return id;
      })();
      return await this.locked(id, async () => {
        const run = this.run(siteId, id);
        if (run.state === "uploading") {
          const dir = join(importDirectory(this.root, id), "package");
          await mkdir(dir, { recursive: true, mode: 0o700 });
          await atomicFile(dir, "manifest.json", raw);
          await atomicFile(
            dir,
            "manifest.sha256",
            String(input.manifestChecksum) + "\n",
          );
          await syncDir(importDirectory(this.root, id));
          await syncDir(this.root);
        }
        return {
          id,
          state: run.state,
          chunkBytes: ceUploadChunkBytes,
          files: this.files(id),
        };
      });
    } finally {
      this.creating = false;
    }
  }
  async upload(
    user: string,
    siteId: string,
    id: string,
    filename: string,
    offset: number,
    request: Request,
  ) {
    this.authorize(user, siteId);
    if (this.uploading >= 2)
      throw new HttpError(409, "Another upload is in progress");
    return this.locked(id, async () => {
      const run = this.run(siteId, id);
      if (run.state !== "uploading")
        throw new HttpError(409, "CE package is frozen or removed");
      const f = this.db.sqlite
        .query<
          FileRow,
          [string, string]
        >("SELECT * FROM ce_import_files WHERE run_id=? AND filename=?")
        .get(id, filename);
      if (!f) throw new HttpError(422, "File is not in the CE manifest");
      if (!Number.isSafeInteger(offset) || offset < 0 || offset > f.received)
        throw new HttpError(409, "CE upload offset mismatch");
      if (offset < f.received || f.verified) {
        await request.body?.cancel();
        return { received: f.received, verified: !!f.verified };
      }
      if (!request.body) throw new HttpError(422, "Missing upload chunk");
      const expected = Math.min(ceUploadChunkBytes, f.bytes - offset);
      if (expected <= 0)
        throw new HttpError(409, "CE file awaits checksum verification");
      this.uploading++;
      const path = join(importDirectory(this.root, id), "package", f.filename);
      let handle: Awaited<ReturnType<typeof open>> | undefined,
        reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
      try {
        handle = await open(
          path,
          constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW,
          0o600,
        );
        const stat = await handle.stat();
        if (!stat.isFile() || stat.size < offset)
          throw new HttpError(
            409,
            "Saved CE chunk is missing; remove this run and upload again",
          );
        // Discard an unacknowledged tail left by interruption. The committed prefix is immutable.
        await handle.truncate(offset);
        reader = request.body.getReader();
        let count = 0;
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (count + value.length > expected)
            throw new HttpError(413, "CE chunk exceeds declared size");
          let written = 0;
          while (written < value.length) {
            const result = await handle.write(
              value,
              written,
              value.length - written,
              offset + count + written,
            );
            if (!result.bytesWritten) throw new Error("Disk write failed");
            written += result.bytesWritten;
          }
          count += value.length;
        }
        if (count !== expected)
          throw new HttpError(
            422,
            "Incomplete CE chunk; retry at the same offset",
          );
        await handle.sync();
        await syncDir(join(importDirectory(this.root, id), "package"));
        let verified = false;
        if (offset + count === f.bytes) {
          const hash = createHash("sha256");
          for await (const chunk of fileBytes(path)) hash.update(chunk);
          if (hash.digest("hex") !== f.sha256) {
            await handle.truncate(0);
            await handle.sync();
            this.db.sqlite
              .query(
                "UPDATE ce_import_files SET received=0,verified=0 WHERE run_id=? AND filename=?",
              )
              .run(id, filename);
            throw new HttpError(
              422,
              "CE checksum mismatch; reselect the original export directory and retry",
            );
          }
          verified = true;
        }
        this.db.sqlite
          .query(
            "UPDATE ce_import_files SET received=?,verified=? WHERE run_id=? AND filename=?",
          )
          .run(offset + count, Number(verified), id, filename);
        return { received: offset + count, verified };
      } catch (e) {
        if (e instanceof HttpError) throw e;
        throw new HttpError(
          503,
          "CE upload interrupted; retry with the original directory",
        );
      } finally {
        await reader?.cancel().catch(() => {});
        await handle?.close().catch(() => {});
        this.uploading--;
      }
    });
  }
  async complete(user: string, siteId: string, id: string) {
    this.authorize(user, siteId);
    return this.locked(id, async () => {
      const r = this.run(siteId, id);
      if (r.state === "queued")
        return { id, state: "queued", alreadyAccepted: true };
      if (
        r.state !== "uploading" ||
        this.files(id).some((f) => !f.verified || f.received !== f.bytes)
      )
        throw new HttpError(409, "CE upload is incomplete or removed");
      const dir = importDirectory(this.root, id);
      let header;
      try {
        header = await readCePackageHeader(join(dir, "package"));
      } catch {
        throw new HttpError(
          422,
          "CE configuration or manifest validation failed",
        );
      }
      if (
        header.checksum !== r.manifest_sha256 ||
        header.config.tables.sites?.find((s) => s.id === r.source_site_id)
          ?.timezone !== r.timezone
      )
        throw new HttpError(422, "CE site mapping or timezone mismatch");
      const descriptor: CeSpoolDescriptor = {
        spec: {
          id,
          siteId,
          teamId: r.team_id,
          source: "plausible-ce",
          sourceSiteId: r.source_site_id,
          timezone: r.timezone,
          start: r.start_at,
          end: r.end_at,
        },
        packageSha256: r.manifest_sha256,
      };
      const content = JSON.stringify(descriptor);
      await atomicFile(dir, "ce-spool.json", content);
      const job: ImportJob = {
        id,
        siteId,
        teamId: r.team_id,
        manifestSha256: sha(content),
        kind: "ce",
      };
      this.db.sqlite.transaction(() => {
        this.db.sqlite
          .query(
            "UPDATE ce_import_runs SET state='queued',spool_sha256=? WHERE id=?",
          )
          .run(job.manifestSha256, id);
        this.db.sqlite
          .query(
            "INSERT INTO outbox(id,kind,payload,created_at) VALUES (?,'import-ce',?,?)",
          )
          .run(id, JSON.stringify(job), Date.now());
      })();
      return { id, state: "queued" };
    });
  }
  dispatch() {
    if (this.dispatching) return this.dispatching;
    this.dispatching = (async () => {
      const pending = this.db.sqlite
        .query<
          { id: string; payload: string },
          []
        >("SELECT o.id,o.payload FROM outbox o JOIN ce_import_runs r ON r.id=o.id WHERE o.kind='import-ce' AND o.dispatched_at IS NULL AND r.state='queued' ORDER BY o.created_at LIMIT 20")
        .all();
      for (const p of pending) {
        if (this.busy.has(p.id)) continue;
        await this.locked(p.id, async () => {
          // Snapshot may predate a completed removal.
          if (
            !this.db.sqlite
              .query(
                "SELECT 1 FROM ce_import_runs WHERE id=? AND state='queued'",
              )
              .get(p.id)
          )
            return;
          await this.queue.add(JSON.parse(p.payload));
          this.db.sqlite
            .query(
              "UPDATE outbox SET dispatched_at=? WHERE id=? AND kind='import-ce'",
            )
            .run(Date.now(), p.id);
        });
      }
    })()
      .catch(() => {})
      .finally(() => {
        this.dispatching = null;
      });
    return this.dispatching;
  }
  async list(user: string, siteId: string, analytics: Analytics) {
    const site = this.authorize(user, siteId, false),
      runs = this.db.sqlite
        .query<
          Run,
          [string]
        >(`SELECT ${runColumns} FROM ce_import_runs WHERE site_id=? ORDER BY created_at DESC LIMIT 100`)
        .all(siteId);
    const statuses: any[] = runs.some((r) => r.state === "queued")
      ? await analytics("/ce-imports/list", { teamId: site.teamId, siteId })
      : [];
    return Promise.all(
      runs.map(async (r) => {
        const status = statuses.find((m) => m.id === r.id),
          job =
            r.state === "queued"
              ? await this.queue
                  .state(r.id)
                  .catch(() => ({ state: "unavailable", error: null }))
              : null;
        const state =
          r.state !== "queued"
            ? r.state
            : ["ready", "published"].includes(status?.state)
              ? status.state
              : job?.state === "failed"
                ? "failed"
                : job?.state === "active" || status?.state === "staging"
                  ? "processing"
                  : r.state;
        const progress = this.db.sqlite
          .query<
            { received: number; verified: number; total: number },
            [string]
          >("SELECT coalesce(sum(received),0) received,coalesce(sum(verified),0) verified,count(*) total FROM ce_import_files WHERE run_id=?")
          .get(r.id)!;
        const configured = this.db.sqlite
          .query<
            { rolled_back_at: number | null },
            [string]
          >("SELECT rolled_back_at FROM ce_config_applications WHERE run_id=?")
          .get(r.id);
        return {
          configuration: configured
            ? configured.rolled_back_at
              ? "rolled-back"
              : "applied"
            : null,
          id: r.id,
          snapshotId: r.snapshot_id,
          sourceSiteId: r.source_site_id,
          timezone: r.timezone,
          start: r.start_at,
          end: r.end_at,
          state,
          bytes: r.bytes,
          progress,
          summary: status?.summary ?? null,
          error: state === "failed" ? status?.error || job?.error : null,
        };
      }),
    );
  }
  async action(
    user: string,
    siteId: string,
    id: string,
    action: "preview" | "publish" | "revoke" | "retry",
    analytics: Analytics,
  ) {
    const site = this.authorize(user, siteId, action !== "preview");
    return this.locked(id, async () => {
      const r = this.run(siteId, id);
      if (action === "revoke") {
        // Durable cancellation fences all future dispatch, including after a process crash.
        this.db.sqlite.transaction(() => {
          this.db.sqlite
            .query(
              "UPDATE ce_import_runs SET state='revoking' WHERE id=? AND state!='revoked'",
            )
            .run(id);
          this.db.sqlite
            .query("DELETE FROM outbox WHERE id=? AND kind='import-ce'")
            .run(id);
        })();
        return this.remove(r, analytics);
      }
      if (r.state !== "queued")
        throw new HttpError(409, "CE import is incomplete or removed");
      if (action === "retry") {
        await this.queue.retry(id);
        return { id, state: "queued" };
      }
      return analytics("/ce-imports/" + action, {
        teamId: site.teamId,
        siteId,
        id,
      });
    });
  }
  async configuration(
    user: string,
    siteId: string,
    id: string,
    action: "preview" | "apply" | "rollback",
    body: unknown,
    analytics: Analytics,
  ) {
    const site = this.authorize(user, siteId);
    return this.locked(id, async () => {
      const r = this.run(siteId, id);
      if (action === "rollback")
        return {
          application: rollbackCeConfiguration(this.db, user, siteId, id),
          preview: null,
        };
      const previous = ceConfigurationApplication(this.db, user, siteId, id);
      if (previous && action === "preview")
        return { application: previous, preview: null };
      if (r.state !== "queued")
        throw new HttpError(409, "CE configuration is incomplete or removed");
      const source: CeConfigurationSource = await analytics(
        "/ce-imports/configuration",
        { teamId: site.teamId, siteId, id },
      );
      if (
        source.sourceSiteId !== r.source_site_id ||
        source.checksum !== r.manifest_sha256
      )
        throw new HttpError(409, "CE configuration mapping changed");
      // Re-check permissions after the asynchronous owner call. Application and audit commit together.
      if (action === "apply")
        return {
          application: applyCeConfiguration(
            this.db,
            user,
            siteId,
            id,
            source,
            body,
          ),
          preview: null,
        };
      return {
        application: null,
        preview: previewCeConfiguration(this.db, user, siteId, id, source),
      };
    });
  }
  private async remove(r: Run, analytics: Analytics) {
    await this.queue.remove(r.id);
    if (r.spool_sha256) {
      try {
        await analytics("/ce-imports/revoke", {
          teamId: r.team_id,
          siteId: r.site_id,
          id: r.id,
        });
      } catch (e) {
        if (!(e instanceof HttpError) || e.status !== 404) throw e;
      }
    }
    // Keep quota reserved until both target and spool have been removed.
    await rm(importDirectory(this.root, r.id), {
      recursive: true,
      force: true,
    });
    this.db.sqlite
      .query("UPDATE ce_import_runs SET state='revoked',manifest='' WHERE id=?")
      .run(r.id);
    this.db.sqlite
      .query("DELETE FROM ce_import_files WHERE run_id=?")
      .run(r.id);
    return { id: r.id, state: "revoked" };
  }
  async recover(analytics: Analytics) {
    for (const r of this.db.sqlite
      .query<
        Run,
        []
      >(`SELECT ${runColumns} FROM ce_import_runs WHERE state='revoking' LIMIT 20`)
      .all()) {
      if (!this.busy.has(r.id))
        await this.locked(r.id, () => this.remove(r, analytics)).catch(
          () => {},
        );
    }
  }
  async close() {
    if (this.dispatching) await this.dispatching;
    await this.queue.close();
  }
  abort() { this.queue.abort(); }
}
