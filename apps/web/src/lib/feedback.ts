import * as m from "@evumi/i18n/messages";
import {toast} from '@evumi/ui/components/sonner';
export async function copyText(text:string,label:string=m.copied_8f6f8d(),errorLabel:string=m.copy_failed_select_and_copy_c0f5a7()){
 try{await navigator.clipboard.writeText(text);toast.success(label);}catch(error){toast.error(errorLabel);throw error;}
}
export function notifyError(error:unknown){toast.error(error instanceof Error?error.message:m.operation_failed_please_try_again_e113c7());}

export function flashSuccess(message:string){try{sessionStorage.setItem('evumi-action-success',message);}catch{toast.success(message);}}
