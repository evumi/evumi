import {createFileRoute,notFound,redirect} from '@tanstack/react-router';
import {findDoc} from '../features/docs/content';
import {DocsPage} from '../features/docs/docs-page';
export const Route=createFileRoute('/docs/$')({beforeLoad:({params})=>{if(params._splat==='index')throw redirect({to:'/docs'});if(!findDoc(params._splat||''))throw notFound();},head:({params})=>({meta:[{title:`${findDoc(params._splat||'')?.title||'Not found'} · Evumi docs`}]}),component:()=>{const {_splat}=Route.useParams();return <DocsPage key={_splat} slug={_splat!}/>;}});
