import {createFileRoute,Outlet} from '@tanstack/react-router';
import {validateTableSearch} from '../lib/table-query';
export const Route=createFileRoute('/settings/admin')({validateSearch:validateTableSearch,component:Outlet});
