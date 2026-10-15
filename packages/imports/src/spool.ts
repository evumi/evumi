import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { HttpError } from '@evumi/shared';
import { validSpec, parseFilename, type ImportSpec } from './schema';
import { importLimits } from './reader';

export const importDirectory = (root:string,id:string) => {
  if(!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id))throw new HttpError(422,'Invalid import ID');
  return join(resolve(root),id);
};
export type SpoolManifest = {spec:ImportSpec;filename:string;bytes:number;sha256:string};
export type Ga4SpoolManifest = {spec:ImportSpec;sources:{filename:string;bytes:number;sha256:string}[]};
export async function sourceDigest(path:string) {
  const hash=createHash('sha256'); let bytes=0;
  for await(const chunk of createReadStream(path,{highWaterMark:65536})) {
    bytes+=chunk.length;if(bytes>importLimits.compressedBytes)throw new HttpError(413,'Import upload exceeds limit');hash.update(chunk);
  }
  return {sha256:hash.digest('hex'),bytes};
}
export async function loadImportSource(root:string,job:{id:string;teamId:string;siteId:string;manifestSha256:string}) {
  const dir=importDirectory(root,job.id), path=join(dir,'source.bin'), manifestPath=join(dir,'manifest.json');
  const metadata=await lstat(manifestPath);if(metadata.isSymbolicLink()||metadata.size>8192)throw new HttpError(422,'Invalid import manifest');
  const raw=await readFile(manifestPath,'utf8');
  if(createHash('sha256').update(raw).digest('hex')!==job.manifestSha256)throw new HttpError(422,'Import manifest checksum mismatch');
  const ga4=JSON.parse(raw) as Ga4SpoolManifest;
  if(ga4.spec?.source?.startsWith('ga4:')){
    const spec=validSpec(ga4.spec);if(spec.id!==job.id||spec.teamId!==job.teamId||spec.siteId!==job.siteId||!Array.isArray(ga4.sources)||ga4.sources.length!==9||new Set(ga4.sources.map(x=>x.filename)).size!==9)throw new HttpError(422,'Invalid GA4 import ownership');
    if((await lstat(dir)).isSymbolicLink())throw new HttpError(422,'Invalid import spool');
    let total=0;const sources=[];for(const item of ga4.sources){parseFilename(item.filename);const file=join(dir,item.filename);if((await lstat(file)).isSymbolicLink())throw new HttpError(422,'Invalid import spool');const digest=await sourceDigest(file);total+=digest.bytes;if(digest.sha256!==item.sha256||digest.bytes!==item.bytes||total>importLimits.compressedBytes)throw new HttpError(422,'GA4 source checksum or size mismatch');sources.push({path:file,filename:item.filename});}
    return {spec,sources};
  }
  for(const item of [dir,path,manifestPath]) {const info=await lstat(item);if(info.isSymbolicLink())throw new HttpError(422,'Invalid import spool');if(item===manifestPath && info.size>8192)throw new HttpError(422,'Invalid import manifest');}
  const content=await readFile(manifestPath,'utf8');
  if(createHash('sha256').update(content).digest('hex')!==job.manifestSha256)throw new HttpError(422,'Import manifest checksum mismatch');
  const manifest=JSON.parse(content) as SpoolManifest,spec=validSpec(manifest.spec);
  if(spec.id!==job.id || spec.teamId!==job.teamId || spec.siteId!==job.siteId || spec.source!=='plausible-csv')throw new HttpError(422,'Import ownership mismatch');
  const digest=await sourceDigest(path);
  if(digest.sha256!==manifest.sha256 || digest.bytes!==manifest.bytes)throw new HttpError(422,'Import upload checksum mismatch');
  return {spec,sources:[{path,filename:manifest.filename}]};
}
