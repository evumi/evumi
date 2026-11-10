import { createHash } from 'node:crypto';
import { mkdir, open, rename, rm } from 'node:fs/promises';
import { dirname } from 'node:path';
import { objectStoreFromEnv } from '@evumi/shared/object-store';

const maximumBytes = 512 * 1024 * 1024;
type Source = (key: string, signal: AbortSignal) => Promise<ReadableStream<Uint8Array>>;

async function digest(path: string) {
  const hash = createHash('sha256');
  let size = 0;
  for await (const chunk of Bun.file(path).stream()) {
    size += chunk.length;
    if (size > maximumBytes) throw new Error('GeoIP object exceeds 512 MiB');
    hash.update(chunk);
  }
  return hash.digest('hex');
}

/** Each replica verifies its own cache before opening the MMDB or accepting traffic. */
export async function prepareGeoIPCache(env: Record<string, string | undefined> = process.env, source?: Source) {
  const key = env.EVUMI_GEOIP_OBJECT_KEY, expected = env.EVUMI_GEOIP_SHA256;
  if (!key && !expected) return;
  const path = env.IP_GEOLOCATION_DB;
  if (!path || !key || key.length > 512 || !key.split('/').every(part => /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(part)) ||
      !expected || !/^[a-f0-9]{64}$/.test(expected)) throw new Error('GeoIP object requires a cache path, relative object key and SHA256');
  if (await Bun.file(path).exists() && await digest(path) === expected) return;
  if (!source) {
    const store = objectStoreFromEnv(env);
    if (!store) throw new Error('GeoIP object requires configured object storage');
    source = async (relativeKey, signal) => {
      const url = store.client.presign(store.key(relativeKey), { method: 'GET', expiresIn: 180 });
      const response = await fetch(url, { redirect: 'error', signal });
      if (!response.ok || !response.body) {
        await response.body?.cancel();
        throw new Error('GeoIP object could not be downloaded');
      }
      return response.body;
    };
  }
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${crypto.randomUUID()}.partial`;
  try {
    const signal = AbortSignal.timeout(120_000);
    const stream = await source(key, signal);
    const file = await open(temporary, 'wx', 0o600);
    try {
      const hash = createHash('sha256');
      let size = 0;
      for await (const chunk of stream) {
        signal.throwIfAborted();
        size += chunk.length;
        if (size > maximumBytes) throw new Error('GeoIP object exceeds 512 MiB');
        hash.update(chunk);
        await file.writeFile(chunk);
      }
      if (!size || hash.digest('hex') !== expected) throw new Error('GeoIP object checksum mismatch');
      await file.sync();
    } finally { await file.close(); }
    await rename(temporary, path);
  } catch {
    // Fetch errors can contain signed URLs; never expose their underlying message.
    throw new Error('GeoIP cache preparation failed; check the object, SHA256 and storage binding');
  } finally { await rm(temporary, { force: true }); }
}
