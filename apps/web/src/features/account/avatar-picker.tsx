import * as m from '@evumi/i18n/messages';
import {shapes,palettes} from '@oreo-design/avatar';
import {serializeUserAvatar,type UserAvatarConfig} from '@evumi/shared';
import {Shuffle} from 'lucide-react';
import {Button} from '@evumi/ui/components/button';
import {Label} from '@evumi/ui/components/label';
import {Select,SelectContent,SelectItem,SelectTrigger,SelectValue} from '@evumi/ui/components/select';
import {UserAvatar} from '../../components/user-avatar';
export function AvatarPicker({value,onChange,disabled}:{value:UserAvatarConfig;onChange:(value:UserAvatarConfig)=>void;disabled:boolean}) {
 return <fieldset disabled={disabled} className="min-w-0 space-y-4"><legend className="mb-3 text-sm font-medium">{m.avatar_label()}</legend>
  <div className="flex items-center gap-4"><UserAvatar user={{id:'preview',image:serializeUserAvatar(value)}} size={64}/><div><p className="text-sm text-muted-foreground">{m.avatar_description()}</p><Button type="button" size="sm" variant="ghost" className="mt-1" onClick={()=>onChange({...value,variantId:crypto.randomUUID()})}><Shuffle className="size-4"/>{m.avatar_shuffle()}</Button></div></div>
  <div className="grid grid-cols-3 gap-2 sm:grid-cols-6">{shapes.map(shape=><button key={shape.id} type="button" disabled={disabled} aria-pressed={value.shape===shape.id} className="avatar-choice flex flex-col items-center gap-2 rounded-md p-2 text-xs" onClick={()=>onChange({...value,shape:shape.id})}><UserAvatar user={{id:shape.id,image:serializeUserAvatar({...value,shape:shape.id})}} size={36}/>{shape.name}</button>)}</div>
  <div className="space-y-2"><Label htmlFor="avatar-palette">{m.avatar_palette()}</Label><Select disabled={disabled} value={value.palette} onValueChange={palette=>onChange({...value,palette:palette as UserAvatarConfig['palette']})}><SelectTrigger id="avatar-palette" className="w-full sm:w-60"><SelectValue/></SelectTrigger><SelectContent>{palettes.map(palette=><SelectItem key={palette.id} value={palette.id}>{palette.name}</SelectItem>)}</SelectContent></Select></div>
 </fieldset>;
}
