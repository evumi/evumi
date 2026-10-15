import { test, expect } from 'bun:test';
import { SQL } from 'bun';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { ceColumns, ceVersion } from '../../packages/imports/src/ce-schema';
import { ceSource, ceConfigRules } from '../../packages/imports/src/ce-source';
import { exportCePackage, verifyCePackage } from '../../packages/imports/src/ce-package';
import { schemas } from '../../packages/imports/src/schema';
import { AnalyticsStore } from '../../packages/analytics/src/index';

const enabled = Boolean(process.env.CE_TEST_PG_URL && process.env.CE_TEST_CH_URL && process.env.CE_TEST_CH_PASSWORD);
(enabled ? test : test.skip)('real read-only PostgreSQL + ClickHouse snapshot: collapse, scope, credentials, exact values, history and restart', async () => {
  // These URLs must point to disposable test containers. The test creates its own randomly named database/role.
  const suffix = randomBytes(6).toString('hex'), db = 'ceqa_' + suffix, reader = 'reader_' + suffix, password = randomBytes(20).toString('hex');
  const pg = new SQL(process.env.CE_TEST_PG_URL!, { max: 1 }), root = await mkdtemp(join(tmpdir(), 'evumi-ce-real-'));
  async function ch(query: string, user = 'fixture_admin', secret = process.env.CE_TEST_CH_PASSWORD!) {
    const result = await fetch(process.env.CE_TEST_CH_URL!, { method: 'POST', headers: { 'X-ClickHouse-User': user, 'X-ClickHouse-Key': secret }, body: query, signal: AbortSignal.timeout(15000) });
    if (!result.ok) { const text = await result.text(); throw new Error('Fixture ClickHouse HTTP ' + result.status + ': ' + text.slice(0, 800)); }
    return await result.text();
  }
  let fixturePg: SQL | undefined, source: ReturnType<typeof ceSource> | undefined;
  try {
    await pg.unsafe(`CREATE DATABASE "${db}"`);
    const fixtureUrl = new URL(process.env.CE_TEST_PG_URL!); fixtureUrl.pathname = '/' + db;
    fixturePg = new SQL(fixtureUrl.href, { max: 1 });
    for (const [table, rule] of Object.entries(ceConfigRules)) {
      const fields = rule.fields.map(name => `"${name}" ${name === 'id' && table.startsWith('shield_rules_') ? 'uuid' : name === 'id' && table === 'tracker_script_configuration' ? 'text' : name === 'id' || name.endsWith('_id') ? 'bigint' : name === 'scroll_threshold' ? 'integer' : name === 'inet' ? 'inet' : ['public', 'conversions_enabled', 'props_enabled', 'funnels_enabled', 'consolidated', 'legacy', 'has_scroll_depth', 'track_404_pages', 'hash_based_routing', 'outbound_links', 'file_downloads', 'revenue_tracking', 'tagged_events', 'form_submissions', 'pageview_props'].includes(name) ? 'boolean' : ['allowed_event_props', 'recipients', 'scopes'].includes(name) ? 'text[]' : ['segment_data', 'custom_props', 'imported_data'].includes(name) ? 'jsonb' : 'text'}`);
      await fixturePg.unsafe(`CREATE TABLE public."${table}" (${fields.join(', ')}, PRIMARY KEY (id))`);
    }
    await fixturePg.unsafe('ALTER TABLE users ADD COLUMN password_hash text, ADD COLUMN totp_secret text');
    await fixturePg.unsafe('ALTER TABLE shared_links ADD COLUMN slug text, ADD COLUMN password_hash text');
    await fixturePg.unsafe('ALTER TABLE api_keys ADD COLUMN key_hash text');
    await fixturePg.unsafe("INSERT INTO teams(id,name) VALUES (7,'selected'),(9,'unrelated')");
    await fixturePg.unsafe("INSERT INTO sites(id,team_id,domain,timezone) VALUES (1,7,'selected.test','Asia/Shanghai'),(2,9,'unrelated.test','UTC'),(3,7,'other-guest.test','UTC')");
    await fixturePg.unsafe("INSERT INTO users(id,email,password_hash,totp_secret) VALUES (100,'owner@fixture.test','PRIVATE_HASH','PRIVATE_TOTP'),(101,'guest@fixture.test','PRIVATE_HASH','PRIVATE_TOTP'),(102,'unrelated@fixture.test','PRIVATE_HASH','PRIVATE_TOTP')");
    await fixturePg.unsafe("INSERT INTO team_memberships(id,team_id,user_id,role) VALUES (10,7,100,'owner'),(11,7,101,'guest'),(12,7,102,'guest')");
    await fixturePg.unsafe("INSERT INTO guest_memberships(id,team_membership_id,site_id,role) VALUES (1,11,1,'viewer'),(2,12,3,'editor')");
    await fixturePg.unsafe("INSERT INTO goals(id,site_id,event_name,display_name,custom_props) VALUES (9007199254740993,1,'Purchase','Purchase', '{\"plan\":\"pro\"}')");
    await fixturePg.unsafe("INSERT INTO site_imports(id,site_id,source,status,start_date,end_date) VALUES (5,1,'google_analytics','completed','2023-12-31','2023-12-31')");
    await fixturePg.unsafe("INSERT INTO shared_links(id,site_id,name,slug,password_hash) VALUES (1,1,'Link','PRIVATE_SLUG','PRIVATE_HASH')");
    await fixturePg.unsafe("INSERT INTO api_keys(id,team_id,user_id,name,key_hash) VALUES (1,7,100,'Stats','PRIVATE_KEYHASH')");
    await fixturePg.unsafe("INSERT INTO team_invitations(id,team_id,email,role) VALUES (1,7,'invite@fixture.test','guest'),(2,7,'otherinvite@fixture.test','guest')");
    await fixturePg.unsafe("INSERT INTO guest_invitations(id,site_id,team_invitation_id,role) VALUES (1,1,1,'viewer'),(2,3,2,'editor')");
    await fixturePg.unsafe("INSERT INTO shield_rules_ip(id,site_id,inet,action) VALUES ('4c51ec2d-8117-4948-b4f1-63f406fbb351',1,'192.0.2.0/24','deny')");
    await fixturePg.unsafe("INSERT INTO tracker_script_configuration(id,site_id,outbound_links) VALUES ('pa-123456789012345678901',1,true)");
    await pg.unsafe(`CREATE ROLE "${reader}" LOGIN PASSWORD '${password}'`);
    await fixturePg.unsafe(`GRANT CONNECT ON DATABASE "${db}" TO "${reader}"`);
    await fixturePg.unsafe(`GRANT USAGE ON SCHEMA public TO "${reader}"`);
    await fixturePg.unsafe(`GRANT SELECT ON ALL TABLES IN SCHEMA public TO "${reader}"`);
    await ch(`CREATE DATABASE ${db}`);
    for (const [table, names] of Object.entries(ceColumns)) {
      const columns = names.map(name => {
        const kind = (schemas as Record<string, Record<string, string>>)[table]?.[name];
        const type = name.endsWith('.key') || name.endsWith('.value') ? 'Array(String)' : name === 'sign' ? 'Int8' : ['site_id', 'user_id', 'session_id', 'import_id'].includes(name) ? 'UInt64' : name === 'date' ? 'Date' : ['timestamp', 'start'].includes(name) ? "DateTime('UTC')" : name.includes('revenue_') && name.endsWith('amount') ? 'Nullable(Decimal64(3))' : table === 'sessions_v2' && ['pageviews', 'events'].includes(name) ? 'Int32' : ['is_bounce'].includes(name) || (name === 'scroll_depth' && !table.startsWith('imported')) ? 'UInt8' : ['duration', 'engagement_time', 'city_geoname_id'].includes(name) ? 'UInt32' : table === 'imported_pages' && ['exits', 'time_on_page', 'active_visitors', 'scroll_depth', 'pageleave_visitors'].includes(name) ? 'UInt64' : kind === 'u32' ? 'UInt32' : kind === 'u64' ? 'UInt64' : 'String';
        return '`' + name + '` ' + type;
      });
      await ch(`CREATE TABLE ${db}.${table} (${columns.join(',')}) ENGINE=${table === 'sessions_v2' ? 'VersionedCollapsingMergeTree(sign,events) PARTITION BY toYYYYMM(start) ORDER BY (site_id,toDate(start),user_id,session_id)' : 'MergeTree ORDER BY site_id'}`);
      await ch(`SYSTEM STOP MERGES ${db}.${table}`);
    }
    const event = { site_id: '1', user_id: '18446744073709551615', session_id: '9007199254740993', timestamp: '2024-01-01 23:59:59', name: 'Purchase', pathname: '/购买', 'meta.key': ['plan'], 'meta.value': ['pro'], revenue_source_amount: '123456789012345.678' };
    await ch(`INSERT INTO ${db}.events_v2 FORMAT JSONEachRow\n` + [event, event, { ...event, timestamp: '2024-01-02 00:01:00' }, { ...event, site_id: '2' }].map(x => JSON.stringify(x)).join('\n'));
    const session = { site_id: '1', user_id: event.user_id, session_id: event.session_id, start: '2024-01-01 23:59:59', timestamp: '2024-01-01 23:59:59', duration: 0, events: 1, pageviews: 0, sign: 1 };
    for (const row of [session, { ...session, sign: -1 }, { ...session, events: 3, timestamp: '2024-01-02 00:01:00', duration: 61 }]) await ch(`INSERT INTO ${db}.sessions_v2 FORMAT JSONEachRow\n` + JSON.stringify(row));
    for (const table of Object.keys(schemas)) await ch(`INSERT INTO ${db}.${table} (site_id,import_id,date,visitors) VALUES (1,5,'2023-12-31',9007199254740993)`);
    await ch(`CREATE USER ${reader} IDENTIFIED WITH sha256_password BY '${password}'`);
    await ch(`GRANT SELECT ON ${db}.* TO ${reader}`);
    // Metadata needed to pin the schema and detect changes to source parts.
    await ch(`GRANT SELECT ON system.tables TO ${reader}`); await ch(`GRANT SELECT ON system.columns TO ${reader}`); await ch(`GRANT SELECT ON system.parts TO ${reader}`);
    await expect(ch(`INSERT INTO ${db}.events_v2 (site_id) VALUES (1)`, reader, password)).rejects.toThrow('HTTP');
    fixtureUrl.username = reader; fixtureUrl.password = password;
    source = ceSource({ postgresUrl: fixtureUrl.href, clickhouse: { url: process.env.CE_TEST_CH_URL!, database: db, user: reader, password } });
    const scope = new SQL(fixtureUrl.href, { max: 1 });
    try { await expect((async () => await scope.unsafe("UPDATE sites SET domain='changed' WHERE id=1"))()).rejects.toThrow(); } finally { await scope.close(); }
    const manifest = await exportCePackage({ source, directory: root, siteIds: ['1'], snapshotId: 'real-' + suffix, version: ceVersion, frozenSnapshot: true });
    const result = await verifyCePackage(root), text = await readFile(join(root, 'config.json'), 'utf8');
    expect(result.rows).toBe(14); expect(manifest.files).toHaveLength(13);
    expect(manifest.files.find(f => f.table === 'sessions_v2')!.rows).toBe(1);
    expect(manifest.files.filter(f => f.table === 'events_v2').map(f => f.rows)).toEqual([2, 1]);
    expect(text).not.toContain('PRIVATE_'); expect(text).not.toContain('unrelated@'); expect(text).not.toContain('otherinvite@');
    expect(result.config.tables.users!.map(u => u.id)).toEqual(['100', '101']);
    expect(result.config.tables.team_invitations!).toHaveLength(1); expect(result.config.tables.guest_invitations!).toHaveLength(1);
    expect(result.config.tables.goals![0]!.id).toBe('9007199254740993');
    expect(result.config.tables.shield_rules_ip![0]).toMatchObject({id:'4c51ec2d-8117-4948-b4f1-63f406fbb351',inet:'192.0.2.0/24'});
    expect(result.config.tables.tracker_script_configuration![0]).toMatchObject({id:'pa-123456789012345678901',outbound_links:true});
    for (const f of manifest.files.filter(f => f.table.startsWith('imported_'))) {
      const row = JSON.parse((await readFile(join(root, f.filename), 'utf8')).trim());
      expect(row.import_id).toBe('5'); expect(row.visitors).toBe('9007199254740993');
    }
    const sessionFile = await readFile(join(root, manifest.files.find(f => f.table === 'sessions_v2')!.filename), 'utf8');
    expect(sessionFile).toContain('"events":"3"'); expect(sessionFile).toContain('2024-01-02 00:01:00');
    const eventFile = await readFile(join(root, manifest.files.find(f => f.table === 'events_v2')!.filename), 'utf8');
    expect(eventFile).toContain('123456789012345.678'); expect(eventFile).toContain('18446744073709551615');
    await exportCePackage({ source, directory: root, siteIds: ['1'], snapshotId: 'real-' + suffix, version: ceVersion, frozenSnapshot: true });
    expect((await verifyCePackage(root)).rows).toBe(14);
    const targetDir = await mkdtemp(join(tmpdir(), 'evumi-ce-real-target-')), target = await AnalyticsStore.open(targetDir);
    const mapping = { id: 'actual-source', teamId: 'target-team', siteId: 'target-site', source: 'plausible-ce', sourceSiteId: '1', timezone: 'Asia/Shanghai', start: Date.UTC(2024, 0, 1), end: Date.UTC(2024, 0, 3) };
    const report = { teamId: mapping.teamId, siteId: mapping.siteId, start: mapping.start, end: mapping.end, timezone: mapping.timezone };
    try {
      expect((await target.stageCeImport(mapping, root)).state).toBe('ready');
      expect((await target.overview(report)).events).toBe(0);
      expect((await target.publishCeImport(mapping.teamId, mapping.siteId, mapping.id)).duplicate).toBe(false);
      expect((await target.overview(report))).toMatchObject({ events: 3, visitors: 1, visits: 1, visitDuration: 61 });
      const historical = await target.importedReport(mapping.teamId, mapping.siteId, { dataset: 'imported_visitors', timezone: mapping.timezone, startDate: '2023-12-31', endDate: '2023-12-31' });
      expect(historical.totals.visitors).toBe('9007199254740993');
      expect((await target.publishCeImport(mapping.teamId, mapping.siteId, mapping.id)).duplicate).toBe(true);
      await target.revokeCeImport(mapping.teamId, mapping.siteId, mapping.id);
      expect((await target.overview(report)).events).toBe(0);
    } finally { await target.close(); await rm(targetDir, { recursive: true, force: true }); }
    await ch(`INSERT INTO ${db}.events_v2 FORMAT JSONEachRow\n` + JSON.stringify(event));
    await expect(exportCePackage({ source, directory: root, siteIds: ['1'], snapshotId: 'real-' + suffix, version: ceVersion, frozenSnapshot: true })).rejects.toThrow('snapshot changed');
    console.log(JSON.stringify({ check: 'ce-snapshot-read-only', databaseEngine: 'ClickHouse 24.12 + PostgreSQL 17', files: manifest.files.length, rows: result.rows, sessionRawRows: 3, sessionEffectiveRows: 1, credentialsExcluded: true, resumeVerified: true }));
  } finally {
    await source?.close(); await fixturePg?.close();
    await pg.unsafe(`DROP DATABASE IF EXISTS "${db}" WITH (FORCE)`); await pg.unsafe(`DROP ROLE IF EXISTS "${reader}"`); await pg.close();
    await ch(`DROP DATABASE IF EXISTS ${db}`); await ch(`DROP USER IF EXISTS ${reader}`);
    await rm(root, { recursive: true, force: true });
  }
}, 120_000);
