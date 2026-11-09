import { expect, test } from "bun:test";
import { storageConfig, storageFromEnv } from "./storage";
test("S3 credentials are scoped, escaped, nonpersistent; object caches have separate small limits", () => {
  const result = storageConfig("/tmp/owner", {
    backend: "s3",
    bucket: "evumi-data",
    prefix: "deploy-one",
    endpoint: "account.r2.cloudflarestorage.com",
    accessKeyId: "key'1",
    secretAccessKey: "secret'1",
  });
  expect(result.path("t_abc")).toBe("duckdb_objfs://teams/t_abc.duckdb");
  expect(result.statements.join("\n")).toContain("KEY_ID 'key''1'");
  expect(result.statements.join("\n")).toContain(
    "SCOPE 's3://evumi-data/deploy-one'",
  );
  expect(result.statements.join("\n")).not.toContain("PERSISTENT");
  expect(result.statements).toContain(
    "SET duckdb_objfs_memory_cache_size = 33554432",
  );
  expect(result.statements).toContain(
    "SET duckdb_objfs_metadata_cache_size = 8388608",
  );
  expect(result.identity).not.toContain("secret");
  const changedCredentials = storageConfig("/tmp/owner", {
    backend: "s3",
    bucket: "evumi-data",
    prefix: "deploy-one",
    endpoint: "account.r2.cloudflarestorage.com",
    accessKeyId: "new-key",
    secretAccessKey: "new-secret",
  });
  expect(changedCredentials.identity).toBe(result.identity);
});
test("storage fails closed on missing credentials, ambiguous endpoints and invalid cache sizes", () => {
  const config = {
    backend: "s3" as const,
    bucket: "evumi-data",
    accessKeyId: "key",
    secretAccessKey: "secret",
  };
  expect(() =>
    storageConfig("/tmp", { ...config, secretAccessKey: "" }),
  ).toThrow("credentials");
  expect(() =>
    storageConfig("/tmp", { ...config, endpoint: "https://r2.test/path" }),
  ).toThrow("hostname");
  expect(() => storageConfig("/tmp", { ...config, cacheBytes: NaN })).toThrow(
    "cache",
  );
  expect(() => storageFromEnv({ DUCKDB_STORAGE: "r2" })).toThrow("local or s3");
  expect(storageFromEnv({}).backend).toBe("local");
});

test('DuckDB only inherits platform credentials for the selected bucket', () => {
  const env = { DUCKDB_STORAGE: 's3', DUCKDB_S3_BUCKET: 'migration-data', BERTH_S3_BUCKET: 'migration-data',
    BERTH_S3_ACCESS_KEY_ID: 'fixture-access', BERTH_S3_SECRET_ACCESS_KEY: 'fixture-secret' };
  expect(storageFromEnv(env).accessKeyId).toBe('fixture-access');
  expect(storageFromEnv({ ...env, BERTH_S3_BUCKET: 'other-data' }).accessKeyId).toBeUndefined();
});
