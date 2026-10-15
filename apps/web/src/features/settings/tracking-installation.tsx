import {useEffect,useRef,useState} from 'react';
import {useQuery} from '@tanstack/react-query';
import {Atom,Braces,Check,ChevronRight,Code2,Copy,Download,Globe,Layers,LoaderCircle,Monitor,Network,RefreshCw} from 'lucide-react';
import {Button} from '@evumi/ui/components/button';
import {Dialog,DialogContent,DialogDescription,DialogHeader,DialogTitle} from '@evumi/ui/components/dialog';
import {Select,SelectContent,SelectItem,SelectTrigger,SelectValue} from '@evumi/ui/components/select';
import {Tabs,TabsList,TabsTrigger} from '@evumi/ui/components/tabs';
import {Label} from '@evumi/ui/components/label';
import type {Site,SiteSummary} from '@evumi/shared';
import {api} from '../../lib/api';
import {sdkFilename,trackingGuide,type Framework} from './tracking-guide';

const frameworks=[
 {id:'html',name:'HTML / Script',icon:Code2,description:'直接添加脚本'},
 {id:'javascript',name:'JavaScript',icon:Braces,description:'通用浏览器 SDK'},
 {id:'react',name:'React',icon:Atom,description:'自定义路由接入'},
 {id:'nextjs',name:'Next.js',icon:Layers,description:'App / Pages Router'},
 {id:'tanstack',name:'TanStack',icon:Network,description:'Router / Start'},
 {id:'vue',name:'Vue',icon:Layers,description:'Vue 3 / Vue Router'},
 {id:'electron',name:'Electron',icon:Monitor,description:'桌面应用 / Hash 路由'},
 {id:'rest',name:'HTTP API',icon:Globe,description:'Plausible 事件协议'},
 {id:'plausible',name:'已有 Plausible',icon:Code2,description:'保留原来的事件调用'},
] as const;

function CodeBlock({code,label}:{code:string;label:string}){
 const [copied,setCopied]=useState(false),[error,setError]=useState('');
 useEffect(()=>{setCopied(false);setError('');},[code]);
 return <div className="min-w-0">
  <div className="overflow-hidden rounded-md bg-muted/60">
   <div className="flex items-center justify-between gap-3 border-b border-border px-3 py-2"><span className="min-w-0 truncate font-mono text-xs text-muted-foreground">{label}</span><Button size="32" variant="ghost" aria-label={`复制 ${label}`} iconLeft={copied?<Check/>:<Copy/>} onClick={async()=>{try{await navigator.clipboard.writeText(code);setCopied(true);setError('');}catch{setError('复制失败，请在代码块中选中并复制。');}}}>{copied?'已复制':'复制'}</Button></div>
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
    {summary.isPending?'正在检查数据接收状态':summary.error?'无法读取接收状态，请重试':summary.data?.visitors?'最近 24 小时已收到访问数据':'最近 24 小时尚未收到访问数据'}
   </p>
   <Button size="32" variant="ghost" iconLeft={<RefreshCw/>} disabled={summary.isFetching} onClick={()=>{void summary.refetch();}}>检查接收状态</Button>
  </div>
  <CodeBlock code={script} label="HTML / Script"/>
  <div>
   <h3 className="text-sm font-medium">选择接入方式</h3><p className="mt-1.5 text-xs leading-5 text-muted-foreground">查看对应框架的安装步骤，代码已填入 {site.domain}。</p>
   <div className="mt-4 grid grid-cols-1 gap-3 min-[480px]:grid-cols-2">{frameworks.map(({id,name,icon:Icon,description})=><Button key={id} variant="outline" className="h-auto min-h-14 w-full justify-start gap-3 whitespace-normal px-4 py-3 text-left" aria-label={`${name} 接入指南`} onClick={event=>{trigger.current=event.currentTarget;setFramework(id);}}><Icon className="size-5 shrink-0 text-muted-foreground"/><span className="min-w-0 flex-1"><span className="block text-sm font-medium">{name}</span><span className="mt-0.5 block text-xs font-normal text-muted-foreground">{description}</span></span><ChevronRight className="size-4 text-muted-foreground"/></Button>)}</div>
  </div>
  <p className="text-xs leading-6 text-muted-foreground">添加后访问你的网站，再检查接收状态。已有 Plausible 脚本和 SDK 选择一种接入方式，避免重复统计。</p>
  <Dialog open={framework!==null} onOpenChange={open=>{if(!open)setFramework(null);}}><DialogContent className="left-auto right-3 top-3 flex h-[calc(100dvh-1.5rem)] max-h-[calc(100dvh-1.5rem)] w-[calc(100%-1.5rem)] max-w-xl translate-x-0 translate-y-0 flex-col gap-0 overflow-hidden p-0 sm:max-w-xl" onCloseAutoFocus={event=>{event.preventDefault();trigger.current?.focus({preventScroll:true});}}>
   <DialogHeader className="shrink-0 border-b border-border px-5 py-5 sm:px-6"><DialogTitle>{selected?.name} 接入指南</DialogTitle><DialogDescription className="break-all leading-5">{site.domain}</DialogDescription></DialogHeader>
   <div className="min-h-0 flex-1 space-y-7 overflow-y-auto px-5 py-6 sm:px-6">
    {usesPackage&&<div className="space-y-3"><div className="flex flex-wrap items-center justify-between gap-3"><Label htmlFor="sdk-package-manager">包管理器</Label><Select value={manager} onValueChange={setManager}><SelectTrigger id="sdk-package-manager" className="w-28"><SelectValue/></SelectTrigger><SelectContent>{['npm','pnpm','yarn','bun'].map(m=><SelectItem key={m} value={m}>{m}</SelectItem>)}</SelectContent></Select></div><p className="text-xs leading-5 text-muted-foreground">当前 SDK 通过此 Evumi 实例分发，无需等待 npm 发布。</p><Button asChild variant="outline" size="32" iconLeft={<Download/>}><a href={`/sdk/${sdkFilename}`} download={sdkFilename}>下载 SDK 安装包</a></Button></div>}
    {framework==='nextjs'&&<Tabs value={nextRouter} onValueChange={v=>setNextRouter(v as 'app'|'pages')}><TabsList className="h-auto w-full"><TabsTrigger className="min-h-11" value="app">App Router</TabsTrigger><TabsTrigger className="min-h-11" value="pages">Pages Router</TabsTrigger></TabsList></Tabs>}
    {steps.map((step,i)=><section key={`${framework}-${nextRouter}-${i}`} className="min-w-0 space-y-3"><h3 className="text-sm font-medium">{i+1}. {step.title}</h3>{step.description&&<p className="text-xs leading-6 text-muted-foreground">{step.description}</p>}<CodeBlock code={step.code} label={step.filename||step.title}/></section>)}
    {usesPackage&&<div className="space-y-2 border-t border-border pt-5"><h3 className="text-sm font-medium">动态路由归并</h3><p className="text-xs leading-6 text-muted-foreground">{framework==='electron'?'/projects/123 和 /projects/456 会显示为 /projects/:id':'/products/123 和 /products/456 会显示为 /products/:id'}，实际访问仍分别计数。Next.js App Router 和普通 React 需要显式模板；Next.js Pages、TanStack 和 Vue Router 可读取已匹配的模板。</p><p className="text-xs leading-6 text-muted-foreground">SDK 默认不保存访客 ID；可在基本设置与 SDK 中同时开启第一方浏览器匿名 ID。不要把 Stats / Sites API 管理密钥放进前端代码。</p></div>}
   </div>
  </DialogContent></Dialog>
 </div>;
}
