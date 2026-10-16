import {Button} from '@evumi/ui/components/button';
import {ChevronLeft,ChevronRight} from 'lucide-react';
import {useDataTableTranslations} from './provider';
export function DataTablePagination({page,pageSize,total,onPageChange,pending=false}:{page:number;pageSize:number;total:number;onPageChange:(page:number)=>void;pending?:boolean}) {
 const t=useDataTableTranslations('pagination'),pages=Math.max(1,Math.ceil(total/pageSize));
 if(pages===1&&page===1)return null;
 return <nav aria-label={t('page',{page,total:pages})} className="flex items-center gap-2"><span className="mr-2 text-xs text-muted-foreground">{t('page',{page,total:pages})}</span><Button type="button" variant="outline" size="icon" aria-label={t('goToPreviousPage')} disabled={page<=1||pending} onClick={()=>onPageChange(page-1)}><ChevronLeft className="size-4"/></Button><Button type="button" variant="outline" size="icon" aria-label={t('goToNextPage')} disabled={page>=pages||pending} onClick={()=>onPageChange(page+1)}><ChevronRight className="size-4"/></Button></nav>;
}
