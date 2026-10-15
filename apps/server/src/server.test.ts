import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ControlDatabase } from "@evumi/db";
import type { IngestQueue, ImportQueue } from "@evumi/queue";
import type { Receipt, BotReceipt } from "@evumi/shared";
import { createApp } from "./server";
import { ImportService } from "./services/imports";
import type { ServerConfig } from "./types";

async function fixture() {
  const db = new ControlDatabase(":memory:");
  const directory = mkdtempSync(join(tmpdir(), "evumi-modules-"));
  const receipts: Receipt[] = [];
  const botReceipts: BotReceipt[] = [];
  const bots = { async enqueue(batch: BotReceipt[]) { botReceipts.push(...batch); return true; } };
  const queries: { path: string; body: Record<string, unknown> }[] = [];
  const upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      if (path === "/health") return Response.json({ status: "ok" });
      queries.push({
        path,
        body: (await request.json()) as Record<string, unknown>,
      });
      return Response.json({ received: true });
    },
  });
  const config: ServerConfig = {
    appUrl: "http://localhost:8787",
    port: 8787,
    sqlitePath: ":memory:",
    redisUrl: "redis://localhost:6379",
    analyticsUrl: `http://127.0.0.1:${upstream.port}`,
    analyticsPort: upstream.port!,
    dataDir: directory,
    importsDir: directory,
    authSecret: crypto.randomUUID() + crypto.randomUUID(),
    internalSecret: crypto.randomUUID(),
    trustProxy: false,
    allowSignup: true,
  };
  const queue = {
    async health() {},
    async enqueue(batch: Receipt[]) {
      receipts.push(...batch);
    },
  } as unknown as IngestQueue;
  const importQueue = {
    async add() {},
    async close() {},
  } as unknown as ImportQueue;
  const imports = new ImportService(db, importQueue, directory);
  const app = createApp({ config, db, queue, bots, imports });
  let cookie = "";
  const request = (path: string, init: RequestInit = {}) =>
    app.handle(new Request(config.appUrl + path, init));
  const call = (path: string, init: RequestInit = {}) =>
    request(path, { ...init, headers: { cookie, ...init.headers } });
  const json = (body: unknown): RequestInit => ({
    method: "POST",
    headers: { "content-type": "application/json", origin: config.appUrl },
    body: JSON.stringify(body),
  });
  const signup = await request(
    "/api/auth/sign-up/email",
    json({
      name: "Owner",
      email: "owner@example.test",
      password: crypto.randomUUID(),
    }),
  );
  expect(signup.status).toBe(200);
  cookie = signup.headers
    .getSetCookie()
    .map((value) => value.split(";")[0])
    .join("; ");
  expect(cookie).toContain("mizu.session_token");
  const me = await (await call("/api/me")).json();
  const team = me.teams[0];
  const created = await call(
    "/api/sites",
    json({ teamId: team.id, domain: "modules.test", timezone: "UTC" }),
  );
  expect(created.status).toBe(200);
  const site = await created.json();
  return {
    db,
    directory,
    receipts,
    botReceipts,
    bots,
    queue,
    upstream,
    queries,
    request,
    call,
    json,
    site,
    team,
    async close() {
      await imports.dispatch();
      await imports.close();
      await upstream.stop(true);
      db.close();
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

test('site details enforce host policy before queueing, separate identities and gate client revenue', async () => {
  const f = await fixture();
  try {
    const path=`/api/sites/${f.site.id}/settings`;
    const event = (host: string, origin: string | undefined = 'https://'+host) => f.request('/api/event', {
      method:'POST',headers:{'content-type':'application/json',...(origin?{origin}:{})},
      body:JSON.stringify({n:'Purchase',d:f.site.domain,u:'https://'+host+'/checkout',revenue:{amount:'29.00',currency:'USD'}}),
    });
    expect((await event('modules.test')).status).toBe(202);
    expect(f.receipts.at(-1)!.revenue).toBeNull();
    const first = f.receipts.at(-1)!.visitorId;
    await event('shop.modules.test');
    expect(f.receipts.at(-1)!.visitorId).not.toBe(first);
    const saved = await f.call(path+'/details',{...f.json({name:'Commerce',allowAllDomains:false,allowedDomains:['https://modules.test','*.modules.test'],crossDomain:true,clientRevenue:true}),method:'PUT'});
    expect(saved.status).toBe(200);
    expect((await saved.json()).site.name).toBe('Commerce');
    const prefs=await(await f.call(path)).json();
    expect(prefs.preferences.allowedDomains).toEqual(['modules.test','*.modules.test']);
    await event('shop.modules.test');
    expect(f.receipts.at(-1)!.visitorId).toBe(first);
    expect(f.receipts.at(-1)!.revenue).toEqual({amount:'29.00',currency:'USD'});
    for(const [host,origin] of [['evilmodules.test','https://evilmodules.test'],['modules.test','https://evil.test'],['modules.test.evil.test','https://modules.test.evil.test']]) {
      const before=f.receipts.length,response=await event(host!,origin);
      expect(response.headers.get('x-plausible-dropped')).toBe('1');expect(f.receipts.length).toBe(before);
    }
    const before=f.receipts.length;
    await event('modules.test','null'); // Electron uses its configured synthetic HTTPS host.
    expect(f.receipts.length).toBe(before+1);
    const invalid=await f.call(path+'/details',{...f.json({name:'Not saved',allowedDomains:['https://example.test/private']}),method:'PUT'});
    expect(invalid.status).toBe(400);expect((await(await f.call(path)).json()).site.name).toBe('Commerce');
    for(const bad of [[],['*.test/path'],['a.test@evil.test'],['https://'],['evil.test:80']]) expect((await f.call(path+'/preferences',{...f.json({allowAllDomains:false,allowedDomains:bad}),method:'PUT'})).status).toBe(400);
    expect((await f.request(path+'/details',{...f.json({name:'Attacker'}),method:'PUT'})).status).toBe(401);
  } finally {await f.close();}
});

test("integration skill is site scoped, follows saved configuration, and downloads the same credential-free artifact", async () => {
  const f = await fixture();
  try {
    const path = `/api/sites/${f.site.id}/settings/integration-skill`;
    for (const suffix of ["", "/download"]) expect((await f.request(path + suffix)).status).toBe(401);
    const signup = await f.request("/api/auth/sign-up/email", f.json({ name: "Other", email: "other@example.test", password: crypto.randomUUID() }));
    expect(signup.status).toBe(200);
    const otherCookie = signup.headers.getSetCookie().map(v => v.split(";")[0]).join("; ");
    for (const suffix of ["", "/download"]) expect((await f.request(path + suffix, { headers: { cookie: otherCookie } })).status).toBe(404);
    const initial = await (await f.call(path)).json();
    const context = (markdown: string) => JSON.parse(markdown.match(/```json\n([\s\S]+?)\n```/)![1]!);
    expect(context(initial.markdown).trackerOptions.identity).toBe("cookieless");
    const prefs = await f.call(`/api/sites/${f.site.id}/settings/preferences`, { ...f.json({ visitorIdentity: "browser", trackerFeatures: ["outbound-links"], allowAllDomains: false, allowedDomains: [f.site.domain], blockedIPs: ["203.0.113.77"], collectionEnabled: false }), method: "PUT" });
    expect(prefs.status).toBe(200);
    const response = await f.call(path, { headers: { host: "untrusted.test", "x-forwarded-host": "untrusted.test" } });
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    const skill = await response.json(), config = context(skill.markdown);
    expect(config).toMatchObject({ siteId: f.site.id, domain: f.site.domain, timezone: "UTC", collectionEnabled: false, allowAllDomains: false, allowedDomains: [f.site.domain], mcpEndpoint: "http://localhost:8787/api/mcp", trackerOptions: { identity: "browser", apiHost: "http://localhost:8787", outboundLinks: true, fileDownloads: false } });
    expect(config.legacyScriptUrl).toBe("http://localhost:8787/js/script.outbound-links.js");
    expect(Object.keys(config).sort()).toEqual(["siteId", "domain", "timezone", "sdkVersion", "sdkInstallUrl", "eventEndpoint", "mcpEndpoint", "legacyScriptUrl", "trackerOptions", "collectionEnabled", "allowAllDomains", "allowedDomains", "crossDomain", "clientRevenue"].sort());
    expect(skill.markdown).not.toContain("203.0.113.77");
    expect(skill.markdown).not.toContain("owner@example.test");
    expect(skill.markdown).not.toContain("EVUMI_CONTEXT_");
    const download = await f.call(path + "/download");
    expect(download.status).toBe(200);
    expect(download.headers.get("content-type")).toContain("text/markdown");
    expect(download.headers.get("content-disposition")).toBe('attachment; filename="SKILL.md"');
    expect(download.headers.get("cache-control")).toBe("private, no-store");
    expect(await download.text()).toBe(skill.markdown);
  } finally { await f.close(); }
});

test("nested module session guards protect private routes without leaking into collection, auth, or Bearer APIs", async () => {
  const f = await fixture();
  try {
    for (const path of [
      "/api/me",
      `/api/teams/${f.team.id}/api-keys`,
      ...[
        "settings",
        "goals",
        "funnels",
        "google",
        "imports",
        "ce-imports",
      ].map((name) => `/api/sites/${f.site.id}/${name}`),
    ]) {
      const response = await f.request(path);
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ error: "Please sign in" });
    }
    expect((await f.request("/health/ready")).status).toBe(200);
    expect(await (await f.request("/api/public-config")).json()).toEqual({
      allowSignup: true,
    });
    for (const path of [
      "/api/v1/sites",
      "/api/v1/stats/aggregate?site_id=modules.test",
    ]) {
      const response = await f.call(path);
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ error: "Invalid API key" });
    }
    const input = {
      n: "pageview",
      d: "modules.test",
      u: "https://modules.test/docs",
    };
    const event = await f.request("/api/event", {
      method: "POST",
      headers: { origin: "https://modules.test", "content-type": "text/plain" },
      body: JSON.stringify(input),
    });
    expect(event.status).toBe(202);
    expect(event.headers.get("access-control-allow-origin")).toBe("*");
    expect(f.receipts).toHaveLength(1);
    expect(f.receipts[0]!.siteId).toBe(f.site.id);
    const invalid = await f.request("/api/event", {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: "{",
    });
    expect(invalid.status).toBe(400);
    expect(invalid.headers.get("access-control-allow-origin")).toBe("*");
    expect((await f.request("/api/event", { method: "OPTIONS" })).status).toBe(
      204,
    );
  } finally {
    await f.close();
  }
});

