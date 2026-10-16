import * as m from "@evumi/i18n/messages";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@evumi/ui/components/select';
import type { TeamRole } from '@evumi/shared';
export const roleLabels:Record<TeamRole,string>={get owner() { return m.owner_43a7f4(); },get admin() { return m.administrator_e19796(); },get editor() { return m.editor_051836(); },get viewer() { return m.viewer_392a69(); },get guest() { return m.guest_role(); }};
export function RoleSelect({value,onChange,owner,disabled,id,className}:{value:string;onChange:(role:TeamRole)=>void;owner:boolean;disabled?:boolean;id?:string;className?:string}) {
  return <Select value={value} onValueChange={v=>onChange(v as TeamRole)} disabled={disabled}><SelectTrigger id={id} className={className || "w-32"} aria-label={m.member_role_5ec073()}><SelectValue/></SelectTrigger><SelectContent>{(Object.keys(roleLabels) as TeamRole[]).filter(role=>owner||role!=='owner').map(role=><SelectItem key={role} value={role}>{roleLabels[role]}</SelectItem>)}</SelectContent></Select>;
}
