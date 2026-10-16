import { localizeError } from "@evumi/i18n";
import * as m from "@evumi/i18n/messages";
import type { ReactNode } from 'react';
import { LoaderCircle } from 'lucide-react';
import { Button } from '@evumi/ui/components/button';

export function unwrap<T>(result: { data: T; error: { message?: string } | null }): NonNullable<T> {
  if (result.error) throw new Error(localizeError(result.error.message || m.operation_failed_please_try_again_e113c7()));
  return result.data as NonNullable<T>;
}
export function message(error: unknown) { return error instanceof Error ? localizeError(error.message) : m.operation_failed_please_try_again_e113c7(); }
export function SettingsSection({id,title,description,children}:{id?:string;title:string;description?:string;children:ReactNode}) {
  return <section id={id} className="scroll-mt-6 rounded-md bg-card p-5 sm:p-7"><div className="mb-6 border-b border-border pb-5"><h2 className="text-base font-semibold">{title}</h2>{description&&<p className="mt-2 text-sm leading-6 text-muted-foreground">{description}</p>}</div>{children}</section>;
}
export function Feedback({error,success}:{error?:string;success?:string}) {
  return <>{error&&<p role="alert" className="text-sm text-destructive">{error}</p>}{success&&<p role="status" className="text-sm text-success">{success}</p>}</>;
}
export function SaveButton({pending,children,disabled=false}:{pending:boolean;children:ReactNode;disabled?:boolean}) {
  return <Button type="submit" disabled={pending||disabled} aria-busy={pending} iconLeft={pending?<LoaderCircle className="animate-spin"/>:undefined}>{children}</Button>;
}