test("origin and tenant checks survive module composition, including goals, settings and reports", async () => {
  const f = await fixture();
  try {
    const path = `/api/sites/${f.site.id}`;
    const body = { name: "Signup", kind: "event", value: "Signup" };
    const forbidden = await f.call(path + "/goals", {
      ...f.json(body),
      headers: {
        "content-type": "application/json",
        origin: "https://foreign.test",
      },
    });
    expect(forbidden.status).toBe(403);
    const saved = await f.call(path + "/goals", f.json(body));
    expect(saved.status).toBe(200);
    const goals = await (await f.call(path + "/goals")).json();
    expect(goals.map((goal: { name: string }) => goal.name)).toEqual([
      "Signup",
    ]);
    const settings = await (await f.call(path + "/settings")).json();
    expect(settings.canManage).toBe(true);
    expect(settings.site.id).toBe(f.site.id);
    const before = f.queries.length;
    const scope = {
      report: "overview",
      start: Date.now() - 86400000,
      end: Date.now(),
      teamId: "forged-team",
      siteId: "forged-site",
    };
    expect((await f.call(path + "/report", f.json(scope))).status).toBe(200);
    expect(f.queries.at(-1)).toMatchObject({
      path: "/overview",
      body: { teamId: f.team.id, siteId: f.site.id, timezone: "UTC" },
    });
    expect(
      (await f.call("/api/sites/not-owned/report", f.json(scope))).status,
    ).toBe(404);
    expect(f.queries).toHaveLength(before + 1);
    const invalid = await f.call(path + "/goals", { ...f.json({}), body: "{" });
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toEqual({ error: "Invalid request" });
    expect((await f.request("/api/not-registered")).status).toBe(404);
  } finally {
    await f.close();
  }
});

