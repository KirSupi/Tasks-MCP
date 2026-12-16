import type { ComponentProps } from 'react';
import { cn } from '../../lib/utils.js';
import { DialogContent } from './dialog.js';

export {
  Dialog as Sheet, DialogTrigger as SheetTrigger, DialogClose as SheetClose,
  DialogTitle as SheetTitle, DialogDescription as SheetDescription,
} from './dialog.js';

export function SheetContent({ side = 'right', className, ...props }: ComponentProps<typeof DialogContent> & { side?: 'left' | 'right' }) {
  return <DialogContent data-side={side} className={cn('ui-sheet-content', className)} {...props} />;
}
