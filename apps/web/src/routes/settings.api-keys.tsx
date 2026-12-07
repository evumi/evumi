import { createFileRoute } from '@tanstack/react-router';
import { AuthGate } from '../components/app-frame';
import { ApiKeysPage } from '../features/account/api-keys';
import { noIndexHead } from '../lib/route-meta';
export const Route=createFileRoute('/settings/api-keys')({
  head: noIndexHead,
  validateSearch:(search:Record<string,unknown>):{team?:string}=>({team:typeof search.team==='string'?search.team:undefined}),
  component:()=>{const {team}=Route.useSearch();return <AuthGate>{me=><ApiKeysPage me={me} teamId={team}/>}</AuthGate>;},
});