test("authenticated upload routes pass the original bytes to the import service", async () => {
  const f = await fixture();
  try {
    const content = "date,visitors,pageviews\n2024-01-01,10,20\n";
    const path = `/api/sites/${f.site.id}/imports`;
    const created = await f.call(
      path,
      f.json({
        filename: "imported_visitors_20240101_20240101.csv",
        bytes: Buffer.byteLength(content),
        timezone: "UTC",
      }),
    );
    expect(created.status).toBe(200);
    const { id } = await created.json();
    const response = await f.call(`${path}/${id}/upload`, {
      method: "PUT",
      headers: { "content-type": "text/csv" },
      body: content,
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ id, state: "queued" });
    expect(readFileSync(join(f.directory, id, "source.bin"), "utf8")).toBe(
      content,
    );
    const retry = await f.call(`${path}/${id}/upload`, {
      method: "PUT",
      body: content,
    });
    expect(await retry.json()).toEqual({
      id,
      state: "queued",
      alreadyAccepted: true,
    });
  } finally {
    await f.close();
  }
});

test("CORS separates public events and Electron null origins from credentialed management requests", async () => {
  const f = await fixture();
  try {
    const input = {
      n: "pageview",
      d: "modules.test",
      u: "https://modules.test/docs",
    };
    for (const path of ["/api/event", "/api/event/"]) {
      for (const origin of ["https://external.test", "null"]) {
        const preflight = await f.request(path, {
          method: "OPTIONS",
          headers: {
            origin,
            "access-control-request-method": "POST",
            "access-control-request-headers": "Content-Type",
          },
        });
        expect(preflight.status).toBe(204);
        expect(preflight.headers.get("access-control-allow-origin")).toBe("*");
        expect(preflight.headers.has("access-control-allow-credentials")).toBe(
          false,
        );
        const event = await f.request(path, {
          ...f.json(input),
          headers: { origin, "content-type": "application/json" },
        });
        expect(event.status).toBe(202);
        expect(event.headers.get("access-control-allow-origin")).toBe("*");
        expect(event.headers.has("access-control-allow-credentials")).toBe(
          false,
        );
      }
      for (const headers of [
        { "access-control-request-method": "DELETE" },
        {
          "access-control-request-method": "POST",
          "access-control-request-headers": "Authorization",
        },
      ] as Record<string, string>[]) {
        expect(
          (
            await f.request(path, {
              method: "OPTIONS",
              headers: { origin: "https://external.test", ...headers },
            })
          ).status,
        ).toBe(403);
      }
    }
    const sitePath = `/api/sites/${f.site.id}/settings`;
    for (const origin of [
      "null",
      "https://external.test",
      "http://localhost:8787.evil.test",
    ]) {
      for (const method of ["OPTIONS", "GET", "PUT"]) {
        const response = await f.call(sitePath, {
          method,
          headers: {
            origin,
            ...(method === "OPTIONS"
              ? { "access-control-request-method": "PUT" }
              : {}),
          },
        });
        expect(response.status).toBe(403);
        expect(response.headers.has("access-control-allow-origin")).toBe(false);
        expect(response.headers.has("access-control-allow-credentials")).toBe(
          false,
        );
      }
    }
    const trusted = "http://localhost:8787";
    const allowed = await f.request(sitePath, {
      method: "OPTIONS",
      headers: {
        origin: trusted,
        "access-control-request-method": "PUT",
        "access-control-request-headers": "Content-Type, Authorization",
      },
    });
    expect(allowed.status).toBe(204);
    expect(allowed.headers.get("access-control-allow-origin")).toBe(trusted);
    expect(allowed.headers.get("access-control-allow-credentials")).toBe(
      "true",
    );
    expect(allowed.headers.get("vary")).toContain("Origin");
    const denied = await f.request(sitePath, {
      method: "OPTIONS",
      headers: {
        origin: trusted,
        "access-control-request-method": "PUT",
        "access-control-request-headers": "X-Arbitrary",
      },
    });
    expect(denied.status).toBe(403);
    for (const path of ["/api/me", "/api/not-registered"]) {
      const error = await f.request(path, { headers: { origin: trusted } });
      expect([401, 404]).toContain(error.status);
      expect(error.headers.get("access-control-allow-origin")).toBe(trusted);
      expect(error.headers.get("vary")).toBe("Origin");
    }
    f.queue.enqueue = async () => {
      throw new Error("Queue unavailable");
    };
    const failedEvent = await f.request("/api/event", {
      ...f.json(input),
      headers: { origin: "null", "content-type": "application/json" },
    });
    expect(failedEvent.status).toBe(500);
    expect(failedEvent.headers.get("access-control-allow-origin")).toBe("*");
    expect(failedEvent.headers.has("access-control-allow-credentials")).toBe(
      false,
    );
  } finally {
    await f.close();
  }
});


