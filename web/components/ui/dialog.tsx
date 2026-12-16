import * as Primitive from '@radix-ui/react-dialog';
import type { ComponentProps } from 'react';
import { cn } from '../../lib/utils.js';

export const Dialog = Primitive.Root;
export const DialogTrigger = Primitive.Trigger;
export const DialogClose = Primitive.Close;
export const DialogTitle = Primitive.Title;
export const DialogDescription = Primitive.Description;

export function DialogContent({ className, overlayClassName, ...props }: ComponentProps<typeof Primitive.Content> & { overlayClassName?: string }) {
  return <Primitive.Portal>
    <Primitive.Overlay className={cn('ui-dialog-overlay', overlayClassName)} />
    <Primitive.Content className={cn('ui-dialog-content', className)} {...props} />
  </Primitive.Portal>;
}
