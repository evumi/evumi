import { Elysia } from 'elysia';
import { instanceReport, adminEmailLimitSettings, saveEmailLimitSettings } from '@evumi/db';
import type { ServerServices } from '../services';
import { authPlugin } from '../plugins/auth';
export function adminModule({db,auth}:ServerServices) {
  return new Elysia({name:'evumi-admin',prefix:'/admin',aot:false})
    .use(authPlugin(auth)).guard({auth:true})
    .get('/email',({user})=>adminEmailLimitSettings(db,user.id))
    .put('/email',({user,body})=>saveEmailLimitSettings(db,user.id,body))
    .get('/overview',({user,query})=>instanceReport(db,user.id,query));
}