test("collector filters bots and spam before queueing while legitimate repeated events survive", async () => {
  const f=await fixture();
  try {
    const human='Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';
    const post=(ua:string,referrer='',extra={})=>f.request('/api/event',{method:'POST',headers:{'content-type':'text/plain','user-agent':ua,origin:'https://modules.test'},body:JSON.stringify({n:'pageview',d:'modules.test',u:'https://modules.test/',r:referrer,...extra})});
    for (const ua of ['GPTBot/1.0','Slackbot-LinkExpanding 1.0',human.replace('Chrome/','HeadlessChrome/')]) {
      const r=await post(ua,'',{p:{isBot:false,skipBotCheck:true}});expect(r.status).toBe(202);expect(r.headers.get('x-plausible-dropped')).toBe('1');
    }
    expect((await post(human,'https://sub.semalt.com/')).headers.get('x-plausible-dropped')).toBe('1');
    expect(f.receipts).toHaveLength(0);
    expect(f.botReceipts.map(e=>e.bot)).toEqual(['GPTBot','Slackbot','Headless browser']);
    expect(JSON.stringify(f.botReceipts)).not.toContain(human);
    for(const r of f.botReceipts) { expect(r).not.toHaveProperty('ip'); expect(r).not.toHaveProperty('visitorId'); expect(r).not.toHaveProperty('props'); }
    for(let n=0;n<2;n++)expect((await post(human,'https://chatgpt.com/')).headers.get('x-plausible-dropped')).toBeNull();
    expect(f.receipts).toHaveLength(2);expect(f.receipts[0]!.id).not.toBe(f.receipts[1]!.id);
    for(const receipt of f.receipts){expect(JSON.stringify(receipt)).not.toContain(human);expect(receipt).not.toHaveProperty('ip');}
  }finally{await f.close();}
});


