import {validateNotificationSearch} from "../lib/notification-query";
import { createFileRoute, notFound } from '@tanstack/react-router';
import { AuthGate } from '../components/app-frame';
import { TeamSettingsPage, type TeamSettingsSection } from '../features/account/team-settings';
export const Route=createFileRoute('/teams/$teamId/settings/$section')({validateSearch:validateNotificationSearch,beforeLoad:({params})=>{if(!['members','integrations','notifications','agents'].includes(params.section))throw notFound();},component:()=>{const {teamId,section}=Route.useParams();return <AuthGate>{me=><TeamSettingsPage me={me} teamId={teamId} section={section as TeamSettingsSection}/>}</AuthGate>;}});
