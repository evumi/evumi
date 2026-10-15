import { StatsQueryEngine } from './stats-query';
import { validStatsQuery, statsRange, statsV1Plan, formatStatsV1, type StatsV1Endpoint, type StatsQuery } from '@evumi/shared';
import { HistoryReports } from './history-reports';
import { CeStorage, createCeTables, validCeTarget, type CeTargetSpec } from './ce-storage';
import { readCePackageHeader, inspectCeRows, fileBytes, canonical } from '@evumi/imports/ce';
import { funnelResult, exploreResult, type JourneyEvent } from "./funnels";
import { validFunnel, validExplore } from "@evumi/shared";
import {
	DuckDBInstance,
	type DuckDBConnection,
	type DuckDBValue,
} from "@duckdb/node-api";
import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { createHash } from "node:crypto";
import { field, reportScope, bounceEligibility } from "./report-sql";
import { createImportTables, ImportStorage } from "./import-storage";
import { readBundle, validSpec, type ImportSpec, type SourceFile } from "@evumi/imports";
import {
	type GoalDefinition,
  validGoalDefinitions,
	type GoalReport,
	type DimensionReport,
	type ReportDimension,
	HttpError,
	type IngestBatch,
	type Overview,
	type Receipt,
	type ReportRequest,
} from "@evumi/shared";

const quote = (value: string) => `'${value.replaceAll("'", "''")}'`;
const teamAlias = (id: string) =>
	`t_${createHash("sha256").update(id).digest("hex")}`;
type Row = Record<string, any>;
const attributionKeys = ['referrer','utmSource','utmMedium','utmCampaign','utmContent','utmTerm','browser','browserVersion','os','osVersion','device','country','region','regionCode','city','cityGeonameId','latitude','longitude'] as const;
const attributionColumns = ['referrer','utm_source','utm_medium','utm_campaign','utm_content','utm_term','browser','browser_version','os','os_version','device','country','region','region_code','city','city_geoname_id','latitude','longitude'];
function eventAttribution(event: Receipt) {
  return Object.fromEntries(attributionKeys.map(key => [key, event[key] ?? null]));
}