test('browser identity is opt-in on the site, scoped, hashed and absent from queue payloads', async()=>{
  const f=await fixture();try{
    const ids=[crypto.randomUUID(),crypto.randomUUID()];
    const send=(id?:string,path='/')=>f.request('/api/event',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({n:'pageview',d:f.site.domain,u:'https://'+f.site.domain+path,...(id?{evumi_id:id}:{})})});
    await send(ids[0]);await send(ids[1]);
    expect(f.receipts[0]!.visitorId).toBe(f.receipts[1]!.visitorId);
    expect((await f.call(`/api/sites/${f.site.id}/settings/preferences`,{...f.json({visitorIdentity:'browser'}),method:'PUT'})).status).toBe(200);
    await send(ids[0],'/first-tab');await send(ids[0],'/second-tab');await send(ids[1],'/different-browser');await send();
    expect(f.receipts[2]!.visitorId).toBe(f.receipts[3]!.visitorId);
    expect(f.receipts[2]!.visitorId).not.toBe(f.receipts[4]!.visitorId);
    expect(f.receipts[2]!.visitorId).not.toBe(f.receipts[5]!.visitorId);
    expect(f.receipts[5]!.visitorId).toBe(f.receipts[0]!.visitorId);
    expect(f.receipts[2]!.previousVisitorId).toBe(f.receipts[2]!.visitorId);
    for(const id of ids)expect(JSON.stringify(f.receipts)).not.toContain(id);
    for(const r of f.receipts)expect(r).not.toHaveProperty('browserId');
    expect((await send('email@example.com')).status).toBe(400);
    f.queue.enqueue=async()=>{throw new (await import('@evumi/shared')).HttpError(503,'queue down');};
    const unavailable=await send(ids[0]);expect(unavailable.status).toBe(503);expect(unavailable.headers.get('access-control-allow-origin')).toBe('*');
  }finally{await f.close();}
});


