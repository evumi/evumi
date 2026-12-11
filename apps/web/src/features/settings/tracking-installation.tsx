import * as m from "@evumi/i18n/messages";
import { copyText } from "../../lib/feedback";
import {useEffect,useRef,useState} from 'react';
import {useQuery} from '@tanstack/react-query';
import {Atom,Braces,Check,ChevronRight,Code2,Copy,Download,Globe,Layers,LoaderCircle,Monitor,Network,RefreshCw,Smartphone} from 'lucide-react';
import {Button} from '@evumi/ui/components/button';
import {Dialog,DialogContent,DialogDescription,DialogHeader,DialogTitle} from '@evumi/ui/components/dialog';
import {Select,SelectContent,SelectItem,SelectTrigger,SelectValue} from '@evumi/ui/components/select';
import {Tabs,TabsList,TabsTrigger} from '@evumi/ui/components/tabs';
import {Label} from '@evumi/ui/components/label';
import type {Site,SiteSummary} from '@evumi/shared';
import {api} from '../../lib/api';
import {sdkFilename,trackingGuide,type Framework} from './tracking-guide';

const frameworks=[
 {id:'html',name:'HTML / Script',icon:Code2,get description() { return m.add_an_html_script_97f9b2(); }},
 {id:'javascript',name:'JavaScript',icon:Braces,get description() { return m.browser_sdk_365e97(); }},
 {id:'react',name:'React',icon:Atom,get description() { return m.custom_router_integration_8bc588(); }},
 {id:'nextjs',name:'Next.js',icon:Layers,description:'App / Pages Router'},
 {id:'tanstack',name:'TanStack',icon:Network,description:'Router / Start'},
 {id:'vue',name:'Vue',icon:Layers,description:'Vue 3 / Vue Router'},
 {id:'electron',name:'Electron',icon:Monitor,get description() { return m.desktop_apps_hash_routes_d8ee25(); }},
 {id:'react-native',name:'React Native',icon:Smartphone,get description() { return m.mobile_sdk_framework_desc(); }},
 {id:'rest',name:'HTTP API',icon:Globe,get description() { return m.plausible_event_protocol_07228b(); }},
 {id:'plausible',get name() { return m.existing_plausible_setup_7d300a(); },icon:Code2,get description() { return m.keep_existing_event_calls_3e10c2(); }},
] as const;

function CodeBlock({code,label}:{code:string;label:string}){
 const [copied,setCopied]=useState(false),[error,setError]=useState('');
 useEffect(()=>{setCopied(false);setError('');},[code]);
 return <div className="min-w-0">
  <div className="overflow-hidden rounded-md bg-muted/60">
   <div className="flex items-center justify-between gap-3 border-b border-border px-3 py-2"><span className="min-w-0 truncate font-mono text-xs text-muted-foreground">{label}</span><Button size="32" variant="ghost" aria-label={m.copy_value_5047af({p0: label})} iconLeft={copied?<Check/>:<Copy/>} onClick={async()=>{try{await copyText(code);setCopied(true);setError('');}catch{setError(m.copy_failed_select_the_code_b85600());}}}>{copied?m.copied_8f6f8d():m.copy_63d90d()}</Button></div>
   <pre tabIndex={0} aria-label={label} className="max-w-full overflow-x-auto p-4 text-xs leading-6 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"><code>{code}</code></pre>
  </div>
  {error&&<p role="alert" className="mt-2 text-xs text-destructive">{error}</p>}
 </div>;
}

