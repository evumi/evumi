import { DuckDBInstance, type DuckDBConnection } from "@duckdb/node-api";
import { createHash } from "node:crypto";
import { readdirSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";

export type StorageOptions = {
  backend: "local" | "s3" | "object-local";
  bucket?: string;
  prefix?: string;
  endpoint?: string;
  region?: string;
  accessKeyId?: string;
  secretAccessKey?: string;
  sessionToken?: string;
  useSsl?: boolean;
  cacheBytes?: number;
  metadataCacheBytes?: number;
};
const quote = (value: string) => `'${value.replaceAll("'", "''")}'`;
export async function installObjectStorage(directory: string) {
  directory = resolve(directory);
  mkdirSync(directory, { recursive: true });
  const instance = await DuckDBInstance.create(":memory:", {
    extension_directory: directory,
    threads: "1",
    memory_limit: "128MB",
  });
  try {
    const connection = await instance.connect();
    try {
      await connection.run(
        "INSTALL httpfs FROM 'https://extensions.duckdb.org'",
      );
      await connection.run(
        "INSTALL duckdb_object_storage FROM 'https://community-extensions.duckdb.org'",
      );
      await connection.run("LOAD httpfs");
      await connection.run("LOAD duckdb_object_storage");
    } finally {
      connection.closeSync();
    }
  } finally {
    instance.closeSync();
  }
}
export function storageFromEnv(
  env: Record<string, string | undefined> = process.env,
): StorageOptions {
  const backend = env.DUCKDB_STORAGE || "local";
  if (backend !== "local" && backend !== "s3")
    throw new Error("DUCKDB_STORAGE must be local or s3");
  return {
    backend,
    bucket: env.DUCKDB_S3_BUCKET,
    prefix: env.DUCKDB_S3_PREFIX,
    endpoint: env.DUCKDB_S3_ENDPOINT,
    region: env.DUCKDB_S3_REGION || "auto",
    accessKeyId: env.DUCKDB_S3_ACCESS_KEY_ID || (env.DUCKDB_S3_BUCKET && env.DUCKDB_S3_BUCKET === env.BERTH_S3_BUCKET ? env.BERTH_S3_ACCESS_KEY_ID : undefined),
    secretAccessKey: env.DUCKDB_S3_SECRET_ACCESS_KEY || (env.DUCKDB_S3_BUCKET && env.DUCKDB_S3_BUCKET === env.BERTH_S3_BUCKET ? env.BERTH_S3_SECRET_ACCESS_KEY : undefined),
    sessionToken: env.DUCKDB_S3_SESSION_TOKEN,
    useSsl: env.DUCKDB_S3_USE_SSL !== "false",
    cacheBytes: Number(env.DUCKDB_OBJECT_CACHE_BYTES || 33554432),
    metadataCacheBytes: Number(
      env.DUCKDB_OBJECT_METADATA_CACHE_BYTES || 8388608,
    ),
  };
}
export function storageConfig(dir: string, input: StorageOptions) {
  if (input.backend === "local")
    return {
      identity: "local",
      statements: [] as string[],
      path: (alias: string) => resolve(dir, `${alias}.duckdb`),
    };
  // Exercise the exact object filesystem locally without cloud credentials. Not an env deployment mode.
  if (input.backend === "object-local")
    return {
      identity: "object-local",
      statements: [
        "LOAD duckdb_object_storage",
        "SET duckdb_objfs_backend='local'",
        `SET duckdb_objfs_root=${quote(resolve(dir, "objects"))}`,
        "SET duckdb_objfs_memory_cache_size=33554432",
        "SET duckdb_objfs_metadata_cache_size=8388608",
      ],
      path: (alias: string) => `duckdb_objfs://teams/${alias}.duckdb`,
    };
  if (input.backend !== "s3") throw new Error("Unsupported analytics storage");
  const { bucket, accessKeyId, secretAccessKey } = input;
  if (!bucket || !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket))
    throw new Error("Valid DUCKDB_S3_BUCKET required");
  if (!accessKeyId || !secretAccessKey)
    throw new Error("S3 analytics requires scoped credentials");
  const prefix = input.prefix || "evumi";
  if (
    !/^[a-zA-Z0-9][a-zA-Z0-9/_-]{0,199}$/.test(prefix) ||
    prefix.endsWith("/")
  )
    throw new Error("Invalid DUCKDB_S3_PREFIX");
  const endpoint = input.endpoint;
  if (endpoint && !/^[a-zA-Z0-9.-]+(?::\d{1,5})?$/.test(endpoint))
    throw new Error(
      "S3 endpoint must be a hostname with optional port, without scheme or path",
    );
  const cache = input.cacheBytes ?? 33554432,
    metadata = input.metadataCacheBytes ?? 8388608;
  for (const bytes of [cache, metadata])
    if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes > 268435456)
      throw new Error("Object cache must be 0–256 MiB");
  const secret = [
    "TYPE S3",
    `KEY_ID ${quote(accessKeyId)}`,
    `SECRET ${quote(secretAccessKey)}`,
    `REGION ${quote(input.region || "auto")}`,
    `SCOPE ${quote(`s3://${bucket}/${prefix}`)}`,
    `USE_SSL ${input.useSsl !== false}`,
    "URL_STYLE 'path'",
    ...(endpoint ? [`ENDPOINT ${quote(endpoint)}`] : []),
    ...(input.sessionToken
      ? [`SESSION_TOKEN ${quote(input.sessionToken)}`]
      : []),
  ];
  return {
    identity: createHash("sha256")
      .update(
        JSON.stringify([
          bucket,
          prefix,
          endpoint || "",
          input.useSsl !== false,
        ]),
      )
      .digest("hex"),
    statements: [
      // Only load installed, signed extensions. Never install arbitrary binaries or persist credentials at runtime.
      "LOAD httpfs",
      "LOAD duckdb_object_storage",
      `CREATE OR REPLACE SECRET evumi_object_storage (${secret.join(",")})`,
      "SET duckdb_objfs_backend = 's3'",
      `SET duckdb_objfs_bucket = ${quote(bucket)}`,
      `SET duckdb_objfs_root = ${quote(prefix)}`,
      `SET duckdb_objfs_memory_cache_size = ${cache}`,
      `SET duckdb_objfs_metadata_cache_size = ${metadata}`,
    ],
    path: (alias: string) => `duckdb_objfs://teams/${alias}.duckdb`,
  };
}
export async function initializeStorage(
  connection: DuckDBConnection,
  dir: string,
  options: StorageOptions,
) {
  const config = storageConfig(dir, options);
  if (
    options.backend !== "local" &&
    readdirSync(dir).some((name) => /^t_[a-f0-9]{64}\.duckdb/.test(name))
  )
    throw new Error(
      "Existing local team databases require migration; do not switch storage in place",
    );
  await connection.run(
    "CREATE TABLE IF NOT EXISTS owner.main.storage_binding (id INTEGER PRIMARY KEY, identity VARCHAR NOT NULL)",
  );
  const existing = (
    await connection.runAndReadAll(
      "SELECT identity FROM owner.main.storage_binding WHERE id=1",
    )
  ).getRowObjectsJson()[0];
  if (existing && existing.identity !== config.identity)
    throw new Error(
      "Analytics storage target changed; explicit migration and a new owner directory are required",
    );
  try {
    for (const statement of config.statements) await connection.run(statement);
    if (options.backend !== "local") {
      // Force remote access and durable writes before the process reports readiness.
      await connection.run(
        "ATTACH 'duckdb_objfs://evumi-owner-probe.duckdb' AS object_probe",
      );
      try {
        await connection.run(
          "CREATE TABLE IF NOT EXISTS object_probe.owner_check (id INTEGER PRIMARY KEY, checked_at TIMESTAMP)",
        );
        await connection.run(
          "INSERT INTO object_probe.owner_check VALUES (1,current_timestamp) ON CONFLICT(id) DO UPDATE SET checked_at=excluded.checked_at",
        );
        await connection.run("CHECKPOINT object_probe");
      } finally {
        await connection.run("DETACH object_probe");
      }
    }
  } catch {
    throw new Error(
      "Object storage initialization failed. Check signed httpfs/duckdb_object_storage extensions and S3 configuration. No local fallback was used.",
    );
  }
  await connection.run(
    "INSERT INTO owner.main.storage_binding VALUES (1,?) ON CONFLICT DO NOTHING",
    [config.identity],
  );
  return config.path;
}
