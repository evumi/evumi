import {createFileRoute} from '@tanstack/react-router';
import {DocsPage} from '../features/docs/docs-page';
export const Route=createFileRoute('/docs/')({head:()=>({meta:[{title:'Evumi documentation'}]}),component:()=> <DocsPage slug="index"/>});
