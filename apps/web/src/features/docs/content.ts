import {apiSpecification} from '@evumi/shared';
import metadata from '../../../../../package.json';
import navigation from '../../../../../docs-site/docs.json';
export type DocPage={slug:string;title:string;description:string;body:string;group:string};
const sources=import.meta.glob('../../../../../docs-site/**/*.mdx',{query:'?raw',import:'default',eager:true}) as Record<string,string>;
const markdownPages=new Map<string,DocPage>();
for(const [file,source] of Object.entries(sources)) {
 const slug=file.split('/docs-site/')[1]!.replace(/\.mdx$/,''),match=source.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n/);
 const field=(name:string)=>match?.[1]?.match(new RegExp(`^${name}: "(.*)"$`,'m'))?.[1]||'';
 markdownPages.set(slug,{slug,title:field('title'),description:field('description'),body:source.slice(match?.[0].length||0),group:''});
}
export const docs:DocPage[]=[];
for(const tab of navigation.navigation.tabs)for(const group of tab.groups||[])for(const slug of group.pages){const page=markdownPages.get(slug);if(!page)throw new Error(`Missing documentation: ${slug}`);docs.push({...page,group:group.group});}
const spec=apiSpecification(metadata.version);
const fence=(value:unknown)=>'```json\n'+JSON.stringify(value,null,2)+'\n```';
function schemaBody(schema:any):string {
 if(schema?.$ref?.startsWith('#/components/schemas/'))return schemaBody((spec.components.schemas as Record<string,unknown>)[schema.$ref.split('/').pop()!]);
 return fence(schema);
}
for(const [path,methods] of Object.entries(spec.paths))for(const [method,operation] of Object.entries(methods) as [string,any][]){
 const request=operation.requestBody?.content?.['application/json'];
 const dashboardSession=operation.security?.some((entry:Record<string,unknown>)=>'dashboardSession' in entry);
 const authentication=dashboardSession
   ? 'Uses your existing dashboard session. Anonymous access is available only for public sites and enabled sections. Stats/Sites API keys and MCP OAuth tokens cannot authenticate this route. [Read the dashboard API guide](/guides/dashboard-api).'
   : 'Send `Authorization: Bearer $EVUMI_API_KEY` from your server. [Read the permission and rate-limit guide](/guides/authentication).';
 const body=[`**${method.toUpperCase()}** \`${path}\``,operation.description,'## Authentication',authentication];
 if(operation.parameters?.length){body.push('## Parameters',['| Name | In | Required | Description |','| --- | --- | --- | --- |',...operation.parameters.map((p:any)=>`| \`${p.name}\` | ${p.in} | ${p.required?'Yes':'No'} | ${p.description||p.schema?.type||''} |`)].join('\n'));}
 if(request){body.push('## Request body',schemaBody(request.schema));for(const example of Object.values(request.examples||{}) as any[])body.push(`### ${example.summary}`,fence(example.value));}
 body.push('## Responses',['| Status | Meaning |','| --- | --- |',...Object.entries(operation.responses).map(([status,response]:[string,any])=>`| ${status} | ${response.description} |`)].join('\n'));
 const success=operation.responses['200']?.content?.['application/json'];if(success?.example)body.push('### Example response',fence(success.example));if(success?.schema)body.push('### Response schema',schemaBody(success.schema));
 docs.push({slug:`api/${operation.operationId}`,title:operation.summary,description:`${method.toUpperCase()} ${path}`,body:body.join('\n\n'),group:operation.tags[0]+' API'});
}
export function findDoc(slug:string){return docs.find(doc=>doc.slug===slug);}
export const docHeadingId=(text:string)=>text.toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-|-$/g,'');
