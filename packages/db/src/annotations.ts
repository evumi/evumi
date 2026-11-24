import {
  HttpError, annotationLimit, validAnnotationInput, validAnnotationRange,
  type Annotation, type AnnotationList, type AnnotationSource,
} from "@evumi/shared";
import type { ControlDatabase } from "./index";

/**
 * Chart annotations. They belong to the site and go with it; the creator columns only describe
 * who added one and are cleared when that account, key or client is deleted. Point-in-time only.
 * `external_ref` makes an integration's retries idempotent per client. Idempotent, so upgrade
 * tests that replay earlier migrations can run it again.
 */
export const annotationsMigration = String.raw`
CREATE TABLE IF NOT EXISTS annotations (
  id TEXT PRIMARY KEY,
  site_id TEXT NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
  occurred_at INTEGER NOT NULL,
  text TEXT NOT NULL CHECK(length(text) BETWEEN 1 AND 200),
  source TEXT NOT NULL CHECK(source IN ('console','api','integration')),
  created_by TEXT REFERENCES user(id) ON DELETE SET NULL,
  api_key_id TEXT REFERENCES api_keys(id) ON DELETE SET NULL,
  client_id TEXT REFERENCES oauthClient(clientId) ON DELETE SET NULL,
  external_ref TEXT CHECK(external_ref IS NULL OR length(external_ref) BETWEEN 1 AND 200),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS annotations_site_time ON annotations(site_id, occurred_at);
CREATE UNIQUE INDEX IF NOT EXISTS annotations_external_ref ON annotations(site_id, client_id, external_ref) WHERE external_ref IS NOT NULL;`;

/**
 * Who adds or changes an annotation. Users and API keys act through the user's site role
 * (`site(userId, siteId, true)`); an integration's grant and scope are checked by its caller.
 */
export type AnnotationActor =
  | { kind: "user"; userId: string }
  | { kind: "apiKey"; userId: string; keyId: string }
  | { kind: "integration"; clientId: string };

type Row = {
  id: string; siteId: string; timestamp: number; text: string; source: AnnotationSource;
  createdBy: string | null; userName: string | null; apiKeyId: string | null; keyName: string | null;
  clientId: string | null; clientName: string | null; createdAt: number; updatedAt: number;
};
const select = `SELECT a.id,a.site_id siteId,a.occurred_at timestamp,a.text,a.source,a.created_by createdBy,u.name userName,
  a.api_key_id apiKeyId,k.name keyName,a.client_id clientId,c.name clientName,a.created_at createdAt,a.updated_at updatedAt
  FROM annotations a LEFT JOIN user u ON u.id=a.created_by LEFT JOIN api_keys k ON k.id=a.api_key_id
  LEFT JOIN "oauthClient" c ON c."clientId"=a.client_id`;
const notFound = () => new HttpError(404, "Annotation not found");

function view(row: Row): Annotation {
  const creator = row.source === "integration"
    ? { type: "integration" as const, id: row.clientId, name: row.clientName ?? null }
    : row.source === "api"
      ? { type: "apiKey" as const, id: row.apiKeyId, name: row.keyName }
      : { type: "user" as const, id: row.createdBy, name: row.userName };
  return { id: row.id, siteId: row.siteId, timestamp: row.timestamp, text: row.text, source: row.source, creator, createdAt: row.createdAt, updatedAt: row.updatedAt };
}

function row(db: ControlDatabase, siteId: string, id: string): Row | null {
  return db.sqlite.query<Row, [string, string]>(`${select} WHERE a.id=? AND a.site_id=?`).get(id, siteId) ?? null;
}

/** Site editors: team owner/admin/editor, or a guest with a site editor grant. */
export function canEditAnnotations(db: ControlDatabase, userId: string, siteId: string) {
  try {
    db.site(userId, siteId, true);
    return true;
  } catch (error) {
    if (error instanceof HttpError && error.status === 403) return false;
    throw error;
  }
}

function authorizeWrite(db: ControlDatabase, actor: AnnotationActor, siteId: string) {
  if (actor.kind !== "integration") db.site(actor.userId, siteId, true);
}

/**
 * Annotations of a site in `[start, end)`, newest first. Call only after authorizing the reader
 * for the site; `raw` holds query-string bounds and limit.
 */
