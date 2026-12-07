import {createFileRoute,Outlet} from '@tanstack/react-router';
import {validateTableSearch} from '../lib/table-query';
import {noIndexHead} from '../lib/route-meta';
export const Route=createFileRoute('/settings/admin')({head:noIndexHead,validateSearch:validateTableSearch,component:Outlet});
