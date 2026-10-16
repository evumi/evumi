import {apiSpecification} from '@evumi/shared';
import pkg from '../package.json';
const spec=apiSpecification(pkg.version);
// The runtime uses a relative server URL. The standalone reference needs an explicit example origin.
spec.servers=[{url:'https://evumi.bunship.site'}];
const text=JSON.stringify(spec,null,2)+'\n',file=Bun.file(new URL('../docs-site/api-reference/openapi.json',import.meta.url));
if(process.argv.includes('--check')){
 if(!await file.exists()||await file.text()!==text)throw new Error('OpenAPI is stale. Run bun run docs:sync.');
 console.log('OpenAPI matches the runtime specification.');
}else{await Bun.write(file,text);console.log('Generated docs-site/api-reference/openapi.json');}