/** One instance, one connection, bounded attached catalogs. All access passes the serial gate. */
export class AnalyticsStore {
	private tail: Promise<unknown> = Promise.resolve();
	private pending = 0;
	private attached = new Map<string, string>();
	private closed = false;
	private importRunning = false;
	private constructor(
		private instance: DuckDBInstance,
		private connection: DuckDBConnection,
		private dir: string,
		private maxAttached: number,
	) {}
	static async open(
		dir: string,
		options: {
			memoryLimit?: string;
			threads?: number;
			maxAttached?: number;
		} = {},
	) {
		dir = resolve(dir);
		mkdirSync(dir, { recursive: true });
		mkdirSync(resolve(dir, "spill"), { recursive: true });
		// The persistent owner catalog also holds a native DuckDB exclusive writer lock for this directory.
		const instance = await DuckDBInstance.create(resolve(dir, "owner.duckdb"), {
			memory_limit: options.memoryLimit || "256MB",
			threads: String(options.threads || 1),
			temp_directory: resolve(dir, "spill"),
			max_temp_directory_size: "2GB",
			enable_external_access: "true",
		});
		try {
			const connection = await instance.connect();
			const maxAttached = options.maxAttached ?? 4;
			if (!Number.isInteger(maxAttached) || maxAttached < 1 || maxAttached > 32)
				throw new Error("maxAttached must be 1–32");
			return new AnalyticsStore(instance, connection, dir, maxAttached);
		} catch (error) {
			instance.closeSync();
			throw error;
		}
	}
	private async serial<T>(operation: () => Promise<T>): Promise<T> {
		if (this.closed) throw new HttpError(503, "Analytics store is closed");
		if (this.pending >= 64) throw new HttpError(503, "Analytics is busy");
		this.pending++;
		const result = this.tail.then(operation);
		this.tail = result
			.catch(() => {})
			.finally(() => {
				this.pending--;
			});
		return result;
	}
	private async rows(sql: string, values: DuckDBValue[] = []): Promise<Row[]> {
		const reader = await this.connection.runAndReadAll(sql, values);
		return reader.getRowObjectsJson() as Row[];
	}
	private async catalog(teamId: string): Promise<string> {
		const alias = teamAlias(teamId);
		if (this.attached.has(alias)) {
			this.attached.delete(alias);
			this.attached.set(alias, teamId);
			return alias;
		}
		if (this.attached.size >= this.maxAttached) {
			const oldest = this.attached.keys().next().value!;
			await this.connection.run(`DETACH ${oldest}`);
			this.attached.delete(oldest);
		}
		await this.connection.run(
			`ATTACH ${quote(resolve(this.dir, `${alias}.duckdb`))} AS ${alias}`,
		);
		try {
			await this.connection.run(`
        CREATE TABLE IF NOT EXISTS ${alias}.schema_migrations (version INTEGER PRIMARY KEY);
        CREATE TABLE IF NOT EXISTS ${alias}.ingest_batches (id VARCHAR PRIMARY KEY, committed_at BIGINT NOT NULL, event_count INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS ${alias}.events (
          id VARCHAR PRIMARY KEY, site_id VARCHAR NOT NULL, received_at BIGINT NOT NULL, sequence BIGINT NOT NULL,
          visitor_id VARCHAR NOT NULL, session_id VARCHAR NOT NULL, name VARCHAR NOT NULL,
          hostname VARCHAR NOT NULL, pathname VARCHAR NOT NULL, props JSON NOT NULL, interactive BOOLEAN NOT NULL,
          referrer VARCHAR NOT NULL, source VARCHAR NOT NULL, utm_source VARCHAR NOT NULL, utm_medium VARCHAR NOT NULL,
          utm_campaign VARCHAR NOT NULL, utm_content VARCHAR NOT NULL, utm_term VARCHAR NOT NULL,
          browser VARCHAR NOT NULL, os VARCHAR NOT NULL, device VARCHAR NOT NULL, country VARCHAR NOT NULL,
          scroll_depth INTEGER, engagement_time BIGINT NOT NULL, revenue_amount DECIMAL(18,3), revenue_currency VARCHAR,
          order_quality VARCHAR NOT NULL DEFAULT 'received', source_id VARCHAR NOT NULL DEFAULT 'native', import_id VARCHAR
        );
        CREATE INDEX IF NOT EXISTS events_site_time ON ${alias}.events(site_id, received_at);
        CREATE TABLE IF NOT EXISTS ${alias}.sessions (
          id VARCHAR PRIMARY KEY, site_id VARCHAR NOT NULL, visitor_id VARCHAR NOT NULL, latest_visitor_id VARCHAR NOT NULL,
          started_at BIGINT NOT NULL, last_at BIGINT NOT NULL, last_behavior_at BIGINT NOT NULL,
          pageviews BIGINT NOT NULL, events BIGINT NOT NULL, is_bounce BOOLEAN NOT NULL,
          entry_page VARCHAR NOT NULL, exit_page VARCHAR NOT NULL, source VARCHAR NOT NULL
        );
        CREATE INDEX IF NOT EXISTS sessions_lookup ON ${alias}.sessions(site_id, latest_visitor_id, last_at);
        ALTER TABLE ${alias}.events ADD COLUMN IF NOT EXISTS region VARCHAR DEFAULT '';
        ALTER TABLE ${alias}.events ADD COLUMN IF NOT EXISTS city VARCHAR DEFAULT '';
        ALTER TABLE ${alias}.events ADD COLUMN IF NOT EXISTS latitude DOUBLE;
        ALTER TABLE ${alias}.events ADD COLUMN IF NOT EXISTS longitude DOUBLE;
        ALTER TABLE ${alias}.events ADD COLUMN IF NOT EXISTS region_code VARCHAR DEFAULT '';
        INSERT INTO ${alias}.schema_migrations VALUES (1),(2),(3) ON CONFLICT DO NOTHING;
      `);
			await createImportTables(this.connection, alias);
			await createCeTables(this.connection, alias);
      await this.connection.run(`ALTER TABLE ${alias}.sessions ADD COLUMN IF NOT EXISTS attribution JSON;
        INSERT INTO ${alias}.schema_migrations VALUES (6) ON CONFLICT DO NOTHING;`);
			this.attached.set(alias, teamId);
			return alias;
		} catch (error) {
			await this.connection.run(`DETACH ${alias}`).catch(() => {});
			throw error;
		}
	}
	private async withCe<T>(teamId: string, operation: (store: CeStorage) => Promise<T>): Promise<T> {
		if (typeof teamId !== 'string' || !teamId || teamId.length > 200) throw new HttpError(422, 'Invalid import team');
		return this.serial(async () => {
			const db = await this.catalog(teamId), timer = setTimeout(() => this.connection.interrupt(), 15000);
			try { return await operation(new CeStorage(this.connection, db)); }
			finally { clearTimeout(timer); }
		});
	}
	/** Internal only: the directory must come from a controlled spool, not an HTTP path. */
	async stageCeImport(input: CeTargetSpec, directory: string) {
		const spec = validCeTarget(input);
		if (this.importRunning) throw new HttpError(503, 'Another import is running');
		this.importRunning = true;
		let begun = false;
		try {
			const header = await readCePackageHeader(directory);
			await this.withCe(spec.teamId, s => s.begin(spec, header.manifest, header.config, header.checksum)); begun = true;
			for (const file of header.manifest.files) {
				const selected = file.siteId === spec.sourceSiteId;
				let batch: Record<string, unknown>[] = [], offset = 0, bytes = 0;
				const flush = async () => {
					if (!batch.length) return;
					await this.withCe(spec.teamId, s => s.append(spec.siteId, spec.id, file, offset, batch));
					offset += batch.length; batch = []; bytes = 0;
				};
				const actual = await inspectCeRows(header.manifest.tables.find(t => t.name === file.table)!, file, fileBytes(resolve(header.directory, file.filename)), undefined, selected ? async row => {
					const size = Buffer.byteLength(canonical(row));
					if (batch.length && (batch.length >= 128 || bytes + size > 1024 ** 2)) await flush();
					batch.push(row); bytes += size;
				} : undefined);
				if (actual.sha256 !== file.sha256 || actual.bytes !== file.bytes) throw new HttpError(422, 'CE partition checksum mismatch');
				await flush();
				if (selected) await this.withCe(spec.teamId, s => s.finish(spec.siteId, spec.id, file, actual));
			}
			return await this.withCe(spec.teamId, s => s.seal(spec.siteId, spec.id));
		} catch (error) {
			if (begun) await this.withCe(spec.teamId, s => s.fail(spec.siteId, spec.id)).catch(() => {});
			throw error;
		} finally { this.importRunning = false; }
	}
	ceConfiguration(teamId: string, siteId: string, id: string) { return this.withCe(teamId, s => s.configuration(siteId, id)); }
	listCeImports(teamId: string, siteId: string) { return this.withCe(teamId, s => s.list(siteId)); }
	previewCeImport(teamId: string, siteId: string, id: string) { return this.withCe(teamId, s => s.preview(siteId, id)); }
	publishCeImport(teamId: string, siteId: string, id: string) { return this.withCe(teamId, s => s.publish(siteId, id)); }
	revokeCeImport(teamId: string, siteId: string, id: string) { return this.withCe(teamId, s => s.revoke(siteId, id)); }
	private async withImports<T>(teamId: string, operation: (store: ImportStorage) => Promise<T>): Promise<T> {
		if (typeof teamId !== 'string' || !teamId || teamId.length > 200) throw new HttpError(422, 'Invalid import team');
		return this.serial(async () => {
			const db = await this.catalog(teamId);
			const timer = setTimeout(() => this.connection.interrupt(), 15000);
			try { return await operation(new ImportStorage(this.connection, db)); }
			finally { clearTimeout(timer); }
		});
	}
	/** Internal owner-process API. Paths must come from the trusted import spool, never HTTP input. */
	async stageImport(input: ImportSpec, sources: SourceFile[]) {
		const spec = validSpec(input);
		if (this.importRunning) throw new HttpError(503, 'Another import is running');
		this.importRunning = true;
		let begun = false;
		try {
			await this.withImports(spec.teamId, s => s.begin(spec)); begun = true;
			// Parsing runs outside the serial gate; ingestion and reports can run between bounded chunks.
			const bundle = await readBundle(sources, async chunk => {
				await this.withImports(spec.teamId, s => s.append(spec.siteId, spec.id, chunk));
			});
			for (const file of bundle.files) await this.withImports(spec.teamId, s => s.finish(spec.siteId, spec.id, file));
			return await this.withImports(spec.teamId, s => s.seal(spec.siteId, spec.id, bundle.files.map(f => f.filename)));
		} catch (error) {
			if (begun) await this.withImports(spec.teamId, s => s.fail(spec.siteId, spec.id, error instanceof HttpError ? error.message : 'Import processing failed')).catch(() => {});
			throw error;
		} finally { this.importRunning = false; }
	}
	checkImportCoverage(teamId:string,siteId:string,input:Parameters<ImportStorage['checkCoverage']>[1]) { return this.withImports(teamId,s=>s.checkCoverage(siteId,input)); }
	previewImport(teamId: string, siteId: string, id: string) { return this.withImports(teamId, s => s.preview(siteId,id)); }
	publishImport(teamId: string, siteId: string, id: string) { return this.withImports(teamId, s => s.publish(siteId,id)); }
	revokeImport(teamId: string, siteId: string, id: string) { return this.withImports(teamId, s => s.revoke(siteId,id)); }
	listImports(teamId: string, siteId: string) { return this.withImports(teamId, s => s.list(siteId)); }
	importedReport(teamId: string, siteId: string, input: Parameters<ImportStorage['report']>[1]) { return this.withImports(teamId, s => s.report(siteId,input)); }
	async ingest(
		batch: IngestBatch,
	): Promise<{ duplicate: boolean; written: number }> {
		if (
			!batch.id ||
			!batch.teamId ||
			batch.events.length > 128 ||
			batch.events.some((e) => e.teamId !== batch.teamId)
		)
			throw new Error("Invalid ingest batch");
		return this.serial(async () => {
			const db = await this.catalog(batch.teamId);
			await this.connection.run("BEGIN TRANSACTION");
			try {
				if (
					(
						await this.rows(`SELECT id FROM ${db}.ingest_batches WHERE id=?`, [
							batch.id,
						])
					).length
				) {
					await this.connection.run("ROLLBACK");
					return { duplicate: true, written: 0 };
				}
				let written = 0;
				if (batch.events.length) {
					const times = batch.events.map(e => e.receivedAt);
					const coverage = await this.rows(`SELECT site_id,start_at,end_at FROM ${db}.source_coverage WHERE start_at<=? AND end_at>?`, [BigInt(Math.max(...times)),BigInt(Math.min(...times))]);
					if (batch.events.some(e => coverage.some(c => c.site_id === e.siteId && e.receivedAt >= Number(c.start_at) && e.receivedAt < Number(c.end_at)))) throw new HttpError(409, 'Event overlaps published import coverage');
				}
				const events = [...batch.events].sort(
					(a, b) =>
						a.receivedAt - b.receivedAt ||
						(BigInt(a.sequence) < BigInt(b.sequence) ? -1 : 1),
				);
				for (const event of events)
					written += await this.insertEvent(db, event);
				await this.connection.run(
					`INSERT INTO ${db}.ingest_batches VALUES (?, ?, ?)`,
					[batch.id, BigInt(Date.now()), written],
				);
				await this.connection.run("COMMIT");
				return { duplicate: false, written };
			} catch (error) {
				await this.connection.run("ROLLBACK").catch(() => {});
				throw error;
			}
		});
	}
	private async insertEvent(db: string, e: Receipt): Promise<number> {
		if (
			(await this.rows(`SELECT id FROM ${db}.events WHERE id=?`, [e.id])).length
		)
			return 0;
		const sessions = await this.rows(
			`SELECT * FROM ${db}.sessions WHERE site_id=? AND latest_visitor_id IN (?, ?) AND last_at >= ? AND started_at <= ? ORDER BY last_at DESC LIMIT 1`,
			[
				e.siteId,
				e.visitorId,
				e.previousVisitorId,
				BigInt(e.receivedAt - 1800000),
				BigInt(e.receivedAt),
			],
		);
		const session = sessions[0];
		// Engagement alone never creates a visitor/session and never changes bounce or visit duration.
		if (e.name === "engagement" && !session) return 0;
		let attribution = eventAttribution(e);
    if (session) {
      if (session.attribution) attribution = typeof session.attribution === 'string' ? JSON.parse(session.attribution) : session.attribution;
      else {
        // Existing native/CE sessions are upgraded lazily from their first stored event.
        const [first] = await this.rows(`SELECT ${attributionColumns.join(',')} FROM ${db}.events WHERE site_id=? AND session_id=? ORDER BY received_at,sequence,id LIMIT 1`, [e.siteId,session.id]);
        if (first) attribution = Object.fromEntries(attributionKeys.map((key,i)=>[key,first[attributionColumns[i]!] ?? null]));
        await this.connection.run(`UPDATE ${db}.sessions SET attribution=? WHERE id=?`, [JSON.stringify(attribution),session.id]);
      }
    }
    const attributed = {...e, ...attribution} as Receipt;
    const id = session?.id || crypto.randomUUID();
		const pageview = e.name === "pageview";
		if (session) {
			if (e.name === "engagement") {
				await this.connection.run(
					`UPDATE ${db}.sessions SET last_at=greatest(last_at,?) WHERE id=?`,
					[BigInt(e.receivedAt), id],
				);
			} else {
				await this.connection.run(
					`UPDATE ${db}.sessions SET latest_visitor_id=?,last_at=greatest(last_at,?),last_behavior_at=greatest(last_behavior_at,?),pageviews=pageviews+?,events=events+1,is_bounce=is_bounce AND NOT (pageviews+? >= 2 OR ?),entry_page=CASE WHEN entry_page='' AND ? THEN ? ELSE entry_page END,exit_page=CASE WHEN ? THEN ? ELSE exit_page END WHERE id=?`,
					[
						e.visitorId,
						BigInt(e.receivedAt),
						BigInt(e.receivedAt),
						pageview ? 1 : 0,
						pageview ? 1 : 0,
						e.interactive && !pageview,
						pageview,
						e.pathname,
						pageview,
						e.pathname,
						id,
					],
				);
			}
		} else {
			await this.connection.run(
				`INSERT INTO ${db}.sessions(id,site_id,visitor_id,latest_visitor_id,started_at,last_at,last_behavior_at,pageviews,events,is_bounce,entry_page,exit_page,source,attribution) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				[
					id,
					e.siteId,
					e.visitorId,
					e.visitorId,
					BigInt(e.receivedAt),
					BigInt(e.receivedAt),
					BigInt(e.receivedAt),
					pageview ? 1 : 0,
					1,
					pageview || !e.interactive,
					pageview ? e.pathname : "",
					pageview ? e.pathname : "",
					e.source,
          JSON.stringify(attribution),
				],
			);
		}
		const values: DuckDBValue[] = [
			e.id,
			e.siteId,
			BigInt(e.receivedAt),
			BigInt(e.sequence),
			e.visitorId,
			id,
			e.name,
			e.hostname,
			e.pathname,
			JSON.stringify(e.props),
			e.interactive,
			attributed.referrer,
			session?.source ?? e.source,
			attributed.utmSource,
			attributed.utmMedium,
			attributed.utmCampaign,
			attributed.utmContent,
			attributed.utmTerm,
			attributed.browser,
			attributed.os,
			attributed.device,
			attributed.country,
			e.scrollDepth,
			BigInt(e.engagementTime),
			e.revenue?.amount ?? null,
			e.revenue?.currency ?? null,
			attributed.region || "",
			attributed.city || "",
      attributed.latitude ?? null,
      attributed.longitude ?? null,
      attributed.regionCode || '',
      attributed.cityGeonameId ?? null,
      attributed.browserVersion || '',
      attributed.osVersion || '',
		];
		await this.connection.run(
			`INSERT INTO ${db}.events (id,site_id,received_at,sequence,visitor_id,session_id,name,hostname,pathname,props,interactive,referrer,source,utm_source,utm_medium,utm_campaign,utm_content,utm_term,browser,os,device,country,scroll_depth,engagement_time,revenue_amount,revenue_currency,region,city,latitude,longitude,region_code,city_geoname_id,browser_version,os_version) VALUES (${values.map(() => "?").join(",")})`,
			values,
		);
		return 1;
	}
  async statsQuery(scope: {teamId:string;siteId:string;timezone:string},input:unknown,definitions:GoalDefinition[]=[],now=Date.now()) {
    const query=validStatsQuery(input),range=statsRange(query.date_range,scope.timezone,now),goals=validGoalDefinitions(definitions);
    return this.serial(async()=>{
      const db=await this.catalog(scope.teamId),timer=setTimeout(()=>this.connection.interrupt(),15000);
      try{return await new StatsQueryEngine(this.connection,db,{...scope,...range},query,goals).run();}
      finally{clearTimeout(timer);}
    });
  }
  async statsV1(scope:{teamId:string;siteId:string;timezone:string},endpoint:StatsV1Endpoint,input:unknown,definitions:GoalDefinition[]=[],now=Date.now()) {
    const plan=statsV1Plan(endpoint,input,scope.timezone,now),goals=validGoalDefinitions(definitions);
    for(const filter of plan.query.filters)if(filter[1]==='event:goal'){
      const values=filter[2] as string[];
      if(values.some(name=>!goals.some(g=>g.name===name)))throw new HttpError(400,'A goal in the filter is not configured for this site');
    }
    return this.serial(async()=>{
      const db=await this.catalog(scope.teamId),timer=setTimeout(()=>this.connection.interrupt(),15000);
      try {
        const run=(query:StatsQuery)=>new StatsQueryEngine(this.connection,db,{...scope,...statsRange(query.date_range,scope.timezone,now)},query,goals,{legacy:true}).run();
        const result=await run(plan.query),comparison=plan.comparison?await run(plan.comparison):undefined;
        return formatStatsV1(plan,result,comparison);
      }finally{clearTimeout(timer);}
    });
  }

	async overview(q: ReportRequest): Promise<Overview> {
    return this.serial(async () => {
      const db = await this.catalog(q.teamId);
      const timer = setTimeout(() => this.connection.interrupt(), 15000);
      try { return await new HistoryReports(this.connection, db, q).overview(); }
      finally { clearTimeout(timer); }
    });
  }

	async breakdown(
		q: ReportRequest,
		dimension: ReportDimension,
		limit = 9,
		search = "",
    offset = 0,
	): Promise<DimensionReport> {
		if (
			!Number.isInteger(limit) ||
			limit < 1 ||
			limit > (dimension === "country" ? 250 : 100)
		)
			throw new HttpError(400, "Invalid report limit");
		if (typeof search !== "string" || search.length > 2000)
			throw new HttpError(400, "Invalid search");
    if(!Number.isSafeInteger(offset)||offset<0||offset>100000)throw new HttpError(400,"Invalid report offset");
    field(dimension); // Validate even if the native query has no rows.
    return this.serial(async () => {
      const db = await this.catalog(q.teamId);
      const timer = setTimeout(() => this.connection.interrupt(), 15000);
      try { return await new HistoryReports(this.connection, db, q).breakdown(dimension, limit, search, offset); }
      finally { clearTimeout(timer); }
    });
  }

  async details(q: ReportRequest, options: { kind: string; search?: string; offset?: number; limit?: number; sort?: string; direction?: string }): Promise<import('@evumi/shared').DetailReport> {
    const { kind, search = '', offset = 0, limit = 25, direction = 'desc' } = options;
    if (!['pages','events','sessions','realtime'].includes(kind) || !Number.isInteger(limit) || limit < 1 || limit > 100 || !Number.isInteger(offset) || offset < 0 || offset > 100000 || typeof search !== 'string' || search.length > 500 || !['asc','desc'].includes(direction)) throw new HttpError(400, 'Invalid detail query');
    const allowedSort = kind === 'sessions' || kind === 'realtime' ? ['startedAt','duration','events','pageviews'] : ['name','visitors','visits','events','pageviews','bounceRate','duration'];
    const sort = options.sort || (kind === 'sessions' || kind === 'realtime' ? 'startedAt' : kind === 'pages' ? 'pageviews' : 'events');
    if (!allowedSort.includes(sort)) throw new HttpError(400, 'Invalid detail sort');
    return this.serial(async () => {
      const db = await this.catalog(q.teamId), { from, values } = reportScope(q, db);
      const timer = setTimeout(() => this.connection.interrupt(), 15000);
      try {
        let rows: Row[];
        if (kind === 'sessions') {
          rows = await this.rows(`WITH eligible AS (SELECT DISTINCT e.session_id ${from}), details AS (
            SELECT s.id,s.id AS name,s.started_at "startedAt",s.entry_page "entryPage",s.exit_page "exitPage",s.source,
            s.pageviews,s.events,1 visitors,1 visits,CASE WHEN s.is_bounce THEN 100 ELSE 0 END "bounceRate",(s.last_behavior_at-s.started_at)/1000.0 duration,
            arg_min(e.country,e.sequence) country,arg_min(e.city,e.sequence) city,arg_min(e.browser,e.sequence) browser,arg_min(e.os,e.sequence) os,arg_min(e.device,e.sequence) device
            FROM ${db}.sessions s JOIN eligible x ON x.session_id=s.id JOIN ${db}.events e ON e.session_id=s.id AND e.site_id=s.site_id
            WHERE s.site_id=? AND (contains(lower(s.id),lower(?)) OR contains(lower(s.entry_page),lower(?))) GROUP BY ALL)
            SELECT *,count(*) OVER() total FROM details ORDER BY "${sort}" ${direction},id LIMIT ? OFFSET ?`, [...values,q.siteId,search,search,limit+1,offset]);
        } else if (kind === 'realtime') {
          rows = await this.rows(`SELECT e.id,CASE WHEN e.name='pageview' THEN e.pathname ELSE e.name END AS name,e.received_at "startedAt",e.pathname "entryPage",e.source,e.country,e.city,e.latitude,e.longitude,e.browser,e.os,e.device,1 visitors,1 visits,CASE WHEN e.name='pageview' THEN 1 ELSE 0 END pageviews,1 events,NULL "bounceRate",NULL duration,count(*) OVER() total ${from} AND (contains(lower(e.name),lower(?)) OR contains(lower(e.pathname),lower(?))) ORDER BY e.received_at DESC,e.sequence DESC LIMIT ? OFFSET ?`, [...values,search,search,limit+1,offset]);
        } else {
          const column = kind === 'pages' ? 'e.pathname' : 'e.name';
          const condition = kind === 'pages' ? "e.name='pageview'" : "e.name!='pageview'";
          const bounce=bounceEligibility(q,kind==='pages'?'page':undefined);
          rows = await this.rows(`WITH filtered AS (SELECT ${column} AS name,e.visitor_id,e.session_id,e.name event_name,s.is_bounce,${bounce.sql} bounce_eligible,(s.last_behavior_at-s.started_at)/1000.0 duration ${from} AND ${condition} AND contains(lower(${column}),lower(?))),
          counts AS (SELECT name,count(DISTINCT visitor_id) visitors,count(DISTINCT session_id) visits,count(*) events,count(*) FILTER(WHERE event_name='pageview') pageviews FROM filtered GROUP BY name),
          sessions AS (SELECT name,coalesce(avg(CASE WHEN is_bounce THEN 100 ELSE 0 END) FILTER(WHERE bounce_eligible),0) "bounceRate",avg(duration) duration FROM (SELECT DISTINCT name,session_id,is_bounce,duration,bounce_eligible FROM filtered) GROUP BY name)
          SELECT c.name AS id,c.*,s."bounceRate",s.duration,count(*) OVER() total FROM counts c JOIN sessions s USING(name) ORDER BY "${sort}" ${direction},c.name LIMIT ? OFFSET ?`, [...bounce.values,...values,search,limit+1,offset]);
          // One bounded aggregate for the displayed rows, not one query per sparkline.
          if (rows.length) {
            const trends = await this.rows(`SELECT ${column} AS name,floor((e.received_at-?)/?) AS date,count(*) AS value ${from} AND ${condition} AND ${column} IN (${rows.slice(0,limit).map(()=>'?').join(',')}) GROUP BY 1,2 ORDER BY 2`, [q.start,Math.max(1,Math.ceil((q.end-q.start)/28)),...values,...rows.slice(0,limit).map(r=>r.name)]);
            for (const row of rows) row.trend=Array.from({length:28},(_,index)=>({date:String(q.start+index*Math.ceil((q.end-q.start)/28)),value:Number(trends.find(t=>t.name===row.name&&Number(t.date)===index)?.value||0)}));
          }
        }
        return { hasMore: rows.length > limit, total: Number(rows[0]?.total || 0), rows: rows.slice(0,limit).map(({total,...r})=>({...r,visitors:Number(r.visitors),visits:Number(r.visits),pageviews:Number(r.pageviews),events:Number(r.events),startedAt:r.startedAt == null ? undefined : Number(r.startedAt),duration:r.duration == null ? null : Number(r.duration),bounceRate:r.bounceRate == null ? null : Number(r.bounceRate)})) as import('@evumi/shared').DetailRow[] };
      } finally { clearTimeout(timer); }
    });
  }
  async sessionTimeline(q: ReportRequest, sessionId: unknown): Promise<import('@evumi/shared').TimelineEvent[]> {
    if (typeof sessionId !== 'string' || sessionId.length > 200) throw new HttpError(400,'Invalid session');
    return this.serial(async()=>{
      const db=await this.catalog(q.teamId), {from,values}=reportScope(q,db);
      const timer=setTimeout(()=>this.connection.interrupt(),15000);
      try {
        // Authorize the selected session against the same site, range and filters before revealing its history.
        const eligible=await this.rows(`SELECT e.id ${from} AND e.session_id=? LIMIT 1`,[...values,sessionId]);
        if(!eligible.length)throw new HttpError(404,'Session not found in this report');
        const rows=await this.rows(`SELECT id,name,pathname,received_at AS time,props FROM ${db}.events WHERE site_id=? AND session_id=? AND name!='engagement' ORDER BY received_at,sequence LIMIT 501`,[q.siteId,sessionId]);
        if(JSON.stringify(rows).length>2_000_000)throw new HttpError(422,'Session data exceeds the response limit');
        if(rows.length>500)throw new HttpError(422,'Session contains more than 500 events; narrow the report');
        return rows.map(r=>({...r,time:Number(r.time),props:typeof r.props==='string'?JSON.parse(r.props):r.props})) as import('@evumi/shared').TimelineEvent[];
      }finally{clearTimeout(timer);}
    });
  }
	async goals(
		q: ReportRequest,
		definitions: GoalDefinition[],
	): Promise<GoalReport[]> {
    definitions = validGoalDefinitions(definitions);
    return this.serial(async () => {
      const db = await this.catalog(q.teamId);
      const timer = setTimeout(() => this.connection.interrupt(), 15000);
      try { return await new HistoryReports(this.connection, db, q).goals(definitions); }
      finally { clearTimeout(timer); }
    });
  }

	async properties(q: ReportRequest): Promise<string[]> {
		return this.serial(async () => {
			const db = await this.catalog(q.teamId),
				{ from, values } = reportScope(q, db);
			const timer = setTimeout(() => this.connection.interrupt(), 15000);
			try {
				const native = (
					await this.rows(
						`SELECT DISTINCT unnest(json_keys(e.props)) AS name ${from} ORDER BY name LIMIT 100`,
						values,
					)
				).map((r) => r.name);
        const imported = await new HistoryReports(this.connection,db,q).propertyKeys();
        return [...new Set([...native,...imported])].sort().slice(0,100);
			} finally {
				clearTimeout(timer);
			}
		});
	}
	private async journeys(
		q: ReportRequest,
		direction: "forward" | "backward" = "forward",
    includeEngagement=false,
	): Promise<JourneyEvent[]> {
		const db = await this.catalog(q.teamId),
			{ from, values } = reportScope(q, db, includeEngagement);
		const cte = `WITH eligible AS (SELECT e.id,e.session_id ${from}), selected AS (SELECT e.*,s.last_at,EXISTS(SELECT 1 FROM eligible c WHERE c.id=e.id) eligible FROM ${db}.events e JOIN ${db}.sessions s ON s.id=e.session_id WHERE e.site_id=? ${includeEngagement?'':"AND e.name!='engagement'"} AND e.session_id IN (SELECT DISTINCT session_id FROM eligible) AND e.received_at<? ${direction === "forward" ? "AND e.received_at>=?" : ""})`;
		const params = [
			...values,
			q.siteId,
			BigInt(Math.max(q.end, Date.now())),
			...(direction === "forward" ? [BigInt(q.start)] : []),
		];
		const budget = (
			await this.rows(
				`${cte} SELECT count(*) n,coalesce(sum(length(CAST(props AS VARCHAR))),0) bytes FROM selected`,
				params,
			)
		)[0]!;
		if (Number(budget.n) > 100000 || Number(budget.bytes) > 8 * 1024 * 1024)
			throw new HttpError(
				422,
				"Too many events for this query; narrow the date range",
			);
		const rows = await this.rows(
			`${cte} SELECT id,session_id,visitor_id,received_at,sequence,name,pathname,props,eligible,last_at,order_quality,scroll_depth FROM selected ORDER BY session_id,received_at,sequence,id`,
			params,
		);
		return rows.map((e) => ({
			id: e.id,
			session: e.session_id,
			visitor: e.visitor_id,
			time: Number(e.received_at),
			sequence: String(e.sequence),
			name: e.name,
			page: e.pathname,
			props: typeof e.props === "string" ? JSON.parse(e.props) : e.props,
			eligible: e.eligible,
			lastAt: Number(e.last_at),
			orderQuality: e.order_quality,
      scrollDepth:e.scroll_depth==null?null:Number(e.scroll_depth),
		}));
	}
	async funnel(q: ReportRequest, input: unknown) {
		const definition = validFunnel(input);
		return this.serial(async () => {
			const timer = setTimeout(() => this.connection.interrupt(), 15000);
			try {
				return funnelResult(await this.journeys(q,"forward",definition.steps.some(s=>s.scrollThreshold!==undefined)), definition, q);
			} finally {
				clearTimeout(timer);
			}
		});
	}
	async explore(q: ReportRequest, input: unknown) {
		const request = validExplore(input);
		return this.serial(async () => {
			const timer = setTimeout(() => this.connection.interrupt(), 15000);
			try {
				return exploreResult(
					await this.journeys(q, request.direction),
					request,
				);
			} finally {
				clearTimeout(timer);
			}
		});
	}
	async health() {
		return this.serial(async () => ({
			version: (await this.rows("SELECT version() AS value"))[0]?.value,
			attachedTeams: this.attached.size,
			pending: this.pending,
		}));
	}
	async summary(q: ReportRequest) {
		return this.serial(async () => {
			const db = await this.catalog(q.teamId),
				end = q.end,
				start = end - 86400000;
			const counts = (
				await this.rows(
					`SELECT count(DISTINCT visitor_id) FILTER(WHERE received_at>=?) AS visitors,count(DISTINCT visitor_id) FILTER(WHERE received_at<?) AS previous_visitors,count(DISTINCT visitor_id) FILTER(WHERE received_at>=?) AS current_visitors FROM ${db}.events WHERE site_id=? AND received_at>=? AND received_at<? AND name!='engagement'`,
					[
						BigInt(start),
						BigInt(start),
						BigInt(end - 300000),
						q.siteId,
						BigInt(start - 86400000),
						BigInt(end),
					],
				)
			)[0]!;
			const hours = await this.rows(
				`SELECT floor(received_at/3600000) AS hour,count(DISTINCT visitor_id) AS visitors FROM ${db}.events WHERE site_id=? AND received_at>=? AND received_at<? AND name!='engagement' GROUP BY 1`,
				[q.siteId, BigInt(start), BigInt(end)],
			);
			const countsByHour = new Map(
				hours.map((h) => [Number(h.hour), Number(h.visitors)]),
			);
			return {
				visitors: Number(counts.visitors),
				previousVisitors: Number(counts.previous_visitors),
				currentVisitors: Number(counts.current_visitors),
				hours: Array.from({ length: 25 }, (_, i) => {
					const hour = Math.floor(start / 3600000) + i;
					return { hour: String(hour), visitors: countsByHour.get(hour) || 0 };
				}),
			};
		});
	}
	async close() {
		this.closed = true;
		await this.tail;
		this.connection.closeSync();
		this.instance.closeSync();
	}
}
