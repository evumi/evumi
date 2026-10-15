import { installObjectStorage } from "@evumi/analytics";

// Build-time only; signature checks and exact DuckDB ABI compatibility remain enabled.
await installObjectStorage(
  process.env.DUCKDB_EXTENSION_DIRECTORY || "./data/extensions",
);
console.log(
  "Verified signed httpfs and duckdb_object_storage extensions for this DuckDB version and architecture.",
);
