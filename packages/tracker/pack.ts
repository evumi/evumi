import {join} from 'node:path';
import {mkdir} from 'node:fs/promises';
import metadata from './package.json';

const destination=join(import.meta.dir,'../tracker-assets/public');
await mkdir(destination,{recursive:true});
const proc=Bun.spawn(['bun','pm','pack','--ignore-scripts','--filename',join(destination,`evumi-tracker-${metadata.version}.tgz`)],{cwd:import.meta.dir,stdout:'inherit',stderr:'inherit'});
if(await proc.exited)throw new Error('Tracker package archive failed');
