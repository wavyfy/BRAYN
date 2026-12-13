import { type TextareaHTMLAttributes, forwardRef } from 'react';
import { cn } from '@/lib/utils';
import { fieldClassName } from './field';

export const Textarea = forwardRef<HTMLTextAreaElement, TextareaHTMLAttributes<HTMLTextAreaElement>>(
  ({ className, ...props }, ref) => (
    <textarea
      ref={ref}
      className={cn(
        fieldClassName,
        'w-full px-3 py-2',
        className,
      )}
      {...props}
    />
  ),
);
Textarea.displayName = 'Textarea';
