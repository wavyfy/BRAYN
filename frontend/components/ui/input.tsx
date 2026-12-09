import { type InputHTMLAttributes, forwardRef } from 'react';
import { cn } from '@/lib/utils';
import { fieldClassName } from './field';

export const Input = forwardRef<HTMLInputElement, InputHTMLAttributes<HTMLInputElement>>(
  ({ className, ...props }, ref) => (
    <input
      ref={ref}
      className={cn(
        fieldClassName,
        'h-8 w-full px-2.5 max-md:h-11',
        className,
      )}
      {...props}
    />
  ),
);
Input.displayName = 'Input';
