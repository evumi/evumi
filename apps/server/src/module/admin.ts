import { Elysia } from 'elysia';
import { instanceReport, adminEmailLimitSettings, saveEmailLimitSettings } from '@evumi/db';
import type { ServerServices } from '../services';
import { authPlugin } from '../plugins/auth';
import { parseJsonBody } from '../middleware/json-body';
export function adminModule({db,auth}:ServerServices) {
  return new Elysia({name:'evumi-admin',prefix:'/admin',aot:false})
    .use(authPlugin(auth)).guard({auth:true})
    .onParse(parseJsonBody)
    .get('/email',({user})=>adminEmailLimitSettings(db,user.id))
    .put('/email',({user,body})=>saveEmailLimitSettings(db,user.id,body))
    .get('/overview',({user,query})=>instanceReport(db,user.id,query));
}
