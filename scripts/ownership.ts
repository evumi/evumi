/** Offline inspection and recovery of a single-writer ownership record. See docs/single-writer-recovery.md. */
import { parseArgs } from 'node:util';
import { backupVolume, inspectOwnership, recoverOwnership } from '../packages/shared/src/ownership-recovery';

const usage = `Usage (stop every app/analytics container on the volume first):
  bun run scripts/ownership.ts inspect --directory DIR
  bun run scripts/ownership.ts backup  --directory DIR --backup NEW_DIR
  bun run scripts/ownership.ts recover --directory DIR --backup DIR --expect-generation N --expect-phase PHASE --expect-owner ID
      --writers-stopped [--stale-lock TOKEN] [--allow-fenced] [--apply]

DIR is .app-ownership in the control volume or .analytics-ownership in the analytics volume.
recover only checks unless --apply is given.`;
try {
  const { positionals: [command, ...rest], values } = parseArgs({ allowPositionals: true, strict: true, options: {
    directory: { type: 'string' }, backup: { type: 'string' }, 'expect-generation': { type: 'string' }, 'expect-phase': { type: 'string' },
    'expect-owner': { type: 'string' }, 'stale-lock': { type: 'string' }, 'writers-stopped': { type: 'boolean' }, 'allow-fenced': { type: 'boolean' }, apply: { type: 'boolean' },
  } });
  const need = (name: 'directory' | 'backup' | 'expect-generation' | 'expect-phase' | 'expect-owner') => {
    const value = values[name];
    if (!value) throw new Error(`Missing --${name}\n\n${usage}`);
    return value;
  };
  if (rest.length) throw new Error(usage);
  let result: unknown;
  if (command === 'inspect') result = inspectOwnership(need('directory'));
  else if (command === 'backup') result = await backupVolume(need('directory'), need('backup'));
  else if (command === 'recover') result = await recoverOwnership({
    directory: need('directory'), backup: need('backup'), writersStopped: values['writers-stopped'] === true,
    expect: { generation: Number(need('expect-generation')), phase: need('expect-phase'), owner: need('expect-owner') },
    staleLock: values['stale-lock'], allowFenced: values['allow-fenced'], apply: values.apply,
  });
  else throw new Error(usage);
  console.log(JSON.stringify(result, null, 2));
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Ownership recovery failed');
  process.exitCode = 1;
}
