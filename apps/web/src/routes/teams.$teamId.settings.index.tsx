import { createFileRoute } from '@tanstack/react-router';
import { AuthGate } from '../components/app-frame';
import { TeamSettingsPage } from '../features/account/team-settings';
export const Route=createFileRoute('/teams/$teamId/settings/')({component:()=>{const {teamId}=Route.useParams();return <AuthGate>{me=><TeamSettingsPage me={me} teamId={teamId}/>}</AuthGate>;}});
