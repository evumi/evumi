import { createFileRoute, Outlet } from '@tanstack/react-router';
import { noIndexHead } from '../lib/route-meta';
export const Route=createFileRoute('/teams/$teamId/settings')({head:noIndexHead,component:Outlet});
