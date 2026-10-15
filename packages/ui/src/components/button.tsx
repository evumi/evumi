import { Slot, Slottable } from '@radix-ui/react-slot';
import { cva, type VariantProps } from 'class-variance-authority';
import * as React from 'react';
import { cn } from '@evumi/ui/lib/utils';

const buttonVariants = cva('inline-flex shrink-0 cursor-pointer items-center justify-center whitespace-nowrap rounded-full border border-transparent font-medium transition-colors duration-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:pointer-events-none disabled:opacity-45 aria-invalid:ring-destructive/30 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*=size-])]:size-4', {
  variants: {
    variant: {
      default: 'bg-primary text-primary-foreground hover:bg-primary/90 active:bg-primary/80',
      destructive: 'bg-destructive text-destructive-foreground hover:bg-destructive/90 active:bg-destructive/80',
      outline: 'border-input bg-card text-foreground hover:bg-muted-surface active:bg-accent',
      secondary: 'bg-secondary text-secondary-foreground hover:bg-accent active:bg-accent/80',
      ghost: 'bg-transparent text-foreground hover:bg-muted-surface active:bg-accent',
      link: 'rounded-sm bg-transparent text-foreground underline-offset-4 hover:underline',
    },
    size: {
      default: 'h-10 gap-1 px-4 text-sm leading-5',
      sm: 'h-8 gap-0.5 px-3 text-sm leading-5',
      lg: 'h-12 gap-1 px-[22px] text-base leading-6',
      '24': 'h-6 gap-0 px-2.5 text-xs leading-4',
      '32': 'h-8 gap-0.5 px-3 text-sm leading-5',
      '36': 'h-9 gap-1 px-3.5 text-sm leading-5',
      '40': 'h-10 gap-1 px-4 text-sm leading-5',
      '48': 'h-12 gap-1 px-[22px] text-base leading-6',
      icon: 'size-10 p-0',
      'icon-32': 'size-8 p-0',
      'icon-36': 'size-9 p-0',
      'icon-40': 'size-10 p-0',
      'icon-48': 'size-12 p-0',
    },
  }, defaultVariants: { variant:'default',size:'default' },
});
type ButtonProps = React.ComponentPropsWithoutRef<'button'> & VariantProps<typeof buttonVariants> & { asChild?:boolean; iconLeft?:React.ReactNode; iconRight?:React.ReactNode };
const padding:Record<string,string>={'24':'px-1.5','32':'px-2',sm:'px-2','36':'px-2.5','40':'px-3',default:'px-3','48':'px-4',lg:'px-4'};
const icons:Record<string,string>={'24':'size-3','32':'size-4',sm:'size-4','36':'size-4','48':'size-[22px]',lg:'size-[22px]'};
const Button=React.forwardRef<HTMLButtonElement,ButtonProps>(({className,variant,size,asChild=false,iconLeft,iconRight,children,...props},ref)=>{
 const slots=iconLeft!=null||iconRight!=null, resolved=size||'default';
 const icon=(node:React.ReactNode)=>node!=null?<span aria-hidden className={cn('flex shrink-0 items-center justify-center [&>svg]:size-full',icons[resolved]||'size-[18px]')}>{node}</span>:null;
 const label=cn(slots&&(resolved==='48'||resolved==='lg'?'px-1.5':'px-1'));
 const styles=cn(buttonVariants({variant,size}),slots&&padding[resolved],className);
 if(asChild&&slots){const child=React.isValidElement<{children?:React.ReactNode}>(children)?React.cloneElement(children,undefined,<span className={label}>{children.props.children}</span>):children;return <Slot data-slot="button" data-ui-button="" data-ui-button-size={resolved} ref={ref} className={styles} {...props}>{icon(iconLeft)}<Slottable>{child}</Slottable>{icon(iconRight)}</Slot>}
 const Comp=asChild?Slot:'button';
 return <Comp ref={ref} data-slot="button" data-ui-button="" data-ui-button-size={resolved} className={styles} {...props}>{slots?<>{icon(iconLeft)}<span className={label}>{children}</span>{icon(iconRight)}</>:children}</Comp>;
});
Button.displayName='Button';
export {Button,buttonVariants};
