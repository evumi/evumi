import { goalPathRegex, type GoalDefinition } from '@evumi/shared';
import type { DuckDBValue } from '@duckdb/node-api';
export function goalSQL(g:GoalDefinition):{sql:string;values:DuckDBValue[]} {
  const scroll=g.scrollThreshold!==undefined;
  const conditions=['e.name=?'],values:DuckDBValue[]=[g.kind==='event'?g.value:scroll?'engagement':'pageview'];
  if(g.kind==='page') { conditions.push(g.value.includes('*')?'regexp_matches(e.pathname,?)':'e.pathname=?');values.push(g.value.includes('*')?goalPathRegex(g.value):g.value); }
  if(scroll) { conditions.push('e.scroll_depth BETWEEN ? AND 100');values.push(g.scrollThreshold!); }
  for(const [k,v] of Object.entries(g.customProps||{})) { conditions.push('json_extract_string(e.props,?)=?');values.push('/'+k.replaceAll('~','~0').replaceAll('/','~1'),v); }
  return {sql:conditions.join(' AND '),values};
}
export function goalJSON(goals:GoalDefinition[]) {
 return JSON.stringify(goals.map(g=>({id:g.id,event:g.kind==='event'?g.value:g.scrollThreshold===undefined?'pageview':'engagement',path:g.kind==='page'?g.value:null,pattern:g.kind==='page'&&g.value.includes('*')?goalPathRegex(g.value):null,threshold:g.scrollThreshold??null,props:g.customProps||{}})));
}
