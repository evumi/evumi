import { resolve } from 'node:path';
import { ceSource } from '../packages/imports/src/ce-source';
import { exportCePackage, verifyCePackage } from '../packages/imports/src/ce-package';
import { CeMigrationError, ceVersion, fail } from '../packages/imports/src/ce-schema';

const help = `CE snapshot migration tooling (source adapter ${ceVersion})

bun run ce:migrate export --output <empty-directory> --snapshot <stable-id> --sites <1,2> --frozen-snapshot --version v3.2.1
bun run ce:migrate verify --input <package-directory>

Credentials are read from CE_POSTGRES_URL, CE_CLICKHOUSE_URL,
CE_CLICKHOUSE_DATABASE, CE_CLICKHOUSE_USER and CE_CLICKHOUSE_PASSWORD.
Use read-only credentials and a frozen, restored CE snapshot; do not target live databases.
Export preserves raw events, effective sessions, existing imported-history rows and safe configuration.
It does not publish data into Evumi or change the source. Keep the package private (customer data).
`;
async function main() {
  const [command, ...args] = process.argv.slice(2);
  if (!command || command === '--help') { console.log(help); return; }
  if (!['export', 'verify'].includes(command)) fail('Expected export or verify; run with --help');
  const allowed = command === 'export' ? ['--output', '--snapshot', '--sites', '--frozen-snapshot', '--version'] : ['--input'];
  const options = new Map<string, string>();
  for (let i = 0; i < args.length; i++) {
    const key = args[i]!;
    if (!allowed.includes(key) || options.has(key)) fail('Unknown or duplicated migration option');
    const value = key === '--frozen-snapshot' ? 'true' : args[++i];
    if (!value || value.startsWith('--')) fail('Migration option value missing');
    options.set(key, value);
  }
  const required = (key: string) => options.get(key) || fail('Required option missing: ' + key);
  if (command === 'verify') {
    const result = await verifyCePackage(resolve(required('--input')));
    console.log(JSON.stringify({ state: 'verified', snapshot: result.manifest.snapshotId, sites: result.manifest.siteIds.length, files: result.manifest.files.length, rows: result.rows, bytes: result.bytes, eventOrder: result.manifest.semantics.eventOrder, rotationRequired: result.config.rotationRequired }, null, 2)); return;
  }
  const env = (key: string) => process.env[key] || fail('Required environment variable missing: ' + key);
  const source = ceSource({ postgresUrl: env('CE_POSTGRES_URL'), clickhouse: { url: env('CE_CLICKHOUSE_URL'), database: env('CE_CLICKHOUSE_DATABASE'), user: env('CE_CLICKHOUSE_USER'), password: process.env.CE_CLICKHOUSE_PASSWORD ?? '' } });
  try {
    const manifest = await exportCePackage({ source, directory: resolve(required('--output')), snapshotId: required('--snapshot'), siteIds: required('--sites').split(','), frozenSnapshot: options.has('--frozen-snapshot'), version: required('--version'), onProgress: p => console.log(JSON.stringify(p)) });
    console.log(JSON.stringify({ state: manifest.state, files: manifest.files.length, next: 'Run ce:migrate verify on the package. Evumi publication is a separate step.' }));
  } finally { await source.close(); }
}
try { await main(); }
catch (error) {
  // Never print raw DB/HTTP/filesystem error objects: they can contain credentials or source row values.
  console.error(error instanceof CeMigrationError ? error.message : 'CE migration failed; check connectivity, permissions, available disk space and package integrity.');
  process.exitCode = 1;
}
