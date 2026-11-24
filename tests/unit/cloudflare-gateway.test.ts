import { afterEach, expect, spyOn, test } from "bun:test";
import worker from "../../deploy/cloudflare-gateway/worker";
import { originGatewayPolicy } from "../../apps/server/src/services/origin-gateway";
import { geoFromHeaders } from "../../apps/server/src/services/geoip";

const env = { ORIGIN_URL: "https://origin.test:2053", ORIGIN_SECRET: "fixture-secret" };
let spies: { mockRestore(): void }[] = [];
afterEach(() => { for (const spy of spies) spy.mockRestore(); spies = []; });
function fixture() {
  const tasks: Promise<unknown>[] = [];
  const logs: string[] = [];
  spies.push(spyOn(console, "log").mockImplementation(value => { logs.push(value); }));
  return { tasks, logs, ctx: { waitUntil(task: Promise<unknown>) { tasks.push(task); } } };
}
function event(body = '{"n":"pageview","d":"site.test","u":"https://site.test/private"}', headers = {}) {
  return new Request("https://stats.test/api/event?private=query", {
    method: "POST", body, headers: { "cf-ray": "a123456789abcdef-HKG", "cf-connecting-ip": "192.0.2.1", "user-agent": "private-agent", ...headers },
  });
}
test("complete event forwarding stays alive after client abort and waits for the actual origin response", async () => {
  const f = fixture();
  let finish!: (value: Response) => void;
  const origin = new Promise<Response>(resolve => { finish = resolve; });
  const requests: Request[] = [];
  spies.push(spyOn(globalThis, "fetch").mockImplementation((async input => { requests.push(input as Request); return origin; }) as typeof fetch));
  const abort = new AbortController();
  const request = new Request(event(), { signal: abort.signal });
  let answered = false;
  const response = worker.fetch(request, env, f.ctx).then(value => { answered = true; return value; });
  expect(f.tasks).toHaveLength(1); // Registered before any body/network await.
  for (let i = 0; !requests.length && i < 10; i++) await Promise.resolve();
  expect(requests).toHaveLength(1);
  abort.abort();
  expect(requests[0]!.signal.aborted).toBe(false);
  expect(await requests[0]!.text()).toContain('"n":"pageview"');
  expect(answered).toBe(false);
  finish(new Response(null, { status: 202 }));
  expect((await response).status).toBe(202);
  await Promise.all(f.tasks);
  expect(f.logs.map(x => JSON.parse(x).phase)).toEqual(["received", "forwarding", "completed"]);
});
test("origin failures stay retriable and intentional drops stay distinguishable from acceptance", async () => {
  const f = fixture();
  const mock = spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 503, headers: { "Retry-After": "7" } }));
  spies.push(mock);
  let response = await worker.fetch(event(), env, f.ctx);
  expect(response.status).toBe(503);
  expect(response.headers.get("retry-after")).toBe("7");
  mock.mockResolvedValue(new Response(null, { status: 202, headers: { "x-plausible-dropped": "1" } }));
  response = await worker.fetch(event(), env, f.ctx);
  expect(response.headers.get("x-plausible-dropped")).toBe("1");
  expect(JSON.parse(f.logs.at(-1)!).outcome).toBe("dropped");
  mock.mockRejectedValue(new Error("private URL or network detail"));
  response = await worker.fetch(event(), env, f.ctx);
  expect(response.status).toBe(502);
  expect(response.headers.get("retry-after")).toBe("1");
  expect(f.logs.join("")).not.toContain("private");
});
test("bounded input rejects both declared and streamed oversized bodies, and interrupted input is not forwarded", async () => {
  const f = fixture(), mock = spyOn(globalThis, "fetch");
  spies.push(mock);
  expect((await worker.fetch(event("{}", { "content-length": "64001" }), env, f.ctx)).status).toBe(413);
  expect((await worker.fetch(event("x".repeat(64001)), env, f.ctx)).status).toBe(413);
  const body = new ReadableStream({ start(controller) { controller.error(new Error("disconnected")); } });
  expect((await worker.fetch(new Request("https://stats.test/api/event", { method: "POST", body }), env, f.ctx)).status).toBe(400);
  expect(mock).not.toHaveBeenCalled();
});
test("forwarding strips visitor-supplied address overrides and logs no visitor data or credentials", async () => {
  const f = fixture();
  const mock = spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 202 }));
  spies.push(mock);
  await worker.fetch(event(undefined, { "x-plausible-ip": "198.51.100.1", "b-forwarded-for": "198.51.100.2", "x-evumi-client-ip": "198.51.100.3", "x-request-id": "untrusted" }), env, f.ctx);
  const request = mock.mock.calls[0]![0] as Request;
  expect(request.headers.get("x-plausible-ip")).toBeNull();
  expect(request.headers.get("b-forwarded-for")).toBeNull();
  expect(request.headers.get("x-evumi-client-ip")).toBe("192.0.2.1");
  expect(request.headers.get("x-evumi-gateway")).toBe(env.ORIGIN_SECRET);
  expect(request.headers.get("x-request-id")).toBe("a123456789abcdef-HKG");
  expect(JSON.parse(f.logs.at(-1)!).requestId).toBe(request.headers.get("x-request-id"));
  expect(request.url).toBe("https://origin.test:2053/api/event?private=query");
  for (const secret of ["192.0.2", "198.51.100", "site.test", "private", env.ORIGIN_SECRET]) expect(f.logs.join("")).not.toContain(secret);
});
test("non-collection requests retain streaming proxy behavior without intake logs", async () => {
  const f = fixture();
  const mock = spyOn(globalThis, "fetch").mockResolvedValue(new Response("streamed"));
  spies.push(mock);
  expect(await (await worker.fetch(new Request("https://stats.test/sites"), env, f.ctx)).text()).toBe("streamed");
  expect(f.tasks).toHaveLength(0);
  expect(f.logs).toHaveLength(0);
});