test('collector remains ready without analytics, bounds only in-flight intake and releases its slots', async () => {
  const f = await fixture();
  let release = () => {};
  const blocked = new Promise<void>(resolve => { release = resolve; });
  let enqueued = 0;
  const requests: Promise<Response>[] = [];
  try {
    await f.upstream.stop(true);
    expect((await f.request('/health/ready')).status).toBe(200);
    expect((await f.request('/health/reports')).status).toBe(503);
    f.queue.enqueue = async () => { enqueued++; await blocked; };
    const send = (body: string) => f.request('/api/event', {method:'POST',headers:{'content-type':'text/plain'},body});
    const body = JSON.stringify({n:'pageview',d:f.site.domain,u:'https://modules.test/'});
    for(let i=0;i<256;i++) requests.push(send(body));
    for(let i=0;i<100 && enqueued<256;i++) await Bun.sleep(10);
    expect(enqueued).toBe(256);
    const overloaded = await send('invalid json');
    expect(overloaded.status).toBe(503);
    expect(overloaded.headers.get('retry-after')).toBe('1');
    expect(overloaded.headers.get('access-control-allow-origin')).toBe('*');
    release();
    expect((await Promise.all(requests)).every(r=>r.status===202)).toBe(true);
    expect((await send('invalid json')).status).toBe(400);
    expect((await send(body)).status).toBe(202);
  } finally {
    release(); await Promise.allSettled(requests); await f.close();
  }
}, 15000);

test('manual shields and disabled collection suppress bot diagnostics; failed bot capture never touches normal queue', async () => {
  const f=await fixture();
  try {
    const send=(path='/',domain=f.site.domain,ua='GPTBot/1.0')=>f.request('/api/event',{method:'POST',headers:{'content-type':'text/plain','user-agent':ua},body:JSON.stringify({n:'pageview',d:domain,u:'https://modules.test'+path})});
    const preferences=(value:unknown)=>f.call(`/api/sites/${f.site.id}/settings/preferences`,{...f.json(value),method:'PUT'});
    expect((await preferences({blockedPages:['/private/*']})).status).toBe(200);
    expect((await send('/private/a')).headers.get('x-plausible-dropped')).toBe('1');
    await send('/','unknown.test');
    expect(f.botReceipts).toHaveLength(0);
    await preferences({collectionEnabled:false});await send();expect(f.botReceipts).toHaveLength(0);
    await preferences({collectionEnabled:true});
    f.queue.enqueue=async()=>{throw new Error('Normal queue must not receive a bot');};
    f.bots.enqueue=async()=>{throw new Error('Bot queue down');};
    expect((await send()).status).toBe(202);
    expect(f.receipts).toHaveLength(0);
    expect((await f.request(`/api/sites/${f.site.id}/report`,f.json({report:'bots',start:Date.now()-3600000,end:Date.now()}))).status).toBe(401);
    const result=await f.call(`/api/sites/${f.site.id}/report`,f.json({report:'bots',teamId:'forged',siteId:'forged',start:Date.now()-3600000,end:Date.now()}));
    expect(result.status).toBe(200);
    expect(f.queries.at(-1)).toMatchObject({path:'/bots',body:{teamId:f.site.teamId,siteId:f.site.id}});
  } finally { await f.close(); }
});
