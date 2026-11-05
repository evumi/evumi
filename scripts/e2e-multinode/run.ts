// End-to-end check of multi-node mode against real services: VaultS3 (the S3 service Berth
// runs, at the same digest), a Redis primary and replica, two app and two analytics replicas
// built from this checkout. Events go to both app replicas while the app writer, the analytics
// writer and the Redis primary are killed; afterwards every event must be counted exactly once
// and a control-database write must survive a writer change.
//
//   docker build -t evumi:local . && docker build -f Dockerfile.object-storage -t evumi:object-storage .
//   bun scripts/e2e-multinode/run.ts [--keep]
import { randomBytes, randomUUID } from "node:crypto";

const VAULTS3 = "ghcr.io/virgoone/vaults3@sha256:a6316b9b415c6e037b6b00982c4dbd767e4cce11f367d2f1b9b498c923ed6075";
const REDIS = "redis:7.4.6-alpine";
const AWS = "amazon/aws-cli:2.27.50";
const NET = "evumi-e2e";
const BUCKET = "evumi-e2e";
const keep = process.argv.includes("--keep");
const events = Number(process.env.E2E_EVENTS || 600);

const s3Access = "e2e" + randomBytes(8).toString("hex");
const s3Secret = randomBytes(24).toString("hex");
const internalSecret = randomBytes(32).toString("hex");
const authSecret = randomBytes(32).toString("hex");

