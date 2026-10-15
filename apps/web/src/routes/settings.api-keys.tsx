import { createFileRoute } from '@tanstack/react-router';
import { AuthGate } from '../components/app-frame';
import { ApiKeysPage } from '../features/account/api-keys';
export const Route=createFileRoute('/settings/api-keys')({
  validateSearch:(search:Record<string,unknown>):{team?:string}=>({team:typeof search.team==='string'?search.team:undefined}),
  component:()=>{const {team}=Route.useSearch(),navigate=Route.useNavigate();return <AuthGate>{me=><ApiKeysPage me={me} teamId={team} onTeamChange={team=>{void navigate({search:{team}});}}/>}</AuthGate>;},
});