test("forwarding replaces visitor location headers with Cloudflare's own, names percent-encoded", async () => {
  const f = fixture();
  const mock = spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 202 }));
  spies.push(mock);
  const request = event(undefined, { "x-evumi-client-country": "KP", "x-evumi-client-city": "Forged" });
  Object.defineProperty(request, "cf", { value: { country: "BR", regionCode: "SP", region: "São Paulo", city: "São Paulo", latitude: "-23.55", longitude: "-46.63" } });
  await worker.fetch(request, env, f.ctx);
  const sent = mock.mock.calls[0]![0] as Request;
  expect(sent.headers.get("x-evumi-client-country")).toBe("BR");
  expect(sent.headers.get("x-evumi-client-region-code")).toBe("SP");
  // ASCII on the wire, so no runtime re-encodes the bytes; the origin gateway decodes it.
  expect(sent.headers.get("x-evumi-client-region")).toBe("S%C3%A3o%20Paulo");
  expect(sent.headers.get("x-evumi-client-city")).toBe("S%C3%A3o%20Paulo");
  expect(sent.headers.get("x-evumi-client-latitude")).toBe("-23.55");
  const decision = originGatewayPolicy({ secret: "fixture-secret-".repeat(3), appUrl: "https://stats.test" })(
    new Request(sent.url, { method: "POST", headers: { ...Object.fromEntries(sent.headers), "x-evumi-gateway": "fixture-secret-".repeat(3) } }));
  if (decision.kind === "reject") throw new Error("gateway rejected");
  expect(geoFromHeaders(decision.headers, ["cloudflare"])).toMatchObject({ country: "BR", region: "São Paulo", city: "São Paulo" });
  // Without request.cf nothing a visitor sent survives.
  await worker.fetch(event(undefined, { "x-evumi-client-country": "KP" }), env, f.ctx);
  expect((mock.mock.calls[1]![0] as Request).headers.has("x-evumi-client-country")).toBe(false);
});
