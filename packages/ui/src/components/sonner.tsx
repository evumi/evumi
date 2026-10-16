'use client';
import * as m from '@evumi/i18n/messages';
import { Toaster as Sonner,toast } from 'sonner';
import { CheckCircle2, CircleAlert, Info, LoaderCircle } from 'lucide-react';
export {toast};
export function Toaster(){
 return <Sonner containerAriaLabel={m.notifications_label()} position="bottom-right" closeButton visibleToasts={3} duration={4000} offset={20} mobileOffset={16}
  icons={{success:<CheckCircle2 className="size-4 text-success"/>,error:<CircleAlert className="size-4 text-destructive"/>,info:<Info className="size-4 text-primary"/>,loading:<LoaderCircle className="size-4 animate-spin"/>}}
  toastOptions={{closeButtonAriaLabel:m.close_notification(),classNames:{toast:'evumi-toast',title:'evumi-toast-title',description:'evumi-toast-description',closeButton:'evumi-toast-close'}}}/>;
}
