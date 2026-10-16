import { getLocale, setLocale, type Locale } from '@evumi/i18n';
import * as m from '@evumi/i18n/messages';
import { Check, Languages, Globe } from 'lucide-react';
import { Button } from '@evumi/ui/components/button';
import { DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuItem, DropdownMenuSub, DropdownMenuSubTrigger, DropdownMenuSubContent } from '@evumi/ui/components/dropdown-menu';
function LanguageItems() {
  return (['zh-CN','en'] as const).map(locale => <DropdownMenuItem key={locale} className="evumi-menu-row" role="menuitemradio" aria-checked={getLocale()===locale} data-current={getLocale()===locale} onSelect={()=>{if(locale!==getLocale())void setLocale(locale as Locale);}}>
    <Globe className="size-4"/><span lang={locale}>{locale==='en'?'English':'简体中文'}</span>{getLocale()===locale?<Check className="text-primary"/>:<span/>}
  </DropdownMenuItem>);
}
export function LanguageSubmenu() {
  return <DropdownMenuSub><DropdownMenuSubTrigger className="evumi-menu-row"><Languages className="size-4 text-muted-foreground"/><span>{m.language()}</span></DropdownMenuSubTrigger><DropdownMenuSubContent className="w-44"><LanguageItems/></DropdownMenuSubContent></DropdownMenuSub>;
}
export function LanguageSwitcher() {
  return <DropdownMenu><DropdownMenuTrigger asChild><Button variant="ghost" size="sm" aria-label={m.language()} className="gap-2"><Languages className="size-4"/><span>{getLocale()==='en'?'EN':'中文'}</span></Button></DropdownMenuTrigger><DropdownMenuContent align="end" className="w-44"><LanguageItems/></DropdownMenuContent></DropdownMenu>;
}
