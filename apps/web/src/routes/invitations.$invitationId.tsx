import { createFileRoute } from '@tanstack/react-router';
import { AuthGate } from '../components/app-frame';
import { InvitationPage } from '../features/account/invitation-page';
import { noIndexHead } from '../lib/route-meta';
export const Route=createFileRoute('/invitations/$invitationId')({head:noIndexHead,component:()=>{const {invitationId}=Route.useParams();return <AuthGate>{me=><InvitationPage me={me} id={invitationId}/>}</AuthGate>;}});
