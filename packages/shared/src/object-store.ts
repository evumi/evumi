import { S3Client } from 'bun';

/**
 * Object storage for state that must survive losing a node: the control database replica and
 * import spools. Separate from DUCKDB_S3_* so analytics data can live in another bucket.
 */
export type ObjectStoreConfig = {
  bucket: string; prefix: string; endpoint?: string; region: string; useSsl: boolean;
  accessKeyId: string; secretAccessKey: string;
};
export type ObjectStore = { config: ObjectStoreConfig; client: S3Client; key(...parts: string[]): string };

export function objectStoreFromEnv(env: Record<string, string | undefined> = process.env): ObjectStore | null {
  const bucket = env.EVUMI_S3_BUCKET;
  if (!bucket) return null;
  if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket)) throw new Error('Valid EVUMI_S3_BUCKET required');
  const prefix = env.EVUMI_S3_PREFIX || 'evumi';
  if (!/^[a-zA-Z0-9][a-zA-Z0-9/_-]{0,199}$/.test(prefix) || prefix.endsWith('/')) throw new Error('Invalid EVUMI_S3_PREFIX');
  const endpoint = env.EVUMI_S3_ENDPOINT || undefined;
  if (endpoint && !/^[a-zA-Z0-9.-]+(?::\d{1,5})?$/.test(endpoint))
    throw new Error('EVUMI_S3_ENDPOINT must be a hostname with optional port, without scheme or path');
  const bound = env.BERTH_S3_BUCKET === bucket;
  const accessKeyId = env.EVUMI_S3_ACCESS_KEY_ID || (bound ? env.BERTH_S3_ACCESS_KEY_ID : undefined);
  const secretAccessKey = env.EVUMI_S3_SECRET_ACCESS_KEY || (bound ? env.BERTH_S3_SECRET_ACCESS_KEY : undefined);
  if (!accessKeyId || !secretAccessKey) throw new Error('EVUMI_S3_BUCKET requires scoped credentials');
  const config: ObjectStoreConfig = {
    bucket, prefix, endpoint, region: env.EVUMI_S3_REGION || 'auto', useSsl: env.EVUMI_S3_USE_SSL !== 'false', accessKeyId, secretAccessKey,
  };
  const client = new S3Client({
    bucket, accessKeyId, secretAccessKey, region: config.region,
    ...(endpoint ? { endpoint: `${config.useSsl ? 'https' : 'http'}://${endpoint}` } : {}),
  });
  return { config, client, key: (...parts) => [prefix, ...parts].join('/') };
}

/** Every key under a prefix, page by page. */
export async function* listKeys(client: S3Client, prefix: string) {
  let continuationToken: string | undefined;
  do {
    const page = await client.list({ prefix, maxKeys: 1000, ...(continuationToken ? { continuationToken } : {}) });
    for (const item of page.contents ?? []) yield { key: item.key, size: item.size ?? 0 };
    continuationToken = page.isTruncated ? page.nextContinuationToken : undefined;
  } while (continuationToken);
}
