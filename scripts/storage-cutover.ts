/** Operator workflow. Run on a trusted operations host with private configuration and peer tunnels. */
import { isDeepStrictEqual } from 'node:util';
import { statSync, writeFileSync, renameSync, openSync, fsyncSync, closeSync } from 'node:fs';
import { dirname } from 'node:path';
import { MigrationClient, prepareTeam, catchUpTeam, type Peer } from './native-migrate';
import { validOwner, type Owner } from '../packages/shared/src/ownership';
import { validCutoverID } from '../packages/shared/src/cutover';

type ControlPeer = { url: string; internalSecret: string; migrationSecret?: string };
export type StorageMigrationConfig = {
  id: string;
  cutoffUtc: string;
  sourceApp: ControlPeer;
  sourceAnalytics: ControlPeer;
  receiver: Peer;
  targetApp: ControlPeer;
  targetAnalytics: ControlPeer;
  receiverContainer?: string;
  receiverDockerContext?: string;
};
type SourceStatus = { phase: string; target?: Owner; metadata?: { teamIds?: string[] } };
export type MigrationReceipt = {
  id: string;
  peers: string[];
  teams: string[];
  verified?: Record<string, { cursor: number; tables: Record<string, unknown> }>;
  targets?: { app: Owner; analytics: Owner };
  abandoned?: boolean;
};
function endpoint(peer: ControlPeer, path: string) {
  const base = new URL(peer.url);
  if (base.username || base.password || base.search || base.hash || base.pathname !== '/' ||
      !(base.protocol === 'https:' || base.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(base.hostname)))
    throw new Error('Control peers require HTTPS or a loopback tunnel origin');
  if (peer.internalSecret.length < 32) throw new Error('Missing internal credential');
  return new URL(path, base);
}
export async function cutoverControl(peer: ControlPeer, id: string, action: string, target?: Owner): Promise<SourceStatus> {
  if (!peer.migrationSecret || peer.migrationSecret.length < 32 || peer.migrationSecret === peer.internalSecret) throw new Error('Separate migration credential required');
  const response = await fetch(endpoint(peer, '/_evumi/cutover'), {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(60_000),
    headers: { 'content-type': 'application/json', 'x-evumi-handoff-auth': peer.internalSecret, 'x-evumi-migration-token': peer.migrationSecret },
    body: JSON.stringify({ id, action, ...(target ? { target } : {}) }),
  });
  if (!response.ok) { await response.body?.cancel(); throw new Error(`Cutover ${action} failed (${response.status}); inspect status before retrying`); }
  return response.json();
}
async function targetOwner(peer: ControlPeer): Promise<Owner> {
  const response = await fetch(endpoint(peer, '/_evumi/owner'), {
    headers: { 'x-evumi-handoff-auth': peer.internalSecret }, redirect: 'error', signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) { await response.body?.cancel(); throw new Error('Target identity is unavailable'); }
  const value = await response.json();
  if (!validOwner(value)) throw new Error('Invalid target identity');
  return { id: value.id, url: value.url, compatibility: value.compatibility };
}
function peers(config: StorageMigrationConfig) {
  return [config.sourceApp.url, config.sourceAnalytics.url, config.receiver.url, config.targetApp.url, config.targetAnalytics.url];
}
function teams(status: SourceStatus) {
  const result = status.metadata?.teamIds;
  if (!Array.isArray(result) || result.some(id => !/^[a-zA-Z0-9_-]{1,200}$/.test(id)) || new Set(result).size !== result.length)
    throw new Error('The active source must provide its complete team list');
  return [...result].sort();
}
function clients(config: StorageMigrationConfig) {
  return {
    source: new MigrationClient({ url: endpoint(config.sourceAnalytics, '/migration').href,
      internalSecret: config.sourceAnalytics.internalSecret, migrationSecret: config.sourceAnalytics.migrationSecret || '' }),
    receiver: new MigrationClient(config.receiver),
  };
}
function validateReceipt(config: StorageMigrationConfig, receipt: MigrationReceipt) {
  if (receipt.id !== config.id || !isDeepStrictEqual(receipt.peers, peers(config))) throw new Error('Receipt belongs to another migration or peer set');
  if (receipt.abandoned) throw new Error('This migration was abandoned; use a new ID, receipt and empty receiver');
}
export async function prepareStorageMigration(config: StorageMigrationConfig, previous?: MigrationReceipt): Promise<MigrationReceipt> {
  if (!validCutoverID(config.id) || !/^\d{4}-\d{2}-\d{2}T00:00:00(?:\.000)?Z$/.test(config.cutoffUtc) || !Number.isSafeInteger(Date.parse(config.cutoffUtc)))
    throw new Error('Invalid migration ID or fixed UTC cutoff');
  if (previous) { validateReceipt(config, previous); if (previous.verified) throw new Error('This migration already reached its final barrier'); }
  const sourceStatus = await cutoverControl(config.sourceApp, config.id, 'status');
  if (sourceStatus.phase !== 'serving') throw new Error('The source must be serving during preparation');
  const allTeams = teams(sourceStatus);
  const { source, receiver } = clients(config);
  const prepared: string[] = [];
  for (const team of allTeams) {
    await prepareTeam(source, receiver, team, config.id, Date.parse(config.cutoffUtc), async () => {
      for (const prior of prepared) await catchUpTeam(source, receiver, prior, config.id);
    });
    prepared.push(team);
  }
  for (const team of allTeams) await catchUpTeam(source, receiver, team, config.id);
  await cutoverControl(config.sourceApp, config.id, 'prepare');
  await cutoverControl(config.sourceAnalytics, config.id, 'prepare');
  return { id: config.id, peers: peers(config), teams: allTeams };
}

/** Keep accepted HTTP requests waiting while the final source state is compared exactly. */
export async function verifyStorageMigration(config: StorageMigrationConfig, receipt: MigrationReceipt): Promise<MigrationReceipt> {
  validateReceipt(config, receipt);
  await cutoverControl(config.sourceApp, config.id, 'pause');
  const appStatus = await cutoverControl(config.sourceApp, config.id, 'status');
  if (!isDeepStrictEqual(teams(appStatus), receipt.teams)) {
    await cutoverControl(config.sourceApp, config.id, 'resume');
    throw new Error('The team list changed; run prepare again while the source serves');
  }
  await cutoverControl(config.sourceAnalytics, config.id, 'pause');
  const { source, receiver } = clients(config);
  const verified: NonNullable<MigrationReceipt['verified']> = {};
  for (const team of receipt.teams) {
    const status = await receiver.call(team, config.id, 'status');
    if (status.phase === 'ended') {
      const expected = receipt.verified?.[team];
      const actual = await source.call(team, config.id, 'fingerprints');
      if (!expected || status.cursor !== expected.cursor || !isDeepStrictEqual(actual, expected)) throw new Error('Finalized receiver has no matching verified receipt');
      verified[team] = expected;
      continue;
    }
    for (let attempt = 0; ; attempt++) {
      if ((await catchUpTeam(source, receiver, team, config.id)).lag === 0) break;
      if (attempt >= 255) throw new Error('Final delta did not drain within the request budget');
    }
    const expected = await source.call(team, config.id, 'fingerprints');
    const actual = await receiver.call(team, config.id, 'fingerprints');
    if (!isDeepStrictEqual(actual, expected)) throw new Error('Final native fingerprints do not match');
    verified[team] = expected;
  }
  return { ...receipt, verified };
}
export async function finalizeReceiver(config: StorageMigrationConfig, receipt: MigrationReceipt) {
  validateReceipt(config, receipt);
  if (!receipt.verified) throw new Error('Verify the final barrier first');
  const { receiver } = clients(config);
  for (const team of receipt.teams) await receiver.call(team, config.id, 'end', { cursor: receipt.verified[team]!.cursor });
}
export async function commitStorageMigration(config: StorageMigrationConfig, receipt: MigrationReceipt,
  save: (receipt: MigrationReceipt) => void, receiverStopped: boolean) {
  validateReceipt(config, receipt);
  if (!receipt.verified || !receiverStopped) throw new Error('A verified receipt and confirmation of receiver shutdown are required');
  const appStatus = await cutoverControl(config.sourceApp, config.id, 'status');
  const analyticsStatus = await cutoverControl(config.sourceAnalytics, config.id, 'status');
  if (![appStatus, analyticsStatus].every(status => ['paused', 'committed'].includes(status.phase))) throw new Error('Both sources must remain paused or committed');
  if (appStatus.phase === 'paused' && !isDeepStrictEqual(teams(appStatus), receipt.teams)) throw new Error('The source team list changed after verification');
  if (analyticsStatus.phase === 'paused') {
    const { source } = clients(config);
    for (const team of receipt.teams) {
      const current = await source.call(team, config.id, 'fingerprints');
      if (!isDeepStrictEqual(current, receipt.verified[team])) throw new Error('Source data changed after verification');
    }
  }
  if (!receipt.targets) {
    receipt.targets = { app: await targetOwner(config.targetApp), analytics: await targetOwner(config.targetAnalytics) };
    save(receipt);
  }
  // Each source persists retirement before publishing admission. A partial commit is completed
  // by replaying the same target identities; local data is never resumed after either commit.
  await cutoverControl(config.sourceAnalytics, config.id, 'commit', receipt.targets.analytics);
  await cutoverControl(config.sourceApp, config.id, 'commit', receipt.targets.app);
}
/** A trusted operator's Docker context stops only the receiver for this migration. */
async function controlReceiver(config: StorageMigrationConfig, stop: boolean) {
  if (!config.receiverContainer || config.receiverContainer.startsWith('-')) throw new Error('Set receiverContainer to the staged receiver container');
  const prefix = config.receiverDockerContext ? ['docker', '--context', config.receiverDockerContext] : ['docker'];
  async function docker(args: string[]) {
    const child = Bun.spawn([...prefix, ...args], { stdout: 'pipe', stderr: 'pipe' });
    const timer = setTimeout(() => child.kill(), args[0] === 'stop' ? 90_000 : 15_000);
    const [output, , code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]).finally(() => clearTimeout(timer));
    if (code) throw new Error(`Receiver ${args[0]} operation failed (${code})`);
    return output;
  }
  const inspect = async () => JSON.parse(await docker(['inspect', '--type', 'container', config.receiverContainer!]))[0];
  const before = await inspect();
  const env = new Map<string, string>((before.Config.Env as string[]).map(item => {
    const index = item.indexOf('='); return [item.slice(0, index), item.slice(index + 1)];
  }));
  if (env.get('EVUMI_MIGRATION_MODE') !== 'receiver' || env.get('EVUMI_CUTOVER_ID') !== config.id)
    throw new Error('Container is not the receiver for this cutover');
  if (!stop) return { running: !!before.State.Running, clean: before.State.ExitCode === 0 };
  if (before.State.Running) await docker(['stop', '--time', '60', before.Id]);
  const after = await inspect();
  if (after.Id !== before.Id || after.State.Running || after.State.ExitCode !== 0) throw new Error('Receiver did not finish a clean shutdown');
  return { running: false, clean: true };
}
export async function resumeStorageMigration(config: StorageMigrationConfig) {
  const states = await Promise.all([cutoverControl(config.sourceApp, config.id, 'status'), cutoverControl(config.sourceAnalytics, config.id, 'status')]);
  if (states.some(state => state.phase === 'committed')) throw new Error('A source committed; finish forward instead of resuming local data');
  if (states[1]!.phase === 'paused') await cutoverControl(config.sourceAnalytics, config.id, 'resume');
  if (states[0]!.phase === 'paused') await cutoverControl(config.sourceApp, config.id, 'resume');
}
/** Release source capture after a failed attempt while retaining its receipt for diagnosis. */
export async function abandonStorageMigration(config: StorageMigrationConfig, receipt: MigrationReceipt, save: (receipt: MigrationReceipt) => void) {
  validateReceipt(config, { ...receipt, abandoned: false });
  await resumeStorageMigration(config);
  receipt.abandoned = true;
  save(receipt);
  const { source } = clients(config);
  for (const team of receipt.teams) await source.call(team, config.id, 'end');
}
export async function runStorageCutover(config: StorageMigrationConfig, receipt: MigrationReceipt, save: (receipt: MigrationReceipt) => void) {
  validateReceipt(config, receipt);
  const receiver = await controlReceiver(config, false);
  if (!receiver.running && (!receipt.verified || !receiver.clean)) throw new Error('The receiver stopped before verified, clean completion');
  const states = await Promise.all([cutoverControl(config.sourceApp, config.id, 'status'), cutoverControl(config.sourceAnalytics, config.id, 'status')]);
  try {
    if (receiver.running && !states.some(state => state.phase === 'committed')) {
      receipt = await verifyStorageMigration(config, receipt);
      save(receipt);
      await finalizeReceiver(config, receipt);
    }
    await controlReceiver(config, true);
    await commitStorageMigration(config, receipt, save, true);
    return receipt;
  } catch (error) {
    // Recovery never crosses a committed source. The source endpoints enforce this as well.
    try { await resumeStorageMigration(config); } catch { /* status identifies a committed or fenced source */ }
    throw error;
  }
}
function readPrivate<T>(path: string): Promise<T> {
  const file = statSync(path);
  if (!file.isFile() || (file.mode & 0o077) !== 0) throw new Error('Configuration and receipt must be mode-0600 files');
  return Bun.file(path).json();
}
function saveReceipt(path: string, receipt: MigrationReceipt) {
  const temporary = path + '.tmp';
  const file = openSync(temporary, 'w', 0o600);
  try { writeFileSync(file, JSON.stringify(receipt, null, 2)); fsyncSync(file); } finally { closeSync(file); }
  renameSync(temporary, path);
  const directory = openSync(dirname(path), 'r');
  try { fsyncSync(directory); } finally { closeSync(directory); }
}
if (import.meta.main) {
  try {
    const action = process.argv[2], configPath = process.env.EVUMI_CUTOVER_CONFIG, receiptPath = process.env.EVUMI_CUTOVER_RECEIPT;
    if (!configPath || !receiptPath) throw new Error('Set EVUMI_CUTOVER_CONFIG and EVUMI_CUTOVER_RECEIPT');
    const config = await readPrivate<StorageMigrationConfig>(configPath);
    for (const peer of [config.sourceApp, config.sourceAnalytics, config.receiver, config.targetApp, config.targetAnalytics]) {
      if (!peer || typeof peer.url !== 'string') throw new Error('Every source, receiver and target endpoint is required');
      peer.internalSecret ||= process.env.INTERNAL_API_SECRET || '';
      peer.migrationSecret ||= process.env.EVUMI_MIGRATION_SECRET || '';
    }
    let receipt = await Bun.file(receiptPath).exists() ? await readPrivate<MigrationReceipt>(receiptPath) : undefined;
    if (action === 'prepare') {
      receipt = await prepareStorageMigration(config, receipt); saveReceipt(receiptPath, receipt);
    } else if (action === 'verify') {
      if (!receipt) throw new Error('Run prepare first');
      receipt = await verifyStorageMigration(config, receipt);
      saveReceipt(receiptPath, receipt);
      await finalizeReceiver(config, receipt);
    } else if (action === 'cutover') {
      if (!receipt) throw new Error('Run prepare first');
      receipt = await runStorageCutover(config, receipt, value => saveReceipt(receiptPath, value));
    } else if (action === 'commit') {
      if (!receipt) throw new Error('Run prepare and verify first');
      await commitStorageMigration(config, receipt, value => saveReceipt(receiptPath, value), process.argv.includes('--receiver-stopped'));
    } else if (action === 'status') {
      const app = await cutoverControl(config.sourceApp, config.id, 'status');
      const analytics = await cutoverControl(config.sourceAnalytics, config.id, 'status');
      console.log(JSON.stringify({ app: app.phase, analytics: analytics.phase }));
    } else if (action === 'resume') {
      await resumeStorageMigration(config);
    } else if (action === 'abandon') {
      if (!receipt) throw new Error('A receipt identifying the captured teams is required');
      await abandonStorageMigration(config, receipt, value => saveReceipt(receiptPath, value));
    } else throw new Error('Use prepare, cutover, verify, commit, status, resume or abandon');
    console.log(JSON.stringify({ action, id: config.id, teams: receipt?.teams.length ?? 0 }));
  } catch (error) { console.error(error instanceof Error ? error.message : 'Storage migration failed'); process.exitCode = 1; }
}