export function siteAnnotations(db: ControlDatabase, siteId: string, raw: Record<string, unknown> = {}, defaultLimit = 100) {
  const { start, end, limit } = validAnnotationRange(raw, defaultLimit);
  const rows = db.sqlite.query<Row, (string | number)[]>(
    `${select} WHERE a.site_id=?${start === undefined ? "" : " AND a.occurred_at>=?"}${end === undefined ? "" : " AND a.occurred_at<?"}
     ORDER BY a.occurred_at DESC,a.created_at DESC,a.id LIMIT ?`,
  ).all(siteId, ...(start === undefined ? [] : [start]), ...(end === undefined ? [] : [end]), limit + 1);
  return { annotations: rows.slice(0, limit).map(view), hasMore: rows.length > limit };
}

/** Everyone who can view the site's dashboard as a member or site guest. Not public readers. */
export function listAnnotations(db: ControlDatabase, userId: string, siteId: string, raw: Record<string, unknown> = {}): AnnotationList {
  db.site(userId, siteId);
  return { ...siteAnnotations(db, siteId, raw), canEdit: canEditAnnotations(db, userId, siteId) };
}

export function createAnnotation(
  db: ControlDatabase, actor: AnnotationActor, siteId: string, raw: unknown,
  options: { externalRef?: string; now?: number } = {},
): Annotation & { existing?: true } {
  const now = options.now ?? Date.now();
  const input = validAnnotationInput(raw, false, now);
  authorizeWrite(db, actor, siteId);
  const source: AnnotationSource = actor.kind === "user" ? "console" : actor.kind === "apiKey" ? "api" : "integration";
  if (options.externalRef !== undefined && actor.kind !== "integration") throw new HttpError(400, "Only integrations send an external reference");
  const ref = options.externalRef !== undefined && actor.kind === "integration" ? { clientId: actor.clientId, externalRef: options.externalRef } : undefined;
  const existing = () => {
    const found = ref && db.sqlite.query<{ id: string }, [string, string, string]>(
      "SELECT id FROM annotations WHERE site_id=? AND client_id=? AND external_ref=?",
    ).get(siteId, ref.clientId, ref.externalRef);
    return found ? { ...view(row(db, siteId, found.id)!), existing: true as const } : undefined;
  };
  // IMMEDIATE takes the write lock first, so app processes sharing the control database (a
  // rolling deploy) serialize the reference check, the per-site limit and the insert.
  return db.sqlite.transaction(() => {
    const first = existing();
    if (first) return first;
    const { n } = db.sqlite.query<{ n: number }, [string]>("SELECT count(*) n FROM annotations WHERE site_id=?").get(siteId)!;
    if (n >= annotationLimit) throw new HttpError(409, `At most ${annotationLimit} annotations are supported per site; delete old ones first`);
    const id = crypto.randomUUID();
    // Should another writer still have added the same reference first, its row is the answer.
    const { changes } = db.sqlite.query(
      `INSERT INTO annotations(id,site_id,occurred_at,text,source,created_by,api_key_id,client_id,external_ref,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(site_id,client_id,external_ref) WHERE external_ref IS NOT NULL DO NOTHING`,
    ).run(
      id, siteId, input.timestamp!, input.text!, source,
      actor.kind === "integration" ? null : actor.userId,
      actor.kind === "apiKey" ? actor.keyId : null,
      actor.kind === "integration" ? actor.clientId : null,
      options.externalRef ?? null, now, now,
    );
    if (!changes) {
      const raced = existing();
      if (!raced) throw new HttpError(409, "Annotation reference conflict");
      return raced;
    }
    return view(row(db, siteId, id)!);
  }).immediate();
}

/** Site editors may change any annotation of the site, whoever added it. */
export function updateAnnotation(db: ControlDatabase, actor: Exclude<AnnotationActor, { kind: "integration" }>, siteId: string, id: string, raw: unknown, now = Date.now()): Annotation {
  const input = validAnnotationInput(raw, true, now);
  authorizeWrite(db, actor, siteId);
  return db.sqlite.transaction(() => {
    const current = row(db, siteId, id);
    if (!current) throw notFound();
    db.sqlite.query("UPDATE annotations SET text=?,occurred_at=?,updated_at=? WHERE id=?")
      .run(input.text ?? current.text, input.timestamp ?? current.timestamp, now, id);
    return view(row(db, siteId, id)!);
  })();
}

export function deleteAnnotation(db: ControlDatabase, actor: Exclude<AnnotationActor, { kind: "integration" }>, siteId: string, id: string) {
  authorizeWrite(db, actor, siteId);
  if (!db.sqlite.query("DELETE FROM annotations WHERE id=? AND site_id=?").run(id, siteId).changes) throw notFound();
  return { deleted: true };
}
