import { createFileRoute } from '@tanstack/react-router';
import { AuthGate } from '../components/app-frame';
import { InvitationPage } from '../features/account/team-invitations';
export const Route=createFileRoute('/invitations/$invitationId')({component:()=>{const {invitationId}=Route.useParams();return <AuthGate>{me=><InvitationPage me={me} id={invitationId}/>}</AuthGate>;}});
