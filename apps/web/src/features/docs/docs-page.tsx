import {useMemo,useState,type ReactElement} from 'react';
import {Link} from '@tanstack/react-router';
import {getLocale} from '@evumi/i18n';
import * as m from '@evumi/i18n/messages';
import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import {ArrowLeft,ArrowRight,BookOpen,Check,ChevronDown,Copy,Search} from 'lucide-react';
import {Button} from '@evumi/ui/components/button';
import {Input} from '@evumi/ui/components/input';
import {EvumiBrand} from '../../components/evumi-brand';
import {ThemeSwitcher} from '../../components/theme-menu';
import {copyText} from '../../lib/feedback';
import {docs,findDoc,docHeadingId} from './content';
function CodeBlock({children}:{children:React.ReactNode}) {
 const [copied,setCopied]=useState(false),text=String((children as ReactElement<{children:string}>)?.props?.children||'');
 return <div className="docs-code"><Button type="button" size="sm" variant="ghost" className="docs-code-copy" aria-label="Copy code" onClick={async()=>{try{await copyText(text,"Copied","Copy failed. Select and copy the code manually.");setCopied(true);}catch{setCopied(false);}}}>{copied?<Check className="size-4"/>:<Copy className="size-4"/>}{copied?'Copied':'Copy'}</Button><pre>{children}</pre></div>;
}
function DocLink({href,children}:{href?:string;children?:React.ReactNode}) {
 if (!href) return <a>{children}</a>;
 const hashIdx = href.indexOf('#');
 const rawPath = hashIdx >= 0 ? href.slice(0, hashIdx) : href;
 const hash = hashIdx >= 0 ? href.slice(hashIdx + 1) : undefined;
 const normalized = rawPath.replace(/\/+$/, '');
 if (normalized === '/docs') {
  return <Link to="/docs" hash={hash}>{children}</Link>;
 }
 if (normalized.startsWith('/docs/')) {
  const splat = normalized.slice(6);
  if (findDoc(splat)) return <Link to="/docs/$" params={{_splat:splat}} hash={hash}>{children}</Link>;
 }
 if (normalized.startsWith('/guides/') || normalized.startsWith('/api/')) {
  const splat = normalized.slice(1);
  if (findDoc(splat)) return <Link to="/docs/$" params={{_splat:splat}} hash={hash}>{children}</Link>;
 }
 return <a href={href} {...(href.startsWith('https://')?{target:'_blank',rel:'noopener noreferrer'}:{})}>{children}</a>;
}
export function DocsPage({slug}:{slug:string}) {
 const page=findDoc(slug)!,[search,setSearch]=useState(''),[open,setOpen]=useState(false),index=docs.indexOf(page);
 const {visible,groups}=useMemo(()=>{
  const needle=search.toLowerCase();
  const list=needle?docs.filter(doc=>(doc.title+' '+doc.description+' '+doc.body).toLowerCase().includes(needle)):docs;
  return {visible:list,groups:[...new Set(list.map(doc=>doc.group))]};
 },[search]);
 const headings=useMemo(()=>page.body.split('\n').filter(line=>line.startsWith('## ')).map(line=>line.slice(3)),[page.body]);
 return <div lang="en" className="docs-shell">
  <a href="#main" lang={getLocale()} className="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-50 focus:inline-flex focus:min-h-11 focus:items-center focus:rounded-md focus:border focus:border-border focus:bg-background focus:px-4 focus:py-2 focus:text-sm focus:font-medium focus:text-foreground focus:outline-2 focus:outline-ring">{m.skip_to_main_content()}</a>
  <header className="docs-header"><Link to="/docs" aria-label="Evumi documentation"><EvumiBrand/></Link><span className="text-sm text-muted-foreground">Documentation</span><div className="ml-auto flex items-center gap-2"><ThemeSwitcher english/><Button asChild variant="outline" size="sm"><Link to="/sites">Dashboard<ArrowRight className="size-4"/></Link></Button></div></header>
  <div className="docs-layout"><aside className="docs-sidebar"><Button variant="ghost" className="docs-mobile-toggle" aria-expanded={open} aria-controls="docs-navigation" onClick={()=>setOpen(!open)}><BookOpen className="size-4"/>Browse documentation<ChevronDown className="ml-auto size-4"/></Button><div id="docs-navigation" className={open?'docs-navigation is-open':'docs-navigation'}>
    <div className="relative mb-6"><Search className="pointer-events-none absolute left-3 top-3 size-4 text-muted-foreground"/><Input type="search" className="pl-9" aria-label="Search documentation" placeholder="Search documentation…" value={search} onChange={e=>setSearch(e.target.value)}/></div>
    <nav aria-label="Documentation">{groups.map(group=><div className="mb-6" key={group}><p className="mb-2 px-3 text-xs font-medium text-muted-foreground">{group}</p>{visible.filter(doc=>doc.group===group).map(doc=><Link key={doc.slug} to={doc.slug==='index'?'/docs':'/docs/$'} params={doc.slug==='index'?{}:{_splat:doc.slug}} className="docs-nav-link" activeOptions={{exact:true}} aria-current={doc.slug===slug?'page':undefined} onClick={()=>setOpen(false)}>{doc.title}</Link>)}</div>)}{!visible.length&&<p className="px-3 text-sm text-muted-foreground">No matching pages.</p>}</nav>
   </div></aside>
   <main id="main" tabIndex={-1} className="docs-main focus:outline-none"><div className="mb-8"><p className="mb-3 text-sm font-medium text-primary">{page.group}</p><h1 className="text-3xl font-semibold tracking-tight">{page.title}</h1><p className="mt-4 break-words text-base leading-7 text-muted-foreground">{page.description}</p></div>
    <article className="docs-prose"><Markdown remarkPlugins={[remarkGfm]} components={{pre:({children})=><CodeBlock>{children}</CodeBlock>,table:({children})=><div className="docs-table-scroll"><table>{children}</table></div>,h2:({children})=><h2 id={docHeadingId(String(children))}>{children}</h2>,a:({href,children})=><DocLink href={href}>{children}</DocLink>,img:({src,alt})=><span className="docs-figure"><img src={src} alt={alt||''} loading="lazy" className="docs-image"/>{alt?<span className="docs-figcaption">{alt}</span>:null}</span>}}>{page.body}</Markdown></article>
    <div className="mt-12 flex justify-between gap-6 border-t border-border pt-6">{index>0?<Link className="inline-flex items-center gap-2 text-sm text-muted-foreground hover:text-primary" to={docs[index-1]!.slug==='index'?'/docs':'/docs/$'} params={docs[index-1]!.slug==='index'?{}:{_splat:docs[index-1]!.slug}}><ArrowLeft className="size-4 shrink-0"/>{docs[index-1]!.title}</Link>:<span/>}{index<docs.length-1&&<Link className="inline-flex items-center gap-2 text-right text-sm text-muted-foreground hover:text-primary" to="/docs/$" params={{_splat:docs[index+1]!.slug}}>{docs[index+1]!.title}<ArrowRight className="size-4 shrink-0"/></Link>}</div>
   </main><aside className="docs-toc"><p className="mb-4 text-xs font-medium text-muted-foreground">On this page</p>{headings.map(heading=><a key={heading} href={'#'+docHeadingId(heading)}>{heading}</a>)}<a className="mt-6" href="/api/openapi.json" download="evumi-openapi.json">Download OpenAPI ↗</a></aside>
  </div>
 </div>;
}
