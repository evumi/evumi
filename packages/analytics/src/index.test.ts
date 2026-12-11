import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AnalyticsStore } from "./index";
import type { Receipt, ReportRequest } from "@evumi/shared";
const dirs: string[] = [];
const stores: AnalyticsStore[] = [];
afterEach(async () => {
	for (const s of stores.splice(0)) await s.close();
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
async function store() {
	const dir = mkdtempSync(join(tmpdir(), "evumi-duckdb-"));
	dirs.push(dir);
	const db = await AnalyticsStore.open(dir, { maxAttached: 1 });
	stores.push(db);
	return { db, dir };
}
const t = Date.UTC(2026, 9, 14, 1);
const q: ReportRequest = {
	teamId: "team-a",
	siteId: "site-a",
	start: t - 1,
	end: t + 3600000,
	timezone: "Asia/Shanghai",
};
const event = (overrides: Partial<Receipt> = {}): Receipt => ({
	id: crypto.randomUUID(),
	sequence: "1",
	receivedAt: t,
	teamId: q.teamId,
	siteId: q.siteId,
	visitorId: "visitor",
	previousVisitorId: "prev",
	name: "pageview",
	hostname: "example.com",
	pathname: "/",
	referrer: "",
	source: "",
	props: {},
	interactive: true,
	scrollDepth: null,
	engagementTime: 0,
	trackerVersion: 1,
	utmSource: "",
	utmMedium: "",
	utmCampaign: "",
	utmContent: "",
	utmTerm: "",
	browser: "Safari",
	os: "Mac",
	device: "Desktop",
	country: "",
	revenue: null,
	...overrides,
});
test('bulk ingestion keeps distinct visitors separate and rolls back every session update on an invalid row', async () => {
  const { db } = await store();
  const events = Array.from({length:128}, (_, i) => event({
    visitorId:`visitor-${i % 64}`, previousVisitorId:`previous-${i % 64}`,
    sequence:String(i+1), receivedAt:t+i*1000, pathname:i<64?'/entry':'/exit',
  }));
  const batch = {id:'bulk-128',teamId:q.teamId,events};
  const invalid = {...events[127]!, hostname:null as unknown as string};
  await expect(db.ingest({...batch,events:[...events.slice(0,127),invalid]})).rejects.toThrow();
  expect(await db.overview(q)).toMatchObject({events:0,visits:0,visitors:0});
  expect(await db.ingest(batch)).toMatchObject({written:128,duplicate:false});
  expect(await db.overview(q)).toMatchObject({events:128,visits:64,visitors:64,pageviews:128,bounceRate:0});
  expect((await db.breakdown(q,'entry_page')).rows[0]?.name).toBe('/entry');
  expect((await db.breakdown(q,'exit_page')).rows[0]?.name).toBe('/exit');
  expect(await db.ingest({...batch,id:'redelivery'})).toMatchObject({written:0});
  const repeated=event({visitorId:'visitor-0',receivedAt:t+150000,sequence:'129'});
  expect(await db.ingest({id:'repeated-id-in-batch',teamId:q.teamId,events:[repeated,repeated]})).toMatchObject({written:1});
  expect(await db.overview(q)).toMatchObject({events:129,visits:64,visitors:64});
});
test("native DuckDB persists receipts and retries without dropping legitimate repeat pageviews", async () => {
	const { db, dir } = await store();
	const a = event();
	const b = event({ sequence: "2", receivedAt: t + 1000 });
	const batch = { id: "batch-one", teamId: q.teamId, events: [a, b] };
	expect((await db.ingest(batch)).written).toBe(2);
	expect((await db.ingest(batch)).duplicate).toBe(true);
	expect((await db.ingest({ ...batch, id: "another-batch" })).written).toBe(0);
	const result = await db.overview(q);
	expect(result).toMatchObject({
		visitors: 1,
		visits: 1,
		pageviews: 2,
		events: 2,
		bounceRate: 0,
		visitDuration: 1,
	});
	expect(result.series).toEqual([
		{
			date: "2026-10-14",
			visitors: 1,
			pageviews: 2,
			visits: 1,
			viewsPerVisit: 2,
			bounceRate: 0,
			visitDuration: 1,
		},
	]);
	await db.close();
	stores.splice(stores.indexOf(db), 1);
	const recovered = await AnalyticsStore.open(dir);
	stores.push(recovered);
	await recovered.ingest({
		id: "after-restart",
		teamId: q.teamId,
		events: [event({ sequence: "3", receivedAt: t + 2000, name: "Signup" })],
	});
	expect(await recovered.overview(q)).toMatchObject({
		visits: 1,
		events: 3,
		pageviews: 2,
	});
});
test("team attachment eviction preserves isolation and session boundaries", async () => {
	const { db } = await store();
	await db.ingest({ id: "a", teamId: q.teamId, events: [event()] });
	await db.ingest({
		id: "b",
		teamId: "team-b",
		events: [event({ teamId: "team-b", siteId: "site-b" })],
	});
	expect((await db.overview(q)).pageviews).toBe(1);
	expect((await db.overview({ ...q, siteId: "site-b" })).pageviews).toBe(0);
	await db.ingest({
		id: "later",
		teamId: q.teamId,
		events: [event({ receivedAt: t + 1800001 })],
	});
	expect((await db.overview(q)).visits).toBe(2);
});
test("engagement cannot create visits and does not change bounce or visit duration", async () => {
	const { db } = await store();
	await db.ingest({
		id: "orphan",
		teamId: q.teamId,
		events: [event({ name: "engagement", engagementTime: 1000 })],
	});
	expect((await db.overview(q)).visitors).toBe(0);
	await db.ingest({ id: "view", teamId: q.teamId, events: [event()] });
	await db.ingest({
		id: "heart",
		teamId: q.teamId,
		events: [
			event({ name: "engagement", receivedAt: t + 3000, engagementTime: 3000 }),
		],
	});
	expect(await db.overview(q)).toMatchObject({
		visits: 1,
		events: 1,
		bounceRate: 100,
		visitDuration: 0,
	});
});

test("site summaries respect 24-hour/current-visitor boundaries and site isolation", async () => {
	const { db } = await store();
	const now = t + 86400000;
	await db.ingest({
		id: "summary",
		teamId: q.teamId,
		events: [
			event({ receivedAt: t - 1, visitorId: "previous" }),
			event({ receivedAt: t, visitorId: "start" }),
			event({ receivedAt: now - 299999, visitorId: "current" }),
			event({ receivedAt: now - 1, siteId: "other-site", visitorId: "other" }),
			event({ receivedAt: now - 1, name: "engagement", visitorId: "orphan" }),
			event({ receivedAt: now, visitorId: "future" }),
		],
	});
	const summary = await db.summary({ ...q, end: now });
	expect(summary).toMatchObject({
		visitors: 2,
		previousVisitors: 1,
		currentVisitors: 1,
	});
	expect(summary.hours.reduce((sum, h) => sum + h.visitors, 0)).toBe(2);
});

test("report dimensions and parameterized filters keep one consistent site/time scope", async () => {
	const { db } = await store();
	await db.ingest({
		id: "dimensions",
		teamId: q.teamId,
		events: [
			event({
				visitorId: "one",
				browser: "Chrome",
				pathname: "/pricing",
				source: "Google",
				country: "US",
				props: { plan: "pro' OR 1=1 --" },
			}),
			event({
				visitorId: "two",
				browser: "Safari",
				pathname: "/docs",
				source: "",
				country: "DE",
				props: { plan: "free" },
			}),
			event({
				visitorId: "other",
				siteId: "other",
				browser: "Chrome",
				pathname: "/pricing",
				country: "US",
			}),
		],
	});
	expect(
		(await db.breakdown(q, "browser")).rows.map((r) => [r.name, r.visitors]),
	).toEqual([
		["Chrome", 1],
		["Safari", 1],
	]);
	const filtered = {
		...q,
		filters: [
			{
				dimension: "prop:plan" as const,
				operator: "is" as const,
				values: ["pro' OR 1=1 --"],
			},
		],
	};
	expect((await db.overview(filtered)).visitors).toBe(1);
	expect((await db.breakdown(filtered, "country")).rows[0]?.name).toBe("US");
	expect((await db.breakdown(filtered, "entry_page")).rows[0]?.name).toBe(
		"/pricing",
	);
	expect(await db.properties(q)).toEqual(["plan"]);
	expect((await db.breakdown(q, "channel")).rows.map((r) => r.name)).toEqual([
		"Direct",
		"Organic Search",
	]);
	expect((await db.breakdown(q, "browser", 1)).hasMore).toBe(true);
	expect(
		(
			await db.overview({
				...q,
				filters: [
					{ dimension: "prop:missing", operator: "is_not", values: ["x"] },
				],
			})
		).visitors,
	).toBe(0);
});

test("goal conversion counts and missing/empty property values remain distinct", async () => {
	const { db } = await store();
	await db.ingest({
		id: "goals",
		teamId: q.teamId,
		events: [
			event({ visitorId: "one", props: { plan: "" } }),
			event({ visitorId: "two", name: "Signup", props: { plan: "paid" } }),
			event({ visitorId: "two", name: "Signup" }),
			event({ visitorId: "three" }),
		],
	});
	const goals = await db.goals(q, [
		{ id: "goal", name: "注册", kind: "event", value: "Signup" },
		{ id: "zero", name: "购买", kind: "event", value: "Purchase" },
	]);
	expect(goals[0]).toMatchObject({ visitors: 1, events: 2 });
	expect(goals[0]!.rate).toBeCloseTo(100 / 3);
	expect(goals[1]).toMatchObject({ visitors: 0, events: 0, rate: 0 });
	const props = await db.breakdown(q, "prop:plan");
	expect(props.rows.some((r) => r.missing && r.visitors === 2)).toBe(true);
	expect(
		props.rows.some((r) => !r.missing && r.name === "" && r.visitors === 1),
	).toBe(true);
});

test("DuckDB journeys preserve order, apply cohort filters only to entry, and read completion after range end", async () => {
	const { db } = await store();
	await db.ingest({
		id: "journey",
		teamId: q.teamId,
		events: [
			event({ sequence: "3", receivedAt: t + 2000, name: "C" }),
			event({ sequence: "1", name: "A", props: { plan: "pro" } }),
			event({ sequence: "2", receivedAt: t + 1000, name: "B" }),
			event({ visitorId: "other", siteId: "other-site", name: "C" }),
		],
	});
	const definition = {
		mode: "sequential",
		counting: "sessions",
		windowMinutes: 0,
		steps: ["A", "B", "C"].map((value) => ({
			name: value,
			kind: "event",
			value,
			match: "exact",
		})),
	};
	const result = await db.funnel(
		{
			...q,
			end: t + 500,
			filters: [{ dimension: "prop:plan", operator: "is", values: ["pro"] }],
		},
		definition,
	);
	expect(result.steps.map((s) => s.count)).toEqual([1, 1, 1]);
	expect(result.medianSeconds).toBe(2);
	expect(
		(
			await db.explore(q, {
				direction: "backward",
				path: [{ kind: "event", value: "C" }],
			})
		).rows,
	).toEqual([{ kind: "event", value: "B", count: 1 }]);
	expect(
		(await db.breakdown(q, "event", 9, "B")).rows.map((r) => r.name),
	).toEqual(["B"]);
	expect(
		(await db.overview({ ...q, interval: "hour" })).series[0],
	).toMatchObject({ date: String(t), visits: 1 });
});

test('detail pages paginate, sort and isolate site scope; timelines exclude other sessions',async()=>{
 const {db}=await store();
 await db.ingest({id:'details-fixture',teamId:q.teamId,events:[event({pathname:'/a',country:'US',city:'Mountain View',latitude:37.4,longitude:-122.1}),event({sequence:'2',receivedAt:t+1000,pathname:'/b'}),event({sequence:'3',receivedAt:t+2000,name:'Signup',props:{plan:'pro'}}),event({sequence:'4',receivedAt:t+3000,siteId:'private-site',pathname:'/secret'})]});
 const page=await db.details(q,{kind:'pages',limit:1,sort:'name',direction:'asc'});expect(page.total).toBe(2);expect(page.hasMore).toBe(true);expect(page.rows[0]?.name).toBe('/a');expect(page.rows[0]?.trend?.length).toBe(28);expect(page.rows[0]?.trend?.reduce((sum,p)=>sum+p.value,0)).toBe(1);
 const second=await db.details(q,{kind:'pages',limit:1,offset:1,sort:'name',direction:'asc'});expect(second.rows[0]?.name).toBe('/b');expect(second.hasMore).toBe(false);
 expect((await db.details(q,{kind:'events'})).rows[0]?.name).toBe('Signup');
 expect((await db.details(q,{kind:'pages',search:"' OR 1=1"})).rows).toHaveLength(0);
 const sessions=await db.details(q,{kind:'sessions'});expect(sessions.rows).toHaveLength(1);expect(sessions.rows[0]).toMatchObject({events:3,entryPage:'/a',exitPage:'/b',duration:2});
 const timeline=await db.sessionTimeline(q,sessions.rows[0]!.id);expect(timeline.map(e=>e.name)).toEqual(['pageview','pageview','Signup']);
 await expect(db.sessionTimeline({...q,siteId:'private-site'},sessions.rows[0]!.id)).rejects.toThrow('Session not found');
 await expect(db.details(q,{kind:'pages',sort:'name;DROP TABLE events'})).rejects.toThrow('Invalid detail sort');
 const live=await db.details(q,{kind:'realtime'});expect(live.rows).toHaveLength(3);expect(live.rows.at(-1)).toMatchObject({city:'Mountain View',latitude:37.4,longitude:-122.1});
 const cities=await db.breakdown(q,'city');expect(cities.rows.find(r=>r.name==='Mountain View')).toMatchObject({visitors:1,country:'US',latitude:37.4,longitude:-122.1});
 expect(cities.rows.find(r=>r.missing)?.latitude).toBeUndefined();
});


test('tabs share one visitor/session, midnight bridges sessions and real reloads survive receipt retry',async()=>{
 const {db}=await store(); const midnight=Date.UTC(2026,9,15);
 const first=event({receivedAt:midnight-1000,visitorId:'day-one',previousVisitorId:'old',pathname:'/tab-one'});
 const second=event({receivedAt:midnight+1000,visitorId:'day-two',previousVisitorId:'day-one',pathname:'/tab-two',source:'late-referral'});
 const reload=event({receivedAt:midnight+2000,visitorId:'day-two',previousVisitorId:'day-one',pathname:'/tab-two'});
 const batch={id:'tabs',teamId:q.teamId,events:[first,second,reload]};
 expect((await db.ingest(batch)).written).toBe(3);expect((await db.ingest(batch)).duplicate).toBe(true);
 expect((await db.ingest({...batch,id:'retry-receipts'})).written).toBe(0);
 const range={...q,start:midnight-5000,end:midnight+4000000};
 expect(await db.overview(range)).toMatchObject({visitors:2,visits:1,pageviews:3,bounceRate:0});
 const sources=await db.breakdown(range,'source');expect(sources.rows).toHaveLength(1);expect(sources.rows[0]!.name).toBe('');
 await db.ingest({id:'timeout',teamId:q.teamId,events:[event({receivedAt:midnight+1802001,visitorId:'day-two',previousVisitorId:'day-one'})]});
 expect(await db.overview(range)).toMatchObject({visitors:2,visits:2,pageviews:4});
});

test('session first-touch campaign attribution survives navigation, restart and later conversions',async()=>{
 const {db,dir}=await store();
 await db.ingest({id:'campaign-entry',teamId:q.teamId,events:[event({source:'Newsletter',referrer:'https://news.test/',utmSource:'newsletter',utmMedium:'email',utmCampaign:'launch',country:'US',browser:'Firefox'})]});
 await db.close();stores.splice(stores.indexOf(db),1);
 const recovered=await AnalyticsStore.open(dir);stores.push(recovered);
 await recovered.ingest({id:'campaign-conversion',teamId:q.teamId,events:[event({sequence:'2',receivedAt:t+1000,pathname:'/checkout',name:'Purchase',source:'Late referral',utmSource:'late',utmCampaign:'wrong',country:'DE',browser:'Chrome'})]});
 const conversion={...q,filters:[{dimension:'event' as const,operator:'is' as const,values:['Purchase']}]};
 for(const [dimension,name] of [['source','Newsletter'],['utm_source','newsletter'],['utm_medium','email'],['utm_campaign','launch'],['country','US'],['browser','Firefox']] as const){
   const rows=(await recovered.breakdown(conversion,dimension)).rows;expect(rows).toHaveLength(1);expect(rows[0]!.name).toBe(name);
 }
 await recovered.ingest({id:'next-session',teamId:q.teamId,events:[event({receivedAt:t+1801001,source:'New campaign',utmCampaign:'second'})]});
 expect((await recovered.breakdown(q,'utm_campaign')).rows.map(r=>r.name).sort()).toEqual(['launch','second']);
});

test("late native events inside published import coverage are skipped without failing the batch", async () => {
	const { db } = await store();
	const covered = t - 2 * 86400000, fresh = t;
	await db.ingest({ id: "warm", teamId: q.teamId, events: [event({ receivedAt: fresh - 60000 })] });
	await (db as any).serial(async () => {
		const alias = await (db as any).catalog(q.teamId);
		await (db as any).connection.run(`INSERT INTO ${alias}.source_coverage VALUES ('imp',?,'imported_visitors',?,?,'UTC'),('kept',?,'imported_visitors',?,?,'UTC')`, [q.siteId, BigInt(covered - 3600000), BigInt(covered + 3600000), q.siteId, BigInt(covered + 7200000), BigInt(covered + 10800000)]);
		await (db as any).connection.run(`INSERT INTO ${alias}.import_native_precedence VALUES ('kept',?,?,?)`, [q.siteId, BigInt(covered + 7200000), BigInt(covered + 10800000)]);
	});
	// One aggregate-only day event, one preserve-sequences event, one current event: the batch commits.
	const result = await db.ingest({ id: "mixed", teamId: q.teamId, events: [
		event({ receivedAt: covered, visitorId: "late" }),
		event({ receivedAt: covered + 9000000, visitorId: "kept" }),
		event({ receivedAt: fresh, visitorId: "fresh" }),
	] });
	expect(result).toEqual({ duplicate: false, written: 2, skipped: 1 });
	expect(await db.ingest({ id: "mixed", teamId: q.teamId, events: [] })).toEqual({ duplicate: true, written: 0 });
	const today = await db.overview({ ...q, start: t - 3600000, end: t + 3600000, includeImported: false });
	expect(today.visitors).toBe(2);
});

test("hourly series keys start at local hours in half-hour offset timezones", async () => {
	const { db } = await store();
	const midnight = Date.parse("2026-10-14T00:00:00+05:30");
	await db.ingest({ id: "ist", teamId: q.teamId, events: [
		event({ receivedAt: midnight + 10 * 60000, visitorId: "a" }),
		event({ receivedAt: midnight + 70 * 60000, visitorId: "b" }),
		event({ receivedAt: midnight + 130 * 60000, visitorId: "c" }),
	] });
	const ov = await db.overview({ ...q, timezone: "Asia/Kolkata", start: midnight, end: midnight + 3 * 3600000, interval: "hour", includeImported: false });
	expect(ov.series.map(s => [Number(s.date), s.visitors])).toEqual([[midnight, 1], [midnight + 3600000, 1], [midnight + 7200000, 1]]);
});

test('a delayed pageview joins a later session, restores first touch and does not move the exit backwards', async () => {
  const { db, dir } = await store();
  const send = (events: Receipt[]) => db.ingest({ id: crypto.randomUUID(), teamId: q.teamId, events });
  await send([event({ receivedAt: t + 120000, pathname: '/middle', sequence: '1', source: 'Later', country: 'US' }), event({ receivedAt: t + 180000, pathname: '/exit', sequence: '2' })]);
  const delayed = event({ receivedAt: t, pathname: '/entry', sequence: '3', source: 'Original', country: 'CN' });
  await send([delayed]);
  await send([event({ receivedAt: t + 60000, pathname: '/between', sequence: '4' })]);
  expect(await db.overview(q)).toMatchObject({ visits: 1, visitors: 1, pageviews: 4 });
  expect((await db.breakdown(q, 'entry_page')).rows[0]!.name).toBe('/entry');
  expect((await db.breakdown(q, 'exit_page')).rows[0]!.name).toBe('/exit');
  expect((await db.breakdown(q, 'country')).rows).toMatchObject([{ name: 'CN', pageviews: 4 }]);
  expect((await db.breakdown(q, 'source')).rows[0]!.name).toBe('Original');
  await db.close(); stores.splice(stores.indexOf(db), 1);
  const reopened = await AnalyticsStore.open(dir, { maxAttached: 1 }); stores.push(reopened);
  expect(await reopened.ingest({ id: crypto.randomUUID(), teamId: q.teamId, events: [{ ...delayed, receivedAt: t + 1000, visitorId: 'changed-after-network-reconnect' }] })).toMatchObject({ written: 0 });
  expect(await reopened.overview(q)).toMatchObject({ visits: 1, visitors: 1, pageviews: 4 });
});

test('late delivery can bridge a session gap without losing events or merging another visitor', async () => {
  const { db } = await store();
  const send = (events: Receipt[]) => db.ingest({ id: crypto.randomUUID(), teamId: q.teamId, events });
  await send([event({ pathname: '/first', source: 'Original' }), event({ receivedAt: t + 31 * 60000, pathname: '/last', sequence: '2', source: 'Later' }), event({ receivedAt: t + 30 * 60000, visitorId: 'other', previousVisitorId: 'other-prev', sequence: '3' })]);
  expect(await db.overview(q)).toMatchObject({ visits: 3, visitors: 2, pageviews: 3 });
  await send([event({ receivedAt: t + 29 * 60000, pathname: '/bridge', sequence: '4' })]);
  expect(await db.overview(q)).toMatchObject({ visits: 2, visitors: 2, pageviews: 4 });
  const rows = (await db.breakdown(q, 'source')).rows;
  expect(rows.find(r => r.name === 'Original')?.pageviews).toBe(3);
  expect(rows.some(r => r.name === 'Later')).toBe(false);
});

test('late events across a salt rotation join the next-day session without moving its latest identity backwards', async () => {
  const { db } = await store();
  const send = (events: Receipt[]) => db.ingest({ id: crypto.randomUUID(), teamId: q.teamId, events });
  await send([event({ receivedAt: t + 60000, visitorId: 'today', previousVisitorId: 'yesterday', pathname: '/next-day' })]);
  await send([event({ visitorId: 'yesterday', previousVisitorId: 'day-before', followingVisitorId: 'today', pathname: '/previous-day', sequence: '2' })]);
  await send([event({ receivedAt: t + 120000, visitorId: 'today', previousVisitorId: 'yesterday', pathname: '/last', sequence: '3' })]);
  expect(await db.overview(q)).toMatchObject({ visits: 1, pageviews: 3 });
  expect((await db.breakdown(q, 'entry_page')).rows[0]!.name).toBe('/previous-day');
  expect((await db.breakdown(q, 'exit_page')).rows[0]!.name).toBe('/last');
});

test('event-only scopes omit sessions join unless filtered by entry or exit page', async () => {
  const { db } = await store();
  await db.ingest({ id: 'opt-join', teamId: q.teamId, events: [
    event({ sequence: '1', receivedAt: t, pathname: '/landing', props: { tier: 'pro' } }),
    event({ sequence: '2', receivedAt: t + 1000, name: 'Signup', pathname: '/signup', props: { tier: 'pro' } }),
  ] });
  const conn = (db as any).connection, origRead = conn.runAndReadAll.bind(conn);
  const queries: string[] = [];
  conn.runAndReadAll = (sql: string, ...args: any[]) => { queries.push(sql); return origRead(sql, ...args); };
  try {
    expect(await db.currentVisitors({ ...q, end: t + 10_000 })).toEqual({ currentVisitors: 1 });
    expect(queries.some(s => s.includes('.sessions'))).toBe(false);
    queries.length = 0;
    expect(await db.properties({ ...q, includeImported: false })).toEqual(['tier']);
    expect(queries.some(s => s.includes('.sessions'))).toBe(false);
    queries.length = 0;
    expect((await db.details(q, { kind: 'realtime' })).rows).toHaveLength(2);
    expect(queries.some(s => s.includes('.sessions'))).toBe(false);
    queries.length = 0;
    // Filtering by entry_page automatically opts back into the sessions join.
    expect(await db.properties({ ...q, includeImported: false, filters: [{ dimension: 'entry_page', operator: 'is', values: ['/landing'] }] })).toEqual(['tier']);
    expect(queries.some(s => s.includes('.sessions'))).toBe(true);
    queries.length = 0;
    // Event breakdown skips sessions join for its native query (only totals denominator uses sessions).
    expect((await db.breakdown({ ...q, includeImported: false }, 'event')).rows[0]).toMatchObject({ name: 'Signup', visitors: 1 });
    expect(queries.some(s => s.includes("e.name NOT IN ('pageview','engagement')") && !s.includes('.sessions'))).toBe(true);
  } finally {
    conn.runAndReadAll = origRead;
  }
});

test('sessionTimeline rejects empty and whitespace-only sessionId even when sessionless events exist', async () => {
  const { db } = await store();
  await db.ingest({
    id: 'sessionless-timeline-guard',
    teamId: q.teamId,
    events: [
      event({
        name: 'Payment',
        pathname: '',
        source: 'Unattributed payment',
        interactive: false,
        paymentWebhook: true,
        revenue: { amount: '49.00', currency: 'USD' },
      }),
    ],
  });
  await expect(db.sessionTimeline(q, '')).rejects.toThrow('Invalid session');
  await expect(db.sessionTimeline(q, '   ')).rejects.toThrow('Invalid session');
  await expect(db.sessionTimeline(q, null)).rejects.toThrow('Invalid session');
});
