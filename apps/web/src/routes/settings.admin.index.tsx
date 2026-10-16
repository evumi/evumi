import {createFileRoute} from '@tanstack/react-router';
import {AuthGate} from '../components/app-frame';
import {AdminSettingsPage} from '../features/account/admin-settings';
export const Route=createFileRoute('/settings/admin/')({component:()=> <AuthGate>{me=><AdminSettingsPage me={me}/>}</AuthGate>});
