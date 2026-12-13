/** Isolated HTTP -> Redis AOF -> DuckDB benchmark. Load generator runs outside the limits. */
import { mkdir, writeFile, chmod } from "node:fs/promises";
import { resolve } from "node:path";
import { IngestQueue, redis } from "@evumi/queue";

const root = resolve(import.meta.dir, "..");
const output = resolve(root, ".benchmark");
const base = "http://localhost:18090";
const domain = "benchmark.evumi.test";
const compose = [
  "docker",
  "compose",
  "--project-name",
  "evumi-benchmark-1c1g",
  "--env-file",
  `${output}/fixture.env`,
  "-f",
  `${root}/benchmarks/compose.yml`,
];
const containers = ["app", "analytics", "redis"].map(
  (s) => `evumi-benchmark-1c1g-${s}-1`,
);
async function command(args: string[], env?: Record<string, string>) {
  const p = Bun.spawn(args, {
    cwd: root,
    env: { ...process.env, ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
    p.exited,
  ]);
  if (code)
    throw new Error(
      `${args[0]} ${args[1]} failed (${code}): ${stderr.slice(-2000)}`,
    );
  return stdout.trim();
}
const action = process.argv[2] || "run";
await mkdir(output, { recursive: true });
if (action === "setup") {
  if (await Bun.file(`${output}/fixture.env`).exists())
    throw new Error(
      "Fixture already exists. Use benchmark:stop then remove only .benchmark/fixture.env to initialize a new run.",
    );
  const env = {
    BETTER_AUTH_SECRET: crypto.randomUUID() + crypto.randomUUID(),
    INTERNAL_API_SECRET: crypto.randomUUID() + crypto.randomUUID(),
    BOOTSTRAP_PASSWORD: crypto.randomUUID() + crypto.randomUUID(),
    BENCH_IMAGE: process.env.BENCH_IMAGE || "evumi:local",
  };
  await writeFile(
    `${output}/fixture.env`,
    Object.entries(env)
      .map(([k, v]) => `${k}=${v}`)
      .join("\n") + "\n",
    { mode: 0o600 },
  );
  await chmod(`${output}/fixture.env`, 0o600);
  await command([...compose, "up", "-d", "--no-build"]);
  for (let i = 0; i < 90; i++) {
    if (
      await Promise.all(
        ["ready", "reports"].map((path) =>
          fetch(`${base}/health/${path}`, { signal: AbortSignal.timeout(2000) })
            .then((r) => r.ok)
            .catch(() => false),
        ),
      ).then((results) => results.every(Boolean))
    )
      break;
    if (i === 89) throw new Error("Fixture did not become ready");
    await Bun.sleep(1000);
  }
  await command(
    [
      ...compose,
      "exec",
      "-T",
      "-e",
      "BOOTSTRAP_PASSWORD",
      "-e",
      "BOOTSTRAP_EMAIL=benchmark@example.test",
      "-e",
      `BOOTSTRAP_DOMAIN=${domain}`,
      "-e",
      "BOOTSTRAP_TIMEZONE=UTC",
      "app",
      "bun",
      "run",
      "bootstrap",
    ],
    { BOOTSTRAP_PASSWORD: env.BOOTSTRAP_PASSWORD },
  );
  console.log(
    "Isolated fixture ready at localhost:18090 (app), localhost:18091 (Redis). Credentials saved only in .benchmark/fixture.env.",
  );
  process.exit(0);
}
if (action === "stop") {
  await command([...compose, "down", "--volumes"]);
  console.log(
    "Removed only the evumi-benchmark-1c1g containers and volumes. Results and fixture.env remain in .benchmark/.",
  );
  process.exit(0);
}
if (action === "scale") {
  const child = Bun.spawn([process.execPath, "run", resolve(root, "scripts/benchmark-scale.ts"), ...process.argv.slice(3)], {
    cwd: root,
    stdout: "inherit",
    stderr: "inherit",
  });
  process.exit(await child.exited);
}
if (action !== "run") throw new Error("Use setup, run, scale or stop");
for (let i = 0; i < 60; i++) {
  if (
    await Promise.all(
      ["ready", "reports"].map((path) =>
        fetch(`${base}/health/${path}`, { signal: AbortSignal.timeout(2000) })
          .then((r) => r.ok)
          .catch(() => false),
      ),
    ).then((results) => results.every(Boolean))
  )
    break;
  if (i === 59) throw new Error("Benchmark fixture not ready");
  await Bun.sleep(1000);
}
const flags = Object.fromEntries(
  process.argv.slice(3).map((arg) => arg.replace(/^--/, "").split("=")),
);
const duration = Number(flags.seconds || 45);
if (!(duration >= 10 && duration <= 600))
  throw new Error("--seconds must be between 10 and 600");
const fixture = Object.fromEntries(
  (await Bun.file(`${output}/fixture.env`).text())
    .trim()
    .split("\n")
    .map((line) => {
      const p = line.indexOf("=");
      return [line.slice(0, p), line.slice(p + 1)];
    }),
);
// Inspect the exact fixed-name fixture, and refuse to benchmark a different resource configuration.
const inspect = JSON.parse(await command(["docker", "inspect", ...containers]));
if (inspect[0].Image !== inspect[1].Image)
  throw new Error("App and analytics must use the same image");
const cpu = inspect.reduce((n: number, c: any) => n + c.HostConfig.NanoCpus, 0);
const memory = inspect.reduce(
  (n: number, c: any) => n + c.HostConfig.Memory,
  0,
);
if (
  cpu !== 1e9 ||
  memory !== 896 * 1024 ** 2 ||
  inspect.some(
    (c: any) =>
      c.HostConfig.CpusetCpus !== "0" ||
      c.HostConfig.MemorySwap !== c.HostConfig.Memory ||
      c.State.OOMKilled ||
      !c.State.Running,
  )
)
  throw new Error(
    "Fixture resource limits/state do not match 1 CPU / 896 MiB, swap disabled",
  );
const login = await fetch(`${base}/api/auth/sign-in/email`, {
  method: "POST",
  headers: { "content-type": "application/json", origin: base },
  body: JSON.stringify({
    email: "benchmark@example.test",
    password: fixture.BOOTSTRAP_PASSWORD,
  }),
});
if (!login.ok) throw new Error(`Benchmark login failed: ${login.status}`);
const cookie = login.headers
  .getSetCookie()
  .map((c) => c.split(";")[0])
  .join("; ");
const me = (await fetch(`${base}/api/me`, { headers: { cookie } }).then((r) =>
  r.json(),
)) as any;
const site = me.sites.find((s: any) => s.domain === domain);
if (!site) throw new Error("Isolated benchmark site missing");
const teamCount = Number(flags.teams || 1),
  sitesPerTeam = Number(flags.sites || 1),
  visitors = Number(flags.visitors || 10000);
if (
  !Number.isInteger(teamCount) ||
  teamCount < 1 ||
  teamCount > 16 ||
  !Number.isInteger(sitesPerTeam) ||
  sitesPerTeam < 1 ||
  sitesPerTeam > 8 ||
  !Number.isInteger(visitors) ||
  visitors < 1 ||
  visitors > 1000000
)
  throw new Error("Invalid team/site/visitor count");
async function create(path: string, data: unknown) {
  const response = await fetch(`${base}/api/${path}`, {
    method: "POST",
    headers: { cookie, origin: base, "content-type": "application/json" },
    body: JSON.stringify(data),
  });
  if (!response.ok)
    throw new Error(`Fixture creation failed: ${path} ${response.status}`);
  return response.json() as Promise<any>;
}
const sites: any[] = [];
for (let t = 0; t < teamCount; t++) {
  const name = `Benchmark team ${t + 1}`;
  const team =
    t === 0
      ? { id: site.teamId }
      : me.teams.find((item: any) => item.name === name) ||
        (await create("teams", { name }));
  for (let s = 0; s < sitesPerTeam; s++) {
    const siteDomain =
      t === 0 && s === 0 ? domain : `t${t + 1}-s${s + 1}.benchmark.evumi.test`;
    sites.push(
      me.sites.find((item: any) => item.domain === siteDomain) ||
        (await create("sites", {
          teamId: team.id,
          domain: siteDomain,
          timezone: "UTC",
        })),
    );
  }
}
const acceptedBySite: Record<string, number> = Object.fromEntries(
  sites.map((site) => [site.id, 0]),
);
const queue = new IngestQueue("redis://127.0.0.1:18091/0");
const queueMonitor = redis("redis://127.0.0.1:18091/0", true);
queueMonitor.on("error", () => {});
async function oldestPendingAge() {
  const names = await queueMonitor.zrange("evumi-ingest-v2:queues", 0, -1);
  const heads = queueMonitor.pipeline();
  for (const name of names) heads.lindex(`bull:${name}:ingest-order`, 0);
  const entries = await heads.exec();
  if (entries?.some(([error]) => error))
    throw new Error("Queue age inspection failed");
  const timestamps = queueMonitor.pipeline();
  for (let i = 0; i < names.length; i++)
    if (entries![i]![1])
      timestamps.hget(`bull:${names[i]}:${entries![i]![1]}`, "timestamp");
  const values = await timestamps.exec();
  if (values?.some(([error]) => error))
    throw new Error("Queue timestamp inspection failed");
  // A completed head can disappear between these two reads; the next sample observes its successor.
  const times = (values || [])
    .map(([, value]) => Number(value))
    .filter((time) => time > 0);
  return times.length ? Math.max(0, Date.now() - Math.min(...times)) : 0;
}
const scope = () => ({
  start: Date.now() - 86400000,
  end: Date.now() + 1000,
  interval: "hour",
  includeImported: false,
});
async function siteOverview(site: any): Promise<{
  events: number;
  pageviews: number;
  visitors: number;
  visits: number;
}> {
  const response = await fetch(`${base}/api/sites/${site.id}/report`, {
    method: "POST",
    headers: { cookie, origin: base, "content-type": "application/json" },
    body: JSON.stringify({ report: "overview", ...scope() }),
    signal: AbortSignal.timeout(30000),
  });
  if (!response.ok) throw new Error(`Overview failed: ${response.status}`);
  return response.json() as any;
}
async function overview() {
  const rows = [];
  for (const site of sites)
    rows.push({ siteId: site.id, ...(await siteOverview(site)) });
  return {
    events: rows.reduce((n, r) => n + r.events, 0),
    pageviews: rows.reduce((n, r) => n + r.pageviews, 0),
    visitors: rows.reduce((n, r) => n + r.visitors, 0),
    visits: rows.reduce((n, r) => n + r.visits, 0),
    sites: rows,
  };
}
function percentile(values: number[], quantile: number) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted.length
    ? Math.round(
        sorted[Math.max(0, Math.ceil(sorted.length * quantile) - 1)]! * 100,
      ) / 100
    : 0;
}
const ua =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";
let serial = 0;
// New network identities for each run, so repeated benchmarks do not only update
// the same sessions. The documentation prefix never identifies a real visitor.
const visitorNetwork = crypto
  .randomUUID()
  .replaceAll("-", "")
  .slice(0, 16)
  .match(/.{4}/g)!
  .join(":");
