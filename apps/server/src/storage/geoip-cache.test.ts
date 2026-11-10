import { afterEach, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { prepareGeoIPCache } from './geoip-cache';

const directories: string[] = [];
afterEach(async () => { for (const path of directories.splice(0)) await rm(path, { recursive: true, force: true }); });
async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), 'evumi-geoip-cache-')); directories.push(dir);
  const bytes = Buffer.from('versioned MMDB fixture');
  return { dir, bytes, env: { IP_GEOLOCATION_DB: join(dir, 'city.mmdb'), EVUMI_GEOIP_OBJECT_KEY: 'assets/geoip/city.mmdb',
    EVUMI_GEOIP_SHA256: createHash('sha256').update(bytes).digest('hex') } };
}
const stream = (bytes: Uint8Array) => new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(bytes); controller.close(); } });

test('a new replica downloads its GeoIP cache and a restart verifies and reuses it', async () => {
  const { dir, bytes, env } = await fixture(); let calls = 0;
  const source = async (key: string) => { expect(key).toBe(env.EVUMI_GEOIP_OBJECT_KEY); calls++; return stream(bytes); };
  await prepareGeoIPCache(env, source);
  await prepareGeoIPCache(env, source);
  expect(calls).toBe(1);
  expect(await Bun.file(env.IP_GEOLOCATION_DB).text()).toBe(bytes.toString());
  expect(await readdir(dir)).toEqual(['city.mmdb']);
});
test('a damaged cache is replaced only after a complete, matching download', async () => {
  const { dir, bytes, env } = await fixture();
  await Bun.write(env.IP_GEOLOCATION_DB, 'previous cache');
  await expect(prepareGeoIPCache(env, async () => stream(Buffer.from('corrupt')))).rejects.toThrow('preparation failed');
  expect(await Bun.file(env.IP_GEOLOCATION_DB).text()).toBe('previous cache');
  expect(await readdir(dir)).toEqual(['city.mmdb']);
  await prepareGeoIPCache(env, async () => stream(bytes));
  expect(await Bun.file(env.IP_GEOLOCATION_DB).text()).toBe(bytes.toString());
});
test('failed downloads leave no partial cache and do not leak signed URLs', async () => {
  const { dir, env } = await fixture();
  await expect(prepareGeoIPCache(env, async () => { throw new Error('https://storage/private?signature=secret'); })).rejects.toThrow('GeoIP cache preparation failed; check the object, SHA256 and storage binding');
  expect(await readdir(dir)).toEqual([]);
  await expect(prepareGeoIPCache(env, async () => new ReadableStream({ start(c) { c.error(new Error('interrupted')); } }))).rejects.toThrow('preparation failed');
  expect(await readdir(dir)).toEqual([]);
});
test('local-volume deployments remain unchanged and incomplete remote configuration fails closed', async () => {
  await prepareGeoIPCache({ IP_GEOLOCATION_DB: '/existing/local.mmdb' });
  const { env } = await fixture();
  for (const update of [{ EVUMI_GEOIP_SHA256: '' }, { EVUMI_GEOIP_OBJECT_KEY: '../private' }, { IP_GEOLOCATION_DB: '' }, { EVUMI_GEOIP_OBJECT_KEY: '/absolute' }])
    await expect(prepareGeoIPCache({ ...env, ...update })).rejects.toThrow('GeoIP object requires');
  await expect(prepareGeoIPCache(env)).rejects.toThrow('configured object storage');
});

test('configured S3 credentials fetch the prefixed object without exporting them',async()=>{
 const {bytes,env}=await fixture();let requested='';
 const server=Bun.serve({hostname:'127.0.0.1',port:0,fetch(request){requested=new URL(request.url).pathname;return new Response(bytes);}});
 try {
  await prepareGeoIPCache({...env,EVUMI_S3_BUCKET:'geoip-test',EVUMI_S3_PREFIX:'state',EVUMI_S3_ENDPOINT:`127.0.0.1:${server.port}`,EVUMI_S3_USE_SSL:'false',EVUMI_S3_REGION:'us-east-1',EVUMI_S3_ACCESS_KEY_ID:'test-access',EVUMI_S3_SECRET_ACCESS_KEY:'test-secret'});
  expect(requested).toBe('/geoip-test/state/assets/geoip/city.mmdb');
  expect(await Bun.file(env.IP_GEOLOCATION_DB).text()).toBe(bytes.toString());
 } finally {await server.stop(true);}
});
