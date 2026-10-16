import {useMemo} from 'react';
import {createAvatar} from '@oreo-design/avatar';
import {defaultUserAvatar,parseUserAvatar} from '@evumi/shared';
export function UserAvatar({user,size=32}:{user:{id:string;image?:string|null};size?:number}) {
  const src=useMemo(()=>createAvatar({...parseUserAvatar(user.image)||defaultUserAvatar(user.id),size:64,drift:8}).toDataUri(),[user.id,user.image]);
  return <img src={src} alt="" width={size} height={size} draggable={false} className="shrink-0 select-none rounded-full" style={{width:size,height:size}}/>;
}