async function ingest() {
  const id = serial++;
  const target = sites[id % sites.length]!;
  const domain = target.domain;
  const visitor = Math.floor(id / sites.length) % visitors;
  const ip = `2001:db8:${visitorNetwork}:${Math.floor(visitor / 65536).toString(16)}:${(visitor % 65536).toString(16)}`;
  const response = await fetch(`${base}/api/event`, {
    method: "POST",
    headers: {
      "content-type": "text/plain",
      origin: `https://${domain}`,
      "user-agent": ua,
      "x-forwarded-for": ip,
    },
    body: JSON.stringify({
      n: id % 5 === 0 ? "Signup" : "pageview",
      d: domain,
      u: `https://${domain}/pages/${id % 100}?utm_source=benchmark&utm_medium=test`,
      r: "https://www.google.com/",
      p: { plan: id % 2 ? "free" : "pro" },
    }),
    signal: AbortSignal.timeout(10000),
  });
  await response.arrayBuffer();
  if (
    response.status !== 202 ||
    response.headers.get("x-plausible-dropped") === "1"
  )
    throw new Error(
      `ingest:${response.status}${response.headers.get("x-plausible-dropped") ? ":dropped" : ""}`,
    );
  acceptedBySite[target.id] = (acceptedBySite[target.id] || 0) + 1;
}
let reportSerial = 0;
async function report() {
  const site = sites[reportSerial % sites.length]!;
  const dimension = ["page", "source", "browser", "country"][
    reportSerial++ % 4
  ]!;
  const response = await fetch(`${base}/api/sites/${site.id}/report`, {
    method: "POST",
    headers: { cookie, origin: base, "content-type": "application/json" },
    body: JSON.stringify({
      ...scope(),
      report: reportSerial % 5 ? "breakdown" : "overview",
      dimension,
      limit: 9,
    }),
    signal: AbortSignal.timeout(10000),
  });
  const data = (await response.json()) as any;
  if (!response.ok || !(Array.isArray(data.rows) || Array.isArray(data.series)))
    throw new Error(`report:${response.status}`);
}
type Load = {
  sent: number;
  ok: number;
  errors: Record<string, number>;
  latencies: number[];
  maxInFlight: number;
  omitted: number;
  schedulerLagMs: number;
  elapsedSeconds: number;
};
async function load(
  fn: () => Promise<void>,
  seconds: number,
  concurrency: number,
  rate?: number,
  count = Infinity,
): Promise<Load> {
  const result: Load = {
    sent: 0,
    ok: 0,
    errors: {},
    latencies: [],
    maxInFlight: 0,
    omitted: 0,
    schedulerLagMs: 0,
    elapsedSeconds: 0,
  };
  const start = performance.now(),
    end = start + seconds * 1000;
  let inFlight = 0;
  const tasks = new Set<Promise<void>>();
  async function request() {
    result.sent++;
    inFlight++;
    result.maxInFlight = Math.max(result.maxInFlight, inFlight);
    const t = performance.now();
    try {
      await fn();
      result.ok++;
    } catch (error) {
      const reason = error instanceof Error ? error.message : "unknown";
      result.errors[reason] = (result.errors[reason] || 0) + 1;
    } finally {
      result.latencies.push(performance.now() - t);
      inFlight--;
    }
  }
  if (rate) {
    const count = Math.floor(seconds * rate);
    for (let i = 0; i < count; i++) {
      const due = start + (i * 1000) / rate;
      if (performance.now() < due) await Bun.sleep(due - performance.now());
      result.schedulerLagMs = Math.max(
        result.schedulerLagMs,
        performance.now() - due,
      );
      if (performance.now() > end || inFlight >= concurrency) {
        result.omitted++;
        continue;
      }
      const task = request().finally(() => tasks.delete(task));
      tasks.add(task);
    }
    await Promise.all(tasks);
  } else {
    await Promise.all(
      Array.from({ length: concurrency }, async () => {
        while (performance.now() < end && result.sent < count) await request();
      }),
    );
  }
  result.elapsedSeconds = (performance.now() - start) / 1000;
  return result;
}
function summary(load: Load, seconds: number) {
  return {
    sent: load.sent,
    accepted: load.ok,
    errors: load.errors,
    rps: +(load.ok / load.elapsedSeconds).toFixed(2),
    elapsedSeconds: +load.elapsedSeconds.toFixed(3),
    offeredSeconds: seconds,
    p50Ms: percentile(load.latencies, 0.5),
    p95Ms: percentile(load.latencies, 0.95),
    p99Ms: percentile(load.latencies, 0.99),
    maxInFlight: load.maxInFlight,
    omitted: load.omitted,
    schedulerLagMs: +load.schedulerLagMs.toFixed(2),
  };
}
async function drain(timeoutMs = 60000) {
  const start = performance.now();
  while (true) {
    const state = await queue.status();
    if (state.failed || state.paused || state.headState === "missing")
      throw new Error(`Queue requires recovery: ${JSON.stringify(state)}`);
    if (!state.pending) return Math.round(performance.now() - start);
    if (performance.now() - start > timeoutMs)
      throw new Error(
        `Queue still has ${state.pending} batches after ${timeoutMs} ms`,
      );
    await Bun.sleep(200);
  }
}
const run: any = {
  createdAt: new Date().toISOString(),
  codeCommit: await command(["git", "rev-parse", "HEAD"]),
  sourceWorktreeDirty: Boolean(await command(["git", "status", "--porcelain"])),
  image: inspect[0].Image,
  docker: JSON.parse(
    await command(["docker", "info", "--format", "{{json .}}"]),
  ),
  resourceLimits: inspect.map((c: any) => ({
    command: c.Config.Cmd,
    name: c.Name,
    cpu: c.HostConfig.NanoCpus / 1e9,
    memoryBytes: c.HostConfig.Memory,
    swapBytes: c.HostConfig.MemorySwap,
    cpuSet: c.HostConfig.CpusetCpus,
    analyticsConfiguration: Object.fromEntries(
      (c.Config.Env as string[])
        .filter((value) =>
          /^(DUCKDB_MEMORY_LIMIT|DUCKDB_THREADS|DUCKDB_MAX_ATTACHED|INGEST_ACTIVE_WORKERS)=/.test(
            value,
          ),
        )
        .map((value) => {
          const p = value.indexOf("=");
          return [value.slice(0, p), value.slice(p + 1)];
        }),
    ),
  })),
  workload: `${teamCount} teams / ${sites.length} sites; default cookieless; up to ${visitors} synthetic identities per site, fresh network per run; 100 paths; 80% pageviews, 20% Signup; two property values; no GeoIP database; AOF fsync always; load generator outside resource budget`,
  stages: [],
};
run.docker = Object.fromEntries(
  [
    "Architecture",
    "OSType",
    "OperatingSystem",
    "NCPU",
    "MemTotal",
    "Driver",
    "ServerVersion",
    "KernelVersion",
  ].map((key) => [key, run.docker[key]]),
);
const file = `${output}/results-${Date.now()}.json`;
async function save() {
  await writeFile(file, JSON.stringify(run, null, 2) + "\n");
}
async function stage(
  name: string,
  seconds: number,
  concurrency: number,
  rate?: number,
  queryConcurrency = 0,
  requestCount?: number,
) {
  await drain(180000);
  const before = await overview();
  const databaseOffline = flags.outage === "true";
  if (databaseOffline) {
    await command([...compose, "stop", "analytics"]);
    if (
      !(await fetch(`${base}/health/ready`)).ok ||
      (await fetch(`${base}/health/reports`)).status !== 503
    )
      throw new Error(
        "Collector must remain ready while reports are unavailable",
      );
  }
  const acceptedBefore = { ...acceptedBySite };
  const samples: any[] = [];
  let sampling = true;
  const started = Date.now();
  const monitor = (async () => {
    while (sampling) {
      const state = await queue.status();
      if (samples.length % 30 === 0)
        console.log(
          `${name}: ${Math.round((Date.now() - started) / 1000)}s, pending ${state.pending} batches`,
        );
      samples.push({
        second: +((Date.now() - started) / 1000).toFixed(1),
        pending: state.pending,
        failed: state.failed,
        paused: state.paused,
        oldestPendingAgeMs: await oldestPendingAge(),
      });
      await Bun.sleep(1000);
    }
  })();
  const stats: any[] = [];
  const resourceMonitor = (async () => {
    while (sampling) {
      const rows = await command([
        "docker",
        "stats",
        "--no-stream",
        "--format",
        "{{json .}}",
        ...containers,
      ]);
      stats.push({
        second: +((Date.now() - started) / 1000).toFixed(1),
        containers: rows.split("\n").map((row) => JSON.parse(row)),
      });
      await Bun.sleep(3000);
    }
  })();
  console.log(
    `Starting ${name}: ${seconds}s, ingest ${rate ? `${rate}/s` : `concurrency ${concurrency}`}${queryConcurrency ? `, query concurrency ${queryConcurrency}` : ""}`,
  );
  const [events, queries] = await Promise.all([
    load(ingest, seconds, concurrency, rate, requestCount),
    queryConcurrency
      ? load(report, seconds, queryConcurrency)
      : Promise.resolve(null),
  ]);
  const queueAtEnd = await queue.status();
  const oldestPendingAgeAtEndMs = await oldestPendingAge();
  let collectorRestartedWhileDatabaseOffline = false;
  if (databaseOffline) {
    await command([...compose, "restart", "app"]);
    for (let i = 0; i < 60; i++) {
      if (
        await fetch(`${base}/health/ready`)
          .then((r) => r.ok)
          .catch(() => false)
      ) {
        collectorRestartedWhileDatabaseOffline = true;
        break;
      }
      await Bun.sleep(1000);
    }
    if (!collectorRestartedWhileDatabaseOffline)
      throw new Error("Collector restart depends on analytics");
    await command([...compose, "up", "-d", "--no-build", "analytics"]);
  }
  const draining = drain(120000);
  sampling = false;
  await Promise.all([monitor, resourceMonitor]);
  const preliminary = {
    name,
    seconds,
    concurrency,
    offeredRate: rate ?? null,
    queryConcurrency,
    ingestion: summary(events, seconds),
    reports: queries ? summary(queries, seconds) : null,
    before,
    queueAtEnd,
    samples,
    resources: stats,
  };
  run.incompleteStage = preliminary;
  await save();
  const drainedMs = await draining;
  const after = await overview();
  const states = JSON.parse(
    await command(["docker", "inspect", ...containers]),
  ).map((c: any) => ({
    name: c.Name,
    running: c.State.Running,
    oomKilled: c.State.OOMKilled,
    restarts: c.RestartCount,
  }));
  const ingestion = summary(events, seconds),
    reports = queries ? summary(queries, seconds) : null;
  const siteCounts = after.sites.map((row) => ({
    siteId: row.siteId,
    accepted: acceptedBySite[row.siteId]! - acceptedBefore[row.siteId]!,
    persisted:
      row.events - before.sites.find((s) => s.siteId === row.siteId)!.events,
  }));
  const exact =
    after.events - before.events === events.ok &&
    siteCounts.every((row) => row.accepted === row.persisted);
  const stable =
    exact &&
    events.sent === events.ok &&
    !events.omitted &&
    ingestion.p95Ms < 250 &&
    oldestPendingAgeAtEndMs < 5000 &&
    samples.every((s) => s.oldestPendingAgeMs < 5000) &&
    drainedMs < 5000 &&
    samples.every((s) => !s.failed && !s.paused) &&
    states.every((s: any) => s.running && !s.oomKilled && !s.restarts) &&
    (!reports || (reports.sent === reports.accepted && reports.p95Ms < 1000));
  const result = {
    name,
    seconds,
    concurrency,
    offeredRate: rate ?? null,
    queryConcurrency,
    requestCount: requestCount ?? null,
    databaseOffline,
    collectorRestartedWhileDatabaseOffline,
    burstComplete: requestCount ? events.ok === requestCount && exact : null,
    oldestPendingAgeAtEndMs,
    maxSampledQueueAgeMs: Math.max(
      0,
      ...samples.map((s) => s.oldestPendingAgeMs),
    ),
    ingestion,
    reports,
    before,
    after,
    persistedDelta: after.events - before.events,
    distinctVisitorDelta: after.visitors - before.visitors,
    siteCounts,
    exact,
    queueAtEnd,
    drainMs: drainedMs,
    stable,
    samples,
    resources: stats,
    states,
  };
  delete run.incompleteStage;
  run.stages.push(result);
  await save();
  console.log(
    JSON.stringify({
      name,
      ingestion,
      reports,
      persistedDelta: result.persistedDelta,
      exact,
      pending: queueAtEnd.pending,
      drainMs: drainedMs,
      stable,
      maxSampledQueueAgeMs: result.maxSampledQueueAgeMs,
    }),
  );
  if (!exact)
    throw new Error("Accepted count does not equal committed DuckDB count");
  return result;
}
try {
  run.initial = await overview();
  if (flags.verify === "true") {
    await drain(180000);
    console.log(JSON.stringify({ recovered: await overview() }));
  } else if (flags.burst) {
    const count = Number(flags.burst);
    if (!Number.isInteger(count) || count < 1 || count > 100000)
      throw new Error("Burst must be 1–100000");
    await stage(`burst-${count}`, duration, 256, undefined, 0, count);
  } else if (flags.rates) {
    for (const rate of flags.rates.split(",").map(Number)) {
      if (!(rate > 0 && rate <= 10000)) throw new Error("Invalid rate");
      for (const queries of (flags.queries || "0").split(",").map(Number)) {
        if (!Number.isInteger(queries) || queries < 0 || queries > 64)
          throw new Error("Query concurrency must be 0–64");
        await stage(
          `paced-${rate}-queries-${queries}`,
          duration,
          256,
          rate,
          queries,
        );
      }
    }
  } else if (flags.concurrency) {
    for (const c of flags.concurrency.split(",").map(Number)) {
      if (!(c >= 1 && c <= 256)) throw new Error("Invalid concurrency");
      await stage(`concurrency-${c}`, duration, c);
    }
  } else {
    for (const c of [1, 4, 8, 16, 32, 64]) {
      const result = await stage(`concurrency-${c}`, duration, c);
      if (!result.stable) break;
    }
  }
  run.final = await overview();
} catch (error) {
  run.error = error instanceof Error ? error.message : String(error);
  console.error(run.error);
  process.exitCode = 1;
} finally {
  if (flags.outage === "true")
    await command([...compose, "up", "-d", "--no-build", "analytics"]);
  run.finalContainers = JSON.parse(
    await command(["docker", "inspect", ...containers]),
  ).map((c: any) => ({
    name: c.Name,
    state: c.State.Status,
    oomKilled: c.State.OOMKilled,
    exitCode: c.State.ExitCode,
    restarts: c.RestartCount,
  }));
  await save();
  await queue.close();
  queueMonitor.disconnect();
  console.log(`Results: ${file}`);
}
