import { HttpError, object, string, type GoalDefinition, type FunnelStep } from './index';
import { validOptionalCurrency } from './revenue';

/** The same rule is stored, migrated, filtered and copied into a funnel. */
export function validGoal(raw: unknown): Omit<GoalDefinition, 'id'> {
  const g = object(raw);
  if (g.kind !== 'page' && g.kind !== 'event') throw new HttpError(400, 'Invalid goal type');
  const name = string(g.name, 'goal name'), value = string(g.value, 'goal value', 2000);
  if (g.kind === 'page' && !value.startsWith('/')) throw new HttpError(400, '页面路径必须以 / 开头');
  if (g.kind === 'event' && value === 'engagement') throw new HttpError(400, 'engagement 是保留事件，请使用滚动深度目标');
  const props = g.customProps === undefined ? {} : object(g.customProps), entries = Object.entries(props).sort(([a],[b]) => a < b ? -1 : a > b ? 1 : 0);
  if (entries.length > 3 || entries.some(([k,v]) => !k.length || k.length > 200 || typeof v !== 'string' || !v.length || v.length > 2000)) throw new HttpError(400, '最多设置 3 个属性条件，名称和值不能为空');
  if (g.kind !== 'event' && entries.length) throw new HttpError(400, '属性条件仅用于自定义事件目标');
  const scroll = g.scrollThreshold;
  if (scroll !== undefined && (g.kind !== 'page' || !Number.isInteger(scroll) || Number(scroll) < 0 || Number(scroll) > 100)) throw new HttpError(400, '滚动深度必须是 0–100 的整数，且仅用于页面目标');
  const currency = validOptionalCurrency(g.currency, 'goal currency');
  if (currency !== undefined && g.kind !== 'event') throw new HttpError(400, '收入币种仅用于自定义事件目标');
  return { name, kind:g.kind, value, ...(entries.length ? {customProps:Object.fromEntries(entries) as Record<string,string>} : {}), ...(scroll !== undefined ? {scrollThreshold:Number(scroll)} : {}), ...(currency !== undefined ? {currency} : {}) };
}
export function goalRule(goal: Pick<GoalDefinition, 'customProps' | 'scrollThreshold' | 'currency'>) {
  return { ...(goal.customProps && Object.keys(goal.customProps).length ? {customProps:Object.fromEntries(Object.entries(goal.customProps).sort(([a],[b]) => a < b ? -1 : a > b ? 1 : 0))} : {}), ...(goal.scrollThreshold !== undefined ? {scrollThreshold:goal.scrollThreshold} : {}), ...(goal.currency !== undefined ? {currency:goal.currency} : {}) };
}
export const goalSignature = (g: Omit<GoalDefinition,'id'>) => JSON.stringify([g.kind,g.value,goalRule(g)]);
// Plausible CE treats * and ** equally, including path separators. A | is an alternative only in a wildcard rule.
export function goalPathRegex(path:string) { return '^' + path.replace(/[.+?^${}()|[\]\\]/g,'\\$&').replaceAll('\\|','|').replace(/\*+/g,'.*') + '$'; }
/** Wildcard matching without a backtracking regular expression on user supplied paths. */
export function matchesGoalPath(path:string, pattern:string):boolean {
  if (!pattern.includes('*')) return path === pattern;
  const choices=pattern.split('|');
  return choices.some((part,index)=>{
    // Match the CE ^a|b$ anchoring as well as single, fully anchored patterns.
    const p=(index>0?'*':'')+part+(index<choices.length-1?'*':'');
    let i=0,j=0,star=-1,mark=0;
    while(i<path.length) {
      if(j<p.length && p[j]!=='*' && p[j]===path[i]) {i++;j++;}
      else if(p[j]==='*') {star=j++;mark=i;}
      else if(star!==-1 && path[mark] !== '\n') {j=star+1;i=++mark;}
      else return false;
    }
    while(p[j]==='*')j++;
    return j===p.length;
  });
}
export function goalToFunnelStep(g: GoalDefinition):FunnelStep {
  const entries=Object.entries(g.customProps||{});
  return {name:g.name,kind:g.kind,value:g.value,match:g.kind==='page'&&g.value.includes('*')?'glob':'exact',scrollThreshold:g.scrollThreshold,...(g.currency?{currency:g.currency}:{}),condition:entries.length?{group:'and',conditions:entries.map(([key,value])=>({key,operator:'eq',value}))}:undefined};
}
export function goalRuleLabel(g: Pick<GoalDefinition,'kind'|'value'|'customProps'|'scrollThreshold'|'currency'>) {
  return [g.scrollThreshold !== undefined ? `滚动 ≥ ${g.scrollThreshold}%` : g.kind === 'page' ? '页面访问' : '自定义事件', g.value, ...(g.currency ? [g.currency] : []), ...Object.entries(g.customProps||{}).map(([k,v])=>`${k} = ${v}`)].join(' · ');
}
