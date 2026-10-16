import { createFileRoute } from '@tanstack/react-router';
import { AuthGate } from '../components/app-frame';
import { ProfileSettingsPage } from '../features/account/profile-settings';
export const Route=createFileRoute('/settings/profile')({validateSearch:(search:Record<string,unknown>):{team?:string}=>({team:typeof search.team==='string'?search.team:undefined}),component:()=>{const {team}=Route.useSearch();return <AuthGate>{me=><ProfileSettingsPage me={me} teamId={team} section="profile"/>}</AuthGate>;}});