type Out = { code: number; stdout: string; stderr: string };
async function run(argv: string[], opts: { env?: Record<string, string>; allowFail?: boolean } = {}): Promise<Out> {
  const p = Bun.spawn(argv, { stdout: "pipe", stderr: "pipe", env: { ...process.env, ...opts.env } });
  const [stdout, stderr, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  if (code && !opts.allowFail) throw new Error(`${argv.slice(0, 3).join(" ")} failed (${code}): ${stderr.trim() || stdout.trim()}`);
  return { code, stdout, stderr };
}
const docker = (...a: string[]) => run(["docker", ...a]);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const log = (m: string) => console.log(`[${new Date().toISOString().slice(11, 19)}] ${m}`);

async function until<T>(what: string, ms: number, f: () => Promise<T | undefined | false>): Promise<T> {
  const end = Date.now() + ms;
  let last: unknown;
  while (Date.now() < end) {
    try {
      const v = await f();
      if (v) return v;
    } catch (e) { last = e; }
    await sleep(500);
  }
  throw new Error(`timed out waiting for ${what}${last ? `: ${last}` : ""}`);
}

const s3Env = (prefix: string) => ({
  EVUMI_S3_BUCKET: BUCKET, EVUMI_S3_PREFIX: prefix, EVUMI_S3_ENDPOINT: "vaults3:9000", EVUMI_S3_REGION: "us-east-1",
  EVUMI_S3_USE_SSL: "false", EVUMI_S3_ACCESS_KEY_ID: s3Access, EVUMI_S3_SECRET_ACCESS_KEY: s3Secret,
});
const common = {
  BIND_HOST: "0.0.0.0", PORT: "8787", ANALYTICS_PORT: "8788", ANALYTICS_URL: "http://analytics:8788",
  REDIS_URL: "redis://redis:6379/0", SQLITE_PATH: "/data/control/control.sqlite", ANALYTICS_DATA_DIR: "/data/analytics",
  IMPORTS_DATA_DIR: "/data/imports", BETTER_AUTH_SECRET: authSecret, INTERNAL_API_SECRET: internalSecret,
  EVUMI_OWNERSHIP: "redis", EVUMI_HANDOFF_COMPATIBILITY: "e2e-1", TRUST_PROXY: "true", APP_URL: "http://localhost:18787",
  DUCKDB_MEMORY_LIMIT: "256MB", DUCKDB_THREADS: "1", ...s3Env("evumi"),
};

const apps = { app1: 18787, app2: 18797 } as const;
const analytics = { analytics1: 18788, analytics2: 18798 } as const;

async function startApp(name: keyof typeof apps, extra: Record<string, string> = {}) {
  const env = { ...common, ...extra };
  await docker("run", "-d", "--name", `e2e-${name}`, "--network", NET, "--init", "--stop-timeout", "60",
    "-p", `127.0.0.1:${apps[name]}:8787`, ...Object.entries(env).flatMap(([k, v]) => ["-e", `${k}=${v}`]), "evumi:local");
}
async function startAnalytics(name: keyof typeof analytics) {
  const env = {
    ...common, DUCKDB_STORAGE: "s3", DUCKDB_S3_BUCKET: BUCKET, DUCKDB_S3_PREFIX: "evumi-duckdb", DUCKDB_S3_ENDPOINT: "vaults3:9000",
    DUCKDB_S3_REGION: "us-east-1", DUCKDB_S3_USE_SSL: "false", DUCKDB_S3_ACCESS_KEY_ID: s3Access, DUCKDB_S3_SECRET_ACCESS_KEY: s3Secret,
  };
  await docker("run", "-d", "--name", `e2e-${name}`, "--network", NET, "--network-alias", "analytics", "--init", "--stop-timeout", "60",
    "-p", `127.0.0.1:${analytics[name]}:8788`, ...Object.entries(env).flatMap(([k, v]) => ["-e", `${k}=${v}`]),
    "evumi:object-storage", "bun", "--smol", "run", "apps/analytics/src/index.ts");
}

const ready = (port: number) => until(`ready on ${port}`, 120_000, async () => (await fetch(`http://127.0.0.1:${port}/_evumi/ready`)).ok);

async function cleanup() {
  const ps = await run(["docker", "ps", "-aq", "--filter", "name=^e2e-"], { allowFail: true });
  const ids = ps.stdout.trim().split("\n").filter(Boolean);
  if (ids.length) await run(["docker", "rm", "-f", ...ids], { allowFail: true });
  await run(["docker", "network", "rm", NET], { allowFail: true });
}

async function aws(...args: string[]) {
  return docker("run", "--rm", "--network", NET, "-e", `AWS_ACCESS_KEY_ID=${s3Access}`, "-e", `AWS_SECRET_ACCESS_KEY=${s3Secret}`,
    "-e", "AWS_DEFAULT_REGION=us-east-1", AWS, "--endpoint-url", "http://vaults3:9000", ...args);
}

async function main() {
  await cleanup();
  await docker("network", "create", NET);
  log("starting VaultS3 and Redis");
  await docker("run", "-d", "--name", "e2e-vaults3", "--network", NET, "--network-alias", "vaults3",
    "-e", `VAULTS3_ACCESS_KEY=${s3Access}`, "-e", `VAULTS3_SECRET_KEY=${s3Secret}`, "-e", "VAULTS3_DATA_DIR=/data", "-e", "VAULTS3_METADATA_DIR=/metadata", VAULTS3);
  await docker("run", "-d", "--name", "e2e-redis-a", "--network", NET, "--network-alias", "redis", REDIS,
    "redis-server", "--appendonly", "yes", "--appendfsync", "always", "--maxmemory-policy", "noeviction");
  await docker("run", "-d", "--name", "e2e-redis-b", "--network", NET, REDIS,
    "redis-server", "--appendonly", "yes", "--appendfsync", "always", "--maxmemory-policy", "noeviction", "--replicaof", "e2e-redis-a", "6379");
  await until("VaultS3", 60_000, async () => (await aws("s3", "mb", `s3://${BUCKET}`).catch(() => null)) != null);
  log("bucket created");
  if (process.argv.includes("--infra-only")) return;

  // Brand-new installation: only the first app may create an empty control database.
  await startApp("app1", { EVUMI_LEASE_BOOTSTRAP: "1" });
  await ready(apps.app1);
  const boot = await docker("exec", "-e", "BOOTSTRAP_EMAIL=e2e@example.test", "-e", `BOOTSTRAP_PASSWORD=${randomBytes(12).toString("hex")}`,
    "-e", "BOOTSTRAP_DOMAIN=e2e.example.test", "-e", "BOOTSTRAP_TIMEZONE=UTC", "e2e-app1", "bun", "run", "scripts/bootstrap.ts");
  const { teamId, site } = JSON.parse(boot.stdout.trim().split("\n").at(-1)!) as { teamId: string; site: { id: string } };
  log(`bootstrapped team ${teamId} site ${site.id}`);
  await startApp("app2");
  await startAnalytics("analytics1");
  await startAnalytics("analytics2");
  await Promise.all([ready(apps.app2), ready(analytics.analytics1), ready(analytics.analytics2)]);
  log(`all replicas ready; app holder ${await holder("app")}, analytics holder ${await holder("analytics")}`);

  // A control-database write made on the holder must reach whoever holds next.
  const marker = `e2e-${randomUUID().slice(0, 8)}`;
  await sql(await holder("app"), `UPDATE teams SET name='${marker}' WHERE id='${teamId}'`);
  await sleep(3000);

  const sent = new Set<string>();
  const failures: string[] = [];
  const takeover = { app: 0, analytics: 0, planned: 0 };
  const sender = (async () => {
    for (let i = 0; i < events; i++) {
      const id = randomUUID();
      sent.add(id);
      const port = i % 2 ? apps.app2 : apps.app1;
      // Like the tracker: retry with the same delivery id until accepted.
      for (let attempt = 0; ; attempt++) {
        const r = await fetch(`http://127.0.0.1:${port === apps.app1 && attempt % 2 ? apps.app2 : port}/api/event`, {
          method: "POST",
          headers: {
            "content-type": "text/plain", "user-agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36",
            "x-forwarded-for": `198.51.100.${(i % 200) + 1}`,
          },
          body: JSON.stringify({ n: "pageview", u: `https://e2e.example.test/p/${i % 7}`, d: "e2e.example.test", evumi_event_id: id, evumi_qt: Math.min(attempt * 500, 300000) }),
        }).catch((e) => ({ ok: false, status: 0, text: async () => String(e) }));
        // A lost response with a retry is the case deduplication exists for: send some twice.
        if (r.ok && i % 25 === 0 && attempt === 0) continue;
        if (r.ok) break;
        if (attempt > 240) { failures.push(`${id}: ${r.status} ${await r.text()}`); break; }
        await sleep(250);
      }
      await sleep(20);
    }
  })();

  const chaos = (async () => {
    await sleep(4000);
    const appLease = (await lease("app"))!;
    const appHolder = appLease.name;
    log(`SIGKILL app holder ${appHolder} (generation ${appLease.generation})`);
    const t0 = Date.now();
    await docker("kill", appHolder);
    const next = await takeoverFrom("app", appLease.generation);
    takeover.app = Date.now() - t0;
    log(`app lease taken by ${next.name} (generation ${next.generation}) after ${takeover.app} ms`);
    await sleep(3000);
    const anLease = (await lease("analytics"))!;
    const anHolder = anLease.name;
    log(`SIGKILL analytics holder ${anHolder} (generation ${anLease.generation})`);
    const t1 = Date.now();
    await docker("kill", anHolder);
    const nextAn = await takeoverFrom("analytics", anLease.generation);
    takeover.analytics = Date.now() - t1;
    log(`analytics lease taken by ${nextAn.name} (generation ${nextAn.generation}) after ${takeover.analytics} ms`);
    await sleep(3000);
    // What Berth's panel does when the primary's node goes away: promote the replica, move the alias.
    log("SIGKILL Redis primary, promote replica");
    await docker("kill", "e2e-redis-a");
    await docker("exec", "e2e-redis-b", "redis-cli", "REPLICAOF", "NO", "ONE");
    await docker("network", "disconnect", NET, "e2e-redis-b");
    await docker("network", "connect", "--alias", "redis", NET, "e2e-redis-b");
    redisNode = "e2e-redis-b";
    await sleep(3000);
    // The killed replicas come back, as the platform restarts them.
    for (const n of [appHolder, anHolder]) await docker("start", n);
  })();
  await Promise.all([sender, chaos]);
  log(`sent ${sent.size} events, ${failures.length} never accepted`);
  for (const f of failures.slice(0, 5)) log(`  ${f}`);

  await Promise.all([ready(apps.app1), ready(apps.app2), ready(analytics.analytics1), ready(analytics.analytics2)]);
  const name = await sql(await holder("app"), `SELECT name FROM teams WHERE id='${teamId}'`);
  log(`control write after takeover: ${name === marker ? "kept" : `LOST (${name})`}`);

  // Planned switch (SIGTERM): a write made immediately before the stop must survive.
  const marker2 = `e2e-${randomUUID().slice(0, 8)}`;
  const planned = (await lease("app"))!;
  await sql(planned.name, `UPDATE teams SET name='${marker2}' WHERE id='${teamId}'`);
  const t2 = Date.now();
  // The old process releases the lease before it finishes closing idle connections.
  const stopping = docker("stop", planned.name);
  const afterStop = await takeoverFrom("app", planned.generation);
  takeover.planned = Date.now() - t2;
  await stopping;
  const name2 = await sql(afterStop.name, `SELECT name FROM teams WHERE id='${teamId}'`);
  log(`planned stop of ${planned.name}: ${afterStop.name} took over after ${takeover.planned} ms (old process exited after ${Date.now() - t2} ms), write ${name2 === marker2 ? "kept" : `LOST (${name2})`}`);
  await docker("start", planned.name);

  const report = { teamId, siteId: site.id, start: Date.now() - 86400000, end: Date.now() + 60000, timezone: "UTC" };
  const counted = await until("all events counted", 180_000, async () => {
    const r = await fetch(`http://127.0.0.1:${analytics.analytics1}/overview-totals`, {
      method: "POST", headers: { authorization: `Bearer ${internalSecret}`, "content-type": "application/json" }, body: JSON.stringify(report),
    });
    if (!r.ok) throw new Error(`${r.status} ${await r.text()}`);
    const m = (await r.json()) as { pageviews?: number };
    if (typeof m.pageviews !== "number") throw new Error(`unexpected report ${JSON.stringify(m)}`);
    lastCount = m.pageviews;
    return m.pageviews >= sent.size - failures.length ? m.pageviews : undefined;
  }).catch((e) => { log(String(e)); return lastCount; });
  await sleep(5000);
  const r = await fetch(`http://127.0.0.1:${analytics.analytics2}/overview-totals`, {
    method: "POST", headers: { authorization: `Bearer ${internalSecret}`, "content-type": "application/json" }, body: JSON.stringify(report),
  });
  const final = ((await r.json()) as { pageviews: number }).pageviews;
  const expected = sent.size - failures.length;
  log(`pageviews counted ${final} (first read ${counted}), expected ${expected}; takeover app ${takeover.app} ms, analytics ${takeover.analytics} ms`);
  const ok = final === expected && failures.length === 0 && name === marker && name2 === marker2 && takeover.app < 60_000 && takeover.analytics < 60_000 && takeover.planned < 10_000;
  log(ok ? "PASS" : "FAIL");
  if (!ok) process.exitCode = 1;
}

let redisNode = "e2e-redis-a";
let lastCount = -1;
// Lease values hold the holder's address and generation; map the address back to a container.
async function lease(kind: "app" | "analytics") {
  const raw = (await run(["docker", "exec", redisNode, "redis-cli", "GET", `evumi:lease:${kind}`], { allowFail: true })).stdout.trim();
  if (!raw) return undefined;
  const v = JSON.parse(raw) as { url: string; generation: number };
  const host = new URL(v.url).hostname;
  for (const n of kind === "app" ? Object.keys(apps) : Object.keys(analytics)) {
    const ip = (await run(["docker", "inspect", "-f", `{{(index .NetworkSettings.Networks "${NET}").IPAddress}}`, `e2e-${n}`], { allowFail: true })).stdout.trim();
    if (ip === host) return { name: `e2e-${n}`, generation: v.generation };
  }
  return { name: `?${host}`, generation: v.generation };
}
const holder = async (kind: "app" | "analytics") => (await lease(kind))?.name ?? "";
// A takeover is a holder with a larger generation that is not the killed container.
const takeoverFrom = (kind: "app" | "analytics", gen: number) =>
  until(`${kind} takeover`, 60_000, async () => { const l = await lease(kind); return l && l.generation > gen && !l.name.startsWith("?") ? l : undefined; });
// The SQL here is fixed by this script; bun:sqlite in the holder's container opens its local file.
async function sql(container: string, query: string) {
  const out = await docker("exec", container, "bun", "-e",
    `const {Database}=require("bun:sqlite");const d=new Database(process.env.SQLITE_PATH);const r=d.query(process.argv[1]).get();console.log(r?Object.values(r)[0]:"")`, query);
  return out.stdout.trim();
}

try {
  await main();
} catch (e) {
  console.error(e instanceof Error ? e.message : e);
  process.exitCode = 1;
} finally {
  if (!keep) await cleanup();
}