export function TrackingInstallation({site,features,origin,visitorIdentity="cookieless"}:{site:Site;features:string[];origin:string;visitorIdentity?:"cookieless"|"browser"}){
 const [framework,setFramework]=useState<Framework|null>(null),[manager,setManager]=useState('npm'),[nextRouter,setNextRouter]=useState<'app'|'pages'>('app');
 const trigger=useRef<HTMLButtonElement|null>(null);
 const summary=useQuery({queryKey:['site-summary',site.teamId,site.id],queryFn:()=>api<SiteSummary>(`/api/sites/${site.id}/summary`)});
 const selected=frameworks.find(f=>f.id===framework),usesPackage=framework!==null&&!['html','rest','plausible'].includes(framework);
 const script=trackingGuide('html',{domain:site.domain,features,origin})[0]!.code;
 const steps=framework?trackingGuide(framework,{domain:site.domain,features,origin,packageManager:manager,nextRouter,visitorIdentity}):[];
 return <div className="space-y-6">
  <div className="flex flex-wrap items-center justify-between gap-3">
   <p role="status" className={`flex min-w-0 items-center gap-2 text-sm ${summary.error?'text-destructive':'text-muted-foreground'}`}>
    {summary.isFetching?<LoaderCircle className="size-4 shrink-0 animate-spin"/>:<span className={`size-2 shrink-0 rounded-full ${summary.error?'bg-destructive':summary.data?.visitors?'bg-success':'bg-muted-foreground'}`}/>}
    {summary.isPending?m.checking_incoming_data_5387b7():summary.error?m.could_not_check_incoming_data_6ea51d():summary.data?.visitors?m.traffic_received_in_the_last_dad968():m.no_traffic_received_in_the_5b920b()}
   </p>
   <Button size="32" variant="ghost" iconLeft={<RefreshCw/>} disabled={summary.isFetching} onClick={()=>{void summary.refetch();}}>{m.check_incoming_data_76dd3b()}</Button>
  </div>
  <CodeBlock code={script} label="HTML / Script"/>
  <div>
   <h3 className="text-sm font-medium">{m.choose_an_integration_14b91c()}</h3><p className="mt-1.5 text-xs leading-5 text-muted-foreground">{m.view_framework_instructions_for({ domain: site.domain })}</p>
   <div className="mt-4 grid grid-cols-1 gap-3 min-[480px]:grid-cols-2">{frameworks.map(({id,name,icon:Icon,description})=><Button key={id} variant="outline" className="h-auto min-h-14 w-full justify-start gap-3 whitespace-normal px-4 py-3 text-left" aria-label={m.value_integration_guide_db3007({p0: name})} onClick={event=>{trigger.current=event.currentTarget;setFramework(id);}}><Icon className="size-5 shrink-0 text-muted-foreground"/><span className="min-w-0 flex-1"><span className="block text-sm font-medium">{name}</span><span className="mt-0.5 block text-xs font-normal text-muted-foreground">{description}</span></span><ChevronRight className="size-4 text-muted-foreground"/></Button>)}</div>
  </div>
  <p className="text-xs leading-6 text-muted-foreground">{m.after_installation_visit_your_site_645bcc()}</p>
  <Dialog open={framework!==null} onOpenChange={open=>{if(!open)setFramework(null);}}><DialogContent className="left-auto right-3 top-3 flex h-[calc(100dvh-1.5rem)] max-h-[calc(100dvh-1.5rem)] w-[calc(100%-1.5rem)] max-w-xl translate-x-0 translate-y-0 flex-col gap-0 overflow-hidden p-0 sm:max-w-xl" onCloseAutoFocus={event=>{event.preventDefault();trigger.current?.focus({preventScroll:true});}}>
   <DialogHeader className="shrink-0 border-b border-border px-5 py-5 sm:px-6"><DialogTitle>{selected?.name} {m.integration_guide_c99aba()}</DialogTitle><DialogDescription className="break-all leading-5">{site.domain}</DialogDescription></DialogHeader>
   <div className="min-h-0 flex-1 space-y-7 overflow-y-auto px-5 py-6 sm:px-6">
    {usesPackage&&<div className="space-y-3"><div className="flex flex-wrap items-center justify-between gap-3"><Label htmlFor="sdk-package-manager">{m.package_manager_3d721e()}</Label><Select value={manager} onValueChange={setManager}><SelectTrigger id="sdk-package-manager" className="w-28"><SelectValue/></SelectTrigger><SelectContent>{['npm','pnpm','yarn','bun'].map(m=><SelectItem key={m} value={m}>{m}</SelectItem>)}</SelectContent></Select></div><p className="text-xs leading-5 text-muted-foreground">{m.the_sdk_is_distributed_by_77c3fd()}</p><Button asChild variant="outline" size="32" iconLeft={<Download/>}><a href={`/sdk/${sdkFilename}`} download={sdkFilename}>{m.download_sdk_package_d14308()}</a></Button></div>}
    {framework==='nextjs'&&<Tabs value={nextRouter} onValueChange={v=>setNextRouter(v as 'app'|'pages')}><TabsList className="h-auto w-full"><TabsTrigger className="min-h-11" value="app">App Router</TabsTrigger><TabsTrigger className="min-h-11" value="pages">Pages Router</TabsTrigger></TabsList></Tabs>}
    {steps.map((step,i)=><section key={`${framework}-${nextRouter}-${i}`} className="min-w-0 space-y-3"><h3 className="text-sm font-medium">{i+1}. {step.title}</h3>{step.description&&<p className="text-xs leading-6 text-muted-foreground">{step.description}</p>}<CodeBlock code={step.code} label={step.filename||step.title}/></section>)}
    {usesPackage&&<div className="space-y-2 border-t border-border pt-5"><h3 className="text-sm font-medium">{m.group_dynamic_routes_71ff01()}</h3><p className="text-xs leading-6 text-muted-foreground">{framework==='react-native'?m.mobile_sdk_guide_routes_note():<>{framework==='electron'?m.projects_123_and_projects_456_fb38f8():m.products_123_and_products_456_30a3fb()}{m.while_individual_visits_still_count_f746a3()}</>}</p><p className="text-xs leading-6 text-muted-foreground">{framework==='react-native'?m.mobile_sdk_guide_identity_note():m.the_sdk_stores_no_visitor_e69a5c()}</p></div>}
   </div>
  </DialogContent></Dialog>
 </div>;
}
