import {createFileRoute,notFound} from '@tanstack/react-router';
import {AuthGate} from '../components/app-frame';
import {AdminSettingsPage} from '../features/account/admin-settings';
export const Route=createFileRoute('/settings/admin/$section')({beforeLoad:({params})=>{if(!['teams','sites','email'].includes(params.section))throw notFound();},component:()=>{const {section}=Route.useParams();return <AuthGate>{me=><AdminSettingsPage me={me} kind={section as 'teams'|'sites'|'email'}/>}</AuthGate>;}});
