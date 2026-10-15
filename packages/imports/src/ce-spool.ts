import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { join } from 'node:path';
import { HttpError } from '@evumi/shared';
import { importDirectory } from './spool';
import { validSpec, type ImportSpec } from './schema';
import { sha } from './ce-schema';
import { readCePackageHeader } from './ce-package';

export type CeSpoolSpec = ImportSpec & { sourceSiteId: string; start: number; end: number };
export type CeSpoolDescriptor = { spec: CeSpoolSpec; packageSha256: string };
export const ceUploadChunkBytes = 8 * 1024 * 1024;
export async function loadCeImportSource(root: string, job: { id: string; teamId: string; siteId: string; manifestSha256: string }) {
  const dir = importDirectory(root, job.id);
  const info = await lstat(dir);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new HttpError(422, 'Invalid CE spool directory');
  const handle = await open(join(dir, 'ce-spool.json'), constants.O_RDONLY | constants.O_NOFOLLOW);
  let raw: string;
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > 8192) throw new HttpError(422, 'Invalid CE spool descriptor');
    raw = await handle.readFile('utf8');
  } finally { await handle.close(); }
  if (sha(raw) !== job.manifestSha256) throw new HttpError(422, 'CE spool checksum mismatch');
  const descriptor = JSON.parse(raw) as CeSpoolDescriptor;
  const spec = { ...validSpec(descriptor.spec), sourceSiteId: descriptor.spec.sourceSiteId, start: descriptor.spec.start, end: descriptor.spec.end };
  if (spec.id !== job.id || spec.siteId !== job.siteId || spec.teamId !== job.teamId || spec.source !== 'plausible-ce') throw new HttpError(422, 'CE spool ownership mismatch');
  const header = await readCePackageHeader(join(dir, 'package'));
  if (header.checksum !== descriptor.packageSha256) throw new HttpError(422, 'CE package identity changed');
  return { spec, directory: header.directory };
}
